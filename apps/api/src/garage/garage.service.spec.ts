import 'reflect-metadata';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { QueueStatus, TaskStatus, UserRole, WorkOrderStatus } from '@prisma/client';
import { GARAGE_CONFIRM_PURPOSE, type WorkOrderDetail } from '@app/shared';
import { LeaderConfirmService } from '../auth/leader-confirm.service';
import { clearFoundDefectsCache } from '../catalog/found-defects';
import { GarageService, blockersOf, correctiveOf, foundLabel, leftoverOf, mechanicRow, commonCauses, countersOf, saoPauloDayStart, toRow } from './garage.service';

const SECRET = 'segredo-de-teste';
const WO = '44444444-4444-4444-8444-444444444444';
const CAR = '22222222-2222-4222-8222-222222222222';
const LEADER = '11111111-1111-4111-8111-111111111111';
const SESSION = '99999999-9999-4999-8999-999999999999';
const TECH = '55555555-5555-4555-8555-555555555555';
const TECH2 = '66666666-6666-4666-8666-666666666666';
const T1 = '66666666-6666-4666-8666-666666666661';
const T2 = '66666666-6666-4666-8666-666666666662';
const MATERIAL = '77777777-7777-4777-8777-777777777777';
const REQUEST = '88888888-8888-4888-8888-888888888888';
const REASON = '33333333-3333-4333-8333-333333333333';

type Row = Record<string, unknown>;
const jwt = new JwtService({});
const sign = (payload: Row, expiresIn = 120) => jwt.signAsync(payload, { secret: SECRET, expiresIn });
/** O token que POST /auth/confirm devolve para o Líder, pedido pela sessão do aparelho. */
const tokenOf = (over: Row = {}) => sign({ sub: LEADER, role: UserRole.MANUTENCAO, purpose: GARAGE_CONFIRM_PURPOSE, by: SESSION, ...over });

const task = (over: Row = {}) => ({ id: T1, code: 'S01', status: TaskStatus.PENDING, technicianId: null, ...over });

/** A OS como o detalhe (findOne) a devolve, no ponto em que o Líder clica em L. */
function detail(over: Row = {}, tasks: Row[] = [{}]): WorkOrderDetail {
  return {
    id: WO,
    code: 'OS-2026-000050',
    type: 'CORRECTIVE',
    status: WorkOrderStatus.IN_PROGRESS,
    vehicleCode: '759',
    techClosedAt: null,
    releasedAt: null,
    cleaning: null,
    gates: { allTasksSettled: false, allInspectionsApproved: false, cleaningDone: false, canTechClose: false, canRelease: false, blockingReasons: [] },
    tasks: tasks.map((t, i) => ({
      id: i === 0 ? T1 : T2,
      code: `S0${i + 1}`,
      description: 'Trocar o motor de partida',
      status: TaskStatus.IN_PROGRESS,
      reopenedCount: 0,
      openMaterialRequests: 0,
      materials: [],
      checklist: [],
      ...t,
    })),
    ...over,
  } as unknown as WorkOrderDetail;
}

function build(opts: { workOrder?: Row; leader?: Row | null; details?: WorkOrderDetail[] } = {}) {
  const workOrder = {
    id: WO,
    status: WorkOrderStatus.OPEN,
    type: 'CORRECTIVE',
    vehicleId: CAR,
    eventId: 'ev1',
    signalledAt: null,
    techClosedAt: null,
    estimatedCompletionAt: null,
    openedAt: new Date('2026-12-10T08:00:00.000Z'),
    event: { subsystemCode: '032-001', failureModeCode: 'SP', ccoDefect: 'SEM PARTIDA' },
    tasks: [task()],
    materialRequests: [],
    ...opts.workOrder,
  };
  const leader = opts.leader === null ? null : { id: LEADER, name: 'Carlos Lima', role: UserRole.MANUTENCAO, isActive: true, ...opts.leader };
  const prisma = {
    user: { findUnique: jest.fn().mockResolvedValue(leader), findMany: jest.fn().mockResolvedValue([]) },
    workOrder: {
      findUnique: jest.fn().mockResolvedValue(workOrder),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ status: WorkOrderStatus.OPEN }),
    },
    workOrderTask: { findMany: jest.fn().mockResolvedValue([]) },
    vehicle: { update: jest.fn().mockResolvedValue({}), count: jest.fn().mockResolvedValue(200) },
    technician: {
      findUnique: jest.fn().mockResolvedValue({ name: 'David Souza', isActive: true }),
      // Mecânicos ativos pedidos: o David (TECH) e o Bruno (TECH2); a ordem é a do pedido.
      findMany: jest.fn().mockImplementation((args?: { where?: { id?: { in?: string[] }; isActive?: boolean } }) =>
        Promise.resolve(
          (args?.where?.id?.in ?? [])
            .map((id) => (id === TECH ? { id, name: 'David Souza', userId: null, isActive: true } : id === TECH2 ? { id, name: 'Bruno Lima', userId: null, isActive: true } : null))
            .filter(Boolean),
        ),
      ),
    },
    maintenanceRecord: { findMany: jest.fn().mockResolvedValue([]) },
    transppassCode: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
    queueEntry: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
    },
    materialRequest: { findMany: jest.fn().mockResolvedValue([]), groupBy: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
    kitSeparation: { findMany: jest.fn().mockResolvedValue([]) },
    material: { findMany: jest.fn().mockResolvedValue([]) },
    reasonCode: {
      findMany: jest.fn().mockResolvedValue([{ id: REASON, code: 'SEMEST', description: 'Sem estoque' }]),
      findUnique: jest.fn().mockResolvedValue({ id: REASON, list: 'INSPECTION_REJECTION' }),
    },
    failureEvent: { groupBy: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));

  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const downtime = { pause: jest.fn().mockResolvedValue(undefined), switchCause: jest.fn().mockResolvedValue(undefined), causeForStatus: jest.fn().mockReturnValue('QUEUE') };
  const queue = { finish: jest.fn().mockResolvedValue(undefined), enqueue: jest.fn().mockResolvedValue({}), criticalityFor: jest.fn().mockReturnValue(30) };
  const materials = {
    request: jest.fn().mockResolvedValue({ id: REQUEST, blocksTask: false }),
    waitForPart: jest.fn().mockResolvedValue({}),
  };
  const details = [...(opts.details ?? [detail()])];
  const workOrders = {
    findOne: jest.fn().mockImplementation(() => Promise.resolve(details.length > 1 ? details.shift() : details[0])),
    addEventTask: jest.fn().mockResolvedValue({}),
    updateTask: jest.fn().mockResolvedValue({}),
    startTask: jest.fn().mockResolvedValue({}),
    enter: jest.fn().mockResolvedValue({}),
    finishTask: jest.fn().mockResolvedValue({}),
    techClose: jest.fn().mockResolvedValue({}),
    inspect: jest.fn().mockResolvedValue({}),
    release: jest.fn().mockResolvedValue({}),
  };
  const config = { getOrThrow: () => SECRET };
  const confirm = new LeaderConfirmService(prisma as never, jwt, config as never, audit as never);
  const svc = new GarageService(prisma as never, audit as never, downtime as never, confirm, queue as never, materials as never, workOrders as never);
  return { svc, prisma, audit, downtime, queue, materials, workOrders };
}

const actions = (b: ReturnType<typeof build>) => [
  ...Object.values(b.workOrders).filter((f) => f !== b.workOrders.findOne),
  ...Object.values(b.materials),
  b.prisma.workOrder.update,
];

