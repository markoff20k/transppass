import type { Prisma } from '@prisma/client';
import { workOrderStage, type WorkOrderStage } from '@app/shared';

/**
 * Os campos da OS que a etapa precisa (situação, encerramento, serviços, limpeza e
 * avarias sem decisão). Toda tela que mostra uma OS em andamento lê com este select e
 * passa por `stageOf`, para a Fila, o Quadro de OS, o Painel da frota e a TV da oficina
 * dizerem a mesma coisa.
 */
export const STAGE_SELECT = {
  status: true,
  type: true,
  techClosedAt: true,
  releasedAt: true,
  tasks: { select: { status: true, reopenedCount: true } },
  cleaning: { select: { status: true, reason: true, _count: { select: { damageReports: { where: { backlogItem: { is: null } } } } } } },
} satisfies Prisma.WorkOrderSelect;

type StageFields = Prisma.WorkOrderGetPayload<{ select: typeof STAGE_SELECT }>;

export function stageOf(wo: StageFields): WorkOrderStage {
  return workOrderStage({
    status: wo.status,
    techClosedAt: wo.techClosedAt,
    releasedAt: wo.releasedAt,
    tasks: wo.tasks,
    cleaningStatus: wo.cleaning?.status ?? null,
    pendingDamage: wo.cleaning?._count.damageReports ?? 0,
    type: wo.type,
  });
}
