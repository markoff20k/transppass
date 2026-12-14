import { Injectable } from '@nestjs/common';
import { Prisma, WorkOrderStatus } from '@prisma/client';
import { STOPS_VEHICLE } from '../common/manual-work-order';
import { scopeMatcher, type VehicleScope } from '../common/vehicle-scope';
import { PrismaService } from '../prisma/prisma.service';
import {
  type AvailabilityModel,
  type DayEstimate,
  type FichaRow,
  type RunRow,
  WINDOW_END_MIN,
  WINDOW_MIN,
  WINDOW_START_MIN,
  buildAvailabilityModel,
  dayNumber,
  isoOfDay,
} from './availability-model';

const MIN_MS = 60_000;
const DAY_MS = 86_400_000;
/** De quanto em quanto tempo se confere se chegou dado novo de operação ou de fichas. */
const RECHECK_MS = 60_000;
/**
 * O sistema só é a fonte de um dia quando a oficina de fato trabalhou nele por OS: abaixo desta
 * parte da frota com OS no dia, são OS soltas (teste, treinamento) e não entram na conta.
 */
const SYSTEM_DAY_MIN_SHARE = 0.01;
/** Até onde se procura, para trás, o último dia com dado do sistema. */
const LOOKBACK_DAYS = 400;

type Interval = [number, number];

export interface AvailabilityDay {
  date: string;
  /** Carros da frota em operação no dia (1 quando o escopo é um carro; os do grupo em operação, quando é um grupo). */
  fleet: number;
  /** Minutos de janela do dia, somados os carros: 21 h por carro, menos no dia em andamento. */
  windowMinutes: number;
  /** Minutos indisponíveis dentro da janela, somados os carros. */
  downMinutes: number;
  /** Carros que não estavam aptos na saída, às 4h. */
  notReady: number;
}

export interface AvailabilitySummary {
  /** Disponibilidade operacional: horas disponíveis ÷ horas da janela. Nulo sem dado. */
  operational: number | null;
  /** Frota apta na saída: carros aptos às 4h ÷ frota, na média dos dias. Nulo sem dado. */
  ready: number | null;
  days: number;
  /** Frota média do período. */
  fleet: number;
  windowMinutes: number;
  downMinutes: number;
  /** Carros retidos na saída, somados os dias. */
  notReady: number;
}

export interface AvailabilityHourSlot {
  /** Hora do relógio em que a faixa começa: 4, 5 … 23, 0. */
  hour: number;
  rate: number | null;
}

export type AvailabilityCarKind = 'RETAINED' | 'PARTIAL' | 'IDLE' | 'IMMOBILIZED';

export interface AvailabilityCarRow {
  vehicleId: string;
  kind: AvailabilityCarKind;
  /** Último dia em que rodou (ou teve atividade, no imobilizado). */
  lastRun: string | null;
  /** Minuto do dia da ficha de quebra, quando a parada é parcial. */
  fichaMinute: number | null;
  /** Minutos indisponíveis na janela do dia. */
  minutes: number;
  /** Os trechos indisponíveis, em minutos desde a 0h do dia (a janela vai de 240 a 1500). */
  intervals: [number, number][];
  /** A parada veio (também) de OS do sistema. */
  byWorkOrder: boolean;
}

export interface AvailabilityDayCars {
  date: string;
  /** Dia útil de operação cheia. */
  full: boolean;
  /** O dia é estimado pela operação (verdadeiro) ou medido só pelas OS do sistema. */
  estimated: boolean;
  fleet: number;
  /** Minutos de janela do dia por carro: 21 h, menos no dia em andamento. */
  windowMinutes: number;
  operational: number | null;
  ready: number | null;
  cars: AvailabilityCarRow[];
}

