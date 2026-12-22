import { Injectable } from '@nestjs/common';
import { EventStatus, MaterialRequestStatus, Prisma, QueueStatus, TaskStatus, WorkOrderStatus, WorkOrderType } from '@prisma/client';
import { AVAILABLE_STATUSES, VehicleStatus, type GarageFlow } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUE_STOPS_VEHICLE, ROOT_WORK_ORDER, STOPS_VEHICLE } from '../common/manual-work-order';
import { STAGE_SELECT, stageOf } from '../common/work-order-stage';
import { saoPauloDayStart } from '../garage/garage.service';
import { bacalhauVehicles } from './bacalhau';
import { FLEET_UNIVERSE } from './fleet-group';
import { computeGarageFlow, type FlowEvent, type FlowOpenOrder, type FlowVehicle, type FlowWorkOrder } from './garage-flow';

/** A OS que segura o carro: a mesma régua de DashboardService.vehicles (a que aguarda atuação e a aberta à mão não seguram). */
const HOLDING = { status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] }, ...STOPS_VEHICLE } satisfies Prisma.WorkOrderWhereInput;

/** Pedido de peça ainda aberto que trava serviço, com o prazo combinado (se houver). */
const BLOCKING_PARTS = {
  where: { blocksTask: true, status: { in: [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.SEPARATED, MaterialRequestStatus.WAITING_PART] } },
  select: { requestedAt: true, partWaiting: { select: { expectedAt: true, resolvedAt: true } } },
} satisfies Prisma.WorkOrder$materialRequestsArgs;

/** Só os carros fora da rua levam o detalhe: quebra em aberto, OS que segura o carro e entrada na fila. */
const FLOW_DETAIL = {
  id: true,
  failureEvents: {
    where: { status: { notIn: [EventStatus.CLOSED, EventStatus.CANCELLED, EventStatus.DEFERRED] } },
    orderBy: { reportedAt: 'desc' },
    take: 3,
    select: {
      status: true,
      reportedAt: true,
      fieldService: { select: { dispatchedAt: true, startedAt: true, finishedAt: true, estimatedRepairMinutes: true, estimateSetAt: true, outcome: true } },
    },
  },
  workOrders: {
    where: HOLDING,
    orderBy: { openedAt: 'desc' },
    take: 1,
    select: {
      ...STAGE_SELECT,
      id: true,
      code: true,
      openedAt: true,
      estimatedCompletionAt: true,
      tasks: { select: { status: true, reopenedCount: true, startedAt: true } },
      cleaning: { select: { ...STAGE_SELECT.cleaning.select, finishedAt: true } },
      queueEntry: { select: { estimatedCompletionAt: true } },
      materialRequests: BLOCKING_PARTS,
      // Preventiva encaixada (OS ligada): os serviços e os pedidos de peça dela somam aos da origem.
      linked: {
        where: { type: WorkOrderType.PREVENTIVE, status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } },
        select: { tasks: { select: { status: true, startedAt: true } }, materialRequests: BLOCKING_PARTS },
      },
    },
  },
  queueEntries: {
    where: { status: QueueStatus.WAITING, ...QUEUE_STOPS_VEHICLE },
    orderBy: { enteredAt: 'asc' },
    take: 1,
    select: { enteredAt: true },
  },
} satisfies Prisma.VehicleSelect;

type FlowDetail = Prisma.VehicleGetPayload<{ select: typeof FLOW_DETAIL }>;

const earliest = (dates: (Date | null | undefined)[]): Date | null => {
  const ms = dates.filter((d): d is Date => !!d).map((d) => d.getTime());
  return ms.length ? new Date(Math.min(...ms)) : null;
};

/** A OS que segura o carro, resumida para a conta do fluxo. */
export function flowWorkOrderOf(wo: FlowDetail['workOrders'][number]): FlowWorkOrder {
  const parts = [...wo.materialRequests, ...wo.linked.flatMap((l) => l.materialRequests)];
  const starts = [...wo.tasks, ...wo.linked.flatMap((l) => l.tasks)].filter((t) => t.status !== TaskStatus.CANCELLED).map((t) => t.startedAt);
  return {
    id: wo.id,
    code: wo.code,
    openedAt: wo.openedAt,
    eta: wo.estimatedCompletionAt ?? wo.queueEntry?.estimatedCompletionAt ?? null,
    techClosedAt: wo.techClosedAt,
    stageKey: stageOf(wo).key,
    cleaningStatus: wo.cleaning?.status ?? null,
    cleaningFinishedAt: wo.cleaning?.finishedAt ?? null,
    serviceStartedAt: earliest(starts),
    partRequestedAt: earliest(parts.map((p) => p.requestedAt)),
    partExpectedAt: earliest(parts.map((p) => (p.partWaiting && !p.partWaiting.resolvedAt ? p.partWaiting.expectedAt : null))),
  };
}

