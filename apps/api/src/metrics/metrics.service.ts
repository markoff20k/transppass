import { Injectable, Optional, type Type } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { Prisma } from '@prisma/client';
import {
  CleaningStatus,
  InspectionResult,
  OdometerStatus,
  ScheduleStatus,
  TaskStatus,
  WorkOrderStatus,
  WorkOrderType,
} from '@prisma/client';
import {
  FieldOutcome,
  MetricKey,
  type DowntimeByCause,
  type MetricHistoryPoint,
  type MetricsHistoryQuery,
  type MetricsQuery,
  type MkbfResult,
  type CodeAlignment,
  type ProcessAdherence,
  AVAILABILITY_RULES,
  AVAILABLE_STATUSES,
  describeFailureCode,
  isDateOnly,
  scheduleDay,
  type DailyBoard,
  type R1Metrics,
} from '@app/shared';
import { addDaysIso, daySpan, inDays, spDayStart } from '../common/schedule-day-range';
import { PrismaService } from '../prisma/prisma.service';
import { isManualWorkOrder, NOT_CLEANING, ROOT_WORK_ORDER, STOPS_VEHICLE } from '../common/manual-work-order';
import { byEventVehicle, byTaskVehicle, byVehicle, type VehicleScope } from '../common/vehicle-scope';
import { isoDay } from '../consumption/consumption.calc';
import { AvailabilityService } from './availability.service';
import { FLEET_UNIVERSE } from '../dashboard/fleet-group';
import { BREAKDOWN_WHERE, fichasThrough, mkbfEnd, mkbfThrough } from '../dashboard/km-through';

/**
 * Indicadores do R1 (RF-38/RF-39).
 *
 * O critério de saída do R1 no PRD é "MKBF publicado automaticamente". Nada
 * aqui é digitado: tudo sai dos estados que o processo já produziu. Se o número
 * parecer errado, o lugar de olhar é o processo, não uma planilha paralela.
 */
