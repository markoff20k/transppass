import { Network } from '@capacitor/network';
import { ApiError, call, onLastCall, ping } from './api';
import { UPLOAD_REFUSED, linkOf, refusedBySize, cutDuringSend, LARGE_BODY_BYTES, type Failure, type LastCall, type Link } from './link';
import { idb } from './storage';

/**
 * A fila do celular. Cada abastecimento entra aqui primeiro (com as fotos) e sobe na ordem
 * em que foi feito. Sem internet ou sem resposta do servidor, espera; o servidor não duplica
 * o que já recebeu (cada envio tem o seu id).
 *
 * A fila também diz como está a ligação (`link`): online, sem internet (o aparelho está sem
 * rede) ou sem resposta do servidor (há rede, mas a chamada falhou). Isso só muda o que a
 * tela diz: a ordem, a repetição e a espera da fila são as mesmas nos dois casos.
 *
 * Há um terceiro caso, que não é falta de sinal: o servidor responde, mas recusa o envio de um
 * registro porque ele é grande demais (HTTP 413, ou a conexão cortada no meio do envio enquanto
 * a verificação leve responde). A regra está em `refusedBySize` (src/lib/link.ts). O registro
 * continua na fila, na ordem, sem ser marcado como recusado: o limite do servidor pode ser
 * ajustado, e aí ele sobe sozinho. A fila fica parada (`stuck`) e tenta de novo a cada 5 minutos.
 * Uma conexão cortada só não basta para culpar o servidor (rede que oscila também corta envio
 * grande e deixa passar a chamada pequena): só vale quando o MESMO registro é cortado duas vezes
 * seguidas, com a verificação leve respondendo nas duas. O HTTP 413 decide na primeira.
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

/** A fila parada porque o servidor recusou o envio do primeiro registro (grande demais para ele). */
export interface QueueStuck {
  reason: 'too-large';
  /** O id do registro parado: se ele deixa de ser o primeiro da fila, a fila não está mais parada nele. */
  id: string;
  /** Quantas vezes seguidas o servidor recusou este registro (2 ou mais: "tentado de novo às..."). */
  tries: number;
  /** Quando o servidor recusou pela última vez. */
  at: number;
  /** O registro que não sobe ("Carro 81759 · 148,6 L"). */
  label: string;
  /** O tamanho do corpo do envio, em bytes. */
  bytes: number;
  /** 413 quando o servidor respondeu; ausente quando a conexão foi cortada no meio do envio. */
  status?: number;
  /** O texto técnico: "HTTP 413" ou o erro cru do Android. */
  raw: string;
}

export interface QueueState {
  pending: number;
  /** Ids dos envios que ainda não subiram (o abastecimento aparece "na fila"). */
  pendingIds: string[];
  rejected: QueueItem[];
  /** A ligação com o servidor: online, sem internet ou sem resposta do servidor. */
  link: Link;
  /** Atalho: `link === 'online'`. */
  online: boolean;
  /**
   * O servidor (ou o Android, dizendo que não há rede) já falou nesta abertura do aplicativo.
   * Antes disso a tela diz "Verificando", não "Online": ninguém respondeu ainda.
   */
  checked: boolean;
  syncing: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
  /** O servidor responde, mas recusa o envio do primeiro da fila pelo tamanho. Nulo no resto do tempo. */
  stuck: QueueStuck | null;
}

let state: QueueState = { pending: 0, pendingIds: [], rejected: [], link: 'online', online: true, checked: false, syncing: false, lastSyncAt: null, lastError: null, stuck: null };
/** O que o Android diz da rede do aparelho. */
let connected = true;
const listeners = new Set<(s: QueueState) => void>();
const emit = (patch: Partial<QueueState>) => {
  state = { ...state, ...patch };
  for (const l of listeners) l(state);
};

const linked = (link: Link): Pick<QueueState, 'link' | 'online' | 'checked'> => ({ link, online: link === 'online', checked: true });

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
  // A fila só está parada no registro que é o primeiro dela: vazia, ou com outro na frente, não está parada em nada.
  emit({ pending: pending.length, pendingIds: pending.map((i) => i.id), rejected: all.filter((i) => i.status === 'rejected'), ...(state.stuck && pending[0]?.id !== state.stuck.id ? { stuck: null } : {}) });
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
const LEGACY_WAITING = 'Um registro da versão anterior do aplicativo ainda não foi enviado.';
const LEGACY_REFUSED = 'Envio da versão anterior do aplicativo recusado pelo servidor.';

