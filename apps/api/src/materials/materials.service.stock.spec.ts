import 'reflect-metadata';
import { MaterialsService } from './materials.service';

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const WO_ID = '44444444-4444-4444-8444-444444444444';
const MAT_ID = '66666666-6666-4666-8666-666666666666';
const REQ_ID = '77777777-7777-4777-8777-777777777777';
const ACTOR = '88888888-8888-4888-8888-888888888888';

type Row = Record<string, unknown>;

interface Scene {
  /** Saldo do material no almoxarifado. */
  stock?: number;
  /** Quantidade já reservada por outros pedidos em aberto do mesmo material. */
  held?: number;
  isSerialized?: boolean;
  /** O pedido que se entrega ou se dá como em falta. */
  request?: Row;
  task?: Row;
  workOrder?: Row;
  /** A entrada da OS na fila; null é a OS sem entrada. */
  queueEntry?: Row | null;
}

/** Prisma de mentira: o pedido, o serviço, a OS e o material em memória. */
function build(scene: Scene = {}) {
  const material = { id: MAT_ID, code: 'M-001', description: 'Lona de freio', unit: 'un', isActive: true, isSerialized: scene.isSerialized ?? false, stockQty: scene.stock ?? 0 };
  const task: Row = { id: TASK_ID, workOrderId: WO_ID, status: 'IN_PROGRESS', startedAt: new Date(), ...scene.task };
  const workOrder: Row = { id: WO_ID, code: 'OS-2026-000042', status: 'IN_PROGRESS', vehicleId: 'car', vehicle: { code: '1234' }, ...scene.workOrder };
  const request: Row = {
    id: REQ_ID,
    materialId: MAT_ID,
    workOrderId: WO_ID,
    workOrderTaskId: TASK_ID,
    quantity: 2,
    status: 'REQUESTED',
    blocksTask: false,
    serialNumber: null,
    partWaiting: null,
    material,
    workOrder,
    ...scene.request,
  };

  const models = {
    workOrderTask: {
      findUnique: jest.fn().mockImplementation(() => Promise.resolve({ ...task, workOrder })),
      update: jest.fn().mockImplementation(({ data }: { data: Row }) => {
        Object.assign(task, data);
        return Promise.resolve({});
      }),
    },
    workOrder: {
      findUnique: jest.fn().mockImplementation(() => Promise.resolve(workOrder)),
      update: jest.fn().mockImplementation(({ data }: { data: Row }) => {
        Object.assign(workOrder, data);
        return Promise.resolve({});
      }),
    },
    material: {
      findUnique: jest.fn().mockImplementation(() => Promise.resolve(material)),
      update: jest.fn().mockImplementation(({ data }: { data: Row }) => {
        Object.assign(material, data);
        return Promise.resolve({});
      }),
    },
    materialRequest: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: scene.held ?? null } }),
      create: jest.fn().mockImplementation(({ data }: { data: Row }) => Promise.resolve({ id: REQ_ID, ...data })),
      findUnique: jest.fn().mockImplementation(() => Promise.resolve(request)),
      update: jest.fn().mockImplementation(({ data }: { data: Row }) => {
        Object.assign(request, data);
        return Promise.resolve({});
      }),
      count: jest.fn().mockResolvedValue(0),
    },
    reasonCode: { findUnique: jest.fn().mockResolvedValue({ id: 'r1', code: 'COMPRA', description: 'Compra', list: 'PART_WAITING', isActive: true }) },
    partWaiting: { upsert: jest.fn().mockResolvedValue({}), update: jest.fn().mockResolvedValue({}) },
    queueEntry: { findFirst: jest.fn().mockResolvedValue(scene.queueEntry === undefined ? { status: 'IN_SERVICE' } : scene.queueEntry) },
    vehicle: { update: jest.fn().mockResolvedValue({}) },
  };
  const prisma = { ...models, $transaction: jest.fn() };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const downtime = { switchCause: jest.fn().mockResolvedValue(undefined) };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const svc = new MaterialsService(prisma as never, audit as never, downtime as never, notifications as never);
  jest.spyOn(svc, 'findOne').mockImplementation((id: string) => Promise.resolve({ id } as never));
  return { svc, prisma: models, downtime, task, workOrder, material, request };
}

const ask = (quantity: number, blocksTask?: boolean) => ({ workOrderTaskId: TASK_ID, materialId: MAT_ID, quantity, blocksTask });

describe('Pedir material com saldo no almoxarifado', () => {
  it('saldo cobre o pedido: o serviço segue e a peça fica a retirar', async () => {
    const { svc, prisma, task } = build({ stock: 5 });
    await svc.request(ask(2), ACTOR);
    expect(prisma.materialRequest.create.mock.calls[0][0].data.blocksTask).toBe(false);
    expect(prisma.workOrderTask.update).not.toHaveBeenCalled();
    expect(task.status).toBe('IN_PROGRESS');
    // O saldo livre olha só os pedidos em aberto do mesmo material.
    expect(prisma.materialRequest.aggregate.mock.calls[0][0].where).toEqual({ materialId: MAT_ID, status: { in: ['REQUESTED', 'SEPARATED'] } });
  });

  it('saldo curto: o pedido segura o serviço', async () => {
    const { svc, prisma, task } = build({ stock: 1 });
    await svc.request(ask(2), ACTOR);
    expect(prisma.materialRequest.create.mock.calls[0][0].data.blocksTask).toBe(true);
    expect(task.status).toBe('BLOCKED_BY_MATERIAL');
  });

  it('o que outro pedido em aberto já reservou não conta como saldo', async () => {
    const { svc, prisma, task } = build({ stock: 3, held: 2 });
    await svc.request(ask(2), ACTOR);
    expect(prisma.materialRequest.create.mock.calls[0][0].data.blocksTask).toBe(true);
    expect(task.status).toBe('BLOCKED_BY_MATERIAL');
  });

  it('quem pede pode forçar o bloqueio mesmo com saldo', async () => {
    const { svc, prisma, task } = build({ stock: 10 });
    await svc.request(ask(1, true), ACTOR);
    expect(prisma.materialRequest.create.mock.calls[0][0].data.blocksTask).toBe(true);
    expect(task.status).toBe('BLOCKED_BY_MATERIAL');
  });
});

