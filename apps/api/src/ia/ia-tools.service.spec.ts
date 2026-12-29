/* eslint-disable @typescript-eslint/no-explicit-any */
import 'reflect-metadata';
import { IaToolsService, TOOL_FAILED, TOOL_TIMED_OUT, TOOL_TIMEOUT_MS, compact, type IaToolDef } from './ia-tools.service';

/** As ferramentas que saíram: cada uma tinha uma irmã nova dando o número da tela. */
const RETIRED = ['frota_resumo', 'mkbf', 'consumo_frota', 'consumo_carro', 'preventivas', 'aderencia_preventivas', 'custo_manutencao'];

const CAR_ID = '8cc5c7e0-1111-4222-8333-444455556666';
const CAR = { id: CAR_ID, code: '759', ccoPrefix: '81759', plate: 'FLP7356', lot: 'E8' };

const boardData = {
  month: '2026-11',
  from: '2026-11-01',
  to: '2026-11-30',
  lastDataDate: '2026-11-30',
  days: [
    { date: '2026-11-04', empty: false, failures: 41, km: 70000, holiday: null, fleet: { pct: 95, covered: 900, programmed: 950 }, trips: { lost: 100 } },
    { date: '2026-11-05', empty: true, failures: 0, km: 0, holiday: null, fleet: { pct: null, covered: 0, programmed: 0 }, trips: { lost: 0 } },
  ],
  totals: { mkbf: 3193, failures: 700, km: 2_235_100, fleet: { pct: 95.2 }, trips: { lost: 6732, planned: 112_092 } },
  previousMonth: '2026-10',
  previous: { mkbf: 3000, failures: 720, km: 2_160_000, fleet: { pct: 94 }, trips: { lost: 7000 } },
  worstLines: [{ line: '8700-10', planned: 5000, lost: 646, pct: 87.1 }],
  consumption: null,
  history: [{ month: '2026-10', fleetPct: 94, failures: 720, mkbf: 3000, tripsPct: 93.8 }],
  targets: { MKBF_MTD: { target: 3800, responsible: 'PCM' } },
  readingSource: 'rules',
  insights: [{ kind: 'mkbf', tone: 'info', date: null, title: 'MKBF 3.193 km', text: 'texto antigo' }],
};

/** O cartão MKBF de novembro como o WidgetsService devolve: termina no último dia com km. */
const mkbfWidget = {
  kind: 'mkbf',
  unit: 'km',
  from: '2026-11-01',
  to: '2026-11-30',
  used: { from: '2026-11-01', to: '2026-11-30' },
  fellBack: false,
  value: 3841,
  previous: 4064,
  previousRange: { from: '2026-10-02', to: '2026-10-31' },
  detail: '2.365.932 km ÷ 616 quebras',
  higherIsBetter: true,
  vehicleCode: null,
  series: { bucket: 'day', points: [] },
  // Frota inteira: sem meta única; o MKBF de cada tecnologia contra a meta dela.
  mkbfTarget: null,
  mkbfByTechnology: [
    { technology: 'DIESEL', vehicles: 345, kmTraveled: 1_765_932, breakdowns: 556, mkbf: 3176, target: 5000, onTarget: false },
    { technology: 'EBUS', vehicles: 111, kmTraveled: 600_000, breakdowns: 60, mkbf: 10_000, target: 10_000, onTarget: true },
  ],
};

