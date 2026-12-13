import { WorkOrderStatus, type Prisma, type PrismaClient } from '@prisma/client';

type Tx = Prisma.TransactionClient | PrismaClient;

/**
 * OS ligada (originWorkOrderId): a de limpeza que nasce no encerramento técnico e a preventiva
 * encaixada numa corretiva ("Encaixar preventiva"). O carro tem uma OS que o segura, a de origem,
 * com o relógio, o status do carro e a fila. Toda transição que, antes, os passos da preventiva
 * faziam na OS que segurava o carro (começar o serviço, esperar peça, voltar a peça, reprovar na
 * inspeção) continua acontecendo na origem; a ligada só acompanha, para a tela de OS mostrar a
 * situação dela.
 */
export interface LinkGroup {
  /** A OS que segura o carro: a de origem, ou a própria OS quando ela não é ligada. */
  holderId: string;
  /** A OS pedida é ligada a outra. */
  linked: boolean;
  /** A de origem e as ligadas ainda abertas (não liberadas nem canceladas). */
  ids: string[];
}

const CLOSED: WorkOrderStatus[] = [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED];

export async function linkGroupOf(tx: Tx, workOrderId: string): Promise<LinkGroup> {
  const wo = await tx.workOrder.findUnique({ where: { id: workOrderId }, select: { id: true, originWorkOrderId: true } });
  const holderId = wo?.originWorkOrderId ?? workOrderId;
  const linked = await tx.workOrder.findMany({
    where: { originWorkOrderId: holderId, status: { notIn: CLOSED } },
    select: { id: true },
  });
  return { holderId, linked: !!wo?.originWorkOrderId, ids: [holderId, ...linked.map((l) => l.id)] };
}

/** A OS que segura o carro: a de origem da ligada, ou a própria. */
export async function holderOf(tx: Tx, workOrderId: string): Promise<string> {
  const wo = await tx.workOrder.findUnique({ where: { id: workOrderId }, select: { originWorkOrderId: true } });
  return wo?.originWorkOrderId ?? workOrderId;
}
