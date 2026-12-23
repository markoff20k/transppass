import {
  GARAGE_FLOW_CHANNELS,
  GARAGE_FLOW_STAGES,
  garageFlowDeferred,
  garageFlowDistribution,
  garageFlowDuration,
  garageFlowOutOfFlow,
  garageFlowReading,
  garageFlowRunningPct,
  garageFlowStageLine,
  garageFlowStagedCars,
  litGarageFlowChannels,
  normalizeGarageFlow,
  type GarageFlow,
  type GarageFlowCar,
  type GarageFlowStage,
  type GarageFlowStageKey,
} from '@app/shared';

/**
 * O que o cartão "Fluxo da garagem agora" deriva do contrato (packages/shared, garage-flow.view.ts):
 * canais acesos, frase de leitura, linha de cada peça, barra do rodapé e o tempo.
 */

type Counts = Partial<Record<GarageFlowStageKey, number | { count: number; late?: number; oldest?: number | null; maxLate?: number | null }>>;

function flow(counts: Counts = {}, over: Partial<Omit<GarageFlow, 'stages'>> = {}): GarageFlow {
  const stages = Object.fromEntries(
    GARAGE_FLOW_STAGES.map((key) => {
      const c = counts[key] ?? 0;
      const count = typeof c === 'number' ? c : c.count;
      const late = typeof c === 'number' ? 0 : (c.late ?? 0);
      const oldest = typeof c === 'number' ? (count ? 30 : null) : c.oldest === undefined ? (count ? 30 : null) : c.oldest;
      const stage: GarageFlowStage = { key, count, late, oldestMinutes: oldest, maxLateMinutes: typeof c === 'number' ? null : (c.maxLate ?? null), cars: [] };
      return [key, stage];
    }),
  ) as Record<GarageFlowStageKey, GarageFlowStage>;
  const staged = GARAGE_FLOW_STAGES.reduce((sum, key) => sum + stages[key].count, 0);
  const fleet = over.fleet ?? 456;
  const out = over.out ?? staged;
  return {
    generatedAt: '2026-12-21T15:00:00.000Z',
    fleet,
    running: fleet - out,
    out,
    runningWithOpenOrder: { count: 0, deferred: 0, cars: [] },
    releasedToday: 0,
    bottleneck: null,
    ...over,
    stages,
  };
}

