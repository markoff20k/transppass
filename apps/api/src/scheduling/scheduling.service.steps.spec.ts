import 'reflect-metadata';
import { SchedulingService } from './scheduling.service';

const PKG = '55555555-5555-4555-8555-555555555555';
const OTHER_PKG = '66666666-6666-4666-8666-666666666666';
const SCH = '33333333-3333-4333-8333-333333333333';

/** Prisma de mentira: as tarefas do pacote e o escopo da parada programada. */
function build(schedulePackage: string | null = null) {
  const models = {
    maintenanceTask: {
      findMany: jest.fn().mockResolvedValue([
        { description: 'Trocar o óleo do motor', estimatedMinutes: 45, specialty: { name: 'Mecânica' } },
        { description: 'Conferir a iluminação', estimatedMinutes: null, specialty: null },
      ]),
    },
    scheduledMaintenance: { findUnique: jest.fn().mockResolvedValue(schedulePackage ? { packageId: schedulePackage } : null) },
    scheduleScopeItem: {
      findMany: jest.fn().mockResolvedValue([
        { maintenanceTask: { description: 'Trocar o óleo do motor', estimatedMinutes: 45, specialty: { name: 'Mecânica' } }, backlogItem: null },
        { maintenanceTask: null, backlogItem: { description: 'Banco solto' } },
      ]),
    },
  };
  const service = new SchedulingService(models as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  return { service, models };
}

describe('SchedulingService.steps — os passos da preventiva com a duração', () => {
  it('lista as tarefas do pacote; sem estimativa no plano, o passo conta 60 min', async () => {
    const { service } = build();
    await expect(service.steps({ packageId: PKG })).resolves.toEqual([
      { description: 'Trocar o óleo do motor', specialtyName: 'Mecânica', minutes: 45, estimated: true },
      { description: 'Conferir a iluminação', specialtyName: null, minutes: 60, estimated: false },
    ]);
  });

  it('com a parada programada do mesmo pacote, vale o escopo dela (com o backlog)', async () => {
    const { service, models } = build(PKG);
    const steps = await service.steps({ packageId: PKG, scheduleId: SCH });
    expect(steps.map((s) => s.description)).toEqual(['Trocar o óleo do motor', 'Banco solto']);
    expect(steps[1]).toMatchObject({ minutes: 60, estimated: false });
    expect(models.maintenanceTask.findMany).not.toHaveBeenCalled();
  });

  it('parada de outro pacote não conta: volta às tarefas do pacote pedido', async () => {
    const { service, models } = build(OTHER_PKG);
    await service.steps({ packageId: PKG, scheduleId: SCH });
    expect(models.scheduleScopeItem.findMany).not.toHaveBeenCalled();
    expect(models.maintenanceTask.findMany).toHaveBeenCalled();
  });
});
