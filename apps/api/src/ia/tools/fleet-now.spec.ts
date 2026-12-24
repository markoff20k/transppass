/* eslint-disable @typescript-eslint/no-explicit-any -- os testes leem campos fundos da saída em JSON da ferramenta */
import 'reflect-metadata';
import { AVAILABLE_STATUSES, GARAGE_FLOW_STAGES, VehicleStatus, garageFlowRunningPct, type GarageSheet, type GarageSheetRow, type OfficeStatus } from '@app/shared';
import { computeGarageFlow, fleetNow, type FlowVehicle, type FlowWorkOrder } from '../../dashboard/garage-flow';
import { countersOf } from '../../garage/garage.service';
import { buildFleetNowTools, fleetNowOut, fleetNowSchema, fmtDateTime, LIST_DEFAULT, MAX_OUT_CHARS, ringSituation, RUNNING_TARGET_PCT, shown, type FleetNowDeps } from './fleet-now';

const NOW = new Date('2026-12-21T15:00:00.000Z'); // 12h em São Paulo
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const ahead = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const H = 60;
const D = 24 * H;

function wo(id: string, over: Partial<FlowWorkOrder> = {}): FlowWorkOrder {
  return {
    id,
    code: `OS-${id}`,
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

function row(over: Partial<GarageSheetRow> & { workOrderId: string; vehicleId: string; status: OfficeStatus }): GarageSheetRow {
  const box = { checked: false, enabled: true };
  return {
    workOrderCode: `OS-${over.workOrderId}`,
    workOrderStatus: 'IN_PROGRESS',
    vehicleCode: '000',
    typeLetter: 'C',
    failure: { title: 'Freio: lona gasta', detail: null },
    isSafety: false,
    enteredAt: ago(10 * H).toISOString(),
    openedAt: ago(10 * H).toISOString(),
    startedAt: null,
    eta: null,
    lateMinutes: null,
    mechanics: [],
    stage: null,
    stageKey: 'IN_PROGRESS',
    boxes: { O: box, A: box, B: box, L: box },
    nextStep: null,
    releasedAt: null,
    tasks: [],
    openPartRequests: 0,
    suggestedTechnician: null,
    ...over,
  } as GarageSheetRow;
}

interface World {
  vehicles: FlowVehicle[];
  stuck: Map<string, VehicleStatus>;
  rows: GarageSheetRow[];
  /** Veículos de apoio (fora do universo do anel). */
  support: { id: string; code: string; ccoPrefix: string | null; application: string; isActive: boolean; status: VehicleStatus }[];
  events?: { vehicleId: string; reportedDescription: string | null; catalogItem: { description: string } | null }[];
  releasedToday?: number;
  openOrders?: Parameters<typeof computeGarageFlow>[0]['openOrders'];
}

/** A garagem de garage-flow.spec.ts: carro em todo estado, dois em Bacalhau que o status ainda mostra em outra etapa. */
function world(): World {
  seq = 0;
  const vehicles: FlowVehicle[] = [
    ...Array.from({ length: 20 }, () => car(VehicleStatus.AVAILABLE)),
    ...Array.from({ length: 5 }, () => car(VehicleStatus.IN_LINE)),
    car(VehicleStatus.AWAITING_TRIAGE, { id: 'tri-ok', event: { reportedAt: ago(12), field: null } }),
    car(VehicleStatus.AWAITING_TRIAGE, { id: 'tri-late', event: { reportedAt: ago(45), field: null } }),
    car(VehicleStatus.FIELD_SERVICE, { event: { reportedAt: ago(40), field: { dispatchedAt: ago(20), startedAt: null, finishedAt: null, estimatedRepairMinutes: null, estimateSetAt: null, outcome: null } } }),
    car(VehicleStatus.AWAITING_MAINTENANCE, { id: 'q-new', queueEnteredAt: ago(5 * H), workOrder: wo('q1', { stageKey: 'TO_START', eta: ahead(3 * H) }) }),
    car(VehicleStatus.AWAITING_MAINTENANCE, { id: 'q-old', queueEnteredAt: ago(30 * H), workOrder: wo('q2', { stageKey: 'TO_START', eta: ago(6 * H) }) }),
    car(VehicleStatus.AWAITING_MAINTENANCE, { id: 'stuck-queue', queueEnteredAt: ago(50 * H), workOrder: wo('q3', { stageKey: 'BACALHAU', partRequestedAt: ago(40 * H), partExpectedAt: ago(2 * D) }) }),
    car(VehicleStatus.IN_MAINTENANCE, { id: 'shop', workOrder: wo('s1', { serviceStartedAt: ago(90), eta: ago(9 * D) }) }),
    car(VehicleStatus.IN_MAINTENANCE, { id: 'stuck-shop', workOrder: wo('s2', { stageKey: 'BACALHAU', partRequestedAt: ago(8 * D), partExpectedAt: ahead(D) }) }),
    car(VehicleStatus.AWAITING_PART, { workOrder: wo('p1', { stageKey: 'BACALHAU', partRequestedAt: ago(3 * H) }) }),
    car(VehicleStatus.IN_INSPECTION, { workOrder: wo('a2', { stageKey: 'AWAITING_INSPECTION', cleaningStatus: 'DONE', techClosedAt: ago(4 * H), cleaningFinishedAt: ago(H) }) }),
    car(VehicleStatus.IN_CLEANING, { workOrder: wo('a3', { stageKey: 'IN_CLEANING', cleaningStatus: 'IN_PROGRESS', techClosedAt: ago(3 * H) }) }),
    car(VehicleStatus.IN_CLEANING, { workOrder: wo('a4', { stageKey: 'READY_TO_RELEASE', cleaningStatus: 'DONE', techClosedAt: ago(6 * H), cleaningFinishedAt: ago(25) }) }),
    car(VehicleStatus.OUT_OF_SERVICE, { id: 'adm' }),
  ];
  const stuck = new Map<string, VehicleStatus>([
    ['stuck-queue', VehicleStatus.AWAITING_MAINTENANCE],
    ['stuck-shop', VehicleStatus.IN_MAINTENANCE],
  ]);
  const rows = [
    row({ workOrderId: 'q1', vehicleId: 'q-new', status: 'PENDENTE', nextStep: 'START' }),
    row({ workOrderId: 'q2', vehicleId: 'q-old', status: 'PENDENTE', lateMinutes: 6 * H, eta: ago(6 * H).toISOString() }),
    row({ workOrderId: 'q3', vehicleId: 'stuck-queue', status: 'BACALHAU', openPartRequests: 1 }),
    row({ workOrderId: 's1', vehicleId: 'shop', status: 'SERVICO', mechanics: ['Zé', 'Tião'], lateMinutes: 9 * D, eta: ago(9 * D).toISOString() }),
    row({ workOrderId: 's2', vehicleId: 'stuck-shop', status: 'BACALHAU', openPartRequests: 2 }),
    row({ workOrderId: 'a2', vehicleId: 'v35', status: 'SERVICO', stage: 'inspeção', nextStep: 'RELEASE' }),
    // OS aberta à mão num guincho: é ficha da Garagem, não é carro indisponível da frota.
    row({ workOrderId: 'm1', vehicleId: 'g1', status: 'AGUARDANDO', openPartRequests: 1 }),
    row({ workOrderId: 'r1', vehicleId: 'v1', status: 'ENCERRADA', releasedAt: ago(2 * H).toISOString() }),
    row({ workOrderId: 'r2', vehicleId: 'v2', status: 'ENCERRADA', releasedAt: ago(H).toISOString(), typeLetter: 'L' }),
  ];
  const support = [
    { id: 'g1', code: '9001', ccoPrefix: null, application: 'GUINCHO', isActive: true, status: VehicleStatus.IN_MAINTENANCE },
    { id: 'g2', code: '9002', ccoPrefix: null, application: 'TREINAMENTO', isActive: true, status: VehicleStatus.AVAILABLE },
  ];
  return { vehicles, stuck, rows, support, releasedToday: 4 };
}

const prefixOf = (code: string) => `81${code}`;

function deps(w: World): { deps: FleetNowDeps; flow: ReturnType<typeof computeGarageFlow>; eventFind: jest.Mock } {
  const flow = computeGarageFlow({ now: NOW, vehicles: w.vehicles, stuck: w.stuck, openOrders: w.openOrders ?? [], releasedToday: w.releasedToday ?? 0 });
  const fleetRows = w.vehicles.map((v) => ({ id: v.id, code: v.code, ccoPrefix: prefixOf(v.code), application: 'FROTA', isActive: true, status: v.status }));
  const all = [...fleetRows, ...w.support];
  const sheet: GarageSheet = { generatedAt: NOW.toISOString(), rows: w.rows, counters: countersOf(w.rows, w.vehicles.length) };
  const eventFind = jest.fn().mockResolvedValue(w.events ?? []);
  const prisma = { vehicle: { findMany: jest.fn().mockResolvedValue(all) }, failureEvent: { findMany: eventFind } };
  return {
    flow,
    eventFind,
    deps: {
      prisma: prisma as never,
      garage: { sheet: jest.fn().mockResolvedValue(sheet) },
      garageFlow: { build: jest.fn().mockResolvedValue(flow) },
      now: () => NOW,
      resolveVehicle: async (ref: string) => {
        const v = all.find((x) => x.ccoPrefix === ref || x.code === ref || `ABC${x.code}` === ref);
        return v ? { id: v.id, code: v.code, ccoPrefix: v.ccoPrefix, plate: `ABC${v.code}` } : null;
      },
    },
  };
}

const stage = (out: any, name: string) => out.fluxoDaGaragem.etapas.find((e: any) => e.etapa === name);

describe('frota_agora: os números do anel e do fluxo', () => {
  it('frota, em operação, percentual e indisponíveis são os do fluxo do Dashboard; apoio fica à parte', async () => {
    const w = world();
    const { deps: d, flow } = deps(w);
    const out: any = await fleetNowOut(d, {});

    expect(out.emOperacaoAgora).toMatchObject({ frota: flow.fleet, emOperacao: flow.running, indisponiveis: flow.out, pct: garageFlowRunningPct(flow), metaPct: 93 });
    // 38 carros da frota, 25 rodando: o guincho e o carro de treinamento não entram na conta.
    expect(out.emOperacaoAgora).toMatchObject({ frota: 38, emOperacao: 25, indisponiveis: 13, pct: 65.8 });
    expect(out.emOperacaoAgora.situacao).toContain('abaixo da meta');
    expect(out.emOperacaoAgora.nota).toContain('NÃO é a Disponibilidade operacional');
    expect(out.apoio).toMatchObject({ veiculos: 2, indisponiveis: 1 });
    expect(out.apoio.lista).toEqual(['9001 (guincho, Em manutenção)']);
    expect(out.agora).toBe('21/12/2026 12:00');
    expect(out.cobertura).toContain('neste instante');
  });

  it('cada etapa traz a contagem, os atrasados e o relógio do cartão; etapas + fora de operação = indisponíveis', async () => {
    const { deps: d, flow } = deps(world());
    const out: any = await fleetNowOut(d, {});

    const names = { triage: 'Triagem', field: 'Socorro', queue: 'Fila da garagem', shop: 'Oficina', part: 'Bacalhau', inspection: 'Inspeção', cleaning: 'Limpeza', release: 'Liberação' } as const;
    for (const key of GARAGE_FLOW_STAGES) {
      const e = stage(out, names[key]);
      expect(e.carros).toBe(flow.stages[key].count);
      if (flow.stages[key].count) expect(e.atrasados).toBe(flow.stages[key].late);
    }
    const staged = out.fluxoDaGaragem.etapas.reduce((n: number, e: any) => n + e.carros, 0);
    expect(out.fluxoDaGaragem.nasEtapas).toBe(staged);
    expect(staged + out.fluxoDaGaragem.foraDeOperacao.carros).toBe(out.emOperacaoAgora.indisponiveis);
    expect(out.fluxoDaGaragem.foraDeOperacao).toMatchObject({ carros: 1, lista: ['81738'] });
    expect(out.fluxoDaGaragem.liberadosHoje).toBe(4);

    // Triagem: espera, com o atraso só marcado (prazo de 30 min vencido).
    expect(stage(out, 'Triagem')).toMatchObject({ carros: 2, atrasados: 1, maisAntigoHa: '45 min' });
    expect(stage(out, 'Triagem').lista[0]).toMatchObject({ carro: '81727', naEtapaHa: '45 min', atrasado: true });
    // Oficina: o atraso pela previsão de saída, com o tamanho, o status da Garagem e os mecânicos.
    expect(stage(out, 'Oficina').lista[0]).toMatchObject({ carro: '81732', os: 'OS-s1', atrasado: true, atraso: '9 dias', statusNaGaragem: 'Serviço', mecanicos: 'Zé, Tião', motivo: 'Freio: lona gasta' });
    expect(stage(out, 'Inspeção').lista[0].statusNaGaragem).toBe('Serviço (inspeção)');
  });

  it('gargalo: a etapa que o sistema escolheu, com o relógio dela', async () => {
    const { deps: d, flow } = deps(world());
    const out: any = await fleetNowOut(d, {});
    // Fila, Oficina, Bacalhau e Triagem têm 1 atrasado cada; no empate vence a espera mais longa (Bacalhau, 8 dias).
    expect(flow.bottleneck).toBe('part');
    expect(out.fluxoDaGaragem.gargalo).toMatchObject({ etapa: 'Bacalhau', carros: 3, atrasados: 1, relogio: 'tempo de espera', maisAntigoHa: '8 dias' });
  });

  it('gargalo numa etapa de serviço fala do maior atraso', async () => {
    seq = 0;
    const vehicles = [car(VehicleStatus.AVAILABLE), car(VehicleStatus.IN_MAINTENANCE, { workOrder: wo('s1', { eta: ago(5 * H) }) })];
    const { deps: d } = deps({ vehicles, stuck: new Map(), rows: [], support: [] });
    const out: any = await fleetNowOut(d, {});
    expect(out.fluxoDaGaragem.gargalo).toMatchObject({ etapa: 'Oficina', carros: 1, atrasados: 1, relogio: 'atraso pela previsão de saída', maiorAtraso: '5 h' });
  });
});

describe('frota_agora: Bacalhau e fila pela regra da Garagem', () => {
  it('o carro travado por peça sai da etapa do status dele e conta no Bacalhau', async () => {
    const w = world();
    const { deps: d } = deps(w);
    const out: any = await fleetNowOut(d, { etapa: 'bacalhau' });

    // A base do anel (fleetNow): 1 pelo status + 2 que o status ainda mostra na fila e na oficina.
    const ring = fleetNow(w.vehicles, w.stuck);
    expect(out.bacalhau.carrosParadosPorPeca).toBe(ring.byStatus[VehicleStatus.AWAITING_PART]);
    expect(out.bacalhau).toMatchObject({ carrosParadosPorPeca: 3, comPrazoDaPecaVencido: 1, fichasEmBacalhauNaGaragem: 2 });
    expect(stage(out, 'Bacalhau').lista.map((c: any) => c.carro)).toEqual(['81733', '81731', '81734']);
    expect(stage(out, 'Bacalhau').mostrando).toBe('todos (3)');
    // No Bacalhau o prazo que vence é o da peça, e a saída diz isso (não chama de atraso da OS).
    expect(stage(out, 'Bacalhau').lista[1]).toMatchObject({ carro: '81731', atrasado: true, prazoDaPecaVencidoHa: '48 h' });
    expect(stage(out, 'Bacalhau').lista[1].atraso).toBeUndefined();
  });

  it('fila = cartão "Fila da garagem": status aguardando manutenção menos o Bacalhau, com o mais antigo', async () => {
    const w = world();
    const { deps: d } = deps(w);
    const out: any = await fleetNowOut(d, {});

    // A conta do Dashboard (dashboard.service.ts, inQueue): carros na fila que não estão travados por peça.
    const dashboardQueue = w.vehicles.filter((v) => v.status === VehicleStatus.AWAITING_MAINTENANCE && !w.stuck.has(v.id));
    const ring = fleetNow(w.vehicles, w.stuck);
    expect(out.fila.esperandoValeta).toBe(dashboardQueue.length);
    expect(out.fila.emManutencaoNaOficina).toBe(ring.byStatus[VehicleStatus.IN_MAINTENANCE]);
    // O mais antigo é o de 30 h: o de 50 h está em Bacalhau e não conta na espera da valeta.
    expect(out.fila).toMatchObject({ esperandoValeta: 2, maisAntigo: { carro: '81730', esperaHa: '30 h' }, comPrevisaoVencida: 1, emManutencaoNaOficina: 1 });
  });

  it('fila vazia: o mais antigo é nulo, não zero', async () => {
    seq = 0;
    const { deps: d } = deps({ vehicles: [car(VehicleStatus.AVAILABLE)], stuck: new Map(), rows: [], support: [] });
    const out: any = await fleetNowOut(d, {});
    expect(out.fila).toMatchObject({ esperandoValeta: 0, maisAntigo: null });
    expect(out.fluxoDaGaragem.gargalo).toBeNull();
    expect(out.emOperacaoAgora).toMatchObject({ pct: 100, situacao: 'na meta ou acima', indisponiveis: 0 });
  });
});

describe('frota_agora: a planilha da Garagem', () => {
  it('o placar é o countersOf da planilha, com os atrasados por status', async () => {
    const w = world();
    const { deps: d } = deps(w);
    const out: any = await fleetNowOut(d, {});
    const c = countersOf(w.rows, w.vehicles.length);
    expect(out.garagem).toMatchObject({ fichasAbertas: c.open, pendente: c.pendente, servico: c.servico, operacao: c.operacao, aguardando: c.aguardando, bacalhau: c.bacalhau, encerradasHoje: c.encerrada });
    expect(out.garagem).toMatchObject({ fichasAbertas: 7, pendente: 2, servico: 2, aguardando: 1, bacalhau: 2, encerradasHoje: 2 });
    expect(out.garagem.atrasadas).toEqual({ total: 2, pendente: 1, servico: 1, operacao: 0, aguardando: 0, bacalhau: 0 });
    expect(out.garagem.fichas).toBeUndefined();
    // As duas contas de "liberadas hoje", cada uma com a sua tela.
    expect(out.liberadasHoje).toMatchObject({ noFluxoDoDashboard: 4, naGaragem: 2 });
  });

  it('statusGaragem lista as fichas do status, pelo prefixo do CCO', async () => {
    const { deps: d } = deps(world());
    const out: any = await fleetNowOut(d, { statusGaragem: 'pendente' });
    expect(out.recorte).toContain('Pendente');
    expect(out.garagem.fichas).toMatchObject({ status: 'Pendente', mostrando: 'todos (2)' });
    expect(out.garagem.fichas.lista[0]).toMatchObject({ carro: '81729', os: 'OS-q1', tipo: 'corretiva', status: 'Pendente', proximoPasso: 'Iniciar serviço' });
    expect(out.garagem.fichas.lista[1]).toMatchObject({ carro: '81730', atraso: '6 h' });
    // Com o status pedido, as etapas do fluxo vêm só em números.
    expect(stage(out, 'Oficina').lista).toContain('não pedida');
    const done: any = await fleetNowOut(d, { statusGaragem: 'encerrada' });
    expect(done.garagem.fichas.lista.map((f: any) => f.tipo)).toEqual(['corretiva', 'limpeza']);
    expect(done.garagem.fichas.lista[0].liberadaEm).toBe('21/12/2026 10:00');
  });
});

describe('frota_agora: limite à vista e carro pelo prefixo', () => {
  function crowded(n: number): World {
    seq = 0;
    const vehicles = [car(VehicleStatus.AVAILABLE), ...Array.from({ length: n }, (_, i) => car(VehicleStatus.IN_MAINTENANCE, { workOrder: wo(`s${i}`, { serviceStartedAt: ago(i + 1) }) }))];
    return { vehicles, stuck: new Map(), rows: [], support: [] };
  }

  it('lista cortada diz "mostrando N de M"; a contagem da etapa segue inteira', async () => {
    const { deps: d } = deps(crowded(14));
    const out: any = await fleetNowOut(d, {});
    const shop = stage(out, 'Oficina');
    expect(shop.carros).toBe(14);
    expect(shop.lista).toHaveLength(LIST_DEFAULT);
    expect(shop).toMatchObject({ mostrando: `mostrando ${LIST_DEFAULT} de 14`, foraDaLista: 14 - LIST_DEFAULT });
    expect(out.listasReduzidas).toBeUndefined();

    const all: any = await fleetNowOut(d, { etapa: 'oficina' });
    expect(stage(all, 'Oficina')).toMatchObject({ carros: 14, mostrando: 'todos (14)' });
    expect(stage(all, 'Oficina').lista).toHaveLength(14);
    expect(all.recorte).toContain('Oficina');
  });

  it('saída grande encolhe as listas até caber, e avisa', async () => {
    const w = crowded(200);
    w.events = w.vehicles.map((v) => ({ vehicleId: v.id, reportedDescription: 'x'.repeat(200), catalogItem: null }));
    const { deps: d } = deps(w);
    const out: any = await fleetNowOut(d, { etapa: 'oficina', limite: 60 });
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(MAX_OUT_CHARS);
    expect(out.listasReduzidas).toContain('pedido: 60');
    const shop = stage(out, 'Oficina');
    expect(shop.carros).toBe(200);
    expect(shop.mostrando).toBe(`mostrando ${shop.lista.length} de 200`);
  });

  it('nenhum carro sai pelo número interno: toda citação é o prefixo do CCO', async () => {
    const w = world();
    w.openOrders = [{ vehicleId: 'v1', vehicleCode: '701', workOrderId: 'o1', workOrderCode: 'OS-o1', since: ago(3 * H), eta: null, deferred: true }];
    const { deps: d } = deps(w);
    const out: any = await fleetNowOut(d, {});
    const text = JSON.stringify(out);
    for (const v of w.vehicles.filter((x) => !AVAILABLE_STATUSES.includes(x.status))) expect(text).not.toMatch(new RegExp(`"${v.code}"`));
    expect(out.fluxoDaGaragem.rodandoComFichaAberta).toMatchObject({ carros: 1, deferidosNaTriagem: 1 });
    expect(out.fluxoDaGaragem.rodandoComFichaAberta.lista[0]).toEqual({ carro: '81701', os: 'OS-o1', fichaAbertaHa: '3 h' });
  });

  it('motivo: a quebra em aberto mais recente (item do catálogo antes do relato), como na lista do Dashboard', async () => {
    const w = world();
    w.events = [
      { vehicleId: 'tri-late', reportedDescription: 'porta não fecha', catalogItem: { description: 'Porta: não fecha' } },
      { vehicleId: 'tri-late', reportedDescription: 'mais antiga', catalogItem: null },
      { vehicleId: 'tri-ok', reportedDescription: 'barulho na suspensão', catalogItem: null },
    ];
    const { deps: d, eventFind } = deps(w);
    const out: any = await fleetNowOut(d, {});
    const list = stage(out, 'Triagem').lista;
    expect(list[0]).toMatchObject({ carro: '81727', motivo: 'Porta: não fecha' });
    expect(list[1]).toMatchObject({ carro: '81726', motivo: 'barulho na suspensão' });
    expect(eventFind.mock.calls[0][0].where.status).toEqual({ notIn: ['CLOSED', 'CANCELLED'] });
    // Sem quebra e sem ficha: diz que não há motivo, não inventa.
    expect(stage(out, 'Socorro').lista[0].motivo).toBe('sem motivo registrado');
  });

  it('carro: aceita prefixo, número e placa; diz a etapa, o relógio e a ficha da Garagem', async () => {
    const { deps: d } = deps(world());
    for (const ref of ['81732', '732', 'ABC732']) {
      const out: any = await fleetNowOut(d, { carro: ref });
      expect(out).toMatchObject({ encontrado: true, carro: '81732', placa: 'ABC732', emOperacao: false, etapa: 'Oficina', atraso: '9 dias', statusNaGaragem: 'Serviço' });
      expect(out.fichasNaGaragem[0]).toMatchObject({ carro: '81732', os: 'OS-s1', status: 'Serviço' });
    }
  });

  it('carro em operação, em Bacalhau pela regra da Garagem, fora de operação, de apoio e inexistente', async () => {
    const w = world();
    w.openOrders = [{ vehicleId: 'v3', vehicleCode: '703', workOrderId: 'o1', workOrderCode: 'OS-o1', since: ago(3 * H), eta: ago(H), deferred: false }];
    const { deps: d } = deps(w);
    const running: any = await fleetNowOut(d, { carro: '81705' });
    expect(running).toMatchObject({ emOperacao: true, situacao: 'Em operação agora (Disponível).' });
    expect(running.fichasNaGaragem).toContain('Nenhuma ficha');
    const open: any = await fleetNowOut(d, { carro: '81703' });
    expect(open).toMatchObject({ emOperacao: true, rodandoComFichaAberta: { os: 'OS-o1', fichaAbertaHa: '3 h', atraso: '1 h' } });
    // Status do carro ainda "Fila da garagem", mas travado por peça: a ferramenta diz Bacalhau.
    const stuck: any = await fleetNowOut(d, { carro: '81731' });
    expect(stuck).toMatchObject({ emOperacao: false, etapa: 'Bacalhau', statusNaGaragem: 'Bacalhau' });
    const adm: any = await fleetNowOut(d, { carro: '81738' });
    expect(adm.situacao).toContain('fora de operação');
    const tow: any = await fleetNowOut(d, { carro: '9001' });
    expect(tow.situacao).toContain('Veículo de apoio (guincho)');
    expect(tow.fichasNaGaragem[0]).toMatchObject({ carro: '9001', status: 'Aguardando' });
    expect(await fleetNowOut(d, { carro: '99999' })).toEqual({ encontrado: false, mensagem: 'Nenhum carro com prefixo do CCO, número ou placa "99999"' });
  });
});

describe('frota_agora: sem dado e declaração', () => {
  it('sem frota cadastrada diz "Sem dados", não 0%', async () => {
    const { deps: d } = deps({ vehicles: [], stuck: new Map(), rows: [], support: [] });
    const out: any = await fleetNowOut(d, {});
    expect(out.emOperacaoAgora).toEqual({ aviso: 'Sem dados: nenhum carro ativo de aplicação FROTA no cadastro.' });
  });

  it('faixas do anel: meta de 93% e atenção até 10 pontos abaixo', () => {
    expect(RUNNING_TARGET_PCT).toBe(93);
    expect(ringSituation(93, 100)).toBe('na meta ou acima');
    expect(ringSituation(92.9, 100)).toContain('faixa de atenção');
    expect(ringSituation(82.9, 100)).toContain('faixa crítica');
    expect(ringSituation(0, 0)).toBe('sem frota cadastrada');
  });

  it('shown e fmtDateTime', () => {
    expect(shown([1, 2, 3], 5)).toEqual({ lista: [1, 2, 3], mostrando: 'todos (3)' });
    expect(shown([1, 2, 3], 2)).toEqual({ lista: [1, 2], mostrando: 'mostrando 2 de 3', foraDaLista: 1 });
    expect(fmtDateTime('2026-12-22T02:30:00.000Z')).toBe('21/12/2026 23:30');
  });

  it('declaração: nome, entrada validada, rótulo e nomes da tela', async () => {
    const { deps: d } = deps(world());
    const tool = buildFleetNowTools(d)[0]!;
    expect(tool.name).toBe('frota_agora');
    expect(tool.description).toContain('Em operação agora');
    expect(tool.description).not.toMatch(/estourad|fora da rua|On-Condition/i);
    expect(fleetNowSchema.safeParse({ etapa: 'valeta' }).success).toBe(false);
    expect(fleetNowSchema.safeParse({ limite: 0 }).success).toBe(false);
    expect(fleetNowSchema.safeParse({ etapa: 'bacalhau', statusGaragem: 'aguardando', carro: '81759', limite: 10 }).success).toBe(true);
    expect(tool.label({})).toBe('Frota agora');
    expect(tool.label({ etapa: 'inspecao' })).toBe('Frota agora · Inspeção');
    expect(tool.label({ statusGaragem: 'servico' })).toBe('Frota agora · Garagem: Serviço');
    expect(tool.label({ carro: '81759' })).toBe('Carro 81759 agora');
    const out = JSON.stringify(await tool.run({}));
    expect(out).not.toMatch(/estourad|fora da rua|IN_MAINTENANCE|AWAITING_/);
  });
});
