import 'reflect-metadata';
import { GARAGE_FLOW_STAGES, VehicleStatus, type GarageFlowStageKey } from '@app/shared';
import {
  afterServiceStage,
  bottleneckOf,
  computeGarageFlow,
  fleetNow,
  flowCar,
  flowDuration,
  flowNote,
  flowStageOf,
  type FlowVehicle,
  type FlowWorkOrder,
} from './garage-flow';
import { flowWorkOrderOf, GarageFlowService } from './garage-flow.service';

const NOW = new Date('2026-12-21T15:00:00.000Z'); // 12h em São Paulo
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const ahead = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const H = 60;
const D = 24 * H;

function wo(over: Partial<FlowWorkOrder> = {}): FlowWorkOrder {
  return {
    id: 'wo-1',
    code: 'OS-2026-0001',
    openedAt: ago(10 * H),
    eta: null,
    techClosedAt: null,
    stageKey: 'IN_PROGRESS',
    cleaningStatus: null,
    cleaningFinishedAt: null,
    serviceStartedAt: null,
    partRequestedAt: null,
    partExpectedAt: null,
    ...over,
  };
}

let seq = 0;
function car(status: VehicleStatus, over: Partial<FlowVehicle> = {}): FlowVehicle {
  seq += 1;
  return { id: `v${seq}`, code: String(700 + seq), status, event: null, workOrder: null, queueEnteredAt: null, ...over };
}

const sum = (stages: Record<GarageFlowStageKey, { count: number }>) => GARAGE_FLOW_STAGES.reduce((n, k) => n + stages[k].count, 0);

/** Uma garagem com carro em todo estado, para as contas de ponta a ponta. */
function garage() {
  seq = 0;
  const vehicles: FlowVehicle[] = [
    ...Array.from({ length: 20 }, () => car(VehicleStatus.AVAILABLE)),
    ...Array.from({ length: 5 }, () => car(VehicleStatus.IN_LINE)),
    // Triagem: um dentro do SLA, um vencido.
    car(VehicleStatus.AWAITING_TRIAGE, { event: { reportedAt: ago(12), field: null } }),
    car(VehicleStatus.AWAITING_TRIAGE, { event: { reportedAt: ago(45), field: null } }),
    // Socorro há 20 min, dentro do prazo.
    car(VehicleStatus.FIELD_SERVICE, { event: { reportedAt: ago(40), field: { dispatchedAt: ago(20), startedAt: null, finishedAt: null, estimatedRepairMinutes: null, estimateSetAt: null, outcome: null } } }),
    // Fila: três carros, um travado por peça (Bacalhau saindo da fila), um com a previsão vencida.
    car(VehicleStatus.AWAITING_MAINTENANCE, { queueEnteredAt: ago(5 * H), workOrder: wo({ id: 'q1', stageKey: 'TO_START', eta: ahead(3 * H) }) }),
    car(VehicleStatus.AWAITING_MAINTENANCE, { queueEnteredAt: ago(30 * H), workOrder: wo({ id: 'q2', stageKey: 'TO_START', eta: ago(6 * H) }) }),
    car(VehicleStatus.AWAITING_MAINTENANCE, { id: 'stuck-queue', queueEnteredAt: ago(50 * H), workOrder: wo({ id: 'q3', stageKey: 'BACALHAU', partRequestedAt: ago(40 * H), partExpectedAt: ago(2 * D) }) }),
    // Oficina: dois carros, um travado por peça (Bacalhau saindo da oficina).
    car(VehicleStatus.IN_MAINTENANCE, { workOrder: wo({ id: 's1', serviceStartedAt: ago(90), eta: ahead(H) }) }),
    car(VehicleStatus.IN_MAINTENANCE, { id: 'stuck-shop', workOrder: wo({ id: 's2', stageKey: 'BACALHAU', partRequestedAt: ago(8 * D), partExpectedAt: ahead(D) }) }),
    // Bacalhau pelo status do carro (a OS aguarda peça).
    car(VehicleStatus.AWAITING_PART, { workOrder: wo({ id: 'p1', stageKey: 'BACALHAU', partRequestedAt: ago(3 * H) }) }),
    // Depois do encerramento técnico.
    car(VehicleStatus.IN_INSPECTION, { id: 'both', workOrder: wo({ id: 'a1', stageKey: 'AWAITING_INSPECTION', cleaningStatus: 'PENDING', techClosedAt: ago(2 * H) }) }),
    car(VehicleStatus.IN_INSPECTION, { id: 'clean', workOrder: wo({ id: 'a2', stageKey: 'AWAITING_INSPECTION', cleaningStatus: 'DONE', techClosedAt: ago(4 * H), cleaningFinishedAt: ago(H) }) }),
    car(VehicleStatus.IN_CLEANING, { id: 'washing', workOrder: wo({ id: 'a3', stageKey: 'IN_CLEANING', cleaningStatus: 'IN_PROGRESS', techClosedAt: ago(3 * H) }) }),
    car(VehicleStatus.IN_CLEANING, { id: 'ready', workOrder: wo({ id: 'a4', stageKey: 'READY_TO_RELEASE', cleaningStatus: 'DONE', techClosedAt: ago(6 * H), cleaningFinishedAt: ago(25) }) }),
    // Administrativo: fora de operação, sem etapa.
    car(VehicleStatus.OUT_OF_SERVICE),
  ];
  const stuck = new Map<string, VehicleStatus>([
    ['stuck-queue', VehicleStatus.AWAITING_MAINTENANCE],
    ['stuck-shop', VehicleStatus.IN_MAINTENANCE],
  ]);
  return { vehicles, stuck };
}

