import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  CleaningStatus,
  DowntimeCause,
  EventStatus,
  InspectionResult,
  MaterialRequestStatus,
  ReasonCodeList,
  TaskStatus,
  UserRole,
  VehicleStatus,
  WorkOrderStatus,
} from '@prisma/client';
import type { Prisma } from '@prisma/client';
import {
  MATERIAL_STATUSES_BLOCKING,
  TASK_STATUSES_SETTLED,
  composeFailureCode,
  describeFailureCode,
  paginate,
  type ChecklistItemInput,
  type CleaningDamageInput,
  type CleaningQueue,
  type CleaningQueueRow,
  type MaintenancePending,
  type MaintenancePendingItem,
  type DamageDecisionInput,
  type CreateTaskInput,
  type FinishTaskInput,
  type InspectionInput,
  type OpenWorkOrderInput,
  type Paginated,
  type UpdateEstimateInput,
  type UpdateTaskInput,
  type WorkOrderDetail,
  type WorkOrderQuery,
  type WorkOrderSummary,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { DowntimeService } from '../common/downtime.service';
import { NotificationsService } from '../common/notifications.service';
import { QueueService } from '../queue/queue.service';
import { MaterialsService } from '../materials/materials.service';
import { nextSequentialCode } from '../common/sequence';
import { syncVehicleWithWorkOrder } from '../common/vehicle-status';
import { createEventTask } from './event-task';

/** Checklist mínimo de limpeza, conforme o padrão do contrato (RF-21). */
const CLEANING_CHECKLIST = [
  'Varrição e recolhimento de resíduos',
  'Limpeza de piso e corrimãos',
  'Limpeza de bancos e validador',
  'Limpeza de vidros interno e externo',
  'Higienização do posto do operador',
];

/**
 * E4 — execução da manutenção (RF-17 a RF-22).
 *
 * Os três portões que o PRD descreve estão implementados como bloqueio de
 * transição, não como aviso de tela:
 *
 * - Portão 1 (RF-19): não encerra tecnicamente com sub-OS pendente.
 * - Portão 2 (RF-20): inspeção reprovada reabre a sub-OS sozinha.
 * - Liberação (RF-22): exclusiva da Manutenção, exige os portões e a limpeza,
 *   para o relógio e conta o evento no MKBF.
 */
@Injectable()
export class WorkOrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly downtime: DowntimeService,
    private readonly notifications: NotificationsService,
    private readonly queue: QueueService,
    private readonly materials: MaterialsService,
  ) {}

  /** RF-17 — abertura manual (a triagem abre sozinha no caminho do recolhimento). */
  async open(input: OpenWorkOrderInput, actorId: string): Promise<WorkOrderDetail> {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: input.vehicleId } });
    if (!vehicle) throw new NotFoundException('Carro não encontrado');

    const openOne = await this.prisma.workOrder.findFirst({
      where: { vehicleId: input.vehicleId, status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } },
      select: { code: true },
    });
    if (openOne) {
      // Duas OS-mãe no mesmo carro fariam dois relógios correndo em paralelo,
      // e a indisponibilidade passaria a ser contada em dobro (RN-02).
      throw new BadRequestException(`O carro já tem a OS ${openOne.code} em aberto`);
    }

    const workOrder = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const created = await tx.workOrder.create({
        data: {
          code: await nextSequentialCode(tx, 'workOrder', 'OS'),
          vehicleId: input.vehicleId,
          type: input.type,
          eventId: input.eventId,
          scheduledMaintenanceId: input.scheduledMaintenanceId,
          openedAt: now,
          estimatedCompletionAt: input.estimatedCompletionAt,
          jbWorkOrderNumber: input.jbWorkOrderNumber,
          execution: input.execution,
          supplierName: input.execution === 'THIRD_PARTY' ? input.supplierName : null,
          createdById: actorId,
        },
      });

      await this.downtime.start(tx, created.id, DowntimeCause.QUEUE, now);
      await createEventTask(tx, created.id);

      await this.queue.enqueue(tx, {
        vehicleId: input.vehicleId,
        eventId: input.eventId,
        workOrderId: created.id,
        criticality: this.queue.criticalityFor({ type: input.type }),
        isFastTrack: false,
      });

      await tx.vehicle.update({
        where: { id: input.vehicleId },
        data: { status: VehicleStatus.AWAITING_MAINTENANCE },
      });

      return created;
    });

    await this.audit.write({
      actorId,
      action: 'workOrder.open',
      entity: 'WorkOrder',
      entityId: workOrder.id,
      after: { code: workOrder.code, type: input.type },
    });

    return this.findOne(workOrder.id);
  }

  /** RN-03 — a previsão pode mudar, mas nunca some, e o Plantão fica sabendo. */
  async updateEstimate(
    id: string,
    input: UpdateEstimateInput,
    actorId: string,
  ): Promise<WorkOrderDetail> {
    const before = await this.requireOpen(id);

    await this.prisma.$transaction(async (tx) => {
      await tx.workOrder.update({
        where: { id },
        data: {
          estimatedCompletionAt: input.estimatedCompletionAt,
          ...(input.execution ? { execution: input.execution, supplierName: input.execution === 'THIRD_PARTY' ? (input.supplierName ?? before.supplierName) : null } : {}),
        },
      });
      await this.notifications.notifyForecastChange(
        tx,
        before.vehicle.code,
        id,
        input.estimatedCompletionAt,
      );
    });

    await this.audit.write({
      actorId,
      action: 'workOrder.updateEstimate',
      entity: 'WorkOrder',
      entityId: id,
      before: { estimatedCompletionAt: before.estimatedCompletionAt },
      after: { estimatedCompletionAt: input.estimatedCompletionAt },
    });

    return this.findOne(id);
  }

  // --- Início do atendimento -------------------------------------------------

  /**
   * Tira o carro da fila e põe o relógio em execução. A OS que veio de um
   * evento já traz o item do evento; outras sub-OS entram durante o serviço.
   */
  async start(id: string, actorId: string): Promise<WorkOrderDetail> {
    const workOrder = await this.requireOpen(id);
    if (workOrder.status !== WorkOrderStatus.OPEN) {
      throw new BadRequestException('A OS já está em atendimento');
    }
    await this.prisma.$transaction(async (tx) => {
      await createEventTask(tx, workOrder.id);
      await this.startExecution(tx, workOrder.id, workOrder.vehicleId);
    });
    await this.audit.write({
      actorId,
      action: 'workOrder.start',
      entity: 'WorkOrder',
      entityId: id,
      after: { status: WorkOrderStatus.IN_PROGRESS },
    });
    return this.findOne(id);
  }

  /** OS em execução, relógio em "execução", carro "em serviço", fila em atendimento. */
  private async startExecution(tx: Prisma.TransactionClient, workOrderId: string, vehicleId: string): Promise<void> {
    await tx.workOrder.update({ where: { id: workOrderId }, data: { status: WorkOrderStatus.IN_PROGRESS } });
    await this.downtime.switchCause(tx, workOrderId, DowntimeCause.EXECUTION);
    await tx.vehicle.update({ where: { id: vehicleId }, data: { status: VehicleStatus.IN_MAINTENANCE } });
    const entry = await tx.queueEntry.findFirst({ where: { workOrderId } });
    if (entry) await this.queue.startService(tx, entry.id);
  }

  // --- Sub-OS (RF-18) -------------------------------------------------------

  async addTask(
    workOrderId: string,
    input: CreateTaskInput,
    actorId: string,
  ): Promise<WorkOrderDetail> {
    const workOrder = await this.requireOpen(workOrderId);
    if (workOrder.status === WorkOrderStatus.TECH_CLOSED) {
      throw new BadRequestException(
        'A OS já foi encerrada tecnicamente — reabra antes de acrescentar serviço',
      );
    }

    const count = await this.prisma.workOrderTask.count({ where: { workOrderId } });

    await this.prisma.$transaction(async (tx) => {
      await tx.workOrderTask.create({
        data: {
          workOrderId,
          code: `S${String(count + 1).padStart(2, '0')}`,
          specialtyId: input.specialtyId,
          description: input.description,
          assignedToId: input.assignedToId,
          technicianId: input.technicianId,
          checklistItems: {
            create: input.checklist.map((c, index) => ({
              sequence: index + 1,
              description: c.description,
            })),
          },
        },
      });

      // Sub-OS acrescentada a uma OS ainda em espera: o atendimento começa aqui
      // mesmo, para quem não passou por "Iniciar atendimento" não ficar travado.
      if (count === 0 && workOrder.status === WorkOrderStatus.OPEN) {
        await this.startExecution(tx, workOrderId, workOrder.vehicleId);
      }
    });

    await this.audit.write({
      actorId,
      action: 'task.create',
      entity: 'WorkOrder',
      entityId: workOrderId,
      after: { description: input.description },
    });

    return this.findOne(workOrderId);
  }

  /** OS aberta antes do item do evento: cria o S01 a partir da falha registrada. */
  async addEventTask(workOrderId: string, actorId: string): Promise<WorkOrderDetail> {
    const workOrder = await this.requireOpen(workOrderId);
    if (workOrder.status === WorkOrderStatus.TECH_CLOSED) {
      throw new BadRequestException('A OS já foi encerrada tecnicamente');
    }
    const created = await this.prisma.$transaction((tx) => createEventTask(tx, workOrderId));
    if (!created) throw new BadRequestException('A OS não tem evento ou já tem serviço registrado');
    await this.audit.write({ actorId, action: 'task.createFromEvent', entity: 'WorkOrder', entityId: workOrderId });
    return this.findOne(workOrderId);
  }

  /** Técnico e especialidade do item, trocáveis até a conclusão. */
  async updateTask(taskId: string, input: UpdateTaskInput, actorId: string): Promise<WorkOrderDetail> {
    const task = await this.requireTask(taskId);
    await this.requireOpen(task.workOrderId);
    if (TASK_STATUSES_SETTLED.includes(task.status) || task.status === TaskStatus.CANCELLED) {
      throw new BadRequestException('O serviço já foi concluído');
    }
    if (input.technicianId) {
      const technician = await this.prisma.technician.findUnique({ where: { id: input.technicianId } });
      if (!technician?.isActive) throw new BadRequestException('Técnico inválido ou inativo');
    }
    await this.prisma.workOrderTask.update({
      where: { id: taskId },
      data: {
        ...(input.technicianId !== undefined ? { technicianId: input.technicianId } : {}),
        ...(input.specialtyId ? { specialtyId: input.specialtyId } : {}),
      },
    });
    await this.audit.write({
      actorId,
      action: 'task.update',
      entity: 'WorkOrderTask',
      entityId: taskId,
      before: { technicianId: task.technicianId, specialtyId: task.specialtyId },
      after: { ...input },
    });
    return this.findOne(task.workOrderId);
  }

  async startTask(taskId: string, actorId: string): Promise<WorkOrderDetail> {
    const task = await this.requireTask(taskId);
    if (task.status === TaskStatus.BLOCKED_BY_MATERIAL) {
      throw new BadRequestException('Sub-OS bloqueada por material — aguarde a entrega');
    }
    const workOrder = await this.requireOpen(task.workOrderId);

    await this.prisma.$transaction(async (tx) => {
      await tx.workOrderTask.update({
        where: { id: taskId },
        data: {
          status: TaskStatus.IN_PROGRESS,
          startedAt: task.startedAt ?? new Date(),
          assignedToId: task.assignedToId ?? actorId,
        },
      });
      // Começar o serviço com o carro ainda na fila tira o carro da fila: o relógio passa a execução.
      if (workOrder.status === WorkOrderStatus.OPEN) await this.startExecution(tx, workOrder.id, workOrder.vehicleId);
    });

    return this.findOne(task.workOrderId);
  }

  async toggleChecklistItem(
    itemId: string,
    input: ChecklistItemInput,
  ): Promise<WorkOrderDetail> {
    const item = await this.prisma.taskChecklistItem.findUnique({
      where: { id: itemId },
      include: { task: { select: { workOrderId: true } } },
    });
    if (!item) throw new NotFoundException('Item de checklist não encontrado');

    await this.prisma.taskChecklistItem.update({
      where: { id: itemId },
      data: {
        isChecked: input.isChecked,
        checkedAt: input.isChecked ? new Date() : null,
        measurement: input.measurement,
        unit: input.unit,
      },
    });

    return this.findOne(item.task.workOrderId);
  }

  /** Conclusão da sub-OS: exige checklist completo e causa constatada de lista. */
  async finishTask(
    taskId: string,
    input: FinishTaskInput,
    actorId: string,
  ): Promise<WorkOrderDetail> {
    const task = await this.requireTask(taskId);

    const pendingChecklist = await this.prisma.taskChecklistItem.count({
      where: { taskId, isChecked: false },
    });
    if (pendingChecklist > 0) {
      throw new BadRequestException(`Faltam ${pendingChecklist} item(ns) do checklist`);
    }

    const blocking = await this.prisma.materialRequest.count({
      where: { workOrderTaskId: taskId, status: { in: [...MATERIAL_STATUSES_BLOCKING] } },
    });
    if (blocking > 0) {
      throw new BadRequestException(`Há ${blocking} solicitação(ões) de material em aberto`);
    }

    const catalogItem = input.confirmedCatalogItemId
      ? await this.prisma.failureCatalogItem.findUnique({ where: { id: input.confirmedCatalogItemId } })
      : null;
    if (input.confirmedCatalogItemId && !catalogItem) throw new BadRequestException('Causa constatada inválida');

    // Constatação no código composto — explícita ou herdada do atalho do catálogo.
    const modeCode = input.confirmedFailureModeCode ?? catalogItem?.failureModeCode ?? null;
    const subsystemCode = input.confirmedSubsystemCode ?? catalogItem?.subsystemCode ?? null;
    const confirmedFailureCode = modeCode && subsystemCode ? composeFailureCode(modeCode, subsystemCode, input.confirmedPosition) : null;

    await this.prisma.workOrderTask.update({
      where: { id: taskId },
      data: {
        status: TaskStatus.DONE,
        finishedAt: new Date(),
        confirmedCatalogItemId: input.confirmedCatalogItemId,
        confirmedFailureModeCode: modeCode,
        confirmedSubsystemCode: subsystemCode,
        confirmedPosition: input.confirmedPosition,
        confirmedFailureCode,
      },
    });

    await this.audit.write({
      actorId,
      action: 'task.finish',
      entity: 'WorkOrderTask',
      entityId: taskId,
      after: { confirmedCause: catalogItem?.code ?? null, confirmedFailureCode },
    });

    return this.findOne(task.workOrderId);
  }

  // --- Portão 1: encerramento técnico (RF-19) -------------------------------

  async techClose(id: string, actorId: string): Promise<WorkOrderDetail> {
    const workOrder = await this.requireOpen(id);
    const gates = await this.evaluateGates(id);

    if (!gates.canTechClose) {
      throw new BadRequestException(gates.blockingReasons.join('; '));
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.workOrder.update({
        where: { id },
        data: { status: WorkOrderStatus.TECH_CLOSED, techClosedAt: new Date() },
      });
      await this.downtime.switchCause(tx, id, DowntimeCause.RELEASE_WAIT);
      await syncVehicleWithWorkOrder(tx, id);

      // A limpeza é pré-requisito da liberação, então nasce junto com o
      // encerramento técnico em vez de depender de alguém lembrar de criá-la.
      const existing = await tx.cleaning.findUnique({ where: { workOrderId: id } });
      if (!existing) {
        await tx.cleaning.create({
          data: {
            workOrderId: id,
            checklistItems: {
              create: CLEANING_CHECKLIST.map((description, index) => ({
                sequence: index + 1,
                description,
              })),
            },
          },
        });
      }

      await this.notifications.notify(tx, {
        role: UserRole.LIMPEZA,
        title: `Carro ${workOrder.vehicle.code} pronto para limpeza`,
        body: `A OS ${workOrder.code} foi encerrada tecnicamente e aguarda o padrão do contrato.`,
        entity: 'WorkOrder',
        entityId: id,
      });
    });

    await this.audit.write({
      actorId,
      action: 'workOrder.techClose',
      entity: 'WorkOrder',
      entityId: id,
    });

    return this.findOne(id);
  }

  // --- Portão 2: inspeção por sub-OS (RF-20) --------------------------------

  async inspect(taskId: string, input: InspectionInput, actorId: string): Promise<WorkOrderDetail> {
    const task = await this.requireTask(taskId);
    if (!TASK_STATUSES_SETTLED.includes(task.status)) {
      throw new BadRequestException('Só é possível inspecionar sub-OS concluída');
    }

    if (input.result === InspectionResult.REJECTED) {
      const reason = await this.prisma.reasonCode.findUnique({
        where: { id: input.reasonCodeId! },
      });
      if (!reason || reason.list !== ReasonCodeList.INSPECTION_REJECTION) {
        throw new BadRequestException('Código de motivo inválido para reprovação de inspeção');
      }
    }

    await this.prisma.$transaction(async (tx) => {
      const inspection = await tx.inspection.create({
        data: {
          taskId,
          inspectorId: actorId,
          result: input.result,
          reasonCodeId: input.reasonCodeId,
          note: input.note,
        },
      });

      if (input.measurements.length) {
        await tx.inspectionMeasurement.createMany({
          data: input.measurements.map((m) => ({
            inspectionId: inspection.id,
            description: m.description,
            value: m.value,
            unit: m.unit,
            minValue: m.minValue,
            maxValue: m.maxValue,
            isWithinSpec:
              (m.minValue === undefined || m.value >= m.minValue) &&
              (m.maxValue === undefined || m.value <= m.maxValue),
          })),
        });
      }

      if (input.result === InspectionResult.REJECTED) {
        // RN-05 — a reprovação reabre a sub-OS sozinha. Ninguém precisa lembrar
        // de reabrir, e o contador de reincidência alimenta o retrabalho interno.
        await tx.workOrderTask.update({
          where: { id: taskId },
          data: {
            status: TaskStatus.PENDING,
            finishedAt: null,
            reopenedCount: { increment: 1 },
          },
        });

        // Reprovar puxa a OS de volta para execução, inclusive se já estava
        // encerrada tecnicamente — o portão 1 volta a ficar fechado.
        await tx.workOrder.update({
          where: { id: task.workOrderId },
          data: { status: WorkOrderStatus.IN_PROGRESS, techClosedAt: null },
        });
        await this.downtime.switchCause(tx, task.workOrderId, DowntimeCause.EXECUTION);
        await syncVehicleWithWorkOrder(tx, task.workOrderId);

        await this.notifications.notify(tx, {
          role: UserRole.MANUTENCAO,
          title: `Sub-OS ${task.code} reprovada na inspeção`,
          body: input.note ?? 'A sub-OS foi reaberta automaticamente.',
          entity: 'WorkOrderTask',
          entityId: taskId,
        });
      } else {
        await tx.workOrderTask.update({
          where: { id: taskId },
          data: { status: TaskStatus.APPROVED },
        });
      }
    });

    await this.audit.write({
      actorId,
      action: `inspection.${input.result.toLowerCase()}`,
      entity: 'WorkOrderTask',
      entityId: taskId,
      after: { result: input.result, reasonCodeId: input.reasonCodeId },
    });

    return this.findOne(task.workOrderId);
  }

  // --- Limpeza (RF-21) ------------------------------------------------------

  async startCleaning(workOrderId: string, actorId: string): Promise<WorkOrderDetail> {
    const cleaning = await this.requireCleaning(workOrderId);
    await this.prisma.$transaction((tx) => this.beginCleaning(tx, cleaning, workOrderId, actorId));
    return this.findOne(workOrderId);
  }

  /** Limpeza em andamento: a OS, o relógio (causa limpeza) e o carro acompanham. */
  private async beginCleaning(
    tx: Prisma.TransactionClient,
    cleaning: { id: string; startedAt: Date | null },
    workOrderId: string,
    actorId: string,
  ): Promise<void> {
    await tx.cleaning.update({
      where: { id: cleaning.id },
      data: {
        status: CleaningStatus.IN_PROGRESS,
        startedAt: cleaning.startedAt ?? new Date(),
        performedById: actorId,
      },
    });
    await tx.workOrder.update({
      where: { id: workOrderId },
      data: { status: WorkOrderStatus.IN_CLEANING },
    });
    await this.downtime.switchCause(tx, workOrderId, DowntimeCause.CLEANING);
    await syncVehicleWithWorkOrder(tx, workOrderId);
  }

  /** Marcar o primeiro item já começa a limpeza: a equipe não precisa de um passo "Iniciar". */
  async toggleCleaningItem(itemId: string, isChecked: boolean, actorId: string): Promise<WorkOrderDetail> {
    const item = await this.prisma.cleaningChecklistItem.findUnique({
      where: { id: itemId },
      include: { cleaning: true },
    });
    if (!item) throw new NotFoundException('Item de checklist não encontrado');
    if (item.cleaning.status === CleaningStatus.DONE) throw new BadRequestException('Esta limpeza já foi concluída');

    await this.prisma.$transaction(async (tx) => {
      await tx.cleaningChecklistItem.update({
        where: { id: itemId },
        data: { isChecked, checkedAt: isChecked ? new Date() : null },
      });
      if (isChecked && item.cleaning.status === CleaningStatus.PENDING) {
        await this.beginCleaning(tx, item.cleaning, item.cleaning.workOrderId, actorId);
      }
    });

    return this.findOne(item.cleaning.workOrderId);
  }

  /**
   * A tela Limpeza: os carros com a OS encerrada tecnicamente e ainda não liberados,
   * por tempo de espera (o mais antigo no topo), e os limpos à espera da liberação no
   * fim. Começar o checklist não muda o carro de lugar: quem está marcando não perde o cartão.
   */
  /**
   * Pendências da Manutenção: tudo o que, agora, espera alguém da oficina — avaria da
   * limpeza a decidir, serviço reprovado, OS atrasada, carro pronto para liberar, OS a
   * encerrar, serviço parado por material, carro na fila, serviço sem técnico, serviço a
   * inspecionar e as pendências dos carros para a próxima preventiva. Uma leitura só das
   * OS abertas; as mesmas regras dos portões (evaluateGates).
   */
  async maintenancePending(): Promise<MaintenancePending> {
    const now = new Date();
    const [orders, backlog] = await Promise.all([
      this.prisma.workOrder.findMany({
        where: { status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } },
        include: {
          vehicle: { select: { id: true, code: true } },
          tasks: {
            where: { status: { not: TaskStatus.CANCELLED } },
            orderBy: { code: 'asc' },
            include: {
              inspections: { orderBy: { inspectedAt: 'desc' }, take: 1, include: { reasonCode: { select: { description: true } } } },
              materialRequests: {
                where: { status: { in: [...MATERIAL_STATUSES_BLOCKING] } },
                include: { material: { select: { description: true } } },
              },
            },
          },
          cleaning: { include: { damageReports: { orderBy: { createdAt: 'asc' }, include: { backlogItem: { select: { id: true } } } } } },
        },
      }),
      this.prisma.vehicleBacklogItem.findMany({
        where: { resolvedAt: null },
        orderBy: { createdAt: 'asc' },
        include: { vehicle: { select: { id: true, code: true } } },
      }),
    ]);

    const items: MaintenancePendingItem[] = [];
    const hoursSince = (d: Date) => (now.getTime() - d.getTime()) / 3_600_000;
    for (const wo of orders) {
      const base = { vehicleId: wo.vehicle.id, vehicleCode: wo.vehicle.code, workOrderId: wo.id, workOrderCode: wo.code };
      const tasks = wo.tasks;
      const pendingDamages = wo.cleaning?.damageReports.filter((d) => !d.backlogItem) ?? [];
      for (const d of pendingDamages) {
        items.push({ ...base, id: `damage:${d.id}`, kind: 'damage', severity: 'critical', damageId: d.id, title: d.description, detail: 'Vista na limpeza. Consertar agora ou deixar para a próxima preventiva?', since: d.createdAt.toISOString() });
      }
      for (const t of tasks) {
        if (t.status === TaskStatus.PENDING && t.reopenedCount > 0) {
          items.push({ ...base, id: `rework:${t.id}`, kind: 'rework', severity: 'critical', title: `${t.code} reprovado na inspeção: refazer`, detail: `${t.description}${t.inspections[0]?.reasonCode ? ` · motivo: ${t.inspections[0].reasonCode.description}` : ''}`, since: (t.inspections[0]?.inspectedAt ?? wo.openedAt).toISOString() });
        }
        if (t.status === TaskStatus.BLOCKED_BY_MATERIAL || t.materialRequests.length > 0) {
          items.push({ ...base, id: `material:${t.id}`, kind: 'material', severity: 'warning', title: `${t.code} parado esperando material`, detail: t.materialRequests.map((m) => m.material.description).join(', ') || t.description, since: (t.materialRequests[0]?.requestedAt ?? wo.openedAt).toISOString() });
        }
        if (!t.technicianId && (t.status === TaskStatus.PENDING || t.status === TaskStatus.IN_PROGRESS)) {
          items.push({ ...base, id: `unassigned:${t.id}`, kind: 'unassigned', severity: 'info', title: `${t.code} sem técnico definido`, detail: t.description, since: wo.openedAt.toISOString() });
        }
        if (wo.techClosedAt && TASK_STATUSES_SETTLED.includes(t.status) && t.status !== TaskStatus.APPROVED && t.inspections[0]?.result !== InspectionResult.APPROVED) {
          items.push({ ...base, id: `inspection:${t.id}`, kind: 'inspection', severity: 'info', title: `${t.code} esperando a inspeção`, detail: t.description, since: (t.finishedAt ?? wo.techClosedAt).toISOString() });
        }
      }
      if (wo.estimatedCompletionAt < now) {
        const late = hoursSince(wo.estimatedCompletionAt);
        items.push({ ...base, id: `overdue:${wo.id}`, kind: 'overdue', severity: late >= 24 ? 'critical' : 'warning', title: 'Previsão de conclusão estourada', detail: `Era para terminar em ${wo.estimatedCompletionAt.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })}.`, since: wo.estimatedCompletionAt.toISOString() });
      }
      if (wo.status === WorkOrderStatus.OPEN) {
        items.push({ ...base, id: `queue:${wo.id}`, kind: 'queue', severity: hoursSince(wo.openedAt) >= 12 ? 'warning' : 'info', title: 'Na fila, aguardando valeta', detail: tasks[0]?.description ?? 'OS aberta sem serviço registrado.', since: wo.openedAt.toISOString() });
      }
      const allSettled = tasks.length > 0 && tasks.every((t) => TASK_STATUSES_SETTLED.includes(t.status));
      if (!wo.techClosedAt && allSettled && wo.status !== WorkOrderStatus.OPEN) {
        items.push({ ...base, id: `close:${wo.id}`, kind: 'close', severity: 'warning', title: 'Serviço concluído: encerrar tecnicamente', detail: 'Todos os serviços terminaram. O encerramento manda o carro para a inspeção e a limpeza.', since: (tasks.map((t) => t.finishedAt).filter((d): d is Date => Boolean(d)).sort((a, b) => b.getTime() - a.getTime())[0] ?? wo.openedAt).toISOString() });
      }
      const inspected = tasks.length > 0 && tasks.every((t) => t.inspections[0]?.result === InspectionResult.APPROVED);
      if (wo.techClosedAt && inspected && wo.cleaning?.status === CleaningStatus.DONE && pendingDamages.length === 0) {
        items.push({ ...base, id: `release:${wo.id}`, kind: 'release', severity: 'warning', title: 'Pronto para liberar', detail: 'Serviços aprovados e limpeza concluída. Falta só a liberação.', since: (wo.cleaning.finishedAt ?? wo.techClosedAt).toISOString() });
      }
    }
    // Pendências para a próxima preventiva, uma linha por carro.
    const byVehicle = new Map<string, typeof backlog>();
    for (const b of backlog) byVehicle.set(b.vehicleId, [...(byVehicle.get(b.vehicleId) ?? []), b]);
    for (const [vehicleId, list] of byVehicle) {
      const first = list[0]!;
      items.push({
        id: `backlog:${vehicleId}`,
        kind: 'backlog',
        severity: 'info',
        vehicleId,
        vehicleCode: first.vehicle.code,
        workOrderId: null,
        workOrderCode: null,
        title: list.length === 1 ? '1 pendência para a próxima preventiva' : `${list.length} pendências para a próxima preventiva`,
        detail: list.map((b) => b.description).slice(0, 4).join(' · ') + (list.length > 4 ? ` · e mais ${list.length - 4}` : ''),
        since: first.createdAt.toISOString(),
      });
    }
    const sev = { critical: 0, warning: 1, info: 2 } as const;
    items.sort((a, b) => sev[a.severity] - sev[b.severity] || a.since.localeCompare(b.since));
    return { items, generatedAt: now.toISOString() };
  }

  async listCleanings(): Promise<CleaningQueue> {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const [rows, doneToday] = await Promise.all([
      this.prisma.cleaning.findMany({
        where: { workOrder: { status: { in: [WorkOrderStatus.TECH_CLOSED, WorkOrderStatus.IN_INSPECTION, WorkOrderStatus.IN_CLEANING] } } },
        include: {
          checklistItems: { orderBy: { sequence: 'asc' } },
          damageReports: { select: { backlogItem: { select: { id: true } } } },
          workOrder: {
            select: {
              id: true,
              code: true,
              techClosedAt: true,
              openedAt: true,
              vehicle: { select: { id: true, code: true, plate: true, vehicleClass: true, technology: true } },
              tasks: {
                where: { status: { not: TaskStatus.CANCELLED } },
                select: { inspections: { orderBy: { inspectedAt: 'desc' }, take: 1, select: { result: true } } },
              },
            },
          },
        },
      }),
      this.prisma.cleaning.count({ where: { finishedAt: { gte: startOfToday } } }),
    ]);
    const order: Record<CleaningStatus, number> = { IN_PROGRESS: 0, PENDING: 0, DONE: 1 };
    const items: CleaningQueueRow[] = rows
      .map((c) => {
        const wo = c.workOrder;
        return {
          workOrderId: wo.id,
          workOrderCode: wo.code,
          vehicleId: wo.vehicle.id,
          vehicleCode: wo.vehicle.code,
          vehiclePlate: wo.vehicle.plate,
          vehicleClass: wo.vehicle.vehicleClass as CleaningQueueRow['vehicleClass'],
          technology: wo.vehicle.technology,
          status: c.status,
          waitingSince: (wo.techClosedAt ?? wo.openedAt).toISOString(),
          startedAt: c.startedAt?.toISOString() ?? null,
          finishedAt: c.finishedAt?.toISOString() ?? null,
          checklist: c.checklistItems.map((i) => ({ id: i.id, description: i.description, isChecked: i.isChecked })),
          damageCount: c.damageReports.length,
          pendingDamages: c.damageReports.filter((d) => !d.backlogItem).length,
          inspectionDone: wo.tasks.length > 0 && wo.tasks.every((t) => t.inspections[0]?.result === InspectionResult.APPROVED),
        };
      })
      .sort((a, b) => order[a.status] - order[b.status] || a.waitingSince.localeCompare(b.waitingSince));
    return { items, doneToday };
  }

  async finishCleaning(workOrderId: string, actorId: string, actorRole?: UserRole): Promise<WorkOrderDetail> {
    const cleaning = await this.requireCleaning(workOrderId);

    const pending = await this.prisma.cleaningChecklistItem.count({
      where: { cleaningId: cleaning.id, isChecked: false },
    });
    if (pending > 0) {
      throw new BadRequestException(`Faltam ${pending} item(ns) do checklist de limpeza`);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.cleaning.update({
        where: { id: cleaning.id },
        data: { status: CleaningStatus.DONE, finishedAt: new Date() },
      });
      await tx.workOrder.update({
        where: { id: workOrderId },
        data: { status: WorkOrderStatus.TECH_CLOSED },
      });
      await this.downtime.switchCause(tx, workOrderId, DowntimeCause.RELEASE_WAIT);
      await syncVehicleWithWorkOrder(tx, workOrderId);
    });

    await this.audit.write({
      actorId,
      action: 'cleaning.finish',
      entity: 'Cleaning',
      entityId: cleaning.id,
    });

    // A equipe da limpeza terminou: a Manutenção, que libera (RN-04), fica sabendo na hora.
    // Quem é da Manutenção e concluiu a limpeza já está com o carro na mão: sem aviso.
    if (actorRole !== UserRole.MANUTENCAO && actorRole !== UserRole.ADMIN) {
      const workOrder = await this.requireOpen(workOrderId);
      const gates = await this.evaluateGates(workOrderId);
      const at = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
      await this.prisma.$transaction((tx) =>
        this.notifications.notify(tx, {
          role: UserRole.MANUTENCAO,
          title: gates.canRelease ? `Carro ${workOrder.vehicle.code} limpo: pronto para liberar` : `Carro ${workOrder.vehicle.code} limpo`,
          body: gates.canRelease
            ? `A equipe da limpeza concluiu o checklist da ${workOrder.code} às ${at}. Falta só a liberação da Manutenção.`
            : `A equipe da limpeza concluiu o checklist da ${workOrder.code} às ${at}. Antes de liberar: ${gates.blockingReasons.join('; ').toLowerCase()}.`,
          entity: 'WorkOrder',
          entityId: workOrderId,
        }),
      );
    }

    return this.findOne(workOrderId);
  }

  /** Avaria vista na limpeza vira backlog do carro, não recado solto (RN-07). */
  async reportCleaningDamage(
    workOrderId: string,
    input: CleaningDamageInput,
    actorId: string,
  ): Promise<WorkOrderDetail> {
    const cleaning = await this.requireCleaning(workOrderId);
    const workOrder = await this.requireOpen(workOrderId);

    // A equipe da limpeza só registra o que viu; se o carro pode rodar assim é decisão da
    // Manutenção, que é avisada na hora. Até ela decidir, a avaria segura a liberação.
    await this.prisma.$transaction(async (tx) => {
      await tx.cleaningDamageReport.create({
        data: {
          cleaningId: cleaning.id,
          description: input.description,
          photoUrl: input.photoUrl,
        },
      });
      await this.notifications.notify(tx, {
        role: UserRole.MANUTENCAO,
        title: `Avaria na limpeza do carro ${workOrder.vehicle.code}: decidir antes de liberar`,
        body: `${input.description} (${workOrder.code}). Consertar agora ou deixar para a próxima preventiva?`,
        entity: 'WorkOrder',
        entityId: workOrderId,
      });
    });

    await this.audit.write({
      actorId,
      action: 'cleaning.damage',
      entity: 'Cleaning',
      entityId: cleaning.id,
      after: { description: input.description },
    });

    return this.findOne(workOrderId);
  }

  /**
   * A Manutenção decide a avaria vista na limpeza. "Pode rodar": vira pendência do carro
   * para a próxima preventiva. "Consertar agora": vira serviço desta OS, que volta para a
   * oficina (relógio em execução); a limpeza feita continua valendo.
   */
  async decideDamage(reportId: string, input: DamageDecisionInput, actorId: string): Promise<WorkOrderDetail> {
    const report = await this.prisma.cleaningDamageReport.findUnique({
      where: { id: reportId },
      include: { backlogItem: true, cleaning: { select: { workOrderId: true } } },
    });
    if (!report) throw new NotFoundException('Avaria não encontrada');
    if (report.backlogItem) throw new BadRequestException('Esta avaria já foi decidida');
    const workOrderId = report.cleaning.workOrderId;
    const workOrder = await this.requireOpen(workOrderId);
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      // A pendência registra a decisão; no conserto imediato ela já nasce resolvida.
      await tx.vehicleBacklogItem.create({
        data: {
          vehicleId: workOrder.vehicleId,
          description: report.description,
          source: 'CLEANING',
          cleaningDamageReportId: report.id,
          resolvedAt: input.decision === 'FIX_NOW' ? now : null,
        },
      });
      if (input.decision === 'FIX_NOW') {
        const specialty =
          (await tx.specialty.findUnique({ where: { code: 'FUN' } })) ?? (await tx.specialty.findFirst({ orderBy: { code: 'asc' } }));
        const count = await tx.workOrderTask.count({ where: { workOrderId } });
        if (specialty) {
          await tx.workOrderTask.create({
            data: {
              workOrderId,
              code: `S${String(count + 1).padStart(2, '0')}`,
              specialtyId: specialty.id,
              description: `Avaria na limpeza: ${report.description}`.slice(0, 500),
            },
          });
        }
        // De volta à oficina: a OS reabre o encerramento técnico e o relógio conta execução.
        await tx.workOrder.update({ where: { id: workOrderId }, data: { status: WorkOrderStatus.IN_PROGRESS, techClosedAt: null } });
        await this.downtime.switchCause(tx, workOrderId, DowntimeCause.EXECUTION);
        await syncVehicleWithWorkOrder(tx, workOrderId);
      }
    });

    await this.audit.write({
      actorId,
      action: 'cleaning.damageDecision',
      entity: 'CleaningDamageReport',
      entityId: reportId,
      after: { decision: input.decision },
    });

    return this.findOne(workOrderId);
  }

  // --- Liberação (RF-22) ----------------------------------------------------

  /**
   * Exclusiva da Manutenção (RN-04). Para o relógio, fecha o evento e devolve
   * o carro à operação — é este ato que conta a falha no MKBF.
   */
  async release(id: string, actorId: string, actorRole: UserRole): Promise<WorkOrderDetail> {
    if (actorRole !== UserRole.MANUTENCAO && actorRole !== UserRole.ADMIN) {
      throw new ForbiddenException(
        'A liberação é exclusiva da Manutenção (RN-04): nenhuma outra área pode devolver o carro à operação',
      );
    }

    const workOrder = await this.requireOpen(id);
    const gates = await this.evaluateGates(id);
    if (!gates.canRelease) {
      throw new BadRequestException(gates.blockingReasons.join('; '));
    }

    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      const totalMinutes = await this.downtime.stop(tx, id, now);

      await tx.workOrder.update({
        where: { id },
        data: {
          status: WorkOrderStatus.RELEASED,
          releasedAt: now,
          releasedById: actorId,
          downtimeMinutes: totalMinutes,
        },
      });

      await tx.vehicle.update({
        where: { id: workOrder.vehicleId },
        data: { status: VehicleStatus.AVAILABLE },
      });

      if (workOrder.eventId) {
        await tx.failureEvent.update({
          where: { id: workOrder.eventId },
          data: { status: EventStatus.CLOSED, closedAt: now },
        });
      }

      await this.queue.finish(tx, id);

      await this.notifications.notifyMany(tx, [
        {
          role: UserRole.PLANTAO,
          title: `Carro ${workOrder.vehicle.code} liberado`,
          body: `OS ${workOrder.code} concluída. Indisponibilidade total: ${formatMinutes(totalMinutes)}.`,
          entity: 'WorkOrder',
          entityId: id,
        },
        {
          role: UserRole.PCM,
          title: `Carro ${workOrder.vehicle.code} liberado`,
          body: `OS ${workOrder.code} concluída. Indisponibilidade total: ${formatMinutes(totalMinutes)}.`,
          entity: 'WorkOrder',
          entityId: id,
        },
      ]);
    });

    await this.audit.write({
      actorId,
      action: 'workOrder.release',
      entity: 'WorkOrder',
      entityId: id,
      after: { releasedAt: now },
    });

    return this.findOne(id);
  }

  // --- Portões, consulta ----------------------------------------------------

  private async evaluateGates(workOrderId: string) {
    const workOrder = await this.prisma.workOrder.findUnique({
      where: { id: workOrderId },
      include: {
        tasks: { include: { inspections: { orderBy: { inspectedAt: 'desc' }, take: 1 } } },
        cleaning: { include: { damageReports: { select: { backlogItem: { select: { id: true } } } } } },
      },
    });
    if (!workOrder) throw new NotFoundException('OS não encontrada');
    const pendingDamages = workOrder.cleaning?.damageReports.filter((d) => !d.backlogItem).length ?? 0;

    const blockingReasons: string[] = [];

    const active = workOrder.tasks.filter((t) => t.status !== TaskStatus.CANCELLED);
    const unsettled = active.filter((t) => !TASK_STATUSES_SETTLED.includes(t.status));
    const allTasksSettled = active.length > 0 && unsettled.length === 0;

    if (active.length === 0) {
      blockingReasons.push('A OS não tem nenhum serviço registrado');
    } else if (unsettled.length > 0) {
      blockingReasons.push(
        `${unsettled.length} serviço(s) ainda não concluído(s): ${unsettled.map((t) => t.code).join(', ')}`,
      );
    }

    const rejected = active.filter((t) => t.inspections[0]?.result === InspectionResult.REJECTED);
    const notInspected = active.filter((t) => t.inspections.length === 0);
    const allInspectionsApproved = active.length > 0 && rejected.length === 0 && notInspected.length === 0;

    const cleaningDone = workOrder.cleaning?.status === CleaningStatus.DONE;

    const canTechClose = allTasksSettled && workOrder.status !== WorkOrderStatus.RELEASED;

    const releaseBlocking: string[] = [];
    if (!workOrder.techClosedAt) releaseBlocking.push('A OS ainda não foi encerrada tecnicamente');
    if (notInspected.length > 0) {
      releaseBlocking.push(
        `${notInspected.length} serviço(s) sem inspeção: ${notInspected.map((t) => t.code).join(', ')}`,
      );
    }
    if (rejected.length > 0) {
      releaseBlocking.push(
        `${rejected.length} serviço(s) reprovado(s) na inspeção: ${rejected.map((t) => t.code).join(', ')}`,
      );
    }
    if (!cleaningDone) releaseBlocking.push('A limpeza ainda não foi concluída');
    if (pendingDamages > 0) {
      releaseBlocking.push(`${pendingDamages} avaria(s) vista(s) na limpeza aguardando a decisão da Manutenção`);
    }

    const canRelease =
      releaseBlocking.length === 0 && workOrder.status !== WorkOrderStatus.RELEASED;

    return {
      allTasksSettled,
      allInspectionsApproved,
      cleaningDone,
      canTechClose,
      canRelease,
      blockingReasons: canRelease ? [] : [...new Set([...blockingReasons, ...releaseBlocking])],
    };
  }

  async findOne(id: string): Promise<WorkOrderDetail> {
    const workOrder = await this.prisma.workOrder.findUnique({
      where: { id },
      include: {
        vehicle: { select: { code: true, plate: true, technology: true, vehicleClass: true } },
        scheduledMaintenance: { select: { package: { select: { name: true } } } },
        event: {
          select: {
            id: true,
            code: true,
            reportedDescription: true,
            failureModeCode: true,
            subsystemCode: true,
            // Kit corretivo vigente da falha que trouxe o carro (Kaizen 2).
            catalogItem: { select: { description: true, correctiveKits: { where: { isActive: true }, orderBy: { version: 'desc' }, take: 1, include: { items: { include: { material: true } } } } } },
          },
        },
        tasks: {
          orderBy: { code: 'asc' },
          include: {
            specialty: true,
            technician: { select: { name: true } },
            confirmedCatalogItem: true,
            checklistItems: { orderBy: { sequence: 'asc' } },
            inspections: {
              orderBy: { inspectedAt: 'desc' },
              take: 1,
              include: { reasonCode: true },
            },
            materialRequests: {
              where: { status: { not: MaterialRequestStatus.CANCELLED } },
              orderBy: { requestedAt: 'asc' },
              include: { material: { select: { code: true, description: true, unit: true } } },
            },
          },
        },
        cleaning: {
          include: {
            checklistItems: { orderBy: { sequence: 'asc' } },
            damageReports: { orderBy: { createdAt: 'desc' }, include: { backlogItem: { select: { resolvedAt: true } } } },
          },
        },
      },
    });
    if (!workOrder) throw new NotFoundException('OS não encontrada');

    const now = new Date();
    // Só ids reais: uma string vazia aqui vira "UUID inválido" no Postgres.
    const userIds = [...workOrder.tasks.map((t) => t.assignedToId), workOrder.releasedById].filter(
      (v): v is string => Boolean(v),
    );
    const users = userIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(users.map((u) => [u.id, u.name]));

    const [breakdown, gates, minutes] = await Promise.all([
      this.downtime.breakdown(id, now),
      this.evaluateGates(id),
      workOrder.downtimeMinutes !== null
        ? Promise.resolve(workOrder.downtimeMinutes)
        : this.downtime.currentMinutes(id, now),
    ]);

    return {
      id: workOrder.id,
      code: workOrder.code,
      type: workOrder.type,
      status: workOrder.status,
      vehicleId: workOrder.vehicleId,
      vehicleCode: workOrder.vehicle.code,
      vehiclePlate: workOrder.vehicle.plate,
      vehicleClass: workOrder.vehicle.vehicleClass as WorkOrderDetail['vehicleClass'],
      technology: workOrder.vehicle.technology,
      reason: reasonOf(workOrder),
      eventId: workOrder.event?.id ?? null,
      eventCode: workOrder.event?.code ?? null,
      openedAt: workOrder.openedAt.toISOString(),
      estimatedCompletionAt: workOrder.estimatedCompletionAt.toISOString(),
      techClosedAt: workOrder.techClosedAt?.toISOString() ?? null,
      releasedAt: workOrder.releasedAt?.toISOString() ?? null,
      releasedByName: workOrder.releasedById
        ? (nameById.get(workOrder.releasedById) ?? null)
        : null,
      jbWorkOrderNumber: workOrder.jbWorkOrderNumber,
      execution: workOrder.execution as WorkOrderDetail['execution'],
      supplierName: workOrder.supplierName,
      correctiveKit: (() => {
        const kit = workOrder.event?.catalogItem?.correctiveKits[0];
        return kit
          ? { id: kit.id, name: kit.name, items: kit.items.map((i) => ({ materialId: i.materialId, materialCode: i.material.code, materialDescription: i.material.description, unit: i.material.unit, quantity: Number(i.quantity) })) }
          : null;
      })(),
      downtimeMinutes: minutes,
      isOverdue: !workOrder.releasedAt && workOrder.estimatedCompletionAt < now,
      breakdown,
      gates,
      tasks: workOrder.tasks.map((t) => ({
        id: t.id,
        code: t.code,
        description: t.description,
        specialtyId: t.specialtyId,
        specialtyName: t.specialty.name,
        status: t.status,
        assignedToId: t.assignedToId,
        assignedToName: t.assignedToId ? (nameById.get(t.assignedToId) ?? null) : null,
        technicianId: t.technicianId,
        technicianName: t.technician?.name ?? null,
        startedAt: t.startedAt?.toISOString() ?? null,
        finishedAt: t.finishedAt?.toISOString() ?? null,
        confirmedCatalogItemId: t.confirmedCatalogItemId,
        confirmedCause: t.confirmedCatalogItem
          ? `${t.confirmedCatalogItem.code} — ${t.confirmedCatalogItem.description}`
          : null,
        confirmedFailureCode: t.confirmedFailureCode,
        confirmedFailureLabel: describeFailureCode(t.confirmedFailureModeCode, t.confirmedSubsystemCode, t.confirmedPosition),
        reopenedCount: t.reopenedCount,
        openMaterialRequests: t.materialRequests.filter((m) => MATERIAL_STATUSES_BLOCKING.includes(m.status)).length,
        // O S01 de uma OS com evento é o item do evento: o serviço da falha que trouxe o carro.
        isEventItem: Boolean(workOrder.event) && t.code === 'S01',
        materials: t.materialRequests.map((m) => ({
          id: m.id,
          materialCode: m.material.code,
          materialDescription: m.material.description,
          quantity: Number(m.quantity),
          unit: m.material.unit,
          status: m.status,
        })),
        checklist: t.checklistItems.map((c) => ({
          id: c.id,
          sequence: c.sequence,
          description: c.description,
          isChecked: c.isChecked,
          checkedAt: c.checkedAt?.toISOString() ?? null,
          measurement: c.measurement ? Number(c.measurement) : null,
          unit: c.unit,
        })),
        lastInspection: t.inspections[0]
          ? {
              result: t.inspections[0].result,
              inspectedAt: t.inspections[0].inspectedAt.toISOString(),
              note: t.inspections[0].note,
              reasonDescription: t.inspections[0].reasonCode?.description ?? null,
            }
          : null,
      })),
      cleaning: workOrder.cleaning
        ? {
            id: workOrder.cleaning.id,
            status: workOrder.cleaning.status,
            startedAt: workOrder.cleaning.startedAt?.toISOString() ?? null,
            finishedAt: workOrder.cleaning.finishedAt?.toISOString() ?? null,
            checklist: workOrder.cleaning.checklistItems.map((c) => ({
              id: c.id,
              sequence: c.sequence,
              description: c.description,
              isChecked: c.isChecked,
            })),
            damageReports: workOrder.cleaning.damageReports.map((d) => ({
              id: d.id,
              description: d.description,
              createdAt: d.createdAt.toISOString(),
              decision: !d.backlogItem ? ('PENDING' as const) : d.backlogItem.resolvedAt ? ('FIX_NOW' as const) : ('DEFER' as const),
            })),
          }
        : null,
    };
  }

  async list(query: WorkOrderQuery): Promise<Paginated<WorkOrderSummary>> {
    const where: Prisma.WorkOrderWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.vehicleId ? { vehicleId: query.vehicleId } : {}),
      ...(query.onlyOpen
        ? { status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } }
        : {}),
      ...(query.releasing
        ? { status: { in: [WorkOrderStatus.TECH_CLOSED, WorkOrderStatus.IN_INSPECTION, WorkOrderStatus.IN_CLEANING] } }
        : {}),
      ...(query.onlyOverdue ? { releasedAt: null, estimatedCompletionAt: { lt: new Date() } } : {}),
      ...(query.search
        ? {
            OR: [
              { code: { contains: query.search, mode: 'insensitive' } },
              { vehicle: { code: { contains: query.search } } },
              { vehicle: { plate: { contains: query.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.workOrder.findMany({
        where,
        orderBy: workOrderOrderOf(query.sort, query.dir),
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        include: {
          vehicle: { select: { code: true, plate: true, technology: true, vehicleClass: true } },
          tasks: { select: { status: true } },
          scheduledMaintenance: { select: { package: { select: { name: true } } } },
          event: { select: { reportedDescription: true, failureModeCode: true, subsystemCode: true, catalogItem: { select: { description: true } } } },
        },
      }),
      this.prisma.workOrder.count({ where }),
    ]);

    const now = new Date();

    const data = await Promise.all(
      rows.map(async (r) => ({
        id: r.id,
        code: r.code,
        type: r.type,
        status: r.status,
        vehicleCode: r.vehicle.code,
        vehiclePlate: r.vehicle.plate,
        vehicleClass: r.vehicle.vehicleClass as WorkOrderSummary['vehicleClass'],
        technology: r.vehicle.technology,
        reason: reasonOf(r),
        openedAt: r.openedAt.toISOString(),
        estimatedCompletionAt: r.estimatedCompletionAt.toISOString(),
        downtimeMinutes: r.downtimeMinutes ?? (await this.downtime.currentMinutes(r.id, now)),
        isOverdue: !r.releasedAt && r.estimatedCompletionAt < now,
        execution: r.execution as WorkOrderSummary['execution'],
        supplierName: r.supplierName,
        taskCount: r.tasks.length,
        tasksDone: r.tasks.filter((t) => TASK_STATUSES_SETTLED.includes(t.status)).length,
      })),
    );

    return paginate(data, total, { page: query.page, perPage: query.perPage });
  }

  private async requireOpen(id: string) {
    const workOrder = await this.prisma.workOrder.findUnique({
      where: { id },
      include: { vehicle: { select: { code: true } } },
    });
    if (!workOrder) throw new NotFoundException('OS não encontrada');
    if (workOrder.status === WorkOrderStatus.RELEASED) {
      throw new BadRequestException('Esta OS já foi liberada');
    }
    if (workOrder.status === WorkOrderStatus.CANCELLED) {
      throw new BadRequestException('Esta OS foi cancelada');
    }
    return workOrder;
  }

  private async requireTask(id: string) {
    const task = await this.prisma.workOrderTask.findUnique({ where: { id } });
    if (!task) throw new NotFoundException('Sub-OS não encontrada');
    return task;
  }

  private async requireCleaning(workOrderId: string) {
    const cleaning = await this.prisma.cleaning.findUnique({ where: { workOrderId }, include: { workOrder: { select: { status: true } } } });
    if (!cleaning) {
      throw new BadRequestException(
        'A limpeza só é criada no encerramento técnico da OS (portão 1)',
      );
    }
    const inCleaningStage: WorkOrderStatus[] = [WorkOrderStatus.TECH_CLOSED, WorkOrderStatus.IN_INSPECTION, WorkOrderStatus.IN_CLEANING];
    if (!inCleaningStage.includes(cleaning.workOrder.status)) {
      throw new BadRequestException('O carro voltou para a oficina: a limpeza segue depois do novo encerramento');
    }
    return cleaning;
  }
  /**
   * Kaizen 2 — pede ao Estoque o kit corretivo inteiro da falha que trouxe o
   * carro, item a item, em nome da sub-OS. Cada item vira uma solicitação
   * normal (RF-23), que bloqueia a sub-OS até a entrega.
   */
  async requestCorrectiveKit(taskId: string, actorId: string): Promise<WorkOrderDetail> {
    const task = await this.requireTask(taskId);
    const detail = await this.findOne(task.workOrderId);
    if (!detail.correctiveKit) throw new BadRequestException('A falha desta OS não tem kit corretivo cadastrado');
    const existing = await this.prisma.materialRequest.findMany({ where: { workOrderTaskId: taskId }, select: { materialId: true } });
    const already = new Set(existing.map((m) => m.materialId));
    for (const item of detail.correctiveKit.items) {
      if (already.has(item.materialId)) continue;
      await this.materials.request({ workOrderTaskId: taskId, materialId: item.materialId, quantity: item.quantity, blocksTask: true }, actorId);
    }
    await this.audit.write({ actorId, action: 'task.requestKit', entity: 'WorkOrderTask', entityId: taskId, after: { kitId: detail.correctiveKit.id, items: detail.correctiveKit.items.length } });
    return this.findOne(task.workOrderId);
  }

}

function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}` : `${m}min`;

}

/** O motivo da OS em uma linha: a falha do evento (catálogo ou código) ou o pacote da preventiva. */
function reasonOf(wo: {
  type: string;
  event?: { reportedDescription: string | null; failureModeCode: string | null; subsystemCode: string | null; catalogItem?: { description?: string } | null } | null;
  scheduledMaintenance?: { package: { name: string } } | null;
}): string | null {
  if (wo.scheduledMaintenance?.package?.name) return `Preventiva ${wo.scheduledMaintenance.package.name}`;
  const e = wo.event;
  if (!e) return wo.type === 'PREVENTIVE' ? 'Preventiva' : null;
  return e.catalogItem?.description ?? describeFailureCode(e.failureModeCode, e.subsystemCode) ?? e.reportedDescription ?? null;
}

/** Ordem da lista de OS; a abertura é o desempate para a lista não embaralhar entre páginas. */
function workOrderOrderOf(sort: WorkOrderQuery['sort'], d: WorkOrderQuery['dir']): Prisma.WorkOrderOrderByWithRelationInput[] {
  const dir = d ?? 'desc';
  switch (sort) {
    case 'code':
      return [{ code: dir }];
    case 'vehicleCode':
      return [{ vehicle: { code: dir } }, { openedAt: 'desc' }];
    case 'type':
      return [{ type: dir }, { openedAt: 'desc' }];
    case 'status':
      return [{ status: dir }, { openedAt: 'desc' }];
    case 'estimatedCompletionAt':
      return [{ estimatedCompletionAt: dir }, { openedAt: 'desc' }];
    case 'openedAt':
    default:
      return [{ openedAt: dir }, { code: dir }];
  }
}
