import 'reflect-metadata';
import { FakeProvider } from './fake.provider';
import { IaReadingsService, parseReading } from './ia-readings.service';

const valid = { summary: 'O mês fechou com MKBF abaixo da média, puxado pelas quebras de mecânica.', insights: [{ kind: 'mkbf', tone: 'bad', date: null, title: 'MKBF 3.193 km, piorou 21,4%', text: '1.366.513 km ÷ 428 quebras.' }] };

describe('parseReading', () => {
  it('aceita JSON puro', () => {
    expect(parseReading(JSON.stringify(valid))?.insights).toHaveLength(1);
  });
  it('aceita JSON em cerca de código e com texto em volta', () => {
    expect(parseReading('Aqui está:\n```json\n' + JSON.stringify(valid) + '\n```\n')?.summary).toBe(valid.summary);
  });
  it('recusa formato errado', () => {
    expect(parseReading('não é json')).toBeNull();
    expect(parseReading(JSON.stringify({ summary: 'x', insights: [] }))).toBeNull();
    expect(parseReading(JSON.stringify({ summary: valid.summary, insights: [{ kind: 'alien', tone: 'bad', title: 't', text: 'x' }] }))).toBeNull();
  });
});

describe('IaReadingsService.generate', () => {
  const boardData = { month: '2026-11', from: '2026-11-01', to: '2026-11-30', lastDataDate: '2026-11-18', days: [], totals: {}, previousMonth: '2026-10', previous: {}, worstLines: [], consumption: {}, history: [], readingSource: 'rules', insights: valid.insights };
  const board = { board: jest.fn().mockResolvedValue(boardData), rulesInsights: jest.fn().mockResolvedValue(valid.insights) };
  const config = { get: () => 3 };

  it('grava a leitura que o modelo devolve, com os dados do quadro no prompt', async () => {
    const upsert = jest.fn(async ({ create }: { create: Record<string, unknown> }) => ({ kind: 'month', key: '2026-11', summary: create.summary, insights: create.insights, model: 'm', usage: null, generatedAt: new Date() }));
    const provider = { kind: 'anthropic' as const, model: 'm', turn: jest.fn(), complete: jest.fn(async (req: { prompt: string }) => { expect(req.prompt).toContain('<dados>'); expect(req.prompt).toContain('"month":"2026-11"'); return { text: JSON.stringify(valid), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }; }) };
    const svc = new IaReadingsService({ aiReading: { upsert } } as never, board as never, config as never, provider, {} as never, {} as never);
    const r = await svc.generate('month', '2026-11');
    expect(r.summary).toBe(valid.summary);
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('resposta fora do formato não grava nada e avisa', async () => {
    const upsert = jest.fn();
    const provider = { kind: 'anthropic' as const, model: 'm', turn: jest.fn(), complete: jest.fn(async () => ({ text: 'desculpe, não consigo', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } })) };
    const svc = new IaReadingsService({ aiReading: { upsert } } as never, board as never, config as never, provider, {} as never, {} as never);
    await expect(svc.generate('month', '2026-11')).rejects.toThrow('formato');
    expect(upsert).not.toHaveBeenCalled();
  });

  it('sem provedor, recusa', async () => {
    const svc = new IaReadingsService({} as never, board as never, config as never, null, {} as never, {} as never);
    await expect(svc.generate('month', '2026-11')).rejects.toThrow('desligada');
  });
});

describe('IaReadingsService.generate (frase do dia)', () => {
  const config = { get: () => 3 };
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const dash = {
    fleet: { total: 200, available: 180, availabilityRate: 0.9, availabilityDelta: -1.2, byStatus: { IN_LINE: 170, AVAILABLE: 10, IN_MAINTENANCE: 20 } },
    queue: { waiting: 4 },
    workOrders: { open: 20, overdue: 3, releasedToday: 5 },
    backs: { workOrders: { byStage: {}, mostOverdue: [] } },
    materials: {},
    mkbf: { month: { mkbf: 4000 }, previousMonth: { mkbf: 3800 } },
    dataThrough: '2026-12-09',
    alerts: [],
  };
  /** Dezembro em curso: 62,5% de aderência até hoje contra a meta de 90%, 9 vencidas. */
  const burndownData = { month: '2026-12', goal: 90, kpis: { adherenceToDate: 62.5, overdue: 9, carried: 5, carriedOpen: 3, upcoming: 6 } };
  const dashboard = { build: jest.fn().mockResolvedValue(dash) };
  const upsert = jest.fn(async ({ create }: { create: Record<string, unknown> }) => ({ kind: 'day', key: '2026-12-10', summary: create.summary, insights: [], model: 'm', usage: null, generatedAt: new Date() }));
  const dataOf = (prompt: string) => JSON.parse(/<dados>([\s\S]*?)<\/dados>/.exec(prompt)![1]!) as Record<string, unknown>;
  const scripted = () => {
    const prompts: string[] = [];
    const provider = { kind: 'anthropic' as const, model: 'm', turn: jest.fn(), complete: jest.fn(async (req: { prompt: string }) => { prompts.push(req.prompt); return { text: JSON.stringify({ summary: 'Vinte carros parados, três OS estouradas.' }), usage }; }) };
    return { provider, prompts };
  };

  beforeEach(() => upsert.mockClear());

  it('leva as preventivas do mês corrente nos dados, com a regra de quando citar', async () => {
    const burndown = { build: jest.fn().mockResolvedValue(burndownData) };
    const { provider, prompts } = scripted();
    const svc = new IaReadingsService({ aiReading: { upsert } } as never, {} as never, config as never, provider, dashboard as never, burndown as never);
    await svc.generate('day', '2026-12-10');
    expect(burndown.build).toHaveBeenCalledWith({});
    expect(dataOf(prompts[0]!).preventivas).toEqual({ mes: '2026-12', aderenciaAteHoje: 62.5, meta: 90, situacaoDaMeta: 'abaixo da meta', vencidas: 9, herdadasEmAberto: 3, herdadas: 'em dezembro, 3 seguem em aberto das 5 herdadas de meses anteriores', proximos7dias: 6 });
    expect(prompts[0]).toContain('Quando vier "preventivas"');
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('burndown fora do ar não derruba a frase: sai sem as preventivas', async () => {
    const burndown = { build: jest.fn().mockRejectedValue(new Error('banco fora')) };
    const { provider, prompts } = scripted();
    const svc = new IaReadingsService({ aiReading: { upsert } } as never, {} as never, config as never, provider, dashboard as never, burndown as never);
    const r = await svc.generate('day', '2026-12-10');
    expect(r.summary).toBe('Vinte carros parados, três OS estouradas.');
    const data = dataOf(prompts[0]!);
    expect(data).not.toHaveProperty('preventivas');
    expect(data.fleet).toMatchObject({ total: 200, ready: 180 });
  });

  it('com o provedor simulado, a frase gravada cita as preventivas abaixo da meta', async () => {
    const burndown = { build: jest.fn().mockResolvedValue(burndownData) };
    const svc = new IaReadingsService({ aiReading: { upsert } } as never, {} as never, config as never, new FakeProvider(), dashboard as never, burndown as never);
    const r = await svc.generate('day', '2026-12-10');
    expect(r.summary).toBe('Leitura de teste: 180 de 200 carros prontos. Preventivas do mês com aderência de 62,5% (meta 90%) e 9 atrasadas.');
  });
});