describe('Garagem: a confirmação do Líder vale para toda ação', () => {
  const start = (b: ReturnType<typeof build>, confirmToken: string, session = SESSION) =>
    b.svc.startService(WO, { technicianId: TECH, confirmToken }, session);

  it('token que não é um JWT nosso: recusa sem tocar em nada', async () => {
    const b = build();
    await expect(start(b, 'qualquer-coisa')).rejects.toThrow(UnauthorizedException);
    await expect(start(b, await jwt.signAsync({ sub: LEADER, purpose: GARAGE_CONFIRM_PURPOSE, by: SESSION }, { secret: 'outro-segredo', expiresIn: 120 }))).rejects.toThrow(
      UnauthorizedException,
    );
    for (const fn of actions(b)) expect(fn).not.toHaveBeenCalled();
  });

  it('token expirado: pede o PIN de novo', async () => {
    const b = build();
    await expect(start(b, await sign({ sub: LEADER, role: UserRole.MANUTENCAO, purpose: GARAGE_CONFIRM_PURPOSE, by: SESSION }, -5))).rejects.toThrow(
      'A confirmação expirou. Digite o PIN do Líder de novo.',
    );
    for (const fn of actions(b)) expect(fn).not.toHaveBeenCalled();
  });

  it('token de acesso (sem a finalidade da Garagem) não confirma ação', async () => {
    const b = build();
    await expect(start(b, await sign({ sub: LEADER, email: 'lider@transppass.local', role: UserRole.ADMIN }))).rejects.toThrow(UnauthorizedException);
    await expect(start(b, await tokenOf({ purpose: 'outra-coisa' }))).rejects.toThrow(UnauthorizedException);
    for (const fn of actions(b)) expect(fn).not.toHaveBeenCalled();
  });

  it('token pedido por outra sessão não vale neste aparelho', async () => {
    const b = build();
    await expect(start(b, await tokenOf(), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).rejects.toThrow(UnauthorizedException);
  });

  it('Líder desativado ou que deixou a Manutenção depois de confirmar: recusa', async () => {
    await expect(start(build({ leader: { isActive: false } }), await tokenOf())).rejects.toThrow(UnauthorizedException);
    await expect(start(build({ leader: { role: UserRole.PCM } }), await tokenOf())).rejects.toThrow(UnauthorizedException);
    await expect(start(build({ leader: null }), await tokenOf())).rejects.toThrow(UnauthorizedException);
  });

  it('as outras ações passam pela mesma validação', async () => {
    const b = build();
    await expect(b.svc.operation(WO, { on: true, confirmToken: 'x' }, SESSION)).rejects.toThrow(UnauthorizedException);
    await expect(b.svc.part(WO, { materialId: MATERIAL, quantity: 1, stopCar: false, confirmToken: 'x' }, SESSION)).rejects.toThrow(UnauthorizedException);
    await expect(b.svc.release(WO, { causes: [], correctiveDone: [], confirmToken: 'x' }, SESSION)).rejects.toThrow(UnauthorizedException);
    for (const fn of actions(b)) expect(fn).not.toHaveBeenCalled();
  });
});

describe('Garagem: iniciar serviço', () => {
  it('com taskIds inicia só o serviço pedido, mesmo com outro em andamento', async () => {
    const b = build({ workOrder: { tasks: [task({ status: TaskStatus.IN_PROGRESS }), task({ id: T2, code: 'S02' }), task({ id: 'x', code: 'S03' })] } });
    const out = await b.svc.startService(WO, { technicianId: TECH, taskIds: [T2], confirmToken: await tokenOf() }, SESSION);

    expect(b.workOrders.startTask.mock.calls).toEqual([[T2, LEADER]]);
    expect(out).toEqual({ workOrderId: WO, message: 'Serviço iniciado com David.' });
  });

  it('com taskIds de serviço que já não está pendente, recusa', async () => {
    const b = build({ workOrder: { tasks: [task({ status: TaskStatus.IN_PROGRESS }), task({ id: T2, code: 'S02' })] } });
    await expect(b.svc.startService(WO, { technicianId: TECH, taskIds: [T1], confirmToken: await tokenOf() }, SESSION)).rejects.toThrow('não está mais pendente');
    expect(b.workOrders.startTask).not.toHaveBeenCalled();
  });

  it('designa o mecânico aos serviços pendentes e inicia cada um, em nome do Líder', async () => {
    const b = build({ workOrder: { tasks: [task(), task({ id: T2, code: 'S02' }), task({ id: 'x', code: 'S03', status: TaskStatus.DONE })] } });
    const out = await b.svc.startService(WO, { technicianId: TECH, confirmToken: await tokenOf() }, SESSION);

    expect(b.workOrders.updateTask.mock.calls).toEqual([
      [T1, { technicianIds: [TECH] }, LEADER],
      [T2, { technicianIds: [TECH] }, LEADER],
    ]);
    expect(b.workOrders.startTask.mock.calls).toEqual([
      [T1, LEADER],
      [T2, LEADER],
    ]);
    expect(out).toEqual({ workOrderId: WO, message: '2 serviços iniciados com David.' });
    expect(b.audit.write).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: LEADER, action: 'garage.startService', after: expect.objectContaining({ sessionUserId: SESSION, tasks: ['S01', 'S02'] }) }),
    );
  });

  it('mecânico já designado não é regravado', async () => {
    const b = build({ workOrder: { tasks: [task({ technicianId: TECH })] } });
    await b.svc.startService(WO, { technicianId: TECH, confirmToken: await tokenOf() }, SESSION);
    expect(b.workOrders.updateTask).not.toHaveBeenCalled();
    expect(b.workOrders.startTask).toHaveBeenCalledWith(T1, LEADER);
  });

  it('ficha de evento sem serviço: o serviço da falha nasce aqui', async () => {
    const b = build({ workOrder: { tasks: [] } });
    b.prisma.workOrder.findUnique
      .mockResolvedValueOnce({ id: WO, status: WorkOrderStatus.OPEN, eventId: 'ev1', techClosedAt: null, tasks: [] })
      .mockResolvedValueOnce({ id: WO, status: WorkOrderStatus.OPEN, eventId: 'ev1', techClosedAt: null, tasks: [task()] });
    await b.svc.startService(WO, { technicianId: TECH, confirmToken: await tokenOf() }, SESSION);
    expect(b.workOrders.addEventTask).toHaveBeenCalledWith(WO, LEADER);
    expect(b.workOrders.startTask).toHaveBeenCalledWith(T1, LEADER);
  });

  it('vários mecânicos no mesmo serviço: todos ficam no serviço, no mesmo nível', async () => {
    const b = build({ workOrder: { tasks: [task()] } });
    const out = await b.svc.startService(WO, { technicianIds: [TECH, TECH2], confirmToken: await tokenOf() }, SESSION);
    expect(b.workOrders.updateTask.mock.calls).toEqual([[T1, { technicianIds: [TECH, TECH2] }, LEADER]]);
    expect(b.workOrders.startTask).toHaveBeenCalledWith(T1, LEADER);
    expect(out.message).toBe('Serviço iniciado com David e Bruno.');
  });

  it('carro na rua: recusa e manda desmarcar a caixinha O', async () => {
    const b = build({ workOrder: { status: WorkOrderStatus.AWAITING_ENTRY } });
    await expect(b.svc.startService(WO, { technicianId: TECH, confirmToken: await tokenOf() }, SESSION)).rejects.toThrow(
      'O carro está na rua. Desmarque a caixinha O quando ele voltar.',
    );
    expect(b.workOrders.startTask).not.toHaveBeenCalled();
  });

  it('recusas: técnico inativo, serviço parado por peça, serviço já andando, ficha liberada', async () => {
    const token = await tokenOf();
    const inactive = build();
    inactive.prisma.technician.findMany.mockResolvedValue([]);
    await expect(inactive.svc.startService(WO, { technicianId: TECH, confirmToken: token }, SESSION)).rejects.toThrow('Mecânico inválido ou inativo');

    const blocked = build({ workOrder: { tasks: [task({ status: TaskStatus.BLOCKED_BY_MATERIAL })] } });
    await expect(blocked.svc.startService(WO, { technicianId: TECH, confirmToken: token }, SESSION)).rejects.toThrow(/esperando peça/);

    const running = build({ workOrder: { tasks: [task({ status: TaskStatus.IN_PROGRESS })] } });
    await expect(running.svc.startService(WO, { technicianId: TECH, confirmToken: token }, SESSION)).rejects.toThrow('O serviço desta ficha já está em andamento.');

    const released = build({ workOrder: { status: WorkOrderStatus.RELEASED } });
    await expect(released.svc.startService(WO, { technicianId: TECH, confirmToken: token }, SESSION)).rejects.toThrow('Esta OS já foi liberada');
  });
});

