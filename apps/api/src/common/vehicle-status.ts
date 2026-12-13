import { EventStatus, QueueStatus, VehicleStatus, WorkOrderStatus, type Prisma, type PrismaClient } from '@prisma/client';
import { isManualWorkOrder, QUEUE_STOPS_VEHICLE, STOPS_VEHICLE } from './manual-work-order';

/**
 * O status do carro na garagem é um espelho do status da OS que o segura.
 * Uma única tabela de-para, usada em toda transição de OS, para o Dashboard
 * (fluxo, cartões e frota) nunca contar o mesmo carro em duas etapas.
 * "Aguardando entrada" fica de fora de propósito: a OS só sinaliza a
 * necessidade e o carro segue como está, até darem entrada na garagem.
 * A OS aberta à mão não entra nesta tabela em etapa nenhuma: ela nunca conta
 * o carro como parado (manual-work-order.ts).
 */
export const VEHICLE_STATUS_BY_WORK_ORDER: Partial<Record<WorkOrderStatus, VehicleStatus>> = {
  [WorkOrderStatus.OPEN]: VehicleStatus.AWAITING_MAINTENANCE,
  [WorkOrderStatus.IN_PROGRESS]: VehicleStatus.IN_MAINTENANCE,
  [WorkOrderStatus.WAITING_PART]: VehicleStatus.AWAITING_PART,
  [WorkOrderStatus.TECH_CLOSED]: VehicleStatus.IN_INSPECTION,
  [WorkOrderStatus.IN_INSPECTION]: VehicleStatus.IN_INSPECTION,
  [WorkOrderStatus.IN_CLEANING]: VehicleStatus.IN_CLEANING,
  [WorkOrderStatus.RELEASED]: VehicleStatus.AVAILABLE,
};

/** Estados em que o carro está dentro da oficina (execução, peça, inspeção, limpeza). */
export const IN_SHOP_STATUSES: VehicleStatus[] = [
  VehicleStatus.IN_MAINTENANCE,
  VehicleStatus.AWAITING_PART,
  VehicleStatus.IN_INSPECTION,
  VehicleStatus.IN_CLEANING,
];

/** Estados de garagem: só valem com uma OS, uma quebra em aberto ou uma entrada na fila por trás. */
const GARAGE_STATUSES: VehicleStatus[] = [
  VehicleStatus.AWAITING_TRIAGE,
  VehicleStatus.FIELD_SERVICE,
  VehicleStatus.AWAITING_MAINTENANCE,
  ...IN_SHOP_STATUSES,
];

/** Alinha o status do carro ao status atual da OS. Chamar dentro da mesma transação. */
export async function syncVehicleWithWorkOrder(tx: Prisma.TransactionClient, workOrderId: string): Promise<void> {
  const wo = await tx.workOrder.findUnique({
    where: { id: workOrderId },
    select: { status: true, vehicleId: true, signalledAt: true, eventId: true, type: true, originWorkOrderId: true },
  });
  if (!wo || isManualWorkOrder(wo)) return;
  // OS ligada: a de limpeza não mexe no carro (a origem acompanha a limpeza, como sempre); a
  // preventiva encaixada move o carro como os passos dela moviam quando eram sub-OS da corretiva,
  // menos na liberação, que é a da origem.
  if (wo.originWorkOrderId && (wo.type === 'CLEANING' || wo.status === WorkOrderStatus.RELEASED || wo.status === WorkOrderStatus.CANCELLED)) return;
  const status = VEHICLE_STATUS_BY_WORK_ORDER[wo.status];
  if (!status) return;
  await tx.vehicle.update({ where: { id: wo.vehicleId }, data: { status } });
}

// OS que segura o carro: a que só aguarda a entrada na garagem não segura, o carro está rodando.
// A aberta à mão também não, em etapa nenhuma (filtro STOPS_VEHICLE).
const OPEN_WO = { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] };
const OPEN_EVENT = { notIn: [EventStatus.CLOSED, EventStatus.CANCELLED, EventStatus.DEFERRED] };

/**
 * O estado que o processo diz que o carro tem, pela ordem de quem o segura:
 * a OS aberta mais recente; sem OS, a quebra em aberto (triagem, socorro,
 * recolhido para a fila); sem quebra, a entrada na fila. Sem nada disso, um
 * carro em estado de garagem é um órfão (registro apagado, montagem pela
 * metade) e volta ao pátio; "fora de operação" é administrativo e fica;
 * rodando e disponível ficam como estão. A OS aberta à mão e a entrada dela
 * na fila não seguram o carro: são ignoradas.
 */