describe('flowDuration e flowNote', () => {
  it('minutos até 1 h, horas até 72 h, depois dias', () => {
    expect(flowDuration(0)).toBe('0 min');
    expect(flowDuration(45)).toBe('45 min');
    expect(flowDuration(59)).toBe('59 min');
    expect(flowDuration(60)).toBe('1 h');
    expect(flowDuration(50 * H + 20)).toBe('50 h');
    expect(flowDuration(71 * H)).toBe('71 h');
    expect(flowDuration(72 * H)).toBe('3 dias');
    expect(flowDuration(176 * H)).toBe('7 dias');
    expect(flowDuration(9 * D)).toBe('9 dias');
  });

  it('com prazo vencido o texto é o atraso', () => {
    expect(flowNote(300, null)).toBe('5 h');
    expect(flowNote(300, 20)).toBe('atraso de 20 min');
    expect(flowNote(300, 6 * H)).toBe('atraso de 6 h');
    expect(flowNote(300, 9 * D)).toBe('atraso de 9 dias');
  });
});

describe('fleetNow', () => {
  it('aplica o Bacalhau ao status e conta quem roda pelo status do carro', () => {
    const { vehicles, stuck } = garage();
    const f = fleetNow(vehicles, stuck);
    expect(f.total).toBe(39);
    expect(f.available).toBe(25);
    expect(f.byStatus).toEqual({
      AVAILABLE: 20,
      IN_LINE: 5,
      AWAITING_TRIAGE: 2,
      FIELD_SERVICE: 1,
      AWAITING_MAINTENANCE: 2,
      IN_MAINTENANCE: 1,
      AWAITING_PART: 3,
      IN_INSPECTION: 2,
      IN_CLEANING: 2,
      OUT_OF_SERVICE: 1,
    });
    expect(f.bacalhauFrom).toEqual({ AWAITING_MAINTENANCE: 1, IN_MAINTENANCE: 1 });
    expect(Object.values(f.byStatus).reduce((a, b) => a + b, 0)).toBe(f.total);
    expect(f.statusOf.get('stuck-queue')).toBe(VehicleStatus.AWAITING_PART);
  });
});