describe('canais acesos do fluxo da garagem', () => {
  it('sem carro fora, sem ficha aberta e sem liberação: nenhum canal aceso', () => {
    expect(litGarageFlowChannels(flow()).size).toBe(0);
  });

  it('acende o canal que leva à etapa com carro (cenário aprovado: triagem 1, fila 3, oficina 2, 1 deferido)', () => {
    const lit = litGarageFlowChannels(flow({ triage: 1, queue: 3, shop: 2 }, { runningWithOpenOrder: { count: 1, deferred: 1, cars: [] } }));
    expect([...lit].sort()).toEqual(['bay', 'deferred', 'failure', 'recall']);
  });

  it('cada etapa acende só o próprio caminho de chegada', () => {
    expect([...litGarageFlowChannels(flow({ field: 2 }))]).toEqual(['field']);
    expect([...litGarageFlowChannels(flow({ part: 8 }))]).toEqual(['noPart']);
    expect([...litGarageFlowChannels(flow({ inspection: 1 }))]).toEqual(['toInspection']);
    expect([...litGarageFlowChannels(flow({ cleaning: 3 }))]).toEqual(['toCleaning']);
  });

  it('carro pronto para liberar acende as duas chegadas da Liberação (inspeção e limpeza terminaram)', () => {
    expect([...litGarageFlowChannels(flow({ release: 1 }))].sort()).toEqual(['fromCleaning', 'fromInspection']);
  });

  it('liberação de hoje acende "liberado"; ficha deferida pela Triagem rodando acende "deferido"', () => {
    expect([...litGarageFlowChannels(flow({}, { releasedToday: 4 }))]).toEqual(['released']);
    expect([...litGarageFlowChannels(flow({}, { runningWithOpenOrder: { count: 2, deferred: 2, cars: [] } }))]).toEqual(['deferred']);
  });

  it('ficha aberta que não veio da Triagem (marcada em Operação na Garagem) não acende nem entra no número do "deferido"', () => {
    const f = flow({}, { runningWithOpenOrder: { count: 3, deferred: 0, cars: [] } });
    expect(litGarageFlowChannels(f).size).toBe(0);
    expect(garageFlowDeferred(f)).toBe(0);
    // Dados reais de QA: 3 fichas abertas rodando, 2 deferidas pela Triagem.
    expect(garageFlowDeferred(flow({}, { runningWithOpenOrder: { count: 3, deferred: 2, cars: [] } }))).toBe(2);
  });

  it('resposta antiga, sem a origem da ficha: o canal acende pela ficha aberta, mas fica sem número', () => {
    const f = flow({}, { runningWithOpenOrder: { count: 3, deferred: null, cars: [] } });
    expect([...litGarageFlowChannels(f)]).toEqual(['deferred']);
    expect(garageFlowDeferred(f)).toBeNull();
  });

  it('caminhos sem dado (rebocado, resolveu na rua, peça chegou) nunca acendem', () => {
    const all = flow(
      { triage: 1, field: 1, queue: 1, shop: 1, part: 1, inspection: 1, cleaning: 1, release: 1 },
      { releasedToday: 1, runningWithOpenOrder: { count: 1, deferred: 1, cars: [] } },
    );
    const lit = litGarageFlowChannels(all);
    for (const never of ['towed', 'solved', 'partIn'] as const) expect(lit.has(never)).toBe(false);
    expect(lit.size).toBe(GARAGE_FLOW_CHANNELS.length - 3);
  });
});

describe('números do cartão', () => {
  it('% em operação com uma casa; sem frota, zero', () => {
    expect(garageFlowRunningPct({ fleet: 456, running: 450 })).toBe(98.7);
    expect(garageFlowRunningPct({ fleet: 456, running: 427 })).toBe(93.6);
    expect(garageFlowRunningPct({ fleet: 456, running: 456 })).toBe(100);
    expect(garageFlowRunningPct({ fleet: 0, running: 0 })).toBe(0);
  });

  it('carro fora de operação fica fora das etapas e dentro de "fora" (dados de QA: 29 fora, 28 em etapa)', () => {
    const f = flow({ triage: 5, field: 2, queue: 3, shop: 7, part: 8, cleaning: 3 }, { out: 29 });
    expect(garageFlowStagedCars(f)).toBe(28);
    expect(garageFlowOutOfFlow(f)).toBe(1);
    expect(garageFlowOutOfFlow(flow({ queue: 3 }))).toBe(0);
  });

  it('a barra do rodapé fecha com a frota', () => {
    const f = flow({ triage: 5, field: 2, queue: 3, shop: 7, part: 8, cleaning: 3 }, { out: 29 });
    const d = garageFlowDistribution(f);
    expect(d).toEqual({ running: 427, waiting: 8, working: 12, stopped: 8, ready: 0, out: 1 });
    expect(d.running + d.waiting + d.working + d.stopped + d.ready + d.out).toBe(f.fleet);
  });

  it('liberação é pronto na barra, como no diagrama; socorro é serviço; tudo rodando zera o resto', () => {
    expect(garageFlowDistribution(flow({ release: 2, inspection: 1 }))).toEqual({ running: 453, waiting: 0, working: 1, stopped: 0, ready: 2, out: 0 });
    expect(garageFlowDistribution(flow())).toEqual({ running: 456, waiting: 0, working: 0, stopped: 0, ready: 0, out: 0 });
  });
});

