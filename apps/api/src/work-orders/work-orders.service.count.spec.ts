import 'reflect-metadata';
import { workOrderQuerySchema } from '@app/shared';
import { WorkOrdersService } from './work-orders.service';
import { DashboardService } from '../dashboard/dashboard.service';

const NOW = new Date(2026, 11, 24, 10, 0, 0);

function build() {
  const prisma = {
    workOrder: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(6) },
    kmProjection: { count: jest.fn().mockResolvedValue(0) },
    failureEvent: { count: jest.fn().mockResolvedValue(0) },
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const svc = new WorkOrdersService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  const dashboard = new DashboardService(prisma as never, {} as never, {} as never, {} as never, {} as never);
  return { prisma, svc, dashboard };
}

describe('Contador de OS do menu', () => {
  it('conta como o Dashboard: sem a OS ligada, sem a de limpeza e sem a que aguarda atuação', async () => {
    const { svc, prisma } = build();
    await expect(svc.openCount(NOW)).resolves.toEqual({ open: 6, overdue: 6 });
    const [open, overdue] = prisma.workOrder.count.mock.calls.map((c) => c[0].where);
    expect(open).toEqual({
      status: { notIn: ['RELEASED', 'CANCELLED', 'AWAITING_ENTRY'] },
      type: { not: 'CLEANING' },
      originWorkOrderId: null,
    });
    expect(overdue).toEqual({ ...open, estimatedCompletionAt: { lt: NOW } });
  });

  it('usa o mesmo filtro das "OS abertas" e das atrasadas do Dashboard', async () => {
    const { svc, dashboard, prisma } = build();
    await svc.openCount(NOW);
    const menu = prisma.workOrder.count.mock.calls.map((c) => c[0].where);
    prisma.workOrder.count.mockClear();
    await (dashboard as unknown as { workOrders(now: Date, from: Date): Promise<unknown> }).workOrders(NOW, new Date(2026, 11, 1));
    expect(prisma.workOrder.count.mock.calls.map((c) => c[0].where)).toEqual(menu);
  });

  it('a lista de OS abertas continua trazendo a OS ligada e a de limpeza', async () => {
    const { svc, prisma } = build();
    await svc.list(workOrderQuerySchema.parse({ onlyOpen: 'true' }));
    const where = prisma.workOrder.findMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ notIn: ['RELEASED', 'CANCELLED', 'AWAITING_ENTRY'] });
    expect(where).not.toHaveProperty('originWorkOrderId');
    expect(where).not.toHaveProperty('type');
  });
});

describe('Alerta de km sem leitura recente', () => {
  it('conta só a frota em operação: guincho e carro de treinamento ficam fora', async () => {
    const { dashboard, prisma } = build();
    await (dashboard as unknown as { alerts(): Promise<unknown> }).alerts();
    expect(prisma.kmProjection.count).toHaveBeenCalledWith({
      where: { isDegraded: true, vehicle: { isActive: true, application: 'FROTA' } },
    });
  });
});
