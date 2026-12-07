import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { SchedulingService } from './scheduling.service';

const CAR = '22222222-2222-4222-8222-222222222222';
const WO = '44444444-4444-4444-8444-444444444444';
const PKG = '55555555-5555-4555-8555-555555555555';
const OTHER_PKG = '66666666-6666-4666-8666-666666666666';
const ACTOR = '88888888-8888-4888-8888-888888888888';
const INPUT = { vehicleId: CAR, workOrderId: WO, packageId: PKG, targetKm: 435_000 };

type Target = { id: string; code: string; status: string; type: string; scheduledMaintenanceId: string | null; estimatedCompletionAt: Date | null };
type Open = { id: string; status: string; packageId: string; package: { name: string } };

const EVENT_WO: Target = { id: WO, code: 'OS-2026-000008', status: 'IN_PROGRESS', type: 'CORRECTIVE', scheduledMaintenanceId: null, estimatedCompletionAt: null };

/** Prisma de mentira: a OS escolhida pela tela, as paradas em aberto do carro e o pacote com duas tarefas. */
function build({ target = EVENT_WO as Target | null, open = [] as Open[], tasksOnWo = 1 } = {}) {
  const models = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    workOrder: {
      findFirst: jest.fn().mockResolvedValue(target),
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
    workOrderTask: { count: jest.fn().mockResolvedValue(tasksOnWo), create: jest.fn().mockResolvedValue({}) },
    vehicleBacklogItem: { update: jest.fn() },
  };
  const prisma = { ...models, $transaction: (fn: (tx: typeof models) => unknown) => fn(models) };
  const audit = { write: jest.fn() };
  const service = new SchedulingService(prisma as never, audit as never, {} as never, {} as never, {} as never);
  return { service, models, audit };
}

describe('SchedulingService.seize — "Encaixar preventiva" na OS que segura o carro', () => {
  it('cria a parada, põe o escopo como sub-OS seguintes da OS e liga a OS à parada', async () => {
    const { service, models, audit } = build();
    await expect(service.seize(INPUT, ACTOR)).resolves.toEqual({
      scheduleId: 'sch-new',
      workOrderId: WO,
      workOrderCode: 'OS-2026-000008',
      packageName: 'Revisão A — 15.000 km',
      tasks: 2,
    });
    // Usa a OS que a tela mostrou, não outra escolhida no servidor.
    expect(models.workOrder.findFirst.mock.calls[0][0].where).toMatchObject({ id: WO, vehicleId: CAR, signalledAt: null });
    // A OS já tinha a S01: a preventiva continua a numeração.
    expect(models.workOrderTask.create.mock.calls.map((c) => c[0].data.code)).toEqual(['S02', 'S03']);
    expect(models.kitSeparation.create).toHaveBeenCalledWith({ data: { scheduledMaintenanceId: 'sch-new', kitId: 'kit-1' } });
    const linked = models.workOrder.update.mock.calls[0][0];
    expect(linked.where).toEqual({ id: WO });
    expect(linked.data.scheduledMaintenanceId).toBe('sch-new');
    expect(models.scheduledMaintenance.update).toHaveBeenCalledWith({ where: { id: 'sch-new' }, data: { status: 'IN_EXECUTION' } });
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: 'schedule.seize', entityId: 'sch-new' }));
  });

  it('a previsão da OS ganha o tempo das tarefas (60 min quando a tarefa não tem estimativa)', async () => {
    const later = new Date(Date.now() + 10 * 3_600_000);
    const { service, models } = build({ target: { ...EVENT_WO, estimatedCompletionAt: later } });
    await service.seize(INPUT, ACTOR);
    const eta: Date = models.workOrder.update.mock.calls[0][0].data.estimatedCompletionAt;
    expect(eta.getTime() - later.getTime()).toBe((90 + 60) * 60_000);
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
