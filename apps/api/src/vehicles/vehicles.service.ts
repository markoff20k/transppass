import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { OdometerStatus, Prisma, ScheduleStatus, VehicleStatus as PrismaVehicleStatus, WorkOrderStatus, WorkOrderType } from '@prisma/client';
import { packagesFor } from '../scheduling/plan-packages';
import { planOnlySituation } from '../scheduling/preventive-situation';
import { PreventiveSituationService } from '../scheduling/preventive-situation.service';
import { realEventLabel } from '../events/events.service';
import {
  AVAILABLE_STATUSES,
  paginate,
  VehicleStatus,
  type CreateVehicleInput,
  type FleetPanelRow,
  type FleetPanelSummary,
  type Paginated,
  type UpdateVehicleInput,
  type Vehicle,
  type ChassisModelRow,
  type VehicleClass,
  type VehicleOverview,
  type PreventiveCarSituation,
  type MaintenanceRecordRow,
  type VehicleRecordsQuery,
  type VehicleQuery,
  COMPONENT_KINDS,
  COMPONENT_NEAR_LIFE_PCT,
  describeFailureCode,
  isBacalhau,
  READY_TO_RELEASE_VEHICLE_STATUSES,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { AvailabilityService } from '../metrics/availability.service';
import { reasonOf } from '../common/work-order-reason';
import { carSearchWhere } from '../common/car-ref';
import { HOLDING_FIRST, ROOT_WORK_ORDER } from '../common/manual-work-order';
import { STAGE_SELECT, stageOf } from '../common/work-order-stage';
import { fleetGroupOf, fleetGroupWhere } from '../dashboard/fleet-group';
import { BREAKDOWN_WHERE } from '../dashboard/km-through';

const DAY_MS = 86_400_000;

/** O que o raio-x do carro lê da ficha (ver `VehiclesService.scanOverview`). */
export type VehicleScanOverview = Pick<VehicleOverview, 'openWorkOrder' | 'awaitingEntryWorkOrders' | 'components' | 'nextPackage' | 'projectedKm' | 'daysSinceLastReading'>;

/** RF-35 (cadastro da frota) e RF-37 (painel com estados ao vivo e KPIs). */
@Injectable()
export class VehiclesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly fleetAvailability: AvailabilityService,
    private readonly situations: PreventiveSituationService,
  ) {}

  async create(input: CreateVehicleInput, actorId: string): Promise<Vehicle> {
    const clash = await this.prisma.vehicle.findFirst({
      where: { OR: [{ code: input.code }, { plate: input.plate }] },
      select: { code: true, plate: true },
    });

    if (clash) {
      throw new ConflictException(
        clash.code === input.code
          ? `Já existe carro com o prefixo ${input.code}`
          : `Já existe carro com a placa ${input.plate}`,
      );
    }

    const vehicle = await this.prisma.vehicle.create({ data: input });
    await this.audit.write({
      actorId,
      action: 'vehicle.create',
      entity: 'Vehicle',
      entityId: vehicle.id,
      after: input,
    });

    return toVehicle(vehicle);
  }

  async update(id: string, input: UpdateVehicleInput, actorId: string): Promise<Vehicle> {
    const before = await this.prisma.vehicle.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('Carro não encontrado');

    const after = await this.prisma.vehicle.update({ where: { id }, data: input });

    // Offset de hodômetro reescreve a base de cálculo de todo km futuro:
    // a mudança precisa ficar rastreável no PRD (seção 8, auditoria).
    await this.audit.write({
      actorId,
      action: 'vehicle.update',
      entity: 'Vehicle',
      entityId: id,
      before: { odometerOffset: before.odometerOffset, kmSource: before.kmSource, isActive: before.isActive },
      after: input,
    });

    return toVehicle(after);
  }

  async findOne(id: string): Promise<Vehicle> {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id } });
    if (!vehicle) throw new NotFoundException('Carro não encontrado');
    return toVehicle(vehicle);
  }

  async list(query: VehicleQuery): Promise<Paginated<Vehicle>> {
    const where = buildWhere(query);

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.vehicle.findMany({
        where,
        orderBy: { code: 'asc' },
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
      }),
      this.prisma.vehicle.count({ where }),
    ]);

    const ready = await this.readyToRelease(rows);
    return paginate(
      rows.map((v) => ({ ...toVehicle(v), readyToRelease: ready.has(v.id) })),
      total,
      { page: query.page, perPage: query.perPage },
    );
  }

  /**
   * Os carros cuja OS que os segura já está pronta para liberar (serviços aprovados e carro limpo):
   * o selo diz "Pronto para liberar" em vez de "Em inspeção". Só lê a OS dos carros em inspeção ou
   * em limpeza; o status do carro e as contas que dependem dele não mudam.
   */
  private async readyToRelease(vehicles: { id: string; status: PrismaVehicleStatus }[]): Promise<Set<string>> {
    const ids = vehicles.filter((v) => READY_TO_RELEASE_VEHICLE_STATUSES.includes(v.status)).map((v) => v.id);
    if (!ids.length) return new Set();
    const orders = await this.prisma.workOrder.findMany({
      where: { vehicleId: { in: ids }, status: { notIn: NOT_HOLDING }, ...ROOT_WORK_ORDER },
      orderBy: HOLDING_FIRST,
      select: {
        vehicleId: true,
        ...STAGE_SELECT,
        // Preventiva encaixada: as tarefas dela contam na etapa, como na página do carro.
        linked: { where: { type: WorkOrderType.PREVENTIVE, status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } }, select: { tasks: STAGE_SELECT.tasks } },
      },
    });
    const seen = new Set<string>();
    const ready = new Set<string>();
    // A primeira OS de cada carro é a que o segura (HOLDING_FIRST), como na página do carro.
    for (const wo of orders) {
      if (seen.has(wo.vehicleId)) continue;
      seen.add(wo.vehicleId);
      const stage = stageOf({ ...wo, tasks: [...wo.tasks, ...wo.linked.flatMap((l) => l.tasks)] });
      if (stage.key === 'READY_TO_RELEASE') ready.add(wo.vehicleId);
    }
    return ready;
  }

  /**
   * Painel da frota (RF-37): estado ao vivo de cada carro somado à saúde da
   * projeção de km, para que a degradação apareça no mesmo lugar em que o PCM
   * já olha — e não num relatório separado que ninguém abre.
   */
  async fleetPanel(
    query: VehicleQuery,
    now: Date = new Date(),
  ): Promise<{ summary: FleetPanelSummary; rows: FleetPanelRow[] }> {
    const where = buildWhere(query);

    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const [vehicles, packages, situations, checksToday, openWos] = await Promise.all([
      this.prisma.vehicle.findMany({ where, orderBy: { code: 'asc' }, include: { kmProjection: true } }),
      this.activePackages(now),
      // A preventiva de cada carro pela conta do cartão: uma conta para a frota, sem consulta por carro.
      this.situations.fleet(now),
      this.prisma.dailyCheck.findMany({ where: { checkedAt: { gte: startToday } }, orderBy: { checkedAt: 'desc' }, select: { vehicleId: true, operator: { select: { name: true } } } }),
      // Só a OS que segura o carro: a que aguarda entrada não tira o motorista do cartão.
      // Com a aberta à mão junto da de evento ou preventiva, o cartão mostra a que para o carro.
      // OS ligada (limpeza ou preventiva encaixada) fica fora: o cartão mostra a de origem.
      this.prisma.workOrder.findMany({ where: { status: { notIn: NOT_HOLDING }, ...ROOT_WORK_ORDER }, orderBy: HOLDING_FIRST, select: { vehicleId: true, code: true } }),
    ]);
    const driverByVehicle = new Map<string, string>();
    for (const c of checksToday) if (!driverByVehicle.has(c.vehicleId) && c.operator) driverByVehicle.set(c.vehicleId, c.operator.name);
    const woByVehicle = new Map<string, string>();
    for (const w of openWos) if (!woByVehicle.has(w.vehicleId)) woByVehicle.set(w.vehicleId, w.code);
    const ready = await this.readyToRelease(vehicles);

    const rows: FleetPanelRow[] = vehicles.map((v) => {
      const lastReadingAt = v.kmProjection?.lastReadingAt ?? v.lastReadingAt;
      const next = nextPackageFor(packages, v, situations.get(v.id) ?? null);
      return {
        ...toVehicle(v),
        projectedKm: v.kmProjection?.projectedKm ?? null,
        avgDailyKm: v.kmProjection ? Number(v.kmProjection.avgDailyKm) : null,
        isKmDegraded: v.kmProjection?.isDegraded ?? false,
        daysSinceLastReading: lastReadingAt
          ? Math.floor((now.getTime() - lastReadingAt.getTime()) / DAY_MS)
          : null,
        nextPackageName: next?.name ?? null,
        kmToNextPackage: next?.kmToWindow ?? null,
        nextPackageProgress: next?.progress ?? null,
        preventive: next?.situation ?? null,
        driverName: driverByVehicle.get(v.id) ?? null,
        openWorkOrderCode: woByVehicle.get(v.id) ?? null,
        readyToRelease: ready.has(v.id),
      };
    });

    const byStatus = Object.fromEntries(
      Object.values(VehicleStatus).map((s) => [s, 0]),
    ) as Record<VehicleStatus, number>;

    for (const row of rows) byStatus[row.status] += 1;

    const byClass: Partial<Record<VehicleClass, number>> = {};
    for (const row of rows) {
      if (row.vehicleClass) byClass[row.vehicleClass] = (byClass[row.vehicleClass] ?? 0) + 1;
    }

    const available = rows.filter((r) => AVAILABLE_STATUSES.includes(r.status)).length;

    return {
      summary: {
        total: rows.length,
        available,
        availabilityRate: rows.length ? available / rows.length : 0,
        byStatus,
        degradedKmCount: rows.filter((r) => r.isKmDegraded).length,
        byClass,
      },
      rows,
    };
  }

  /** Tabela de modelos de chassi da Transppass, para o cadastro resolver fabricante, modelo, classe e tecnologia pelo código. */
  async listChassisModels(): Promise<ChassisModelRow[]> {
    const rows = await this.prisma.chassisModel.findMany({ orderBy: { code: 'asc' } });
    return rows.map((c) => ({ code: c.code, description: c.description, manufacturer: c.manufacturer, model: c.model, vehicleClass: c.vehicleClass as VehicleClass, rawClass: c.rawClass, hasAc: c.hasAc, isElectric: c.isElectric }));
  }

  private activePackages(now: Date) {
    return this.prisma.maintenancePackage.findMany({
      where: { plan: { isActive: true, effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] } },
      include: { plan: true },
      orderBy: { intervalKm: 'asc' },
    });
  }

  /** A página do carro: estado, próxima preventiva, vida dos componentes, km e histórico dos últimos 30 dias. */
  /** Todas as fichas de manutenção do carro no período (dias civis, inclusive), da mais recente para a mais antiga. */
  async records(id: string, q: VehicleRecordsQuery): Promise<MaintenanceRecordRow[]> {
    const rows = await this.prisma.maintenanceRecord.findMany({
      where: { vehicleId: id, openedAt: { gte: new Date(`${q.from}T00:00:00`), lte: new Date(`${q.to}T23:59:59.999`) } },
      orderBy: { openedAt: 'desc' },
      include: { items: true, materials: true },
    });
    return rows.map(toRecordRow);
  }

  /**
   * Km do carro no período (dias civis, inclusive): uma barra por dia até ~3 meses; acima disso, por
   * mês (centenas de barras diárias viram borrão). Dia sem leitura fica 0 (barra vazia), nunca some.
   */
  async kmByPeriod(id: string, q: VehicleRecordsQuery): Promise<{ bucket: 'day' | 'month'; points: { date: string; km: number }[]; total: number }> {
    const readings = await this.prisma.odometerReading.findMany({
      where: { vehicleId: id, readAt: { gte: new Date(`${q.from}T00:00:00`), lte: new Date(`${q.to}T23:59:59.999`) }, status: { not: OdometerStatus.REJECTED } },
      select: { readAt: true, deltaKm: true },
    });
    const first = new Date(`${q.from}T12:00:00`);
    const last = new Date(`${q.to}T12:00:00`);
    const days = Math.round((last.getTime() - first.getTime()) / DAY_MS) + 1;
    const bucket: 'day' | 'month' = days > 92 ? 'month' : 'day';
    const keyOf = (iso: string) => (bucket === 'day' ? iso : `${iso.slice(0, 7)}-01`);
    const points = new Map<string, number>();
    for (let i = 0; i < days; i += 1) points.set(keyOf(localDate(new Date(first.getTime() + i * DAY_MS))), 0);
    let total = 0;
    for (const r of readings) {
      if (!r.deltaKm || r.deltaKm <= 0) continue;
      const key = keyOf(localDate(r.readAt));
      if (!points.has(key)) continue;
      points.set(key, (points.get(key) ?? 0) + r.deltaKm);
      total += r.deltaKm;
    }
    return { bucket, points: [...points.entries()].map(([date, km]) => ({ date, km })), total };
  }

  /** Todas as ocorrências do carro no período (dias civis, inclusive), da mais recente para a mais antiga. */
  async eventsByPeriod(id: string, q: VehicleRecordsQuery): Promise<VehicleOverview['recentEvents']> {
    const rows = await this.prisma.failureEvent.findMany({
      where: { vehicleId: id, reportedAt: { gte: new Date(`${q.from}T00:00:00`), lte: new Date(`${q.to}T23:59:59.999`) } },
      orderBy: { reportedAt: 'desc' },
      include: { catalogItem: { select: { description: true } } },
    });
    return rows.map(toEventRow);
  }

  overview(id: string, now: Date = new Date()): Promise<VehicleOverview> {
    return this.buildOverview(id, now, false);
  }

  /**
   * Só o que o raio-x do carro lê da ficha: a OS que segura o carro, as que aguardam atuação, os
   * componentes, a preventiva e o km. A conta é a de `overview` (o mesmo código); ficam de fora as
   * leituras que o raio-x não usa (fichas com itens e peças, eventos e OS recentes, linhas, checklist
   * e a disponibilidade de 30 dias), que eram a parte lenta da consulta de um carro.
   */
  async scanOverview(id: string, now: Date = new Date()): Promise<VehicleScanOverview> {
    const o = await this.buildOverview(id, now, true);
    return { openWorkOrder: o.openWorkOrder, awaitingEntryWorkOrders: o.awaitingEntryWorkOrders, components: o.components, nextPackage: o.nextPackage, projectedKm: o.projectedKm, daysSinceLastReading: o.daysSinceLastReading };
  }

  /** `lean`: só as leituras de `scanOverview`; os outros campos saem vazios e não deixam esta classe. */
  private async buildOverview(id: string, now: Date, lean: boolean): Promise<VehicleOverview> {
    const v = await this.prisma.vehicle.findUnique({ where: { id }, include: { kmProjection: true, garage: { select: { name: true } } } });
    if (!v) throw new NotFoundException('Carro não encontrado');
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    // "30 dias" = hoje e os 29 dias civis antes, como o seletor "Últimos 30 dias" dos cartões da página
    // (agora menos 30×24 h pegava um pedaço do 31º dia e o total não batia com o gráfico).
    const d30 = new Date(startToday.getTime() - 29 * DAY_MS);
    const [packages, situations, readings, events30, recentEvents, workOrders, openWo, awaitingWos, components, lastCheck, openSchedule, records, records30, lineDays] = await Promise.all([
      this.activePackages(now),
      // Só este carro: abrir a ficha não espera a carga da frota inteira (a conta é a mesma).
      this.situations.car(id, now),
      lean ? [] : this.prisma.odometerReading.findMany({ where: { vehicleId: id, readAt: { gte: d30 }, status: { not: OdometerStatus.REJECTED } }, select: { readAt: true, deltaKm: true } }),
      // As quebras do cartão Quebras: sem ficha cancelada, só carro da frota.
      lean ? 0 : this.prisma.failureEvent.count({ where: { ...BREAKDOWN_WHERE, vehicleId: id, reportedAt: { gte: d30 } } }),
      lean ? [] : this.prisma.failureEvent.findMany({ where: { vehicleId: id }, orderBy: { reportedAt: 'desc' }, take: 8, include: { catalogItem: { select: { description: true } } } }),
      // Sem as OS ligadas (limpeza, preventiva encaixada): a lista e a conta de 30 dias ficam como antes.
      lean ? [] : this.prisma.workOrder.findMany({ where: { vehicleId: id, ...ROOT_WORK_ORDER }, orderBy: { openedAt: 'desc' }, take: 40, select: { id: true, code: true, type: true, status: true, openedAt: true, releasedAt: true } }),
      // A OS que segura o carro e as que só aguardam a entrada dele, lidas à parte: a lista acima é cortada em 40.
      this.prisma.workOrder.findFirst({
        where: { vehicleId: id, status: { notIn: NOT_HOLDING }, ...ROOT_WORK_ORDER },
        orderBy: HOLDING_FIRST,
        select: {
          id: true,
          code: true,
          openedAt: true,
          ...STAGE_SELECT,
          // Preventiva encaixada: as tarefas dela contam na etapa e no Bacalhau, como antes.
          linked: { where: { type: WorkOrderType.PREVENTIVE, status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } }, select: { tasks: STAGE_SELECT.tasks } },
        },
      }),
      this.prisma.workOrder.findMany({
        where: { vehicleId: id, status: WorkOrderStatus.AWAITING_ENTRY, ...ROOT_WORK_ORDER },
        orderBy: { openedAt: 'asc' },
        select: {
          id: true, code: true, type: true, openedAt: true,
          tasks: { select: { code: true, description: true } },
          scheduledMaintenance: { select: { package: { select: { name: true } } } },
          event: { select: { reportedDescription: true, failureModeCode: true, subsystemCode: true, catalogItem: { select: { description: true } } } },
        },
      }),
      this.prisma.vehicleComponent.findMany({ where: { vehicleId: id, removedAt: null } }),
      lean ? null : this.prisma.dailyCheck.findFirst({ where: { vehicleId: id }, orderBy: { checkedAt: 'desc' }, include: { operator: { select: { name: true, registration: true } } } }),
      this.prisma.scheduledMaintenance.findFirst({ where: { vehicleId: id, status: { in: [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED, ScheduleStatus.IN_EXECUTION] } }, select: { targetKm: true, package: { select: { name: true, intervalKm: true } } } }),
      lean ? [] : this.prisma.maintenanceRecord.findMany({ where: { vehicleId: id }, orderBy: { openedAt: 'desc' }, take: 8, include: { items: true, materials: true } }),
      lean ? [] : this.prisma.maintenanceRecord.findMany({ where: { vehicleId: id, openedAt: { gte: d30 } }, select: { id: true, materials: { select: { totalCost: true } } } }),
      lean ? [] : this.prisma.vehicleLineDay.findMany({ where: { vehicleId: id, date: { gte: d30 } }, select: { line: true, date: true, kmInLine: true, kmIdle: true, trips: true } }),
    ]);
    // OS do carro com as tarefas da preventiva encaixada somadas.
    const holding = openWo ? { ...openWo, tasks: [...openWo.tasks, ...openWo.linked.flatMap((l) => l.tasks)] } : null;
    const holdingStage = holding ? stageOf(holding) : null;
    const linesMap = new Map<string, { line: string; days: Set<string>; kmInLine: number; kmIdle: number; trips: number }>();
    for (const l of lineDays) {
      const key = l.line ?? '—';
      const cur = linesMap.get(key) ?? { line: key, days: new Set<string>(), kmInLine: 0, kmIdle: 0, trips: 0 };
      cur.days.add(l.date.toISOString().slice(0, 10)); cur.kmInLine += Number(l.kmInLine); cur.kmIdle += Number(l.kmIdle); cur.trips += l.trips;
      linesMap.set(key, cur);
    }

    // Km por dia (30 dias), pela data local da leitura
    const byDay = new Map<string, number>();
    for (let i = 29; i >= 0; i -= 1) {
      const d = new Date(startToday.getTime() - i * DAY_MS);
      byDay.set(localDate(d), 0);
    }
    let kmTraveled = 0;
    for (const r of readings) {
      if (!r.deltaKm || r.deltaKm <= 0) continue;
      kmTraveled += r.deltaKm;
      const key = localDate(r.readAt);
      if (byDay.has(key)) byDay.set(key, (byDay.get(key) ?? 0) + r.deltaKm);
    }

    // Disponibilidade operacional (horas disponíveis ÷ horas exigidas): os dias com dado dos últimos 30; sem nenhum, os 30 até o último dia do carro na frota.
    const today = localDate(now);
    let avail = lean ? null : await this.fleetAvailability.summary(localDate(d30), today, id);
    if (avail && avail.days === 0) {
      const last = await this.fleetAvailability.lastDay(today, id);
      if (last) avail = await this.fleetAvailability.summary(localDate(new Date(new Date(`${last}T12:00:00`).getTime() - 29 * DAY_MS)), last, id);
    }

    // A preventiva do carro pela conta do cartão. Com a janela atual sem serviço (vencida ou na
    // tolerância), ela manda; fora disso, a parada programada diz o pacote e o km da janela.
    const counted = nextPackageFor(packages, v, situations);
    const pending = !!counted?.situation && counted.situation.band !== null;
    const kmRef = counted?.situation && counted.situation.state !== 'unknown' ? counted.situation.kmNow : v.currentKm;
    const next = openSchedule && !pending
      ? { name: openSchedule.package.name, windowKm: openSchedule.targetKm, kmToWindow: openSchedule.targetKm - kmRef, progress: clamp01(1 - (openSchedule.targetKm - kmRef) / Math.max(1, openSchedule.package.intervalKm)), situation: counted?.situation ?? null }
      : counted;
    const avg = v.kmProjection ? Number(v.kmProjection.avgDailyKm) : null;
    const lastReadingAt = v.kmProjection?.lastReadingAt ?? v.lastReadingAt;

    return {
      vehicle: { ...toVehicle(v), readyToRelease: READY_TO_RELEASE_VEHICLE_STATUSES.includes(v.status) && holdingStage?.key === 'READY_TO_RELEASE' },
      garageName: v.garage?.name ?? null,
      projectedKm: v.kmProjection?.projectedKm ?? null,
      avgDailyKm: avg,
      isKmDegraded: v.kmProjection?.isDegraded ?? false,
      daysSinceLastReading: lastReadingAt ? Math.floor((now.getTime() - lastReadingAt.getTime()) / DAY_MS) : null,
      driverToday: lastCheck && lastCheck.checkedAt >= startToday && lastCheck.operator ? { name: lastCheck.operator.name, registration: lastCheck.operator.registration } : null,
      lastDailyCheck: lastCheck ? { at: lastCheck.checkedAt.toISOString(), result: lastCheck.result === 'NOK' ? 'NOK' : 'OK' } : null,
      // Janela que já chegou (km no gatilho ou depois dele) não tem dias a projetar.
      nextPackage: next ? { ...next, daysToWindow: avg && avg > 0 && next.kmToWindow >= 0 ? Math.round(next.kmToWindow / avg) : null } : null,
      openWorkOrder: holding
        ? {
            id: holding.id,
            code: holding.code,
            status: holding.status,
            openedAt: holding.openedAt.toISOString(),
            stage: stageOf(holding),
            bacalhau: isBacalhau(holding),
          }
        : null,
      awaitingEntryWorkOrders: awaitingWos.map((w) => ({ id: w.id, code: w.code, openedAt: w.openedAt.toISOString(), reason: reasonOf(w) })),
      last30: {
        kmTraveled,
        returns: events30,
        // A OS conta da entrada na garagem: a que ainda aguarda (ou foi cancelada) não é OS do período.
        workOrders: workOrders.filter((w) => w.openedAt >= d30 && w.status !== WorkOrderStatus.AWAITING_ENTRY && w.status !== WorkOrderStatus.CANCELLED).length,
        mkbf: events30 > 0 ? Math.round(kmTraveled / events30) : null,
        downtimeHours: avail ? Math.round(avail.downMinutes / 60) : 0,
        availability: avail ? avail.operational : null,
        availabilityTarget: avail ? avail.target : null,
        hoursPerDay: !avail || avail.hoursPerCar === null ? null : Math.round(avail.hoursPerCar * 10) / 10,
      },
      kmByDay: [...byDay.entries()].map(([date, km]) => ({ date, km })),
      components: components
        .map((c) => {
          const usedKm = Math.max(0, v.currentKm - c.installedAtKm);
          const lifePct = c.expectedLifeKm > 0 ? Math.round((usedKm / c.expectedLifeKm) * 100) : 0;
          const status: 'OK' | 'NEAR' | 'OVER' = usedKm >= c.expectedLifeKm ? 'OVER' : lifePct >= COMPONENT_NEAR_LIFE_PCT ? 'NEAR' : 'OK';
          return { id: c.id, kind: c.kind, label: COMPONENT_KINDS[c.kind as keyof typeof COMPONENT_KINDS]?.label ?? c.kind, lifePct, remainingKm: c.expectedLifeKm - usedKm, status };
        })
        .sort((a, b) => b.lifePct - a.lifePct)
        .slice(0, 5),
      recentEvents: recentEvents.map(toEventRow),
      recentWorkOrders: workOrders.slice(0, 6).map((w) => ({ id: w.id, code: w.code, type: w.type, status: w.status, openedAt: w.openedAt.toISOString(), releasedAt: w.releasedAt?.toISOString() ?? null })),
      records: records.map(toRecordRow),
      recordsLast30: records30.length,
      partsCostLast30: Math.round(records30.reduce((s, r) => s + r.materials.reduce((x, m) => x + Number(m.totalCost), 0), 0) * 100) / 100,
      lines30: [...linesMap.values()].map((l) => ({ line: l.line, days: l.days.size, kmInLine: Math.round(l.kmInLine), kmIdle: Math.round(l.kmIdle), trips: l.trips })).sort((a, b) => b.kmInLine - a.kmInLine).slice(0, 8),
    };
  }
}

