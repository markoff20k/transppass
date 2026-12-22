import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * Mecânicos de um serviço (todos no mesmo nível). O technicianIds nasceu em 21/12/2026: serviço
 * antigo tem a lista vazia e só o technicianId. Toda leitura passa por aqui.
 */
export function taskTechnicianIds(task: { technicianId: string | null; technicianIds?: string[] | null }): string[] {
  const list = task.technicianIds?.length ? task.technicianIds : task.technicianId ? [task.technicianId] : [];
  return [...new Set(list)];
}

/** Os dois campos gravados juntos: a lista e o primeiro dela no technicianId. */
export function technicianFields(ids: string[]): { technicianId: string | null; technicianIds: string[] } {
  const list = [...new Set(ids)];
  return { technicianId: list[0] ?? null, technicianIds: list };
}

/** Nome de cada mecânico pelo id, numa consulta só (serviços com vários mecânicos). */
export async function loadTechnicianNames(
  prisma: Prisma.TransactionClient | PrismaClient,
  ids: string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const list = await prisma.technician.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
  return new Map(list.map((t) => [t.id, t.name]));
}

/** Os nomes dos mecânicos do serviço, na ordem da lista ("Ana Souza, Bruno Lima"). */
export function technicianNamesOf(
  task: { technicianId: string | null; technicianIds?: string[] | null; technician?: { name: string } | null },
  names: Map<string, string>,
  format: (name: string) => string | null = (n) => n,
): string | null {
  const list = taskTechnicianIds(task)
    .map((id) => names.get(id) ?? (id === task.technicianId ? task.technician?.name : undefined))
    .filter((n): n is string => !!n)
    .map(format)
    .filter((n): n is string => !!n);
  return list.length ? list.join(', ') : null;
}