/** O que um carro pesou na disponibilidade de um período. */
export interface AvailabilityImpactRow {
  vehicleId: string;
  /** Minutos indisponíveis na janela, somados os dias. */
  minutes: number;
  /** Dias em que não estava apto na saída. */
  retainedDays: number;
  /** Dias em que saiu e perdeu horas por quebra em operação. */
  partialDays: number;
  /** Último dia em que rodou, quando termina o período ainda retido. */
  lastRun: string | null;
}

export interface AvailabilityImpactData {
  summary: AvailabilitySummary;
  cars: AvailabilityImpactRow[];
}

interface Loaded {
  signature: string;
  model: AvailabilityModel | null;
  /** Frota ativa: só vale como frota quando não há nenhum dado de operação. */
  activeFleet: Set<string>;
}

interface Span {
  vehicleId: string;
  from: number;
  to: number | null;
}

/** Pausa do relógio da OS: o carro rodando com a ficha aberta. `to` nulo: ainda na rua. */
export interface Pause {
  from: number;
  to: number | null;
}

/**
 * Os trechos em que a OS de fato segurou o carro: da abertura à liberação, menos as pausas
 * (em ordem). `to` nulo no último trecho: ainda parado.
 */
export function stoppedSpans(from: number, to: number | null, pauses: Pause[]): [number, number | null][] {
  const out: [number, number | null][] = [];
  const end = to ?? Infinity;
  let cursor = from;
  for (const p of pauses) {
    const left = Math.max(p.from, cursor);
    if (left >= end) break;
    if (left > cursor) out.push([cursor, left]);
    if (p.to === null) return out;
    cursor = Math.max(cursor, p.to);
  }
  if (cursor < end) out.push([cursor, to]);
  return out;
}

interface CarDown {
  intervals: Interval[];
  notReady: boolean;
  byWorkOrder: boolean;
}

interface DayCalc {
  day: number;
  estimate: DayEstimate | null;
  fleet: number;
  /** Minutos da janela já decorridos (a janela inteira em dia fechado). */
  elapsed: number;
  cars: Map<string, CarDown>;
}

/**
 * Disponibilidade da frota na janela de operação (4h à 1h), do jeito que o mercado mede:
 * horas disponíveis ÷ horas da janela, só com os carros da frota em operação.
 *
 * Duas fontes, unidas por carro sem contar a mesma hora duas vezes:
 *  - a operação e as fichas (availability-model), até o último dia de operação que chegou;
 *  - as OS do sistema, da entrada na garagem à liberação, nos dias em que a oficina trabalhou
 *    por elas. A OS aguardando entrada só sinaliza: o carro segue rodando e não conta. A
 *    aberta à mão nunca conta, em etapa nenhuma: o carro dela não fica parado por ela.
 *
 * O retrato da operação é montado uma vez e fica na memória; a cada minuto uma consulta barata
 * confere se chegou dado novo.
 */
@Injectable()
export class AvailabilityService {
  private loaded: Loaded | null = null;
  private checkedAt = 0;
  private pending: Promise<Loaded> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Um ponto por dia com dado, de `fromIso` a `toIso`. Dia sem dado fica de fora. Com escopo, a
   * conta é só dos carros dele: a frota do dia são os carros do escopo em operação, e as horas
   * paradas são as deles (a mesma fórmula da frota; os grupos somados fecham com ela).
   */
  async days(fromIso: string, toIso: string, scope?: VehicleScope): Promise<AvailabilityDay[]> {
    return (await this.range(dayNumber(fromIso), dayNumber(toIso), scope)).map(toDay);
  }

  async summary(fromIso: string, toIso: string, scope?: VehicleScope): Promise<AvailabilitySummary> {
    return summarizeAvailability(await this.days(fromIso, toIso, scope));
  }

  /** A curva de um dia, hora a hora dentro da janela. Nulo quando o dia não tem dado. */
  async hours(dayIso: string, scope?: VehicleScope): Promise<AvailabilityHourSlot[] | null> {
    const day = dayNumber(dayIso);
    const [calc] = await this.range(day, day, scope);
    return calc ? slotsOf(calc) : null;
  }

