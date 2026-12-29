import { Injectable } from '@nestjs/common';
import { EventStatus, FieldOutcome, InspectionResult, OdometerStatus, type Prisma, VehicleTechnology, WorkOrderStatus } from '@prisma/client';
import { formatDuration, MKBF_TARGET_KM_BY_TECHNOLOGY, MKBF_TECHNOLOGIES, mkbfTargetOfScope, WIDGET_KINDS_WITHOUT_GROUP, type DashboardWidget, type MkbfByTechnology, type WidgetBucket, type WidgetKind, type WidgetQuery, type WidgetSeries, type WidgetSeriesPoint } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { isManualWorkOrder, NOT_CLEANING, ROOT_WORK_ORDER, STOPS_VEHICLE } from '../common/manual-work-order';
import { byEventVehicle, byTaskVehicle, byVehicle, isGroupScope, type VehicleScope } from '../common/vehicle-scope';
import { MetricsService } from '../metrics/metrics.service';
import { BoardService } from '../metrics/board.service';
import { type AvailabilityDay, AvailabilityService, summarizeAvailability } from '../metrics/availability.service';
import { ConsumptionService } from '../consumption/consumption.service';
import { DashboardService } from './dashboard.service';
import { FLEET_UNIVERSE, resolveFleetGroup } from './fleet-group';
import { BREAKDOWN_WHERE, KM_READING_WHERE, lastKmDay, mkbfThrough, rescuesThroughOf } from './km-through';
import { previousRangeOf } from './previous-range';
import { lastFullOpenedDay, openedCountsByDay } from './opened-full-day';
import { breakNotes, detectRecordingBreaks, type RecordingBreak } from './recording-breaks';
import { rainNotes, rainyLostDays } from './rain-notes';
import { RainService } from './rain.service';
import { trafficDieselNotes } from './traffic-notes';
import { TrafficService } from './traffic.service';