/** Status de OS que não seguram o carro na garagem: liberada, cancelada e a que só aguarda a entrada. */
const NOT_HOLDING = [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY];

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

function localDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * A preventiva do carro que a tela mostra, pela conta do cartão das preventivas (`situation`, de
 * PreventiveSituationService): a janela atual ainda sem serviço (vencida ou na tolerância) ou,
 * com ela cumprida, a próxima. Carro fora da conta (apoio, inativo, sem leitura de km): só o
 * plano à frente do km do cadastro, sem afirmar situação.
 */
function nextPackageFor<T extends { id: string; name: string; intervalKm: number; offsetKm: number; toleranceKm: number; toleranceBelowKm: number | null; plan: { technology: string; vehicleModel: string | null; manufacturer?: string | null } }>(
  packages: T[],
  v: { technology: string; model: string | null; manufacturer?: string | null; currentKm: number },
  situation: PreventiveCarSituation | null,
): { name: string; windowKm: number; kmToWindow: number; progress: number; situation: PreventiveCarSituation } | null {
  const sit = situation ?? planOnlySituation(packagesFor(packages, v), v.currentKm);
  if (!sit) return null;
  return { name: sit.packageName, windowKm: sit.windowKm, kmToWindow: sit.kmToWindow, progress: clamp01(1 - sit.kmToWindow / Math.max(1, sit.intervalKm)), situation: sit };
}

