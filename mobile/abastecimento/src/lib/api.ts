import { Capacitor } from '@capacitor/core';
import { readJson, writeJson } from './storage';

/**
 * Endereço da API. No celular, o de produção (ou o que foi gravado em Ajustes); no
 * navegador, o /api do Vite, que encaminha para a API de teste.
 */
export const DEFAULT_SERVER = (import.meta.env.VITE_FUEL_API as string | undefined) || 'https://transppass.online/api';

let server = Capacitor.isNativePlatform() ? DEFAULT_SERVER : '/api';

export async function loadServer(): Promise<string> {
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

/** Erro que a API explicou (mensagem para a pessoa) ou falta de sinal (offline = true). */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
    readonly offline = false,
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

export async function call<T>(path: string, o: CallOptions = {}): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), o.timeoutMs ?? 20_000);
  let res: Response;
  try {
    res = await fetch(`${server}${path}`, {
      method: o.method ?? (o.body === undefined ? 'GET' : 'POST'),
      headers: {
        Accept: 'application/json',
        ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
      },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
      signal: ctrl.signal,
    });
  } catch {
    throw new ApiError('Sem sinal com o servidor.', 0, null, true);
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const p = (payload ?? {}) as { message?: unknown; code?: unknown };
    const message = Array.isArray(p.message) ? String(p.message[0]) : typeof p.message === 'string' ? p.message : null;
    // 502/503/504 do proxy: o servidor está fora do ar, como falta de sinal para a fila.
    const down = res.status >= 502 && !message;
    throw new ApiError(message ?? (down ? 'Servidor fora do ar.' : `Erro ${res.status} no servidor.`), res.status, typeof p.code === 'string' ? p.code : null, down);
  }
  return payload as T;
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
