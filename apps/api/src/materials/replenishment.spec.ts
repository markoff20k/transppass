import { buildReplenishment, freeQty, replenishQty, type DemandIn, type MaterialIn, type PreventiveIn, type PurchaseIn, type ReplenishmentInput, type RequestIn, type StopIn } from './replenishment';

const NOW = new Date('2026-12-28T15:00:00.000Z');
const TODAY = '2026-12-28';

const mat = (id: string, o: Partial<MaterialIn> = {}): MaterialIn => ({
  id,
  code: id.toUpperCase(),
  description: `Material ${id}`,
  unit: 'un',
  supplierName: 'Fornecedor',
  stockQty: 0,
  reorderPoint: null,
  reorderQty: null,
  avgCost: null,
  firmHeld: 0,
  blockingRequested: 0,
  ...o,
});
const req = (id: string, materialId: string, o: Partial<RequestIn> = {}): RequestIn => ({
  id,
  materialId,
  quantity: 1,
  vehicleCode: '044',
  reference: 'OS-2026-000017/01',
  stopped: true,
  requestedAt: new Date('2026-12-27T09:00:00.000Z'),
  expectedAt: null,
  partial: null,
  ...o,
});
const stop = (scheduleId: string, vehicleCode: string, day: string | null, items: [string, number][], o: Partial<StopIn> = {}): StopIn => ({
  scheduleId,
  vehicleCode,
  day,
  inShop: false,
  packageName: 'Revisão A — 10.000 km',
  items: items.map(([materialId, quantity]) => ({ materialId, quantity })),
  ...o,
});
const prev = (vehicleCode: string, band: PreventiveIn['band'], items: [string, number][], kmToLimit: number | null = 0): PreventiveIn => ({
  vehicleCode,
  packageName: 'Revisão C — 40.000 km',
  band,
  kmToLimit,
  items: items.map(([materialId, quantity]) => ({ materialId, quantity })),
});
const dem = (applied: number, requested = 0): DemandIn => ({ applied: { count: applied, quantity: applied }, requested: { count: requested, quantity: requested } });
const purchase = (materialId: string, o: Partial<PurchaseIn> = {}): PurchaseIn => ({
  id: `p-${materialId}`,
  materialId,
  quantity: 20,
  expectedDay: '2026-12-30',
  note: null,
  createdAt: NOW,
  createdByName: 'Ana',
  ...o,
});

function run(o: Partial<ReplenishmentInput>) {
  return buildReplenishment({ today: TODAY, now: NOW, materials: [], requests: [], stops: [], preventives: [], demand: new Map(), purchases: new Map(), ...o });
}

describe('saldo livre e quanto repor', () => {
  it('saldo livre = saldo menos o prometido e os pedidos que seguram o serviço, sem ficar negativo', () => {
    expect(freeQty({ stockQty: 10, firmHeld: 3, blockingRequested: 2 })).toBe(5);
    expect(freeQty({ stockQty: 4, firmHeld: 0, blockingRequested: 5 })).toBe(0);
  });

  it('repor arredonda a falta para cima no lote; sem lote, a própria falta; sem falta, o lote', () => {
    expect(replenishQty(3, 30)).toBe(30);
    expect(replenishQty(52, 400)).toBe(400);
    expect(replenishQty(31, 30)).toBe(60);
    expect(replenishQty(30, 30)).toBe(30);
    expect(replenishQty(2.5, null)).toBe(2.5);
    expect(replenishQty(0, 50)).toBe(50);
    expect(replenishQty(0, null)).toBeNull();
  });
});