function buildWhere(query: VehicleQuery): Prisma.VehicleWhereInput {
  // O recorte da frota é o mesmo `where` dos indicadores (só carros da frota, OU dentro da
  // dimensão, E entre elas). Vai num AND porque ele e a busca usam OR cada um.
  const group = fleetGroupOf(query);
  return {
    ...(group ? { AND: [fleetGroupWhere(group)] } : {}),
    ...(query.onlyActive ? { isActive: true } : {}),
    ...(query.technology ? { technology: query.technology } : {}),
    ...(query.status ? { status: query.status as PrismaVehicleStatus } : {}),
    ...(query.garageId ? { garageId: query.garageId } : {}),
    ...(query.vehicleClass ? { vehicleClass: query.vehicleClass } : {}),
    ...(query.lot ? { lot: query.lot } : {}),
    ...(query.application ? { application: query.application } : {}),
    ...(query.search
      ? {
          OR: [
            { code: { contains: query.search, mode: 'insensitive' as const } },
            { plate: { contains: query.search, mode: 'insensitive' as const } },
            // Prefixo do CCO digitado ("81759"): o carro desse prefixo, por igualdade.
            ...carSearchWhere(query.search),
          ],
        }
      : {}),
  };
}

function toVehicle(v: {
  id: string;
  code: string;
  plate: string;
  technology: Vehicle['technology'];
  kmSource: Vehicle['kmSource'];
  odometerOffset: number;
  manufacturer: string | null;
  model: string | null;
  modelYear: number | null;
  garageId: string | null;
  vehicleClass: string | null;
  lot: string | null;
  fleetRole: string | null;
  status: Vehicle['status'];
  currentKm: number;
  lastReadingAt: Date | null;
  isActive: boolean;
  ccoPrefix?: string | null;
  application?: string | null;
  chassisCode?: string | null;
  vin?: string | null;
  bodyMaker?: string | null;
  bodyYear?: number | null;
  fabricationYear?: number | null;
  hasAc?: boolean;
  seats?: number | null;
  acquiredAt?: Date | null;
  isImported?: boolean;
}): Vehicle {
  return {
    id: v.id,
    code: v.code,
    plate: v.plate,
    technology: v.technology,
    kmSource: v.kmSource,
    odometerOffset: v.odometerOffset,
    manufacturer: v.manufacturer,
    model: v.model,
    modelYear: v.modelYear,
    garageId: v.garageId,
    vehicleClass: (v.vehicleClass as Vehicle['vehicleClass']) ?? null,
    lot: v.lot,
    fleetRole: (v.fleetRole as Vehicle['fleetRole']) ?? null,
    status: v.status,
    currentKm: v.currentKm,
    lastReadingAt: v.lastReadingAt?.toISOString() ?? null,
    isActive: v.isActive,
    ccoPrefix: v.ccoPrefix ?? null,
    application: v.application ?? 'FROTA',
    chassisCode: v.chassisCode ?? null,
    vin: v.vin ?? null,
    bodyMaker: v.bodyMaker ?? null,
    bodyYear: v.bodyYear ?? null,
    fabricationYear: v.fabricationYear ?? null,
    hasAc: v.hasAc ?? false,
    seats: v.seats ?? null,
    acquiredAt: v.acquiredAt?.toISOString() ?? null,
    isImported: v.isImported ?? false,
  };
}

