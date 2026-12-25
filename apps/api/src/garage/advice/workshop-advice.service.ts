import { Inject, Injectable, Logger, NotFoundException, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Subscription } from 'rxjs';
import { z } from 'zod';
import {
  availabilityCarBaseMinutes,
  availabilityPlannedReserveMinutes,
  daysInMonthOf,
  IA_NAME,
  REPEAT_RETURN_MIN_CASES,
  RISK_LIST_SIZE,
  type BreakdownRisk,
  type DayPlan,
  type DayPlanItem,
  type DayPlanRiskCar,
  type GarageSheet,
  type RepeatChain,
  type RepeatChainDetail,
  type RepeatFailures,
  type RepeatScope,
  type RiskCar,
  type VehicleRepeats,
} from '@app/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { LiveService } from '../../live/live.service';
import { GarageService } from '../garage.service';
import { IA_PROVIDER, type IaProvider } from '../../ia/ia-provider';
import { numbersIn } from '../../ia/actions/recommended-actions.service';
import { STREET_RULE_SHORT } from '../../ia/street-guard';
import { addDays, backtest, breakdownsThrough, indexBreaks, kmBefore, MIN_KM_14D, rankAt, riskReason, scoreAt, type Backtest, type RiskBreak, type RiskIndex } from './breakdown-risk';
import { bestFix, brtDay, causeLadder, closedChains, openChains, partBaseKey, repeatSummary, returnRates, serviceKey, type CausePool, type Chain, type RepeatRecord } from './repeat-failures';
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

interface AdviceVehicle {
  code: string;
  model: string | null;
  technology: string | null;
  manufacturer: string | null;
  chassisCode: string | null;
}

