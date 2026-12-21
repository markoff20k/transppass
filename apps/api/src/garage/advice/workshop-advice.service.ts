import { Inject, Injectable, Logger, NotFoundException, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Subscription } from 'rxjs';
import { z } from 'zod';
import {
  availabilityCarBaseMinutes,
  availabilityPlannedReserveMinutes,
  daysInMonthOf,
  IA_NAME,
  RISK_LIST_SIZE,
  type BreakdownRisk,
  type DayPlan,
  type DayPlanItem,
  type DayPlanRiskCar,
  type GarageSheet,
  type RepeatChain,
  type RepeatChainDetail,
  type RepeatFailures,
  type RiskCar,
  type VehicleRepeats,
} from '@app/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { LiveService } from '../../live/live.service';
import { GarageService } from '../garage.service';
import { IA_PROVIDER, type IaProvider } from '../../ia/ia-provider';
import { numbersIn } from '../../ia/actions/recommended-actions.service';
import { lastKmDay } from '../../dashboard/km-through';
import { addDays, backtest, indexBreaks, rankAt, riskReason, type Backtest, type RiskBreak, type RiskIndex } from './breakdown-risk';
import { bestFix, brtDay, closedChains, openChains, partKey, repeatSummary, type Chain, type RepeatRecord } from './repeat-failures';
import { buildPlanItems, isParked, planHeadline } from './day-plan';

/** Fichas de quebra: a mesma régua do MKBF. */
const BREAKDOWN_KINDS = ['A', 'S', 'T'];
/** Histórico lido: um ano e um pouco (cadeias encerradas de carros iguais e o teste de 26 semanas). */
const HISTORY_DAYS = 400;
/** O teste da conta de risco: as últimas 26 semanas com 14 dias de histórico depois. */
const BACKTEST_WEEKS = 26;
/** Risco e cadeias mudam com a remessa do dia: 30 min de memória basta. */
const TTL_MS = 30 * 60_000;
/** Plano do dia guardado em ai_readings (kind, key = dia): o mesmo plano o dia todo. */
const PLAN_KIND = 'garage-plan';

interface History {
  at: number;
  today: string;
  dataThrough: string | null;
  vehicles: Map<string, { code: string; model: string | null; technology: string | null }>;
  records: RepeatRecord[];
  idx: RiskIndex;
  km: Map<string, Map<string, number>>;
  test: Backtest | null;
}

interface StoredPlan {
  builtAt: string;
  items: DayPlanItem[];
  headline: string;
  written: boolean;
  hoursBack: number;
  pointsBack: number;
}

const writtenSchema = z.object({ frase: z.string().trim().min(20).max(200) });
const FORBIDDEN = /\b(jb|erp|anthropic|claude|gpt|openai|modelo de linguagem)\b/i;

/**
 * Apoio à decisão da oficina: Plano do dia, Serviço que não resolveu e Carros em risco. As contas
 * moram em day-plan.ts, repeat-failures.ts e breakdown-risk.ts (sem banco, com teste); aqui só se
 * lê o banco, guarda o plano do dia e pede à ia.Transppass a frase do plano.
 */
