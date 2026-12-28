import { MaterialRequestStatus } from '@prisma/client';
import type { Prisma } from '@prisma/client';

/**
 * Entrega parcial: o saldo livre cobre só uma parte do pedido. O pedido original passa a valer
 * a quantidade entregue e sai como uma entrega comum; o que falta vira um pedido novo, para o
 * mesmo serviço, com a mesma data (mantém a posição na fila).
 *
 * O pedido não tem coluna para o vínculo: ele fica na trilha de auditoria, gravada na mesma
 * transação, no pedido que nasceu (como o vínculo do kit em kit-separation.ts).
 */

type Db = Prisma.TransactionClient;

/** A ação da trilha que liga o pedido do restante à entrega parcial que o criou. */
export const PARTIAL_ACTION = 'materialRequest.partial';
export const PARTIAL_ENTITY = 'MaterialRequest';

/** O que a trilha guarda no pedido do restante. */
export interface PartialLink {
  /** O pedido que foi entregue em parte (o imediatamente anterior). */
  originalId: string;
  /** Quanto saiu nesta entrega. */
  deliveredQty: number;
  /** Quanto ficou para este pedido. */
  remainingQty: number;
  /** O pedido inteiro, desde a primeira entrega parcial. */
  totalQty: number;
  /** Tudo o que já saiu do pedido inteiro, somando as entregas parciais anteriores. */
  deliveredTotal: number;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Pedido do restante → a entrega parcial que o criou. Quem não aparece é pedido comum. */
export async function partialLinks(db: Db, requestIds: string[]): Promise<Map<string, PartialLink>> {
  const out = new Map<string, PartialLink>();
  const ids = [...new Set(requestIds)];
  if (!ids.length) return out;
  const rows = await db.auditLog.findMany({
    where: { entity: PARTIAL_ENTITY, entityId: { in: ids }, action: PARTIAL_ACTION },
    select: { entityId: true, after: true },
  });
  for (const row of rows) {
    const a = row.after as Record<string, unknown> | null;
    const deliveredQty = num(a?.deliveredQty);
    const remainingQty = num(a?.remainingQty);
    if (!row.entityId || !a || typeof a.originalId !== 'string' || deliveredQty === null || remainingQty === null) continue;
    out.set(row.entityId, {
      originalId: a.originalId,
      deliveredQty,
      remainingQty,
      totalQty: num(a.totalQty) ?? deliveredQty + remainingQty,
      deliveredTotal: num(a.deliveredTotal) ?? deliveredQty,
    });
  }
  return out;
}

/** Grava o vínculo do restante, na transação da entrega. Soma o que já tinha saído antes (parcial de parcial). */
export async function writePartialLink(
  tx: Db,
  input: { remainderId: string; originalId: string; deliveredQty: number; remainingQty: number; actorId: string },
): Promise<PartialLink> {
  const before = (await partialLinks(tx, [input.originalId])).get(input.originalId);
  const link: PartialLink = {
    originalId: input.originalId,
    deliveredQty: input.deliveredQty,
    remainingQty: input.remainingQty,
    totalQty: before ? before.totalQty : round(input.deliveredQty + input.remainingQty),
    deliveredTotal: round((before?.deliveredTotal ?? 0) + input.deliveredQty),
  };
  await tx.auditLog.create({
    data: { actorId: input.actorId, action: PARTIAL_ACTION, entity: PARTIAL_ENTITY, entityId: input.remainderId, after: { ...link } },
  });
  return link;
}

/** As quantidades têm três casas no cadastro: a conta não deixa resto de ponto flutuante. */
export function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** O que a conta do saldo livre precisa saber de um pedido. */
export interface QueuePlace {
  id: string;
  status: MaterialRequestStatus;
  blocksTask: boolean;
  requestedAt: Date;
}

/** O pedido que nasceu sem saldo e ainda espera: segura o serviço e não foi separado. */
const waitsForStock = (r: Pick<QueuePlace, 'status' | 'blocksTask'>) => r.status === MaterialRequestStatus.REQUESTED && r.blocksTask === true;

/**
 * Um pedido em aberto reserva saldo à frente de outro? O separado e o "a retirar" reservam sempre:
 * o saldo já é deles. Entre dois pedidos que esperam saldo, vale a fila: só o mais antigo reserva
 * à frente do mais novo. Sem isso, dois pedidos sem saldo se anulavam e o saldo que havia não saía
 * para nenhum dos dois (4 no saldo, dois pedidos de 5: os dois apareciam "Sem saldo").
 */
export function holdsAhead(other: Partial<QueuePlace>, of: QueuePlace): boolean {
  if (other.id === of.id) return false;
  if (!waitsForStock(of)) return true;
  if (other.status !== MaterialRequestStatus.REQUESTED || other.blocksTask !== true || !other.requestedAt) return true;
  return other.requestedAt.getTime() <= of.requestedAt.getTime();
}

/** O mesmo que `holdsAhead`, como filtro da consulta: os outros pedidos em aberto que reservam saldo à frente deste. */
export function heldAheadWhere(of: QueuePlace & { materialId: string }): Prisma.MaterialRequestWhereInput {
  return {
    materialId: of.materialId,
    id: { not: of.id },
    status: { in: [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.SEPARATED] },
    ...(waitsForStock(of)
      ? { NOT: { status: MaterialRequestStatus.REQUESTED, blocksTask: true, requestedAt: { gt: of.requestedAt } } }
      : {}),
  };
}