/** A ficha de manutenção como a página do carro mostra (resumo e lista por período). */
function toRecordRow(r: Prisma.MaintenanceRecordGetPayload<{ include: { items: true; materials: true } }>): MaintenanceRecordRow {
  return {
    id: r.id, externalOs: r.externalOs, openedAt: r.openedAt.toISOString(), kind: r.kind, kindLabel: r.kindLabel, isPreventive: r.isPreventive,
    allegedCode: r.allegedCode, allegedText: r.allegedText, allegedDetail: r.allegedDetail, foundCode: r.foundCode, foundText: r.foundText,
    actions: r.actions, fieldActions: r.fieldActions, mechanicReg: r.mechanicReg, line: r.line, cost: r.cost === null ? null : Number(r.cost),
    partsCost: r.materials.reduce((s, m) => s + Number(m.totalCost), 0),
    items: r.items.map((i) => ({ componentCode: i.componentCode, componentLabel: i.componentLabel, kmAtService: i.kmAtService, kmLimit: i.kmLimit })),
    materials: r.materials.map((m) => ({ materialCode: m.materialCode, description: m.description, quantity: Number(m.quantity), totalCost: Number(m.totalCost) })),
  };
}

/** A ocorrência como a página do carro mostra (resumo e lista por período). */
function toEventRow(e: Prisma.FailureEventGetPayload<{ include: { catalogItem: { select: { description: true } } } }>): VehicleOverview['recentEvents'][number] {
  return {
    id: e.id,
    code: e.code,
    reportedAt: e.reportedAt.toISOString(),
    description: e.catalogItem?.description ?? (e.isImported && e.reportedDescription ? realEventLabel(e.reportedDescription) : null) ?? describeFailureCode(e.failureModeCode, e.subsystemCode) ?? e.reportedDescription ?? 'Ocorrência',
    failureCode: e.failureCode,
    status: e.status,
    isUnscheduledReturn: e.isUnscheduledReturn,
  };
}
