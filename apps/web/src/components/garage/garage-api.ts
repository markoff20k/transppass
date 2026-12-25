import { isApiErrorBody } from '@app/shared';
import { ApiError, CLIENT_ID, api } from '@/lib/api-client';
import { tokenStorage } from '@/lib/token-storage';
import { BRAND_HEADER, brand, brandPayload } from '@/brand/brand';

const BASE_URL = import.meta.env.VITE_API_URL ? `${import.meta.env.VITE_API_URL}/api` : '/api';

/** Códigos de erro da confirmação do Líder (POST /auth/confirm e as rotas da Garagem). */
export const CONFIRM_WRONG_PASSWORD = 'CONFIRM_WRONG_PASSWORD';
export const CONFIRM_TOO_MANY_ATTEMPTS = 'CONFIRM_TOO_MANY_ATTEMPTS';
export const CONFIRM_PASSWORD_CHANGE_REQUIRED = 'CONFIRM_PASSWORD_CHANGE_REQUIRED';
export const CONFIRM_INVALID = 'CONFIRM_INVALID';

/** O erro é da senha ou do token do Líder, não da ação: aparece no campo da senha. */
export function isConfirmError(err: unknown): err is ApiError {
  return err instanceof ApiError && typeof err.body.code === 'string' && err.body.code.startsWith('CONFIRM_');
}

/**
 * POST das ações confirmadas pelo Líder.
 *
 * Não passa pelo `api.post` de propósito: lá, todo 401 é tratado como sessão vencida e
 * derruba o login. Aqui o 401 também pode ser "senha do Líder incorreta" ou "confirmação
 * expirada" (códigos CONFIRM_*), que são erros do painel: a sessão de quem está no
 * aparelho continua valendo. Um 401 sem esses códigos é o token de acesso vencido: a
 * renovação segue pelo caminho normal (uma chamada ao `api`) e o POST é refeito uma vez.
 */
export async function garagePost<T>(path: string, body: unknown): Promise<T> {
  const send = () =>
    fetch(`${BASE_URL}${path}`, {
      method: 'POST',
      headers: {
        'X-Client-Id': CLIENT_ID,
        [BRAND_HEADER]: brand.id,
        'Content-Type': 'application/json',
        ...(tokenStorage.get()?.accessToken ? { Authorization: `Bearer ${tokenStorage.get()?.accessToken}` } : {}),
      },
      body: JSON.stringify(body),
    });

  const attempt = async (): Promise<{ res: Response; payload: unknown }> => {
    let res: Response;
    try {
      res = await send();
    } catch {
      throw failure(path, 0, 'Não foi possível conectar ao servidor. Verifique sua conexão e tente novamente.');
    }
    const payload: unknown = await res.json().catch(() => null);
    // Mensagem de erro só é exibida: sai com o nome da marca desta aba.
    return { res, payload: res.ok ? payload : brandPayload(payload) };
  };

  let { res, payload } = await attempt();

  if (res.status === 401 && !(isApiErrorBody(payload) && payload.code.startsWith('CONFIRM_'))) {
    // Token de acesso vencido: o `api` renova (ou encerra a sessão, se não der) e o POST é refeito.
    await api.get('/auth/me');
    ({ res, payload } = await attempt());
  }

  if (!res.ok) {
    if (isApiErrorBody(payload)) throw new ApiError(payload);
    throw failure(path, res.status, 'O servidor está temporariamente indisponível. Tente novamente em instantes.');
  }
  return payload as T;
}

function failure(path: string, statusCode: number, message: string): ApiError {
  return new ApiError({ statusCode, code: 'UNKNOWN', message, timestamp: new Date().toISOString(), path });
}

/** O que muda na tela depois de uma ação da Garagem. */
export const GARAGE_INVALIDATES = ['garage', 'queue', 'work-orders', 'work-order', 'dashboard', 'fleet-panel', 'materials'] as const;
