import { Injectable } from '@nestjs/common';
import {
  EventStatus,
  OdometerStatus,
  MaterialRequestStatus,
  QueueStatus,
  WorkOrderStatus,
} from '@prisma/client';
import {
  type DowntimeCar,
  VehicleStatus,
  type AvailabilityCar,
  type AvailabilityCars,
  type AvailabilityCarsQuery,
  type AvailabilityDays,
  type DashboardDowntime,
  type DashboardEventsSeries,
  type DashboardRecentEvents,
  type TopFailures,
  type TopFailuresQuery,
  failureModeByCode,
  subsystemByCode,
  type AvailabilityDaysQuery,
  type AvailabilityHours,
  type AvailabilityHoursQuery,
  type DashboardBacks,
  type DashboardData,
  type DashboardDataThrough,
  type FleetFacetVehicle,
  type MkbfSeries,
  type MkbfSeriesPoint,
  type MkbfSeriesQuery,
  type DashboardQuery,
  type DashboardVehicle,
  type MkbfPoint,
} from '@app/shared';
import { IN_SHOP_STATUSES } from '../common/vehicle-status';
import { reasonOf } from '../common/work-order-reason';
import { isManualWorkOrder, NOT_CLEANING, QUEUE_STOPS_VEHICLE, ROOT_WORK_ORDER, STOPS_VEHICLE } from '../common/manual-work-order';
import { PrismaService } from '../prisma/prisma.service';
import { byVehicle, type VehicleScope } from '../common/vehicle-scope';
import { FLEET_UNIVERSE, fleetFacets, resolveFleetGroup } from './fleet-group';
import { previousRangeOf } from './previous-range';
import { bacalhauVehicles } from './bacalhau';
import { fleetNow } from './garage-flow';
import { BREAKDOWN_WHERE, mkbfEnd, mkbfThrough, rescuesThroughOf } from './km-through';
import { recordsThrough } from './opened-full-day';
import { MetricsService } from '../metrics/metrics.service';
import { EventsService } from '../events/events.service';
import { BoardService } from '../metrics/board.service';
import { AvailabilityService, summarizeAvailability } from '../metrics/availability.service';
import { addDays, daysBetween, isoDay } from '../consumption/consumption.calc';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/**
 * Dashboard — a foto da garagem numa chamada só.
 *
 * Nada aqui tem tabela própria: tudo é derivado dos estados que o processo já
 * produz (OS, fila, eventos, leituras). A série de disponibilidade por hora é
 * reconstruída a partir dos relógios das OS — se o carro tinha OS aberta às
 * 14h, estava indisponível às 14h. É o princípio do PRD: o indicador emerge
 * do processo, ninguém digita.
 *
 * A OS aguardando entrada só sinaliza a necessidade: o carro segue rodando e
 * ela fica fora de "OS abertas", das etapas, dos atrasos e do carro parado.
 * O relógio começa na entrada na garagem.
 */