/** Serviços de apoio como dublês: só o que cada ferramenta testada chama. */
function build(overrides: Partial<Record<string, unknown>> = {}) {
  const board = { board: jest.fn().mockResolvedValue(boardData), day: jest.fn() };
  const metrics = {
    mkbf: jest.fn().mockResolvedValue({ kmTraveled: 2_365_932, unscheduledReturns: 616, mkbf: 3841 }),
    r1: jest.fn().mockResolvedValue({
      triageSla: { count: 12, medianSeconds: 600, p90Seconds: 2400 },
      fieldResolution: { total: 4, resolvedInField: 2, rate: 0.5 },
      internalRework: { inspections: 10, rejections: 1, rate: 0.1 },
      workOrdersReleased: 5,
      averageDowntimeMinutes: 13_200,
      downtimeByCause: [{ cause: 'QUEUE', minutes: 100 }],
      totalDowntimeMinutes: 100,
      adherence: { preventive: { due: 4, onTime: 3, rate: 0.75 }, adoption: { released: 5, complete: 4, rate: 0.8 } },
      codeAlignment: { compared: 3, aligned: 2, rate: 0.667 },
    }),
  };
  const prisma = {
    vehicle: {
      // A referência de carro (car-ref.ts) procura por igualdade: só o 759 / 81759 / FLP7356 existe aqui.
      findMany: jest.fn().mockImplementation((args: { where?: { OR?: unknown[]; id?: unknown; code?: unknown } }) => {
        const text = JSON.stringify(args?.where ?? {});
        return Promise.resolve(/81759|"759"|0759|FLP7356|8cc5c7e0/i.test(text) ? [CAR] : []);
      }),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(CAR),
    },
  };
  const widgets = { build: jest.fn().mockResolvedValue(mkbfWidget), recordingBreaks: jest.fn().mockResolvedValue([]) };
  const dashboard = { dataThroughAll: jest.fn().mockResolvedValue({ km: '2026-11-30', failures: '2026-11-30' }), topFailures: jest.fn(), downtime: jest.fn() };
  const burndown = { build: jest.fn(), range: jest.fn().mockRejectedValue(new Error('sem dublê')), load: jest.fn().mockRejectedValue(new Error('sem dublê')) };
  const none = {} as never;
  const svc = new IaToolsService(
    (overrides.prisma ?? prisma) as never,
    (overrides.metrics ?? metrics) as never,
    (overrides.board ?? board) as never,
    none, // consumption
    (overrides.queue ?? {}) as never,
    (overrides.workOrders ?? {}) as never,
    none, // events
    (overrides.vehicles ?? {}) as never,
    none, // pending
    (overrides.burndown ?? burndown) as never,
    (overrides.widgets ?? widgets) as never,
    undefined, // maintenanceCost
    undefined, // availability
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined, // garage
    (overrides.dashboard ?? dashboard) as never,
  );
  // O fluxo da garagem sem carro nenhum, por padrão: os testes que precisam dele trocam este dublê.
  (svc as unknown as { flowService: unknown }).flowService = { build: jest.fn().mockResolvedValue({ generatedAt: '2026-12-22T20:00:00Z', stages: {} }) };
  return { svc, board, metrics, prisma, widgets, dashboard, burndown };
}

const parse = (r: { content: string }) => JSON.parse(r.content) as Record<string, any>;