describe('faixas da agenda', () => {
  it('material com saldo que cobre tudo e acima do ponto de pedido não entra', () => {
    const out = run({ materials: [mat('a', { stockQty: 10, reorderPoint: 4 })], stops: [stop('s1', '017', '2026-12-29', [['a', 2]])] });
    expect(out.rows).toHaveLength(0);
  });

  it('"Já falta": pedido de OS travado sem saldo, com carro parado em vermelho', () => {
    const out = run({ materials: [mat('a', { reorderQty: 2 })], requests: [req('r1', 'a', { expectedAt: new Date('2026-12-30T15:00:00Z') })] });
    const row = out.rows[0]!;
    expect(row.band).toBe('now');
    expect(row.situation).toEqual({ kind: 'stopped', label: 'Carro parado', tone: 'danger' });
    expect(row.missingQty).toBe(1);
    expect(row.replenishQty).toBe(2);
    // Com prazo informado, o próximo passo é a chegada.
    expect(row.action).toEqual({ kind: 'arrived', requestId: 'r1' });
    expect(out.summary.now).toEqual({ count: 1, stoppedCars: 1 });
  });

  it('sem prazo informado, o próximo passo do pedido é informar o prazo; sem carro parado o selo não é vermelho', () => {
    const out = run({ materials: [mat('a')], requests: [req('r1', 'a', { stopped: false })] });
    expect(out.rows[0]!.action).toEqual({ kind: 'deadline', requestId: 'r1' });
    expect(out.rows[0]!.situation).toMatchObject({ label: 'Aguardando peça', tone: 'warning' });
    expect(out.summary.now.stoppedCars).toBe(0);
  });

  it('o restante de uma entrega parcial aparece como "Entrega parcial" e soma com a parada seguinte', () => {
    const out = run({
      materials: [mat('lona', { reorderQty: 24 })],
      requests: [req('r1', 'lona', { stopped: false, partial: { totalQty: 5, deliveredQty: 4 } })],
      stops: [stop('s2', '409', '2026-12-30', [['lona', 4]])],
    });
    const row = out.rows[0]!;
    expect(row.band).toBe('now');
    expect(row.situation.label).toBe('Entrega parcial');
    expect(row.missingQty).toBe(5);
    expect(row.replenishQty).toBe(24);
    expect(row.needs.map((n) => n.kind)).toEqual(['request', 'stop']);
  });

  it('o saldo atende primeiro o carro parado, depois o pedido mais antigo', () => {
    const out = run({
      materials: [mat('a', { stockQty: 1 })],
      requests: [
        req('antigo', 'a', { stopped: false, vehicleCode: '026', requestedAt: new Date('2026-12-20T09:00:00Z') }),
        req('parado', 'a', { stopped: true, vehicleCode: '044', requestedAt: new Date('2026-12-27T09:00:00Z') }),
      ],
    });
    const needs = out.rows[0]!.needs;
    expect(needs.map((n) => n.request!.id)).toEqual(['parado', 'antigo']);
    expect(needs.map((n) => n.covered)).toEqual([true, false]);
    // Quem ficou sem a peça não segura carro: não é vermelho.
    expect(out.rows[0]!.situation.tone).toBe('warning');
  });

  it('"Falta para parada programada": vale a data da primeira parada que fica sem a peça', () => {
    const out = run({
      materials: [mat('oleo', { stockQty: 2, reorderPoint: 10, reorderQty: 30 })],
      stops: [
        stop('p4', '233', '2027-01-04', [['oleo', 1]]),
        stop('p1', '017', '2026-12-29', [['oleo', 1]]),
        stop('p3', '112', '2026-12-30', [['oleo', 1]]),
        stop('p2', '409', '2026-12-30', [['oleo', 1]], { packageName: 'Revisão B — 20.000 km' }),
      ],
      preventives: [prev('305', 'overdue', [['oleo', 1]], -620)],
    });
    const row = out.rows[0]!;
    expect(row.band).toBe('stop');
    expect(row.needs.map((n) => `${n.vehicleCode}:${n.covered}`)).toEqual(['017:true', '112:true', '409:false', '233:false', '305:false']);
    expect(row.firstMissingDay).toBe('2026-12-30');
    expect(row.situation).toEqual({ kind: 'stop', label: 'Falta em 30/12', tone: 'warning' });
    expect(row.missingQty).toBe(3);
    expect(row.replenishQty).toBe(30);
    expect(row.action).toEqual({ kind: 'purchase' });
    expect(out.summary.stop).toEqual({ count: 1, stops: 4, lastDay: '2027-01-04', firstMissingDay: '2026-12-30' });
  });

  it('parada de hoje, atrasada e já na oficina têm o selo próprio', () => {
    const out = run({
      materials: [mat('a'), mat('b'), mat('c')],
      stops: [
        stop('s1', '017', TODAY, [['a', 1]]),
        stop('s2', '112', '2026-12-26', [['b', 1]]),
        stop('s3', '409', null, [['c', 1]], { inShop: true }),
      ],
    });
    const label = (id: string) => out.rows.find((r) => r.materialId === id)!.situation.label;
    expect(label('a')).toBe('Falta hoje');
    expect(label('b')).toBe('Falta desde 26/12');
    expect(label('c')).toBe('Falta na oficina');
    // Na oficina vem antes de todas; depois a atrasada e a de hoje.
    expect(out.rows.map((r) => r.materialId)).toEqual(['c', 'b', 'a']);
  });

  it('o que a parada com data consome não cobre a preventiva sem parada', () => {
    const out = run({
      materials: [mat('a', { stockQty: 1 })],
      stops: [stop('s1', '017', '2026-12-29', [['a', 1]])],
      preventives: [prev('305', 'limit', [['a', 1]], 180)],
    });
    const row = out.rows[0]!;
    expect(row.band).toBe('prev');
    expect(row.needs.map((n) => n.covered)).toEqual([true, false]);
    expect(row.situation).toEqual({ kind: 'limit', label: 'Próximo do limite', tone: 'neutral' });
  });

  it('"Falta para preventiva sem parada": vencida, próximo do limite, dentro do prazo, próximo ao prazo', () => {
    const out = run({
      materials: [mat('opp'), mat('due'), mat('lim'), mat('over')],
      preventives: [prev('1', 'opportunity', [['opp', 1]]), prev('2', 'due', [['due', 1]]), prev('3', 'limit', [['lim', 1]]), prev('4', 'overdue', [['over', 1]], -620)],
    });
    expect(out.rows.map((r) => r.materialId)).toEqual(['over', 'lim', 'due', 'opp']);
    expect(out.rows.map((r) => r.situation.label)).toEqual(['Vencida', 'Próximo do limite', 'Dentro do prazo', 'Próximo ao prazo']);
    expect(out.rows[0]!.situation.tone).toBe('late');
    expect(out.summary.prev).toEqual({ count: 4, cars: 4, overdue: 1 });
  });

  it('"Zerado e muito pedido": do mais pedido para o menos pedido em 90 dias, com as duas parcelas', () => {
    const out = run({
      materials: [
        mat('pouco', { reorderPoint: 2, reorderQty: 4 }),
        mat('muito', { reorderPoint: 20, reorderQty: 50 }),
        mat('abaixo', { stockQty: 1, reorderPoint: 3, reorderQty: 6 }),
        mat('noponto', { stockQty: 3, reorderPoint: 3, reorderQty: 6 }),
      ],
      demand: new Map([['pouco', dem(11)], ['muito', dem(30, 6)], ['abaixo', dem(7)], ['noponto', dem(2)]]),
    });
    expect(out.rows.map((r) => r.materialId)).toEqual(['muito', 'pouco', 'abaixo', 'noponto']);
    expect(out.rows.map((r) => r.situation.label)).toEqual(['Saldo zerado', 'Saldo zerado', 'Abaixo do ponto', 'Ponto de pedido']);
    expect(out.rows[0]!.demand).toEqual({ requests: 36, quantity: 36, applied: { count: 30, quantity: 30 }, requested: { count: 6, quantity: 6 } });
    expect(out.rows[0]!.missingQty).toBe(0);
    expect(out.rows[0]!.replenishQty).toBe(50);
  });

  it('zerado sem ponto de pedido entra quando foi pedido em 90 dias, e pede o cadastro', () => {
    const out = run({ materials: [mat('espelho'), mat('parado-ha-anos')], demand: new Map([['espelho', dem(5)]]) });
    expect(out.rows.map((r) => r.materialId)).toEqual(['espelho']);
    expect(out.rows[0]!.replenishQty).toBeNull();
    expect(out.rows[0]!.action).toEqual({ kind: 'catalog' });
  });

  it('no empate dentro da faixa, vem antes o mais pedido em 90 dias', () => {
    const out = run({
      materials: [mat('a'), mat('b')],
      stops: [stop('s1', '017', '2026-12-29', [['a', 1], ['b', 1]])],
      demand: new Map([['a', dem(3)], ['b', dem(40)]]),
    });
    expect(out.rows.map((r) => r.materialId)).toEqual(['b', 'a']);
  });

  it('a ordem das faixas é sempre: já falta, parada, sem parada, zerado', () => {
    const out = run({
      materials: [mat('zerado', { reorderPoint: 1 }), mat('prev'), mat('stop'), mat('now')],
      requests: [req('r', 'now')],
      stops: [stop('s', '017', '2026-12-29', [['stop', 1]])],
      preventives: [prev('305', 'due', [['prev', 1]])],
    });
    expect(out.rows.map((r) => r.band)).toEqual(['now', 'stop', 'prev', 'demand']);
  });
});

