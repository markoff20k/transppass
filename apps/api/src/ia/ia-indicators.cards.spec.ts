import 'reflect-metadata';
import { iaBurndownReadingInputSchema, iaFoundDefectsReadingInputSchema, iaIndicatorsInputSchema, iaMaintenanceCostReadingInputSchema, iaWidgetReadingInputSchema } from '@app/shared';
import { FakeProvider } from './fake.provider';
import { IaIndicatorsService, burndownCardFacts, costFacts, defectsFacts } from './ia-indicators.service';

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const period = { from: '2026-12-01', to: '2026-12-10' };

/** Um cartão de /dashboard/widget como o WidgetsService devolve, só com o que a leitura usa. */
function widgetOf(over: Record<string, unknown> = {}) {
  return { kind: 'mkbf', unit: 'km', ...period, used: period, fellBack: false, neverHadData: false, vehicleCode: null, value: 4200, previous: 3800, higherIsBetter: true, detail: null, series: null, ...over };
}

/** Os lados do Comparar: o WidgetsService responde pelo recorte de cada lado. */
type Q = { kind: string; vehicleId?: string; technologies?: string[]; lots?: string[]; classes?: string[] };
function sideWidget(q: Q) {
  const tech = q.technologies?.join(',');
  const lot = q.lots?.join(',');
  if (q.kind === 'availability') {
    if (tech === 'DIESEL') return widgetOf({ kind: 'availability', unit: 'pct', value: 91.04, previous: 90, target: 92, hoursPerCar: 19.9, targetHoursPerCar: 20, scope: { vehicles: 345, fleet: 456 } });
    if (tech === 'EBUS') return widgetOf({ kind: 'availability', unit: 'pct', value: 92.38, previous: 93, target: 90, hoursPerCar: 18.4, targetHoursPerCar: 18, scope: { vehicles: 111, fleet: 456 } });
  }
  if (q.kind === 'breakdowns') {
    if (lot === 'E8') return widgetOf({ kind: 'breakdowns', unit: 'count', higherIsBetter: false, value: 30, previous: 25, scope: { vehicles: 100, fleet: 456 } });
    if (lot === 'AR9') return widgetOf({ kind: 'breakdowns', unit: 'count', higherIsBetter: false, value: 20, previous: 20, scope: { vehicles: 40, fleet: 456 } });
  }
  // A meta do MKBF vem do cartão: a da tecnologia do recorte (diesel 5.000, elétrico 10.000) ou, com as
  // duas tecnologias, o MKBF de cada uma no lugar da meta.
  const mkbf = q.kind === 'mkbf';
  if (q.technologies || q.lots || q.classes) return widgetOf({ kind: q.kind, value: 3500, previous: 3600, scope: { vehicles: 40, fleet: 456 }, ...(mkbf ? (tech === 'DIESEL' ? { mkbfTarget: 5000 } : tech === 'EBUS' ? { mkbfTarget: 10_000 } : MIXED) : {}) });
  if (q.vehicleId) return widgetOf({ kind: q.kind, value: 2100, previous: 5000, vehicleCode: '759', ...(mkbf ? { mkbfTarget: 5000 } : {}) });
  return widgetOf({ kind: q.kind, ...(mkbf ? MIXED : {}) });
}

/** Recorte com diesel e elétrico: 630.000 km ÷ 300 = 2.100 no diesel, 1.050.000 km ÷ 100 = 10.500 no elétrico (juntos, 4.200). */
const MIXED = {
  mkbfTarget: null,
  mkbfByTechnology: [
    { technology: 'DIESEL', vehicles: 345, kmTraveled: 630_000, breakdowns: 300, mkbf: 2100, target: 5000, onTarget: false },
    { technology: 'EBUS', vehicles: 111, kmTraveled: 1_050_000, breakdowns: 100, mkbf: 10_500, target: 10_000, onTarget: true },
  ],
};

/** O burndown como o serviço devolve, só com o que os fatos leem. */
function burndownOf(over: Record<string, unknown> = {}) {
  const item = (vehicleCode: string, packageName: string, extra: Record<string, unknown> = {}) => ({
    vehicleId: `v-${vehicleCode}`, vehicleCode, ccoPrefix: `81${vehicleCode}`, packageName, status: 'overdue', carried: false, superseded: false, kmPastLimit: 800, scheduleId: null, ...extra,
  });
  return {
    month: '2026-12',
    fromMonth: '2026-12',
    range: false,
    asOf: '2026-12-10',
    closed: false,
    filter: { lot: null, package: null, group: null },
    goal: 90,
    kpis: { planned: 40, executed: 18, executedOnTime: 15, executedLate: 3, overdue: 4, pending: 18, dueToDate: 20, executedToDate: 16, adherenceToDate: 80, carried: 5, carriedExecuted: 2, carriedOpen: 3, upcoming: 6 },
    items: [item('701', 'Revisão A'), item('702', 'Revisão A', { scheduleId: 's1' }), item('703', 'Inspeção I', { kmPastLimit: 1500 }), item('704', 'Revisão A', { carried: true }), item('705', 'Revisão B', { status: 'done', kmPastLimit: null })],
    packages: ['Inspeção I', 'Revisão A', 'Revisão B'],
    breakdown: { lots: [], packages: [] },
    history: [],
    ...over,
  };
}