describe('Garagem: caixinha O (carro na rua com a ficha aberta)', () => {
  it('marcar: a ficha volta a aguardar atuação, sai da fila, o relógio para e o carro fica disponível', async () => {
    const b = build();
    const out = await b.svc.operation(WO, { on: true, confirmToken: await tokenOf() }, SESSION);

    expect(b.prisma.workOrder.update).toHaveBeenCalledWith({ where: { id: WO }, data: { status: WorkOrderStatus.AWAITING_ENTRY, estimatedCompletionAt: null } });
    expect(b.queue.finish).toHaveBeenCalledWith(b.prisma, WO);
    expect(b.prisma.queueEntry.updateMany).toHaveBeenCalledWith({ where: { workOrderId: WO }, data: { status: QueueStatus.CANCELLED, workOrderId: null } });
    expect(b.downtime.pause).toHaveBeenCalledWith(b.prisma, WO, expect.any(Date));
    expect(b.prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: CAR }, data: { status: 'AVAILABLE' } });
    expect(b.audit.write).toHaveBeenCalledWith(expect.objectContaining({ actorId: LEADER, action: 'garage.operation.on', entityId: WO }));
    expect(out.message).toMatch(/Carro na rua/);
  });

  it('marcar com outra OS segurando o carro: vale o estado dela, o carro não fica disponível', async () => {
    const b = build();
    b.prisma.workOrder.findFirst.mockResolvedValue({ id: 'outra' });
    await b.svc.operation(WO, { on: true, confirmToken: await tokenOf() }, SESSION);
    expect(b.prisma.vehicle.update).not.toHaveBeenCalledWith({ where: { id: CAR }, data: { status: 'AVAILABLE' } });
  });

  it('marcar na OS aberta à mão: não há relógio nem status do carro a desfazer', async () => {
    const b = build({ workOrder: { eventId: null, signalledAt: new Date('2026-12-09T10:00:00.000Z') } });
    await b.svc.operation(WO, { on: true, confirmToken: await tokenOf() }, SESSION);
    expect(b.prisma.workOrder.update).toHaveBeenCalled();
    expect(b.downtime.pause).not.toHaveBeenCalled();
    expect(b.prisma.vehicle.update).not.toHaveBeenCalled();
  });

  it('marcar é recusado com serviço em andamento, depois do encerramento técnico, na limpeza e com o carro já na rua', async () => {
    const token = await tokenOf();
    const on = (workOrder: Row) => {
      const b = build({ workOrder });
      return { b, run: b.svc.operation(WO, { on: true, confirmToken: token }, SESSION) };
    };
    const running = on({ status: WorkOrderStatus.IN_PROGRESS, tasks: [task({ status: TaskStatus.IN_PROGRESS })] });
    await expect(running.run).rejects.toThrow(/Há serviço em andamento \(S01\)/);
    expect(running.b.prisma.workOrder.update).not.toHaveBeenCalled();

    await expect(on({ status: WorkOrderStatus.TECH_CLOSED, techClosedAt: new Date() }).run).rejects.toThrow(/encerrada tecnicamente/);
    await expect(on({ type: 'CLEANING' }).run).rejects.toThrow(/limpeza/);
    await expect(on({ status: WorkOrderStatus.AWAITING_ENTRY }).run).rejects.toThrow('O carro já está na rua com a ficha aberta.');
    await expect(on({ status: WorkOrderStatus.RELEASED }).run).rejects.toThrow('Esta OS já foi liberada');
  });

  it('desmarcar: a ficha volta à garagem numa transação só, com previsão de agora + 3 h quando a tela não manda outra', async () => {
    const b = build({ workOrder: { status: WorkOrderStatus.AWAITING_ENTRY, event: { isSafety: false, isFastTrack: false, fieldService: null } } });
    const before = Date.now();
    await b.svc.operation(WO, { on: false, confirmToken: await tokenOf() }, SESSION);

    // Não passa pela entrada da OS aberta à mão, que zera a abertura e a prioridade.
    expect(b.workOrders.enter).not.toHaveBeenCalled();
    expect(b.prisma.$transaction).toHaveBeenCalledTimes(1);
    // A abertura original (quando o carro parou) não é regravada: só o estado e a previsão.
    const { data } = b.prisma.workOrder.update.mock.calls[0][0];
    expect(Object.keys(data).sort()).toEqual(['estimatedCompletionAt', 'status']);
    expect(data.status).toBe(WorkOrderStatus.OPEN);
    expect(data.estimatedCompletionAt.getTime() - before).toBeGreaterThanOrEqual(3 * 3_600_000 - 1000);
    expect(data.estimatedCompletionAt.getTime() - before).toBeLessThan(3 * 3_600_000 + 5000);
    // Sem entrada antiga a consultar, a prioridade se refaz pelo evento; a fila fica ligada a ele.
    expect(b.queue.criticalityFor).toHaveBeenCalledWith({ type: 'CORRECTIVE', isSafety: false, isFastTrack: false, fieldService: false });
    expect(b.queue.enqueue).toHaveBeenCalledWith(b.prisma, { vehicleId: CAR, eventId: 'ev1', workOrderId: WO, criticality: 30, isFastTrack: false });
    // Volta a segurar o carro: relógio reaberto e carro sincronizado.
    expect(b.downtime.switchCause).toHaveBeenCalledWith(b.prisma, WO, 'QUEUE', expect.any(Date));
    expect(b.audit.write).toHaveBeenCalledWith(expect.objectContaining({ actorId: LEADER, action: 'garage.operation.off' }));
  });

  it('desmarcar: a falha de segurança que saiu e voltou não perde a vez (prioridade e fast-track da entrada antiga)', async () => {
    const b = build({ workOrder: { status: WorkOrderStatus.AWAITING_ENTRY, event: { isSafety: true, isFastTrack: true, fieldService: null } } });
    b.prisma.queueEntry.findUnique.mockResolvedValue({ id: 'q-antiga', criticality: 100, isFastTrack: true });
    await b.svc.operation(WO, { on: false, confirmToken: await tokenOf() }, SESSION);

    expect(b.prisma.queueEntry.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { eventId: 'ev1' } }));
    // O evento só pode ter uma entrada: a antiga o solta antes de a nova nascer.
    expect(b.prisma.queueEntry.update).toHaveBeenCalledWith({ where: { id: 'q-antiga' }, data: { eventId: null } });
    expect(b.queue.enqueue).toHaveBeenCalledWith(b.prisma, { vehicleId: CAR, eventId: 'ev1', workOrderId: WO, criticality: 100, isFastTrack: true });
  });

  it('desmarcar: peça já em falta volta como espera de peça; outra OS segurando o carro recusa', async () => {
    const b = build({ workOrder: { status: WorkOrderStatus.AWAITING_ENTRY } });
    b.prisma.materialRequest.count.mockResolvedValue(1);
    b.downtime.causeForStatus.mockReturnValue('MATERIAL');
    await b.svc.operation(WO, { on: false, confirmToken: await tokenOf() }, SESSION);
    expect(b.prisma.workOrder.update.mock.calls[0][0].data.status).toBe(WorkOrderStatus.WAITING_PART);
    expect(b.downtime.causeForStatus).toHaveBeenCalledWith(WorkOrderStatus.WAITING_PART);

    const held = build({ workOrder: { status: WorkOrderStatus.AWAITING_ENTRY } });
    held.prisma.workOrder.findFirst.mockResolvedValue({ code: 'OS-2026-000077' });
    await expect(held.svc.operation(WO, { on: false, confirmToken: await tokenOf() }, SESSION)).rejects.toThrow(/já está em manutenção pela OS-2026-000077/);
    expect(held.prisma.workOrder.update).not.toHaveBeenCalled();
    expect(held.queue.enqueue).not.toHaveBeenCalled();
  });

  it('desmarcar com a previsão da tela; na OS aberta à mão é só a entrada', async () => {
    const eta = new Date(Date.now() + 5 * 3_600_000);
    const b = build({ workOrder: { status: WorkOrderStatus.AWAITING_ENTRY, eventId: null, signalledAt: new Date('2026-12-09T10:00:00.000Z') } });
    await b.svc.operation(WO, { on: false, estimatedCompletionAt: eta, confirmToken: await tokenOf() }, SESSION);
    expect(b.workOrders.enter).toHaveBeenCalledWith(WO, { estimatedCompletionAt: eta }, LEADER);
    expect(b.downtime.switchCause).not.toHaveBeenCalled();
    expect(b.prisma.workOrder.update).not.toHaveBeenCalled();
    expect(b.queue.enqueue).not.toHaveBeenCalled();
  });

  it('desmarcar com a ficha já na garagem: recusa', async () => {
    const b = build({ workOrder: { status: WorkOrderStatus.IN_PROGRESS } });
    await expect(b.svc.operation(WO, { on: false, confirmToken: await tokenOf() }, SESSION)).rejects.toThrow('O carro não está na rua: a ficha já está na garagem.');
    expect(b.workOrders.enter).not.toHaveBeenCalled();
  });
});

describe('Garagem: caixinhas A e B (peça)', () => {
  it('A com saldo: pede pelo serviço de materiais, sem forçar a trava, e o serviço segue', async () => {
    const b = build({ workOrder: { tasks: [task({ status: TaskStatus.DONE }), task({ id: T2, code: 'S02', status: TaskStatus.IN_PROGRESS })] } });
    const out = await b.svc.part(WO, { materialId: MATERIAL, quantity: 2, stopCar: false, confirmToken: await tokenOf() }, SESSION);
    // Sem serviço escolhido: o primeiro aberto (o concluído fica de fora).
    expect(b.materials.request).toHaveBeenCalledWith({ workOrderTaskId: T2, materialId: MATERIAL, quantity: 2 }, LEADER);
    expect(b.materials.waitForPart).not.toHaveBeenCalled();
    expect(out).toEqual({ workOrderId: WO, requestId: REQUEST, blocksTask: false, stopped: false, message: 'Peça solicitada. Há saldo: o serviço segue e a peça fica a retirar.' });
  });

  it('A sem saldo: o serviço fica aguardando a peça (regra do pedido)', async () => {
    const b = build();
    b.materials.request.mockResolvedValue({ id: REQUEST, blocksTask: true });
    const out = await b.svc.part(WO, { taskId: T1, materialId: MATERIAL, quantity: 1, stopCar: false, confirmToken: await tokenOf() }, SESSION);
    expect(out).toMatchObject({ blocksTask: true, stopped: false, message: 'Peça solicitada. Sem saldo: o serviço fica parado esperando a peça.' });
  });

  it('B: o pedido trava o serviço e o carro é marcado como parado por peça, com o motivo padrão', async () => {
    const b = build();
    b.materials.request.mockResolvedValue({ id: REQUEST, blocksTask: true });
    // A outra peça da ficha tem saldo (a retirar): ela não é dada como em falta.
    b.prisma.materialRequest.findMany.mockResolvedValue([
      { id: REQUEST, status: 'REQUESTED', blocksTask: true },
      { id: 'com-saldo', status: 'REQUESTED', blocksTask: false },
    ]);
    const out = await b.svc.part(WO, { materialId: MATERIAL, quantity: 1, stopCar: true, confirmToken: await tokenOf() }, SESSION);

    expect(b.materials.waitForPart).toHaveBeenCalledTimes(1);
    expect(b.materials.request).toHaveBeenCalledWith({ workOrderTaskId: T1, materialId: MATERIAL, quantity: 1, blocksTask: true }, LEADER);
    expect(b.materials.waitForPart).toHaveBeenCalledWith(REQUEST, { reasonCodeId: REASON, expectedAt: expect.any(Date) }, LEADER);
    expect(out).toMatchObject({ stopped: true, blocksTask: true, message: 'Carro parado por falta de peça.' });
  });

  it('B com peça já pedida: só confirma a parada, sem novo pedido (mesmo a peça sendo "a retirar")', async () => {
    const b = build();
    b.prisma.materialRequest.findMany.mockResolvedValue([{ id: REQUEST, status: 'REQUESTED', blocksTask: false }]);
    const out = await b.svc.part(WO, { stopCar: true, confirmToken: await tokenOf() }, SESSION);
    expect(b.materials.request).not.toHaveBeenCalled();
    expect(b.materials.waitForPart).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ requestId: null, stopped: true });
  });

  it('B com o carro já parado: não marca de novo nem dá a peça com saldo como em falta', async () => {
    const b = build();
    b.prisma.materialRequest.findMany.mockResolvedValue([
      { id: REQUEST, status: 'WAITING_PART', blocksTask: true },
      { id: 'com-saldo', status: 'REQUESTED', blocksTask: false },
    ]);
    const out = await b.svc.part(WO, { stopCar: true, confirmToken: await tokenOf() }, SESSION);
    expect(b.materials.waitForPart).not.toHaveBeenCalled();
    expect(out).toMatchObject({ stopped: true, message: 'O carro já está parado esperando peça.' });
  });

  it('B sem peça pedida e sem peça escolhida: recusa', async () => {
    const b = build();
    await expect(b.svc.part(WO, { stopCar: true, confirmToken: await tokenOf() }, SESSION)).rejects.toThrow('Não há peça solicitada nesta ficha. Escolha a peça que falta.');
  });

  it('B sem motivo de espera cadastrado: a peça fica pedida e travando, e a resposta diz o que faltou', async () => {
    const b = build();
    b.prisma.reasonCode.findMany.mockResolvedValue([]);
    b.prisma.materialRequest.findMany.mockResolvedValue([{ id: REQUEST, status: 'REQUESTED' }]);
    const out = await b.svc.part(WO, { materialId: MATERIAL, quantity: 1, stopCar: true, confirmToken: await tokenOf() }, SESSION);
    expect(b.materials.waitForPart).not.toHaveBeenCalled();
    expect(out.stopped).toBe(false);
  });

  it('recusas: ficha encerrada tecnicamente, serviço de outra ficha, serviço concluído', async () => {
    const token = await tokenOf();
    const closed = build({ workOrder: { status: WorkOrderStatus.TECH_CLOSED, techClosedAt: new Date() } });
    await expect(closed.svc.part(WO, { materialId: MATERIAL, quantity: 1, stopCar: false, confirmToken: token }, SESSION)).rejects.toThrow(/não recebe mais peça/);

    const other = build();
    await expect(other.svc.part(WO, { taskId: T2, materialId: MATERIAL, quantity: 1, stopCar: false, confirmToken: token }, SESSION)).rejects.toThrow('Este serviço não é desta ficha.');

    const done = build({ workOrder: { tasks: [task({ status: TaskStatus.DONE })] } });
    await expect(done.svc.part(WO, { taskId: T1, materialId: MATERIAL, quantity: 1, stopCar: false, confirmToken: token }, SESSION)).rejects.toThrow('O serviço já foi concluído');
    expect(done.materials.request).not.toHaveBeenCalled();
  });

  it('sugestões: as peças mais aplicadas no mesmo defeito, com o saldo livre', async () => {
    const b = build();
    b.prisma.$queryRaw.mockResolvedValue([{ id: MATERIAL, fichas: 7 }]);
    b.prisma.material.findMany.mockResolvedValue([{ id: MATERIAL, code: '010101', description: 'Motor de partida', unit: 'UN', stockQty: 3 }]);
    b.prisma.materialRequest.groupBy.mockResolvedValue([{ materialId: MATERIAL, _sum: { quantity: 1 } }]);
    expect(await b.svc.partSuggestions(WO)).toEqual([
      { materialId: MATERIAL, code: '010101', description: 'Motor de partida', unit: 'UN', stockQty: 3, availableQty: 2, timesUsed: 7 },
    ]);
  });

  it('sugestões: o kit de preventiva separado e ainda não entregue também desconta do saldo livre', async () => {
    const b = build();
    b.prisma.$queryRaw.mockResolvedValue([{ id: MATERIAL, fichas: 7 }]);
    b.prisma.material.findMany.mockResolvedValue([{ id: MATERIAL, code: '010101', description: 'Motor de partida', unit: 'UN', stockQty: 3 }]);
    b.prisma.materialRequest.groupBy.mockResolvedValue([{ materialId: MATERIAL, _sum: { quantity: 1 } }]);
    b.prisma.kitSeparation.findMany.mockResolvedValue([{ id: 'sep-1', kit: { items: [{ materialId: MATERIAL, quantity: 2 }] } }]);
    expect(await b.svc.partSuggestions(WO)).toEqual([
      { materialId: MATERIAL, code: '010101', description: 'Motor de partida', unit: 'UN', stockQty: 3, availableQty: 0, timesUsed: 7 },
    ]);
    // Só o kit separado de parada em aberto segura saldo.
    expect(b.prisma.kitSeparation.findMany.mock.calls[0][0].where).toEqual({ status: 'SEPARATED', scheduledMaintenance: { status: { in: ['PLANNED', 'CONFIRMED', 'IN_EXECUTION'] } } });
  });

  it('sugestões: ficha sem evento ou sem histórico devolve vazio', async () => {
    const noEvent = build({ workOrder: { event: null } });
    expect(await noEvent.svc.partSuggestions(WO)).toEqual([]);
    const noHistory = build();
    expect(await noHistory.svc.partSuggestions(WO)).toEqual([]);
    // Sem histórico do defeito, tenta o subsistema e depois o sistema antes de desistir.
    expect(noHistory.prisma.$queryRaw).toHaveBeenCalledTimes(3);
  });
});

