/* eslint-disable @typescript-eslint/no-explicit-any */
import 'reflect-metadata';
import type { DashboardWidget } from '@app/shared';
import { IaService, chatToolNamesInPrompt } from './ia.service';
import { NOT_COVERED } from './ia-tools.service';
import { periodSizes, seriesFacts, toneWithTarget } from './ia-indicators.service';
import { IaReadingsService } from './ia-readings.service';

/**
 * O prompt do chat: a regra-raiz não pode mais transformar ponto cego em afirmação falsa. Em
 * 22/12/2026 a IA disse ao cliente "causa externa (chuva, paralisação, trânsito) o sistema não
 * registra" porque a regra mandava dizer "não há dado" quando a ferramenta não trazia. Estes testes
 * travam a regra nova: três situações, mapa do que o sistema guarda, lista curta do que não guarda.
 */
const prompt = () => new IaService({} as never, { definitions: [] } as never, null).chatSystemPromptText();
const sentences = (text: string) => text.split(/(?<=[.!?:])\s+|\n/).filter(Boolean);

describe('prompt do chat: a regra das três situações', () => {
  it('distingue "consultei e o dado é este", "consultei e não há registro neste período" e "não tenho consulta para isso"', () => {
    const text = prompt();
    expect(text).toContain('AS TRÊS SITUAÇÕES');
    // As três situações são classificação interna: a regra existe, mas não vira fórmula de abertura da resposta.
    expect(text).toMatch(/1\. A consulta trouxe o dado\./);
    expect(text).toMatch(/2\. A consulta não achou registro no período\./);
    expect(text).toMatch(/3\. Nenhuma consulta cobre o assunto\./);
    expect(text).toMatch(/não anuncie a classificação nem abra a resposta com uma fórmula/);
    expect(text).not.toContain('"Consultei e o dado é este."');
    // A redação da situação 2 é a da casa e a das ferramentas.
    expect(text).toMatch(/2\. A consulta não achou registro no período\. Diga "Sem dados para este período"/);
    // Janela recuada do cartão nunca responde pelo período pedido.
    expect(text).toMatch(/Período deslocado:.*"oCartaoMostra".*situação 2/);
    // A segunda situação diz até que dia há dado; a terceira aponta a tela e é limite da IA, não do sistema.
    expect(text).toMatch(/até que dia há dado daquela fonte/);
    expect(text).toMatch(/"não tenho consulta para isso aqui no chat" e aponte a tela/);
    expect(text).toMatch(/Faltar uma consulta é limite SEU, nunca prova de que o dado não existe/);
    // Antes de dizer que não tem consulta, confere a lista de ferramentas e o mapa.
    expect(text).toMatch(/Só depois de conferir o MAPA DO QUE O SISTEMA GUARDA e a lista de ferramentas/);
    expect(text).toMatch(/Antes de usar a situação 3, releia a lista de ferramentas/);
  });

  it('nenhuma frase manda dizer "não há dado" de forma genérica', () => {
    const text = prompt();
    expect(text).not.toMatch(/Se a ferramenta não trouxer o dado, diga que não há dado/i);
    expect(text).not.toMatch(/\b(diga|dizer|responda|informe)( só| apenas)? que não há dados?\b/i);
    expect(text).not.toMatch(/(?<!NUNCA )(?<!nunca )diga que o sistema não/);
    // "Sem dados" só aparece preso a um período e à cobertura, nunca como resposta solta.
    for (const s of sentences(text).filter((x) => /não há (dado|registro)/i.test(x))) expect(s).toMatch(/neste período|naquele|período|até que dia|cobertura|sem dado|planilha/i);
  });

  it('nenhuma frase afirma "o sistema não registra / não tem / não guarda": só as que proíbem e a lista declarada', () => {
    const text = prompt();
    const hits = sentences(text).filter((s) => /o sistema (de fato )?(não|NÃO) (registra|tem|guarda|mede|acompanha|coleta)\b|sistema "não registra"/i.test(s));
    expect(hits.length).toBeGreaterThan(0);
    for (const s of hits) {
      expect(s).toMatch(/NUNCA|nunca|não escreva|não fale|nem diga|O QUE O SISTEMA DE FATO NÃO GUARDA|O que o sistema de fato NÃO registra|greve, paralisação e obra o sistema não registra; chuva e trânsito ele registra/);
    }
    // A frase que o cliente viu não tem como sair daqui.
    expect(text).not.toMatch(/causa externa \([^)]*chuva[^)]*\) o sistema não registra/i);
  });

  it('número citado vem com período, recorte e cobertura; lista cortada é dita como parcial', () => {
    const text = prompt();
    expect(text).toMatch(/Número citado é sempre o que a ferramenta devolveu, junto do período usado, do recorte e da cobertura/);
    expect(text).toMatch(/Lista com "mostrando N de M"[^.]*é parcial: diga "mostrando N de M"/);
    expect(text).toMatch(/nunca conte os itens da lista/);
    expect(text).toMatch(/Valor null, "sem dado" ou "Sem dados para este período" nunca vira zero/);
    expect(text).toMatch(/Consulta que voltou com erro não é falta de dado/);
  });

  it('traz o mapa do que o sistema guarda, por área, com a ferramenta de cada coisa', () => {
    const text = prompt();
    const map = text.slice(text.indexOf('MAPA DO QUE O SISTEMA GUARDA (e a ferramenta'), text.indexOf('O QUE O SISTEMA GUARDA E VOCÊ AINDA NÃO CONSULTA AQUI'));
    for (const area of ['- Operação:', '- Garagem e oficina:', '- Um carro:', '- Preventiva e custo:', '- Consumo e abastecimento:', '- Pessoas e qualidade:', '- A rua:']) expect(map).toContain(area);
    // Os pontos cegos da auditoria têm ferramenta no mapa.
    for (const tool of ['mkbf_cartao', 'cobertura_dos_dados', 'frota_agora', 'socorros', 'falhas_reincidentes', 'carros_em_risco', 'plano_de_hoje', 'fichas_manutencao', 'preventivas_na_tolerancia', 'custo_pecas', 'abastecimentos_app', 'equipe_tecnica', 'checklist_diario', 'auditorias', 'laboratorio_pecas', 'contexto_da_rua']) {
      expect(map).toContain(tool);
    }
    // Toda ferramenta com "o que não cobre" registrado está no mapa do prompt.
    const cited = chatToolNamesInPrompt(text);
    for (const name of Object.keys(NOT_COVERED)) expect(cited).toContain(name);
  });

  it('separa o que existe sem consulta (aponta a tela) do que o sistema de fato não guarda', () => {
    const text = prompt();
    const noTool = text.slice(text.indexOf('O QUE O SISTEMA GUARDA E VOCÊ AINDA NÃO CONSULTA AQUI'), text.indexOf('O QUE O SISTEMA DE FATO NÃO GUARDA (pode dizer'));
    expect(noTool).toContain('tela Plantão');
    expect(noTool).toContain('Cadastros › Planos preventivos');
    expect(noTool).toContain('tela Quilometragem');
    expect(noTool).toContain('tela Garagem / Fila');
    expect(noTool).toContain('Cadastros › Materiais');
    expect(noTool).toContain('Cadastros › Frota');
    // Nomes que não existem no menu não podem voltar.
    for (const gone of ['tela Hodômetro', 'tela Fila da garagem', 'tela Laboratório de peças', 'tela Componentes', 'Histórico de fichas']) expect(text).not.toContain(gone);
    const notStored = text.slice(text.indexOf('O QUE O SISTEMA DE FATO NÃO GUARDA (pode dizer'), text.indexOf('A RUA: CHUVA, TRÂNSITO E CALENDÁRIO'));
    for (const item of ['Greve, paralisação, obra, bloqueio de via e manifestação', 'Pedido de compra ao fornecedor', 'Custo de mão de obra em reais', 'Preço do combustível']) expect(notStored).toContain(item);
    // Mão de obra: só o valor em reais não existe; horas e mecânicos existem e têm ferramenta.
    expect(notStored).toMatch(/As horas e os mecânicos de cada serviço o sistema guarda \(equipe_tecnica/);
    // Colisão e falta de frota: "não vem na carga", nunca "não ocorreu".
    expect(notStored).toMatch(/"o dado não vem na carga", nunca "não ocorreu"/);
    // Chuva e trânsito NÃO estão na lista do que não se guarda.
    expect(notStored).not.toMatch(/chuva|trânsito/i);
  });

  it('usa os nomes de hoje e o carro pelo prefixo do CCO', () => {
    const text = prompt();
    expect(text).toContain('Carro = prefixo do CCO');
    for (const name of ['Falhas reincidentes', 'Pneus', 'Próximo ao prazo, Dentro do prazo, Próximo do limite e Vencida', 'Pendente = ', 'Aguardando = ', 'Bacalhau = ', 'Fila da garagem', 'indisponíveis', 'meta de 93%']) {
      expect(text).toContain(name);
    }
    for (const stage of ['Triagem', 'Socorro', 'Fila da garagem', 'Oficina', 'Bacalhau', 'Inspeção', 'Limpeza', 'Liberação']) expect(text).toContain(stage);
    // Inspeção e limpeza correm em paralelo; a classe Padron 15M não é articulada; guincho e treinamento são apoio.
    expect(text).toContain('Inspeção e Limpeza, que correm em paralelo');
    expect(text).not.toContain('Padron 15 m (articulado)');
    expect(text).not.toMatch(/APOIO são veículos de serviço/);
    expect(text).toContain('Guincho e carro de treinamento são veículos de apoio');
    // Regras que a auditoria achou erradas não voltam.
    expect(text).not.toContain('Tempo parado por causa: horas das OS liberadas');
    expect(text).not.toMatch(/On-Condition|estourad|fora da rua/);
    expect(text).not.toMatch(/assuma o mês corrente até hoje/);
    expect(text).toContain('assuma o mês corrente até o último dia com dado');
    for (const gone of ['frota_resumo', 'consumo_frota', 'consumo_carro', 'aderencia_preventivas', 'custo_manutencao']) expect(text).not.toContain(gone);
  });

  it('a pergunta do botão "Perguntar mais" tem caminho: a ferramenta indicador', () => {
    const text = prompt();
    expect(text).toMatch(/"Sobre o indicador X \(período, escopo\)" vem do botão de um cartão do Dashboard: responda com indicador/);
    expect(text).toMatch(/Se o escopo vier como "um carro" sem o prefixo, pergunte qual carro/);
  });
});