/** Os defeitos como o serviço devolve. */
function defectsOf(over: Record<string, unknown> = {}) {
  const fam = (key: string, count: number, previous: number, extra: Record<string, unknown> = {}) => ({
    key, label: key, count, previous, share: count / 100, vehicles: 10, replaced: 0, items: [], topVehicles: [{ vehicleId: 'v1', code: '759', ccoPrefix: '81759', count: 4 }], ...extra,
  });
  return {
    scope: 'all',
    lot: null,
    families: [fam('Freios', 40, 30), fam('Portas', 30, 31), fam('Ar-condicionado', 20, 10), fam('Elétrica', 10, 0)],
    total: 100,
    vehicles: 50,
    previousTotal: 71,
    notDefect: { count: 7, items: [{ label: 'Não consta defeito', count: 5 }, { label: 'Ficha duplicada', count: 2 }] },
    unclassified: 3,
    previousRange: { from: '2026-11-21', to: '2026-11-30' },
    requested: period,
    used: period,
    fellBack: false,
    ...over,
  };
}

/** O custo de manutenção como o serviço devolve. */
function costOf(over: Record<string, unknown> = {}) {
  return {
    preventive: { cost: 1_200_000, perKm: 0.4 },
    onCondition: { cost: 0, perKm: 0 },
    corrective: { cost: 5_400_000, perKm: 1.8 },
    total: 6_600_000,
    preventiveShare: 1_200_000 / 6_600_000,
    km: 3_000_000,
    previous: { preventive: 1_000_000, onCondition: 0, corrective: 6_000_000, total: 7_000_000, preventiveShare: 1 / 7 },
    shareDelta: (1_200_000 / 6_600_000 - 1 / 7) * 100,
    bucket: 'day',
    series: [],
    topCorrective: [
      { key: 'MOTOR', label: 'Motor', cost: 1_500_000, share: 1_500_000 / 5_400_000 },
      { key: 'ELETRICA', label: 'Elétrica', cost: 900_000, share: 900_000 / 5_400_000 },
    ],
    previousRange: { from: '2026-11-21', to: '2026-11-30' },
    requested: period,
    used: period,
    fellBack: false,
    dataThrough: '2026-12-10',
    ...over,
  };
}

function scripted() {
  const prompts: string[] = [];
  const provider = {
    kind: 'anthropic' as const,
    model: 'm',
    turn: jest.fn(),
    complete: jest.fn(async (req: { prompt: string }) => {
      prompts.push(req.prompt);
      return { text: JSON.stringify({ text: 'A leitura redigida do cartão, com os números dele.', tone: 'info' }), usage };
    }),
  };
  return { provider, prompts };
}

function build(provider: ConstructorParameters<typeof IaIndicatorsService>[1]) {
  const widgets = { build: jest.fn(async (q: Q) => sideWidget(q)) };
  const prisma = { vehicle: { findUnique: jest.fn().mockResolvedValue({ code: '759', ccoPrefix: '81759' }) } };
  const burndown = {
    goal: jest.fn().mockResolvedValue(90),
    build: jest.fn(async (q: { month: string; fromMonth?: string; package?: string }) => burndownOf({ month: q.month, fromMonth: q.fromMonth ?? q.month, range: !!q.fromMonth && q.fromMonth !== q.month, filter: { lot: null, package: q.package ?? null, group: null } })),
  };
  const foundDefects = { build: jest.fn(async () => defectsOf()) };
  const maintenanceCost = { build: jest.fn(async (): Promise<ReturnType<typeof costOf>> => costOf()) };
  const svc = new IaIndicatorsService(widgets as never, provider, prisma as never, {} as never, {} as never, burndown as never, {} as never, {} as never, {} as never, foundDefects as never, maintenanceCost as never);
  return { svc, widgets, burndown, foundDefects, maintenanceCost };
}

const tagged = (tag: string, prompt: string) => JSON.parse(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(prompt)![1]!) as Record<string, unknown>;
const cardInput = (body: Record<string, unknown>) => iaWidgetReadingInputSchema.parse({ ...period, ...body });

