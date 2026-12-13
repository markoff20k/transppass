import type { Prisma } from '@prisma/client';
import { describeFailureCode, failureModeByCode, subsystemByCode } from '@app/shared';

/** Especialidade de partida pelo sistema da falha; quem executa pode trocar no item. */
const SPECIALTY_BY_SYSTEM: Record<string, string> = { '025': 'PNE', '030': 'ELE', '031': 'AC', '032': 'ELE', '034': 'ELE', '174': 'FUN' };
const SPECIALTY_BY_CATALOG_SYSTEM: Record<string, string> = { Elétrica: 'ELE', Conforto: 'AC', Carroceria: 'FUN', Pneus: 'PNE' };

/**
 * O item do evento: a OS que vem de um evento já nasce com o serviço da falha
 * registrada (S01), para a oficina seguir do início à conclusão sem abrir sub-OS.
 * Não faz nada se a OS não tem evento ou já tem serviço.
 */
export async function createEventTask(tx: Prisma.TransactionClient, workOrderId: string): Promise<boolean> {
  const workOrder = await tx.workOrder.findUnique({
    where: { id: workOrderId },
    select: {
      _count: { select: { tasks: true } },
      event: {
        select: {
          code: true,
          reportedDescription: true,
          failureModeCode: true,
          subsystemCode: true,
          catalogItem: { select: { description: true, system: true } },
        },
      },
    },
  });
  const event = workOrder?.event;
  if (!event || workOrder._count.tasks > 0) return false;

  const system = subsystemByCode(event.subsystemCode)?.systemCode ?? null;
  const code = (system && SPECIALTY_BY_SYSTEM[system]) || SPECIALTY_BY_CATALOG_SYSTEM[event.catalogItem?.system ?? ''] || 'MEC';
  const specialty =
    (await tx.specialty.findUnique({ where: { code } })) ??
    (await tx.specialty.findUnique({ where: { code: 'MEC' } })) ??
    (await tx.specialty.findFirst({ orderBy: { code: 'asc' } }));
  if (!specialty) return false;

  await tx.workOrderTask.create({
    data: { workOrderId, code: 'S01', specialtyId: specialty.id, description: eventTaskDescription(event) },
  });
  return true;
}

/**
 * O texto automático do S01 no formato de antes de 12/12/2026 ("falha · subsistema"): as OS já
 * abertas guardam esse texto, e a edição do evento precisa reconhecê-lo como automático.
 */
export function legacyEventTaskDescription(event: Parameters<typeof eventTaskDescription>[0]): string | null {
  if (event.catalogItem) return null;
  const mode = failureModeByCode(event.failureModeCode);
  const subsystem = subsystemByCode(event.subsystemCode);
  return mode && subsystem ? `${mode.name} · ${subsystem.name}` : null;
}

/**
 * O texto do S01: o item do catálogo, a leitura do código ou o que foi relatado.
 * Exportado para a edição do evento saber se o texto ainda é o automático.
 */
export function eventTaskDescription(event: {
  code: string;
  reportedDescription: string | null;
  failureModeCode: string | null;
  subsystemCode: string | null;
  catalogItem: { description: string } | null;
}): string {
  const description =
    event.catalogItem?.description ??
    describeFailureCode(event.failureModeCode, event.subsystemCode) ??
    event.reportedDescription?.trim() ??
    `Falha do evento ${event.code}`;
  return description.slice(0, 500) || `Falha do evento ${event.code}`;
}
