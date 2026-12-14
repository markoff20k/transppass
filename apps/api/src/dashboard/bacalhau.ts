import { Prisma, TaskStatus, WorkOrderStatus, WorkOrderType } from '@prisma/client';
import { isBacalhau, VehicleStatus } from '@app/shared';
import { ROOT_WORK_ORDER } from '../common/manual-work-order';
import type { PrismaService } from '../prisma/prisma.service';
import { FLEET_UNIVERSE } from './fleet-group';

/**
 * Os carros em Bacalhau que o status ainda mostra em outra etapa, pela regra da Garagem / Fila:
 * a OS que prende o carro aguarda peça, ou tem serviço parado por material sem nenhum outro
 * andando (isBacalhau). A preventiva encaixada é OS ligada: seus serviços somam aos da corretiva.
 *
 * É a regra única de "travado por peça" do Dashboard: o fluxo, o cartão Na fila, a lista
 * "A frota agora", o letreiro de avisos e a frase do dia leem daqui. O carro da fila da valeta
 * travado por peça sai de "aguardando valeta" e conta no Bacalhau.
 *
 * Devolve o status atual de cada carro (o carro com status AWAITING_PART já está no Bacalhau e
 * não entra).
 */
export async function bacalhauVehicles(prisma: Pick<PrismaService, 'workOrder'>): Promise<Map<string, VehicleStatus>> {
  const linkedOpen = {
    type: WorkOrderType.PREVENTIVE,
    status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] },
  } satisfies Prisma.WorkOrderWhereInput;
  const candidates = await prisma.workOrder.findMany({
    where: {
      status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] },
      NOT: { signalledAt: { not: null }, eventId: null },
      vehicle: { isActive: true, ...FLEET_UNIVERSE, status: { not: VehicleStatus.AWAITING_PART } },
      ...ROOT_WORK_ORDER,
      OR: [
        { status: WorkOrderStatus.WAITING_PART },
        { tasks: { some: { status: TaskStatus.BLOCKED_BY_MATERIAL } } },
        { linked: { some: { ...linkedOpen, tasks: { some: { status: TaskStatus.BLOCKED_BY_MATERIAL } } } } },
      ],
    },
    select: {
      vehicleId: true,
      status: true,
      tasks: { select: { status: true } },
      linked: { where: linkedOpen, select: { tasks: { select: { status: true } } } },
      vehicle: { select: { status: true } },
    },
  });
  const stuck = candidates.filter((w) => isBacalhau({ status: w.status, tasks: [...w.tasks, ...w.linked.flatMap((l) => l.tasks)] }));
  return new Map(stuck.map((w) => [w.vehicleId, w.vehicle.status]));
}
