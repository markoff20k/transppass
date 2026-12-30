import type { ConfigService } from '@nestjs/config';

/** A versão da Graph API usada quando WHATSAPP_GRAPH_VERSION não vem (a corrente em 29/12/2026). */
export const DEFAULT_GRAPH_VERSION = 'v27.0';

/** O provedor da configuração do canal: `null` quando o canal está desligado. */
export const WHATSAPP_CONFIG = Symbol('WHATSAPP_CONFIG');

export interface WhatsappConfig {
  /** Token de acesso do usuário de sistema (permanente). Nunca vai para log. */
  accessToken: string;
  /** O identificador do número da empresa na Cloud API. */
  phoneNumberId: string;
  /** O texto combinado com a Meta para o aperto de mão do webhook. */
  verifyToken: string;
  /** O segredo do aplicativo da Meta, que assina cada aviso do webhook. */
  appSecret: string;
  graphVersion: string;
  /** URL pública do web, para o link da Mesa de análise; null quando não há. */
  webUrl: string | null;
}

/**
 * O canal só liga com as quatro variáveis: token, número, texto de verificação e segredo do
 * aplicativo. Faltando qualquer uma, fica desligado e o webhook responde 404.
 */
export function whatsappConfigFrom(config: Pick<ConfigService, 'get'>): WhatsappConfig | null {
  const get = (name: string) => (config.get<string>(name) ?? '').trim();
  const accessToken = get('WHATSAPP_ACCESS_TOKEN');
  const phoneNumberId = get('WHATSAPP_PHONE_NUMBER_ID');
  const verifyToken = get('WHATSAPP_VERIFY_TOKEN');
  const appSecret = get('WHATSAPP_APP_SECRET');
  if (!accessToken || !phoneNumberId || !verifyToken || !appSecret) return null;
  const version = get('WHATSAPP_GRAPH_VERSION');
  // O link usa a mesma URL pública dos links de e-mail (APP_URL); só vale https ou http completos.
  const web = get('WHATSAPP_WEB_URL') || get('APP_URL');
  return {
    accessToken,
    phoneNumberId,
    verifyToken,
    appSecret,
    graphVersion: /^v\d+\.\d+$/.test(version) ? version : DEFAULT_GRAPH_VERSION,
    webUrl: /^https?:\/\/\S+$/.test(web) ? web.replace(/\/+$/, '') : null,
  };
}

/** Quais das variáveis obrigatórias faltam (só os nomes), para o aviso de subida. */
export function missingWhatsappVars(config: Pick<ConfigService, 'get'>): string[] {
  return ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET'].filter((n) => !(config.get<string>(n) ?? '').trim());
}
