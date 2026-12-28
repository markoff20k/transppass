import { BadRequestException } from '@nestjs/common';
import { MaterialRequestStatus, TaskStatus, WorkOrderStatus } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { MATERIAL_STATUSES_BLOCKING, TASK_STATUSES_SETTLED } from '@app/shared';
import { kitHeldQty, kitHoldsByMaterial } from './kit-separation';

/**
 * Pedido de material dentro de uma transação já aberta: a oficina pede pela sub-OS, e a
 * triagem pede pela falha, antes de a OS existir. Fica fora do MaterialsService para a
 * triagem gravar a decisão e as peças juntas, na mesma transação.
 */
export async function createMaterialRequestInTx(
  tx: Prisma.TransactionClient,
  input: {
    materialId: string;
    quantity: number;
    blocksTask?: boolean;
    workOrderId?: string | null;
    workOrderTaskId?: string | null;
    /** A falha em que o pedido nasceu (triagem). Sem OS, o pedido fica preso a ela. */
    eventId?: string | null;
    actorId: string;
  },
): Promise<{ id: string; blocksTask: boolean }> {
  const material = await tx.material.findUnique({ where: { id: input.materialId } });
  if (!material?.isActive) throw new BadRequestException('Material inválido ou desativado');

  // Com saldo no almoxarifado o serviço não espera: a peça fica "a retirar".
  // O saldo livre desconta o que outros pedidos em aberto e os kits de preventiva já separados reservaram.
  const held = await tx.materialRequest.aggregate({
    where: { materialId: input.materialId, status: { in: [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.SEPARATED] } },
    _sum: { quantity: true },
  });
  const kitHeld = kitHeldQty((await kitHoldsByMaterial(tx, [input.materialId])).get(input.materialId));
  const available = Number(material.stockQty) - Number(held._sum.quantity ?? 0) - kitHeld;
  const blocksTask = input.blocksTask === true || available < input.quantity;

  const request = await tx.materialRequest.create({
    data: {
      workOrderId: input.workOrderId ?? null,
      workOrderTaskId: input.workOrderTaskId ?? null,
      eventId: input.eventId ?? null,
      materialId: input.materialId,
      quantity: input.quantity,
      blocksTask,
      requestedById: input.actorId,
    },
  });

  if (blocksTask && input.workOrderTaskId) {
    await tx.workOrderTask.update({ where: { id: input.workOrderTaskId }, data: { status: TaskStatus.BLOCKED_BY_MATERIAL } });
  }
  // O Almoxarifado fica sabendo pela pendência "Material a separar" (PendingService).
  return { id: request.id, blocksTask };
}

/** O resultado da passagem dos pedidos da falha para a OS: para a auditoria e para o relógio. */
export interface AttachedMaterials {
  ids: string[];
  workOrderTaskId: string | null;
  /** O serviço ficou travado por peça (pedido sem saldo ainda não entregue). */
  blockedTask: boolean;
  /** Algum pedido já estava "aguardando peça": a OS que segura o carro passa a esperar peça. */
  waitingPart: boolean;
}

const isOpenTask = (t: { status: TaskStatus }) => t.status !== TaskStatus.CANCELLED && !TASK_STATUSES_SETTLED.includes(t.status);

/**
 * A OS da falha abriu: os pedidos feitos na triagem (presos à falha) passam para ela, no
 * serviço da falha (S01) ou no primeiro serviço aberto. O pedido sem saldo trava o serviço,
 * como o pedido feito na valeta. Idempotente: também completa o serviço dos pedidos que
 * passaram para a OS antes de ela ter serviço.
 */
export async function attachEventMaterials(tx: Prisma.TransactionClient, workOrderId: string): Promise<AttachedMaterials> {
  const none: AttachedMaterials = { ids: [], workOrderTaskId: null, blockedTask: false, waitingPart: false };
  const workOrder = await tx.workOrder.findUnique({
    where: { id: workOrderId },
    select: { eventId: true, status: true, tasks: { select: { id: true, code: true, status: true }, orderBy: { code: 'asc' } } },
  });
  if (!workOrder?.eventId) return none;
  if (workOrder.status === WorkOrderStatus.RELEASED || workOrder.status === WorkOrderStatus.CANCELLED) return none;

  const pending = await tx.materialRequest.findMany({
    where: {
      eventId: workOrder.eventId,
      status: { in: [...MATERIAL_STATUSES_BLOCKING] },
      OR: [{ workOrderId: null }, { workOrderId, workOrderTaskId: null }],
    },
    select: { id: true, status: true, blocksTask: true },
  });
  if (!pending.length) return none;

  const task = workOrder.tasks.find((t) => t.code === 'S01' && isOpenTask(t)) ?? workOrder.tasks.find(isOpenTask) ?? null;
  const ids = pending.map((r) => r.id);
  await tx.materialRequest.updateMany({ where: { id: { in: ids } }, data: { workOrderId, workOrderTaskId: task?.id ?? null } });

  const blockedTask = Boolean(task) && pending.some((r) => r.blocksTask);
  if (blockedTask && task) {
    await tx.workOrderTask.update({ where: { id: task.id }, data: { status: TaskStatus.BLOCKED_BY_MATERIAL } });
  }
  return {
    ids,
    workOrderTaskId: task?.id ?? null,
    blockedTask,
    waitingPart: pending.some((r) => r.status === MaterialRequestStatus.WAITING_PART),
  };
}

/**
 * A falha se encerrou sem OS (resolvida na rua, não encontrada ou cancelada): os pedidos
 * ainda presos a ela são cancelados e a espera de peça termina. A peça volta a ficar livre.
 */
export async function cancelEventMaterials(tx: Prisma.TransactionClient, eventId: string, now = new Date()): Promise<string[]> {
  const open = await tx.materialRequest.findMany({
    where: { eventId, workOrderId: null, status: { in: [...MATERIAL_STATUSES_BLOCKING] } },
    select: { id: true },
  });
  if (!open.length) return [];
  const ids = open.map((r) => r.id);
  await tx.partWaiting.updateMany({ where: { materialRequestId: { in: ids }, resolvedAt: null }, data: { resolvedAt: now } });
  await tx.materialRequest.updateMany({ where: { id: { in: ids } }, data: { status: MaterialRequestStatus.CANCELLED } });
  return ids;
}
