import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { ScheduleStatus, UserRole, WorkOrderStatus } from '@prisma/client';
import { WorkOrdersService } from './work-orders.service';
import { SchedulingService } from '../scheduling/scheduling.service';

const WO_ID = '44444444-4444-4444-8444-444444444444';
const CAR = '22222222-2222-4222-8222-222222222222';
const STOP = '33333333-3333-4333-8333-333333333333';
const ACTOR = '88888888-8888-4888-8888-888888888888';

type Row = Record<string, unknown>;

/** A OS pronta para liberar, com os portões já vencidos; cada teste diz de onde ela veio. */
function build(workOrder: Row = {}, stop: { scope?: Row[]; done?: Row[] } = {}) {
  const prisma = {
    workOrder: {
      findUnique: jest.fn().mockResolvedValue({
        id: WO_ID,
        code: 'OS-2026-000050',
        status: WorkOrderStatus.IN_CLEANING,
        vehicleId: CAR,
        eventId: null,
        scheduledMaintenanceId: null,
        vehicle: { code: '1234' },
        ...workOrder,
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    vehicle: { update: jest.fn().mockResolvedValue({}) },
    failureEvent: { update: jest.fn().mockResolvedValue({}) },
    scheduledMaintenance: { update: jest.fn().mockResolvedValue({}) },
    // O escopo da parada e os serviços concluídos da ficha: a liberação compara os dois.
    scheduleScopeItem: { findMany: jest.fn().mockResolvedValue(stop.scope ?? []), deleteMany: jest.fn().mockResolvedValue({}) },
    workOrderTask: { findMany: jest.fn().mockResolvedValue(stop.done ?? []) },
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const downtime = { stop: jest.fn().mockResolvedValue(95) };
  const notifications = { notifyMany: jest.fn().mockResolvedValue(undefined) };
  const queue = { finish: jest.fn().mockResolvedValue(undefined) };
  const svc = new WorkOrdersService(prisma as never, audit as never, downtime as never, notifications as never, queue as never, {} as never);
  // Os portões (inspeção e limpeza) têm teste próprio; aqui eles já passaram.
  jest
    .spyOn(svc as unknown as { evaluateGates: () => Promise<unknown> }, 'evaluateGates')
    .mockResolvedValue({ canRelease: true, blockingReasons: [] });
  jest.spyOn(svc, 'findOne').mockResolvedValue({ id: WO_ID } as never);
  return { svc, prisma, notifications };
}

describe('Liberação da OS: a parada preventiva', () => {
  it('OS da parada programada: a liberação encerra a parada', async () => {
    const { svc, prisma } = build({ scheduledMaintenanceId: STOP });
    await svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO);
    expect(prisma.scheduledMaintenance.update).toHaveBeenCalledWith({ where: { id: STOP }, data: { status: ScheduleStatus.DONE } });
    expect(prisma.workOrder.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: WO_ID }, data: expect.objectContaining({ status: WorkOrderStatus.RELEASED, downtimeMinutes: 95 }) }),
    );
  });

  it('preventiva liberada pela metade: a parada volta a ficar em aberto só com o que falta', async () => {
    const step = (id: string, description: string) => ({ id, maintenanceTask: { description }, backlogItem: null });
    const { svc, prisma } = build(
      { scheduledMaintenanceId: STOP },
      { scope: [step('s1', 'Trocar o óleo'), step('s2', 'Verificar freios'), step('s3', 'Calibrar pneus')], done: [{ description: 'Trocar o óleo' }] },
    );
    await svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO);
    // O passo feito sai do escopo; a parada reabre e se solta da OS liberada.
    expect(prisma.scheduleScopeItem.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['s1'] } } });
    expect(prisma.scheduledMaintenance.update).toHaveBeenCalledWith({ where: { id: STOP }, data: { status: ScheduleStatus.PLANNED } });
    expect(prisma.workOrder.update).toHaveBeenCalledWith({ where: { id: WO_ID }, data: { scheduledMaintenanceId: null } });
  });

  it('preventiva com todos os passos feitos: a parada se encerra', async () => {
    const step = (id: string, description: string) => ({ id, maintenanceTask: { description }, backlogItem: null });
    const { svc, prisma } = build({ scheduledMaintenanceId: STOP }, { scope: [step('s1', 'Trocar o óleo')], done: [{ description: 'Trocar o óleo' }] });
    await svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO);
    expect(prisma.scheduledMaintenance.update).toHaveBeenCalledWith({ where: { id: STOP }, data: { status: ScheduleStatus.DONE } });
    expect(prisma.scheduleScopeItem.deleteMany).not.toHaveBeenCalled();
  });

  it('OS sem parada (corretiva ou avulsa): nenhuma parada é tocada', async () => {
    const { svc, prisma } = build();
    await svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO);
    expect(prisma.scheduledMaintenance.update).not.toHaveBeenCalled();
    expect(prisma.failureEvent.update).not.toHaveBeenCalled();
  });

  it('quem não é da Manutenção não libera, e a parada segue como estava (RN-04)', async () => {
    const { svc, prisma } = build({ scheduledMaintenanceId: STOP });
    await expect(svc.release(WO_ID, ACTOR, UserRole.PCM)).rejects.toThrow(ForbiddenException);
    expect(prisma.scheduledMaintenance.update).not.toHaveBeenCalled();
  });
});

describe('Liberação da OS aberta à mão', () => {
  it('OS de evento: o carro volta a ficar disponível e o aviso traz a indisponibilidade', async () => {
    const { svc, prisma, notifications } = build({ eventId: 'ev1', signalledAt: null });
    await svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO);
    expect(prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: CAR }, data: { status: 'AVAILABLE' } });
    expect(notifications.notifyMany.mock.calls[0][1][0]).toMatchObject({ title: 'Carro 1234 liberado' });
  });

  it('o carro não parou por ela: a conclusão não mexe no status do carro', async () => {
    const { svc, prisma, notifications } = build({ signalledAt: new Date('2026-12-01T10:00:00.000Z') });
    await svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO);
    expect(prisma.vehicle.update).not.toHaveBeenCalled();
    expect(prisma.workOrder.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: WorkOrderStatus.RELEASED }) }),
    );
    const notice = notifications.notifyMany.mock.calls[0][1][0];
    expect(notice.title).toBe('OS-2026-000050 concluída no carro 1234');
    expect(notice.body).not.toMatch(/Indisponibilidade/);
  });
});

describe('Paradas que ficaram em execução com a OS liberada', () => {
  it('a subida da API encerra só essas', async () => {
    const prisma = { scheduledMaintenance: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) } };
    const svc = new SchedulingService(prisma as never, {} as never, {} as never, {} as never, {} as never);
    await svc.onApplicationBootstrap();
    expect(prisma.scheduledMaintenance.updateMany).toHaveBeenCalledWith({
      where: { status: ScheduleStatus.IN_EXECUTION, workOrder: { status: WorkOrderStatus.RELEASED } },
      data: { status: ScheduleStatus.DONE },
    });
  });
});
