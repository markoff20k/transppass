import 'reflect-metadata';
import { MaterialsService } from './materials.service';
import { ReplenishmentService } from './replenishment.service';
import { KitQueueService } from './kit-queue.service';
import { PURCHASE_ON_THE_WAY } from './material-purchase';
import { ACTOR, FILTER, OIL, REASON_ID, SEP_ID, STOP_ID, buildKitDb, type KitScene } from '../../test/kit-fake-db';

/**
 * Fim da entrada em dobro: a compra que chega ("Compra chegou") soma o saldo UMA vez e libera, sem
 * nova entrada, os pedidos que aguardavam a peça. Os três serviços rodam de verdade sobre o mesmo
 * banco de mentira: o recebimento da compra, os pedidos e a fila do kit.
 */

/** 28/12/2026, 10h de São Paulo. */
const NOW = new Date('2026-12-28T13:00:00.000Z');
const PURCHASE = '77777777-7777-4777-8777-777777777777';

type Row = Record<string, unknown>;

const workOrder = (id: string, code: string, car: string): Row => ({
  id,
  code,
  type: 'CORRECTIVE',
  status: 'WAITING_PART',
  vehicleId: `v-${id}`,
  eventId: `ev-${id}`,
  signalledAt: null,
  originWorkOrderId: null,
  vehicle: { code: car, ccoPrefix: `81${car}` },
});
const request = (id: string, quantity: number, day: number, o: Row = {}): Row => ({
  id,
  materialId: FILTER,
  quantity,
  status: 'WAITING_PART',
  blocksTask: true,
  workOrderId: `wo-${id}`,
  workOrderTaskId: null,
  eventId: null,
  requestedById: ACTOR,
  requestedAt: new Date(`2026-12-${day}T12:00:00.000Z`),
  separatedAt: null,
  deliveredAt: null,
  serialNumber: null,
  receivedByName: null,
  ...o,
});
const purchase = (materialId: string, quantity: number, o: Row = {}): Row => ({
  id: PURCHASE,
  materialId,
  quantity,
  expectedAt: new Date('2026-12-30T00:00:00.000Z'),
  note: null,
  status: 'OPEN',
  createdById: ACTOR,
  createdAt: new Date('2026-12-27T12:00:00.000Z'),
  ...o,
});

function build(scene: KitScene = {}, waiting: string[] = []) {
  const db = buildKitDb(scene);
  // As esperas em aberto dos pedidos que já nascem "aguardando peça" no cenário.
  for (const id of waiting) {
    db.waitings.push({ id: `pw-${id}`, materialRequestId: id, resolvedAt: null, escalatedAt: null, arrivalNotifiedAt: null, expectedAt: new Date('2026-12-30T15:00:00.000Z'), reasonCode: { description: 'Compra em andamento' } });
  }
  const downtime = { switchCause: jest.fn().mockResolvedValue(undefined) };
  const materials = new MaterialsService(db.prisma as never, db.audit as never, downtime as never, db.notifications as never);
  const situations = { fleet: jest.fn().mockResolvedValue(new Map()) };
  const replenishment = new ReplenishmentService(db.prisma as never, db.audit as never, db.notifications as never, situations as never, materials);
  const kitQueue = new KitQueueService(db.prisma as never, db.audit as never, db.notifications as never, materials);
  const req = (id: string) => db.requests.find((r) => r.id === id)!;
  const wait = (id: string) => db.waitings.find((w) => w.materialRequestId === id)!;
  const wo = (id: string) => db.workOrders.find((w) => w.id === id)!;
  return { ...db, materials, replenishment, kitQueue, downtime, req, wait, wo };
}

/** Dois pedidos de OS aguardando o filtro (A, mais antigo, pede 3; B pede 4) e uma compra de 5 a caminho. Saldo zerado. */
const twoWaiting = (o: KitScene = {}) =>
  build(
    {
      stock: { [FILTER]: 0 },
      requests: [request('A', 3, 26), request('B', 4, 27)],
      workOrders: [workOrder('wo-A', 'OS-2026-000040', '759'), workOrder('wo-B', 'OS-2026-000041', '120')],
      purchases: [purchase(FILTER, 5)],
      ...o,
    },
    ['A', 'B'],
  );

