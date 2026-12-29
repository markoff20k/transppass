import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { UserRole } from '@app/shared';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { MaterialsController } from './materials.controller';
import { MaterialsService } from './materials.service';
import { PARTIAL_ACTION } from './partial-delivery';

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const WO_ID = '44444444-4444-4444-8444-444444444444';
const MAT_ID = '66666666-6666-4666-8666-666666666666';
const REQ_ID = '77777777-7777-4777-8777-777777777777';
const OTHER_ID = '55555555-5555-4555-8555-555555555555';
const ACTOR = '88888888-8888-4888-8888-888888888888';
const ASKER = '33333333-3333-4333-8333-333333333333';
const ASKED_AT = new Date('2026-12-27T09:15:00.000Z');

type Row = Record<string, any>;

interface Scene {
  stock?: number;
  /** O pedido que recebe a entrega parcial. */
  request?: Row;
  /** Outros pedidos em aberto do mesmo material. */
  others?: Row[];
  /** Quanto um kit de preventiva já separado (de outra parada) segura do material. */
  kitHeld?: number;
  isSerialized?: boolean;
  /** Trilha que já existia (parcial de parcial). */
  audits?: Row[];
}

const statusIn = (r: Row, cond: unknown) =>
  cond === undefined || (typeof cond === 'object' && cond !== null && 'in' in cond ? (cond as { in: string[] }).in.includes(r.status) : r.status === cond);

