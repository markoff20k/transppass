import { MaterialPurchaseStatus } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { scheduleDay, type OpenPurchaseRef } from '@app/shared';

/**
 * Compra em aberto do material (Agenda de reposição), vista de fora da agenda: a fila do
 * Almoxarifado precisa saber se a peça que falta já tem compra a caminho, porque nesse caso a
 * chegada entra por "Compra chegou" (uma entrada de saldo só) e não por "Peça chegou".
 */

/** A tabela de compras ainda não existe neste banco (o `db push` do modelo novo não rodou). */
export function isMissingTable(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2021';
}

/** O que a API responde quando tentam somar por fora o saldo de um material com compra a caminho. */
export const PURCHASE_ON_THE_WAY = 'Este material tem uma compra a caminho: registre a chegada em Compra chegou, na Agenda de reposição.';

/**
 * As compras em aberto dos materiais pedidos, por material (a mais antiga, se houver mais de uma).
 * Sem a tabela no banco, devolve vazio e nada muda na fila.
 *
 * Chamar FORA de transação: no Postgres, a consulta que falha (tabela inexistente) derruba a
 * transação inteira, e o que viesse depois dela não gravaria.
 */
export async function openPurchasesByMaterial(db: Prisma.TransactionClient, materialIds: string[]): Promise<Map<string, OpenPurchaseRef>> {
  const out = new Map<string, OpenPurchaseRef>();
  const ids = [...new Set(materialIds)];
  if (!ids.length) return out;
  try {
    const rows = await db.materialPurchase.findMany({
      where: { materialId: { in: ids }, status: MaterialPurchaseStatus.OPEN },
      orderBy: { createdAt: 'asc' },
      select: { id: true, materialId: true, quantity: true, expectedAt: true },
    });
    for (const r of rows) {
      if (!out.has(r.materialId)) out.set(r.materialId, { id: r.id, quantity: Number(r.quantity), expectedAt: scheduleDay(r.expectedAt) });
    }
  } catch (err) {
    if (!isMissingTable(err)) throw err;
  }
  return out;
}
