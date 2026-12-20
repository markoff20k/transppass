import { Network } from '@capacitor/network';
import { ApiError, call } from './api';
import { idb } from './storage';

/**
 * A fila do celular. Tudo o que o abastecedor registra entra aqui primeiro (com as fotos)
 * e sobe na ordem em que foi feito: abertura do turno, abastecimentos, fechamento. Sem
 * sinal, espera; o servidor não duplica o que já recebeu (cada envio tem o seu id).
 */

export type QueueKind = 'open' | 'record' | 'close';

export interface QueueItem {
  id: string;
  kind: QueueKind;
  path: string;
  body: Record<string, unknown>;
  /** Turno a que o envio pertence. */
  shift: string;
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
    const blockedShifts = new Set<string>();
    for (const item of all) {
      if (item.status !== 'pending') {
        if (item.kind === 'open') blockedShifts.add(item.shift);
        continue;
      }
      // A abertura deste turno foi recusada: o resto do turno não tem onde entrar.
      if (blockedShifts.has(item.shift)) {
        await idb.put({ ...item, status: 'rejected', error: 'A abertura deste turno foi recusada pelo servidor.' });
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
          // A abertura ainda não subiu (está antes na fila ou em outro envio): tenta depois.
          emit({ lastError: err.message });
          break;
        }
        const message = err instanceof ApiError ? err.message : 'Envio recusado.';
        await idb.put({ ...item, status: 'rejected', error: message });
        if (item.kind === 'open') blockedShifts.add(item.shift);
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
