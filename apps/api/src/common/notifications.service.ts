import { Injectable, Logger } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import type { Notification, Prisma } from '@prisma/client';
import type { AlertSeverity, NotificationInbox, NotificationItem } from '@app/shared';
import { userPreferencesSchema } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { LiveService } from '../live/live.service';
import { PushService } from './push.service';

type Tx = Prisma.TransactionClient | PrismaService;

export interface NotifyInput {
  role?: UserRole;
  userId?: string;
  title: string;
  body: string;
  entity?: string;
  entityId?: string;
  severity?: AlertSeverity;
  kind?: string;
  href?: string | null;
  pendingId?: string;
}

/** A caixa guarda uma semana: aviso mais velho que isso já virou histórico. */
const INBOX_DAYS = 7;
const INBOX_MAX = 60;

/** Para onde leva um aviso avulso (sem href gravado), conforme o perfil de quem abre. */
export function hrefFor(n: Pick<Notification, 'entity' | 'entityId' | 'href'>, role: UserRole): string | null {
  if (n.href) return n.href;
  if (n.entity === 'WorkOrder' && n.entityId) return role === UserRole.LIMPEZA ? '/limpeza' : `/os/${n.entityId}`;
  if (n.entity === 'QueueEntry') return '/fila';
  if (n.entity === 'MaterialRequest' || n.entity === 'PartWaiting') return '/estoque';
  if (n.entity === 'ReplacementDemand') return '/plantao';
  if (n.entity === 'ScheduledMaintenance') return '/preventiva';
  return null;
}

/**
 * RF-09 / RN-16 — "toda comunicação vira registro".
 *
 * O PRD é explícito: o Plantão recebe cada previsão automaticamente, sem
 * telefone. Notificar é parte da transação que muda o estado, não um efeito
 * colateral opcional — por isso os métodos aceitam o cliente da transação.
 *
 * A entrega vem depois: passado o commit, o aviso vai ao vivo às telas abertas
 * de quem deve recebê-lo (toast) e aos celulares cadastrados. Cada pessoa marca
 * como lido só para si (NotificationRead).
 */
@Injectable()
export class NotificationsService {
  private readonly log = new Logger('Avisos');

  constructor(
    private readonly prisma: PrismaService,
    private readonly live: LiveService,
    private readonly push: PushService,
  ) {}

  async notify(tx: Tx, input: NotifyInput): Promise<void> {
    await this.notifyMany(tx, [input]);
  }

  async notifyMany(tx: Tx, inputs: NotifyInput[], client: string | null = null): Promise<string[]> {
    if (inputs.length === 0) return [];
    const ids: string[] = [];
    for (const i of inputs) {
      const row = await tx.notification.create({
        data: {
          role: i.role,
          userId: i.userId,
          title: i.title.slice(0, 160),
          body: i.body.slice(0, 800),
          entity: i.entity,
          entityId: i.entityId,
          severity: i.severity ?? 'info',
          kind: i.kind,
          href: i.href ?? null,
          pendingId: i.pendingId,
        },
        select: { id: true },
      });
      ids.push(row.id);
    }
    // Dentro de uma transação o aviso ainda não existe para os outros: entrega depois do commit.
    // Se a transação desfez, a releitura não acha nada e nada sai.
    if (tx === this.prisma) void this.dispatch(ids, client);
    else this.dispatchLater(ids, client);
    return ids;
  }

  private dispatchLater(ids: string[], client: string | null, attempt = 0): void {
    setTimeout(
      () => {
        void this.dispatch(ids, client).then((missing) => {
          if (missing.length && attempt < 2) this.dispatchLater(missing, client, attempt + 1);
        });
      },
      attempt === 0 ? 300 : 2_500,
    );
  }

  /** Entrega ao vivo e no celular; devolve os ids que ainda não estavam gravados. */
  async dispatch(ids: string[], client: string | null): Promise<string[]> {
    try {
      const rows = await this.prisma.notification.findMany({ where: { id: { in: ids } } });
      for (const n of rows) {
        this.live.deliver({
          userId: n.userId,
          role: n.userId ? null : n.role,
          payload: { type: 'notification', client, notification: this.toItem(n, n.role ?? UserRole.ADMIN, false) },
        });
        await this.pushTo(n);
      }
      const found = new Set(rows.map((r) => r.id));
      return ids.filter((id) => !found.has(id));
    } catch (err) {
      this.log.warn(`entrega falhou: ${(err as Error).message}`);
      return [];
    }
  }

  /** Celulares de quem recebe: respeita o sininho desligado e os tipos silenciados (crítico sempre passa). */
  private async pushTo(n: Notification): Promise<void> {
    if (!this.push.enabled || n.severity === 'good') return;
    const users = await this.prisma.user.findMany({
      where: { isActive: true, ...(n.userId ? { id: n.userId } : { role: n.role ?? undefined }), pushSubscriptions: { some: {} } },
      select: { id: true, role: true, preferences: true },
    });
    const targets = users.filter((u) => {
      const prefs = userPreferencesSchema.safeParse(u.preferences ?? {});
      if (!prefs.success) return true;
      if (!prefs.data.notifications) return false;
      return !(n.kind && n.severity !== 'critical' && prefs.data.mutedKinds.includes(n.kind));
    });
    if (targets.length === 0) return;
    await this.push.send(
      targets.map((u) => u.id),
      { title: n.title, body: n.body, href: hrefFor(n, targets[0]!.role), severity: n.severity, tag: n.pendingId ?? n.id },
    );
  }

