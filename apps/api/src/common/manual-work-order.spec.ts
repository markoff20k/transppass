import { DowntimeService } from './downtime.service';
import { isManualWorkOrder } from './manual-work-order';
import { deriveVehicleStatus, reconcileVehicle, syncVehicleWithWorkOrder } from './vehicle-status';

const WO = '44444444-4444-4444-8444-444444444444';
const CAR = '22222222-2222-4222-8222-222222222222';
const SIGNALLED = new Date('2026-12-01T10:00:00.000Z');

const manual = { signalledAt: SIGNALLED, eventId: null };
const fromEvent = { signalledAt: null, eventId: 'ev1' };

/** Prisma de mentira: só a OS lida pelo id e o relógio dela. */
function build(wo: Record<string, unknown> | null, open: Record<string, unknown> | null = null) {
  const prisma = {
    workOrder: { findUnique: jest.fn().mockResolvedValue(wo) },
    vehicle: { update: jest.fn().mockResolvedValue({}), findUnique: jest.fn() },
    downtimeSegment: {
      findFirst: jest.fn().mockResolvedValue(open),
      findMany: jest.fn().mockResolvedValue([{ minutes: 30 }]),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  return { prisma, downtime: new DowntimeService(prisma as never) };
}

describe('OS aberta à mão', () => {
  it('é a que tem signalledAt e não tem evento', () => {
    expect(isManualWorkOrder(manual)).toBe(true);
    expect(isManualWorkOrder(fromEvent)).toBe(false);
    expect(isManualWorkOrder({ signalledAt: null })).toBe(false);
  });
});

describe('Relógio de indisponibilidade', () => {
  it('não abre na OS aberta à mão', async () => {
    const { prisma, downtime } = build(manual);
    await downtime.start(prisma as never, WO, 'QUEUE', new Date());
    await downtime.switchCause(prisma as never, WO, 'EXECUTION');
    expect(prisma.downtimeSegment.create).not.toHaveBeenCalled();
    expect(prisma.downtimeSegment.update).not.toHaveBeenCalled();
  });

  it('na liberação dela devolve 0 e não cria segmento', async () => {
    const { prisma, downtime } = build(manual);
    expect(await downtime.stop(prisma as never, WO)).toBe(0);
    expect(prisma.downtimeSegment.create).not.toHaveBeenCalled();
  });

  it('segue contando na OS de evento', async () => {
    const { prisma, downtime } = build(fromEvent, { id: 'seg1', cause: 'QUEUE', startedAt: new Date(Date.now() - 600_000) });
    await downtime.start(prisma as never, WO, 'QUEUE', new Date());
    await downtime.switchCause(prisma as never, WO, 'EXECUTION');
    expect(prisma.downtimeSegment.create).toHaveBeenCalledTimes(2);
    expect(prisma.downtimeSegment.create.mock.calls[1][0].data).toMatchObject({ workOrderId: WO, cause: 'EXECUTION' });
    expect(prisma.downtimeSegment.update.mock.calls[0][0].where).toEqual({ id: 'seg1' });
  });
});

describe('Status do carro', () => {
  it('a OS aberta à mão não muda o carro, em etapa nenhuma', async () => {
    for (const status of ['OPEN', 'IN_PROGRESS', 'WAITING_PART', 'TECH_CLOSED', 'IN_INSPECTION', 'IN_CLEANING', 'RELEASED']) {
      const { prisma } = build({ ...manual, status, vehicleId: CAR });
      await syncVehicleWithWorkOrder(prisma as never, WO);
      expect(prisma.vehicle.update).not.toHaveBeenCalled();
    }
  });

  it('a OS de evento espelha o status no carro', async () => {
    const { prisma } = build({ ...fromEvent, status: 'WAITING_PART', vehicleId: CAR });
    await syncVehicleWithWorkOrder(prisma as never, WO);
    expect(prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: CAR }, data: { status: 'AWAITING_PART' } });
  });

  it('o saneamento ignora a OS aberta à mão e a entrada dela na fila', () => {
    const base = { failureEvents: [], status: 'IN_LINE' as const };
    expect(
      deriveVehicleStatus({
        ...base,
        workOrders: [{ status: 'IN_PROGRESS', ...manual }],
        queueEntries: [{ status: 'WAITING', workOrder: manual }],
      }),
    ).toBe('IN_LINE');
    expect(
      deriveVehicleStatus({ ...base, status: 'IN_MAINTENANCE', workOrders: [{ status: 'IN_PROGRESS', ...manual }], queueEntries: [] }),
    ).toBe('AVAILABLE');
    expect(
      deriveVehicleStatus({ ...base, workOrders: [{ status: 'IN_PROGRESS', ...fromEvent }], queueEntries: [] }),
    ).toBe('IN_MAINTENANCE');
    expect(
      deriveVehicleStatus({ ...base, workOrders: [], queueEntries: [{ status: 'WAITING', workOrder: fromEvent }] }),
    ).toBe('AWAITING_MAINTENANCE');
  });

  it('a leitura do saneamento já deixa de fora a OS aberta à mão', async () => {
    const { prisma } = build(null);
    prisma.vehicle.findUnique.mockResolvedValue({ status: 'IN_LINE', workOrders: [], failureEvents: [], queueEntries: [] });
    await reconcileVehicle(prisma as never, CAR);
    const select = prisma.vehicle.findUnique.mock.calls[0][0].select;
    expect(select.workOrders.where).toMatchObject({ signalledAt: null });
    expect(select.queueEntries.where.OR).toEqual([{ workOrderId: null }, { workOrder: { is: { signalledAt: null } } }]);
    expect(prisma.vehicle.update).not.toHaveBeenCalled();
  });
});
