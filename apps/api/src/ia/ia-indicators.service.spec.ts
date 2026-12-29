import 'reflect-metadata';
import type { IaIndicatorsInput } from '@app/shared';
import { FakeProvider } from './fake.provider';
import { IaIndicatorsService, mkbfCarTargetFacts, STREET_RULE } from './ia-indicators.service';
import { COVERAGE_RULE_SHORT } from './coverage-guard';

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

/** O cartão de MKBF como o WidgetsService devolve, só com o que a leitura usa. */
const widget = { kind: 'mkbf', unit: 'km', from: '2026-12-01', to: '2026-12-10', used: { from: '2026-12-01', to: '2026-12-10' }, fellBack: false, neverHadData: false, vehicleCode: null, value: 4000, previous: 3800, higherIsBetter: true, detail: null, series: null };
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

const mkbfRef = { kind: 'mkbf' as const, from: '2026-12-01', to: '2026-12-10' };
const input = (over: Partial<IaIndicatorsInput> = {}): IaIndicatorsInput => ({ widgets: [mkbfRef], force: false, ...over });

/** Provedor que guarda os prompts e responde com um item por kind pedido. */
function scripted(kinds: string[]) {
  const prompts: string[] = [];
  const items = kinds.map((kind) => ({ kind, tone: 'warn', title: `Item de ${kind}`, text: 'Texto do item.' }));
  const provider = { kind: 'anthropic' as const, model: 'm', turn: jest.fn(), complete: jest.fn(async (req: { prompt: string }) => { prompts.push(req.prompt); return { text: JSON.stringify({ summary: 'O quadro geral dos indicadores.', items }), usage }; }) };
  return { provider, prompts };
}