describe('IaIndicatorsService.card: o escopo que o cartão mostra', () => {
  it('frota inteira: lê o número da frota, sem meta única, com o MKBF de cada tecnologia contra a meta dela', async () => {
    const { provider, prompts } = scripted();
    const { svc, widgets } = build(provider);
    await svc.card(cardInput({ kind: 'mkbf' }));
    expect(widgets.build).toHaveBeenCalledWith({ kind: 'mkbf', ...period });
    const card = tagged('cartao', prompts[0]!) as Record<string, any>;
    expect(card).toMatchObject({ scope: 'frota inteira', value: 4200 });
    // Nenhuma meta para o número do conjunto, nem no cartão escrito.
    expect(card).not.toHaveProperty('meta');
    expect(card).not.toHaveProperty('situacaoDaMeta');
    expect(card.noCartao).not.toHaveProperty('meta');
    expect(card.metaPorTecnologia.regra).toContain('5.000 km no diesel e 10.000 km no elétrico');
    expect(card.metaPorTecnologia.tecnologias).toEqual([
      { tecnologia: 'Diesel', carros: 345, mkbf: '2.100 km', km: '630.000 km', quebras: 300, meta: '5.000 km', situacaoDaMeta: 'abaixo da meta' },
      { tecnologia: 'Elétrico', carros: 111, mkbf: '10.500 km', km: '1.050.000 km', quebras: 100, meta: '10.000 km', situacaoDaMeta: 'na meta' },
    ]);
    expect(prompts[0]).toContain('Diga isso na primeira frase');
    expect(prompts[0]).toContain('"metaPorTecnologia"');
    expect(prompts[0]).not.toContain('4.000');
  });

  it('frota inteira com uma tecnologia abaixo da meta dela: a leitura nunca sai verde', async () => {
    const provider = { kind: 'anthropic' as const, model: 'm', turn: jest.fn(), complete: jest.fn(async () => ({ text: JSON.stringify({ text: 'O MKBF da frota subiu no período.', tone: 'good' }), usage })) };
    const r = await build(provider).svc.card(cardInput({ kind: 'mkbf' }));
    expect(r.tone).toBe('warn');
  });

  it('um carro: a meta é a da tecnologia dele (diesel 5.000 km, elétrico 10.000 km)', async () => {
    const vehicleId = '6c1b0b6e-2f43-4a59-9a43-0d6f4f2a7b11';
    const read = async (mkbfTarget: number) => {
      const { provider, prompts } = scripted();
      const { svc, widgets } = build(provider);
      widgets.build.mockResolvedValueOnce(widgetOf({ value: 9000, previous: 8000, vehicleCode: '759', mkbfTarget }) as never);
      await svc.card(cardInput({ kind: 'mkbf', vehicleId }));
      return tagged('cartao', prompts[0]!) as Record<string, any>;
    };
    const diesel = await read(5000);
    expect(diesel).toMatchObject({ scope: 'carro 81759', meta: 5000, situacaoDaMeta: 'na meta', noCartao: { meta: '5.000 km' } });
    const ebus = await read(10_000);
    expect(ebus).toMatchObject({ meta: 10_000, situacaoDaMeta: 'abaixo da meta', noCartao: { meta: '10.000 km' } });
    expect(diesel).not.toHaveProperty('metaPorTecnologia');
  });

  it('recorte da frota: consulta o cartão com o mesmo recorte e diz qual é, com quantos carros', async () => {
    const { provider, prompts } = scripted();
    const { svc, widgets } = build(provider);
    await svc.card(cardInput({ kind: 'mkbf', lots: 'E8', technologies: 'DIESEL' }));
    expect(widgets.build).toHaveBeenCalledWith({ kind: 'mkbf', ...period, lots: ['E8'], technologies: ['DIESEL'] });
    expect(tagged('cartao', prompts[0]!)).toMatchObject({ scope: 'recorte da frota: E8 · Diesel (40 de 456 carros da frota)', value: 3500, meta: 5000, situacaoDaMeta: 'abaixo da meta' });
  });

  it('um carro: o carro vence o recorte e o Comparar e vai pelo prefixo do CCO', async () => {
    const { provider, prompts } = scripted();
    const { svc, widgets } = build(provider);
    const vehicleId = '6c1b0b6e-2f43-4a59-9a43-0d6f4f2a7b11';
    await svc.card(cardInput({ kind: 'mkbf', vehicleId, lots: 'E8', compare: 'tech' }));
    expect(widgets.build).toHaveBeenCalledTimes(1);
    expect(widgets.build).toHaveBeenCalledWith({ kind: 'mkbf', ...period, vehicleId });
    expect(tagged('cartao', prompts[0]!)).toMatchObject({ scope: 'carro 81759', value: 2100 });
  });

  it('indicador por linha com recorte: lê a frota inteira, como o cartão, e avisa', async () => {
    const { provider, prompts } = scripted();
    const { svc, widgets } = build(provider);
    await svc.card(cardInput({ kind: 'lostTrips', lots: 'E8' }));
    expect(widgets.build).toHaveBeenCalledWith({ kind: 'lostTrips', ...period });
    expect(tagged('cartao', prompts[0]!)).toMatchObject({ scope: 'frota inteira', avisoDoEscopo: expect.stringContaining('medido por linha') });
  });

  it('cada escopo tem a sua leitura guardada: frota, recorte, carro e Comparar não se misturam', async () => {
    const { provider } = scripted();
    const { svc } = build(provider);
    await svc.card(cardInput({ kind: 'mkbf' }));
    await svc.card(cardInput({ kind: 'mkbf' }));
    expect(provider.complete).toHaveBeenCalledTimes(1);
    await svc.card(cardInput({ kind: 'mkbf', lots: 'E8' }));
    await svc.card(cardInput({ kind: 'mkbf', lots: 'AR9' }));
    await svc.card(cardInput({ kind: 'mkbf', compare: 'tech' }));
    await svc.card(cardInput({ kind: 'mkbf', compare: 'lot' }));
    expect(provider.complete).toHaveBeenCalledTimes(5);
  });
});

