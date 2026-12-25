import { PASSWORD_CHANGE_REQUIRED, isApiErrorBody, type ApiErrorBody } from '@app/shared';
import { BRAND_HEADER, brand, brandPayload, brandText } from '@/brand/brand';
import { tokenStorage } from './token-storage';

const BASE_URL = import.meta.env.VITE_API_URL ? `${import.meta.env.VITE_API_URL}/api` : '/api';

export class ApiError extends Error {
  constructor(readonly body: ApiErrorBody) {
    super(body.message);
    this.name = 'ApiError';
  }

  /** Erros de validacao por campo, prontos para o react-hook-form. */
  get fields() {
    return this.body.fields;
  }
}

type RequestOptions = Omit<RequestInit, 'body'> & {
  body?: unknown;
  /** Rotas publicas (login/register) nao devem carregar o Authorization. */
  skipAuth?: boolean;
};

let refreshInFlight: Promise<boolean> | null = null;

/** Servidor inalcançável (rede caiu, API desligada) ou indisponível (502/503/504, ou 5xx sem corpo da API). */
export const SERVER_UNREACHABLE = 'SERVER_UNREACHABLE';
export const SERVER_DOWN = 'SERVER_DOWN';

function serverError(path: string, statusCode: number): ApiError {
  return new ApiError({
    statusCode,
    code: statusCode === 0 ? SERVER_UNREACHABLE : SERVER_DOWN,
    message:
      statusCode === 0
        ? 'Não foi possível conectar ao servidor. Verifique sua conexão e tente novamente em instantes.'
        : 'O servidor está temporariamente indisponível. Tente novamente em instantes.',
    timestamp: new Date().toISOString(),
    path,
  });
}

/** fetch que transforma a falha de rede (TypeError) em erro legível; o cancelamento segue como está. */
/** Id desta aba: vai em cada chamada, para o aviso ao vivo da própria gravação não voltar para ela. */
export const CLIENT_ID = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `t${Date.now()}${Math.random().toString(36).slice(2)}`;

async function request(path: string, init: RequestInit): Promise<Response> {
  try {
    // Toda chamada diz de qual marca veio (X-Brand): a API redige nomes e links para ela.
    // `new Headers` aceita objeto, lista de pares ou outra instância: nada do chamador se perde.
    const headers = new Headers(init.headers);
    if (!headers.has(BRAND_HEADER)) headers.set(BRAND_HEADER, brand.id);
    return await fetch(`${BASE_URL}${path}`, { ...init, headers });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw serverError(path, 0);
  }
}

/** Resposta de erro que não veio da API (o proxy ou o balanceador respondeu no lugar dela). */
function isServerDown(res: Response, payload: unknown): boolean {
  // 502/504 são sempre do proxy. Um 503 com o corpo de erro da API é a própria API explicando o que
  // não deu (ex.: a ia.Transppass não conseguiu redigir): a mensagem dela vale mais que o genérico.
  if (res.status === 502 || res.status === 504) return true;
  return res.status >= 500 && !isApiErrorBody(payload);
}

/**
 * Rotas cujo corpo é só texto para ler (IA, sininho, avisos, recomendações): o que foi gravado
 * antes, ou por rotina sem pedido, sai com o nome da marca desta aba. Cadastro e formulário ficam
 * de fora de propósito: o que a tela carrega para editar volta para o banco como veio.
 */
const BRAND_TEXT_PATHS = /^\/(ia|notifications|live|actions|pendencias|garage\/advice|dashboard\/notices|metrics\/board)(\/|\?|$)/;

/** Corpo de erro da API com a mensagem no nome da marca desta aba (mensagem só é exibida). */
function brandError(payload: ApiErrorBody): ApiErrorBody {
  return { ...payload, message: brandText(payload.message) };
}

type SessionListener = () => void;
const sessionListeners = new Set<SessionListener>();

/**
 * Chamado quando um 401 nao pode ser recuperado pelo refresh (token expirado,
 * revogado ou o servidor nao o reconhece mais). Quem assina — o AuthProvider —
 * derruba o usuario em memoria e a rota protegida leva ao login.
 */
export function onSessionExpired(listener: SessionListener): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

function sessionExpired() {
  tokenStorage.clear();
  for (const l of sessionListeners) l();
}

const passwordListeners = new Set<SessionListener>();

/**
 * A API recusou a chamada porque a conta está com senha provisória
 * (PASSWORD_CHANGE_REQUIRED). Acontece quando a sessão já estava aberta
 * quando a conta foi marcada — administrador deu senha nova, carga da lista
 * de funcionários, API atualizada no meio do uso. Quem assina — o
 * AuthProvider — recarrega a conta e a rota protegida leva ao primeiro acesso.
 */
export function onPasswordChangeRequired(listener: SessionListener): () => void {
  passwordListeners.add(listener);
  return () => {
    passwordListeners.delete(listener);
  };
}