describe('etapa de cada carro', () => {
  it('status do carro → etapa; quem roda e o fora de operação não têm etapa', () => {
    expect(flowStageOf(VehicleStatus.AWAITING_TRIAGE, null)).toBe('triage');
    expect(flowStageOf(VehicleStatus.FIELD_SERVICE, null)).toBe('field');
    expect(flowStageOf(VehicleStatus.AWAITING_MAINTENANCE, null)).toBe('queue');
    expect(flowStageOf(VehicleStatus.IN_MAINTENANCE, null)).toBe('shop');
    expect(flowStageOf(VehicleStatus.AWAITING_PART, null)).toBe('part');
    expect(flowStageOf(VehicleStatus.AVAILABLE, null)).toBeNull();
    expect(flowStageOf(VehicleStatus.IN_LINE, null)).toBeNull();
    expect(flowStageOf(VehicleStatus.OUT_OF_SERVICE, null)).toBeNull();
  });

  it('inspeção e limpeza em paralelo: com as duas pendentes o carro conta na limpeza', () => {
    const st = VehicleStatus.IN_INSPECTION;
    expect(afterServiceStage(st, { stageKey: 'AWAITING_INSPECTION', cleaningStatus: 'PENDING' })).toBe('cleaning');
    expect(afterServiceStage(st, { stageKey: 'AWAITING_INSPECTION', cleaningStatus: 'IN_PROGRESS' })).toBe('cleaning');
    expect(afterServiceStage(st, { stageKey: 'AWAITING_INSPECTION', cleaningStatus: null })).toBe('cleaning');
    // Limpo, só falta o inspetor.
    expect(afterServiceStage(st, { stageKey: 'AWAITING_INSPECTION', cleaningStatus: 'DONE' })).toBe('inspection');
    // Aprovado, falta a limpeza.
    expect(afterServiceStage(st, { stageKey: 'AWAITING_CLEANING', cleaningStatus: 'PENDING' })).toBe('cleaning');
    expect(afterServiceStage(VehicleStatus.IN_CLEANING, { stageKey: 'IN_CLEANING', cleaningStatus: 'IN_PROGRESS' })).toBe('cleaning');
    // Limpo e aprovado.
    expect(afterServiceStage(VehicleStatus.IN_CLEANING, { stageKey: 'READY_TO_RELEASE', cleaningStatus: 'DONE' })).toBe('release');
  });

  it('avaria vista na limpeza: limpando conta na limpeza; limpo, espera a Manutenção na liberação', () => {
    expect(afterServiceStage(VehicleStatus.IN_CLEANING, { stageKey: 'CLEANING_DAMAGE', cleaningStatus: 'IN_PROGRESS' })).toBe('cleaning');
    expect(afterServiceStage(VehicleStatus.IN_CLEANING, { stageKey: 'CLEANING_DAMAGE', cleaningStatus: 'DONE' })).toBe('release');
  });

  it('sem OS ou com OS fora da fase vale o status do carro', () => {
    expect(afterServiceStage(VehicleStatus.IN_INSPECTION, null)).toBe('inspection');
    expect(afterServiceStage(VehicleStatus.IN_CLEANING, null)).toBe('cleaning');
    expect(afterServiceStage(VehicleStatus.IN_INSPECTION, { stageKey: 'REWORK', cleaningStatus: 'PENDING' })).toBe('inspection');
    expect(afterServiceStage(VehicleStatus.IN_CLEANING, { stageKey: 'AWAITING_TECH_CLOSE', cleaningStatus: null })).toBe('cleaning');
  });
});

