import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { Network } from '@capacitor/network';
import { classifyError, serverFailure, type Failure, type LastCall } from './link';
import { readJson, writeJson } from './storage';

/**
 * Endereço da API. No celular, o de produção (ou o que foi gravado em Ajustes); no
 * navegador, o /api do Vite, que encaminha para a API de teste.
 */
export const DEFAULT_SERVER = (import.meta.env.VITE_FUEL_API as string | undefined) || 'https://transppass.online/api';

let server = Capacitor.isNativePlatform() ? DEFAULT_SERVER : '/api';

export async function loadServer(): Promise<string> {
  // A última falha de chamada fica guardada: continua em Ajustes depois de fechar o aplicativo.
  if (!last) setLast(await readJson<LastCall | null>(LAST_KEY, null));
  if (!Capacitor.isNativePlatform()) return server;
  server = await readJson<string>('server', DEFAULT_SERVER);
  return server;
}

export async function saveServer(url: string): Promise<void> {
  server = url.replace(/\/+$/, '');
  await writeJson('server', server);
}

export const currentServer = () => server;

export interface Tokens {
  accessToken: string;
  refreshToken: string;
}

// ---------------------------------------------------------------------------
// A rede do aparelho e o resultado da última chamada

export interface DeviceNetwork {
  connected: boolean;
  type: 'wifi' | 'cellular' | 'none' | 'unknown';
}

/** O que o Android diz da rede do aparelho. Sem o plugin (navegador antigo), vale como ligada. */
export async function deviceNetwork(): Promise<DeviceNetwork> {
  try {
    const s = await Network.getStatus();
    return { connected: s.connected, type: s.connectionType ?? 'unknown' };
  } catch {
    return { connected: true, type: 'unknown' };
  }
}

const LAST_KEY = 'conexao';
let last: LastCall | null = null;
const lastListeners = new Set<(c: LastCall | null) => void>();
const setLast = (c: LastCall | null) => {
  last = c;
  for (const l of lastListeners) l(last);
};

/** O resultado da última chamada ao servidor (qualquer uma: entrar, fila, lista, teste). */
export const lastCall = () => last;

/** Acompanha o resultado de cada chamada. Devolve como parar. */
export function onLastCall(l: (c: LastCall | null) => void): () => void {
  lastListeners.add(l);
  return () => lastListeners.delete(l);
}

function note(c: LastCall): void {
  // Só a falha (e a primeira chamada boa depois dela) vai para o armazenamento do aparelho.
  const keep = !c.ok || (last != null && !last.ok);
  setLast(c);
  if (keep) void writeJson(LAST_KEY, c).catch(() => undefined);
}

/**
 * Erro que a API explicou (mensagem para a pessoa) ou chamada sem resposta (offline = true).
 * `failure` diz o motivo: sem internet, tempo esgotado, endereço não encontrado, conexão
 * recusada, certificado recusado ou servidor com erro.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
    readonly offline = false,
    readonly failure: Failure | null = null,
  ) {
    super(message);
  }
}

interface CallOptions {
  method?: 'GET' | 'POST' | 'PATCH';
  body?: unknown;
  token?: string | null;
  timeoutMs?: number;
}

/** Chamada que não teve resposta: classifica o erro e guarda o motivo, quando foi e para qual endereço. */
async function failed(err: unknown, url: string, started: number, timedOut: boolean): Promise<LastCall & { failure: Failure }> {
  const ms = Date.now() - started;
  const failure = classifyError(err, (await deviceNetwork()).connected, timedOut);
  const result = { at: Date.now(), url, ok: false, ms, failure };
  note(result);
  return result;
}

/** "sem resposta em 11,5 s": o tempo que o aplicativo esperou de verdade, igual ao que a tela mostra em ms. */
const gaveUp = (started: number) => new Error(`sem resposta em ${((Date.now() - started) / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s`);

interface Reply {
  status: number;
  payload: unknown;
}

