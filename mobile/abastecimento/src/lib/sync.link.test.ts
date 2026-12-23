import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LastCall } from './link';
import type { QueueState } from './sync';

/**
 * A ligação que a fila mostra: online, sem internet (o aparelho está sem rede) ou sem
 * resposta do servidor (há rede, mas a chamada falhou). E a volta: o estado se acerta sozinho.
 */

const db = vi.hoisted(() => ({ rows: new Map<string, unknown>() }));
const net = vi.hoisted(() => ({ connected: true, listener: null as ((s: { connected: boolean }) => void) | null }));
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
    addListener: async (_event: string, l: (s: { connected: boolean }) => void) => {
      net.listener = l;
      return { remove: async () => undefined };
    },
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

const reached: LastCall = { at: 1, url: 'https://transppass.online/api/auth/me', ok: true, status: 401, ms: 120 };
const failedCall = (kind: 'no-network' | 'timeout' | 'dns' | 'server'): LastCall => ({ at: 1, url: reached.url, ok: false, ms: 10_000, failure: { kind, raw: kind } });
const noNetwork = () => new api.ApiError('Sem internet.', 0, null, true, { kind: 'no-network', raw: 'UnknownHostException' });
const noServer = () => new api.ApiError('Sem resposta do servidor.', 0, null, true, { kind: 'timeout', raw: 'SocketTimeoutException: timeout' });
const record = { id: 'n1', kind: 'record' as const, path: '/fuel/sync/records', label: 'Carro 81742 · 182,5 L', body: { clientId: 'n1', liters: 182.5 } };

/** A fila nasce de novo a cada teste: o estado dela é do módulo. */
async function boot() {
  vi.resetModules();
  const sync = await import('./sync');
  let state!: QueueState;
  sync.onQueue((s) => (state = s));
  return { sync, state: () => state };
}
/** Deixa as promessas pendentes terminarem (e o timer, quando `ms` é dado). */
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  db.rows.clear();
  net.connected = true;
  net.listener = null;
  api.listener = null;
  api.call.mockReset().mockResolvedValue({});
  api.ping.mockReset().mockResolvedValue(reached);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('sem internet x sem resposta do servidor', () => {
  it('aparelho sem rede ao abrir: sem internet', async () => {
    net.connected = false;
    api.ping.mockResolvedValue(failedCall('no-network'));
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    expect(state()).toMatchObject({ link: 'no-network', online: false });
  });

  it('envio falha com o aparelho sem rede: sem internet, e o registro fica na fila', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValue(noNetwork());
    await sync.enqueue(record);
    await sync.syncNow();
    expect(state()).toMatchObject({ link: 'no-network', online: false, pending: 1, rejected: [] });
  });

  it('envio falha com rede no aparelho: sem resposta do servidor, e o registro fica na fila', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValue(noServer());
    await sync.enqueue(record);
    await sync.syncNow();
    expect(state()).toMatchObject({ link: 'no-server', online: false, pending: 1, rejected: [] });
  });

  it('servidor com erro (HTTP 5xx): sem resposta do servidor, e o registro fica na fila', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValue(new api.ApiError('Erro interno.', 500));
    await sync.enqueue(record);
    await sync.syncNow();
    expect(state()).toMatchObject({ link: 'no-server', pending: 1, rejected: [], lastError: 'Erro interno.' });
  });

  it('falha sem o motivo guardado: vale o que o Android diz da rede', async () => {
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    api.call.mockRejectedValue(new api.ApiError('Sem sinal com o servidor.', 0, null, true));
    await sync.enqueue(record);
    await sync.syncNow();
    expect(state().link).toBe('no-server');
    net.listener!({ connected: false });
    await sync.syncNow();
    expect(state().link).toBe('no-network');
  });

  it('o servidor recusa o envio (respondeu): a ligação está boa', async () => {
    const { sync, state } = await boot();
    api.call.mockRejectedValueOnce(noServer());
    await sync.enqueue(record);
    await sync.syncNow();
    expect(state().link).toBe('no-server');
    api.call.mockRejectedValue(new api.ApiError('Assinatura inválida.', 400));
    await sync.syncNow();
    expect(state()).toMatchObject({ link: 'online', online: true, pending: 0 });
    expect(state().rejected).toHaveLength(1);
  });
});