/** Prisma de mentira: os pedidos, o material, o serviço e a trilha em memória. */
function build(scene: Scene = {}) {
  const material: Row = { id: MAT_ID, code: 'M-001', description: 'Lona de freio', unit: 'un', isActive: true, isSerialized: scene.isSerialized ?? false, stockQty: scene.stock ?? 4 };
  const task: Row = { id: TASK_ID, workOrderId: WO_ID, status: 'BLOCKED_BY_MATERIAL', startedAt: new Date() };
  const workOrder: Row = { id: WO_ID, code: 'OS-2026-000042', status: 'IN_PROGRESS', vehicleId: 'car', vehicle: { code: '759', ccoPrefix: '81759' }, originWorkOrderId: null };
  const requests: Row[] = [
    {
      id: REQ_ID,
      materialId: MAT_ID,
      workOrderId: WO_ID,
      workOrderTaskId: TASK_ID,
      eventId: null,
      quantity: 5,
      status: 'REQUESTED',
      blocksTask: true,
      requestedById: ASKER,
      requestedAt: ASKED_AT,
      separatedAt: null,
      serialNumber: null,
      ...scene.request,
    },
    ...(scene.others ?? []).map((o, i) => ({ id: `${OTHER_ID.slice(0, -1)}${i}`, materialId: MAT_ID, workOrderId: WO_ID, workOrderTaskId: TASK_ID, status: 'REQUESTED', blocksTask: true, requestedAt: ASKED_AT, ...o })),
  ];
  const audits: Row[] = [...(scene.audits ?? [])];
  let seq = 0;
  const full = (r: Row | undefined) => (r ? { ...r, material, partWaiting: null, workOrder, event: null } : null);

  const models = {
    materialRequest: {
      findUnique: jest.fn(({ where }: { where: Row }) => Promise.resolve(full(requests.find((r) => r.id === where.id)))),
      updateMany: jest.fn(({ where, data }: { where: Row; data: Row }) => {
        const hit = requests.filter((r) => r.id === where.id && statusIn(r, where.status));
        hit.forEach((r) => Object.assign(r, data));
        return Promise.resolve({ count: hit.length });
      }),
      create: jest.fn(({ data }: { data: Row }) => {
        const row = { id: `rest-${++seq}`, status: 'REQUESTED', ...data };
        requests.push(row);
        return Promise.resolve(row);
      }),
      // Os pedidos à frente (heldAheadWhere): os outros em aberto, menos os mais novos que também esperam saldo.
      aggregate: jest.fn(({ where }: { where: Row }) => {
        const younger = (r: Row) => where.NOT && r.status === where.NOT.status && r.blocksTask === where.NOT.blocksTask && r.requestedAt > where.NOT.requestedAt.gt;
        const hit = requests.filter((r) => r.id !== where.id.not && statusIn(r, where.status) && !younger(r));
        return Promise.resolve({ _sum: { quantity: hit.length ? hit.reduce((t, r) => t + Number(r.quantity), 0) : null } });
      }),
      count: jest.fn(({ where }: { where: Row }) =>
        Promise.resolve(
          requests.filter(
            (r) =>
              statusIn(r, where.status) &&
              (where.workOrderTaskId === undefined || r.workOrderTaskId === where.workOrderTaskId) &&
              (where.blocksTask === undefined || r.blocksTask === where.blocksTask),
          ).length,
        ),
      ),
    },
    material: {
      findMany: jest.fn(() => Promise.resolve([material])),
      findUnique: jest.fn(() => Promise.resolve(material)),
      update: jest.fn(({ data }: { data: Row }) => {
        Object.assign(material, data);
        return Promise.resolve({});
      }),
    },
    kitSeparation: {
      findMany: jest.fn().mockResolvedValue(scene.kitHeld ? [{ id: 'sep-outra-parada', kit: { items: [{ materialId: MAT_ID, quantity: scene.kitHeld }] } }] : []),
    },
    auditLog: {
      create: jest.fn(({ data }: { data: Row }) => {
        audits.push(data);
        return Promise.resolve(data);
      }),
      findMany: jest.fn(({ where }: { where: Row }) =>
        Promise.resolve(audits.filter((a) => a.action === where.action && a.entity === where.entity && (where.entityId.in as string[]).includes(a.entityId))),
      ),
    },
    workOrderTask: {
      findUnique: jest.fn(() => Promise.resolve(task)),
      update: jest.fn(({ data }: { data: Row }) => {
        Object.assign(task, data);
        return Promise.resolve({});
      }),
    },
    workOrder: {
      findUnique: jest.fn(() => Promise.resolve(workOrder)),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    queueEntry: { findFirst: jest.fn().mockResolvedValue({ status: 'IN_SERVICE' }) },
    materialPurchase: { findMany: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const prisma = { ...models, $transaction: (fn: (tx: unknown) => unknown) => fn(prisma) } as Row;
  const audit = {
    write: jest.fn((input: Row) => {
      audits.push(input);
      return Promise.resolve(undefined);
    }),
  };
  const downtime = { switchCause: jest.fn().mockResolvedValue(undefined) };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined), notifyMany: jest.fn().mockResolvedValue([]) };
  const svc = new MaterialsService(prisma as never, audit as never, downtime as never, notifications as never);
  jest.spyOn(svc, 'findOne').mockImplementation((id: string) => Promise.resolve({ id } as never));
  return { svc, models, requests, audits, material, task, workOrder, downtime };
}

const BODY = { receivedByName: 'Carlos Mecânico' };

describe('Entrega parcial: o saldo livre cobre só uma parte do pedido', () => {
  it('pediu 5 com 4 no saldo: entrega 4, o pedido original fica entregue com 4 e nasce o restante de 1', async () => {
    const { svc, requests, material, task, audits, models } = build({ stock: 4 });
    const out = await svc.deliverPartial(REQ_ID, BODY, ACTOR);

    // O original vale o que saiu e é uma entrega comum.
    const original = requests.find((r) => r.id === REQ_ID)!;
    expect(original).toMatchObject({ status: 'DELIVERED', quantity: 4, receivedByName: 'Carlos Mecânico', deliveredById: ACTOR, separatedById: ACTOR });
    expect(original.deliveredAt).toBeInstanceOf(Date);
    expect(material.stockQty).toBe(0);

    // O restante: mesmo serviço, OS, solicitante e data do pedido; segura o serviço.
    const rest = requests.find((r) => r.id !== REQ_ID)!;
    expect(rest).toMatchObject({
      status: 'REQUESTED',
      quantity: 1,
      blocksTask: true,
      materialId: MAT_ID,
      workOrderId: WO_ID,
      workOrderTaskId: TASK_ID,
      eventId: null,
      requestedById: ASKER,
      requestedAt: ASKED_AT,
    });
    expect(out).toEqual({ id: rest.id });

    // O serviço continua aguardando material enquanto o restante está em aberto.
    expect(task.status).toBe('BLOCKED_BY_MATERIAL');
    expect(models.workOrderTask.update).not.toHaveBeenCalled();

    // O vínculo fica na trilha, no pedido que nasceu, e a entrega tem a trilha de sempre.
    expect(audits.find((a) => a.action === PARTIAL_ACTION)).toMatchObject({
      actorId: ACTOR,
      entity: 'MaterialRequest',
      entityId: rest.id,
      after: { originalId: REQ_ID, deliveredQty: 4, remainingQty: 1, totalQty: 5, deliveredTotal: 4 },
    });
    expect(audits.find((a) => a.action === 'material.deliver')).toMatchObject({
      entityId: REQ_ID,
      before: { quantity: 5 },
      after: { receivedByName: 'Carlos Mecânico', quantity: 4, partial: true, remainderId: rest.id, remainingQty: 1 },
    });
    // A conta do saldo é feita com o material travado.
    expect(models.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('dá para entregar menos que o saldo livre', async () => {
    const { svc, requests, material } = build({ stock: 4 });
    await svc.deliverPartial(REQ_ID, { ...BODY, quantity: 2 }, ACTOR);
    expect(requests.find((r) => r.id === REQ_ID)).toMatchObject({ status: 'DELIVERED', quantity: 2 });
    expect(requests.find((r) => r.id !== REQ_ID)).toMatchObject({ status: 'REQUESTED', quantity: 3 });
    expect(material.stockQty).toBe(2);
  });

  it('não entrega mais do que o saldo livre', async () => {
    const { svc, requests, material } = build({ stock: 4 });
    await expect(svc.deliverPartial(REQ_ID, { ...BODY, quantity: 4.5 }, ACTOR)).rejects.toThrow(new BadRequestException('O saldo livre é 4: não dá para entregar 4,5'));
    expect(requests).toHaveLength(1);
    expect(material.stockQty).toBe(4);
  });

  it('o saldo cobre o pedido inteiro: recusa e manda separar', async () => {
    const { svc, requests, material } = build({ stock: 5 });
    await expect(svc.deliverPartial(REQ_ID, BODY, ACTOR)).rejects.toThrow(new BadRequestException('O saldo cobre o pedido inteiro: use Separar'));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ status: 'REQUESTED', quantity: 5 });
    expect(material.stockQty).toBe(5);
  });

  it('saldo zero: recusa', async () => {
    const { svc, requests } = build({ stock: 0 });
    await expect(svc.deliverPartial(REQ_ID, BODY, ACTOR)).rejects.toThrow(new BadRequestException('Sem saldo livre para entregar'));
    expect(requests).toHaveLength(1);
    expect(requests[0]!.status).toBe('REQUESTED');
  });

  it('o saldo que outro pedido em aberto reservou não sai', async () => {
    // 4 no saldo, 3 separados para outro pedido: só 1 livre.
    const { svc, requests, material } = build({ stock: 4, others: [{ quantity: 3, status: 'SEPARATED' }] });
    await svc.deliverPartial(REQ_ID, BODY, ACTOR);
    expect(requests.find((r) => r.id === REQ_ID)).toMatchObject({ status: 'DELIVERED', quantity: 1 });
    expect(requests.find((r) => String(r.id).startsWith('rest-'))).toMatchObject({ quantity: 4 });
    expect(material.stockQty).toBe(3);
  });

  it('dois pedidos sem saldo não se anulam: o saldo sai para o mais antigo, o mais novo espera', async () => {
    const LATER = new Date(ASKED_AT.getTime() + 60_000);
    const EARLIER = new Date(ASKED_AT.getTime() - 60_000);
    // 4 no saldo, este pedido de 5 e outro de 5 feito depois: os 4 saem para este.
    const older = build({ stock: 4, others: [{ quantity: 5, requestedAt: LATER }] });
    await older.svc.deliverPartial(REQ_ID, BODY, ACTOR);
    expect(older.requests.find((r) => r.id === REQ_ID)).toMatchObject({ status: 'DELIVERED', quantity: 4 });
    expect(older.material.stockQty).toBe(0);

    // O outro foi feito antes: o saldo é dele, este não leva nada.
    const younger = build({ stock: 4, others: [{ quantity: 5, requestedAt: EARLIER }] });
    await expect(younger.svc.deliverPartial(REQ_ID, BODY, ACTOR)).rejects.toThrow(new BadRequestException('Sem saldo livre para entregar'));
    expect(younger.material.stockQty).toBe(4);

    // A peça "a retirar" feita depois já tem o saldo dela: reserva sempre.
    const withdrawal = build({ stock: 4, others: [{ quantity: 3, blocksTask: false, requestedAt: LATER }] });
    await withdrawal.svc.deliverPartial(REQ_ID, BODY, ACTOR);
    expect(withdrawal.requests.find((r) => r.id === REQ_ID)).toMatchObject({ status: 'DELIVERED', quantity: 1 });
    expect(withdrawal.material.stockQty).toBe(3);
  });

  it('o kit separado de outra parada reserva o saldo: o que é dele não é entregue', async () => {
    // 4 no saldo, 4 no kit já separado: nada livre.
    const all = build({ stock: 4, kitHeld: 4 });
    await expect(all.svc.deliverPartial(REQ_ID, BODY, ACTOR)).rejects.toThrow(new BadRequestException('Sem saldo livre para entregar'));
    expect(all.material.stockQty).toBe(4);
    expect(all.requests).toHaveLength(1);

    // 4 no saldo, 3 no kit: sai só 1, e pedir os 4 é recusado.
    const some = build({ stock: 4, kitHeld: 3 });
    await expect(some.svc.deliverPartial(REQ_ID, { ...BODY, quantity: 4 }, ACTOR)).rejects.toThrow(new BadRequestException('O saldo livre é 1: não dá para entregar 4'));
    await some.svc.deliverPartial(REQ_ID, BODY, ACTOR);
    expect(some.requests.find((r) => r.id === REQ_ID)).toMatchObject({ status: 'DELIVERED', quantity: 1 });
    expect(some.material.stockQty).toBe(3);
  });

  it('dois cliques juntos: só um passa, o saldo baixa uma vez e nasce um restante só', async () => {
    const { svc, requests, material, audits } = build({ stock: 4 });
    const results = await Promise.allSettled([svc.deliverPartial(REQ_ID, BODY, ACTOR), svc.deliverPartial(REQ_ID, BODY, ACTOR)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(failed.reason).toBeInstanceOf(BadRequestException);
    expect(requests).toHaveLength(2);
    expect(material.stockQty).toBe(0);
    expect(audits.filter((a) => a.action === PARTIAL_ACTION)).toHaveLength(1);
  });

  it('o segundo clique, depois do primeiro, encontra o pedido entregue', async () => {
    const { svc, requests } = build({ stock: 4 });
    await svc.deliverPartial(REQ_ID, BODY, ACTOR);
    await expect(svc.deliverPartial(REQ_ID, BODY, ACTOR)).rejects.toThrow(new BadRequestException('Esta solicitação já foi entregue'));
    expect(requests).toHaveLength(2);
  });

  it('parcial do restante: a trilha soma o que já tinha saído', async () => {
    // Pediu 8, saíram 5; do restante de 3 chegam 2.
    const { svc, audits, requests } = build({
      stock: 2,
      request: { quantity: 3 },
      audits: [{ action: PARTIAL_ACTION, entity: 'MaterialRequest', entityId: REQ_ID, after: { originalId: 'primeiro', deliveredQty: 5, remainingQty: 3, totalQty: 8, deliveredTotal: 5 } }],
    });
    await svc.deliverPartial(REQ_ID, BODY, ACTOR);
    const rest = requests.find((r) => r.id !== REQ_ID)!;
    expect(audits.find((a) => a.entityId === rest.id && a.action === PARTIAL_ACTION)!.after).toEqual({ originalId: REQ_ID, deliveredQty: 2, remainingQty: 1, totalQty: 8, deliveredTotal: 7 });
  });

  it('peça com número de série pede o número, como a entrega comum', async () => {
    const { svc, requests, material } = build({ stock: 1, request: { quantity: 2 }, isSerialized: true });
    await expect(svc.deliverPartial(REQ_ID, BODY, ACTOR)).rejects.toThrow('número de série');
    expect(requests).toHaveLength(1);
    expect(material.stockQty).toBe(1);
    await svc.deliverPartial(REQ_ID, { ...BODY, serialNumber: 'SN-123' }, ACTOR);
    expect(requests.find((r) => r.id === REQ_ID)).toMatchObject({ status: 'DELIVERED', quantity: 1, serialNumber: 'SN-123' });
    // O restante recebe a série dele na entrega dele.
    expect(requests.find((r) => r.id !== REQ_ID)!.serialNumber).toBeUndefined();
  });

  it('só vale para o pedido que segura o serviço, com OS e ainda sem prazo', async () => {
    await expect(build({ request: { blocksTask: false } }).svc.deliverPartial(REQ_ID, BODY, ACTOR)).rejects.toThrow('Este material está a retirar: registre a retirada inteira');
    await expect(build({ request: { workOrderId: null, eventId: 'falha' } }).svc.deliverPartial(REQ_ID, BODY, ACTOR)).rejects.toThrow('A peça é entregue quando a OS da falha abrir');
    await expect(build({ request: { status: 'WAITING_PART' } }).svc.deliverPartial(REQ_ID, BODY, ACTOR)).rejects.toThrow('Este pedido já tem prazo informado: registre a chegada em "Peça chegou"');
    await expect(build({ request: { status: 'SEPARATED' } }).svc.deliverPartial(REQ_ID, BODY, ACTOR)).rejects.toThrow('Este pedido já foi separado inteiro: use Entregar na valeta');
    await expect(build({ request: { status: 'CANCELLED' } }).svc.deliverPartial(REQ_ID, BODY, ACTOR)).rejects.toThrow('Esta solicitação foi cancelada');
  });

  it('só o Almoxarifado e o administrador entregam', () => {
    expect(Reflect.getMetadata(ROLES_KEY, MaterialsController.prototype.deliverPartial)).toEqual([UserRole.ADMIN, UserRole.ESTOQUE]);
  });
});

describe('A linha da fila diz que o pedido é o restante de uma entrega parcial', () => {
  it('a lista lê o vínculo da trilha e devolve o total pedido e o que já saiu', async () => {
    const row = {
      id: 'rest-1',
      status: 'REQUESTED',
      materialId: MAT_ID,
      quantity: 1,
      blocksTask: true,
      serialNumber: null,
      workOrderId: WO_ID,
      workOrderTaskId: null,
      eventId: null,
      requestedById: ASKER,
      requestedAt: ASKED_AT,
      separatedAt: null,
      deliveredAt: null,
      receivedByName: null,
      partWaiting: null,
      material: { code: 'M-001', description: 'Lona de freio', isSerialized: false, stockQty: 4 },
      workOrder: { code: 'OS-2026-000042', type: 'CORRECTIVE', vehicle: { code: '759' } },
      workOrderTask: null,
      event: null,
    };
    // Outro pedido do mesmo material, feito depois e também sem saldo: não reserva à frente do mais antigo.
    const plain = { ...row, id: 'comum', quantity: 5, requestedAt: new Date(ASKED_AT.getTime() + 60_000) };
    const prisma = {
      materialRequest: { findMany: jest.fn().mockResolvedValue([row, plain]) },
      kitSeparation: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      materialPurchase: { findMany: jest.fn().mockResolvedValue([]) },
      auditLog: {
        findMany: jest.fn().mockResolvedValue([{ entityId: 'rest-1', after: { originalId: REQ_ID, deliveredQty: 4, remainingQty: 1, totalQty: 5, deliveredTotal: 4 } }]),
      },
    };
    const svc = new MaterialsService(prisma as never, {} as never, {} as never, {} as never);
    const rows = await svc.list({ onlyPending: true });
    expect(prisma.auditLog.findMany.mock.calls[0]![0].where).toEqual({ entity: 'MaterialRequest', entityId: { in: ['rest-1', 'comum'] }, action: PARTIAL_ACTION });
    expect(rows[0]!.partial).toEqual({ totalQty: 5, deliveredQty: 4 });
    expect(rows[1]!.partial).toBeNull();
    // A fila mostra o saldo livre de cada um pela ordem: 4 para o mais antigo, 3 (4 - 1) para o mais novo.
    expect(rows[0]!.availableQty).toBe(4);
    expect(rows[1]!.availableQty).toBe(3);
  });
});
