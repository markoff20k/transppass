import 'reflect-metadata';
import { MaterialsService } from './materials.service';

const SEP_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const STOP_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

type Row = Record<string, unknown>;

/** Prisma de mentira: só o que a fila e o escalonamento leem. */
function build(scene: { overdue?: Row[]; kitStopOpen?: boolean } = {}) {
  const models = {
    materialRequest: {
      findMany: jest.fn().mockImplementation(({ where }: { where: Row }) =>
        // A consulta do vínculo do kit (por id) devolve o pedido ainda aguardando.
        Promise.resolve(where.id ? [{ id: 'mr-kit', materialId: 'm1', quantity: 4, partWaiting: { id: 'pw-kit', expectedAt: new Date('2026-12-20T12:00:00Z'), reasonCode: { description: 'Compra' } } }] : []),
      ),
      count: jest.fn().mockResolvedValue(3),
    },
    user: { findMany: jest.fn().mockResolvedValue([]) },
    partWaiting: { findMany: jest.fn().mockResolvedValue(scene.overdue ?? []), update: jest.fn().mockResolvedValue({}) },
    kitSeparation: {
      findMany: jest.fn().mockResolvedValue(
        scene.kitStopOpen === false
          ? []
          : [{ id: SEP_ID, kit: { name: 'Kit Revisão A' }, scheduledMaintenance: { id: STOP_ID, status: 'PLANNED', plannedDate: new Date('2026-12-30T00:00:00Z'), vehicle: { code: '759', ccoPrefix: '81759' } } }],
      ),
    },
    auditLog: { findMany: jest.fn().mockResolvedValue([{ entityId: SEP_ID, after: { materialRequestId: 'mr-kit' } }]) },
  };
  const prisma = { ...models, $transaction: (fn: (tx: unknown) => unknown) => fn(models) };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const svc = new MaterialsService(prisma as never, {} as never, {} as never, notifications as never);
  return { svc, models, notifications };
}

const kitWaiting = {
  id: 'pw-kit',
  expectedAt: new Date('2026-12-20T12:00:00Z'),
  reasonCode: { description: 'Compra em andamento' },
  materialRequest: { id: 'mr-kit', material: { code: 'OLE-15W40', description: 'Óleo de motor 15W40' }, workOrder: null, event: null },
};

describe('Fila de pedidos — o pedido de peça do kit não aparece solto', () => {
  it('a lista deixa de fora o pedido sem OS e sem falha', async () => {
    const { svc, models } = build();
    await svc.list({ onlyPending: true });
    expect(models.materialRequest.findMany.mock.calls[0]![0].where).toEqual({
      status: { in: ['REQUESTED', 'SEPARATED', 'WAITING_PART'] },
      NOT: { workOrderId: null, eventId: null },
    });
  });

  it('entregues hoje conta só entrega de pedido com OS: a peça do kit que chegou não é entrega', async () => {
    const { svc, models } = build();
    const queue = await svc.queue(new Date('2026-12-28T13:00:00Z'));
    expect(queue.deliveredToday).toBe(3);
    expect(models.materialRequest.count.mock.calls[0]![0].where).toMatchObject({ status: 'DELIVERED', workOrderId: { not: null } });
  });
});

describe('Escalonamento de prazo vencido — peça do kit da preventiva', () => {
  it('o aviso ao PCM cita o carro e a parada do kit', async () => {
    const { svc, notifications, models } = build({ overdue: [kitWaiting] });
    await expect(svc.escalateOverdue(new Date('2026-12-28T13:00:00Z'))).resolves.toEqual({ escalated: 1 });
    expect(models.partWaiting.update).toHaveBeenCalledWith({ where: { id: 'pw-kit' }, data: { escalatedAt: new Date('2026-12-28T13:00:00Z') } });
    expect(notifications.notify.mock.calls[0]![1]).toMatchObject({
      role: 'PCM',
      title: 'Prazo de peça vencido — carro 81759',
      entity: 'PartWaiting',
      entityId: 'pw-kit',
    });
    const body = notifications.notify.mock.calls[0]![1].body as string;
    expect(body.startsWith('OLE-15W40 — Óleo de motor 15W40. Prazo era ')).toBe(true);
    expect(body.endsWith('(Compra em andamento). Kit da preventiva, parada em 30/12.')).toBe(true);
  });

  it('pedido de kit sem parada em aberto: marca como escalonado e não avisa ninguém', async () => {
    const { svc, notifications, models } = build({ overdue: [kitWaiting], kitStopOpen: false });
    await svc.escalateOverdue(new Date('2026-12-28T13:00:00Z'));
    expect(models.partWaiting.update).toHaveBeenCalled();
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('pedido de OS não consulta kits', async () => {
    const withWo = { ...kitWaiting, materialRequest: { ...kitWaiting.materialRequest, workOrder: { code: 'OS-2026-000042', vehicle: { code: '1234', ccoPrefix: null } } } };
    const { svc, notifications, models } = build({ overdue: [withWo] });
    await svc.escalateOverdue(new Date('2026-12-28T13:00:00Z'));
    expect(models.kitSeparation.findMany).not.toHaveBeenCalled();
    expect(notifications.notify.mock.calls[0]![1].title).toBe('Prazo de peça vencido — carro 1234');
  });
});
