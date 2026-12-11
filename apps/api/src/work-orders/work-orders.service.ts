import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  CleaningStatus,
  DowntimeCause,
  EventStatus,
  InspectionResult,
  MaterialRequestStatus,
  QueueStatus,
  ReasonCodeList,
  ScheduleStatus,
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
import { STAGE_SELECT, stageOf } from '../common/work-order-stage';
import { reasonOf } from '../common/work-order-reason';
import { syncVehicleWithWorkOrder } from '../common/vehicle-status';
import { HOLDING_FIRST, isManualWorkOrder } from '../common/manual-work-order';
import { createEventTask } from './event-task';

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
      where: { vehicleId, status: OPEN_WORK_ORDER },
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
    const holding = await db.workOrder.findFirst({
      where: { vehicleId, status: HOLDING_WORK_ORDER },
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
      const target = await tx.workOrder.findFirst({
        where: { vehicleId: signalled.vehicleId, status: HOLDING_WORK_ORDER },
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
    const workOrder = await this.requireEntered(id);
    if (workOrder.status !== WorkOrderStatus.OPEN && !(await this.stuckInQueue(workOrder))) {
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
    const workOrder = await this.requireEntered(task.workOrderId);
    const stuck = await this.stuckInQueue(workOrder);

    await this.prisma.$transaction(async (tx) => {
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
      throw new BadRequestException(`Faltam ${pendingChecklist} item(ns) do checklist`);
    }

    // Só o pedido que segura o serviço impede a conclusão; o "a retirar" fica
    // como pendência do almoxarifado.
    const blocking = await this.prisma.materialRequest.count({
      where: { workOrderTaskId: taskId, blocksTask: true, status: { in: [...MATERIAL_STATUSES_BLOCKING] } },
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
    await this.requireEntered(id);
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
    if (task.status === TaskStatus.CANCELLED) throw new BadRequestException('Esta sub-OS foi cancelada');
    await this.requireExecuted(task.workOrderId);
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
          items.push({ ...base, id: `unassigned:${t.id}`, kind: 'unassigned', severity: 'info', title: `${t.code} sem técnico definido`, detail: t.description, since: wo.openedAt.toISOString() });
        }
        if (wo.techClosedAt && TASK_STATUSES_SETTLED.includes(t.status) && t.status !== TaskStatus.APPROVED && t.inspections[0]?.result !== InspectionResult.APPROVED) {
          items.push({ ...base, id: `inspection:${t.id}`, kind: 'inspection', severity: 'info', title: `${t.code} esperando a inspeção`, detail: t.description, since: (t.finishedAt ?? wo.techClosedAt).toISOString() });
        }
      }
      if (wo.estimatedCompletionAt && wo.estimatedCompletionAt < now) {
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
      const cleaningOnly = wo.type === 'CLEANING' && tasks.length === 0;
      const inspected = cleaningOnly || (tasks.length > 0 && tasks.every((t) => t.inspections[0]?.result === InspectionResult.APPROVED));
      if (wo.techClosedAt && inspected && wo.cleaning?.status === CleaningStatus.DONE && pendingDamages.length === 0) {
        // A OS aberta à mão não devolve carro à linha: a pendência é concluir a OS.
        items.push({
          ...base,
          id: `release:${wo.id}`,
          kind: 'release',
          severity: 'warning',
          title: manual ? 'OS pronta para concluir' : 'Pronto para liberar',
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
          inspectionDone: cleaningOnly || (wo.tasks.length > 0 && wo.tasks.every((t) => t.inspections[0]?.result === InspectionResult.APPROVED)),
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
      select: { id: true, code: true, isActive: true, status: true },
    });
    if (!vehicle) throw new NotFoundException('Carro não encontrado');
    if (!vehicle.isActive) throw new BadRequestException('Carro inativo não aceita OS');
    if (vehicle.status === VehicleStatus.OUT_OF_SERVICE) {
      throw new BadRequestException(`O carro ${vehicle.code} está fora de operação`);
    }
    const holding = await this.prisma.workOrder.findFirst({
      where: { vehicleId: vehicle.id, status: OPEN_WORK_ORDER, signalledAt: null },
      select: { code: true, type: true },
    });
    if (holding) {
      throw new BadRequestException(
        holding.type === 'CLEANING'
          ? `O carro ${vehicle.code} já tem a limpeza ${holding.code} pedida`
          : `O carro ${vehicle.code} está na ${holding.code}: a limpeza já entra no fim dela`,
      );
    }
    if (vehicle.status !== VehicleStatus.AVAILABLE && vehicle.status !== VehicleStatus.IN_LINE) {
      throw new BadRequestException(`O carro ${vehicle.code} está em atendimento na garagem: a limpeza entra no fim do processo`);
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

  async finishCleaning(workOrderId: string, actorId: string): Promise<WorkOrderDetail> {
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
      // A OS de limpeza não passou pela oficina: o carro segue "em limpeza" até a liberação,
      // nunca "em inspeção".
      if (cleaning.workOrder.type !== 'CLEANING') {
        await tx.workOrder.update({
          where: { id: workOrderId },
          data: { status: WorkOrderStatus.TECH_CLOSED },
        });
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
    return this.findOne(workOrderId);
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
  async release(id: string, actorId: string, actorRole: UserRole): Promise<WorkOrderDetail> {
    if (actorRole !== UserRole.MANUTENCAO && actorRole !== UserRole.ADMIN) {
      throw new ForbiddenException(
        'A liberação é exclusiva da Manutenção (RN-04): nenhuma outra área pode devolver o carro à operação',
      );
    }

    const workOrder = await this.requireEntered(id);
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

      // Preventiva programada: a parada se encerra com a OS. Em execução para
      // sempre, ela impediria a próxima programação do carro.
      if (workOrder.scheduledMaintenanceId) {
        // Preventiva liberada pela metade (passos não iniciados saíram da ficha): a parada volta a
        // ficar em aberto só com o que falta, para continuar na lista de preventivas para encaixar.
        const [scope, done] = await Promise.all([
          tx.scheduleScopeItem.findMany({
            where: { scheduledMaintenanceId: workOrder.scheduledMaintenanceId },
            select: { id: true, maintenanceTask: { select: { description: true } }, backlogItem: { select: { description: true } } },
          }),
          tx.workOrderTask.findMany({
            where: { workOrderId: id, status: { in: [TaskStatus.DONE, TaskStatus.APPROVED, TaskStatus.IN_INSPECTION] } },
            select: { description: true },
          }),
        ]);
        const finished = new Set(done.map((t) => t.description));
        const stepOf = (s: (typeof scope)[number]) => s.maintenanceTask?.description ?? s.backlogItem?.description ?? 'Item do escopo';
        const executed = scope.filter((s) => finished.has(stepOf(s)));
        if (scope.length > 0 && executed.length < scope.length) {
          await tx.scheduleScopeItem.deleteMany({ where: { id: { in: executed.map((s) => s.id) } } });
          await tx.scheduledMaintenance.update({ where: { id: workOrder.scheduledMaintenanceId }, data: { status: ScheduleStatus.PLANNED } });
          // A parada só se liga a uma OS: solta desta para a próxima poder recebê-la.
          await tx.workOrder.update({ where: { id }, data: { scheduledMaintenanceId: null } });
        } else {
          await tx.scheduledMaintenance.update({
            where: { id: workOrder.scheduledMaintenanceId },
            data: { status: ScheduleStatus.DONE },
          });
        }
      }

      await this.queue.finish(tx, id);

      // A OS aberta à mão não devolve carro nenhum à operação: o aviso é só da conclusão.
      const title = manual ? `${workOrder.code} concluída no carro ${workOrder.vehicle.code}` : `Carro ${workOrder.vehicle.code} liberado`;
      const body = manual
        ? 'OS aberta à mão: o carro não contou como parado.'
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

    const active = workOrder.tasks.filter((t) => t.status !== TaskStatus.CANCELLED);
    const unsettled = active.filter((t) => !TASK_STATUSES_SETTLED.includes(t.status));
    // OS de limpeza: sem serviço não há o que concluir nem inspecionar. Se a avaria virou
    // conserto ("Consertar agora"), o serviço segue as regras de qualquer OS.
    const cleaningOnly = workOrder.type === 'CLEANING' && active.length === 0;
    const allTasksSettled = cleaningOnly || (active.length > 0 && unsettled.length === 0);

    if (active.length === 0 && !cleaningOnly) {
      blockingReasons.push('A OS não tem nenhum serviço registrado');
    } else if (unsettled.length > 0) {
      blockingReasons.push(
        `${unsettled.length} serviço(s) ainda não concluído(s): ${unsettled.map((t) => t.code).join(', ')}`,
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

    // A OS aberta à mão não tem relógio: zero, mesmo com segmento de antes da regra.
    const manual = isManualWorkOrder(workOrder);
    const [breakdown, gates, minutes] = await Promise.all([
      manual ? Promise.resolve([]) : this.downtime.breakdown(id, now),
      this.evaluateGates(id),
      manual
        ? Promise.resolve(0)
        : workOrder.downtimeMinutes !== null
          ? Promise.resolve(workOrder.downtimeMinutes)
          : this.downtime.currentMinutes(id, now),
    ]);

    // A OS sinalizada mostra o que a entrada na garagem vai encontrar; a que segura
    // o carro mostra as sinalizadas do mesmo carro, que podem ser feitas junto.
    const awaitingEntry = workOrder.status === WorkOrderStatus.AWAITING_ENTRY;
    const holdsVehicle =
      !awaitingEntry && workOrder.status !== WorkOrderStatus.RELEASED && workOrder.status !== WorkOrderStatus.CANCELLED;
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
      openedAt: workOrder.openedAt.toISOString(),
      estimatedCompletionAt: workOrder.estimatedCompletionAt?.toISOString() ?? null,
      signalledAt: workOrder.signalledAt?.toISOString() ?? null,
      isManual: manual,
      cancelledAt: workOrder.cancelledAt?.toISOString() ?? null,
      cancelReason: workOrder.cancelReason,
      entry,
      awaitingSiblings: awaitingSiblings.map((w) => ({ id: w.id, code: w.code, reason: reasonOf(w) })),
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
      // "Em aberto" é o que segura carro na garagem; a OS que aguarda entrada se pede
      // pelo status, e o status pedido vale mais que o "em aberto".
      ...(query.onlyOpen && !query.status ? { status: HOLDING_WORK_ORDER } : {}),
      ...(query.releasing
        ? { status: { in: [WorkOrderStatus.TECH_CLOSED, WorkOrderStatus.IN_INSPECTION, WorkOrderStatus.IN_CLEANING] } }
        : {}),
      ...(query.onlyOverdue ? { releasedAt: null, estimatedCompletionAt: { lt: new Date() } } : {}),
      ...(query.lot ? { vehicle: { ccoPrefix: { startsWith: query.lot } } } : {}),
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
          tasks: { select: { status: true, code: true, description: true, reopenedCount: true } },
          cleaning: STAGE_SELECT.cleaning,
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
        estimatedCompletionAt: r.estimatedCompletionAt?.toISOString() ?? null,
        downtimeMinutes: isManualWorkOrder(r) ? 0 : (r.downtimeMinutes ?? (await this.downtime.currentMinutes(r.id, now))),
        isManual: isManualWorkOrder(r),
        isOverdue:
          !r.releasedAt && r.status !== WorkOrderStatus.CANCELLED && !!r.estimatedCompletionAt && r.estimatedCompletionAt < now,
        execution: r.execution as WorkOrderSummary['execution'],
        supplierName: r.supplierName,
        taskCount: r.tasks.length,
        tasksDone: r.tasks.filter((t) => TASK_STATUSES_SETTLED.includes(t.status)).length,
        stage: stageOf(r),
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
    if (!task) throw new NotFoundException('Sub-OS não encontrada');
    return task;
  }

  private async requireCleaning(workOrderId: string) {
    const cleaning = await this.prisma.cleaning.findUnique({ where: { workOrderId }, include: { workOrder: { select: { status: true, type: true } } } });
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
