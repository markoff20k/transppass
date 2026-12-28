import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  CleaningStatus,
  InspectionResult,
  MaterialRequestStatus,
  Prisma,
  QueueStatus,
  ReasonCodeList,
  TaskStatus,
  VehicleStatus,
  WorkOrderStatus,
  WorkOrderType,
} from '@prisma/client';
import {
  GARAGE_HISTORY_LIST_MAX_DAYS,
  GARAGE_RETURN_DEFAULT_HOURS,
  TASK_STATUSES_SETTLED,
  failureModeByCode,
  failureModesFor,
  isPositionAllowed,
  isReworkTask,
  officeStageOf,
  officeStatusOf,
  subsystemByCode,
  systemByCode,
  type GarageActionResult,
  type GarageFinishTaskInput,
  type GarageReceivePartInput,
  isAwaitingWithdrawal,
  type GarageMechanicRow,
  type GarageMechanicTask,
  type GarageMechanics,
  type GarageBoxState,
  type FoundDefectOptions,
  type GarageCauseOption,
  type GarageOperationInput,
  type GaragePartInput,
  type GaragePartResult,
  type GaragePartSuggestion,
  type TriagePartSuggestions,
  type GarageReleaseBlocker,
  type GarageReleaseCheck,
  type GarageReleaseInput,
  type GarageReleaseResult,
  type GarageReleaseTask,
  type GarageSheet,
  type GarageSheetPeriod,
  type GarageSheetCounters,
  type GarageSheetRow,
  type GarageStartServiceInput,
  type GarageTaskMechanicsInput,
  type OfficeStatus,
  type OfficeStatusInput,
  type WorkOrderDetail,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { DowntimeService } from '../common/downtime.service';
import { isManualWorkOrder, STOPS_VEHICLE } from '../common/manual-work-order';
import { linkGroupOf } from '../common/linked-work-order';
import { FLEET_UNIVERSE } from '../dashboard/fleet-group';
import { syncVehicleWithWorkOrder } from '../common/vehicle-status';
import { LeaderConfirmService, type ConfirmedLeader } from '../auth/leader-confirm.service';
import { QueueService } from '../queue/queue.service';
import { MaterialsService } from '../materials/materials.service';
import { kitHeldQty, kitHoldsByMaterial } from '../materials/kit-separation';
import { WorkOrdersService } from '../work-orders/work-orders.service';
import { loadFoundDefects } from '../catalog/found-defects';
import { taskTechnicianIds } from '../common/task-technicians';

export { foundLabel } from '../catalog/found-defects';

const HOUR_MS = 3_600_000;
const CLOSED: WorkOrderStatus[] = [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED];
/** Até o encerramento técnico a ficha recebe serviço e peça, e o carro pode sair para rodar. */
const RECEIVES_SERVICES: WorkOrderStatus[] = [WorkOrderStatus.OPEN, WorkOrderStatus.IN_PROGRESS, WorkOrderStatus.WAITING_PART];
/** Pedido de peça que ainda não saiu do almoxarifado. */
const PART_REQUESTED: MaterialRequestStatus[] = [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.SEPARATED];
const PART_OPEN: MaterialRequestStatus[] = [...PART_REQUESTED, MaterialRequestStatus.WAITING_PART];
const TYPE_LETTER: Record<WorkOrderType, 'C' | 'P' | 'L'> = { CORRECTIVE: 'C', PREVENTIVE: 'P', CLEANING: 'L' };
/** Motivo de espera de peça usado quando a tela não escolhe um: "sem estoque". */
const DEFAULT_PART_REASON = 'SEMEST';
/** Prazo assumido para a peça quando a tela não informa: o Estoque corrige ao tratar o pedido. */
const DEFAULT_PART_WAIT_HOURS = 24;
const MAX_CAUSES = 6;
const MAX_SUGGESTIONS = 6;
const SUGGESTION_TTL_MS = 5 * 60_000;

/** A 0h de hoje em São Paulo (UTC-3, sem horário de verão), seja qual for o fuso do processo. */
const SAO_PAULO_OFFSET_MS = 3 * HOUR_MS;
export function saoPauloDayStart(now: Date): Date {
  const local = new Date(now.getTime() - SAO_PAULO_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) + SAO_PAULO_OFFSET_MS);
}

/** A 0h de um dia AAAA-MM-DD em São Paulo. */
export function saoPauloIsoDayStart(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d) + SAO_PAULO_OFFSET_MS);
}

/** O resumo do período: quantas fichas, quantas entraram, quantas saíram e quantas seguem abertas. */
export function periodOf(rows: GarageSheetRow[], range: { from: string; to: string }, start: Date, end: Date): GarageSheetPeriod {
  const inside = (iso: string | null) => !!iso && Date.parse(iso) >= start.getTime() && Date.parse(iso) < end.getTime();
  return {
    from: range.from,
    to: range.to,
    total: rows.length,
    entered: rows.filter((r) => inside(r.enteredAt)).length,
    released: rows.filter((r) => inside(r.releasedAt)).length,
    stillOpen: rows.filter((r) => r.status !== 'ENCERRADA').length,
    historical: 0,
    historicalListed: false,
  };
}

/** Serviço da preventiva encaixada (OS ligada) na ficha do carro: S01 da OS ligada vira P01. */
export const linkedTaskCode = (code: string) => code.replace(/^S/, 'P');

/** Como a garagem chama o mecânico: o primeiro nome. */
const nicknameOf = (name: string | null | undefined) => (name ? (name.trim().split(/\s+/)[0] ?? null) : null);

/** Uma consulta só traz tudo o que a linha da planilha mostra. */
const SHEET_SELECT = {
  id: true,
  code: true,
  type: true,
  status: true,
  vehicleId: true,
  eventId: true,
  openedAt: true,
  signalledAt: true,
  estimatedCompletionAt: true,
  techClosedAt: true,
  releasedAt: true,
  vehicle: { select: { code: true } },
  event: {
    select: {
      reportedAt: true,
      reportedDescription: true,
      ccoDefect: true,
      failureModeCode: true,
      subsystemCode: true,
      position: true,
      isSafety: true,
      catalogItem: { select: { description: true, isSafety: true } },
    },
  },
  scheduledMaintenance: { select: { package: { select: { name: true } } } },
  queueEntry: { select: { enteredAt: true, estimatedCompletionAt: true } },
  cleaning: { select: { status: true, reason: true, _count: { select: { damageReports: { where: { backlogItem: { is: null } } } } } } },
  tasks: {
    orderBy: { code: 'asc' },
    select: {
      id: true,
      code: true,
      description: true,
      status: true,
      reopenedCount: true,
      startedAt: true,
      technicianId: true,
      technicianIds: true,
      confirmedSubsystemCode: true,
      technician: { select: { name: true } },
      inspections: { orderBy: { inspectedAt: 'desc' }, take: 1, select: { inspectorId: true, result: true } },
    },
  },
  materialRequests: { where: { status: { in: PART_OPEN } }, select: { status: true, blocksTask: true } },
} satisfies Prisma.WorkOrderSelect;

type SheetWorkOrder = Prisma.WorkOrderGetPayload<{ select: typeof SHEET_SELECT }>;

/**
 * A Garagem como a oficina trabalha: a planilha das fichas e as caixinhas O A B L.
 *
 * Nenhuma regra de negócio mora aqui. Cada ação valida o token de confirmação e chama os
 * serviços que já existem (OS, materiais, fila) com o Líder confirmado como autor: é o nome
 * dele que fica na OS, no pedido de peça, na inspeção e na auditoria, e é o papel dele que
 * vale onde o serviço confere papel (liberação, RN-04). A única transição nova é a caixinha O
 * (o carro sai para rodar com a ficha aberta), descrita em `operation`.
 */