describe('leituras dos cartões: garantias em código', () => {
  const widget = (over: Partial<DashboardWidget>): DashboardWidget =>
    ({ kind: 'breakdowns', unit: 'count', from: '2026-12-01', to: '2026-12-22', used: { from: '2026-12-01', to: '2026-12-19' }, fellBack: true, value: 348, previous: 420, previousRange: { from: '2026-11-12', to: '2026-11-30' }, detail: null, higherIsBetter: false, vehicleCode: null, series: null, ...over }) as DashboardWidget;

  it('número abaixo da meta nunca sai com tom verde', () => {
    expect(toneWithTarget('good', 'abaixo da meta')).toBe('warn');
    expect(toneWithTarget('good', 'na meta')).toBe('good');
    expect(toneWithTarget('bad', 'abaixo da meta')).toBe('bad');
    expect(toneWithTarget('good', undefined)).toBe('good');
    // "perto da meta" (cartão das preventivas) também está abaixo dela: não sai verde.
    expect(toneWithTarget('good', 'perto da meta')).toBe('warn');
    expect(toneWithTarget('good', 'na meta ou acima')).toBe('good');
    // Dois cartões do mesmo tipo na seção: basta um abaixo da meta.
    expect(toneWithTarget('good', ['na meta', 'abaixo da meta'])).toBe('warn');
    expect(toneWithTarget('good', ['na meta', undefined])).toBe('good');
  });

  it('períodos de tamanhos diferentes: a leitura recebe a média por dia, não compara total com total', () => {
    expect(periodSizes(widget({}))).toBeNull(); // 19 dias contra 19 dias
    const uneven = periodSizes(widget({ used: { from: '2026-12-01', to: '2026-12-10' } }));
    expect(uneven).toMatchObject({ diasNoPeriodo: 10, diasNoPeriodoAnterior: 19, mediaPorDia: { atual: 34.8, anterior: 22.1 } });
    expect(uneven?.regra).toContain('compare pela média por dia');
    // Indicador que é taxa não ganha média por dia: só o aviso dos dois períodos.
    expect(periodSizes(widget({ kind: 'availability', unit: 'pct', value: 93.5, previous: 92, used: { from: '2026-12-01', to: '2026-12-10' } }))).not.toHaveProperty('mediaPorDia');
  });

  it('a série do MKBF é a acumulada do gráfico, com o pico e o vale do período inteiro e a contagem de pontos', () => {
    const points = Array.from({ length: 90 }, (_, i) => ({ key: `d${String(i + 1).padStart(2, '0')}`, value: 5000, aux: { km: 80_000, failures: i === 0 ? 40 : 16 } }));
    const w = widget({ kind: 'mkbf', unit: 'km', value: 4944, higherIsBetter: true, series: { bucket: 'day', points } });
    const s = seriesFacts(w, points, false) as Record<string, any>;
    expect(s.oQueE).toContain('MKBF ACUMULADO');
    expect(s.pontos).toBe('mostrando os 62 mais recentes de 90');
    expect(s.points).toHaveLength(62);
    // O pior ponto do período está no primeiro dia (fora dos 62 mostrados) e mesmo assim vem apontado.
    expect(s.menorNoPeriodoInteiro).toEqual(['d01', 2000]);
    expect(s.points[s.points.length - 1][1]).toBe(Math.round((90 * 80_000) / (40 + 89 * 16)));
  });

  it('a série do tempo parado (gráfico acumulado) não leva ponto cru de um dia', () => {
    const s = seriesFacts(widget({ kind: 'downtime', unit: 'minutes', series: { bucket: 'day', points: [{ key: 'd1', value: 100 }] } }), [{ key: 'd1', value: 100 }], true) as Record<string, any>;
    expect(s).not.toHaveProperty('points');
    expect(s.nota).toContain('média acumulada');
  });
});

