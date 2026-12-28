import { requestMaterialSchema, triageSchema, materialRequestLabel, isAwaitingWithdrawal } from '@app/shared';
import { attachEventMaterials, cancelEventMaterials, createMaterialRequestInTx } from './material-request';

const MAT = '11111111-1111-4111-8111-111111111111';
const EV = '22222222-2222-4222-8222-222222222222';
const TASK = '33333333-3333-4333-8333-333333333333';
const WO = '44444444-4444-4444-8444-444444444444';

/** Transação em memória: só o que as funções de pedido usam. */
function tx(scene: {
  stock?: number;
  held?: number;
  /** Quanto um kit de preventiva já separado (e ainda não entregue) segura do material. */
  kitHeld?: number;
  workOrder?: { eventId: string | null; status: string; tasks: { id: string; code: string; status: string }[] } | null;
  pending?: { id: string; status: string; blocksTask: boolean }[];
}) {
  return {
    material: { findUnique: jest.fn().mockResolvedValue({ id: MAT, isActive: true, stockQty: scene.stock ?? 0 }) },
    materialRequest: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: scene.held ?? 0 } }),
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'mr-1', ...data })),
      findMany: jest.fn().mockResolvedValue(scene.pending ?? []),
      updateMany: jest.fn().mockResolvedValue({ count: (scene.pending ?? []).length }),
    },
    kitSeparation: {
      findMany: jest.fn().mockResolvedValue(scene.kitHeld ? [{ id: 'sep-1', kit: { items: [{ materialId: MAT, quantity: scene.kitHeld }] } }] : []),
    },
    workOrder: { findUnique: jest.fn().mockResolvedValue(scene.workOrder ?? null) },
    workOrderTask: { update: jest.fn().mockResolvedValue({}) },
    partWaiting: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
  };
}
type Tx = Parameters<typeof createMaterialRequestInTx>[0];

describe('Pedido na triagem: nasce preso à falha', () => {
  it('com saldo: fica com a falha, sem OS e sem travar serviço nenhum', async () => {
    const t = tx({ stock: 5 });
    const r = await createMaterialRequestInTx(t as unknown as Tx, { materialId: MAT, quantity: 2, eventId: EV, actorId: 'u' });
    expect(r.blocksTask).toBe(false);
    expect(t.materialRequest.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ eventId: EV, workOrderId: null, workOrderTaskId: null, blocksTask: false }),
    });
    expect(t.workOrderTask.update).not.toHaveBeenCalled();
  });

  it('sem saldo livre (o resto reservado): grava que vai travar o serviço, mas ainda não há serviço', async () => {
    const t = tx({ stock: 3, held: 2 });
    const r = await createMaterialRequestInTx(t as unknown as Tx, { materialId: MAT, quantity: 2, eventId: EV, actorId: 'u' });
    expect(r.blocksTask).toBe(true);
    expect(t.workOrderTask.update).not.toHaveBeenCalled();
  });

  it('o que um kit de preventiva já separado segura não é saldo livre: o pedido trava', async () => {
    const t = tx({ stock: 5, kitHeld: 4 });
    const r = await createMaterialRequestInTx(t as unknown as Tx, { materialId: MAT, quantity: 2, eventId: EV, actorId: 'u' });
    expect(r.blocksTask).toBe(true);
    // Só o kit separado de parada em aberto segura: entregue, cancelado ou de parada encerrada não.
    expect(t.kitSeparation.findMany.mock.calls[0]![0].where).toEqual({
      status: 'SEPARATED',
      scheduledMaintenance: { status: { in: ['PLANNED', 'CONFIRMED', 'IN_EXECUTION'] } },
    });
  });

  it('pela sub-OS, sem saldo: trava o serviço como antes', async () => {
    const t = tx({ stock: 0 });
    await createMaterialRequestInTx(t as unknown as Tx, { materialId: MAT, quantity: 1, workOrderId: WO, workOrderTaskId: TASK, actorId: 'u' });
    expect(t.workOrderTask.update).toHaveBeenCalledWith({ where: { id: TASK }, data: { status: 'BLOCKED_BY_MATERIAL' } });
  });

  it('material desativado é recusado', async () => {
    const t = tx({});
    t.material.findUnique.mockResolvedValue({ id: MAT, isActive: false, stockQty: 9 });
    await expect(createMaterialRequestInTx(t as unknown as Tx, { materialId: MAT, quantity: 1, eventId: EV, actorId: 'u' })).rejects.toThrow('Material inválido');
  });
});