@Injectable()
export class GarageService {
  private readonly suggestionCache = new Map<string, { at: number; rows: { id: string; timesUsed: number }[] }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly downtime: DowntimeService,
    private readonly confirm: LeaderConfirmService,
    private readonly queue: QueueService,
    private readonly materials: MaterialsService,
    private readonly workOrders: WorkOrdersService,
  ) {}

  // --- Planilha ------------------------------------------------------------------

  /**
   * Uma linha por ficha aberta, mais as liberadas hoje, já com o status e as caixinhas.
   * Com um período (AAAA-MM-DD, São Paulo): as fichas que estiveram na garagem naqueles dias,
   * isto é, abertas até o fim do período e não liberadas antes do início. Hoje é a garagem de agora.
   */
  async sheet(range?: { from: string; to: string }): Promise<GarageSheet> {
    const now = new Date();
    const todayStart = saoPauloDayStart(now);
    const isToday = range && range.from === range.to && saoPauloIsoDayStart(range.from).getTime() === todayStart.getTime();
    const past = range && !isToday ? range : null;
    const start = past ? saoPauloIsoDayStart(past.from) : todayStart;
    const end = past ? new Date(saoPauloIsoDayStart(past.to).getTime() + 24 * HOUR_MS) : null;

    const [rootOrders, totalVehicles] = await Promise.all([
      this.prisma.workOrder.findMany({
        // Uma linha por ficha do carro: a OS ligada (limpeza do encerramento, preventiva encaixada)
        // entra na linha da OS de origem, como quando os passos eram dela.
        where: end
          ? {
              status: { not: WorkOrderStatus.CANCELLED },
              originWorkOrderId: null,
              openedAt: { lt: end },
              OR: [{ status: { notIn: CLOSED } }, { releasedAt: { gte: start } }],
            }
          : { originWorkOrderId: null, OR: [{ status: { notIn: CLOSED } }, { status: WorkOrderStatus.RELEASED, releasedAt: { gte: start } }] },
        select: SHEET_SELECT,
      }),
      // Só a frota (FLEET_UNIVERSE), como no Dashboard: guincho e carro de treinamento ficam fora.
      this.prisma.vehicle.count({ where: { isActive: true, ...FLEET_UNIVERSE } }),
    ]);
    const { orders: workOrders, linkedCode } = await this.withLinkedPreventive(rootOrders);

    // Quem aprovou cada tarefa (o Líder da inspeção): uma consulta para todos.
    const inspectorIds = [...new Set(workOrders.flatMap((wo) => wo.tasks.map((t) => t.inspections?.[0]?.inspectorId).filter((x): x is string => !!x)))];
    const inspectors = inspectorIds.length ? await this.prisma.user.findMany({ where: { id: { in: inspectorIds } }, select: { id: true, name: true } }) : [];
    const inspectorName = new Map(inspectors.map((u) => [u.id, u.name]));

    // Mecânico do último serviço de cada carro que ainda não começou: uma consulta para todos.
    const toStart = workOrders.filter((wo) => ['PENDENTE', 'AGUARDANDO'].includes(officeStatusOf(statusInput(wo))));
    const lastTechnician = await this.lastTechnicianByVehicle([...new Set(toStart.map((wo) => wo.vehicleId))]);
    // Os mecânicos de cada serviço (vários, no mesmo nível): os nomes numa consulta só.
    const techName = await this.technicianNames(workOrders.flatMap((wo) => wo.tasks.flatMap((t) => taskTechnicianIds(t))));

    const rows = workOrders
      .map((wo) => toRow(wo, now, lastTechnician.get(wo.vehicleId) ?? null, inspectorName, linkedCode, techName))
      // Mais antiga primeiro; as encerradas no fim, da mais recente para a mais antiga.
      .sort((a, b) => {
        const closed = Number(a.status === 'ENCERRADA') - Number(b.status === 'ENCERRADA');
        if (closed) return closed;
        if (a.status === 'ENCERRADA') return (b.releasedAt ?? '').localeCompare(a.releasedAt ?? '');
        return a.enteredAt.localeCompare(b.enteredAt);
      });

    const sheet: GarageSheet = { generatedAt: now.toISOString(), rows, counters: countersOf(rows, totalVehicles) };
    if (past && end) {
      // Data passada: as fichas do histórico importado abertas no período entram no fim, só para consulta.
      // São ~250 por dia: linha a linha só até uma semana; acima disso, só a contagem.
      const listed = (end.getTime() - start.getTime()) / (24 * HOUR_MS) <= GARAGE_HISTORY_LIST_MAX_DAYS;
      const history = listed ? await this.historyRows(start, end) : [];
      const historical = listed
        ? history.length
        : await this.prisma.maintenanceRecord.count({ where: { openedAt: { gte: start, lt: end } } });
      sheet.period = { ...periodOf(rows, past, start, end), historical, historicalListed: listed };
      sheet.rows = [...rows, ...history];
    }
    return sheet;
  }

  /**
   * A preventiva encaixada (OS ligada) faz parte da ficha do carro: os serviços e as peças dela
   * entram na linha da OS de origem. `linkedCode` diz de que OS é cada serviço que veio dela.
   */
  private async withLinkedPreventive(orders: SheetWorkOrder[]): Promise<{ orders: SheetWorkOrder[]; linkedCode: Map<string, string> }> {
    const linkedCode = new Map<string, string>();
    if (!orders.length) return { orders, linkedCode };
    const linked = await this.prisma.workOrder.findMany({
      where: { originWorkOrderId: { in: orders.map((o) => o.id) }, type: WorkOrderType.PREVENTIVE, status: { not: WorkOrderStatus.CANCELLED } },
      select: { id: true, originWorkOrderId: true, code: true, tasks: SHEET_SELECT.tasks, materialRequests: SHEET_SELECT.materialRequests },
    });
    if (!linked.length) return { orders, linkedCode };
    const byOrigin = new Map<string, typeof linked>();
    for (const l of linked) for (const t of l.tasks) linkedCode.set(t.id, l.code);
    // Na ficha, o serviço da preventiva ligada se chama P01, P02…: a S01 da ficha é sempre a corretiva.
    const renamed = linked.map((l) => ({ ...l, tasks: l.tasks.map((t) => ({ ...t, code: linkedTaskCode(t.code) })) }));
    for (const l of renamed) byOrigin.set(l.originWorkOrderId!, [...(byOrigin.get(l.originWorkOrderId!) ?? []), l]);
    return {
      orders: orders.map((o) => {
        const extra = byOrigin.get(o.id);
        if (!extra) return o;
        return {
          ...o,
          tasks: [...o.tasks, ...extra.flatMap((l) => l.tasks)],
          materialRequests: [...o.materialRequests, ...extra.flatMap((l) => l.materialRequests)],
          linkedIds: extra.map((l) => l.id),
        };
      }),
      linkedCode,
    };
  }

  /** Fichas do histórico importado abertas entre `start` e `end`, como linhas da planilha (mais recente primeiro). */
  private async historyRows(start: Date, end: Date): Promise<GarageSheetRow[]> {
    const records = await this.prisma.maintenanceRecord.findMany({
      where: { openedAt: { gte: start, lt: end } },
      orderBy: { openedAt: 'desc' },
      select: {
        id: true,
        externalOs: true,
        ficha: true,
        vehicleId: true,
        openedAt: true,
        kindLabel: true,
        isPreventive: true,
        allegedText: true,
        allegedDetail: true,
        foundText: true,
        actions: true,
        mechanicReg: true,
        vehicle: { select: { code: true } },
        items: { select: { componentLabel: true } },
      },
    });
    // A matrícula vira o apelido quando o mecânico está cadastrado.
    const regs = [...new Set(records.map((r) => r.mechanicReg).filter((x): x is string => !!x))];
    const techs = regs.length
      ? await this.prisma.technician.findMany({ where: { registration: { in: regs } }, select: { registration: true, name: true } })
      : [];
    const nameOf = new Map(techs.map((t) => [t.registration, nicknameOf(t.name)]));
    return records.map((r) => historyRow(r, r.mechanicReg ? (nameOf.get(r.mechanicReg) ?? null) : null));
  }

  // --- Alocação dos mecânicos ----------------------------------------------------

  /**
   * Uma linha por mecânico ativo: a tarefa em execução (a mais antiga), as outras que ele tem
   * abertas nas fichas da garagem e o que concluiu hoje. Em serviço primeiro, depois os livres.
   */
  async mechanics(): Promise<GarageMechanics> {
    const now = new Date();
    const todayStart = saoPauloDayStart(now);
    const inGarage = { status: { notIn: [...CLOSED, WorkOrderStatus.AWAITING_ENTRY] } };
    const [technicians, tasks, unassigned] = await Promise.all([
      this.prisma.technician.findMany({
        where: { isActive: true },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, registration: true, specialty: { select: { name: true } } },
      }),
      this.prisma.workOrderTask.findMany({
        where: {
          technicianId: { not: null },
          status: { not: TaskStatus.CANCELLED },
          OR: [{ workOrder: inGarage, status: { not: TaskStatus.APPROVED } }, { finishedAt: { gte: todayStart } }],
        },
        orderBy: [{ startedAt: 'asc' }, { code: 'asc' }],
        select: {
          id: true,
          code: true,
          description: true,
          status: true,
          technicianId: true,
          technicianIds: true,
          startedAt: true,
          finishedAt: true,
          workOrder: { select: { id: true, code: true, vehicle: { select: { code: true } } } },
        },
      }),
      this.prisma.workOrderTask.count({ where: { technicianId: null, status: TaskStatus.PENDING, workOrder: inGarage } }),
    ]);

    const byTechnician = new Map<string, typeof tasks>();
    // Serviço com vários mecânicos: conta para cada um deles (todos em serviço, no mesmo nível).
    for (const t of tasks) {
      for (const id of taskTechnicianIds(t)) {
        const list = byTechnician.get(id) ?? [];
        list.push(t);
        byTechnician.set(id, list);
      }
    }
    const rows = technicians.map((tech) => mechanicRow(tech, byTechnician.get(tech.id) ?? [], todayStart));
    rows.sort((a, b) => Number(a.status === 'LIVRE') - Number(b.status === 'LIVRE') || a.nickname.localeCompare(b.nickname, 'pt-BR'));
    const busy = rows.filter((r) => r.status === 'EM_SERVICO').length;
    return {
      generatedAt: now.toISOString(),
      counters: {
        total: rows.length,
        busy,
        free: rows.length - busy,
        runningTasks: tasks.filter((t) => t.status === TaskStatus.IN_PROGRESS).length,
        unassigned,
      },
      rows,
    };
  }

  /** Nome de cada mecânico pelo id, para os serviços com vários mecânicos. */
  private async technicianNames(ids: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const list = await this.prisma.technician.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
    return new Map(list.map((t) => [t.id, t.name]));
  }

  private async lastTechnicianByVehicle(vehicleIds: string[]): Promise<Map<string, { id: string; name: string }>> {
    const out = new Map<string, { id: string; name: string }>();
    if (!vehicleIds.length) return out;
    const tasks = await this.prisma.workOrderTask.findMany({
      where: {
        technicianId: { not: null },
        startedAt: { not: null },
        technician: { isActive: true },
        workOrder: { vehicleId: { in: vehicleIds } },
      },
      orderBy: { startedAt: 'desc' },
      take: 500,
      select: { technicianId: true, technician: { select: { name: true } }, workOrder: { select: { vehicleId: true } } },
    });
    for (const t of tasks) {
      if (!t.technicianId || !t.technician || out.has(t.workOrder.vehicleId)) continue;
      out.set(t.workOrder.vehicleId, { id: t.technicianId, name: t.technician.name });
    }
    return out;
  }

  // --- Iniciar serviço -----------------------------------------------------------

  /**
   * "Iniciar serviço": o Líder diz quem pegou a ficha. O mecânico é designado aos serviços
   * pendentes e eles começam; a OS sai da fila e passa a execução pelo início do serviço.
   */
  async startService(workOrderId: string, input: GarageStartServiceInput, sessionUserId: string): Promise<GarageActionResult> {
    const leader = await this.confirm.verify(input.confirmToken, sessionUserId);
    const workOrder = await this.requireOpen(workOrderId);
    if (workOrder.status === WorkOrderStatus.AWAITING_ENTRY) {
      throw new BadRequestException('O carro está na rua. Desmarque a caixinha O quando ele voltar.');
    }

    const technicianIds = [...new Set(input.technicianIds?.length ? input.technicianIds : input.technicianId ? [input.technicianId] : [])];
    const team = await this.activeMechanics(technicianIds);

    let tasks = workOrder.tasks.filter((t) => t.status !== TaskStatus.CANCELLED);
    if (!tasks.length) {
      // Ficha de evento que ainda não tem o serviço da falha: ele nasce aqui, como no início da OS.
      if (!workOrder.eventId) throw new BadRequestException('Esta ficha não tem serviço lançado. Lance o serviço na OS antes de iniciar.');
      await this.workOrders.addEventTask(workOrderId, leader.id);
      tasks = (await this.requireOpen(workOrderId)).tasks.filter((t) => t.status !== TaskStatus.CANCELLED);
    }

    const wanted = input.taskIds ? new Set(input.taskIds) : null;
    const pending = tasks.filter((t) => t.status === TaskStatus.PENDING && (!wanted || wanted.has(t.id)));
    if (!pending.length) {
      // O "Iniciar" de um serviço da lista: ele já não está pendente (outra tela andou na frente).
      if (wanted) throw new BadRequestException('Este serviço não está mais pendente. Confira a lista da ficha.');
      if (tasks.some((t) => t.status === TaskStatus.BLOCKED_BY_MATERIAL)) {
        throw new BadRequestException('O serviço está parado esperando peça. Ele segue quando a peça chegar.');
      }
      if (tasks.some((t) => t.status === TaskStatus.IN_PROGRESS)) throw new BadRequestException('O serviço desta ficha já está em andamento.');
      throw new BadRequestException('Não há serviço a iniciar nesta ficha.');
    }

    for (const task of pending) {
      // Os mecânicos escolhidos, todos no mesmo nível, ficam no serviço (a lista inteira).
      if (!sameMechanics(taskTechnicianIds(task), technicianIds)) {
        await this.workOrders.updateTask(task.id, { technicianIds }, leader.id);
      }
      await this.workOrders.startTask(task.id, leader.id);
    }

    await this.audit.write({
      actorId: leader.id,
      action: 'garage.startService',
      entity: 'WorkOrder',
      entityId: workOrderId,
      after: { technicianIds, tasks: pending.map((t) => t.code), sessionUserId },
    });

    const what = pending.length === 1 ? 'Serviço iniciado' : `${pending.length} serviços iniciados`;
    return { workOrderId, message: `${what} com ${namesText(team)}.` };
  }

  /**
   * "Mecânicos do serviço" (botão ao lado dos nomes na lista da ficha): a lista inteira de
   * mecânicos, todos no mesmo nível. Adiciona, tira e substitui de uma vez; vale em qualquer
   * etapa até a conclusão, inclusive com o serviço em execução. O Líder confirma com o PIN.
   */
  async setTaskMechanics(workOrderId: string, input: GarageTaskMechanicsInput, sessionUserId: string): Promise<GarageActionResult> {
    const leader = await this.confirm.verify(input.confirmToken, sessionUserId);
    const workOrder = await this.requireOpen(workOrderId);
    const task = workOrder.tasks.find((t) => t.id === input.taskId);
    if (!task) throw new BadRequestException('Este serviço não é desta ficha. Confira a lista da ficha.');
    const technicianIds = [...new Set(input.technicianIds)];
    const before = taskTechnicianIds(task);
    // Quem já está no serviço pode ficar mesmo desativado depois; só quem entra agora precisa estar ativo.
    const team = await this.activeMechanics(technicianIds, before);
    if (sameMechanics(before, technicianIds)) return { workOrderId, message: `Nada mudou: ${task.displayCode} segue com ${namesText(team)}.` };

    // A regra de "até a conclusão" e a auditoria do serviço ficam na OS (updateTask).
    await this.workOrders.updateTask(task.id, { technicianIds }, leader.id);
    await this.audit.write({
      actorId: leader.id,
      action: 'garage.taskMechanics',
      entity: 'WorkOrderTask',
      entityId: task.id,
      before: { technicianIds: before },
      after: { technicianIds, code: task.displayCode, sessionUserId },
    });
    return { workOrderId, message: `${task.displayCode} com ${namesText(team)}.` };
  }

  /**
   * Os apelidos dos mecânicos pedidos, na ordem pedida. Quem entra agora precisa estar ativo; quem
   * já estava no serviço (keep) pode ter sido desativado depois e continua valendo.
   */
  private async activeMechanics(ids: string[], keep: string[] = []): Promise<string[]> {
    if (!ids.length) throw new BadRequestException('Escolha o mecânico');
    const found = await this.prisma.technician.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, isActive: true } });
    const byId = new Map(found.map((t) => [t.id, t]));
    if (ids.some((id) => !byId.has(id) || (!byId.get(id)!.isActive && !keep.includes(id)))) throw new BadRequestException('Mecânico inválido ou inativo');
    return ids.map((id) => nicknameOf(byId.get(id)?.name) ?? '');
  }

  /**
   * "Concluir" de uma tarefa da lista: o mecânico avisa o Líder, e o Líder conclui aqui, sem ir à
   * OS. Tarefa da falha (com subsistema) pede o defeito constatado da tabela da Transppass; o modo
   * de falha segue o alegado no evento. Checklist e peça em aberto continuam travando (finishTask).
   */
  /**
   * "Confirmar recebimento" pela Garagem: a peça tinha saldo ("A retirar"), o mecânico retirou e o
   * Líder confirma com a senha dele. A peça sai do saldo nessa hora, como na OS.
   */
  async receivePart(workOrderId: string, input: GarageReceivePartInput, sessionUserId: string): Promise<GarageActionResult> {
    const leader = await this.confirm.verify(input.confirmToken, sessionUserId);
    // A peça pode ser de um serviço da preventiva encaixada (OS ligada): vale o grupo da ficha.
    const group = await linkGroupOf(this.prisma, workOrderId);
    const request = await this.prisma.materialRequest.findFirst({
      where: { id: input.requestId, workOrderId: { in: group.ids } },
      select: { id: true },
    });
    if (!request) throw new BadRequestException('Peça não encontrada nesta ficha. Feche o painel e abra de novo.');
    const done = await this.materials.confirmReceipt(request.id, { receivedByName: leader.name, serialNumber: input.serialNumber }, leader.id);
    return { workOrderId, message: `Recebimento confirmado: ${done.materialDescription}.` };
  }

  async finishTask(workOrderId: string, input: GarageFinishTaskInput, sessionUserId: string): Promise<GarageActionResult> {
    const leader = await this.confirm.verify(input.confirmToken, sessionUserId);
    const state = await this.releaseState(workOrderId);
    const task = state.tasks.find((t) => t.id === input.taskId);
    if (!task) throw new BadRequestException('Serviço não encontrado nesta ficha.');
    if (task.status !== TaskStatus.IN_PROGRESS) throw new BadRequestException('Só o serviço em andamento pode ser concluído. Confira a lista da ficha.');

    const subsystem = subsystemByCode(task.subsystemCode);
    let finish = {};
    if (subsystem) {
      const found = await this.foundOptions(subsystem.systemCode);
      if (found.all.length && !input.foundCode) throw new BadRequestException('Informe o defeito constatado.');
      if (input.foundCode && !found.all.some((f) => f.code === input.foundCode)) throw new BadRequestException('Defeito constatado inválido para este sistema.');
      const alleged = state.extra.event?.failureModeCode ?? null;
      const mode = alleged && failureModesFor(subsystem.systemCode).some((m) => m.code === alleged) ? alleged : 'IN';
      finish = { confirmedFailureModeCode: mode, confirmedSubsystemCode: subsystem.code, ...(input.foundCode ? { confirmedFoundCode: input.foundCode } : {}) };
    }
    await this.workOrders.finishTask(task.id, finish, leader.id);

    await this.audit.write({
      actorId: leader.id,
      action: 'garage.finishTask',
      entity: 'WorkOrder',
      entityId: workOrderId,
      after: { task: task.code, foundCode: input.foundCode ?? null, sessionUserId },
    });
    return { workOrderId, message: `Serviço ${task.code} concluído.` };
  }

  // --- Caixinha O: carro na rua com a ficha aberta -------------------------------

  /**
   * Marcar O: o carro sai para rodar com a ficha aberta e volta depois para o serviço. A OS
   * volta a "aguardando atuação", que é o estado em que a OS aberta à mão já sinaliza um
   * serviço com o carro rodando: sai da fila, o relógio de indisponibilidade para e o carro
   * volta a disponível. Desmarcar O devolve a ficha à garagem (`returnHeldToGarage`); na OS
   * aberta à mão é a entrada de sempre (`enter`).
   *
   * Sem mudança de banco, o que não existe: um estado próprio de "em operação" (a ficha fica
   * igual à OS que aguarda a primeira atuação) e uma causa de relógio para o tempo na rua (o
   * relógio fica sem segmento aberto, e a volta abre outro). A saída e a volta ficam na
   * auditoria (garage.operation.on / garage.operation.off).
   */
  async operation(workOrderId: string, input: GarageOperationInput, sessionUserId: string): Promise<GarageActionResult> {
    const leader = await this.confirm.verify(input.confirmToken, sessionUserId);
    return input.on
      ? this.sendToOperation(workOrderId, leader, sessionUserId)
      : this.returnFromOperation(workOrderId, input.estimatedCompletionAt, leader, sessionUserId);
  }

  private async sendToOperation(workOrderId: string, leader: ConfirmedLeader, sessionUserId: string): Promise<GarageActionResult> {
    const now = new Date();
    const before = await this.prisma.$transaction(async (tx) => {
      const found = await tx.workOrder.findUnique({ where: { id: workOrderId }, select: { vehicleId: true } });
      if (!found) throw new NotFoundException('OS não encontrada');
      // A mesma trava da entrada na garagem: saída e volta do mesmo carro se enfileiram.
      await tx.$queryRaw`SELECT id FROM vehicles WHERE id = ${found.vehicleId}::uuid FOR UPDATE`;

      const wo = await tx.workOrder.findUnique({
        where: { id: workOrderId },
        select: {
          status: true,
          type: true,
          vehicleId: true,
          signalledAt: true,
          eventId: true,
          techClosedAt: true,
          estimatedCompletionAt: true,
          originWorkOrderId: true,
          tasks: { select: { code: true, status: true } },
          // A preventiva encaixada (OS ligada) sai e volta junto: os serviços dela contam como os da ficha.
          linked: { where: { status: { notIn: CLOSED } }, select: { id: true, tasks: { select: { code: true, status: true } } } },
        },
      });
      if (!wo) throw new NotFoundException('OS não encontrada');
      if (wo.originWorkOrderId) throw new BadRequestException('Esta OS é ligada a outra: use a ficha da OS de origem.');
      if (wo.status === WorkOrderStatus.RELEASED) throw new BadRequestException('Esta OS já foi liberada');
      if (wo.status === WorkOrderStatus.CANCELLED) throw new BadRequestException('Esta OS foi cancelada');
      if (wo.status === WorkOrderStatus.AWAITING_ENTRY) throw new BadRequestException('O carro já está na rua com a ficha aberta.');
      if (wo.type === WorkOrderType.CLEANING) throw new BadRequestException('A ficha de limpeza não sai para a operação: o carro segue para a limpeza.');
      if (wo.techClosedAt || !RECEIVES_SERVICES.includes(wo.status)) {
        throw new BadRequestException('A ficha já foi encerrada tecnicamente: o carro sai pela liberação.');
      }
      const running = [...wo.tasks, ...(wo.linked ?? []).flatMap((l) => l.tasks)].filter((t) => t.status === TaskStatus.IN_PROGRESS);
      if (running.length) {
        throw new BadRequestException(`Há serviço em andamento (${running.map((t) => t.code).join(', ')}): o carro só sai para rodar com o serviço parado.`);
      }

      await tx.workOrder.update({
        where: { id: workOrderId },
        data: { status: WorkOrderStatus.AWAITING_ENTRY, estimatedCompletionAt: null },
      });
      if (wo.linked?.length) {
        await tx.workOrder.updateMany({
          where: { id: { in: wo.linked.map((l) => l.id) } },
          data: { status: WorkOrderStatus.AWAITING_ENTRY, estimatedCompletionAt: null },
        });
      }

      // Sai da fila (posições e previsões dos outros se ajustam). A entrada antiga fica no
      // histórico, cancelada e solta da OS: a volta cria uma entrada nova.
      await this.queue.finish(tx, workOrderId);
      await tx.queueEntry.updateMany({ where: { workOrderId }, data: { status: QueueStatus.CANCELLED, workOrderId: null } });

      // A OS aberta à mão nunca contou o carro como parado: não há relógio nem status a desfazer.
      if (!isManualWorkOrder(wo)) {
        await this.downtime.pause(tx, workOrderId, now);
        const other = await tx.workOrder.findFirst({
          where: { vehicleId: wo.vehicleId, id: { not: workOrderId }, status: { notIn: [...CLOSED, WorkOrderStatus.AWAITING_ENTRY] }, ...STOPS_VEHICLE },
          orderBy: { openedAt: 'desc' },
          select: { id: true },
        });
        // Outra OS ainda segura o carro na garagem: vale o estado dela.
        if (other) await syncVehicleWithWorkOrder(tx, other.id);
        else await tx.vehicle.update({ where: { id: wo.vehicleId }, data: { status: VehicleStatus.AVAILABLE } });
      }

      return { status: wo.status, estimatedCompletionAt: wo.estimatedCompletionAt };
    });

    await this.audit.write({
      actorId: leader.id,
      action: 'garage.operation.on',
      entity: 'WorkOrder',
      entityId: workOrderId,
      before,
      after: { status: WorkOrderStatus.AWAITING_ENTRY, leftAt: now, sessionUserId },
    });

    return { workOrderId, message: 'Carro na rua com a ficha aberta. Desmarque a caixinha O quando ele voltar.' };
  }

  private async returnFromOperation(
    workOrderId: string,
    estimatedCompletionAt: Date | undefined,
    leader: ConfirmedLeader,
    sessionUserId: string,
  ): Promise<GarageActionResult> {
    const wo = await this.prisma.workOrder.findUnique({
      where: { id: workOrderId },
      select: { status: true, openedAt: true, signalledAt: true, eventId: true, originWorkOrderId: true },
    });
    if (!wo) throw new NotFoundException('OS não encontrada');
    if (wo.originWorkOrderId) throw new BadRequestException('Esta OS é ligada a outra: use a ficha da OS de origem.');
    if (wo.status === WorkOrderStatus.RELEASED) throw new BadRequestException('Esta OS já foi liberada');
    if (wo.status === WorkOrderStatus.CANCELLED) throw new BadRequestException('Esta OS foi cancelada');
    if (wo.status !== WorkOrderStatus.AWAITING_ENTRY) throw new BadRequestException('O carro não está na rua: a ficha já está na garagem.');

    const eta = estimatedCompletionAt ?? new Date(Date.now() + GARAGE_RETURN_DEFAULT_HOURS * HOUR_MS);
    // A OS aberta à mão nunca segurou o carro: a volta dela é a entrada de sempre.
    if (isManualWorkOrder(wo)) await this.workOrders.enter(workOrderId, { estimatedCompletionAt: eta }, leader.id);
    else await this.returnHeldToGarage(workOrderId, eta);

    await this.audit.write({
      actorId: leader.id,
      action: 'garage.operation.off',
      entity: 'WorkOrder',
      entityId: workOrderId,
      before: { status: WorkOrderStatus.AWAITING_ENTRY },
      after: { returnedAt: new Date(), estimatedCompletionAt: eta, sessionUserId },
    });

    return { workOrderId, message: 'Carro de volta na garagem. A ficha entrou na fila.' };
  }

  /**
   * A volta da ficha de evento ou de preventiva, numa transação só: ela volta a segurar o carro.
   * A abertura original (quando o carro parou) fica como está, a fila a recebe com a prioridade
   * que ela tinha (segurança, fast-track, socorro, preventiva) e ligada ao evento, o relógio
   * reabre na causa do estado e o carro acompanha.
   */
  private async returnHeldToGarage(workOrderId: string, eta: Date): Promise<void> {
    // RN-03: a previsão é compromisso de entrega; no passado, a ficha já voltaria atrasada.
    if (eta.getTime() <= Date.now()) throw new BadRequestException('A previsão de conclusão precisa ser depois de agora');

    await this.prisma.$transaction(async (tx) => {
      const found = await tx.workOrder.findUnique({ where: { id: workOrderId }, select: { vehicleId: true } });
      if (!found) throw new NotFoundException('OS não encontrada');
      await tx.$queryRaw`SELECT id FROM vehicles WHERE id = ${found.vehicleId}::uuid FOR UPDATE`;

      const wo = await tx.workOrder.findUnique({
        where: { id: workOrderId },
        select: {
          status: true,
          type: true,
          vehicleId: true,
          eventId: true,
          event: { select: { isSafety: true, isFastTrack: true, fieldService: { select: { id: true } } } },
        },
      });
      if (!wo) throw new NotFoundException('OS não encontrada');
      if (wo.status !== WorkOrderStatus.AWAITING_ENTRY) throw new BadRequestException('O carro não está na rua: a ficha já está na garagem.');

      const holding = await tx.workOrder.findFirst({
        where: { vehicleId: wo.vehicleId, id: { not: workOrderId }, status: { notIn: [...CLOSED, WorkOrderStatus.AWAITING_ENTRY] }, ...STOPS_VEHICLE },
        select: { code: true },
      });
      if (holding) {
        throw new BadRequestException(`O carro já está em manutenção pela ${holding.code}. Esta ficha volta para a garagem depois da liberação dela.`);
      }

      // Peça já dada como em falta: a ficha volta esperando por ela (Bacalhau). A preventiva
      // encaixada (OS ligada) volta junto, e a peça dela conta como da ficha.
      const linked = await tx.workOrder.findMany({
        where: { originWorkOrderId: workOrderId, status: WorkOrderStatus.AWAITING_ENTRY },
        select: { id: true, type: true },
      });
      const missingParts = await tx.materialRequest.count({
        where: { workOrderId: { in: [workOrderId, ...linked.map((l) => l.id)] }, status: MaterialRequestStatus.WAITING_PART },
      });
      const status = missingParts > 0 ? WorkOrderStatus.WAITING_PART : WorkOrderStatus.OPEN;
      const now = new Date();
      await tx.workOrder.update({ where: { id: workOrderId }, data: { status, estimatedCompletionAt: eta } });
      for (const l of linked) {
        // A limpeza ligada que já existia (de antes de uma reprovação) volta a esperar a limpeza.
        if (l.type === WorkOrderType.CLEANING) {
          await tx.workOrder.update({ where: { id: l.id }, data: { status: WorkOrderStatus.OPEN } });
          continue;
        }
        const own = await tx.materialRequest.count({ where: { workOrderId: l.id, status: MaterialRequestStatus.WAITING_PART } });
        await tx.workOrder.update({ where: { id: l.id }, data: { status: own > 0 ? WorkOrderStatus.WAITING_PART : WorkOrderStatus.OPEN, estimatedCompletionAt: eta } });
      }

      // A entrada antiga (cancelada na saída) guarda a prioridade e ainda aponta para o evento:
      // solta o evento, que só pode ter uma entrada, e passa a prioridade para a nova.
      const old = wo.eventId
        ? await tx.queueEntry.findUnique({ where: { eventId: wo.eventId }, select: { id: true, criticality: true, isFastTrack: true } })
        : null;
      if (old) await tx.queueEntry.update({ where: { id: old.id }, data: { eventId: null } });
      await this.queue.enqueue(tx, {
        vehicleId: wo.vehicleId,
        ...(wo.eventId ? { eventId: wo.eventId } : {}),
        workOrderId,
        criticality:
          old?.criticality ??
          this.queue.criticalityFor({
            type: wo.type,
            isSafety: wo.event?.isSafety,
            isFastTrack: wo.event?.isFastTrack,
            fieldService: !!wo.event?.fieldService,
          }),
        isFastTrack: old?.isFastTrack ?? wo.event?.isFastTrack ?? false,
      });

      await this.downtime.switchCause(tx, workOrderId, this.downtime.causeForStatus(status), now);
      await syncVehicleWithWorkOrder(tx, workOrderId);
    });
  }

  // --- Caixinhas A e B: peça -----------------------------------------------------

  /**
   * Pede a peça pela regra de sempre: com saldo livre o serviço segue e a peça fica "a
   * retirar"; sem saldo o serviço trava. Na caixinha B (`stopCar`) o pedido trava o serviço
   * e o carro é marcado como parado por peça, que é o "aguardando peça" do Estoque.
   */
  async part(workOrderId: string, input: GaragePartInput, sessionUserId: string): Promise<GaragePartResult> {
    const leader = await this.confirm.verify(input.confirmToken, sessionUserId);
    const workOrder = await this.requireOpen(workOrderId);
    if (workOrder.techClosedAt || (!RECEIVES_SERVICES.includes(workOrder.status) && workOrder.status !== WorkOrderStatus.AWAITING_ENTRY)) {
      throw new BadRequestException('A ficha já foi encerrada tecnicamente e não recebe mais peça.');
    }

    let requestId: string | null = null;
    let blocksTask = false;

    if (input.materialId) {
      const taskId = await this.partTaskId(workOrder, input.taskId, leader.id);
      const created = await this.materials.request(
        { workOrderTaskId: taskId, materialId: input.materialId, quantity: input.quantity!, ...(input.stopCar ? { blocksTask: true } : {}) },
        leader.id,
      );
      requestId = created.id;
      blocksTask = created.blocksTask;
    }

    if (!input.stopCar) {
      return {
        workOrderId,
        requestId,
        blocksTask,
        stopped: false,
        message: blocksTask
          ? 'Peça solicitada. Sem saldo: o serviço fica parado esperando a peça.'
          : 'Peça solicitada. Há saldo: o serviço segue e a peça fica a retirar.',
      };
    }

    // Carro parado: a peça pedida que está em falta passa a "aguardando peça". A que tem saldo
    // ("a retirar") fica como está; só vale como a peça da parada se for a única pedida.
    // A ficha é o grupo: a peça pedida para a preventiva encaixada (OS ligada) também para o carro.
    const group = await linkGroupOf(this.prisma, workOrderId);
    const open = await this.prisma.materialRequest.findMany({
      where: { workOrderId: { in: group.ids }, status: { in: [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.WAITING_PART] } },
      select: { id: true, status: true, blocksTask: true },
    });
    const requested = open.filter((r) => r.status === MaterialRequestStatus.REQUESTED);
    const missing = requested.filter((r) => r.blocksTask);
    const alreadyStopped = open.some((r) => r.status === MaterialRequestStatus.WAITING_PART);
    const toStop = missing.length || alreadyStopped ? missing : requested;
    if (!open.length) throw new BadRequestException('Não há peça solicitada nesta ficha. Escolha a peça que falta.');
    if (!toStop.length) return { workOrderId, requestId, blocksTask: true, stopped: true, message: 'O carro já está parado esperando peça.' };

    const reason = await this.partWaitingReason(input.reasonCodeId);
    if (!reason) {
      return {
        workOrderId,
        requestId,
        blocksTask: true,
        stopped: false,
        message: 'Peça solicitada. Para marcar o carro como parado, o Almoxarifado precisa informar o motivo da espera.',
      };
    }
    const expectedAt = input.expectedAt ?? new Date(Date.now() + DEFAULT_PART_WAIT_HOURS * HOUR_MS);
    for (const request of toStop) {
      await this.materials.waitForPart(request.id, { reasonCodeId: reason.id, expectedAt }, leader.id);
    }

    await this.audit.write({
      actorId: leader.id,
      action: 'garage.part.stopCar',
      entity: 'WorkOrder',
      entityId: workOrderId,
      after: { requests: toStop.map((r) => r.id), reasonCode: reason.code, expectedAt, sessionUserId },
    });

    return { workOrderId, requestId, blocksTask: true, stopped: true, message: 'Carro parado por falta de peça.' };
  }

  /** O serviço que recebe a peça: o escolhido, ou o primeiro aberto (criando o do evento se não houver). */
  private async partTaskId(workOrder: { id: string; eventId: string | null; tasks: { id: string; status: TaskStatus }[] }, taskId: string | undefined, leaderId: string): Promise<string> {
    const isOpen = (t: { status: TaskStatus }) => t.status !== TaskStatus.CANCELLED && !TASK_STATUSES_SETTLED.includes(t.status);
    if (taskId) {
      const task = workOrder.tasks.find((t) => t.id === taskId);
      if (!task) throw new BadRequestException('Este serviço não é desta ficha.');
      if (!isOpen(task)) throw new BadRequestException('O serviço já foi concluído');
      return task.id;
    }
    const first = workOrder.tasks.find(isOpen);
    if (first) return first.id;
    if (workOrder.tasks.some((t) => t.status !== TaskStatus.CANCELLED) || !workOrder.eventId) {
      throw new BadRequestException('Esta ficha não tem serviço aberto para receber a peça.');
    }
    await this.workOrders.addEventTask(workOrder.id, leaderId);
    const created = (await this.requireOpen(workOrder.id)).tasks.find(isOpen);
    if (!created) throw new BadRequestException('Esta ficha não tem serviço aberto para receber a peça.');
    return created.id;
  }

  private async partWaitingReason(reasonCodeId: string | undefined): Promise<{ id: string; code: string } | null> {
    if (reasonCodeId) return { id: reasonCodeId, code: reasonCodeId };
    const reasons = await this.prisma.reasonCode.findMany({
      where: { list: ReasonCodeList.PART_WAITING, isActive: true },
      orderBy: { code: 'asc' },
      select: { id: true, code: true },
    });
    return reasons.find((r) => r.code === DEFAULT_PART_REASON) ?? reasons[0] ?? null;
  }

  /**
   * Peças mais aplicadas nas fichas com o mesmo defeito (e, sem histórico dele, com o mesmo
   * subsistema e depois o mesmo sistema), com o saldo livre de agora. Lubrificantes e consumo ficam de fora.
   */
  async partSuggestions(workOrderId: string): Promise<GaragePartSuggestion[]> {
    const workOrder = await this.prisma.workOrder.findUnique({
      where: { id: workOrderId },
      select: { event: { select: { ccoDefect: true, subsystemCode: true } } },
    });
    if (!workOrder) throw new NotFoundException('OS não encontrada');
    return workOrder.event ? this.suggestionsFor(workOrder.event) : [];
  }

  /**
   * Triagem: as mesmas sugestões, a partir da falha (ainda sem OS), e o kit corretivo
   * do catálogo para a falha, com o saldo livre de cada item.
   */
  async eventPartSuggestions(eventId: string): Promise<TriagePartSuggestions> {
    const event = await this.prisma.failureEvent.findUnique({
      where: { id: eventId },
      select: {
        ccoDefect: true,
        subsystemCode: true,
        catalogItem: {
          select: {
            correctiveKits: { where: { isActive: true }, orderBy: { version: 'desc' }, take: 1, select: { name: true, items: { select: { materialId: true, quantity: true, material: { select: { code: true, description: true, unit: true, stockQty: true, isActive: true } } } } } },
          },
        },
      },
    });
    if (!event) throw new NotFoundException('Falha não encontrada');
    const suggestions = await this.suggestionsFor(event);
    const kit = event.catalogItem?.correctiveKits[0];
    if (!kit) return { suggestions, kit: null };
    const items = kit.items.filter((i) => i.material.isActive);
    const itemIds = items.map((i) => i.materialId);
    const [held, kitHolds] = await Promise.all([
      this.prisma.materialRequest.groupBy({
        by: ['materialId'],
        where: { materialId: { in: itemIds }, status: { in: PART_REQUESTED } },
        _sum: { quantity: true },
      }),
      // O kit de preventiva já separado e ainda não entregue também segura o saldo.
      kitHoldsByMaterial(this.prisma, itemIds),
    ]);
    const heldBy = new Map(itemIds.map((id) => [id, kitHeldQty(kitHolds.get(id))]));
    for (const h of held) heldBy.set(h.materialId, (heldBy.get(h.materialId) ?? 0) + Number(h._sum.quantity ?? 0));
    return {
      suggestions,
      kit: {
        name: kit.name,
        items: items.map((i) => ({
          materialId: i.materialId,
          code: i.material.code,
          description: i.material.description,
          unit: i.material.unit,
          quantity: Number(i.quantity),
          availableQty: Math.max(0, Number(i.material.stockQty) - (heldBy.get(i.materialId) ?? 0)),
        })),
      },
    };
  }

  /** As peças mais aplicadas para o defeito do CCO; sem histórico, as do subsistema e depois as do sistema. */
  private async suggestionsFor(event: { ccoDefect: string | null; subsystemCode: string | null }): Promise<GaragePartSuggestion[]> {
    let used = event.ccoDefect ? await this.mostApplied('ccoDefect', event.ccoDefect) : [];
    if (!used.length && event.subsystemCode) used = await this.mostApplied('subsystemCode', event.subsystemCode);
    // Subsistema sem ficha no histórico: vale o sistema inteiro (as três primeiras posições do código).
    if (!used.length && event.subsystemCode) used = await this.mostApplied('system', event.subsystemCode.slice(0, 3));
    if (!used.length) return [];

    const ids = used.map((u) => u.id);
    const [materials, held, kitHolds] = await Promise.all([
      this.prisma.material.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true, code: true, description: true, unit: true, stockQty: true } }),
      this.prisma.materialRequest.groupBy({
        by: ['materialId'],
        where: { materialId: { in: ids }, status: { in: PART_REQUESTED } },
        _sum: { quantity: true },
      }),
      // O kit de preventiva já separado e ainda não entregue também segura o saldo.
      kitHoldsByMaterial(this.prisma, ids),
    ]);
    const byId = new Map(materials.map((m) => [m.id, m]));
    const heldBy = new Map(ids.map((id) => [id, kitHeldQty(kitHolds.get(id))]));
    for (const h of held) heldBy.set(h.materialId, (heldBy.get(h.materialId) ?? 0) + Number(h._sum.quantity ?? 0));

    return used.flatMap((u) => {
      const m = byId.get(u.id);
      if (!m) return [];
      const stockQty = Number(m.stockQty);
      return [{ materialId: m.id, code: m.code, description: m.description, unit: m.unit, stockQty, availableQty: Math.max(0, stockQty - (heldBy.get(m.id) ?? 0)), timesUsed: u.timesUsed }];
    });
  }

  /** O histórico não muda no dia: a contagem por defeito fica em memória por alguns minutos. */
  private async mostApplied(field: 'ccoDefect' | 'subsystemCode' | 'system', value: string): Promise<{ id: string; timesUsed: number }[]> {
    const key = `${field}:${value}`;
    const cached = this.suggestionCache.get(key);
    if (cached && Date.now() - cached.at < SUGGESTION_TTL_MS) return cached.rows;

    const filter =
      field === 'ccoDefect'
        ? Prisma.sql`e."ccoDefect" = ${value}`
        : field === 'subsystemCode'
          ? Prisma.sql`e."subsystemCode" = ${value}`
          : Prisma.sql`e."subsystemCode" LIKE ${value + '-%'}`;
    const found = await this.prisma.$queryRaw<{ id: string; fichas: number }[]>`
      SELECT m.id, COUNT(DISTINCT r.id)::int AS fichas
      FROM failure_events e
      JOIN maintenance_records r ON r."externalOs" = e."externalOs"
      JOIN maintenance_record_materials rm ON rm."recordId" = r.id
      JOIN materials m ON m.id = rm."materialId" AND m."isActive"
      WHERE ${filter}
        AND (m."classCode" IS NULL OR (m."classCode" NOT LIKE '0302%' AND m."classCode" NOT LIKE '10%'))
      GROUP BY m.id
      ORDER BY fichas DESC, SUM(rm.quantity) DESC
      LIMIT ${MAX_SUGGESTIONS}`;
    const rows = found.map((f) => ({ id: f.id, timesUsed: Number(f.fichas) }));
    this.suggestionCache.set(key, { at: Date.now(), rows });
    return rows;
  }

  // --- Caixinha L: liberar -------------------------------------------------------

  /** O que o painel da liberação precisa: o que falta, quem resolve e as causas em um toque. */
  async releaseCheck(workOrderId: string): Promise<GarageReleaseCheck> {
    const state = await this.releaseState(workOrderId);
    const { detail, extra } = state;

    const systems = [...new Set(state.tasks.map((t) => subsystemByCode(t.subsystemCode)?.systemCode).filter((s): s is string => !!s))];
    const [frequency, reasons] = await Promise.all([
      this.modeFrequency(systems),
      this.prisma.reasonCode.findMany({
        where: { list: ReasonCodeList.INSPECTION_REJECTION, isActive: true },
        orderBy: { description: 'asc' },
        select: { id: true, code: true, description: true },
      }),
    ]);

    const foundBySystem = new Map(await Promise.all(systems.map(async (s) => [s, await this.foundOptions(s)] as const)));
    const tasks: GarageReleaseTask[] = state.tasks
      .filter((t) => t.status !== TaskStatus.APPROVED)
      .map((t) => {
        const subsystem = subsystemByCode(t.subsystemCode);
        const all = subsystem ? failureModesFor(subsystem.systemCode).map((m) => ({ code: m.code, name: m.name })) : [];
        const found = t.unsettled && subsystem ? foundBySystem.get(subsystem.systemCode) : undefined;
        return {
          found: found?.top ?? [],
          allFound: found?.all ?? [],
          id: t.id,
          code: t.code,
          description: t.description,
          status: t.status,
          corrective: t.corrective,
          rework: t.rework,
          needsCause: t.unsettled && !!subsystem,
          subsystemCode: subsystem?.code ?? null,
          subsystemName: subsystem?.name ?? null,
          causes: t.unsettled && subsystem ? commonCauses(all, frequency.get(subsystem.systemCode), extra.event?.failureModeCode ?? null) : [],
          allCauses: t.unsettled ? all : [],
        };
      });

    return {
      workOrderId,
      workOrderCode: detail.code,
      vehicleCode: detail.vehicleCode,
      status: state.officeStatus,
      ready: detail.gates.canRelease,
      blockers: detail.gates.canRelease ? [] : blockersOf(detail, state.isCorrective),
      subsystemCode: extra.event?.subsystemCode ?? null,
      tasks,
      leftover: state.leftover.map((t) => ({ id: t.id, code: t.code, description: t.description })),
      rejectionReasons: reasons,
      cleaningPending: detail.type === 'CLEANING' ? false : detail.cleaning?.status !== CleaningStatus.DONE,
    };
  }

  /**
   * "Liberar o carro" de uma vez: conclui cada serviço com a causa, encerra tecnicamente,
   * registra a inspeção com o Líder como inspetor e libera, se os portões estiverem cumpridos.
   * A limpeza continua sendo da equipe de limpeza: se faltar, a ficha segue para ela. Tudo é
   * validado antes do primeiro passo, para a ficha não ficar pela metade por um dado que faltou.
   */
  async release(workOrderId: string, input: GarageReleaseInput, sessionUserId: string): Promise<GarageReleaseResult> {
    const leader = await this.confirm.verify(input.confirmToken, sessionUserId);
    const state = await this.releaseState(workOrderId);
    const { detail } = state;

    if (detail.gates.canRelease) return this.finishRelease(workOrderId, leader, sessionUserId, []);

    const blockers = blockersOf(detail, state.isCorrective);
    if (blockers.length) throw new BadRequestException(blockers.map((b) => b.what).join('; '));

    const unsettled = state.tasks.filter((t) => t.unsettled);
    // A corretiva só sai concluída se o Líder a marcou como concluída no painel, iniciada ou não.
    const notMarked = unsettled.filter((t) => t.corrective && !input.correctiveDone.includes(t.id));
    if (notMarked.length) {
      throw new BadRequestException(
        `Marque a corretiva como concluída para liberar: ${notMarked.map((t) => t.code).join(', ')}`,
      );
    }
    const toInspect = state.tasks.filter((t) => t.status !== TaskStatus.APPROVED);

    const finishing = unsettled.map((task) => {
      const cause = input.causes.find((c) => c.taskId === task.id);
      const subsystemCode = cause?.subsystemCode ?? task.subsystemCode;
      // Serviço sem subsistema conhecido (preventiva, OS aberta à mão): conclui sem causa.
      if (!cause && !subsystemCode) return { task, input: {} };
      if (!cause) throw new BadRequestException(`Informe o defeito constatado do serviço ${task.code}`);
      if (!subsystemCode) throw new BadRequestException(`Informe o subsistema da causa do serviço ${task.code}`);
      if (!isPositionAllowed(subsystemCode, cause.position)) throw new BadRequestException('Posição não se aplica a este subsistema');
      // Escolhido o defeito constatado da tabela da Transppass, o modo de falha segue o alegado no
      // evento (quando vale para o sistema); sem ele, "inoperante". O MKBF continua pelo modo.
      const systemCode = subsystemByCode(subsystemCode)?.systemCode ?? null;
      const alleged = state.extra.event?.failureModeCode ?? null;
      const allegedFits = !!alleged && failureModesFor(systemCode).some((m) => m.code === alleged);
      const mode = cause.failureModeCode ?? (allegedFits && alleged ? alleged : 'IN');
      return {
        task,
        input: {
          confirmedFailureModeCode: mode,
          confirmedSubsystemCode: subsystemCode,
          ...(cause.position ? { confirmedPosition: cause.position } : {}),
          ...(cause.foundCode ? { confirmedFoundCode: cause.foundCode } : {}),
        },
      };
    });
    const foundCodes = [...new Set(input.causes.map((c) => c.foundCode).filter((c): c is string => !!c))];
    if (foundCodes.length) {
      const known = await this.prisma.transppassCode.count({ where: { kind: 'CONSTATADO', code: { in: foundCodes } } });
      if (known !== foundCodes.length) throw new BadRequestException('Defeito constatado inválido');
    }

    const inspection = input.inspection;
    if (toInspect.length && !inspection) throw new BadRequestException('Informe o resultado da inspeção');
    const rejected = inspection?.result === InspectionResult.REJECTED;
    if (rejected) {
      const reason = inspection.reasonCodeId ? await this.prisma.reasonCode.findUnique({ where: { id: inspection.reasonCodeId } }) : null;
      if (!reason || reason.list !== ReasonCodeList.INSPECTION_REJECTION) {
        throw new BadRequestException('Código de motivo inválido para reprovação de inspeção');
      }
    }

    // Liberar com serviço que ninguém iniciou: ele sai da ficha e volta como pendência da próxima parada.
    if (!rejected && state.leftover.length) await this.setAside(workOrderId, detail.vehicleId, state.leftover, leader, sessionUserId);

    for (const f of finishing) {
      // Corretiva que ninguém marcou como iniciada: o Líder conclui pela liberação, e ela ganha o início agora.
      if (f.task.status === TaskStatus.PENDING) await this.workOrders.startTask(f.task.id, leader.id);
      await this.workOrders.finishTask(f.task.id, f.input, leader.id);
    }
    // Reprovado volta para o mecânico: encerrar tecnicamente só para reabrir em seguida não faz sentido.
    if (!rejected && !detail.techClosedAt) await this.workOrders.techClose(workOrderId, leader.id);
    if (inspection) {
      for (const task of toInspect) {
        await this.workOrders.inspect(task.id, { result: inspection.result, reasonCodeId: inspection.reasonCodeId, measurements: [] }, leader.id);
      }
    }
    const done = [...new Set([...unsettled, ...toInspect].map((t) => t.code))];

    if (rejected) {
      await this.auditRelease(workOrderId, leader, sessionUserId, { released: false, next: 'REWORK', tasks: done });
      return { workOrderId, released: false, next: 'REWORK', message: 'Inspeção reprovada. A ficha volta para retrabalho.' };
    }

    const after = await this.workOrders.findOne(workOrderId);
    if (after.gates.canRelease) return this.finishRelease(workOrderId, leader, sessionUserId, done);

    const onlyCleaning = after.gates.allInspectionsApproved && !!after.techClosedAt && !after.gates.cleaningDone && !pendingDamages(after);
    await this.auditRelease(workOrderId, leader, sessionUserId, { released: false, next: onlyCleaning ? 'CLEANING' : 'BLOCKED', tasks: done });
    return onlyCleaning
      ? { workOrderId, released: false, next: 'CLEANING', message: 'Encerrada e inspecionada. Segue para a limpeza.' }
      : { workOrderId, released: false, next: 'BLOCKED', message: after.gates.blockingReasons.join('; ') };
  }

  /**
   * Serviços não iniciados na hora da liberação (em geral, passos da preventiva encaixada que não
   * deu tempo de fazer): são cancelados na ficha e viram pendência do carro, que entra no escopo
   * da próxima parada. A liberação não espera por eles.
   */
  private async setAside(
    workOrderId: string,
    vehicleId: string,
    tasks: { id: string; code: string; description: string }[],
    leader: ConfirmedLeader,
    sessionUserId: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // A ficha é o grupo: a OS que segura o carro e a preventiva encaixada ligada a ela.
      const group = await linkGroupOf(tx, workOrderId);
      const changed = await tx.workOrderTask.updateMany({
        where: { id: { in: tasks.map((t) => t.id) }, workOrderId: { in: group.ids }, status: TaskStatus.PENDING, startedAt: null },
        data: { status: TaskStatus.CANCELLED },
      });
      // Outra tela iniciou algum deles no meio do caminho: a liberação para e o Líder confere a lista.
      if (changed.count !== tasks.length) throw new BadRequestException('Um serviço da ficha foi iniciado agora. Abra a liberação de novo.');
      // Passo da preventiva encaixada continua no escopo da parada, que volta a ficar em aberto na
      // liberação; só o que não é da parada vira pendência solta do carro.
      const stops = (await tx.workOrder.findMany({ where: { id: { in: group.ids } }, select: { scheduledMaintenanceId: true } }))
        .map((w) => w.scheduledMaintenanceId)
        .filter((x): x is string => !!x);
      const scope = stops.length
        ? await tx.scheduleScopeItem.findMany({
            where: { scheduledMaintenanceId: { in: stops } },
            select: { maintenanceTask: { select: { description: true } }, backlogItem: { select: { description: true } } },
          })
        : [];
      const ofStop = new Set(scope.map((s) => s.maintenanceTask?.description ?? s.backlogItem?.description ?? 'Item do escopo'));
      const loose = tasks.filter((t) => !ofStop.has(t.description));
      if (loose.length) {
        await tx.vehicleBacklogItem.createMany({
          data: loose.map((t) => ({ vehicleId, description: t.description, source: 'MANUAL' as const })),
        });
      }
    });
    await this.audit.write({
      actorId: leader.id,
      action: 'garage.release.setAside',
      entity: 'WorkOrder',
      entityId: workOrderId,
      after: { tasks: tasks.map((t) => t.code), reason: 'não iniciados na liberação: ficam para a próxima parada', sessionUserId },
    });
  }

  private async finishRelease(workOrderId: string, leader: ConfirmedLeader, sessionUserId: string, tasks: string[]): Promise<GarageReleaseResult> {
    // O papel que vale na liberação (RN-04) é o do Líder confirmado, não o da sessão.
    await this.workOrders.release(workOrderId, leader.id, leader.role);
    await this.auditRelease(workOrderId, leader, sessionUserId, { released: true, next: null, tasks });
    return { workOrderId, released: true, next: null, message: 'Carro liberado.' };
  }

  private auditRelease(workOrderId: string, leader: ConfirmedLeader, sessionUserId: string, after: Record<string, unknown>): Promise<void> {
    return this.audit.write({ actorId: leader.id, action: 'garage.release', entity: 'WorkOrder', entityId: workOrderId, after: { ...after, sessionUserId } });
  }

  /** A ficha como a liberação a vê: os portões da OS e o subsistema sugerido de cada serviço. */
  private async releaseState(workOrderId: string) {
    const [own, extra] = await Promise.all([
      this.workOrders.findOne(workOrderId),
      this.prisma.workOrder.findUnique({
        where: { id: workOrderId },
        select: {
          event: { select: { subsystemCode: true, failureModeCode: true } },
          tasks: { select: { id: true, confirmedSubsystemCode: true } },
          // Os passos da preventiva encaixada levam a descrição do item do escopo: o resto é a corretiva.
          scheduledMaintenance: {
            select: {
              scopeItems: { select: { maintenanceTask: { select: { description: true } }, backlogItem: { select: { description: true } } } },
            },
          },
          materialRequests: { where: { status: { in: PART_REQUESTED } }, select: { id: true } },
        },
      }),
    ]);
    if (!extra) throw new NotFoundException('OS não encontrada');
    if (own.status === WorkOrderStatus.RELEASED) throw new BadRequestException('Esta OS já foi liberada');
    if (own.status === WorkOrderStatus.CANCELLED) throw new BadRequestException('Esta OS foi cancelada');

    // A ficha do carro é a OS que o segura mais a preventiva encaixada (OS ligada): os serviços
    // dela entram na liberação como entravam quando eram sub-OS da corretiva, e nunca são a corretiva.
    const linkedOrders = await Promise.all(
      (own.linked ?? [])
        .filter((l) => l.type === WorkOrderType.PREVENTIVE && l.status !== WorkOrderStatus.RELEASED && l.status !== WorkOrderStatus.CANCELLED)
        .map((l) => this.workOrders.findOne(l.id)),
    );
    const linkedTaskIds = new Set(linkedOrders.flatMap((l) => l.tasks.map((t) => t.id)));
    // Na ficha, o serviço da preventiva ligada se chama P01, P02…: a S01 da ficha é sempre a corretiva.
    const detail: WorkOrderDetail = { ...own, tasks: [...own.tasks, ...linkedOrders.flatMap((l) => l.tasks.map((t) => ({ ...t, code: linkedTaskCode(t.code) })))] };
    const linkedConfirmed = linkedOrders.length
      ? await this.prisma.workOrderTask.findMany({ where: { id: { in: [...linkedTaskIds] } }, select: { id: true, confirmedSubsystemCode: true } })
      : [];

    const confirmed = new Map([...extra.tasks, ...linkedConfirmed].map((t) => [t.id, t.confirmedSubsystemCode]));
    const ownCorrective = correctiveOf(
      detail.type,
      (extra.scheduledMaintenance?.scopeItems ?? []).map((s) => s.maintenanceTask?.description ?? s.backlogItem?.description ?? 'Item do escopo'),
    );
    const isCorrective: IsCorrective = (t) => !(t.id && linkedTaskIds.has(t.id)) && ownCorrective(t);
    const tasks = detail.tasks
      .filter((t) => t.status !== TaskStatus.CANCELLED)
      .map((t) => ({
        id: t.id,
        code: t.code,
        description: t.description,
        status: t.status,
        corrective: isCorrective(t),
        rework: isReworkTask(t),
        unsettled: !TASK_STATUSES_SETTLED.includes(t.status),
        // Só o serviço da falha (S01 da ficha de evento) herda o subsistema do evento. Os demais
        // (passos da preventiva encaixada, avaria da limpeza) concluem sem causa de falha.
        subsystemCode: confirmed.get(t.id) ?? (t.code === 'S01' && !linkedTaskIds.has(t.id) ? (extra.event?.subsystemCode ?? null) : null),
      }));
    // O que ninguém iniciou não segura o carro: fica para a próxima parada.
    const leftoverIds = new Set(leftoverOf(detail, isCorrective).map((t) => t.id));
    const leftover = tasks.filter((t) => leftoverIds.has(t.id));
    const doing = tasks.filter((t) => !leftoverIds.has(t.id));

    const officeStatus = officeStatusOf({
      status: detail.status,
      techClosedAt: detail.techClosedAt,
      releasedAt: detail.releasedAt,
      tasks: detail.tasks.map((t) => ({ status: t.status, reopenedCount: t.reopenedCount })),
      cleaningStatus: detail.cleaning?.status ?? null,
      pendingDamage: pendingDamages(detail),
      type: detail.type,
      openPartRequests:
        extra.materialRequests.length +
        (linkedOrders.length
          ? await this.prisma.materialRequest.count({ where: { workOrderId: { in: linkedOrders.map((l) => l.id) }, status: { in: PART_REQUESTED } } })
          : 0),
    });

    return { detail, extra, tasks: doing, leftover, officeStatus, isCorrective };
  }

  private foundOptions(systemCode: string): Promise<FoundDefectOptions> {
    return loadFoundDefects(this.prisma, systemCode);
  }

  /** Quantas vezes cada modo de falha apareceu nos eventos de cada sistema: o mais comum vem primeiro. */
  private async modeFrequency(systems: string[]): Promise<Map<string, Map<string, number>>> {
    const out = new Map<string, Map<string, number>>();
    if (!systems.length) return out;
    const counts = await this.prisma.failureEvent.groupBy({
      by: ['subsystemCode', 'failureModeCode'],
      where: { failureModeCode: { not: null }, OR: systems.map((s) => ({ subsystemCode: { startsWith: s } })) },
      _count: { _all: true },
    });
    for (const c of counts) {
      const system = c.subsystemCode?.slice(0, 3);
      if (!system || !c.failureModeCode) continue;
      const byMode = out.get(system) ?? new Map<string, number>();
      byMode.set(c.failureModeCode, (byMode.get(c.failureModeCode) ?? 0) + c._count._all);
      out.set(system, byMode);
    }
    return out;
  }

  // --- Comum -----------------------------------------------------------------------

  private async requireOpen(id: string) {
    const workOrder = await this.prisma.workOrder.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        eventId: true,
        techClosedAt: true,
        tasks: { orderBy: { code: 'asc' }, select: { id: true, code: true, status: true, technicianId: true, technicianIds: true } },
        // A preventiva encaixada (OS ligada) faz parte da ficha do carro: os serviços dela entram na lista.
        linked: {
          where: { type: WorkOrderType.PREVENTIVE, status: { notIn: CLOSED } },
          select: { tasks: { orderBy: { code: 'asc' }, select: { id: true, code: true, status: true, technicianId: true, technicianIds: true } } },
        },
      },
    });
    if (!workOrder) throw new NotFoundException('OS não encontrada');
    if (workOrder.status === WorkOrderStatus.RELEASED) throw new BadRequestException('Esta OS já foi liberada');
    if (workOrder.status === WorkOrderStatus.CANCELLED) throw new BadRequestException('Esta OS foi cancelada');
    // displayCode: como a Garagem mostra o serviço (o da preventiva encaixada é P01, P02…).
    return {
      ...workOrder,
      tasks: [
        ...workOrder.tasks.map((t) => ({ ...t, displayCode: t.code })),
        ...(workOrder.linked ?? []).flatMap((l) => l.tasks.map((t) => ({ ...t, displayCode: linkedTaskCode(t.code) }))),
      ],
    };
  }
}

