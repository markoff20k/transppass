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

/**
 * A OS pronta para liberar, com os portões já vencidos; cada teste diz de onde ela veio.
 * `others` são outras OS lidas pelo id (a ligada pedida, a origem); `linked`, as ligadas
 * ainda abertas da OS liberada; `done` por OS quando o teste tem mais de uma parada.
 */
function build(
  workOrder: Row = {},
  stop: { scope?: Row[]; done?: Row[]; doneByWo?: Record<string, Row[]> } = {},
  { others = {} as Record<string, Row>, linked = [] as Row[] } = {},
) {
  const main = {
    id: WO_ID,
    code: 'OS-2026-000050',
    status: WorkOrderStatus.IN_CLEANING,
    type: 'CORRECTIVE',
    vehicleId: CAR,
    eventId: null,
    originWorkOrderId: null,
    scheduledMaintenanceId: null,
    vehicle: { code: '1234' },
    ...workOrder,
  };
  const prisma = {
    workOrder: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) => Promise.resolve(where.id === WO_ID ? main : (others[where.id] ?? null))),
      findMany: jest.fn().mockResolvedValue(linked),
      update: jest.fn().mockResolvedValue({}),
    },
    vehicle: { update: jest.fn().mockResolvedValue({}) },
    failureEvent: { update: jest.fn().mockResolvedValue({}) },
    scheduledMaintenance: { update: jest.fn().mockResolvedValue({}) },
    // A parada sem kit: nada de pedido de peça do kit a fechar.
    kitSeparation: { findUnique: jest.fn().mockResolvedValue(null) },
    // O escopo da parada e os serviços concluídos da ficha: a liberação compara os dois.
    scheduleScopeItem: { findMany: jest.fn().mockResolvedValue(stop.scope ?? []), deleteMany: jest.fn().mockResolvedValue({}) },
    workOrderTask: {
      findMany: jest.fn(({ where }: { where: { workOrderId: string } }) => Promise.resolve(stop.doneByWo?.[where.workOrderId] ?? stop.done ?? [])),
    },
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
  return { svc, prisma, notifications, downtime, queue };
}

const ORIGIN = '55555555-5555-4555-8555-555555555555';
const CLEANING_WO = '66666666-6666-4666-8666-666666666666';
const PREVENTIVE_WO = '77777777-7777-4777-8777-777777777777';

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