const parse = (text: string): unknown => {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
};

/**
 * Envia a chamada e espera a resposta.
 *
 * No Android, POST e PATCH saem pelo plugin nativo. Chamado pelo `fetch`, o plugin vai sem prazo
 * nenhum e não ouve o `signal`: em rede que engole os pacotes, a chamada não volta nunca. Por isso
 * o aplicativo chama o plugin direto, com os mesmos dados que o `fetch` mandaria, mais o prazo de
 * conexão e o de leitura: quem corta a chamada é o próprio Android, e o erro dele chega inteiro.
 * GET (e tudo no navegador) segue pelo `fetch`, que respeita o `signal`.
 */
async function send(url: string, o: CallOptions, timeoutMs: number, signal: AbortSignal): Promise<Reply> {
  const method = o.method ?? (o.body === undefined ? 'GET' : 'POST');
  if (Capacitor.isNativePlatform() && method !== 'GET') {
    const r = await CapacitorHttp.request({
      url,
      method,
      headers: {
        accept: 'application/json',
        ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      },
      // Com 'content-type' JSON, o Android grava o texto de `data` como está (o `dataType` nem é lido).
      ...(o.body !== undefined ? { data: JSON.stringify(o.body) } : {}),
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    });
    return { status: r.status, payload: typeof r.data === 'string' ? parse(r.data) : (r.data ?? null) };
  }
  const res = await fetch(url, {
    method,
    headers: {
      Accept: 'application/json',
      ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
    },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
    signal,
  });
  return { status: res.status, payload: res.status === 204 ? null : parse(await res.text()) };
}

export async function call<T>(path: string, o: CallOptions = {}): Promise<T> {
  const ctrl = new AbortController();
  const url = `${server}${path}`;
  const started = Date.now();
  const timeoutMs = o.timeoutMs ?? 20_000;
  const viaPlugin = Capacitor.isNativePlatform() && (o.method ?? (o.body === undefined ? 'GET' : 'POST')) !== 'GET';
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reply: Reply;
  try {
    // Pelo plugin, quem corta é o Android (conexão + leitura). O aplicativo só desiste bem depois
    // disso, por segurança (a busca do endereço não entra no prazo do Android): assim ele não larga
    // uma chamada que o servidor ainda vai responder, como a renovação do acesso ou a troca de senha.
    reply = await Promise.race([
      send(url, o, timeoutMs, ctrl.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            timedOut = true;
            ctrl.abort();
            reject(gaveUp(started));
          },
          viaPlugin ? timeoutMs * 2 + 5_000 : timeoutMs,
        );
      }),
    ]);
  } catch (err) {
    const { failure } = await failed(err, url, started, timedOut);
    throw new ApiError(failure.kind === 'no-network' ? 'Sem internet.' : 'Sem resposta do servidor.', 0, null, true, failure);
  } finally {
    clearTimeout(timer);
  }
  const { status, payload } = reply;
  note({ at: Date.now(), url, ok: status < 500, status, ms: Date.now() - started, ...(status >= 500 ? { failure: serverFailure(status) } : {}) });
  if (status === 204) return undefined as T;
  if (status < 200 || status >= 300) {
    const p = (payload ?? {}) as { message?: unknown; code?: unknown };
    const message = Array.isArray(p.message) ? String(p.message[0]) : typeof p.message === 'string' ? p.message : null;
    // 502/503/504 do proxy: o servidor está fora do ar, como falta de sinal para a fila.
    const down = status >= 502 && !message;
    throw new ApiError(
      message ?? (down ? 'Servidor fora do ar.' : `O servidor não aceitou o pedido. Tente novamente; se continuar, avise o PCM da garagem (código ${status}).`),
      status,
      typeof p.code === 'string' ? p.code : null,
      down,
      status >= 500 ? serverFailure(status) : null,
    );
  }
  return payload as T;
}

/** A rota por onde sobe cada abastecimento (src/app.tsx) e por onde o diagnóstico testa o envio grande. */
export const RECORDS_PATH = '/fuel/sync/records';

