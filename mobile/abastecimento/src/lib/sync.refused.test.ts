import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LARGE_BODY_BYTES, UPLOAD_REFUSED, cutDuringSend, fmtBytes, refusedBySize, type Failure, type LastCall } from './link';
import type { QueueState } from './sync';

/**
 * O servidor responde, mas recusa o envio de um registro grande (o caso do tablet em 23/12/2026:
 * o servidor web cortava corpo acima de 1 MB, e o aplicativo dizia "bloqueada pela rede").
 * A fila não descarta o registro, não diz "Sem resposta do servidor" e espera o ajuste do servidor.
 */

const db = vi.hoisted(() => ({ rows: new Map<string, unknown>() }));
const net = vi.hoisted(() => ({ connected: true }));
const api = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(
      message: string,
      readonly status: number,
      readonly code: string | null = null,
      readonly offline = false,
      readonly failure: { kind: string; raw: string; status?: number } | null = null,
    ) {
      super(message);
    }
  }
  return { ApiError, call: vi.fn(), ping: vi.fn(), listener: null as ((c: unknown) => void) | null };
});

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: async () => ({ connected: net.connected }),
    addListener: async () => ({ remove: async () => undefined }),
  },
}));
vi.mock('./api', () => ({
  ApiError: api.ApiError,
  call: api.call,
  ping: api.ping,
  onLastCall: (l: (c: unknown) => void) => {
    api.listener = l;
    return () => undefined;
  },
}));
vi.mock('./storage', () => ({
  idb: {
    all: async () => [...db.rows.values()],
    put: async (v: { id: string }) => void db.rows.set(v.id, v),
    delete: async (id: string) => void db.rows.delete(id),
  },
}));

const URL_PING = 'https://transppass.online/api/auth/me';
const URL_SEND = 'https://transppass.online/api/fuel/sync/records';
const reached: LastCall = { at: 1, url: URL_PING, ok: true, status: 401, ms: 120 };
const pingFailed: LastCall = { at: 1, url: URL_PING, ok: false, ms: 10_000, failure: { kind: 'timeout', raw: 'sem resposta em 10 s' } };
/** O que o Android devolveu no tablet: a conexão reiniciada cerca de 1 s depois de o envio começar. */
const RESET = 'SocketException: Connection reset';
const reset = () => new api.ApiError('Sem resposta do servidor.', 0, null, true, { kind: 'refused', raw: RESET });
const tooLarge = () => new api.ApiError('Erro 413 no servidor.', 413);
/** Um registro com quatro fotos: cerca de 1,4 MB de corpo. */
const photo = 'A'.repeat(350_000);
const big = { id: 'g1', kind: 'record' as const, path: '/fuel/sync/records', label: 'Carro 81759 · 148,6 L', body: { clientId: 'g1', liters: 148.6, photos: { bus: photo, odometer: photo, pumpStart: photo, pump: photo } } };
const small = { id: 'p1', kind: 'record' as const, path: '/fuel/sync/records', label: 'Carro 81742 · 182,5 L', body: { clientId: 'p1', liters: 182.5 } };

