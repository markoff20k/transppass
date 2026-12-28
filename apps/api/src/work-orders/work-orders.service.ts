import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  CleaningStatus,
  DowntimeCause,
  EventStatus,
  InspectionResult,
  KitSeparationStatus,
  MaterialRequestStatus,
  QueueStatus,
  ReasonCodeList,
  ScheduleStatus,
  TaskStatus,
  UserRole,
  VehicleStatus,
  WorkOrderStatus,
  WorkOrderType,
  Prisma,
} from '@prisma/client';
import {
  MATERIAL_STATUSES_BLOCKING,
  TASK_STATUSES_SETTLED,
  composeFailureCode,
  failureModesFor,
  subsystemByCode,
  isAwaitingWithdrawal,
  isRequestBlocking,
  describeFailureCode,
  paginate,
  type CancelWorkOrderInput,
  type ChecklistItemInput,
  type CleaningDamageInput,
  type CleaningQueue,
  type CleaningQueueRow,
  type MaintenancePending,
  type MaintenancePendingItem,
  type DamageDecisionInput,
  type CreateTaskInput,
  type EnterWorkOrderInput,
  type FinishTaskInput,
  type InspectionInput,
  type OpenWorkOrderInput,
  type RequestCleaningInput,
  type Paginated,
  type UpdateEstimateInput,
  type UpdateTaskInput,
  type WorkOrderDetail,
  type WorkOrderOpeningCheck,
  type WorkOrderOpeningTask,
  type WorkOrderQuery,
  type WorkOrderSummary,
  subOsNumber,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { DowntimeService } from '../common/downtime.service';
import { NotificationsService } from '../common/notifications.service';
import { QueueService } from '../queue/queue.service';
import { MaterialsService } from '../materials/materials.service';
import { planMatches } from '../scheduling/scheduling.service';
import { nextSequentialCode } from '../common/sequence';
import { holderOf } from '../common/linked-work-order';
import { STAGE_SELECT, stageOf } from '../common/work-order-stage';
import { reasonOf } from '../common/work-order-reason';
import { carSearchWhere, ccoPrefixSearch } from '../common/car-ref';
import { syncVehicleWithWorkOrder } from '../common/vehicle-status';
import { HOLDING_FIRST, isManualWorkOrder, NOT_CLEANING, ROOT_WORK_ORDER } from '../common/manual-work-order';
import { createEventTask } from './event-task';
import { attachEventMaterials } from '../materials/material-request';
import { KIT_ENTITY, KIT_NOT_DELIVERED, closeKitRequestsInTx, lockKitSeparation } from '../materials/kit-separation';
import { partialLinks } from '../materials/partial-delivery';
import { resolveFleetGroup } from '../dashboard/fleet-group';
import { loadTechnicianNames, taskTechnicianIds, technicianFields, technicianNamesOf } from '../common/task-technicians';

/** OS viva: a que segura o carro na garagem e a que só sinaliza o serviço e aguarda a entrada. */
const OPEN_WORK_ORDER = { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] };

/** OS que segura o carro. A que aguarda entrada fica de fora: o carro dela segue rodando. */
const HOLDING_WORK_ORDER = {
  notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY],
};

/** Até o encerramento técnico a OS ainda recebe serviço. */
const RECEIVES_SERVICES: WorkOrderStatus[] = [
  WorkOrderStatus.OPEN,
  WorkOrderStatus.IN_PROGRESS,
  WorkOrderStatus.WAITING_PART,
];

