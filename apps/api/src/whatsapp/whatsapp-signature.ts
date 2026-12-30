import { createHmac, timingSafeEqual } from 'node:crypto';
import { json, type RequestHandler } from 'express';

/** O caminho do webhook, já com o prefixo global da API. */
export const WHATSAPP_WEBHOOK_PATH = '/api/whatsapp/webhook';

/** O pedido do webhook com o corpo como chegou, byte a byte. */
export interface RawBodyRequest {
  rawBody?: Buffer;
}

/**
 * Leitor do corpo só para o webhook do WhatsApp: guarda os bytes como chegaram (a assinatura da
 * Meta é calculada sobre eles; o JSON já interpretado não serve) e limita o tamanho a 3 MB, o
 * teto dos avisos da Meta. Entra no main.ts antes do leitor geral, que pula o corpo já lido.
 */
export function whatsappBodyParser(): RequestHandler {
  return json({
    limit: '3mb',
    type: () => true,
    verify: (req, _res, buf) => {
      (req as unknown as RawBodyRequest).rawBody = Buffer.from(buf);
    },
  });
}

/** A assinatura que a Meta manda em X-Hub-Signature-256 para um corpo: "sha256=" + HMAC-SHA256 em hexadecimal. */
export function signatureOf(rawBody: Buffer | string, appSecret: string): string {
  return `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
}

/** Confere o cabeçalho X-Hub-Signature-256 contra o corpo cru, em tempo constante. Sem corpo ou sem cabeçalho, não passa. */
export function isSignatureValid(rawBody: Buffer | undefined, header: unknown, appSecret: string): boolean {
  const given = Array.isArray(header) ? header[0] : header;
  if (!rawBody || typeof given !== 'string' || !appSecret) return false;
  const expected = Buffer.from(signatureOf(rawBody, appSecret), 'utf8');
  const got = Buffer.from(given.trim().toLowerCase(), 'utf8');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Comparação em tempo constante de dois textos (o texto de verificação do webhook). */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}