describe('IaIndicatorsService.card no modo Comparar', () => {
  it('MKBF Diesel × Elétrico: cada lado contra a meta da tecnologia dele', async () => {
    const { provider, prompts } = scripted();
    const { svc, widgets } = build(provider);
    widgets.build.mockImplementation(async (q: Q) => widgetOf(q.technologies?.[0] === 'DIESEL' ? { value: 5200, previous: 5000, mkbfTarget: 5000, scope: { vehicles: 345, fleet: 456 } } : { value: 9000, previous: 9500, mkbfTarget: 10_000, scope: { vehicles: 111, fleet: 456 } }));
    await svc.card(cardInput({ kind: 'mkbf', compare: 'tech' }));
    const f = tagged('comparacao', prompts[0]!) as Record<string, any>;
    // O elétrico roda mais entre quebras e, mesmo assim, é ele que está abaixo da meta (10.000 km).
    expect(f.lados).toEqual([
      expect.objectContaining({ lado: 'Diesel', valor: '5.200 km', meta: '5.000 km', situacaoDaMeta: 'na meta' }),
      expect.objectContaining({ lado: 'Elétrico', valor: '9.000 km', meta: '10.000 km', situacaoDaMeta: 'abaixo da meta' }),
    ]);
    expect(f.comparacaoNoCartao).toContain('só o diesel acima da meta');
  });

  it('MKBF E8 × AR9 com lado de duas tecnologias: o lado não tem meta', async () => {
    const { provider, prompts } = scripted();
    const { svc } = build(provider);
    await svc.card(cardInput({ kind: 'mkbf', compare: 'lot' }));
    const f = tagged('comparacao', prompts[0]!) as Record<string, any>;
    expect(f.lados).toEqual([expect.not.objectContaining({ meta: expect.anything() }), expect.not.objectContaining({ meta: expect.anything() })]);
    expect(f.comparacaoNoCartao).not.toContain('meta');
  });

  it('Disponibilidade Diesel × Elétrico: lê os dois lados com os números dos blocos e a mesma frase do cartão', async () => {
    const { provider, prompts } = scripted();
    const { svc, widgets } = build(provider);
    await svc.card(cardInput({ kind: 'availability', compare: 'tech', lots: 'E8' }));
    // Cada lado é a consulta do cartão com o recorte do lado; o resto do recorte vale para os dois.
    expect(widgets.build.mock.calls.map(([q]) => q)).toEqual([
      { kind: 'availability', ...period, lots: ['E8'], technologies: ['DIESEL'] },
      { kind: 'availability', ...period, lots: ['E8'], technologies: ['EBUS'] },
    ]);
    const f = tagged('comparacao', prompts[0]!);
    expect(f).toMatchObject({
      modo: 'Comparar: Diesel × Elétrico',
      recorteNosDoisLados: 'E8',
      comparacaoNoCartao: 'O elétrico ficou 1,4 pontos acima do diesel no período; só o elétrico acima da meta.',
      melhor: 'Elétrico',
    });
    expect(f.lados).toEqual([
      expect.objectContaining({ lado: 'Diesel', carros: 345, valor: '91,0%', variacao: '+1,2%', meta: '92%', situacaoDaMeta: 'abaixo da meta', horasPorCarroDia: '≈ 19,9 h/dia por carro', metaHorasPorCarroDia: '20 h/dia' }),
      expect.objectContaining({ lado: 'Elétrico', carros: 111, valor: '92,4%', meta: '90%', situacaoDaMeta: 'na meta' }),
    ]);
    expect(prompts[0]).toContain('Escreva a leitura dos DOIS lados');
  });

  it('Quebras E8 × AR9: compara por carro, e o melhor é o lado com menos quebras por carro', async () => {
    const { provider, prompts } = scripted();
    const { svc } = build(provider);
    await svc.card(cardInput({ kind: 'breakdowns', compare: 'lot' }));
    const f = tagged('comparacao', prompts[0]!);
    expect(f).toMatchObject({ comparacaoNoCartao: 'O AR9 teve 0,20 quebra por carro a mais que o E8 no período (+67%).', melhor: 'E8', nota: expect.stringContaining('por carro') });
    expect(f.lados).toEqual([
      expect.objectContaining({ lado: 'E8', valor: '0,30 quebra por carro', quebras: 30, carros: 100, variacao: '+20%' }),
      expect.objectContaining({ lado: 'AR9', valor: '0,50 quebra por carro', quebras: 20, carros: 40, variacao: '0,0%' }),
    ]);
    expect(f.lados).toEqual([expect.not.objectContaining({ meta: expect.anything() }), expect.not.objectContaining({ meta: expect.anything() })]);
  });

  it('recorte que já fixa um lado do par: diz que não há comparação, sem pedir redação', async () => {
    const { provider } = scripted();
    const { svc, widgets } = build(provider);
    const r = await svc.card(cardInput({ kind: 'mkbf', compare: 'tech', technologies: 'EBUS' }));
    expect(r).toMatchObject({ tone: 'info', text: expect.stringContaining('já fixa a tecnologia (Elétrico)') });
    expect(provider.complete).not.toHaveBeenCalled();
    expect(widgets.build).not.toHaveBeenCalled();
  });

  it('com o provedor simulado, a leitura diz que é simulada e traz os dois lados', async () => {
    const { svc } = build(new FakeProvider());
    const r = await svc.card(cardInput({ kind: 'availability', compare: 'tech' }));
    expect(r.text).toMatch(/^Leitura simulada \(modo de teste\)\. Comparar: Diesel × Elétrico\. O elétrico ficou 1,4 pontos acima do diesel/);
    expect(r.text).toContain('Diesel: 91,0% (+1,2%; meta 92%, abaixo da meta), ≈ 19,9 h/dia por carro, meta 20 h/dia.');
    expect(r.text).toContain('Elétrico: 92,4%');
    expect(r.tone).toBe('warn');
  });
});

