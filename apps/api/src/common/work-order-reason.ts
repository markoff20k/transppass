import { describeFailureCode } from '@app/shared';

/**
 * O motivo da OS em uma linha: a falha do evento (catálogo ou código) ou o pacote da
 * preventiva. A OS avulsa não tem nenhum dos dois: o motivo é o primeiro serviço dela. A que
 * foi executada junto com outra ficou sem serviço: resta o motivo do cancelamento.
 */
export function reasonOf(wo: {
  type: string;
  event?: { reportedDescription: string | null; failureModeCode: string | null; subsystemCode: string | null; catalogItem?: { description?: string } | null } | null;
  scheduledMaintenance?: { package: { name: string } } | null;
  tasks?: { code: string; description: string }[];
  cancelReason?: string | null;
}): string | null {
  if (wo.scheduledMaintenance?.package?.name) return `Preventiva ${wo.scheduledMaintenance.package.name}`;
  const e = wo.event;
  if (e) return e.catalogItem?.description ?? describeFailureCode(e.failureModeCode, e.subsystemCode) ?? e.reportedDescription ?? null;
  const first = [...(wo.tasks ?? [])].sort((a, b) => a.code.localeCompare(b.code))[0]?.description ?? null;
  if (!first && wo.cancelReason) return wo.cancelReason;
  if (wo.type === 'PREVENTIVE') return first ? `Preventiva avulsa: ${first}` : 'Preventiva';
  return first;
}
