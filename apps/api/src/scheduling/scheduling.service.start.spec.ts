import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { SchedulingService } from './scheduling.service';
import { HOLDING_FIRST } from '../common/manual-work-order';

const CAR = '22222222-2222-4222-8222-222222222222';
const SCHEDULE_ID = '33333333-3333-4333-8333-333333333333';
const ACTOR = '88888888-8888-4888-8888-888888888888';

type Row = { code: string; status: string; signalledAt: Date | null; eventId: string | null };
type Where = { vehicleId?: string; code?: unknown; status?: { notIn?: string[] }; signalledAt?: null };

/** Prisma de mentira: a busca de OS aplica o filtro de status e o de "para o carro" (signalledAt vazio). */
function build(existing: Row[]) {
  const models = {
    scheduledMaintenance: {
      findUnique: jest.fn().mockResolvedValue({ id: SCHEDULE_ID, vehicleId: CAR, status: 'CONFIRMED', vehicle: { code: '1234' } }),
      update: jest.fn().mockResolvedValue({}),
    },
    scheduleScopeItem: { findMany: jest.fn().mockResolvedValue([]) },
    specialty: { findFirst: jest.fn().mockResolvedValue({ id: 'sp-1' }) },
    workOrder: {
      findFirst: jest.fn().mockImplementation(({ where }: { where: Where }) =>
        Promise.resolve(
          // A busca do último código (sequence.ts) não acha nada: a OS nova é a primeira do ano.
          (where.code
            ? undefined
            : existing.find(
                (w) => !(where.status?.notIn ?? []).includes(w.status) && (!('signalledAt' in where) || w.signalledAt === where.signalledAt),
              )) ?? null,
        ),
      ),
      create: jest.fn().mockResolvedValue({ id: 'wo-new', code: 'OS-2026-000099' }),
      update: jest.fn().mockResolvedValue({}),
    },
    workOrderTask: { create: jest.fn() },
    vehicleBacklogItem: { update: jest.fn() },
    queueEntry: { findFirst: jest.fn().mockResolvedValue({ id: 'q-1' }) },
    vehicle: { update: jest.fn().mockResolvedValue({}) },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const prisma = { ...models, $transaction: (fn: (tx: typeof models) => unknown) => fn(models) };
  const downtime = { start: jest.fn() };
  const queue = { enqueue: jest.fn(), criticalityFor: jest.fn().mockReturnValue(1), startService: jest.fn() };
  const audit = { write: jest.fn() };
  const service = new SchedulingService(prisma as never, audit as never, downtime as never, {} as never, queue as never, {} as never);
  jest.spyOn(service, 'findOne').mockResolvedValue({ id: SCHEDULE_ID } as never);
  return { service, models, downtime };
}

describe('SchedulingService.start — OS aberta à mão não segura o carro', () => {
  it('a preventiva programada entra com a OS aberta à mão em atuação no carro', async () => {
    const { service, models, downtime } = build([
      { code: 'OS-2026-000006', status: 'IN_PROGRESS', signalledAt: new Date('2026-12-01T10:00:00Z'), eventId: null },
    ]);
    await expect(service.start(SCHEDULE_ID, ACTOR)).resolves.toEqual({ id: SCHEDULE_ID });
    // A preventiva abre a OS dela, com relógio e o carro em manutenção.
    expect(models.workOrder.create).toHaveBeenCalled();
    expect(downtime.start).toHaveBeenCalledWith(expect.anything(), 'wo-new', 'EXECUTION', expect.any(Date));
    expect(models.vehicle.update).toHaveBeenCalledWith({ where: { id: CAR }, data: { status: 'IN_MAINTENANCE' } });
  });

  it('a OS de evento em aberto ainda impede a entrada da preventiva', async () => {
    const { service, models } = build([{ code: 'OS-2026-000007', status: 'IN_PROGRESS', signalledAt: null, eventId: 'ev-1' }]);
    await expect(service.start(SCHEDULE_ID, ACTOR)).rejects.toThrow(new BadRequestException('O carro já tem a OS OS-2026-000007 em aberto'));
    expect(models.workOrder.create).not.toHaveBeenCalled();
  });

  it('a OS de outra preventiva em aberto ainda impede a entrada', async () => {
    const { service } = build([{ code: 'OS-2026-000008', status: 'WAITING_PART', signalledAt: null, eventId: null }]);
    await expect(service.start(SCHEDULE_ID, ACTOR)).rejects.toThrow('O carro já tem a OS OS-2026-000008 em aberto');
  });
});

describe('HOLDING_FIRST — quem ocupa a oficina do carro', () => {
  it('põe a OS de evento ou preventiva (signalledAt vazio) antes da aberta à mão', () => {
    expect(HOLDING_FIRST[0]).toEqual({ signalledAt: { sort: 'asc', nulls: 'first' } });
    expect(HOLDING_FIRST[1]).toEqual({ openedAt: 'desc' });
  });
});
