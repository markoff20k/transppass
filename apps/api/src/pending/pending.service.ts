import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { UserRole } from '@prisma/client';
import type { Pending, Prisma } from '@prisma/client';
import { debounceTime, filter, Subscription } from 'rxjs';
import { PENDING_KIND_LABELS, type AlertSeverity, type PendingInbox, type PendingItem, type PendingKind, type ResponseStat, type ResponseTimes } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { LiveService } from '../live/live.service';
import { NotificationsService, type NotifyInput } from '../common/notifications.service';
import { PENDING_CATALOG, SEES_ALL, severityAt } from './pending.catalog';
import { PendingRules, type DerivedPending } from './pending.rules';

/** Áreas do canal ao vivo que não mudam nenhuma espera (evita o reconciliador acordar a si mesmo). */
const IGNORED_AREAS = new Set(['pendencias', 'notifications', 'live']);
/** Acima disto, os novos de um time numa mesma rodada viram um aviso só. */
const GROUP_OVER = 3;
/** Na primeira rodada do processo, espera mais velha que isto entra sem aviso (API reiniciada). */
const BOOT_SILENT_MIN = 30;
const ROLE_LABEL: Record<UserRole, string> = {
  ADMIN: 'Administrador',
  PCM: 'PCM',
  CCO: 'CCO',
  PLANTAO: 'Plantão',
  SOCORRO: 'Socorro',
  MANUTENCAO: 'Manutenção',
  MECANICO: 'Mecânicos',
  INSPETOR: 'Inspeção',
  ESTOQUE: 'Almoxarifado',
  LIMPEZA: 'Limpeza',
  GESTAO: 'Gestão',
  ABASTECEDOR: 'Abastecimento',
};
const RANK: Record<string, number> = { critical: 0, warning: 1, info: 2, good: 3 };

interface Computed extends DerivedPending {
  severity: AlertSeverity;
  dueAt: Date;
}

/**
 * Reconciliador das pendências: lê o estado real (PendingRules), compara com as
 * esperas abertas e grava a diferença — abre o que começou, atualiza o texto e a
 * gravidade, fecha o que se resolveu e escala o que passou do prazo. Roda a cada
 * gravação (canal ao vivo, com folga de 800 ms) e a cada minuto (o tempo também
 * muda gravidade). Cada espera nova avisa o time; o prazo estourado avisa também
 * quem está acima.
 */