async function boot() {
  vi.resetModules();
  const sync = await import('./sync');
  let state!: QueueState;
  sync.onQueue((s) => (state = s));
  return { sync, state: () => state };
}
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  db.rows.clear();
  net.connected = true;
  api.listener = null;
  api.call.mockReset().mockResolvedValue({});
  api.ping.mockReset().mockResolvedValue(reached);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a regra: servidor recusou o envio x sem resposta do servidor', () => {
  const cut: Failure = { kind: 'refused', raw: RESET };
  it('HTTP 413 é recusa pelo tamanho, com qualquer corpo', () => {
    expect(refusedBySize({ status: 413, bodyBytes: 0 })).toBe(true);
  });
  it('conexão cortada no envio grande, com a verificação leve respondendo: recusa pelo tamanho', () => {
    expect(refusedBySize({ failure: cut, bodyBytes: LARGE_BODY_BYTES, lightOk: true })).toBe(true);
  });
  it('a verificação leve também falha: não é recusa, é falta de resposta', () => {
    expect(refusedBySize({ failure: cut, bodyBytes: 3_000_000, lightOk: false })).toBe(false);
    expect(refusedBySize({ failure: cut, bodyBytes: 3_000_000 })).toBe(false);
  });
  it('corpo pequeno com a conexão cortada: não é o tamanho', () => {
    expect(refusedBySize({ failure: cut, bodyBytes: 800, lightOk: true })).toBe(false);
  });
  it('só conexão cortada no meio conta: recusada ao abrir, tempo esgotado, endereço e certificado são da rede', () => {
    expect(cutDuringSend({ kind: 'refused', raw: 'SocketException: Connection reset' })).toBe(true);
    expect(cutDuringSend({ kind: 'refused', raw: 'SocketException: Broken pipe' })).toBe(true);
    expect(cutDuringSend({ kind: 'refused', raw: 'ProtocolException: unexpected end of stream' })).toBe(true);
    expect(cutDuringSend({ kind: 'refused', raw: 'ConnectException: Failed to connect to transppass.online/147.182.211.163:443' })).toBe(false);
    expect(cutDuringSend({ kind: 'refused', raw: 'ConnectException: connect failed: ECONNREFUSED (Connection refused)' })).toBe(false);
    expect(cutDuringSend({ kind: 'refused', raw: 'SSLHandshakeException: SSL handshake aborted: Connection reset by peer' })).toBe(false);
    expect(cutDuringSend({ kind: 'timeout', raw: 'SocketTimeoutException: timeout' })).toBe(false);
    expect(cutDuringSend({ kind: 'dns', raw: 'UnknownHostException' })).toBe(false);
    expect(cutDuringSend({ kind: 'certificate', raw: 'SSLHandshakeException: Chain validation failed' })).toBe(false);
    expect(cutDuringSend({ kind: 'no-network', raw: RESET })).toBe(false);
    expect(cutDuringSend(null)).toBe(false);
  });
  it('o tamanho em palavras', () => {
    expect(fmtBytes(300 * 1024)).toBe('300 KB');
    expect(fmtBytes(1.5 * 1024 * 1024)).toBe('1,5 MB');
    expect(fmtBytes(4 * 1024 * 1024)).toBe('4 MB');
  });
});