/** Motivo que a pessoa lê. O do servidor vale, menos quando fala do que o aplicativo não tem mais. */
const reason = (item: QueueItem, message: string): string => ((item.shift != null || item.kind !== 'record') && /turno|encerrante/i.test(message) ? LEGACY_REFUSED : message);

let running: Promise<void> | null = null;
/** A rodada em andamento foi pedida pela pessoa ("Enviar agora"): não respeita o recuo de 5 minutos. */
let runningForced = false;
/** O registro cuja conexão foi cortada no meio do envio, com a verificação leve respondendo, e quantas vezes seguidas. */
let cuts: { id: string; n: number } | null = null;
/** Quantas vezes seguidas a conexão precisa ser cortada no mesmo registro para a culpa ser do tamanho. */
const CUTS_TO_REFUSE = 2;
/** O que a tela diz depois do primeiro corte: ainda não se sabe se foi a rede ou o servidor. */
export const CUT_ONCE = 'A conexão caiu no meio do envio.';
/** A rota do envio em andamento: a falha dele quem trata é a própria fila (ver `applyCall`). */
let sending: string | null = null;

/** O corpo do envio em bytes (o texto que sobe; as fotos em base64 são quase tudo). */
const bodyBytes = (item: QueueItem): number => {
  try {
    return JSON.stringify(item.body).length;
  } catch {
    return 0;
  }
};

/** O servidor recusou o envio pelo tamanho: a fila para neste registro, sem descartá-lo, e a ligação fica "Online". */
function park(item: QueueItem, bytes: number, status: number | undefined, raw: string): void {
  const tries = state.stuck?.id === item.id ? state.stuck.tries + 1 : 1;
  emit({ ...linked('online'), lastError: `${UPLOAD_REFUSED.title}: ${UPLOAD_REFUSED.reason}.`, stuck: { reason: 'too-large', id: item.id, tries, at: Date.now(), label: item.label, bytes, ...(status != null ? { status } : {}), raw } });
}

/**
 * Manda a fila subir. Com o envio recusado pelo tamanho, só reenvia o registro parado depois do
 * recuo de 5 minutos (`STUCK_RETRY_MS`); `force` (a pessoa tocou em "Enviar agora") tenta na hora.
 */
export function syncNow(o?: { force?: boolean }): Promise<void> {
  const force = o?.force === true;
  if (running) {
    // Uma rodada comum pode ter respeitado o recuo: o toque da pessoa roda de novo logo depois dela.
    if (force && !runningForced) return running.then(() => syncNow(o));
    return running;
  }
  runningForced = force;
  running = run(force).finally(() => {
    running = null;
    runningForced = false;
  });
  return running;
}

async function run(force: boolean): Promise<void> {
  const all = await items();
  const first = all.find((i) => i.status === 'pending');
  if (state.stuck && first?.id !== state.stuck.id) emit({ stuck: null });
  // Fila parada pela recusa: o corpo de vários MB não sobe de novo antes do recuo, nem quando entra
  // outro abastecimento atrás dele. Os de trás esperam, na ordem.
  if (!force && state.stuck && Date.now() - state.stuck.at < STUCK_RETRY_MS) {
    await refreshCounts();
    return;
  }
  emit({ syncing: true });
  try {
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
        sending = item.path;
        try {
          await call(item.path, { body: item.body, timeoutMs: 60_000 });
        } finally {
          sending = null;
        }
        await idb.delete(item.id);
        cuts = null;
        emit({ lastSyncAt: Date.now(), lastError: null, stuck: null, ...linked('online') });
      } catch (err) {
        // HTTP 413: o servidor respondeu que o corpo é grande demais. O registro fica na fila, na
        // ordem: não é recusa do registro em si, e o limite do servidor pode ser ajustado.
        if (err instanceof ApiError && refusedBySize({ status: err.status, bodyBytes: 0 })) {
          park(item, bodyBytes(item), err.status, `HTTP ${err.status}`);
          break;
        }
        if (err instanceof ApiError && (err.offline || err.status >= 500 || err.status === 429)) {
          const failure = (err as { failure?: Failure | null }).failure;
          // Envio grande com a conexão cortada no meio: antes de dizer "sem resposta do servidor",
          // a verificação leve. Se ela responde, o servidor está no ar e recusou foi o tamanho.
          if (err.offline && cutDuringSend(failure)) {
            const bytes = bodyBytes(item);
            if (bytes >= LARGE_BODY_BYTES) {
              const light = await checkLink().catch(() => null);
              if (refusedBySize({ failure, bodyBytes: bytes, lightOk: light?.ok === true })) {
                cuts = { id: item.id, n: cuts?.id === item.id ? cuts.n + 1 : 1 };
                if (cuts.n >= CUTS_TO_REFUSE) {
                  park(item, bytes, undefined, failure!.raw);
                  break;
                }
                // Primeiro corte: pode ter sido a rede oscilando. O servidor respondeu à verificação
                // leve, então a ligação fica "Online" e a fila tenta de novo no ritmo normal.
                emit({ ...linked('online'), lastError: CUT_ONCE, stuck: null });
                break;
              }
            }
          }
          cuts = null;
          // Sem resposta (ou servidor com erro): a fila espera do mesmo jeito; a tela diz qual dos dois foi.
          emit({ ...linked(err.offline ? linkOf(failure, connected) : err.status >= 500 ? 'no-server' : 'online'), lastError: err.message, stuck: null });
          break;
        }
        // O servidor respondeu (recusou o envio): a ligação está boa.
        if (err instanceof ApiError && err.status > 0 && (state.link !== 'online' || !state.checked)) emit(linked('online'));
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
        const message = err instanceof ApiError ? reason(item, err.message) : 'O servidor recusou o registro sem informar o motivo. Avise o PCM da garagem.';
        await idb.put({ ...item, status: 'rejected', error: message });
        if (item.kind === 'open' && item.shift) blocked.add(item.shift);
      }
    }
  } finally {
    await refreshCounts();
    emit({ syncing: false });
  }
}