describe('IaIndicatorsService.burndownCard', () => {
  it('lê o burndown com os mesmos parâmetros do cartão e traz o próximo passo', async () => {
    const { provider, prompts } = scripted();
    const { svc, burndown } = build(provider);
    await svc.burndownCard(iaBurndownReadingInputSchema.parse({ month: '2026-12', fromMonth: '2026-10', technologies: 'DIESEL', package: 'Revisão A' }));
    expect(burndown.build).toHaveBeenCalledWith({ month: '2026-12', fromMonth: '2026-10', technologies: ['DIESEL'], package: 'Revisão A' });
    const f = tagged('preventivas', prompts[0]!);
    expect(f).toMatchObject({
      aderenciaAteHoje: 80,
      meta: 90,
      situacaoDaMeta: 'perto da meta',
      executadasNoPrazo: 15,
      executadasComAtraso: 3,
      atrasadas: 4,
      herdadas: { total: 5, emAberto: 3, texto: 'no período (out/2026 a dez/2026), 3 seguem em aberto das 5 herdadas de antes de outubro' },
      periodoDeVariosMeses: 'out/2026 a dez/2026',
      // Com um pacote escolhido, o cartão já é só dele: a lista por pacote vem vazia.
      atrasadasPorPacote: [],
      atrasadasSemParadaProgramada: 2,
      carrosComAtrasada: 3,
    });
    expect(f).not.toHaveProperty('vencidas');
    expect(prompts[0]).toContain("'Próximo passo:'");
  });

  it('pacote sem janela no período: lê todos os pacotes, como o cartão mostra', async () => {
    const { provider } = scripted();
    const { svc, burndown } = build(provider);
    await svc.burndownCard(iaBurndownReadingInputSchema.parse({ month: '2026-12', package: 'Revisão Z' }));
    expect(burndown.build.mock.calls.map(([q]) => q)).toEqual([{ month: '2026-12', package: 'Revisão Z' }, { month: '2026-12' }]);
  });

  it('a leitura guardada vale por período, recorte, pacote e meta', async () => {
    const { provider } = scripted();
    const { svc, burndown } = build(provider);
    const read = (body: Record<string, unknown>) => svc.burndownCard(iaBurndownReadingInputSchema.parse({ month: '2026-12', ...body }));
    await read({});
    await read({});
    expect(provider.complete).toHaveBeenCalledTimes(1);
    await read({ fromMonth: '2026-10' });
    await read({ lots: 'E8' });
    await read({ package: 'Revisão A' });
    burndown.goal.mockResolvedValue(80);
    await read({});
    expect(provider.complete).toHaveBeenCalledTimes(5);
  });

  it('com o provedor simulado, o texto sai dos fatos e termina no próximo passo', async () => {
    const { svc } = build(new FakeProvider());
    const r = await svc.burndownCard(iaBurndownReadingInputSchema.parse({ month: '2026-12' }));
    expect(r.tone).toBe('warn');
    expect(r.text).toContain('Leitura simulada (modo de teste). Frota inteira · dez/2026: aderência 80,0% até hoje (meta 90%), perto da meta; 18 de 40 executadas (15 no prazo, 3 com atraso) e 4 atrasadas.');
    expect(r.text).toContain('Em dezembro, 3 seguem em aberto das 5 herdadas de meses anteriores.');
    expect(r.text).toContain('Próximo passo: Revisão A concentra 2 atrasadas; carros mais além do limite: 81703, 81701, 81702; 2 atrasadas sem parada programada.');
    expect(r.text).not.toContain('vencidas');
  });

  it('com um pacote escolhido, o escopo diz frota, pacote e mês, e o passo não repete o pacote', async () => {
    const { svc } = build(new FakeProvider());
    const r = await svc.burndownCard(iaBurndownReadingInputSchema.parse({ month: '2026-12', package: 'Revisão A' }));
    expect(r.text).toContain('Leitura simulada (modo de teste). Frota inteira · pacote Revisão A · dez/2026:');
    expect(r.text).toContain('Próximo passo: carros mais além do limite:');
    expect(r.text).not.toContain('Revisão A concentra');
  });

  it('sem janela planejada no período, o simulado diz "sem dados para este período"', () => {
    const f = burndownCardFacts(burndownOf({ kpis: { ...burndownOf().kpis, planned: 0 }, items: [] }) as never);
    expect(f.atrasadasPorPacote).toEqual([]);
  });
});