describe('Garagem: caixinha L (liberar)', () => {
  const ready = () => detail({ status: WorkOrderStatus.TECH_CLOSED, techClosedAt: '2026-12-11T10:00:00.000Z', gates: { canRelease: true, blockingReasons: [] } }, [{ status: TaskStatus.APPROVED }]);
  const cleaning = (status: string) => ({ status, damageReports: [] });

  it('painel: serviço aberto pede a causa, com o modo alegado e os mais comuns primeiro', async () => {
    const b = build();
    b.prisma.failureEvent.groupBy.mockResolvedValue([
      { subsystemCode: '032-001', failureModeCode: 'QB', _count: { _all: 9 } },
      { subsystemCode: '032-002', failureModeCode: 'FI', _count: { _all: 4 } },
    ]);
    const out = await b.svc.releaseCheck(WO);

    expect(out).toMatchObject({ workOrderId: WO, vehicleCode: '759', ready: false, blockers: [], subsystemCode: '032-001', cleaningPending: true });
    expect(out.tasks).toHaveLength(1);
    expect(out.tasks[0]!).toMatchObject({ id: T1, needsCause: true, subsystemCode: '032-001' });
    expect(out.tasks[0]!.causes.length).toBeLessThanOrEqual(6);
    // SP não é modo do sistema 032: a ordem é só a frequência.
    expect(out.tasks[0]!.causes.slice(0, 2).map((c) => c.code)).toEqual(['QB', 'FI']);
    expect(out.tasks[0]!.allCauses.map((c) => c.code)).toEqual(expect.arrayContaining(['IN', 'AP', 'FI', 'QB', 'LA', 'FA']));
    expect(out.rejectionReasons).toEqual([{ id: REASON, code: 'SEMEST', description: 'Sem estoque' }]);
  });

  it('painel: o que impede a liberação e quem resolve', async () => {
    const b = build({
      details: [
        detail({}, [
          { status: TaskStatus.BLOCKED_BY_MATERIAL, openMaterialRequests: 1, materials: [{ blocksTask: true, status: 'REQUESTED', materialDescription: 'Motor de partida' }] },
          { checklist: [{ isChecked: false }, { isChecked: true }] },
        ]),
      ],
    });
    const out = await b.svc.releaseCheck(WO);
    expect(out.blockers).toEqual([
      { what: 'Peça em aberto no serviço S01: Motor de partida', who: 'Almoxarifado: entregar a peça' },
      { what: 'Checklist do serviço S02: falta 1 item', who: 'Líder: marcar o checklist na OS' },
    ]);
  });

  it('painel: tudo aprovado e encerrado, só falta a limpeza', () => {
    const base = { status: WorkOrderStatus.TECH_CLOSED, techClosedAt: '2026-12-11T10:00:00.000Z' };
    expect(blockersOf(detail({ ...base, cleaning: cleaning('PENDING') }, [{ status: TaskStatus.APPROVED }]))).toEqual([{ what: 'Limpeza pendente', who: 'Equipe de limpeza' }]);
    expect(blockersOf(detail({ ...base, cleaning: cleaning('IN_PROGRESS') }, [{ status: TaskStatus.APPROVED }]))).toEqual([{ what: 'Limpeza em andamento', who: 'Equipe de limpeza' }]);
    // Serviço ainda a inspecionar: a limpeza não é impedimento, o Líder ainda tem o que fazer.
    expect(blockersOf(detail({ ...base, cleaning: cleaning('PENDING') }, [{ status: TaskStatus.DONE }]))).toEqual([]);
    expect(blockersOf(detail({ ...base, cleaning: { status: 'DONE', damageReports: [{ decision: 'PENDING' }] } }, [{ status: TaskStatus.APPROVED }]))).toEqual([
      { what: '1 avaria vista na limpeza sem decisão', who: 'Manutenção: decidir a avaria na OS' },
    ]);
    expect(blockersOf(detail({ status: WorkOrderStatus.AWAITING_ENTRY }))[0]?.what).toBe('O carro está na rua com a ficha aberta');
  });

  it('painel: pronta para liberar', async () => {
    const b = build({ details: [ready()] });
    expect(await b.svc.releaseCheck(WO)).toMatchObject({ ready: true, blockers: [], tasks: [] });
  });

  it('pronta para liberar: só libera, com o papel do Líder confirmado (a sessão pode ser de outro perfil)', async () => {
    const b = build({ details: [ready()] });
    const out = await b.svc.release(WO, { causes: [], correctiveDone: [], confirmToken: await tokenOf() }, SESSION);
    expect(b.workOrders.release).toHaveBeenCalledWith(WO, LEADER, UserRole.MANUTENCAO);
    expect(b.workOrders.finishTask).not.toHaveBeenCalled();
    expect(b.workOrders.inspect).not.toHaveBeenCalled();
    expect(out).toEqual({ workOrderId: WO, released: true, next: null, message: 'Carro liberado.' });
  });

  it('aprovado com a limpeza por fazer: conclui com a causa, encerra, inspeciona e segue para a limpeza', async () => {
    const after = detail(
      { status: WorkOrderStatus.TECH_CLOSED, techClosedAt: '2026-12-11T10:00:00.000Z', cleaning: cleaning('PENDING'), gates: { canRelease: false, allInspectionsApproved: true, cleaningDone: false, blockingReasons: ['A limpeza ainda não foi concluída'] } },
      [{ status: TaskStatus.APPROVED }],
    );
    const b = build({ details: [detail(), after] });
    const out = await b.svc.release(WO, { causes: [{ taskId: T1, failureModeCode: 'QB' }], correctiveDone: [T1], inspection: { result: 'APPROVED' }, confirmToken: await tokenOf() }, SESSION);

    expect(b.workOrders.finishTask).toHaveBeenCalledWith(T1, { confirmedFailureModeCode: 'QB', confirmedSubsystemCode: '032-001' }, LEADER);
    expect(b.workOrders.techClose).toHaveBeenCalledWith(WO, LEADER);
    expect(b.workOrders.inspect).toHaveBeenCalledWith(T1, { result: 'APPROVED', reasonCodeId: undefined, measurements: [] }, LEADER);
    const order = [b.workOrders.finishTask, b.workOrders.techClose, b.workOrders.inspect].map((f) => f.mock.invocationCallOrder[0] ?? 0);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(b.workOrders.release).not.toHaveBeenCalled();
    expect(out).toEqual({ workOrderId: WO, released: false, next: 'CLEANING', message: 'Encerrada e inspecionada. Segue para a limpeza.' });
  });

  it('aprovado com a limpeza já feita: libera na mesma ação', async () => {
    const b = build({ details: [detail(), ready()] });
    const out = await b.svc.release(WO, { causes: [{ taskId: T1, failureModeCode: 'QB' }], correctiveDone: [T1], inspection: { result: 'APPROVED' }, confirmToken: await tokenOf() }, SESSION);
    expect(b.workOrders.release).toHaveBeenCalledWith(WO, LEADER, UserRole.MANUTENCAO);
    expect(out).toMatchObject({ released: true, next: null });
  });

  it('serviço já concluído: não conclui de novo, só encerra e inspeciona', async () => {
    const b = build({ details: [detail({}, [{ status: TaskStatus.DONE }]), ready()] });
    await b.svc.release(WO, { causes: [], correctiveDone: [T1], inspection: { result: 'APPROVED' }, confirmToken: await tokenOf() }, SESSION);
    expect(b.workOrders.finishTask).not.toHaveBeenCalled();
    expect(b.workOrders.techClose).toHaveBeenCalled();
    expect(b.workOrders.inspect).toHaveBeenCalledTimes(1);
  });

  it('reprovado: conclui, registra a reprovação e volta para retrabalho, sem encerrar nem liberar', async () => {
    const b = build();
    const out = await b.svc.release(
      WO,
      { causes: [{ taskId: T1, failureModeCode: 'QB' }], correctiveDone: [T1], inspection: { result: 'REJECTED', reasonCodeId: REASON }, confirmToken: await tokenOf() },
      SESSION,
    );
    expect(b.workOrders.finishTask).toHaveBeenCalled();
    expect(b.workOrders.inspect).toHaveBeenCalledWith(T1, { result: 'REJECTED', reasonCodeId: REASON, measurements: [] }, LEADER);
    expect(b.workOrders.techClose).not.toHaveBeenCalled();
    expect(b.workOrders.release).not.toHaveBeenCalled();
    expect(out).toMatchObject({ released: false, next: 'REWORK' });
  });

  it('falta a causa, a inspeção ou o motivo: recusa antes de mexer na ficha', async () => {
    const token = await tokenOf();
    const noCause = build();
    await expect(noCause.svc.release(WO, { causes: [], correctiveDone: [T1], inspection: { result: 'APPROVED' }, confirmToken: token }, SESSION)).rejects.toThrow('Informe o defeito constatado do serviço S01');

    const noInspection = build();
    await expect(noInspection.svc.release(WO, { causes: [{ taskId: T1, failureModeCode: 'QB' }], correctiveDone: [T1], confirmToken: token }, SESSION)).rejects.toThrow('Informe o resultado da inspeção');

    const badReason = build();
    badReason.prisma.reasonCode.findUnique.mockResolvedValue({ id: REASON, list: 'PART_WAITING' });
    await expect(
      badReason.svc.release(WO, { causes: [{ taskId: T1, failureModeCode: 'QB' }], correctiveDone: [T1], inspection: { result: 'REJECTED', reasonCodeId: REASON }, confirmToken: token }, SESSION),
    ).rejects.toThrow('Código de motivo inválido para reprovação de inspeção');

    for (const b of [noCause, noInspection, badReason]) {
      expect(b.workOrders.finishTask).not.toHaveBeenCalled();
      expect(b.workOrders.techClose).not.toHaveBeenCalled();
      expect(b.workOrders.inspect).not.toHaveBeenCalled();
    }
  });

  it('com impedimento (peça em aberto): 400 com o que falta, sem mexer na ficha', async () => {
    const b = build({ details: [detail({}, [{ status: TaskStatus.BLOCKED_BY_MATERIAL, openMaterialRequests: 1 }])] });
    await expect(b.svc.release(WO, { causes: [{ taskId: T1, failureModeCode: 'QB' }], correctiveDone: [T1], inspection: { result: 'APPROVED' }, confirmToken: await tokenOf() }, SESSION)).rejects.toThrow(
      new BadRequestException('Peça em aberto no serviço S01'),
    );
    expect(b.workOrders.finishTask).not.toHaveBeenCalled();
  });

  it('serviço que ninguém iniciou: passo da preventiva fica para depois; fora da corretiva, manda iniciar', async () => {
    // Ficha de preventiva sem nada iniciado: não se libera.
    const prev = detail({ type: 'PREVENTIVE', status: WorkOrderStatus.OPEN }, [{ status: TaskStatus.PENDING }]);
    expect(blockersOf(prev)).toEqual([{ what: 'O serviço S01 ainda não foi iniciado', who: 'Líder: usar "Iniciar serviço" na planilha, ou iniciar o serviço na OS' }]);
    expect(leftoverOf(prev)).toEqual([]);
    // Corretiva com preventiva encaixada: S01 andando, S02 a S05 são passos da preventiva não iniciados.
    const many = detail({}, [{}, { status: TaskStatus.PENDING, description: 'Passo' }]);
    many.tasks.push(...[3, 4, 5].map((n) => ({ ...many.tasks[1]!, id: `t${n}`, code: `S0${n}` })));
    const isCorrective = correctiveOf('CORRECTIVE', ['Passo']);
    expect(blockersOf(many, isCorrective)).toEqual([]);
    expect(leftoverOf(many, isCorrective).map((t) => t.code)).toEqual(['S02', 'S03', 'S04', 'S05']);
    const rework = detail({}, [{ status: TaskStatus.PENDING, reopenedCount: 1 }]);
    // Retrabalho da corretiva não trava: o Líder o marca como concluído no painel.
    expect(blockersOf(rework, correctiveOf('CORRECTIVE', []))).toEqual([]);
    // Retrabalho de ficha preventiva continua pedindo o início.
    const prevRework = detail({ type: 'PREVENTIVE' }, [{ status: TaskStatus.PENDING, reopenedCount: 1 }]);
    expect(blockersOf(prevRework)[0]!.what).toBe('O retrabalho do serviço S01 ainda não foi iniciado');
    // Passo da preventiva em andamento segura o carro.
    const running = detail({}, [{}, { id: 't2', code: 'S02', status: TaskStatus.IN_PROGRESS, description: 'Passo' }, { id: 't3', code: 'S03', status: TaskStatus.IN_PROGRESS, description: 'Passo' }]);
    expect(blockersOf(running, correctiveOf('CORRECTIVE', ['Passo']))).toEqual([
      { what: '2 serviços da preventiva em andamento: S02, S03', who: 'Líder: marcar o serviço como concluído na OS quando o mecânico avisar' },
    ]);
    // A corretiva em andamento não trava: é marcada como concluída no painel.
    expect(blockersOf(detail({}, [{}]), correctiveOf('CORRECTIVE', ['Passo']))).toEqual([]);
  });

  it('corretiva nunca fica para depois: sem iniciar e com passos da preventiva feitos, só libera marcada como concluída', async () => {
    const fix = { status: TaskStatus.PENDING, description: 'Corrigir partida' };
    const step = { id: 't2', code: 'S02', status: TaskStatus.DONE, description: 'Passo' };
    const step3 = { id: 't3', code: 'S03', status: TaskStatus.PENDING, description: 'Passo' };
    const open = detail({}, [fix, step, step3]);
    const isCorrective = correctiveOf('CORRECTIVE', ['Passo']);
    // A corretiva não vira sobra nem trava o painel: o Líder a marca como concluída.
    expect(leftoverOf(open, isCorrective).map((t) => t.code)).toEqual(['S03']);
    expect(blockersOf(open, isCorrective)).toEqual([]);

    const scope = { scopeItems: [{ maintenanceTask: { description: 'Passo' }, backlogItem: null }] };
    const check = build({ workOrder: { scheduledMaintenance: scope }, details: [open] });
    const panel = await check.svc.releaseCheck(WO);
    expect(panel.tasks.find((t) => t.id === T1)).toMatchObject({ corrective: true, needsCause: true });
    expect(panel.tasks.find((t) => t.id === 't2')).toMatchObject({ corrective: false });
    expect(panel.leftover.map((t) => t.code)).toEqual(['S03']);

    // Sem a marca do Líder: recusa antes de mexer na ficha.
    const no = build({ workOrder: { scheduledMaintenance: scope }, details: [open] });
    await expect(
      no.svc.release(WO, { causes: [{ taskId: T1, failureModeCode: 'QB' }], correctiveDone: [], inspection: { result: 'APPROVED' }, confirmToken: await tokenOf() }, SESSION),
    ).rejects.toThrow('Marque a corretiva como concluída para liberar: S01');
    expect(no.workOrders.finishTask).not.toHaveBeenCalled();

    // Marcada: inicia (ninguém marcou o início), conclui com a causa e o passo S03 fica para a próxima parada.
    const yes = build({ workOrder: { scheduledMaintenance: scope }, details: [open, ready()] });
    (yes.prisma as Record<string, unknown>).workOrderTask = { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 1 }) };
    (yes.prisma as Record<string, unknown>).scheduleScopeItem = { findMany: jest.fn().mockResolvedValue(scope.scopeItems) };
    (yes.prisma as Record<string, unknown>).vehicleBacklogItem = { createMany: jest.fn() };
    const out = await yes.svc.release(WO, { causes: [{ taskId: T1, failureModeCode: 'QB' }], correctiveDone: [T1], inspection: { result: 'APPROVED' }, confirmToken: await tokenOf() }, SESSION);
    expect(yes.workOrders.startTask).toHaveBeenCalledWith(T1, LEADER);
    expect(yes.workOrders.finishTask).toHaveBeenCalledWith(T1, { confirmedFailureModeCode: 'QB', confirmedSubsystemCode: '032-001' }, LEADER);
    expect(yes.workOrders.finishTask).not.toHaveBeenCalledWith('t3', expect.anything(), LEADER);
    expect(out).toMatchObject({ released: true });
  });

  describe('com a preventiva encaixada (OS Preventiva ligada à corretiva)', () => {
    const LINKED = '99999999-9999-4999-8999-000000000001';
    const step = (id: string, code: string, status: string, description: string) => ({ id, code, status, description });
    /** A corretiva (S01, T1) com a ligada no detalhe; a ligada com os passos da preventiva. */
    const own = (correctiveStatus: string = TaskStatus.IN_PROGRESS) =>
      detail({ linked: [{ id: LINKED, code: 'OS-2026-000060', type: 'PREVENTIVE', status: WorkOrderStatus.IN_PROGRESS }] }, [{ status: correctiveStatus, description: 'Corrigir partida' }]);
    const linkedDetail = (steps: Row[]) => detail({ id: LINKED, code: 'OS-2026-000060', type: 'PREVENTIVE' }, steps);

    it('painel: passo da preventiva em andamento segura o carro; o que ninguém iniciou fica para depois e nunca é corretiva', async () => {
      const b = build({
        details: [
          own(),
          linkedDetail([step('p1', 'S01', TaskStatus.IN_PROGRESS, 'Trocar o óleo'), step('p2', 'S02', TaskStatus.PENDING, 'Verificar freios')]),
        ],
      });
      const out = await b.svc.releaseCheck(WO);
      expect(b.workOrders.findOne).toHaveBeenCalledWith(LINKED);
      // Na ficha, os passos da ligada se chamam P01, P02: a S01 é sempre a corretiva.
      expect(out.blockers).toEqual([
        { what: 'O serviço da preventiva P01 está em andamento', who: 'Líder: marcar o serviço como concluído na OS quando o mecânico avisar' },
      ]);
      expect(out.tasks.map((t) => [t.code, t.corrective, t.subsystemCode])).toEqual([
        ['S01', true, '032-001'],
        ['P01', false, null],
      ]);
      expect(out.leftover.map((t) => t.code)).toEqual(['P02']);
    });

    it('liberar: a corretiva S01 ainda pede a marca de concluída, mesmo com os passos da ligada por fazer', async () => {
      const steps = [step('p1', 'S01', TaskStatus.PENDING, 'Trocar o óleo'), step('p2', 'S02', TaskStatus.PENDING, 'Verificar freios')];
      const b = build({ details: [own(TaskStatus.PENDING), linkedDetail(steps)] });
      await expect(
        b.svc.release(WO, { causes: [{ taskId: T1, failureModeCode: 'QB' }], correctiveDone: [], inspection: { result: 'APPROVED' }, confirmToken: await tokenOf() }, SESSION),
      ).rejects.toThrow('Marque a corretiva como concluída para liberar: S01');
      expect(b.workOrders.finishTask).not.toHaveBeenCalled();
      expect(b.workOrders.release).not.toHaveBeenCalled();
    });

    it('liberar: os passos não iniciados da ligada saem da ficha (no grupo da OS) e a corretiva conclui', async () => {
      const steps = [step('p1', 'S01', TaskStatus.PENDING, 'Trocar o óleo'), step('p2', 'S02', TaskStatus.PENDING, 'Verificar freios')];
      const b = build({ details: [own(TaskStatus.PENDING), linkedDetail(steps), ready()] });
      const updateMany = jest.fn().mockResolvedValue({ count: 2 });
      const createMany = jest.fn();
      (b.prisma as Record<string, unknown>).workOrderTask = { findMany: jest.fn().mockResolvedValue([]), updateMany };
      (b.prisma as Record<string, unknown>).scheduleScopeItem = {
        findMany: jest.fn().mockResolvedValue([{ maintenanceTask: { description: 'Trocar o óleo' }, backlogItem: null }, { maintenanceTask: { description: 'Verificar freios' }, backlogItem: null }]),
      };
      (b.prisma as Record<string, unknown>).vehicleBacklogItem = { createMany };
      // O grupo da ficha: a ligada aberta da OS e a parada que está nela.
      b.prisma.workOrder.findMany.mockImplementation((args: { where: Row }) =>
        Promise.resolve('originWorkOrderId' in args.where ? [{ id: LINKED }] : [{ scheduledMaintenanceId: null }, { scheduledMaintenanceId: 'sch-1' }]),
      );

      const out = await b.svc.release(WO, { causes: [{ taskId: T1, failureModeCode: 'QB' }], correctiveDone: [T1], inspection: { result: 'APPROVED' }, confirmToken: await tokenOf() }, SESSION);

      expect(updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['p1', 'p2'] }, workOrderId: { in: [WO, LINKED] }, status: TaskStatus.PENDING, startedAt: null },
        data: { status: TaskStatus.CANCELLED },
      });
      // Os passos são do escopo da parada: voltam com ela, não como pendência solta do carro.
      expect(createMany).not.toHaveBeenCalled();
      // A corretiva nunca vira sobra: o Líder a marcou, ela é iniciada e concluída com a causa.
      expect(b.workOrders.startTask).toHaveBeenCalledWith(T1, LEADER);
      expect(b.workOrders.finishTask).toHaveBeenCalledTimes(1);
      expect(b.workOrders.finishTask).toHaveBeenCalledWith(T1, { confirmedFailureModeCode: 'QB', confirmedSubsystemCode: '032-001' }, LEADER);
      expect(b.workOrders.inspect).toHaveBeenCalledTimes(1);
      expect(b.workOrders.release).toHaveBeenCalledWith(WO, LEADER, UserRole.MANUTENCAO);
      expect(out).toMatchObject({ released: true });
    });
  });

  it('serviço sem subsistema conhecido (preventiva, OS à mão) conclui sem causa', async () => {
    const b = build({ workOrder: { event: null, tasks: [], materialRequests: [] }, details: [detail(), ready()] });
    await b.svc.release(WO, { causes: [], correctiveDone: [T1], inspection: { result: 'APPROVED' }, confirmToken: await tokenOf() }, SESSION);
    expect(b.workOrders.finishTask).toHaveBeenCalledWith(T1, {}, LEADER);
  });

  it('erro de regra do serviço volta como veio', async () => {
    const b = build();
    b.workOrders.finishTask.mockRejectedValue(new BadRequestException('Faltam 2 itens do checklist'));
    await expect(b.svc.release(WO, { causes: [{ taskId: T1, failureModeCode: 'QB' }], correctiveDone: [T1], inspection: { result: 'APPROVED' }, confirmToken: await tokenOf() }, SESSION)).rejects.toThrow(
      'Faltam 2 itens do checklist',
    );
  });

  it('ficha já liberada: recusa', async () => {
    const b = build({ details: [detail({ status: WorkOrderStatus.RELEASED })] });
    await expect(b.svc.release(WO, { causes: [], correctiveDone: [], confirmToken: await tokenOf() }, SESSION)).rejects.toThrow('Esta OS já foi liberada');
  });

  it('concluir tarefa pela lista: pede o defeito constatado da tabela, segue o modo alegado e grava com o Líder', async () => {
    clearFoundDefectsCache();
    const b = build();
    b.prisma.transppassCode.findMany.mockResolvedValue([{ code: '2101', description: 'BATERIA' }, { code: '2102', description: 'ALTERNADOR' }]);
    const token = await tokenOf();
    await expect(b.svc.finishTask(WO, { taskId: T1, confirmToken: token }, SESSION)).rejects.toThrow('Informe o defeito constatado.');
    await expect(b.svc.finishTask(WO, { taskId: T1, foundCode: '9999', confirmToken: await tokenOf() }, SESSION)).rejects.toThrow('Defeito constatado inválido');
    expect(b.workOrders.finishTask).not.toHaveBeenCalled();
    const out = await b.svc.finishTask(WO, { taskId: T1, foundCode: '2102', confirmToken: await tokenOf() }, SESSION);
    // SP (alegado) não é modo do sistema 032: vale "inoperante".
    expect(b.workOrders.finishTask).toHaveBeenCalledWith(T1, { confirmedFailureModeCode: 'IN', confirmedSubsystemCode: '032-001', confirmedFoundCode: '2102' }, LEADER);
    expect(out.message).toBe('Serviço S01 concluído.');
    clearFoundDefectsCache();
  });

  it('concluir tarefa pela lista: só a que está em andamento', async () => {
    const b = build({ details: [detail({}, [{ status: TaskStatus.PENDING }])] });
    await expect(b.svc.finishTask(WO, { taskId: T1, confirmToken: await tokenOf() }, SESSION)).rejects.toThrow('Só o serviço em andamento');
  });

  it('defeito constatado da tabela da Transppass: minúsculas, acentos e A/C', () => {
    expect(foundLabel('CORREIA DO AR CONDICIONADO')).toBe('Correia do ar condicionado');
    expect(foundLabel('NAO CONSTA DEFEITO')).toBe('Não consta defeito');
    expect(foundLabel('FUSIVEIS DO A/C')).toBe('Fusíveis do A/C');
    expect(foundLabel('GAS E TUBULACOES')).toBe('Gás e tubulações');
  });

  it('causas: o modo alegado primeiro, depois a frequência, no máximo seis', () => {
    const all = ['IN', 'AP', 'FI', 'QB', 'LA', 'FA', 'TR', 'VZ'].map((code) => ({ code, name: code }));
    const out = commonCauses(all, new Map([['VZ', 10], ['FA', 3]]), 'LA');
    expect(out.map((c) => c.code)).toEqual(['LA', 'VZ', 'FA', 'IN', 'AP', 'FI']);
  });
});