describe('linha de situação da peça', () => {
  const line = (key: GarageFlowStageKey, count: number, late: number, oldestMinutes: number | null) => garageFlowStageLine({ key, count, late, oldestMinutes });

  it('sem carro ou sem atraso: o texto da etapa', () => {
    expect(line('queue', 0, 0, null)).toEqual({ kind: 'default' });
    expect(line('queue', 3, 0, 120)).toEqual({ kind: 'default' });
    expect(line('shop', 2, 0, 50)).toEqual({ kind: 'default' });
  });

  const waiting = (id: string, minutes: number, late: boolean): GarageFlowCar => ({ vehicleId: id, vehicleCode: id, workOrderId: null, workOrderCode: null, minutes, late, lateMinutes: null, note: '' });

  it('etapa de espera com atraso: a espera mais longa, quando quem mais espera é um dos atrasados', () => {
    // O cenário aprovado: Fila com 3, o de 176 h atrasado.
    const cars = [waiting('37', 176 * 60, true), waiting('40', 99 * 60, false), waiting('29', 7 * 60, true)];
    expect(garageFlowStageLine({ key: 'queue', count: 3, late: 2, oldestMinutes: 176 * 60, cars })).toEqual({ kind: 'oldest', minutes: 176 * 60, single: false });
    expect(garageFlowStageLine({ key: 'triage', count: 1, late: 1, oldestMinutes: 45, cars: [waiting('1', 45, true)] })).toEqual({ kind: 'oldest', minutes: 45, single: true });
    // Só os números, sem a lista: vale quando todos atrasaram.
    expect(line('triage', 5, 5, 3000)).toEqual({ kind: 'oldest', minutes: 3000, single: false });
  });

  it('etapa de espera em que o mais antigo está no prazo: o roxo diz quantos atrasaram, não a espera dele', () => {
    // Bacalhau real de QA: o carro há 10 dias não tem prazo vencido; os atrasados são outros.
    const cars = [waiting('12', 10 * 1440, false), waiting('8', 9 * 1440, true), waiting('9', 9 * 1440, true), waiting('3', 7 * 1440, false)];
    expect(garageFlowStageLine({ key: 'part', count: 4, late: 2, oldestMinutes: 10 * 1440, cars })).toEqual({ kind: 'late', count: 2 });
    expect(line('part', 8, 1, 3000)).toEqual({ kind: 'late', count: 1 });
  });

  it('etapa de serviço com atraso: quantos atrasaram', () => {
    expect(line('shop', 2, 2, 9000)).toEqual({ kind: 'late', count: 2 });
    expect(line('cleaning', 3, 1, 90)).toEqual({ kind: 'late', count: 1 });
    expect(line('release', 1, 1, 10)).toEqual({ kind: 'late', count: 1 });
  });
});

describe('frase de leitura', () => {
  it('com gargalo: os números da etapa que a API escolheu', () => {
    const f = flow({ triage: 1, queue: { count: 3, late: 2, oldest: 176 * 60 }, shop: { count: 2, late: 2 } }, { bottleneck: 'queue' });
    expect(garageFlowReading(f)).toEqual({ out: 6, outOfFlow: 0, empty: false, neck: { key: 'queue', count: 3, late: 2, oldestMinutes: 176 * 60, maxLateMinutes: null, clock: 'wait' } });
  });

  it('gargalo numa etapa de serviço com atraso: a frase fala do atraso, o mesmo relógio da lista', () => {
    // Dados reais de QA: Oficina com 7, todos atrasados; o mais antigo há 22 dias, o maior atraso 24 dias.
    const f = flow({ shop: { count: 7, late: 7, oldest: 22 * 1440, maxLate: 24 * 1440 } }, { bottleneck: 'shop' });
    expect(garageFlowReading(f).neck).toEqual({ key: 'shop', count: 7, late: 7, oldestMinutes: 22 * 1440, maxLateMinutes: 24 * 1440, clock: 'late' });
    // Sem atraso, a etapa de serviço fala do tempo na etapa.
    expect(garageFlowReading(flow({ cleaning: { count: 2, late: 0, oldest: 90 } }, { bottleneck: 'cleaning' })).neck?.clock).toBe('wait');
    // Etapa de espera fala sempre da espera, mesmo com prazo vencido.
    expect(garageFlowReading(flow({ part: { count: 8, late: 3, oldest: 10 * 1440, maxLate: 9 * 1440 } }, { bottleneck: 'part' })).neck?.clock).toBe('wait');
  });

  it('sem frota: não há o que ler', () => {
    expect(garageFlowReading(flow({}, { fleet: 0, out: 0 })).empty).toBe(true);
  });

  it('nenhum carro fora: sem gargalo', () => {
    expect(garageFlowReading(flow())).toEqual({ out: 0, outOfFlow: 0, empty: false, neck: null });
  });

  it('só carro fora de operação: fora da rua sem gargalo', () => {
    expect(garageFlowReading(flow({}, { out: 2 }))).toEqual({ out: 2, outOfFlow: 2, empty: false, neck: null });
  });

  it('gargalo apontando para etapa vazia (resposta incoerente) não vira frase', () => {
    expect(garageFlowReading(flow({ queue: 1 }, { bottleneck: 'shop' })).neck).toBeNull();
  });
});