  /** A curva média dos dias com dado do período: a referência do gráfico por hora. */
  async hoursAverage(fromIso: string, toIso: string): Promise<{ slots: AvailabilityHourSlot[]; days: number }> {
    const calcs = await this.range(dayNumber(fromIso), dayNumber(toIso));
    const curves = calcs.map(slotsOf);
    const slots: AvailabilityHourSlot[] = [];
    for (let s = 0; s < WINDOW_MIN / 60; s += 1) {
      const rates = curves.map((c) => c[s]?.rate ?? null).filter((r): r is number => r !== null);
      slots.push({
        hour: (WINDOW_START_MIN / 60 + s) % 24,
        rate: rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null,
      });
    }
    return { slots, days: calcs.length };
  }

  /** Os carros por trás do número de um dia: retidos, parciais, reserva e imobilizados. */
  async cars(dayIso: string): Promise<AvailabilityDayCars | null> {
    const day = dayNumber(dayIso);
    const [calc] = await this.range(day, day);
    if (!calc) return null;
    const est = calc.estimate;
    const cars: AvailabilityCarRow[] = [];
    for (const [vehicleId, car] of calc.cars) {
      const lastRun = est?.retained.get(vehicleId);
      cars.push({
        vehicleId,
        kind: car.notReady ? 'RETAINED' : 'PARTIAL',
        lastRun: lastRun === undefined ? null : isoOfDay(lastRun),
        fichaMinute: est?.partial.get(vehicleId)?.fichaMinute ?? null,
        minutes: totalOf(car.intervals),
        intervals: car.intervals.map(([a, b]) => [Math.round(a), Math.round(b)]),
        byWorkOrder: car.byWorkOrder,
      });
    }
    for (const [vehicleId, lastRun] of est?.idle ?? []) {
      if (calc.cars.has(vehicleId)) continue;
      cars.push({ vehicleId, kind: 'IDLE', lastRun: isoOfDay(lastRun), fichaMinute: null, minutes: 0, intervals: [], byWorkOrder: false });
    }
    for (const [vehicleId, lastActivity] of est?.immobilized ?? []) {
      cars.push({
        vehicleId,
        kind: 'IMMOBILIZED',
        lastRun: isoOfDay(lastActivity),
        fichaMinute: null,
        minutes: 0,
        intervals: [],
        byWorkOrder: false,
      });
    }
    const s = summarizeAvailability([toDay(calc)]);
    return {
      date: dayIso,
      full: est?.full ?? false,
      estimated: est !== null,
      fleet: calc.fleet,
      windowMinutes: calc.elapsed,
      operational: s.operational,
      ready: s.ready,
      cars,
    };
  }

  /**
   * O período aberto por carro: os mesmos dias e as mesmas horas do número do cartão,
   * somados por carro. A soma dos minutos dos carros é o `downMinutes` do resumo.
   */
  async impact(fromIso: string, toIso: string): Promise<AvailabilityImpactData> {
    const calcs = await this.range(dayNumber(fromIso), dayNumber(toIso));
    const rows = new Map<string, AvailabilityImpactRow>();
    for (const calc of calcs) {
      for (const [vehicleId, car] of calc.cars) {
        const minutes = totalOf(car.intervals);
        if (minutes <= 0) continue;
        const row = rows.get(vehicleId) ?? { vehicleId, minutes: 0, retainedDays: 0, partialDays: 0, lastRun: null };
        row.minutes += minutes;
        if (car.notReady) row.retainedDays += 1;
        else row.partialDays += 1;
        rows.set(vehicleId, row);
      }
    }
    // Quem fecha o período retido leva o último dia em que rodou.
    const last = calcs[calcs.length - 1];
    if (last) {
      for (const [vehicleId, car] of last.cars) {
        const lastRun = car.notReady ? last.estimate?.retained.get(vehicleId) : undefined;
        const row = rows.get(vehicleId);
        if (row && lastRun !== undefined) row.lastRun = isoOfDay(lastRun);
      }
    }
    return {
      summary: summarizeAvailability(calcs.map(toDay)),
      cars: [...rows.values()].sort((a, b) => b.minutes - a.minutes),
    };
  }

