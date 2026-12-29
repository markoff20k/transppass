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
  /** Quanto um kit de preventiva já separado (e ainda não entregue) segura do material. */
  kitHeld?: number;
  isSerialized?: boolean;
  /** O pedido que se entrega ou se dá como em falta. */
  request?: Row;
  task?: Row;
  workOrder?: Row;
  /** A entrada da OS na fila; null é a OS sem entrada. */
  queueEntry?: Row | null;
  /** A preventiva encaixada (OS ligada à OS do pedido), quando o pedido é de um passo dela. */
  linked?: Row;
  /** O material tem compra a caminho (Agenda de reposição). */
  openPurchase?: boolean;
  /** A tabela de compras ainda não existe no banco (erro P2021 do Prisma). */
  noPurchaseTable?: boolean;
}

const LINKED_ID = '99999999-9999-4999-8999-999999999999';

/** Prisma de mentira: o pedido, o serviço, a OS e o material em memória. */
function build(scene: Scene = {}) {
  const material = { id: MAT_ID, code: 'M-001', description: 'Lona de freio', unit: 'un', isActive: true, isSerialized: scene.isSerialized ?? false, stockQty: scene.stock ?? 0 };
  const task: Row = { id: TASK_ID, workOrderId: WO_ID, status: 'IN_PROGRESS', startedAt: new Date(), ...scene.task };
  const workOrder: Row = { id: WO_ID, code: 'OS-2026-000042', status: 'IN_PROGRESS', vehicleId: 'car', vehicle: { code: '1234' }, originWorkOrderId: null, ...scene.workOrder };
  const linked: Row | null = scene.linked
    ? { id: LINKED_ID, code: 'OS-2026-000043', type: 'PREVENTIVE', status: 'IN_PROGRESS', vehicleId: 'car', originWorkOrderId: WO_ID, ...scene.linked }
    : null;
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
      findUnique: jest.fn().mockImplementation(({ where }: { where: { id: string } }) =>
        Promise.resolve(linked && where.id === LINKED_ID ? linked : workOrder),
      ),
      // As ligadas abertas da OS que segura o carro (o grupo da ficha).
      findMany: jest.fn().mockImplementation(() => Promise.resolve(linked ? [{ id: LINKED_ID }] : [])),
      update: jest.fn().mockImplementation(({ where, data }: { where: { id: string }; data: Row }) => {
        Object.assign(linked && where.id === LINKED_ID ? linked : workOrder, data);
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
    kitSeparation: {
      findMany: jest.fn().mockResolvedValue(scene.kitHeld ? [{ id: 'sep-1', kit: { items: [{ materialId: MAT_ID, quantity: scene.kitHeld }] } }] : []),
    },
    materialPurchase: {
      findMany: scene.noPurchaseTable
        ? jest.fn().mockRejectedValue(Object.assign(new Error('The table `public.material_purchases` does not exist in the current database.'), { code: 'P2021' }))
        : jest.fn().mockResolvedValue(scene.openPurchase ? [{ id: 'compra-1', materialId: MAT_ID, quantity: 10, expectedAt: new Date('2026-12-30T00:00:00.000Z') }] : []),
    },
    materialRequest: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: scene.held ?? null } }),
      create: jest.fn().mockImplementation(({ data }: { data: Row }) => Promise.resolve({ id: REQ_ID, ...data })),
      findUnique: jest.fn().mockImplementation(() => Promise.resolve(request)),
      update: jest.fn().mockImplementation(({ data }: { data: Row }) => {
        Object.assign(request, data);
        return Promise.resolve({});
      }),
      updateMany: jest.fn().mockImplementation(({ where, data }: { where: Row; data: Row }) => {
        if (where.status !== undefined && where.status !== request.status) return Promise.resolve({ count: 0 });
        Object.assign(request, data);
        return Promise.resolve({ count: 1 });
      }),
      count: jest.fn().mockResolvedValue(0),
    },
    reasonCode: { findUnique: jest.fn().mockResolvedValue({ id: 'r1', code: 'COMPRA', description: 'Compra', list: 'PART_WAITING', isActive: true }) },
    partWaiting: { upsert: jest.fn().mockResolvedValue({}), update: jest.fn().mockResolvedValue({}) },
    queueEntry: { findFirst: jest.fn().mockResolvedValue(scene.queueEntry === undefined ? { status: 'IN_SERVICE' } : scene.queueEntry) },
    vehicle: { update: jest.fn().mockResolvedValue({}) },
    user: { findUnique: jest.fn().mockResolvedValue({ name: 'Carlos Mecânico' }) },
  };
  const prisma = { ...models, $transaction: jest.fn() };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const downtime = { switchCause: jest.fn().mockResolvedValue(undefined) };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined), notifyMany: jest.fn().mockResolvedValue([]) };
  const svc = new MaterialsService(prisma as never, audit as never, downtime as never, notifications as never);
  jest.spyOn(svc, 'findOne').mockImplementation((id: string) => Promise.resolve({ id } as never));
  return { svc, prisma: models, downtime, notifications, task, workOrder, material, request, linked };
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

  it('o que um kit de preventiva já separado segura não conta como saldo', async () => {
    const { svc, prisma, task } = build({ stock: 5, kitHeld: 4 });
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

describe('Quem pediu confirma o recebimento da peça a retirar', () => {
  it('confirma na OS: entregue, com o nome de quem confirmou, e o saldo cai', async () => {
    const { svc, request, material } = build({ stock: 5 });
    await svc.confirmReceipt(REQ_ID, {}, ACTOR);
    expect(request.status).toBe('DELIVERED');
    expect(request.receivedByName).toBe('Carlos Mecânico');
    expect(request.deliveredById).toBe(ACTOR);
    expect(request.separatedById).toBe(ACTOR);
    expect(request.separatedAt).toBe(request.deliveredAt);
    expect(material.stockQty).toBe(3);
  });

  it('vale o nome informado quando outro recebeu', async () => {
    const { svc, request } = build({ stock: 5 });
    await svc.confirmReceipt(REQ_ID, { receivedByName: 'João da Silva' }, ACTOR);
    expect(request.receivedByName).toBe('João da Silva');
  });

  it('a peça já separada pelo almoxarifado mantém quem separou', async () => {
    const separatedAt = new Date('2026-12-01T10:00:00.000Z');
    const { svc, request } = build({ stock: 5, request: { status: 'SEPARATED', separatedAt, separatedById: 'almox' } });
    await svc.confirmReceipt(REQ_ID, {}, ACTOR);
    expect(request.status).toBe('DELIVERED');
    expect(request.separatedById).toBe('almox');
    expect(request.separatedAt).toBe(separatedAt);
  });

  it('o saldo nunca fica negativo', async () => {
    const { svc, material } = build({ stock: 1 });
    await svc.confirmReceipt(REQ_ID, {}, ACTOR);
    expect(material.stockQty).toBe(0);
  });

  it('material com número de série pede o número', async () => {
    const { svc, prisma } = build({ stock: 4, isSerialized: true });
    await expect(svc.confirmReceipt(REQ_ID, {}, ACTOR)).rejects.toThrow('número de série');
    expect(prisma.materialRequest.updateMany).not.toHaveBeenCalled();
    const ok = build({ stock: 4, isSerialized: true });
    await ok.svc.confirmReceipt(REQ_ID, { serialNumber: 'SN-1' }, ACTOR);
    expect(ok.request).toMatchObject({ status: 'DELIVERED', serialNumber: 'SN-1' });
  });

  it('o pedido que segura o serviço não se confirma na OS', async () => {
    const { svc, prisma } = build({ stock: 4, request: { blocksTask: true, status: 'SEPARATED', separatedAt: new Date() } });
    await expect(svc.confirmReceipt(REQ_ID, {}, ACTOR)).rejects.toThrow('o Almoxarifado entrega na valeta');
    expect(prisma.materialRequest.updateMany).not.toHaveBeenCalled();
    expect(prisma.material.update).not.toHaveBeenCalled();
  });

  it('o pedido já entregue não se confirma de novo', async () => {
    const { svc, prisma } = build({ stock: 4, request: { status: 'DELIVERED' } });
    await expect(svc.confirmReceipt(REQ_ID, {}, ACTOR)).rejects.toThrow('já foi entregue');
    expect(prisma.material.update).not.toHaveBeenCalled();
  });

  it('a confirmação que chega depois de outra não baixa o saldo de novo', async () => {
    const { svc, prisma, material, request } = build({ stock: 5 });
    // Outra confirmação passou entre a leitura e a gravação.
    prisma.materialRequest.updateMany.mockImplementationOnce(() => {
      request.status = 'DELIVERED';
      return Promise.resolve({ count: 0 });
    });
    await expect(svc.confirmReceipt(REQ_ID, {}, ACTOR)).rejects.toThrow('acabou de mudar');
    expect(prisma.material.update).not.toHaveBeenCalled();
    expect(material.stockQty).toBe(5);
  });

  it('o pedido em espera de peça não está a retirar', async () => {
    const { svc } = build({ stock: 4, request: { status: 'WAITING_PART' } });
    await expect(svc.confirmReceipt(REQ_ID, {}, ACTOR)).rejects.toThrow('não está a retirar');
  });
});

describe('Entrega do almoxarifado na valeta', () => {
  const received = { receivedByName: 'João da Silva' };

  it('a peça a retirar sai pelo balcão, sem separar antes, e baixa o saldo', async () => {
    const { svc, material, request } = build({ stock: 5 });
    await svc.deliver(REQ_ID, received, ACTOR);
    expect(request.status).toBe('DELIVERED');
    expect(request.receivedByName).toBe('João da Silva');
    expect(request.separatedAt).toBe(request.deliveredAt);
    expect(material.stockQty).toBe(3);
  });

  it('a entrega do pedido que segura o serviço baixa o saldo', async () => {
    const separatedAt = new Date('2026-12-01T10:00:00.000Z');
    const { svc, material, request } = build({ stock: 4, request: { blocksTask: true, status: 'SEPARATED', separatedAt } });
    await svc.deliver(REQ_ID, received, ACTOR);
    expect(request.status).toBe('DELIVERED');
    expect(request.receivedByName).toBe('João da Silva');
    expect(request.separatedAt).toBe(separatedAt);
    expect(material.stockQty).toBe(2);
  });

  it('o pedido que segura o serviço ainda precisa ser separado antes', async () => {
    const { svc, prisma } = build({ stock: 4, request: { blocksTask: true } });
    await expect(svc.deliver(REQ_ID, received, ACTOR)).rejects.toThrow('Separe a solicitação antes de entregar');
    expect(prisma.materialRequest.updateMany).not.toHaveBeenCalled();
    expect(prisma.material.update).not.toHaveBeenCalled();
  });

  it('material com número de série pede o número na entrega', async () => {
    const { svc, prisma } = build({ stock: 4, isSerialized: true, request: { blocksTask: true, status: 'SEPARATED', separatedAt: new Date() } });
    await expect(svc.deliver(REQ_ID, received, ACTOR)).rejects.toThrow('número de série');
    expect(prisma.materialRequest.updateMany).not.toHaveBeenCalled();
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

describe('Material chegou: a peça em falta entra e solta a OS', () => {
  const waiting = { id: 'pw-1', resolvedAt: null };

  it('dá entrada no saldo, separa o pedido, encerra a espera e tira a OS de aguardando peça', async () => {
    const { svc, prisma, request, workOrder, downtime, notifications } = build({
      stock: 0,
      request: { status: 'WAITING_PART', blocksTask: true, partWaiting: waiting },
      workOrder: { status: 'WAITING_PART' },
    });
    await svc.arrived(REQ_ID, ACTOR);
    expect(request.status).toBe('SEPARATED');
    expect(request.separatedById).toBe(ACTOR);
    expect(prisma.material.update).toHaveBeenCalledWith({ where: { id: MAT_ID }, data: { stockQty: { increment: 2 } } });
    expect(prisma.partWaiting.update.mock.calls[0][0].where).toEqual({ id: 'pw-1' });
    // O carro já estava na valeta: volta para a execução.
    expect(workOrder.status).toBe('IN_PROGRESS');
    expect(downtime.switchCause).toHaveBeenCalledWith(expect.anything(), WO_ID, 'EXECUTION');
    // Manutenção e PCM ficam sabendo.
    expect(notifications.notifyMany.mock.calls[0][1].map((n: { role: string }) => n.role)).toEqual(['MANUTENCAO', 'PCM']);
  });

  it('o carro que ainda não entrou na valeta volta para a fila', async () => {
    const { svc, workOrder, downtime } = build({
      request: { status: 'WAITING_PART', blocksTask: true, partWaiting: waiting },
      workOrder: { status: 'WAITING_PART' },
      queueEntry: { status: 'WAITING' },
    });
    await svc.arrived(REQ_ID, ACTOR);
    expect(workOrder.status).toBe('OPEN');
    expect(downtime.switchCause).toHaveBeenCalledWith(expect.anything(), WO_ID, 'QUEUE');
  });

  it('com compra a caminho, "Peça chegou" é recusada: a chegada entra por "Compra chegou" e o saldo não soma por fora', async () => {
    const { svc, prisma, request, workOrder } = build({
      stock: 0,
      openPurchase: true,
      request: { status: 'WAITING_PART', blocksTask: true, partWaiting: waiting },
      workOrder: { status: 'WAITING_PART' },
    });
    await expect(svc.arrived(REQ_ID, ACTOR)).rejects.toThrow('Este material tem uma compra a caminho: registre a chegada em Compra chegou, na Agenda de reposição.');
    expect(prisma.material.update).not.toHaveBeenCalled();
    expect(prisma.materialRequest.updateMany).not.toHaveBeenCalled();
    expect(request.status).toBe('WAITING_PART');
    expect(workOrder.status).toBe('WAITING_PART');
    // A consulta olha só a compra em aberto deste material.
    expect(prisma.materialPurchase.findMany.mock.calls[0][0].where).toEqual({ materialId: { in: [MAT_ID] }, status: 'OPEN' });
  });

  it('sem compra registrada, "Peça chegou" continua somando o saldo (também no pedido sem prazo)', async () => {
    const { svc, prisma, request } = build({ stock: 1, request: { status: 'REQUESTED', blocksTask: true } });
    await svc.arrived(REQ_ID, ACTOR);
    expect(prisma.material.update).toHaveBeenCalledWith({ where: { id: MAT_ID }, data: { stockQty: { increment: 2 } } });
    expect(request.status).toBe('SEPARATED');
  });

  it('banco ainda sem a tabela de compras (P2021): "Peça chegou" funciona como sempre', async () => {
    const { svc, prisma, request } = build({ noPurchaseTable: true, request: { status: 'WAITING_PART', blocksTask: true, partWaiting: waiting }, workOrder: { status: 'WAITING_PART' } });
    await svc.arrived(REQ_ID, ACTOR);
    expect(prisma.material.update).toHaveBeenCalledWith({ where: { id: MAT_ID }, data: { stockQty: { increment: 2 } } });
    expect(request.status).toBe('SEPARATED');
  });

  it('a peça a retirar não falta no almoxarifado', async () => {
    const { svc } = build({ request: { status: 'REQUESTED', blocksTask: false } });
    await expect(svc.arrived(REQ_ID, ACTOR)).rejects.toThrow('Este material está a retirar: não falta no almoxarifado');
  });

  it('o pedido já separado não chega de novo', async () => {
    const { svc, prisma } = build({ request: { status: 'SEPARATED', blocksTask: true } });
    await expect(svc.arrived(REQ_ID, ACTOR)).rejects.toThrow('A chegada vale para o material em falta, ainda não separado');
    expect(prisma.material.update).not.toHaveBeenCalled();
  });

  it('dois toques ao mesmo tempo não somam o saldo duas vezes', async () => {
    const { svc, prisma, request } = build({ request: { status: 'REQUESTED', blocksTask: true } });
    prisma.materialRequest.updateMany.mockImplementationOnce(() => Promise.resolve({ count: 0 }));
    await expect(svc.arrived(REQ_ID, ACTOR)).rejects.toThrow('Esta solicitação acabou de mudar: atualize a tela');
    expect(prisma.material.update).not.toHaveBeenCalled();
    expect(request.status).toBe('REQUESTED');
  });
});

describe('Peça de passo da preventiva encaixada (OS ligada)', () => {
  const late = { reasonCodeId: 'r1', expectedAt: new Date('2026-12-10T12:00:00.000Z') };
  const ofLinked = { workOrderId: LINKED_ID };

  it('em falta: a OS que segura o carro passa a aguardar peça, com o relógio dela; a ligada acompanha', async () => {
    const { svc, workOrder, linked, downtime, prisma } = build({ linked: {}, request: ofLinked, task: { workOrderId: LINKED_ID } });
    await svc.waitForPart(REQ_ID, late, ACTOR);
    expect(workOrder.status).toBe('WAITING_PART');
    expect(linked!.status).toBe('WAITING_PART');
    expect(downtime.switchCause).toHaveBeenCalledWith(expect.anything(), WO_ID, 'MATERIAL');
    expect(downtime.switchCause).not.toHaveBeenCalledWith(expect.anything(), LINKED_ID, expect.anything());
    expect(prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: 'car' }, data: { status: 'AWAITING_PART' } });
  });

  it('a peça chega e nada mais do grupo espera: a ligada e a origem voltam para a execução', async () => {
    const { svc, workOrder, linked, downtime, prisma } = build({
      stock: 2,
      linked: { status: 'WAITING_PART' },
      request: { ...ofLinked, blocksTask: true, status: 'SEPARATED', separatedAt: new Date() },
      workOrder: { status: 'WAITING_PART' },
    });
    await svc.deliver(REQ_ID, { receivedByName: 'João da Silva' }, ACTOR);
    expect(linked!.status).toBe('IN_PROGRESS');
    expect(workOrder.status).toBe('IN_PROGRESS');
    // A contagem de peça em falta vale para o grupo: a origem e as ligadas abertas.
    expect(prisma.materialRequest.count).toHaveBeenCalledWith({ where: { workOrderId: { in: [WO_ID, LINKED_ID] }, status: 'WAITING_PART' } });
    expect(downtime.switchCause).toHaveBeenCalledWith(expect.anything(), WO_ID, 'EXECUTION');
  });

  it('a peça da ligada chega, mas a corretiva ainda espera outra: só a ligada volta a andar', async () => {
    const { svc, workOrder, linked, downtime, prisma } = build({
      stock: 2,
      linked: { status: 'WAITING_PART' },
      request: { ...ofLinked, blocksTask: true, status: 'SEPARATED', separatedAt: new Date() },
      workOrder: { status: 'WAITING_PART' },
    });
    // Outro pedido da origem segue em falta.
    prisma.materialRequest.count.mockImplementation(({ where }: { where: { workOrderId: unknown } }) =>
      Promise.resolve(typeof where.workOrderId === 'string' ? 0 : 1),
    );
    await svc.deliver(REQ_ID, { receivedByName: 'João da Silva' }, ACTOR);
    expect(linked!.status).toBe('IN_PROGRESS');
    expect(workOrder.status).toBe('WAITING_PART');
    expect(downtime.switchCause).not.toHaveBeenCalled();
  });
});

describe('Separar não registra a chegada de peça em falta', () => {
  it('o pedido aguardando peça é recusado: a chegada é pelo "Material chegou"', async () => {
    const { svc } = build({ stock: 5, request: { status: 'WAITING_PART', blocksTask: true, partWaiting: { id: 'pw-1', resolvedAt: null } } });
    await expect(svc.separate(REQ_ID, {}, ACTOR)).rejects.toThrow('Sem saldo livre: registre a chegada da peça em "Material chegou"');
  });

  it('sem saldo livre (o resto reservado por outros pedidos) também é recusado', async () => {
    const { svc } = build({ stock: 3, held: 2, request: { status: 'REQUESTED', blocksTask: true } });
    await expect(svc.separate(REQ_ID, {}, ACTOR)).rejects.toThrow('Sem saldo livre');
  });

  it('o saldo que um kit de preventiva já separado segura não separa o pedido', async () => {
    const { svc, request } = build({ stock: 5, kitHeld: 4, request: { status: 'REQUESTED', blocksTask: true } });
    await expect(svc.separate(REQ_ID, {}, ACTOR)).rejects.toThrow('Sem saldo livre');
    expect(request.status).toBe('REQUESTED');
  });

  it('com saldo livre, separa como antes', async () => {
    const { svc, request } = build({ stock: 5, request: { status: 'REQUESTED', blocksTask: true } });
    await svc.separate(REQ_ID, {}, ACTOR);
    expect(request.status).toBe('SEPARATED');
  });
});
