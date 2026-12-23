import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { SchedulingService } from './scheduling.service';

const CAR = '22222222-2222-4222-8222-222222222222';
const WO = '44444444-4444-4444-8444-444444444444';
const PKG = '55555555-5555-4555-8555-555555555555';
const OTHER_PKG = '66666666-6666-4666-8666-666666666666';
const ACTOR = '88888888-8888-4888-8888-888888888888';
const INPUT = { vehicleId: CAR, workOrderId: WO, packageId: PKG, targetKm: 435_000 };

type Target = {
  id: string;
  code: string;
  status: string;
  type: string;
  scheduledMaintenanceId: string | null;
  estimatedCompletionAt: Date | null;
  linked: { code: string }[];
};
type Open = { id: string; status: string; packageId: string; package: { name: string } };

const EVENT_WO: Target = { id: WO, code: 'OS-2026-000008', status: 'IN_PROGRESS', type: 'CORRECTIVE', scheduledMaintenanceId: null, estimatedCompletionAt: null, linked: [] };
const YEAR = new Date().getFullYear();
/** Código da OS Preventiva ligada: a seguinte à última OS do ano. */
const NEW_CODE = `OS-${YEAR}-000042`;

/** Prisma de mentira: a OS escolhida pela tela, as paradas em aberto do carro e o pacote com duas tarefas. */
function build({ target = EVENT_WO as Target | null, open = [] as Open[] } = {}) {
  const models = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    workOrder: {
      // A busca pelo código é a da numeração sequencial; a outra, a da OS escolhida pela tela.
      findFirst: jest.fn((args: { where: { code?: unknown } }) =>
        Promise.resolve(args.where.code ? { code: `OS-${YEAR}-000041` } : target),
      ),
      create: jest.fn((args: { data: Record<string, unknown> }) => Promise.resolve({ id: 'wo-prev', ...args.data })),
      update: jest.fn().mockResolvedValue({}),
    },
    scheduledMaintenance: {
      findMany: jest.fn().mockResolvedValue(open),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'sch-new', packageId: PKG }),
      update: jest.fn().mockResolvedValue({}),
    },
    vehicle: { findUnique: jest.fn().mockResolvedValue({ id: CAR, technology: 'DIESEL', currentKm: 438_200 }) },
    maintenancePackage: {
      findUnique: jest.fn().mockResolvedValue({
        name: 'Revisão A — 15.000 km',
        plan: { technology: 'DIESEL' },
        tasks: [{ id: 't-1' }, { id: 't-2' }],
        kits: [{ id: 'kit-1' }],
      }),
    },
    kmProjection: { findUnique: jest.fn().mockResolvedValue(null) },
    scheduleScopeItem: {
      createMany: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([
        { maintenanceTask: { specialtyId: 'sp-mec', description: 'Trocar o óleo', estimatedMinutes: 90 }, backlogItem: null },
        { maintenanceTask: { specialtyId: 'sp-mec', description: 'Trocar o filtro de combustível', estimatedMinutes: null }, backlogItem: null },
      ]),
    },
    kitSeparation: { create: jest.fn().mockResolvedValue({}) },
    specialty: { findFirst: jest.fn().mockResolvedValue({ id: 'sp-default' }) },
    workOrderTask: { count: jest.fn().mockResolvedValue(1), create: jest.fn().mockResolvedValue({}) },
    vehicleBacklogItem: { update: jest.fn() },
  };
  const prisma = { ...models, $transaction: (fn: (tx: typeof models) => unknown) => fn(models) };
  const audit = { write: jest.fn() };
  const service = new SchedulingService(prisma as never, audit as never, {} as never, {} as never, {} as never, {} as never);
  return { service, models, audit };
}