interface History {
  at: number;
  today: string;
  /** O último dia completo com ficha de quebra: o "hoje" de Carros em risco e de Falhas reincidentes. */
  dataThrough: string | null;
  vehicles: Map<string, AdviceVehicle>;
  records: RepeatRecord[];
  idx: RiskIndex;
  km: Map<string, Map<string, number>>;
  /** O último dia com km lido (nulo sem km): de onde a régua de "carro rodando" conta os 14 dias quando o km parou antes das fichas. */
  kmThrough: string | null;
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
 * Apoio à decisão da oficina: Plano do dia, Falha reincidente e Carros em risco. As contas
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
    const [vehicles, loaded] = await Promise.all([
      this.prisma.vehicle.findMany({
        where: { isActive: true, application: 'FROTA' },
        select: { id: true, code: true, model: true, technology: true, manufacturer: true, chassisCode: true },
      }),
      this.prisma.maintenanceRecord.findMany({
        where: { kind: { in: BREAKDOWN_KINDS }, openedAt: { gte: since }, vehicle: { application: 'FROTA' } },
        select: { id: true, vehicleId: true, openedAt: true, kind: true, kindLabel: true, foundCode: true, foundText: true, actions: true },
        orderBy: { openedAt: 'asc' },
      }),
    ]);
    // O "hoje" das duas contas: o último dia completo com ficha de quebra. O que veio depois dele
    // (o último dia pela metade) espera a próxima carga, para a conta inteira valer até a mesma data.
    const dataThrough = breakdownsThrough(loaded.map((r) => brtDay(r.openedAt)), today);
    const records = dataThrough ? loaded.filter((r) => brtDay(r.openedAt) <= dataThrough) : [];
    const kmFrom = addDays(dataThrough ?? today, -(BACKTEST_WEEKS * 7 + 14 + 21));
    const kmRows = await this.prisma.$queryRaw<{ vehicleId: string; d: string; km: number }[]>(Prisma.sql`
      SELECT "vehicleId", to_char(("readAt" AT TIME ZONE 'America/Sao_Paulo')::date, 'YYYY-MM-DD') AS d, SUM("deltaKm")::float AS km
      FROM odometer_readings
      WHERE "readAt" >= ${new Date(`${kmFrom}T03:00:00Z`)} AND "deltaKm" > 0
      GROUP BY 1, 2`);
    const km = new Map<string, Map<string, number>>();
    let kmThrough: string | null = null;
    for (const r of kmRows) {
      if (!kmThrough || r.d > kmThrough) kmThrough = r.d;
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
      vehicles: new Map(vehicles.map((v) => [v.id, { code: v.code, model: v.model, technology: v.technology, manufacturer: v.manufacturer, chassisCode: v.chassisCode }])),
      records,
      idx,
      km,
      kmThrough,
      test,
    };
  }

  // --- Carros em risco ------------------------------------------------------------------------

  /** A lista de risco no dia seguinte ao último dia completo com ficha de quebra (o "hoje" da conta). */
  private ranked(h: History) {
    const day = addDays(h.dataThrough ?? h.today, 1);
    // Km parado antes das fichas: os 14 dias de "carro rodando" contam até o último dia com km.
    return rankAt(h.idx, h.km, [...h.vehicles.keys()], day, h.kmThrough ? addDays(h.kmThrough, 1) : day).filter((r) => r.score > 0);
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

  /**
   * O risco de alguns carros para o simulador "e se", do histórico em memória: quebras em 90 dias,
   * km em 14 e 90 dias (contados como a lista de Carros em risco conta), a taxa de quebra da frota
   * rodando, o teste no histórico e quem está entre os 20 da lista. Só leitura.
   */
  async riskOf(vehicleIds: readonly string[]): Promise<{
    cars: Map<string, { b90: number; km14: number; km90: number; inTop: boolean }>;
    fleetRate: number | null;
    backtest: Backtest | null;
    dataThrough: string | null;
  }> {
    const h = await this.load();
    const day = addDays(h.dataThrough ?? h.today, 1);
    const kmDay = h.kmThrough && addDays(h.kmThrough, 1) < day ? addDays(h.kmThrough, 1) : day;
    const top = new Set(this.ranked(h).slice(0, RISK_LIST_SIZE).map((r) => r.vehicleId));
    let fleetB = 0;
    let fleetKm = 0;
    for (const id of h.vehicles.keys()) {
      if (kmBefore(h.km, id, kmDay, 14) < MIN_KM_14D) continue;
      fleetB += scoreAt(h.idx, id, day).b90;
      fleetKm += kmBefore(h.km, id, kmDay, 90);
    }
    const cars = new Map<string, { b90: number; km14: number; km90: number; inTop: boolean }>();
    for (const id of vehicleIds) {
      cars.set(id, { b90: scoreAt(h.idx, id, day).b90, km14: kmBefore(h.km, id, kmDay, 14), km90: kmBefore(h.km, id, kmDay, 90), inTop: top.has(id) });
    }
    return { cars, fleetRate: fleetKm > 0 ? fleetB / fleetKm : null, backtest: h.test, dataThrough: h.dataThrough };
  }

  // --- Falha reincidente ------------------------------------------------------------

  async repeats(): Promise<RepeatFailures> {
    const [h, sheet] = await Promise.all([this.load(), this.garage.sheet()]);
    const parked = parkedByCar(sheet);
    const chains = openChains(h.records, h.dataThrough ?? h.today).map((c) => this.chainView(h, c, parked));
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
    // Aberta ou encerrada se decide pelo último dia com ficha, não pelo calendário.
    const asOf = h.dataThrough ?? h.today;
    const mine = openChains(
      h.records.filter((r) => r.vehicleId === vehicleId),
      asOf,
    );
    if (!mine.length) return { vehicleId, chains: [] };
    const sheet = await this.garage.sheet();
    const parked = parkedByCar(sheet);
    // As bases de comparação, da mais parecida à mais ampla (o próprio carro fica de fora). As cadeias
    // que já se encerraram nos outros carros ensinam onde a causa costuma estar.
    const groups = scopeGroups(vehicleId, v, h.vehicles);
    const families = new Set(mine.map((m) => m.family));
    const closed = closedChains(
      h.records.filter((r) => r.vehicleId !== vehicleId && h.vehicles.has(r.vehicleId)),
      asOf,
    ).filter((c) => families.has(c.family));
    const pools: CausePool<RepeatScope>[] = groups.map((g) => ({ scope: g.scope, scopeLabel: g.scopeLabel, closed: closed.filter((c) => g.ids.has(c.vehicleId)) }));
    // Carros iguais (mesmo chassi): a peça do conserto que encerrou e a taxa de volta de cada serviço.
    const same = groups.find((g) => g.scope === 'MODEL');
    const sameClosed = pools.find((p) => p.scope === 'MODEL')?.closed ?? [];
    const sameRecords = same ? h.records.filter((r) => same.ids.has(r.vehicleId)) : [];
    const until = h.records.length ? h.records[h.records.length - 1]!.openedAt.getTime() : Date.now();
    const recordIds = [...new Set([...sameClosed.flatMap((c) => c.episodes.at(-1)!.records.map((r) => r.id)), ...mine.flatMap((c) => c.episodes.flatMap((e) => e.records.map((r) => r.id)))])];
    const materials = recordIds.length
      ? await this.prisma.maintenanceRecordMaterial.findMany({ where: { recordId: { in: recordIds } }, select: { recordId: true, description: true } })
      : [];
    const partsByRecord = new Map<string, string[]>();
    for (const m of materials) if (m.recordId) partsByRecord.set(m.recordId, [...(partsByRecord.get(m.recordId) ?? []), m.description]);
    const chains: RepeatChainDetail[] = mine.map((c) => {
      const fix = bestFix(sameClosed, c.family, partsByRecord);
      const tried = new Set(c.episodes.flatMap((e) => e.records.flatMap((r) => (partsByRecord.get(r.id) ?? []).map(partBaseKey))));
      const rates = returnRates(sameRecords, c.family, until);
      return {
        ...this.chainView(h, c, parked),
        episodes: c.episodes.map((e) => {
          // A taxa de volta do serviço desta vez, quando ele já foi feito o bastante em carros iguais.
          const rate = e.records
            .map((r) => serviceKey(r.actions))
            .map((k) => (k ? rates.get(k) : undefined))
            .find((x) => x && x.of >= REPEAT_RETURN_MIN_CASES);
          return {
            day: e.day,
            kind: kindsOf(e.records),
            found: e.found,
            actions: e.records.map((r) => r.actions?.trim()).filter(Boolean).join(' · ') || null,
            parts: [...new Set(e.records.flatMap((r) => partsByRecord.get(r.id) ?? []).map((p) => p.trim()))],
            returnRate: rate ? { returned: rate.returned, of: rate.of } : null,
          };
        }),
        causes: causeLadder(pools, c.family),
        fix: fix ? { part: fix.part, cases: fix.cases, of: fix.of } : null,
        fixAlreadyTried: !!fix && tried.has(fix.key),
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
- ${STREET_RULE_SHORT}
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

/**
 * As bases de comparação de um carro, da mais parecida à mais ampla: carros iguais (mesmo chassi; o
 * nome do modelo sozinho juntava elétricos de fabricantes diferentes), mesma família de chassi (a
 * primeira palavra do modelo, no mesmo fabricante: os O500), mesma tecnologia e a frota toda. O
 * degrau que não acrescenta carro ao anterior fica de fora.
 */
function scopeGroups(vehicleId: string, v: AdviceVehicle, vehicles: ReadonlyMap<string, AdviceVehicle>): { scope: RepeatScope; scopeLabel: string; ids: Set<string> }[] {
  const others = [...vehicles.entries()].filter(([id]) => id !== vehicleId);
  const pick = (same: (x: AdviceVehicle) => boolean) => new Set(others.filter(([, x]) => same(x)).map(([id]) => id));
  const chassis = v.chassisCode ?? v.model;
  const line = v.model?.trim().split(/\s+/)[0] ?? null;
  const lineOf = (x: AdviceVehicle) => x.model?.trim().split(/\s+/)[0] ?? null;
  const all: { scope: RepeatScope; scopeLabel: string; ids: Set<string> }[] = [
    { scope: 'MODEL', scopeLabel: v.model ?? '', ids: chassis ? pick((x) => (x.chassisCode ?? x.model) === chassis) : new Set<string>() },
    { scope: 'CHASSIS_FAMILY', scopeLabel: line ?? '', ids: line ? pick((x) => x.manufacturer === v.manufacturer && lineOf(x) === line) : new Set<string>() },
    { scope: 'TECHNOLOGY', scopeLabel: v.technology === 'EBUS' ? 'elétricos' : 'a diesel', ids: pick((x) => x.technology === v.technology) },
    { scope: 'FLEET', scopeLabel: '', ids: pick(() => true) },
  ];
  let size = 0;
  return all.filter((g) => {
    if (g.ids.size <= size) return false;
    size = g.ids.size;
    return true;
  });
}

/** "Socorro", "Socorro e recolhida anormal". */
function kindsOf(records: readonly RepeatRecord[]): string {
  const labels = [...new Set(records.map((r) => (r.kindLabel ?? r.kind).trim()))];
  return labels.map((l, i) => (i ? l.toLowerCase() : l)).join(' e ');
}

