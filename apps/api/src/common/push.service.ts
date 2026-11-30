import { Injectable, Logger } from '@nestjs/common';
import webpush from 'web-push';
import { PrismaService } from '../prisma/prisma.service';

export interface PushMessage {
  title: string;
  body: string;
  href: string | null;
  severity: string;
  tag: string;
}

/**
 * Aviso no celular com o sistema fechado (Web Push). Liga com as chaves VAPID no
 * .env (npm run avisos:chaves -w apps/api); sem elas o recurso fica desligado e o
 * perfil não oferece a opção. Aparelho que o navegador deu por encerrado (404/410)
 * sai da lista sozinho.
 */
@Injectable()
export class PushService {
  private readonly log = new Logger('Push');
  readonly publicKey: string | null;

  constructor(private readonly prisma: PrismaService) {
    const pub = process.env.VAPID_PUBLIC_KEY?.trim();
    const priv = process.env.VAPID_PRIVATE_KEY?.trim();
    if (pub && priv) {
      webpush.setVapidDetails(process.env.VAPID_SUBJECT?.trim() || 'mailto:pcm@transppass.com.br', pub, priv);
      this.publicKey = pub;
    } else {
      this.publicKey = null;
    }
  }

  get enabled(): boolean {
    return this.publicKey !== null;
  }

  async subscribe(userId: string, input: { endpoint: string; keys: { p256dh: string; auth: string } }, userAgent: string | null): Promise<void> {
    await this.prisma.pushSubscription.upsert({
      where: { endpoint: input.endpoint },
      create: { userId, endpoint: input.endpoint, p256dh: input.keys.p256dh, auth: input.keys.auth, userAgent: userAgent?.slice(0, 255) ?? null },
      update: { userId, p256dh: input.keys.p256dh, auth: input.keys.auth, userAgent: userAgent?.slice(0, 255) ?? null },
    });
  }

  async unsubscribe(userId: string, endpoint: string): Promise<void> {
    await this.prisma.pushSubscription.deleteMany({ where: { userId, endpoint } });
  }

  /** Manda a mensagem a todos os aparelhos das pessoas; falha de um aparelho não para os outros. */
  async send(userIds: string[], message: PushMessage): Promise<void> {
    if (!this.enabled || userIds.length === 0) return;
    const subs = await this.prisma.pushSubscription.findMany({ where: { userId: { in: userIds } } });
    const payload = JSON.stringify(message);
    await Promise.all(
      subs.map(async (s) => {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 3600, urgency: message.severity === 'critical' ? 'high' : 'normal' });
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) await this.prisma.pushSubscription.delete({ where: { id: s.id } }).catch(() => undefined);
          else this.log.warn(`aviso no celular falhou (${status ?? 'sem status'})`);
        }
      }),
    );
  }
}