describe('Liberação com OS ligadas (limpeza do encerramento técnico, preventiva encaixada)', () => {
  const step = (id: string, description: string) => ({ id, maintenanceTask: { description }, backlogItem: null });
  const releasedOf = (prisma: ReturnType<typeof build>['prisma'], id: string) =>
    prisma.workOrder.update.mock.calls.map((c) => c[0]).find((a) => a.where.id === id && a.data.status === WorkOrderStatus.RELEASED);

  it('a origem liberada leva junto as ligadas abertas, na mesma hora e sem relógio', async () => {
    const closedAt = new Date('2026-12-12T09:00:00.000Z');
    const { svc, prisma, downtime } = build({ eventId: 'ev1' }, {}, {
      linked: [
        { id: CLEANING_WO, techClosedAt: closedAt, scheduledMaintenanceId: null },
        { id: PREVENTIVE_WO, techClosedAt: null, scheduledMaintenanceId: null },
      ],
    });
    await svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO);
    // Só as ligadas ainda abertas desta OS.
    expect(prisma.workOrder.findMany.mock.calls[0][0].where).toEqual({
      originWorkOrderId: WO_ID,
      status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] },
    });
    const origin = releasedOf(prisma, WO_ID)!;
    const cleaning = releasedOf(prisma, CLEANING_WO)!;
    const preventive = releasedOf(prisma, PREVENTIVE_WO)!;
    expect(origin.data.downtimeMinutes).toBe(95);
    for (const l of [cleaning, preventive]) {
      expect(l.data).toMatchObject({ releasedAt: origin.data.releasedAt, releasedById: ACTOR, downtimeMinutes: 0 });
    }
    // O encerramento técnico de cada uma fica; a que não tinha ganha a hora da liberação.
    expect(cleaning.data.techClosedAt).toBe(closedAt);
    expect(preventive.data.techClosedAt).toBe(origin.data.releasedAt);
    // Um relógio só: o da origem.
    expect(downtime.stop).toHaveBeenCalledTimes(1);
    expect(downtime.stop.mock.calls[0][1]).toBe(WO_ID);
  });

  it('preventiva encaixada liberada pela metade: a parada volta em aberto só com o que falta e se solta da OS ligada', async () => {
    const { svc, prisma } = build(
      { eventId: 'ev1' },
      { scope: [step('s1', 'Trocar o óleo'), step('s2', 'Verificar freios')], doneByWo: { [PREVENTIVE_WO]: [{ description: 'Trocar o óleo' }], [WO_ID]: [] } },
      { linked: [{ id: PREVENTIVE_WO, techClosedAt: null, scheduledMaintenanceId: STOP }] },
    );
    await svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO);
    // Os passos feitos são os da OS Preventiva ligada.
    expect(prisma.workOrderTask.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ workOrderId: PREVENTIVE_WO }) }));
    expect(prisma.scheduleScopeItem.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['s1'] } } });
    expect(prisma.scheduledMaintenance.update).toHaveBeenCalledWith({ where: { id: STOP }, data: { status: ScheduleStatus.PLANNED } });
    expect(prisma.workOrder.update).toHaveBeenCalledWith({ where: { id: PREVENTIVE_WO }, data: { scheduledMaintenanceId: null } });
  });

  it('preventiva encaixada com todos os passos feitos: a parada se encerra', async () => {
    const { svc, prisma } = build(
      { eventId: 'ev1' },
      { scope: [step('s1', 'Trocar o óleo')], doneByWo: { [PREVENTIVE_WO]: [{ description: 'Trocar o óleo' }] } },
      { linked: [{ id: PREVENTIVE_WO, techClosedAt: null, scheduledMaintenanceId: STOP }] },
    );
    await svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO);
    expect(prisma.scheduledMaintenance.update).toHaveBeenCalledWith({ where: { id: STOP }, data: { status: ScheduleStatus.DONE } });
    expect(prisma.scheduleScopeItem.deleteMany).not.toHaveBeenCalled();
  });

  it('liberar pela OS de limpeza ligada libera a origem (que segura o carro)', async () => {
    const cleaning = {
      id: CLEANING_WO,
      code: 'OS-2026-000051',
      status: WorkOrderStatus.IN_CLEANING,
      type: 'CLEANING',
      vehicleId: CAR,
      eventId: null,
      originWorkOrderId: WO_ID,
      scheduledMaintenanceId: null,
      vehicle: { code: '1234' },
    };
    const { svc, prisma, downtime, queue } = build(
      { eventId: 'ev1' },
      {},
      { others: { [CLEANING_WO]: cleaning }, linked: [{ id: CLEANING_WO, techClosedAt: new Date(), scheduledMaintenanceId: null }] },
    );
    const gates = jest.spyOn(svc as unknown as { evaluateGates: (id: string) => Promise<unknown> }, 'evaluateGates');
    await svc.release(CLEANING_WO, ACTOR, UserRole.MANUTENCAO);
    expect(gates).toHaveBeenCalledWith(WO_ID);
    expect(downtime.stop.mock.calls[0][1]).toBe(WO_ID);
    expect(releasedOf(prisma, WO_ID)?.data.downtimeMinutes).toBe(95);
    expect(releasedOf(prisma, CLEANING_WO)?.data.downtimeMinutes).toBe(0);
    expect(prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: CAR }, data: { status: 'AVAILABLE' } });
    expect(prisma.failureEvent.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'ev1' } }));
    expect(queue.finish).toHaveBeenCalledWith(prisma, WO_ID);
  });

  it('a preventiva encaixada não se libera sozinha: sai junto com a OS de origem', async () => {
    const { svc, prisma, downtime } = build(
      {},
      {},
      {
        others: {
          [PREVENTIVE_WO]: { id: PREVENTIVE_WO, code: 'OS-2026-000052', status: WorkOrderStatus.TECH_CLOSED, type: 'PREVENTIVE', vehicleId: CAR, originWorkOrderId: WO_ID, vehicle: { code: '1234' } },
        },
      },
    );
    await expect(svc.release(PREVENTIVE_WO, ACTOR, UserRole.MANUTENCAO)).rejects.toThrow('A preventiva encaixada é liberada junto com a OS de origem');
    expect(prisma.workOrder.update).not.toHaveBeenCalled();
    expect(downtime.stop).not.toHaveBeenCalled();
  });
});