  /**
   * Previsão de retorno mudou: quem cobre a linha precisa saber sem perguntar.
   * O Plantão trabalha com a janela em contagem, então uma previsão desatualizada
   * custa reserva parada ou linha descoberta.
   */
  async notifyForecastChange(
    tx: Tx,
    vehicleCode: string,
    entityId: string,
    estimatedCompletionAt: Date | null,
  ): Promise<void> {
    const quando = estimatedCompletionAt
      ? estimatedCompletionAt.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
      : 'sem previsão';

    await this.notifyMany(tx, [
      {
        role: UserRole.PLANTAO,
        title: `Previsão de retorno do carro ${vehicleCode} mudou`,
        body: `Nova previsão de conclusão: ${quando}.`,
        entity: 'QueueEntry',
        entityId,
      },
      {
        role: UserRole.CCO,
        title: `Previsão de retorno do carro ${vehicleCode} mudou`,
        body: `Nova previsão de conclusão: ${quando}.`,
        entity: 'QueueEntry',
        entityId,
      },
    ]);
  }

  /** O que a pessoa enxerga: o que é dela e o do time, desde que entrou, sem pendência já resolvida. */
  private visibleTo(userId: string, role: UserRole, createdAt: Date): Prisma.NotificationWhereInput {
    const from = new Date(Math.max(createdAt.getTime(), Date.now() - INBOX_DAYS * 86_400_000));
    return {
      OR: [{ userId }, { userId: null, role }],
      createdAt: { gte: from },
      AND: [{ OR: [{ pendingId: null }, { pending: { resolvedAt: null } }] }],
    };
  }

  async markRead(id: string, userId: string, role: UserRole): Promise<void> {
    const n = await this.prisma.notification.findFirst({ where: { id, OR: [{ userId }, { userId: null, role }] }, select: { id: true, pendingId: true } });
    if (!n) return;
    await this.prisma.notificationRead.upsert({
      where: { notificationId_userId: { notificationId: id, userId } },
      create: { notificationId: id, userId },
      update: {},
    });
    // Abrir o aviso de uma espera é ver a espera.
    if (n.pendingId) await this.markPendingSeen(n.pendingId, userId, role);
  }

  /** "Já vi" a espera: marca a visita e lê os avisos dela que a pessoa recebeu. */
  async markPendingSeen(pendingId: string, userId: string, role: UserRole): Promise<void> {
    await this.prisma.pendingView.upsert({
      where: { pendingId_userId: { pendingId, userId } },
      create: { pendingId, userId },
      update: { seenAt: new Date() },
    });
    const unread = await this.prisma.notification.findMany({
      where: { pendingId, OR: [{ userId }, { userId: null, role }], readAt: null, reads: { none: { userId } } },
      select: { id: true },
    });
    if (unread.length) await this.prisma.notificationRead.createMany({ data: unread.map((r) => ({ notificationId: r.id, userId })), skipDuplicates: true });
  }

  async markAllRead(userId: string, role: UserRole): Promise<{ marked: number }> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { createdAt: true } });
    const unread = await this.prisma.notification.findMany({
      where: { ...this.visibleTo(userId, role, user.createdAt), readAt: null, reads: { none: { userId } } },
      select: { id: true },
    });
    if (unread.length) await this.prisma.notificationRead.createMany({ data: unread.map((n) => ({ notificationId: n.id, userId })), skipDuplicates: true });
    return { marked: unread.length };
  }

  /** Caixa do usuário: o que é dele mais o que é do perfil dele, cada leitura só dele. */
  async inbox(userId: string, role: UserRole, onlyUnread = false): Promise<NotificationInbox> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { createdAt: true } });
    const where = this.visibleTo(userId, role, user.createdAt);
    const [rows, unread] = await Promise.all([
      this.prisma.notification.findMany({
        where: { ...where, ...(onlyUnread ? { readAt: null, reads: { none: { userId } } } : {}) },
        orderBy: { createdAt: 'desc' },
        take: INBOX_MAX,
        include: { reads: { where: { userId }, select: { readAt: true } } },
      }),
      this.prisma.notification.count({ where: { ...where, readAt: null, reads: { none: { userId } } } }),
    ]);
    // readAt é a leitura de antes da leitura por pessoa: o que alguém já tinha lido continua lido.
    return { items: rows.map((n) => this.toItem(n, role, n.reads.length > 0 || n.readAt !== null)), unread };
  }

  private toItem(n: Notification, role: UserRole, read: boolean): NotificationItem {
    return {
      id: n.id,
      title: n.title,
      body: n.body,
      severity: (n.severity as AlertSeverity) ?? 'info',
      kind: n.kind,
      href: hrefFor(n, role),
      entity: n.entity,
      entityId: n.entityId,
      pendingId: n.pendingId,
      createdAt: n.createdAt.toISOString(),
      read,
    };
  }
}