@Injectable()
export class MetricsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fleetAvailability: AvailabilityService,
    // Só a Daily usa: o fluxo da garagem e o custo de manutenção moram no módulo do Dashboard, que já depende deste.
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  async r1(query: MetricsQuery): Promise<R1Metrics> {
    const { from, to } = resolvePeriod(query);

    const [mkbf, downtime, triage, field, rework, released, adherence, codeAlignment] =
      await Promise.all([
        // A conta do cartão MKBF e do quadro do mês: até o último dia com km e fichas.
        this.mkbfUntilData(from, to),
        this.downtimeByCause(from, to),
        this.triageSla(from, to),
        this.fieldResolution(from, to),
        this.internalRework(from, to),
        this.releasedWorkOrders(from, to),
        this.adherence(from, to),
        this.codeAlignment(from, to),
      ]);

    return {
      mkbf,
      downtimeByCause: downtime.byCause,
      totalDowntimeMinutes: downtime.total,
      triageSla: triage,
      fieldResolution: field,
      internalRework: rework,
      workOrdersReleased: released.count,
      averageDowntimeMinutes: released.averageMinutes,
      adherence,
      codeAlignment,
    };
  }

  /** Quadro da Daily (A3 §9): ontem, 7 e 30 dias, e o que atacar hoje. */
  async daily(now = new Date()): Promise<DailyBoard> {
    const DAY = 86_400_000;
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startYesterday = new Date(startToday.getTime() - DAY);
    const d7 = new Date(now.getTime() - 7 * DAY);
    const d30 = new Date(now.getTime() - 30 * DAY);
    // O MKBF de 30 dias é o "MKBF últimos 30 dias" do Dashboard: hoje e os 29 dias anteriores, do começo do dia.
    const mkbfFrom = new Date(now.getTime() - 29 * DAY);
    mkbfFrom.setHours(0, 0, 0, 0);
    const mkbfPrevFrom = new Date(mkbfFrom.getTime() - 30 * DAY);
    // As fichas de quebra chegam por remessa: dia depois da última ficha não é dia sem quebra.
    const fichas = await fichasThrough(this.prisma);
    const yesterdayIso = isoDay(startYesterday);
    const fichasLate = fichas !== null && fichas < yesterdayIso ? fichas : null;
    // Viagens perdidas apuradas pelo CCO: só de carro da frota (guincho e carro de treinamento ficam fora).
    const fleetEvent = { vehicle: FLEET_UNIVERSE } satisfies Prisma.FailureEventWhereInput;

    const [
      mkbf30,
      mkbf60,
      avail7,
      rework,
      fleet,
      byStatus,
      missedY,
      missed7,
      missed30,
      woOpen,
      woOverdue,
      woOpenedY,
      woReleasedY,
      garage,
      evY,
      ev7,
      checks,
      recent,
      repeats,
      stale,
      audits,
      kanban,
      lostY,
      lost7,
      lost30,
      lastCco,
      components,
      recs30,
      partsCost,
      tripAgg,
    ] = await Promise.all([
      this.mkbfUntilData(mkbfFrom, now),
      this.mkbf(mkbfPrevFrom, new Date(mkbfFrom.getTime() - 1)),
      this.availabilityLastDays(7),
      this.internalRework(d30, now),
      // Só a frota (FLEET_UNIVERSE), como no Dashboard: guincho e carro de treinamento ficam fora.
      this.prisma.vehicle.count({ where: { isActive: true, ...FLEET_UNIVERSE } }),
      this.prisma.vehicle.groupBy({
        by: ['status'],
        where: { isActive: true, ...FLEET_UNIVERSE },
        _count: { _all: true },
      }),
      this.prisma.replacementDemand.count({
        where: { status: 'MISSED', windowEndsAt: { gte: startYesterday, lt: startToday } },
      }),
      this.prisma.replacementDemand.count({
        where: { status: 'MISSED', windowEndsAt: { gte: d7 } },
      }),
      this.prisma.replacementDemand.count({
        where: { status: 'MISSED', windowEndsAt: { gte: d30 } },
      }),
      // OS aberta conta a partir da entrada na garagem: a que aguarda entrada só sinaliza, sem prazo a vencer.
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
      this.prisma.workOrder.count({
        where: { openedAt: { gte: startYesterday, lt: startToday }, status: { notIn: [WorkOrderStatus.AWAITING_ENTRY, WorkOrderStatus.CANCELLED] }, ...NOT_CLEANING, ...ROOT_WORK_ORDER },
      }),
      this.prisma.workOrder.count({
        where: { releasedAt: { gte: startYesterday, lt: startToday }, ...NOT_CLEANING, ...ROOT_WORK_ORDER },
      }),
      // "Na fila" e "Aguardando peça" são as etapas do fluxo da garagem: o mesmo número do Dashboard e da Garagem.
      this.garageStages(now),
      this.prisma.failureEvent.count({
        where: { ...BREAKDOWN_WHERE, reportedAt: { gte: startYesterday, lt: startToday } },
      }),
      this.prisma.failureEvent.count({
        where: { ...BREAKDOWN_WHERE, reportedAt: { gte: d7 } },
      }),
      this.prisma.dailyCheck.findMany({
        where: { checkedAt: { gte: startToday }, vehicle: { isActive: true, ...FLEET_UNIVERSE } },
        select: { vehicleId: true, result: true },
      }),
      this.prisma.failureEvent.findMany({
        where: { ...BREAKDOWN_WHERE, reportedAt: { gte: d7 } },
        select: {
          failureModeCode: true,
          subsystemCode: true,
          catalogItem: { select: { code: true, description: true } },
        },
      }),
      this.prisma.failureEvent.groupBy({
        by: ['vehicleId'],
        where: { ...BREAKDOWN_WHERE, reportedAt: { gte: d30 } },
        _count: { _all: true },
        _max: { reportedAt: true },
        orderBy: { _count: { vehicleId: 'desc' } },
        take: 8,
      }),
      this.prisma.kmProjection.count({ where: { isDegraded: true } }),
      this.prisma.processAudit.findMany({
        orderBy: { auditedAt: 'desc' },
        select: { kind: true, area: true, nextDueAt: true },
      }),
      this.prisma.material.findMany({
        where: { isActive: true, reorderPoint: { not: null } },
        select: { stockQty: true, reorderPoint: true },
      }),
      this.prisma.failureEvent.aggregate({
        where: { ...fleetEvent, reportedAt: { gte: startYesterday, lt: startToday } },
        _sum: { lostTrips: true },
      }),
      this.prisma.failureEvent.aggregate({
        where: { ...fleetEvent, reportedAt: { gte: d7 } },
        _sum: { lostTrips: true },
      }),
      this.prisma.failureEvent.aggregate({
        where: { ...fleetEvent, reportedAt: { gte: d30 } },
        _sum: { lostTrips: true },
      }),
      // A última ocorrência do CCO recebida: janela depois dela não tem dado, e isso não é zero viagem perdida.
      this.prisma.failureEvent.findFirst({
        where: { ...fleetEvent, reportedAt: { lte: now }, OR: [{ ccoGroup: { not: null } }, { lostTrips: { gt: 0 } }] },
        orderBy: { reportedAt: 'desc' },
        select: { reportedAt: true },
      }),
      this.prisma.vehicleComponent.findMany({
        where: { removedAt: null, vehicle: { isActive: true } },
        select: {
          installedAtKm: true,
          expectedLifeKm: true,
          vehicle: { select: { currentKm: true } },
        },
      }),
      this.prisma.maintenanceRecord.findMany({
        where: { openedAt: { gte: d30 } },
        select: { foundCode: true, foundText: true },
      }),
      // As peças em reais saem da base do cartão Custo de manutenção, nos mesmos 30 dias do "MKBF 30 dias".
      this.partsCostLast30(now),
      this.prisma.lineTripDay.aggregate({
        where: { date: { gte: d30 } },
        _sum: { planned: true, monitored: true, lost: true },
      }),
    ]);
    const foundTop = new Map<string, { code: string; label: string; count: number }>();
    for (const r of recs30) {
      if (!r.foundCode) continue;
      const cur = foundTop.get(r.foundCode) ?? {
        code: r.foundCode,
        label: r.foundText ?? r.foundCode,
        count: 0,
      };
      cur.count += 1;
      foundTop.set(r.foundCode, cur);
    }
    const maintenanceRecords = recs30.length
      ? {
          last30: recs30.length,
          partsCostLast30: partsCost.total,
          ...(partsCost.through ? { partsThrough: partsCost.through } : {}),
          topFound: [...foundTop.values()].sort((a, b) => b.count - a.count).slice(0, 5),
        }
      : null;
    const trips =
      (tripAgg._sum.planned ?? 0) > 0
        ? {
            planned30: tripAgg._sum.planned ?? 0,
            monitored30: tripAgg._sum.monitored ?? 0,
            lost30: tripAgg._sum.lost ?? 0,
          }
        : null;
    // Último dia com ocorrência do CCO; `ccoLate`: parou antes de ontem.
    const ccoThrough = lastCco ? isoDay(lastCco.reportedAt) : '';
    const ccoLate = ccoThrough !== '' && ccoThrough < yesterdayIso;
    const componentsOverLife = components.filter(
      (c) => c.vehicle.currentKm - c.installedAtKm >= c.expectedLifeKm,
    ).length;
    const kanbanBelow = kanban.filter((m) => Number(m.stockQty) <= (m.reorderPoint ?? 0)).length;
    const AUDIT_AREAS_N = 7;
    const latestAudit = new Map<string, Date>();
    for (const a of audits)
      if (!latestAudit.has(`${a.kind}:${a.area}`))
        latestAudit.set(`${a.kind}:${a.area}`, a.nextDueAt);
    const auditsOverdue =
      2 * AUDIT_AREAS_N - [...latestAudit.values()].filter((d) => d >= now).length;

    const available = byStatus
      .filter((s) => (AVAILABLE_STATUSES as readonly string[]).includes(s.status))
      .reduce((sum, s) => sum + s._count._all, 0);
    const top = new Map<string, { key: string; description: string; count: number }>();
    for (const e of recent) {
      const key =
        e.catalogItem?.code ??
        (e.failureModeCode && e.subsystemCode
          ? `${e.failureModeCode}-${e.subsystemCode}`
          : 'outros');
      const description =
        e.catalogItem?.description ??
        describeFailureCode(e.failureModeCode, e.subsystemCode) ??
        'Sem código';
      const cur = top.get(key) ?? { key, description, count: 0 };
      cur.count += 1;
      top.set(key, cur);
    }
    const repeatIds = repeats.filter((r) => r._count._all >= 2).map((r) => r.vehicleId);
    const repeatVehicles = repeatIds.length
      ? await this.prisma.vehicle.findMany({
          where: { id: { in: repeatIds } },
          select: { id: true, code: true },
        })
      : [];
    const codeById = new Map(repeatVehicles.map((v) => [v.id, v.code]));
    const checkedVehicles = new Set(checks.map((c) => c.vehicleId));
    const nokVehicles = new Set(checks.filter((c) => c.result === 'NOK').map((c) => c.vehicleId));

    return {
      date: startToday.toISOString(),
      mkbf: {
        last30: mkbf30.mkbf,
        previous30: mkbf60.mkbf,
        kmLast30: mkbf30.kmTraveled,
        returnsLast30: mkbf30.unscheduledReturns,
        ...(mkbf30.through ? { through: mkbf30.through } : {}),
      },
      availability: { now: fleet ? available / fleet : 0, last7: avail7, target: AVAILABILITY_RULES.targetRate },
      rework: {
        rateLast30: rework.rate,
        inspectionsLast30: rework.inspections,
        rejectionsLast30: rework.rejections,
      },
      // Viagens perdidas apuradas pelo CCO quando a base tem ocorrência do CCO (base real); senão, a
      // estimativa pelas janelas vencidas, com título próprio. Ocorrências paradas há mais de 30 dias
      // não viram estimativa: os três números ficam sem dado, com o último dia recebido.
      lostTrips:
        lastCco
          ? {
              // Janela inteira depois da última ocorrência recebida: sem dado (nulo), nunca zero.
              yesterday: ccoLate ? null : (lostY._sum.lostTrips ?? 0),
              last7: ccoLate && ccoThrough < isoDay(d7) ? null : (lost7._sum.lostTrips ?? 0),
              last30: ccoThrough < isoDay(d30) ? null : (lost30._sum.lostTrips ?? 0),
              note: 'viagens perdidas apuradas pelo CCO',
              ...(ccoLate ? { through: ccoThrough } : {}),
            }
          : {
              yesterday: missedY,
              last7: missed7,
              last30: missed30,
              note: 'janelas de reposição vencidas, como estimativa até a Operação apurar as viagens perdidas',
              estimated: true as const,
            },
      workOrders: {
        open: woOpen,
        overdue: woOverdue,
        openedYesterday: woOpenedY,
        releasedYesterday: woReleasedY,
        waitingPart: garage.part,
        inQueue: garage.queue,
      },
      events: { yesterday: evY, last7: ev7, avgPerDay7: Math.round((ev7 / 7) * 10) / 10, ...(fichasLate ? { fichasThrough: fichasLate } : {}) },
      dailyChecks: { fleet, checked: checkedVehicles.size, nok: nokVehicles.size },
      topFailures7d: [...top.values()].sort((a, b) => b.count - a.count).slice(0, 6),
      repeatVehicles30d: repeats
        .filter((r) => r._count._all >= 2)
        .map((r) => ({
          vehicleId: r.vehicleId,
          vehicleCode: codeById.get(r.vehicleId) ?? '—',
          count: r._count._all,
          lastAt: (r._max.reportedAt ?? now).toISOString(),
        })),
      staleOdometer: stale,
      auditsOverdue,
      kanbanBelow,
      componentsOverLife,
      maintenanceRecords,
      trips,
    };
  }

  /** O serviço do contêiner do Nest, ou nulo quando ele não está lá (`ModuleRef.get` lança erro, não devolve vazio). */
  private fromContainer<T>(token: Type<T>): T | null {
    try {
      return this.moduleRef?.get(token, { strict: false }) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Carros na Fila da garagem e em Bacalhau agora, lidos do fluxo da garagem (GarageFlowService):
   * o carro da fila travado por peça conta no Bacalhau, como no Dashboard e na Garagem.
   */
  private async garageStages(now: Date): Promise<{ queue: number; part: number }> {
    // Import tardio: o módulo do Dashboard importa este serviço (o custo usa o km do MKBF).
    const { GarageFlowService } = await import('../dashboard/garage-flow.service');
    const flow = await (this.fromContainer(GarageFlowService) ?? new GarageFlowService(this.prisma)).build(now);
    return { queue: flow.stages.queue.count, part: flow.stages.part.count };
  }

  /**
   * Custo de peças de hoje e dos 29 dias anteriores, pela base do cartão Custo de manutenção
   * (MaintenanceCostService: peça aplicada em ficha de carro da frota, no dia da aplicação).
   * `total` nulo: nenhuma peça recebida nesses dias; `through`: as peças pararam antes de hoje.
   */
  private async partsCostLast30(now: Date): Promise<{ total: number | null; through: string | null }> {
    const [{ MaintenanceCostService }, { brtDay, dayNum, dayOf }] = await Promise.all([
      import('../dashboard/maintenance-cost.service'),
      import('../dashboard/preventive-burndown'),
    ]);
    const to = brtDay(now);
    const from = dayOf(dayNum(to) - 29);
    const service = this.fromContainer(MaintenanceCostService);
    // Sem o módulo do Dashboard no contêiner (script, teste de módulo): sem custo, nunca erro na Daily.
    if (!service) return { total: null, through: null };
    const cost = await service.build({ from, to }, now);
    if (cost.dataThrough === null || cost.dataThrough < from) return { total: null, through: null };
    return { total: Math.round(cost.total), through: cost.used.to < to ? cost.used.to : null };
  }

  /**
   * Seção 8.2 do padrão de codificação: o código decidido no registro se
   * sustenta frente ao que a manutenção constata? Compara, por evento com
   * código e constatação (sub-OS ou socorro), o Sistema (3 dígitos) e o
   * Subsistema completo.
   */
  private async codeAlignment(from: Date, to: Date): Promise<CodeAlignment> {
    const events = await this.prisma.failureEvent.findMany({
      where: { reportedAt: { gte: from, lte: to }, subsystemCode: { not: null } },
      select: {
        subsystemCode: true,
        fieldService: { select: { confirmedSubsystemCode: true } },
        workOrder: {
          select: {
            tasks: {
              where: { confirmedSubsystemCode: { not: null } },
              select: { confirmedSubsystemCode: true },
              take: 1,
            },
          },
        },
      },
    });
    let compared = 0;
    let systemMatch = 0;
    let fullMatch = 0;
    for (const e of events) {
      const confirmed =
        e.workOrder?.tasks[0]?.confirmedSubsystemCode ??
        e.fieldService?.confirmedSubsystemCode ??
        null;
      if (!confirmed || !e.subsystemCode) continue;
      compared += 1;
      if (confirmed.slice(0, 3) === e.subsystemCode.slice(0, 3)) systemMatch += 1;
      if (confirmed === e.subsystemCode) fullMatch += 1;
    }
    return {
      compared,
      systemMatch,
      fullMatch,
      systemRate: compared ? systemMatch / compared : null,
      fullRate: compared ? fullMatch / compared : null,
    };
  }

  /**
   * Aderência à preventiva e adoção do processo (ARBITRADO — ver shared).
   * Preventiva: das paradas com data planejada no período, quantas entraram
   * na garagem até a data (ou antes do km da janela + tolerância). Adoção: das
   * OS liberadas, quantas tiveram toda sub-OS inspecionada e a limpeza feita.
   */
  private async adherence(from: Date, to: Date): Promise<ProcessAdherence> {
    // Paradas pelo dia de São Paulo: o banco busca o superconjunto dos dias e `inDays` corta as bordas.
    const fromDay = scheduleDay(from);
    const toDay = scheduleDay(to);
    const [allSchedules, released] = await Promise.all([
      this.prisma.scheduledMaintenance.findMany({
        where: { plannedDate: daySpan(fromDay, toDay), status: { not: ScheduleStatus.CANCELLED } },
        select: {
          id: true,
          plannedDate: true,
          status: true,
          workOrder: { select: { openedAt: true, type: true, originWorkOrderId: true } },
        },
      }),
      // A preventiva encaixada é OS ligada: suas tarefas contam junto com as da OS de origem.
      this.prisma.workOrder.findMany({
        where: { status: WorkOrderStatus.RELEASED, releasedAt: { gte: from, lte: to }, ...NOT_CLEANING, ...ROOT_WORK_ORDER },
        select: {
          cleaning: { select: { status: true } },
          tasks: { where: { status: { not: TaskStatus.CANCELLED } }, select: { status: true } },
          linked: {
            where: { type: WorkOrderType.PREVENTIVE },
            select: { tasks: { where: { status: { not: TaskStatus.CANCELLED } }, select: { status: true } } },
          },
        },
      }),
    ]);
    const schedules = allSchedules.filter((s) => s.plannedDate && inDays(s.plannedDate, fromDay, toDay));

    // A preventiva incluída numa OS de evento ("Encaixar preventiva") começa quando entrou nela, não na abertura da OS.
    const joinedIds = schedules
      .filter((s) => s.workOrder && (s.workOrder.type !== WorkOrderType.PREVENTIVE || s.workOrder.originWorkOrderId))
      .map((s) => s.id);
    const joinedAt = new Map(
      joinedIds.length
        ? (
            await this.prisma.auditLog.findMany({
              where: { action: 'schedule.seize', entity: 'ScheduledMaintenance', entityId: { in: joinedIds } },
              select: { entityId: true, createdAt: true },
            })
          ).map((a) => [a.entityId, a.createdAt] as const)
        : [],
    );
    const onTime = schedules.filter((s) => {
      const started = joinedAt.get(s.id) ?? s.workOrder?.openedAt;
      if (!started || !s.plannedDate) return false;
      // Tolerância de um dia sobre a data planejada; a parada só com data vai até o fim do dia em São Paulo.
      const deadline = isDateOnly(s.plannedDate) ? spDayStart(addDaysIso(scheduleDay(s.plannedDate), 1)).getTime() : s.plannedDate.getTime() + 24 * 60 * 60_000;
      return started.getTime() <= deadline;
    }).length;

    const complete = released.filter((wo) => {
      const tasks = [...wo.tasks, ...wo.linked.flatMap((l) => l.tasks)];
      return (
        tasks.length > 0 &&
        tasks.every((t) => t.status === TaskStatus.APPROVED) &&
        wo.cleaning?.status === CleaningStatus.DONE
      );
    }).length;

    return {
      preventive: {
        due: schedules.length,
        onTime,
        rate: schedules.length ? onTime / schedules.length : null,
      },
      adoption: {
        released: released.length,
        complete,
        rate: released.length ? complete / released.length : null,
      },
    };
  }

  /**
   * Disponibilidade operacional do período: horas disponíveis ÷ horas exigidas (24 h menos os
   * descontos de AVAILABILITY_RULES), na frota em operação. A conta mora no AvailabilityService.
   */
  async availability(from: Date, to: Date, scope?: VehicleScope): Promise<number | null> {
    return (await this.fleetAvailability.summary(isoDay(from), isoDay(to), scope)).operational;
  }

  /** A disponibilidade dos últimos `n` dias com dado: a operação chega com alguns dias de atraso. */
  private async availabilityLastDays(n: number): Promise<number | null> {
    const last = (await this.fleetAvailability.bounds()).last;
    if (!last) return null;
    const from = new Date(`${last}T12:00:00`);
    from.setDate(from.getDate() - (n - 1));
    return (await this.fleetAvailability.summary(isoDay(from), last)).operational;
  }

  // --- Snapshots mensais (E8) ------------------------------------------------

  /** Calcula e grava (upsert) todos os indicadores de um mês. Idempotente. */
  async snapshotMonth(monthStart: Date): Promise<void> {
    const start = new Date(monthStart.getFullYear(), monthStart.getMonth(), 1);
    const monthEnd = new Date(
      monthStart.getFullYear(),
      monthStart.getMonth() + 1,
      0,
      23,
      59,
      59,
      999,
    );
    const end = monthEnd < new Date() ? monthEnd : new Date();

    const [r1, availability] = await Promise.all([
      this.r1({ from: start, to: end }),
      this.availability(start, end),
    ]);

    const rows: { metric: MetricKey; value: number | null; detail?: object }[] = [
      {
        metric: MetricKey.MKBF,
        value: r1.mkbf.mkbf,
        detail: { kmTraveled: r1.mkbf.kmTraveled, unscheduledReturns: r1.mkbf.unscheduledReturns },
      },
      { metric: MetricKey.FLEET_AVAILABILITY, value: availability },
      {
        metric: MetricKey.DOWNTIME_BY_CAUSE,
        value: r1.totalDowntimeMinutes,
        detail: { byCause: r1.downtimeByCause },
      },
      {
        metric: MetricKey.FIELD_RESOLUTION,
        value: r1.fieldResolution.rate,
        detail: r1.fieldResolution,
      },
      {
        metric: MetricKey.INTERNAL_REWORK,
        value: r1.internalRework.rate,
        detail: r1.internalRework,
      },
      { metric: MetricKey.TRIAGE_SLA, value: r1.triageSla.medianSeconds, detail: r1.triageSla },
      {
        metric: MetricKey.PREVENTIVE_ADHERENCE,
        value: r1.adherence.preventive.rate,
        detail: r1.adherence.preventive,
      },
      {
        metric: MetricKey.ADOPTION,
        value: r1.adherence.adoption.rate,
        detail: r1.adherence.adoption,
      },
    ];

    for (const row of rows) {
      if (row.value === null) continue;
      await this.prisma.metricSnapshot.upsert({
        where: {
          metric_scope_periodStart_periodEnd: {
            metric: row.metric,
            scope: 'FLEET',
            periodStart: start,
            periodEnd: monthEnd,
          },
        },
        update: {
          value: row.value,
          detail: row.detail as Prisma.InputJsonValue | undefined,
          computedAt: new Date(),
        },
        create: {
          metric: row.metric,
          scope: 'FLEET',
          periodStart: start,
          periodEnd: monthEnd,
          value: row.value,
          detail: row.detail as Prisma.InputJsonValue | undefined,
        },
      });
    }
  }

  /** Série mensal dos snapshots; meses sem snapshot são calculados na hora e gravados. */
  async history(query: MetricsHistoryQuery): Promise<MetricHistoryPoint[]> {
    const now = new Date();
    const months: Date[] = [];
    for (let i = query.months - 1; i >= 0; i -= 1)
      months.push(new Date(now.getFullYear(), now.getMonth() - i, 1));

    const stored = await this.prisma.metricSnapshot.findMany({
      where: { scope: 'FLEET', periodStart: { gte: months[0] } },
      select: { metric: true, periodStart: true, value: true },
    });
    const have = new Set(stored.map((s) => s.periodStart.toISOString().slice(0, 7)));

    for (const m of months) {
      // Mês corrente sempre recalculado; passados só se faltarem.
      const key = m.toISOString().slice(0, 7);
      if (!have.has(key) || m.getMonth() === now.getMonth()) await this.snapshotMonth(m);
    }

    const rows = await this.prisma.metricSnapshot.findMany({
      where: { scope: 'FLEET', periodStart: { gte: months[0] } },
      select: { metric: true, periodStart: true, value: true },
    });

    return months.map((m) => {
      const key = m.toISOString().slice(0, 7);
      const values: Partial<Record<MetricKey, number | null>> = {};
      for (const r of rows) {
        if (r.periodStart.toISOString().slice(0, 7) === key)
          values[r.metric as MetricKey] = Number(r.value);
      }
      return { month: m.toISOString(), values };
    });
  }

  /**
   * MKBF = km rodados ÷ retornos não programados.
   *
   * O numerador vem dos deltas de odômetro já validados — leitura recusada não
   * entra, senão um erro de digitação inflaria o indicador. O denominador conta
   * os eventos que de fato tiraram o carro da rua: o que foi deferido ou
   * cancelado na triagem tem isUnscheduledReturn falso e não conta.
   */
  /**
   * MKBF da frota ou, com escopo, de um carro só ou de um grupo de carros (km do grupo ÷ quebras
   * do grupo: a mesma conta, somada só nos carros dele).
   *
   * Km e quebras saem do mesmo universo (BREAKDOWN_WHERE): só carro da frota em operação, e a
   * ficha ou o evento cancelado não conta. O período é o pedido, sem corte: quem mostra o número
   * de um período que pode ter remessa pela metade usa `mkbfUntilData`.
   */
  async mkbf(from: Date, to: Date, scope?: VehicleScope): Promise<MkbfResult> {
    const readings = await this.prisma.odometerReading.aggregate({
      where: {
        readAt: { gte: from, lte: to },
        status: { not: OdometerStatus.REJECTED },
        deltaKm: { gt: 0 },
        // Guincho e carro de treinamento rodam, mas não são frota em operação.
        vehicle: { application: 'FROTA' },
        ...byVehicle(scope),
      },
      _sum: { deltaKm: true },
    });

    const unscheduledReturns = await this.prisma.failureEvent.count({
      where: {
        ...BREAKDOWN_WHERE,
        reportedAt: { gte: from, lte: to },
        ...byVehicle(scope),
      },
    });

    const kmTraveled = readings._sum.deltaKm ?? 0;

    return {
      kmTraveled,
      unscheduledReturns,
      // Sem retorno no período a divisão não tem significado — devolver zero ou
      // um número enorme daria a impressão errada de desempenho.
      mkbf: unscheduledReturns > 0 ? Math.round(kmTraveled / unscheduledReturns) : null,
      periodStart: from.toISOString(),
      periodEnd: to.toISOString(),
    };
  }

  /**
   * O MKBF de um período pela regra dos cartões: termina no último dia com as duas fontes (km e
   * fichas de quebra), quando as remessas pararam antes do fim pedido. Dia sem as duas não entra
   * nem no km nem nas quebras. É a conta única do cartão MKBF, do "MKBF do mês" e do quadro do
   * mês: os três chamam esta função (ou `mkbfThrough` + `mkbf`, que é o que ela faz).
   */
  async mkbfUntilData(from: Date, to: Date, scope?: VehicleScope): Promise<MkbfResult> {
    const through = await mkbfThrough(this.prisma, isoDay(new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1)));
    const end = mkbfEnd(to, through.day);
    // O km de todo o período pedido vai à parte (o cartão Km não depende das fichas).
    const received = async () =>
      (
        await this.prisma.odometerReading.aggregate({
          where: { readAt: { gte: from, lte: to }, status: { not: OdometerStatus.REJECTED }, deltaKm: { gt: 0 }, vehicle: FLEET_UNIVERSE, ...byVehicle(scope) },
          _sum: { deltaKm: true },
        })
      )._sum.deltaKm ?? 0;
    // O período inteiro vem depois do corte: nenhum dia dele tem as duas fontes. Não há conta a
    // fazer, e "0 quebras" seria falso (é ficha que ainda não chegou): quem mostra olha `beforePeriod`.
    if (through.day && through.by && through.day < isoDay(from)) {
      return {
        kmTraveled: 0,
        unscheduledReturns: 0,
        mkbf: null,
        periodStart: from.toISOString(),
        periodEnd: to.toISOString(),
        kmReceived: await received(),
        through: { day: through.day, by: through.by, beforePeriod: true },
      };
    }
    const r = await this.mkbf(from, end, scope);
    if (end >= to || !through.day || !through.by) return { ...r, kmReceived: r.kmTraveled };
    return { ...r, kmReceived: await received(), through: { day: through.day, by: through.by } };
  }

  /** RF-39 — decomposição do relógio: onde o carro parado realmente ficou. */
  private async downtimeByCause(
    from: Date,
    to: Date,
  ): Promise<{ byCause: DowntimeByCause[]; total: number }> {
    // A OS aberta à mão não tem relógio; segmento dela de antes da regra fica de fora.
    const segments = await this.prisma.downtimeSegment.findMany({
      where: { startedAt: { gte: from, lte: to }, workOrder: STOPS_VEHICLE },
      select: { cause: true, minutes: true, startedAt: true, endedAt: true },
    });

    const now = new Date();
    const byCause = new Map<string, number>();

    for (const s of segments) {
      const minutes = s.endedAt
        ? (s.minutes ?? 0)
        : Math.max(0, Math.round((now.getTime() - s.startedAt.getTime()) / 60_000));
      byCause.set(s.cause, (byCause.get(s.cause) ?? 0) + minutes);
    }

    const total = [...byCause.values()].reduce((a, b) => a + b, 0);

    return {
      total,
      byCause: [...byCause.entries()]
        .map(([cause, minutes]) => ({
          cause: cause as DowntimeByCause['cause'],
          minutes,
          share: total ? minutes / total : 0,
        }))
        .sort((a, b) => b.minutes - a.minutes),
    };
  }

  /**
   * SLA de triagem. O PRD registra os valores-alvo como questão aberta
   * (seção 12), então aqui só se mede — mediana e p90, que descrevem melhor
   * uma distribuição com cauda longa do que a média.
   */
  async triageSla(from: Date, to: Date, scope?: VehicleScope) {
    const rows = await this.prisma.triage.findMany({
      where: { decidedAt: { gte: from, lte: to }, ...byEventVehicle(scope) },
      select: { slaSeconds: true },
      orderBy: { slaSeconds: 'asc' },
    });

    const values = rows.map((r) => r.slaSeconds);
    return {
      count: values.length,
      medianSeconds: percentile(values, 0.5),
      p90Seconds: percentile(values, 0.9),
    };
  }

  async fieldResolution(from: Date, to: Date, scope?: VehicleScope) {
    const rows = await this.prisma.fieldService.findMany({
      where: {
        dispatchedAt: { gte: from, lte: to },
        outcome: { not: null },
        ...byEventVehicle(scope),
      },
      select: { outcome: true },
    });

    const total = rows.length;
    const resolvedInField = rows.filter((r) => r.outcome === FieldOutcome.RESOLVED_IN_FIELD).length;

    return { total, resolvedInField, rate: total ? resolvedInField / total : null };
  }

  /** Retrabalho interno: reprovações de inspeção sobre o total inspecionado. */
  async internalRework(from: Date, to: Date, scope?: VehicleScope) {
    const rows = await this.prisma.inspection.findMany({
      where: {
        inspectedAt: { gte: from, lte: to },
        ...byTaskVehicle(scope),
      },
      select: { result: true },
    });

    const inspections = rows.length;
    const rejections = rows.filter((r) => r.result === InspectionResult.REJECTED).length;

    return { inspections, rejections, rate: inspections ? rejections / inspections : null };
  }

  /**
   * OS liberadas no período. A contagem é carga da oficina e inclui a OS aberta
   * à mão; o tempo parado médio só vale para as que pararam o carro (stopped).
   */
  async releasedWorkOrders(from: Date, to: Date, scope?: VehicleScope) {
    const rows = await this.prisma.workOrder.findMany({
      where: {
        status: WorkOrderStatus.RELEASED,
        releasedAt: { gte: from, lte: to },
        ...NOT_CLEANING,
        ...ROOT_WORK_ORDER,
        ...byVehicle(scope),
      },
      select: { downtimeMinutes: true, signalledAt: true, eventId: true },
    });

    const minutes = rows.filter((r) => !isManualWorkOrder(r)).map((r) => r.downtimeMinutes ?? 0);
    return {
      count: rows.length,
      stopped: minutes.length,
      averageMinutes: minutes.length
        ? Math.round(minutes.reduce((a, b) => a + b, 0) / minutes.length)
        : null,
    };
  }
}

/** Sem período informado, o mês corrente — a cadência do indicador é mensal. */
function resolvePeriod(query: MetricsQuery): { from: Date; to: Date } {
  const now = new Date();
  return {
    from: query.from ?? new Date(now.getFullYear(), now.getMonth(), 1),
    to: query.to ?? now,
  };
}

function percentile(sortedValues: number[], p: number): number | null {
  if (sortedValues.length === 0) return null;
  const index = Math.min(sortedValues.length - 1, Math.floor(p * sortedValues.length));
  return sortedValues[index] ?? null;
}