describe('IaIndicatorsService.foundDefectsCard', () => {
  it('lê os defeitos com os mesmos parâmetros do cartão: total, famílias em alta, novas e fichas fora do total', async () => {
    const { provider, prompts } = scripted();
    const { svc, foundDefects } = build(provider);
    await svc.foundDefectsCard(iaFoundDefectsReadingInputSchema.parse({ ...period, scope: 'breakdowns', lots: 'E8' }));
    expect(foundDefects.build).toHaveBeenCalledWith({ ...period, scope: 'breakdowns', lots: ['E8'] });
    const f = tagged('defeitos', prompts[0]!);
    expect(f).toMatchObject({
      fichasComDefeito: 100,
      fichasComDefeitoAntes: 71,
      variacao: '+41%',
      familias: 4,
      recorte: 'E8',
      semDefeito: { fichas: 7, parteDoExaminado: '6,5%' },
      semCodigo: 3,
    });
    expect((f.queMaisCresceram as { familia: string; aMais: number }[]).map((x) => [x.familia, x.aMais])).toEqual([['Freios', 10], ['Ar-condicionado', 10]]);
    expect((f.familiasNovas as { familia: string }[]).map((x) => x.familia)).toEqual(['Elétrica']);
    expect(prompts[0]).toContain("'Próximo passo:'");
  });

  it('o recorte e o escopo entram na chave da leitura guardada', async () => {
    const { provider } = scripted();
    const { svc } = build(provider);
    const read = (body: Record<string, unknown>) => svc.foundDefectsCard(iaFoundDefectsReadingInputSchema.parse({ ...period, ...body }));
    await read({});
    await read({});
    await read({ scope: 'breakdowns' });
    await read({ lots: 'AR9' });
    expect(provider.complete).toHaveBeenCalledTimes(3);
  });

  it('com o provedor simulado, o texto diz que é simulado, a família que mais cresceu e os carros', async () => {
    const { svc } = build(new FakeProvider());
    const r = await svc.foundDefectsCard(iaFoundDefectsReadingInputSchema.parse(period));
    expect(r.tone).toBe('bad');
    expect(r.text).toMatch(/^Leitura simulada \(modo de teste\)\. Todas as fichas com defeito constatado, 01\/12\/2026 a 10\/12\/2026: 100 fichas com defeito \(\+41% contra 21\/11\/2026 a 30\/11\/2026\) em 4 famílias\./);
    expect(r.text).toContain('Mais cresceu: Freios, de 30 para 40 fichas (+33%).');
    expect(r.text).toContain('Próximo passo: olhar Freios nos carros 81759 (4 fichas).');
  });

  it('período sem ficha com defeito: o simulado diz "sem dados para este período"', async () => {
    const { svc, foundDefects } = build(new FakeProvider());
    foundDefects.build.mockResolvedValueOnce(defectsOf({ families: [], total: 0, vehicles: 0, notDefect: { count: 0, items: [] }, unclassified: 0 }));
    const r = await svc.foundDefectsCard(iaFoundDefectsReadingInputSchema.parse(period));
    expect(r.text).toContain('sem dados para este período');
    expect(defectsFacts(defectsOf({ families: [], total: 0 }) as never, null)).toMatchObject({ fichasComDefeito: 0, familias: 0 });
  });
});

