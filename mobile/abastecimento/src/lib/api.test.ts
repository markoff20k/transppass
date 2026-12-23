import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** As chamadas ao servidor: o que fica guardado da falha e o que a fila continua recebendo. */

const net = vi.hoisted(() => ({ connected: true }));
const store = vi.hoisted(() => ({ saved: new Map<string, unknown>() }));
const http = vi.hoisted(() => ({ request: vi.fn() }));
const platform = vi.hoisted(() => ({ native: true }));

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => platform.native }, CapacitorHttp: { request: http.request } }));
vi.mock('@capacitor/network', () => ({ Network: { getStatus: async () => ({ connected: net.connected, connectionType: net.connected ? 'wifi' : 'none' }) } }));
vi.mock('./storage', () => ({
  readJson: async (key: string, fallback: unknown) => store.saved.get(key) ?? fallback,
  writeJson: async (key: string, value: unknown) => void store.saved.set(key, value),
}));

import { ApiError, call, lastCall, loadServer, onLastCall, ping } from './api';

/** O erro como o plugin nativo devolve: `code` é a classe da exceção Java. */
const native = (code: string, message: string) => Object.assign(new Error(message), { code });
const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fetchMock = vi.fn();
const fails = async (p: Promise<unknown>): Promise<ApiError> => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  return err as ApiError;
};