describe('compra registrada', () => {
  it('compra em aberto não tira o material da agenda: troca o selo, o próximo passo e desce a linha', () => {
    const out = run({
      materials: [mat('a'), mat('b')],
      stops: [stop('s1', '017', '2026-12-29', [['a', 1]]), stop('s2', '112', '2026-12-30', [['b', 1]])],
      purchases: new Map([['a', purchase('a')]]),
    });
    expect(out.purchasesAvailable).toBe(true);
    expect(out.rows.map((r) => r.materialId)).toEqual(['b', 'a']);
    const row = out.rows[1]!;
    expect(row.situation).toEqual({ kind: 'purchase', label: 'Compra a caminho', tone: 'info' });
    expect(row.action).toEqual({ kind: 'received', purchaseId: 'p-a' });
    expect(row.purchase).toMatchObject({ quantity: 20, expectedDay: '2026-12-30', overdue: false });
    // A peça ainda não chegou: a falta continua na conta.
    expect(row.missingQty).toBe(1);
  });

  it('previsão de chegada que já passou fica marcada como vencida', () => {
    const out = run({ materials: [mat('a', { reorderPoint: 1 })], purchases: new Map([['a', purchase('a', { expectedDay: '2026-12-27' })]]) });
    expect(out.rows[0]!.purchase!.overdue).toBe(true);
  });

  it('com OS esperando e compra a caminho, o selo segue o da OS e o próximo passo é o recebimento da compra', () => {
    const out = run({ materials: [mat('a')], requests: [req('r1', 'a')], purchases: new Map([['a', purchase('a')]]) });
    expect(out.rows[0]!.band).toBe('now');
    expect(out.rows[0]!.situation.label).toBe('Carro parado');
    // "Material chegou" somaria o saldo por fora da compra: a chegada entra por "Compra chegou".
    expect(out.rows[0]!.action).toEqual({ kind: 'received', purchaseId: 'p-a' });
    expect(out.rows[0]!.purchase).not.toBeNull();
  });

  it('com OS esperando e sem compra, o próximo passo continua sendo o da OS (prazo ou chegada)', () => {
    const out = run({ materials: [mat('a')], requests: [req('r1', 'a')], purchases: new Map() });
    expect(out.rows[0]!.action).toEqual({ kind: 'deadline', requestId: 'r1' });
  });

  it('sem a tabela de compras, a agenda sai inteira e avisa a tela', () => {
    const out = run({ materials: [mat('a', { reorderPoint: 1, reorderQty: 5 })], purchases: null });
    expect(out.purchasesAvailable).toBe(false);
    expect(out.rows[0]!.purchase).toBeNull();
    expect(out.rows[0]!.action).toEqual({ kind: 'purchase' });
  });
});