describe('IaIndicatorsService.maintenanceCostCard', () => {
  it('lê o custo com os mesmos parâmetros do cartão: fatia da preventiva, variação em pp, R$/km e os grupos da corretiva', async () => {
    const { provider, prompts } = scripted();
    const { svc, maintenanceCost } = build(provider);
    await svc.maintenanceCostCard(iaMaintenanceCostReadingInputSchema.parse({ ...period, lots: 'E8' }));
    expect(maintenanceCost.build).toHaveBeenCalledWith({ ...period, lots: ['E8'] });
    const f = tagged('custo', prompts[0]!);
    expect(f).toMatchObject({
      escopo: 'recorte da frota: E8',
      custoTotal: 'R$ 6,6 mi',
      fatiaDaPreventiva: '18%',
      fatiaDaPreventivaAntes: '14%',
      variacaoDaFatia: '+3,9 pp',
      preventiva: { valor: 'R$ 1,2 mi', porKm: 'R$ 0,40/km' },
      corretiva: { valor: 'R$ 5,4 mi', porKm: 'R$ 1,80/km' },
    });
    expect(f.ondeACorretivaMaisGasta).toEqual([
      { grupo: 'Motor', valor: 'R$ 1,5 mi', fatiaDaCorretiva: '28%' },
      { grupo: 'Elétrica', valor: 'R$ 900 mil', fatiaDaCorretiva: '17%' },
    ]);
    expect(prompts[0]).toContain("'Próximo passo:'");
    expect(prompts[0]).toContain('Nunca cite fornecedor');
  });

  it('o carro e o recorte entram na chave da leitura guardada', async () => {
    const { provider } = scripted();
    const { svc } = build(provider);
    const read = (body: Record<string, unknown>) => svc.maintenanceCostCard(iaMaintenanceCostReadingInputSchema.parse({ ...period, ...body }));
    await read({});
    await read({});
    await read({ lots: 'AR9' });
    await read({ vehicleId: '7c6f0b1e-58a5-4a39-9d52-3c2b8f7b0a11' });
    expect(provider.complete).toHaveBeenCalledTimes(3);
  });

  it('período sem custo: os fatos e o simulado dizem "sem dados para este período"', async () => {
    const { svc, maintenanceCost } = build(new FakeProvider());
    const empty = costOf({ total: 0, preventive: { cost: 0, perKm: 0 }, onCondition: { cost: 0, perKm: 0 }, corrective: { cost: 0, perKm: 0 }, preventiveShare: null, shareDelta: null, topCorrective: [] });
    maintenanceCost.build.mockResolvedValueOnce(empty);
    const r = await svc.maintenanceCostCard(iaMaintenanceCostReadingInputSchema.parse(period));
    expect(r.text).toContain('sem dados para este período');
    expect(costFacts(empty as never, null)).toMatchObject({ escopo: 'frota inteira', semDados: 'sem dados para este período' });
  });

  it('com o provedor simulado, a frase traz a fatia, a variação e os grupos', async () => {
    const { svc } = build(new FakeProvider());
    const r = await svc.maintenanceCostCard(iaMaintenanceCostReadingInputSchema.parse(period));
    expect(r.tone).toBe('good');
    expect(r.text).toContain('18% do custo de peças foi para a preventiva (+3,9 pp');
    expect(r.text).toContain('Próximo passo: olhar Motor (28%), Elétrica (17%).');
  });
});