/** A quebra que explica o estado do carro: a que espera decisão na triagem, a do socorro, ou a mais recente. */
function flowEventOf(status: VehicleStatus, events: FlowDetail['failureEvents']): FlowEvent | null {
  const pick =
    (status === VehicleStatus.AWAITING_TRIAGE && events.find((e) => e.status === EventStatus.REGISTERED || e.status === EventStatus.IN_TRIAGE)) ||
    (status === VehicleStatus.FIELD_SERVICE && events.find((e) => e.status === EventStatus.FIELD_SERVICE)) ||
    events[0];
  return pick ? { reportedAt: pick.reportedAt, field: pick.fieldService } : null;
}

/**
 * Fluxo da garagem agora (GET /dashboard/flow). Lê a mesma frota e o mesmo Bacalhau do anel do
 * Dashboard e entrega as etapas já contadas (garage-flow.ts). Cinco consultas, nenhuma por carro.
 */
@Injectable()
export class GarageFlowService {
  constructor(private readonly prisma: PrismaService) {}

  async build(now = new Date()): Promise<GarageFlow> {
    const fleetWhere = { isActive: true, ...FLEET_UNIVERSE } satisfies Prisma.VehicleWhereInput;
    const [fleet, detail, stuck, openOrders, releasedToday] = await Promise.all([
      this.prisma.vehicle.findMany({ where: fleetWhere, select: { id: true, code: true, status: true } }),
      this.prisma.vehicle.findMany({ where: { ...fleetWhere, status: { notIn: [...AVAILABLE_STATUSES] } }, select: FLOW_DETAIL }),
      bacalhauVehicles(this.prisma),
      // Rodando com a ficha aberta: deferidos e carros marcados em Operação na Garagem.
      this.prisma.workOrder.findMany({
        where: { status: WorkOrderStatus.AWAITING_ENTRY, ...ROOT_WORK_ORDER, vehicle: { ...fleetWhere, status: { in: [...AVAILABLE_STATUSES] } } },
        select: { id: true, code: true, openedAt: true, signalledAt: true, estimatedCompletionAt: true, vehicleId: true, vehicle: { select: { code: true } }, event: { select: { status: true } } },
      }),
      // Liberadas hoje (dia de São Paulo) entre as OS que seguravam carro.
      this.prisma.workOrder.count({
        where: { status: WorkOrderStatus.RELEASED, releasedAt: { gte: saoPauloDayStart(now), lte: now }, ...STOPS_VEHICLE, vehicle: FLEET_UNIVERSE },
      }),
    ]);

    const detailOf = new Map(detail.map((d) => [d.id, d]));
    const vehicles: FlowVehicle[] = fleet.map((v) => {
      const d = detailOf.get(v.id);
      const wo = d?.workOrders[0];
      return {
        id: v.id,
        code: v.code,
        status: v.status,
        event: d ? flowEventOf(v.status, d.failureEvents) : null,
        workOrder: wo ? flowWorkOrderOf(wo) : null,
        queueEnteredAt: d?.queueEntries[0]?.enteredAt ?? null,
      };
    });
    const open: FlowOpenOrder[] = openOrders.map((o) => ({
      vehicleId: o.vehicleId,
      vehicleCode: o.vehicle.code,
      workOrderId: o.id,
      workOrderCode: o.code,
      // Na rua, a ficha conta desde que foi sinalizada (como a planilha da Garagem).
      since: o.signalledAt && o.signalledAt < o.openedAt ? o.signalledAt : o.openedAt,
      eta: o.estimatedCompletionAt,
      // Deferida na Triagem: a quebra da ficha ficou como DEFERRED (events.service, destino DEFER).
      deferred: o.event?.status === EventStatus.DEFERRED,
    }));
    return computeGarageFlow({ now, vehicles, stuck, openOrders: open, releasedToday });
  }
}
