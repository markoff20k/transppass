import 'reflect-metadata';
import { IaToolsService } from './ia-tools.service';

/** O burndown do mês como o serviço devolve, só com o que os fatos da ia.Transppass leem. */
const burndownData = {
  month: '2026-12',
  asOf: '2026-12-10',
  closed: false,
  filter: { lot: null, package: null },
  goal: 90,
  kpis: { planned: 40, executed: 18, overdue: 4, pending: 18, dueToDate: 20, executedToDate: 16, adherenceToDate: 80, carried: 5, carriedExecuted: 2, carriedOpen: 3, upcoming: 6 },
  items: [],
  packages: ['Inspeção I', 'Revisão A'],
  breakdown: { lots: [], packages: [] },
  history: [],
};

/** Serviços de apoio como dublês: só o que cada ferramenta testada chama. */
function build(overrides: Partial<Record<string, unknown>> = {}) {
  const burndown = { build: jest.fn().mockResolvedValue(burndownData) };
  const board = { board: jest.fn().mockResolvedValue({ month: '2026-11', from: '2026-11-01', to: '2026-11-30', lastDataDate: '2026-11-18', days: [{ date: '2026-11-04', empty: false, failures: 41, km: 70000, fleet: { pct: 95, covered: 900, programmed: 950 }, trips: { lost: 100 } }], totals: { mkbf: 3193 }, previousMonth: '2026-10', previous: {}, worstLines: [], consumption: {}, history: [], targets: {}, readingSource: 'rules', insights: [{ kind: 'mkbf', tone: 'info', date: null, title: 't', text: 'x' }] }) };
  const metrics = { mkbf: jest.fn().mockResolvedValue({ kmTraveled: 1000, unscheduledReturns: 2, mkbf: 500 }) };
  const prisma = { vehicle: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) } };
  const svc = new IaToolsService(
    (overrides.prisma ?? prisma) as never,
    (overrides.metrics ?? metrics) as never,
    (overrides.board ?? board) as never,
    {} as never,
    {} as never,
    (overrides.workOrders ?? {}) as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    (overrides.burndown ?? burndown) as never,
    (overrides.widgets ?? {}) as never,
  );
  return { svc, board, metrics, prisma, burndown };
}