describe('"Compra chegou": o saldo entra uma vez e os pedidos que aguardavam deixam de aguardar', () => {
  it('compra para 1 de 2 pedidos: o mais antigo é liberado sem nova entrada de saldo e o outro segue aguardando', async () => {
    const { replenishment, materials, material, req, wait, wo, notifications, audits, downtime } = twoWaiting();
    const out = await replenishment.receivePurchase(PURCHASE, ACTOR, NOW);

    // O saldo recebe a quantidade da compra uma vez: 0 + 5.
    expect(material(FILTER).stockQty).toBe(5);
    expect(out).toMatchObject({ status: 'RECEIVED', stockQty: 5, releasedRequests: 1 });

    // A (3) cabe nos 5 e volta para a etapa de separar; B (4) não cabe nos 2 que sobram e continua aguardando.
    expect(req('A').status).toBe('REQUESTED');
    expect(req('A').blocksTask).toBe(true);
    expect(wait('A').resolvedAt).toEqual(NOW);
    expect(wait('A').arrivalNotifiedAt).toEqual(NOW);
    expect(req('B').status).toBe('WAITING_PART');
    expect(wait('B').resolvedAt).toBeNull();

    // A OS do pedido liberado deixa "aguardando peça"; a outra continua.
    expect(wo('wo-A').status).toBe('IN_PROGRESS');
    expect(downtime.switchCause).toHaveBeenCalledWith(expect.anything(), 'wo-A', 'EXECUTION');
    expect(wo('wo-B').status).toBe('WAITING_PART');

    // Os mesmos avisos do "Peça chegou" (Manutenção e PCM), dizendo que veio da compra.
    const arrival = notifications.notifyMany.mock.calls.map((c) => c[1] as Row[]).find((list) => list[0]!.entity === 'MaterialRequest')!;
    expect(arrival.map((n) => n.role)).toEqual(['MANUTENCAO', 'PCM']);
    expect(arrival[0]).toMatchObject({
      title: 'Peça chegou para a OS-2026-000040 do carro 81759',
      body: 'FIL-OLEO-01 — Filtro de óleo (3). Chegou com a compra: o Almoxarifado separa e entrega na valeta.',
      entityId: 'A',
    });
    // A mesma trilha, marcada com a compra e sem entrada de saldo.
    expect(audits.filter((a) => a.action === 'material.arrived')).toEqual([
      { actorId: ACTOR, action: 'material.arrived', entity: 'MaterialRequest', entityId: 'A', after: { quantity: 3, workOrderId: 'wo-A', eventId: null, purchaseId: PURCHASE, stockAdded: false } },
    ]);

    // Na fila: A aparece com saldo para separar; B segue aguardando, agora sem compra a caminho.
    const rows = await materials.list({ onlyPending: true });
    expect(rows.map((r) => [r.id, r.status, r.stockQty, r.availableQty, r.openPurchase])).toEqual([
      ['A', 'REQUESTED', 5, 5, null],
      ['B', 'WAITING_PART', 5, 2, null],
    ]);
    expect(rows[0]!.partWaiting!.arrivedAt).toBe(NOW.toISOString());

    // Sem compra em aberto, "Peça chegou" do B volta a valer e soma o saldo (a peça que chega sem compra registrada).
    jest.spyOn(materials, 'findOne').mockResolvedValue({ id: 'B' } as never);
    await materials.arrived('B', ACTOR);
    expect(material(FILTER).stockQty).toBe(9);
    expect(req('B').status).toBe('SEPARATED');
  });

  it('enquanto a compra está a caminho, a fila mostra a compra na linha e "Peça chegou" é recusada', async () => {
    const { materials, material, req } = twoWaiting();
    const rows = await materials.list({ onlyPending: true });
    expect(rows.map((r) => r.openPurchase)).toEqual([
      { id: PURCHASE, quantity: 5, expectedAt: '2026-12-30' },
      { id: PURCHASE, quantity: 5, expectedAt: '2026-12-30' },
    ]);
    await expect(materials.arrived('A', ACTOR)).rejects.toThrow(PURCHASE_ON_THE_WAY);
    expect(material(FILTER).stockQty).toBe(0);
    expect(req('A').status).toBe('WAITING_PART');
  });

  it('o pedido que o saldo não cobre continua aguardando e a fila segue: o seguinte, menor, é liberado', async () => {
    const { replenishment, material, req } = build(
      {
        stock: { [FILTER]: 0 },
        requests: [request('A', 5, 26), request('B', 2, 27)],
        workOrders: [workOrder('wo-A', 'OS-2026-000040', '759'), workOrder('wo-B', 'OS-2026-000041', '120')],
        purchases: [purchase(FILTER, 3)],
      },
      ['A', 'B'],
    );
    const out = await replenishment.receivePurchase(PURCHASE, ACTOR, NOW);
    expect(material(FILTER).stockQty).toBe(3);
    expect(out.releasedRequests).toBe(1);
    expect(req('A').status).toBe('WAITING_PART');
    expect(req('B').status).toBe('REQUESTED');
  });

  it('vale a fila: o pedido sem saldo mais antigo reserva à frente; o mais novo não', async () => {
    // W aguarda 3. "Antigo" (pedido antes, sem prazo, 2) reserva à frente dele; "Novo" (pedido depois, 2) não.
    const scene = (other: Row): KitScene => ({
      stock: { [FILTER]: 0 },
      requests: [request('W', 3, 26), other],
      workOrders: [workOrder('wo-W', 'OS-2026-000040', '759'), workOrder('wo-N', 'OS-2026-000041', '120')],
      purchases: [purchase(FILTER, 4)],
    });
    const older = build(scene(request('N', 2, 25, { status: 'REQUESTED' })), ['W']);
    expect((await older.replenishment.receivePurchase(PURCHASE, ACTOR, NOW)).releasedRequests).toBe(0);
    // 4 no saldo, 2 do pedido mais antigo: sobram 2 para quem pede 3.
    expect(older.req('W').status).toBe('WAITING_PART');
    expect(older.material(FILTER).stockQty).toBe(4);

    const newer = build(scene(request('N', 2, 27, { status: 'REQUESTED' })), ['W']);
    expect((await newer.replenishment.receivePurchase(PURCHASE, ACTOR, NOW)).releasedRequests).toBe(1);
    expect(newer.req('W').status).toBe('REQUESTED');
    // Na fila, o liberado (mais antigo) vê os 4; o mais novo fica com o que sobra dele.
    const rows = await newer.materials.list({ onlyPending: true });
    expect(rows.map((r) => [r.id, r.availableQty])).toEqual([['W', 4], ['N', 1]]);
  });

  it('o que já está separado ou reservado por kit separado não conta como saldo livre', async () => {
    // Compra de 4; 2 já separados para outra OS e o kit separado segura 1 (item do kit): sobra 1 para quem pede 3.
    const { replenishment, req, material } = build(
      {
        status: 'SEPARATED',
        stock: { [FILTER]: 0 },
        requests: [request('W', 3, 26), request('S', 2, 27, { status: 'SEPARATED' })],
        workOrders: [workOrder('wo-W', 'OS-2026-000040', '759'), workOrder('wo-S', 'OS-2026-000041', '120')],
        purchases: [purchase(FILTER, 4)],
      },
      ['W'],
    );
    expect((await replenishment.receivePurchase(PURCHASE, ACTOR, NOW)).releasedRequests).toBe(0);
    expect(material(FILTER).stockQty).toBe(4);
    expect(req('W').status).toBe('WAITING_PART');
  });

  it('pedido da triagem (sem OS) também é liberado, com o aviso da falha', async () => {
    const { replenishment, req, notifications } = build(
      {
        stock: { [FILTER]: 0 },
        requests: [request('T', 1, 26, { workOrderId: null, eventId: 'ev-9', event: { code: 'EV-2026-000029', vehicle: { code: '044', ccoPrefix: '81044' } } })],
        purchases: [purchase(FILTER, 2)],
      },
      ['T'],
    );
    expect((await replenishment.receivePurchase(PURCHASE, ACTOR, NOW)).releasedRequests).toBe(1);
    expect(req('T').status).toBe('REQUESTED');
    const arrival = notifications.notifyMany.mock.calls.map((c) => c[1] as Row[]).find((list) => list[0]!.entity === 'MaterialRequest')!;
    expect(arrival[0]).toMatchObject({
      title: 'Peça chegou para a falha EV-2026-000029 do carro 81044',
      body: 'FIL-OLEO-01 — Filtro de óleo (1). Chegou com a compra: o Almoxarifado separa e a peça fica reservada até a OS da falha abrir.',
    });
  });

  it('dois cliques em "Compra chegou": só um passa; o saldo sobe uma vez e ninguém é liberado duas vezes', async () => {
    const { replenishment, material, req, audits } = twoWaiting();
    await replenishment.receivePurchase(PURCHASE, ACTOR, NOW);
    await expect(replenishment.receivePurchase(PURCHASE, ACTOR, NOW)).rejects.toThrow('Esta compra já foi recebida');
    expect(material(FILTER).stockQty).toBe(5);
    expect(req('B').status).toBe('WAITING_PART');
    expect(audits.filter((a) => a.action === 'material.arrived')).toHaveLength(1);
    expect(audits.filter((a) => a.action === 'materialPurchase.receive')).toHaveLength(1);
  });

  it('dois cliques juntos: quem perde a corrida não soma o saldo nem libera pedido', async () => {
    const { replenishment, models, material, req, audits } = twoWaiting();
    (models.materialPurchase.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 });
    await expect(replenishment.receivePurchase(PURCHASE, ACTOR, NOW)).rejects.toThrow('Esta compra acabou de mudar: atualize a tela');
    expect(material(FILTER).stockQty).toBe(0);
    expect(req('A').status).toBe('WAITING_PART');
    expect(audits).toHaveLength(0);
    // O recebimento roda com o material travado.
    expect(models.$queryRaw).toHaveBeenCalledTimes(1);
  });
});