@Injectable()
export class WorkshopAdviceService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Apoio à oficina');
  private history: Promise<History> | null = null;
  private historyAt = 0;
  private sub?: Subscription;

  constructor(
    private readonly prisma: PrismaService,
    private readonly garage: GarageService,
    private readonly live: LiveService,
    @Optional() @Inject(IA_PROVIDER) private readonly provider: IaProvider | null,
  ) {}

  onModuleInit(): void {
    // Remessa nova (fichas, km): refaz risco e cadeias na próxima leitura.
    this.sub = this.live.stream.subscribe((c) => {
      if (c.area === 'integracao' || c.area === 'vehicles') this.history = null;
    });
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
  }

  // --- Histórico (fichas de quebra e km) ---------------------------------------------------

  private load(now = new Date()): Promise<History> {
    const today = brtDay(now);
    if (!this.history || Date.now() - this.historyAt > TTL_MS) {
      this.historyAt = Date.now();
      this.history = this.read(today).catch((err) => {
        this.history = null;
        throw err;
      });
    }
    return this.history;
  }

  private async read(today: string): Promise<History> {
    const since = new Date(`${addDays(today, -HISTORY_DAYS)}T03:00:00Z`);
    const [vehicles, records, dataThrough] = await Promise.all([
      this.prisma.vehicle.findMany({
        where: { isActive: true, application: 'FROTA' },
        select: { id: true, code: true, model: true, technology: true },
      }),
      this.prisma.maintenanceRecord.findMany({
        where: { kind: { in: BREAKDOWN_KINDS }, openedAt: { gte: since }, vehicle: { application: 'FROTA' } },
        select: { id: true, vehicleId: true, openedAt: true, kind: true, kindLabel: true, foundCode: true, foundText: true, actions: true },
        orderBy: { openedAt: 'asc' },
      }),
      lastKmDay(this.prisma, addDays(today, 1)),
    ]);
    const kmFrom = addDays(dataThrough ?? today, -(BACKTEST_WEEKS * 7 + 14 + 21));
    const kmRows = await this.prisma.$queryRaw<{ vehicleId: string; d: string; km: number }[]>(Prisma.sql`
      SELECT "vehicleId", to_char(("readAt" AT TIME ZONE 'America/Sao_Paulo')::date, 'YYYY-MM-DD') AS d, SUM("deltaKm")::float AS km
      FROM odometer_readings
      WHERE "readAt" >= ${new Date(`${kmFrom}T03:00:00Z`)} AND "deltaKm" > 0
      GROUP BY 1, 2`);
    const km = new Map<string, Map<string, number>>();
    for (const r of kmRows) {
      const m = km.get(r.vehicleId) ?? new Map<string, number>();
      m.set(r.d, Number(r.km));
      km.set(r.vehicleId, m);
    }
    const idx = indexBreaks(records.map((r): RiskBreak => ({ vehicleId: r.vehicleId, day: brtDay(r.openedAt), foundCode: r.foundCode, foundText: r.foundText })));
    const ids = vehicles.map((v) => v.id);
    const test = dataThrough ? backtest(idx, km, ids, addDays(dataThrough, -(BACKTEST_WEEKS * 7 + 13)), dataThrough) : null;
    return {
      at: Date.now(),
      today,
      dataThrough,
      vehicles: new Map(vehicles.map((v) => [v.id, { code: v.code, model: v.model, technology: v.technology }])),
      records,
      idx,
      km,
      test,
    };
  }

  // --- Carros em risco ------------------------------------------------------------------------

  /** A lista de risco no dia seguinte ao último dia com km (o "hoje" da conta). */
  private ranked(h: History) {
    const day = addDays(h.dataThrough ?? h.today, 1);
    return rankAt(h.idx, h.km, [...h.vehicles.keys()], day).filter((r) => r.score > 0);
  }

  async risk(): Promise<BreakdownRisk> {
    const [h, sheet] = await Promise.all([this.load(), this.garage.sheet()]);
    const top = this.ranked(h).slice(0, RISK_LIST_SIZE);
    const max = top[0]?.score ?? 1;
    const parked = parkedByCar(sheet);
    const cars: RiskCar[] = top.map((r) => {
      const v = h.vehicles.get(r.vehicleId);
      const row = parked.get(r.vehicleId);
      return {
        vehicleId: r.vehicleId,
        vehicleCode: v?.code ?? '',
        model: v?.model ?? null,
        level: Math.round((r.score / max) * 100) / 100,
        breakdowns30: r.b30,
        breakdowns90: r.b90,
        returns: r.returns,
        reason: riskReason(r),
        inGarage: row ? { workOrderId: row.workOrderId, status: row.status } : null,
      };
    });
    const models = new Map<string, number>();
    for (const c of cars) models.set(c.model ?? 'Sem modelo', (models.get(c.model ?? 'Sem modelo') ?? 0) + 1);
    return {
      generatedAt: new Date().toISOString(),
      dataThrough: h.dataThrough,
      cars,
      byModel: [...models.entries()].map(([model, count]) => ({ model, count })).sort((a, b) => b.count - a.count || a.model.localeCompare(b.model, 'pt-BR')),
      backtest: h.test,
    };
  }

  // --- Serviço que não resolveu ------------------------------------------------------------

  async repeats(): Promise<RepeatFailures> {
    const [h, sheet] = await Promise.all([this.load(), this.garage.sheet()]);
    const parked = parkedByCar(sheet);
    const chains = openChains(h.records, h.today).map((c) => this.chainView(h, c, parked));
    const to = h.dataThrough ?? h.today;
    const from = addDays(to, -182);
    return { generatedAt: new Date().toISOString(), dataThrough: h.dataThrough, chains, summary: { from, to, ...repeatSummary(h.records, from, to) } };
  }

  async vehicleRepeats(vehicleId: string): Promise<VehicleRepeats> {
    const h = await this.load();
    const v = h.vehicles.get(vehicleId);
    if (!v) {
      const exists = await this.prisma.vehicle.count({ where: { id: vehicleId } });
      if (!exists) throw new NotFoundException('Veículo não encontrado');
      return { vehicleId, chains: [] };
    }
    const mine = openChains(
      h.records.filter((r) => r.vehicleId === vehicleId),
      h.today,
    );
    if (!mine.length) return { vehicleId, chains: [] };
    const sheet = await this.garage.sheet();
    const parked = parkedByCar(sheet);
    // Carros do mesmo modelo (o próprio fica de fora): as cadeias que já se encerraram ensinam o que resolve.
    const sameModel = new Set([...h.vehicles.entries()].filter(([id, x]) => id !== vehicleId && x.model && x.model === v.model).map(([id]) => id));
    const closed = closedChains(
      h.records.filter((r) => sameModel.has(r.vehicleId)),
      h.today,
    ).filter((c) => mine.some((m) => m.family === c.family));
    const recordIds = [...new Set([...closed.flatMap((c) => c.episodes.at(-1)!.records.map((r) => r.id)), ...mine.flatMap((c) => c.episodes.flatMap((e) => e.records.map((r) => r.id)))])];
    const materials = recordIds.length
      ? await this.prisma.maintenanceRecordMaterial.findMany({ where: { recordId: { in: recordIds } }, select: { recordId: true, description: true } })
      : [];
    const partsByRecord = new Map<string, string[]>();
    for (const m of materials) if (m.recordId) partsByRecord.set(m.recordId, [...(partsByRecord.get(m.recordId) ?? []), m.description]);
    const chains: RepeatChainDetail[] = mine.map((c) => {
      const fix = bestFix(closed, c.family, partsByRecord);
      const tried = new Set(c.episodes.flatMap((e) => e.records.flatMap((r) => (partsByRecord.get(r.id) ?? []).map(partKey))));
      return {
        ...this.chainView(h, c, parked),
        episodes: c.episodes.map((e) => ({
          day: e.day,
          kind: kindsOf(e.records),
          found: e.found,
          actions: e.records.map((r) => r.actions?.trim()).filter(Boolean).join(' · ') || null,
          parts: [...new Set(e.records.flatMap((r) => partsByRecord.get(r.id) ?? []).map((p) => p.trim()))],
        })),
        fix,
        fixAlreadyTried: !!fix && tried.has(partKey(fix.part)),
      };
    });
    return { vehicleId, chains };
  }

  private chainView(h: History, c: Chain, parked: Map<string, ParkedRow>): RepeatChain {
    const v = h.vehicles.get(c.vehicleId);
    const first = c.episodes[0]!;
    const last = c.episodes[c.episodes.length - 1]!;
    const row = parked.get(c.vehicleId);
    return {
      vehicleId: c.vehicleId,
      vehicleCode: v?.code ?? '',
      model: v?.model ?? null,
      family: c.label,
      familyKey: c.family,
      times: c.episodes.length,
      spanDays: Math.round((last.at - first.at) / 86_400_000),
      days: c.episodes.map((e) => e.day),
      rescues: c.episodes.filter((e) => e.rescue).length,
      openWorkOrder: row ? { id: row.workOrderId, code: row.workOrderCode } : null,
    };
  }

  // --- Plano do dia ------------------------------------------------------------------------

  async plan(): Promise<DayPlan> {
    const now = new Date();
    const day = brtDay(now);
    const [h, sheet, stored] = await Promise.all([this.load(now), this.garage.sheet(), this.prisma.aiReading.findUnique({ where: { kind_key: { kind: PLAN_KIND, key: day } } })]);
    const snap = stored ? (stored.insights as unknown as StoredPlan) : await this.build(h, sheet, now);
    return this.view(h, sheet, day, snap, now);
  }

  async rebuild(): Promise<DayPlan> {
    const now = new Date();
    const day = brtDay(now);
    await this.prisma.aiReading.deleteMany({ where: { kind: PLAN_KIND, key: day } });
    const [h, sheet] = await Promise.all([this.load(now), this.garage.sheet()]);
    const snap = await this.build(h, sheet, now);
    return this.view(h, sheet, day, snap, now);
  }

  /** Horas exigidas do carro no dia, pela tecnologia (a régua da disponibilidade). */
  private baseMinutes(h: History, vehicleId: string, day: string): number {
    return availabilityCarBaseMinutes(h.vehicles.get(vehicleId)?.technology as never, availabilityPlannedReserveMinutes(daysInMonthOf(day)));
  }

  private fleetHours(h: History, day: string): number {
    let total = 0;
    for (const id of h.vehicles.keys()) total += this.baseMinutes(h, id, day);
    return total / 60;
  }

  private async build(h: History, sheet: GarageSheet, now: Date): Promise<StoredPlan> {
    const day = brtDay(now);
    const risky = new Set(this.ranked(h).slice(0, RISK_LIST_SIZE).map((r) => r.vehicleId));
    const items = buildPlanItems({ rows: sheet.rows, now, baseMinutesOf: (id) => this.baseMinutes(h, id, day), risky });
    const hoursBack = Math.round(items.reduce((s, i) => s + i.hoursBack, 0) * 10) / 10;
    const fleet = this.fleetHours(h, day);
    const pointsBack = fleet ? Math.round((hoursBack / fleet) * 1000) / 10 : 0;
    const counts = parkedCounts(sheet);
    const base = planHeadline({ total: items.length, released: 0, hoursBack, pointsBack, ...counts });
    const written = items.length ? await this.write(base.headline, { carros: items.length, horasDeVolta: hoursBack, pontosNaDisponibilidade: pointsBack, ...counts }) : null;
    const snap: StoredPlan = { builtAt: now.toISOString(), items, headline: written ?? base.headline, written: !!written, hoursBack, pointsBack };
    await this.prisma.aiReading
      .upsert({
        where: { kind_key: { kind: PLAN_KIND, key: day } },
        create: { kind: PLAN_KIND, key: day, summary: snap.headline, insights: snap as unknown as Prisma.InputJsonValue, model: written ? (this.provider?.model ?? 'sistema') : 'sistema' },
        update: { summary: snap.headline, insights: snap as unknown as Prisma.InputJsonValue, generatedAt: now },
      })
      .catch((err: unknown) => this.log.warn(`plano do dia não foi guardado (${err instanceof Error ? err.message : String(err)})`));
    return snap;
  }

  /** O plano guardado com o status de agora: quem já saiu, quem mudou de etapa. */
  private async view(h: History, sheet: GarageSheet, day: string, snap: StoredPlan, now: Date): Promise<DayPlan> {
    const rows = new Map(sheet.rows.filter((r) => !r.historical).map((r) => [r.workOrderId, r]));
    const missing = snap.items.filter((i) => !rows.has(i.workOrderId)).map((i) => i.workOrderId);
    const gone = missing.length
      ? new Map((await this.prisma.workOrder.findMany({ where: { id: { in: missing } }, select: { id: true, releasedAt: true } })).map((w) => [w.id, w.releasedAt]))
      : new Map<string, Date | null>();
    const items: DayPlanItem[] = snap.items.map((i) => {
      const r = rows.get(i.workOrderId);
      const releasedAt = r ? (r.status === 'ENCERRADA' ? r.releasedAt : null) : (gone.get(i.workOrderId)?.toISOString() ?? null);
      return r
        ? { ...i, status: r.status, stageKey: r.stageKey, releasedAt }
        : { ...i, status: releasedAt ? 'ENCERRADA' : i.status, stageKey: releasedAt ? 'RELEASED' : i.stageKey, releasedAt };
    });
    const released = items.filter((i) => i.releasedAt).length;
    const counts = parkedCounts(sheet);
    const live = planHeadline({ total: items.length, released, hoursBack: snap.hoursBack, pointsBack: snap.pointsBack, ...counts });
    const top = this.ranked(h).slice(0, RISK_LIST_SIZE);
    const max = top[0]?.score ?? 1;
    const parked = parkedByCar(sheet);
    const riskCars: DayPlanRiskCar[] = top
      .filter((r) => parked.has(r.vehicleId))
      .map((r) => {
        const row = parked.get(r.vehicleId)!;
        return {
          vehicleId: r.vehicleId,
          vehicleCode: h.vehicles.get(r.vehicleId)?.code ?? row.vehicleCode,
          workOrderId: row.workOrderId,
          reason: riskReason(r),
          level: Math.round((r.score / max) * 100) / 100,
          where: row.status === 'BACALHAU' ? 'Em Bacalhau' : 'Na garagem agora',
        };
      });
    return {
      day,
      builtAt: snap.builtAt,
      generatedAt: now.toISOString(),
      // Plano cumprido: a frase guardada vira o fechamento do dia.
      headline: released && released === items.length ? live.headline : snap.headline,
      subline: live.subline,
      written: snap.written && !(released && released === items.length),
      items,
      released,
      total: items.length,
      hoursBack: snap.hoursBack,
      pointsBack: snap.pointsBack,
      parked: counts.parked,
      bacalhau: counts.bacalhau,
      riskCars,
      riskHitPer20: h.test?.hitPer20 ?? null,
    };
  }

  /** A frase do plano pela ia.Transppass; nulo quando ela está desligada, erra um número ou cita o que não pode. */
  private async write(headline: string, facts: Record<string, number>): Promise<string | null> {
    if (!this.provider) return null;
    const system = `Você é a ${IA_NAME}, analista de PCM de uma empresa de ônibus. Reescreva em uma frase curta, para o Líder da oficina, o plano do dia.
Regras:
- Português do Brasil, frase direta, até 170 caracteres, sem jargão.
- Use SÓ os números da frase atual e dos fatos. Nunca invente número, carro, horário ou causa.
- Não cite sistema de origem, fornecedor nem tecnologia.
- Responda só com JSON: {"frase":"..."}.`;
    const prompt = `<plano-do-dia>${JSON.stringify({ fraseAtual: headline, fatos: facts })}</plano-do-dia>`;
    try {
      const res = await this.provider.complete({ system, prompt, maxTokens: 4000 });
      const raw = res.text.slice(res.text.indexOf('{'), res.text.lastIndexOf('}') + 1);
      const parsed = writtenSchema.safeParse(JSON.parse(raw));
      if (!parsed.success || FORBIDDEN.test(parsed.data.frase)) return null;
      const allowed = new Set([...numbersIn(headline), ...numbersIn(JSON.stringify(facts))]);
      return numbersIn(parsed.data.frase).every((n) => allowed.has(n)) ? parsed.data.frase : null;
    } catch (err) {
      this.log.warn(`frase do plano pela ${IA_NAME} indisponível; fica a do sistema (${err instanceof Error ? err.message : String(err)})`);
      return null;
    }
  }
}

type ParkedRow = GarageSheet['rows'][number];

/** A ficha parada de cada carro (a primeira; Bacalhau tem a preferência, é o que mais segura). */
function parkedByCar(sheet: GarageSheet): Map<string, ParkedRow> {
  const out = new Map<string, ParkedRow>();
  for (const r of sheet.rows) {
    if (!isParked(r)) continue;
    const cur = out.get(r.vehicleId);
    if (!cur || (r.status === 'BACALHAU' && cur.status !== 'BACALHAU')) out.set(r.vehicleId, r);
  }
  return out;
}

function parkedCounts(sheet: GarageSheet): { parked: number; bacalhau: number } {
  const cars = parkedByCar(sheet);
  return { parked: cars.size, bacalhau: [...cars.values()].filter((r) => r.status === 'BACALHAU').length };
}

/** "Socorro", "Socorro e recolhida anormal". */
function kindsOf(records: readonly RepeatRecord[]): string {
  const labels = [...new Set(records.map((r) => (r.kindLabel ?? r.kind).trim()))];
  return labels.map((l, i) => (i ? l.toLowerCase() : l)).join(' e ');
}

