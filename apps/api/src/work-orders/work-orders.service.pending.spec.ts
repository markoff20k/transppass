import 'reflect-metadata';
import { WorkOrdersService } from './work-orders.service';

const CAR = '22222222-2222-4222-8222-222222222222';
const DONE_AT = new Date('2026-12-02T10:00:00.000Z');

/** OS encerrada, com o serviço aprovado e a limpeza feita: pronta para o último passo. */
function ready(id: string, signalledAt: Date | null, eventId: string | null) {
  return {
    id,
    code: `OS-${id}`,
    status: 'TECH_CLOSED',
    signalledAt,
    eventId,
    openedAt: DONE_AT,
    techClosedAt: DONE_AT,
    estimatedCompletionAt: null,
    vehicle: { id: CAR, code: '1234', plate: 'ABC1D23', vehicleClass: null, technology: 'DIESEL' },
    tasks: [{ status: 'APPROVED', reopenedCount: 0, technicianId: 'tec', materialRequests: [], inspections: [{ result: 'APPROVED' }] }],
    cleaning: { status: 'DONE', finishedAt: DONE_AT, damageReports: [] },
  };
}

function build() {
  const orders = [ready('manual', DONE_AT, null), ready('evento', null, 'ev-1')];
  const prisma = {
    workOrder: { findMany: jest.fn().mockResolvedValue(orders) },
    vehicleBacklogItem: { findMany: jest.fn().mockResolvedValue([]) },
    cleaning: {
      findMany: jest.fn().mockResolvedValue(
        orders.map((wo) => ({ status: 'DONE', startedAt: DONE_AT, finishedAt: DONE_AT, checklistItems: [], damageReports: [], workOrder: wo })),
      ),
      count: jest.fn().mockResolvedValue(2),
    },
  };
  return new WorkOrdersService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never);
}

describe('A OS aberta à mão pronta se conclui; a de evento libera o carro', () => {
  it('pendências da Manutenção', async () => {
    const { items } = await build().maintenancePending();
    const release = Object.fromEntries(items.filter((i) => i.kind === 'release').map((i) => [i.workOrderId, i]));
    expect(release.manual).toMatchObject({ isManual: true, title: 'OS pronta para concluir', detail: 'Serviços aprovados e limpeza concluída. Falta só concluir a OS.' });
    expect(release.evento).toMatchObject({ isManual: false, title: 'Pronto para liberar', detail: 'Serviços aprovados e limpeza concluída. Falta só a liberação.' });
  });

  it('tela Limpeza', async () => {
    const { items } = await build().listCleanings();
    expect(Object.fromEntries(items.map((i) => [i.workOrderId, i.isManual]))).toEqual({ manual: true, evento: false });
  });
});