describe('"Compra chegou" e o kit da preventiva', () => {
  const wait = { reasonCodeId: REASON_ID, expectedAt: new Date('2026-12-29T15:00:00.000Z') };
  /** Kit com o óleo em falta (1 no saldo, o kit pede 4), prazo informado, e uma compra de 10 a caminho. */
  async function kitWaiting() {
    const all = build({ stock: { [OIL]: 1 }, purchases: [purchase(OIL, 10)] });
    await all.kitQueue.waitForItem(SEP_ID, OIL, wait, ACTOR);
    return all;
  }

  it('a linha do kit mostra a compra no item que aguarda, e "Peça chegou" do item é recusada', async () => {
    const { kitQueue, material } = await kitWaiting();
    const [kit] = (await kitQueue.queue(NOW)).kits;
    expect(kit!.situation).toBe('waiting');
    expect(kit!.items.find((i) => i.materialId === OIL)!.openPurchase).toEqual({ id: PURCHASE, quantity: 10, expectedAt: '2026-12-30' });
    expect(kit!.items.find((i) => i.materialId === FILTER)!.openPurchase).toBeUndefined();
    await expect(kitQueue.itemArrived(SEP_ID, OIL, ACTOR)).rejects.toThrow(PURCHASE_ON_THE_WAY);
    expect(material(OIL).stockQty).toBe(1);
  });

  it('a compra libera o pedido do item do kit sem somar de novo, e o kit volta a poder ser separado', async () => {
    const { replenishment, kitQueue, material, requests, waitings, notes, audits } = await kitWaiting();
    const out = await replenishment.receivePurchase(PURCHASE, ACTOR, NOW);

    // 1 + 10, uma vez só (o "Peça chegou" do kit somaria mais 4).
    expect(material(OIL).stockQty).toBe(11);
    expect(out.releasedRequests).toBe(1);
    // O pedido de peça do kit se encerra como no "Peça chegou" do kit.
    expect(requests[0]).toMatchObject({ status: 'DELIVERED', deliveredById: ACTOR, deliveredAt: NOW, receivedByName: 'Kit da preventiva' });
    expect(waitings[0]).toMatchObject({ resolvedAt: NOW, arrivalNotifiedAt: NOW });
    expect(notes.find((n) => n.title === 'Peça do kit chegou: carro 81759')).toMatchObject({
      role: 'PCM',
      body: 'OLE-15W40 — Óleo de motor 15W40 (4). Chegou com a compra. O kit Revisão A já pode ser separado.',
      entity: 'ScheduledMaintenance',
      entityId: STOP_ID,
    });
    expect(audits.find((a) => a.action === 'kit.partArrived')).toEqual({
      actorId: ACTOR,
      action: 'kit.partArrived',
      entity: 'KitSeparation',
      entityId: SEP_ID,
      after: { materialRequestId: requests[0]!.id, materialId: OIL, quantity: 4, scheduledMaintenanceId: STOP_ID, purchaseId: PURCHASE, stockAdded: false },
    });

    const row = await kitQueue.findRow(SEP_ID, NOW);
    expect(row).toMatchObject({ situation: 'separate', missingCount: 0 });
    expect(row.items.find((i) => i.materialId === OIL)).toMatchObject({ stockQty: 11, availableQty: 11, covered: true, waiting: null });
    // O kit separa e entrega: a baixa do item acontece uma vez.
    await kitQueue.separate(SEP_ID, ACTOR);
    await kitQueue.deliver(SEP_ID, { receivedByName: 'João Líder' }, ACTOR);
    expect(material(OIL).stockQty).toBe(7);
  });

  it('compra que não cobre o item do kit: o kit segue aguardando', async () => {
    const all = build({ stock: { [OIL]: 1 }, purchases: [purchase(OIL, 2)] });
    await all.kitQueue.waitForItem(SEP_ID, OIL, wait, ACTOR);
    const out = await all.replenishment.receivePurchase(PURCHASE, ACTOR, NOW);
    expect(all.material(OIL).stockQty).toBe(3);
    expect(out.releasedRequests).toBe(0);
    expect(all.requests[0]!.status).toBe('WAITING_PART');
    expect((await all.kitQueue.findRow(SEP_ID, NOW)).situation).toBe('waiting');
  });

  it('a peça que o kit liberado vai usar não é dada também ao pedido de OS mais novo', async () => {
    // Óleo: 0 no saldo, o kit pede 4 (pedido antigo) e uma OS pede 3 (pedido novo). Compra de 5: só o kit cabe.
    const all = build({ stock: { [OIL]: 0 }, purchases: [purchase(OIL, 5)], workOrders: [workOrder('wo-O', 'OS-2026-000050', '120')] });
    await all.kitQueue.waitForItem(SEP_ID, OIL, wait, ACTOR);
    all.requests[0]!.requestedAt = new Date('2026-12-20T12:00:00.000Z');
    all.requests.push(request('O', 3, 27, { materialId: OIL }));
    all.waitings.push({ id: 'pw-O', materialRequestId: 'O', resolvedAt: null, expectedAt: new Date('2026-12-30T15:00:00.000Z'), reasonCode: { description: 'Compra em andamento' } });
    const out = await all.replenishment.receivePurchase(PURCHASE, ACTOR, NOW);
    expect(out.releasedRequests).toBe(1);
    expect(all.requests[0]!.status).toBe('DELIVERED');
    expect(all.req('O').status).toBe('WAITING_PART');
    expect(all.material(OIL).stockQty).toBe(5);
  });
});