describe('Confirmar a retirada no almoxarifado', () => {
  const received = { receivedByName: 'João da Silva' };

  it('o pedido a retirar se confirma direto do pedido, e o saldo cai', async () => {
    const { svc, request, material } = build({ stock: 5 });
    await svc.deliver(REQ_ID, received, ACTOR);
    expect(request.status).toBe('DELIVERED');
    expect(request.receivedByName).toBe('João da Silva');
    expect(request.separatedById).toBe(ACTOR);
    expect(request.separatedAt).toBe(request.deliveredAt);
    expect(material.stockQty).toBe(3);
  });

  it('o saldo nunca fica negativo', async () => {
    const { svc, material } = build({ stock: 1 });
    await svc.deliver(REQ_ID, received, ACTOR);
    expect(material.stockQty).toBe(0);
  });

  it('a entrega do pedido que segura o serviço também baixa o saldo', async () => {
    const { svc, material, request } = build({ stock: 4, request: { blocksTask: true, status: 'SEPARATED', separatedAt: new Date() } });
    await svc.deliver(REQ_ID, received, ACTOR);
    expect(request.status).toBe('DELIVERED');
    expect(material.stockQty).toBe(2);
  });

  it('o pedido que segura o serviço ainda precisa ser separado antes', async () => {
    const { svc, prisma } = build({ stock: 4, request: { blocksTask: true } });
    await expect(svc.deliver(REQ_ID, received, ACTOR)).rejects.toThrow('Separe a solicitação antes de entregar');
    expect(prisma.materialRequest.update).not.toHaveBeenCalled();
    expect(prisma.material.update).not.toHaveBeenCalled();
  });

  it('material com número de série pede o número também na retirada', async () => {
    const { svc, prisma } = build({ stock: 4, isSerialized: true });
    await expect(svc.deliver(REQ_ID, received, ACTOR)).rejects.toThrow('número de série');
    expect(prisma.materialRequest.update).not.toHaveBeenCalled();
  });
});

describe('Pedido a retirar que dá em falta', () => {
  const late = { reasonCodeId: 'r1', expectedAt: new Date('2026-12-10T12:00:00.000Z') };

  it('volta a segurar o serviço e a OS passa a aguardar peça', async () => {
    const { svc, request, task, workOrder, downtime } = build();
    await svc.waitForPart(REQ_ID, late, ACTOR);
    expect(request).toMatchObject({ status: 'WAITING_PART', blocksTask: true });
    expect(task.status).toBe('BLOCKED_BY_MATERIAL');
    expect(workOrder.status).toBe('WAITING_PART');
    expect(downtime.switchCause).toHaveBeenCalledWith(expect.anything(), WO_ID, 'MATERIAL');
  });

  it('serviço já concluído não volta atrás, nem a OS', async () => {
    const { svc, request, task, workOrder, downtime } = build({ task: { status: 'DONE' } });
    await svc.waitForPart(REQ_ID, late, ACTOR);
    expect(request).toMatchObject({ status: 'WAITING_PART', blocksTask: true });
    expect(task.status).toBe('DONE');
    expect(workOrder.status).toBe('IN_PROGRESS');
    expect(downtime.switchCause).not.toHaveBeenCalled();
  });
});

describe('A peça chega para a OS que entrou aguardando peça', () => {
  const blocking = { blocksTask: true, status: 'SEPARATED', separatedAt: new Date() };

  it('carro ainda na fila: a OS volta para a fila, com o relógio em fila', async () => {
    const { svc, workOrder, downtime, prisma } = build({
      stock: 2,
      request: blocking,
      workOrder: { status: 'WAITING_PART' },
      queueEntry: { status: 'WAITING' },
    });
    await svc.deliver(REQ_ID, { receivedByName: 'João da Silva' }, ACTOR);
    expect(workOrder.status).toBe('OPEN');
    expect(downtime.switchCause).toHaveBeenCalledWith(expect.anything(), WO_ID, 'QUEUE');
    expect(prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: 'car' }, data: { status: 'AWAITING_MAINTENANCE' } });
  });

  it('carro já em atendimento: a OS volta para execução', async () => {
    const { svc, workOrder, downtime, prisma } = build({
      stock: 2,
      request: blocking,
      workOrder: { status: 'WAITING_PART' },
      queueEntry: { status: 'IN_SERVICE' },
    });
    await svc.deliver(REQ_ID, { receivedByName: 'João da Silva' }, ACTOR);
    expect(workOrder.status).toBe('IN_PROGRESS');
    expect(downtime.switchCause).toHaveBeenCalledWith(expect.anything(), WO_ID, 'EXECUTION');
    expect(prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: 'car' }, data: { status: 'IN_MAINTENANCE' } });
  });
});
