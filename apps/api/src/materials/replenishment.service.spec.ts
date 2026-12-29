import 'reflect-metadata';
import { ReplenishmentService, isMissingTable } from './replenishment.service';

const MAT = '66666666-6666-4666-8666-666666666666';
const PURCHASE = '77777777-7777-4777-8777-777777777777';
const ACTOR = '88888888-8888-4888-8888-888888888888';
/** 28/12/2026, 12h em São Paulo. */
const NOW = new Date('2026-12-28T15:00:00.000Z');

type Row = Record<string, unknown>;

interface Scene {
  /** A tabela de compras ainda não existe no banco (erro P2021 do Prisma). */
  noPurchaseTable?: boolean;
  purchase?: Row | null;
  stock?: number;
  material?: Row | null;
  /** Pedidos que a chegada da compra liberou. */
  released?: Row[];
}

const missingTable = () => Object.assign(new Error('The table `public.material_purchases` does not exist in the current database.'), { code: 'P2021' });

function build(scene: Scene = {}) {
  const material: Row | null =
    scene.material === null ? null : { id: MAT, code: '002260', description: 'FILTRO SEPARADOR DE ÁGUA', unit: 'un', isActive: true, stockQty: scene.stock ?? 0, reorderPoint: 8, reorderQty: 20, avgCost: 42, supplier: { name: 'Filtros Brasil' }, ...scene.material };
  const purchase: Row | null =
    scene.purchase === null || scene.purchase === undefined
      ? null
      : { id: PURCHASE, materialId: MAT, quantity: 20, expectedAt: new Date('2026-12-30T00:00:00.000Z'), note: null, status: 'OPEN', createdById: ACTOR, createdAt: NOW, material, ...scene.purchase };
  const created: Row[] = [];

  const purchaseModel = scene.noPurchaseTable
    ? { findMany: jest.fn().mockRejectedValue(missingTable()), findFirst: jest.fn().mockRejectedValue(missingTable()), findUnique: jest.fn().mockRejectedValue(missingTable()), create: jest.fn().mockRejectedValue(missingTable()), updateMany: jest.fn().mockRejectedValue(missingTable()) }
    : {
        findMany: jest.fn().mockImplementation(() => Promise.resolve(purchase && purchase.status === 'OPEN' ? [purchase] : [])),
        findFirst: jest.fn().mockImplementation(() => Promise.resolve(purchase && purchase.status === 'OPEN' ? { id: purchase.id } : null)),
        findUnique: jest.fn().mockImplementation(() => Promise.resolve(purchase)),
        create: jest.fn().mockImplementation(({ data }: { data: Row }) => {
          const row = { id: PURCHASE, status: 'OPEN', ...data };
          created.push(row);
          return Promise.resolve(row);
        }),
        updateMany: jest.fn().mockImplementation(({ where, data }: { where: Row; data: Row }) => {
          if (!purchase || purchase.status !== where.status) return Promise.resolve({ count: 0 });
          Object.assign(purchase, data);
          return Promise.resolve({ count: 1 });
        }),
      };

  const models = {
    material: {
      findMany: jest.fn().mockResolvedValue(material ? [material] : []),
      findUnique: jest.fn().mockImplementation(() => Promise.resolve(material)),
      update: jest.fn().mockImplementation(({ data }: { data: { stockQty: { increment: number } } }) => {
        material!.stockQty = Number(material!.stockQty) + Number(data.stockQty.increment);
        return Promise.resolve({ stockQty: material!.stockQty });
      }),
    },
    materialRequest: { findMany: jest.fn().mockResolvedValue([]), groupBy: jest.fn().mockResolvedValue([]) },
    maintenanceRecordMaterial: {
      groupBy: jest.fn().mockImplementation(({ by }: { by: string[] }) => Promise.resolve(by[0] === 'materialId' ? [{ materialId: MAT, _count: { _all: 30 }, _sum: { quantity: 30 } }] : [{ materialCode: '002260', _count: { _all: 2 }, _sum: { quantity: 3 } }])),
    },
    kitSeparation: { findMany: jest.fn().mockResolvedValue([]) },
    scheduledMaintenance: { findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { findMany: jest.fn().mockResolvedValue([]) },
    user: { findMany: jest.fn().mockResolvedValue([{ id: ACTOR, name: 'Ana Souza' }]) },
    vehicle: { findMany: jest.fn().mockResolvedValue([]) },
    kit: { findMany: jest.fn().mockResolvedValue([]) },
    materialPurchase: purchaseModel,
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const prisma = { ...models, $transaction: jest.fn().mockImplementation((run: (tx: unknown) => unknown) => run(models)) };
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined), notifyMany: jest.fn().mockResolvedValue([]) };
  const situations = { fleet: jest.fn().mockResolvedValue(new Map()) };
  // A liberação dos pedidos que aguardam a peça é do serviço dos pedidos (testada em purchase-arrival.spec.ts).
  const materials = { releaseWaitingForPurchase: jest.fn().mockResolvedValue(scene.released ?? []) };
  const service = new ReplenishmentService(prisma as never, audit as never, notifications as never, situations as never, materials as never);
  return { service, prisma, audit, notifications, material, purchase, created, materials };
}