@Injectable()
export class PendingService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Pendencias');
  private sub?: Subscription;
  private running = false;
  private again: { client: string | null } | null = null;
  private firstRun = true;

  constructor(
    private readonly prisma: PrismaService,
    private readonly rules: PendingRules,
    private readonly live: LiveService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    this.sub = this.live.stream
      .pipe(
        filter((c) => !IGNORED_AREAS.has(c.area)),
        debounceTime(800),
      )
      .subscribe((c) => void this.sync(c.client));
    setTimeout(() => void this.sync(null), 5_000);
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
  }

  @Cron(CronExpression.EVERY_MINUTE, { name: 'sync-pendings' })
  tick(): Promise<void> {
    return this.sync(null);
  }

  /** Uma rodada por vez; pedido no meio da rodada vira mais uma rodada logo depois. */
  async sync(client: string | null): Promise<void> {
    if (this.running) {
      this.again = { client };
      return;
    }
    this.running = true;
    try {
      await this.reconcile(client);
    } catch (err) {
      this.log.warn(`reconciliação falhou: ${(err as Error).message}`);
    } finally {
      this.running = false;
      const next = this.again;
      this.again = null;
      if (next) void this.sync(next.client);
    }
  }

  private compute(d: DerivedPending, now: Date): Computed {
    const rule = PENDING_CATALOG[d.kind];
    const dueAt = d.dueAt ?? new Date(d.since.getTime() + rule.slaMin * 60_000);
    return { ...d, dueAt, severity: severityAt(rule, d.since, dueAt, now, d.floor) };
  }

  private async reconcile(client: string | null): Promise<void> {
    const now = new Date();
    const derived = new Map<string, Computed>();
    for (const d of await this.rules.derive(now)) derived.set(d.key, this.compute(d, now));
    const boot = this.firstRun;
    this.firstRun = false;

    const changed = await this.prisma.$transaction(
      async (tx) => {
        // Duas APIs no ar: só uma reconcilia por vez.
        const lock = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('pendings')) AS locked`;
        if (!lock[0]?.locked) return false;
        const open = await tx.pending.findMany({ where: { resolvedAt: null } });
        const empty = open.length === 0 && (await tx.pending.count()) === 0;
        const byKey = new Map(open.map((p) => [p.key, p]));
        const created: Pending[] = [];
        const escalated: Pending[] = [];
        const bornLate: Pending[] = [];
        let touched = 0;

        for (const p of open) {
          if (derived.has(p.key)) continue;
          await tx.pending.update({ where: { id: p.id }, data: { resolvedAt: now } });
          touched += 1;
        }
        for (const d of derived.values()) {
          const overdue = now >= d.dueAt;
          const existing = byKey.get(d.key);
          const data = {
            severity: d.severity,
            title: d.title.slice(0, 200),
            detail: d.detail?.slice(0, 400) ?? null,
            vehicleCode: d.vehicleCode,
            href: d.href,
            dueAt: d.dueAt,
          };
          if (!existing) {
            const silent = empty || (boot && now.getTime() - d.since.getTime() > BOOT_SILENT_MIN * 60_000);
            const row = await tx.pending.create({
              data: {
                ...data,
                key: d.key,
                kind: d.kind,
                teams: PENDING_CATALOG[d.kind].teams,
                userId: d.userId ?? null,
                entity: d.entity,
                entityId: d.entityId,
                since: d.since,
                openedAt: now,
                // Já nasce fora do prazo: conta como escalada, mas o aviso de abertura já diz isso.
                escalatedAt: overdue ? now : null,
              },
            });
            touched += 1;
            if (!silent) created.push(row);
            if (!silent && overdue) bornLate.push(row);
            continue;
          }
          const differs =
            existing.severity !== data.severity ||
            existing.title !== data.title ||
            existing.detail !== data.detail ||
            existing.vehicleCode !== data.vehicleCode ||
            existing.href !== data.href ||
            existing.dueAt.getTime() !== data.dueAt.getTime();
          const escalate = overdue && !existing.escalatedAt;
          if (differs || escalate) {
            const row = await tx.pending.update({ where: { id: existing.id }, data: { ...data, ...(escalate ? { escalatedAt: now } : {}) } });
            touched += 1;
            if (escalate) escalated.push(row);
          }
        }

        const notes = [...this.openingNotes(created), ...this.escalationNotes(escalated, true), ...this.escalationNotes(bornLate, false)];
        if (notes.length) await this.notifications.notifyMany(tx, notes, client);
        return touched > 0;
      },
      { timeout: 30_000 },
    );
    if (changed) this.live.emit('pendencias', client);
  }

  /** Aviso de abertura: um por espera, ou um só por time quando chegam muitas juntas. */
  private openingNotes(rows: Pending[]): NotifyInput[] {
    const notes: NotifyInput[] = [];
    const byRole = new Map<UserRole, Pending[]>();
    for (const p of rows) {
      if (p.userId) {
        notes.push(this.noteFor(p, { userId: p.userId }));
        continue;
      }
      for (const role of p.teams) byRole.set(role, [...(byRole.get(role) ?? []), p]);
    }
    for (const [role, list] of byRole) {
      if (list.length <= GROUP_OVER) {
        for (const p of list) notes.push(this.noteFor(p, { role }));
        continue;
      }
      const sorted = [...list].sort((a, b) => RANK[a.severity]! - RANK[b.severity]!);
      notes.push({
        role,
        title: `${list.length} novos itens aguardando ${ROLE_LABEL[role]}`,
        body: sorted.slice(0, 4).map((p) => p.title).join(' · ') + (list.length > 4 ? ` · e mais ${list.length - 4}` : ''),
        severity: sorted[0]!.severity as AlertSeverity,
        href: sorted[0]!.href,
      });
    }
    return notes;
  }

  /** Prazo estourado: o time fica sabendo de novo, agora crítico, e quem está acima também. */
  private escalationNotes(rows: Pending[], toTeam: boolean): NotifyInput[] {
    const notes: NotifyInput[] = [];
    for (const p of rows) {
      const rule = PENDING_CATALOG[p.kind as PendingKind];
      // "Carro 407: pronto para liberar" vira "Carro 407 fora do prazo: pronto para liberar".
      const car = /^(Carro \S+?):\s(.*)$/.exec(p.title);
      const late = car ? `${car[1]} fora do prazo: ${car[2]}` : `Fora do prazo: ${p.title}`;
      const targets = p.userId ? [{ userId: p.userId }] : p.teams.map((role) => ({ role }));
      if (toTeam) for (const t of targets) notes.push({ ...this.noteFor(p, t), title: late, severity: 'critical' });
      for (const role of rule.escalateTo) {
        if (p.teams.includes(role)) continue;
        notes.push({ ...this.noteFor(p, { role }), title: `${late} (${ROLE_LABEL[p.teams[0]!]})`, severity: 'critical' });
      }
    }
    return notes;
  }

  private noteFor(p: Pending, target: { role?: UserRole; userId?: string }): NotifyInput {
    return {
      ...target,
      title: p.title,
      body: p.detail ?? PENDING_KIND_LABELS[p.kind as PendingKind],
      severity: p.severity as AlertSeverity,
      kind: p.kind,
      href: p.href,
      entity: p.entity ?? undefined,
      entityId: p.entityId ?? undefined,
      pendingId: p.id,
    };
  }

  // --- leitura ---------------------------------------------------------------------------

  private visible(p: Pending, userId: string, role: UserRole): boolean {
    if (SEES_ALL.includes(role)) return true;
    if (p.userId) return p.userId === userId || this.escalatedTo(p, role);
    return p.teams.includes(role) || this.escalatedTo(p, role);
  }

  private escalatedTo(p: Pending, role: UserRole): boolean {
    return Boolean(p.escalatedAt) && PENDING_CATALOG[p.kind as PendingKind]?.escalateTo.includes(role);
  }

  /** "Aguardando" do sininho: as esperas do time da pessoa, as dela e as que escalaram para ela. */
  async inbox(userId: string, role: UserRole): Promise<PendingInbox> {
    const now = new Date();
    const open = await this.prisma.pending.findMany({
      where: { resolvedAt: null },
      include: { views: { where: { userId }, select: { seenAt: true } } },
    });
    const items = open
      .filter((p) => this.visible(p, userId, role))
      .map((p) => this.toItem(p, now, p.views[0]?.seenAt ?? null))
      .sort((a, b) => Number(b.overdue) - Number(a.overdue) || RANK[a.severity]! - RANK[b.severity]! || a.since.localeCompare(b.since));
    const teams = SEES_ALL.includes(role) ? (Object.keys(ROLE_LABEL) as UserRole[]).filter((r) => r !== UserRole.ADMIN) : [role];
    return { items, teams, generatedAt: now.toISOString() };
  }

  /** Pode abrir a espera quem a vê no sininho. */
  async canSee(id: string, userId: string, role: UserRole): Promise<boolean> {
    const p = await this.prisma.pending.findUnique({ where: { id } });
    return Boolean(p && this.visible(p, userId, role));
  }

  private toItem(p: Pending, now: Date, seenAt: Date | null): PendingItem {
    return {
      id: p.id,
      kind: p.kind as PendingKind,
      teams: p.teams,
      severity: p.severity as AlertSeverity,
      title: p.title,
      detail: p.detail,
      vehicleCode: p.vehicleCode,
      href: p.href,
      since: p.since.toISOString(),
      dueAt: p.dueAt.toISOString(),
      openedAt: p.openedAt.toISOString(),
      escalatedAt: p.escalatedAt?.toISOString() ?? null,
      overdue: now >= p.dueAt,
      seen: Boolean(seenAt && seenAt >= (p.escalatedAt ?? p.openedAt)),
    };
  }

  /**
   * Tempo de resposta por time e por tipo no período: quantas esperas abriram, quantas
   * fecharam, mediana e média do tempo de espera (do começo à resolução), parcela
   * resolvida dentro do prazo, escaladas, e o retrato de agora (abertas e atrasadas).
   */
  async responseTimes(from: Date, to: Date): Promise<ResponseTimes> {
    const now = new Date();
    const inRange = (d: Date | null) => Boolean(d && d >= from && d < to);
    const where: Prisma.PendingWhereInput = {
      OR: [{ openedAt: { gte: from, lt: to } }, { resolvedAt: { gte: from, lt: to } }, { escalatedAt: { gte: from, lt: to } }, { resolvedAt: null }],
    };
    const rows = await this.prisma.pending.findMany({
      where,
      select: { kind: true, teams: true, since: true, openedAt: true, resolvedAt: true, dueAt: true, escalatedAt: true },
    });
    const stat = (key: string, label: string, list: typeof rows): ResponseStat => {
      const resolved = list.filter((p) => inRange(p.resolvedAt));
      const minutes = resolved.map((p) => Math.max(0, (p.resolvedAt!.getTime() - p.since.getTime()) / 60_000)).sort((a, b) => a - b);
      const mid = minutes.length ? (minutes.length % 2 ? minutes[(minutes.length - 1) / 2]! : (minutes[minutes.length / 2 - 1]! + minutes[minutes.length / 2]!) / 2) : null;
      const open = list.filter((p) => !p.resolvedAt);
      return {
        key,
        label,
        opened: list.filter((p) => inRange(p.openedAt)).length,
        resolved: resolved.length,
        medianMinutes: mid === null ? null : Math.round(mid),
        avgMinutes: minutes.length ? Math.round(minutes.reduce((s, m) => s + m, 0) / minutes.length) : null,
        withinSla: resolved.length ? resolved.filter((p) => p.resolvedAt! <= p.dueAt).length / resolved.length : null,
        escalated: list.filter((p) => inRange(p.escalatedAt)).length,
        openNow: open.length,
        overdueNow: open.filter((p) => now >= p.dueAt).length,
      };
    };
    const owner = (p: (typeof rows)[number]) => p.teams[0] ?? UserRole.PCM;
    const teamKeys = [...new Set(rows.map(owner))];
    const kindKeys = [...new Set(rows.map((p) => p.kind as PendingKind))];
    const teams = teamKeys.map((t) => stat(t, ROLE_LABEL[t], rows.filter((p) => owner(p) === t))).sort((a, b) => b.opened + b.openNow - (a.opened + a.openNow));
    const kinds = kindKeys
      .map((k) => ({ ...stat(k, PENDING_KIND_LABELS[k] ?? k, rows.filter((p) => p.kind === k)), team: PENDING_CATALOG[k]?.teams[0] ?? UserRole.PCM }))
      .sort((a, b) => b.opened + b.openNow - (a.opened + a.openNow));
    return { from: from.toISOString(), to: to.toISOString(), total: stat('total', 'Todas as equipes', rows), teams, kinds };
  }
}
