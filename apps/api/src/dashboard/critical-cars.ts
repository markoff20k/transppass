import { OdometerStatus, Prisma } from '@prisma/client';
import {
  materialRequestLabel,
  VEHICLE_CLASS_LABELS,
  type CriticalCarRow,
  type CriticalCars,
  type CriticalCriterion,
  type FleetGroupFilter,
  type MaintenanceCost,
  type MaterialRequestStatus,
  type ScanPeriod,
  type VehicleClass,
  type VehicleScan,
  type VehicleScanAlert,
  type VehicleStatus,
  formatReaisPerKm,
  formatReaisShort,
} from '@app/shared';
import type { PrismaService } from '../prisma/prisma.service';
import type { VehiclesService } from '../vehicles/vehicles.service';
import type { MetricsService } from '../metrics/metrics.service';
import type { AvailabilityService } from '../metrics/availability.service';
import type { MaintenanceCostService } from './maintenance-cost.service';
import { costSideSql } from './maintenance-cost-sql';
import { classifyFoundDefect, FOUND_DEFECT_FAMILIES, type FoundDefectFamilyKey } from './found-defects';
import { FLEET_UNIVERSE, fleetGroupOf, fleetGroupWhere } from './fleet-group';
import { BREAKDOWN_WHERE, lastKmDay, mkbfThrough } from './km-through';
import { realEventLabel } from '../events/events.service';

/**
 * Carros críticos e Raio-x do carro: a conta única por trás do cartão "Carros críticos" do
 * Dashboard, da aba Raio-x da ficha do carro e das ferramentas carros_criticos e raio_x_carro da
 * ia.Transppass. Tela e IA chamam estas funções: o número é o mesmo.
 *
 * Regras do projeto que valem aqui: quebra = evento com retorno não programado (fichas A/S/T, a
 * mesma conta do MKBF); OS aberta à mão nunca conta o carro como parado (a situação vem do
 * VehiclesService.overview, que já segue a regra); Bacalhau = carro parado aguardando peça; o
 * carro é citado pelo prefixo do CCO. Tudo agregado no banco, sem consulta por carro.
 */

export interface CriticalDeps {
  prisma: PrismaService;
  /** `scanOverview` é a parte da ficha que o raio-x usa; sem ele (testes), vale a ficha inteira. */
  vehicles: Pick<VehiclesService, 'overview'> & Partial<Pick<VehiclesService, 'scanOverview'>>;
  metrics: MetricsService;
  maintenanceCost: MaintenanceCostService;
  /** Horas paradas e disponibilidade por carro. Sem ele, o raio-x usa só a % do MetricsService e o ranking sai sem o critério de horas paradas. */
  availability?: AvailabilityService;
  /** Relógio (testes). */
  now?: () => Date;
}

const DAY_MS = 86_400_000;
/** Período padrão: os últimos 90 dias até o último dia com km da frota. */
export const SCAN_DEFAULT_DAYS = 90;
/** Teto do período: um ano. */
export const SCAN_MAX_DAYS = 366;
/** Reincidência: o mesmo sistema volta em até 30 dias. */
export const REINCIDENCE_WINDOW_DAYS = 30;
/** Fichas do mesmo sistema a menos de 48 h uma da outra são o mesmo episódio (socorro e recolhida da mesma falha). */
export const SAME_EPISODE_HOURS = 48;
/** Fichas de quebra (a mesma regra do MKBF e das Maiores falhas). */
const BREAKDOWN_KINDS = ['A', 'S', 'T'];
/** Pedidos de material ainda em aberto (nem entregues nem cancelados). */
const OPEN_REQUEST: MaterialRequestStatus[] = ['REQUESTED', 'SEPARATED', 'WAITING_PART'];
/** Quantas quebras o raio-x lista. */
const SCAN_BREAK_LIST = 60;

export const dayNum = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
const dayOf = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
export const addDays = (iso: string, n: number) => dayOf(dayNum(iso) + n);
/** Dia civil local (o servidor roda no fuso de São Paulo, como o MKBF e a disponibilidade). */
export const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const localStart = (iso: string) => new Date(`${iso}T00:00:00`);
const localEnd = (iso: string) => new Date(`${iso}T23:59:59.999`);
/** Dia de São Paulo de um instante (UTC−3, sem horário de verão). */
const brtDay = (d: Date) => new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
const brtStart = (iso: string) => new Date(`${iso}T00:00:00-03:00`);
export const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
export const fmtInt = (n: number) => Math.round(n).toLocaleString('pt-BR');
export const fmtDec = (n: number, d = 1) => n.toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
export const techLabel = (t: string) => (t === 'EBUS' ? 'Elétrico' : 'Diesel');
export const classLabel = (c: string | null) => (c ? (VEHICLE_CLASS_LABELS[c as VehicleClass] ?? c) : null);
export const carLabel = (v: { ccoPrefix?: string | null; code: string }) => v.ccoPrefix ?? v.code;

// --- Reincidência (sem banco) ------------------------------------------------

/** Uma ficha de quebra (A/S/T) com o defeito constatado. */
export interface BreakdownRecord {
  vehicleId: string;
  openedAt: Date;
  foundCode: string | null;
  foundText: string | null;
}

export interface ReincidenceFamily {
  family: FoundDefectFamilyKey;
  /** Nome do sistema, como o cartão Maiores falhas escreve. */
  label: string;
  /** Voltas no período: episódio cujo anterior do mesmo sistema foi até 30 dias antes. */
  returns: number;
  /** Os episódios envolvidos (as voltas e os que elas repetem), em ordem. */
  days: string[];
  /** Defeitos (itens) que se repetem dentro desses episódios. */
  repeatedItems: { label: string; count: number }[];
}

export interface ReincidenceOfCar {
  /** Total de voltas no período, somados os sistemas. */
  returns: number;
  /** Episódios de quebra com defeito constatado no período. */
  episodes: number;
  /** Fichas de quebra do período sem defeito constatado (fora da conta). */
  unclassified: number;
  families: ReincidenceFamily[];
}