let checking: Promise<LastCall> | null = null;

/**
 * Verificação leve da ligação: uma chamada de leitura, sem login, que não grava nada. Acerta
 * o estado sozinha (para os dois lados) e, com a ligação de volta, manda a fila subir.
 */
export function checkLink(): Promise<LastCall> {
  checking ??= ping()
    .then((result) => {
      applyCall(result);
      return result;
    })
    .finally(() => {
      checking = null;
    });
  return checking;
}

/** O resultado de qualquer chamada ao servidor (entrar, lista de carros, teste) acerta a ligação. */
function applyCall(c: LastCall | null): void {
  if (!c) return;
  // A falha do envio em andamento é da fila: ela decide entre "sem resposta do servidor" e "o
  // servidor recusou o envio" (o selo não pisca "Sem resposta" a cada tentativa de um registro grande).
  if (!c.ok && sending && c.url.endsWith(sending)) return;
  const link = c.ok ? 'online' : linkOf(c.failure, connected);
  if (link === state.link && state.checked) return;
  emit(linked(link));
  if (link === 'online' && state.pending > 0) void syncNow();
}

/** De quanto em quanto tempo a fila tenta de novo e a ligação parada é verificada. */
export const RETRY_MS = 20_000;
/**
 * Com o envio recusado pelo tamanho, a nova tentativa é a cada 5 minutos: repetir um corpo de
 * vários MB a cada 20 segundos só gasta dados, e o ajuste do servidor não acontece em segundos.
 * "Enviar agora", em Ajustes, tenta na hora. Abastecimento novo e rede de volta não furam o recuo.
 */
export const STUCK_RETRY_MS = 5 * 60_000;

/**
 * Liga a fila: tenta ao abrir, quando a rede volta e a cada 20 segundos. Sem nada na fila e
 * sem ligação, verifica a ligação no mesmo ritmo: o estado volta a "Online" sozinho.
 */
export async function startSync(): Promise<void> {
  onLastCall(applyCall);
  try {
    const status = await Network.getStatus();
    connected = status.connected;
    if (!connected) emit(linked('no-network'));
    await Network.addListener('networkStatusChange', (s) => {
      connected = s.connected;
      if (!s.connected) return emit(linked('no-network'));
      // A rede voltou: quem diz "Online" é o servidor, quando responder.
      void checkLink();
      void syncNow();
    });
  } catch {
    /* navegador sem o plugin: segue com o timer */
  }
  await refreshCounts();
  void syncNow();
  // Sem nada para enviar, uma verificação ao abrir: o indicador já nasce dizendo a verdade.
  if (state.pending === 0) void checkLink();
  setInterval(() => {
    // Sem ligação e sem envio para dizer que ela voltou (fila vazia, ou parada pela recusa, que só
    // reenvia a cada 5 minutos): a verificação leve, sem corpo, no ritmo de 20 segundos.
    if (state.link !== 'online' && (state.pending === 0 || state.stuck)) void checkLink();
    // Com a fila parada pela recusa, a própria rodada respeita o recuo (ver `run`).
    else if (state.pending > 0) void syncNow();
  }, RETRY_MS);
  // O aplicativo voltou para a frente sem ligação: verifica na hora, sem esperar o timer.
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.link !== 'online' && (state.pending === 0 || state.stuck)) void checkLink();
    });
  }
}