describe('Garagem: a linha da planilha', () => {
  const now = new Date('2026-12-11T15:00:00.000Z');
  const wo = (over: Row = {}) =>
    ({
      id: WO,
      code: 'OS-2026-000050',
      type: 'CORRECTIVE',
      status: WorkOrderStatus.IN_PROGRESS,
      vehicleId: CAR,
      eventId: 'ev1',
      openedAt: new Date('2026-12-11T08:00:00.000Z'),
      signalledAt: null,
      estimatedCompletionAt: new Date('2026-12-11T12:28:00.000Z'),
      techClosedAt: null,
      releasedAt: null,
      vehicle: { code: '759' },
      event: { reportedDescription: 'não liga de manhã', ccoDefect: 'SEM PARTIDA', failureModeCode: 'SP', subsystemCode: '032-001', position: null, isSafety: false, catalogItem: null },
      scheduledMaintenance: null,
      queueEntry: { enteredAt: new Date('2026-12-11T07:26:00.000Z'), estimatedCompletionAt: null },
      cleaning: null,
      tasks: [
        { id: T1, code: 'S01', description: 'Motor de partida', status: TaskStatus.IN_PROGRESS, reopenedCount: 0, startedAt: new Date('2026-12-11T09:15:00.000Z'), technicianId: TECH, confirmedSubsystemCode: null, technician: { name: 'David Souza' } },
      ],
      materialRequests: [],
      ...over,
    }) as never;

  it('a linha e o serviço mostram todos os mecânicos, no mesmo nível', () => {
    const now = new Date('2026-12-11T12:00:00.000Z');
    const two = { id: T1, code: 'S01', description: 'x', status: TaskStatus.IN_PROGRESS, reopenedCount: 0, startedAt: new Date('2026-12-11T09:15:00.000Z'), technicianId: TECH, technicianIds: [TECH, TECH2], confirmedSubsystemCode: null, technician: { name: 'David Souza' }, inspections: [] };
    const row = toRow(wo({ tasks: [two] }), now, null, new Map(), new Map(), new Map([[TECH, 'David Souza'], [TECH2, 'Bruno Lima']]));
    expect(row.mechanics).toEqual(['David', 'Bruno']);
    expect(row.tasks[0]).toMatchObject({ technicianName: 'David, Bruno', technicians: [{ id: TECH, name: 'David' }, { id: TECH2, name: 'Bruno' }] });
  });

  it('serviço andando e atrasado: próximo passo é liberar, O travada pelo serviço em andamento', () => {
    const row = toRow(wo(), now, null);
    expect(row).toMatchObject({
      workOrderId: WO,
      vehicleCode: '759',
      typeLetter: 'C',
      // Começa pelo sistema; a falha vem depois.
      failure: { detail: 'Sem partida / não liga' },
      enteredAt: '2026-12-11T07:26:00.000Z',
      startedAt: '2026-12-11T09:15:00.000Z',
      eta: '2026-12-11T12:28:00.000Z',
      lateMinutes: 152,
      mechanics: ['David'],
      status: 'SERVICO',
      stage: null,
      nextStep: 'RELEASE',
      openPartRequests: 0,
      suggestedTechnician: null,
    });
    expect(row.boxes).toEqual({
      O: { checked: false, enabled: false },
      A: { checked: false, enabled: true },
      B: { checked: false, enabled: true },
      L: { checked: false, enabled: true },
    });
    expect(row.tasks[0]!).toMatchObject({ code: 'S01', technicianName: 'David', subsystemCode: '032-001' });
  });

  it('pendente: próximo passo é iniciar, com o mecânico do último serviço do carro', () => {
    const row = toRow(wo({ status: WorkOrderStatus.OPEN, tasks: [{ id: T1, code: 'S01', description: 'x', status: TaskStatus.PENDING, reopenedCount: 0, startedAt: null, technicianId: null, confirmedSubsystemCode: null, technician: null }] }), now, {
      id: TECH,
      name: 'Joab Reis',
    });
    expect(row).toMatchObject({ status: 'PENDENTE', nextStep: 'START', startedAt: null, mechanics: [], suggestedTechnician: { id: TECH, name: 'Joab Reis' } });
    expect(row.boxes.O).toEqual({ checked: false, enabled: true });
  });

  it('retrabalho: o serviço reprovado volta a pedir "Iniciar", com o mecânico que já estava nele', () => {
    const reopened = { id: T1, code: 'S01', description: 'x', status: TaskStatus.PENDING, reopenedCount: 1, startedAt: new Date('2026-12-11T09:15:00.000Z'), technicianId: TECH, confirmedSubsystemCode: null, technician: { name: 'David Souza' } };
    const row = toRow(wo({ tasks: [reopened] }), now, null);
    expect(row).toMatchObject({ status: 'SERVICO', stage: 'retrabalho', nextStep: 'START', suggestedTechnician: { id: TECH, name: 'David Souza' } });
  });

  it('peça pedida com saldo e ninguém no serviço: a ficha aguarda, mas ainda se inicia daqui', () => {
    const pending = { id: T1, code: 'S01', description: 'x', status: TaskStatus.PENDING, reopenedCount: 0, startedAt: null, technicianId: null, confirmedSubsystemCode: null, technician: null };
    const row = toRow(wo({ status: WorkOrderStatus.OPEN, tasks: [pending], materialRequests: [{ status: 'REQUESTED' }] }), now, { id: TECH, name: 'Joab Reis' });
    expect(row).toMatchObject({ status: 'AGUARDANDO', nextStep: 'START', suggestedTechnician: { id: TECH, name: 'Joab Reis' } });
    // Com o serviço andando, a mesma ficha não pede início.
    expect(toRow(wo({ materialRequests: [{ status: 'REQUESTED' }] }), now, null)).toMatchObject({ status: 'AGUARDANDO', nextStep: null });
  });

  it('ficha que saiu para rodar e voltou: a data é a da parada original, não a da volta para a fila', () => {
    const row = toRow(wo({ queueEntry: { enteredAt: new Date('2026-12-11T13:00:00.000Z'), estimatedCompletionAt: null } }), now, null);
    expect(row.enteredAt).toBe('2026-12-11T08:00:00.000Z');
  });

  it('liberadas hoje: o dia começa à 0h de São Paulo, seja qual for o fuso do processo', () => {
    expect(saoPauloDayStart(new Date('2026-12-11T15:00:00.000Z')).toISOString()).toBe('2026-12-11T03:00:00.000Z');
    // 23h30 do dia 10 em São Paulo ainda é dia 10.
    expect(saoPauloDayStart(new Date('2026-12-11T02:30:00.000Z')).toISOString()).toBe('2026-12-10T03:00:00.000Z');
  });

  it('na rua: só a caixinha O (marcada) responde; conta desde a abertura', () => {
    const row = toRow(wo({ status: WorkOrderStatus.AWAITING_ENTRY, queueEntry: null, estimatedCompletionAt: null }), now, null);
    expect(row).toMatchObject({ status: 'OPERACAO', enteredAt: '2026-12-11T08:00:00.000Z', lateMinutes: null, nextStep: null });
    expect(row.boxes).toEqual({
      O: { checked: true, enabled: true },
      A: { checked: false, enabled: false },
      B: { checked: false, enabled: false },
      L: { checked: false, enabled: false },
    });
  });

  it('peça pedida marca A; carro parado por peça marca B', () => {
    expect(toRow(wo({ materialRequests: [{ status: 'REQUESTED' }] }), now, null).boxes.A.checked).toBe(true);
    const bacalhau = toRow(wo({ status: WorkOrderStatus.WAITING_PART, materialRequests: [{ status: 'WAITING_PART' }] }), now, null);
    expect(bacalhau).toMatchObject({ status: 'BACALHAU', openPartRequests: 1 });
    expect(bacalhau.boxes.B.checked).toBe(true);
  });

  it('encerrada: L marcada, tudo apagado, sem atraso', () => {
    const row = toRow(wo({ status: WorkOrderStatus.RELEASED, releasedAt: new Date('2026-12-11T14:00:00.000Z') }), now, null);
    expect(row).toMatchObject({ status: 'ENCERRADA', lateMinutes: null, releasedAt: '2026-12-11T14:00:00.000Z', nextStep: null });
    expect(row.boxes).toEqual({
      O: { checked: false, enabled: false },
      A: { checked: false, enabled: false },
      B: { checked: false, enabled: false },
      L: { checked: true, enabled: false },
    });
  });

  it('preventiva e limpeza: tipo em uma letra e o motivo no lugar da falha', () => {
    const preventive = toRow(wo({ type: 'PREVENTIVE', event: null, scheduledMaintenance: { package: { name: 'Revisão A 15.000 km' } } }), now, null);
    expect(preventive).toMatchObject({ typeLetter: 'P', failure: { title: 'Preventiva', detail: 'Revisão A 15.000 km' } });
    const cleaning = toRow(wo({ type: 'CLEANING', event: null, tasks: [], status: WorkOrderStatus.TECH_CLOSED, cleaning: { status: 'PENDING', reason: 'Interna completa', _count: { damageReports: 0 } } }), now, null);
    expect(cleaning).toMatchObject({ typeLetter: 'L', failure: { title: 'Limpeza', detail: 'Interna completa' }, status: 'SERVICO', stage: 'limpeza' });
    expect(cleaning.boxes.O.enabled).toBe(false);
    expect(cleaning.boxes.A.enabled).toBe(false);
  });

  it('contadores: por status, abertas e atrasadas', () => {
    const rows = [
      toRow(wo(), now, null),
      toRow(wo({ status: WorkOrderStatus.OPEN, tasks: [], estimatedCompletionAt: null }), now, null),
      toRow(wo({ status: WorkOrderStatus.AWAITING_ENTRY, estimatedCompletionAt: null }), now, null),
      toRow(wo({ status: WorkOrderStatus.RELEASED, releasedAt: now }), now, null),
    ];
    expect(countersOf(rows, 200)).toEqual({
      totalVehicles: 200,
      open: 3,
      pendente: 1,
      servico: 1,
      operacao: 1,
      aguardando: 0,
      bacalhau: 0,
      encerrada: 1,
      late: { total: 1, pendente: 0, servico: 1, operacao: 0, aguardando: 0, bacalhau: 0 },
    });
  });

  it('planilha: uma consulta para as OS, abertas e liberadas hoje, mais antiga primeiro e encerradas no fim', async () => {
    const b = build();
    b.prisma.workOrder.findMany.mockResolvedValueOnce([
      wo({ id: 'c', status: WorkOrderStatus.RELEASED, releasedAt: now }),
      wo({ id: 'b', queueEntry: { enteredAt: new Date('2026-12-11T09:00:00.000Z'), estimatedCompletionAt: null } }),
      wo({ id: 'a', queueEntry: { enteredAt: new Date('2026-12-10T21:00:00.000Z'), estimatedCompletionAt: null } }),
    ]);
    const sheet = await b.svc.sheet();
    // Uma consulta para as fichas (só as OS de origem) e outra para as preventivas encaixadas nelas.
    expect(b.prisma.workOrder.findMany).toHaveBeenCalledTimes(2);
    expect(b.prisma.workOrder.findMany.mock.calls[0][0].where).toMatchObject({ originWorkOrderId: null });
    expect(b.prisma.workOrder.findMany.mock.calls[1][0].where).toEqual({
      originWorkOrderId: { in: ['c', 'b', 'a'] },
      type: 'PREVENTIVE',
      status: { not: WorkOrderStatus.CANCELLED },
    });
    expect(sheet.rows.map((r) => r.workOrderId)).toEqual(['a', 'b', 'c']);
    expect(sheet.counters).toMatchObject({ totalVehicles: 200, open: 2, encerrada: 1 });
    // Total de carros = a frota do Dashboard (sem guincho e carro de treinamento).
    expect(b.prisma.vehicle.count).toHaveBeenCalledWith({ where: { isActive: true, application: 'FROTA' } });
    // Ninguém pendente: a consulta do último mecânico nem roda.
    expect(b.prisma.workOrderTask.findMany).not.toHaveBeenCalled();
  });

  it('planilha: a preventiva encaixada entra na linha da OS de origem, com os serviços como P01, P02 e as peças dela', async () => {
    const b = build();
    b.prisma.workOrder.findMany.mockResolvedValueOnce([wo()]).mockResolvedValueOnce([
      {
        originWorkOrderId: WO,
        code: 'OS-2026-000060',
        tasks: [
          { id: 'p1', code: 'S01', description: 'Trocar o óleo', status: TaskStatus.PENDING, reopenedCount: 0, startedAt: null, technicianId: null, confirmedSubsystemCode: null, technician: null },
          { id: 'p2', code: 'S02', description: 'Verificar freios', status: TaskStatus.PENDING, reopenedCount: 0, startedAt: null, technicianId: null, confirmedSubsystemCode: null, technician: null },
        ],
        materialRequests: [{ id: 'mr1', status: 'REQUESTED' }],
      },
    ]);
    const sheet = await b.svc.sheet();
    expect(sheet.rows).toHaveLength(1);
    const [row] = sheet.rows;
    expect(row!.tasks.map((t) => [t.code, t.description, t.subsystemCode, (t as { workOrderCode?: string }).workOrderCode])).toEqual([
      // A S01 da ficha é sempre a corretiva, com o subsistema do evento.
      ['S01', 'Motor de partida', '032-001', undefined],
      ['P01', 'Trocar o óleo', null, 'OS-2026-000060'],
      ['P02', 'Verificar freios', null, 'OS-2026-000060'],
    ]);
    expect(row!.openPartRequests).toBe(1);
  });

  it('planilha por período: fichas abertas até o fim e não liberadas antes do início, com o resumo', async () => {
    const b = build();
    b.prisma.workOrder.findMany.mockResolvedValue([
      // Entrou no período e foi liberada dentro dele.
      wo({ id: 'a', openedAt: new Date('2026-12-02T12:00:00.000Z'), queueEntry: null, status: WorkOrderStatus.RELEASED, releasedAt: new Date('2026-12-03T15:00:00.000Z') }),
      // Entrou antes e segue aberta.
      wo({ id: 'b', openedAt: new Date('2026-11-20T12:00:00.000Z'), queueEntry: null }),
    ]);
    b.prisma.maintenanceRecord.findMany.mockResolvedValue([
      { id: 'h1', externalOs: '123456', ficha: '789', vehicleId: 'v9', openedAt: new Date('2026-12-04T11:00:00.000Z'), kindLabel: 'Socorro', isPreventive: false, allegedText: 'Não liga', allegedDetail: null, foundText: 'Bateria', actions: 'Troca da bateria', mechanicReg: 'M01', vehicle: { code: '759' }, items: [{ componentLabel: 'Bateria' }, { componentLabel: 'Bateria' }] },
    ]);
    b.prisma.technician.findMany.mockResolvedValue([{ registration: 'M01', name: 'Joab Reis' }]);
    const sheet = await b.svc.sheet({ from: '2026-12-01', to: '2026-12-05' });
    const where = b.prisma.workOrder.findMany.mock.calls[0][0].where;
    // 0h de 01/12 e 0h de 06/12 em São Paulo (UTC-3).
    expect(where).toMatchObject({
      status: { not: WorkOrderStatus.CANCELLED },
      openedAt: { lt: new Date('2026-12-06T03:00:00.000Z') },
      OR: [{ status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } }, { releasedAt: { gte: new Date('2026-12-01T03:00:00.000Z') } }],
    });
    expect(sheet.period).toEqual({ from: '2026-12-01', to: '2026-12-05', total: 2, entered: 1, released: 1, stillOpen: 1, historical: 1, historicalListed: true });
    // A ficha do histórico entra no fim, só para consulta, com o apelido do mecânico pela matrícula.
    const hist = sheet.rows[2]!;
    expect(hist).toMatchObject({ workOrderId: 'hist:h1', workOrderCode: '123456 · 789', typeLetter: 'C', status: 'ENCERRADA', mechanics: ['Joab'], failure: { title: 'Não liga', detail: 'Bateria' } });
    expect(hist.historical).toEqual({ kindLabel: 'Socorro', actions: 'Troca da bateria', mechanicReg: 'M01', items: ['Bateria'] });
    expect(Object.values(hist.boxes).every((x) => !x.checked && !x.enabled)).toBe(true);
    expect(sheet.counters.encerrada).toBe(1);
  });

  it('planilha de hoje pedida por data é a de agora, sem resumo', async () => {
    const b = build();
    b.prisma.workOrder.findMany.mockResolvedValue([]);
    const local = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
    const sheet = await b.svc.sheet({ from: local, to: local });
    expect(sheet.period).toBeUndefined();
    expect(b.prisma.workOrder.findMany.mock.calls[0][0].where).not.toHaveProperty('openedAt');
  });
});