/**
 * Reincidência por carro: as fichas de quebra de cada carro, por sistema (família do defeito
 * constatado, a mesma classificação do cartão Maiores falhas). Fichas do mesmo sistema a menos
 * de 48 h formam um episódio; volta = episódio no período cujo anterior do mesmo sistema foi até
 * 30 dias antes (o anterior pode ser de antes do período). `rows` deve cobrir de 30 dias antes
 * de `from` até `to`.
 */
export function reincidenceByVehicle(rows: readonly BreakdownRecord[], from: string, to: string): Map<string, ReincidenceOfCar> {
  const byCar = new Map<string, { at: number; family: FoundDefectFamilyKey; item: string; label: string }[]>();
  const unclassified = new Map<string, number>();
  for (const r of rows) {
    const d = brtDay(r.openedAt);
    if (d > to) continue;
    const k = classifyFoundDefect(r.foundCode, r.foundText);
    if (k.notDefect) {
      if (d >= from) unclassified.set(r.vehicleId, (unclassified.get(r.vehicleId) ?? 0) + 1);
      continue;
    }
    const list = byCar.get(r.vehicleId) ?? [];
    list.push({ at: r.openedAt.getTime(), family: k.family, item: k.item, label: k.label });
    byCar.set(r.vehicleId, list);
  }
  const out = new Map<string, ReincidenceOfCar>();
  const fromMs = brtStart(from).getTime();
  const ids = new Set([...byCar.keys(), ...unclassified.keys()]);
  for (const id of ids) {
    const list = (byCar.get(id) ?? []).sort((a, b) => a.at - b.at);
    const byFamily = new Map<FoundDefectFamilyKey, typeof list>();
    for (const r of list) byFamily.set(r.family, [...(byFamily.get(r.family) ?? []), r]);
    const families: ReincidenceFamily[] = [];
    let episodesInPeriod = 0;
    let returns = 0;
    for (const [family, recs] of byFamily) {
      // Episódios: fichas do mesmo sistema a menos de 48 h da anterior são a mesma quebra.
      const episodes: { at: number; items: Map<string, string> }[] = [];
      for (const r of recs) {
        const last = episodes[episodes.length - 1];
        if (last && r.at - last.at < SAME_EPISODE_HOURS * 3_600_000) last.items.set(r.item, r.label);
        else episodes.push({ at: r.at, items: new Map([[r.item, r.label]]) });
      }
      const involved = new Set<number>();
      let familyReturns = 0;
      episodes.forEach((e, i) => {
        if (e.at < fromMs) return;
        episodesInPeriod += 1;
        const prev = episodes[i - 1];
        if (prev && e.at - prev.at <= REINCIDENCE_WINDOW_DAYS * DAY_MS) {
          familyReturns += 1;
          involved.add(i - 1);
          involved.add(i);
        }
      });
      if (!familyReturns) continue;
      returns += familyReturns;
      const itemCount = new Map<string, { label: string; count: number }>();
      for (const i of involved) {
        for (const [item, label] of (episodes[i] as (typeof episodes)[number]).items) {
          const cur = itemCount.get(item) ?? { label, count: 0 };
          cur.count += 1;
          itemCount.set(item, cur);
        }
      }
      families.push({
        family,
        label: FOUND_DEFECT_FAMILIES[family],
        returns: familyReturns,
        days: [...involved].sort((a, b) => a - b).map((i) => brtDay(new Date((episodes[i] as (typeof episodes)[number]).at))),
        repeatedItems: [...itemCount.values()].filter((x) => x.count > 1).sort((a, b) => b.count - a.count),
      });
    }
    families.sort((a, b) => b.returns - a.returns || a.label.localeCompare(b.label, 'pt-BR'));
    out.set(id, { returns, episodes: episodesInPeriod, unclassified: unclassified.get(id) ?? 0, families });
  }
  return out;
}

/** "3 quebras do mesmo sistema (Freios) em até 30 dias: 01/10, 15/10, 28/10". */
export function reincidenceText(f: { label: string; days: string[]; repeatedItems: { label: string; count: number }[] }): string {
  const items = f.repeatedItems.length ? `; repetiu ${f.repeatedItems.map((x) => `${x.label} (${x.count}×)`).join(', ')}` : '';
  return `${f.days.length} quebras do mesmo sistema (${f.label}) com intervalo de até ${REINCIDENCE_WINDOW_DAYS} dias: ${f.days.map(fmtDay).join(', ')}${items}`;
}

// --- Ranking (sem banco) -------------------------------------------------------

export interface CriticalInput {
  vehicleId: string;
  values: Partial<Record<CriticalCriterion, number>>;
}

export interface CriticalRanked {
  vehicleId: string;
  /** Soma das notas (0 a 1 por critério: o valor ÷ o maior da frota recortada). */
  score: number;
  /** Posição do carro em cada critério (1 = o pior); nulo quando o valor é zero. */
  positions: Partial<Record<CriticalCriterion, number | null>>;
  /** A nota de cada critério (o valor ÷ o maior), a soma é `score`. */
  parts: Partial<Record<CriticalCriterion, number>>;
}

/**
 * Nota de cada carro: em cada critério, o valor dividido pelo maior valor entre os carros (o pior
 * vale 1); a nota é a soma. Empate sai pelo número de quebras e depois pelo custo. Critério que
 * nenhum carro tem (sem dado) não entra.
 */