describe('IaToolsService: a caixa de ferramentas do chat', () => {
  it('expõe as ferramentas com nomes únicos e schema JSON', () => {
    const { svc } = build();
    const names = svc.definitions.map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining(['frota_agora', 'fila', 'os_lista', 'carro', 'quadro_mes', 'mkbf_cartao', 'indicador', 'eventos', 'socorros', 'custo_pecas', 'consumo_por_dia', 'preventivas_na_tolerancia', 'contexto_da_rua']));
    for (const d of svc.definitions) {
      expect(d.input_schema.type).toBe('object');
      expect((d.description ?? '').length).toBeGreaterThan(20);
    }
  });

  it('as ferramentas condenadas pela auditoria saíram: uma pergunta, uma ferramenta', () => {
    const names = build().svc.definitions.map((d) => d.name);
    for (const gone of RETIRED) expect(names).not.toContain(gone);
    // Um só caminho para reais de peça: custo_pecas; consumo_pecas dá quantidade e aponta para ela.
    expect(names).toContain('custo_pecas');
    const consumo = build().svc.definitions.find((d) => d.name === 'consumo_pecas');
    expect(consumo?.description).toContain('custo_pecas');
    expect(consumo?.description).not.toMatch(/quanto gastamos de peça/);
  });

  it('toda descrição diz quando usar e o que não cobre, e não cita ferramenta que não existe', () => {
    const { svc } = build();
    const names = new Set(svc.definitions.map((d) => d.name));
    for (const d of svc.definitions) {
      expect(`${d.name}: ${d.description}`).toMatch(/QUANDO USAR/);
      expect(`${d.name}: ${d.description}`).toMatch(/O QUE NÃO COBRE/);
      // Palavras com sublinhado na descrição são nomes de ferramenta (ou parâmetros da própria ferramenta).
      const own = new Set(Object.keys((d.input_schema.properties ?? {}) as object));
      const enums = new Set(Object.values((d.input_schema.properties ?? {}) as Record<string, { enum?: string[]; items?: { enum?: string[] } }>).flatMap((p) => [...(p.enum ?? []), ...(p.items?.enum ?? [])]));
      for (const m of (d.description ?? '').matchAll(/\b[a-z]+(?:_[a-z0-9]+)+\b/g)) {
        if (own.has(m[0]) || enums.has(m[0])) continue;
        expect({ ferramenta: d.name, cita: m[0], existe: names.has(m[0]) }).toEqual({ ferramenta: d.name, cita: m[0], existe: true });
      }
    }
  });

  it('nenhuma descrição nem nota afirma que o sistema não registra ou não tem um dado', () => {
    const { svc } = build();
    for (const d of svc.definitions) {
      expect(`${d.name}: ${d.description}`).not.toMatch(/o sistema não (registra|tem|guarda|mede)\b(?! como afirmar)/i);
      expect(`${d.name}: ${d.description}`).not.toMatch(/não há (esse )?dado|não há mão de obra/i);
      expect(`${d.name}: ${d.description}`).not.toMatch(/On-Condition|estourad|fora da rua|\bERP\b|\bJB\b/);
    }
  });

  it('entrada inválida não roda a consulta e volta como erro legível', async () => {
    const { svc, widgets } = build();
    const r = await svc.execute('mkbf_cartao', { de: '2026-13-45', ate: 'ontem' });
    expect(r.ok).toBe(false);
    expect(widgets.build).not.toHaveBeenCalled();
    const body = parse(r);
    expect(body.tool).toBe('mkbf_cartao');
    expect((body.issues as string[]).join(' ')).toContain('ate');
  });

  it('ferramenta desconhecida não quebra', async () => {
    const { svc } = build();
    const r = await svc.execute('inexistente', {});
    expect(r.ok).toBe(false);
    expect(r.content).toContain('Ferramenta desconhecida');
  });

  it('erro do serviço vira resultado com is_error, não exceção', async () => {
    const { svc } = build({ board: { board: jest.fn().mockRejectedValue(new Error('banco fora')) } });
    const r = await svc.execute('quadro_mes', { mes: '2026-11' });
    expect(r.ok).toBe(false);
    expect(r.content).toContain('banco fora');
  });

  it('consulta que passa do teto de tempo diz que o tempo esgotou e que repetir igual não adianta', async () => {
    jest.useFakeTimers();
    try {
      const { svc } = build({ board: { board: jest.fn().mockReturnValue(new Promise(() => undefined)) } });
      const pending = svc.execute('quadro_mes', { mes: '2026-11' });
      await jest.advanceTimersByTimeAsync(TOOL_TIMEOUT_MS + 1);
      const r = await pending;
      expect(r.ok).toBe(false);
      const out = parse(r);
      expect(out.tempoEsgotado).toBe(true);
      expect(out.erro).toBe(TOOL_TIMED_OUT);
      expect(out.erro).toMatch(/^Tempo esgotado: a consulta passou de 30 segundos e foi interrompida\. Não é falta de dado\./);
      expect(out.erro).toMatch(/NÃO repita esta consulta com os mesmos argumentos/);
      expect(out.erro).toMatch(/diga em uma frase simples o que ficou de fora, sem falar em consulta, erro nem tempo/);
      // O erro interno leva a mesma orientação.
      expect(TOOL_FAILED).toMatch(/^A consulta falhou por um erro interno\. Não é falta de dado\. NÃO repita esta consulta com os mesmos argumentos/);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('quadro_mes: o MKBF do mês é o do cartão', () => {
  it('delega MKBF, km e quebras a mkbf_cartao e não repete a conta do quadro', async () => {
    const { svc, board, widgets } = build();
    const r = await svc.execute('quadro_mes', { mes: '2026-11' });
    expect(r.ok).toBe(true);
    expect(r.label).toBe('Quadro de 2026-11');
    expect(board.board).toHaveBeenCalledWith('2026-11');
    const body = parse(r);
    expect(body.tool).toBe('quadro_mes');
    // O número do cartão (3.841), não o do quadro (3.193, que soma quebras de dias sem km).
    expect(widgets.build).toHaveBeenCalledWith(expect.objectContaining({ kind: 'mkbf', from: '2026-11-01', to: '2026-11-30' }));
    expect(body.mkbfKmEQuebrasPelaContaDoCartao).toMatchObject({ mkbfKm: 3841, km: 2_365_932, quebras: 616, metaKm: null });
    // Sem meta única para a frota: vai o MKBF de cada tecnologia contra a meta dela, e a nota das metas aponta para ele.
    expect(body.mkbfKmEQuebrasPelaContaDoCartao).not.toHaveProperty('atingiuAMeta');
    expect(body.mkbfKmEQuebrasPelaContaDoCartao.mkbfPorTecnologia).toEqual([
      { tecnologia: 'Diesel', carros: 345, km: 1_765_932, quebras: 556, mkbfKm: 3176, metaKm: 5000, atingiuAMeta: false },
      { tecnologia: 'Elétrico', carros: 111, km: 600_000, quebras: 60, mkbfKm: 10_000, metaKm: 10_000, atingiuAMeta: true },
    ]);
    expect(body.metasNota).toContain('5.000 km no diesel e 10.000 km no elétrico');
    expect(body.metasNota).toContain('mkbfPorTecnologia');
    expect(body.mkbfKmEQuebrasPelaContaDoCartao.periodo.usado).toBe('01/11/2026 a 30/11/2026');
    expect(JSON.stringify(body.cumprimentoEViagens)).not.toContain('3193');
    expect(body.cumprimentoEViagens).not.toHaveProperty('mkbf');
    expect(body.cumprimentoEViagens).not.toHaveProperty('failures');
    expect(body.mesAnterior.cumprimentoEViagens).not.toHaveProperty('mkbf');
    expect(body.ultimosMeses.itens[0]).not.toHaveProperty('mkbf');
    // As chaves do quadro vão com nome e unidade, não cruas.
    expect(JSON.stringify(body)).not.toMatch(/"(FAILURES|FLEET_COMPLIANCE|covered|programmed|planned|fleetPct|tripsPct)"/);
    // O mês inteiro dia a dia, não só os três piores dias; dia sem dado fica fora, com a contagem à vista.
    expect(body.dias.colunas).toEqual(['dia', 'cumprimentoDeFrotaPct', 'tabelasCobertas', 'tabelasProgramadas', 'quebras', 'km', 'viagensPerdidas', 'feriado']);
    expect(body.dias.linhas).toEqual([['2026-11-04', 95, 900, 950, 41, 70000, 100, null]]);
    // O quadro já entrega só as piores linhas: a saída não pode dizer "N de N" como se fosse a lista inteira.
    expect(body.linhasQueMaisPerderamViagens.mostrando).toMatch(/não é a lista de todas as linhas/);
    expect(body.leituraDoMes.nota).toContain('não fonte de número');
    expect((body.leituraDoMes.itens as { tipo: string }[]).some((x) => /failures|mkbf/.test(x.tipo))).toBe(false);
  });
});

describe('carro: referência pelo prefixo do CCO e preventiva pela conta do cartão', () => {
  const overview = {
    vehicle: { code: '759', plate: 'FLP7356', status: 'IN_LINE', technology: 'DIESEL', vehicleClass: 'PADRON_13M', model: 'O500 U', manufacturer: 'Mercedes', lot: 'E8' },
    garageName: 'Garagem 1',
    projectedKm: 512_300,
    avgDailyKm: 210,
    isKmDegraded: false,
    daysSinceLastReading: 3,
    driverToday: null,
    lastDailyCheck: null,
    nextPackage: { name: 'Revisão D', windowKm: 520_000, kmToWindow: 7700, progress: 0.4, daysToWindow: 36 },
    openWorkOrder: null,
    awaitingEntryWorkOrders: [],
    last30: { kmTraveled: 6100, returns: 2, workOrders: 1, mkbf: 3050, downtimeHours: 14, availability: 0.912, availabilityTarget: 0.93 },
    recentEvents: Array.from({ length: 12 }, (_, i) => ({ id: `e${i}`, code: `EV-${i}`, reportedAt: '2026-12-01T10:00:00Z', description: 'Porta', failureCode: null, status: 'CLOSED', isUnscheduledReturn: true })),
    recentWorkOrders: [],
    records: [],
    recordsLast30: 9,
    partsCostLast30: 1234.5,
    lines30: [],
  };

  it('carro inexistente responde "não encontrado", nunca zero', async () => {
    const vehicles = { overview: jest.fn() };
    const { svc } = build({ vehicles });
    const r = await svc.execute('carro', { carro: '82999' });
    expect(r.ok).toBe(true);
    const body = parse(r);
    expect(body).toMatchObject({ tool: 'carro', encontrado: false });
    expect(body.erro).toContain('82999');
    expect(vehicles.overview).not.toHaveBeenCalled();
  });

  it('acha pelo prefixo do CCO, cita o carro pelo prefixo e não repete as contas que divergem da tela', async () => {
    const vehicles = { overview: jest.fn().mockResolvedValue(overview) };
    const { svc, widgets } = build({ vehicles });
    const r = await svc.execute('carro', { carro: '81759' });
    expect(r.ok).toBe(true);
    expect(vehicles.overview).toHaveBeenCalledWith(CAR_ID);
    const body = parse(r);
    expect(body.carro).toBe('81759');
    // Disponibilidade em %, como a tela; MKBF pela conta do cartão, com o período usado.
    expect(body.ultimos30Dias).toMatchObject({ kmRodados: 6100, quebras: 2, disponibilidadePct: 91.2, metaDisponibilidadePct: 93, fichasDeManutencao: 9 });
    expect(body.ultimos30Dias).not.toHaveProperty('mkbf');
    expect(widgets.build).toHaveBeenCalledWith(expect.objectContaining({ kind: 'mkbf', vehicleId: CAR_ID }));
    expect(body.mkbf30DiasPelaContaDoCartao.valor).toBe('3.841 km');
    // "Próxima preventiva em X km" (a conta antiga, que nunca dá vencida) não vai mais para a IA.
    expect(JSON.stringify(body)).not.toContain('kmToWindow');
    expect(body).not.toHaveProperty('nextPackage');
    expect(body.preventiva.aviso ?? body.preventiva.fonte).toBeTruthy();
    // Custo: uma base só.
    expect(body).not.toHaveProperty('partsCostLast30');
    expect(body.custoDePecas).toContain('custo_pecas');
    // Lista cortada diz que é parcial e onde está o total.
    expect(body.eventosRecentes.itens).toHaveLength(8);
    expect(body.eventosRecentes.mostrando).toContain('8 mais recentes');
    expect(body.fichasRecentes.mostrando).toContain('fichas_manutencao');
  });
});

describe('os_lista: status com o nome da tela, carro pelo prefixo, período e total', () => {
  const row = { id: 'w1', code: 'OS-2026-000012', type: 'CORRECTIVE', status: 'IN_PROGRESS', vehicleCode: '759', vehiclePlate: 'FLP7356', reason: 'Porta', openedAt: '2026-12-10T10:00:00Z', estimatedCompletionAt: '2026-12-11T10:00:00Z', downtimeMinutes: 900, isManual: false, isOverdue: true, taskCount: 3, tasksDone: 1, stage: { label: 'Em execução' } };

  it('aceita "aguarda_atuacao" e explica que o carro segue disponível', async () => {
    const workOrders = { list: jest.fn().mockResolvedValue({ data: [], meta: { total: 0 } }) };
    const { svc } = build({ workOrders });
    const def = svc.definitions.find((d) => d.name === 'os_lista');
    expect(def?.description).toContain('aguarda_atuacao');
    expect(def?.description).toContain('carro disponível');
    const r = await svc.execute('os_lista', { status: 'aguarda_atuacao' });
    expect(r.ok).toBe(true);
    // Uma OS por carro: a OS ligada fica de fora da contagem da IA. Com status pedido, "só abertas" não se soma.
    expect(workOrders.list).toHaveBeenCalledWith(expect.objectContaining({ status: 'AWAITING_ENTRY', onlyOpen: false }), { rootsOnly: true });
    expect(parse(r).semRegistro).toContain('Nenhuma OS do sistema');
  });

  it('sem filtro traz as abertas; com carro pelo prefixo filtra pelo carro certo e cita o prefixo', async () => {
    const workOrders = { list: jest.fn().mockResolvedValue({ data: [row], meta: { total: 37 } }) };
    const { svc } = build({ workOrders });
    const r = await svc.execute('os_lista', { carro: '81759', tipo: 'corretiva', de: '2026-12-01', ate: '2026-12-22' });
    expect(workOrders.list).toHaveBeenCalledWith(expect.objectContaining({ vehicleId: CAR_ID, type: 'CORRECTIVE', from: '2026-12-01', to: '2026-12-22', onlyOpen: false }), { rootsOnly: true });
    const body = parse(r);
    expect(body.total).toBe(37);
    expect(body.mostrando).toBe('mostrando 1 de 37');
    expect(body.ordens[0]).toMatchObject({ codigo: 'OS-2026-000012', carro: '81759', tipo: 'Corretiva', status: 'Em execução', atrasada: true, servicos: '1 de 3 feitos' });
    expect(body.recorte.periodo).toContain('01/12/2026 a 22/12/2026');
    await svc.execute('os_lista', {});
    expect(workOrders.list).toHaveBeenLastCalledWith(expect.objectContaining({ onlyOpen: true }), { rootsOnly: true });
  });

  it('carro que não existe devolve erro e não lista a frota inteira', async () => {
    const workOrders = { list: jest.fn() };
    const { svc } = build({ workOrders });
    const body = parse(await svc.execute('os_lista', { carro: '82999' }));
    expect(body.encontrado).toBe(false);
    expect(workOrders.list).not.toHaveBeenCalled();
  });
});

describe('fila: a ordem da fila com a contagem do fluxo', () => {
  it('carro da fila travado por peça conta no Bacalhau, e os números são os do fluxo', async () => {
    const entry = (id: string, code: string, position: number, extra: Record<string, unknown> = {}) => ({ id, position, criticality: 30, isFastTrack: false, isSafety: false, status: 'WAITING', vehicleId: id, vehicleCode: code, failureDescription: 'Freio', workOrderCode: `OS-${position}`, workOrderType: 'CORRECTIVE', enteredAt: '2026-12-20T10:00:00Z', startedAt: null, estimatedCompletionAt: null, waitingHours: 30, isManual: false, ...extra });
    const queue = { list: jest.fn().mockResolvedValue([entry('v1', '005', 1), entry('v2', '010', 2), entry('v3', '011', 3, { isManual: true }), entry('v4', '020', 4, { status: 'IN_SERVICE' })]) };
    const prisma = { vehicle: { findMany: jest.fn().mockResolvedValue([{ id: 'v1', code: '005', ccoPrefix: '80005' }, { id: 'v2', code: '010', ccoPrefix: '80010' }, { id: 'v3', code: '011', ccoPrefix: '80011' }, { id: 'v4', code: '020', ccoPrefix: '80020' }]) } };
    const { svc } = build({ queue, prisma });
    const stage = (ids: string[], late = 0) => ({ count: ids.length, late, cars: ids.map((vehicleId) => ({ vehicleId })) });
    (svc as unknown as { flowService: unknown }).flowService = { build: jest.fn().mockResolvedValue({ generatedAt: '2026-12-22T20:00:00Z', stages: { queue: stage(['v1'], 1), part: stage(['v2']), shop: stage(['v4']) } }) };
    const body = parse(await svc.execute('fila', {}));
    expect(body.esperandoValeta).toBe(1);
    expect(body.comPrevisaoVencida).toBe(1);
    expect(body.emManutencaoNaOficina).toBe(1);
    expect(body.ordemDaFila.itens.map((x: { carro: string }) => x.carro)).toEqual(['80005']);
    expect(body.ordemDaFila.mostrando).toBe('1 de 1');
    expect(body.naFilaMasContamNoBacalhau.itens[0].carro).toBe('80010');
    expect(body.outrasEntradasNaFila.itens[0]).toMatchObject({ carro: '80011', osAbertaAMao: true });
    expect(body.outrasEntradasNaFila.itens[0]).not.toHaveProperty('esperaHoras');
    expect(body.emAtendimento.total).toBe(1);
    expect(body.ordemDaFila.itens[0].criticidade).toBe('Normal');
  });
});

describe('indicadores_oficina: só o que não tem outra ferramenta', () => {
  it('traz SLA de triagem, paradas programadas e adoção, e aponta as outras ferramentas', async () => {
    const { svc } = build();
    const body = parse(await svc.execute('indicadores_oficina', { de: '2026-12-01', ate: '2026-12-22' }));
    expect(body.slaDeTriagem).toMatchObject({ triagens: 12, medianaMinutos: 10, p90Minutos: 40 });
    expect(body.aderenciaDasParadasProgramadas).toMatchObject({ venciamNoPeriodo: 4, comecaramNaTolerancia: 3, taxaPct: 75 });
    expect(body.aderenciaDasParadasProgramadas.regra).toContain('preventivas_aderencia');
    // Tempo parado, socorros e retrabalho saíram daqui: cada um tem a ferramenta com a conta do cartão.
    for (const k of ['downtimeByCause', 'totalDowntimeMinutes', 'averageDowntimeMinutes', 'fieldResolution', 'internalRework', 'workOrdersReleased']) expect(body).not.toHaveProperty(k);
    expect(body.emOutrasFerramentas).toMatchObject({ tempoParado: expect.stringContaining('tempo_parado'), socorrosEResolvidosNaRua: expect.stringContaining('socorros') });
  });

  it('sem triagem no período diz "sem dados", não zero', async () => {
    const metrics = { r1: jest.fn().mockResolvedValue({ triageSla: { count: 0, medianSeconds: null, p90Seconds: null }, adherence: { preventive: { due: 0, onTime: 0, rate: null }, adoption: { released: 0, complete: 0, rate: null } }, codeAlignment: {} }) };
    const { svc } = build({ metrics });
    const body = parse(await svc.execute('indicadores_oficina', { de: '2026-09-01', ate: '2026-09-30' }));
    expect(body.slaDeTriagem.semDados).toContain('Sem dados para este período');
    expect(body.aderenciaDasParadasProgramadas.semDados).toContain('Sem dados para este período');
  });
});

describe('raio_x_carro: a preventiva vem da conta do cartão', () => {
  it('troca o "próximo gatilho" pela situação de preventiva_carro e leva a vencida para os alertas', async () => {
    const { svc } = build();
    const s = svc as unknown as { withCardPreventive(t: IaToolDef[]): IaToolDef[]; preventiveOf: jest.Mock };
    s.preventiveOf = jest.fn().mockResolvedValue({ situacao: 'VENCIDA', emDia: false, resumo: 'Preventiva Inspeção I VENCIDA: 4.400 km além do limite.' });
    const fake = { name: 'raio_x_carro', run: jest.fn().mockResolvedValue({ encontrado: true, carro: '80013', preventiva: { proximoGatilho: { pacote: 'Revisão D', faltamKm: 2119 } }, alertas: ['Preventiva Revisão D vence em 1.200 km (~6 dias): dá para encaixar se o carro parar', 'Bacalhau: carro parado aguardando peça'] }) } as unknown as IaToolDef;
    const [wrapped] = s.withCardPreventive([fake]);
    const out = (await wrapped!.run({ carro: '80013' })) as Record<string, any>;
    expect(out.preventiva).toMatchObject({ situacao: 'VENCIDA', emDia: false });
    expect(out.alertas).toEqual(['Bacalhau: carro parado aguardando peça', 'Preventiva Inspeção I VENCIDA: 4.400 km além do limite.']);
  });

  it('as descrições não prometem mais "vencida" pela conta antiga e separam as três listas', () => {
    const { svc } = build();
    const scan = svc.definitions.find((d) => d.name === 'raio_x_carro')?.description ?? '';
    expect(scan).not.toContain('próxima preventiva (ou vencida)');
    expect(scan).toContain('falhas_reincidentes');
    const critical = svc.definitions.find((d) => d.name === 'carros_criticos')?.description ?? '';
    expect(critical).toContain('carros_em_risco');
  });
});

describe('teto de tamanho: o corte diz quais listas ficaram incompletas', () => {
  it('saída dentro do teto passa inteira', () => {
    expect(compact({ tool: 't', lista: [1, 2, 3] })).toBe('{"tool":"t","lista":[1,2,3]}');
  });

  it('saída grande encolhe as listas, diz quais e de quanto para quanto, e segue JSON válido', () => {
    const big = Array.from({ length: 5000 }, (_, i) => ({ i, text: 'x'.repeat(40) }));
    const s = compact({ tool: 'exemplo', total: 5000, itens: big, pequena: [1, 2] });
    expect(s.length).toBeLessThanOrEqual(14_000);
    const out = JSON.parse(s) as Record<string, any>;
    expect(out.total).toBe(5000);
    expect(out.listasCortadasPorTamanho.listas.itens).toMatch(/^mostrando \d+ de 5000$/);
    expect(out.itens.length).toBe(Number(/mostrando (\d+)/.exec(out.listasCortadasPorTamanho.listas.itens)![1]));
    expect(out.listasCortadasPorTamanho.aviso).toContain('incompletas');
    expect(out).not.toHaveProperty('truncated');
  });

  it('texto enorme fora de lista vira aviso em JSON válido, nunca JSON cortado no meio', () => {
    const s = compact({ tool: 'exemplo', texto: 'x'.repeat(40_000) });
    expect(JSON.parse(s)).toMatchObject({ tool: 'exemplo', erro: expect.stringContaining('grande demais') });
  });
});