describe('flowCar: tempo, atraso e texto por etapa', () => {
  const field = (over: Partial<NonNullable<NonNullable<FlowVehicle['event']>['field']>> = {}) => ({ dispatchedAt: ago(20), startedAt: null, finishedAt: null, estimatedRepairMinutes: null, estimateSetAt: null, outcome: null, ...over });

  it('triagem: do registro; atrasa depois de 30 min', () => {
    expect(flowCar(car(VehicleStatus.AWAITING_TRIAGE, { event: { reportedAt: ago(30), field: null } }), 'triage', NOW)).toMatchObject({ minutes: 30, late: false, note: '30 min' });
    expect(flowCar(car(VehicleStatus.AWAITING_TRIAGE, { event: { reportedAt: ago(31), field: null } }), 'triage', NOW)).toMatchObject({ minutes: 31, late: true, note: '31 min', workOrderId: null, workOrderCode: null });
  });

  it('socorro: do despacho; atrasa com mais de 1 h ou além da estimativa, só até o reparo acabar', () => {
    const at = (f: ReturnType<typeof field>) => flowCar(car(VehicleStatus.FIELD_SERVICE, { event: { reportedAt: ago(3 * H), field: f } }), 'field', NOW);
    expect(at(field())).toMatchObject({ minutes: 20, late: false, note: '20 min' });
    expect(at(field({ dispatchedAt: ago(61) }))).toMatchObject({ minutes: 61, late: true, note: '1 h' });
    // Estimou 10 min de reparo e começou há 15.
    expect(at(field({ startedAt: ago(15), estimatedRepairMinutes: 10 })).late).toBe(true);
    expect(at(field({ startedAt: ago(5), estimatedRepairMinutes: 10 })).late).toBe(false);
    expect(at(field({ dispatchedAt: ago(90), finishedAt: ago(5) })).late).toBe(false);
    expect(at(field({ dispatchedAt: ago(90), outcome: 'TOWED' })).late).toBe(false);
    // Sem registro do socorro, vale o registro da quebra.
    expect(flowCar(car(VehicleStatus.FIELD_SERVICE, { event: { reportedAt: ago(70), field: null } }), 'field', NOW)).toMatchObject({ minutes: 70, late: true });
  });

  it('fila: da entrada na fila; atrasa com a previsão de saída vencida', () => {
    const v = car(VehicleStatus.AWAITING_MAINTENANCE, { queueEnteredAt: ago(176 * H), workOrder: wo({ eta: null }) });
    expect(flowCar(v, 'queue', NOW)).toMatchObject({ minutes: 176 * H, late: false, note: '7 dias', workOrderId: 'wo-1', workOrderCode: 'OS-2026-0001' });
    expect(flowCar({ ...v, queueEnteredAt: ago(50 * H) }, 'queue', NOW).note).toBe('50 h');
    expect(flowCar({ ...v, workOrder: wo({ eta: ago(9 * D) }) }, 'queue', NOW)).toMatchObject({ late: true, lateMinutes: 9 * D, note: '7 dias' });
    expect(flowCar({ ...v, workOrder: wo({ eta: ahead(10) }) }, 'queue', NOW)).toMatchObject({ late: false, lateMinutes: null });
    // Sem entrada na fila: a abertura da OS; sem OS, a quebra.
    expect(flowCar({ ...v, queueEnteredAt: null }, 'queue', NOW).minutes).toBe(10 * H);
    expect(flowCar(car(VehicleStatus.AWAITING_MAINTENANCE, { event: { reportedAt: ago(33), field: null } }), 'queue', NOW).minutes).toBe(33);
  });

  it('oficina: do início do serviço; atrasa como a planilha da Garagem', () => {
    const v = car(VehicleStatus.IN_MAINTENANCE, { workOrder: wo({ serviceStartedAt: ago(45), eta: ago(2 * H) }) });
    expect(flowCar(v, 'shop', NOW)).toMatchObject({ minutes: 45, late: true, lateMinutes: 2 * H, note: 'atraso de 2 h' });
    expect(flowCar({ ...v, workOrder: wo({ serviceStartedAt: null }) }, 'shop', NOW)).toMatchObject({ minutes: 10 * H, late: false, note: '10 h' });
  });

  it('Bacalhau: do pedido da peça; atrasa só com o prazo da peça vencido', () => {
    const v = car(VehicleStatus.AWAITING_PART, { workOrder: wo({ partRequestedAt: ago(5 * D), partExpectedAt: ago(26 * H), eta: ahead(H) }) });
    expect(flowCar(v, 'part', NOW)).toMatchObject({ minutes: 5 * D, late: true, lateMinutes: 26 * H, note: '5 dias' });
    // A previsão da OS vencida não atrasa o Bacalhau: quem manda é o prazo da peça.
    expect(flowCar({ ...v, workOrder: wo({ partRequestedAt: ago(5 * D), partExpectedAt: ahead(D), eta: ago(H) }) }, 'part', NOW)).toMatchObject({ late: false, note: '5 dias' });
    expect(flowCar({ ...v, workOrder: wo({ partRequestedAt: ago(40), partExpectedAt: null }) }, 'part', NOW)).toMatchObject({ minutes: 40, late: false, note: '40 min' });
  });

  it('inspeção e limpeza do encerramento técnico; liberação do fim da limpeza', () => {
    const base = wo({ techClosedAt: ago(4 * H), cleaningFinishedAt: ago(25), cleaningStatus: 'DONE' });
    const v = car(VehicleStatus.IN_INSPECTION, { workOrder: base });
    expect(flowCar(v, 'inspection', NOW)).toMatchObject({ minutes: 4 * H, late: false, note: '4 h' });
    expect(flowCar(v, 'cleaning', NOW).minutes).toBe(4 * H);
    expect(flowCar(v, 'release', NOW)).toMatchObject({ minutes: 25, note: '25 min' });
    expect(flowCar({ ...v, workOrder: { ...base, eta: ago(90) } }, 'release', NOW)).toMatchObject({ late: true, note: 'atraso de 2 h' });
  });
});

describe('bottleneckOf', () => {
  const stages = (over: Partial<Record<GarageFlowStageKey, [count: number, late: number, oldest: number | null]>>) =>
    Object.fromEntries(
      GARAGE_FLOW_STAGES.map((k) => {
        const [count, late, oldestMinutes] = over[k] ?? [0, 0, null];
        return [k, { count, late, oldestMinutes }];
      }),
    ) as Record<GarageFlowStageKey, { count: number; late: number; oldestMinutes: number | null }>;

  it('nulo sem carro em etapa', () => {
    expect(bottleneckOf(stages({}))).toBeNull();
  });

  it('a etapa com mais atrasados, mesmo com menos carros', () => {
    expect(bottleneckOf(stages({ queue: [9, 1, 500], part: [3, 2, 100] }))).toBe('part');
  });

  it('empate nos atrasados: a espera mais longa', () => {
    expect(bottleneckOf(stages({ queue: [2, 1, 500], shop: [5, 1, 900], part: [1, 1, 100] }))).toBe('shop');
    expect(bottleneckOf(stages({ triage: [1, 0, 10], cleaning: [1, 0, 240] }))).toBe('cleaning');
  });

  it('empate em tudo: a primeira na ordem do fluxo; etapa vazia nunca ganha', () => {
    expect(bottleneckOf(stages({ shop: [1, 0, 60], queue: [1, 0, 60] }))).toBe('queue');
    expect(bottleneckOf(stages({ release: [1, 0, 5] }))).toBe('release');
  });
});