describe('A OS da falha abriu: as peças passam para ela', () => {
  const tasks = [{ id: TASK, code: 'S01', status: 'PENDING' }];

  it('vão para o S01; a sem saldo trava o serviço', async () => {
    const t = tx({ workOrder: { eventId: EV, status: 'OPEN', tasks }, pending: [{ id: 'a', status: 'REQUESTED', blocksTask: true }, { id: 'b', status: 'SEPARATED', blocksTask: false }] });
    const r = await attachEventMaterials(t as unknown as Tx, WO);
    expect(t.materialRequest.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['a', 'b'] } }, data: { workOrderId: WO, workOrderTaskId: TASK } });
    expect(t.workOrderTask.update).toHaveBeenCalledWith({ where: { id: TASK }, data: { status: 'BLOCKED_BY_MATERIAL' } });
    expect(r).toEqual({ ids: ['a', 'b'], workOrderTaskId: TASK, blockedTask: true, waitingPart: false });
  });

  it('só com saldo: passam sem travar o serviço', async () => {
    const t = tx({ workOrder: { eventId: EV, status: 'OPEN', tasks }, pending: [{ id: 'a', status: 'REQUESTED', blocksTask: false }] });
    const r = await attachEventMaterials(t as unknown as Tx, WO);
    expect(t.workOrderTask.update).not.toHaveBeenCalled();
    expect(r.blockedTask).toBe(false);
  });

  it('a peça já em falta avisa que a OS nasce aguardando peça', async () => {
    const t = tx({ workOrder: { eventId: EV, status: 'OPEN', tasks }, pending: [{ id: 'a', status: 'WAITING_PART', blocksTask: true }] });
    expect((await attachEventMaterials(t as unknown as Tx, WO)).waitingPart).toBe(true);
  });

  it('só pega pedidos abertos da falha, sem OS ou sem serviço nesta OS', async () => {
    const t = tx({ workOrder: { eventId: EV, status: 'OPEN', tasks }, pending: [] });
    await attachEventMaterials(t as unknown as Tx, WO);
    expect(t.materialRequest.findMany).toHaveBeenCalledWith({
      where: { eventId: EV, status: { in: ['REQUESTED', 'SEPARATED', 'WAITING_PART'] }, OR: [{ workOrderId: null }, { workOrderId: WO, workOrderTaskId: null }] },
      select: { id: true, status: true, blocksTask: true },
    });
    expect(t.materialRequest.updateMany).not.toHaveBeenCalled();
  });

  it('OS ainda sem serviço: a peça passa para a OS e ganha o serviço depois', async () => {
    const t = tx({ workOrder: { eventId: EV, status: 'OPEN', tasks: [] }, pending: [{ id: 'a', status: 'REQUESTED', blocksTask: true }] });
    const r = await attachEventMaterials(t as unknown as Tx, WO);
    expect(t.materialRequest.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['a'] } }, data: { workOrderId: WO, workOrderTaskId: null } });
    expect(t.workOrderTask.update).not.toHaveBeenCalled();
    expect(r.workOrderTaskId).toBeNull();
  });

  it('S01 concluído: usa o primeiro serviço aberto', async () => {
    const t = tx({
      workOrder: { eventId: EV, status: 'IN_PROGRESS', tasks: [{ id: 's1', code: 'S01', status: 'DONE' }, { id: 's2', code: 'S02', status: 'PENDING' }] },
      pending: [{ id: 'a', status: 'REQUESTED', blocksTask: false }],
    });
    expect((await attachEventMaterials(t as unknown as Tx, WO)).workOrderTaskId).toBe('s2');
  });

  it('OS sem falha, liberada ou cancelada: não mexe em pedido nenhum', async () => {
    for (const workOrder of [{ eventId: null, status: 'OPEN', tasks }, { eventId: EV, status: 'RELEASED', tasks }, { eventId: EV, status: 'CANCELLED', tasks }]) {
      const t = tx({ workOrder, pending: [{ id: 'a', status: 'REQUESTED', blocksTask: true }] });
      expect((await attachEventMaterials(t as unknown as Tx, WO)).ids).toEqual([]);
      expect(t.materialRequest.findMany).not.toHaveBeenCalled();
    }
  });
});