  /** O dia mais recente com dado antes de `beforeIso`; com escopo, o dia mais recente com algum carro dele na frota. */
  async lastDay(beforeIso: string, scope?: VehicleScope): Promise<string | null> {
    const { model } = await this.load();
    const hi = Math.min(dayNumber(beforeIso) - 1, localDay(new Date()));
    // Primeiro os dias medidos pelo sistema, que vêm depois do último dia de operação.
    const systemFrom = Math.max(model ? model.lastDay + 1 : -Infinity, hi - LOOKBACK_DAYS);
    if (hi >= systemFrom) {
      const calcs = await this.range(systemFrom, hi, scope);
      const last = calcs[calcs.length - 1];
      if (last) return isoOfDay(last.day);
    }
    if (!model) return null;
    const ids = scope === undefined ? null : typeof scope === 'string' ? [scope] : scope;
    for (let day = Math.min(hi, model.lastDay); day >= model.firstDay; day -= 1) {
      if (!ids) return isoOfDay(day);
      const est = model.days[day - model.firstDay] as DayEstimate;
      if (ids.some((v) => (model.firstRun.get(v) ?? Infinity) <= day && !est.immobilized.has(v))) return isoOfDay(day);
    }
    return null;
  }

  /** Primeiro e último dia com dado: os limites de quem escolhe um dia. */
  async bounds(): Promise<{ first: string | null; last: string | null }> {
    const { model } = await this.load();
    const last = await this.lastDay(isoOfDay(localDay(new Date()) + 1));
    return { first: model ? isoOfDay(model.firstDay) : last, last };
  }

  private async range(from: number, to: number, scope?: VehicleScope): Promise<DayCalc[]> {
    const { model, activeFleet } = await this.load();
    const now = Date.now();
    const first = model ? Math.max(from, model.firstDay) : from;
    const last = Math.min(to, localDay(new Date(now)));
    if (last < first) return [];
    const rows = await this.prisma.workOrder.findMany({
      where: {
        // A OS aberta à mão que aguarda entrada fica fora pelo STOPS_VEHICLE: o carro roda, ela não
        // prende hora nenhuma. A de evento ou preventiva nesse estado é o carro que saiu para rodar
        // pela Garagem (caixinha O): conta só as horas em que ficou parado antes de sair.
        status: { not: WorkOrderStatus.CANCELLED },
        ...STOPS_VEHICLE,
        openedAt: { lt: new Date(localMidnight(last) + WINDOW_END_MIN * MIN_MS) },
        OR: [{ releasedAt: null }, { releasedAt: { gt: new Date(localMidnight(first) + WINDOW_START_MIN * MIN_MS) } }],
      },
      select: { id: true, status: true, vehicleId: true, openedAt: true, releasedAt: true },
    });
    const pauses = await this.pausesOf(rows.map((w) => w.id));
    // Cada OS vai para os dias que ela pode tocar; a janela de um dia entra 1 h no dia seguinte.
    const byDay = new Map<number, Span[]>();
    for (const w of rows) {
      const out = pauses.get(w.id) ?? [];
      // Na rua sem relógio pausado não há o que contar (não deveria existir).
      if (w.status === WorkOrderStatus.AWAITING_ENTRY && !out.some((p) => p.to === null)) continue;
      for (const [from, to] of stoppedSpans(w.openedAt.getTime(), w.releasedAt?.getTime() ?? null, out)) {
        const span: Span = { vehicleId: w.vehicleId, from, to };
        const a = Math.max(localDay(new Date(from)) - 1, first);
        const b = Math.min(localDay(new Date(to ?? now)), last);
        for (let day = a; day <= b; day += 1) {
          const list = byDay.get(day);
          if (list) list.push(span);
          else byDay.set(day, [span]);
        }
      }
    }
    // O grupo vira conjunto uma vez, não a cada dia.
    const members = scope === undefined ? undefined : { ids: typeof scope === 'string' ? [scope] : scope, has: scopeMatcher(scope) };
    const out: DayCalc[] = [];
    for (let day = first; day <= last; day += 1) {
      const calc = calcDay(day, model, activeFleet, byDay.get(day) ?? [], now, members);
      if (calc) out.push(calc);
    }
    return out;
  }

