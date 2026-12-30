import { Inject, Injectable, Logger } from '@nestjs/common';
import { WHATSAPP_CONFIG, type WhatsappConfig } from './whatsapp.config';
import { maskPhone } from './whatsapp-phone';

/** Quanto se espera por uma resposta da Cloud API antes de desistir. */
export const SEND_TIMEOUT_MS = 10_000;
/** A pausa antes da única nova tentativa, quando a Meta devolve erro 5xx. */
export const RETRY_DELAY_MS = 800;

/** O `fetch` da plataforma; trocável nos testes. */
export const WHATSAPP_FETCH = Symbol('WHATSAPP_FETCH');
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/**
 * O cliente da Cloud API do WhatsApp (ponto "messages" da Graph API): mensagem de texto livre e
 * marcação de lida. Texto livre só é entregue dentro da janela de atendimento (24 horas depois da
 * última mensagem da pessoa); este canal só responde a quem acabou de escrever, então está sempre
 * dentro dela. O token vai só no cabeçalho e nunca entra em log.
 */
@Injectable()
export class WhatsappSenderService {
  private readonly log = new Logger('WhatsApp');

  constructor(
    @Inject(WHATSAPP_CONFIG) private readonly config: WhatsappConfig | null,
    @Inject(WHATSAPP_FETCH) private readonly fetcher: FetchLike,
  ) {}

  /** Envia uma mensagem de texto. Devolve se a Meta aceitou; nunca lança. */
  sendText(to: string, body: string): Promise<boolean> {
    return this.post({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body } }, `texto para ${maskPhone(to)}`);
  }

  /** Envia várias mensagens em ordem; para na primeira que falhar. */
  async sendTexts(to: string, bodies: readonly string[]): Promise<boolean> {
    for (const body of bodies) {
      if (!(await this.sendText(to, body))) return false;
    }
    return true;
  }

  /** Marca a mensagem recebida como lida (os dois tiques azuis). Falha aqui não impede a resposta. */
  markRead(messageId: string): Promise<boolean> {
    return this.post({ messaging_product: 'whatsapp', status: 'read', message_id: messageId }, 'marcar como lida');
  }

  private async post(payload: Record<string, unknown>, what: string): Promise<boolean> {
    const cfg = this.config;
    if (!cfg) return false;
    const url = `https://graph.facebook.com/${cfg.graphVersion}/${cfg.phoneNumberId}/messages`;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), SEND_TIMEOUT_MS);
      try {
        const res = await this.fetcher(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.accessToken}` },
          body: JSON.stringify(payload),
          signal: abort.signal,
        });
        if (res.ok) return true;
        const detail = this.scrub(await res.text().catch(() => ''));
        if (res.status >= 500 && attempt === 1) {
          this.log.warn(`${what}: a Meta respondeu ${res.status}; nova tentativa`);
          await sleep(RETRY_DELAY_MS);
          continue;
        }
        this.log.error(`${what}: a Meta recusou (${res.status}) ${detail}`);
        return false;
      } catch (err) {
        // Falha de rede ou tempo esgotado: não repete (a mensagem pode ter saído e chegaria em dobro).
        this.log.error(`${what}: sem resposta da Meta (${this.scrub(err instanceof Error ? err.message : String(err))})`);
        return false;
      } finally {
        clearTimeout(timer);
      }
    }
    return false;
  }

  /** O texto de erro que vai para o log: curto e sem o token, venha de onde vier. */
  private scrub(text: string): string {
    const token = this.config?.accessToken;
    const clean = token ? text.split(token).join('[token]') : text;
    return clean.replace(/Bearer\s+\S+/gi, 'Bearer [token]').slice(0, 300);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
