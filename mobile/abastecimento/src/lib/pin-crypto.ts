/**
 * O PIN sem sinal. Ao entrar com a senha, o servidor confere o PIN e entrega uma chave
 * (segredo do HMAC) deste celular para esta pessoa. O celular guarda essa chave cifrada
 * com o PIN (PBKDF2 → AES-GCM): sem o PIN certo ela não abre, e o AES-GCM acusa o PIN
 * errado. Cada envio vai assinado com a chave; o servidor confere a assinatura.
 */

const ITERATIONS = 150_000;
const enc = new TextEncoder();

export interface SealedKey {
  salt: string;
  iv: string;
  cipher: string;
}

const toB64 = (buf: ArrayBuffer | Uint8Array): string => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};
const fromB64 = (b64: string): Uint8Array<ArrayBuffer> => {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};

async function pinKey(pin: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITERATIONS },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function sealSecret(secretB64: string, pin: string): Promise<SealedKey> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await pinKey(pin, salt);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, fromB64(secretB64));
  return { salt: toB64(salt), iv: toB64(iv), cipher: toB64(cipher) };
}

/** O segredo em base64; null quando o PIN está errado. */
export async function openSecret(sealed: SealedKey, pin: string): Promise<string | null> {
  try {
    const key = await pinKey(pin, fromB64(sealed.salt));
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(sealed.iv) }, key, fromB64(sealed.cipher));
    return toB64(plain);
  } catch {
    return null;
  }
}

export async function hmac(secretB64: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', fromB64(secretB64), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toB64(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}

export const uuid = (): string => crypto.randomUUID();