  /**
   * As pausas do relógio de cada OS: o tempo em que o carro rodou com a ficha aberta (caixinha O
   * da Garagem). É o buraco entre um segmento fechado e o seguinte; `to` nulo é o carro ainda
   * na rua. A OS que nunca saiu não tem buraco: o último segmento fecha na liberação.
   */
  private async pausesOf(workOrderIds: string[]): Promise<Map<string, Pause[]>> {
    const out = new Map<string, Pause[]>();
    if (!workOrderIds.length) return out;
    const found = await this.prisma.$queryRaw<{ id: string; from: Date; to: Date | null }[]>`
      SELECT s."workOrderId" AS id, s."endedAt" AS "from", n.next AS "to"
      FROM downtime_segments s
      JOIN work_orders w ON w.id = s."workOrderId"
      LEFT JOIN LATERAL (
        SELECT MIN(x."startedAt") AS next FROM downtime_segments x
        WHERE x."workOrderId" = s."workOrderId" AND x.id <> s.id AND x."startedAt" >= s."endedAt"
      ) n ON true
      WHERE s."workOrderId" IN (${Prisma.join(workOrderIds.map((id) => Prisma.sql`${id}::uuid`))})
        AND s."endedAt" IS NOT NULL
        AND ((n.next IS NULL AND w."releasedAt" IS NULL) OR n.next > s."endedAt")
      ORDER BY s."endedAt"`;
    for (const p of found) {
      const pause: Pause = { from: p.from.getTime(), to: p.to?.getTime() ?? null };
      const list = out.get(p.id);
      if (list) list.push(pause);
      else out.set(p.id, [pause]);
    }
    return out;
  }