describe('a fila quando o servidor recusa o envio pelo tamanho', () => {
  it('HTTP 413: o registro fica na fila, sem ser recusado, e a ligação continua online', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValue(tooLarge());
    await sync.enqueue(big);
    await sync.syncNow();
    expect(state()).toMatchObject({ link: 'online', online: true, checked: true, pending: 1, pendingIds: ['g1'], rejected: [], syncing: false });
    expect(state().stuck).toMatchObject({ reason: 'too-large', status: 413, raw: 'HTTP 413', label: big.label });
    expect(state().stuck!.bytes).toBeGreaterThan(1_400_000);
    expect(state().lastError).toBe(`${UPLOAD_REFUSED.title}: ${UPLOAD_REFUSED.reason}.`);
    expect(db.rows.get('g1')).toMatchObject({ status: 'pending' });
    // O 413 já é a resposta do servidor: não precisa da verificação leve.
    expect(api.ping).not.toHaveBeenCalled();
  });

  it('conexão reiniciada no envio, duas vezes seguidas, e a verificação leve responde nas duas: o servidor recusou o envio, não é falta de sinal', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValue(reset());
    await sync.enqueue(big);
    await sync.syncNow();
    // Um corte só ainda não acusa o servidor: a ligação fica "Online" (a verificação leve respondeu) e a fila segue no ritmo normal.
    expect(api.ping).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ link: 'online', online: true, pending: 1, rejected: [], stuck: null, lastError: sync.CUT_ONCE });
    await sync.syncNow();
    expect(api.call).toHaveBeenCalledTimes(2);
    expect(api.ping).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({ link: 'online', online: true, pending: 1, rejected: [] });
    expect(state().stuck).toMatchObject({ reason: 'too-large', id: 'g1', tries: 1, raw: RESET });
    expect(state().stuck!.status).toBeUndefined();
    expect(db.rows.get('g1')).toMatchObject({ status: 'pending' });
  });

  it('rede que oscila: um corte só, a verificação leve responde e o envio seguinte passa: nunca diz "o servidor recusou"', async () => {
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    const seen: QueueState[] = [];
    sync.onQueue((s) => seen.push(s));
    api.call.mockRejectedValueOnce(new api.ApiError('Sem resposta do servidor.', 0, null, true, { kind: 'refused', raw: 'SocketException: Software caused connection abort' }));
    await sync.enqueue(big);
    await settle();
    expect(state()).toMatchObject({ link: 'online', pending: 1, stuck: null });
    // A nova tentativa vem no ritmo normal de 20 segundos, não no recuo de 5 minutos.
    await settle(sync.RETRY_MS);
    expect(api.call).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({ link: 'online', pending: 0, stuck: null, lastError: null });
    expect(seen.some((s) => s.stuck)).toBe(false);
    expect(seen.some((s) => s.link !== 'online')).toBe(false);
  });

  it('dois cortes que não são seguidos (um envio passou no meio) não somam', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValueOnce(reset());
    await sync.enqueue(big);
    await sync.syncNow(); // corte 1
    await sync.syncNow(); // passou
    expect(state()).toMatchObject({ pending: 0, stuck: null });
    api.call.mockRejectedValueOnce(reset());
    await sync.enqueue({ ...big, id: 'g2', body: { ...big.body, clientId: 'g2' } });
    await sync.syncNow();
    expect(state()).toMatchObject({ link: 'online', pending: 1, stuck: null });
  });

  it('corte com a verificação leve respondendo e, na vez seguinte, sem resposta: a conta recomeça', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValue(reset());
    await sync.enqueue(big);
    await sync.syncNow(); // corte 1, verificação leve ok
    api.ping.mockResolvedValue(pingFailed);
    await sync.syncNow(); // corte, verificação leve falha: falta de sinal
    expect(state()).toMatchObject({ link: 'no-server', stuck: null });
    api.ping.mockResolvedValue(reached);
    await sync.syncNow(); // corte 1 de novo
    expect(state()).toMatchObject({ link: 'online', stuck: null });
  });

  it('conexão reiniciada no envio e a verificação leve também falha: continua "Sem resposta do servidor"', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValue(reset());
    api.ping.mockResolvedValue(pingFailed);
    await sync.enqueue(big);
    await sync.syncNow();
    expect(api.ping).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ link: 'no-server', online: false, pending: 1, rejected: [], stuck: null, lastError: 'Sem resposta do servidor.' });
  });

  it('conexão reiniciada num envio pequeno: não é o tamanho, e a fila segue como sempre (sem verificação a mais)', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValue(reset());
    await sync.enqueue(small);
    await sync.syncNow();
    expect(api.ping).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ link: 'no-server', pending: 1, stuck: null });
  });

  it('tempo esgotado num envio grande: é a rede, continua "Sem resposta do servidor"', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValue(new api.ApiError('Sem resposta do servidor.', 0, null, true, { kind: 'timeout', raw: 'SocketTimeoutException: timeout' }));
    await sync.enqueue(big);
    await sync.syncNow();
    expect(api.ping).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ link: 'no-server', pending: 1, stuck: null });
  });

  it('a fila para no registro recusado: os de trás esperam, na ordem, e nenhum é descartado', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValue(tooLarge());
    await sync.enqueue(big);
    await settle(5);
    await sync.enqueue(small);
    await sync.syncNow();
    expect(state()).toMatchObject({ pending: 2, pendingIds: ['g1', 'p1'], rejected: [] });
    // Só o primeiro foi tentado em cada rodada: o de trás não passa na frente.
    expect(api.call.mock.calls.every((c) => (c[1] as { body: { clientId: string } }).body.clientId === 'g1')).toBe(true);
  });

  it('com o envio recusado, a nova tentativa é a cada 5 minutos, não a cada 20 segundos', async () => {
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    api.call.mockRejectedValue(tooLarge());
    await sync.enqueue(big);
    await settle();
    expect(api.call).toHaveBeenCalledTimes(1);
    await settle(sync.RETRY_MS * 5);
    expect(api.call).toHaveBeenCalledTimes(1);
    await settle(sync.STUCK_RETRY_MS);
    expect(api.call).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({ link: 'online', pending: 1 });
    expect(state().stuck).toMatchObject({ tries: 2 });
    // "Enviar agora" tenta na hora.
    await sync.syncNow({ force: true });
    expect(api.call).toHaveBeenCalledTimes(3);
    expect(state().stuck).toMatchObject({ tries: 3 });
  });

  it('abastecimento novo com a fila parada não reenvia o registro grande antes do recuo', async () => {
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    api.call.mockRejectedValue(tooLarge());
    await sync.enqueue(big);
    await settle();
    expect(api.call).toHaveBeenCalledTimes(1);
    for (const id of ['p1', 'p2', 'p3']) {
      await settle(5);
      await sync.enqueue({ ...small, id, body: { ...small.body, clientId: id } });
      await settle();
    }
    // Três carros registrados depois: o corpo de 1,4 MB não subiu de novo, e todos esperam na ordem.
    expect(api.call).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ link: 'online', pending: 4, pendingIds: ['g1', 'p1', 'p2', 'p3'], rejected: [] });
    expect(state().stuck).toMatchObject({ id: 'g1' });
    expect(state().syncing).toBe(false);
  });

  it('fila parada e outra chamada falha: a ligação se recupera sozinha em 20 segundos, sem reenviar o corpo grande', async () => {
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    api.call.mockRejectedValue(tooLarge());
    await sync.enqueue(big);
    await settle();
    api.ping.mockClear();
    // A lista de carros falhou num soluço de rede.
    api.listener!({ at: 3, url: 'https://transppass.online/api/fuel/setup', ok: false, ms: 10_000, failure: { kind: 'timeout', raw: 'sem resposta em 10 s' } } satisfies LastCall);
    expect(state()).toMatchObject({ link: 'no-server', pending: 1 });
    await settle(sync.RETRY_MS);
    expect(api.ping).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ link: 'online', pending: 1 });
    expect(state().stuck).toMatchObject({ id: 'g1' });
    expect(api.call).toHaveBeenCalledTimes(1);
  });

  it('o registro parado sai da frente da fila: a fila não continua dizendo que está parada nele', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValue(tooLarge());
    await sync.enqueue(big);
    await sync.syncNow();
    await settle(5);
    await sync.enqueue(small);
    await settle();
    expect(state().stuck).toMatchObject({ id: 'g1' });
    // Na nova tentativa o servidor recusa o registro em si (4xx): ele vira recusado e o seguinte não sobe (5xx).
    api.call.mockRejectedValueOnce(new api.ApiError('Carro não encontrado.', 404)).mockRejectedValue(new api.ApiError('Erro 502 no servidor.', 502));
    await sync.syncNow({ force: true });
    expect(state()).toMatchObject({ pending: 1, pendingIds: ['p1'], stuck: null });
    expect(state().rejected.map((r) => r.id)).toEqual(['g1']);
  });

  it('o servidor foi ajustado: o registro sobe sozinho na tentativa seguinte e a fila anda', async () => {
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    api.call.mockRejectedValue(reset());
    await sync.enqueue(big);
    await settle(5);
    await sync.enqueue(small);
    await settle();
    // O segundo abastecimento fez a fila tentar de novo: segundo corte seguido do mesmo registro.
    expect(api.call).toHaveBeenCalledTimes(2);
    expect(state().stuck).not.toBeNull();
    api.call.mockReset().mockResolvedValue({});
    await settle(sync.STUCK_RETRY_MS + sync.RETRY_MS);
    expect(state()).toMatchObject({ link: 'online', pending: 0, rejected: [], stuck: null, lastError: null });
    expect(api.call.mock.calls.map((c) => (c[1] as { body: { clientId: string } }).body.clientId)).toEqual(['g1', 'p1']);
  });

  it('a falha do próprio envio não acende "Sem resposta do servidor" no selo antes de a fila decidir', async () => {
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    const seen: string[] = [];
    sync.onQueue((s) => seen.push(s.link));
    // O api.ts avisa a falha da chamada (como faz de verdade) antes de devolver o erro à fila.
    api.call.mockImplementation(async () => {
      api.listener!({ at: 2, url: URL_SEND, ok: false, ms: 1_050, failure: { kind: 'refused', raw: RESET } } satisfies LastCall);
      throw reset();
    });
    await sync.enqueue(big);
    await sync.syncNow();
    await sync.syncNow();
    expect(seen).not.toContain('no-server');
    expect(state()).toMatchObject({ link: 'online', pending: 1 });
    expect(state().stuck).not.toBeNull();
  });

  it('depois de recusado pelo tamanho, cai a rede: volta a dizer a verdade da ligação', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValue(tooLarge());
    await sync.enqueue(big);
    await sync.syncNow();
    expect(state().stuck).not.toBeNull();
    api.call.mockRejectedValue(new api.ApiError('Sem internet.', 0, null, true, { kind: 'no-network', raw: 'UnknownHostException' }));
    await sync.syncNow({ force: true });
    expect(state()).toMatchObject({ link: 'no-network', pending: 1, stuck: null });
  });
});