beforeEach(() => {
  net.connected = true;
  platform.native = true;
  store.saved.clear();
  http.request.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A resposta como o plugin nativo devolve: o JSON já vem lido. */
const reply = (status: number, data: unknown = {}) => ({ status, data, headers: {}, url: '' });
const DNS_TEXT = 'Unable to resolve host "transppass.online": No address associated with hostname';

describe('chamada sem resposta', () => {
  it('aparelho sem rede: sem internet', async () => {
    net.connected = false;
    http.request.mockRejectedValue(native('UnknownHostException', DNS_TEXT));
    const err = await fails(call('/auth/login', { body: {} }));
    expect(err).toMatchObject({ message: 'Sem internet.', status: 0, offline: true, failure: { kind: 'no-network' } });
  });

  it('com rede: sem resposta do servidor, com o motivo, o texto cru, a hora e o endereço guardados', async () => {
    http.request.mockRejectedValue(native('UnknownHostException', DNS_TEXT));
    const before = Date.now();
    const err = await fails(call('/auth/login', { body: {} }));
    expect(err).toMatchObject({ message: 'Sem resposta do servidor.', status: 0, offline: true, failure: { kind: 'dns' } });
    const last = lastCall()!;
    expect(last).toMatchObject({ ok: false, url: 'https://transppass.online/api/auth/login', failure: { kind: 'dns', raw: `UnknownHostException: ${DNS_TEXT}` } });
    expect(last.at).toBeGreaterThanOrEqual(before);
    // A falha fica no armazenamento do aparelho: continua em Ajustes depois de fechar o aplicativo.
    expect(store.saved.get('conexao')).toEqual(last);
  });

  it('certificado recusado', async () => {
    http.request.mockRejectedValue(native('SSLHandshakeException', 'Chain validation failed'));
    expect((await fails(call('/auth/login', { body: {} }))).failure).toMatchObject({ kind: 'certificate' });
  });

  it('a rede corta a negociação segura: conexão bloqueada, não tempo esgotado', async () => {
    http.request.mockRejectedValue(native('SSLHandshakeException', 'SSL handshake aborted: ssl=0x7c5e3a8f08: I/O error during system call, Connection reset by peer'));
    expect((await fails(call('/auth/login', { body: {} }))).failure).toMatchObject({ kind: 'refused' });
  });

  it('GET no Android e tudo no navegador: pelo fetch, que desiste no prazo', async () => {
    vi.useFakeTimers();
    fetchMock.mockReturnValue(new Promise(() => undefined));
    const pending = fails(call('/fuel/vehicles', { token: 't' }));
    await vi.advanceTimersByTimeAsync(20_000);
    const err = await pending;
    expect(http.request).not.toHaveBeenCalled();
    expect(err).toMatchObject({ offline: true, failure: { kind: 'timeout', raw: 'sem resposta em 20 s' } });
  });
});

describe('POST e PATCH no Android: pelo plugin, com o prazo do próprio Android', () => {
  it('manda o que o fetch mandaria, mais o prazo de conexão e o de leitura', async () => {
    http.request.mockResolvedValue(reply(201, { accessToken: 'a' }));
    await expect(call('/auth/login', { body: { email: 'x' }, token: 't' })).resolves.toEqual({ accessToken: 'a' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(http.request).toHaveBeenCalledWith({
      url: 'https://transppass.online/api/auth/login',
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer t' },
      data: '{"email":"x"}',
      connectTimeout: 20_000,
      readTimeout: 20_000,
    });
  });

  it('envio da fila: mesmo corpo, com o prazo dela (60 s)', async () => {
    http.request.mockResolvedValue(reply(201, { ok: true }));
    await call('/fuel/sync/records', { body: { clientId: 'n1', liters: 182.5 }, timeoutMs: 60_000 });
    expect(http.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', data: '{"clientId":"n1","liters":182.5}', connectTimeout: 60_000, readTimeout: 60_000 }));
  });

  it('o Android corta no prazo: chega o erro dele, inteiro', async () => {
    http.request.mockRejectedValue(native('SocketTimeoutException', 'failed to connect to transppass.online/147.182.211.163 (port 443) after 20000ms'));
    const err = await fails(call('/auth/login', { body: {} }));
    expect(err.failure).toMatchObject({ kind: 'timeout' });
    expect(err.failure!.raw).toContain('SocketTimeoutException: failed to connect');
  });

  it('renovação do acesso lenta (resposta depois de 20 s): o aplicativo espera e recebe os tokens novos', async () => {
    vi.useFakeTimers();
    let answer!: (r: unknown) => void;
    http.request.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const fresh = call('/auth/refresh', { body: { refreshToken: 'r1' } });
    await vi.advanceTimersByTimeAsync(30_000);
    answer(reply(200, { accessToken: 'a2', refreshToken: 'r2' }));
    await expect(fresh).resolves.toEqual({ accessToken: 'a2', refreshToken: 'r2' });
  });

  it('o Android não devolve nada (rede que engole os pacotes): o aplicativo desiste depois do prazo dele, por segurança', async () => {
    vi.useFakeTimers();
    http.request.mockReturnValue(new Promise(() => undefined));
    const screen = fails(call('/auth/login', { body: {} }));
    const queue = fails(call('/fuel/sync/records', { body: { clientId: 'n1' }, timeoutMs: 60_000 }));
    let queueDone = false;
    void queue.then(() => (queueDone = true));
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await screen).toMatchObject({ offline: true, failure: { kind: 'timeout', raw: 'sem resposta em 45 s' } });
    expect(queueDone).toBe(false);
    // A fila não fica presa para sempre: solta o envio e tenta de novo (o servidor não duplica).
    await vi.advanceTimersByTimeAsync(80_000);
    expect(await queue).toMatchObject({ offline: true, failure: { kind: 'timeout' } });
  });

  it('resposta em texto (proxy) e 204 sem corpo', async () => {
    http.request.mockResolvedValueOnce(reply(204, null)).mockResolvedValueOnce(reply(200, '{"ok":true}'));
    await expect(call('/users/me/pin', { method: 'PATCH', body: {} })).resolves.toBeUndefined();
    await expect(call('/auth/login', { body: {} })).resolves.toEqual({ ok: true });
  });
});

describe('servidor respondeu', () => {
  it('resposta boa: guarda que respondeu, e limpa a falha guardada', async () => {
    http.request.mockRejectedValueOnce(native('SocketTimeoutException', 'timeout'));
    await fails(call('/auth/login', { body: {} }));
    http.request.mockResolvedValue(reply(200, { ok: true }));
    await call('/auth/login', { body: {} });
    expect(lastCall()).toMatchObject({ ok: true, status: 200 });
    expect(store.saved.get('conexao')).toMatchObject({ ok: true });
  });

  it('recusa da API (4xx): o servidor foi alcançado', async () => {
    http.request.mockResolvedValue(reply(401, { message: 'E-mail ou senha incorretos.' }));
    const err = await fails(call('/auth/login', { body: {} }));
    expect(err).toMatchObject({ message: 'E-mail ou senha incorretos.', status: 401, offline: false, failure: null });
    expect(lastCall()).toMatchObject({ ok: true, status: 401 });
  });

  it('servidor fora do ar (502 sem mensagem): continua valendo como falta de ligação para a fila, agora com o código', async () => {
    http.request.mockResolvedValue(reply(502, '<html>Bad Gateway</html>'));
    const err = await fails(call('/fuel/sync/records', { body: {}, timeoutMs: 60_000 }));
    expect(err).toMatchObject({ message: 'Servidor fora do ar.', status: 502, offline: true, failure: { kind: 'server', status: 502 } });
    expect(lastCall()).toMatchObject({ ok: false, status: 502, failure: { kind: 'server', raw: 'HTTP 502' } });
  });

  it('erro 500 com mensagem da API: servidor com erro, sem virar falta de ligação', async () => {
    http.request.mockResolvedValue(reply(500, { message: 'Erro interno.' }));
    expect(await fails(call('/fuel/sync/records', { body: {} }))).toMatchObject({ message: 'Erro interno.', status: 500, offline: false, failure: { kind: 'server', status: 500 } });
  });

  it('no navegador (sem o plugin): POST pelo fetch, com a mesma leitura da resposta', async () => {
    platform.native = false;
    fetchMock.mockResolvedValueOnce(json(401, { message: 'E-mail ou senha incorretos.' })).mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }));
    expect(await fails(call('/auth/login', { body: {} }))).toMatchObject({ message: 'E-mail ou senha incorretos.', status: 401, offline: false });
    expect(await fails(call('/auth/login', { body: {} }))).toMatchObject({ message: 'Servidor fora do ar.', status: 502, offline: true });
    expect(http.request).not.toHaveBeenCalled();
  });
});

describe('teste de conexão', () => {
  it('no Android: GET sem login pelo plugin nativo; 401 prova que o servidor foi alcançado', async () => {
    http.request.mockResolvedValue({ status: 401, data: {}, headers: {}, url: '' });
    const result = await ping();
    expect(http.request).toHaveBeenCalledWith({ url: 'https://transppass.online/api/auth/me', method: 'GET', headers: { Accept: 'application/json' }, connectTimeout: 10_000, readTimeout: 10_000 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, status: 401, url: 'https://transppass.online/api/auth/me' });
    expect(typeof result.ms).toBe('number');
  });

  it('falha: devolve o motivo e o texto cru do Android, sem lançar erro', async () => {
    http.request.mockRejectedValue(native('SocketTimeoutException', 'failed to connect to transppass.online/147.182.211.163 (port 443) after 10000ms'));
    const result = await ping();
    expect(result).toMatchObject({ ok: false, failure: { kind: 'timeout' } });
    expect(result.failure!.raw).toContain('SocketTimeoutException: failed to connect');
    expect(lastCall()).toEqual(result);
  });

  it('servidor com erro (HTTP 503)', async () => {
    http.request.mockResolvedValue({ status: 503, data: '', headers: {}, url: '' });
    expect(await ping()).toMatchObject({ ok: false, status: 503, failure: { kind: 'server', status: 503 } });
  });

  it('aparelho sem rede: sem internet', async () => {
    net.connected = false;
    http.request.mockRejectedValue(native('UnknownHostException', 'Unable to resolve host "transppass.online"'));
    expect(await ping()).toMatchObject({ ok: false, failure: { kind: 'no-network' } });
  });

  it('o Android não devolve nada: o aplicativo desiste e diz tempo esgotado', async () => {
    vi.useFakeTimers();
    http.request.mockReturnValue(new Promise(() => undefined));
    const pending = ping(10_000);
    await vi.advanceTimersByTimeAsync(11_500);
    // O texto técnico diz o tempo que o aplicativo esperou de verdade, o mesmo da frase em ms.
    expect(await pending).toMatchObject({ ok: false, ms: 11_500, failure: { kind: 'timeout', raw: 'sem resposta em 11,5 s' } });
  });
});

describe('última chamada', () => {
  it('quem acompanha recebe cada resultado', async () => {
    const seen: (boolean | undefined)[] = [];
    const stop = onLastCall((c) => seen.push(c?.ok));
    http.request.mockResolvedValueOnce({ status: 401 }).mockRejectedValueOnce(native('ConnectException', 'Connection refused'));
    await ping();
    await ping();
    stop();
    await ping().catch(() => undefined);
    expect(seen).toEqual([true, false]);
  });

  it('a falha guardada volta ao abrir o aplicativo', async () => {
    vi.resetModules();
    const saved = { at: 5, url: 'https://transppass.online/api/auth/login', ok: false, failure: { kind: 'certificate', raw: 'SSLHandshakeException: Chain validation failed' } };
    store.saved.set('conexao', saved);
    const fresh = await import('./api');
    expect(fresh.lastCall()).toBeNull();
    await fresh.loadServer();
    expect(fresh.lastCall()).toEqual(saved);
  });

  it('carregar o servidor não apaga a chamada desta sessão', async () => {
    http.request.mockResolvedValue({ status: 401 });
    const result = await ping();
    await loadServer();
    expect(lastCall()).toEqual(result);
  });
});