/**
 * Envio de teste do diagnóstico ("Envio grande"): um POST pelo MESMO caminho do envio de verdade
 * (a função `send` acima: no Android, o plugin nativo com prazo de conexão e de leitura), para a
 * rota dos abastecimentos, sem login e sem cabeçalho de autorização.
 *
 * O corpo é só enchimento ({ diagnostico, enchimento: "000…" }): não tem `clientId`, assinatura,
 * carro nem litros. A API valida o corpo antes de qualquer gravação e responde 422 ("Dados
 * inválidos"): nada é gravado, e o 422 prova que um corpo daquele tamanho chegou até a API.
 * Quando o servidor recusa pelo tamanho, vem 413 ou a conexão é cortada no meio.
 *
 * Não passa pelo `call`: o resultado não mexe na "última chamada" nem no selo do cabeçalho.
 */
export async function uploadProbe(bytes: number, timeoutMs: number): Promise<{ status: number }> {
  const head = { diagnostico: 'envio-grande' };
  const overhead = JSON.stringify({ ...head, enchimento: '' }).length;
  const body = { ...head, enchimento: '0'.repeat(Math.max(0, bytes - overhead)) };
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = Date.now();
  try {
    const reply = await Promise.race([
      send(`${server}${RECORDS_PATH}`, { body }, timeoutMs, ctrl.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ctrl.abort();
          reject(gaveUp(started));
        }, timeoutMs * 2 + 5_000);
      }),
    ]);
    return { status: reply.status };
  } finally {
    clearTimeout(timer);
  }
}

/** Rota do teste de conexão: só leitura, sem login. Qualquer resposta HTTP (401 aqui) prova que o servidor foi alcançado. */
export const PING_PATH = '/auth/me';

/**
 * Teste de conexão: uma chamada simples, sem login, que não grava nada. Devolve (e guarda) o
 * resultado com o tempo. No Android sai direto pelo plugin nativo, que devolve a exceção do
 * sistema (classe e texto); o GET pelo WebView só diria "Failed to fetch".
 */
export async function ping(timeoutMs = 10_000): Promise<LastCall> {
  const url = `${server}${PING_PATH}`;
  const started = Date.now();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ctrl = new AbortController();
    const request: Promise<number> = Capacitor.isNativePlatform()
      ? CapacitorHttp.request({ url, method: 'GET', headers: { Accept: 'application/json' }, connectTimeout: timeoutMs, readTimeout: timeoutMs }).then((r) => r.status)
      : fetch(url, { headers: { Accept: 'application/json' }, signal: ctrl.signal }).then((r) => r.status);
    // O prazo do Android não cobre a busca do endereço (DNS): o aplicativo também conta o tempo.
    const status = await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          ctrl.abort();
          reject(gaveUp(started));
        }, timeoutMs + 1_500);
      }),
    ]);
    const result: LastCall = { at: Date.now(), url, ok: status < 500, status, ms: Date.now() - started, ...(status >= 500 ? { failure: serverFailure(status) } : {}) };
    note(result);
    return result;
  } catch (err) {
    return await failed(err, url, started, timedOut);
  } finally {
    clearTimeout(timer);
  }
}

/** Chamada com login: renova o acesso uma vez quando ele venceu e grava os tokens novos. */
export async function authed<T>(path: string, tokens: Tokens, save: (t: Tokens) => Promise<void>, o: Omit<CallOptions, 'token'> = {}): Promise<T> {
  try {
    return await call<T>(path, { ...o, token: tokens.accessToken });
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 401) throw err;
    const fresh = await call<{ accessToken: string; refreshToken: string }>('/auth/refresh', { body: { refreshToken: tokens.refreshToken } });
    await save({ accessToken: fresh.accessToken, refreshToken: fresh.refreshToken });
    return call<T>(path, { ...o, token: fresh.accessToken });
  }
}