  private async load(): Promise<Loaded> {
    if (this.loaded && Date.now() - this.checkedAt < RECHECK_MS) return this.loaded;
    this.pending ??= this.refresh().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async refresh(): Promise<Loaded> {
    const [row] = await this.prisma.$queryRaw<{ signature: string }[]>`
      SELECT concat_ws('|',
        (SELECT count(*) FROM vehicle_line_days),
        (SELECT max(date) FROM vehicle_line_days),
        (SELECT sum("kmInLine" + "kmIdle") FROM vehicle_line_days),
        (SELECT count(*) FROM maintenance_records),
        (SELECT max("openedAt") FROM maintenance_records),
        (SELECT count(*) FROM vehicles WHERE application = 'FROTA' AND "isActive")) AS signature`;
    const signature = row?.signature ?? '';
    if (this.loaded?.signature !== signature) {
      const [runs, fichas, active] = await Promise.all([
        this.prisma.$queryRaw<{ vehicleId: string; day: string; km: number }[]>`
          SELECT d."vehicleId" AS "vehicleId", to_char(d.date, 'YYYY-MM-DD') AS day,
                 sum(d."kmInLine" + d."kmIdle")::float8 AS km
          FROM vehicle_line_days d JOIN vehicles v ON v.id = d."vehicleId"
          WHERE v.application = 'FROTA'
          GROUP BY d."vehicleId", d.date
          HAVING sum(d."kmInLine" + d."kmIdle") > 0`,
        this.prisma.$queryRaw<{ vehicleId: string; openedAt: Date; kind: string }[]>`
          SELECT r."vehicleId" AS "vehicleId", r."openedAt" AS "openedAt", r.kind AS kind
          FROM maintenance_records r JOIN vehicles v ON v.id = r."vehicleId"
          WHERE v.application = 'FROTA'`,
        this.prisma.vehicle.findMany({ where: { isActive: true, application: 'FROTA' }, select: { id: true } }),
      ]);
      const runRows: RunRow[] = runs.map((r) => ({ vehicleId: r.vehicleId, day: dayNumber(r.day), km: r.km }));
      const fichaRows: FichaRow[] = fichas.map((f) => ({
        vehicleId: f.vehicleId,
        day: localDay(f.openedAt),
        minute: f.openedAt.getHours() * 60 + f.openedAt.getMinutes(),
        kind: f.kind,
      }));
      this.loaded = {
        signature,
        model: buildAvailabilityModel(runRows, fichaRows),
        activeFleet: new Set(active.map((v) => v.id)),
      };
    }
    this.checkedAt = Date.now();
    return this.loaded as Loaded;
  }
}

/** Junta os dias num número só: as horas pesam pela janela, a saída pesa pela frota. */
export function summarizeAvailability(days: AvailabilityDay[]): AvailabilitySummary {
  let fleet = 0;
  let windowMinutes = 0;
  let downMinutes = 0;
  let notReady = 0;
  for (const d of days) {
    fleet += d.fleet;
    windowMinutes += d.windowMinutes;
    downMinutes += d.downMinutes;
    notReady += d.notReady;
  }
  return {
    operational: windowMinutes > 0 ? 1 - downMinutes / windowMinutes : null,
    ready: fleet > 0 ? 1 - notReady / fleet : null,
    days: days.length,
    fleet: days.length ? fleet / days.length : 0,
    windowMinutes,
    downMinutes,
    notReady,
  };
}

/** Dia local do servidor, em dias desde 1970 (a mesma régua do modelo). */
function localDay(d: Date): number {
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

/** O instante da 0h local do dia. */
function localMidnight(day: number): number {
  const d = new Date(day * DAY_MS);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()).getTime();
}

function totalOf(intervals: Interval[]): number {
  return intervals.reduce((sum, [a, b]) => sum + (b - a), 0);
}

/** Une intervalos que se tocam: a mesma hora não conta duas vezes para o mesmo carro. */
function merge(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((x, y) => x[0] - y[0]);
  const out: Interval[] = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function toDay(calc: DayCalc): AvailabilityDay {
  let downMinutes = 0;
  let notReady = 0;
  for (const car of calc.cars.values()) {
    downMinutes += totalOf(car.intervals);
    if (car.notReady) notReady += 1;
  }
  return { date: isoOfDay(calc.day), fleet: calc.fleet, windowMinutes: calc.fleet * calc.elapsed, downMinutes, notReady };
}

/** As 21 faixas de uma hora da janela, na ordem em que o dia acontece: 4h, 5h … 23h, 0h. */
function slotsOf(calc: DayCalc): AvailabilityHourSlot[] {
  const end = WINDOW_START_MIN + calc.elapsed;
  const slots: AvailabilityHourSlot[] = [];
  for (let a = WINDOW_START_MIN; a < WINDOW_END_MIN; a += 60) {
    const b = Math.min(a + 60, end);
    const hour = (a / 60) % 24;
    if (b <= a || calc.fleet <= 0) {
      slots.push({ hour, rate: null });
      continue;
    }
    let down = 0;
    for (const car of calc.cars.values()) {
      for (const [x, y] of car.intervals) down += Math.max(0, Math.min(y, b) - Math.max(x, a));
    }
    slots.push({ hour, rate: 1 - down / (calc.fleet * (b - a)) });
  }
  return slots;
}

/** Os carros de um escopo (um carro ou um grupo): a lista, para contar, e o teste de pertença. */
export interface ScopeMembers {
  ids: readonly string[];
  has: (vehicleId: string) => boolean;
}

/**
 * O dia de um carro, de um grupo ou da frota: a estimativa da operação e as OS do sistema, unidas.
 * Devolve nulo quando o dia não tem dado: janela que ainda não abriu, carro fora da frota (ou
 * nenhum carro do grupo nela), ou dia depois da operação sem a oficina trabalhando por OS.
 *
 * Com escopo, o dia é decidido pela frota inteira (a oficina trabalhou por OS ou não) e só então
 * recortado: a frota do dia passa a ser os carros do escopo em operação nele, e as horas paradas,
 * as deles. Cada carro entra com a mesma conta que tem na frota, então os grupos somados fecham.
 */
export function calcDay(
  day: number,
  model: AvailabilityModel | null,
  activeFleet: Set<string>,
  spans: Span[],
  now: number,
  members?: ScopeMembers,
): DayCalc | null {
  const midnight = localMidnight(day);
  const winStart = midnight + WINDOW_START_MIN * MIN_MS;
  const winEnd = midnight + WINDOW_END_MIN * MIN_MS;
  const until = Math.min(now, winEnd);
  const elapsed = Math.floor((until - winStart) / MIN_MS);
  if (elapsed <= 0) return null;

  // Depois do último dia de operação, a frota fica como estava nele.
  const refDay = model ? Math.min(day, model.lastDay) : day;
  const ref = model ? (model.days[refDay - model.firstDay] as DayEstimate) : null;
  const estimate = model && day <= model.lastDay ? ref : null;
  const inFleet = (v: string): boolean =>
    model && ref ? (model.firstRun.get(v) ?? Infinity) <= refDay && !ref.immobilized.has(v) : activeFleet.has(v);
  const fleet = ref ? ref.fleet : activeFleet.size;
  if (fleet <= 0) return null;
  // Do escopo, só quem está na frota em operação do dia (já rodou e não está imobilizado).
  const inScope = members ? members.ids.filter(inFleet).length : fleet;
  if (inScope <= 0) return null;

  const end = WINDOW_START_MIN + elapsed;
  const cars = new Map<string, CarDown>();
  const carOf = (v: string): CarDown => {
    let car = cars.get(v);
    if (!car) {
      car = { intervals: [], notReady: false, byWorkOrder: false };
      cars.set(v, car);
    }
    return car;
  };

  for (const [v] of estimate?.retained ?? []) {
    const car = carOf(v);
    car.intervals.push([WINDOW_START_MIN, end]);
    car.notReady = true;
  }
  for (const [v, loss] of estimate?.partial ?? []) {
    const to = Math.min(loss.start + loss.minutes, end);
    if (to > loss.start) carOf(v).intervals.push([loss.start, to]);
  }

  // As OS só contam no dia em que a oficina trabalhou por elas (parte mínima da frota com OS).
  const system = new Map<string, { intervals: Interval[]; notReady: boolean }>();
  for (const s of spans) {
    if (!inFleet(s.vehicleId)) continue;
    const a = Math.max(s.from, winStart);
    const b = Math.min(s.to ?? until, until);
    if (b <= a) continue;
    let car = system.get(s.vehicleId);
    if (!car) {
      car = { intervals: [], notReady: false };
      system.set(s.vehicleId, car);
    }
    car.intervals.push([(a - midnight) / MIN_MS, (b - midnight) / MIN_MS]);
    if (s.from <= winStart) car.notReady = true;
  }
  const covered = system.size >= Math.max(1, Math.ceil(fleet * SYSTEM_DAY_MIN_SHARE));
  if (!estimate && !covered) return null;
  if (covered) {
    for (const [v, sys] of system) {
      const car = carOf(v);
      car.intervals.push(...sys.intervals);
      car.notReady ||= sys.notReady;
      car.byWorkOrder = true;
    }
  }

  for (const car of cars.values()) car.intervals = merge(car.intervals);
  if (!members) return { day, estimate, fleet, elapsed, cars };
  return { day, estimate, fleet: inScope, elapsed, cars: new Map([...cars].filter(([v]) => members.has(v))) };
}