describe('computeGarageFlow', () => {
  it('fecha com o anel: frota, rodando e fora; etapas = fora − fora de operação', () => {
    const { vehicles, stuck } = garage();
    const f = fleetNow(vehicles, stuck);
    const flow = computeGarageFlow({ now: NOW, vehicles, stuck, openOrders: [], releasedToday: 4 });
    expect(flow.fleet).toBe(f.total);
    expect(flow.running).toBe(f.available);
    expect(flow.out).toBe(f.total - f.available);
    expect(flow.releasedToday).toBe(4);
    expect(flow.generatedAt).toBe(NOW.toISOString());
    // As etapas batem com o byStatus do Dashboard.
    expect(flow.stages.triage.count).toBe(f.byStatus.AWAITING_TRIAGE);
    expect(flow.stages.field.count).toBe(f.byStatus.FIELD_SERVICE);
    expect(flow.stages.queue.count).toBe(f.byStatus.AWAITING_MAINTENANCE);
    expect(flow.stages.shop.count).toBe(f.byStatus.IN_MAINTENANCE);
    expect(flow.stages.part.count).toBe(f.byStatus.AWAITING_PART);
    expect(flow.stages.inspection.count + flow.stages.cleaning.count + flow.stages.release.count).toBe(f.byStatus.IN_INSPECTION + f.byStatus.IN_CLEANING);
    // Invariante: a soma das etapas mais o fora de operação é a frota menos quem roda.
    expect(sum(flow.stages) + f.byStatus.OUT_OF_SERVICE).toBe(flow.out);
    expect(sum(flow.stages)).toBe(13);
  });

  it('sem carro fora de operação, a soma das etapas é exatamente `out`', () => {
    const { vehicles, stuck } = garage();
    const flow = computeGarageFlow({ now: NOW, vehicles: vehicles.filter((v) => v.status !== VehicleStatus.OUT_OF_SERVICE), stuck, openOrders: [], releasedToday: 0 });
    expect(flow.out).toBe(13);
    expect(sum(flow.stages)).toBe(flow.out);
  });

  it('Bacalhau: sai da fila e da oficina e conta uma vez só, com o relógio do pedido da peça', () => {
    const { vehicles, stuck } = garage();
    const flow = computeGarageFlow({ now: NOW, vehicles, stuck, openOrders: [], releasedToday: 0 });
    expect(flow.stages.part.cars.map((c) => c.vehicleId)).toEqual(['stuck-shop', 'stuck-queue', expect.any(String)]);
    expect(flow.stages.queue.cars.some((c) => c.vehicleId === 'stuck-queue')).toBe(false);
    expect(flow.stages.shop.cars.some((c) => c.vehicleId === 'stuck-shop')).toBe(false);
    expect(flow.stages.part).toMatchObject({ count: 3, late: 1, oldestMinutes: 8 * D });
    expect(flow.stages.part.cars.find((c) => c.vehicleId === 'stuck-queue')).toMatchObject({ late: true, lateMinutes: 48 * H });
  });

  it('paralelo: o carro com inspeção e limpeza pendentes conta uma vez, na limpeza', () => {
    const { vehicles, stuck } = garage();
    const flow = computeGarageFlow({ now: NOW, vehicles, stuck, openOrders: [], releasedToday: 0 });
    expect(flow.stages.cleaning.cars.map((c) => c.vehicleId)).toEqual(['washing', 'both']);
    expect(flow.stages.inspection.cars.map((c) => c.vehicleId)).toEqual(['clean']);
    expect(flow.stages.release.cars.map((c) => c.vehicleId)).toEqual(['ready']);
    const everywhere = GARAGE_FLOW_STAGES.flatMap((k) => flow.stages[k].cars.map((c) => c.vehicleId));
    expect(new Set(everywhere).size).toBe(everywhere.length);
  });

  it('cada etapa: atrasados, espera mais longa e carros do mais antigo para o mais novo', () => {
    const { vehicles, stuck } = garage();
    const flow = computeGarageFlow({ now: NOW, vehicles, stuck, openOrders: [], releasedToday: 0 });
    expect(flow.stages.triage).toMatchObject({ key: 'triage', count: 2, late: 1, oldestMinutes: 45 });
    expect(flow.stages.triage.cars.map((c) => c.minutes)).toEqual([45, 12]);
    expect(flow.stages.queue).toMatchObject({ count: 2, late: 1, oldestMinutes: 30 * H });
    expect(flow.stages.queue.cars[0]).toMatchObject({ late: true, lateMinutes: 6 * H, note: '30 h', workOrderId: 'q2' });
    expect(flow.stages.queue.maxLateMinutes).toBe(6 * H);
    expect(flow.stages.field.maxLateMinutes).toBeNull();
    expect(flow.stages.field).toMatchObject({ count: 1, late: 0, oldestMinutes: 20 });
    // Triagem, fila e Bacalhau têm 1 atrasado cada: ganha a espera mais longa.
    expect(flow.bottleneck).toBe('part');
  });

  it('etapa vazia: zero, sem espera e sem carros; garagem vazia não tem gargalo', () => {
    seq = 0;
    const vehicles = [car(VehicleStatus.AVAILABLE), car(VehicleStatus.IN_LINE)];
    const flow = computeGarageFlow({ now: NOW, vehicles, stuck: new Map(), openOrders: [], releasedToday: 0 });
    expect(flow).toMatchObject({ fleet: 2, running: 2, out: 0, bottleneck: null });
    for (const k of GARAGE_FLOW_STAGES) expect(flow.stages[k]).toEqual({ key: k, count: 0, late: 0, oldestMinutes: null, maxLateMinutes: null, cars: [] });
  });

  it('lista TODOS os carros da etapa (nenhuma lista esconde itens)', () => {
    seq = 0;
    const vehicles = Array.from({ length: 60 }, (_, i) => car(VehicleStatus.AWAITING_MAINTENANCE, { queueEnteredAt: ago(i + 1) }));
    const flow = computeGarageFlow({ now: NOW, vehicles, stuck: new Map(), openOrders: [], releasedToday: 0 });
    expect(flow.stages.queue.count).toBe(60);
    expect(flow.stages.queue.cars).toHaveLength(60);
    expect(flow.stages.queue.cars[0]!.minutes).toBe(60);
    expect(flow.stages.queue.oldestMinutes).toBe(60);
  });

  it('um relógio por etapa: no serviço, atrasados primeiro, do maior atraso para o menor; depois os demais pelo tempo', () => {
    seq = 0;
    const shop = (id: string, startedMin: number, eta: Date | null) => car(VehicleStatus.IN_MAINTENANCE, { id, workOrder: wo({ serviceStartedAt: ago(startedMin), eta }) });
    // Os números reais de QA: o carro há mais tempo na oficina (22 dias) não é o de maior atraso (24 dias).
    const vehicles = [shop('a', 22 * D, ago(14 * D)), shop('b', 20 * D, ago(24 * D)), shop('c', 30 * D, null), shop('d', 2 * D, ago(10 * D)), shop('e', 5 * H, ahead(H))];
    const flow = computeGarageFlow({ now: NOW, vehicles, stuck: new Map(), openOrders: [], releasedToday: 0 });
    expect(flow.stages.shop.cars.map((c) => [c.vehicleId, c.note])).toEqual([
      ['b', 'atraso de 24 dias'],
      ['a', 'atraso de 14 dias'],
      ['d', 'atraso de 10 dias'],
      ['c', '30 dias'],
      ['e', '5 h'],
    ]);
    // A espera mais longa segue sendo a maior da etapa, não a do primeiro da lista.
    expect(flow.stages.shop).toMatchObject({ count: 5, late: 3, oldestMinutes: 30 * D, maxLateMinutes: 24 * D });
  });

  it('um relógio por etapa: na espera, a lista vai da espera mais longa para a mais curta e o texto é sempre a espera', () => {
    seq = 0;
    const part = (id: string, requestedMin: number, expected: Date | null) => car(VehicleStatus.AWAITING_PART, { id, workOrder: wo({ partRequestedAt: ago(requestedMin), partExpectedAt: expected }) });
    const vehicles = [part('late', 9 * D, ago(4 * D)), part('old', 10 * D, ahead(D)), part('new', 7 * D, null)];
    const flow = computeGarageFlow({ now: NOW, vehicles, stuck: new Map(), openOrders: [], releasedToday: 0 });
    expect(flow.stages.part.cars.map((c) => [c.vehicleId, c.note, c.late])).toEqual([
      ['old', '10 dias', false],
      ['late', '9 dias', true],
      ['new', '7 dias', false],
    ]);
    expect(flow.stages.part).toMatchObject({ late: 1, oldestMinutes: 10 * D, maxLateMinutes: 4 * D });
  });

  it('rodando com a ficha aberta: segue rodando, conta o carro uma vez e ignora quem está em etapa', () => {
    const { vehicles, stuck } = garage();
    const runningCar = vehicles[0]!;
    const inLine = vehicles[21]!;
    const inShop = vehicles.find((v) => v.status === VehicleStatus.IN_MAINTENANCE)!;
    const order = (vehicle: FlowVehicle, id: string, since: Date, eta: Date | null = null) => ({ vehicleId: vehicle.id, vehicleCode: vehicle.code, workOrderId: id, workOrderCode: id.toUpperCase(), since, eta, deferred: id === 'o-new' || id === 'o-shop' });
    const before = computeGarageFlow({ now: NOW, vehicles, stuck, openOrders: [], releasedToday: 0 });
    const flow = computeGarageFlow({
      now: NOW,
      vehicles,
      stuck,
      openOrders: [order(runningCar, 'o-new', ago(H)), order(runningCar, 'o-old', ago(3 * D)), order(inLine, 'o-line', ago(2 * H), ago(30)), order(inShop, 'o-shop', ago(H))],
      releasedToday: 0,
    });
    expect(inLine.status).toBe(VehicleStatus.IN_LINE);
    expect(flow.runningWithOpenOrder.count).toBe(2);
    // Deferido pela Triagem: só o carro que tem uma ficha de deferimento (a do carro em etapa não conta).
    expect(flow.runningWithOpenOrder.deferred).toBe(1);
    expect(flow.runningWithOpenOrder.cars).toEqual([
      { vehicleId: runningCar.id, vehicleCode: runningCar.code, workOrderId: 'o-old', workOrderCode: 'O-OLD', minutes: 3 * D, late: false, lateMinutes: null, note: '3 dias' },
      { vehicleId: inLine.id, vehicleCode: inLine.code, workOrderId: 'o-line', workOrderCode: 'O-LINE', minutes: 2 * H, late: true, lateMinutes: 30, note: 'atraso de 30 min' },
    ]);
    // Não mexe no anel nem nas etapas.
    expect(flow.running).toBe(before.running);
    expect(flow.out).toBe(before.out);
    expect(sum(flow.stages)).toBe(sum(before.stages));
  });

  it('carro rodando marcado como travado por peça (dado torto) não entra em etapa: as etapas seguem fechando com `out`', () => {
    seq = 0;
    const vehicles = [car(VehicleStatus.AVAILABLE, { id: 'odd' }), car(VehicleStatus.IN_MAINTENANCE)];
    const flow = computeGarageFlow({ now: NOW, vehicles, stuck: new Map([['odd', VehicleStatus.AVAILABLE]]), openOrders: [], releasedToday: 0 });
    expect(flow.out).toBe(1);
    expect(sum(flow.stages)).toBe(1);
  });
});

