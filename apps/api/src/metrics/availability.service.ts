import {
  type VehicleTechnology,
  AVAILABILITY_RULES,
  availabilityBaseMinutes,
  availabilityDayMinutes,
  availabilityPlannedReserveMinutes,
  availabilityTargetMinutes,
  availabilityTargetRate,
  daysInMonthOf,
} from '@app/shared';
import { Injectable, Optional, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { Subscription } from 'rxjs';
import { Prisma, WorkOrderStatus, WorkOrderType } from '@prisma/client';
import { STOPS_VEHICLE } from '../common/manual-work-order';
import { scopeMatcher, type VehicleScope } from '../common/vehicle-scope';
import { PrismaService } from '../prisma/prisma.service';
import { LiveService } from '../live/live.service';
import {
  type AvailabilityModel,
  type DayEstimate,
  type FichaRow,
  type RunRow,
  DAY_MIN,
  buildAvailabilityModel,
  dayNumber,
  isoOfDay,
} from './availability-model';

const MIN_MS = 60_000;
const DAY_MS = 86_400_000;
/** De quanto em quanto tempo se confere se chegou dado novo de operação ou de fichas. */
const RECHECK_MS = 60_000;
/** Espera depois do último aviso da integração para refazer o retrato: uma carga chega em vários envios. */
const WARM_AFTER_IMPORT_MS = 5_000;
/**
 * O sistema só é a fonte de um dia quando a oficina de fato trabalhou nele por OS: abaixo desta
 * parte da frota com OS no dia, são OS soltas (teste, treinamento) e não entram na conta.
 */
const SYSTEM_DAY_MIN_SHARE = 0.01;
/** Até onde se procura, para trás, o último dia com dado do sistema. */
const LOOKBACK_DAYS = 400;
/** A saída da frota: o carro parado neste minuto do dia não estava apto na saída (frota apta às 4h). */
export const PULL_OUT_MIN = 240;

export type Interval = [number, number];

export interface AvailabilityDay {
  date: string;
  /** Carros da frota em operação no dia (1 quando o escopo é um carro; os do grupo em operação, quando é um grupo). */
  fleet: number;
  /** Carros-dia: a frota vezes a parte do dia já decorrida (a frota inteira em dia fechado). */
  carDays: number;
  /**
   * Minutos exigidos (a base), somados os carros: 24 h menos abastecimento e manobra da tecnologia,
   * limpeza e a preventiva apurada do carro no dia (a reserva de 7 h/mês rateada, no dia sem
   * apuração); no dia em andamento, só a parte já decorrida.
   */
  baseMinutes: number;
  /** Minutos disponíveis esperados (a meta em horas), somados os carros, na mesma proporção. */
  targetMinutes: number;
  /** A meta em fração da base, somada por carro-dia: dividida por `carDays` dá a meta ponderada pelos carros. */
  targetRateSum: number;
  /** Minutos indisponíveis (só manutenção não programada), somados os carros. */
  downMinutes: number;
  /** Minutos de preventiva apurados (parada real em preventiva), tirados da base, somados os carros. */
  plannedMinutes: number;
  /** Minutos de preventiva tirados da base pela reserva de 7 h/mês, nos carros sem apuração no dia. */
  reserveMinutes: number;
  /** Carros que não estavam aptos na saída, às 4h. */
  notReady: number;
}

export interface AvailabilitySummary {
  /** Disponibilidade operacional: horas disponíveis ÷ horas exigidas (base). Nulo sem dado. */
  operational: number | null;
  /** Meta da disponibilidade operacional (fração): a de cada tecnologia, ponderada pelos carros. Nulo sem dado. */
  target: number | null;
  /** Horas disponíveis por carro por dia, na média do período. Nulo sem dado. */
  hoursPerCar: number | null;
  /** Horas por carro por dia que a meta pede (93% das horas exigidas de cada tecnologia, ponderadas). Nulo sem dado. */
  targetHoursPerCar: number | null;
  /** Frota apta na saída: carros aptos às 4h ÷ frota, na média dos dias. Nulo sem dado. */
  ready: number | null;
  days: number;
  /** Frota média do período. */
  fleet: number;
  carDays: number;
  baseMinutes: number;
  downMinutes: number;
  /** Preventiva apurada no período, tirada da base (minutos). */
  plannedMinutes: number;
  /** Preventiva tirada da base pela reserva de 7 h/mês, nos carros-dia sem apuração (minutos). */
  reserveMinutes: number;
  /** Carros retidos na saída, somados os dias. */
  notReady: number;
}

export interface AvailabilityHourSlot {
  /** Hora do relógio em que a faixa começa: 0, 1 … 23. */
  hour: number;
  rate: number | null;
}

export type AvailabilityCarKind = 'RETAINED' | 'PARTIAL' | 'PLANNED' | 'IDLE' | 'IMMOBILIZED';

export interface AvailabilityCarRow {
  vehicleId: string;
  kind: AvailabilityCarKind;
  /** Último dia em que rodou (ou teve atividade, no imobilizado). */
  lastRun: string | null;
  /** Minuto do dia da ficha de quebra, quando a parada é parcial. */
  fichaMinute: number | null;
  /** Minutos indisponíveis no dia, limitados à base do carro. */
  minutes: number;
  /** Base (minutos exigidos) do carro no dia. */
  baseMinutes: number;
  /** Minutos de preventiva apurados no dia, tirados da base do carro. */
  plannedMinutes: number;
  /** Os trechos indisponíveis, em minutos desde a 0h do dia (0 a 1440). */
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
  /** Minutos do dia já decorridos: 1440 em dia fechado. É o eixo da linha do tempo de cada carro. */
  dayMinutes: number;
  /** Minutos exigidos do dia, somados os carros. */
  baseMinutes: number;
  /** Preventiva apurada no dia, tirada da base (minutos, somados os carros). */
  plannedMinutes: number;
  /** Preventiva tirada da base pela reserva de 7 h/mês, nos carros sem apuração (minutos). */
  reserveMinutes: number;
  operational: number | null;
  target: number | null;
  hoursPerCar: number | null;
  targetHoursPerCar: number | null;
  ready: number | null;
  cars: AvailabilityCarRow[];
}

/** O que um carro pesou na disponibilidade de um período. */
export interface AvailabilityImpactRow {
  vehicleId: string;
  /** Minutos indisponíveis, somados os dias. */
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
  /** Tecnologia de cada carro da frota (ativo ou não): decide a base e a meta. */
  tech: Map<string, VehicleTechnology>;
}

export interface Span {
  vehicleId: string;
  from: number;
  to: number | null;
  /** OS preventiva (ou com preventiva encaixada): o tempo sai da base do carro, não é perda. */
  planned?: boolean;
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

export interface CarDown {
  /** Trechos que contam como perda: a manutenção não programada (a hora em preventiva fica de fora). */
  intervals: Interval[];
  /** Minutos perdidos no dia, limitados à base do carro. */
  minutes: number;
  /** Base do carro no dia (proporcional no dia em andamento), já sem a preventiva. */
  base: number;
  /** Minutos de preventiva apurados no dia (tirados da base). */
  planned: number;
  /** Minutos tirados da base pela reserva de 7 h/mês (dia sem apuração para o carro). */
  reserve: number;
  notReady: boolean;
  byWorkOrder: boolean;
}

export interface DayCalc {
  day: number;
  estimate: DayEstimate | null;
  fleet: number;
  /** Minutos do dia já decorridos (1440 em dia fechado). */
  elapsed: number;
  /** Carros-dia: frota × parte do dia decorrida. */
  carDays: number;
  /** Minutos exigidos, somados os carros. */
  baseMinutes: number;
  /** Minutos disponíveis esperados pela meta, somados os carros. */
  targetMinutes: number;
  /** Meta (fração da base de referência) somada por carro-dia. */
  targetRateSum: number;
  /** Preventiva apurada tirada da base, somados os carros. */
  plannedMinutes: number;
  /** Preventiva tirada da base pela reserva de 7 h/mês, somados os carros sem apuração no dia. */
  reserveMinutes: number;
  cars: Map<string, CarDown>;
}

/** O que o cálculo de um dia precisa saber além dele mesmo. */
export interface DayContext {
  /** Tecnologia do carro; desconhecida conta como diesel. */
  techOf?: (vehicleId: string) => VehicleTechnology | null | undefined;
}

/**
 * Disponibilidade operacional da frota, pela regra da Transppass (AVAILABILITY_RULES): o carro
 * deve estar disponível 24 h por dia, menos abastecimento e manobra (30 min no diesel, 2 h 30 no
 * elétrico), limpeza (10 min) e o tempo real apurado em preventiva no dia. Isso é a base.
 * Disponibilidade = horas disponíveis ÷ base, só com os carros da frota em operação. Perde hora só
 * a manutenção não programada; a preventiva sai da base: a hora real da OS preventiva inteira, sem
 * teto, e o dia parado com ficha PV (mesmo com outras fichas juntas) pela duração típica de 7 h, com
 * o resto desse dia como perda. A média de 7 h/mês é só a reserva do carro-dia sem
 * apuração: dia depois do último dado de operação em que o carro não teve OS preventiva no sistema.
 * Reserva parada sem ficha não perde.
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
export class AvailabilityService implements OnApplicationBootstrap, OnModuleDestroy {
  private loaded: Loaded | null = null;
  private checkedAt = 0;
  private pending: Promise<Loaded> | null = null;
  private sub?: Subscription;
  private warmTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly live?: LiveService,
  ) {}

  /**
   * Monta o retrato da operação ao subir, em segundo plano. Sem isso, depois de publicar uma versão
   * o primeiro pedido (um cartão do Dashboard ou uma consulta da ia.Transppass) pagava a carga
   * inteira da operação e das fichas, e com o banco longe isso passa do teto de tempo da consulta.
   * Falhou (banco fora do ar na subida): o primeiro pedido tenta de novo, como antes.
   */
  onApplicationBootstrap(): void {
    void this.load().catch(() => undefined);
    // Chegou dado pela integração: o retrato é refeito inteiro (a assinatura muda). Refaz em segundo
    // plano, pouco depois do último aviso da carga, em vez de deixar a conta para o primeiro pedido.
    this.sub = this.live?.stream.subscribe((c) => {
      if (c.area !== 'integracao') return;
      clearTimeout(this.warmTimer);
      this.warmTimer = setTimeout(() => {
        this.checkedAt = 0;
        void this.load().catch(() => undefined);
      }, WARM_AFTER_IMPORT_MS);
      this.warmTimer.unref?.();
    });
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
    clearTimeout(this.warmTimer);
  }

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

  /** A curva de um dia, hora a hora, das 0h às 23h. Nulo quando o dia não tem dado. */
  async hours(dayIso: string, scope?: VehicleScope): Promise<AvailabilityHourSlot[] | null> {
    const day = dayNumber(dayIso);
    const [calc] = await this.range(day, day, scope);
    return calc ? slotsOf(calc) : null;
  }

  /** A curva média dos dias com dado do período: a referência do gráfico por hora. */
  async hoursAverage(fromIso: string, toIso: string): Promise<{ slots: AvailabilityHourSlot[]; days: number; target: number | null }> {
    const calcs = await this.range(dayNumber(fromIso), dayNumber(toIso));
    const curves = calcs.map(slotsOf);
    const slots: AvailabilityHourSlot[] = [];
    for (let s = 0; s < DAY_MIN / 60; s += 1) {
      const rates = curves.map((c) => c[s]?.rate ?? null).filter((r): r is number => r !== null);
      slots.push({
        hour: s,
        rate: rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null,
      });
    }
    return { slots, days: calcs.length, target: summarizeAvailability(calcs.map(toDay)).target };
  }

  /**
   * Os carros por trás do número de um dia: retidos, parciais, em preventiva, reserva e
   * imobilizados. Com escopo (um grupo da frota), só os carros dele, e o número é o do grupo.
   */
  async cars(dayIso: string, scope?: VehicleScope): Promise<AvailabilityDayCars | null> {
    const day = dayNumber(dayIso);
    const [calc] = await this.range(day, day, scope);
    if (!calc) return null;
    const est = calc.estimate;
    const inScope = scopeMatcher(scope);
    const cars: AvailabilityCarRow[] = [];
    for (const [vehicleId, car] of calc.cars) {
      const lastRun = est?.retained.get(vehicleId);
      cars.push({
        vehicleId,
        kind: car.minutes <= 0 && car.planned > 0 ? 'PLANNED' : car.notReady ? 'RETAINED' : 'PARTIAL',
        lastRun: lastRun === undefined ? null : isoOfDay(lastRun),
        fichaMinute: est?.partial.get(vehicleId)?.fichaMinute ?? null,
        minutes: Math.round(car.minutes),
        baseMinutes: Math.round(car.base),
        plannedMinutes: Math.round(car.planned),
        intervals: car.intervals.map(([a, b]) => [Math.round(a), Math.round(b)]),
        byWorkOrder: car.byWorkOrder,
      });
    }
    for (const [vehicleId, lastRun] of est?.idle ?? []) {
      if (calc.cars.has(vehicleId) || !inScope(vehicleId)) continue;
      cars.push({ vehicleId, kind: 'IDLE', lastRun: isoOfDay(lastRun), fichaMinute: null, minutes: 0, baseMinutes: 0, plannedMinutes: 0, intervals: [], byWorkOrder: false });
    }
    for (const [vehicleId, lastActivity] of est?.immobilized ?? []) {
      if (!inScope(vehicleId)) continue;
      cars.push({
        vehicleId,
        kind: 'IMMOBILIZED',
        lastRun: isoOfDay(lastActivity),
        fichaMinute: null,
        minutes: 0,
        baseMinutes: 0,
        plannedMinutes: 0,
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
      dayMinutes: calc.elapsed,
      baseMinutes: calc.baseMinutes,
      plannedMinutes: calc.plannedMinutes,
      reserveMinutes: calc.reserveMinutes,
      operational: s.operational,
      target: s.target,
      hoursPerCar: s.hoursPerCar,
      targetHoursPerCar: s.targetHoursPerCar,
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
        const minutes = car.minutes;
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

  /**
   * O que o simulador "e se" precisa para projetar um mês: os dias do mês até hoje pela mesma conta
   * do cartão (o realizado), os 28 dias antes de hoje (a taxa de perda quando o mês ainda não tem
   * dia com dado), a frota em operação hoje com a tecnologia de cada carro e o último dia com dado
   * de operação. Só leitura.
   */
  async projectionInputs(monthIso: string): Promise<{
    realized: DayCalc[];
    recent: DayCalc[];
    fleet: { vehicleId: string; tech: VehicleTechnology | null }[];
    operationThrough: string | null;
    today: number;
  }> {
    const { model, activeFleet, tech } = await this.load();
    const today = localDay(new Date());
    const first = dayNumber(`${monthIso}-01`);
    const last = first + daysInMonthOf(`${monthIso}-01`) - 1;
    const [realized, recent] = await Promise.all([
      today >= first ? this.range(first, Math.min(last, today)) : Promise.resolve([] as DayCalc[]),
      this.range(today - 28, today - 1),
    ]);
    // A frota de hoje pela mesma régua do calcDay: já rodou e não está imobilizada.
    const refDay = model ? Math.min(today, model.lastDay) : today;
    const ref = model ? (model.days[refDay - model.firstDay] as DayEstimate | undefined) : undefined;
    const ids = model ? [...model.firstRun.keys()].filter((v) => (model.firstRun.get(v) ?? Infinity) <= refDay && !ref?.immobilized.has(v)) : [...activeFleet];
    return {
      realized,
      recent,
      fleet: ids.map((vehicleId) => ({ vehicleId, tech: tech.get(vehicleId) ?? null })),
      operationThrough: model ? isoOfDay(model.lastDay) : null,
      today,
    };
  }

  private async range(from: number, to: number, scope?: VehicleScope): Promise<DayCalc[]> {
    const { model, activeFleet, tech } = await this.load();
    const now = Date.now();
    const first = model ? Math.max(from, model.firstDay) : from;
    const last = Math.min(to, localDay(new Date(now)));
    if (last < first) return [];
    // Cada dia se resolve sozinho: a preventiva apurada sai da base do próprio dia.
    const start = first;
    const rows = await this.prisma.workOrder.findMany({
      where: {
        // A OS aberta à mão que aguarda entrada fica fora pelo STOPS_VEHICLE: o carro roda, ela não
        // prende hora nenhuma. A de evento ou preventiva nesse estado é o carro que saiu para rodar
        // pela Garagem (caixinha O): conta só as horas em que ficou parado antes de sair.
        status: { not: WorkOrderStatus.CANCELLED },
        ...STOPS_VEHICLE,
        openedAt: { lt: new Date(localMidnight(last + 1)) },
        OR: [{ releasedAt: null }, { releasedAt: { gt: new Date(localMidnight(start)) } }],
      },
      select: {
        id: true,
        status: true,
        type: true,
        vehicleId: true,
        openedAt: true,
        releasedAt: true,
        // A preventiva encaixada numa corretiva é ligada a ela e não tem relógio: a parada da
        // origem passa a ser preventiva.
        linked: { where: { type: WorkOrderType.PREVENTIVE, status: { not: WorkOrderStatus.CANCELLED } }, select: { id: true }, take: 1 },
      },
    });
    const pauses = await this.pausesOf(rows.map((w) => w.id));
    // Cada OS vai para os dias que ela toca, da 0h às 24h.
    const byDay = new Map<number, Span[]>();
    for (const w of rows) {
      const out = pauses.get(w.id) ?? [];
      // Na rua sem relógio pausado não há o que contar (não deveria existir).
      if (w.status === WorkOrderStatus.AWAITING_ENTRY && !out.some((p) => p.to === null)) continue;
      for (const [from, to] of stoppedSpans(w.openedAt.getTime(), w.releasedAt?.getTime() ?? null, out)) {
        const span: Span = { vehicleId: w.vehicleId, from, to, planned: w.type === WorkOrderType.PREVENTIVE || w.linked.length > 0 };
        const a = Math.max(localDay(new Date(from)), start);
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
    const ctx: DayContext = { techOf: (v) => tech.get(v) };
    const out: DayCalc[] = [];
    for (let day = start; day <= last; day += 1) {
      const calc = calcDay(day, model, activeFleet, byDay.get(day) ?? [], now, members, ctx);
      if (calc && day >= first) out.push(calc);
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
      const [runs, fichas, active, fleet] = await Promise.all([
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
        this.prisma.vehicle.findMany({ where: { application: 'FROTA' }, select: { id: true, technology: true } }),
      ]);
      const tech = new Map<string, VehicleTechnology>(fleet.map((v) => [v.id, v.technology as VehicleTechnology]));
      const runRows: RunRow[] = runs.map((r) => ({ vehicleId: r.vehicleId, day: dayNumber(r.day), km: r.km }));
      const fichaRows: FichaRow[] = fichas.map((f) => ({
        vehicleId: f.vehicleId,
        day: localDay(f.openedAt),
        minute: f.openedAt.getHours() * 60 + f.openedAt.getMinutes(),
        kind: f.kind,
      }));
      this.loaded = {
        signature,
        // A quebra com o carro rodando perde a parte da base de referência do dia que ele deixou de rodar.
        model: buildAvailabilityModel(runRows, fichaRows, {
          dayMinutes: (v, day) => availabilityBaseMinutes(tech.get(v), daysInMonthOf(isoOfDay(day))),
        }),
        activeFleet: new Set(active.map((v) => v.id)),
        tech,
      };
    }
    this.checkedAt = Date.now();
    return this.loaded as Loaded;
  }
}

/**
 * Junta os dias num número só: as horas pesam pela base, a meta e as horas por carro pesam pelos
 * carros-dia, a saída pesa pela frota.
 */
export function summarizeAvailability(days: AvailabilityDay[]): AvailabilitySummary {
  let fleet = 0;
  let carDays = 0;
  let baseMinutes = 0;
  let targetMinutes = 0;
  let targetRateSum = 0;
  let downMinutes = 0;
  let plannedMinutes = 0;
  let reserveMinutes = 0;
  let notReady = 0;
  for (const d of days) {
    fleet += d.fleet;
    carDays += d.carDays;
    baseMinutes += d.baseMinutes;
    targetMinutes += d.targetMinutes;
    targetRateSum += d.targetRateSum;
    downMinutes += d.downMinutes;
    plannedMinutes += d.plannedMinutes;
    reserveMinutes += d.reserveMinutes;
    notReady += d.notReady;
  }
  const has = baseMinutes > 0 && carDays > 0;
  return {
    operational: has ? 1 - downMinutes / baseMinutes : null,
    target: has ? targetRateSum / carDays : null,
    hoursPerCar: has ? (baseMinutes - downMinutes) / 60 / carDays : null,
    targetHoursPerCar: has ? targetMinutes / 60 / carDays : null,
    ready: fleet > 0 ? 1 - notReady / fleet : null,
    days: days.length,
    fleet: days.length ? fleet / days.length : 0,
    carDays,
    baseMinutes,
    downMinutes,
    plannedMinutes,
    reserveMinutes,
    notReady,
  };
}

/** Dia local do servidor, em dias desde 1970 (a mesma régua do modelo). */
export function localDay(d: Date): number {
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

/** O instante da 0h local do dia. */
export function localMidnight(day: number): number {
  const d = new Date(day * DAY_MS);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()).getTime();
}

export function totalOf(intervals: Interval[]): number {
  return intervals.reduce((sum, [a, b]) => sum + (b - a), 0);
}

/** Une intervalos que se tocam: a mesma hora não conta duas vezes para o mesmo carro. */
export function merge(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((x, y) => x[0] - y[0]);
  const out: Interval[] = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** O resumo de um dia calculado, na forma que os cartões somam. */
export function toDay(calc: DayCalc): AvailabilityDay {
  let downMinutes = 0;
  let notReady = 0;
  for (const car of calc.cars.values()) {
    downMinutes += car.minutes;
    if (car.notReady) notReady += 1;
  }
  return {
    date: isoOfDay(calc.day),
    fleet: calc.fleet,
    carDays: calc.carDays,
    baseMinutes: calc.baseMinutes,
    targetMinutes: calc.targetMinutes,
    targetRateSum: calc.targetRateSum,
    downMinutes,
    plannedMinutes: calc.plannedMinutes,
    reserveMinutes: calc.reserveMinutes,
    notReady,
  };
}

/** As 24 faixas de uma hora do dia, da 0h às 23h. */
function slotsOf(calc: DayCalc): AvailabilityHourSlot[] {
  const slots: AvailabilityHourSlot[] = [];
  for (let a = 0; a < DAY_MIN; a += 60) {
    const b = Math.min(a + 60, calc.elapsed);
    const hour = a / 60;
    if (b <= a || calc.fleet <= 0) {
      slots.push({ hour, rate: null });
      continue;
    }
    let down = 0;
    for (const car of calc.cars.values()) {
      for (const [x, y] of car.intervals) down += Math.max(0, Math.min(y, b) - Math.max(x, a));
    }
    slots.push({ hour, rate: Math.max(0, 1 - down / (calc.fleet * (b - a))) });
  }
  return slots;
}

/** Os carros de um escopo (um carro ou um grupo): a lista, para contar, e o teste de pertença. */
export interface ScopeMembers {
  ids: readonly string[];
  has: (vehicleId: string) => boolean;
}

/** `intervals` menos `cut`; os dois já unidos e em ordem. */
export function subtract(intervals: Interval[], cut: Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const [a0, b] of intervals) {
    let a = a0;
    for (const [x, y] of cut) {
      if (y <= a || x >= b) continue;
      if (x > a) out.push([a, x]);
      a = Math.max(a, y);
      if (a >= b) break;
    }
    if (a < b) out.push([a, b]);
  }
  return out;
}

/**
 * O dia de um carro, de um grupo ou da frota: a estimativa da operação e as OS do sistema, unidas.
 * Devolve nulo quando o dia não tem dado: dia que ainda não começou, carro fora da frota (ou
 * nenhum carro do grupo nela), ou dia depois da operação sem a oficina trabalhando por OS.
 *
 * O dia vai da 0h às 24h. A base de cada carro é o dia da tecnologia dele (AVAILABILITY_RULES)
 * menos a preventiva apurada no dia: a OS preventiva (ou com preventiva encaixada) e o dia retido
 * que tem ficha PV (só aquele dia, mesmo com outras fichas nele; os outros dias parados do trecho
 * seguem perda); a hora parada pelos dois motivos é preventiva. O carro perde só a manutenção não programada, e a perda nunca passa da base.
 *
 * Apuração: o dia com dado de operação é apurado para todos os carros (sem preventiva, apurou
 * zero); depois do último dado de operação, só o carro com OS preventiva do sistema no dia é
 * apurado. O carro-dia sem apuração tira da base a reserva de 7 h/mês rateada (420 ÷ dias do mês).
 * A meta em % fica sobre a base de referência (com a média de 7 h), e não muda com a preventiva.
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
  ctx: DayContext = {},
): DayCalc | null {
  const midnight = localMidnight(day);
  const until = Math.min(now, localMidnight(day + 1));
  const elapsed = Math.min(DAY_MIN, Math.floor((until - midnight) / MIN_MS));
  if (elapsed <= 0) return null;
  const pullOut = midnight + PULL_OUT_MIN * MIN_MS;

  // Depois do último dia de operação, a frota fica como estava nele.
  const refDay = model ? Math.min(day, model.lastDay) : day;
  const ref = model ? (model.days[refDay - model.firstDay] as DayEstimate) : null;
  const estimate = model && day <= model.lastDay ? ref : null;
  const inFleet = (v: string): boolean =>
    model && ref ? (model.firstRun.get(v) ?? Infinity) <= refDay && !ref.immobilized.has(v) : activeFleet.has(v);
  const fleetIds = [...(model ? model.firstRun.keys() : activeFleet)].filter(inFleet);
  if (fleetIds.length <= 0) return null;
  // Do escopo, só quem está na frota em operação do dia (já rodou e não está imobilizado).
  const scopeIds = members ? members.ids.filter(inFleet) : fleetIds;
  if (scopeIds.length <= 0) return null;

  const techOf = ctx.techOf ?? (() => undefined);
  const dim = daysInMonthOf(isoOfDay(day));
  const share = elapsed / DAY_MIN;
  // O dia do carro antes da preventiva e a reserva de 7 h/mês, na parte do dia já decorrida.
  const dayOf = (v: string) => availabilityDayMinutes(techOf(v)) * share;
  const reserve = availabilityPlannedReserveMinutes(dim) * share;

  const unplanned = new Map<string, Interval[]>();
  const planned = new Map<string, Interval[]>();
  const notReady = new Set<string>();
  const byWorkOrder = new Set<string>();
  const push = (map: Map<string, Interval[]>, v: string, iv: Interval) => {
    const list = map.get(v);
    if (list) list.push(iv);
    else map.set(v, [iv]);
  };

  // Retido o dia inteiro: perda. No dia parado com ficha PV, sem a hora exata, a preventiva é a
  // duração típica (7 h, desde a 0h; ver abaixo, depois das OS); o resto do dia segue perda.
  const pvDayMin = AVAILABILITY_RULES.estimatedPreventiveDayMin;
  for (const [v] of estimate?.retained ?? []) {
    push(unplanned, v, [0, elapsed]);
    notReady.add(v);
  }
  for (const [v, loss] of estimate?.partial ?? []) {
    const to = Math.min(loss.start + loss.minutes, elapsed);
    if (to > loss.start) push(unplanned, v, [loss.start, to]);
  }

  // As OS só contam no dia em que a oficina trabalhou por elas (parte mínima da frota com OS).
  const system = new Map<string, { unplanned: Interval[]; planned: Interval[]; notReady: boolean }>();
  for (const s of spans) {
    if (!inFleet(s.vehicleId)) continue;
    const a = Math.max(s.from, midnight);
    const b = Math.min(s.to ?? until, until);
    if (b <= a) continue;
    let car = system.get(s.vehicleId);
    if (!car) {
      car = { unplanned: [], planned: [], notReady: false };
      system.set(s.vehicleId, car);
    }
    (s.planned ? car.planned : car.unplanned).push([(a - midnight) / MIN_MS, (b - midnight) / MIN_MS]);
    // Parado na hora da saída: não estava apto (a mesma foto das 4h de antes).
    if (s.from <= pullOut && (s.to ?? until) > pullOut) car.notReady = true;
  }
  const covered = system.size >= Math.max(1, Math.ceil(fleetIds.length * SYSTEM_DAY_MIN_SHARE));
  if (!estimate && !covered) return null;
  if (covered) {
    for (const [v, sys] of system) {
      for (const iv of sys.unplanned) push(unplanned, v, iv);
      for (const iv of sys.planned) push(planned, v, iv);
      if (sys.notReady) notReady.add(v);
      byWorkOrder.add(v);
    }
  }
  // A OS preventiva do sistema no mesmo dia já traz a hora real: a duração típica não se soma a ela.
  for (const v of estimate?.planned ?? []) {
    if (estimate?.retained.has(v) && !planned.has(v)) push(planned, v, [0, Math.min(pvDayMin, elapsed)]);
  }

  // Preventiva apurada de cada carro: a parada em preventiva do dia (a da OS sem teto; a do dia
  // estimado com PV já vem limitada a 7 h), até o dia inteiro do carro (a base não fica negativa).
  const prog = new Map<string, Interval[]>();
  const plannedOf = new Map<string, number>();
  for (const [v, list] of planned) {
    const merged = merge(list);
    prog.set(v, merged);
    plannedOf.set(v, Math.min(totalOf(merged), dayOf(v)));
  }
  // Dia com dado de operação: todo carro é apurado (sem preventiva, apurou zero). Depois do último
  // dado de operação, só o carro com OS preventiva no dia; os demais ficam com a reserva de 7 h/mês.
  const measured = (v: string) => estimate !== null || plannedOf.has(v);
  const baseOf = (v: string) => Math.max(0, dayOf(v) - (measured(v) ? (plannedOf.get(v) ?? 0) : reserve));

  const cars = new Map<string, CarDown>();
  for (const v of new Set([...unplanned.keys(), ...planned.keys()])) {
    // A hora parada pelos dois motivos é preventiva: sai da base, não é perda.
    const intervals = subtract(merge(unplanned.get(v) ?? []), prog.get(v) ?? []);
    const base = baseOf(v);
    cars.set(v, {
      intervals,
      minutes: Math.min(base, totalOf(intervals)),
      base,
      planned: plannedOf.get(v) ?? 0,
      reserve: measured(v) ? 0 : reserve,
      notReady: notReady.has(v),
      byWorkOrder: byWorkOrder.has(v),
    });
  }

  let baseMinutes = 0;
  let targetMinutes = 0;
  let targetRateSum = 0;
  let plannedMinutes = 0;
  let reserveMinutes = 0;
  for (const v of scopeIds) {
    const tech = techOf(v);
    baseMinutes += baseOf(v);
    plannedMinutes += plannedOf.get(v) ?? 0;
    if (!measured(v)) reserveMinutes += reserve;
    targetMinutes += availabilityTargetMinutes(tech, dim) * share;
    // A meta em % fica sobre a base de referência (com a média de 7 h/mês): não muda com a preventiva.
    targetRateSum += availabilityTargetRate(tech, dim) * share;
  }
  const calc = {
    day,
    estimate,
    fleet: scopeIds.length,
    elapsed,
    carDays: scopeIds.length * share,
    baseMinutes,
    targetMinutes,
    targetRateSum,
    plannedMinutes,
    reserveMinutes,
  };
  if (!members) return { ...calc, cars };
  return { ...calc, cars: new Map([...cars].filter(([v]) => members.has(v))) };
}
