import { BadRequestException, Injectable, Logger, NotFoundException, type OnApplicationBootstrap } from '@nestjs/common';
import {
  DowntimeCause,
  KitSeparationStatus,
  ReasonCodeList,
  ScheduleStatus,
  UserRole,
  VehicleStatus,
  WorkOrderStatus,
  WorkOrderType,
} from '@prisma/client';
import type { Prisma } from '@prisma/client';
import {
  KIT_LEAD_DAYS,
  WINDOW_ALERT_KM,
  type BacklogItemRow,
  type CreateScheduleInput,
  type KitSeparationRow,
  type KmTimelineRow,
  type PlanPackageRow,
  type RescheduleInput,
  type ReserveTeamInput,
  type ScheduleDetail,
  type ScheduleQuery,
  type ScheduleSummary,
  type SeizeScheduleInput,
  type SeizeScheduleResult,
  type PreventiveStep,
  type PreventiveStepsQuery,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { DowntimeService } from '../common/downtime.service';
import { NotificationsService } from '../common/notifications.service';
import { QueueService } from '../queue/queue.service';
import { nextSequentialCode } from '../common/sequence';
import { STOPS_VEHICLE } from '../common/manual-work-order';

const DAY_MS = 86_400_000;

/** Parada que ainda não terminou: o carro não aceita outra. */
const OPEN_SCHEDULE: ScheduleStatus[] = [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED, ScheduleStatus.IN_EXECUTION];

/** Até o encerramento técnico a OS ainda recebe serviço. */
const RECEIVES_SERVICES: WorkOrderStatus[] = [WorkOrderStatus.OPEN, WorkOrderStatus.IN_PROGRESS, WorkOrderStatus.WAITING_PART];

/**
 * E3 — preventiva por quilometragem projetada (RF-10 a RF-13, RF-25).
 *
 * A jornada do PRD (6.2): o sistema projeta o km diariamente e antecipa a
 * janela; o PCM monta o escopo somando o pacote vigente ao backlog do carro;
 * o Estoque separa o kit em D-1; a Manutenção reserva a equipe. O carro só
 * sai da escala com tudo confirmado (RN-10). Da entrada na garagem em diante
 * o caminho é o mesmo fluxo de execução do corretivo — a OS-mãe.
 */
/** Próximo km em que o pacote dispara: offset + n×intervalo, acima do km atual. */
export function nextTrigger(currentKm: number, pkg: { intervalKm: number; offsetKm: number }): number {
  const base = Math.max(0, currentKm - pkg.offsetKm);
  return pkg.offsetKm + (Math.floor(base / pkg.intervalKm) + 1) * pkg.intervalKm;
}

/**
 * Pacotes que valem para o carro: o plano do modelo dele, se existir; senão o
 * plano genérico da tecnologia (IT.MAN-01 é por modelo, IT.MAN-54/60 por eBUS).
 */
/**
 * Chave de família do modelo: "O500 U-AC", "O500U/E5 AC" e "O500U/E3" viram "O500U"; "18.280 OT LE-AC" e
 * "VW 18.280" viram "18280". Assim o plano do IT.MAN-01 casa com o nome que a Transppass usa no cadastro.
 */
export function modelKey(model: string | null | undefined): string {
  return (model ?? '')
    .toUpperCase()
    .replace(/\b(E3|E5|AC|AR|OT|LE|VW|MB|MERCEDES|BENZ|VOLKSWAGEN)\b/g, ' ')
    .replace(/[^A-Z0-9]/g, '');
}

/** O plano que vale para o carro: mesmo modelo (por família), preferindo o "AC" para carros com ar; senão o genérico da tecnologia. */
export function planMatches<P extends { technology: string; vehicleModel: string | null; manufacturer?: string | null }>(vehicle: { technology: string; model: string | null; manufacturer?: string | null }, plans: P[]): P | null {
  const ofTech = plans.filter((p) => p.technology === vehicle.technology);
  const key = modelKey(vehicle.model);
  const wantsAc = /\bAC\b/i.test(vehicle.model ?? '');
  const sameFamily = key ? ofTech.filter((p) => p.vehicleModel && modelKey(p.vehicleModel) === key) : [];
  if (sameFamily.length) {
    const withAc = sameFamily.filter((p) => /\bAC\b/i.test(p.vehicleModel ?? ''));
    return (wantsAc ? withAc[0] : sameFamily.find((p) => !/\bAC\b/i.test(p.vehicleModel ?? ''))) ?? sameFamily[0] ?? null;
  }
  // eBUS: os planos são por fabricante (IT.MAN-54 Scania, IT.MAN-60 VW, IT.MAN-16 Eletra)
  const maker = (vehicle.manufacturer ?? '').toUpperCase().replace(/[^A-Z]/g, '');
  const byMaker = maker ? ofTech.find((p) => (p.manufacturer ?? '').toUpperCase().replace(/[^A-Z]/g, '') === maker || (maker === 'VOLKSWAGEN' && /VOLKS|VW/i.test(p.vehicleModel ?? ''))) : undefined;
  return byMaker ?? ofTech.find((p) => !p.vehicleModel) ?? null;
}

export function packagesFor<T extends { intervalKm: number; plan: { technology: string; vehicleModel: string | null; manufacturer?: string | null } }>(
  packages: T[],
  vehicle: { technology: string; model: string | null; manufacturer?: string | null },
): T[] {
  // Pacotes por tempo (intervalKm 0) vivem no calendário, não na linha do km.
  const ofTech = packages.filter((p) => p.plan.technology === vehicle.technology && p.intervalKm > 0);
  const plan = planMatches(vehicle, ofTech.map((p) => p.plan));
  if (!plan) return [];
  return ofTech.filter((p) => p.plan.technology === plan.technology && p.plan.vehicleModel === plan.vehicleModel);
}

@Injectable()
export class SchedulingService implements OnApplicationBootstrap {
  private readonly logger = new Logger(SchedulingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly downtime: DowntimeService,
    private readonly notifications: NotificationsService,
    private readonly queue: QueueService,
  ) {}

  /**
   * A liberação da OS não encerrava a parada preventiva: ela ficava "em
   * execução" com o carro já de volta à operação, e o carro não aceitava a
   * próxima programação. Encerra as que ficaram para trás.
   */
  async onApplicationBootstrap(): Promise<void> {
    const { count } = await this.prisma.scheduledMaintenance.updateMany({
      where: { status: ScheduleStatus.IN_EXECUTION, workOrder: { status: WorkOrderStatus.RELEASED } },
      data: { status: ScheduleStatus.DONE },
    });
    if (count) this.logger.log(`Paradas preventivas encerradas: ${count} estavam em execução com a OS já liberada`);
  }

  // --- RF-10: linha do tempo por km projetado ------------------------------

  async timeline(now = new Date()): Promise<KmTimelineRow[]> {
    const [vehicles, packages, openSchedules, backlog] = await Promise.all([
      this.prisma.vehicle.findMany({
        where: { isActive: true },
        orderBy: { code: 'asc' },
        include: { kmProjection: true },
      }),
      this.prisma.maintenancePackage.findMany({
        where: { plan: { isActive: true, effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] } },
        include: { plan: true },
        orderBy: { intervalKm: 'asc' },
      }),
      this.prisma.scheduledMaintenance.findMany({
        where: { status: { in: [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED, ScheduleStatus.IN_EXECUTION] } },
        select: { id: true, vehicleId: true, status: true, targetKm: true },
      }),
      this.prisma.vehicleBacklogItem.groupBy({
        by: ['vehicleId'],
        where: { resolvedAt: null },
        _count: { _all: true },
      }),
    ]);

    const backlogByVehicle = new Map(backlog.map((b) => [b.vehicleId, b._count._all]));
    const scheduleByVehicle = new Map(openSchedules.map((s) => [s.vehicleId, s]));

    return vehicles.map((v) => {
      const plan = packagesFor(packages, v);
      const projected = v.kmProjection?.projectedKm ?? v.currentKm;
      const avg = v.kmProjection ? Number(v.kmProjection.avgDailyKm) : null;

      // A próxima janela é o menor gatilho acima do km atual entre os pacotes
      // do plano. Cada pacote dispara em offset + n×intervalo (A: 15.000 e a
      // cada 30.000). Quando dois caem no mesmo km, o pacote maior absorve o
      // menor — a revisão A inclui tudo o que a I faria.
      let next: { pkg: (typeof plan)[number]; windowKm: number } | null = null;
      for (const pkg of plan) {
        const windowKm = nextTrigger(v.currentKm, pkg);
        if (!next || windowKm < next.windowKm || (windowKm === next.windowKm && pkg.intervalKm > next.pkg.intervalKm)) {
          next = { pkg, windowKm };
        }
      }

      const schedule = scheduleByVehicle.get(v.id);
      const windowKm = schedule?.targetKm ?? next?.windowKm ?? null;
      const kmToWindow = windowKm === null ? null : windowKm - projected;
      const daysToWindowRaw = kmToWindow === null || !avg || avg <= 0 ? null : Math.round(kmToWindow / avg);
      const daysToWindow = daysToWindowRaw !== null && Number.isFinite(daysToWindowRaw) ? daysToWindowRaw : null;
      const projectedWindowDate =
        daysToWindow === null ? null : new Date(now.getTime() + daysToWindow * DAY_MS).toISOString();

      const alert: KmTimelineRow['alert'] =
        kmToWindow === null
          ? 'unknown'
          : kmToWindow < 0
            ? 'overdue'
            : kmToWindow <= WINDOW_ALERT_KM
              ? 'due-soon'
              : 'ok';

      return {
        vehicleId: v.id,
        vehicleCode: v.code,
        vehiclePlate: v.plate,
        technology: v.technology,
        currentKm: v.currentKm,
        projectedKm: v.kmProjection?.projectedKm ?? null,
        avgDailyKm: avg,
        isKmDegraded: v.kmProjection?.isDegraded ?? false,
        nextPackageId: next?.pkg.id ?? null,
        nextPackageName: next ? `${next.pkg.name}` : null,
        vehicleModel: v.model,
        planId: plan[0]?.planId ?? null,
        nextWindowKm: windowKm,
        kmToWindow,
        daysToWindow,
        projectedWindowDate,
        scheduleId: schedule?.id ?? null,
        scheduleStatus: schedule?.status ?? null,
        backlogCount: backlogByVehicle.get(v.id) ?? 0,
        alert,
      };
    });
  }

  // --- RF-11: parada = pacote vigente + backlog ---------------------------

  async create(input: CreateScheduleInput, actorId: string): Promise<ScheduleDetail> {
    const schedule = await this.prisma.$transaction((tx) => this.newSchedule(tx, input));

    await this.audit.write({
      actorId,
      action: 'schedule.create',
      entity: 'ScheduledMaintenance',
      entityId: schedule.id,
      after: { vehicleId: input.vehicleId, packageId: input.packageId, targetKm: input.targetKm, backlog: input.backlogItemIds.length },
    });

    return this.findOne(schedule.id);
  }

  /** A parada com o escopo (pacote vigente + backlog escolhido) e o kit a separar, dentro da transação de quem chama. */
  private async newSchedule(tx: Prisma.TransactionClient, input: CreateScheduleInput) {
    // Trava o carro até o fim da transação: programar e "Encaixar preventiva" ao mesmo tempo não criam duas paradas.
    await tx.$queryRaw`SELECT id FROM vehicles WHERE id = ${input.vehicleId}::uuid FOR UPDATE`;
    const vehicle = await tx.vehicle.findUnique({ where: { id: input.vehicleId } });
    if (!vehicle) throw new NotFoundException('Carro não encontrado');

    const pkg = await tx.maintenancePackage.findUnique({
      where: { id: input.packageId },
      include: { plan: true, tasks: true, kits: { where: { isActive: true }, orderBy: { version: 'desc' }, take: 1 } },
    });
    if (!pkg) throw new NotFoundException('Pacote não encontrado');
    if (pkg.plan.technology !== vehicle.technology) {
      throw new BadRequestException(`O pacote ${pkg.name} é do plano ${pkg.plan.technology}, e o carro é ${vehicle.technology}`);
    }

    const open = await tx.scheduledMaintenance.findFirst({
      where: { vehicleId: input.vehicleId, status: { in: OPEN_SCHEDULE } },
    });
    if (open) throw new BadRequestException('O carro já tem uma parada preventiva em aberto');

    const projection = await tx.kmProjection.findUnique({ where: { vehicleId: input.vehicleId } });
    const avg = projection ? Number(projection.avgDailyKm) : 0;
    const kmToGo = input.targetKm - (projection?.projectedKm ?? vehicle.currentKm);
    const projectedDate = avg > 0 ? new Date(Date.now() + Math.max(0, kmToGo / avg) * DAY_MS) : (input.plannedDate ?? new Date());

    const kitId = input.kitId ?? pkg.kits[0]?.id ?? null;

    const created = await tx.scheduledMaintenance.create({
      data: {
        vehicleId: input.vehicleId,
        packageId: input.packageId,
        targetKm: input.targetKm,
        projectedDate,
        plannedDate: input.plannedDate,
      },
    });

    // Escopo = tarefas do pacote vigente + itens do backlog escolhidos.
    await tx.scheduleScopeItem.createMany({
      data: [
        ...pkg.tasks.map((t) => ({ scheduledMaintenanceId: created.id, maintenanceTaskId: t.id })),
        ...input.backlogItemIds.map((b) => ({ scheduledMaintenanceId: created.id, backlogItemId: b })),
      ],
    });

    if (kitId) {
      await tx.kitSeparation.create({ data: { scheduledMaintenanceId: created.id, kitId } });
    }

    return created;
  }

  /**
   * "Encaixar preventiva": o carro já está na garagem por uma OS de evento, e a
   * preventiva da janela entra junto em vez de esperar a corretiva sair (o
   * `start` recusaria: um relógio de parada só por carro, RN-02). A preventiva
   * vira uma OS própria, do tipo Preventiva, ligada à OS que segura o carro
   * (originWorkOrderId), com o escopo como sub-OS dela. A ligada não tem relógio
   * nem segura o carro: o tempo corre na origem, e as duas são liberadas juntas;
   * é a liberação que conta a janela como feita. Kit e equipe não travam: eles
   * existem para tirar o carro da escala (RN-10), e o carro já está fora dela.
   */
  async seize(input: SeizeScheduleInput, actorId: string): Promise<SeizeScheduleResult> {
    const result = await this.prisma.$transaction(async (tx) => {
      // Trava o carro: dois toques ao mesmo tempo se enfileiram, e o segundo já encontra a parada em execução.
      await tx.$queryRaw`SELECT id FROM vehicles WHERE id = ${input.vehicleId}::uuid FOR UPDATE`;
      const target = await tx.workOrder.findFirst({
        where: {
          id: input.workOrderId,
          vehicleId: input.vehicleId,
          status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] },
          ...STOPS_VEHICLE,
        },
        select: {
          id: true,
          code: true,
          status: true,
          type: true,
          scheduledMaintenanceId: true,
          estimatedCompletionAt: true,
          linked: { where: { type: WorkOrderType.PREVENTIVE, status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } }, select: { code: true } },
        },
      });
      if (!target) throw new BadRequestException('Esta OS não segura mais o carro: atualize a lista');
      if (target.type === WorkOrderType.PREVENTIVE || target.scheduledMaintenanceId) {
        throw new BadRequestException(`A ${target.code} já traz uma preventiva`);
      }
      if (target.linked.length > 0) {
        throw new BadRequestException(`A ${target.code} já tem a preventiva ${target.linked[0]!.code} encaixada`);
      }
      if (!RECEIVES_SERVICES.includes(target.status)) {
        throw new BadRequestException(`A ${target.code} já foi encerrada tecnicamente e não recebe mais serviço`);
      }

      // A parada programada do carro é a que entra, se for do mesmo pacote; sem ela, nasce agora com o pacote e o km da janela.
      const open = await tx.scheduledMaintenance.findMany({
        where: { vehicleId: input.vehicleId, status: { in: OPEN_SCHEDULE } },
        include: { package: { select: { name: true } } },
      });
      if (open.some((s) => s.status === ScheduleStatus.IN_EXECUTION)) throw new BadRequestException('A preventiva deste carro já está em execução');
      const other = open.find((s) => s.packageId !== input.packageId);
      if (other) {
        throw new BadRequestException(`O carro já tem a parada ${other.package.name} programada: reprograme ou conclua essa parada antes`);
      }
      const schedule =
        open[0] ?? (await this.newSchedule(tx, { vehicleId: input.vehicleId, packageId: input.packageId, targetKm: input.targetKm, backlogItemIds: [] }));

      const [scope, defaultSpecialty, pkg] = await Promise.all([
        tx.scheduleScopeItem.findMany({
          where: { scheduledMaintenanceId: schedule.id },
          include: { maintenanceTask: true, backlogItem: true },
        }),
        tx.specialty.findFirst({ orderBy: { code: 'asc' } }),
        tx.maintenancePackage.findUnique({ where: { id: schedule.packageId }, select: { name: true } }),
      ]);

      const now = new Date();
      const steps = scope
        .map((item) => ({ item, specialtyId: item.maintenanceTask?.specialtyId ?? defaultSpecialty?.id }))
        .filter((s): s is { item: (typeof scope)[number]; specialtyId: string } => Boolean(s.specialtyId));
      const minutes = steps.reduce((sum, s) => sum + (s.item.maintenanceTask?.estimatedMinutes ?? 60), 0);
      // A previsão da OS ganha o tempo da preventiva, contado de agora se ela já estava vencida.
      const base = Math.max(target.estimatedCompletionAt?.getTime() ?? now.getTime(), now.getTime());
      const eta = new Date(base + minutes * 60_000);

      // A OS Preventiva ligada, com o escopo como sub-OS (S01 em diante).
      const preventive = await tx.workOrder.create({
        data: {
          code: await nextSequentialCode(tx, 'workOrder', 'OS'),
          vehicleId: input.vehicleId,
          type: WorkOrderType.PREVENTIVE,
          status: WorkOrderStatus.OPEN,
          openedAt: now,
          estimatedCompletionAt: eta,
          scheduledMaintenanceId: schedule.id,
          originWorkOrderId: target.id,
          createdById: actorId,
        },
      });
      let added = 0;
      for (const { item, specialtyId } of steps) {
        added += 1;
        await tx.workOrderTask.create({
          data: {
            workOrderId: preventive.id,
            code: `S${String(added).padStart(2, '0')}`,
            specialtyId,
            description: item.maintenanceTask?.description ?? item.backlogItem?.description ?? 'Item do escopo',
          },
        });
        if (item.backlogItem) {
          await tx.vehicleBacklogItem.update({ where: { id: item.backlogItem.id }, data: { resolvedAt: now } });
        }
      }

      // A OS que segura o carro sai mais tarde: a previsão dela também ganha o tempo da preventiva.
      await tx.workOrder.update({ where: { id: target.id }, data: { estimatedCompletionAt: eta } });
      await tx.scheduledMaintenance.update({ where: { id: schedule.id }, data: { status: ScheduleStatus.IN_EXECUTION } });

      return {
        scheduleId: schedule.id,
        workOrderId: preventive.id,
        workOrderCode: preventive.code,
        originWorkOrderId: target.id,
        originWorkOrderCode: target.code,
        packageName: pkg?.name ?? '',
        tasks: added,
      };
    });

    await this.audit.write({
      actorId,
      action: 'schedule.seize',
      entity: 'ScheduledMaintenance',
      entityId: result.scheduleId,
      after: { workOrderId: result.workOrderId, workOrderCode: result.workOrderCode, originWorkOrderId: result.originWorkOrderId, tasks: result.tasks },
    });

    return result;
  }

  // --- RF-13: reprogramação com motivo --------------------------------------

  async reschedule(id: string, input: RescheduleInput, actorId: string): Promise<ScheduleDetail> {
    const schedule = await this.requireOpen(id);
    if (schedule.status === ScheduleStatus.IN_EXECUTION) throw new BadRequestException('A parada já está em execução: não dá mais para reprogramar');
    const reason = await this.prisma.reasonCode.findUnique({ where: { id: input.reasonCodeId } });
    if (!reason || reason.list !== ReasonCodeList.SCHEDULE_RESCHEDULE || !reason.isActive) {
      throw new BadRequestException('Código de motivo inválido para reprogramação');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.scheduleReschedule.create({
        data: {
          scheduledMaintenanceId: id,
          fromDate: schedule.plannedDate,
          toDate: input.toDate,
          reasonCodeId: reason.id,
          actorId,
          note: input.note,
        },
      });
      await tx.scheduledMaintenance.update({
        where: { id },
        data: { plannedDate: input.toDate, status: ScheduleStatus.PLANNED, kitReady: false, teamReserved: false },
      });
      // Kit separado para a data antiga volta a pendente: D-1 é da nova data.
      await tx.kitSeparation.updateMany({
        where: { scheduledMaintenanceId: id, status: { not: KitSeparationStatus.CANCELLED } },
        data: { status: KitSeparationStatus.PENDING, separatedAt: null, confirmedAt: null },
      });
      await this.notifications.notifyMany(tx, [
        { role: UserRole.ESTOQUE, title: `Parada do carro ${schedule.vehicle.code} reprogramada`, body: `Nova data ${input.toDate.toLocaleDateString('pt-BR')} — ${reason.description}. Kit volta a pendente.`, entity: 'ScheduledMaintenance', entityId: id },
        { role: UserRole.MANUTENCAO, title: `Parada do carro ${schedule.vehicle.code} reprogramada`, body: `Nova data ${input.toDate.toLocaleDateString('pt-BR')} — ${reason.description}. Reserve a equipe de novo.`, entity: 'ScheduledMaintenance', entityId: id },
        { role: UserRole.PLANTAO, title: `Parada do carro ${schedule.vehicle.code} reprogramada`, body: `Nova data ${input.toDate.toLocaleDateString('pt-BR')}.`, entity: 'ScheduledMaintenance', entityId: id },
      ]);
    });

    await this.audit.write({
      actorId,
      action: 'schedule.reschedule',
      entity: 'ScheduledMaintenance',
      entityId: id,
      before: { plannedDate: schedule.plannedDate },
      after: { plannedDate: input.toDate },
      reason: `${reason.code} — ${reason.description}`,
    });

    return this.findOne(id);
  }

  // --- RF-25: kit em D-1 ----------------------------------------------------

  async separateKit(id: string, actorId: string): Promise<ScheduleDetail> {
    const sep = await this.prisma.kitSeparation.findUnique({ where: { scheduledMaintenanceId: id } });
    if (!sep) throw new BadRequestException('Esta parada não tem kit associado');

    await this.prisma.$transaction(async (tx) => {
      await tx.kitSeparation.update({
        where: { id: sep.id },
        data: { status: KitSeparationStatus.SEPARATED, separatedById: actorId, separatedAt: new Date() },
      });
      await tx.scheduledMaintenance.update({ where: { id }, data: { kitReady: true } });
      await this.notifications.notify(tx, {
        role: UserRole.PCM,
        title: 'Kit separado',
        body: 'O Estoque separou o kit da parada preventiva. Falta a reserva de equipe para sair da escala.',
        entity: 'ScheduledMaintenance',
        entityId: id,
      });
    });

    await this.audit.write({ actorId, action: 'kit.separate', entity: 'KitSeparation', entityId: sep.id });
    return this.findOne(id);
  }

  // --- RF-12: reserva de equipe ---------------------------------------------

  async reserveTeam(id: string, input: ReserveTeamInput, actorId: string): Promise<ScheduleDetail> {
    await this.requireOpen(id);

    await this.prisma.$transaction(async (tx) => {
      await tx.teamReservation.create({
        data: { scheduledMaintenanceId: id, specialtyId: input.specialtyId, headcount: input.headcount, reservedById: actorId },
      });
      await tx.scheduledMaintenance.update({ where: { id }, data: { teamReserved: true } });
    });

    await this.audit.write({ actorId, action: 'schedule.reserveTeam', entity: 'ScheduledMaintenance', entityId: id, after: input });
    return this.findOne(id);
  }

  // --- RN-10: saída da escala só com kit e equipe -------------------------

  async confirm(id: string, actorId: string): Promise<ScheduleDetail> {
    const schedule = await this.requireOpen(id);
    const gates = this.gates(schedule);
    if (!gates.canLeaveSchedule) throw new BadRequestException(gates.blockingReasons.join('; '));

    await this.prisma.scheduledMaintenance.update({ where: { id }, data: { status: ScheduleStatus.CONFIRMED } });
    await this.audit.write({ actorId, action: 'schedule.confirm', entity: 'ScheduledMaintenance', entityId: id });
    return this.findOne(id);
  }

  /**
   * Entrada na garagem: abre a OS-mãe preventiva e entra no mesmo fluxo de
   * execução do corretivo (PRD 6.2). O escopo vira sub-OS.
   */
  async start(id: string, actorId: string): Promise<ScheduleDetail> {
    const schedule = await this.requireOpen(id);
    if (schedule.status !== ScheduleStatus.CONFIRMED) {
      throw new BadRequestException('Confirme a parada (kit + equipe) antes de dar entrada na garagem');
    }

    const scope = await this.prisma.scheduleScopeItem.findMany({
      where: { scheduledMaintenanceId: id },
      include: { maintenanceTask: { include: { specialty: true } }, backlogItem: true },
    });
    const totalMinutes = scope.reduce((sum, s) => sum + (s.maintenanceTask?.estimatedMinutes ?? 60), 0) || 240;
    const defaultSpecialty = await this.prisma.specialty.findFirst({ orderBy: { code: 'asc' } });

    await this.prisma.$transaction(async (tx) => {
      // Trava o carro até o fim da transação: duas entradas ao mesmo tempo se
      // enfileiram aqui, e a segunda já encontra a OS da primeira.
      await tx.$queryRaw`SELECT id FROM vehicles WHERE id = ${schedule.vehicleId}::uuid FOR UPDATE`;
      // A OS que só aguarda entrada não segura o carro: não impede a parada preventiva.
      // A aberta à mão também não, nem em atuação: ela não conta o carro como parado, e
      // as duas seguem juntas, com a preventiva segurando o relógio e o estado do carro.
      const openWo = await tx.workOrder.findFirst({
        where: {
          vehicleId: schedule.vehicleId,
          status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] },
          ...STOPS_VEHICLE,
        },
        select: { code: true },
      });
      if (openWo) throw new BadRequestException(`O carro já tem a OS ${openWo.code} em aberto`);

      const now = new Date();
      const wo = await tx.workOrder.create({
        data: {
          code: await nextSequentialCode(tx, 'workOrder', 'OS'),
          vehicleId: schedule.vehicleId,
          type: WorkOrderType.PREVENTIVE,
          scheduledMaintenanceId: id,
          openedAt: now,
          estimatedCompletionAt: new Date(now.getTime() + totalMinutes * 60_000),
          createdById: actorId,
        },
      });
      await this.downtime.start(tx, wo.id, DowntimeCause.EXECUTION, now);

      // Escopo vira sub-OS por especialidade.
      let n = 0;
      for (const item of scope) {
        n += 1;
        const specialtyId = item.maintenanceTask?.specialtyId ?? defaultSpecialty?.id;
        if (!specialtyId) continue;
        await tx.workOrderTask.create({
          data: {
            workOrderId: wo.id,
            code: `S${String(n).padStart(2, '0')}`,
            specialtyId,
            description: item.maintenanceTask?.description ?? item.backlogItem?.description ?? 'Item do escopo',
          },
        });
        if (item.backlogItem) {
          await tx.vehicleBacklogItem.update({ where: { id: item.backlogItem.id }, data: { resolvedAt: now } });
        }
      }

      await this.queue.enqueue(tx, {
        vehicleId: schedule.vehicleId,
        workOrderId: wo.id,
        criticality: this.queue.criticalityFor({ type: WorkOrderType.PREVENTIVE }),
        isFastTrack: false,
      });
      const entry = await tx.queueEntry.findFirst({ where: { workOrderId: wo.id } });
      if (entry) await this.queue.startService(tx, entry.id);

      await tx.workOrder.update({ where: { id: wo.id }, data: { status: WorkOrderStatus.IN_PROGRESS } });
      await tx.scheduledMaintenance.update({ where: { id }, data: { status: ScheduleStatus.IN_EXECUTION } });
      await tx.vehicle.update({ where: { id: schedule.vehicleId }, data: { status: VehicleStatus.IN_MAINTENANCE } });
    });

    await this.audit.write({ actorId, action: 'schedule.start', entity: 'ScheduledMaintenance', entityId: id });
    return this.findOne(id);
  }

  // --- Leitura --------------------------------------------------------------

  async list(query: ScheduleQuery): Promise<ScheduleSummary[]> {
    const where: Prisma.ScheduledMaintenanceWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.vehicleId ? { vehicleId: query.vehicleId } : {}),
      ...(query.upcoming && !query.status
        ? { status: { in: [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED, ScheduleStatus.IN_EXECUTION] } }
        : {}),
    };
    const rows = await this.prisma.scheduledMaintenance.findMany({
      where,
      orderBy: [{ plannedDate: 'asc' }, { projectedDate: 'asc' }],
      include: {
        vehicle: { select: { code: true, plate: true, currentKm: true } },
        package: { select: { name: true } },
        _count: { select: { scopeItems: true, reschedules: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      status: r.status,
      vehicleCode: r.vehicle.code,
      vehiclePlate: r.vehicle.plate,
      packageName: r.package.name,
      targetKm: r.targetKm,
      currentKm: r.vehicle.currentKm,
      projectedDate: r.projectedDate.toISOString(),
      plannedDate: r.plannedDate?.toISOString() ?? null,
      kitReady: r.kitReady,
      teamReserved: r.teamReserved,
      scopeCount: r._count.scopeItems,
      rescheduleCount: r._count.reschedules,
    }));
  }

  async findOne(id: string): Promise<ScheduleDetail> {
    const s = await this.prisma.scheduledMaintenance.findUnique({
      where: { id },
      include: {
        vehicle: { select: { code: true, plate: true, technology: true, currentKm: true } },
        package: { include: { plan: true } },
        kitSeparation: { include: { kit: true } },
        scopeItems: { include: { maintenanceTask: { include: { specialty: true } }, backlogItem: true } },
        reservations: { include: { specialty: true }, orderBy: { reservedAt: 'asc' } },
        reschedules: { include: { reasonCode: true }, orderBy: { createdAt: 'desc' } },
        workOrder: { select: { id: true, code: true } },
      },
    });
    if (!s) throw new NotFoundException('Parada não encontrada');

    const actorIds = s.reschedules.map((r) => r.actorId);
    const actors = actorIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })
      : [];
    const nameById = new Map(actors.map((a) => [a.id, a.name]));
    const gates = this.gates(s);
    const dueDate = s.plannedDate ? new Date(s.plannedDate.getTime() - KIT_LEAD_DAYS * DAY_MS) : null;

    return {
      id: s.id,
      status: s.status,
      vehicleId: s.vehicleId,
      vehicleCode: s.vehicle.code,
      vehiclePlate: s.vehicle.plate,
      technology: s.vehicle.technology,
      packageId: s.packageId,
      packageName: s.package.name,
      planName: `${s.package.plan.name} v${s.package.plan.version}`,
      targetKm: s.targetKm,
      currentKm: s.vehicle.currentKm,
      projectedDate: s.projectedDate.toISOString(),
      plannedDate: s.plannedDate?.toISOString() ?? null,
      createdAt: s.createdAt.toISOString(),
      kitReady: s.kitReady,
      teamReserved: s.teamReserved,
      canLeaveSchedule: gates.canLeaveSchedule,
      blockingReasons: gates.blockingReasons,
      kit: s.kitSeparation
        ? {
            id: s.kitSeparation.id,
            kitId: s.kitSeparation.kitId,
            kitName: s.kitSeparation.kit.name,
            status: s.kitSeparation.status,
            separatedAt: s.kitSeparation.separatedAt?.toISOString() ?? null,
            confirmedAt: s.kitSeparation.confirmedAt?.toISOString() ?? null,
            dueDate: dueDate?.toISOString() ?? null,
          }
        : null,
      scope: s.scopeItems.map((i) => ({
        id: i.id,
        kind: i.maintenanceTask ? 'task' : 'backlog',
        description: i.maintenanceTask?.description ?? i.backlogItem?.description ?? '—',
        specialtyName: i.maintenanceTask?.specialty?.name ?? null,
        estimatedMinutes: i.maintenanceTask?.estimatedMinutes ?? null,
      })),
      reservations: s.reservations.map((r) => ({
        id: r.id,
        specialtyName: r.specialty.name,
        headcount: r.headcount,
        reservedAt: r.reservedAt.toISOString(),
      })),
      reschedules: s.reschedules.map((r) => ({
        id: r.id,
        fromDate: r.fromDate?.toISOString() ?? null,
        toDate: r.toDate.toISOString(),
        reasonCode: r.reasonCode.code,
        reasonDescription: r.reasonCode.description,
        actorName: nameById.get(r.actorId) ?? null,
        note: r.note,
        createdAt: r.createdAt.toISOString(),
      })),
      workOrderId: s.workOrder?.id ?? null,
      workOrderCode: s.workOrder?.code ?? null,
    };
  }

  async packages(): Promise<PlanPackageRow[]> {
    const rows = await this.prisma.maintenancePackage.findMany({
      where: { plan: { isActive: true } },
      include: { plan: true, tasks: { select: { estimatedMinutes: true } }, kits: { where: { isActive: true }, orderBy: { version: 'desc' }, take: 1 } },
      orderBy: [{ plan: { technology: 'asc' } }, { intervalKm: 'asc' }],
    });
    return rows.map((p) => ({
      id: p.id,
      planId: p.planId,
      planName: p.plan.name,
      planCode: p.plan.code,
      planVersion: p.plan.version,
      controlledDocument: p.plan.controlledDocument,
      technology: p.plan.technology,
      code: p.code,
      name: p.name,
      intervalKm: p.intervalKm,
      toleranceKm: p.toleranceKm,
      toleranceBelowKm: p.toleranceBelowKm,
      offsetKm: p.offsetKm,
      vehicleModel: p.plan.vehicleModel,
      taskCount: p.tasks.length,
      estimatedMinutes: p.tasks.reduce((t, x) => t + (x.estimatedMinutes ?? 60), 0),
      kitId: p.kits[0]?.id ?? null,
      kitName: p.kits[0]?.name ?? null,
    }));
  }

  /**
   * Os passos de uma preventiva com a duração de cada um, na ordem do plano: os do
   * pacote ou, com a parada já programada do mesmo pacote, o escopo dela (que soma
   * o backlog). Sem estimativa no plano, o passo conta 60 min, como na previsão.
   */
  async steps(query: PreventiveStepsQuery): Promise<PreventiveStep[]> {
    const step = (description: string, specialtyName: string | null, minutes: number | null): PreventiveStep => ({
      description,
      specialtyName,
      minutes: minutes ?? 60,
      estimated: minutes !== null,
    });
    if (query.scheduleId) {
      const schedule = await this.prisma.scheduledMaintenance.findUnique({ where: { id: query.scheduleId }, select: { packageId: true } });
      if (schedule?.packageId === query.packageId) {
        const scope = await this.prisma.scheduleScopeItem.findMany({
          where: { scheduledMaintenanceId: query.scheduleId },
          include: { maintenanceTask: { include: { specialty: true } }, backlogItem: true },
        });
        return scope.map((s) =>
          s.maintenanceTask
            ? step(s.maintenanceTask.description, s.maintenanceTask.specialty?.name ?? null, s.maintenanceTask.estimatedMinutes)
            : step(s.backlogItem?.description ?? 'Item do backlog', null, null),
        );
      }
    }
    const tasks = await this.prisma.maintenanceTask.findMany({
      where: { packageId: query.packageId },
      include: { specialty: true },
      orderBy: { code: 'asc' },
    });
    return tasks.map((t) => step(t.description, t.specialty?.name ?? null, t.estimatedMinutes));
  }

  async backlog(vehicleId: string): Promise<BacklogItemRow[]> {
    const rows = await this.prisma.vehicleBacklogItem.findMany({
      where: { vehicleId, resolvedAt: null },
      orderBy: { createdAt: 'asc' },
      include: { catalogItem: { select: { code: true } } },
    });
    return rows.map((b) => ({
      id: b.id,
      description: b.description,
      source: b.source,
      createdAt: b.createdAt.toISOString(),
      catalogCode: b.catalogItem?.code ?? null,
    }));
  }

  /** RF-25 — a fila de kits do Estoque, com o D-1 calculado. */
  async kits(now = new Date()): Promise<KitSeparationRow[]> {
    const rows = await this.prisma.kitSeparation.findMany({
      // A em execução entra também: é a preventiva incluída numa OS de evento ("Encaixar preventiva"), com o kit ainda a separar.
      where: { status: { not: KitSeparationStatus.CANCELLED }, scheduledMaintenance: { status: { in: OPEN_SCHEDULE } } },
      include: {
        kit: { include: { items: { include: { material: true } } } },
        scheduledMaintenance: { include: { vehicle: { select: { code: true } }, package: { select: { name: true } } } },
      },
    });
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return rows
      .map((r) => {
        const planned = r.scheduledMaintenance.plannedDate;
        const due = planned ? new Date(planned.getTime() - KIT_LEAD_DAYS * DAY_MS) : null;
        const dueDay = due ? new Date(due.getFullYear(), due.getMonth(), due.getDate()) : null;
        return {
          id: r.id,
          scheduleId: r.scheduledMaintenanceId,
          vehicleCode: r.scheduledMaintenance.vehicle.code,
          packageName: r.scheduledMaintenance.package.name,
          kitName: r.kit.name,
          status: r.status,
          plannedDate: planned?.toISOString() ?? null,
          dueDate: due?.toISOString() ?? null,
          isDueToday: dueDay !== null && dueDay.getTime() === today.getTime() && r.status === KitSeparationStatus.PENDING,
          isLate: dueDay !== null && dueDay.getTime() < today.getTime() && r.status === KitSeparationStatus.PENDING,
          items: r.kit.items.map((i) => ({
            materialCode: i.material.code,
            materialDescription: i.material.description,
            quantity: Number(i.quantity),
            unit: i.material.unit,
          })),
        };
      })
      .sort((a, b) => (a.dueDate ?? '9').localeCompare(b.dueDate ?? '9'));
  }

  private gates(s: { status: ScheduleStatus; kitReady: boolean; teamReserved: boolean; plannedDate: Date | null }) {
    const blockingReasons: string[] = [];
    // Em execução o carro já saiu da escala: kit, equipe e data não travam mais nada.
    if (s.status === ScheduleStatus.IN_EXECUTION) return { canLeaveSchedule: true, blockingReasons };
    if (!s.plannedDate) blockingReasons.push('Defina a data da parada');
    if (!s.kitReady) blockingReasons.push('Kit ainda não separado pelo Estoque (RF-25)');
    if (!s.teamReserved) blockingReasons.push('Equipe ainda não reservada pela Manutenção (RF-12)');
    return { canLeaveSchedule: blockingReasons.length === 0, blockingReasons };
  }

  private async requireOpen(id: string) {
    const s = await this.prisma.scheduledMaintenance.findUnique({
      where: { id },
      include: { vehicle: { select: { code: true } } },
    });
    if (!s) throw new NotFoundException('Parada não encontrada');
    if (s.status === ScheduleStatus.DONE || s.status === ScheduleStatus.CANCELLED) {
      throw new BadRequestException('Esta parada já foi encerrada');
    }
    return s;
  }
}