describe('flowWorkOrderOf (formato real da consulta)', () => {
  const task = (status: string, startedAt: Date | null = null) => ({ status, reopenedCount: 0, startedAt });
  const part = (requestedAt: Date, waiting: { expectedAt: Date; resolvedAt: Date | null } | null = null) => ({ requestedAt, partWaiting: waiting });
  const row = (over: Record<string, unknown> = {}) =>
    ({
      id: 'wo-9',
      code: 'OS-2026-0420',
      type: 'CORRECTIVE',
      status: 'IN_PROGRESS',
      openedAt: ago(2 * D),
      estimatedCompletionAt: null,
      techClosedAt: null,
      releasedAt: null,
      tasks: [task('IN_PROGRESS', ago(5 * H)), task('PENDING')],
      cleaning: null,
      cleaningOrderOf: [],
      queueEntry: { estimatedCompletionAt: ago(H) },
      materialRequests: [],
      linked: [],
      ...over,
    }) as never;

  it('previsão da OS ou, sem ela, a da fila; início = o primeiro serviço, inclusive o da preventiva encaixada', () => {
    expect(flowWorkOrderOf(row())).toMatchObject({ id: 'wo-9', code: 'OS-2026-0420', stageKey: 'IN_PROGRESS', eta: ago(H), serviceStartedAt: ago(5 * H), partRequestedAt: null, partExpectedAt: null });
    expect(flowWorkOrderOf(row({ estimatedCompletionAt: ahead(H) })).eta).toEqual(ahead(H));
    expect(flowWorkOrderOf(row({ linked: [{ tasks: [task('DONE', ago(9 * H)), task('CANCELLED', ago(20 * H))], materialRequests: [] }] })).serviceStartedAt).toEqual(ago(9 * H));
  });

  it('peça: o pedido aberto mais antigo e o prazo mais antigo ainda não atendido, somando a OS ligada', () => {
    const w = flowWorkOrderOf(
      row({
        status: 'WAITING_PART',
        tasks: [task('BLOCKED_BY_MATERIAL', ago(30 * H))],
        materialRequests: [part(ago(20 * H), { expectedAt: ago(2 * H), resolvedAt: ago(H) }), part(ago(10 * H), { expectedAt: ahead(D), resolvedAt: null })],
        linked: [{ tasks: [], materialRequests: [part(ago(26 * H), { expectedAt: ago(3 * H), resolvedAt: null })] }],
      }),
    );
    expect(w).toMatchObject({ stageKey: 'BACALHAU', partRequestedAt: ago(26 * H), partExpectedAt: ago(3 * H) });
  });

  it('depois do encerramento: a etapa da OS e a limpeza', () => {
    const closed = { status: 'IN_INSPECTION', techClosedAt: ago(3 * H) };
    const cleaning = (status: string, finishedAt: Date | null = null) => ({ status, reason: null, finishedAt, _count: { damageReports: 0 } });
    expect(flowWorkOrderOf(row({ ...closed, tasks: [task('IN_INSPECTION')], cleaning: cleaning('PENDING') }))).toMatchObject({ stageKey: 'AWAITING_INSPECTION', cleaningStatus: 'PENDING', techClosedAt: ago(3 * H) });
    expect(flowWorkOrderOf(row({ ...closed, tasks: [task('APPROVED')], cleaning: cleaning('IN_PROGRESS') }))).toMatchObject({ stageKey: 'IN_CLEANING', cleaningStatus: 'IN_PROGRESS' });
    expect(flowWorkOrderOf(row({ ...closed, tasks: [task('APPROVED')], cleaning: cleaning('DONE', ago(20)) }))).toMatchObject({ stageKey: 'READY_TO_RELEASE', cleaningStatus: 'DONE', cleaningFinishedAt: ago(20) });
  });
});