export function deriveVehicleStatus(v: {
  status: VehicleStatus;
  workOrders: { status: WorkOrderStatus; signalledAt: Date | null; eventId: string | null }[];
  failureEvents: { status: EventStatus }[];
  queueEntries: { status: QueueStatus; workOrder: { signalledAt: Date | null; eventId: string | null } | null }[];
}): VehicleStatus {
  const wo = v.workOrders.find((w) => !isManualWorkOrder(w));
  if (wo) return VEHICLE_STATUS_BY_WORK_ORDER[wo.status] ?? v.status;
  const ev = v.failureEvents[0];
  if (ev) {
    if (ev.status === EventStatus.REGISTERED || ev.status === EventStatus.IN_TRIAGE) return VehicleStatus.AWAITING_TRIAGE;
    if (ev.status === EventStatus.FIELD_SERVICE) return VehicleStatus.FIELD_SERVICE;
    if (ev.status === EventStatus.RECALLED || ev.status === EventStatus.IN_MAINTENANCE) return VehicleStatus.AWAITING_MAINTENANCE;
  }
  const q = v.queueEntries.find((e) => !e.workOrder || !isManualWorkOrder(e.workOrder));
  if (q) return q.status === QueueStatus.IN_SERVICE ? VehicleStatus.IN_MAINTENANCE : VehicleStatus.AWAITING_MAINTENANCE;
  if (GARAGE_STATUSES.includes(v.status)) return VehicleStatus.AVAILABLE;
  return v.status;
}

/** O que `deriveVehicleStatus` precisa ler do carro: o registro aberto mais recente de cada tipo. */
const VEHICLE_HOLDERS = {
  status: true,
  workOrders: {
    where: { status: OPEN_WO, ...STOPS_VEHICLE },
    orderBy: { openedAt: 'desc' },
    take: 1,
    select: { status: true, signalledAt: true, eventId: true },
  },
  failureEvents: {
    // O evento cuja ficha está na rua (caixinha O da Garagem: OS aguardando a volta) não segura
    // o carro: ele roda com a ficha aberta, e o evento só fecha na liberação.
    where: { status: OPEN_EVENT, NOT: { workOrder: { is: { status: WorkOrderStatus.AWAITING_ENTRY } } } },
    orderBy: { reportedAt: 'desc' },
    take: 1,
    select: { status: true },
  },
  queueEntries: {
    where: {
      status: { in: [QueueStatus.WAITING, QueueStatus.IN_SERVICE] },
      ...QUEUE_STOPS_VEHICLE,
    },
    orderBy: { enteredAt: 'desc' },
    take: 1,
    select: { status: true, workOrder: { select: { signalledAt: true, eventId: true } } },
  },
} satisfies Prisma.VehicleSelect;

/**
 * Refaz o status de um carro pelo que ainda o segura (OS, quebra, fila). Usado
 * quando um registro sai do carro, como o evento que trocou de carro na edição.
 * Chamar dentro da mesma transação. Devolve o status final.
 */
export async function reconcileVehicle(tx: Prisma.TransactionClient, vehicleId: string): Promise<VehicleStatus | null> {
  const v = await tx.vehicle.findUnique({ where: { id: vehicleId }, select: VEHICLE_HOLDERS });
  if (!v) return null;
  const status = deriveVehicleStatus(v);
  if (status !== v.status) await tx.vehicle.update({ where: { id: vehicleId }, data: { status } });
  return status;
}

/**
 * Saneamento: alinha o status de cada carro ativo ao que o processo diz
 * (OS, quebra, fila). Corrige carros deixados em etapa da garagem por
 * registro apagado ou montagem interrompida, para o Dashboard, a Fila de
 * manutenção e a Frota contarem os mesmos carros. Devolve quantos mudaram.
 */
export async function reconcileVehicleStatuses(prisma: PrismaClient | Prisma.TransactionClient): Promise<{ changed: number; details: string[] }> {
  const rows = await prisma.vehicle.findMany({
    where: { isActive: true },
    select: { id: true, code: true, ...VEHICLE_HOLDERS },
  });
  const details: string[] = [];
  for (const v of rows) {
    const status = deriveVehicleStatus(v);
    if (status === v.status) continue;
    await prisma.vehicle.update({ where: { id: v.id }, data: { status } });
    details.push(`${v.code}: ${v.status} → ${status}`);
  }
  return { changed: details.length, details };
}