describe('frase do dia: fluxo da garagem, meta de 93% e OS aberta à mão', () => {
  it('manda a meta, a situação e a regra de que OS aberta não é carro parado', async () => {
    const dash = {
      fleet: { total: 456, available: 410, availabilityRate: 0.899, availabilityDelta: -1.2, byStatus: { IN_LINE: 400, AVAILABLE: 10, IN_MAINTENANCE: 46 } },
      queue: { waiting: 4, inService: 7, oldestWaitingHours: 30 },
      workOrders: { open: 18, overdue: 3, releasedToday: 5 },
      backs: { workOrders: { byStage: {}, mostOverdue: null } },
      materials: {},
      mkbf: { month: { mkbf: 4000 }, previousMonth: { mkbf: 3800 } },
      dataThrough: '2026-12-19',
      alerts: [],
    };
    const prompts: string[] = [];
    const provider = { kind: 'anthropic' as const, model: 'm', turn: jest.fn(), complete: jest.fn(async (req: { prompt: string }) => (prompts.push(req.prompt), { text: JSON.stringify({ summary: 'Quarenta e seis carros indisponíveis, com o gargalo na Oficina.' }), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } })) };
    const upsert = jest.fn(async ({ create }: { create: Record<string, unknown> }) => ({ kind: 'day', key: '2026-12-22', summary: create.summary, insights: [], model: 'm', usage: null, generatedAt: new Date() }));
    // 11 OS seguram carro; as outras 7 abertas são à mão ou ligadas.
    const prisma = { aiReading: { upsert }, workOrder: { count: jest.fn().mockResolvedValue(11) }, vehicle: { findUnique: jest.fn() } };
    const svc = new IaReadingsService(prisma as never, {} as never, { get: () => 3 } as never, provider as never, { build: jest.fn().mockResolvedValue(dash) } as never, { build: jest.fn().mockRejectedValue(new Error('fora')) } as never);
    await svc.generate('day', '2026-12-22');
    const data = JSON.parse(/<dados>(.*)<\/dados>/s.exec(prompts[0]!)![1]!) as Record<string, any>;
    expect(data.fleet).toMatchObject({ availabilityPct: 89.9, metaPct: 93, situacaoDaMeta: 'abaixo da meta' });
    expect(data.workOrders).toMatchObject({ open: 18, seguramCarro: 11, abertasAMaoOuLigadas: 7 });
    expect(prompts[0]).toContain('OS aberta NÃO é carro parado');
    expect(prompts[0]).toContain('abaixo da meta de 93%');
    expect(prompts[0]).toContain('Diga "indisponíveis"');
    expect(prompts[0]).toContain('Fila da garagem');
  });
});