describe('GarageFlowService', () => {
  it('cinco consultas, nenhuma por carro, e o detalhe só de quem está fora da rua', async () => {
    const fleet = [
      { id: 'a', code: '701', status: 'AVAILABLE' },
      { id: 'b', code: '702', status: 'AWAITING_TRIAGE' },
      { id: 'c', code: '703', status: 'IN_MAINTENANCE' },
      { id: 'd', code: '704', status: 'IN_LINE' },
    ];
    const detail = [
      { id: 'b', failureEvents: [{ status: 'RECALLED', reportedAt: ago(5), fieldService: null }, { status: 'REGISTERED', reportedAt: ago(40), fieldService: null }], workOrders: [], queueEntries: [] },
      { id: 'c', failureEvents: [], workOrders: [], queueEntries: [] },
    ];
    const vehicleFindMany = jest.fn().mockImplementation((args: { select: Record<string, unknown> }) => Promise.resolve('failureEvents' in args.select ? detail : fleet));
    const workOrderFindMany = jest
      .fn()
      // bacalhauVehicles
      .mockResolvedValueOnce([])
      // OS aguardando atuação de carro rodando
      .mockResolvedValueOnce([
        { id: 'w1', code: 'OS-1', openedAt: ago(60), signalledAt: ago(120), estimatedCompletionAt: null, vehicleId: 'a', vehicle: { code: '701' }, event: null },
        { id: 'w2', code: 'OS-2', openedAt: ago(30), signalledAt: null, estimatedCompletionAt: null, vehicleId: 'd', vehicle: { code: '704' }, event: { status: 'DEFERRED' } },
      ]);
    const count = jest.fn().mockResolvedValue(7);
    const prisma = { vehicle: { findMany: vehicleFindMany }, workOrder: { findMany: workOrderFindMany, count } };
    const flow = await new GarageFlowService(prisma as never).build(NOW);

    expect(vehicleFindMany).toHaveBeenCalledTimes(2);
    expect(workOrderFindMany).toHaveBeenCalledTimes(2);
    expect(count).toHaveBeenCalledTimes(1);
    // O detalhe não busca quem roda.
    const detailCall = vehicleFindMany.mock.calls.find((c) => 'failureEvents' in c[0].select)![0];
    expect(detailCall.where.status).toEqual({ notIn: ['AVAILABLE', 'IN_LINE'] });
    // Liberadas hoje: desde a 0h de São Paulo (03:00 UTC).
    expect(count.mock.calls[0][0].where.releasedAt.gte.toISOString()).toBe('2026-12-21T03:00:00.000Z');
    expect(flow).toMatchObject({ fleet: 4, running: 2, out: 2, releasedToday: 7, bottleneck: 'triage' });
    // A quebra que espera decisão, não a mais recente de outro estado.
    expect(flow.stages.triage.cars[0]).toMatchObject({ vehicleId: 'b', vehicleCode: '702', minutes: 40, late: true });
    expect(flow.stages.shop.count).toBe(1);
    // Duas fichas abertas rodando; só a que nasceu de um deferimento da Triagem conta em `deferred`.
    expect(workOrderFindMany.mock.calls[1][0].select.event).toEqual({ select: { status: true } });
    expect(flow.runningWithOpenOrder).toEqual({
      count: 2,
      deferred: 1,
      cars: [
        { vehicleId: 'a', vehicleCode: '701', workOrderId: 'w1', workOrderCode: 'OS-1', minutes: 120, late: false, lateMinutes: null, note: '2 h' },
        { vehicleId: 'd', vehicleCode: '704', workOrderId: 'w2', workOrderCode: 'OS-2', minutes: 30, late: false, lateMinutes: null, note: '30 min' },
      ],
    });
  });
});