/** Evento à espera de destino: a OS dele nasce na triagem ou no desfecho do atendimento na rua. */
const EVENT_AWAITING_DESTINATION = [
  EventStatus.REGISTERED,
  EventStatus.IN_TRIAGE,
  EventStatus.FIELD_SERVICE,
  EventStatus.RECALLED,
];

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

  /**
   * O que a tela "Nova OS" precisa saber do carro antes de sinalizar. A mesma
   * leitura serve à tela e à abertura, para a tela nunca prometer o que a API
   * vai recusar.
   *
   * A OS aberta à mão só sinaliza a necessidade: o carro continua rodando até a
   * entrada na garagem. Por isso só o carro inativo impede a abertura. As OS
   * que o carro já tem e a parada preventiva programada viram aviso, não trava.
   */
  private async openingState(db: Prisma.TransactionClient, vehicleId: string): Promise<Omit<WorkOrderOpeningCheck, 'tasks'>> {
    const vehicle = await db.vehicle.findUnique({
      where: { id: vehicleId },
      select: { id: true, code: true, isActive: true },
    });
    if (!vehicle) throw new NotFoundException('Carro não encontrado');

    const openWorkOrders = await db.workOrder.findMany({
      where: { vehicleId, status: OPEN_WORK_ORDER, ...ROOT_WORK_ORDER },
      orderBy: { openedAt: 'desc' },
      select: {
        id: true,
        code: true,
        status: true,
        type: true,
        tasks: { select: { code: true, description: true } },
        scheduledMaintenance: { select: { package: { select: { name: true } } } },
        event: { select: { reportedDescription: true, failureModeCode: true, subsystemCode: true, catalogItem: { select: { description: true } } } },
      },
    });
    const openSchedule = await db.scheduledMaintenance.findFirst({
      where: { vehicleId, status: { in: [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED] } },
      orderBy: { plannedDate: 'asc' },
      select: { package: { select: { name: true } } },
    });

    return {
      vehicleId: vehicle.id,
      vehicleCode: vehicle.code,
      blocker: vehicle.isActive ? null : 'Carro inativo não aceita OS',
      openWorkOrders: openWorkOrders.map((w) => ({ id: w.id, code: w.code, status: w.status, reason: reasonOf(w) })),
      scheduledPreventive: openSchedule
        ? `O carro tem a parada preventiva ${openSchedule.package.name} programada: a preventiva do plano entra pela tela Preventiva, em "Dar entrada na garagem"`
        : null,
    };
  }

  /** A tela "Nova OS" pergunta, antes de enviar, o que o carro já tem e que tarefas ele aceita. */
  async openingCheck(vehicleId: string): Promise<WorkOrderOpeningCheck> {
    const state = await this.openingState(this.prisma, vehicleId);
    return { ...state, tasks: await this.openingTasks(vehicleId) };
  }

  /**
   * As tarefas do cadastro (Planos) que servem ao carro: as do plano dele, uma
   * vez cada, porque a mesma tarefa se repete nos pacotes do plano. Sem plano
   * para o modelo, valem as dos planos ativos da tecnologia do carro.
   */
  private async openingTasks(vehicleId: string): Promise<WorkOrderOpeningTask[]> {
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id: vehicleId },
      select: { technology: true, model: true, manufacturer: true },
    });
    if (!vehicle) throw new NotFoundException('Carro não encontrado');

    const plans = await this.prisma.maintenancePlan.findMany({
      where: { isActive: true, technology: vehicle.technology },
      select: { id: true, technology: true, vehicleModel: true, manufacturer: true },
    });
    const plan = planMatches(vehicle, plans);
    const rows = await this.prisma.maintenanceTask.findMany({
      where: { package: { planId: { in: plan ? [plan.id] : plans.map((p) => p.id) } } },
      orderBy: [{ package: { intervalKm: 'asc' } }, { code: 'asc' }],
      select: {
        id: true,
        code: true,
        description: true,
        section: true,
        equipmentCondition: true,
        specialty: { select: { name: true } },
      },
    });

    const seen = new Set<string>();
    const tasks: WorkOrderOpeningTask[] = [];
    for (const r of rows) {
      const key = `${r.description.trim().toLowerCase()}|${(r.equipmentCondition ?? '').trim().toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      tasks.push({
        id: r.id,
        code: r.code,
        description: r.description,
        section: r.section,
        specialtyName: r.specialty?.name ?? null,
        equipmentCondition: r.equipmentCondition,
      });
    }
    // Por seção do plano e, dentro dela, pelo nome; tarefa sem seção vai para o fim.
    return tasks.sort(
      (a, b) =>
        Number(a.section === null) - Number(b.section === null) ||
        (a.section ?? '').localeCompare(b.section ?? '', 'pt-BR') ||
        a.description.localeCompare(b.description, 'pt-BR'),
    );
  }

  /** Serviço sem especialidade no cadastro parte da mecânica (a mesma partida da OS de evento). */
  private async defaultSpecialtyId(): Promise<string> {
    const fallback =
      (await this.prisma.specialty.findUnique({ where: { code: 'MEC' }, select: { id: true } })) ??
      (await this.prisma.specialty.findFirst({ orderBy: { code: 'asc' }, select: { id: true } }));
    if (!fallback) throw new BadRequestException('Cadastre uma especialidade antes de abrir a OS');
    return fallback.id;
  }

  /**
   * O serviço que vira o S01. As tarefas do cadastro (Planos) são a sugestão:
   * a escolhida precisa ser de um plano ativo e da tecnologia do carro, e leva
   * a especialidade do cadastro. O que foi digitado e não está no cadastro vale
   * como está, na especialidade de partida.
   */
  private async openingService(
    input: OpenWorkOrderInput,
    technology: string,
  ): Promise<{ taskId: string | null; taskCode: string | null; description: string; specialtyId: string }> {
    if (!input.maintenanceTaskId) {
      if (!input.description) throw new BadRequestException('Informe o serviço a executar');
      return { taskId: null, taskCode: null, description: input.description, specialtyId: await this.defaultSpecialtyId() };
    }

    const task = await this.prisma.maintenanceTask.findUnique({
      where: { id: input.maintenanceTaskId },
      select: {
        id: true,
        code: true,
        description: true,
        specialtyId: true,
        package: { select: { plan: { select: { isActive: true, technology: true } } } },
      },
    });
    if (!task) throw new BadRequestException('Tarefa não encontrada no cadastro');
    if (!task.package.plan.isActive || task.package.plan.technology !== technology) {
      throw new BadRequestException('A tarefa escolhida não é do plano deste carro');
    }
    return {
      taskId: task.id,
      taskCode: task.code,
      description: task.description,
      specialtyId: task.specialtyId ?? (await this.defaultSpecialtyId()),
    };
  }

  /**
   * RF-17 — abertura manual ("Nova OS"). A OS do evento nasce na triagem e a da
   * preventiva do plano na entrada da parada; esta é a OS avulsa, sem evento:
   * não conta como falha no MKBF e só sinaliza a necessidade. Nasce aguardando
   * a entrada, com o serviço como S01, e o carro continua rodando: sem fila e
   * sem previsão, que começam em "Iniciar atuação" (enter). Relógio de
   * indisponibilidade ela não tem nunca: o carro não conta como parado por ela.
   * O carro pode ter outras OS, na garagem ou sinalizadas: nada disso trava.
   */
  async open(input: OpenWorkOrderInput, actorId: string): Promise<WorkOrderDetail> {
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id: input.vehicleId },
      select: { isActive: true, technology: true },
    });
    if (!vehicle) throw new NotFoundException('Carro não encontrado');
    if (!vehicle.isActive) throw new BadRequestException('Carro inativo não aceita OS');
    const service = await this.openingService(input, vehicle.technology);

    const workOrder = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const created = await tx.workOrder.create({
        data: {
          code: await nextSequentialCode(tx, 'workOrder', 'OS'),
          vehicleId: input.vehicleId,
          type: input.type,
          status: WorkOrderStatus.AWAITING_ENTRY,
          // Enquanto aguarda, a abertura é o momento do sinal; a entrada na garagem
          // zera o openedAt, e o signalledAt guarda quando a necessidade foi vista.
          openedAt: now,
          signalledAt: now,
          jbWorkOrderNumber: input.jbWorkOrderNumber,
          createdById: actorId,
        },
      });

      // A OS chega à oficina com o serviço já registrado (S01), como a OS de evento.
      await tx.workOrderTask.create({
        data: { workOrderId: created.id, code: 'S01', specialtyId: service.specialtyId, description: service.description },
      });

      return created;
    });

    await this.audit.write({
      actorId,
      action: 'workOrder.open',
      entity: 'WorkOrder',
      entityId: workOrder.id,
      after: {
        code: workOrder.code,
        type: input.type,
        vehicleId: input.vehicleId,
        manual: true,
        status: WorkOrderStatus.AWAITING_ENTRY,
        description: service.description,
        ...(service.taskId ? { maintenanceTaskId: service.taskId, maintenanceTaskCode: service.taskCode } : {}),
      },
    });

    return this.findOne(workOrder.id);
  }

  // --- OS sinalizada: entrada na garagem, cancelamento e incorporação --------

  /**
   * O que a entrada na garagem encontra no carro. O relógio é único (RN-02):
   * com outra OS já segurando o carro, o serviço se junta a ela (merge) em vez
   * de abrir um segundo relógio. E o evento à espera de destino traz o carro
   * pela triagem ou pelo desfecho do atendimento na rua; a OS dele nasce lá.
   */
  private async entryState(db: Prisma.TransactionClient, vehicleId: string): Promise<NonNullable<WorkOrderDetail['entry']>> {
    const vehicle = await db.vehicle.findUnique({ where: { id: vehicleId }, select: { isActive: true } });
    // A OS ligada (limpeza do encerramento, preventiva encaixada) não segura o carro: a origem segura.
    const holding = await db.workOrder.findFirst({
      where: { vehicleId, status: HOLDING_WORK_ORDER, ...ROOT_WORK_ORDER },
      orderBy: HOLDING_FIRST,
      select: { id: true, code: true, status: true, signalledAt: true, eventId: true, event: { select: { code: true } } },
    });
    const openEvent = holding
      ? null
      : await db.failureEvent.findFirst({
          where: { vehicleId, status: { in: EVENT_AWAITING_DESTINATION } },
          orderBy: { reportedAt: 'desc' },
          select: { code: true, status: true },
        });
    const canReceiveServices = holding ? RECEIVES_SERVICES.includes(holding.status) : false;

    let blocker: string | null = null;
    if (!vehicle?.isActive) blocker = 'Carro inativo não recebe atuação';
    else if (holding) {
      // A OS aberta à mão em atuação não põe o carro em manutenção: o texto diz só que ela está em atuação.
      const where = isManualWorkOrder(holding) ? `O carro já tem a ${holding.code} em atuação` : `O carro já está em manutenção pela ${holding.code}`;
      blocker = canReceiveServices
        ? `${where}: junte esta OS a ela`
        : `${where}, que não recebe mais serviço: aguarde a liberação dela`;
    } else if (openEvent) {
      blocker =
        openEvent.status === EventStatus.FIELD_SERVICE
          ? `O carro tem o evento ${openEvent.code} em atendimento na rua: a atuação começa depois do desfecho do atendimento`
          : `O carro tem o evento ${openEvent.code} aguardando triagem: é a triagem que traz o carro para a garagem`;
    }

    return {
      activeWorkOrder: holding ? { id: holding.id, code: holding.code, eventCode: holding.event?.code ?? null, canReceiveServices } : null,
      blocker,
    };
  }

  /**
   * Entrada, cancelamento e incorporação disputam a mesma OS sinalizada: travam
   * o carro até o fim da transação e leem a OS depois da trava, para a segunda
   * ação já encontrar o que a primeira fez. É a mesma trava da entrada da parada
   * preventiva, então as duas portas da garagem se enfileiram no mesmo carro.
   */
  private async lockAwaitingEntry(tx: Prisma.TransactionClient, id: string, alreadyEntered: string) {
    const found = await tx.workOrder.findUnique({ where: { id }, select: { vehicleId: true } });
    if (!found) throw new NotFoundException('OS não encontrada');
    await tx.$queryRaw`SELECT id FROM vehicles WHERE id = ${found.vehicleId}::uuid FOR UPDATE`;

    const workOrder = await tx.workOrder.findUnique({ where: { id }, include: { vehicle: { select: { code: true } } } });
    if (!workOrder) throw new NotFoundException('OS não encontrada');
    if (workOrder.status === WorkOrderStatus.CANCELLED) throw new BadRequestException('Esta OS foi cancelada');
    if (workOrder.status !== WorkOrderStatus.AWAITING_ENTRY) throw new BadRequestException(alreadyEntered);
    // Ficha de evento ou de preventiva que aguarda entrada é o carro que saiu para rodar pela
    // Garagem (caixinha O): já tem serviço, peça e horas paradas. Não se cancela, não se junta
    // e não entra por aqui; a volta é pela própria Garagem, que mantém o relógio e a fila.
    if (workOrder.signalledAt == null) {
      throw new BadRequestException('O carro desta ficha saiu para rodar pela Garagem. Quando ele voltar, desmarque a caixinha O na Garagem.');
    }
    return workOrder;
  }

  /**
   * "Iniciar atuação": a oficina assume a OS sinalizada. Começam a previsão de
   * conclusão (RN-03) e a vez na fila; a abertura da OS passa a ser este
   * momento, e o sinal fica guardado em signalledAt. O carro não conta como
   * parado: pode estar no estacionamento ou rodando, então não há relógio de
   * indisponibilidade nem mudança no status do carro (manual-work-order.ts).
   */
  async enter(id: string, input: EnterWorkOrderInput, actorId: string): Promise<WorkOrderDetail> {
    // RN-03 — a previsão é compromisso de entrega: no passado, a OS já entraria atrasada.
    if (input.estimatedCompletionAt.getTime() <= Date.now()) {
      throw new BadRequestException('A previsão de conclusão precisa ser depois de agora');
    }

    const entered = await this.prisma.$transaction(async (tx) => {
      const workOrder = await this.lockAwaitingEntry(tx, id, 'A atuação desta OS já começou');
      const state = await this.entryState(tx, workOrder.vehicleId);
      if (state.blocker) throw new BadRequestException(state.blocker);

      // Peça pedida antes da entrada e já dada como em falta: a OS entra
      // esperando por ela.
      const missingParts = await tx.materialRequest.count({
        where: { workOrderId: id, status: MaterialRequestStatus.WAITING_PART },
      });
      const status = missingParts > 0 ? WorkOrderStatus.WAITING_PART : WorkOrderStatus.OPEN;
      const now = new Date();

      await tx.workOrder.update({
        where: { id },
        data: { status, openedAt: now, estimatedCompletionAt: input.estimatedCompletionAt },
      });

      // Entra atrás de toda quebra (socorro/PAM e corretivo comum), seja qual for o
      // tipo: a avulsa não tem janela agendada. A ordem se muda à mão em Garagem / Fila.
      await this.queue.enqueue(tx, {
        vehicleId: workOrder.vehicleId,
        workOrderId: id,
        criticality: this.queue.criticalityFor({ manual: true }),
        isFastTrack: false,
      });

      return { status, signalledAt: workOrder.signalledAt ?? workOrder.openedAt, enteredAt: now };
    });

    await this.audit.write({
      actorId,
      action: 'workOrder.enter',
      entity: 'WorkOrder',
      entityId: id,
      before: { status: WorkOrderStatus.AWAITING_ENTRY, signalledAt: entered.signalledAt },
      after: { status: entered.status, enteredAt: entered.enteredAt, estimatedCompletionAt: input.estimatedCompletionAt },
    });

    return this.findOne(id);
  }

  /**
   * Só a OS que ainda aguarda entrada pode ser cancelada: o carro nunca parou
   * por ela, então não há relógio, fila nem estado do carro a desfazer. Depois
   * da entrada, o serviço se encerra pela liberação.
   */
  async cancel(id: string, input: CancelWorkOrderInput, actorId: string): Promise<WorkOrderDetail> {
    await this.prisma.$transaction(async (tx) => {
      await this.lockAwaitingEntry(
        tx,
        id,
        'A atuação desta OS já começou e ela não pode mais ser cancelada: o serviço se encerra pela liberação',
      );
      const now = new Date();
      await tx.workOrder.update({
        where: { id },
        data: { status: WorkOrderStatus.CANCELLED, cancelledAt: now, cancelReason: input.reason },
      });
      await tx.workOrderTask.updateMany({
        where: { workOrderId: id, status: { not: TaskStatus.CANCELLED } },
        data: { status: TaskStatus.CANCELLED },
      });
      // O que foi pedido ao Estoque para ela deixa de ser esperado, inclusive o
      // "a retirar": a peça não chegou a sair do almoxarifado.
      await tx.partWaiting.updateMany({
        where: { resolvedAt: null, materialRequest: { workOrderId: id, status: { in: [...MATERIAL_STATUSES_BLOCKING] } } },
        data: { resolvedAt: now },
      });
      await tx.materialRequest.updateMany({
        where: { workOrderId: id, status: { in: [...MATERIAL_STATUSES_BLOCKING] } },
        data: { status: MaterialRequestStatus.CANCELLED },
      });
    });

    await this.audit.write({
      actorId,
      action: 'workOrder.cancel',
      entity: 'WorkOrder',
      entityId: id,
      before: { status: WorkOrderStatus.AWAITING_ENTRY },
      after: { status: WorkOrderStatus.CANCELLED, reason: input.reason },
    });

    return this.findOne(id);
  }

  /**
   * "Executar junto": o carro já está na garagem por outra OS, e o serviço
   * sinalizado se junta a ela em vez de abrir um segundo relógio (RN-02). Os
   * serviços mudam de OS com tudo o que já têm (técnico, checklist, pedido de
   * material) e ganham a numeração seguinte da OS que os recebe; a sinalizada
   * fica cancelada, apontando para onde foi. Devolve a OS que recebeu.
   */
  async merge(id: string, actorId: string): Promise<WorkOrderDetail> {
    const merged = await this.prisma.$transaction(async (tx) => {
      const signalled = await this.lockAwaitingEntry(tx, id, 'A atuação desta OS já começou');
      // Junta na OS que segura o carro, nunca na ligada (limpeza, preventiva encaixada).
      const target = await tx.workOrder.findFirst({
        where: { vehicleId: signalled.vehicleId, status: HOLDING_WORK_ORDER, ...ROOT_WORK_ORDER },
        orderBy: HOLDING_FIRST,
        select: { id: true, code: true, status: true, type: true },
      });
      if (!target) throw new BadRequestException('O carro não tem OS em atuação: inicie a atuação nesta OS');
      if (target.type === 'CLEANING' && target.status === WorkOrderStatus.IN_CLEANING) {
        throw new BadRequestException(`O carro está na limpeza ${target.code}: depois da liberação, inicie a atuação nesta OS`);
      }
      if (!RECEIVES_SERVICES.includes(target.status)) {
        throw new BadRequestException(`A ${target.code} já foi encerrada tecnicamente e não recebe mais serviço`);
      }

      const tasks = await tx.workOrderTask.findMany({
        where: { workOrderId: id, status: { not: TaskStatus.CANCELLED } },
        orderBy: { code: 'asc' },
        select: { id: true, code: true },
      });
      const count = await tx.workOrderTask.count({ where: { workOrderId: target.id } });
      const moved: { from: string; to: string }[] = [];
      for (const [index, task] of tasks.entries()) {
        const code = `S${String(count + index + 1).padStart(2, '0')}`;
        await tx.workOrderTask.update({ where: { id: task.id }, data: { workOrderId: target.id, code } });
        moved.push({ from: task.code, to: code });
      }
      await tx.materialRequest.updateMany({
        where: { workOrderId: id, workOrderTaskId: { in: tasks.map((t) => t.id) } },
        data: { workOrderId: target.id },
      });

      // Serviço que chega com peça em falta segura a OS que o recebe, como
      // seguraria se a falta fosse apontada nela.
      const missingParts = await tx.materialRequest.count({
        where: { workOrderId: target.id, status: MaterialRequestStatus.WAITING_PART },
      });
      if (missingParts > 0 && target.status !== WorkOrderStatus.WAITING_PART) {
        await tx.workOrder.update({ where: { id: target.id }, data: { status: WorkOrderStatus.WAITING_PART } });
        await this.downtime.switchCause(tx, target.id, DowntimeCause.MATERIAL);
        await syncVehicleWithWorkOrder(tx, target.id);
      }

      await tx.workOrder.update({
        where: { id },
        data: { status: WorkOrderStatus.CANCELLED, cancelledAt: new Date(), cancelReason: `Incorporada à ${target.code}` },
      });

      return { target, moved };
    });

    await this.audit.write({
      actorId,
      action: 'workOrder.merge',
      entity: 'WorkOrder',
      entityId: id,
      before: { status: WorkOrderStatus.AWAITING_ENTRY },
      after: { status: WorkOrderStatus.CANCELLED, intoWorkOrderId: merged.target.id, intoWorkOrderCode: merged.target.code, tasks: merged.moved },
    });

    return this.findOne(merged.target.id);
  }

  /** RN-03 — a previsão pode mudar, mas nunca some, e o Plantão fica sabendo. */
  async updateEstimate(
    id: string,
    input: UpdateEstimateInput,
    actorId: string,
  ): Promise<WorkOrderDetail> {
    const before = await this.requireEntered(id);

    await this.prisma.$transaction(async (tx) => {
      await tx.workOrder.update({
        where: { id },
        data: {
          estimatedCompletionAt: input.estimatedCompletionAt,
          ...(input.execution ? { execution: input.execution, supplierName: input.execution === 'THIRD_PARTY' ? (input.supplierName ?? before.supplierName) : null } : {}),
        },
      });
      // A preventiva encaixada (OS ligada) sai junto: acompanha a previsão da OS que segura o carro.
      await tx.workOrder.updateMany({
        where: { originWorkOrderId: id, type: 'PREVENTIVE', status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } },
        data: { estimatedCompletionAt: input.estimatedCompletionAt },
      });
      await this.notifications.notifyForecastChange(
        tx,
        before.vehicle.ccoPrefix ?? before.vehicle.code,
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
    const workOrder = await this.requireEntered(id);
    if (workOrder.originWorkOrderId) {
      throw new BadRequestException('Esta OS é ligada a outra: o atendimento do carro começa pela OS de origem');
    }
    if (workOrder.status !== WorkOrderStatus.OPEN && !(await this.stuckInQueue(workOrder))) {
      throw new BadRequestException('A OS já está em atendimento');
    }
    await this.prisma.$transaction(async (tx) => {
      await createEventTask(tx, workOrder.id);
      // Peças da triagem que passaram para a OS antes de ela ter serviço ganham o S01 agora.
      await attachEventMaterials(tx, workOrder.id);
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

  /**
   * OS "em execução" com o carro ainda esperando na fila: a peça chegou para uma OS
   * que entrou na garagem já aguardando peça, antes de a chegada devolver a OS para
   * a fila. Iniciar o serviço de novo é o que tira o carro de lá.
   */
  private async stuckInQueue(workOrder: { id: string; status: WorkOrderStatus }): Promise<boolean> {
    if (workOrder.status !== WorkOrderStatus.IN_PROGRESS) return false;
    const entry = await this.prisma.queueEntry.findFirst({ where: { workOrderId: workOrder.id }, select: { status: true } });
    return entry?.status === QueueStatus.WAITING;
  }

  /**
   * OS em execução, relógio em "execução", carro "em serviço", fila em atendimento.
   * A OS aberta à mão não mexe no carro: ele não conta como parado por ela.
   */
  private async startExecution(tx: Prisma.TransactionClient, workOrderId: string, vehicleId: string): Promise<void> {
    const wo = await tx.workOrder.update({
      where: { id: workOrderId },
      data: { status: WorkOrderStatus.IN_PROGRESS },
      select: { signalledAt: true, eventId: true },
    });
    await this.downtime.switchCause(tx, workOrderId, DowntimeCause.EXECUTION);
    if (!isManualWorkOrder(wo)) {
      await tx.vehicle.update({ where: { id: vehicleId }, data: { status: VehicleStatus.IN_MAINTENANCE } });
    }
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
    if (workOrder.originWorkOrderId && workOrder.type === 'CLEANING') {
      throw new BadRequestException('A OS de limpeza não recebe serviço: lance o serviço na OS de origem');
    }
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
          ...technicianFields(input.technicianId ? [input.technicianId] : []),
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
    if (workOrder.originWorkOrderId) throw new BadRequestException('Esta OS é ligada a outra e não tem evento próprio');
    if (workOrder.status === WorkOrderStatus.TECH_CLOSED) {
      throw new BadRequestException('A OS já foi encerrada tecnicamente');
    }
    const created = await this.prisma.$transaction(async (tx) => {
      const made = await createEventTask(tx, workOrderId);
      // Peças da triagem que passaram para a OS antes de ela ter serviço ganham o S01 agora.
      if (made) await attachEventMaterials(tx, workOrderId);
      return made;
    });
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
    // A lista inteira de mecânicos (Garagem) ou um mecânico só (tela da OS, que troca todos por ele).
    const ids = input.technicianIds ?? (input.technicianId !== undefined ? (input.technicianId ? [input.technicianId] : []) : undefined);
    // Só quem entra agora precisa estar ativo; quem já estava no serviço pode ter sido desativado depois.
    const joining = [...new Set(ids ?? [])].filter((id) => !taskTechnicianIds(task).includes(id));
    if (joining.length) {
      const active = await this.prisma.technician.count({ where: { id: { in: joining }, isActive: true } });
      if (active !== joining.length) throw new BadRequestException('Mecânico inválido ou inativo');
    }
    await this.prisma.workOrderTask.update({
      where: { id: taskId },
      data: {
        ...(ids !== undefined ? technicianFields(ids) : {}),
        ...(input.specialtyId ? { specialtyId: input.specialtyId } : {}),
      },
    });
    await this.audit.write({
      actorId,
      action: 'task.update',
      entity: 'WorkOrderTask',
      entityId: taskId,
      before: { technicianId: task.technicianId, technicianIds: taskTechnicianIds(task), specialtyId: task.specialtyId },
      after: { ...input },
    });
    return this.findOne(task.workOrderId);
  }

  async startTask(taskId: string, actorId: string): Promise<WorkOrderDetail> {
    const task = await this.requireTask(taskId);
    if (task.status === TaskStatus.BLOCKED_BY_MATERIAL) {
      throw new BadRequestException('Serviço parado por material: aguarde a entrega');
    }
    const own = await this.requireEntered(task.workOrderId);
    // Serviço da OS ligada (preventiva encaixada): o carro, a fila e o relógio são da OS de origem,
    // que anda como andava quando o passo era sub-OS dela. A ligada passa a "em execução".
    const workOrder = own.originWorkOrderId ? await this.requireEntered(own.originWorkOrderId) : own;
    const stuck = await this.stuckInQueue(workOrder);

    await this.prisma.$transaction(async (tx) => {
      if (own.id !== workOrder.id && own.status === WorkOrderStatus.OPEN) {
        await tx.workOrder.update({ where: { id: own.id }, data: { status: WorkOrderStatus.IN_PROGRESS } });
      }
      await tx.workOrderTask.update({
        where: { id: taskId },
        data: {
          status: TaskStatus.IN_PROGRESS,
          // Pendente já com início é o serviço reprovado na inspeção: o retrabalho é uma execução nova
          // (o fim também foi apagado na reprovação), e o "em execução há" da garagem conta dela.
          startedAt: task.status === TaskStatus.PENDING && task.startedAt ? new Date() : (task.startedAt ?? new Date()),
          assignedToId: task.assignedToId ?? actorId,
        },
      });
      // Começar o serviço com o carro ainda na fila tira o carro da fila: o relógio passa a execução.
      if (workOrder.status === WorkOrderStatus.OPEN || stuck) await this.startExecution(tx, workOrder.id, workOrder.vehicleId);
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
    // Marcar item já é executar: a OS que só sinaliza (ou foi cancelada) não tem checklist a marcar.
    await this.requireExecuted(item.task.workOrderId);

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
    await this.requireEntered(task.workOrderId);

    const pendingChecklist = await this.prisma.taskChecklistItem.count({
      where: { taskId, isChecked: false },
    });
    if (pendingChecklist > 0) {
      throw new BadRequestException(pendingChecklist === 1 ? 'Falta 1 item do checklist' : `Faltam ${pendingChecklist} itens do checklist`);
    }

    // Só o pedido que segura o serviço impede a conclusão; o "a retirar" fica
    // como pendência do almoxarifado.
    const blocking = await this.prisma.materialRequest.count({
      where: { workOrderTaskId: taskId, blocksTask: true, status: { in: [...MATERIAL_STATUSES_BLOCKING] } },
    });
    if (blocking > 0) {
      throw new BadRequestException(blocking === 1 ? 'Há 1 solicitação de material em aberto' : `Há ${blocking} solicitações de material em aberto`);
    }

    const catalogItem = input.confirmedCatalogItemId
      ? await this.prisma.failureCatalogItem.findUnique({ where: { id: input.confirmedCatalogItemId } })
      : null;
    if (input.confirmedCatalogItemId && !catalogItem) throw new BadRequestException('Causa constatada inválida');

    // Constatação no código composto — explícita ou herdada do atalho do catálogo.
    const subsystemCode = input.confirmedSubsystemCode ?? catalogItem?.subsystemCode ?? null;
    let modeCode = input.confirmedFailureModeCode ?? catalogItem?.failureModeCode ?? null;
    if (input.confirmedFoundCode) {
      const known = await this.prisma.transppassCode.count({ where: { kind: 'CONSTATADO', code: input.confirmedFoundCode } });
      if (!known) throw new BadRequestException('Defeito constatado inválido');
      // Escolhido o defeito da tabela da Transppass sem o modo: vale o modo alegado no evento (se
      // servir para o sistema) ou "inoperante". O MKBF segue pelo modo.
      if (!modeCode) {
        const wo = await this.prisma.workOrder.findUnique({ where: { id: task.workOrderId }, select: { event: { select: { failureModeCode: true } } } });
        const alleged = wo?.event?.failureModeCode ?? null;
        const systemCode = subsystemByCode(subsystemCode)?.systemCode ?? null;
        modeCode = alleged && failureModesFor(systemCode).some((m) => m.code === alleged) ? alleged : 'IN';
      }
    }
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
        ...(input.confirmedFoundCode ? { confirmedFoundCode: input.confirmedFoundCode } : {}),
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
    const target = await this.requireEntered(id);
    if (target.originWorkOrderId) {
      throw new BadRequestException('Esta OS é ligada a outra: ela se encerra junto com a OS de origem');
    }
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
      // Ela vira uma OS de limpeza própria, ligada a esta: o registro da limpeza (checklist,
      // avarias, horários) segue preso a esta OS, que segura o carro e corre o relógio.
      const existing = await tx.cleaning.findUnique({ where: { workOrderId: id } });
      if (!existing) {
        const now = new Date();
        const cleaningOrder = await tx.workOrder.create({
          data: {
            code: await nextSequentialCode(tx, 'workOrder', 'OS'),
            vehicleId: target.vehicleId,
            type: 'CLEANING',
            status: WorkOrderStatus.OPEN,
            openedAt: now,
            // Sem serviço para a oficina: nasce encerrada tecnicamente, pronta para a limpeza.
            techClosedAt: now,
            createdById: actorId,
            originWorkOrderId: id,
          },
        });
        await tx.cleaning.create({
          data: {
            workOrderId: id,
            cleaningWorkOrderId: cleaningOrder.id,
            checklistItems: {
              create: CLEANING_CHECKLIST.map((description, index) => ({
                sequence: index + 1,
                description,
              })),
            },
          },
        });
      }
      // A Limpeza fica sabendo pela pendência "Carro esperando limpeza".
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
    // Sub-OS cancelada também conta como "assentada": sem esta trava, reprovar revivia a OS cancelada.
    if (task.status === TaskStatus.CANCELLED) throw new BadRequestException('Este serviço foi cancelado');
    await this.requireExecuted(task.workOrderId);
    if (!TASK_STATUSES_SETTLED.includes(task.status)) {
      throw new BadRequestException('Só é possível inspecionar serviço concluído');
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
        // encerrada tecnicamente — o portão 1 volta a ficar fechado. No serviço da OS ligada
        // (preventiva encaixada), a OS que segura o carro volta junto, como voltava antes.
        const holderId = await holderOf(tx, task.workOrderId);
        await tx.workOrder.updateMany({
          where: { id: { in: [...new Set([task.workOrderId, holderId])] } },
          data: { status: WorkOrderStatus.IN_PROGRESS, techClosedAt: null },
        });
        await this.downtime.switchCause(tx, task.workOrderId, DowntimeCause.EXECUTION);
        await syncVehicleWithWorkOrder(tx, task.workOrderId);
        // A Manutenção fica sabendo pela pendência "Serviço reprovado a refazer".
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
    await this.prisma.$transaction((tx) => this.beginCleaning(tx, cleaning, cleaning.workOrderId, actorId));
    return this.findOne(workOrderId);
  }

  /** Limpeza em andamento: a OS, o relógio (causa limpeza) e o carro acompanham. */
  private async beginCleaning(
    tx: Prisma.TransactionClient,
    cleaning: { id: string; startedAt: Date | null; cleaningWorkOrderId?: string | null },
    workOrderId: string,
    actorId: string,
  ): Promise<void> {
    // A OS de limpeza ligada acompanha: "em limpeza".
    if (cleaning.cleaningWorkOrderId) {
      await tx.workOrder.update({ where: { id: cleaning.cleaningWorkOrderId }, data: { status: WorkOrderStatus.IN_CLEANING } });
    }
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
        // A OS que aguarda entrada não é pendência da oficina: o carro dela está rodando.
        where: { status: HOLDING_WORK_ORDER },
        include: {
          vehicle: { select: { id: true, code: true } },
          tasks: {
            where: { status: { not: TaskStatus.CANCELLED } },
            orderBy: { code: 'asc' },
            include: {
              inspections: { orderBy: { inspectedAt: 'desc' }, take: 1, include: { reasonCode: { select: { description: true } } } },
              materialRequests: {
                where: { blocksTask: true, status: { in: [...MATERIAL_STATUSES_BLOCKING] } },
                include: { material: { select: { description: true } } },
              },
            },
          },
          cleaning: { include: { damageReports: { orderBy: { createdAt: 'asc' }, include: { backlogItem: { select: { id: true } } } } } },
          origin: { select: { techClosedAt: true } },
          // Os serviços da preventiva encaixada (OS ligada) seguram a origem: entram no "encerrar" e no "liberar".
          linked: {
            where: { type: 'PREVENTIVE', status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } },
            select: {
              tasks: {
                where: { status: { not: TaskStatus.CANCELLED } },
                select: { status: true, finishedAt: true, inspections: { orderBy: { inspectedAt: 'desc' }, take: 1, select: { result: true } } },
              },
            },
          },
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
      // OS ligada: a de limpeza já aparece pela origem (a limpeza é registrada nela); a preventiva
      // encaixada só traz as pendências dos serviços dela, como quando eles eram sub-OS da origem.
      const linkedOrder = Boolean(wo.originWorkOrderId);
      if (linkedOrder && wo.type === 'CLEANING') continue;
      const manual = isManualWorkOrder(wo);
      const base = { vehicleId: wo.vehicle.id, vehicleCode: wo.vehicle.code, workOrderId: wo.id, workOrderCode: wo.code, isManual: manual };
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
          items.push({ ...base, id: `unassigned:${t.id}`, kind: 'unassigned', severity: 'info', title: `${t.code} sem mecânico definido`, detail: t.description, since: wo.openedAt.toISOString() });
        }
        // Na preventiva encaixada, o encerramento que abre a inspeção é o da OS de origem.
        const closedAt = wo.techClosedAt ?? wo.origin?.techClosedAt ?? null;
        if (closedAt && TASK_STATUSES_SETTLED.includes(t.status) && t.status !== TaskStatus.APPROVED && t.inspections[0]?.result !== InspectionResult.APPROVED) {
          items.push({ ...base, id: `inspection:${t.id}`, kind: 'inspection', severity: 'info', title: `${t.code} esperando a inspeção`, detail: t.description, since: (t.finishedAt ?? closedAt).toISOString() });
        }
      }
      if (linkedOrder) continue;
      if (wo.estimatedCompletionAt && wo.estimatedCompletionAt < now) {
        const late = hoursSince(wo.estimatedCompletionAt);
        items.push({ ...base, id: `overdue:${wo.id}`, kind: 'overdue', severity: late >= 24 ? 'critical' : 'warning', title: 'Previsão de conclusão vencida', detail: `Era para terminar em ${wo.estimatedCompletionAt.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })}.`, since: wo.estimatedCompletionAt.toISOString() });
      }
      if (wo.status === WorkOrderStatus.OPEN) {
        items.push({ ...base, id: `queue:${wo.id}`, kind: 'queue', severity: hoursSince(wo.openedAt) >= 12 ? 'warning' : 'info', title: 'Na fila da garagem', detail: tasks[0]?.description ?? 'OS aberta sem serviço registrado.', since: wo.openedAt.toISOString() });
      }
      const group = [...tasks, ...(wo.linked ?? []).flatMap((l) => l.tasks)];
      const allSettled = group.length > 0 && group.every((t) => TASK_STATUSES_SETTLED.includes(t.status));
      if (!wo.techClosedAt && allSettled && wo.status !== WorkOrderStatus.OPEN) {
        items.push({ ...base, id: `close:${wo.id}`, kind: 'close', severity: 'warning', title: 'Serviço concluído: encerrar tecnicamente', detail: 'Todos os serviços terminaram. O encerramento manda o carro para a inspeção e a limpeza.', since: (tasks.map((t) => t.finishedAt).filter((d): d is Date => Boolean(d)).sort((a, b) => b.getTime() - a.getTime())[0] ?? wo.openedAt).toISOString() });
      }
      const cleaningOnly = wo.type === 'CLEANING' && tasks.length === 0;
      const inspected = cleaningOnly || (group.length > 0 && group.every((t) => t.inspections[0]?.result === InspectionResult.APPROVED));
      if (wo.techClosedAt && inspected && wo.cleaning?.status === CleaningStatus.DONE && pendingDamages.length === 0) {
        // A OS aberta à mão não devolve carro à linha: a pendência é concluir a OS.
        items.push({
          ...base,
          id: `release:${wo.id}`,
          kind: 'release',
          severity: 'warning',
          title: manual ? 'OS pronta para concluir' : 'A liberar',
          detail: manual
            ? 'Serviços aprovados e limpeza concluída. Falta só concluir a OS.'
            : cleaningOnly
              ? 'Limpeza concluída. Falta só a liberação.'
              : 'Serviços aprovados e limpeza concluída. Falta só a liberação.',
          since: (wo.cleaning.finishedAt ?? wo.techClosedAt).toISOString(),
        });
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
        isManual: false,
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
          cleaningOrder: { select: { id: true, code: true } },
          workOrder: {
            select: {
              id: true,
              code: true,
              type: true,
              createdById: true,
              techClosedAt: true,
              openedAt: true,
              signalledAt: true,
              eventId: true,
              vehicle: { select: { id: true, code: true, plate: true, vehicleClass: true, technology: true } },
              tasks: {
                where: { status: { not: TaskStatus.CANCELLED } },
                select: { inspections: { orderBy: { inspectedAt: 'desc' }, take: 1, select: { result: true } } },
              },
              linked: {
                where: { type: 'PREVENTIVE', status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } },
                select: {
                  tasks: {
                    where: { status: { not: TaskStatus.CANCELLED } },
                    select: { inspections: { orderBy: { inspectedAt: 'desc' }, take: 1, select: { result: true } } },
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.cleaning.count({ where: { finishedAt: { gte: startOfToday } } }),
    ]);
    // Quem pediu a OS de limpeza aparece pelo perfil (CCO, PCM, Manutenção).
    const requesterIds = [...new Set(rows.filter((c) => c.workOrder.type === 'CLEANING').map((c) => c.workOrder.createdById))];
    const requesters = requesterIds.length
      ? new Map((await this.prisma.user.findMany({ where: { id: { in: requesterIds } }, select: { id: true, role: true } })).map((u) => [u.id, u.role]))
      : new Map<string, UserRole>();
    const order: Record<CleaningStatus, number> = { IN_PROGRESS: 0, PENDING: 0, DONE: 1 };
    const items: CleaningQueueRow[] = rows
      .map((c) => {
        const wo = c.workOrder;
        const cleaningOnly = wo.type === 'CLEANING' && wo.tasks.length === 0;
        return {
          workOrderId: wo.id,
          workOrderCode: wo.code,
          cleaningOrder: c.cleaningOrder ? { id: c.cleaningOrder.id, code: c.cleaningOrder.code } : null,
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
          inspectionDone: (() => {
            const group = [...wo.tasks, ...(wo.linked ?? []).flatMap((l) => l.tasks)];
            return cleaningOnly || (group.length > 0 && group.every((t) => t.inspections[0]?.result === InspectionResult.APPROVED));
          })(),
          isManual: isManualWorkOrder(wo),
          request:
            wo.type === 'CLEANING'
              ? { reason: c.reason, byRole: requesters.get(wo.createdById) ?? UserRole.ADMIN, at: wo.openedAt.toISOString() }
              : null,
        };
      })
      .sort((a, b) => order[a.status] - order[b.status] || a.waitingSince.localeCompare(b.waitingSince));
    return { items, doneToday };
  }

  /**
   * "Solicitar limpeza": a OS de limpeza, para o carro que só precisa de limpeza. Sem evento,
   * serviço nem inspeção: nasce encerrada para a oficina e já na limpeza, segura o carro
   * (relógio com causa limpeza) e só a Manutenção libera (RN-04). Fica fora do MKBF e
   * dos números da oficina. O carro precisa estar livre: com OS, quebra ou fila em
   * andamento, a limpeza já vem no fim desse processo.
   */
  async requestCleaning(input: RequestCleaningInput, actorId: string): Promise<WorkOrderDetail> {
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id: input.vehicleId },
      select: { id: true, code: true, ccoPrefix: true, isActive: true, status: true },
    });
    if (!vehicle) throw new NotFoundException('Carro não encontrado');
    if (!vehicle.isActive) throw new BadRequestException('Carro inativo não aceita OS');
    // O carro pelo prefixo do CCO, como no resto da tela.
    const car = vehicle.ccoPrefix ?? vehicle.code;
    if (vehicle.status === VehicleStatus.OUT_OF_SERVICE) {
      throw new BadRequestException(`O carro ${car} está marcado como Fora de operação`);
    }
    const holding = await this.prisma.workOrder.findFirst({
      where: { vehicleId: vehicle.id, status: OPEN_WORK_ORDER, signalledAt: null, ...ROOT_WORK_ORDER },
      select: { code: true, type: true },
    });
    if (holding) {
      throw new BadRequestException(
        holding.type === 'CLEANING'
          ? `O carro ${car} já tem a limpeza ${holding.code} solicitada`
          : `O carro ${car} está na ${holding.code}: a limpeza já entra no fim dela`,
      );
    }
    if (vehicle.status !== VehicleStatus.AVAILABLE && vehicle.status !== VehicleStatus.IN_LINE) {
      throw new BadRequestException(`O carro ${car} está em atendimento na garagem: a limpeza entra no fim do processo`);
    }

    const workOrder = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const created = await tx.workOrder.create({
        data: {
          code: await nextSequentialCode(tx, 'workOrder', 'OS'),
          vehicleId: vehicle.id,
          type: 'CLEANING',
          status: WorkOrderStatus.IN_CLEANING,
          openedAt: now,
          // Sem serviço para a oficina: a OS nasce encerrada tecnicamente, pronta para a limpeza.
          techClosedAt: now,
          createdById: actorId,
          cleaning: {
            create: {
              reason: input.reason ?? null,
              checklistItems: { create: CLEANING_CHECKLIST.map((description, index) => ({ sequence: index + 1, description })) },
            },
          },
        },
      });
      await this.downtime.start(tx, created.id, DowntimeCause.CLEANING, now);
      await syncVehicleWithWorkOrder(tx, created.id);
      // A equipe da limpeza fica sabendo pela pendência "Carro esperando limpeza".
      return created;
    });

    await this.audit.write({
      actorId,
      action: 'cleaning.request',
      entity: 'WorkOrder',
      entityId: workOrder.id,
      after: { code: workOrder.code, vehicleId: vehicle.id, reason: input.reason ?? null },
    });

    return this.findOne(workOrder.id);
  }

  async finishCleaning(requestedId: string, actorId: string): Promise<WorkOrderDetail> {
    const cleaning = await this.requireCleaning(requestedId);
    // As transições são da OS que tem o registro da limpeza (a de origem, quando a OS pedida é a de limpeza ligada).
    const workOrderId = cleaning.workOrderId;

    const pending = await this.prisma.cleaningChecklistItem.count({
      where: { cleaningId: cleaning.id, isChecked: false },
    });
    if (pending > 0) {
      throw new BadRequestException(pending === 1 ? 'Falta 1 item do checklist de limpeza' : `Faltam ${pending} itens do checklist de limpeza`);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.cleaning.update({
        where: { id: cleaning.id },
        data: { status: CleaningStatus.DONE, finishedAt: new Date() },
      });
      // A OS de limpeza não passou pela oficina: o carro segue "em limpeza" até a liberação,
      // nunca "em inspeção".
      if (cleaning.workOrder.type !== 'CLEANING') {
        await tx.workOrder.update({
          where: { id: workOrderId },
          data: { status: WorkOrderStatus.TECH_CLOSED },
        });
      }
      // A OS de limpeza ligada fica pronta, à espera da liberação da origem.
      if (cleaning.cleaningWorkOrderId) {
        await tx.workOrder.update({ where: { id: cleaning.cleaningWorkOrderId }, data: { status: WorkOrderStatus.TECH_CLOSED } });
      }
      await this.downtime.switchCause(tx, workOrderId, DowntimeCause.RELEASE_WAIT);
      await syncVehicleWithWorkOrder(tx, workOrderId);
    });

    await this.audit.write({
      actorId,
      action: 'cleaning.finish',
      entity: 'Cleaning',
      entityId: cleaning.id,
    });

    // A Manutenção, que libera (RN-04), fica sabendo pela pendência "Carro pronto para liberar"
    // ("OS pronta para concluir", na aberta à mão), que só abre quando nada mais segura a liberação.
    return this.findOne(requestedId);
  }

  /** Avaria vista na limpeza vira backlog do carro, não recado solto (RN-07). */
  async reportCleaningDamage(
    workOrderId: string,
    input: CleaningDamageInput,
    actorId: string,
  ): Promise<WorkOrderDetail> {
    const cleaning = await this.requireCleaning(workOrderId);
    await this.requireEntered(workOrderId);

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
      // A Manutenção fica sabendo pela pendência "Avaria da limpeza a decidir" (crítica).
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
   * para a próxima preventiva. "Consertar agora": vira serviço desta OS, na especialidade
   * que a Manutenção escolheu, e a OS volta para a oficina (relógio em execução); a limpeza
   * feita continua valendo.
   */
  async decideDamage(reportId: string, input: DamageDecisionInput, actorId: string): Promise<WorkOrderDetail> {
    const report = await this.prisma.cleaningDamageReport.findUnique({
      where: { id: reportId },
      include: { backlogItem: true, cleaning: { select: { workOrderId: true } } },
    });
    if (!report) throw new NotFoundException('Avaria não encontrada');
    if (report.backlogItem) throw new BadRequestException('Esta avaria já foi decidida');
    const workOrderId = report.cleaning.workOrderId;
    const workOrder = await this.requireEntered(workOrderId);
    const specialty =
      input.decision === 'FIX_NOW' ? await this.prisma.specialty.findUnique({ where: { id: input.specialtyId ?? '' }, select: { id: true } }) : null;
    if (input.decision === 'FIX_NOW' && !specialty) throw new BadRequestException('Escolha a especialidade do conserto');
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
      after: { decision: input.decision, specialtyId: specialty?.id ?? null },
    });

    return this.findOne(workOrderId);
  }

  // --- Liberação (RF-22) ----------------------------------------------------

  /**
   * Exclusiva da Manutenção (RN-04). Para o relógio, fecha o evento e devolve
   * o carro à operação — é este ato que conta a falha no MKBF. A OS aberta à
   * mão só se conclui: o carro não parou por ela e fica no status em que está.
   */
  async release(requestedId: string, actorId: string, actorRole: UserRole): Promise<WorkOrderDetail> {
    if (actorRole !== UserRole.MANUTENCAO && actorRole !== UserRole.ADMIN) {
      throw new ForbiddenException(
        'A liberação é exclusiva da Manutenção: nenhuma outra área pode devolver o carro à operação',
      );
    }

    // OS ligada: a de limpeza libera o carro pela OS de origem (é ela que segura o carro); a
    // preventiva encaixada não se libera sozinha, sai junto com a origem.
    const requested = await this.requireEntered(requestedId);
    if (requested.originWorkOrderId && requested.type !== 'CLEANING') {
      throw new BadRequestException('A preventiva encaixada é liberada junto com a OS de origem');
    }
    const id = requested.originWorkOrderId ?? requestedId;
    const workOrder = requested.originWorkOrderId ? await this.requireEntered(id) : requested;
    const gates = await this.evaluateGates(id);
    if (!gates.canRelease) {
      throw new BadRequestException(gates.blockingReasons.join('; '));
    }

    const now = new Date();
    const manual = isManualWorkOrder(workOrder);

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

      if (!manual) {
        await tx.vehicle.update({
          where: { id: workOrder.vehicleId },
          data: { status: VehicleStatus.AVAILABLE },
        });
      }

      if (workOrder.eventId) {
        await tx.failureEvent.update({
          where: { id: workOrder.eventId },
          data: { status: EventStatus.CLOSED, closedAt: now },
        });
      }

      // As OS ligadas (limpeza do encerramento técnico, preventiva encaixada) saem junto com a
      // origem, na mesma hora. Não têm relógio: o tempo do carro ficou todo na origem.
      const linked = await tx.workOrder.findMany({
        where: { originWorkOrderId: id, status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } },
        select: { id: true, techClosedAt: true, scheduledMaintenanceId: true },
      });
      for (const l of linked) {
        await tx.workOrder.update({
          where: { id: l.id },
          data: { status: WorkOrderStatus.RELEASED, releasedAt: now, releasedById: actorId, techClosedAt: l.techClosedAt ?? now, downtimeMinutes: 0 },
        });
        if (l.scheduledMaintenanceId) await this.closeSchedule(tx, l.id, l.scheduledMaintenanceId);
      }

      // Preventiva programada: a parada se encerra com a OS. Em execução para
      // sempre, ela impediria a próxima programação do carro.
      if (workOrder.scheduledMaintenanceId) await this.closeSchedule(tx, id, workOrder.scheduledMaintenanceId);

      await this.queue.finish(tx, id);

      // A OS aberta à mão não devolve carro nenhum à operação: o aviso é só da conclusão.
      const car = workOrder.vehicle.ccoPrefix ?? workOrder.vehicle.code;
      const title = manual ? `${workOrder.code} concluída no carro ${car}` : `Carro ${car} liberado`;
      const body = manual
        ? 'OS avulsa: o carro não contou como parado.'
        : `OS ${workOrder.code} concluída. Indisponibilidade total: ${formatMinutes(totalMinutes)}.`;
      await this.notifications.notifyMany(tx, [
        { role: UserRole.PLANTAO, title, body, entity: 'WorkOrder', entityId: id },
        { role: UserRole.PCM, title, body, entity: 'WorkOrder', entityId: id },
      ]);
    });

    await this.audit.write({
      actorId,
      action: 'workOrder.release',
      entity: 'WorkOrder',
      entityId: id,
      after: { releasedAt: now },
    });

    return this.findOne(requestedId);
  }

  /**
   * Preventiva programada: a parada se encerra com a OS. Em execução para sempre, ela impediria
   * a próxima programação do carro. Liberada pela metade (passos não iniciados saíram da ficha),
   * a parada volta a ficar em aberto só com o que falta, para continuar na lista de preventivas
   * para encaixar.
   */
  private async closeSchedule(tx: Prisma.TransactionClient, workOrderId: string, scheduledMaintenanceId: string): Promise<void> {
    // O kit separado e não entregue segura a liberação (o portão já diz isso): aqui, com o kit travado,
    // a regra vale também para o kit que o Almoxarifado separou enquanto a liberação era conferida.
    const kit = await tx.kitSeparation.findUnique({ where: { scheduledMaintenanceId }, select: { id: true, status: true } });
    if (kit) {
      await lockKitSeparation(tx, kit.id);
      const fresh = await tx.kitSeparation.findUnique({ where: { id: kit.id }, select: { status: true } });
      if ((fresh ?? kit).status === KitSeparationStatus.SEPARATED) throw new BadRequestException(`${KIT_NOT_DELIVERED}.`);
    }
    const [scope, done] = await Promise.all([
      tx.scheduleScopeItem.findMany({
        where: { scheduledMaintenanceId },
        select: { id: true, maintenanceTask: { select: { description: true } }, backlogItem: { select: { description: true } } },
      }),
      tx.workOrderTask.findMany({
        where: { workOrderId, status: { in: [TaskStatus.DONE, TaskStatus.APPROVED, TaskStatus.IN_INSPECTION] } },
        select: { description: true },
      }),
    ]);
    const finished = new Set(done.map((t) => t.description));
    const stepOf = (sc: (typeof scope)[number]) => sc.maintenanceTask?.description ?? sc.backlogItem?.description ?? 'Item do escopo';
    const executed = scope.filter((sc) => finished.has(stepOf(sc)));
    if (scope.length > 0 && executed.length < scope.length) {
      await tx.scheduleScopeItem.deleteMany({ where: { id: { in: executed.map((sc) => sc.id) } } });
      await tx.scheduledMaintenance.update({ where: { id: scheduledMaintenanceId }, data: { status: ScheduleStatus.PLANNED } });
      // A parada só se liga a uma OS: solta desta para a próxima poder recebê-la.
      await tx.workOrder.update({ where: { id: workOrderId }, data: { scheduledMaintenanceId: null } });
    } else {
      await tx.scheduledMaintenance.update({ where: { id: scheduledMaintenanceId }, data: { status: ScheduleStatus.DONE } });
      // Parada encerrada: não sobra pedido de peça do kit aguardando.
      await closeKitRequestsInTx(tx, scheduledMaintenanceId);
      // A preventiva foi feita sem o kit (nunca separado): ele deixa de ser devido e sai da fila do Almoxarifado.
      if (kit) {
        const cancelled = await tx.kitSeparation.updateMany({
          where: { id: kit.id, status: KitSeparationStatus.PENDING },
          data: { status: KitSeparationStatus.CANCELLED },
        });
        if (cancelled.count > 0) {
          await tx.auditLog.create({
            data: { action: 'kit.cancel', entity: KIT_ENTITY, entityId: kit.id, after: { reason: 'OS liberada sem o kit', workOrderId, scheduledMaintenanceId } },
          });
        }
      }
    }
  }

  // --- Portões, consulta ----------------------------------------------------

  private async evaluateGates(workOrderId: string): Promise<{
    allTasksSettled: boolean;
    allInspectionsApproved: boolean;
    cleaningDone: boolean;
    canTechClose: boolean;
    canRelease: boolean;
    blockingReasons: string[];
  }> {
    const workOrder = await this.prisma.workOrder.findUnique({
      where: { id: workOrderId },
      include: {
        tasks: { include: { inspections: { orderBy: { inspectedAt: 'desc' }, take: 1 } } },
        cleaning: { include: { damageReports: { select: { backlogItem: { select: { id: true } } } } } },
        origin: { select: { code: true } },
        // O kit da parada desta OS: separado e não entregue segura a liberação.
        scheduledMaintenance: { select: { kitSeparation: { select: { status: true } } } },
        // Os serviços da preventiva encaixada (OS ligada) seguram a origem como seguravam quando
        // eram sub-OS dela: concluir, inspecionar e liberar valem para o grupo.
        linked: {
          where: { type: { not: 'CLEANING' }, status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } },
          select: {
            tasks: { include: { inspections: { orderBy: { inspectedAt: 'desc' }, take: 1 } } },
            scheduledMaintenance: { select: { kitSeparation: { select: { status: true } } } },
          },
        },
      },
    });
    if (!workOrder) throw new NotFoundException('OS não encontrada');
    // OS de limpeza ligada: os portões são os da OS de origem, que ela libera.
    if (workOrder.originWorkOrderId && workOrder.type === 'CLEANING') return this.evaluateGates(workOrder.originWorkOrderId);
    if (workOrder.originWorkOrderId) {
      const own = await this.gatesOf({ ...workOrder, linked: [] });
      const reason = `Ligada à ${workOrder.origin?.code ?? 'OS de origem'}: encerra e libera junto com ela`;
      return { ...own, canTechClose: false, canRelease: false, blockingReasons: [reason] };
    }
    return this.gatesOf(workOrder);
  }

  private async gatesOf(
    workOrder: Prisma.WorkOrderGetPayload<{
      include: {
        tasks: { include: { inspections: true } };
        cleaning: { include: { damageReports: { select: { backlogItem: { select: { id: true } } } } } };
        scheduledMaintenance: { select: { kitSeparation: { select: { status: true } } } };
        linked: { select: { tasks: { include: { inspections: true } }; scheduledMaintenance: { select: { kitSeparation: { select: { status: true } } } } } };
      };
    }>,
  ) {
    // Sem entrada na garagem (ou cancelada) não há portão a avaliar: o motivo é um só.
    if (workOrder.status === WorkOrderStatus.AWAITING_ENTRY || workOrder.status === WorkOrderStatus.CANCELLED) {
      return {
        allTasksSettled: false,
        allInspectionsApproved: false,
        cleaningDone: false,
        canTechClose: false,
        canRelease: false,
        blockingReasons: [
          workOrder.status === WorkOrderStatus.CANCELLED
            ? 'A OS foi cancelada'
            : 'A OS aguarda o início da atuação',
        ],
      };
    }
    const pendingDamages = workOrder.cleaning?.damageReports.filter((d) => !d.backlogItem).length ?? 0;

    const blockingReasons: string[] = [];

    // Serviço da preventiva ligada aparece como P01, P02… (a S01 é a da própria OS).
    const active = [...workOrder.tasks, ...(workOrder.linked ?? []).flatMap((l) => l.tasks.map((t) => ({ ...t, code: t.code.replace(/^S/, 'P') })))].filter((t) => t.status !== TaskStatus.CANCELLED);
    const unsettled = active.filter((t) => !TASK_STATUSES_SETTLED.includes(t.status));
    // OS de limpeza: sem serviço não há o que concluir nem inspecionar. Se a avaria virou
    // conserto ("Consertar agora"), o serviço segue as regras de qualquer OS.
    const cleaningOnly = workOrder.type === 'CLEANING' && active.length === 0;
    const allTasksSettled = cleaningOnly || (active.length > 0 && unsettled.length === 0);

    if (active.length === 0 && !cleaningOnly) {
      blockingReasons.push('A OS não tem nenhum serviço registrado');
    } else if (unsettled.length > 0) {
      blockingReasons.push(
        `${unsettled.length === 1 ? '1 serviço ainda não concluído' : `${unsettled.length} serviços ainda não concluídos`}: ${unsettled.map((t) => t.code).join(', ')}`,
      );
    }

    const rejected = active.filter((t) => t.inspections[0]?.result === InspectionResult.REJECTED);
    const notInspected = active.filter((t) => t.inspections.length === 0);
    const allInspectionsApproved = cleaningOnly || (active.length > 0 && rejected.length === 0 && notInspected.length === 0);

    const cleaningDone = workOrder.cleaning?.status === CleaningStatus.DONE;

    const canTechClose = allTasksSettled && workOrder.status !== WorkOrderStatus.RELEASED;

    const releaseBlocking: string[] = [];
    if (!workOrder.techClosedAt) releaseBlocking.push('A OS ainda não foi encerrada tecnicamente');
    if (notInspected.length > 0) {
      releaseBlocking.push(
        `${notInspected.length === 1 ? '1 serviço' : `${notInspected.length} serviços`} sem inspeção: ${notInspected.map((t) => t.code).join(', ')}`,
      );
    }
    if (rejected.length > 0) {
      releaseBlocking.push(
        `${rejected.length === 1 ? '1 serviço reprovado' : `${rejected.length} serviços reprovados`} na inspeção: ${rejected.map((t) => t.code).join(', ')}`,
      );
    }
    if (!cleaningDone) releaseBlocking.push('A limpeza ainda não foi concluída');
    if (pendingDamages > 0) {
      releaseBlocking.push(pendingDamages === 1 ? '1 avaria vista na limpeza aguardando a decisão da Manutenção' : `${pendingDamages} avarias vistas na limpeza aguardando a decisão da Manutenção`);
    }
    // Kit da preventiva (desta OS ou da preventiva encaixada) separado e ainda não entregue: o saldo só
    // baixa na entrega, então a liberação espera por ela. O kit nunca separado não segura nada.
    const stops = [workOrder.scheduledMaintenance, ...(workOrder.linked ?? []).map((l) => l.scheduledMaintenance)];
    if (stops.some((s) => s?.kitSeparation?.status === KitSeparationStatus.SEPARATED)) releaseBlocking.push(KIT_NOT_DELIVERED);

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
              include: { material: { select: { code: true, description: true, unit: true, isSerialized: true } } },
            },
          },
        },
        cleaning: {
          include: {
            checklistItems: { orderBy: { sequence: 'asc' } },
            damageReports: { orderBy: { createdAt: 'desc' }, include: { backlogItem: { select: { resolvedAt: true } } } },
          },
        },
        // OS de limpeza ligada: a limpeza que ela representa (o registro fica na OS de origem).
        cleaningOrderOf: {
          take: 1,
          include: {
            checklistItems: { orderBy: { sequence: 'asc' } },
            damageReports: { orderBy: { createdAt: 'desc' }, include: { backlogItem: { select: { resolvedAt: true } } } },
          },
        },
        origin: { select: { id: true, code: true, type: true } },
        linked: { orderBy: { openedAt: 'asc' }, select: { id: true, code: true, type: true, status: true } },
      },
    });
    if (!workOrder) throw new NotFoundException('OS não encontrada');
    const cleaning = workOrder.cleaning ?? workOrder.cleaningOrderOf[0] ?? null;
    // A OS ligada não tem relógio: o tempo do carro corre na OS de origem.
    const linkedOrder = Boolean(workOrder.originWorkOrderId);

    const now = new Date();
    // Só ids reais: uma string vazia aqui vira "UUID inválido" no Postgres.
    const userIds = [...workOrder.tasks.map((t) => t.assignedToId), ...workOrder.tasks.map((t) => t.inspections[0]?.inspectorId), workOrder.releasedById].filter(
      (v): v is string => Boolean(v),
    );
    const users = userIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    // Serviço com vários mecânicos: os nomes de todos.
    const techName = await loadTechnicianNames(this.prisma, workOrder.tasks.flatMap((t) => taskTechnicianIds(t)));
    // Pedido em aberto que é o restante de uma entrega parcial: a tela diz quanto do pedido inteiro já saiu.
    const partials = await partialLinks(
      this.prisma,
      workOrder.tasks.flatMap((t) => t.materialRequests.filter((m) => MATERIAL_STATUSES_BLOCKING.includes(m.status)).map((m) => m.id)),
    );

    // A OS aberta à mão não tem relógio: zero, mesmo com segmento de antes da regra.
    const manual = isManualWorkOrder(workOrder);
    const [breakdown, gates, minutes] = await Promise.all([
      manual || linkedOrder ? Promise.resolve([]) : this.downtime.breakdown(id, now),
      this.evaluateGates(id),
      manual || linkedOrder
        ? Promise.resolve(0)
        : workOrder.downtimeMinutes !== null
          ? Promise.resolve(workOrder.downtimeMinutes)
          : this.downtime.currentMinutes(id, now),
    ]);

    // A OS sinalizada mostra o que a entrada na garagem vai encontrar; a que segura
    // o carro mostra as sinalizadas do mesmo carro, que podem ser feitas junto.
    const awaitingEntry = workOrder.status === WorkOrderStatus.AWAITING_ENTRY;
    const holdsVehicle =
      !linkedOrder && !awaitingEntry && workOrder.status !== WorkOrderStatus.RELEASED && workOrder.status !== WorkOrderStatus.CANCELLED;
    const entry = awaitingEntry ? await this.entryState(this.prisma, workOrder.vehicleId) : null;
    const awaitingSiblings = holdsVehicle
      ? await this.prisma.workOrder.findMany({
          where: { vehicleId: workOrder.vehicleId, status: WorkOrderStatus.AWAITING_ENTRY },
          orderBy: { openedAt: 'asc' },
          select: { id: true, code: true, type: true, tasks: { select: { code: true, description: true } } },
        })
      : [];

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
      eventFailure: workOrder.event ? { failureModeCode: workOrder.event.failureModeCode, subsystemCode: workOrder.event.subsystemCode } : null,
      openedAt: workOrder.openedAt.toISOString(),
      estimatedCompletionAt: workOrder.estimatedCompletionAt?.toISOString() ?? null,
      signalledAt: workOrder.signalledAt?.toISOString() ?? null,
      isManual: manual,
      cancelledAt: workOrder.cancelledAt?.toISOString() ?? null,
      cancelReason: workOrder.cancelReason,
      entry,
      awaitingSiblings: awaitingSiblings.map((w) => ({ id: w.id, code: w.code, reason: reasonOf(w) })),
      origin: workOrder.origin ? { id: workOrder.origin.id, code: workOrder.origin.code, type: workOrder.origin.type } : null,
      linked: workOrder.linked.map((l) => ({ id: l.id, code: l.code, type: l.type, status: l.status })),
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
      isOverdue:
        !linkedOrder &&
        !workOrder.releasedAt &&
        workOrder.status !== WorkOrderStatus.CANCELLED &&
        !!workOrder.estimatedCompletionAt &&
        workOrder.estimatedCompletionAt < now,
      breakdown,
      gates,
      tasks: workOrder.tasks.map((t) => ({
        id: t.id,
        code: t.code,
        number: subOsNumber(workOrder.code, t.code),
        description: t.description,
        specialtyId: t.specialtyId,
        specialtyName: t.specialty.name,
        status: t.status,
        assignedToId: t.assignedToId,
        assignedToName: t.assignedToId ? (nameById.get(t.assignedToId) ?? null) : null,
        technicianId: t.technicianId,
        technicianName: technicianNamesOf(t, techName),
        startedAt: t.startedAt?.toISOString() ?? null,
        finishedAt: t.finishedAt?.toISOString() ?? null,
        confirmedCatalogItemId: t.confirmedCatalogItemId,
        confirmedCause: t.confirmedCatalogItem
          ? `${t.confirmedCatalogItem.code} — ${t.confirmedCatalogItem.description}`
          : null,
        confirmedFailureCode: t.confirmedFailureCode,
        confirmedFailureLabel: describeFailureCode(t.confirmedFailureModeCode, t.confirmedSubsystemCode, t.confirmedPosition),
        reopenedCount: t.reopenedCount,
        openMaterialRequests: t.materialRequests.filter(isRequestBlocking).length,
        pendingWithdrawals: t.materialRequests.filter(isAwaitingWithdrawal).length,
        // O S01 de uma OS com evento é o item do evento: o serviço da falha que trouxe o carro.
        isEventItem: Boolean(workOrder.event) && t.code === 'S01',
        materials: t.materialRequests.map((m) => ({
          id: m.id,
          materialCode: m.material.code,
          materialDescription: m.material.description,
          quantity: Number(m.quantity),
          unit: m.material.unit,
          status: m.status,
          blocksTask: m.blocksTask,
          isSerialized: m.material.isSerialized,
          partial: partials.has(m.id) ? { totalQty: partials.get(m.id)!.totalQty, deliveredQty: partials.get(m.id)!.deliveredTotal } : null,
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
              inspectorName: nameById.get(t.inspections[0].inspectorId) ?? null,
            }
          : null,
      })),
      cleaning: cleaning
        ? {
            id: cleaning.id,
            status: cleaning.status,
            startedAt: cleaning.startedAt?.toISOString() ?? null,
            finishedAt: cleaning.finishedAt?.toISOString() ?? null,
            checklist: cleaning.checklistItems.map((c) => ({
              id: c.id,
              sequence: c.sequence,
              description: c.description,
              isChecked: c.isChecked,
            })),
            damageReports: cleaning.damageReports.map((d) => ({
              id: d.id,
              description: d.description,
              createdAt: d.createdAt.toISOString(),
              decision: !d.backlogItem ? ('PENDING' as const) : d.backlogItem.resolvedAt ? ('FIX_NOW' as const) : ('DEFER' as const),
            })),
          }
        : null,
    };
  }

  /**
   * Contador do menu: as OS abertas e, delas, as de prazo vencido, pela mesma conta do Dashboard.
   * A OS ligada (limpeza do encerramento, preventiva encaixada) e a OS de limpeza ficam fora da
   * contagem; a lista (`list`) continua mostrando as duas.
   */
  async openCount(now: Date = new Date()): Promise<{ open: number; overdue: number }> {
    const where = { status: HOLDING_WORK_ORDER, ...NOT_CLEANING, ...ROOT_WORK_ORDER };
    const [open, overdue] = await Promise.all([
      this.prisma.workOrder.count({ where }),
      this.prisma.workOrder.count({ where: { ...where, estimatedCompletionAt: { lt: now } } }),
    ]);
    return { open, overdue };
  }

  /** `rootsOnly`: só as OS que seguram o carro (a ligada fica de fora), para contagens como a da ia.Transppass. */
  async list(query: WorkOrderQuery, opts: { rootsOnly?: boolean } = {}): Promise<Paginated<WorkOrderSummary>> {
    const { start, end } = periodBounds(query.from, query.to);
    // As importadas são todas encerradas e não têm limpeza: o filtro que pede estado, liberação,
    // atrasadas, só abertas ou limpeza não as alcança.
    const withLegacy =
      query.legacy &&
      !query.status &&
      !query.releasing &&
      !query.onlyOverdue &&
      !query.onlyOpen &&
      query.type !== WorkOrderType.CLEANING &&
      !opts.rootsOnly;
    // Recorte da frota (lote, tecnologia, classe, fabricante · modelo): os mesmos carros dos cartões
    // do Dashboard. Recorte sem carro devolve a lista vazia, nunca a frota inteira.
    const groupIds = (await resolveFleetGroup(this.prisma, query))?.ids ?? null;
    if (withLegacy) return this.listWithLegacy(query, start, end, groupIds);

    const where: Prisma.WorkOrderWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.type && query.type !== WorkOrderType.PREVENTIVE ? { type: query.type } : {}),
      ...(query.vehicleId ? { vehicleId: query.vehicleId } : {}),
      // "Em aberto" é o que segura carro na garagem; a OS que aguarda entrada se pede
      // pelo status, e o status pedido vale mais que o "em aberto".
      ...(query.onlyOpen && !query.status ? { status: HOLDING_WORK_ORDER } : {}),
      ...(query.releasing
        ? { status: { in: [WorkOrderStatus.TECH_CLOSED, WorkOrderStatus.IN_INSPECTION, WorkOrderStatus.IN_CLEANING] } }
        : {}),
      ...(query.onlyOverdue ? { releasedAt: null, estimatedCompletionAt: { lt: new Date() }, ...ROOT_WORK_ORDER } : {}),
      ...(opts.rootsOnly ? ROOT_WORK_ORDER : {}),
      ...(query.lot ? { vehicle: { ccoPrefix: { startsWith: query.lot } } } : {}),
      ...(query.search
        ? {
            OR: [
              { code: { contains: query.search, mode: 'insensitive' } },
              { vehicle: { code: { contains: query.search } } },
              { vehicle: { plate: { contains: query.search, mode: 'insensitive' } } },
              // O carro pelo prefixo do CCO, como a tela mostra ("817" enquanto se digita, "81759" inteiro).
              ...carSearchWhere(query.search).map((vehicle) => ({ vehicle })),
            ],
          }
        : {}),
      AND: [
        // Preventiva inclui a encaixada numa OS corretiva: os itens dela são sub-OS da corretiva.
        ...(query.type === WorkOrderType.PREVENTIVE
          ? [{ OR: [{ type: WorkOrderType.PREVENTIVE }, { type: WorkOrderType.CORRECTIVE, scheduledMaintenanceId: { not: null } }] }]
          : []),
        ...(start || end ? [activeInPeriod(start, end)] : []),
        ...(groupIds ? [{ vehicleId: { in: groupIds } }] : []),
      ],
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.workOrder.findMany({
        where,
        orderBy: workOrderOrderOf(query.sort, query.dir),
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        include: SUMMARY_INCLUDE,
      }),
      this.prisma.workOrder.count({ where }),
    ]);

    const data = await this.summariesOf(rows, new Date());
    return paginate(data, total, { page: query.page, perPage: query.perPage });
  }

  /**
   * OS do sistema e OS importadas do sistema legado numa lista só: a ordem e a página saem de uma
   * consulta que une as duas tabelas (só id, origem e as chaves de ordenação); depois cada lado
   * carrega as suas linhas da página.
   */
  private async listWithLegacy(
    query: WorkOrderQuery,
    start: Date | null,
    end: Date | null,
    groupIds: string[] | null,
  ): Promise<Paginated<WorkOrderSummary>> {
    const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const wo: Prisma.Sql[] = [];
    const lg: Prisma.Sql[] = [];
    if (query.type) {
      wo.push(
        query.type === WorkOrderType.PREVENTIVE
          ? Prisma.sql`(w."type" = 'PREVENTIVE' OR (w."type" = 'CORRECTIVE' AND w."scheduledMaintenanceId" IS NOT NULL))`
          : Prisma.sql`w."type" = ${query.type}::"WorkOrderType"`,
      );
      lg.push(query.type === WorkOrderType.PREVENTIVE ? Prisma.sql`m."isPreventive"` : Prisma.sql`NOT m."isPreventive"`);
    }
    if (query.vehicleId) {
      wo.push(Prisma.sql`w."vehicleId" = ${query.vehicleId}::uuid`);
      lg.push(Prisma.sql`m."vehicleId" = ${query.vehicleId}::uuid`);
    }
    if (query.lot) {
      wo.push(Prisma.sql`v."ccoPrefix" LIKE ${`${query.lot}%`}`);
      lg.push(Prisma.sql`v."ccoPrefix" LIKE ${`${query.lot}%`}`);
    }
    if (groupIds) {
      // Recorte sem carro: nada passa (o IN de lista vazia não é SQL válido).
      const inGroup = groupIds.length
        ? Prisma.sql`v."id" IN (${Prisma.join(groupIds.map((id) => Prisma.sql`${id}::uuid`))})`
        : Prisma.sql`FALSE`;
      wo.push(inGroup);
      lg.push(inGroup);
    }
    if (query.search) {
      const q = like(query.search);
      // O carro pelo prefixo do CCO, como a tela mostra (a regra de carSearchWhere): o prefixo gravado
      // que contém o texto (busca enquanto se digita) e, com o prefixo inteiro ("81759"), a igualdade.
      const cco = ccoPrefixSearch(query.search);
      const exact = cco
        ? Prisma.sql` OR v."ccoPrefix" = ${cco.prefix} OR (v."ccoPrefix" IS NULL AND v."code" = ${cco.code} AND ${cco.e8 ? Prisma.sql`v."lot" = 'E8'` : Prisma.sql`v."lot" IS DISTINCT FROM 'E8'`})`
        : Prisma.empty;
      const car = Prisma.sql` OR v."ccoPrefix" ILIKE ${q}${exact}`;
      wo.push(Prisma.sql`(w."code" ILIKE ${q} OR v."code" LIKE ${q} OR v."plate" ILIKE ${q}${car})`);
      lg.push(
        Prisma.sql`(m."externalOs" ILIKE ${q} OR m."ficha" ILIKE ${q} OR v."code" LIKE ${q} OR v."plate" ILIKE ${q} OR m."allegedText" ILIKE ${q} OR m."foundText" ILIKE ${q}${car})`,
      );
    }
    if (end) {
      wo.push(Prisma.sql`w."openedAt" < ${end}`);
      lg.push(Prisma.sql`m."openedAt" < ${end}`);
    }
    if (start) {
      // A OS do sistema que esteve aberta no período, mesmo aberta antes dele.
      wo.push(Prisma.sql`(w."openedAt" >= ${start} OR w."releasedAt" >= ${start} OR (w."releasedAt" IS NULL AND w."status" <> 'CANCELLED'))`);
      lg.push(Prisma.sql`m."openedAt" >= ${start}`);
    }
    const whereOf = (parts: Prisma.Sql[]) => (parts.length ? Prisma.sql`WHERE ${Prisma.join(parts, ' AND ')}` : Prisma.empty);

    const union = Prisma.sql`
      SELECT w."id", 'wo' AS src, w."openedAt" AS opened, w."code" AS code, v."ccoPrefix" AS cco, v."code" AS vcode,
             w."type"::text AS typ, w."status"::text AS st, w."estimatedCompletionAt" AS eta
        FROM "work_orders" w JOIN "vehicles" v ON v."id" = w."vehicleId" ${whereOf(wo)}
      UNION ALL
      SELECT m."id", 'legacy' AS src, m."openedAt" AS opened, m."externalOs" AS code, v."ccoPrefix" AS cco, v."code" AS vcode,
             CASE WHEN m."isPreventive" THEN 'PREVENTIVE' ELSE 'CORRECTIVE' END AS typ, 'RELEASED' AS st, NULL::timestamp AS eta
        FROM "maintenance_records" m JOIN "vehicles" v ON v."id" = m."vehicleId" ${whereOf(lg)}`;

    const dir = Prisma.raw(query.dir === 'asc' ? 'ASC' : 'DESC');
    const orderBy = (() => {
      switch (query.sort) {
        case 'code':
          return Prisma.sql`code ${dir}, opened DESC`;
        case 'vehicleCode':
          return Prisma.sql`cco ${dir} NULLS LAST, vcode ${dir}, opened DESC`;
        case 'type':
          return Prisma.sql`typ ${dir}, opened DESC`;
        case 'status':
          return Prisma.sql`st ${dir}, opened DESC`;
        case 'estimatedCompletionAt':
          return Prisma.sql`eta ${dir} NULLS LAST, opened DESC`;
        case 'openedAt':
        default:
          return Prisma.sql`opened ${dir}, code ${dir}`;
      }
    })();

    const [page, counted] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; src: 'wo' | 'legacy' }[]>(
        Prisma.sql`SELECT u."id", u.src FROM (${union}) u ORDER BY ${orderBy} OFFSET ${(query.page - 1) * query.perPage} LIMIT ${query.perPage}`,
      ),
      this.prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT count(*) AS n FROM (${union}) u`),
    ]);
    const total = Number(counted[0]?.n ?? 0);

    const woIds = page.filter((p) => p.src === 'wo').map((p) => p.id);
    const lgIds = page.filter((p) => p.src === 'legacy').map((p) => p.id);
    const [woRows, lgRows] = await Promise.all([
      woIds.length ? this.prisma.workOrder.findMany({ where: { id: { in: woIds } }, include: SUMMARY_INCLUDE }) : [],
      lgIds.length
        ? this.prisma.maintenanceRecord.findMany({
            where: { id: { in: lgIds } },
            include: {
              vehicle: { select: { code: true, plate: true, technology: true, vehicleClass: true } },
              items: { select: { componentLabel: true } },
            },
          })
        : [],
    ]);
    const byId = new Map<string, WorkOrderSummary>();
    for (const s of await this.summariesOf(woRows, new Date())) byId.set(s.id, s);
    for (const r of lgRows) byId.set(r.id, legacySummaryOf(r));
    const data = page.map((p) => byId.get(p.id)).filter((s): s is WorkOrderSummary => !!s);
    return paginate(data, total, { page: query.page, perPage: query.perPage });
  }

  private summariesOf(rows: Prisma.WorkOrderGetPayload<{ include: typeof SUMMARY_INCLUDE }>[], now: Date): Promise<WorkOrderSummary[]> {
    return Promise.all(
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
        estimatedCompletionAt: r.estimatedCompletionAt?.toISOString() ?? null,
        downtimeMinutes: isManualWorkOrder(r) ? 0 : (r.downtimeMinutes ?? (await this.downtime.currentMinutes(r.id, now))),
        isManual: isManualWorkOrder(r),
        // A ligada sai junto com a origem: o atraso do carro aparece só na origem.
        isOverdue:
          !r.originWorkOrderId && !r.releasedAt && r.status !== WorkOrderStatus.CANCELLED && !!r.estimatedCompletionAt && r.estimatedCompletionAt < now,
        execution: r.execution as WorkOrderSummary['execution'],
        supplierName: r.supplierName,
        taskCount: r.tasks.length,
        tasksDone: r.tasks.filter((t) => TASK_STATUSES_SETTLED.includes(t.status)).length,
        stage: stageOf(r),
        // Corretiva que recebeu a preventiva antes da OS ligada existir (os passos ficaram nela).
        withPreventive: r.type === WorkOrderType.CORRECTIVE && !!r.scheduledMaintenanceId,
        origin: r.origin ? { id: r.origin.id, code: r.origin.code } : undefined,
      })),
    );
  }

  private async requireOpen(id: string) {
    const workOrder = await this.prisma.workOrder.findUnique({
      where: { id },
      include: { vehicle: { select: { code: true, ccoPrefix: true } } },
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

  /** A OS que só sinaliza o serviço não é executada: a oficina ainda não iniciou a atuação. */
  private async requireEntered(id: string) {
    const workOrder = await this.requireOpen(id);
    if (workOrder.status === WorkOrderStatus.AWAITING_ENTRY) {
      throw new BadRequestException('Inicie a atuação antes: esta OS ainda só sinaliza o serviço');
    }
    return workOrder;
  }

  /**
   * A OS que passou pela execução, liberada inclusive: o que já foi feito segue
   * corrigível. Recusa só a que aguarda atuação e a cancelada.
   */
  private async requireExecuted(id: string) {
    const workOrder = await this.prisma.workOrder.findUnique({ where: { id }, select: { status: true } });
    if (!workOrder) throw new NotFoundException('OS não encontrada');
    if (workOrder.status === WorkOrderStatus.CANCELLED) throw new BadRequestException('Esta OS foi cancelada');
    if (workOrder.status === WorkOrderStatus.AWAITING_ENTRY) {
      throw new BadRequestException('Inicie a atuação antes: esta OS ainda só sinaliza o serviço');
    }
  }

  private async requireTask(id: string) {
    const task = await this.prisma.workOrderTask.findUnique({ where: { id } });
    if (!task) throw new NotFoundException('Serviço não encontrado');
    return task;
  }

  /**
   * A limpeza da OS: a registrada nela mesma, ou, quando a OS pedida é a OS de limpeza ligada, a
   * da OS de origem que ela representa. As transições são sempre da OS que tem o registro.
   */
  private async requireCleaning(workOrderId: string) {
    const cleaning = await this.prisma.cleaning.findFirst({
      where: { OR: [{ workOrderId }, { cleaningWorkOrderId: workOrderId }] },
      include: { workOrder: { select: { status: true, type: true } } },
    });
    if (!cleaning) {
      throw new BadRequestException(
        'A limpeza só é criada no encerramento técnico da OS',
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
   * normal (RF-23): o que tem saldo fica "a retirar", o que falta bloqueia a sub-OS.
   */
  async requestCorrectiveKit(taskId: string, actorId: string): Promise<WorkOrderDetail> {
    const task = await this.requireTask(taskId);
    const detail = await this.findOne(task.workOrderId);
    if (!detail.correctiveKit) throw new BadRequestException('A falha desta OS não tem kit corretivo cadastrado');
    const existing = await this.prisma.materialRequest.findMany({ where: { workOrderTaskId: taskId }, select: { materialId: true } });
    const already = new Set(existing.map((m) => m.materialId));
    for (const item of detail.correctiveKit.items) {
      if (already.has(item.materialId)) continue;
      await this.materials.request({ workOrderTaskId: taskId, materialId: item.materialId, quantity: item.quantity }, actorId);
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

/** O que a linha da lista de OS carrega de cada OS do sistema. */
const SUMMARY_INCLUDE = {
  vehicle: { select: { code: true, plate: true, technology: true, vehicleClass: true } },
  tasks: { select: { status: true, code: true, description: true, reopenedCount: true } },
  cleaning: STAGE_SELECT.cleaning,
  cleaningOrderOf: STAGE_SELECT.cleaningOrderOf,
  origin: { select: { id: true, code: true } },
  scheduledMaintenance: { select: { package: { select: { name: true } } } },
  event: { select: { reportedDescription: true, failureModeCode: true, subsystemCode: true, catalogItem: { select: { description: true } } } },
} satisfies Prisma.WorkOrderInclude;

/** Começo do dia AAAA-MM-DD em São Paulo (UTC−3, sem horário de verão desde 2019). */
const spDay = (ymd: string) => new Date(`${ymd}T00:00:00-03:00`);

/** O período pedido como [início, fim): o fim é o começo do dia seguinte ao último. */
function periodBounds(from?: string, to?: string): { start: Date | null; end: Date | null } {
  if (from && to && from > to) throw new BadRequestException('Período inválido');
  const start = from ? spDay(from) : null;
  const end = to ? new Date(spDay(to).getTime() + 24 * 3600_000) : null;
  return { start, end };
}

/** A OS que esteve aberta em algum momento do período (aberta antes dele e ainda aberta conta). */
function activeInPeriod(start: Date | null, end: Date | null): Prisma.WorkOrderWhereInput {
  return {
    ...(end ? { openedAt: { lt: end } } : {}),
    ...(start
      ? { OR: [{ openedAt: { gte: start } }, { releasedAt: { gte: start } }, { releasedAt: null, status: { not: WorkOrderStatus.CANCELLED } }] }
      : {}),
  };
}

/** Linha da lista para uma OS importada do sistema legado: encerrada, sem relógio, previsão nem sub-OS. */
function legacySummaryOf(r: {
  id: string;
  externalOs: string;
  ficha: string | null;
  openedAt: Date;
  kindLabel: string | null;
  isPreventive: boolean;
  allegedText: string | null;
  allegedDetail: string | null;
  foundText: string | null;
  actions: string | null;
  vehicle: { code: string; plate: string; technology: string; vehicleClass: string | null };
  items: { componentLabel: string }[];
}): WorkOrderSummary {
  const alleged = r.allegedText ?? (r.isPreventive ? 'Preventiva' : (r.kindLabel ?? null));
  return {
    id: r.id,
    code: r.externalOs,
    type: r.isPreventive ? WorkOrderType.PREVENTIVE : WorkOrderType.CORRECTIVE,
    status: WorkOrderStatus.RELEASED,
    vehicleCode: r.vehicle.code,
    vehiclePlate: r.vehicle.plate,
    vehicleClass: r.vehicle.vehicleClass as WorkOrderSummary['vehicleClass'],
    technology: r.vehicle.technology as WorkOrderSummary['technology'],
    reason: alleged,
    openedAt: r.openedAt.toISOString(),
    estimatedCompletionAt: null,
    downtimeMinutes: 0,
    isManual: false,
    isOverdue: false,
    execution: 'INTERNAL' as WorkOrderSummary['execution'],
    supplierName: null,
    taskCount: 0,
    tasksDone: 0,
    stage: { key: 'RELEASED', label: 'Encerrada', detail: null, tone: 'neutral', owner: null, action: null },
    legacy: {
      ficha: r.ficha,
      kindLabel: r.kindLabel,
      found: r.foundText && r.foundText !== alleged ? r.foundText : null,
      actions: r.actions,
      items: [...new Set(r.items.map((i) => i.componentLabel).filter(Boolean))],
    },
  };
}

/** Ordem da lista de OS; a abertura é o desempate para a lista não embaralhar entre páginas. */
function workOrderOrderOf(sort: WorkOrderQuery['sort'], d: WorkOrderQuery['dir']): Prisma.WorkOrderOrderByWithRelationInput[] {
  const dir = d ?? 'desc';
  switch (sort) {
    case 'code':
      return [{ code: dir }];
    case 'vehicleCode':
      // O carro pelo prefixo do CCO (80… antes de 81…); sem prefixo vai para o fim.
      return [{ vehicle: { ccoPrefix: { sort: dir, nulls: 'last' } } }, { vehicle: { code: dir } }, { openedAt: 'desc' }];
    case 'type':
      return [{ type: dir }, { openedAt: 'desc' }];
    case 'status':
      return [{ status: dir }, { openedAt: 'desc' }];
    case 'estimatedCompletionAt':
      // Sem previsão (aguardando entrada) vai para o fim, nos dois sentidos.
      return [{ estimatedCompletionAt: { sort: dir, nulls: 'last' } }, { openedAt: 'desc' }];
    case 'openedAt':
    default:
      return [{ openedAt: dir }, { code: dir }];
  }
}