/** Mesmos mecânicos, em qualquer ordem. */
function sameMechanics(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

/** "André", "André e Bruno", "André, Bruno e Carlos". */
function namesText(names: string[]): string {
  const list = names.filter(Boolean);
  return list.length <= 1 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} e ${list[list.length - 1]}`;
}

// --- Linha da planilha (funções puras) ---------------------------------------------

function statusInput(wo: SheetWorkOrder): OfficeStatusInput {
  return {
    status: wo.status,
    techClosedAt: wo.techClosedAt,
    releasedAt: wo.releasedAt,
    tasks: wo.tasks,
    cleaningStatus: wo.cleaning?.status ?? null,
    pendingDamage: wo.cleaning?._count.damageReports ?? 0,
    type: wo.type,
    openPartRequests: wo.materialRequests.filter((r) => PART_REQUESTED.includes(r.status)).length,
  };
}

/** O defeito em duas partes: o que é (peso 600 na tela) e o detalhe em cinza. */
export function failureOf(wo: Pick<SheetWorkOrder, 'type' | 'event' | 'scheduledMaintenance' | 'cleaning' | 'tasks'>): { title: string; detail: string | null } {
  const firstTask = wo.tasks.find((t) => t.status !== TaskStatus.CANCELLED)?.description ?? null;
  if (wo.type === WorkOrderType.CLEANING) return { title: 'Limpeza', detail: wo.cleaning?.reason ?? null };

  const e = wo.event;
  if (e) {
    const mode = failureModeByCode(e.failureModeCode);
    const subsystem = subsystemByCode(e.subsystemCode);
    const what = mode?.name ?? e.catalogItem?.description ?? e.ccoDefect ?? e.reportedDescription ?? 'Falha sem descrição';
    // Começa pelo sistema (subsistema genérico, "não identificado", mostra o nome do sistema) e
    // depois a falha: "Ar-condicionado · Não refrigera / não gela".
    const where = subsystem ? (subsystem.isGeneric ? (systemByCode(subsystem.systemCode)?.name ?? subsystem.name) : subsystem.name) : null;
    if (where) return { title: where, detail: what };
    return { title: what, detail: e.reportedDescription && e.reportedDescription !== what ? e.reportedDescription : null };
  }
  if (wo.type === WorkOrderType.PREVENTIVE) return { title: 'Preventiva', detail: wo.scheduledMaintenance?.package.name ?? firstTask };
  return { title: firstTask ?? 'Serviço sem descrição', detail: null };
}

export function toRow(
  wo: SheetWorkOrder,
  now: Date,
  lastTechnician: { id: string; name: string } | null,
  inspectorName: Map<string, string> = new Map(),
  /** Serviço que veio da preventiva encaixada (OS ligada): o código dessa OS. */
  linkedCode: Map<string, string> = new Map(),
  /** Nome de cada mecânico pelo id (serviço com vários mecânicos). */
  techName: Map<string, string> = new Map(),
): GarageSheetRow {
  const input = statusInput(wo);
  const status = officeStatusOf(input);
  const stage = officeStageOf(input);
  const tasks = wo.tasks.filter((t) => t.status !== TaskStatus.CANCELLED);
  const released = status === 'ENCERRADA';
  // Os mecânicos de cada serviço, todos no mesmo nível: id e apelido.
  const mechanicsOf = (t: (typeof tasks)[number]) =>
    taskTechnicianIds(t)
      .map((id) => ({ id, name: nicknameOf(techName.get(id) ?? (id === t.technicianId ? t.technician?.name : undefined)) }))
      .filter((m): m is { id: string; name: string } => !!m.name);

  // Na rua, a ficha conta desde que foi sinalizada; na garagem, desde a entrada na fila.
  const signalled = wo.signalledAt && wo.signalledAt < wo.openedAt ? wo.signalledAt : wo.openedAt;
  // A ficha que saiu para rodar e voltou ganha entrada nova na fila: vale a parada original.
  const queued = wo.queueEntry?.enteredAt ?? wo.openedAt;
  const enteredAt = status === 'OPERACAO' ? signalled : queued < wo.openedAt ? queued : wo.openedAt;
  const starts = tasks.map((t) => t.startedAt).filter((d): d is Date => !!d);
  const startedAt = starts.length ? new Date(Math.min(...starts.map((d) => d.getTime()))) : null;
  const eta = wo.estimatedCompletionAt ?? wo.queueEntry?.estimatedCompletionAt ?? null;
  const lateMinutes = !released && eta && eta < now ? Math.max(1, Math.round((now.getTime() - eta.getTime()) / 60_000)) : null;

  const receives = RECEIVES_SERVICES.includes(wo.status) && !wo.techClosedAt;
  const running = tasks.some((t) => t.status === TaskStatus.IN_PROGRESS);
  const workshop = wo.type !== WorkOrderType.CLEANING;
  const box = (checked: boolean, enabled: boolean): GarageBoxState => ({ checked, enabled: !released && enabled });
  // A parte da manutenção está concluída: serviço encerrado e inspeção aprovada; falta a limpeza ou só a liberação.
  const leaderDone = workshop && ['AWAITING_CLEANING', 'IN_CLEANING', 'READY_TO_RELEASE'].includes(stage.key);

  // Iniciar: a ficha que ninguém começou, o retrabalho que voltou da inspeção e a que só espera peça com saldo. Liberar: o resto do serviço.
  // Peça pedida com saldo não trava a ficha: se ninguém começou o serviço, ele também se inicia daqui.
  const toStart = !running && tasks.some((t) => t.status === TaskStatus.PENDING);
  const rework = stage.key === 'REWORK' && toStart;
  const waitingToStart = status === 'AGUARDANDO' && toStart;
  const nextStep = status === 'PENDENTE' || rework || waitingToStart ? 'START' : status === 'SERVICO' ? 'RELEASE' : null;

  // Quem pegou a ficha por último: o técnico já designado nela, ou o do último serviço do carro.
  const assigned = [...tasks].reverse().find((t) => t.technicianId && t.technician);
  const suggestedTechnician =
    nextStep !== 'START' ? null : assigned ? { id: assigned.technicianId!, name: assigned.technician!.name } : lastTechnician;

  return {
    workOrderId: wo.id,
    workOrderCode: wo.code,
    workOrderStatus: wo.status,
    vehicleId: wo.vehicleId,
    vehicleCode: wo.vehicle.code,
    typeLetter: TYPE_LETTER[wo.type],
    failure: failureOf(wo),
    isSafety: wo.event?.isSafety ?? wo.event?.catalogItem?.isSafety ?? false,
    enteredAt: enteredAt.toISOString(),
    openedAt: (wo.event?.reportedAt ?? signalled).toISOString(),
    startedAt: startedAt?.toISOString() ?? null,
    eta: eta?.toISOString() ?? null,
    lateMinutes,
    mechanics: [...new Set(tasks.flatMap((t) => mechanicsOf(t).map((m) => m.name)))],
    status,
    stage: stage.label,
    stageKey: stage.key,
    boxes: {
      // O marcada sempre abre a volta; desmarcada, só com o serviço parado e antes do encerramento.
      O: box(status === 'OPERACAO', status === 'OPERACAO' || (workshop && receives && !running)),
      // A e B marcadas abrem o painel das peças pedidas; desmarcadas, pedem a peça.
      A: box(status === 'AGUARDANDO', workshop && receives),
      B: box(status === 'BACALHAU', workshop && receives),
      // L: liberar. Fica marcada desde que o Líder encerrou e aprovou o serviço (a ficha segue para a limpeza),
      // para ele ver que a parte dele está feita; continua clicável para a liberação final. Com o carro na rua não há o que liberar.
      L: box(released || leaderDone, status !== 'OPERACAO'),
    },
    nextStep,
    releasedAt: wo.releasedAt?.toISOString() ?? null,
    tasks: tasks.map((t) => ({
      id: t.id,
      code: t.code,
      description: t.description,
      status: t.status,
      isRework: isReworkTask(t),
      technicianId: t.technicianId,
      technicianName: mechanicsOf(t).map((m) => m.name).join(', ') || null,
      technicians: mechanicsOf(t),
      // Só o serviço da falha (S01) herda o subsistema do evento; os da preventiva não têm defeito a constatar.
      subsystemCode: t.confirmedSubsystemCode ?? (t.code === 'S01' && !linkedCode.has(t.id) ? (wo.event?.subsystemCode ?? null) : null),
      ...(linkedCode.has(t.id) ? { workOrderCode: linkedCode.get(t.id) } : {}),
      approvedBy:
        t.status === TaskStatus.APPROVED && t.inspections[0]?.result === InspectionResult.APPROVED
          ? (inspectorName.get(t.inspections[0].inspectorId) ?? null)
          : null,
    })),
    openPartRequests: wo.materialRequests.length,
    toWithdraw: wo.materialRequests.filter((r) => isAwaitingWithdrawal(r)).length,
    ...((wo as { linkedIds?: string[] }).linkedIds?.length ? { linkedWorkOrderIds: (wo as { linkedIds?: string[] }).linkedIds } : {}),
    suggestedTechnician,
  };
}

/** Ficha do histórico importado como linha da planilha: sem status de oficina, caixinhas nem ações. */
export function historyRow(
  r: {
    id: string;
    externalOs: string;
    ficha: string | null;
    vehicleId: string;
    openedAt: Date;
    kindLabel: string | null;
    isPreventive: boolean;
    allegedText: string | null;
    allegedDetail: string | null;
    foundText: string | null;
    actions: string | null;
    mechanicReg: string | null;
    vehicle: { code: string };
    items: { componentLabel: string }[];
  },
  mechanicName: string | null,
): GarageSheetRow {
  const box: GarageBoxState = { checked: false, enabled: false };
  const title = r.allegedText ?? r.foundText ?? (r.isPreventive ? 'Preventiva' : (r.kindLabel ?? 'Ficha sem descrição'));
  // O encontrado quando difere do alegado; senão o detalhe do alegado.
  const detail = r.foundText && r.foundText !== title ? r.foundText : (r.allegedDetail ?? null);
  return {
    workOrderId: `hist:${r.id}`,
    workOrderCode: r.ficha ? `${r.externalOs} · ${r.ficha}` : r.externalOs,
    workOrderStatus: WorkOrderStatus.RELEASED,
    vehicleId: r.vehicleId,
    vehicleCode: r.vehicle.code,
    typeLetter: r.isPreventive ? 'P' : 'C',
    failure: { title, detail },
    isSafety: false,
    enteredAt: r.openedAt.toISOString(),
    openedAt: r.openedAt.toISOString(),
    startedAt: null,
    eta: null,
    lateMinutes: null,
    mechanics: mechanicName ? [mechanicName] : r.mechanicReg ? [`mat. ${r.mechanicReg}`] : [],
    status: 'ENCERRADA',
    stage: null,
    stageKey: 'RELEASED',
    boxes: { O: box, A: box, B: box, L: box },
    nextStep: null,
    releasedAt: null,
    tasks: [],
    openPartRequests: 0,
    suggestedTechnician: null,
    historical: {
      kindLabel: r.kindLabel,
      actions: r.actions,
      mechanicReg: r.mechanicReg,
      items: [...new Set(r.items.map((i) => i.componentLabel).filter(Boolean))],
    },
  };
}

export function countersOf(rows: GarageSheetRow[], totalVehicles: number): GarageSheetCounters {
  const count = (s: OfficeStatus) => rows.filter((r) => r.status === s).length;
  const late = (s: OfficeStatus) => rows.filter((r) => r.status === s && r.lateMinutes !== null).length;
  const encerrada = count('ENCERRADA');
  return {
    totalVehicles,
    open: rows.length - encerrada,
    pendente: count('PENDENTE'),
    servico: count('SERVICO'),
    operacao: count('OPERACAO'),
    aguardando: count('AGUARDANDO'),
    bacalhau: count('BACALHAU'),
    encerrada,
    late: {
      total: rows.filter((r) => r.lateMinutes !== null).length,
      pendente: late('PENDENTE'),
      servico: late('SERVICO'),
      operacao: late('OPERACAO'),
      aguardando: late('AGUARDANDO'),
      bacalhau: late('BACALHAU'),
    },
  };
}

// --- Liberação (funções puras) -----------------------------------------------------

function pendingDamages(detail: WorkOrderDetail): number {
  return detail.cleaning?.damageReports.filter((d) => d.decision === 'PENDING').length ?? 0;
}

const START_WHO = 'Líder: usar "Iniciar serviço" na planilha, ou iniciar o serviço na OS';

/** A linha de um mecânico na alocação (função pura, para os testes). */
export function mechanicRow(
  tech: { id: string; name: string; registration: string; specialty: { name: string } },
  tasks: {
    id: string;
    code: string;
    description: string;
    status: TaskStatus;
    startedAt: Date | null;
    finishedAt: Date | null;
    workOrder: { id: string; code: string; vehicle: { code: string } };
  }[],
  todayStart: Date,
): GarageMechanicRow {
  const out: GarageMechanicTask[] = tasks.map((t) => ({
    taskId: t.id,
    code: t.code,
    description: t.description,
    status: t.status,
    workOrderId: t.workOrder.id,
    workOrderCode: t.workOrder.code,
    vehicleCode: t.workOrder.vehicle.code,
    startedAt: t.startedAt?.toISOString() ?? null,
    finishedAt: t.finishedAt?.toISOString() ?? null,
  }));
  const running = out.filter((t) => t.status === TaskStatus.IN_PROGRESS).sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
  const settled = out.filter((t) => TASK_STATUSES_SETTLED.includes(t.status));
  const doneToday = settled.filter((t) => t.finishedAt && new Date(t.finishedAt) >= todayStart);
  const todo = out.filter((t) => !TASK_STATUSES_SETTLED.includes(t.status) && t.status !== TaskStatus.IN_PROGRESS);
  const current = running[0] ?? null;
  const lastDone = doneToday.map((t) => t.finishedAt!).sort().at(-1) ?? null;
  return {
    technicianId: tech.id,
    name: tech.name,
    nickname: nicknameOf(tech.name) ?? tech.name,
    registration: tech.registration,
    specialtyName: tech.specialty.name,
    status: current ? 'EM_SERVICO' : 'LIVRE',
    current,
    alsoRunning: Math.max(0, running.length - 1),
    since: current ? current.startedAt : lastDone,
    today: { done: doneToday.length, running: running.length, todo: todo.length },
    // Na lista: em execução, a fazer e as concluídas hoje.
    tasks: [...running, ...todo, ...doneToday],
  };
}

/** Qual serviço da ficha é corretiva (a correção da falha). Os demais são passos da preventiva encaixada. */
export type IsCorrective = (task: { id?: string; description: string }) => boolean;
const NO_CORRECTIVE: IsCorrective = () => false;

/**
 * A corretiva de uma ficha corretiva: todo serviço que não é passo da preventiva encaixada (o
 * passo tem a descrição de um item do escopo da parada, ver scheduling.joinPreventive).
 */
export function correctiveOf(type: WorkOrderDetail['type'], scopeDescriptions: Iterable<string>): IsCorrective {
  if (type !== WorkOrderType.CORRECTIVE) return NO_CORRECTIVE;
  const steps = new Set(scopeDescriptions);
  return (t) => !steps.has(t.description);
}

/**
 * Serviços que ninguém iniciou e que não impedem a liberação: saem da ficha e voltam como
 * pendência da próxima parada. Só vale quando alguma coisa da ficha foi feita ou está em
 * andamento; retrabalho pendente não entra (foi reprovado e tem de ser refeito). A corretiva
 * nunca entra: a ficha só se libera com ela marcada como concluída pelo Líder.
 */
export function leftoverOf(detail: WorkOrderDetail, isCorrective: IsCorrective = correctiveOf(detail.type, [])): WorkOrderDetail['tasks'] {
  const active = detail.tasks.filter((t) => t.status !== TaskStatus.CANCELLED);
  const untouched = active.filter((t) => t.status === TaskStatus.PENDING && !isReworkTask(t) && !isCorrective(t));
  const touched = active.some((t) => t.status !== TaskStatus.PENDING || isCorrective(t));
  return touched ? untouched : [];
}

/** O que impede a liberação por esta tela e quem resolve. Vazio: o Líder resolve tudo no painel. */
export function blockersOf(detail: WorkOrderDetail, isCorrective: IsCorrective = correctiveOf(detail.type, [])): GarageReleaseBlocker[] {
  if (detail.status === WorkOrderStatus.AWAITING_ENTRY) {
    return [{ what: 'O carro está na rua com a ficha aberta', who: 'Líder: desmarcar a caixinha O quando o carro voltar' }];
  }
  const out: GarageReleaseBlocker[] = [];
  const active = detail.tasks.filter((t) => t.status !== TaskStatus.CANCELLED);
  const cleaningOnly = detail.type === 'CLEANING' && active.length === 0;

  if (!active.length && !cleaningOnly) out.push({ what: 'A ficha não tem serviço lançado', who: 'Manutenção: lançar o serviço na OS' });

  // Retrabalho que não recomeçou segura a liberação; e a ficha em que nada foi iniciado não se libera.
  // O resto que ninguém iniciou (passos da preventiva encaixada) fica para a próxima parada.
  // A corretiva (e o retrabalho dela) não trava aqui, iniciada ou não: o Líder a marca como concluída
  // no próprio painel (o mecânico não usa o sistema; avisa o Líder quando termina).
  const leftover = new Set(leftoverOf(detail, isCorrective).map((t) => t.id));
  const notStarted = active.filter((t) => t.status === TaskStatus.PENDING && !leftover.has(t.id) && !isCorrective(t));
  if (notStarted.length === 1) {
    const t = notStarted[0]!;
    out.push({
      what: isReworkTask(t) ? `O retrabalho do serviço ${t.code} ainda não foi iniciado` : `O serviço ${t.code} ainda não foi iniciado`,
      who: START_WHO,
    });
  } else if (notStarted.length > 1) {
    const codes = notStarted.slice(0, 3).map((t) => t.code).join(', ');
    const more = notStarted.length - 3;
    out.push({
      what: `${notStarted.length} serviços ainda não foram iniciados: ${codes}${more > 0 ? ` e mais ${more}` : ''}`,
      who: START_WHO,
    });
  }

  // Passo da preventiva encaixada em andamento segura o carro: só libera concluído (ou não iniciado,
  // que fica para a próxima parada). Regra do cliente, 12/12/2026.
  const running = detail.type === WorkOrderType.CORRECTIVE ? active.filter((t) => !isCorrective(t) && t.status === TaskStatus.IN_PROGRESS) : [];
  if (running.length) {
    const codes = running.slice(0, 3).map((t) => t.code).join(', ');
    const more = running.length - 3;
    out.push({
      what:
        running.length === 1
          ? `O serviço da preventiva ${codes} está em andamento`
          : `${running.length} serviços da preventiva em andamento: ${codes}${more > 0 ? ` e mais ${more}` : ''}`,
      who: 'Líder: marcar o serviço como concluído na OS quando o mecânico avisar',
    });
  }

  for (const t of active.filter((t) => !TASK_STATUSES_SETTLED.includes(t.status))) {
    if (t.openMaterialRequests > 0) {
      const parts = t.materials.filter((m) => m.blocksTask && PART_OPEN.includes(m.status)).map((m) => m.materialDescription);
      out.push({ what: `Peça em aberto no serviço ${t.code}${parts.length ? `: ${parts.join(', ')}` : ''}`, who: 'Almoxarifado: entregar a peça' });
    }
    const missing = t.checklist.filter((c) => !c.isChecked).length;
    if (missing > 0) {
      out.push({ what: `Checklist do serviço ${t.code}: ${missing === 1 ? 'falta 1 item' : `faltam ${missing} itens`}`, who: 'Líder: marcar o checklist na OS' });
    }
  }

  const damages = pendingDamages(detail);
  if (damages > 0) {
    out.push({ what: damages === 1 ? '1 avaria vista na limpeza sem decisão' : `${damages} avarias vistas na limpeza sem decisão`, who: 'Manutenção: decidir a avaria na OS' });
  }

  // Serviço concluído, encerrado e aprovado: só a limpeza separa a ficha da liberação.
  const nothingLeft = cleaningOnly || (active.length > 0 && active.every((t) => t.status === TaskStatus.APPROVED) && !!detail.techClosedAt);
  if (nothingLeft && detail.cleaning?.status !== CleaningStatus.DONE) {
    out.push({
      what: detail.cleaning?.status === CleaningStatus.IN_PROGRESS ? 'Limpeza em andamento' : 'Limpeza pendente',
      who: 'Equipe de limpeza',
    });
  }
  return out;
}

/** Até seis causas: o modo que o evento alegou primeiro, depois os mais vistos no sistema. */
export function commonCauses(all: GarageCauseOption[], frequency: Map<string, number> | undefined, allegedMode: string | null): GarageCauseOption[] {
  const rank = (code: string) => (code === allegedMode ? Number.MAX_SAFE_INTEGER : (frequency?.get(code) ?? 0));
  return all
    .map((cause, index) => ({ cause, index }))
    .sort((a, b) => rank(b.cause.code) - rank(a.cause.code) || a.index - b.index)
    .slice(0, MAX_CAUSES)
    .map((x) => x.cause);
}