describe('Banco ainda sem a tabela de compras (P2021)', () => {
  it('a fila do Almoxarifado sai inteira, sem compra em linha nenhuma, e "Peça chegou" segue somando', async () => {
    const { materials, kitQueue, material, req } = build(
      { noPurchaseTable: true, stock: { [FILTER]: 0, [OIL]: 1 }, requests: [request('A', 3, 26)], workOrders: [workOrder('wo-A', 'OS-2026-000040', '759')] },
      ['A'],
    );
    await kitQueue.waitForItem(SEP_ID, OIL, { reasonCodeId: REASON_ID, expectedAt: new Date('2026-12-29T15:00:00.000Z') }, ACTOR);
    const queue = await kitQueue.queue(NOW);
    expect(queue.rows.map((r) => [r.id, r.status, r.openPurchase])).toEqual([['A', 'WAITING_PART', null]]);
    expect(queue.kits).toHaveLength(1);
    expect(queue.kits[0]!.items.every((i) => i.openPurchase === undefined)).toBe(true);

    jest.spyOn(materials, 'findOne').mockResolvedValue({ id: 'A' } as never);
    await materials.arrived('A', ACTOR);
    expect(material(FILTER).stockQty).toBe(3);
    expect(req('A').status).toBe('SEPARATED');
    await kitQueue.itemArrived(SEP_ID, OIL, ACTOR);
    expect(material(OIL).stockQty).toBe(5);
  });

  it('outro erro do banco na leitura das compras não é engolido', async () => {
    const { materials, models } = twoWaiting();
    (models.materialPurchase.findMany as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'P1001' }));
    await expect(materials.list({ onlyPending: true })).rejects.toThrow('boom');
  });
});