describe('Falha encerrada sem OS: as peças presas a ela são canceladas', () => {
  it('cancela os pedidos abertos e encerra a espera de peça', async () => {
    const t = tx({ pending: [{ id: 'a', status: 'REQUESTED', blocksTask: true }, { id: 'b', status: 'WAITING_PART', blocksTask: true }] });
    const now = new Date('2026-12-14T12:00:00Z');
    expect(await cancelEventMaterials(t as unknown as Tx, EV, now)).toEqual(['a', 'b']);
    expect(t.materialRequest.findMany).toHaveBeenCalledWith({
      where: { eventId: EV, workOrderId: null, status: { in: ['REQUESTED', 'SEPARATED', 'WAITING_PART'] } },
      select: { id: true },
    });
    expect(t.partWaiting.updateMany).toHaveBeenCalledWith({ where: { materialRequestId: { in: ['a', 'b'] }, resolvedAt: null }, data: { resolvedAt: now } });
    expect(t.materialRequest.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['a', 'b'] } }, data: { status: 'CANCELLED' } });
  });

  it('sem pedido preso à falha: não faz nada', async () => {
    const t = tx({ pending: [] });
    expect(await cancelEventMaterials(t as unknown as Tx, EV)).toEqual([]);
    expect(t.materialRequest.updateMany).not.toHaveBeenCalled();
  });
});

describe('Contratos do pedido pela falha', () => {
  it('pedido aceita a sub-OS ou a falha, nunca os dois nem nenhum', () => {
    expect(requestMaterialSchema.safeParse({ workOrderTaskId: TASK, materialId: MAT, quantity: 1 }).success).toBe(true);
    expect(requestMaterialSchema.safeParse({ eventId: EV, materialId: MAT, quantity: 1 }).success).toBe(true);
    expect(requestMaterialSchema.safeParse({ workOrderTaskId: TASK, eventId: EV, materialId: MAT, quantity: 1 }).success).toBe(false);
    const none = requestMaterialSchema.safeParse({ materialId: MAT, quantity: 1 });
    expect(none.success).toBe(false);
    expect(none.success ? '' : none.error.issues[0]?.message).toBe('Informe o serviço da OS ou a falha');
  });

  it('triagem com peças: opcional, sem repetir a mesma peça', () => {
    const base = { destination: 'RECALL' };
    expect(triageSchema.safeParse(base).success).toBe(true);
    expect(triageSchema.safeParse({ ...base, materials: [{ materialId: MAT, quantity: 2 }] }).success).toBe(true);
    expect(triageSchema.safeParse({ ...base, materials: [{ materialId: MAT, quantity: 0 }] }).success).toBe(false);
    expect(triageSchema.safeParse({ ...base, materials: [{ materialId: MAT, quantity: 1 }, { materialId: MAT, quantity: 1 }] }).success).toBe(false);
  });

  it('pedido com saldo ainda sem OS: "Aguarda a OS", nunca "A retirar"', () => {
    const early = { status: 'SEPARATED' as const, blocksTask: false, workOrderId: null, eventId: EV };
    expect(materialRequestLabel(early)).toBe('Aguarda a OS');
    expect(isAwaitingWithdrawal(early)).toBe(false);
    const onOs = { ...early, workOrderId: WO };
    expect(materialRequestLabel(onOs)).toBe('A retirar');
    expect(isAwaitingWithdrawal(onOs)).toBe(true);
    expect(materialRequestLabel({ status: 'WAITING_PART' as const, blocksTask: true, workOrderId: null, eventId: EV })).toBe('Aguardando peça');
  });
});