const DAY_MS = 86_400_000;
/** Começo do detalhe do tempo parado estimado (o cartão troca a rosca por etapa pela série quando vê isto). */
export const ESTIMATED_DOWNTIME = 'estimado';
const fmtInt = (n: number) => Math.round(n).toLocaleString('pt-BR');
const fmtPct = (n: number) =>
  `${n.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;

/** Quanto maior, melhor? Decide a cor da variação contra o período anterior. */
const HIGHER_IS_BETTER: Record<WidgetKind, boolean> = {
  mkbf: true,
  breakdowns: false,
  km: true,
  availability: true,
  fleetReady: true,
  lostTrips: false,
  tripsDone: true,
  downtime: false,
  woReleased: true,
  woOpened: false,
  rescues: false,
  fieldResolution: true,
  triageSla: false,
  rework: false,
  consumptionDiesel: true,
  // eBUS: kWh por km (energia gasta por km), quanto menor, melhor.
  consumptionEbus: false,
  topFailures: false,
};

const UNIT: Record<WidgetKind, DashboardWidget['unit']> = {
  mkbf: 'km',
  breakdowns: 'count',
  km: 'km',
  availability: 'pct',
  fleetReady: 'pct',
  lostTrips: 'count',
  tripsDone: 'pct',
  downtime: 'minutes',
  woReleased: 'count',
  woOpened: 'count',
  rescues: 'count',
  fieldResolution: 'pct',
  triageSla: 'minutes',
  rework: 'pct',
  consumptionDiesel: 'kml',
  consumptionEbus: 'kwhkm',
  topFailures: 'count',
};

/** "1 quebra", "2 quebras": o número já formatado com a palavra no singular ou no plural. */
const pl = (n: number, one: string, many: string) => `${fmtInt(n)} ${Math.round(n) === 1 ? one : many}`;
/** Detalhe do cartão de consumo para um carro da outra tecnologia (diesel × elétrico). */
const otherTechnologyDetail = (energy: VehicleTechnology) =>
  energy === VehicleTechnology.DIESEL ? 'carro elétrico: sem abastecimento de diesel' : 'carro a diesel: sem recarga elétrica';
/** Detalhe do cartão de consumo quando o recorte não tem nenhum carro da tecnologia. */
const noTechnologyInGroupDetail = (energy: VehicleTechnology) =>
  energy === VehicleTechnology.DIESEL ? 'nenhum carro a diesel no recorte' : 'nenhum carro elétrico no recorte';
const isOtherTechnologyDetail = (detail: string | null | undefined) =>
  !!detail &&
  [VehicleTechnology.DIESEL, VehicleTechnology.EBUS].some((e) => detail === otherTechnologyDetail(e) || detail === noTechnologyInGroupDetail(e));

/**
 * Como o tempo parado foi obtido: medido nas OS liberadas pelo sistema, ou estimado pela operação
 * e pelas fichas (horas paradas ÷ quebras). Valor, período anterior e série saem sempre do mesmo
 * método; dois métodos diferentes nunca são comparados nem desenhados juntos.
 */
export type DowntimeMethod = 'measured' | 'estimated';

interface Computed {
  value: number | null;
  detail: string | null;
  /** Só no tempo parado. */
  method?: DowntimeMethod;
  /** Só no tempo parado: em quantas OS liberadas (medido) ou quebras (estimado) o número se apoia. */
  sample?: number;
  /** Só em Maiores falhas: a família da frente e a contagem de cada família no período. */
  family?: string;
  counts?: Map<string, number>;
  /** Só na disponibilidade operacional: a meta (percentual) e as horas por carro por dia. */
  availability?: { target: number | null; hoursPerCar: number | null; targetHoursPerCar: number | null };
}

/** Tempo parado: com menos que isto de OS liberadas (ou de quebras, no estimado) no período anterior, não há variação. */
export const DOWNTIME_MIN_SAMPLE = 5;
/** Os indicadores do Dashboard valem para a frota: guincho e carro de treinamento ficam fora, com ou sem filtro. */
const OF_FLEET = { vehicle: FLEET_UNIVERSE };

// O período de comparação mora em previous-range.ts (o Dashboard e os Defeitos constatados também o usam).
export { previousRangeOf } from './previous-range';

/** Parte mínima dos socorros do período com desfecho registrado para a taxa de resolvidos na rua aparecer. */
const RESCUE_RATE_MIN_SHARE = 0.3;
// A regra do último dia completo das OS abertas mora em opened-full-day.ts (o Dashboard também a usa).
export { lastFullOpenedDay } from './opened-full-day';

/** Um ponto do eixo: a chave do gráfico e a janela de tempo que ele cobre (recortada no período). */
interface Bucket {
  key: string;
  start: Date;
  end: Date;
  fromIso: string;
  toIso: string;
}

/**
 * Widgets do Dashboard: um indicador, um período, um escopo, um número e o
 * gráfico desse número ao longo do período.
 *
 * Cada cartão da seção de indicadores pede `kind` + `from`/`to` (dias civis,
 * fuso de São Paulo) e, se quiser, `vehicleId` para olhar um carro só ou o
 * filtro de grupo (lote, tecnologia, classe, fabricante + modelo) para olhar um
 * grupo de carros: a soma do dado de cada carro dele, nunca a fonte agregada
 * da frota. Recebe
 * o valor do período, o do período igual logo antes (para a variação), uma
 * linha de detalhe com a conta por trás e a série por hora, dia ou mês. Tudo
 * sai das mesmas funções que alimentam o R1 e o quadro mensal: o número que a
 * pessoa monta aqui é o mesmo que ela vê nas telas de indicador.
 */
/** Os cartões que contam quebras: valem até o último dia com km e fichas (`mkbfThrough`). */
const BREAKDOWN_KINDS: readonly WidgetKind[] = ['mkbf', 'breakdowns', 'topFailures'];
/** "09/12" de um dia "AAAA-MM-DD". */
const fmtDayMonth = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
/** Indicadores medidos pelo próprio sistema: o histórico importado não os alimenta. */
const SYSTEM_KINDS: readonly WidgetKind[] = ['triageSla', 'rework', 'fieldResolution', 'woReleased'];

@Injectable()
export class WidgetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
    private readonly board: BoardService,
    private readonly consumption: ConsumptionService,
    private readonly dashboard: DashboardService,
    private readonly fleetAvailability: AvailabilityService,
    private readonly rain: RainService,
    private readonly traffic: TrafficService,
  ) {}

  /** Viradas de patamar nas quebras (forma de lançar), recalculadas a cada 6 h: muda só com carga nova. */
  private breaksCache: { at: number; value: RecordingBreak[] } | null = null;

  /** Tempo parado estimado pela operação e pelas fichas: horas paradas (as perdidas na disponibilidade) ÷ quebras A/S/T do período. */
  private async estimatedDowntime(fromIso: string, toIso: string, v?: VehicleScope): Promise<Computed> {
    const endIso = await this.estimatedEnd(toIso, v);
    if (!endIso || endIso < fromIso) return { value: null, detail: null, method: 'estimated', sample: 0 };
    const [s, breaks] = await Promise.all([
      this.fleetAvailability.summary(fromIso, endIso, v),
      this.prisma.failureEvent.count({ where: { ...BREAKDOWN_WHERE, reportedAt: { gte: startOfDay(fromIso), lte: endOfDay(endIso) }, ...byVehicle(v) } }),
    ]);
    if (s.days === 0 || breaks === 0) return { value: null, detail: null, method: 'estimated', sample: breaks };
    return {
      value: Math.round(s.downMinutes / breaks),
      detail: `${ESTIMATED_DOWNTIME} pela operação e pelas fichas: ${formatDuration(s.downMinutes)} de parada ÷ ${pl(breaks, 'quebra', 'quebras')}`,
      method: 'estimated',
      sample: breaks,
    };
  }

  /**
   * Até que dia vale a estimativa do tempo parado num período que termina em `toIso`: o último dia
   * em que há tanto a operação (as horas paradas) quanto as Quebras (o corte do cartão Quebras: o
   * último dia com km e fichas de quebra, `mkbfThrough`). As horas e as quebras da divisão saem do
   * mesmo intervalo: dia com hora parada e ainda sem ficha não entra.
   */
  private async estimatedEnd(toIso: string, v?: VehicleScope): Promise<string | null> {
    const before = addDaysIso(toIso, 1);
    const [operation, breakdowns] = await Promise.all([this.fleetAvailability.lastDay(before, v), mkbfThrough(this.prisma, before)]);
    if (!operation || !breakdowns.day) return null;
    return operation < breakdowns.day ? operation : breakdowns.day;
  }

  /** Contagem por dia das OS abertas (sistema e histórico) nas últimas semanas, guardada por 10 min. */
  private openedCache: { at: number; before: string; counts: Map<string, number> } | null = null;

  private async openedFullDay(asked: string): Promise<string | null> {
    // Fim pedido no futuro: o dia que ainda não chegou não é dia completo. A regra olha até hoje.
    const tomorrow = addDaysIso(isoDay(new Date()), 1);
    const before = asked > tomorrow ? tomorrow : asked;
    if (!this.openedCache || this.openedCache.before !== before || Date.now() - this.openedCache.at > 600_000) {
      const counts = await openedCountsByDay(this.prisma, before);
      this.openedCache = { at: Date.now(), before, counts };
    }
    return lastFullOpenedDay(this.openedCache.counts, before, isoDay(new Date()));
  }

  /** Diesel da frota: o rendimento nos dias úteis de trânsito pesado no pico contra os outros dias úteis do período. */
  private async trafficOnDiesel(fromIso: string, toIso: string): Promise<string[]> {
    const monthFrom = `${fromIso.slice(0, 7)}-01`;
    const monthTo = addDaysIso(`${shiftMonth(toIso.slice(0, 7), 1)}-01`, -1);
    const [slow, fleet] = await Promise.all([
      this.traffic.oestePeakByDay(monthFrom, monthTo),
      this.consumption.fleet({ energy: VehicleTechnology.DIESEL, from: fromIso, to: toIso, months: 12 }),
    ]);
    if (!slow.size) return [];
    return trafficDieselNotes(fleet.daily.map((d) => ({ date: d.date, km: d.km, amount: d.amount })), slow, fromIso, toIso);
  }

  /** Os dias de chuva forte no pico em que as perdidas da frota passaram do normal do mês. */
  private async rainOnLostTrips(fromIso: string, toIso: string): Promise<string[]> {
    const monthFrom = `${fromIso.slice(0, 7)}-01`;
    const monthTo = addDaysIso(`${shiftMonth(toIso.slice(0, 7), 1)}-01`, -1);
    const [rows, peak] = await Promise.all([
      this.prisma.$queryRaw<{ d: string; planned: number; lost: number }[]>`SELECT to_char(date, 'YYYY-MM-DD') AS d, sum(planned)::int AS planned, sum(lost)::int AS lost FROM line_trip_days WHERE date BETWEEN ${monthFrom}::date AND ${monthTo}::date GROUP BY 1`,
      this.rain.peakByDay(fromIso, toIso),
    ]);
    if (!peak.size) return [];
    return rainNotes(rainyLostDays(rows.map((r) => ({ date: r.d, planned: r.planned, lost: r.lost })), peak, fromIso, toIso));
  }

  /** Primeiro dia com dado da fonte de cada contagem (km, quebras, OS abertas, socorros), guardado por 6 h. */
  private firstDayCache = new Map<string, { at: number; value: string | null }>();

  /**
   * O primeiro dia em que a fonte da contagem tem dado (na frota inteira). Período que termina antes
   * dele não tem dado: o cartão mostra "—", nunca 0 nem "zero no período anterior".
   */
  private async firstDataDay(kind: 'km' | 'breakdowns' | 'woOpened' | 'rescues'): Promise<string | null> {
    const hit = this.firstDayCache.get(kind);
    if (hit && Date.now() - hit.at < 6 * 3_600_000) return hit.value;
    let dates: (Date | null | undefined)[] = [];
    if (kind === 'km') {
      const r = await this.prisma.odometerReading.findFirst({ where: KM_READING_WHERE, orderBy: { readAt: 'asc' }, select: { readAt: true } });
      dates = [r?.readAt];
    } else if (kind === 'breakdowns') {
      const r = await this.prisma.failureEvent.findFirst({ where: BREAKDOWN_WHERE, orderBy: { reportedAt: 'asc' }, select: { reportedAt: true } });
      dates = [r?.reportedAt];
    } else if (kind === 'woOpened') {
      const [w, m] = await Promise.all([
        this.prisma.workOrder.findFirst({ where: { status: { notIn: [WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] }, ...NOT_CLEANING, ...ROOT_WORK_ORDER, ...OF_FLEET }, orderBy: { openedAt: 'asc' }, select: { openedAt: true } }),
        this.prisma.maintenanceRecord.findFirst({ where: { ...OF_FLEET }, orderBy: { openedAt: 'asc' }, select: { openedAt: true } }),
      ]);
      dates = [w?.openedAt, m?.openedAt];
    } else {
      const [f, e] = await Promise.all([
        this.prisma.fieldService.findFirst({ orderBy: { dispatchedAt: 'asc' }, select: { dispatchedAt: true } }),
        this.prisma.failureEvent.findFirst({ where: { isImported: true, status: { not: EventStatus.CANCELLED }, OR: [{ fichaKind: 'S' }, { ccoGroup: 'SOS' }] }, orderBy: { reportedAt: 'asc' }, select: { reportedAt: true } }),
      ]);
      dates = [f?.dispatchedAt, e?.reportedAt];
    }
    const first = dates.filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0];
    const value = first ? isoDay(first) : null;
    this.firstDayCache.set(kind, { at: Date.now(), value });
    return value;
  }

  /** O período termina antes do primeiro dia com dado da fonte (ou a fonte não tem dado nenhum). */
  private async beforeData(kind: 'km' | 'breakdowns' | 'woOpened' | 'rescues', toIso: string): Promise<boolean> {
    const first = await this.firstDataDay(kind);
    return !first || toIso < first;
  }

  async recordingBreaks(): Promise<RecordingBreak[]> {
    if (this.breaksCache && Date.now() - this.breaksCache.at < 6 * 3_600_000) return this.breaksCache.value;
    // Mês civil de São Paulo (o banco guarda UTC sem fuso). O mês corrente fica de fora: está pela metade.
    const current = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 7);
    const [counts, kms] = await Promise.all([
      this.prisma.$queryRaw<{ m: string; n: number }[]>`SELECT to_char("reportedAt" - interval '3 hours', 'YYYY-MM') AS m, count(*)::int AS n FROM failure_events WHERE "isUnscheduledReturn" GROUP BY 1`,
      this.prisma.$queryRaw<{ m: string; km: number }[]>`SELECT to_char(r."readAt" - interval '3 hours', 'YYYY-MM') AS m, coalesce(sum(r."deltaKm"), 0)::float AS km FROM odometer_readings r JOIN vehicles v ON v.id = r."vehicleId" WHERE v.application = 'FROTA' GROUP BY 1`,
    ]);
    const byMonth = new Map(counts.map((c) => [c.m, c.n]));
    const series = kms.filter((k) => k.m < current).map((k) => ({ month: k.m, km: Number(k.km), count: byMonth.get(k.m) ?? 0 }));
    const value = detectRecordingBreaks(series);
    this.breaksCache = { at: Date.now(), value };
    return value;
  }

  async build(q: WidgetQuery): Promise<DashboardWidget> {
    // Três escopos: um carro (`vehicleId`, que vence o filtro de grupo), um grupo de carros ou a frota inteira.
    // O grupo é resolvido uma vez para a lista de carros, e todo cálculo daqui para baixo recebe a lista.
    const group = q.vehicleId ? null : await resolveFleetGroup(this.prisma, q);
    if (group) {
      const unsupported = WIDGET_KINDS_WITHOUT_GROUP.includes(q.kind);
      // Indicador da linha (não tem leitura por carro) ou grupo sem carro nenhum: sem número e sem
      // gráfico. O número da frota nunca sai no lugar do grupo.
      if (unsupported || group.ids.length === 0) {
        return {
          kind: q.kind,
          from: q.from,
          to: q.to,
          value: null,
          previous: null,
          unit: UNIT[q.kind],
          detail: null,
          higherIsBetter: HIGHER_IS_BETTER[q.kind],
          vehicleCode: null,
          used: { from: q.from, to: q.to },
          fellBack: false,
          scope: group.scope,
          ...(unsupported ? { scopeUnsupported: true as const } : {}),
          series: null,
        };
      }
    }
    const v: VehicleScope | undefined = q.vehicleId ?? group?.ids;
    const spanDays = (a: string, b: string) => Math.round((startOfDay(b).getTime() - startOfDay(a).getTime()) / DAY_MS) + 1;
    const days = spanDays(q.from, q.to);
    let previousRange = { from: q.from, to: q.to };
    const window = async (fromIso: string, toIso: string): Promise<[Computed, Computed]> => {
      previousRange = previousRangeOf({ from: q.from, to: q.to }, { from: fromIso, to: toIso });
      // OS abertas com o histórico cortado (`systemThrough`): as OS do sistema contam até o fim do
      // período pedido. No período anterior, a parte do sistema conta o mesmo número de dias,
      // terminando no fim dele: a variação não compara 22 dias de OS do sistema com 9.
      const systemDays = systemThrough ? spanDays(fromIso, systemThrough) : 0;
      const [cur, prev] = await Promise.all([
        this.compute(q.kind, startOfDay(fromIso), endOfDay(toIso), fromIso, toIso, v, systemThrough ? { from: fromIso, to: systemThrough } : undefined),
        this.compute(q.kind, startOfDay(previousRange.from), endOfDay(previousRange.to), previousRange.from, previousRange.to, v, systemThrough ? { from: addDaysIso(previousRange.to, -(systemDays - 1)), to: previousRange.to } : undefined),
      ]);
      // Tempo parado medido nas OS e tempo parado estimado não se comparam, e um período anterior com
      // menos de 5 OS liberadas (ou 5 quebras, no estimado) não sustenta uma média: sem variação.
      const thin = q.kind === 'downtime' && (prev.sample ?? 0) < DOWNTIME_MIN_SAMPLE;
      // Maiores falhas: o período anterior conta a MESMA família que lidera agora (a mesma variação
      // da lista), nunca a que liderava antes.
      if (q.kind === 'topFailures' && cur.family) {
        return [cur, { ...prev, value: prev.counts ? (prev.counts.get(cur.family) ?? 0) : prev.value }];
      }
      return [cur, cur.method !== prev.method || thin ? { ...prev, value: null } : prev];
    };
    let used = { from: q.from, to: q.to };
    let fellBack = false;
    // O período só vale até o último dia com dado deste indicador (a mesma regra para todo
    // tipo de cartão). Sem dado nenhum no período (remessa que ainda não chegou), a janela
    // inteira recua para terminar nesse dia, com o mesmo tamanho; com dado só em parte, a
    // janela termina nele. Dia sem remessa nunca vira zero no número nem no gráfico.
    // REGRA (14/12/2026): o período mostrado é sempre o pedido; só encurta ou recua quando a
    // REMESSA do período ainda não chegou, medida na frota inteira — nunca pelo último evento do
    // carro ou do recorte. Período com dado e sem evento (carro que não quebrou em março) mostra
    // esse período, com "sem quebra", e nunca outro período no lugar.
    // EXCEÇÃO: o indicador medido pelo próprio sistema (triagem, inspeção, desfecho do socorro, OS
    // liberada) não depende de remessa. Período sem registro é zero no período pedido, sem recuar
    // nem encurtar; período anterior ao primeiro registro não tem número (nunca zero).
    const systemKind = SYSTEM_KINDS.includes(q.kind);
    const systemSince = systemKind ? await this.systemSince(q.kind) : undefined;
    const beforeSystem = systemKind && (!systemSince || q.to < systemSince);
    const last = systemKind ? null : await this.lastDataDay(q.kind, addDaysIso(q.to, 1), undefined, q.from);
    // MKBF, Quebras e Maiores falhas: quando quem parou antes foram as fichas de quebra (e não o
    // km), o cartão diz "fichas até dd/mm".
    // O tempo parado estimado divide pelas mesmas quebras: quando termina no dia das fichas, diz o mesmo.
    const cut = (BREAKDOWN_KINDS.includes(q.kind) || q.kind === 'downtime') && last !== null && last < q.to ? await mkbfThrough(this.prisma, addDaysIso(q.to, 1)) : null;
    const cutByFichas = cut?.by === 'fichas';
    if (last && last < q.from) {
      used = { from: addDaysIso(last, -(days - 1)), to: last };
      fellBack = true;
    } else if (last && last < q.to) {
      used = { from: q.from, to: last };
      fellBack = true;
    }
    // OS abertas: o corte "dados até" é da remessa do histórico e vale só para as fichas importadas.
    // Quando o período termina no último dia completo do histórico (e não no dia da OS mais
    // recente), as OS abertas no próprio sistema contam até o fim do período pedido (ou até hoje).
    const today = isoDay(new Date());
    const requestedEnd = q.to < today ? q.to : today;
    const historyCut = q.kind === 'woOpened' && last !== null && q.from <= last && last < requestedEnd ? await this.openedFullDay(addDaysIso(q.to, 1)) : null;
    const systemThrough = historyCut !== null && historyCut === last ? requestedEnd : undefined;
    const none: Computed = { value: null, detail: null };
    const [current, measuredPrevious] = beforeSystem ? [none, none] : await window(used.from, used.to);
    if (beforeSystem) previousRange = previousRangeOf({ from: q.from, to: q.to }, used);
    // Período anterior todo antes do primeiro registro: sem variação (não é "zero antes").
    const previous = systemKind && systemSince && previousRange.to < systemSince ? { ...measuredPrevious, value: null } : measuredPrevious;
    // "Nunca teve registro" só quando o indicador não tem dado em dia nenhum, nem depois do
    // período. Período anterior ao começo dos dados (ex.: set/2025 com remessa a partir de 2026)
    // é "sem dados para este período", nunca "sem registro no sistema" (10/12/2026).
    const everHad = systemKind ? systemSince : (last ?? (current.value === null ? await this.lastDataDay(q.kind, addDaysIso(isoDay(new Date()), 1), v) : null));
    const [vehicle, series, breaks, weatherNotes, trafficNotes, mkbfTargets] = await Promise.all([
      typeof v === 'string' ? this.prisma.vehicle.findUnique({ where: { id: v }, select: { code: true } }) : null,
      beforeSystem ? null : this.series(q.kind, used.from, used.to, v, current.method).catch(() => null),
      // MKBF e quebras contam as fichas A/S/T: quando o período toca a virada na forma de lançar, o cartão avisa.
      q.kind === 'mkbf' || q.kind === 'breakdowns' ? this.recordingBreaks().catch(() => []) : [],
      // Viagens perdidas da frota: dia útil com chuva forte no pico e perdidas bem acima do normal = causa externa provável.
      q.kind === 'lostTrips' && v === undefined && current.value !== null ? this.rainOnLostTrips(used.from, used.to).catch(() => []) : [],
      // Diesel da frota: dia útil com a Zona Oeste bem mais travada que o normal do mês rende menos = causa externa provável.
      // A comparação é feita com o rendimento da frota inteira: num carro ou num grupo, não vale.
      q.kind === 'consumptionDiesel' && v === undefined && current.value !== null ? this.trafficOnDiesel(used.from, used.to).catch(() => []) : [],
      // MKBF: a meta é da tecnologia (diesel 5.000, elétrico 10.000); recorte com as duas abre o resultado de cada uma.
      q.kind === 'mkbf' ? this.mkbfTargets(used, v) : {},
    ]);
    const notes = breakNotes(breaks, 'quebras', used, previousRange.from);
    return {
      kind: q.kind,
      from: q.from,
      to: q.to,
      value: current.value,
      previous: previous.value,
      previousRange,
      unit: UNIT[q.kind],
      detail: current.detail,
      higherIsBetter: HIGHER_IS_BETTER[q.kind],
      vehicleCode: vehicle?.code ?? null,
      ...(group ? { scope: group.scope } : {}),
      used,
      fellBack,
      ...(fellBack && cutByFichas && (q.kind !== 'downtime' || (current.method === 'estimated' && used.to === cut?.day)) ? { fellBackBy: 'fichas' as const } : {}),
      ...(systemThrough && current.value !== null ? { systemThrough } : {}),
      // Recorte (ou carro) sem nenhum carro da tecnologia do cartão: não é indicador sem registro.
      neverHadData: current.value === null && !everHad && !isOtherTechnologyDetail(current.detail),
      ...(systemSince !== undefined ? { systemSince } : {}),
      ...(notes.length ? { notes } : {}),
      ...(weatherNotes.length ? { weatherNotes } : {}),
      ...(trafficNotes.length ? { trafficNotes } : {}),
      ...(current.availability ?? {}),
      ...mkbfTargets,
      series,
    };
  }

  /**
   * A meta do cartão MKBF. Não há meta única da frota: cada tecnologia tem a sua (diesel 5.000 km,
   * elétrico 10.000 km). Recorte de uma tecnologia só (inclusive um carro) leva a meta dela em
   * `mkbfTarget`. Recorte com as duas não tem meta: leva `mkbfByTechnology`, o MKBF de cada
   * tecnologia contra a meta dela.
   *
   * A abertura por tecnologia é a conta do próprio cartão (`metrics.mkbf`, o mesmo período `used`,
   * as mesmas regras de km e de quebra), feita uma vez para os carros de cada tecnologia do
   * recorte. Todo carro do recorte tem uma tecnologia e só uma: o km e as quebras das duas somam os
   * do cartão.
   */
  private async mkbfTargets(used: { from: string; to: string }, v?: VehicleScope): Promise<Pick<DashboardWidget, 'mkbfTarget' | 'mkbfByTechnology'>> {
    // O universo é o do cartão: o carro, os carros do grupo ou a frota dos indicadores.
    const cars = await this.prisma.vehicle.findMany({
      where: typeof v === 'string' ? { id: v } : v ? { id: { in: [...v] } } : FLEET_UNIVERSE,
      select: { id: true, technology: true },
    });
    const mkbfTarget = mkbfTargetOfScope(cars.map((c) => c.technology));
    // Uma tecnologia só (ou nenhum carro): não há o que abrir.
    if (mkbfTarget !== null || new Set(cars.map((c) => c.technology)).size < 2) return { mkbfTarget };
    const from = startOfDay(used.from);
    const to = endOfDay(used.to);
    const mkbfByTechnology: MkbfByTechnology[] = [];
    for (const technology of MKBF_TECHNOLOGIES) {
      const ids = cars.filter((c) => c.technology === technology).map((c) => c.id);
      if (!ids.length) continue;
      const r = await this.metrics.mkbf(from, to, ids);
      const target = MKBF_TARGET_KM_BY_TECHNOLOGY[technology];
      mkbfByTechnology.push({
        technology,
        vehicles: ids.length,
        kmTraveled: r.kmTraveled,
        breakdowns: r.unscheduledReturns,
        mkbf: r.mkbf,
        target,
        onTarget: r.mkbf === null ? null : r.mkbf >= target,
      });
    }
    return { mkbfTarget: null, mkbfByTechnology };
  }

  /**
   * O primeiro dia em que o sistema registrou o que alimenta o indicador (triagem decidida,
   * inspeção feita, socorro despachado com desfecho, OS liberada). Esses quatro nascem do uso do
   * sistema: o histórico importado não traz a informação, e o cartão diz desde quando há dado.
   */
  private async systemSince(kind: WidgetKind): Promise<string | null> {
    switch (kind) {
      case 'triageSla': {
        const r = await this.prisma.triage.findFirst({ orderBy: { decidedAt: 'asc' }, select: { decidedAt: true } });
        return r?.decidedAt ? isoDay(r.decidedAt) : null;
      }
      case 'rework': {
        const r = await this.prisma.inspection.findFirst({ orderBy: { inspectedAt: 'asc' }, select: { inspectedAt: true } });
        return r ? isoDay(r.inspectedAt) : null;
      }
      case 'fieldResolution': {
        const r = await this.prisma.fieldService.findFirst({ where: { outcome: { not: null } }, orderBy: { dispatchedAt: 'asc' }, select: { dispatchedAt: true } });
        return r ? isoDay(r.dispatchedAt) : null;
      }
      case 'woReleased': {
        const r = await this.prisma.workOrder.findFirst({ where: { status: WorkOrderStatus.RELEASED, releasedAt: { not: null }, ...NOT_CLEANING, ...ROOT_WORK_ORDER }, orderBy: { releasedAt: 'asc' }, select: { releasedAt: true } });
        return r?.releasedAt ? isoDay(r.releasedAt) : null;
      }
      default:
        return null;
    }
  }

  /** O último dia com dado de um indicador da frota, para quem abre o mesmo período do cartão (análise de impacto). */
  lastDay(kind: WidgetKind, before: string): Promise<string | null> {
    return this.lastDataDay(kind, before);
  }

  /**
   * Último dia, antes de `before`, em que este indicador tem dado. O cartão só recua ou encurta
   * nos indicadores que dependem de remessa; os medidos pelo próprio sistema (`SYSTEM_KINDS`) valem
   * zero no período pedido e não passam por aqui em `build`. `from` é o começo do período pedido,
   * quando a regra do indicador depende dele (OS abertas).
   */
  /** O carro é da tecnologia do cartão de consumo? Carro sem cadastro conta como não. */
  private async sameTechnology(vehicleId: string, energy: VehicleTechnology): Promise<boolean> {
    const car = await this.prisma.vehicle.findUnique({ where: { id: vehicleId }, select: { technology: true } });
    return car?.technology === energy;
  }

  private async lastDataDay(kind: WidgetKind, before: string, v?: VehicleScope, from?: string): Promise<string | null> {
    const lt = new Date(`${before}T00:00:00`);
    switch (kind) {
      // MKBF, Quebras e Maiores falhas valem até o mesmo dia, o último com as DUAS fontes (km e
      // fichas de quebra): o mesmo período conta as mesmas quebras nos três cartões, no "MKBF do
      // mês" e no quadro do mês. Dia com km e sem ficha não conta zero quebra; dia com ficha e sem
      // km não derruba o número. O dia é o da remessa da frota, também no recorte: recorte e frota
      // terminam no mesmo dia e a soma dos recortes fecha com a frota.
      case 'mkbf':
      case 'breakdowns':
      case 'topFailures':
        return (await mkbfThrough(this.prisma, before)).day;
      // O km rodado só depende da remessa de km.
      case 'km':
        return lastKmDay(this.prisma, before);
      case 'lostTrips':
      case 'tripsDone': {
        if (v) {
          const e = await this.prisma.failureEvent.findFirst({
            where: { ...byVehicle(v), reportedAt: { lt } },
            orderBy: { reportedAt: 'desc' },
            select: { reportedAt: true },
          });
          return e ? isoDay(e.reportedAt) : null;
        }
        const r = await this.prisma.lineTripDay.findFirst({
          where: { date: { lt: new Date(`${before}T00:00:00Z`) }, planned: { gt: 0 } },
          orderBy: { date: 'desc' },
          select: { date: true },
        });
        return r ? r.date.toISOString().slice(0, 10) : null;
      }
      case 'consumptionDiesel':
      case 'consumptionEbus': {
        // Cada tecnologia tem a sua remessa: o último dia do diesel não vale para o elétrico.
        const energy = kind === 'consumptionDiesel' ? VehicleTechnology.DIESEL : VehicleTechnology.EBUS;
        const r = await this.prisma.consumptionReading.findFirst({
          where: { energy, date: { lt: new Date(`${before}T00:00:00Z`) }, ...byVehicle(v) },
          orderBy: { date: 'desc' },
          select: { date: true },
        });
        return r ? r.date.toISOString().slice(0, 10) : null;
      }
      case 'rescues': {
        // O último dia é o da remessa da frota, também no recorte: recorte sem socorro no período
        // responde 0 no período pedido, sem recuar para o último socorro dele. Havendo socorro
        // importado, vale o dia dele (`rescuesThroughOf`): despacho do sistema depois da remessa não
        // faz os dias sem remessa contarem zero socorro importado. Período pedido inteiro depois da
        // remessa mostra o que há (os despachos do sistema), sem recuar.
        const [f, e] = await Promise.all([
          this.prisma.fieldService.findFirst({ where: { dispatchedAt: { lt } }, orderBy: { dispatchedAt: 'desc' }, select: { dispatchedAt: true } }),
          this.prisma.failureEvent.findFirst({ where: importedRescueWhere(new Date(0), lt), orderBy: { reportedAt: 'desc' }, select: { reportedAt: true } }),
        ]);
        return rescuesThroughOf(f ? isoDay(f.dispatchedAt) : null, e ? isoDay(e.reportedAt) : null, from);
      }
      case 'downtime':
      case 'woReleased': {
        const r = await this.prisma.workOrder.findFirst({ where: { status: WorkOrderStatus.RELEASED, releasedAt: { lt }, ...NOT_CLEANING, ...ROOT_WORK_ORDER, ...byVehicle(v), ...(kind === 'downtime' ? STOPS_VEHICLE : {}) }, orderBy: { releasedAt: 'desc' }, select: { releasedAt: true } });
        const system = r?.releasedAt ? isoDay(r.releasedAt) : null;
        if (kind === 'woReleased') return system;
        // Tempo parado também é estimado pela operação e pelas fichas: vale o dia mais recente das duas fontes.
        const estimated = await this.estimatedEnd(addDaysIso(before, -1), v);
        return [system, estimated].filter((x): x is string => !!x).sort().pop() ?? null;
      }
      case 'woOpened': {
        const [w, m] = await Promise.all([
          this.prisma.workOrder.findFirst({ where: { openedAt: { lt }, status: { notIn: [WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] }, ...NOT_CLEANING, ...ROOT_WORK_ORDER, ...OF_FLEET, ...byVehicle(v) }, orderBy: { openedAt: 'desc' }, select: { openedAt: true } }),
          this.prisma.maintenanceRecord.findFirst({ where: { openedAt: { lt }, ...OF_FLEET, ...byVehicle(v) }, orderBy: { openedAt: 'desc' }, select: { openedAt: true } }),
        ]);
        const d = [w?.openedAt, m?.openedAt].filter((x): x is Date => !!x).sort((a, b) => b.getTime() - a.getTime())[0];
        const raw = d ? isoDay(d) : null;
        if (!raw || !from) return raw;
        // Remessa do histórico pela metade no fim do período: o período termina no último dia
        // completo. Período pedido inteiro depois desse dia mostra o que há (as OS do sistema).
        const full = await this.openedFullDay(before);
        return full && full < raw && from <= full ? full : raw;
      }
      case 'fieldResolution': {
        const r = await this.prisma.fieldService.findFirst({ where: { dispatchedAt: { lt }, ...byEventVehicle(v) }, orderBy: { dispatchedAt: 'desc' }, select: { dispatchedAt: true } });
        return r ? isoDay(r.dispatchedAt) : null;
      }
      case 'triageSla': {
        const r = await this.prisma.triage.findFirst({ where: { decidedAt: { lt }, ...byEventVehicle(v) }, orderBy: { decidedAt: 'desc' }, select: { decidedAt: true } });
        return r?.decidedAt ? isoDay(r.decidedAt) : null;
      }
      case 'rework': {
        const r = await this.prisma.inspection.findFirst({ where: { inspectedAt: { lt }, ...byTaskVehicle(v) }, orderBy: { inspectedAt: 'desc' }, select: { inspectedAt: true } });
        return r ? isoDay(r.inspectedAt) : null;
      }
      case 'availability':
      case 'fleetReady':
        return this.fleetAvailability.lastDay(before, v);
      default:
        return null;
    }
  }

  private async compute(
    kind: WidgetKind,
    from: Date,
    to: Date,
    fromIso: string,
    toIso: string,
    v?: VehicleScope,
    /** Só nas OS abertas com o histórico cortado antes do fim pedido: os dias em que contam as OS do sistema. */
    system?: { from: string; to: string },
  ): Promise<Computed> {
    const own = byVehicle(v);
    switch (kind) {
      case 'mkbf': {
        const r = await this.metrics.mkbf(from, to, v);
        // Rodou sem quebrar: não há divisão a mostrar, e a frase diz o que houve.
        if (r.unscheduledReturns === 0 && r.kmTraveled > 0) {
          return { value: r.mkbf, detail: `Sem quebra no período · ${fmtInt(r.kmTraveled)} km rodados` };
        }
        return {
          value: r.mkbf,
          detail: `${fmtInt(r.kmTraveled)} km ÷ ${pl(r.unscheduledReturns, 'quebra', 'quebras')}`,
        };
      }
      case 'breakdowns': {
        // Período antes da primeira ficha: sem dado, nunca 0 quebras.
        if (await this.beforeData('breakdowns', toIso)) return { value: null, detail: null };
        const r = await this.metrics.mkbf(from, to, v);
        return { value: r.unscheduledReturns, detail: `${pl(r.kmTraveled, 'km rodado', 'km rodados')}` };
      }
      case 'km': {
        // Período antes do primeiro dia com km: sem dado, nunca 0 km.
        if (await this.beforeData('km', toIso)) return { value: null, detail: null };
        // As quebras do detalhe são as do cartão Quebras: contam até o último dia com km e fichas.
        const r = await this.metrics.mkbfUntilData(from, to, v);
        const km = r.kmReceived ?? r.kmTraveled;
        // Período inteiro depois da última ficha: não há quebra a contar, e "0 quebras" seria falso.
        if (r.through?.beforePeriod) return { value: km, detail: r.through.by === 'fichas' ? `fichas de quebra até ${fmtDayMonth(r.through.day)}` : null };
        return { value: km, detail: `${pl(r.unscheduledReturns, 'quebra', 'quebras')}${r.through ? ` até ${fmtDayMonth(r.through.day)}` : ''}` };
      }
      case 'availability':
      case 'fleetReady': {
        const s = await this.fleetAvailability.summary(fromIso, toIso, v);
        if (s.days === 0) return { value: null, detail: null };
        if (kind === 'availability') {
          const round1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);
          const hours = round1(s.hoursPerCar);
          return {
            value: s.operational === null ? null : s.operational * 100,
            // "≈ 20,4 h/dia por carro · 1.234 h de parada em 45.678 h exigidas · 312 h de preventiva apuradas"
            // A preventiva apurada já saiu das exigidas; a reserva de 7 h/mês só aparece quando foi usada.
            detail: [
              `${hours === null ? '' : `≈ ${hours.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} h/dia por carro · `}${formatDuration(s.downMinutes)} de parada em ${formatDuration(s.baseMinutes)} exigidas`,
              s.plannedMinutes > 0 ? `${formatDuration(s.plannedMinutes)} de preventiva apuradas` : null,
              s.reserveMinutes > 0 ? `${formatDuration(s.reserveMinutes)} pela média de 7 h/mês` : null,
            ]
              .filter(Boolean)
              .join(' · '),
            availability: {
              target: s.target === null ? null : round1(s.target * 100),
              hoursPerCar: hours,
              targetHoursPerCar: round1(s.targetHoursPerCar),
            },
          };
        }
        const perDay = (s.notReady / s.days).toLocaleString('pt-BR', { maximumFractionDigits: 1 });
        const perDayCars = perDay === '1' ? 'carro retido' : 'carros retidos';
        // No recorte, o denominador são os carros dele em operação no período (quem ainda não rodou ou
        // está imobilizado fica fora), e o texto diz quantos são para não parecer contagem errada.
        const inOperation = isGroupScope(v) ? `${fmtInt(s.fleet)} dos ${pl(v.length, 'carro', 'carros')} do recorte em operação` : null;
        return {
          value: s.ready === null ? null : s.ready * 100,
          detail:
            typeof v === 'string'
              ? `retido na saída em ${fmtInt(s.notReady)} de ${fmtInt(s.days)} ${s.days === 1 ? 'dia' : 'dias'}`
              : s.days === 1
                ? `${fmtInt(s.notReady)} de ${pl(s.fleet, 'carro', 'carros')} ${Math.round(s.notReady) === 1 ? 'retido' : 'retidos'} na saída${inOperation ? ` · ${inOperation}` : ''}`
                : `média de ${perDay} ${perDayCars} na saída · ${inOperation ?? `${fmtInt(s.fleet)} carros em operação`}`,
        };
      }
      case 'lostTrips':
      case 'tripsDone': {
        if (v) {
          // Por carro, as viagens perdidas vêm das fichas; o cumprimento é da linha, não do carro.
          if (kind === 'tripsDone') return { value: null, detail: 'disponível só para a frota' };
          const agg = await this.prisma.failureEvent.aggregate({
            where: { ...own, reportedAt: { gte: from, lte: to } },
            _sum: { lostTrips: true },
          });
          return { value: agg._sum.lostTrips ?? 0, detail: 'somadas das fichas do carro' };
        }
        const agg = await this.prisma.lineTripDay.aggregate({
          where: {
            date: { gte: new Date(`${fromIso}T00:00:00Z`), lte: new Date(`${toIso}T00:00:00Z`) },
          },
          _sum: { planned: true, lost: true },
        });
        const planned = agg._sum.planned ?? 0;
        const lost = agg._sum.lost ?? 0;
        if (planned === 0) return { value: null, detail: null };
        const pct = ((planned - lost) / planned) * 100;
        return kind === 'lostTrips'
          ? {
              value: lost,
              detail: `${fmtInt(planned)} programadas · ${fmtPct(100 - pct)} perdidas`,
            }
          : { value: pct, detail: `${fmtInt(planned - lost)} de ${pl(planned, 'viagem', 'viagens')}` };
      }
      case 'downtime': {
        // Tempo parado só das OS que pararam o carro: a aberta à mão não conta.
        // Um método só por período: havendo OS liberada com o carro parado (da frota, do grupo ou do
        // carro), vale o medido nelas; senão, o estimado. O detalhe diz qual dos dois é.
        const r = await this.metrics.releasedWorkOrders(from, to, v);
        if (r.stopped > 0) {
          return { value: r.averageMinutes, detail: `medido em ${pl(r.stopped, 'OS liberada', 'OS liberadas')} com o carro parado`, method: 'measured', sample: r.stopped };
        }
        // Sem OS liberada pelo sistema no período: estimado pela operação e pelas fichas (a mesma base da
        // disponibilidade), horas paradas ÷ quebras A/S/T. O histórico não traz a hora de liberação.
        return this.estimatedDowntime(fromIso, toIso, v);
      }
      case 'woReleased': {
        const r = await this.metrics.releasedWorkOrders(from, to, v);
        return {
          value: r.count,
          detail:
            r.averageMinutes === null
              ? null
              : `média de ${formatDuration(r.averageMinutes)} de parada nas OS que pararam o carro`,
        };
      }
      case 'woOpened': {
        // OS abertas no sistema + fichas/OS do histórico importado (que não passam pelo fluxo do app).
        // A OS aberta à mão conta a partir da entrada na garagem: aguardando entrada ainda não entra na conta.
        // Período antes da primeira OS (do sistema ou do histórico): sem dado, nunca 0.
        if (await this.beforeData('woOpened', toIso)) return { value: null, detail: null };
        // O corte "dados até" é da remessa do histórico: as OS do sistema não recuam com ele e contam
        // até o fim do período pedido (`system`).
        const [n, imported] = await Promise.all([
          this.prisma.workOrder.count({
            where: {
              openedAt: system ? { gte: startOfDay(system.from), lte: endOfDay(system.to) } : { gte: from, lte: to },
              status: { notIn: [WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] },
              ...NOT_CLEANING,
              ...ROOT_WORK_ORDER,
              ...OF_FLEET,
              ...own,
            },
          }),
          this.prisma.maintenanceRecord.count({ where: { openedAt: { gte: from, lte: to }, ...OF_FLEET, ...own } }),
        ]);
        // O detalhe abre a soma pelas duas fontes (o título do cartão já diz o que o número é).
        // Com as duas partes terminando em dias diferentes, cada uma diz até que dia vai.
        const until = (iso: string) => (system ? ` até ${fmtDayMonth(iso)}` : '');
        return {
          value: n + imported,
          detail: n + imported > 0 ? `${fmtInt(n)} do sistema${until(system?.to ?? toIso)} · ${fmtInt(imported)} do sistema anterior${until(toIso)}` : null,
        };
      }
      case 'rescues': {
        // Atendimentos despachados pelo sistema + socorros do histórico importado (ficha de
        // socorro ou chamado SOS do CCO), que não passam pelo fluxo de despacho.
        // Período antes do primeiro socorro: sem dado, nunca 0.
        if (await this.beforeData('rescues', toIso)) return { value: null, detail: null };
        const [dispatched, imported, field] = await Promise.all([
          this.prisma.fieldService.count({
            where: {
              dispatchedAt: { gte: from, lte: to },
              ...byEventVehicle(v),
            },
          }),
          this.prisma.failureEvent.count({ where: importedRescueWhere(from, to, v) }),
          this.metrics.fieldResolution(from, to, v),
        ]);
        // A taxa de resolvidos na rua só vale quando os atendimentos com desfecho (os do sistema) são
        // parte relevante dos socorros do período, pelo menos 30%: "0% resolvidos" sobre 1 atendimento
        // em 500 socorros do histórico não descreve o período.
        const total = dispatched + imported;
        return {
          value: total,
          detail:
            field.rate !== null && field.total >= RESCUE_RATE_MIN_SHARE * total
              ? `${fmtPct(field.rate * 100)} resolvidos na rua`
              : imported > 0
                ? 'fichas de socorro e chamados SOS'
                : null,
        };
      }
      case 'fieldResolution': {
        const r = await this.metrics.fieldResolution(from, to, v);
        return {
          value: r.rate === null ? null : r.rate * 100,
          detail: `${fmtInt(r.resolvedInField)} de ${pl(r.total, 'socorro', 'socorros')}`,
        };
      }
      case 'triageSla': {
        const r = await this.metrics.triageSla(from, to, v);
        return {
          value: r.medianSeconds === null ? null : r.medianSeconds / 60,
          detail: r.count
            ? `${pl(r.count, 'triagem', 'triagens')}${r.p90Seconds === null ? '' : ` · 9 em cada 10 em até ${formatDuration(Math.max(1, Math.ceil(r.p90Seconds / 60)))}`}`
            : null,
        };
      }
      case 'rework': {
        const r = await this.metrics.internalRework(from, to, v);
        return {
          value: r.rate === null ? null : r.rate * 100,
          detail: `${pl(r.rejections, 'reprovação', 'reprovações')} em ${pl(r.inspections, 'inspeção', 'inspeções')}`,
        };
      }
      case 'consumptionDiesel':
      case 'consumptionEbus': {
        const energy =
          kind === 'consumptionDiesel' ? VehicleTechnology.DIESEL : VehicleTechnology.EBUS;
        if (isGroupScope(v)) {
          // Grupo: soma de km ÷ soma de litros (ou kWh ÷ km) dos carros dele, pela mesma conta da frota
          // (lacunas da planilha e odômetros parados fora; só carro com registro de consumo no período).
          // Recorte sem carro desta tecnologia (diesel num recorte só de elétricos, e o contrário): não há
          // consumo a mostrar, e o detalhe diz por quê.
          const sameTech = await this.prisma.vehicle.count({ where: { id: { in: [...v] }, technology: energy } });
          if (sameTech === 0) return { value: null, detail: noTechnologyInGroupDetail(energy) };
          const g = await this.consumption.group(energy, fromIso, toIso, v).catch(() => null);
          return {
            value: g?.ratio ?? null,
            detail: g ? `${pl(g.vehicles, 'carro', 'carros')} · ${fmtInt(g.high)} acima da faixa` : null,
          };
        }
        if (v) {
          // Um carro de outra tecnologia (elétrico no cartão do diesel, e o contrário): a conta do
          // carro não olha a energia e devolvia o mesmo número com a outra unidade.
          if (!(await this.sameTechnology(v, energy))) return { value: null, detail: otherTechnologyDetail(energy) };
          try {
            const d = await this.consumption.vehicle(v, { from: fromIso, to: toIso });
            return {
              value: d.current.ratio,
              detail: `${pl(d.current.days, 'dia', 'dias')} com abastecimento`,
            };
          } catch {
            return { value: null, detail: null };
          }
        }
        const r = await this.board.consumptionSummary(energy, fromIso, toIso);
        return {
          value: r?.ratio ?? null,
          detail: r ? `${pl(r.vehicles, 'carro', 'carros')} · ${fmtInt(r.high)} acima da faixa` : null,
        };
      }
      case 'topFailures': {
        // O número da frente é a falha que mais derrubou carro; o ranking inteiro vem da rota top-failures.
        const rows = await this.prisma.failureEvent.findMany({
          where: { ...BREAKDOWN_WHERE, reportedAt: { gte: from, lte: to }, ...own },
          select: { ccoDefect: true, catalogItem: { select: { description: true } } },
        });
        if (rows.length === 0) return { value: null, detail: null };
        const counts = new Map<string, number>();
        for (const r of rows) {
          const name = (r.ccoDefect ?? r.catalogItem?.description ?? '').trim();
          if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
        }
        const top = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
        // Só quebras sem defeito apontado: não há falha para pôr na frente, e o detalhe diz por quê.
        if (!top) return { value: null, detail: rows.length === 1 ? '1 quebra, não classificada' : `${fmtInt(rows.length)} quebras, nenhuma classificada` };
        return {
          value: top[1],
          detail: `${top[0]} · ${fmtPct((top[1] / rows.length) * 100)} de ${pl(rows.length, 'quebra', 'quebras')}`,
          family: top[0],
          counts,
        };
      }
    }
  }

  // --- A série do período -----------------------------------------------------

  /**
   * O gráfico do widget. O eixo segue o tamanho do período (hora, dia, mês) e
   * cada indicador tem o jeito mais barato de ser somado por ponto: as
   * contagens vêm de uma consulta só e são repartidas aqui; o MKBF por dia vem
   * do quadro mensal; o que não tem como ser quebrado em pontos fica sem série.
   */
  /** A série do período; um dia só num indicador sem leitura por hora mostra os 7 dias até ele, por dia. */
  private async series(kind: WidgetKind, fromIso: string, toIso: string, v?: VehicleScope, method?: DowntimeMethod): Promise<WidgetSeries | null> {
    const s = await this.seriesFor(kind, fromIso, toIso, v, method);
    if (!s && fromIso === toIso) return this.seriesFor(kind, addDaysIso(toIso, -6), toIso, v, method);
    return s;
  }

  /** `method`: no tempo parado, o método do número do cartão; a série sai dele e de nenhum outro. */
  private async seriesFor(kind: WidgetKind, fromIso: string, toIso: string, v?: VehicleScope, method?: DowntimeMethod): Promise<WidgetSeries | null> {
    if (kind === 'topFailures') return null;
    const now = new Date();
    const days = Math.round((startOfDay(toIso).getTime() - startOfDay(fromIso).getTime()) / DAY_MS) + 1;
    let bucket: WidgetBucket = days === 1 ? 'hour' : days <= 92 ? 'day' : 'month';
    // Consumo por dia é uma conta pesada (frota inteira, dia a dia): acima de um mês, vai por mês.
    if ((kind === 'consumptionDiesel' || kind === 'consumptionEbus') && bucket === 'day' && days > 31) bucket = 'month';
    const buckets = makeBuckets(bucket, fromIso, toIso, now);
    // Ponto que ainda não chegou (hora futura de hoje) fica em branco, não em zero.
    const blankFuture = (points: WidgetSeriesPoint[]) =>
      points.map((p, i) => ((buckets[i]?.start ?? now) > now ? { ...p, value: null } : p));
    const pack = (points: WidgetSeriesPoint[]): WidgetSeries => ({ bucket, points: blankFuture(points) });
    const from = startOfDay(fromIso);
    const to = endOfDay(toIso);
    const own = byVehicle(v);
    const keyOf = (d: Date) => bucketKey(bucket, d);

    switch (kind) {
      case 'mkbf':
      case 'km':
      case 'breakdowns': {
        if (bucket === 'hour') {
          if (kind !== 'breakdowns') return null;
          const rows = await this.prisma.failureEvent.findMany({
            where: { ...BREAKDOWN_WHERE, reportedAt: { gte: from, lte: to }, ...own },
            select: { reportedAt: true },
          });
          return pack(countBy(buckets, rows.map((r) => keyOf(r.reportedAt))));
        }
        if (bucket === 'month') {
          const points = await Promise.all(
            buckets.map(async (b) => {
              const r = await this.metrics.mkbf(b.start, b.end, v);
              return pointOf(kind, b.key, r.kmTraveled, r.unscheduledReturns);
            }),
          );
          return pack(points);
        }
        // Por dia: a frota vem do quadro mensal (km e quebras já somados por dia); um carro ou um grupo,
        // das leituras e das quebras dos carros dele (o quadro mensal não abre por carro).
        const daysMap = new Map<string, { km: number; failures: number }>();
        if (v) {
          const [readings, events] = await Promise.all([
            this.prisma.odometerReading.findMany({
              where: { ...own, readAt: { gte: from, lte: to }, status: { not: OdometerStatus.REJECTED }, deltaKm: { gt: 0 } },
              select: { readAt: true, deltaKm: true },
            }),
            this.prisma.failureEvent.findMany({
              where: { ...BREAKDOWN_WHERE, ...own, reportedAt: { gte: from, lte: to } },
              select: { reportedAt: true },
            }),
          ]);
          for (const r of readings) {
            const k = isoDay(r.readAt);
            const cur = daysMap.get(k) ?? { km: 0, failures: 0 };
            daysMap.set(k, { km: cur.km + Number(r.deltaKm), failures: cur.failures });
          }
          for (const e of events) {
            const k = isoDay(e.reportedAt);
            const cur = daysMap.get(k) ?? { km: 0, failures: 0 };
            daysMap.set(k, { km: cur.km, failures: cur.failures + 1 });
          }
        } else {
          for (let m = fromIso.slice(0, 7); m <= toIso.slice(0, 7); m = shiftMonth(m, 1)) {
            const board = await this.board.board(m).catch(() => null);
            for (const d of board?.days ?? []) if (!d.empty) daysMap.set(d.date, { km: d.km, failures: d.failures });
          }
        }
        return pack(
          buckets.map((b) => {
            const row = daysMap.get(b.key);
            return row ? pointOf(kind, b.key, row.km, row.failures) : { key: b.key, value: null };
          }),
        );
      }
      case 'availability':
      case 'fleetReady': {
        const pct = (rate: number | null) => (rate === null ? null : Math.round(rate * 1000) / 10);
        const rateOf = (days: AvailabilityDay[]) => {
          const s = summarizeAvailability(days);
          return pct(kind === 'availability' ? s.operational : s.ready);
        };
        if (bucket === 'hour') {
          // A saída é uma foto das 4h e um carro só não tem curva: vão os 7 dias até o dia pedido.
          // O grupo tem curva: a mesma da frota, só com os carros dele.
          if (typeof v === 'string' || kind === 'fleetReady') return null;
          const slots = await this.fleetAvailability.hours(fromIso, v);
          if (!slots) return null;
          // O dia inteiro, da 0h às 23h.
          const byHour = new Map(slots.map((s) => [String(s.hour).padStart(2, '0'), s.rate]));
          return { bucket, points: buckets.map((b) => ({ key: b.key, value: pct(byHour.get(b.key) ?? null) })) };
        }
        const days = await this.fleetAvailability.days(fromIso, toIso, v);
        const byKey = new Map<string, AvailabilityDay[]>();
        for (const d of days) {
          const k = bucketKeyIso(bucket, d.date);
          byKey.set(k, [...(byKey.get(k) ?? []), d]);
        }
        return pack(buckets.map((b) => ({ key: b.key, value: byKey.has(b.key) ? rateOf(byKey.get(b.key)!) : null })));
      }
      case 'lostTrips':
      case 'tripsDone': {
        if (bucket === 'hour') return null;
        if (v) {
          if (kind === 'tripsDone') return null;
          const rows = await this.prisma.failureEvent.findMany({
            where: { ...own, reportedAt: { gte: from, lte: to } },
            select: { reportedAt: true, lostTrips: true },
          });
          return pack(sumBy(buckets, rows.map((r) => [keyOf(r.reportedAt), r.lostTrips ?? 0])));
        }
        const rows = await this.prisma.lineTripDay.findMany({
          where: { date: { gte: new Date(`${fromIso}T00:00:00Z`), lte: new Date(`${toIso}T00:00:00Z`) } },
          select: { date: true, planned: true, lost: true },
        });
        const acc = new Map<string, { planned: number; lost: number }>();
        for (const r of rows) {
          const k = bucketKeyIso(bucket, r.date.toISOString().slice(0, 10));
          const cur = acc.get(k) ?? { planned: 0, lost: 0 };
          acc.set(k, { planned: cur.planned + r.planned, lost: cur.lost + r.lost });
        }
        return pack(
          buckets.map((b): WidgetSeriesPoint => {
            const a = acc.get(b.key);
            if (!a || a.planned === 0) return { key: b.key, value: null };
            const aux = { planned: a.planned, lost: a.lost };
            return kind === 'lostTrips'
              ? { key: b.key, value: a.lost, aux }
              : { key: b.key, value: Math.round(((a.planned - a.lost) / a.planned) * 1000) / 10, aux };
          }),
        );
      }
      case 'downtime':
      case 'woReleased': {
        if (kind === 'downtime' && method === 'estimated') {
          // Estimado, como o número do cartão: horas paradas ÷ quebras de cada ponto, até o dia em que há
          // operação e km. Por hora não há estimativa.
          if (bucket === 'hour') return null;
          const endIso = await this.estimatedEnd(toIso, v);
          if (!endIso || endIso < fromIso) return null;
          const [days, breaks] = await Promise.all([
            this.fleetAvailability.days(fromIso, endIso, v),
            this.prisma.failureEvent.findMany({ where: { ...BREAKDOWN_WHERE, reportedAt: { gte: from, lte: endOfDay(endIso) }, ...own }, select: { reportedAt: true } }),
          ]);
          const down = new Map<string, number>();
          for (const d of days) down.set(bucketKeyIso(bucket, d.date), (down.get(bucketKeyIso(bucket, d.date)) ?? 0) + d.downMinutes);
          const nBreaks = new Map<string, number>();
          for (const e of breaks) nBreaks.set(keyOf(e.reportedAt), (nBreaks.get(keyOf(e.reportedAt)) ?? 0) + 1);
          return pack(
            buckets.map((b) => {
              const m = down.get(b.key);
              const n = nBreaks.get(b.key) ?? 0;
              // Minutos e quebras do ponto vão sempre (também no dia sem quebra): a linha acumulada da tela
              // soma os dois e termina no número do cartão (minutos parados ÷ quebras do período).
              return m !== undefined && n > 0 ? { key: b.key, value: Math.round(m / n), aux: { quebras: n, minutos: Math.round(m) } } : { key: b.key, value: null, ...(m ? { aux: { quebras: 0, minutos: Math.round(m) } } : {}) };
            }),
          );
        }
        // OS liberadas contam todas; o tempo parado, só as que pararam o carro (as mesmas do número do cartão).
        const released = await this.prisma.workOrder.findMany({
          where: { status: WorkOrderStatus.RELEASED, releasedAt: { gte: from, lte: to }, ...NOT_CLEANING, ...ROOT_WORK_ORDER, ...own },
          select: { releasedAt: true, downtimeMinutes: true, signalledAt: true, eventId: true },
        });
        const rows = kind === 'downtime' ? released.filter((r) => !isManualWorkOrder(r)) : released;
        const acc = new Map<string, { n: number; minutes: number }>();
        for (const r of rows) {
          const k = keyOf(r.releasedAt as Date);
          const cur = acc.get(k) ?? { n: 0, minutes: 0 };
          acc.set(k, { n: cur.n + 1, minutes: cur.minutes + (r.downtimeMinutes ?? 0) });
        }
        return pack(
          buckets.map((b) => {
            const a = acc.get(b.key);
            if (kind === 'woReleased') return { key: b.key, value: a?.n ?? 0 };
            return a ? { key: b.key, value: Math.round(a.minutes / a.n), aux: { workOrders: a.n, minutos: Math.round(a.minutes) } } : { key: b.key, value: null };
          }),
        );
      }
      case 'woOpened': {
        const [rows, imported] = await Promise.all([
          this.prisma.workOrder.findMany({
            where: { openedAt: { gte: from, lte: to }, status: { notIn: [WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] }, ...NOT_CLEANING, ...ROOT_WORK_ORDER, ...OF_FLEET, ...own },
            select: { openedAt: true },
          }),
          this.prisma.maintenanceRecord.findMany({ where: { openedAt: { gte: from, lte: to }, ...OF_FLEET, ...own }, select: { openedAt: true } }),
        ]);
        return pack(countBy(buckets, [...rows, ...imported].map((r) => keyOf(r.openedAt))));
      }
      case 'rescues':
      case 'fieldResolution': {
        const rows = await this.prisma.fieldService.findMany({
          where: { dispatchedAt: { gte: from, lte: to }, ...byEventVehicle(v) },
          select: { dispatchedAt: true, outcome: true },
        });
        if (kind === 'rescues') {
          const imported = await this.prisma.failureEvent.findMany({ where: importedRescueWhere(from, to, v), select: { reportedAt: true } });
          return pack(countBy(buckets, [...rows.map((r) => keyOf(r.dispatchedAt)), ...imported.map((r) => keyOf(r.reportedAt))]));
        }
        const acc = new Map<string, { total: number; field: number }>();
        for (const r of rows) {
          if (!r.outcome) continue;
          const k = keyOf(r.dispatchedAt);
          const cur = acc.get(k) ?? { total: 0, field: 0 };
          acc.set(k, { total: cur.total + 1, field: cur.field + (r.outcome === FieldOutcome.RESOLVED_IN_FIELD ? 1 : 0) });
        }
        return pack(
          buckets.map((b) => {
            const a = acc.get(b.key);
            return a ? { key: b.key, value: Math.round((a.field / a.total) * 1000) / 10, aux: { total: a.total } } : { key: b.key, value: null };
          }),
        );
      }
      case 'triageSla': {
        const rows = await this.prisma.triage.findMany({
          where: { decidedAt: { gte: from, lte: to }, ...byEventVehicle(v) },
          select: { decidedAt: true, slaSeconds: true },
        });
        const acc = new Map<string, number[]>();
        for (const r of rows) {
          if (!r.decidedAt) continue;
          const k = keyOf(r.decidedAt);
          acc.set(k, [...(acc.get(k) ?? []), r.slaSeconds]);
        }
        return pack(
          buckets.map((b) => {
            const vals = acc.get(b.key);
            const med = vals ? median(vals) : null;
            return { key: b.key, value: med === null ? null : Math.round((med / 60) * 10) / 10, aux: vals ? { triages: vals.length } : undefined };
          }),
        );
      }
      case 'rework': {
        const rows = await this.prisma.inspection.findMany({
          where: { inspectedAt: { gte: from, lte: to }, ...byTaskVehicle(v) },
          select: { inspectedAt: true, result: true },
        });
        const acc = new Map<string, { n: number; rejected: number }>();
        for (const r of rows) {
          const k = keyOf(r.inspectedAt);
          const cur = acc.get(k) ?? { n: 0, rejected: 0 };
          acc.set(k, { n: cur.n + 1, rejected: cur.rejected + (r.result === InspectionResult.REJECTED ? 1 : 0) });
        }
        return pack(
          buckets.map((b) => {
            const a = acc.get(b.key);
            return a ? { key: b.key, value: Math.round((a.rejected / a.n) * 1000) / 10, aux: { inspections: a.n } } : { key: b.key, value: null };
          }),
        );
      }
      case 'consumptionDiesel':
      case 'consumptionEbus': {
        if (bucket === 'hour') return null;
        const energy = kind === 'consumptionDiesel' ? VehicleTechnology.DIESEL : VehicleTechnology.EBUS;
        // Recorte sem carro desta tecnologia: sem gráfico (nem uma linha de pontos em branco).
        if (isGroupScope(v) && (await this.prisma.vehicle.count({ where: { id: { in: [...v] }, technology: energy } })) === 0) return null;
        // Um carro de outra tecnologia: sem gráfico, como no recorte.
        if (typeof v === 'string' && !(await this.sameTechnology(v, energy))) return null;
        const points = await Promise.all(
          buckets.map(async (b) => {
            if (isGroupScope(v)) {
              const g = await this.consumption.group(energy, b.fromIso, b.toIso, v).catch(() => null);
              return { key: b.key, value: g?.ratio ?? null };
            }
            if (v) {
              const d = await this.consumption.vehicle(v, { from: b.fromIso, to: b.toIso }).catch(() => null);
              return { key: b.key, value: d?.current.ratio ?? null };
            }
            const r = await this.board.consumptionSummary(energy, b.fromIso, b.toIso);
            return { key: b.key, value: r?.ratio ?? null };
          }),
        );
        return pack(points);
      }
    }
  }
}

/** MKBF, km ou quebras de um ponto a partir de km e quebras somados nele. */
function pointOf(kind: 'mkbf' | 'km' | 'breakdowns', key: string, km: number, failures: number): WidgetSeriesPoint {
  const aux = { km: Math.round(km), failures };
  if (kind === 'km') return { key, value: Math.round(km), aux };
  if (kind === 'breakdowns') return { key, value: failures, aux };
  return { key, value: failures > 0 && km > 0 ? Math.round(km / failures) : null, aux };
}

/** Socorros do histórico importado: ficha de tipo S (socorro) ou chamado do grupo SOS no CCO. */
function importedRescueWhere(from: Date, to: Date, scope?: VehicleScope): Prisma.FailureEventWhereInput {
  return {
    isImported: true,
    status: { not: EventStatus.CANCELLED },
    reportedAt: { gte: from, lte: to },
    OR: [{ fichaKind: 'S' }, { ccoGroup: 'SOS' }],
    ...byVehicle(scope),
  };
}

function countBy(buckets: Bucket[], keys: string[]): WidgetSeriesPoint[] {
  const acc = new Map<string, number>();
  for (const k of keys) acc.set(k, (acc.get(k) ?? 0) + 1);
  return buckets.map((b) => ({ key: b.key, value: acc.get(b.key) ?? 0 }));
}

function sumBy(buckets: Bucket[], pairs: [string, number][]): WidgetSeriesPoint[] {
  const acc = new Map<string, number>();
  for (const [k, n] of pairs) acc.set(k, (acc.get(k) ?? 0) + n);
  return buckets.map((b) => ({ key: b.key, value: acc.get(b.key) ?? 0 }));
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/** Os pontos do eixo, cada um com a janela que cobre, recortada no período pedido. */
function makeBuckets(bucket: WidgetBucket, fromIso: string, toIso: string, now: Date): Bucket[] {
  const out: Bucket[] = [];
  if (bucket === 'hour') {
    for (let h = 0; h < 24; h += 1) {
      const start = startOfDay(fromIso);
      start.setHours(h, 0, 0, 0);
      const end = new Date(start.getTime() + 3_600_000 - 1);
      out.push({ key: String(h).padStart(2, '0'), start, end, fromIso, toIso: fromIso });
    }
    return out;
  }
  if (bucket === 'day') {
    for (let d = fromIso; d <= toIso; d = addDaysIso(d, 1)) out.push({ key: d, start: startOfDay(d), end: endOfDay(d), fromIso: d, toIso: d });
    return out;
  }
  for (let m = fromIso.slice(0, 7); m <= toIso.slice(0, 7); m = shiftMonth(m, 1)) {
    const [y, mm] = m.split('-').map(Number) as [number, number];
    const first = isoDay(new Date(y, mm - 1, 1));
    const last = isoDay(new Date(y, mm, 0));
    const a = first < fromIso ? fromIso : first;
    const b = last > toIso ? toIso : last;
    const end = endOfDay(b);
    out.push({ key: m, start: startOfDay(a), end: end > now ? now : end, fromIso: a, toIso: b });
  }
  return out;
}

function bucketKey(bucket: WidgetBucket, d: Date): string {
  if (bucket === 'hour') return String(d.getHours()).padStart(2, '0');
  return bucketKeyIso(bucket, isoDay(d));
}
function bucketKeyIso(bucket: WidgetBucket, iso: string): string {
  return bucket === 'month' ? iso.slice(0, 7) : iso;
}
function shiftMonth(m: string, n: number): string {
  const [y, mm] = m.split('-').map(Number) as [number, number];
  const d = new Date(y, mm - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function startOfDay(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}
function endOfDay(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, 23, 59, 59, 999);
}
function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function addDaysIso(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return isoDay(new Date(y, m - 1, d + n));
}
