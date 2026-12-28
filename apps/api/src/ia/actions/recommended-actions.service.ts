import { BadRequestException, Inject, Injectable, Logger, NotFoundException, type OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma, ScheduleStatus, UserRole, WorkOrderStatus, WorkOrderType } from '@prisma/client';
import { z } from 'zod';
import {
  RECOMMENDATIONS_DISMISS_DAYS,
  RECOMMENDATIONS_REFRESH_HOURS,
  scheduleDay,
  scheduleStartInstant,
  type ConfirmRecommendedActionInput,
  type DismissRecommendedActionInput,
  type RecommendedAction,
  type RecommendedActionKind,
  type RecommendedActionPart,
  type RecommendedActionResultItem,
  type RecommendedActions,
  type RecommendedActionsBaseline,
  type RecommendedActionStatus,
} from '@app/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { LiveService } from '../../live/live.service';
import { AuditService } from '../../common/audit.service';
import { iaName } from '../../common/brand';
import { NotificationsService } from '../../common/notifications.service';
import { CriticalCarsService } from '../../dashboard/critical-cars.service';
import { PreventiveBurndownService, scopeSum } from '../../dashboard/preventive-burndown.service';
import { SchedulingService } from '../../scheduling/scheduling.service';
import { WorkOrdersService } from '../../work-orders/work-orders.service';
import { FLEET_UNIVERSE } from '../../dashboard/fleet-group';
import { daySpan, inDays, spDayOf } from '../../common/schedule-day-range';
import { classifyFoundDefect, FOUND_DEFECT_FAMILIES, type FoundDefectFamilyKey } from '../../dashboard/found-defects';
import { STREET_RULE_SHORT } from '../street-guard';
import { addDays, REINCIDENCE_WINDOW_DAYS, reincidenceByVehicle, type BreakdownRecord } from '../../dashboard/critical-cars';
import { costSideSql } from '../../dashboard/maintenance-cost-sql';
import { IA_PROVIDER, type IaProvider } from '../ia-provider';
import { recommend, spanDays, summaryOf, type Candidate, type CarShare, type EngineCar, type EngineFamily, type EngineInput, type EngineParts } from './recommend';

/** Quanto tempo a ação feita ou dispensada fica fora da lista, por tipo (peça: avisa de novo em uma semana). */
const SUPPRESS_DAYS: Record<RecommendedActionKind, number> = {
  SEIZE: RECOMMENDATIONS_DISMISS_DAYS,
  ADVANCE: RECOMMENDATIONS_DISMISS_DAYS,
  INSPECT: RECOMMENDATIONS_DISMISS_DAYS,
  CAMPAIGN: RECOMMENDATIONS_DISMISS_DAYS,
  PARTS: 7,
};
/** Feitas e dispensadas que a tela ainda mostra, em dias. */
const RECENT_DAYS = 7;
/** Preventivas que contam para a peça antecipada: até tantos dias à frente. */
const PARTS_DAYS = 7;
const DAY_MS = 86_400_000;
const BREAKDOWN_KINDS = ['A', 'S', 'T'];

/** O que fica gravado em `payload`: a ação inteira menos o que tem coluna própria. */
interface StoredPayload {
  button: string;
  vehicles: RecommendedAction['vehicles'];
  steps: string[];
  detail: RecommendedAction['detail'];
  shares: CarShare[];
  targets?: Candidate['targets'];
  facts: Record<string, unknown>;
}

const writtenSchema = z.object({
  acoes: z
    .array(z.object({ key: z.string(), titulo: z.string().trim().min(8).max(110), motivo: z.string().trim().min(10).max(240) }))
    .max(12),
});

/** Dia civil de São Paulo (UTC−3, sem horário de verão). */
const brtDay = (d: Date) => new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
const brtStart = (iso: string) => new Date(`${iso}T00:00:00-03:00`);

/** Os números de um texto, normalizados ("1.234,5" → "1234.5"), para conferir o que a IA escreveu. */
export function numbersIn(text: string): string[] {
  return (text.match(/\d[\d.,]*\d|\d/g) ?? []).map((n) => {
    const t = n.replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.');
    return String(Number(t));
  });
}

/** Palavras que a tela nunca mostra (sistema de origem, fornecedor ou modelo da IA). */
const FORBIDDEN = /\b(jb|erp|anthropic|claude|gpt|openai|modelo de linguagem)\b/i;