describe('ao abrir o aplicativo', () => {
  it('até o servidor responder, ninguém disse "Online": a tela mostra que está verificando', async () => {
    let answer!: (c: LastCall) => void;
    api.ping.mockReturnValue(new Promise<LastCall>((resolve) => (answer = resolve)));
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    expect(state()).toMatchObject({ link: 'online', checked: false });
    answer(reached);
    await settle();
    expect(state()).toMatchObject({ link: 'online', online: true, checked: true });
  });

  it('o servidor não responde na primeira verificação: sem resposta do servidor, já verificado', async () => {
    api.ping.mockResolvedValue(failedCall('timeout'));
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    expect(state()).toMatchObject({ link: 'no-server', checked: true });
  });

  it('aparelho sem rede ao abrir: já verificado, sem esperar o servidor', async () => {
    net.connected = false;
    api.ping.mockReturnValue(new Promise(() => undefined));
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    expect(state()).toMatchObject({ link: 'no-network', checked: true });
  });
});

describe('a volta do sinal', () => {
  it('com registro na fila: a próxima tentativa sobe o registro e volta a online', async () => {
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    api.call.mockRejectedValue(noServer());
    await sync.enqueue(record);
    await settle();
    expect(state()).toMatchObject({ link: 'no-server', pending: 1 });
    api.call.mockReset().mockResolvedValue({});
    await settle(sync.RETRY_MS);
    expect(api.call).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ link: 'online', online: true, pending: 0 });
  });

  it('sem nada na fila: não fica preso em "sem resposta"; a verificação leve traz de volta', async () => {
    api.ping.mockResolvedValue(failedCall('timeout'));
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    expect(state()).toMatchObject({ link: 'no-server', pending: 0 });
    // O servidor continua sem responder: a verificação se repete, sem mexer na fila.
    await settle(sync.RETRY_MS);
    expect(state().link).toBe('no-server');
    expect(api.call).not.toHaveBeenCalled();
    api.ping.mockResolvedValue(reached);
    await settle(sync.RETRY_MS);
    expect(state()).toMatchObject({ link: 'online', online: true });
  });

  it('online e sem fila: nenhuma verificação periódica', async () => {
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    expect(state().link).toBe('online');
    const before = api.ping.mock.calls.length;
    await settle(sync.RETRY_MS * 5);
    expect(api.ping.mock.calls.length).toBe(before);
  });

  it('o Android avisa que a rede caiu e voltou: sem internet, depois online quando o servidor responde', async () => {
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    net.listener!({ connected: false });
    expect(state()).toMatchObject({ link: 'no-network', online: false });
    net.listener!({ connected: true });
    await settle();
    expect(state()).toMatchObject({ link: 'online', online: true });
  });

  it('a rede voltou, mas o servidor não responde: sem resposta do servidor', async () => {
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    net.listener!({ connected: false });
    api.ping.mockResolvedValue(failedCall('dns'));
    net.listener!({ connected: true });
    await settle();
    expect(state().link).toBe('no-server');
  });

  it('o Android diz que não há rede, mas o servidor responde: vale a resposta', async () => {
    net.connected = false;
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    expect(state()).toMatchObject({ link: 'online', online: true });
  });

  it('outra chamada (entrar, lista de carros) também acerta o estado, e a fila sobe na volta', async () => {
    const { sync, state } = await boot();
    await sync.startSync();
    await settle();
    api.listener!(failedCall('timeout'));
    expect(state().link).toBe('no-server');
    api.listener!(failedCall('no-network'));
    expect(state().link).toBe('no-network');
    api.listener!(reached);
    expect(state().link).toBe('online');
  });

  it('teste de conexão: devolve o resultado e acerta o estado', async () => {
    const { sync, state } = await boot();
    api.ping.mockResolvedValue(failedCall('server'));
    expect(await sync.checkLink()).toMatchObject({ ok: false, failure: { kind: 'server' } });
    expect(state().link).toBe('no-server');
    api.ping.mockResolvedValue(reached);
    expect(await sync.checkLink()).toMatchObject({ ok: true, ms: 120 });
    expect(state().link).toBe('online');
  });
});