async function refreshTokens(): Promise<boolean> {
  const refreshToken = tokenStorage.get()?.refreshToken;
  if (!refreshToken) return false;

  // Varias requisicoes 401 simultaneas compartilham um unico refresh.
  refreshInFlight ??= (async () => {
    try {
      const res = await request('/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });
      // Servidor indisponível não é sessão vencida: mantém os tokens e avisa; só o "não" da API desloga.
      if (res.status >= 500) throw serverError('/auth/refresh', res.status);
      if (!res.ok) {
        tokenStorage.clear();
        return false;
      }
      tokenStorage.set(await res.json());
      return true;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

export async function apiFetch<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { body, skipAuth, headers, ...init } = options;

  const send = async (): Promise<Response> => {
    const accessToken = tokenStorage.get()?.accessToken;
    return request(path, {
      ...init,
      headers: {
        'X-Client-Id': CLIENT_ID,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(!skipAuth && accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  };

  let res = await send();

  if (res.status === 401 && !skipAuth) {
    if (await refreshTokens()) res = await send();
    // Sem refresh possivel, ou 401 mesmo depois dele: a sessao acabou. Vale
    // tambem quando outra aba ja limpou os tokens e esta ainda tem o usuario
    // em memoria: sem isto a tela fica viva mostrando "Unauthorized".
    if (res.status === 401) sessionExpired();
  }

  if (res.status === 204) return undefined as T;

  const payload = await res.json().catch(() => null);

  if (!res.ok) {
    if (isServerDown(res, payload)) throw serverError(path, res.status);
    if (isApiErrorBody(payload) && payload.code === PASSWORD_CHANGE_REQUIRED) {
      for (const l of passwordListeners) l();
    }
    throw new ApiError(
      isApiErrorBody(payload)
        ? brandError(payload)
        : {
            statusCode: res.status,
            code: 'UNKNOWN',
            message: 'O servidor respondeu de um jeito inesperado. Tente novamente em instantes.',
            timestamp: new Date().toISOString(),
            path,
          },
    );
  }

  return (BRAND_TEXT_PATHS.test(path) ? brandPayload(payload) : payload) as T;
}

/** Arquivo protegido (foto do abastecimento): mesma sessão e mesmo refresh, a resposta vem como Blob. */
export async function apiBlob(path: string): Promise<Blob> {
  const send = () => {
    const accessToken = tokenStorage.get()?.accessToken;
    return request(path, { headers: { 'X-Client-Id': CLIENT_ID, ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) } });
  };
  let res = await send();
  if (res.status === 401 && (await refreshTokens())) res = await send();
  if (!res.ok) throw serverError(path, res.status);
  return res.blob();
}

export const api = {
  get: <T>(path: string, o?: RequestOptions) => apiFetch<T>(path, { ...o, method: 'GET' }),
  post: <T>(path: string, body?: unknown, o?: RequestOptions) =>
    apiFetch<T>(path, { ...o, method: 'POST', body }),
  patch: <T>(path: string, body?: unknown, o?: RequestOptions) =>
    apiFetch<T>(path, { ...o, method: 'PATCH', body }),
  put: <T>(path: string, body?: unknown, o?: RequestOptions) =>
    apiFetch<T>(path, { ...o, method: 'PUT', body }),
  delete: <T>(path: string, o?: RequestOptions) => apiFetch<T>(path, { ...o, method: 'DELETE' }),
};

/**
 * Chamada que responde em Server-Sent Events (a ia.Transppass, por POST; os avisos
 * ao vivo, por GET). Mesma sessão e mesmo refresh do apiFetch; cada evento `data:`
 * vira uma chamada de onEvent.
 * Resolve quando o servidor encerra; rejeita com ApiError em erro HTTP.
 */
export async function apiEventStream<E>(
  path: string,
  body: unknown,
  handlers: { onEvent: (event: E) => void; signal?: AbortSignal; method?: 'GET' | 'POST' },
): Promise<void> {
  const send = async (): Promise<Response> => {
    const accessToken = tokenStorage.get()?.accessToken;
    const method = handlers.method ?? 'POST';
    return request(path, {
      method,
      headers: {
        'X-Client-Id': CLIENT_ID,
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        Accept: 'text/event-stream',
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
      signal: handlers.signal,
    });
  };
  let res = await send();
  if (res.status === 401) {
    if (await refreshTokens()) res = await send();
    if (res.status === 401) sessionExpired();
  }
  if (!res.ok || !res.body) {
    const payload = await res.json().catch(() => null);
    if (isServerDown(res, payload)) throw serverError(path, res.status);
    throw new ApiError(
      isApiErrorBody(payload)
        ? brandError(payload)
        : { statusCode: res.status, code: 'UNKNOWN', message: 'O servidor respondeu de um jeito inesperado. Tente novamente em instantes.', timestamp: new Date().toISOString(), path },
    );
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        try {
          handlers.onEvent(brandPayload(JSON.parse(raw) as E));
        } catch {
          /* linha parcial ou comentário: ignora */
        }
      }
    }
  }
}