describe('IaToolsService', () => {
  it('expõe as ferramentas com nomes únicos e schema JSON', () => {
    const { svc } = build();
    const names = svc.definitions.map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining(['frota_resumo', 'carro', 'quadro_mes', 'mkbf', 'fila', 'os_lista', 'eventos', 'consumo_frota', 'preventivas', 'aderencia_preventivas', 'contexto_da_rua']));
    for (const d of svc.definitions) {
      expect(d.input_schema.type).toBe('object');
      expect((d.description ?? '').length).toBeGreaterThan(20);
    }
  });

  it('entrada inválida não roda a consulta e volta como erro legível', async () => {
    const { svc, metrics } = build();
    const r = await svc.execute('mkbf', { from: '2026-13-45', to: 'ontem' });
    expect(r.ok).toBe(false);
    expect(metrics.mkbf).not.toHaveBeenCalled();
    const body = JSON.parse(r.content) as { tool: string; error: string; issues: string[] };
    expect(body.tool).toBe('mkbf');
    expect(body.issues.join(' ')).toContain('to');
  });

  it('ferramenta desconhecida não quebra', async () => {
    const { svc } = build();
    const r = await svc.execute('inexistente', {});
    expect(r.ok).toBe(false);
    expect(r.content).toContain('Ferramenta desconhecida');
  });

  it('quadro_mes devolve JSON compacto com o nome da ferramenta e o rótulo do mês', async () => {
    const { svc, board } = build();
    const r = await svc.execute('quadro_mes', { month: '2026-11' });
    expect(r.ok).toBe(true);
    expect(r.label).toBe('Quadro de 2026-11');
    expect(board.board).toHaveBeenCalledWith('2026-11');
    const body = JSON.parse(r.content) as Record<string, unknown>;
    expect(body.tool).toBe('quadro_mes');
    expect(body.worstFailureDays).toEqual([{ date: '2026-11-04', failures: 41, km: 70000 }]);
  });

  it('mkbf converte as datas em início e fim do dia', async () => {
    const { svc, metrics } = build();
    const r = await svc.execute('mkbf', { from: '2026-11-01', to: '2026-11-22' });
    expect(r.ok).toBe(true);
    const [from, to] = metrics.mkbf.mock.calls[0] as [Date, Date];
    expect(from.getHours()).toBe(0);
    expect(to.getHours()).toBe(23);
    expect(r.label).toBe('MKBF de 01/11 a 22/11');
  });

  it('erro do serviço vira resultado com is_error, não exceção', async () => {
    const { svc } = build({ board: { board: jest.fn().mockRejectedValue(new Error('banco fora')) } });
    const r = await svc.execute('quadro_mes', { month: '2026-11' });
    expect(r.ok).toBe(false);
    expect(r.content).toContain('banco fora');
  });

  it('carro inexistente responde found=false', async () => {
    const { svc } = build();
    const r = await svc.execute('carro', { code: '999' });
    expect(r.ok).toBe(true);
    expect(JSON.parse(r.content)).toMatchObject({ tool: 'carro', found: false });
  });

  it('os_lista aceita o status Aguardando atuação e explica que o carro segue disponível', async () => {
    const workOrders = { list: jest.fn().mockResolvedValue({ data: [], meta: { total: 0 } }) };
    const { svc } = build({ workOrders });
    const def = svc.definitions.find((d) => d.name === 'os_lista');
    expect(def?.description).toContain('Aguarda atuação');
    const status = (def?.input_schema.properties as Record<string, { enum?: string[] }>).status;
    expect(status?.enum).toContain('AWAITING_ENTRY');
    const r = await svc.execute('os_lista', { status: 'AWAITING_ENTRY' });
    expect(r.ok).toBe(true);
    // Uma OS por carro: a OS ligada fica de fora da contagem da IA.
    expect(workOrders.list).toHaveBeenCalledWith(expect.objectContaining({ status: 'AWAITING_ENTRY', onlyOpen: true }), { rootsOnly: true });
  });

  it('frota_resumo não explica carro parado por OS que só aguarda atuação', async () => {
    const { svc, prisma } = build();
    const r = await svc.execute('frota_resumo', {});
    expect(r.ok).toBe(true);
    const [args] = prisma.vehicle.findMany.mock.calls[0] as [{ select: { workOrders: { where: { status: { notIn: string[] } } } } }];
    expect(args.select.workOrders.where.status.notIn).toEqual(expect.arrayContaining(['RELEASED', 'CANCELLED', 'AWAITING_ENTRY']));
  });

  it('aderencia_preventivas sem entrada lê o mês corrente e devolve os fatos do burndown', async () => {
    const { svc, burndown } = build();
    const r = await svc.execute('aderencia_preventivas', {});
    expect(r.ok).toBe(true);
    expect(r.label).toBe('Aderência das preventivas do mês');
    expect(burndown.build).toHaveBeenCalledWith({});
    expect(JSON.parse(r.content)).toMatchObject({ tool: 'aderencia_preventivas', mes: '2026-12', aderenciaAteHoje: 80, meta: 90, situacaoDaMeta: 'perto da meta', planejadas: 40, vencidas: 4, herdadas: { emAberto: 3 } });
  });

  it('aderencia_preventivas repassa mês, lote e pacote ao burndown', async () => {
    const { svc, burndown } = build();
    const r = await svc.execute('aderencia_preventivas', { mes: '2026-11', lote: '81', pacote: 'Revisão A' });
    expect(r.ok).toBe(true);
    expect(r.label).toBe('Aderência das preventivas de 2026-11, lote E8, Revisão A');
    expect(burndown.build).toHaveBeenCalledWith({ month: '2026-11', lot: '81', package: 'Revisão A' });
    expect(JSON.parse(r.content)).not.toHaveProperty('aviso');
  });

  it('aderencia_preventivas recusa mês ou lote que o cartão não aceita', async () => {
    const { svc, burndown } = build();
    expect((await svc.execute('aderencia_preventivas', { mes: '2026-13' })).ok).toBe(false);
    expect((await svc.execute('aderencia_preventivas', { lote: '82' })).ok).toBe(false);
    expect(burndown.build).not.toHaveBeenCalled();
  });

  it('aderencia_preventivas avisa quando o pacote não tem janela no mês', async () => {
    const { svc } = build();
    const r = await svc.execute('aderencia_preventivas', { pacote: 'Revisão Z' });
    expect(JSON.parse(r.content)).toMatchObject({ aviso: 'Pacote sem janela neste mês', pacotesDoMes: ['Inspeção I', 'Revisão A'] });
  });

  it('aderencia_preventivas se distingue da aderência de indicadores_oficina na descrição', () => {
    const { svc } = build();
    const def = svc.definitions.find((d) => d.name === 'aderencia_preventivas');
    expect(def?.description).toContain('indicadores_oficina');
    expect(def?.description).toContain('plano por km');
    expect(Object.keys(def?.input_schema.properties as object)).toEqual(['mes', 'lote', 'pacote']);
  });

  it('resultado grande é cortado no teto, avisando', async () => {
    const big = Array.from({ length: 5000 }, (_, i) => ({ i, text: 'x'.repeat(40) }));
    const { svc } = build({ board: { board: jest.fn().mockResolvedValue({ month: '2026-11', from: '', to: '', lastDataDate: null, days: [], totals: {}, previousMonth: '', previous: {}, worstLines: big, consumption: {}, history: [], targets: {}, readingSource: 'rules', insights: [] }) } });
    const r = await svc.execute('quadro_mes', { month: '2026-11' });
    expect(r.content.length).toBeLessThanOrEqual(14_001);
  });
});