export function rankCritical(rows: readonly CriticalInput[], criteria: readonly CriticalCriterion[]): CriticalRanked[] {
  const max = new Map<CriticalCriterion, number>();
  const positions = new Map<CriticalCriterion, Map<string, number>>();
  for (const c of criteria) {
    const withValue = rows.filter((r) => (r.values[c] ?? 0) > 0).sort((a, b) => (b.values[c] ?? 0) - (a.values[c] ?? 0));
    max.set(c, withValue[0]?.values[c] ?? 0);
    // Competição: valores iguais dividem a posição.
    const pos = new Map<string, number>();
    withValue.forEach((r, i) => {
      const prev = withValue[i - 1];
      pos.set(r.vehicleId, prev && prev.values[c] === r.values[c] ? (pos.get(prev.vehicleId) as number) : i + 1);
    });
    positions.set(c, pos);
  }
  return rows
    .map((r) => {
      let score = 0;
      const p: Partial<Record<CriticalCriterion, number | null>> = {};
      const parts: Partial<Record<CriticalCriterion, number>> = {};
      for (const c of criteria) {
        const m = max.get(c) ?? 0;
        const part = m > 0 ? (r.values[c] ?? 0) / m : 0;
        score += part;
        parts[c] = part;
        p[c] = positions.get(c)?.get(r.vehicleId) ?? null;
      }
      return { vehicleId: r.vehicleId, score, positions: p, parts, q: r.values.quebras ?? 0, cost: r.values.custoCorretivo ?? 0 };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || b.q - a.q || b.cost - a.cost)
    .map(({ vehicleId, score, positions: p, parts }) => ({ vehicleId, score, positions: p, parts }));
}

/** O motivo principal: o critério que mais pesa na nota; no empate, a melhor posição e a ordem dos critérios. */
export function mainCriterion(r: Pick<CriticalRanked, 'parts' | 'positions'>, criteria: readonly CriticalCriterion[]): CriticalCriterion {
  let best = criteria[0] as CriticalCriterion;
  for (const c of criteria) {
    const a = r.parts[c] ?? 0;
    const b = r.parts[best] ?? 0;
    if (a > b + 1e-9 || (Math.abs(a - b) <= 1e-9 && (r.positions[c] ?? Infinity) < (r.positions[best] ?? Infinity))) best = c;
  }
  return best;
}

/** A fatia (0 a 1) da parte no total; nula sem total. */
export const shareOf = (part: number, total: number) => (total > 0 ? Math.min(1, part / total) : null);

// --- Período ---------------------------------------------------------------------

/**
 * O período da conta. Sem nenhum dia pedido: os últimos 90 dias até o último dia com km da frota
 * (nunca depois de hoje). Com período: sempre o pedido (o fim limitado a hoje); só encurta quando
 * o km da frota inteira ainda não chegou ao fim dele, e então termina no último dia com km.
 */
export async function resolveScanPeriod(prisma: Pick<PrismaService, 'odometerReading'>, now: Date, de?: string, ate?: string): Promise<ScanPeriod> {
  const today = localDay(now);
  const last = await lastKmDay(prisma, addDays(today, 1));
  if (!de && !ate) {
    const to = last && last <= today ? last : today;
    const from = addDays(to, -(SCAN_DEFAULT_DAYS - 1));
    return { requested: { from, to }, used: { from, to }, fellBack: false, dataThrough: last, isDefault: true };
  }
  let to = ate ?? (last && (!de || last >= de) ? last : today);
  if (to > today) to = today;
  let from = de ?? addDays(to, -(SCAN_DEFAULT_DAYS - 1));
  if (from > to) from = to;
  const requested = { from, to };
  if (last && last >= from && last < to) return { requested, used: { from, to: last }, fellBack: true, dataThrough: last, isDefault: false };
  return { requested, used: { from, to }, fellBack: false, dataThrough: last, isDefault: false };
}

/** Fichas de quebra (A/S/T) da frota (ou dos carros) de 30 dias antes do período até o fim dele. */
function breakdownRecords(prisma: PrismaService, from: string, to: string, vehicleIds?: string[]): Promise<BreakdownRecord[]> {
  return prisma.maintenanceRecord.findMany({
    where: {
      kind: { in: BREAKDOWN_KINDS },
      openedAt: { gte: brtStart(addDays(from, -REINCIDENCE_WINDOW_DAYS)), lt: brtStart(addDays(to, 1)) },
      vehicle: { application: 'FROTA' },
      ...(vehicleIds ? { vehicleId: vehicleIds.length === 1 ? (vehicleIds[0] as string) : { in: vehicleIds } } : {}),
    },
    select: { vehicleId: true, openedAt: true, foundCode: true, foundText: true },
    orderBy: { openedAt: 'asc' },
  });
}

/**
 * Até onde valem as quebras e o MKBF dentro do período: o corte dos cartões MKBF e Quebras (o
 * último dia com km e fichas de quebra, `mkbfThrough`). O período da tela segue até o último dia
 * com km (custo, km e disponibilidade não dependem das fichas); só a parte das quebras termina
 * antes. `through` vem preenchido quando esse dia é anterior ao fim do período.
 */
async function breakdownsCut(prisma: Pick<PrismaService, 'odometerReading' | 'failureEvent'>, to: string): Promise<{ to: string; through: string | null }> {
  const cut = await mkbfThrough(prisma, addDays(to, 1));
  return cut.day && cut.day < to ? { to: cut.day, through: cut.day } : { to, through: null };
}

// --- Carros críticos ----------------------------------------------------------------

export interface CriticalCarsInput {
  from?: string;
  to?: string;
  limit: number;
  /** O filtro de grupo dos indicadores; nulo é a frota inteira. */
  group: FleetGroupFilter | null;
}

/**
 * Ranking dos carros que mais pesam no período (quebras, custo corretivo de peças, reincidência e
 * horas paradas) e o resumo: quanto os `limit` primeiros concentram do total da frota recortada
 * em cada critério, somado no servidor.
 */
export async function computeCriticalCars(deps: CriticalDeps, q: CriticalCarsInput): Promise<CriticalCars> {
  const now = deps.now?.() ?? new Date();
  const period = await resolveScanPeriod(deps.prisma, now, q.from, q.to);
  const { from, to } = period.used;
  const group = q.group ? fleetGroupOf(q.group) : null;
  const [cars, fleetCount] = await Promise.all([
    deps.prisma.vehicle.findMany({
      where: group ? fleetGroupWhere(group) : FLEET_UNIVERSE,
      select: { id: true, code: true, ccoPrefix: true, technology: true, vehicleClass: true, manufacturer: true, model: true, status: true },
    }),
    group ? deps.prisma.vehicle.count({ where: FLEET_UNIVERSE }) : Promise.resolve(0),
  ]);
  const ids = cars.map((c) => c.id);
  const fleetScope = group ? { vehicles: ids.length, fleet: fleetCount } : undefined;
  const empty: CriticalCars = {
    ...period,
    criteria: [],
    cars: ids.length,
    running: 0,
    km: 0,
    totals: { breakdowns: 0, correctiveCost: 0, returns: 0, downHours: null },
    top: { count: 0, breakdowns: 0, correctiveCost: 0, returns: 0, downHours: null },
    shares: { breakdowns: null, correctiveCost: null, returns: null, downHours: null },
    perCar: { breakdowns: null, correctiveCost: null, returns: null, downHours: null, mkbf: null },
    cut: Math.max(10, q.limit),
    ranking: [],
    ...(fleetScope ? { fleetScope } : {}),
  };
  if (!ids.length) return empty;
  const all = !group;
  const idFilter = all ? {} : { vehicleId: { in: ids } };
  const idSql = all ? Prisma.empty : Prisma.sql`AND r."vehicleId" IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})`;

  // As quebras são as do cartão Quebras (mesmo universo, sem cancelada) e contam até o mesmo dia.
  const bCut = await breakdownsCut(deps.prisma, to);
  const kmBy = (until: string) =>
    deps.prisma.odometerReading.groupBy({
      by: ['vehicleId'],
      where: { readAt: { gte: localStart(from), lte: localEnd(until) }, status: { not: OdometerStatus.REJECTED }, deltaKm: { gt: 0 }, vehicle: { application: 'FROTA' }, ...idFilter },
      _sum: { deltaKm: true },
    });
  const [breaks, km, kmCut, cost, records, impact] = await Promise.all([
    deps.prisma.failureEvent.groupBy({ by: ['vehicleId'], where: { ...BREAKDOWN_WHERE, reportedAt: { gte: localStart(from), lte: localEnd(bCut.to) }, ...idFilter }, _count: { _all: true } }),
    kmBy(to),
    // O km do MKBF é o dos mesmos dias das quebras; sem corte, é o km do período.
    bCut.through ? kmBy(bCut.to) : Promise.resolve(null),
    deps.prisma.$queryRaw<{ vehicleId: string; corrective: number; preventive: number }[]>`
      SELECT r."vehicleId" AS "vehicleId",
             coalesce(sum(m."totalCost") FILTER (WHERE (${costSideSql}) = 'corrective'), 0)::float AS corrective,
             coalesce(sum(m."totalCost") FILTER (WHERE (${costSideSql}) = 'preventive'), 0)::float AS preventive
      FROM maintenance_record_materials m
      JOIN maintenance_records r ON r.id = m."recordId"
      JOIN vehicles v ON v.id = r."vehicleId"
      WHERE v.application = 'FROTA'
        AND m."appliedAt" >= (${from}::date + interval '3 hours') AND m."appliedAt" < (${to}::date + interval '1 day 3 hours')
        ${idSql}
      GROUP BY 1`,
    breakdownRecords(deps.prisma, from, to, all ? undefined : ids),
    deps.availability ? deps.availability.impact(from, to) : Promise.resolve(null),
  ]);

  const inScope = new Set(ids);
  const breaksOf = new Map(breaks.map((b) => [b.vehicleId, b._count._all]));
  const kmOf = new Map(km.map((k) => [k.vehicleId, k._sum.deltaKm ?? 0]));
  const kmMkbfOf = kmCut ? new Map(kmCut.map((k) => [k.vehicleId, k._sum.deltaKm ?? 0])) : kmOf;
  const costOf = new Map(cost.map((c) => [c.vehicleId, { corrective: Number(c.corrective), preventive: Number(c.preventive) }]));
  const reinc = reincidenceByVehicle(records, from, to);
  const downOf = new Map((impact?.cars ?? []).filter((c) => inScope.has(c.vehicleId)).map((c) => [c.vehicleId, c]));

  const criteria: CriticalCriterion[] = ['quebras', 'custoCorretivo', 'reincidencias', ...(impact ? (['horasParadas'] as const) : [])];
  const inputs: CriticalInput[] = ids.map((id) => ({
    vehicleId: id,
    values: {
      quebras: breaksOf.get(id) ?? 0,
      custoCorretivo: costOf.get(id)?.corrective ?? 0,
      reincidencias: reinc.get(id)?.returns ?? 0,
      ...(impact ? { horasParadas: (downOf.get(id)?.minutes ?? 0) / 60 } : {}),
    },
  }));
  const ranked = rankCritical(inputs, criteria);

  const running = [...kmOf.entries()].filter(([id, k]) => inScope.has(id) && k > 0).length;
  const totals = { breakdowns: 0, km: 0, kmMkbf: 0, correctiveCost: 0, returns: 0, downHours: 0 };
  for (const id of ids) {
    totals.breakdowns += breaksOf.get(id) ?? 0;
    totals.km += kmOf.get(id) ?? 0;
    totals.kmMkbf += kmMkbfOf.get(id) ?? 0;
    totals.correctiveCost += costOf.get(id)?.corrective ?? 0;
    totals.returns += reinc.get(id)?.returns ?? 0;
    totals.downHours += (downOf.get(id)?.minutes ?? 0) / 60;
  }
  const byId = new Map(cars.map((c) => [c.id, c]));
  const rows: CriticalCarRow[] = ranked.slice(0, q.limit).map((r, idx) => {
    const c = byId.get(r.vehicleId) as (typeof cars)[number];
    const b = breaksOf.get(r.vehicleId) ?? 0;
    const k = kmOf.get(r.vehicleId) ?? 0;
    const co = costOf.get(r.vehicleId);
    const re = reinc.get(r.vehicleId);
    const dn = downOf.get(r.vehicleId);
    return {
      vehicleId: c.id,
      code: c.code,
      ccoPrefix: c.ccoPrefix,
      technology: c.technology,
      vehicleClass: c.vehicleClass,
      status: c.status as VehicleStatus,
      rank: idx + 1,
      score: Math.round(r.score * 100) / 100,
      breakdowns: b,
      km: Math.round(k),
      mkbf: b > 0 ? Math.round((kmMkbfOf.get(r.vehicleId) ?? 0) / b) : null,
      correctiveCost: Math.round((co?.corrective ?? 0) * 100) / 100,
      preventiveCost: Math.round((co?.preventive ?? 0) * 100) / 100,
      correctivePerKm: k > 0 && co ? co.corrective / k : null,
      returns: re?.returns ?? 0,
      systems: (re?.families ?? []).slice(0, 3).map((f) => ({ label: f.label, returns: f.returns })),
      downHours: impact ? Math.round((dn?.minutes ?? 0) / 60) : null,
      retainedDays: impact ? (dn?.retainedDays ?? 0) : null,
      positions: Object.fromEntries(criteria.map((x) => [x, r.positions[x] ?? null])) as CriticalCarRow['positions'],
      main: mainCriterion(r, criteria),
    };
  });
  const breakdownsThrough = bCut.through ? { breakdownsThrough: bCut.through } : {};
  if (!rows.length) return { ...empty, ...breakdownsThrough, criteria, running, km: Math.round(totals.km) };

  // A fatia dos primeiros: somada no servidor sobre os valores exatos (as horas, em minutos).
  const top = { count: rows.length, breakdowns: 0, correctiveCost: 0, returns: 0, downHours: 0 };
  for (const r of ranked.slice(0, q.limit)) {
    top.breakdowns += breaksOf.get(r.vehicleId) ?? 0;
    top.correctiveCost += costOf.get(r.vehicleId)?.corrective ?? 0;
    top.returns += reinc.get(r.vehicleId)?.returns ?? 0;
    top.downHours += (downOf.get(r.vehicleId)?.minutes ?? 0) / 60;
  }
  const per = (n: number) => (running > 0 ? n / running : null);
  return {
    ...period,
    ...breakdownsThrough,
    criteria,
    cars: ids.length,
    running,
    km: Math.round(totals.km),
    totals: {
      breakdowns: totals.breakdowns,
      correctiveCost: Math.round(totals.correctiveCost * 100) / 100,
      returns: totals.returns,
      downHours: impact ? Math.round(totals.downHours) : null,
    },
    top: {
      count: top.count,
      breakdowns: top.breakdowns,
      correctiveCost: Math.round(top.correctiveCost * 100) / 100,
      returns: top.returns,
      downHours: impact ? Math.round(top.downHours) : null,
    },
    shares: {
      breakdowns: shareOf(top.breakdowns, totals.breakdowns),
      correctiveCost: shareOf(top.correctiveCost, totals.correctiveCost),
      returns: shareOf(top.returns, totals.returns),
      downHours: impact ? shareOf(top.downHours, totals.downHours) : null,
    },
    perCar: {
      breakdowns: per(totals.breakdowns),
      correctiveCost: per(totals.correctiveCost),
      returns: per(totals.returns),
      downHours: impact ? per(totals.downHours) : null,
      mkbf: totals.breakdowns > 0 ? Math.round(totals.kmMkbf / totals.breakdowns) : null,
    },
    cut: Math.max(10, q.limit),
    ranking: rows,
    ...(fleetScope ? { fleetScope } : {}),
  };
}

// --- Raio-x do carro -------------------------------------------------------------------

/** Carros que rodaram no período (km > 0), na frota ou no grupo. */
async function runningCars(prisma: PrismaService, ids: string[] | undefined, from: string, to: string): Promise<number> {
  const rows = await prisma.odometerReading.groupBy({
    by: ['vehicleId'],
    where: { readAt: { gte: localStart(from), lte: localEnd(to) }, status: { not: OdometerStatus.REJECTED }, deltaKm: { gt: 0 }, vehicle: { application: 'FROTA' }, ...(ids ? { vehicleId: { in: ids } } : {}) },
    _sum: { deltaKm: true },
  });
  return rows.length;
}

/** Defeito constatado (rótulo do cartão Maiores falhas) da ficha de cada OS de quebra. */
async function defectsOfOs(prisma: PrismaService, os: string[], vehicleId: string): Promise<Map<string, string>> {
  if (!os.length) return new Map();
  const rows = await prisma.maintenanceRecord.findMany({ where: { vehicleId, externalOs: { in: os } }, select: { externalOs: true, foundCode: true, foundText: true } });
  const out = new Map<string, string>();
  for (const r of rows) {
    const k = classifyFoundDefect(r.foundCode, r.foundText);
    if (!k.notDefect) out.set(r.externalOs, `${FOUND_DEFECT_FAMILIES[k.family]}: ${k.label}`);
  }
  return out;
}

/** Disponibilidade do carro × grupo × frota (a mesma conta do cartão). */
async function availabilityOf(deps: CriticalDeps, vehicleId: string, groupIds: string[], from: string, to: string): Promise<VehicleScan['availability']> {
  if (deps.availability) {
    const [car, group, fleet] = await Promise.all([deps.availability.summary(from, to, vehicleId), deps.availability.summary(from, to, groupIds), deps.availability.summary(from, to)]);
    if (car.days === 0) return null;
    return {
      days: car.days,
      car: { operational: car.operational, target: car.target, hoursPerDay: car.hoursPerCar, downHours: Math.round(car.downMinutes / 60), retainedDays: car.notReady },
      group: { operational: group.operational, downHoursPerCar: group.fleet > 0 ? Math.round(group.downMinutes / 60 / group.fleet) : null },
      fleet: { operational: fleet.operational, downHoursPerCar: fleet.fleet > 0 ? Math.round(fleet.downMinutes / 60 / fleet.fleet) : null },
    };
  }
  const [car, group] = await Promise.all([deps.metrics.availability(localStart(from), localStart(to), vehicleId), deps.metrics.availability(localStart(from), localStart(to), groupIds)]);
  if (car === null) return null;
  return {
    days: 0,
    car: { operational: car, target: null, hoursPerDay: null, downHours: null, retainedDays: null },
    group: { operational: group, downHoursPerCar: null },
    fleet: { operational: null, downHoursPerCar: null },
  };
}

/** Quantos ramos do raio-x vão ao banco ao mesmo tempo. */
const SCAN_PARALLEL = 4;

/** Roda as tarefas com no máximo `limit` ao mesmo tempo; o resultado sai na ordem das tarefas. Falhou uma, as que não começaram não começam. */
async function limited<T extends readonly (() => PromiseLike<unknown>)[]>(limit: number, tasks: readonly [...T]): Promise<{ -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const out: unknown[] = new Array(tasks.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < tasks.length) {
      const i = next;
      next += 1;
      try {
        out[i] = await (tasks[i] as () => PromiseLike<unknown>)();
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return out as { -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> };
}

/**
 * Tudo o que o PCM precisa para decidir o que fazer com UM carro, ao lado do grupo dele (mesma
 * tecnologia e classe) e da frota, no mesmo período. Nulo quando o carro não existe.
 */
export async function computeVehicleScan(deps: CriticalDeps, vehicleId: string, de?: string, ate?: string): Promise<VehicleScan | null> {
  const now = deps.now?.() ?? new Date();
  const v = await deps.prisma.vehicle.findUnique({
    where: { id: vehicleId },
    select: { id: true, code: true, ccoPrefix: true, technology: true, vehicleClass: true, manufacturer: true, model: true, lot: true, status: true, currentKm: true, isActive: true, application: true },
  });
  if (!v) return null;
  const period = await resolveScanPeriod(deps.prisma, now, de, ate);
  const { from, to } = period.used;

  // O grupo do carro: mesma tecnologia e classe, só a frota.
  const groupRows = await deps.prisma.vehicle.findMany({
    where: { application: 'FROTA', technology: v.technology, ...(v.vehicleClass ? { vehicleClass: v.vehicleClass } : {}) },
    select: { id: true },
  });
  const groupIds = groupRows.map((r) => r.id);
  const groupName = [techLabel(v.technology), classLabel(v.vehicleClass)].filter(Boolean).join(' · ');
  const groupFilter = { technologies: [v.technology], ...(v.vehicleClass ? { classes: [v.vehicleClass] } : {}) };

  // Quebras e MKBF pela conta dos cartões: mesmo universo e mesmo corte (o último dia com km e fichas).
  const bCut = await breakdownsCut(deps.prisma, to);
  // Os ramos saem poucos de cada vez, não todos juntos: uma rajada de mais de cem consultas num conjunto
  // pequeno de conexões faz as últimas esperarem até o banco recusar, e o raio-x inteiro falha.
  const [overview, requests, events, mkbfCar, mkbfGroup, mkbfFleet, costCar, costGroup, costFleet, records, availability, groupRunning, fleetRunning] = await limited(SCAN_PARALLEL, [
    // Só a parte da ficha que o raio-x usa (a mesma conta, sem as leituras da página do carro).
    () => deps.vehicles.scanOverview ? deps.vehicles.scanOverview(v.id, now) : deps.vehicles.overview(v.id, now),
    () => deps.prisma.materialRequest.findMany({
      where: { status: { in: OPEN_REQUEST }, OR: [{ workOrder: { vehicleId: v.id } }, { event: { vehicleId: v.id } }] },
      orderBy: { requestedAt: 'asc' },
      take: 15,
      select: {
        status: true,
        blocksTask: true,
        workOrderId: true,
        eventId: true,
        quantity: true,
        requestedAt: true,
        workOrder: { select: { code: true } },
        material: { select: { code: true, description: true, unit: true, stockQty: true } },
        partWaiting: { select: { expectedAt: true, resolvedAt: true } },
      },
    }),
    () => deps.prisma.failureEvent.findMany({
      where: { ...BREAKDOWN_WHERE, vehicleId: v.id, reportedAt: { gte: localStart(from), lte: localEnd(bCut.to) } },
      orderBy: { reportedAt: 'desc' },
      select: { reportedAt: true, fichaKind: true, externalOs: true, ccoDefect: true, reportedDescription: true, isImported: true, lostTrips: true, catalogItem: { select: { description: true } } },
    }),
    () => deps.metrics.mkbf(localStart(from), localEnd(bCut.to), v.id),
    () => deps.metrics.mkbf(localStart(from), localEnd(bCut.to), groupIds),
    () => deps.metrics.mkbf(localStart(from), localEnd(bCut.to)),
    () => deps.maintenanceCost.build({ from, to, vehicleId: v.id }),
    () => deps.maintenanceCost.build({ from, to, ...groupFilter }),
    () => deps.maintenanceCost.build({ from, to }),
    () => breakdownRecords(deps.prisma, from, to, groupIds),
    () => availabilityOf(deps, v.id, groupIds, from, to),
    () => runningCars(deps.prisma, groupIds, from, to),
    () => runningCars(deps.prisma, undefined, from, to),
  ]);

  // --- Situação agora
  const wo = overview.openWorkOrder;
  const bacalhau = v.status === 'AWAITING_PART' || !!wo?.bacalhau;
  const stopped = !['AVAILABLE', 'IN_LINE'].includes(v.status);
  const reqs: VehicleScan['now']['requests'] = requests.map((r) => ({
    material: r.material.description,
    materialCode: r.material.code,
    quantity: Math.round(Number(r.quantity) * 100) / 100,
    unit: r.material.unit ?? null,
    status: materialRequestLabel({ status: r.status as MaterialRequestStatus, blocksTask: r.blocksTask, workOrderId: r.workOrderId, eventId: r.eventId }),
    blocksTask: r.blocksTask,
    workOrderCode: r.workOrder?.code ?? null,
    requestedAt: localDay(r.requestedAt),
    stock: Math.round(Number(r.material.stockQty) * 100) / 100,
    expectedAt: r.partWaiting && !r.partWaiting.resolvedAt ? localDay(r.partWaiting.expectedAt) : null,
  }));
  const awaiting = overview.awaitingEntryWorkOrders ?? [];

  // --- Quebras
  const osDefect = await defectsOfOs(deps.prisma, events.map((e) => e.externalOs).filter((x): x is string => !!x), v.id);
  const list = events.slice(0, SCAN_BREAK_LIST).map((e) => {
    const d = e.externalOs ? osDefect.get(e.externalOs) : undefined;
    return {
      day: localDay(e.reportedAt),
      kind: e.fichaKind,
      defect: d ?? e.ccoDefect ?? e.catalogItem?.description ?? (e.reportedDescription ? (e.isImported ? realEventLabel(e.reportedDescription) : e.reportedDescription.slice(0, 90)) : null),
      lostTrips: e.lostTrips || null,
    };
  });
  const byKind: Record<string, number> = {};
  for (const e of events) byKind[e.fichaKind ?? '?'] = (byKind[e.fichaKind ?? '?'] ?? 0) + 1;
  const perCar = (n: number, cars: number) => (cars > 0 ? Math.round((n / cars) * 10) / 10 : null);

  // --- Reincidência (o carro e o grupo, com a mesma regra)
  const reinc = reincidenceByVehicle(records, from, to);
  const mine = reinc.get(v.id);
  let groupReturns = 0;
  let groupEpisodes = 0;
  for (const r of reinc.values()) {
    groupReturns += r.returns;
    groupEpisodes += r.episodes;
  }

  // --- Componentes e preventiva
  const components = overview.components.filter((c) => c.status !== 'OK').map((c) => ({ label: c.label, lifePct: c.lifePct, remainingKm: c.remainingKm, status: c.status as 'NEAR' | 'OVER' }));
  const np = overview.nextPackage;
  // Vencida = a faixa "Vencida" da lista Preventivas na tolerância (passou do limite da tolerância sem
  // serviço), pela conta do cartão das preventivas; passar do gatilho dentro da tolerância não é vencer.
  // Sem a situação (carro fora da conta do cartão, com parada programada), vale o km da parada já passado.
  const sit = np?.situation ?? null;
  const preventive = np ? { name: np.name, windowKm: np.windowKm, kmToWindow: np.kmToWindow, daysToWindow: np.daysToWindow, overdue: sit ? sit.state === 'overdue' : np.kmToWindow < 0, situation: sit } : null;

  // --- Alertas: fatos para o PCM (e a IA) decidirem a ação
  const alerts: VehicleScanAlert[] = [];
  if (bacalhau) alerts.push({ kind: 'bacalhau', text: `Bacalhau: carro parado aguardando peça${wo ? ` na OS ${wo.code} desde ${fmtDay(wo.openedAt.slice(0, 10))}` : ''}` });
  else if (wo && stopped) alerts.push({ kind: 'stopped', text: `Carro parado: OS ${wo.code} desde ${fmtDay(wo.openedAt.slice(0, 10))}, etapa "${wo.stage.label}"${wo.stage.owner ? ` (com ${wo.stage.owner})` : ''}` });
  const waitingPart = reqs.filter((p) => p.blocksTask && (p.status === 'Aguardando peça' || p.stock === 0));
  if (waitingPart.length) alerts.push({ kind: 'part', text: `${waitingPart.length === 1 ? '1 solicitação de material sem saldo segurando serviço' : `${waitingPart.length} solicitações de material sem saldo segurando serviço`}: ${waitingPart.slice(0, 3).map((p) => `${p.material} (${p.materialCode})`).join('; ')}` });
  if (awaiting.length) alerts.push({ kind: 'awaiting', text: `${awaiting.length} OS ${awaiting.length === 1 ? 'aguarda' : 'aguardam'} atuação (carro disponível): ${awaiting.map((w) => w.code).join(', ')}` });
  if (mkbfCar.unscheduledReturns >= 2 && mkbfCar.mkbf !== null && mkbfGroup.mkbf !== null && mkbfCar.mkbf < mkbfGroup.mkbf * 0.7) {
    alerts.push({ kind: 'mkbf', text: `MKBF do carro ${fmtInt(mkbfCar.mkbf)} km, ${fmtInt((1 - mkbfCar.mkbf / mkbfGroup.mkbf) * 100)}% abaixo do grupo ${groupName} (${fmtInt(mkbfGroup.mkbf)} km), com ${mkbfCar.unscheduledReturns} quebras` });
  }
  const groupPerCar = groupRunning > 0 ? mkbfGroup.unscheduledReturns / groupRunning : 0;
  if (mkbfCar.unscheduledReturns >= 3 && groupPerCar > 0 && mkbfCar.unscheduledReturns >= groupPerCar * 2) {
    alerts.push({ kind: 'breakdowns', text: `${mkbfCar.unscheduledReturns} quebras no período, ${fmtDec(mkbfCar.unscheduledReturns / groupPerCar)}× a média por carro do grupo (${fmtDec(groupPerCar)})` });
  }
  for (const f of (mine?.families ?? []).slice(0, 3)) alerts.push({ kind: 'reincidence', text: reincidenceText(f) });
  const carPerKm = costCar.corrective.perKm;
  const groupPerKm = costGroup.corrective.perKm;
  if (carPerKm !== null && groupPerKm !== null && groupPerKm > 0 && carPerKm >= groupPerKm * 1.5 && costCar.corrective.cost >= 1000) {
    alerts.push({ kind: 'cost', text: `Custo corretivo de peças ${formatReaisPerKm(carPerKm)}, ${fmtDec(carPerKm / groupPerKm)}× a média do grupo (${formatReaisPerKm(groupPerKm)}); ${formatReaisShort(costCar.corrective.cost)} no período` });
  } else if (carPerKm === null && costCar.corrective.cost >= 5000 && groupRunning > 0 && costCar.corrective.cost >= (costGroup.corrective.cost / groupRunning) * 2) {
    alerts.push({ kind: 'cost', text: `Custo corretivo de peças ${formatReaisShort(costCar.corrective.cost)}, ${fmtDec(costCar.corrective.cost / (costGroup.corrective.cost / groupRunning))}× a média por carro do grupo` });
  }
  const av = availability?.car;
  if (av && av.operational !== null && av.target !== null && av.operational * 100 < av.target * 100 - 5) {
    alerts.push({ kind: 'availability', text: `Disponibilidade ${fmtDec(av.operational * 100)}% contra meta de ${fmtDec(av.target * 100, 0)}%${av.downHours ? `; ${fmtInt(av.downHours)} h paradas por manutenção não programada` : ''}` });
  }
  if (preventive?.overdue) {
    alerts.push({
      kind: 'preventiveOverdue',
      text: sit?.kmToLimit != null && sit.limitKm !== null
        ? `Preventiva ${preventive.name} vencida: ${fmtInt(-sit.kmToLimit)} km além do limite da tolerância (${fmtInt(sit.limitKm)} km), sem serviço`
        : `Preventiva ${preventive.name} vencida há ${fmtInt(-preventive.kmToWindow)} km`,
    });
  }
  if (sit?.skipped) alerts.push({ kind: 'preventiveOverdue', text: `Pulou a preventiva ${sit.skipped.packageName} de ${fmtInt(sit.skipped.triggerKm)} km: ficou sem serviço e o carro já entrou na faixa da janela seguinte` });
  if (preventive && !preventive.overdue) {
    if (preventive.kmToWindow < 0) {
      // Depois do gatilho sem estar vencida: na tolerância (o que falta é até o limite) ou parada programada com o km já passado.
      alerts.push({
        kind: 'preventiveSoon',
        text: sit?.band && sit.kmToLimit !== null
          ? `Preventiva ${preventive.name} na tolerância, ainda sem serviço: passou ${fmtInt(-preventive.kmToWindow)} km do gatilho e faltam ${fmtInt(sit.kmToLimit)} km até o limite`
          : `Preventiva ${preventive.name} programada: o carro passou ${fmtInt(-preventive.kmToWindow)} km do km da parada`,
      });
    } else if (preventive.kmToWindow <= 1500) {
      alerts.push({ kind: 'preventiveSoon', text: `Preventiva ${preventive.name} vence em ${fmtInt(preventive.kmToWindow)} km${preventive.daysToWindow !== null ? ` (~${preventive.daysToWindow} dias)` : ''}: dá para encaixar se o carro parar` });
    }
  }
  for (const c of components) alerts.push({ kind: 'component', text: `${c.label}: ${c.lifePct}% da vida esperada (${c.status === 'OVER' ? 'vida esperada vencida' : 'acima de 85% da vida'})` });
  if ((overview.daysSinceLastReading ?? 0) >= 3) alerts.push({ kind: 'data', text: `Sem leitura de km há ${overview.daysSinceLastReading} dias` });

  const car: MaintenanceCost = costCar;
  const noData = mkbfCar.kmTraveled === 0 && mkbfCar.unscheduledReturns === 0 && costCar.total === 0 && (mine?.episodes ?? 0) === 0;
  return {
    ...period,
    ...(bCut.through ? { breakdownsThrough: bCut.through } : {}),
    vehicle: {
      id: v.id,
      code: v.code,
      ccoPrefix: v.ccoPrefix,
      technology: v.technology,
      vehicleClass: v.vehicleClass,
      manufacturer: v.manufacturer,
      model: v.model,
      lot: v.lot,
      status: v.status as VehicleStatus,
      isActive: v.isActive,
    },
    group: { name: groupName, cars: groupIds.length, running: groupRunning },
    fleet: { running: fleetRunning },
    noData,
    mkbf: {
      car: { breakdowns: mkbfCar.unscheduledReturns, km: Math.round(mkbfCar.kmTraveled), mkbf: mkbfCar.mkbf },
      group: { breakdowns: mkbfGroup.unscheduledReturns, km: Math.round(mkbfGroup.kmTraveled), mkbf: mkbfGroup.mkbf, breakdownsPerCar: perCar(mkbfGroup.unscheduledReturns, groupRunning) },
      fleet: { breakdowns: mkbfFleet.unscheduledReturns, km: Math.round(mkbfFleet.kmTraveled), mkbf: mkbfFleet.mkbf, breakdownsPerCar: perCar(mkbfFleet.unscheduledReturns, fleetRunning) },
    },
    breakdowns: { total: events.length, byKind, list },
    reincidence: {
      returns: mine?.returns ?? 0,
      episodes: mine?.episodes ?? 0,
      unclassified: mine?.unclassified ?? 0,
      rate: mine && mine.episodes > 0 ? mine.returns / mine.episodes : null,
      groupRate: groupEpisodes > 0 ? groupReturns / groupEpisodes : null,
      systems: (mine?.families ?? []).map((f) => ({ label: f.label, returns: f.returns, days: f.days, repeatedItems: f.repeatedItems })),
    },
    cost: {
      used: car.used,
      fellBack: car.fellBack,
      dataThrough: car.dataThrough,
      car: { preventive: car.preventive.cost, onCondition: car.onCondition.cost, corrective: car.corrective.cost, total: car.total, correctivePerKm: car.corrective.perKm, preventivePerKm: car.preventive.perKm, km: Math.round(car.km) },
      group: { corrective: costGroup.corrective.cost, correctivePerKm: costGroup.corrective.perKm, correctivePerCar: groupRunning > 0 ? costGroup.corrective.cost / groupRunning : null },
      fleet: { corrective: costFleet.corrective.cost, correctivePerKm: costFleet.corrective.perKm, correctivePerCar: fleetRunning > 0 ? costFleet.corrective.cost / fleetRunning : null },
      topCorrective: car.topCorrective.slice(0, 5).map((c) => ({ label: c.label, cost: c.cost })),
    },
    availability,
    preventive,
    components,
    now: {
      status: v.status as VehicleStatus,
      stopped,
      bacalhau,
      openWorkOrder: wo ? { id: wo.id, code: wo.code, openedAt: wo.openedAt, stage: wo.stage.label, detail: wo.stage.detail ?? null, owner: wo.stage.owner ?? null, action: wo.stage.action ?? null, bacalhau: !!wo.bacalhau } : null,
      awaitingEntry: awaiting.map((w) => ({ id: w.id, code: w.code, openedAt: w.openedAt, reason: w.reason })),
      requests: reqs,
      km: overview.projectedKm ?? v.currentKm,
      daysSinceLastReading: overview.daysSinceLastReading,
    },
    alerts,
  };
}
