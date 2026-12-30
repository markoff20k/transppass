import { z } from 'zod';

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().url(),
  JWT_ACCESS_SECRET: z.string().min(16, 'JWT_ACCESS_SECRET muito curto'),
  JWT_REFRESH_SECRET: z.string().min(16, 'JWT_REFRESH_SECRET muito curto'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL: z.string().default('7d'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  /** URL pública do front, usada nos links de e-mail. Padrão: a primeira origem do CORS. */
  APP_URL: z.string().url().optional(),
  /** smtp://user:senha@host:587 — sem isso o sistema não envia e-mail e o admin passa o link à mão. */
  SMTP_URL: z.string().optional(),
  /** Aviso no celular (Web Push): chaves VAPID geradas por `npm run avisos:chaves -w apps/api`. Sem elas, desligado. */
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().optional(),
  /** Liga o simulador de demonstração: a garagem anda sozinha a cada 5 minutos. */
  DEMO_SIMULATOR: z.enum(['true', 'false']).default('false'),
  /** Fator de aceleração do simulador (tempos de espera divididos por ele). 1 = tempo real. */
  DEMO_SPEED: z.coerce.number().positive().default(1),
  /** Ignora o horário de operação (útil para testar de madrugada). */
  DEMO_ALL_HOURS: z.enum(['true', 'false']).default('false'),
  MAIL_FROM: z.string().optional(),
  /** ia.Transppass: chave da Anthropic. Sem ela (e sem IA_PROVIDER=fake) o agente fica desligado. */
  ANTHROPIC_API_KEY: z.string().optional(),
  /** anthropic (padrão quando há chave) | fake (provedor simulado, para desenvolvimento e QA) | off. */
  IA_PROVIDER: z.enum(['anthropic', 'fake', 'off']).optional(),
  /** Modelo do agente. */
  IA_MODEL: z.string().default('claude-opus-5-5'),
  /** Hora (0–23) em que a leitura do mês é redigida pelo modelo, todo dia. */
  IA_READING_HOUR: z.coerce.number().int().min(0).max(23).default(3),
  /** Aplicativo de abastecimento: pasta das fotos (em produção, um volume próprio). */
  FUEL_PHOTO_DIR: z.string().optional(),
  /** Bombas de diesel da garagem, separadas por vírgula. */
  FUEL_PUMPS: z.string().default('1,2,3'),
  /**
   * ia.Transppass pelo WhatsApp (Cloud API oficial da Meta). O canal só liga com as quatro primeiras;
   * sem elas fica desligado e o webhook responde 404.
   */
  /** Token de acesso do usuário de sistema (permanente). */
  WHATSAPP_ACCESS_TOKEN: z.string().optional(),
  /** Identificador do número da empresa na Cloud API (não é o telefone). */
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
  /** Texto escolhido por nós e repetido no painel da Meta, para o aperto de mão do webhook. */
  WHATSAPP_VERIFY_TOKEN: z.string().optional(),
  /** Segredo do aplicativo da Meta: assina cada aviso do webhook (X-Hub-Signature-256). */
  WHATSAPP_APP_SECRET: z.string().optional(),
  /** Versão da Graph API (ex.: v27.0). Sem ela vale a padrão do código. */
  WHATSAPP_GRAPH_VERSION: z.string().optional(),
  /** URL pública do web para o link da Mesa de análise. Sem ela vale APP_URL. */
  WHATSAPP_WEB_URL: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;