describe('Garagem: alocação dos mecânicos', () => {
  const tech = { id: 'm1', name: 'Anderson Silva', registration: '1234', specialty: { name: 'Mecânica' } };
  const today = new Date('2026-12-12T03:00:00.000Z');
  const task = (over: Record<string, unknown>) => ({
    id: 'x',
    code: 'S01',
    description: 'Trocar correia',
    status: TaskStatus.IN_PROGRESS,
    startedAt: new Date('2026-12-12T12:00:00.000Z'),
    finishedAt: null,
    workOrder: { id: 'w1', code: 'OS-1', vehicle: { code: '008' } },
    ...over,
  });

  it('em serviço: a tarefa em execução há mais tempo é a atual; as outras contam em "+N"', () => {
    const row = mechanicRow(
      tech,
      [
        task({ id: 'b', code: 'S02', startedAt: new Date('2026-12-12T13:00:00.000Z') }),
        task({ id: 'a' }),
        task({ id: 'c', code: 'S03', status: TaskStatus.PENDING, startedAt: null }),
        task({ id: 'd', code: 'S04', status: TaskStatus.APPROVED, finishedAt: new Date('2026-12-12T11:00:00.000Z') }),
        // Concluída ontem: não entra no dia.
        task({ id: 'e', code: 'S05', status: TaskStatus.DONE, finishedAt: new Date('2026-12-11T20:00:00.000Z') }),
      ],
      today,
    );
    expect(row).toMatchObject({ nickname: 'Anderson', status: 'EM_SERVICO', alsoRunning: 1, since: '2026-12-12T12:00:00.000Z', today: { done: 1, running: 2, todo: 1 } });
    expect(row.current?.taskId).toBe('a');
    expect(row.tasks.map((t) => t.taskId)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('livre: sem tarefa em execução; "desde" é o fim da última concluída hoje', () => {
    const row = mechanicRow(tech, [task({ status: TaskStatus.DONE, finishedAt: new Date('2026-12-12T15:30:00.000Z') })], today);
    expect(row).toMatchObject({ status: 'LIVRE', current: null, since: '2026-12-12T15:30:00.000Z', today: { done: 1, running: 0, todo: 0 } });
    expect(mechanicRow(tech, [], today)).toMatchObject({ status: 'LIVRE', since: null, today: { done: 0, running: 0, todo: 0 }, tasks: [] });
  });
});

describe('Garagem: mecânicos do serviço (adiciona, tira, substitui)', () => {
  it('em execução: troca a lista inteira, em nome do Líder, e audita antes e depois', async () => {
    const b = build({ workOrder: { tasks: [task({ status: TaskStatus.IN_PROGRESS, technicianId: TECH })] } });
    const out = await b.svc.setTaskMechanics(WO, { taskId: T1, technicianIds: [TECH, TECH2], confirmToken: await tokenOf() }, SESSION);
    expect(b.workOrders.updateTask.mock.calls).toEqual([[T1, { technicianIds: [TECH, TECH2] }, LEADER]]);
    expect(out).toEqual({ workOrderId: WO, message: 'S01 com David e Bruno.' });
    expect(b.audit.write).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'garage.taskMechanics', before: { technicianIds: [TECH] }, after: expect.objectContaining({ technicianIds: [TECH, TECH2] }) }),
    );
  });

  it('substitui: tira um e põe outro', async () => {
    const b = build({ workOrder: { tasks: [task({ status: TaskStatus.IN_PROGRESS, technicianId: TECH })] } });
    await b.svc.setTaskMechanics(WO, { taskId: T1, technicianIds: [TECH2], confirmToken: await tokenOf() }, SESSION);
    expect(b.workOrders.updateTask).toHaveBeenCalledWith(T1, { technicianIds: [TECH2] }, LEADER);
  });

  it('mesma lista: não grava nada', async () => {
    const b = build({ workOrder: { tasks: [task({ technicianId: TECH })] } });
    const out = await b.svc.setTaskMechanics(WO, { taskId: T1, technicianIds: [TECH], confirmToken: await tokenOf() }, SESSION);
    expect(b.workOrders.updateTask).not.toHaveBeenCalled();
    expect(out.message).toBe('Nada mudou: S01 segue com David.');
  });

  it('quem já está no serviço e foi desativado depois pode ficar ou sair; inativo novo não entra', async () => {
    const b = build({ workOrder: { tasks: [task({ status: TaskStatus.IN_PROGRESS, technicianId: TECH })] } });
    b.prisma.technician.findMany.mockResolvedValue([
      { id: TECH, name: 'David Souza', userId: null, isActive: false },
      { id: TECH2, name: 'Bruno Lima', userId: null, isActive: true },
    ]);
    const out = await b.svc.setTaskMechanics(WO, { taskId: T1, technicianIds: [TECH, TECH2], confirmToken: await tokenOf() }, SESSION);
    expect(out.message).toBe('S01 com David e Bruno.');
    const other = build({ workOrder: { tasks: [task({ status: TaskStatus.IN_PROGRESS, technicianId: TECH2 })] } });
    other.prisma.technician.findMany.mockResolvedValue([
      { id: TECH, name: 'David Souza', userId: null, isActive: false },
      { id: TECH2, name: 'Bruno Lima', userId: null, isActive: true },
    ]);
    await expect(other.svc.setTaskMechanics(WO, { taskId: T1, technicianIds: [TECH2, TECH], confirmToken: await tokenOf() }, SESSION)).rejects.toThrow('Mecânico inválido ou inativo');
  });

  it('recusas: serviço de outra ficha e mecânico inativo', async () => {
    const b = build({ workOrder: { tasks: [task()] } });
    await expect(b.svc.setTaskMechanics(WO, { taskId: T2, technicianIds: [TECH], confirmToken: await tokenOf() }, SESSION)).rejects.toThrow('não é desta ficha');
    await expect(b.svc.setTaskMechanics(WO, { taskId: T1, technicianIds: ['77777777-7777-4777-8777-777777777777'], confirmToken: await tokenOf() }, SESSION)).rejects.toThrow('Mecânico inválido ou inativo');
    expect(b.workOrders.updateTask).not.toHaveBeenCalled();
  });
});