describe('agenda de reposição: carga', () => {
  it('sem a tabela de compras no banco (P2021), a agenda sai sem compras e avisa a tela', async () => {
    const { service } = build({ noPurchaseTable: true });
    const out = await service.agenda(NOW);
    expect(out.purchasesAvailable).toBe(false);
    expect(out.today).toBe('2026-12-28');
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ code: '002260', band: 'demand', purchase: null, action: { kind: 'purchase' }, supplierName: 'Filtros Brasil' });
  });

  it('outro erro do banco na leitura das compras não é engolido', async () => {
    const { service, prisma } = build();
    prisma.materialPurchase.findMany.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'P1001' }));
    await expect(service.agenda(NOW)).rejects.toThrow('boom');
  });

  it('só o erro de tabela inexistente conta como "sem a tabela"', () => {
    expect(isMissingTable({ code: 'P2021' })).toBe(true);
    expect(isMissingTable({ code: 'P2002' })).toBe(false);
    expect(isMissingTable(new Error('x'))).toBe(false);
    expect(isMissingTable(null)).toBe(false);
  });

  it('procura em 90 dias soma as peças aplicadas (pelo material e pelo código) e os pedidos do sistema', async () => {
    const { service, prisma } = build();
    prisma.materialRequest.groupBy.mockResolvedValueOnce([{ materialId: MAT, _count: { _all: 6 }, _sum: { quantity: 8 } }]);
    const out = await service.agenda(NOW);
    expect(out.rows[0]!.demand).toEqual({ requests: 38, quantity: 41, applied: { count: 32, quantity: 33 }, requested: { count: 6, quantity: 8 } });
  });

  it('a compra em aberto entra na linha do material, com o dia previsto e quem registrou', async () => {
    const { service } = build({ purchase: {} });
    const out = await service.agenda(NOW);
    expect(out.purchasesAvailable).toBe(true);
    expect(out.rows[0]!.purchase).toMatchObject({ id: PURCHASE, quantity: 20, expectedDay: '2026-12-30', overdue: false, createdByName: 'Ana Souza' });
    expect(out.rows[0]!.situation.label).toBe('Compra a caminho');
    expect(out.rows[0]!.action).toEqual({ kind: 'received', purchaseId: PURCHASE });
  });

  it('pedido de OS travado sem saldo vai para "Já falta"; o separado e o "a retirar" só reservam o saldo', async () => {
    const { service, prisma } = build({ stock: 3 });
    const wo = { code: 'OS-2026-000017', status: 'WAITING_PART', signalledAt: null, originWorkOrderId: null, vehicle: { code: '044' } };
    const base = { materialId: MAT, requestedAt: new Date('2026-12-27T09:00:00Z'), workOrderId: 'wo', eventId: null, workOrder: wo, workOrderTask: { code: 'S01' }, event: null, partWaiting: null };
    prisma.materialRequest.findMany.mockResolvedValueOnce([
      { ...base, id: 'sep', quantity: 2, status: 'SEPARATED', blocksTask: true },
      { ...base, id: 'retirar', quantity: 1, status: 'REQUESTED', blocksTask: false },
      { ...base, id: 'falta', quantity: 2, status: 'WAITING_PART', blocksTask: true, partWaiting: { expectedAt: new Date('2026-12-30T15:00:00Z'), resolvedAt: null } },
      // Pedido de peça do kit (sem OS e sem falha): é a parada, não entra como pedido.
      { ...base, id: 'kit', quantity: 5, status: 'WAITING_PART', blocksTask: true, workOrderId: null, workOrder: null, workOrderTask: null },
    ]);
    const out = await service.agenda(NOW);
    const row = out.rows[0]!;
    expect(row.band).toBe('now');
    expect(row.freeQty).toBe(0);
    expect(row.needs).toHaveLength(1);
    expect(row.needs[0]).toMatchObject({ kind: 'request', vehicleCode: '044', quantity: 2, missing: 2, request: { id: 'falta', reference: 'OS-2026-000017/01', stopped: true } });
    expect(row.action).toEqual({ kind: 'arrived', requestId: 'falta' });
  });
});