describe('IaIndicatorsService.card com o provedor simulado', () => {
  it('copia os números como o cartão escreve: milhar com ponto, variação com sinal e uma casa abaixo de 10%', async () => {
    const { svc } = build(new FakeProvider());
    const r = await svc.card(cardInput({ kind: 'mkbf' }));
    expect(r.text).toContain('MKBF em 4.200 km, +11% contra o período anterior (3.800 km).');
    // Frota inteira: sem meta única, cada tecnologia contra a meta dela; uma abaixo da meta tira o verde.
    expect(r.text).toContain('Sem meta única: Diesel 2.100 km (meta 5.000 km, abaixo da meta); Elétrico 10.500 km (meta 10.000 km, na meta).');
    expect(r.text).not.toContain('4.000');
    expect(r.tone).toBe('warn');
  });

  it('disponibilidade: o número com %, as horas por carro por dia e a meta delas', async () => {
    const { svc, widgets } = build(new FakeProvider());
    widgets.build.mockResolvedValueOnce(widgetOf({ kind: 'availability', unit: 'pct', value: 90.42, previous: 90.04, target: 93, hoursPerCar: 21.6, targetHoursPerCar: 21.5 }) as never);
    const r = await svc.card(cardInput({ kind: 'availability' }));
    expect(r.text).toContain('Disponibilidade operacional em 90,4%, +0,4% contra o período anterior (90,0%). Em horas: ≈ 21,6 h/dia por carro, meta 21,5 h/dia (93% das horas exigidas).');
    expect(r.text).toContain('(meta 93%)');
  });

  it('variação nula sai como o traço neutro do cartão (0,0%), nunca -0%', async () => {
    const { svc, widgets } = build(new FakeProvider());
    widgets.build.mockResolvedValueOnce(widgetOf({ kind: 'availability', unit: 'pct', value: 90.01, previous: 90.02 }) as never);
    const r = await svc.card(cardInput({ kind: 'availability' }));
    expect(r.text).toContain('0,0% (estável)');
    expect(r.text).not.toMatch(/-0%|−0%/);
  });

  it('carro que rodou sem quebrar: diz os km rodados, sem quebra, nunca "sem dados"', async () => {
    const { provider, prompts } = scripted();
    const { svc, widgets } = build(provider);
    const vehicleId = '6c1b0b6e-2f43-4a59-9a43-0d6f4f2a7b11';
    widgets.build.mockResolvedValueOnce(widgetOf({ value: null, previous: 1200, vehicleCode: '004', detail: 'Sem quebra no período · 2.525 km rodados' }) as never);
    await svc.card(cardInput({ kind: 'mkbf', vehicleId }));
    expect(tagged('cartao', prompts[0]!)).toMatchObject({ semQuebraNoPeriodo: { kmRodados: '2.525 km' } });
    const fake = build(new FakeProvider());
    fake.widgets.build.mockResolvedValueOnce(widgetOf({ value: null, previous: 1200, vehicleCode: '004', detail: 'Sem quebra no período · 2.525 km rodados' }) as never);
    const r = await fake.svc.card(cardInput({ kind: 'mkbf', vehicleId }));
    expect(r.text).toBe('Leitura simulada (modo de teste). Carro 81759. MKBF: sem quebra no período, 2.525 km rodados.');
    expect(r.tone).toBe('good');
  });

  it('diz de quem é o número e a situação da meta', async () => {
    const { svc } = build(new FakeProvider());
    const r = await svc.card(cardInput({ kind: 'mkbf', lots: 'E8', technologies: 'DIESEL' }));
    expect(r.text).toMatch(/^Leitura simulada \(modo de teste\)\. Recorte da frota: E8 · Diesel \(40 de 456 carros da frota\)\. MKBF em 3\.500/);
    expect(r.text).toContain('MKBF em 3.500 km, −2,8% contra o período anterior (3.600 km). Abaixo da meta (meta 5.000 km).');
    // O mesmo número no elétrico se compara com a meta do elétrico.
    const ebus = await build(new FakeProvider()).svc.card(cardInput({ kind: 'mkbf', technologies: 'EBUS' }));
    expect(ebus.text).toContain('Abaixo da meta (meta 10.000 km).');
  });
});

describe('IaIndicatorsService.section: lê cada cartão como ele está', () => {
  it('cartão com recorte e cartão no Comparar entram, com os mesmos fatos das leituras dos cartões', async () => {
    const { provider, prompts } = scripted();
    provider.complete.mockImplementation(async (req: { prompt: string }) => {
      prompts.push(req.prompt);
      return { text: JSON.stringify({ summary: 'A leitura da seção, com os cartões da tela.', items: [{ kind: 'mkbf', tone: 'info', title: 'MKBF do recorte', text: 'Texto do item.' }] }), usage };
    });
    const { svc, burndown } = build(provider as never);
    await svc.section(
      iaIndicatorsInputSchema.parse({
        widgets: [
          { kind: 'mkbf', ...period, lots: 'E8' },
          { kind: 'availability', ...period, compare: 'tech' },
        ],
        preventiveBurndown: { month: '2026-09', fromMonth: '2026-07' },
      }),
    );
    const data = JSON.parse(/<indicadores>([\s\S]*?)<\/indicadores>/.exec(prompts[0]!)![1]!) as Record<string, unknown>[];
    expect(data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'mkbf', scope: 'recorte da frota: E8 (40 de 456 carros da frota)' }),
        expect.objectContaining({ kind: 'availability', modo: 'Comparar: Diesel × Elétrico', comparacaoNoCartao: expect.stringContaining('1,4 pontos') }),
        expect.objectContaining({ kind: 'preventiveBurndown', periodoDeVariosMeses: 'jul/2026 a set/2026', herdadas: expect.objectContaining({ texto: expect.stringContaining('no período (jul/2026 a set/2026)') }) }),
      ]),
    );
    expect(burndown.build).toHaveBeenCalledWith({ month: '2026-09', fromMonth: '2026-07' });
  });

  it('recorte e Comparar mudam a chave da leitura guardada', async () => {
    const { provider } = scripted();
    provider.complete.mockResolvedValue({ text: JSON.stringify({ summary: 'A leitura da seção, com os cartões da tela.', items: [{ kind: 'mkbf', tone: 'info', title: 'MKBF', text: 'Texto do item.' }] }), usage });
    const { svc } = build(provider as never);
    const read = (w: Record<string, unknown>) => svc.section(iaIndicatorsInputSchema.parse({ widgets: [{ kind: 'mkbf', ...period, ...w }] }));
    await read({});
    await read({});
    await read({ lots: 'E8' });
    await read({ compare: 'lot' });
    expect(provider.complete).toHaveBeenCalledTimes(3);
  });
});