function build(provider: ConstructorParameters<typeof IaIndicatorsService>[1]) {
  const widgets = { build: jest.fn().mockResolvedValue(widget) };
  // Como o serviço: devolve o recorte pedido em "filter"; a lista de pacotes do mês não muda com ele.
  const burndown = {
    goal: jest.fn().mockResolvedValue(90),
    build: jest.fn(async (q: { month: string; lot?: string; package?: string }) => ({ ...burndownData, month: q.month, filter: { lot: q.lot ?? null, package: q.package ?? null } })),
  };
  const svc = new IaIndicatorsService(widgets as never, provider, {} as never, {} as never, {} as never, burndown as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  return { svc, widgets, burndown };
}

const cardsOf = (prompt: string) => JSON.parse(/<indicadores>([\s\S]*?)<\/indicadores>/.exec(prompt)![1]!) as Record<string, unknown>[];

describe('IaIndicatorsService.section', () => {
  it('com o cartão das preventivas na tela, lê o burndown do mês dele e mantém o item', async () => {
    const { provider, prompts } = scripted(['mkbf', 'preventiveBurndown']);
    const { svc, burndown } = build(provider);
    const r = await svc.section(input({ preventiveBurndown: { month: '2026-12' } }));
    expect(burndown.build).toHaveBeenCalledWith({ month: '2026-12' });
    const cards = cardsOf(prompts[0]!);
    expect(cards.map((c) => c.kind)).toEqual(['mkbf', 'preventiveBurndown']);
    expect(cards[1]).toMatchObject({ mes: '2026-12', aderenciaAteHoje: 80, meta: 90, situacaoDaMeta: 'perto da meta', herdadas: { total: 5, feitas: 2, emAberto: 3 } });
    expect(prompts[0]).toContain('O cartão "preventiveBurndown"');
    expect(prompts[0]).toContain('executadas ÷ janelas que já venceram');
    expect(cards[1]).not.toHaveProperty('recorte');
    expect(prompts[0]).not.toContain('está com recorte na tela');
    expect(r.items.map((i) => i.kind)).toEqual(['mkbf', 'preventiveBurndown']);
  });

  it('com recorte no cartão, lê o burndown do mesmo lote e pacote e manda dizer de que recorte é o número', async () => {
    const { provider, prompts } = scripted(['mkbf', 'preventiveBurndown']);
    const { svc, burndown } = build(provider);
    await svc.section(input({ preventiveBurndown: { month: '2026-12', lot: '81', package: 'Revisão A' } }));
    expect(burndown.build).toHaveBeenCalledTimes(1);
    expect(burndown.build).toHaveBeenCalledWith({ month: '2026-12', lot: '81', package: 'Revisão A' });
    expect(cardsOf(prompts[0]!)[1]).toMatchObject({ kind: 'preventiveBurndown', recorte: { lote: 'E8', pacote: 'Revisão A' } });
    expect(prompts[0]).toContain('está com recorte na tela');
    expect(prompts[0]).toContain('"lotes" e "pioresPacotes" seguem sendo do mês inteiro');
  });

  it('pacote sem janela no mês: a leitura é a de todos os pacotes, como o cartão mostra, e é redigida uma vez só', async () => {
    const { provider, prompts } = scripted(['preventiveBurndown']);
    const { svc, burndown } = build(provider);
    const stale = { month: '2026-12', lot: '80' as const, package: 'Revisão Z' };
    const r = await svc.section(input({ widgets: [], preventiveBurndown: stale }));
    expect(burndown.build.mock.calls.map(([q]) => q)).toEqual([stale, { month: '2026-12', lot: '80' }]);
    expect(cardsOf(prompts[0]!)[0]).toMatchObject({ kind: 'preventiveBurndown', recorte: { lote: 'AR9', pacote: null } });
    expect(prompts[0]).not.toContain('Revisão Z');
    expect(r.items).toHaveLength(1);
    // O cartão, já de volta a todos os pacotes, pede a mesma leitura; e o pacote salvo, de novo, também.
    await svc.section(input({ widgets: [], preventiveBurndown: { month: '2026-12', lot: '80' } }));
    await svc.section(input({ widgets: [], preventiveBurndown: stale }));
    expect(provider.complete).toHaveBeenCalledTimes(1);
  });

  it('só o burndown na tela (widgets vazio) também rende leitura', async () => {
    const { provider, prompts } = scripted(['preventiveBurndown']);
    const { svc, widgets } = build(provider);
    const r = await svc.section(input({ widgets: [], preventiveBurndown: { month: '2026-12' } }));
    expect(widgets.build).not.toHaveBeenCalled();
    expect(cardsOf(prompts[0]!)).toHaveLength(1);
    expect(prompts[0]).toContain('- Um item por cartão, do mais importante para o menos.');
    expect(r.items).toHaveLength(1);
  });

  it('sem o cartão das preventivas, não consulta o burndown, não muda as regras e descarta item dele', async () => {
    const { provider, prompts } = scripted(['mkbf', 'preventiveBurndown']);
    const { svc, burndown } = build(provider);
    const r = await svc.section(input());
    expect(burndown.build).not.toHaveBeenCalled();
    expect(prompts[0]).not.toContain('preventiveBurndown');
    expect(r.items.map((i) => i.kind)).toEqual(['mkbf']);
  });

  it('a leitura guardada vale por mês do burndown: outro mês redige de novo', async () => {
    const { provider } = scripted(['mkbf']);
    const { svc } = build(provider);
    await svc.section(input({ preventiveBurndown: { month: '2026-12' } }));
    await svc.section(input({ preventiveBurndown: { month: '2026-12' } }));
    expect(provider.complete).toHaveBeenCalledTimes(1);
    await svc.section(input({ preventiveBurndown: { month: '2026-11' } }));
    await svc.section(input());
    expect(provider.complete).toHaveBeenCalledTimes(3);
  });

  it('a leitura guardada vale também por lote, pacote e meta: mudou um deles, redige de novo', async () => {
    const { provider } = scripted(['mkbf']);
    const { svc, burndown } = build(provider);
    const read = (preventiveBurndown: NonNullable<IaIndicatorsInput['preventiveBurndown']>) => svc.section(input({ preventiveBurndown }));
    await read({ month: '2026-12' });
    await read({ month: '2026-12', lot: '81' });
    await read({ month: '2026-12', lot: '81' });
    expect(provider.complete).toHaveBeenCalledTimes(2);
    await read({ month: '2026-12', lot: '80' });
    await read({ month: '2026-12', lot: '81', package: 'Revisão A' });
    await read({ month: '2026-12', package: 'Revisão A' });
    await read({ month: '2026-12', package: 'Revisão A' });
    expect(provider.complete).toHaveBeenCalledTimes(5);
    // A meta mudou no cartão: a situação é outra, a leitura de antes não serve.
    burndown.goal.mockResolvedValue(80);
    await read({ month: '2026-12', package: 'Revisão A' });
    await read({ month: '2026-12' });
    expect(provider.complete).toHaveBeenCalledTimes(7);
  });

  it('com o provedor simulado, o item das preventivas sai dos fatos do burndown', async () => {
    const { svc } = build(new FakeProvider());
    const r = await svc.section(input({ preventiveBurndown: { month: '2026-12' } }));
    const pb = r.items.find((i) => i.kind === 'preventiveBurndown');
    expect(pb).toMatchObject({ tone: 'warn', title: 'Preventivas: aderência 80,0% até hoje (meta 90%)' });
    expect(pb?.text).toContain('18 de 40');
  });

  it('com o provedor simulado e recorte no cartão, o título diz o lote e o pacote', async () => {
    const { svc } = build(new FakeProvider());
    const r = await svc.section(input({ preventiveBurndown: { month: '2026-12', lot: '81', package: 'Revisão A' } }));
    expect(r.items.find((i) => i.kind === 'preventiveBurndown')?.title).toBe('Preventivas (lote E8, Revisão A): aderência 80,0% até hoje (meta 90%)');
  });

  it('falha ao montar o burndown não vira leitura pela metade', async () => {
    const { provider } = scripted(['mkbf']);
    const { svc, burndown } = build(provider);
    burndown.build.mockRejectedValueOnce(new Error('banco fora'));
    await expect(svc.section(input({ preventiveBurndown: { month: '2026-12' } }))).rejects.toThrow('banco fora');
    expect(provider.complete).not.toHaveBeenCalled();
  });
});

describe('a rua nas leituras dos indicadores', () => {
  it('a regra vai nas instruções de sistema de toda leitura', async () => {
    const seen: string[] = [];
    const provider = { kind: 'fake' as const, model: 'm', turn: jest.fn(), complete: jest.fn(async (req: { system: string }) => (seen.push(req.system), { text: JSON.stringify({ text: 'O MKBF da frota ficou em 4.000 km no período, acima dos 3.800 km do período anterior.', tone: 'good' }), usage })) };
    const widgets = { build: jest.fn().mockResolvedValue(widget) };
    const svc = new IaIndicatorsService(widgets as never, provider as never, {} as never, {} as never, {} as never, { build: jest.fn().mockResolvedValue(burndownData) } as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    await svc.card({ ...mkbfRef, force: true } as never);
    expect(seen[0]).toContain(STREET_RULE);
    // Até quando há dado: a mesma regra do chat, curta (só a data), e nada de mandar citar a remessa.
    expect(seen[0]).toContain(COVERAGE_RULE_SHORT);
    expect(seen[0]).not.toContain('diga "a remessa de dados"');
    expect(seen[0]).toContain('não descreva de onde nem como os dados entram no sistema');
  });

  it('diz que o sistema registra chuva e trânsito e separa o que ele não registra', () => {
    expect(STREET_RULE).toContain('O sistema registra, dia a dia, a chuva (medida na região da garagem) e a lentidão do trânsito medida pela CET');
    expect(STREET_RULE).toContain('nunca escreva que o sistema não registra, não tem ou não acompanha chuva ou trânsito');
    expect(STREET_RULE).toContain('nunca causa provada');
    expect(STREET_RULE).toContain('não registra é greve, paralisação, obra e manifestação');
    // Chuva no dia não isenta a manutenção.
    expect(STREET_RULE).toContain('não isentam a manutenção');
    expect(STREET_RULE).not.toMatch(/open-?meteo|waze/i);
  });
});

describe('meta do MKBF por tecnologia nas leituras', () => {
  const byTechnology = [
    { technology: 'DIESEL' as const, vehicles: 345, kmTraveled: 1_200_000, breakdowns: 300, mkbf: 4000, target: 5000, onTarget: false },
    { technology: 'EBUS' as const, vehicles: 111, kmTraveled: 480_000, breakdowns: 40, mkbf: 12_000, target: 10_000, onTarget: true },
  ];

  it('leitura da seção: frota inteira sem meta única; com uma tecnologia abaixo da meta dela o item não sai verde', async () => {
    const prompts: string[] = [];
    const provider = { kind: 'anthropic' as const, model: 'm', turn: jest.fn(), complete: jest.fn(async (req: { prompt: string }) => (prompts.push(req.prompt), { text: JSON.stringify({ summary: 'O quadro geral dos indicadores.', items: [{ kind: 'mkbf', tone: 'good', title: 'MKBF em 4.800 km', text: 'Subiu.' }] }), usage })) };
    const { svc, widgets } = build(provider);
    widgets.build.mockResolvedValue({ ...widget, value: 4800, mkbfTarget: null, mkbfByTechnology: byTechnology });
    const r = await svc.section(input());
    const card = cardsOf(prompts[0]!)[0] as Record<string, any>;
    expect(card).not.toHaveProperty('meta');
    expect(card.metaPorTecnologia.tecnologias.map((t: any) => [t.tecnologia, t.mkbf, t.meta, t.situacaoDaMeta])).toEqual([['Diesel', '4.000 km', '5.000 km', 'abaixo da meta'], ['Elétrico', '12.000 km', '10.000 km', 'na meta']]);
    expect(prompts[0]).toContain('Cartão com "metaPorTecnologia"');
    expect(r.items[0]!.tone).toBe('warn');
  });

  it('leitura da seção: recorte de uma tecnologia usa a meta dela e, na meta, pode sair verde', async () => {
    const provider = { kind: 'anthropic' as const, model: 'm', turn: jest.fn(), complete: jest.fn(async () => ({ text: JSON.stringify({ summary: 'O quadro geral dos indicadores.', items: [{ kind: 'mkbf', tone: 'good', title: 'MKBF em 5.400 km', text: 'Na meta.' }] }), usage })) };
    const { svc, widgets } = build(provider);
    // 5.400 km: na meta do diesel (5.000) e abaixo da do elétrico (10.000).
    widgets.build.mockResolvedValue({ ...widget, value: 5400, mkbfTarget: 5000 });
    expect((await svc.section(input())).items[0]!.tone).toBe('good');
    const other = build(provider);
    other.widgets.build.mockResolvedValue({ ...widget, value: 5400, mkbfTarget: 10_000 });
    expect((await other.svc.section(input())).items[0]!.tone).toBe('warn');
  });

  it('leitura de um carro: a meta é a da tecnologia dele, e o par da frota é o da mesma tecnologia', () => {
    const fleet = { mkbfByTechnology: byTechnology };
    expect(mkbfCarTargetFacts({ value: 6000, mkbfTarget: 5000 }, fleet, 'DIESEL')).toEqual({ meta: '5.000 km', situacaoDaMeta: 'na meta', frotaDaMesmaTecnologia: '4.000 km (diesel, 345 carros)' });
    expect(mkbfCarTargetFacts({ value: 6000, mkbfTarget: 10_000 }, fleet, 'EBUS')).toEqual({ meta: '10.000 km', situacaoDaMeta: 'abaixo da meta', frotaDaMesmaTecnologia: '12.000 km (elétrico, 111 carros)' });
    // Sem o cartão do carro, vale a tecnologia do cadastro; carro que rodou sem quebrar não tem situação.
    expect(mkbfCarTargetFacts(null, null, 'EBUS')).toEqual({ meta: '10.000 km' });
    expect(mkbfCarTargetFacts({ value: null, mkbfTarget: 5000 }, null, 'DIESEL')).toEqual({ meta: '5.000 km' });
  });
});