@Injectable()
export class DashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
    private readonly events: EventsService,
    private readonly board: BoardService,
    private readonly fleetAvailability: AvailabilityService,
  ) {}

  async build(query: DashboardQuery): Promise<DashboardData> {
    const now = new Date();

    // A janela do histórico: do início do dia de (days - 1) dias atrás até agora.
    // O "agora" da garagem (anel, fluxo, fila, alertas) não depende dela.
    // Com `back`, a janela fecha no fim de D-1 ou D-2 em vez de agora; com
    // from/to, é o intervalo livre que a pessoa escolheu (fim de `to`, ou agora se for hoje).
    let periodEnd = new Date(now);
    let from: Date;
    let days = query.days;
    if (query.from && query.to && query.from <= query.to) {
      from = startOfDay(query.from);
      const end = startOfDay(query.to);
      end.setHours(23, 59, 59, 999);
      periodEnd = end > now ? now : end;
      days = Math.round((startOfDay(query.to).getTime() - from.getTime()) / DAY_MS) + 1;
    } else {
      if (query.back > 0) {
        periodEnd.setDate(periodEnd.getDate() - query.back);
        periodEnd.setHours(23, 59, 59, 999);
      }
      from = new Date(periodEnd.getTime() - (days - 1) * DAY_MS);
      from.setHours(0, 0, 0, 0);
    }
    const months = query.months ?? Math.max(6, Math.ceil(days / 30) + 1);
    // Os cartões "de agora" não seguem o período: MKBF dos últimos 30 dias e OS liberadas hoje.
    const last30From = new Date(now.getTime() - 29 * DAY_MS);
    last30From.setHours(0, 0, 0, 0);
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    // A seção "Agora" fecha o MKBF por mês, como o cliente: o mês corrente até agora e o anterior inteiro.
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const prevMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prevMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

    // Só o que o centro de comando mostra: disponibilidade por hora, tempo parado, quebras por dia e
    // últimos eventos têm rotas próprias (cada card busca o seu período) e saíram daqui — a página
    // principal chega mais rápido e os cards de baixo não esperam por ela.
    // O MKBF só vale até o último dia com as duas fontes (km e fichas de quebra): quebra de dia sem
    // km derruba o número, e km de dia sem ficha conta zero quebra e infla o número. É o corte do
    // cartão MKBF e do quadro do mês (`mkbfThrough`); os três têm de bater.
    const dataThrough = await this.dataThroughAll();
    const cut = dataThrough.mkbf ?? null;
    const cutBy = cut ? (dataThrough.km && cut < dataThrough.km ? ('fichas' as const) : ('km' as const)) : null;
    const [
      vehicles,
      mkbfSeries,
      periodMkbf,
      last30Mkbf,
      releasedToday,
      availabilityDelta,
      queue,
      workOrders,
      materials,
      alerts,
      backs,
      monthMkbf,
      prevMonthMkbf,
    ] = await Promise.all([
      this.vehicles(now),
      this.mkbfSeries(now, months, cut),
      this.metrics.mkbf(from, mkbfEnd(periodEnd, cut)),
      this.metrics.mkbf(last30From, mkbfEnd(now, cut)),
      this.prisma.workOrder.count({ where: { releasedAt: { gte: todayStart, lte: now }, ...NOT_CLEANING, ...ROOT_WORK_ORDER } }),
      this.availabilityDelta(now),
      this.waitingVehicles(now),
      this.workOrders(now, from, periodEnd),
      this.materials(now),
      this.alerts(),
      this.backs(now, monthStart, Math.round((now.getTime() - monthStart.getTime()) / DAY_MS) + 1, cut),
      this.metrics.mkbf(monthStart, mkbfEnd(now, cut)),
      this.metrics.mkbf(prevMonthStart, mkbfEnd(prevMonthEnd, cut)),
    ]);

    // Bacalhau como na Garagem / Fila (bacalhau.ts, a regra única do Dashboard): o carro travado
    // por peça, inclusive o que ainda está na fila da valeta, já sai aqui como AWAITING_PART e vem
    // marcado em `vehicles` (blockedByPart). `bacalhauFrom` segue no payload só para dizer de que
    // etapa cada um saiu: o byStatus já conta esses carros no Bacalhau, não se tira de novo.
    // A conta é a de fleetNow (garage-flow.ts), a mesma do cartão "Fluxo da garagem agora": o anel
    // e o fluxo nunca discordam.
    const stuckMap = await bacalhauVehicles(this.prisma);
    const { byStatus, bacalhauFrom, available } = fleetNow(vehicles, stuckMap);
    for (const v of vehicles) if (stuckMap.has(v.id)) v.blockedByPart = true;
    // Carro em limpeza é carro parado: a limpeza da OS aberta à mão não conta.
    const cleaning = await this.prisma.cleaning.count({
      where: { status: { not: 'DONE' }, workOrder: { status: { in: ['TECH_CLOSED', 'IN_INSPECTION', 'IN_CLEANING'] }, ...STOPS_VEHICLE } },
    });

    // Fila e oficina como o fluxo da garagem conta: o carro em Bacalhau sai da etapa do status dele
    // (o byStatus acima já o tirou). O "mais antigo" é do mesmo conjunto da fila.
    const inQueue = queue.filter((v) => !stuckMap.has(v.id));
    const queueNow = {
      waiting: inQueue.length,
      inService: byStatus[VehicleStatus.IN_MAINTENANCE],
      oldestWaitingHours: inQueue[0]?.hours ?? null,
    };
    // O verso do cartão lista os mais antigos do mesmo conjunto.
    backs.queue.oldest = inQueue.flatMap((v) => (v.hours === null ? [] : [{ code: v.code, hours: v.hours }])).slice(0, 3);

    const current = mkbfSeries[mkbfSeries.length - 1]?.mkbf ?? null;

    return {
      generatedAt: now.toISOString(),
      period: { days, from: from.toISOString(), to: periodEnd.toISOString() },
      fleet: {
        total: vehicles.length,
        available,
        availabilityRate: vehicles.length ? available / vehicles.length : 0,
        byStatus,
        cleaning,
        bacalhauFrom,
        availabilityDelta,
      },
      mkbf: {
        current,
        series: mkbfSeries,
        period: {
          kmTraveled: periodMkbf.kmTraveled,
          unscheduledReturns: periodMkbf.unscheduledReturns,
          mkbf: periodMkbf.mkbf,
        },
        last30: {
          kmTraveled: last30Mkbf.kmTraveled,
          unscheduledReturns: last30Mkbf.unscheduledReturns,
          mkbf: last30Mkbf.mkbf,
        },
        month: {
          month: monthKey(monthStart),
          from: monthStart.toISOString(),
          // Até onde as remessas chegaram: o número é "do mês até 17/11", não "até hoje".
          to: cut && cut >= isoDay(monthStart) ? cut : isoDay(now),
          ...(cut && cut >= isoDay(monthStart) && cutBy ? { toBy: cutBy } : {}),
          kmTraveled: monthMkbf.kmTraveled,
          unscheduledReturns: monthMkbf.unscheduledReturns,
          mkbf: monthMkbf.mkbf,
        },
        previousMonth: {
          month: monthKey(prevMonthStart),
          kmTraveled: prevMonthMkbf.kmTraveled,
          unscheduledReturns: prevMonthMkbf.unscheduledReturns,
          mkbf: prevMonthMkbf.mkbf,
        },
      },
      dataThrough,
      queue: queueNow,
      workOrders: { ...workOrders, releasedToday },
      materials,
      alerts,
      backs,
      vehicles,
    };
  }

  /**
   * Até quando as remessas chegaram: o último dia com km, o último dia completo de fichas de quebra
   * IMPORTADAS (o evento registrado no próprio sistema entra na hora e não diz que a remessa
   * chegou) e o último dia com as duas (`mkbf`, o corte do MKBF e das Quebras). O km segue a mesma
   * definição do corte dos cartões (`mkbfThrough`). Base sem ficha importada: o último evento de quebra.
   */
  private async dataThrough(): Promise<Pick<DashboardDataThrough, 'km' | 'failures' | 'mkbf'>> {
    const [through, anyOrigin] = await Promise.all([
      mkbfThrough(this.prisma, addDays(isoDay(new Date()), 1)),
      this.prisma.failureEvent.aggregate({ where: BREAKDOWN_WHERE, _max: { reportedAt: true } }),
    ]);
    return {
      km: through.km,
      failures: through.fichas ?? (anyOrigin._max.reportedAt ? isoDay(anyOrigin._max.reportedAt) : null),
      mkbf: through.day,
    };
  }

  /**
   * O último dia com dado de cada fonte dos indicadores. As fontes não mudam: é só o retrato de
   * até onde cada uma chegou, para a tela dizer uma vez "dados da operação até …" em vez de cada
   * cartão recuar para um dia diferente sem explicar.
   */
  async dataThroughAll(): Promise<DashboardDataThrough> {
    const utcDay = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
    const localDay = (d: Date | null | undefined) => (d ? isoDay(d) : null);
    const [base, trips, dispatched, importedRescue, records, diesel, ebus, availability] = await Promise.all([
      this.dataThrough(),
      this.prisma.lineTripDay.aggregate({ where: { planned: { gt: 0 } }, _max: { date: true } }),
      this.prisma.fieldService.aggregate({ _max: { dispatchedAt: true } }),
      this.prisma.failureEvent.aggregate({ where: { isImported: true, status: { not: EventStatus.CANCELLED }, OR: [{ fichaKind: 'S' }, { ccoGroup: 'SOS' }] }, _max: { reportedAt: true } }),
      // OS do histórico: o último dia completo, a mesma regra do cartão OS abertas (a remessa costuma
      // trazer o último dia pela metade). As fichas de quebra seguem no campo `failures`.
      recordsThrough(this.prisma),
      this.prisma.consumptionReading.aggregate({ where: { energy: 'DIESEL' }, _max: { date: true } }),
      this.prisma.consumptionReading.aggregate({ where: { energy: 'EBUS' }, _max: { date: true } }),
      this.fleetAvailability.bounds(),
    ]);
    // A mesma regra do cartão Socorros: havendo socorro importado, vale o dia da remessa.
    const rescues = rescuesThroughOf(localDay(dispatched._max.dispatchedAt), localDay(importedRescue._max.reportedAt));
    return {
      ...base,
      trips: utcDay(trips._max.date),
      rescues,
      records,
      consumptionDiesel: utcDay(diesel._max.date),
      consumptionEbus: utcDay(ebus._max.date),
      availability: availability.last,
    };
  }

  // --- Verso dos três cartões: o porquê do número da frente ------------------

  private async backs(now: Date, from: Date, days: number, kmThrough: string | null): Promise<DashboardBacks> {
    const [mkbf, queue, workOrders] = await Promise.all([
      this.mkbfBack(mkbfEnd(now, kmThrough), from, days),
      this.queueBack(now, from),
      this.workOrdersBack(now),
    ]);
    return { mkbf, queue, workOrders };
  }

  /**
   * MKBF: o mesmo período logo antes (para a variação), os sistemas que mais
   * quebraram e o carro que mais quebrou. O sistema vem do catálogo quando a
   * ficha foi classificada; nas fichas importadas do ERP-JB vale o defeito do
   * CCO, que é o que a Transppass já usa. `end` é o fim do último dia com km, o mesmo corte da
   * frente do cartão: o verso conta as mesmas quebras que o MKBF do mês divide.
   */
  private async mkbfBack(end: Date, from: Date, days: number): Promise<DashboardBacks['mkbf']> {
    const prevFrom = new Date(from.getTime() - days * DAY_MS);
    const where = { ...BREAKDOWN_WHERE, reportedAt: { gte: from, lte: end } };
    const [previous, rows, byVehicle] = await Promise.all([
      this.metrics.mkbf(prevFrom, from),
      this.prisma.failureEvent.findMany({
        where,
        select: { ccoDefect: true, catalogItem: { select: { system: true, description: true } } },
      }),
      this.prisma.failureEvent.groupBy({
        by: ['vehicleId'],
        where,
        _count: { _all: true },
        orderBy: { _count: { vehicleId: 'desc' } },
        take: 1,
      }),
    ]);
    // Quebra sem classificação (sem item do catálogo nem defeito do CCO, ou com o defeito escrito
    // "Sem classificação" no histórico importado) fica fora do ranking e é contada à parte, como
    // no cartão Maiores falhas.
    const counts = new Map<string, number>();
    let unclassified = 0;
    for (const r of rows) {
      const name = (r.catalogItem?.system ?? r.catalogItem?.description ?? r.ccoDefect ?? '').trim();
      if (!name || /^sem classifica/i.test(name.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))) {
        unclassified += 1;
        continue;
      }
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const topSystems = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([name, count]) => ({ name, count }));
    const worst = byVehicle[0];
    const worstVehicle = worst
      ? await this.prisma.vehicle
          .findUnique({ where: { id: worst.vehicleId }, select: { code: true } })
          .then((v) => (v ? { code: v.code, count: worst._count._all } : null))
      : null;
    return {
      previous: {
        kmTraveled: previous.kmTraveled,
        unscheduledReturns: previous.unscheduledReturns,
        mkbf: previous.mkbf,
      },
      topSystems,
      unclassified,
      worstVehicle,
    };
  }

  /**
   * Fila: quem são os mais antigos (os mesmos carros que a frente conta),
   * quanto se espera em média e o movimento de hoje. O movimento vem dos
   * registros da fila; sem eles, dos próprios carros (quem está esperando
   * desde hoje; quem entrou na oficina com OS aberta hoje). A OS aberta à mão
   * não conta o carro como parado, então a entrada dela na fila fica de fora.
   */
  private async queueBack(now: Date, from: Date): Promise<DashboardBacks['queue']> {
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const [waiting, served, enteredEntries, startedEntries, startedVehicles] = await Promise.all([
      this.waitingVehicles(now),
      this.prisma.queueEntry.findMany({
        where: { startedAt: { gte: from }, ...QUEUE_STOPS_VEHICLE },
        select: { enteredAt: true, startedAt: true },
      }),
      this.prisma.queueEntry.count({ where: { enteredAt: { gte: today }, ...QUEUE_STOPS_VEHICLE } }),
      this.prisma.queueEntry.count({ where: { startedAt: { gte: today }, ...QUEUE_STOPS_VEHICLE } }),
      this.prisma.vehicle.count({
        where: {
          isActive: true,
          status: { in: IN_SHOP_STATUSES },
          workOrders: { some: { status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] }, openedAt: { gte: today }, ...STOPS_VEHICLE, ...NOT_CLEANING } },
        },
      }),
    ]);
    const waits = served.flatMap((q) =>
      q.startedAt ? [(q.startedAt.getTime() - q.enteredAt.getTime()) / HOUR_MS] : [],
    );
    const enteredVehicles = waiting.filter((v) => v.since && v.since >= today).length;
    return {
      oldest: waiting
        .filter((v): v is { id: string; code: string; since: Date; hours: number } => v.hours !== null)
        .slice(0, 3)
        .map((v) => ({ code: v.code, hours: v.hours })),
      averageWaitHours: waits.length
        ? Math.round((waits.reduce((a, b) => a + b, 0) / waits.length) * 10) / 10
        : null,
      enteredToday: Math.max(enteredEntries, enteredVehicles),
      startedToday: Math.max(startedEntries, startedVehicles),
    };
  }

  /** OS: quantas em cada etapa e a mais atrasada. */
  private async workOrdersBack(now: Date): Promise<DashboardBacks['workOrders']> {
    // Aguardando entrada não é etapa da garagem nem tem prazo: fica fora das etapas e da mais atrasada.
    const openWhere = { status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] }, ...NOT_CLEANING, ...ROOT_WORK_ORDER };
    const [open, stuck, overdue] = await Promise.all([
      this.prisma.workOrder.findMany({ where: openWhere, select: { status: true, vehicleId: true } }),
      bacalhauVehicles(this.prisma),
      this.prisma.workOrder.findFirst({
        where: { ...openWhere, estimatedCompletionAt: { lt: now } },
        orderBy: { estimatedCompletionAt: 'asc' },
        select: {
          id: true,
          code: true,
          estimatedCompletionAt: true,
          vehicle: { select: { code: true } },
        },
      }),
    ]);
    // A OS do carro travado por peça (Bacalhau, regra única de bacalhau.ts) conta em "aguardando peça",
    // mesmo antes de a etapa da OS mudar: o verso fecha com o Bacalhau do fluxo da garagem.
    const stageOf = (w: { status: WorkOrderStatus; vehicleId: string }) =>
      stuck.has(w.vehicleId) && (w.status === WorkOrderStatus.OPEN || w.status === WorkOrderStatus.IN_PROGRESS) ? WorkOrderStatus.WAITING_PART : w.status;
    const count = (st: WorkOrderStatus) => open.filter((w) => stageOf(w) === st).length;
    return {
      byStage: {
        open: count(WorkOrderStatus.OPEN),
        inProgress: count(WorkOrderStatus.IN_PROGRESS),
        waitingPart: count(WorkOrderStatus.WAITING_PART),
        techClosed: count(WorkOrderStatus.TECH_CLOSED),
        inInspection: count(WorkOrderStatus.IN_INSPECTION),
        inCleaning: count(WorkOrderStatus.IN_CLEANING),
      },
      mostOverdue: overdue && overdue.estimatedCompletionAt
        ? {
            id: overdue.id,
            code: overdue.code,
            vehicleCode: overdue.vehicle.code,
            lateHours:
              Math.round(
                ((now.getTime() - overdue.estimatedCompletionAt.getTime()) / HOUR_MS) * 10,
              ) / 10,
          }
        : null,
    };
  }

  // --- Período dos gráficos: MKBF por dia/mês e disponibilidade por hora ---------

  /**
   * Série do MKBF para um período escolhido. Por dia, os pontos saem do quadro
   * mensal (mesmo km e mesmas quebras das telas de indicador); por mês, da
   * mesma conta do R1. Se nenhum dia do período tem dado (km nem quebra), a
   * janela recua até o último dia com dado e `fellBack` avisa a tela.
   */
  async mkbfSeriesRange(q: MkbfSeriesQuery): Promise<MkbfSeries> {
    const today = isoDay(new Date());
    const to = q.to > today ? today : q.to;
    const from = q.from > to ? to : q.from;
    if (q.bucket === 'month') {
      const points: MkbfSeriesPoint[] = [];
      const now = new Date();
      const kmThrough = (await this.dataThrough()).mkbf ?? null;
      let km = 0;
      let returns = 0;
      for (let m = monthOf(from); m <= monthOf(to); m = shiftMonth(m, 1)) {
        const [y, mm] = m.split('-').map(Number) as [number, number];
        const start = new Date(y, mm - 1, 1);
        const endOfMonth = new Date(y, mm, 0, 23, 59, 59, 999);
        // Até o último dia com km e fichas: o mesmo corte do cartão MKBF e da seção Agora.
        const end = mkbfEnd(endOfMonth > now ? now : endOfMonth, kmThrough);
        const r = await this.metrics.mkbf(start, end);
        km += r.kmTraveled;
        returns += r.unscheduledReturns;
        points.push({
          key: m,
          kmTraveled: r.kmTraveled,
          unscheduledReturns: r.unscheduledReturns,
          mkbf: r.mkbf,
          mkbfToDate: returns > 0 ? Math.round(km / returns) : null,
        });
      }
      return {
        bucket: 'month',
        points,
        dayTotal: null,
        requested: { from: q.from, to: q.to },
        used: { from, to },
        fellBack: false,
      };
    }

    // Dias com dado, do quadro mensal, cobrindo o período e até três meses antes (para o recuo).
    const days = new Map<string, { km: number; failures: number }>();
    for (let m = shiftMonth(monthOf(from), -3); m <= monthOf(to); m = shiftMonth(m, 1)) {
      const board = await this.board.board(m).catch(() => null);
      for (const d of board?.days ?? []) {
        // Sem km não há MKBF: dia só com ficha (remessa de km ainda não chegou) fica de fora, e o
        // dia com km e ainda sem as fichas também (o corte do quadro do mês, `mkbfPending`).
        if (!d.empty && d.km > 0 && !d.mkbfPending) days.set(d.date, { km: d.km, failures: d.failures });
      }
    }
    const hasData = (a: string, b: string) => [...days.keys()].some((k) => k >= a && k <= b);
    let usedFrom = from;
    let usedTo = to;
    let fellBack = false;
    if (!hasData(from, to)) {
      const last = [...days.keys()]
        .filter((k) => k < from)
        .sort()
        .pop();
      if (last) {
        const span = Math.max(0, daysBetween(from, to) - 1); // daysBetween conta inclusivo
        usedTo = last;
        usedFrom = addDays(last, -span);
        fellBack = true;
      }
    }
    const points: MkbfSeriesPoint[] = [];
    let km = 0;
    let returns = 0;
    for (let d = usedFrom; d <= usedTo; d = addDays(d, 1)) {
      const row = days.get(d);
      if (!row) continue;
      km += row.km;
      returns += row.failures;
      points.push({
        key: d,
        kmTraveled: row.km,
        unscheduledReturns: row.failures,
        mkbf: row.failures > 0 ? Math.round(row.km / row.failures) : null,
        mkbfToDate: returns > 0 ? Math.round(km / returns) : null,
      });
    }
    if (q.bucket === 'hour') {
      // Um dia só, hora a hora: quebras por hora (reportedAt) e o km que houver por hora;
      // o MKBF do dia inteiro vai à parte, porque km por hora só existe com telemetria.
      const day = usedTo;
      const dayStart = startOfDay(day);
      const dayEnd = new Date(dayStart);
      dayEnd.setHours(23, 59, 59, 999);
      const [events, readings] = await Promise.all([
        this.prisma.failureEvent.findMany({
          where: { ...BREAKDOWN_WHERE, reportedAt: { gte: dayStart, lte: dayEnd } },
          select: { reportedAt: true },
        }),
        this.prisma.odometerReading.findMany({
          where: {
            readAt: { gte: dayStart, lte: dayEnd },
            status: { not: OdometerStatus.REJECTED },
            deltaKm: { gt: 0 },
            vehicle: { application: 'FROTA' },
          },
          select: { readAt: true, deltaKm: true },
        }),
      ]);
      const perHour = Array.from({ length: 24 }, () => ({ km: 0, failures: 0 }));
      for (const e of events) perHour[e.reportedAt.getHours()]!.failures += 1;
      for (const r of readings) perHour[r.readAt.getHours()]!.km += r.deltaKm ?? 0;
      const hourPoints: MkbfSeriesPoint[] = perHour.map((h, hour) => ({
        key: String(hour).padStart(2, '0'),
        kmTraveled: h.km,
        unscheduledReturns: h.failures,
        mkbf: h.failures > 0 && h.km > 0 ? Math.round(h.km / h.failures) : null,
        mkbfToDate: null,
      }));
      const total = days.get(day) ?? { km: 0, failures: events.length };
      return {
        bucket: 'hour',
        points: hourPoints,
        dayTotal: {
          kmTraveled: total.km,
          unscheduledReturns: total.failures,
          mkbf: total.failures > 0 ? Math.round(total.km / total.failures) : null,
        },
        requested: { from: q.from, to: q.to },
        used: { from: day, to: day },
        fellBack,
      };
    }
    return {
      bucket: 'day',
      points,
      dayTotal: null,
      requested: { from: q.from, to: q.to },
      used: { from: usedFrom, to: usedTo },
      fellBack,
    };
  }

  /**
   * Disponibilidade por hora: a média de uma janela de dias e, se pedido, a
   * curva de um dia. Carro parado é o mesmo do anel: da quebra à liberação.
   * Dia pedido no futuro (ou hoje antes da primeira amostra) recua para o dia
   * anterior e `fellBack` avisa a tela.
   */
  /**
   * Disponibilidade média de cada dia do intervalo (24 amostras por dia, em
   * hh:30; intervalos longos amostram a cada 2 h). Mesmo critério de carro
   * parado do anel e da curva por hora.
   */
  /** Quebras (retornos não programados) num intervalo: por hora num dia só, por dia até 120 dias, por semana acima. */
  async eventsSeries(q: AvailabilityDaysQuery): Promise<DashboardEventsSeries> {
    const now = new Date();
    const today = isoDay(now);
    const reqTo = q.to > today ? today : q.to;
    const reqFrom = q.from > reqTo ? reqTo : q.from;
    // Sem quebra no período (remessa que ainda não chegou): recua até o último dia com quebra, mesmo tamanho de janela.
    const { from, to, fellBack } = await this.fallbackWindow(reqFrom, reqTo);
    const start = startOfDay(from);
    const end = startOfDay(to);
    end.setHours(23, 59, 59, 999);
    const rows = await this.prisma.failureEvent.findMany({
      where: { ...BREAKDOWN_WHERE, reportedAt: { gte: start, lte: end > now ? now : end } },
      select: { reportedAt: true },
    });
    if (from === to) {
      const counts = Array.from({ length: 24 }, () => 0);
      for (const r of rows) counts[r.reportedAt.getHours()] = (counts[r.reportedAt.getHours()] ?? 0) + 1;
      return { points: counts.map((count, h) => ({ date: `${from}T${String(h).padStart(2, '0')}`, count })), bucket: 'hour', from, to, requested: { from: reqFrom, to: reqTo }, used: { from, to }, fellBack };
    }
    const days = daysBetween(from, to);
    const bucket: 'day' | 'week' = days > 120 ? 'week' : 'day';
    const size = bucket === 'week' ? 7 : 1;
    const n = Math.ceil(days / size);
    const counts = Array.from({ length: n }, () => 0);
    for (const r of rows) {
      const idx = Math.floor((startOfDay(isoDay(r.reportedAt)).getTime() - start.getTime()) / (DAY_MS * size));
      if (idx >= 0 && idx < n) counts[idx] = (counts[idx] ?? 0) + 1;
    }
    return { points: counts.map((count, i) => ({ date: addDays(from, i * size), count })), bucket, from, to, requested: { from: reqFrom, to: reqTo }, used: { from, to }, fellBack };
  }

  /** Os 6 eventos mais recentes de um período; sem nenhum, os do último dia com evento antes dele. */
  async recentEvents(q: AvailabilityDaysQuery): Promise<DashboardRecentEvents> {
    const today = isoDay(new Date());
    const reqTo = q.to > today ? today : q.to;
    const reqFrom = q.from > reqTo ? reqTo : q.from;
    const window = async (from: string, to: string) => {
      const end = startOfDay(to);
      end.setHours(23, 59, 59, 999);
      return (await this.events.list({ page: 1, perPage: 6, from: startOfDay(from), to: end })).data;
    };
    let events = await window(reqFrom, reqTo);
    if (events.length > 0) return { events, requested: { from: reqFrom, to: reqTo }, used: { from: reqFrom, to: reqTo }, fellBack: false };
    const last = await this.prisma.failureEvent.findFirst({ where: { reportedAt: { lt: startOfDay(reqFrom) } }, orderBy: { reportedAt: 'desc' }, select: { reportedAt: true } });
    if (!last) return { events, requested: { from: reqFrom, to: reqTo }, used: { from: reqFrom, to: reqTo }, fellBack: false };
    const usedTo = isoDay(last.reportedAt);
    const usedFrom = addDays(usedTo, -(daysBetween(reqFrom, reqTo) - 1));
    events = await window(usedFrom, usedTo);
    return { events, requested: { from: reqFrom, to: reqTo }, used: { from: usedFrom, to: usedTo }, fellBack: true };
  }

  /** O universo do filtro de grupo: os carros da frota, para a tela montar as opções e as contagens. */
  fleetFacets(): Promise<FleetFacetVehicle[]> {
    return fleetFacets(this.prisma);
  }

  /**
   * As 10 falhas que mais derrubaram carro no período (retornos não
   * programados), pelo defeito do CCO ou pelo código composto, com o período
   * anterior de mesmo tamanho para a variação e os carros distintos. Quebra sem
   * defeito/código fica fora do ranking e é contada à parte. Com o filtro de
   * grupo (lote, tecnologia, classe, fabricante + modelo), só as quebras dos
   * carros do grupo, inclusive no recuo e no período anterior.
   */
  async topFailures(q: TopFailuresQuery): Promise<TopFailures> {
    const today = isoDay(new Date());
    const reqTo = q.to > today ? today : q.to;
    const reqFrom = q.from > reqTo ? reqTo : q.from;
    // Um carro (aba "Um carro") vence o filtro de grupo, como nos widgets.
    const group = q.vehicleId ? null : await resolveFleetGroup(this.prisma, q);
    const scope: VehicleScope | undefined = q.vehicleId ?? group?.ids;
    const own = byVehicle(scope);
    // Grupo sem carro: ranking vazio, sem ir ao banco com uma lista vazia.
    if (group && group.ids.length === 0) {
      const prev = previousRangeOf({ from: reqFrom, to: reqTo }, { from: reqFrom, to: reqTo });
      return { by: q.by, items: [], total: 0, unclassified: 0, previousRange: prev, requested: { from: reqFrom, to: reqTo }, used: { from: reqFrom, to: reqTo }, fellBack: false, scope: group.scope };
    }
    // O ranking vale até o último dia com km e fichas, o mesmo dia do cartão Quebras: ficha de dia
    // em que o km ainda não chegou fica de fora, e os dois cartões contam as mesmas quebras no
    // mesmo período, no mesmo universo (BREAKDOWN_WHERE: só a frota, sem ficha cancelada).
    // Um carro sem quebra no período não recua até a última quebra dele: o ranking fica vazio
    // ("Sem dados para este período"), como o número da frente.
    const km = await this.kmWindow(reqFrom, reqTo);
    // Carro ou recorte sem quebra no período mostra o período pedido vazio, nunca a última quebra
    // dele (regra de 14/12/2026: só a remessa que não chegou, medida na frota, faz o período recuar).
    const window = q.vehicleId || group ? { ...km, fellBack: false } : await this.fallbackWindow(km.from, km.to);
    const { from, to } = window;
    const fellBack = km.fellBack || window.fellBack;
    // A mesma régua de comparação do número da frente (WidgetsService): período encurtado para
    // menos de uma semana compara com os mesmos dias da semana anterior.
    const { from: prevFrom, to: prevTo } = previousRangeOf({ from: reqFrom, to: reqTo }, { from, to });
    const load = (a: string, b: string) => {
      const end = startOfDay(b);
      end.setHours(23, 59, 59, 999);
      return this.prisma.failureEvent.findMany({
        where: { ...BREAKDOWN_WHERE, reportedAt: { gte: startOfDay(a), lte: end }, ...own },
        select: { vehicleId: true, ccoDefect: true, failureModeCode: true, subsystemCode: true, catalogItem: { select: { description: true } } },
      });
    };
    const [cur, prev] = await Promise.all([load(from, to), load(prevFrom, prevTo)]);
    type Row = (typeof cur)[number];
    // Por código, o nome é o subsistema (o que quebrou) e o modo de falha vai como detalhe:
    // quase todo código começa com "Inoperante", e o modo na frente esconderia a diferença.
    const keyOf = (r: Row): { key: string; label: string; code: string | null; detail: string | null } | null => {
      if (q.by === 'code') {
        if (!r.failureModeCode || !r.subsystemCode) return null;
        const code = `${r.failureModeCode}-${r.subsystemCode}`;
        // "Elétrico — subsistema não identificado" vira "Elétrico", e o "subsistema não identificado" vai para o detalhe.
        const sub = subsystemByCode(r.subsystemCode)?.name ?? code;
        const generic = / — subsistema não identificado$/i.test(sub);
        const mode = failureModeByCode(r.failureModeCode)?.name ?? null;
        return { key: code, label: generic ? sub.replace(/ — subsistema não identificado$/i, '') : sub, code, detail: [mode, generic ? 'subsistema não identificado' : null].filter(Boolean).join(' · ') || null };
      }
      const name = (r.ccoDefect ?? r.catalogItem?.description ?? '').trim();
      return name ? { key: name, label: name, code: null, detail: null } : null;
    };
    const groups = new Map<string, { label: string; code: string | null; detail: string | null; count: number; vehicles: Set<string> }>();
    let unclassified = 0;
    for (const r of cur) {
      const k = keyOf(r);
      if (!k) {
        unclassified += 1;
        continue;
      }
      const g = groups.get(k.key) ?? { label: k.label, code: k.code, detail: k.detail, count: 0, vehicles: new Set<string>() };
      g.count += 1;
      g.vehicles.add(r.vehicleId);
      groups.set(k.key, g);
    }
    const prevCount = new Map<string, number>();
    for (const r of prev) {
      const k = keyOf(r);
      if (k) prevCount.set(k.key, (prevCount.get(k.key) ?? 0) + 1);
    }
    const total = cur.length;
    const items = [...groups.entries()]
      .sort((a, b) => b[1].count - a[1].count || a[1].label.localeCompare(b[1].label))
      .slice(0, 10)
      .map(([key, g]) => ({ key, label: g.label, code: g.code, detail: g.detail, count: g.count, share: total ? g.count / total : 0, vehicles: g.vehicles.size, previous: prevCount.get(key) ?? 0 }));
    return { by: q.by, items, total, unclassified, previousRange: { from: prevFrom, to: prevTo }, requested: { from: reqFrom, to: reqTo }, used: { from, to }, fellBack, ...(group ? { scope: group.scope } : {}) };
  }

  /**
   * A janela pedida dentro do que tem km e fichas, pela regra do cartão Quebras (WidgetsService.build):
   * se as remessas pararam antes do começo, a janela inteira recua até o último dia com as duas
   * fontes, com o mesmo tamanho; se pararam no meio, a janela termina nele. O dia é o da remessa da
   * frota, também no recorte: recorte e frota terminam no mesmo dia e a soma dos recortes fecha com a frota.
   */
  private async kmWindow(from: string, to: string): Promise<{ from: string; to: string; fellBack: boolean }> {
    const last = (await mkbfThrough(this.prisma, addDays(to, 1))).day;
    if (!last || last >= to) return { from, to, fellBack: false };
    if (last < from) return { from: addDays(last, -(daysBetween(from, to) - 1)), to: last, fellBack: true };
    return { from, to: last, fellBack: true };
  }

  /** Janela pedida, ou a mesma janela recuada até o último dia com quebra quando a pedida não tem nenhuma. */
  private async fallbackWindow(from: string, to: string, scope?: VehicleScope): Promise<{ from: string; to: string; fellBack: boolean }> {
    const end = startOfDay(to);
    end.setHours(23, 59, 59, 999);
    const own = byVehicle(scope);
    const any = await this.prisma.failureEvent.count({ where: { ...BREAKDOWN_WHERE, reportedAt: { gte: startOfDay(from), lte: end }, ...own } });
    if (any > 0) return { from, to, fellBack: false };
    const last = await this.prisma.failureEvent.findFirst({ where: { ...BREAKDOWN_WHERE, reportedAt: { lt: startOfDay(from) }, ...own }, orderBy: { reportedAt: 'desc' }, select: { reportedAt: true } });
    if (!last) return { from, to, fellBack: false };
    const usedTo = isoDay(last.reportedAt);
    return { from: addDays(usedTo, -(daysBetween(from, to) - 1)), to: usedTo, fellBack: true };
  }

  /**
   * Tempo parado por causa num intervalo: só o tempo parado DENTRO do período, de cada segmento do
   * relógio que o cruza (inclusive o que começou antes e o aberto, que conta até agora ou até o fim
   * do período), inclusive o das OS ainda abertas, por etapa. Um dia nunca soma mais de 24 h por carro.
   */
  async downtime(q: AvailabilityDaysQuery): Promise<DashboardDowntime> {
    const today = isoDay(new Date());
    const to = q.to > today ? today : q.to;
    const from = q.from > to ? to : q.from;
    const start = startOfDay(from);
    const end = startOfDay(to);
    end.setHours(23, 59, 59, 999);
    // Por carro, a média divide pelos carros distintos. A OS aberta à mão não tem relógio;
    // segmento dela de antes da regra fica de fora.
    const segments = await this.prisma.downtimeSegment.findMany({
      where: { startedAt: { lte: end }, OR: [{ endedAt: null }, { endedAt: { gte: start } }], workOrder: STOPS_VEHICLE },
      select: {
        cause: true,
        minutes: true,
        startedAt: true,
        endedAt: true,
        workOrderId: true,
        workOrder: { select: { vehicleId: true, vehicle: { select: { code: true, plate: true } } } },
      },
    });
    const nowMs = Date.now();
    const byCause = new Map<keyof DowntimeCar['byCause'], number>();
    const cars = new Map<string, DowntimeCar & { wos: Set<string> }>();
    const carsByCause = new Map<string, Set<string>>();
    for (const sg of segments) {
      // O segmento fechado inteiro dentro do período vale o que o relógio gravou; o resto, só a
      // parte entre o começo do período e o fim (ou agora, se ainda corre).
      const segEnd = sg.endedAt?.getTime() ?? nowMs;
      const inside = sg.endedAt && sg.startedAt >= start && sg.endedAt <= end;
      const minutes = inside
        ? (sg.minutes ?? 0)
        : Math.max(0, Math.round((Math.min(segEnd, end.getTime(), nowMs) - Math.max(sg.startedAt.getTime(), start.getTime())) / 60_000));
      byCause.set(sg.cause, (byCause.get(sg.cause) ?? 0) + minutes);
      const vid = sg.workOrder.vehicleId;
      const car = cars.get(vid) ?? { vehicleId: vid, code: sg.workOrder.vehicle.code, plate: sg.workOrder.vehicle.plate, minutes: 0, workOrders: 0, byCause: {}, wos: new Set<string>() };
      car.minutes += minutes;
      car.byCause[sg.cause] = (car.byCause[sg.cause] ?? 0) + minutes;
      car.wos.add(sg.workOrderId);
      cars.set(vid, car);
      if (minutes > 0) {
        const set = carsByCause.get(sg.cause) ?? new Set<string>();
        set.add(vid);
        carsByCause.set(sg.cause, set);
      }
    }
    const total = [...byCause.values()].reduce((a, b) => a + b, 0);
    const downtimeByCause = [...byCause.entries()]
      .map(([cause, minutes]) => ({ cause, minutes, share: total ? minutes / total : 0 }))
      .sort((a, b) => b.minutes - a.minutes);
    const stopped = [...cars.values()].filter((c) => c.minutes > 0);
    return {
      downtimeByCause,
      totalDowntimeMinutes: total,
      from,
      to,
      vehicleCount: stopped.length,
      avgMinutesPerVehicle: stopped.length ? Math.round(total / stopped.length) : null,
      perCause: downtimeByCause.map((c) => {
        const vehicles = carsByCause.get(c.cause)?.size ?? 0;
        return { cause: c.cause, vehicles, avgMinutesPerVehicle: vehicles ? Math.round(c.minutes / vehicles) : 0 };
      }),
      cars: stopped
        .map(({ wos, ...c }) => ({ ...c, workOrders: wos.size }))
        .sort((a, b) => b.minutes - a.minutes),
    };
  }

  /**
   * Disponibilidade dia a dia: a operacional (horas disponíveis ÷ horas exigidas, a base de 24 h
   * menos os descontos de AVAILABILITY_RULES), com a meta e as horas por carro, e a frota apta na saída. Período sem dado recua, com o mesmo tamanho, até o último dia com dado.
   */
  async availabilityDays(q: AvailabilityDaysQuery, vehicleId?: string): Promise<AvailabilityDays> {
    const today = isoDay(new Date());
    const to = q.to > today ? today : q.to;
    const from = q.from > to ? to : q.from;
    const requested = { from, to };
    let used = requested;
    let days = await this.fleetAvailability.days(from, to, vehicleId);
    if (days.length === 0) {
      const last = await this.fleetAvailability.lastDay(from, vehicleId);
      if (last) {
        used = { from: addDays(last, -(daysBetween(from, to) - 1)), to: last };
        days = await this.fleetAvailability.days(used.from, used.to, vehicleId);
      }
    }
    return {
      points: days.map((d) => {
        const s = summarizeAvailability([d]);
        return {
          date: d.date,
          rate: s.operational ?? 1,
          ready: s.ready ?? 1,
          target: s.target,
          hoursPerCar: s.hoursPerCar,
        };
      }),
      from: used.from,
      to: used.to,
      requested,
      fellBack: used !== requested,
    };
  }

  /**
   * Disponibilidade por hora do dia (24 faixas, 0h às 23h): a curva de um dia e a média dos
   * dias com dado. Dia sem dado recua até o último com dado, e a média acompanha o dia mostrado.
   */
  async availabilityHours(q: AvailabilityHoursQuery): Promise<AvailabilityHours> {
    const today = isoDay(new Date());
    const to = q.to > today ? today : q.to;
    const from = q.from > to ? to : q.from;
    const requested = q.day ? (q.day > today ? today : q.day) : null;
    let day = requested;
    let curve = day ? await this.fleetAvailability.hours(day) : null;
    if (day && !curve) {
      day = await this.fleetAvailability.lastDay(day);
      curve = day ? await this.fleetAvailability.hours(day) : null;
    }
    const avgTo = day ?? to;
    const avg = await this.fleetAvailability.hoursAverage(addDays(avgTo, -(daysBetween(from, to) - 1)), avgTo);
    return {
      hours: avg.slots.map((s, i) => ({ hour: s.hour, rate: s.rate, today: curve?.[i]?.rate ?? null })),
      day,
      requestedDay: q.day ?? null,
      fellBack: requested !== null && day !== requested,
      days: avg.days,
      target: avg.target,
    };
  }

  /**
   * Os carros por trás da disponibilidade de um dia, para a oficina conferir: retidos na saída,
   * quebras do dia, preventiva apurada (sai da base) e reserva (não derrubam o número) e
   * imobilizados (fora da frota em operação). Com o recorte da frota (lote, tecnologia, classe,
   * fabricante + modelo, o mesmo dos widgets), só os carros do grupo e o número do grupo.
   */
  async availabilityCars(q: AvailabilityCarsQuery): Promise<AvailabilityCars> {
    const today = isoDay(new Date());
    const requestedDay = q.day > today ? today : q.day;
    const group = await resolveFleetGroup(this.prisma, q);
    const scope = group?.ids;
    const withScope = group ? { scope: group.scope } : {};
    const bounds = await this.fleetAvailability.bounds();
    const empty = (): AvailabilityCars => ({
      day: null, requestedDay, fellBack: false, firstDay: bounds.first, lastDay: bounds.last,
      fullOperation: false, estimated: false, fleet: 0, operational: null, target: null, hoursPerCar: null, targetHoursPerCar: null, ready: null, dayMinutes: 0, baseMinutes: 0, plannedMinutes: 0, reserveMinutes: 0, cars: [],
      ...withScope,
    });
    // Grupo sem carro: lista vazia, nunca a frota inteira.
    if (group && group.ids.length === 0) return empty();
    let list = await this.fleetAvailability.cars(requestedDay, scope);
    if (!list) {
      const last = await this.fleetAvailability.lastDay(requestedDay, scope);
      list = last ? await this.fleetAvailability.cars(last, scope) : null;
    }
    if (!list) return empty();
    const day = list.date;
    const vehicles = await this.prisma.vehicle.findMany({
      where: { id: { in: list.cars.map((c) => c.vehicleId) } },
      select: { id: true, code: true, plate: true },
    });
    const byId = new Map(vehicles.map((v) => [v.id, v]));
    const order = { RETAINED: 0, PARTIAL: 1, PLANNED: 2, IDLE: 3, IMMOBILIZED: 4 } as const;
    const cars: AvailabilityCar[] = list.cars
      .flatMap((c) => {
        const v = byId.get(c.vehicleId);
        if (!v) return [];
        const minute = c.fichaMinute;
        return [{
          vehicleId: c.vehicleId,
          code: v.code,
          plate: v.plate,
          state: c.kind,
          lastRun: c.lastRun,
          stoppedDays: c.lastRun && c.kind !== 'PARTIAL' ? daysBetween(c.lastRun, day) - 1 : null,
          fichaTime: minute === null ? null : `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`,
          minutes: c.minutes,
          baseMinutes: c.baseMinutes,
          plannedMinutes: c.plannedMinutes,
          intervals: c.intervals,
          byWorkOrder: c.byWorkOrder,
        }];
      })
      .sort((a, b) => order[a.state] - order[b.state] || b.minutes - a.minutes || a.code.localeCompare(b.code, 'pt-BR', { numeric: true }));
    return {
      day,
      requestedDay,
      fellBack: day !== requestedDay,
      firstDay: bounds.first,
      lastDay: bounds.last,
      fullOperation: list.full,
      estimated: list.estimated,
      fleet: list.fleet,
      operational: list.operational,
      target: list.target,
      hoursPerCar: list.hoursPerCar,
      targetHoursPerCar: list.targetHoursPerCar,
      ready: list.ready,
      dayMinutes: list.dayMinutes,
      baseMinutes: list.baseMinutes,
      plannedMinutes: list.plannedMinutes,
      reserveMinutes: list.reserveMinutes,
      cars,
      ...withScope,
    };
  }

  private async vehicles(now: Date): Promise<DashboardVehicle[]> {
    // Só a frota (FLEET_UNIVERSE): guincho e carro de treinamento ficam fora, como nos Indicadores
    // e no seletor de Frota. O topo da seção Agora fecha com o seletor.
    const rows = await this.prisma.vehicle.findMany({
      where: { isActive: true, ...FLEET_UNIVERSE },
      orderBy: { code: 'asc' },
      include: {
        failureEvents: {
          where: { status: { notIn: [EventStatus.CLOSED, EventStatus.CANCELLED] } },
          orderBy: { reportedAt: 'desc' },
          take: 1,
          include: { catalogItem: { select: { description: true } } },
        },
        workOrders: {
          // Só a OS que prende o carro: a que aguarda entrada é mais nova e esconderia a verdadeira,
          // e a aberta à mão não prende o carro em etapa nenhuma.
          where: { status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] }, ...STOPS_VEHICLE },
          orderBy: { openedAt: 'desc' },
          take: 1,
          select: {
            code: true,
            openedAt: true,
            type: true,
            event: { select: { reportedDescription: true, failureModeCode: true, subsystemCode: true, catalogItem: { select: { description: true } } } },
            scheduledMaintenance: { select: { package: { select: { name: true } } } },
            tasks: { select: { code: true, description: true } },
          },
        },
      },
    });

    // Última linha de cada carro nos últimos 30 dias (planilha carro-linha-dia), para o cartão.
    const lastLines = await this.prisma.vehicleLineDay.findMany({
      where: { line: { not: null }, date: { gte: new Date(now.getTime() - 30 * DAY_MS) } },
      orderBy: [{ vehicleId: 'asc' }, { date: 'desc' }],
      distinct: ['vehicleId'],
      select: { vehicleId: true, line: true },
    });
    const lineOf = new Map(lastLines.map((l) => [l.vehicleId, l.line]));

    return rows.map((v) => {
      const event = v.failureEvents[0];
      const wo = v.workOrders[0];
      const since = wo?.openedAt ?? event?.reportedAt ?? null;

      return {
        id: v.id,
        code: v.code,
        plate: v.plate,
        technology: v.technology,
        vehicleClass: (v.vehicleClass as DashboardVehicle['vehicleClass']) ?? null,
        status: v.status,
        // Sem quebra em aberto, vale o motivo da OS; a aberta à mão não tem evento nem preventiva
        // programada, então mostra o primeiro serviço dela.
        reason:
          event?.catalogItem?.description ??
          event?.reportedDescription ??
          (wo ? (reasonOf(wo) ?? `OS ${wo.code}`) : null),
        hoursInState: since
          ? Math.round(((now.getTime() - since.getTime()) / HOUR_MS) * 10) / 10
          : null,
        model: v.model ?? null,
        manufacturer: v.manufacturer ?? null,
        modelYear: v.modelYear ?? null,
        lot: v.lot ?? null,
        line: event?.lineCode ?? lineOf.get(v.id) ?? null,
        // O build() marca também o carro em Bacalhau que o status ainda mostra em outra etapa.
        blockedByPart: v.status === VehicleStatus.AWAITING_PART,
      };
    });
  }

  /** Um mês por vez custava 12 idas ao banco em série; agora vão todas juntas. */
  private async mkbfSeries(now: Date, months: number, kmThrough: string | null): Promise<MkbfPoint[]> {
    return Promise.all(
      Array.from({ length: months }, (_, idx) => months - 1 - idx).map(async (i) => {
        const start = new Date(now.getFullYear(), now.getMonth() - i, 1);
        // O mês em curso (e o anterior, se o km ainda não fechou) vai até o último dia com km.
        const end = mkbfEnd(i === 0 ? now : new Date(now.getFullYear(), now.getMonth() - i + 1, 0, 23, 59, 59), kmThrough);
        const r = await this.metrics.mkbf(start, end);
        return { month: start.toISOString(), kmTraveled: r.kmTraveled, unscheduledReturns: r.unscheduledReturns, mkbf: r.mkbf };
      }),
    );
  }


  /**
   * Variação da disponibilidade contra 7 dias atrás, com a mesma régua dos dois lados: carros
   * DISTINTOS da frota com OS que para o carro aberta naquele instante (agora e há 7 dias). Contar
   * OS contava duas vezes o carro com duas OS, e o lado de agora vinha do status do carro.
   */
  private async availabilityDelta(now: Date): Promise<number | null> {
    const then = new Date(now.getTime() - 7 * DAY_MS);
    const downAt = async (t: Date) =>
      (
        await this.prisma.workOrder.groupBy({
          by: ['vehicleId'],
          where: {
            openedAt: { lte: t },
            OR: [{ releasedAt: null }, { releasedAt: { gte: t } }],
            status: { notIn: [WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] },
            vehicle: { isActive: true, ...FLEET_UNIVERSE },
            ...STOPS_VEHICLE,
          },
        })
      ).length;

    const [fleetSize, downThen, downNow] = await Promise.all([
      this.prisma.vehicle.count({ where: { isActive: true, ...FLEET_UNIVERSE } }),
      downAt(then),
      downAt(now),
    ]);

    if (fleetSize === 0) return null;
    const rateThen = (fleetSize - downThen) / fleetSize;
    const rateNow = (fleetSize - downNow) / fleetSize;
    return Math.round((rateNow - rateThen) * 1000) / 10;
  }


  /**
   * Fila e oficina contados pelo status do carro — a mesma fonte do fluxo da
   * garagem e da frota. Uma entrada de fila que ficou para trás nunca faz o
   * cartão discordar do trilho.
   */
  /**
   * Quem está esperando valeta, pela mesma régua da frente do cartão e do
   * fluxo da garagem: o estado do carro. O tempo é o da entrada na fila; sem
   * registro de fila (carro que chegou ao estado por outro caminho), vale a
   * OS ou a quebra que o trouxe. Do mais antigo para o mais novo.
   */
  private async waitingVehicles(now: Date): Promise<{ id: string; code: string; since: Date | null; hours: number | null }[]> {
    const rows = await this.prisma.vehicle.findMany({
      where: { isActive: true, ...FLEET_UNIVERSE, status: VehicleStatus.AWAITING_MAINTENANCE },
      select: {
        id: true,
        code: true,
        queueEntries: { where: { status: QueueStatus.WAITING, ...QUEUE_STOPS_VEHICLE }, orderBy: { enteredAt: 'asc' }, take: 1, select: { enteredAt: true } },
        workOrders: { where: { status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] }, ...STOPS_VEHICLE }, orderBy: { openedAt: 'desc' }, take: 1, select: { openedAt: true } },
        failureEvents: { where: { status: { notIn: [EventStatus.CLOSED, EventStatus.CANCELLED] } }, orderBy: { reportedAt: 'desc' }, take: 1, select: { reportedAt: true } },
      },
    });
    return rows
      .map((v) => {
        const since = v.queueEntries[0]?.enteredAt ?? v.workOrders[0]?.openedAt ?? v.failureEvents[0]?.reportedAt ?? null;
        return { id: v.id, code: v.code, since, hours: since ? Math.round(((now.getTime() - since.getTime()) / HOUR_MS) * 10) / 10 : null };
      })
      .sort((a, b) => (b.hours ?? -1) - (a.hours ?? -1));
  }

  private async workOrders(now: Date, from: Date, to: Date = now) {
    // "OS abertas" conta a partir da entrada na garagem; a que aguarda entrada não tem prazo a vencer.
    // Abertas, atrasadas e liberadas são carga da oficina e contam a OS aberta à mão; o tempo
    // parado médio não, porque o carro dela não parou.
    const [open, overdue, released] = await Promise.all([
      this.prisma.workOrder.count({
        where: { status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] }, ...NOT_CLEANING, ...ROOT_WORK_ORDER },
      }),
      this.prisma.workOrder.count({
        where: {
          status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] },
          estimatedCompletionAt: { lt: now },
          ...NOT_CLEANING,
          ...ROOT_WORK_ORDER,
        },
      }),
      this.prisma.workOrder.findMany({
        where: {
          status: WorkOrderStatus.RELEASED,
          releasedAt: { gte: from, lte: to },
          ...NOT_CLEANING,
          ...ROOT_WORK_ORDER,
        },
        select: { downtimeMinutes: true, signalledAt: true, eventId: true },
      }),
    ]);

    const minutes = released.filter((r) => !isManualWorkOrder(r)).map((r) => r.downtimeMinutes ?? 0);

    return {
      open,
      overdue,
      releasedInPeriod: released.length,
      averageDowntimeMinutes: minutes.length
        ? Math.round(minutes.reduce((a, b) => a + b, 0) / minutes.length)
        : null,
    };
  }

  private async materials(now: Date) {
    const [pending, overdueParts] = await Promise.all([
      this.prisma.materialRequest.count({
        where: {
          status: {
            in: [
              MaterialRequestStatus.REQUESTED,
              MaterialRequestStatus.SEPARATED,
              MaterialRequestStatus.WAITING_PART,
            ],
          },
        },
      }),
      this.prisma.partWaiting.count({ where: { resolvedAt: null, expectedAt: { lt: now } } }),
    ]);

    return { pending, overdueParts };
  }

  private async alerts() {
    const [degradedKm, pendingTriage, safetyEventsOpen] = await Promise.all([
      // Só a frota em operação, a mesma do total de carros: guincho e carro de treinamento ficam fora.
      this.prisma.kmProjection.count({ where: { isDegraded: true, vehicle: { isActive: true, ...FLEET_UNIVERSE } } }),
      this.prisma.failureEvent.count({
        where: { status: EventStatus.REGISTERED, triage: null },
      }),
      this.prisma.failureEvent.count({
        where: {
          status: { notIn: [EventStatus.CLOSED, EventStatus.CANCELLED] },
          isSafety: true,
        },
      }),
    ]);

    return { degradedKm, pendingTriage, safetyEventsOpen };
  }
}

// --- datas civis -----------------------------------------------------------------
function monthOf(iso: string): string {
  return iso.slice(0, 7);
}
function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const d = new Date(y, m - 1 + by, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function startOfDay(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}
