import { Network } from '@capacitor/network';
import { ApiError, call } from './api';
import { idb } from './storage';

/**
 * A fila do celular. Cada abastecimento entra aqui primeiro (com as fotos) e sobe na ordem
 * em que foi feito. Sem sinal, espera; o servidor não duplica o que já recebeu (cada envio
 * tem o seu id).
 *
 * Fila que veio do aplicativo 1.1.0: os envios antigos (abertura e fechamento da bomba, e
 * abastecimentos com `shiftClientId` no corpo) continuam subindo como foram gravados e
 * assinados, na mesma ordem. Nada neles é reescrito.
 */

/** `record` é o abastecimento. `open` e `close` só existem em fila gravada pelo aplicativo 1.1.0. */
export type QueueKind = 'open' | 'record' | 'close';

export interface QueueItem {
  id: string;
  kind: QueueKind;
  path: string;
  body: Record<string, unknown>;
  /** Só em envio gravado pelo aplicativo 1.1.0: o grupo (a abertura) de que ele depende. */
  shift?: string;
  /** Texto curto para a lista ("Carro 81759 · 148,6 L"). */
  label: string;
  createdAt: number;
  status: 'pending' | 'rejected';
  error?: string;
}

export interface QueueState {
  pending: number;
  /** Ids dos envios que ainda não subiram (o abastecimento aparece "na fila"). */
  pendingIds: string[];
  rejected: QueueItem[];
  online: boolean;
  syncing: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
}

let state: QueueState = { pending: 0, pendingIds: [], rejected: [], online: true, syncing: false, lastSyncAt: null, lastError: null };
const listeners = new Set<(s: QueueState) => void>();
const emit = (patch: Partial<QueueState>) => {
  state = { ...state, ...patch };
  for (const l of listeners) l(state);
};

export function onQueue(l: (s: QueueState) => void): () => void {
  listeners.add(l);
  l(state);
  return () => listeners.delete(l);
}

async function items(): Promise<QueueItem[]> {
  return (await idb.all<QueueItem>()).sort((a, b) => a.createdAt - b.createdAt);
}

async function refreshCounts(): Promise<void> {
  const all = await items();
  const pending = all.filter((i) => i.status === 'pending');
  emit({ pending: pending.length, pendingIds: pending.map((i) => i.id), rejected: all.filter((i) => i.status === 'rejected') });
}

export async function enqueue(item: Omit<QueueItem, 'createdAt' | 'status'>): Promise<void> {
  await idb.put({ ...item, createdAt: Date.now(), status: 'pending' });
  await refreshCounts();
  void syncNow();
}

/** Tira da lista um envio recusado (a pessoa já viu o motivo). */
export async function dismiss(id: string): Promise<void> {
  await idb.delete(id);
  await refreshCounts();
}

/** Textos da fila antiga (aplicativo 1.1.0). O aplicativo não fala mais de abrir e fechar a bomba. */
const LEGACY_ORPHAN = 'Registro da versão anterior do aplicativo, sem o envio de que ele dependia.';
const LEGACY_WAITING = 'Um envio da versão anterior do aplicativo ainda não subiu.';
const LEGACY_REFUSED = 'Envio da versão anterior do aplicativo recusado pelo servidor.';

/** Motivo que a pessoa lê. O do servidor vale, menos quando fala do que o aplicativo não tem mais. */
const reason = (item: QueueItem, message: string): string => ((item.shift != null || item.kind !== 'record') && /turno|encerrante/i.test(message) ? LEGACY_REFUSED : message);

let running: Promise<void> | null = null;

export function syncNow(): Promise<void> {
  running ??= run().finally(() => {
    running = null;
  });
  return running;
}

async function run(): Promise<void> {
  emit({ syncing: true });
  try {
    const all = await items();
    // Só para a fila antiga: abertura recusada segura os envios que dependiam dela.
    const blocked = new Set<string>();
    for (const item of all) {
      if (item.status !== 'pending') {
        if (item.kind === 'open' && item.shift) blocked.add(item.shift);
        continue;
      }
      if (item.shift && blocked.has(item.shift)) {
        await idb.put({ ...item, status: 'rejected', error: 'O servidor recusou o envio anterior, de que este dependia.' });
        continue;
      }
      try {
        await call(item.path, { body: item.body, timeoutMs: 60_000 });
        await idb.delete(item.id);
        emit({ lastSyncAt: Date.now(), lastError: null, online: true });
      } catch (err) {
        if (err instanceof ApiError && (err.offline || err.status >= 500 || err.status === 429)) {
          emit({ online: !err.offline, lastError: err.message });
          break;
        }
        if (err instanceof ApiError && err.code === 'FUEL_SHIFT_PENDING') {
          // Fila antiga: o servidor ainda não tem o envio de que este depende. Só espera se esse
          // envio está na fila deste celular; sem ele, nada mais vai chegar, e esperar seguraria
          // para sempre os abastecimentos novos que vêm depois.
          const opener = item.shift != null && (await items()).some((i) => i.kind === 'open' && i.shift === item.shift && i.status === 'pending');
          if (opener) {
            emit({ lastError: LEGACY_WAITING });
            break;
          }
          await idb.put({ ...item, status: 'rejected', error: LEGACY_ORPHAN });
          continue;
        }
        const message = err instanceof ApiError ? reason(item, err.message) : 'Envio recusado.';
        await idb.put({ ...item, status: 'rejected', error: message });
        if (item.kind === 'open' && item.shift) blocked.add(item.shift);
      }
    }
  } finally {
    await refreshCounts();
    emit({ syncing: false });
  }
}

/** Liga a fila: tenta ao abrir, quando o sinal volta e a cada 20 segundos. */
export async function startSync(): Promise<void> {
  try {
    const status = await Network.getStatus();
    emit({ online: status.connected });
    await Network.addListener('networkStatusChange', (s) => {
      emit({ online: s.connected });
      if (s.connected) void syncNow();
    });
  } catch {
    /* navegador sem o plugin: segue com o timer */
  }
  await refreshCounts();
  void syncNow();
  setInterval(() => {
    if (state.pending > 0) void syncNow();
  }, 20_000);
}