describe('Liberação da OS da preventiva: o kit da parada', () => {
  const KIT = '99999999-9999-4999-8999-999999999999';
  /** A OS da parada com o kit no estado pedido; a trilha e a trava do kit em memória. */
  function withKit(status: string) {
    const all = build({ scheduledMaintenanceId: STOP });
    const kit = { id: KIT, status };
    const audits: Row[] = [];
    const db = all.prisma as unknown as Record<string, unknown>;
    db.kitSeparation = {
      findUnique: jest.fn().mockImplementation(() => Promise.resolve({ ...kit })),
      updateMany: jest.fn(({ where, data }: { where: { status: string }; data: { status: string } }) => {
        if (kit.status !== where.status) return Promise.resolve({ count: 0 });
        kit.status = data.status;
        return Promise.resolve({ count: 1 });
      }),
    };
    db.auditLog = {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(({ data }: { data: Row }) => {
        audits.push(data);
        return Promise.resolve(data);
      }),
    };
    db.$queryRaw = jest.fn().mockResolvedValue([]);
    return { ...all, kit, audits };
  }

  it('kit separado e não entregue: a liberação é recusada, mesmo se o kit foi separado depois da conferência', async () => {
    const { svc, kit, prisma } = withKit('SEPARATED');
    await expect(svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO)).rejects.toThrow(
      'O kit desta preventiva está separado e ainda não foi entregue. O Almoxarifado precisa entregar o kit antes da liberação.',
    );
    expect(kit.status).toBe('SEPARATED');
    expect(prisma.scheduledMaintenance.update).not.toHaveBeenCalled();
  });

  it('kit entregue: a OS libera, a parada se encerra e o kit segue entregue', async () => {
    const { svc, kit, prisma, audits } = withKit('CONFIRMED');
    await svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO);
    expect(prisma.scheduledMaintenance.update).toHaveBeenCalledWith({ where: { id: STOP }, data: { status: ScheduleStatus.DONE } });
    expect(kit.status).toBe('CONFIRMED');
    expect(audits).toEqual([]);
  });

  it('kit nunca separado: a OS libera e o kit pendente vira cancelado, com a trilha, para sair da fila', async () => {
    const { svc, kit, prisma, audits } = withKit('PENDING');
    await svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO);
    expect(prisma.scheduledMaintenance.update).toHaveBeenCalledWith({ where: { id: STOP }, data: { status: ScheduleStatus.DONE } });
    expect(kit.status).toBe('CANCELLED');
    expect(audits).toEqual([
      { action: 'kit.cancel', entity: 'KitSeparation', entityId: KIT, after: { reason: 'OS liberada sem o kit', workOrderId: WO_ID, scheduledMaintenanceId: STOP } },
    ]);
  });

  it('preventiva liberada pela metade: a parada reabre e o kit pendente continua a separar', async () => {
    const step = (id: string, description: string) => ({ id, maintenanceTask: { description }, backlogItem: null });
    const { svc, kit, prisma } = withKit('PENDING');
    prisma.scheduleScopeItem.findMany.mockResolvedValue([step('s1', 'Trocar o óleo'), step('s2', 'Verificar freios')]);
    prisma.workOrderTask.findMany.mockResolvedValue([{ description: 'Trocar o óleo' }]);
    await svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO);
    expect(prisma.scheduledMaintenance.update).toHaveBeenCalledWith({ where: { id: STOP }, data: { status: ScheduleStatus.PLANNED } });
    expect(kit.status).toBe('PENDING');
  });
});

describe('Paradas que ficaram em execução com a OS liberada', () => {
  it('a subida da API encerra só essas', async () => {
    const prisma = { scheduledMaintenance: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) } };
    const svc = new SchedulingService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    await svc.onApplicationBootstrap();
    expect(prisma.scheduledMaintenance.updateMany).toHaveBeenCalledWith({
      where: { status: ScheduleStatus.IN_EXECUTION, workOrder: { status: WorkOrderStatus.RELEASED } },
      data: { status: ScheduleStatus.DONE },
    });
  });
});