describe('registro da compra', () => {
  it('registra a compra com a previsão como dia, avisa o PCM e grava a trilha', async () => {
    const { service, created, notifications, audit } = build();
    const out = await service.createPurchase(MAT, { quantity: 20, expectedAt: '2026-12-30', note: 'Pedido 4411' }, ACTOR, NOW);
    expect(out).toEqual({ id: PURCHASE, materialId: MAT, quantity: 20, expectedDay: '2026-12-30', status: 'OPEN' });
    expect(created[0]).toMatchObject({ materialId: MAT, quantity: 20, note: 'Pedido 4411', createdById: ACTOR });
    expect((created[0]!.expectedAt as Date).toISOString()).toBe('2026-12-30T00:00:00.000Z');
    expect(notifications.notify).toHaveBeenCalledTimes(1);
    expect(notifications.notify.mock.calls[0]![1]).toMatchObject({ role: 'PCM', title: 'Compra registrada: FILTRO SEPARADOR DE ÁGUA' });
    expect(notifications.notify.mock.calls[0]![1].body).toContain('previsão de chegada em 30/12');
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: 'materialPurchase.create', entity: 'MaterialPurchase', entityId: PURCHASE }));
  });

  it('aceita a previsão para hoje (dia de São Paulo) e recusa a de ontem', async () => {
    // 01h de Brasília do dia 29: em UTC ainda é dia 29 às 04h; às 23h de Brasília do dia 28, em UTC já é dia 29.
    const lateNight = new Date('2026-12-29T02:00:00.000Z');
    const { service } = build();
    await expect(service.createPurchase(MAT, { quantity: 1, expectedAt: '2026-12-28' }, ACTOR, lateNight)).resolves.toMatchObject({ status: 'OPEN' });
    await expect(build().service.createPurchase(MAT, { quantity: 1, expectedAt: '2026-12-27' }, ACTOR, lateNight)).rejects.toThrow('A previsão de chegada não pode ser anterior a hoje');
  });

  it('recusa data que não existe', async () => {
    await expect(build().service.createPurchase(MAT, { quantity: 1, expectedAt: '2027-02-31' }, ACTOR, NOW)).rejects.toThrow('Informe a previsão de chegada');
  });

  it('recusa a segunda compra em aberto do mesmo material', async () => {
    const { service } = build({ purchase: {} });
    await expect(service.createPurchase(MAT, { quantity: 5, expectedAt: '2026-12-30' }, ACTOR, NOW)).rejects.toThrow('já tem uma compra a caminho');
  });

  it('recusa material desativado ou inexistente', async () => {
    await expect(build({ material: { isActive: false } }).service.createPurchase(MAT, { quantity: 5, expectedAt: '2026-12-30' }, ACTOR, NOW)).rejects.toThrow('Este material está desativado');
    await expect(build({ material: null }).service.createPurchase(MAT, { quantity: 5, expectedAt: '2026-12-30' }, ACTOR, NOW)).rejects.toThrow('Material não encontrado');
  });

  it('"Compra chegou" soma a quantidade ao saldo, encerra a compra e avisa PCM e Manutenção', async () => {
    const { service, material, purchase, notifications, audit } = build({ purchase: {}, stock: 2 });
    const out = await service.receivePurchase(PURCHASE, ACTOR, NOW);
    expect(material!.stockQty).toBe(22);
    expect(purchase).toMatchObject({ status: 'RECEIVED', receivedById: ACTOR, receivedAt: NOW });
    expect(out).toMatchObject({ status: 'RECEIVED', stockQty: 22, quantity: 20, expectedDay: '2026-12-30' });
    expect(notifications.notifyMany.mock.calls[0]![1].map((n: { role: string }) => n.role)).toEqual(['PCM', 'MANUTENCAO']);
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: 'materialPurchase.receive', after: expect.objectContaining({ quantity: 20, stockQty: 22 }) }));
  });

  it('"Compra chegou" trava o material, libera os pedidos que aguardavam e diz quantos na resposta, no aviso e na trilha', async () => {
    const released = [
      { requestId: 'mr-1', quantity: 2, workOrderId: 'wo-1', eventId: null, kit: null },
      { requestId: 'mr-kit', quantity: 1, workOrderId: null, eventId: null, kit: { kitSeparationId: 'sep-1', scheduleId: 'stop-1' } },
    ];
    const { service, prisma, materials, notifications, audit, material } = build({ purchase: {}, stock: 0, released });
    const out = await service.receivePurchase(PURCHASE, ACTOR, NOW);
    expect(out).toMatchObject({ status: 'RECEIVED', stockQty: 20, releasedRequests: 2 });
    // O saldo sobe uma vez só, com o material travado, e a liberação roda na mesma transação.
    expect(material!.stockQty).toBe(20);
    expect(prisma.material.update).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(materials.releaseWaitingForPurchase).toHaveBeenCalledWith(expect.anything(), { materialId: MAT, actorId: ACTOR, now: NOW });
    expect(notifications.notifyMany.mock.calls[0]![1][0].body).toBe('002260 — entraram 20 un no saldo, que passa a 20. 2 pedidos que aguardavam a peça já podem ser separados.');
    // A trilha do "Peça chegou" em cada pedido, marcada com a compra e sem entrada de saldo.
    expect(audit.write).toHaveBeenCalledWith({ actorId: ACTOR, action: 'material.arrived', entity: 'MaterialRequest', entityId: 'mr-1', after: { quantity: 2, workOrderId: 'wo-1', eventId: null, purchaseId: PURCHASE, stockAdded: false } });
    expect(audit.write).toHaveBeenCalledWith({
      actorId: ACTOR,
      action: 'kit.partArrived',
      entity: 'KitSeparation',
      entityId: 'sep-1',
      after: { materialRequestId: 'mr-kit', materialId: MAT, quantity: 1, scheduledMaintenanceId: 'stop-1', purchaseId: PURCHASE, stockAdded: false },
    });
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: 'materialPurchase.receive', after: expect.objectContaining({ releasedRequestIds: ['mr-1', 'mr-kit'] }) }));
  });

  it('sem pedido aguardando, a resposta diz zero e o aviso fala só do saldo', async () => {
    const { service, notifications } = build({ purchase: {}, stock: 2 });
    const out = await service.receivePurchase(PURCHASE, ACTOR, NOW);
    expect(out.releasedRequests).toBe(0);
    expect(notifications.notifyMany.mock.calls[0]![1][0].body).toBe('002260 — entraram 20 un no saldo, que passa a 22.');
  });

  it('quem perde a corrida não libera pedido nenhum', async () => {
    const { service, prisma, materials } = build({ purchase: {}, stock: 2, released: [{ requestId: 'mr-1', quantity: 2, workOrderId: 'wo-1', eventId: null, kit: null }] });
    prisma.materialPurchase.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.receivePurchase(PURCHASE, ACTOR, NOW)).rejects.toThrow('Esta compra acabou de mudar: atualize a tela');
    expect(materials.releaseWaitingForPurchase).not.toHaveBeenCalled();
  });

  it('não recebe duas vezes: a segunda chegada é recusada e o saldo não sobe de novo', async () => {
    const { service, material } = build({ purchase: {}, stock: 2 });
    await service.receivePurchase(PURCHASE, ACTOR, NOW);
    await expect(service.receivePurchase(PURCHASE, ACTOR, NOW)).rejects.toThrow('Esta compra já foi recebida');
    expect(material!.stockQty).toBe(22);
  });

  it('dois toques juntos: quem perde a corrida não soma o saldo', async () => {
    const { service, prisma, material } = build({ purchase: {}, stock: 2 });
    prisma.materialPurchase.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.receivePurchase(PURCHASE, ACTOR, NOW)).rejects.toThrow('Esta compra acabou de mudar: atualize a tela');
    expect(material!.stockQty).toBe(2);
  });

  it('"Cancelar compra" encerra o registro sem mexer no saldo', async () => {
    const { service, material, purchase, audit } = build({ purchase: {}, stock: 2 });
    const out = await service.cancelPurchase(PURCHASE, ACTOR, NOW);
    expect(out.status).toBe('CANCELLED');
    expect(purchase).toMatchObject({ status: 'CANCELLED', cancelledById: ACTOR });
    expect(material!.stockQty).toBe(2);
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: 'materialPurchase.cancel' }));
  });

  it('compra cancelada não chega, e compra recebida não cancela', async () => {
    await expect(build({ purchase: { status: 'CANCELLED' } }).service.receivePurchase(PURCHASE, ACTOR, NOW)).rejects.toThrow('Esta compra foi cancelada');
    await expect(build({ purchase: { status: 'RECEIVED' } }).service.cancelPurchase(PURCHASE, ACTOR, NOW)).rejects.toThrow('Esta compra já foi recebida');
    await expect(build().service.receivePurchase(PURCHASE, ACTOR, NOW)).rejects.toThrow('Compra não encontrada');
  });

  it('sem a tabela de compras, a gravação responde com uma frase clara', async () => {
    const { service } = build({ noPurchaseTable: true });
    await expect(service.createPurchase(MAT, { quantity: 5, expectedAt: '2026-12-30' }, ACTOR, NOW)).rejects.toThrow('O registro de compra ainda não está disponível neste ambiente');
    await expect(service.receivePurchase(PURCHASE, ACTOR, NOW)).rejects.toThrow('O registro de compra ainda não está disponível neste ambiente');
  });
});