/**
 * O texto da IA só entra se cada número dele já está nos fatos ou no texto das regras, e se
 * não cita nada proibido. Senão, fica o texto das regras.
 */
export function acceptWritten(rule: { title: string; reason: string; facts: Record<string, unknown> }, written: { titulo: string; motivo: string }): boolean {
  if (FORBIDDEN.test(written.titulo) || FORBIDDEN.test(written.motivo)) return false;
  const allowed = new Set([...numbersIn(JSON.stringify(rule.facts)), ...numbersIn(rule.title), ...numbersIn(rule.reason), '30', '90', '7']);
  return [...numbersIn(written.titulo), ...numbersIn(written.motivo)].every((n) => allowed.has(n));
}

/**
 * Ações recomendadas: a cada 2 h (e no botão Atualizar) o sistema relê a frota dos últimos 90
 * dias, acha as ações, calcula o ganho e grava; a ia.Transppass reescreve título e motivo em
 * linguagem simples, sem mudar número. Na confirmação, a ação dispara o fluxo de sempre
 * (Encaixar preventiva, Nova OS, parada programada, aviso ao Almoxarifado) em nome de quem
 * confirmou.
 */
@Injectable()
export class RecommendedActionsService implements OnApplicationBootstrap {
  private readonly log = new Logger('Ações recomendadas');
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly live: LiveService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly criticalCars: CriticalCarsService,
    private readonly burndown: PreventiveBurndownService,
    private readonly scheduling: SchedulingService,
    private readonly workOrders: WorkOrdersService,
    @Inject(IA_PROVIDER) private readonly provider: IaProvider | null,
  ) {}

  /** Ao subir a API: se a última análise tem mais de 2 h, roda uma (sem segurar a subida). */
  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test' || process.env.ACTIONS_DISABLED === 'true') return;
    setTimeout(() => {
      void (async () => {
        const last = await this.prisma.recommendedActionRun.findFirst({ orderBy: { at: 'desc' }, select: { at: true } }).catch(() => null);
        if (!last || Date.now() - last.at.getTime() >= RECOMMENDATIONS_REFRESH_HOURS * 3_600_000) await this.refresh().catch(() => undefined);
      })();
    }, 30_000);
  }

  @Cron('5 */2 * * *', { name: 'recommended-actions' })
  async scheduled(): Promise<void> {
    if (process.env.ACTIONS_DISABLED === 'true') return;
    await this.refresh().catch(() => undefined);
  }

  /** Roda a análise; quem pedir enquanto ela roda espera a mesma. */
  refresh(): Promise<void> {
    if (!this.inFlight) {
      this.inFlight = this.run()
        .catch((err: unknown) => {
          this.log.error(`análise falhou: ${err instanceof Error ? err.message : String(err)}`);
          throw err;
        })
        .finally(() => {
          this.inFlight = null;
        });
    }
    return this.inFlight;
  }

  // --- Leitura ------------------------------------------------------------------------------

  async list(): Promise<RecommendedActions> {
    const run = await this.prisma.recommendedActionRun.findFirst({ orderBy: { at: 'desc' } });
    if (!run) return { status: 'never', generatedAt: null, nextAt: null, running: this.inFlight !== null, writtenBy: null, baseline: null, summary: null, items: [], recent: [] };
    const since = new Date(Date.now() - RECENT_DAYS * DAY_MS);
    const [open, recent] = await Promise.all([
      this.prisma.recommendedAction.findMany({ where: { status: 'OPEN' }, orderBy: [{ rank: 'asc' }, { generatedAt: 'desc' }] }),
      this.prisma.recommendedAction.findMany({ where: { status: { in: ['DONE', 'DISMISSED'] }, decidedAt: { gte: since } }, orderBy: { decidedAt: 'desc' }, take: 20 }),
    ]);
    const userIds = [...new Set(recent.map((r) => r.decidedById).filter((x): x is string => !!x))];
    const users = userIds.length ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
    const names = new Map(users.map((u) => [u.id, u.name]));
    const baseline = run.baseline as unknown as RecommendedActionsBaseline;
    const items = open.map((r) => this.toAction(r, names));
    const base = { from: baseline.from, to: baseline.to, km: baseline.km, breakdowns: baseline.breakdowns, correctiveCost: (baseline.correctiveMonth * spanDays(baseline.from, baseline.to)) / 30 };
    return {
      status: 'ready',
      generatedAt: run.at.toISOString(),
      nextAt: nextRun(run.at).toISOString(),
      running: this.inFlight !== null,
      writtenBy: run.writtenBy === 'ia' ? 'ia' : 'rules',
      baseline,
      summary: items.length ? summaryOf(open.map((r) => ({ shares: (r.payload as unknown as StoredPayload).shares ?? [] })), base) : null,
      items,
      recent: recent.map((r) => this.toAction(r, names)),
    };
  }

  private toAction(r: Prisma.RecommendedActionGetPayload<object>, names: Map<string, string>): RecommendedAction {
    const p = r.payload as unknown as StoredPayload;
    return {
      id: r.id,
      kind: r.kind as RecommendedActionKind,
      status: r.status as RecommendedActionStatus,
      rank: r.rank,
      title: r.title,
      reason: r.reason,
      button: p.button,
      vehicles: p.vehicles,
      steps: p.steps,
      gain: r.gain as unknown as RecommendedAction['gain'],
      detail: p.detail,
      writtenBy: r.writtenBy === 'ia' ? 'ia' : 'rules',
      generatedAt: r.generatedAt.toISOString(),
      decidedAt: r.decidedAt?.toISOString() ?? null,
      decidedByName: r.decidedById ? (names.get(r.decidedById) ?? null) : null,
      dismissReason: r.dismissReason,
      result: (r.result as unknown as RecommendedActionResultItem[] | null) ?? null,
    };
  }

  // --- Análise ------------------------------------------------------------------------------

  private async run(): Promise<void> {
    const started = Date.now();
    const now = new Date();
    // Feitas ou dispensadas há pouco ficam fora antes da ordem (não ocupam lugar na lista).
    const longest = Math.max(...Object.values(SUPPRESS_DAYS));
    const decided = await this.prisma.recommendedAction.findMany({
      where: { status: { in: ['DONE', 'DISMISSED'] }, decidedAt: { gte: new Date(now.getTime() - longest * DAY_MS) } },
      select: { key: true, kind: true, decidedAt: true },
    });
    const exclude = decided.filter((e) => e.decidedAt && now.getTime() - e.decidedAt.getTime() < SUPPRESS_DAYS[e.kind as RecommendedActionKind] * DAY_MS).map((e) => e.key);
    const input = { ...(await this.gather(now)), exclude };
    const candidates = recommend(input);
    const written = await this.write(candidates);
    const shown = candidates;
    const days = spanDays(input.baseline.from, input.baseline.to);
    const baseline: RecommendedActionsBaseline = {
      from: input.baseline.from,
      to: input.baseline.to,
      km: Math.round(input.baseline.km),
      breakdowns: input.baseline.breakdowns,
      mkbf: input.baseline.breakdowns > 0 ? Math.round(input.baseline.km / input.baseline.breakdowns) : null,
      correctiveMonth: days > 0 ? Math.round((input.baseline.correctiveCost * 30) / days) : 0,
    };
    const writtenBy = shown.some((c) => written.has(c.key)) ? 'ia' : 'rules';

    await this.prisma.$transaction(async (tx) => {
      // O que estava aberto e a análise não achou mais (ou que voltou a ficar fora) expira.
      await tx.recommendedAction.updateMany({ where: { status: 'OPEN', key: { notIn: shown.map((c) => c.key) } }, data: { status: 'EXPIRED' } });
      for (const [i, c] of shown.entries()) {
        const w = written.get(c.key);
        const payload: StoredPayload = { button: c.button, vehicles: c.vehicles, steps: c.steps, detail: c.detail, shares: c.shares, targets: c.targets, facts: c.facts };
        const data = {
          kind: c.kind,
          status: 'OPEN',
          rank: i + 1,
          title: (w?.titulo ?? c.title).slice(0, 200),
          reason: (w?.motivo ?? c.reason).slice(0, 400),
          payload: payload as unknown as Prisma.InputJsonValue,
          gain: c.gain as unknown as Prisma.InputJsonValue,
          writtenBy: w ? 'ia' : 'rules',
          generatedAt: now,
          decidedAt: null,
          decidedById: null,
          dismissReason: null,
          result: Prisma.DbNull,
        };
        await tx.recommendedAction.upsert({ where: { key: c.key }, create: { key: c.key, ...data }, update: data });
      }
      await tx.recommendedActionRun.create({ data: { at: now, baseline: baseline as unknown as Prisma.InputJsonValue, actions: shown.length, writtenBy } });
    });
    this.live.emit('actions');
    this.log.log(`${shown.length} ação(ões) aberta(s) de ${candidates.length} candidata(s), ${writtenBy === 'ia' ? `redigidas pela ${iaName()}` : 'texto das regras'}, em ${Math.round((Date.now() - started) / 100) / 10}s`);
  }

  /** Os números da frota nos últimos 90 dias e o que está aberto agora. */
  async gather(now: Date): Promise<EngineInput> {
    const cc = await this.criticalCars.criticalCars({ limit: 5000 });
    const { from, to } = cc.used;
    const [vehicles, openOrders, range, timeline] = await Promise.all([
      this.prisma.vehicle.findMany({
        where: { ...FLEET_UNIVERSE, isActive: true },
        select: { id: true, code: true, ccoPrefix: true, model: true, manufacturer: true, technology: true },
      }),
      this.prisma.workOrder.findMany({
        where: { status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] }, originWorkOrderId: null, type: { not: WorkOrderType.CLEANING } },
        orderBy: { openedAt: 'desc' },
        select: { id: true, code: true, vehicleId: true },
      }),
      this.burndown.range(now),
      this.scheduling.timeline(now),
    ]);
    const rowOf = new Map(cc.ranking.map((r) => [r.vehicleId, r]));
    const openOf = new Map<string, { id: string; code: string }>();
    for (const w of openOrders) if (!openOf.has(w.vehicleId)) openOf.set(w.vehicleId, { id: w.id, code: w.code });
    const cars: EngineCar[] = vehicles.map((v) => {
      const r = rowOf.get(v.id);
      const tech = v.technology === 'EBUS' ? 'Elétrico' : 'Diesel';
      const model = v.model?.trim() || null;
      return {
        vehicleId: v.id,
        code: v.code,
        ccoPrefix: v.ccoPrefix,
        model: model ? `${model} · ${tech}` : tech,
        groupKey: model ? `${model.toUpperCase()}|${v.technology}` : null,
        groupLabel: model ? `do modelo ${model}` : null,
        breakdowns: r?.breakdowns ?? 0,
        km: r?.km ?? 0,
        correctiveCost: r?.correctiveCost ?? 0,
        openWorkOrder: openOf.get(v.id) ?? null,
      };
    });
    const ids = new Set(cars.map((c) => c.vehicleId));
    const families = await this.families(from, to, ids);
    const parts = await this.parts(now, timeline);
    // A duração do pacote que vence em cada carro: a soma das tarefas dele, como em Preventivas para encaixar.
    const packageIds = [...new Set(timeline.flatMap((t) => (t.nextPackageId && ids.has(t.vehicleId) ? [t.nextPackageId] : [])))];
    const tasks = packageIds.length
      ? await this.prisma.maintenanceTask.findMany({ where: { packageId: { in: packageIds } }, select: { packageId: true, estimatedMinutes: true } })
      : [];
    const minutesOf = (packageId: string | null) =>
      packageId ? scopeSum(tasks.filter((t) => t.packageId === packageId).map((t) => ({ minutes: t.estimatedMinutes }))).minutes : null;
    const today = brtDay(now);
    return {
      baseline: { from, to, km: cc.km, breakdowns: cc.totals.breakdowns, correctiveCost: cc.totals.correctiveCost },
      cars,
      families,
      range: range.items
        .filter((r) => ids.has(r.vehicleId))
        .map((r) => ({
          vehicleId: r.vehicleId,
          packageId: r.packageId,
          packageName: r.packageName,
          triggerKm: r.triggerKm,
          kmToTrigger: r.kmToTrigger,
          seizeInto: r.seizeInto,
          inProgress: !!r.progress,
          tasks: r.scope.tasks,
          minutes: r.scope.minutes,
        })),
      timeline: timeline
        .filter((t) => ids.has(t.vehicleId))
        .map((t) => ({ vehicleId: t.vehicleId, packageId: t.nextPackageId, packageName: t.nextPackageName, windowKm: t.nextWindowKm, kmToWindow: t.kmToWindow, overdue: t.alert === 'overdue', scheduleId: t.scheduleId, minutes: minutesOf(t.nextPackageId) })),
      parts,
      today,
      plannedDate: nextWorkday(today),
    };
  }

  /** Por carro e sistema: voltas, quebras envolvidas, o defeito que mais se repete e o custo de peças de corretiva. */
  private async families(from: string, to: string, ids: Set<string>): Promise<EngineFamily[]> {
    const rows: BreakdownRecord[] = await this.prisma.maintenanceRecord.findMany({
      where: {
        kind: { in: BREAKDOWN_KINDS },
        openedAt: { gte: brtStart(addDays(from, -REINCIDENCE_WINDOW_DAYS)), lt: brtStart(addDays(to, 1)) },
        vehicle: FLEET_UNIVERSE,
      },
      select: { vehicleId: true, openedAt: true, foundCode: true, foundText: true },
      orderBy: { openedAt: 'asc' },
    });
    const reinc = reincidenceByVehicle(rows, from, to);
    const costs = await this.prisma.$queryRaw<{ vehicleId: string; foundCode: string | null; foundText: string | null; cost: number }[]>`
      SELECT r."vehicleId" AS "vehicleId", r."foundCode" AS "foundCode", r."foundText" AS "foundText", coalesce(sum(m."totalCost"), 0)::float AS cost
      FROM maintenance_record_materials m
      JOIN maintenance_records r ON r.id = m."recordId"
      JOIN vehicles v ON v.id = r."vehicleId"
      WHERE v.application = 'FROTA' AND r.kind IN ('A', 'S', 'T') AND (${costSideSql}) = 'corrective'
        AND r."openedAt" >= ${brtStart(from)} AND r."openedAt" < ${brtStart(addDays(to, 1))}
      GROUP BY 1, 2, 3`;
    const costOf = new Map<string, number>();
    for (const c of costs) {
      const k = classifyFoundDefect(c.foundCode, c.foundText);
      if (k.notDefect) continue;
      const key = `${c.vehicleId}|${k.family}`;
      costOf.set(key, (costOf.get(key) ?? 0) + Number(c.cost));
    }
    const out: EngineFamily[] = [];
    for (const [vehicleId, r] of reinc) {
      if (!ids.has(vehicleId)) continue;
      for (const f of r.families) {
        const top = f.repeatedItems[0];
        out.push({
          vehicleId,
          family: f.family,
          label: FOUND_DEFECT_FAMILIES[f.family as FoundDefectFamilyKey] ?? f.label,
          returns: f.returns,
          episodes: f.days.length,
          cost: costOf.get(`${vehicleId}|${f.family}`) ?? 0,
          topItem: top && top.count >= 2 ? top.label : null,
        });
      }
    }
    return out;
  }

  /**
   * Peças do kit das preventivas dos próximos 7 dias (as programadas e as que a linha do tempo
   * projeta sem parada) que o saldo do Almoxarifado não cobre.
   */
  private async parts(now: Date, timeline: Awaited<ReturnType<SchedulingService['timeline']>>): Promise<EngineParts> {
    const today = brtDay(now);
    const until = addDays(today, PARTS_DAYS);
    // Superconjunto dos dias de São Paulo no banco; `inDays` corta as bordas (o "só data" de hoje e o de depois de `until`).
    const span = daySpan(today, until);
    const schedules = (
      await this.prisma.scheduledMaintenance.findMany({
        where: {
          status: { in: [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED] },
          OR: [{ plannedDate: span }, { plannedDate: null, projectedDate: span }],
          kitSeparation: { is: null },
          vehicle: FLEET_UNIVERSE,
        },
        select: { vehicleId: true, packageId: true, plannedDate: true, projectedDate: true, package: { select: { name: true } } },
      })
    ).filter((s) => inDays(s.plannedDate ?? s.projectedDate, today, until));
    const preventives: EngineParts['preventives'] = schedules.map((s) => ({ vehicleId: s.vehicleId, packageName: s.package.name, day: scheduleDay(s.plannedDate ?? s.projectedDate) }));
    const pkgs: string[] = schedules.map((s) => s.packageId);
    for (const t of timeline) {
      if (t.scheduleId || !t.nextPackageId || !t.projectedWindowDate) continue;
      // Só as que vencem de hoje a 7 dias: a atrasada é outro problema (a lista da tolerância cuida dela).
      const day = spDayOf(new Date(t.projectedWindowDate));
      if (day > until || day < today) continue;
      preventives.push({ vehicleId: t.vehicleId, packageName: t.nextPackageName ?? 'Preventiva', day });
      pkgs.push(t.nextPackageId);
    }
    if (!pkgs.length) return { preventives: [], parts: [] };
    const kits = await this.prisma.kit.findMany({
      where: { packageId: { in: [...new Set(pkgs)] }, isActive: true, OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] },
      orderBy: { version: 'desc' },
      select: { packageId: true, items: { select: { quantity: true, material: { select: { id: true, code: true, description: true, unit: true, stockQty: true, isActive: true } } } } },
    });
    const kitOf = new Map<string, (typeof kits)[number]>();
    for (const k of kits) if (k.packageId && !kitOf.has(k.packageId)) kitOf.set(k.packageId, k);
    const need = new Map<string, RecommendedActionPart>();
    for (const p of pkgs) {
      const kit = kitOf.get(p);
      if (!kit) continue;
      for (const it of kit.items) {
        if (!it.material.isActive) continue;
        const cur = need.get(it.material.id) ?? {
          materialId: it.material.id,
          code: it.material.code,
          description: it.material.description,
          unit: it.material.unit,
          need: 0,
          stock: Number(it.material.stockQty),
          missing: 0,
        };
        cur.need += Number(it.quantity);
        need.set(it.material.id, cur);
      }
    }
    const parts = [...need.values()]
      .map((p) => ({ ...p, need: round3(p.need), missing: round3(Math.max(0, p.need - Math.max(0, p.stock))) }))
      .filter((p) => p.missing > 0)
      .sort((a, b) => b.missing - a.missing || a.description.localeCompare(b.description, 'pt-BR'));
    return { preventives: parts.length ? preventives : [], parts };
  }

  /** A ia.Transppass reescreve título e motivo; o que não passar na conferência fica com o texto das regras. */
  private async write(candidates: Candidate[]): Promise<Map<string, { titulo: string; motivo: string }>> {
    const out = new Map<string, { titulo: string; motivo: string }>();
    if (!this.provider || !candidates.length) return out;
    const facts = candidates.map((c) => ({
      key: c.key,
      tipo: c.kind,
      tituloAtual: c.title,
      motivoAtual: c.reason,
      ganho: { quebrasEvitaveis90d: c.gain.breakdowns, mkbfDaFrotaHoje: c.gain.mkbfNow, mkbfDaFrotaDepois: c.gain.mkbfAfter, custoCorretivoPorMes: c.gain.costMonth },
      fatos: c.facts,
    }));
    const system = `Você é a ${iaName()}, analista de PCM de uma empresa de ônibus. Reescreva, para um gestor sem formação técnica, o título e o motivo de cada ação recomendada.
Regras:
- Português do Brasil, frases curtas e diretas, sem jargão e sem siglas que o leigo não conheça (pode usar "preventiva", "OS" e "MKBF").
- Título: começa com um verbo no infinitivo (Inspecionar, Antecipar, Encaixar, Solicitar) e diz o que fazer e em quem, em até 90 caracteres.
- Motivo: uma frase só, com o porquê em números, em até 200 caracteres.
- Use SÓ números que estão nos fatos ou no texto atual. Nunca invente número, carro, data ou causa. Carros pelo número como vem nos fatos.
- Não fale do ganho em MKBF nem do custo: a tela já mostra. Não cite sistema de origem, fornecedor nem tecnologia.
- ${STREET_RULE_SHORT}
- Responda só com JSON: {"acoes":[{"key":"...","titulo":"...","motivo":"..."}]}, uma por ação, com a mesma key.`;
    const prompt = `<acoes>${JSON.stringify(facts)}</acoes>`;
    try {
      // O raciocínio do modelo gasta do mesmo teto: com pouco, a resposta sai cortada e fica o texto das regras.
      const res = await this.provider.complete({ system, prompt, maxTokens: 8000 });
      if (res.truncated) this.log.warn('redação das ações parou no teto de tokens; fica o texto das regras');
      const raw = res.text.slice(res.text.indexOf('{'), res.text.lastIndexOf('}') + 1);
      const parsed = writtenSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return out;
      const byKey = new Map(candidates.map((c) => [c.key, c]));
      for (const w of parsed.data.acoes) {
        const c = byKey.get(w.key);
        if (c && acceptWritten(c, w)) out.set(w.key, { titulo: w.titulo, motivo: w.motivo });
      }
    } catch (err) {
      this.log.warn(`redação da ${iaName()} indisponível; fica o texto das regras (${err instanceof Error ? err.message : String(err)})`);
    }
    return out;
  }

  // --- Decisão ------------------------------------------------------------------------------

  async confirm(id: string, input: ConfirmRecommendedActionInput, actorId: string): Promise<RecommendedAction> {
    const row = await this.prisma.recommendedAction.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Ação não encontrada');
    if (row.status !== 'OPEN') throw new BadRequestException('Esta ação já foi resolvida: atualize a lista');
    const p = row.payload as unknown as StoredPayload;
    const kind = row.kind as RecommendedActionKind;
    const results: RecommendedActionResultItem[] = [];
    const failures: string[] = [];

    if (kind === 'SEIZE') {
      for (const v of this.chosen(p, input.vehicleIds)) {
        const label = v.ccoPrefix ?? v.code;
        const t = p.targets?.find((x) => x.vehicleId === v.vehicleId);
        if (!t?.workOrderId) {
          failures.push(`${label}: sem a OS que segura o carro`);
          continue;
        }
        try {
          const r = await this.scheduling.seize({ vehicleId: v.vehicleId, workOrderId: t.workOrderId, packageId: t.packageId, targetKm: t.targetKm }, actorId);
          results.push({ label: `${r.workOrderCode} · carro ${label}, ligada à ${r.originWorkOrderCode}`, href: `/os/${r.workOrderId}` });
        } catch (err) {
          failures.push(`${label}: ${messageOf(err)}`);
        }
      }
    } else if (kind === 'INSPECT' || kind === 'CAMPAIGN') {
      const chosen = this.chosen(p, input.vehicleIds);
      const service = p.detail.service ?? 'Inspeção dirigida';
      for (const v of chosen) {
        const label = v.ccoPrefix ?? v.code;
        const busy = await this.prisma.workOrder.findFirst({
          where: { vehicleId: v.vehicleId, status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] }, originWorkOrderId: null, type: { not: WorkOrderType.CLEANING } },
          select: { code: true },
        });
        if (busy) {
          failures.push(`${label}: já tem a ${busy.code} aberta`);
          continue;
        }
        try {
          const wo = await this.workOrders.open({ vehicleId: v.vehicleId, type: WorkOrderType.CORRECTIVE, description: service.slice(0, 500) }, actorId);
          results.push({ label: `${wo.code} · carro ${label}`, href: `/os/${wo.id}` });
        } catch (err) {
          failures.push(`${label}: ${messageOf(err)}`);
        }
      }
    } else if (kind === 'ADVANCE') {
      const chosen = this.chosen(p, input.vehicleIds);
      const day = input.plannedDate ?? p.detail.plannedDate;
      if (!day) throw new BadRequestException('Escolha o dia da parada');
      if (day < brtDay(new Date())) throw new BadRequestException('O dia da parada não pode ser no passado');
      // A hora de início escolhida na confirmação (Brasília, 0h a 23h59); sem ela, 8h como antes. O
      // instante sai de scheduleStartInstant e toda tela lê o dia por scheduleDay (fuso de São Paulo).
      const time = input.startTime ?? '08:00';
      const [hh = 8, mm = 0] = time.split(':').map(Number);
      const from = input.startTime ? `, a partir ${hh <= 1 ? 'da' : 'das'} ${hh}h${mm ? String(mm).padStart(2, '0') : ''}` : '';
      for (const v of chosen) {
        const label = v.ccoPrefix ?? v.code;
        const t = p.targets?.find((x) => x.vehicleId === v.vehicleId);
        if (!t) {
          failures.push(`${label}: sem pacote da preventiva`);
          continue;
        }
        try {
          const s = await this.scheduling.create({ vehicleId: v.vehicleId, packageId: t.packageId, targetKm: t.targetKm, plannedDate: new Date(scheduleStartInstant(day, time)), backlogItemIds: [] }, actorId);
          results.push({ label: `${s.packageName} · carro ${label} · ${day.slice(8, 10)}/${day.slice(5, 7)}${from}`, href: '/preventiva' });
        } catch (err) {
          failures.push(`${label}: ${messageOf(err)}`);
        }
      }
    } else if (kind === 'PARTS') {
      const parts = p.detail.parts ?? [];
      if (!parts.length) throw new BadRequestException('Ação sem peças: atualize a lista');
      const qty = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 3 });
      const lines = parts.slice(0, 12).map((x) => `${x.code} ${x.description}: faltam ${qty(x.missing)} ${x.unit}`);
      const more = parts.length > 12 ? ` e mais ${parts.length - 12}` : '';
      await this.prisma.$transaction((tx) =>
        this.notifications.notify(tx, {
          role: UserRole.ESTOQUE,
          title: `Peças para as preventivas da semana (${parts.length})`,
          body: `${p.detail.preventives ?? 0} ${(p.detail.preventives ?? 0) === 1 ? 'preventiva vence' : 'preventivas vencem'} em até 7 dias sem saldo destas peças: ${lines.join('; ')}${more}.`,
          entity: 'RecommendedAction',
          entityId: row.id,
          severity: 'warning',
          href: '/estoque',
        }),
      );
      results.push({ label: `Aviso enviado ao Almoxarifado (${parts.length} ${parts.length === 1 ? 'peça' : 'peças'})`, href: null });
    }

    if (!results.length) throw new BadRequestException(failures.length ? `Nada foi aberto: ${failures.join('; ')}` : 'Nada foi aberto: marque pelo menos um carro');
    for (const f of failures) results.push({ label: `Não aberto · ${f}`, href: null });
    const updated = await this.prisma.recommendedAction.update({
      where: { id },
      data: { status: 'DONE', decidedAt: new Date(), decidedById: actorId, result: results as unknown as Prisma.InputJsonValue },
    });
    await this.audit.write({ actorId, action: 'recommendation.confirm', entity: 'RecommendedAction', entityId: id, after: { kind, title: row.title, results } });
    const user = await this.prisma.user.findUnique({ where: { id: actorId }, select: { name: true } });
    return this.toAction(updated, new Map(user ? [[actorId, user.name]] : []));
  }

  async dismiss(id: string, input: DismissRecommendedActionInput, actorId: string): Promise<RecommendedAction> {
    const row = await this.prisma.recommendedAction.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Ação não encontrada');
    if (row.status !== 'OPEN') throw new BadRequestException('Esta ação já foi resolvida: atualize a lista');
    const updated = await this.prisma.recommendedAction.update({
      where: { id },
      data: { status: 'DISMISSED', decidedAt: new Date(), decidedById: actorId, dismissReason: input.reason },
    });
    await this.audit.write({ actorId, action: 'recommendation.dismiss', entity: 'RecommendedAction', entityId: id, after: { kind: row.kind, title: row.title, reason: input.reason } });
    const user = await this.prisma.user.findUnique({ where: { id: actorId }, select: { name: true } });
    return this.toAction(updated, new Map(user ? [[actorId, user.name]] : []));
  }

  /** Os carros que seguem marcados: só os da própria ação e sem OS aberta na análise. */
  private chosen(p: StoredPayload, ids: string[] | undefined) {
    const free = p.vehicles.filter((v) => !v.blocked);
    if (!ids) return free;
    const wanted = new Set(ids);
    const out = free.filter((v) => wanted.has(v.vehicleId));
    if (!out.length) throw new BadRequestException('Marque pelo menos um carro');
    return out;
  }
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

function messageOf(err: unknown): string {
  if (err && typeof err === 'object' && 'getResponse' in err) {
    const r = (err as { getResponse: () => unknown }).getResponse();
    if (r && typeof r === 'object' && 'message' in r) {
      const m = (r as { message: unknown }).message;
      return Array.isArray(m) ? m.join('; ') : String(m);
    }
  }
  return err instanceof Error ? err.message : 'não foi possível concluir';
}

/** A próxima rodada: a hora cheia par seguinte (05 min), como o agendamento. */
export function nextRun(at: Date): Date {
  const d = new Date(at.getTime());
  d.setMinutes(5, 0, 0);
  while (d.getHours() % RECOMMENDATIONS_REFRESH_HOURS !== 0 || d.getTime() <= at.getTime()) d.setHours(d.getHours() + 1);
  return d;
}

/** O próximo dia útil (segunda a sábado: a garagem trabalha no sábado). */
export function nextWorkday(today: string): string {
  let d = addDays(today, 1);
  if (new Date(`${d}T12:00:00Z`).getUTCDay() === 0) d = addDays(d, 1);
  return d;
}