describe('SchedulingService.seize — "Encaixar preventiva" na OS que segura o carro', () => {
  it('cria a parada e uma OS Preventiva ligada à OS que segura o carro, com o escopo como S01 em diante', async () => {
    const { service, models, audit } = build();
    await expect(service.seize(INPUT, ACTOR)).resolves.toEqual({
      scheduleId: 'sch-new',
      workOrderId: 'wo-prev',
      workOrderCode: NEW_CODE,
      originWorkOrderId: WO,
      originWorkOrderCode: 'OS-2026-000008',
      packageName: 'Revisão A — 15.000 km',
      tasks: 2,
    });
    // Usa a OS que a tela mostrou, não outra escolhida no servidor; e só uma OS de origem segura o carro.
    expect((models.workOrder.findFirst.mock.calls[0]![0] as { where: unknown }).where).toMatchObject({ id: WO, vehicleId: CAR, signalledAt: null, originWorkOrderId: null });
    // A OS Preventiva nasce aberta, ligada à origem e à parada, sem relógio próprio.
    expect(models.workOrder.create).toHaveBeenCalledTimes(1);
    expect((models.workOrder.create.mock.calls[0]![0] as { data: Record<string, unknown> }).data).toMatchObject({
      code: NEW_CODE,
      vehicleId: CAR,
      type: 'PREVENTIVE',
      status: 'OPEN',
      originWorkOrderId: WO,
      scheduledMaintenanceId: 'sch-new',
      createdById: ACTOR,
    });
    // O escopo é da OS nova e começa no S01, não continua a numeração da origem.
    expect(models.workOrderTask.create.mock.calls.map((c) => [c[0].data.workOrderId, c[0].data.code])).toEqual([
      ['wo-prev', 'S01'],
      ['wo-prev', 'S02'],
    ]);
    expect(models.workOrderTask.count).not.toHaveBeenCalled();
    expect(models.kitSeparation.create).toHaveBeenCalledWith({ data: { scheduledMaintenanceId: 'sch-new', kitId: 'kit-1' } });
    // A origem só ganha a previsão nova: a parada fica na OS Preventiva.
    expect(models.workOrder.update).toHaveBeenCalledTimes(1);
    const origin = models.workOrder.update.mock.calls[0][0];
    expect(origin.where).toEqual({ id: WO });
    expect(origin.data).not.toHaveProperty('scheduledMaintenanceId');
    expect(models.scheduledMaintenance.update).toHaveBeenCalledWith({ where: { id: 'sch-new' }, data: { status: 'IN_EXECUTION' } });
    expect(audit.write).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'schedule.seize', entityId: 'sch-new', after: expect.objectContaining({ workOrderId: 'wo-prev', originWorkOrderId: WO }) }),
    );
  });

  it('a previsão da origem e da OS Preventiva ganha o tempo das tarefas (60 min quando a tarefa não tem estimativa)', async () => {
    const later = new Date(Date.now() + 10 * 3_600_000);
    const { service, models } = build({ target: { ...EVENT_WO, estimatedCompletionAt: later } });
    await service.seize(INPUT, ACTOR);
    const eta = (models.workOrder.update.mock.calls[0]![0] as { data: { estimatedCompletionAt: Date } }).data.estimatedCompletionAt;
    expect(eta.getTime() - later.getTime()).toBe((90 + 60) * 60_000);
    expect((models.workOrder.create.mock.calls[0]![0] as { data: Record<string, unknown> }).data.estimatedCompletionAt).toEqual(eta);
  });

  it('previsão já vencida: o tempo da preventiva conta a partir de agora', async () => {
    const { service, models } = build({ target: { ...EVENT_WO, estimatedCompletionAt: new Date(Date.now() - 5 * 3_600_000) } });
    const before = Date.now();
    await service.seize(INPUT, ACTOR);
    const eta = (models.workOrder.update.mock.calls[0]![0] as { data: { estimatedCompletionAt: Date } }).data.estimatedCompletionAt;
    expect(eta.getTime()).toBeGreaterThanOrEqual(before + 150 * 60_000);
    expect(eta.getTime()).toBeLessThan(Date.now() + 150 * 60_000 + 1000);
  });

  it('recusa quando a OS já tem uma preventiva encaixada em aberto', async () => {
    const { service, models } = build({ target: { ...EVENT_WO, linked: [{ code: 'OS-2026-000030' }] } });
    await expect(service.seize(INPUT, ACTOR)).rejects.toThrow(
      new BadRequestException('A OS-2026-000008 já tem a preventiva OS-2026-000030 encaixada'),
    );
    // Só as ligadas Preventivas ainda abertas contam.
    expect((models.workOrder.findFirst.mock.calls[0]![0] as unknown as { select: { linked: { where: unknown } } }).select.linked.where).toEqual({ type: 'PREVENTIVE', status: { notIn: ['RELEASED', 'CANCELLED'] } });
    expect(models.workOrder.create).not.toHaveBeenCalled();
    expect(models.scheduledMaintenance.update).not.toHaveBeenCalled();
  });

  it('reaproveita a parada já programada do mesmo pacote, sem criar outra', async () => {
    const { service, models } = build({ open: [{ id: 'sch-old', status: 'PLANNED', packageId: PKG, package: { name: 'Revisão A' } }] });
    await expect(service.seize(INPUT, ACTOR)).resolves.toMatchObject({ scheduleId: 'sch-old' });
    expect(models.scheduledMaintenance.create).not.toHaveBeenCalled();
  });

  it('recusa quando a parada programada é de outro pacote', async () => {
    const { service, models } = build({ open: [{ id: 'sch-old', status: 'PLANNED', packageId: OTHER_PKG, package: { name: 'Revisão C' } }] });
    await expect(service.seize(INPUT, ACTOR)).rejects.toThrow(
      new BadRequestException('O carro já tem a parada Revisão C programada: reprograme ou conclua essa parada antes'),
    );
    expect(models.workOrderTask.create).not.toHaveBeenCalled();
  });

  it('recusa quando a preventiva do carro já está em execução', async () => {
    const { service } = build({ open: [{ id: 'sch-run', status: 'IN_EXECUTION', packageId: PKG, package: { name: 'Revisão A' } }] });
    await expect(service.seize(INPUT, ACTOR)).rejects.toThrow('A preventiva deste carro já está em execução');
  });

  it('recusa quando a OS não segura mais o carro', async () => {
    const { service } = build({ target: null });
    await expect(service.seize(INPUT, ACTOR)).rejects.toThrow('Esta OS não segura mais o carro: atualize a lista');
  });

  it('recusa OS que já traz uma preventiva', async () => {
    const { service } = build({ target: { ...EVENT_WO, scheduledMaintenanceId: 'sch-x' } });
    await expect(service.seize(INPUT, ACTOR)).rejects.toThrow('A OS-2026-000008 já traz uma preventiva');
  });

  it('recusa OS já encerrada tecnicamente', async () => {
    const { service, models } = build({ target: { ...EVENT_WO, status: 'TECH_CLOSED' } });
    await expect(service.seize(INPUT, ACTOR)).rejects.toThrow('A OS-2026-000008 já foi encerrada tecnicamente e não recebe mais serviço');
    expect(models.scheduledMaintenance.update).not.toHaveBeenCalled();
  });
});