describe('tempo', () => {
  it('minutos até 1 h, horas até 72 h, depois dias (a régua do texto de cada carro)', () => {
    expect(garageFlowDuration(0)).toEqual({ unit: 'min', n: 0 });
    expect(garageFlowDuration(59)).toEqual({ unit: 'min', n: 59 });
    expect(garageFlowDuration(60)).toEqual({ unit: 'h', n: 1 });
    expect(garageFlowDuration(71 * 60)).toEqual({ unit: 'h', n: 71 });
    expect(garageFlowDuration(72 * 60)).toEqual({ unit: 'd', n: 3 });
    expect(garageFlowDuration(176 * 60)).toEqual({ unit: 'd', n: 7 });
    expect(garageFlowDuration(-5)).toEqual({ unit: 'min', n: 0 });
  });
});

describe('normalizeGarageFlow: a resposta conferida num ponto só', () => {
  const stage = (count: number, cars: unknown[] = []) => ({ count, late: 0, oldestMinutes: count ? 30 : null, maxLateMinutes: null, cars });
  const raw = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    generatedAt: '2026-12-21T15:00:00.000Z',
    fleet: 456,
    running: 427,
    out: 29,
    runningWithOpenOrder: { count: 3, deferred: 2, cars: [] },
    releasedToday: 4,
    stages: Object.fromEntries(GARAGE_FLOW_STAGES.map((k) => [k, { key: k, ...stage(k === 'shop' ? 7 : 0) }])),
    bottleneck: 'shop',
    ...over,
  });

  it('resposta completa passa igual', () => {
    const f = normalizeGarageFlow(raw())!;
    expect(f).toMatchObject({ fleet: 456, running: 427, out: 29, releasedToday: 4, bottleneck: 'shop', runningWithOpenOrder: { count: 3, deferred: 2, cars: [] } });
    expect(f.stages.shop).toEqual({ key: 'shop', count: 7, late: 0, oldestMinutes: 30, maxLateMinutes: null, cars: [] });
  });

  it('o que não é um fluxo devolve nulo (o cartão mostra o erro, não quebra a tela)', () => {
    for (const bad of [null, undefined, 'x', 7, [], {}, raw({ stages: undefined }), raw({ stages: null }), raw({ stages: [] }), raw({ fleet: undefined }), raw({ fleet: 'muitos' })]) {
      expect(normalizeGarageFlow(bad)).toBeNull();
    }
  });

  it('etapa faltando vira etapa vazia; as outras seguem', () => {
    const stages = { ...(raw().stages as Record<string, unknown>) };
    delete stages.inspection;
    stages.cleaning = null;
    const f = normalizeGarageFlow(raw({ stages }))!;
    expect(f.stages.inspection).toEqual({ key: 'inspection', count: 0, late: 0, oldestMinutes: null, maxLateMinutes: null, cars: [] });
    expect(f.stages.cleaning.count).toBe(0);
    expect(f.stages.shop.count).toBe(7);
    expect(Object.keys(f.stages).sort()).toEqual([...GARAGE_FLOW_STAGES].sort());
  });

  it('gargalo só vale se for etapa conhecida e com carro', () => {
    expect(normalizeGarageFlow(raw({ bottleneck: 'lavagem' }))!.bottleneck).toBeNull();
    expect(normalizeGarageFlow(raw({ bottleneck: 'queue' }))!.bottleneck).toBeNull();
    expect(normalizeGarageFlow(raw({ bottleneck: undefined }))!.bottleneck).toBeNull();
    expect(normalizeGarageFlow(raw({ bottleneck: 42 }))!.bottleneck).toBeNull();
  });

  it('sem runningWithOpenOrder e sem releasedToday: zero; resposta antiga, sem `deferred`: origem desconhecida', () => {
    const f = normalizeGarageFlow(raw({ runningWithOpenOrder: undefined, releasedToday: undefined }))!;
    expect(f.runningWithOpenOrder).toEqual({ count: 0, deferred: null, cars: [] });
    expect(f.releasedToday).toBe(0);
    expect(normalizeGarageFlow(raw({ runningWithOpenOrder: { count: 3, cars: [] } }))!.runningWithOpenOrder.deferred).toBeNull();
    expect(normalizeGarageFlow(raw({ releasedToday: 'sete' }))!.releasedToday).toBe(0);
  });

  it('números tortos viram zero; `out` ausente sai da frota menos quem roda', () => {
    const f = normalizeGarageFlow(raw({ running: null, out: undefined, releasedToday: -3 }))!;
    expect(f).toMatchObject({ fleet: 456, running: 0, out: 456, releasedToday: 0 });
    expect(normalizeGarageFlow(raw({ running: 999 }))!.running).toBe(456);
  });

  it('carros: sem lista vira lista vazia; item sem código sai; campos que faltam ganham o neutro', () => {
    const stages = { ...(raw().stages as Record<string, unknown>) };
    stages.queue = { count: 2 };
    stages.part = { cars: [{ vehicleCode: '759', minutes: 600, late: true, lateMinutes: 120 }, { vehicleId: 'sem-codigo' }, null, { vehicleCode: '760', vehicleId: 'v2', minutes: 900, late: false, lateMinutes: 50, note: '15 h' }] };
    const f = normalizeGarageFlow(raw({ stages }))!;
    expect(f.stages.queue).toMatchObject({ count: 2, cars: [] });
    // Sem `count`, `late` e `oldestMinutes`: saem da lista que veio.
    expect(f.stages.part).toMatchObject({ count: 2, late: 1, oldestMinutes: 900, maxLateMinutes: 120 });
    expect(f.stages.part.cars).toEqual([
      { vehicleId: '759#0', vehicleCode: '759', workOrderId: null, workOrderCode: null, minutes: 600, late: true, lateMinutes: 120, note: '' },
      // Tamanho de atraso em carro que não atrasou é descartado.
      { vehicleId: 'v2', vehicleCode: '760', workOrderId: null, workOrderCode: null, minutes: 900, late: false, lateMinutes: null, note: '15 h' },
    ]);
  });

  it('o resultado serve a todas as leituras da tela sem quebrar', () => {
    const f = normalizeGarageFlow({ fleet: 10, stages: {} })!;
    expect(litGarageFlowChannels(f).size).toBe(0);
    expect(garageFlowReading(f)).toEqual({ out: 10, outOfFlow: 10, empty: false, neck: null });
    expect(garageFlowDistribution(f)).toEqual({ running: 0, waiting: 0, working: 0, stopped: 0, ready: 0, out: 10 });
    for (const k of GARAGE_FLOW_STAGES) expect(garageFlowStageLine(f.stages[k])).toEqual({ kind: 'default' });
  });
});
