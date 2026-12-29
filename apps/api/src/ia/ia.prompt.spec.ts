/* eslint-disable @typescript-eslint/no-explicit-any */
import 'reflect-metadata';
import type { DashboardWidget } from '@app/shared';
import { IaService, chatToolNamesInPrompt } from './ia.service';
import { NOT_COVERED } from './ia-tools.service';
import { periodSizes, seriesFacts, toneWithTarget } from './ia-indicators.service';
import { IaReadingsService } from './ia-readings.service';
import { COVERAGE_RULE_SHORT, usesCoverageJargon } from './coverage-guard';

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
    // A segunda situação diz até que dia os dados vão, só com a data; a terceira aponta a tela e é limite da IA, não do sistema.
    expect(text).toMatch(/2\. A consulta não achou registro no período\. Diga "Sem dados para este período" e, em seguida, até que dia os dados vão, só com a data \(ex\.: "Sem dados para este período\. Dados atualizados até 20\/12\."\)/);
    expect(text).toMatch(/período sem registro não é zero e não quer dizer que nada aconteceu: nunca afirme o contrário, e também não explique isso à pessoa/);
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
    expect(text).toMatch(/Número citado é sempre o que a ferramenta devolveu, junto do período de fato usado e do recorte/);
    expect(text).toMatch(/cite o número com o período usado e feche com a frase da data; não explique o corte/);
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
    expect(noTool).toContain('tela Fila da garagem');
    expect(noTool).toContain('Cadastros › Materiais');
    expect(noTool).toContain('Cadastros › Frota');
    // Nomes que não existem no menu não podem voltar.
    for (const gone of ['tela Hodômetro', 'tela Garagem / Fila', 'tela Laboratório de peças', 'tela Componentes', 'Histórico de fichas']) expect(text).not.toContain(gone);
    const notStored = text.slice(text.indexOf('O QUE O SISTEMA DE FATO NÃO GUARDA (pode dizer'), text.indexOf('A RUA: CHUVA, TRÂNSITO E CALENDÁRIO'));
    for (const item of ['Greve, paralisação, obra, bloqueio de via e manifestação', 'Pedido de compra ao fornecedor', 'Custo de mão de obra em reais', 'Preço do combustível']) expect(notStored).toContain(item);
    // Mão de obra: só o valor em reais não existe; horas e mecânicos existem e têm ferramenta.
    expect(notStored).toMatch(/As horas e os mecânicos de cada serviço o sistema guarda \(equipe_tecnica/);
    // Colisão e falta de frota: o sistema não guarda, nunca "não ocorreu"; e sem contar como o dado entra.
    expect(notStored).toMatch(/"o sistema não guarda colisão, vandalismo, falta de frota nem carro lacrado", nunca "não ocorreu"/);
    expect(text).not.toMatch(/não vem na carga|não são carregados/);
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

describe('prompt do chat: até quando há dado, em uma frase só com a data', () => {
  const CLIENT_SAW = 'De 21/12 a 23/12 ainda é sem dado de km e de viagens, não zero; 44 fichas de quebra desses dias já chegaram e ficam fora da conta até a remessa de km.';
  const section = () => /ATÉ QUANDO HÁ DADO \(como dizer ao usuário\)\n([\s\S]*?)\n\n/.exec(prompt())![1]!;

  it('a forma padrão, a de duas datas e a do período sem dado', () => {
    const s = section();
    expect(s).toContain('"Dados atualizados até 20/12." (ou "Os números vão até 20/12.")');
    expect(s).toMatch(/UMA frase curta, uma única vez na resposta, no fim do texto ou junto do período citado/);
    expect(s).toContain('no máximo: "Km e viagens atualizados até 20/12; fichas de quebra até 23/12."');
    expect(s).toContain('"Sem dados para este período. Dados atualizados até 20/12."');
  });

  it('a honestidade continua, em silêncio: dia sem dado não vira zero e nada é afirmado sobre ele', () => {
    const s = section();
    expect(s).toMatch(/dia sem dado nunca vira zero e você nunca afirma que algo não aconteceu num dia que ainda não tem dado/);
    expect(s).toMatch(/Isso é regra do seu trabalho, não assunto da resposta/);
    expect(prompt()).toMatch(/Valor null, "sem dado" ou "Sem dados para este período" nunca vira zero/);
    expect(prompt()).toMatch(/Antes de afirmar que algo não aconteceu num dia recente, confira em cobertura_dos_dados/);
  });

  it('proíbe as expressões da mecânica e a contagem do que ficou de fora', () => {
    const banned = /PROIBIDO no texto ao usuário: ([^\n]*)/.exec(section())![1]!;
    for (const term of ['"não zero"', '"sem dado, não zero"', '"fora da conta"', '"remessa"', '"planilha"', '"fonte"', '"cobertura"', '"chegou"', '"chegaram"', '"ainda não chegou"']) expect(banned).toContain(term);
    expect(banned).toMatch(/contar quantas fichas ou registros ficaram de fora/);
    expect(banned).toMatch(/explicar por que o período foi cortado/);
    expect(banned).toMatch(/como o sistema recebe, carrega ou cruza os dados/);
  });

  it('a frase que o cliente reprovou está no prompt como exemplo de errado, com o certo ao lado', () => {
    const s = section();
    expect(s).toContain(`Errado (resposta real que o cliente reprovou): "${CLIENT_SAW}" O certo: "Dados atualizados até 20/12."`);
    expect(usesCoverageJargon(CLIENT_SAW)).toBe(true);
    // Todo exemplo de "Certo" e de "O certo" passa pela trava; todo "Errado" é pego por ela.
    const right = [...s.matchAll(/(?:- Certo|O certo): "([^"]+)"/g)].map((m) => m[1]!);
    const wrong = [...s.matchAll(/- Errado[^:]*: "([^"]+)"/g)].map((m) => m[1]!);
    expect(right.length).toBeGreaterThanOrEqual(4);
    expect(wrong.length).toBeGreaterThanOrEqual(2);
    for (const r of right) expect({ r, jargon: usesCoverageJargon(r) }).toEqual({ r, jargon: false });
    for (const w of wrong) expect({ w, jargon: usesCoverageJargon(w) }).toEqual({ w, jargon: true });
  });

  it('só detalha quando a pessoa pergunta, e as notas internas das consultas nunca são copiadas', () => {
    const s = section();
    expect(s).toMatch(/Só detalhe quando a pessoa perguntar diretamente/);
    expect(s).toMatch(/textos que começam com "Nota interna \(não repita ao usuário\)"[^\n]*nunca copie nem parafraseie/);
    expect(s).toMatch(/Quando o resultado trouxer "fraseParaOUsuario", a frase da data é essa/);
  });

  it('o silêncio vale só para a nota interna: os demais avisos das consultas continuam sendo ditos', () => {
    const s = section();
    // "avisos", "notas", "alertas" e "periodoUsado" são nomes genéricos de ressalva: não podem estar na lista do que se cala.
    const quiet = /campos de data de atualização \(([^)]*)\)/.exec(s)![1]!;
    expect(quiet).toBe('cobertura, encurtado, dadosAte, kmAte, fichasDeQuebraAte');
    expect(s).toMatch(/Os demais avisos e notas das consultas continuam valendo e devem ser ditos: número estimado, dia em andamento parcial, chuva provisória, projeção no lugar de medição, lista cortada/);
    expect(s).toMatch(/guincho e carro de apoio fora do MKBF, preventivas herdadas fora da aderência/);
    // Km à frente das fichas: a data e uma ressalva curta do número, que a trava deixa passar.
    const late = 'Km atualizados até 19/12; fichas de quebra até 10/12. O MKBF pode cair quando as quebras desses dias entrarem.';
    expect(s).toContain(`"${late}"`);
    expect(usesCoverageJargon(late)).toBe(false);
    expect(s).toMatch(/Não afirme melhora nem meta batida por esse número/);
  });

  it('o glossário guarda o corte do MKBF como conhecimento do modelo, não como fala', () => {
    const line = /- MKBF: km entre quebras \(km rodados ÷ quebras\)\.[^\n]*/.exec(prompt())![0];
    expect(line).toMatch(/Para você saber \(ao usuário, só a data\): a conta dos cartões termina no último dia que tem km e fichas de quebra/);
  });

  it('a meta do MKBF é por tecnologia, e a frota inteira não tem meta única', () => {
    const line = /- MKBF: km entre quebras \(km rodados ÷ quebras\)\.[^\n]*/.exec(prompt())![0];
    expect(line).toContain('A meta do MKBF é por tecnologia: 5.000 km no diesel e 10.000 km no elétrico.');
    expect(line).toContain('Não existe meta única para a frota inteira.');
    // O conjunto não tem meta: a resposta sai do resultado de cada tecnologia, que as ferramentas trazem.
    expect(line).toContain('diga o MKBF do diesel contra 5.000 km e o do elétrico contra 10.000 km, como vem em "mkbfPorTecnologia"');
    expect(line).toContain('nunca diga que a frota bateu ou não bateu a meta do MKBF como um número só');
    // A meta antiga, única, saiu do prompt.
    expect(prompt()).not.toMatch(/meta do cartão é/);
    expect(prompt()).not.toContain('4.000 km');
  });

  it('o prompt não manda mais narrar o que consultou nem citar a remessa de dados', () => {
    const text = prompt();
    expect(text).not.toMatch(/diga "a remessa de dados"/);
    expect(text).not.toMatch(/com o que consultou/);
    expect(text).not.toMatch(/diga o que consultou/i);
    expect(text).toMatch(/não descreva de onde nem como os dados entram no sistema/);
  });

  // Em 23/12/2026 o raio-x falhou, a IA repetiu a mesma consulta, remontou a resposta com outras doze
  // (248 s) e escreveu "A consulta do raio-x falhou, então...".
  it('consulta que falhou não se repete igual, e a resposta diz o que ficou de fora sem narrar a falha', () => {
    const text = prompt();
    expect(text).toMatch(/Qualquer outro erro, inclusive "Tempo esgotado": NUNCA repita a mesma consulta com os mesmos argumentos/);
    expect(text).toMatch(/não tente remontar o resultado à mão com uma série de outras consultas/);
    expect(text).toMatch(/diga em UMA frase simples o que ficou de fora, sem narrar a mecânica/);
    expect(text).toMatch(/No texto ao usuário não entram "a consulta falhou", "erro", "tempo esgotado"/);
    expect(text).not.toMatch(/diga que a consulta falhou/);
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
    // Até quando há dado: só a data, na forma padrão; nada de remessa.
    expect(prompts[0]).toContain('se "dataThrough" for antes de hoje, diga só a data, assim: "Dados atualizados até 20/12."');
    expect(prompts[0]).not.toMatch(/remessa/);
    const system = String((provider.complete.mock.calls[0]![0] as { system?: string }).system);
    expect(system).toContain(COVERAGE_RULE_SHORT);
    expect(system).not.toMatch(/diga "a remessa de dados"|"as planilhas"/);
  });
});

describe('prompt do chat: o bloco simulacao do simulador "e se"', () => {
  it('ensina a copiar o bloco que o sistema monta e a ordem da resposta', () => {
    const text = prompt();
    expect(text).toMatch(/No máximo 3 blocos visuais \(numeros, barras, serie, simulacao, tabela, grafico\)/);
    expect(text).toMatch(/```simulacao: só na resposta de simular_e_se, e sempre nela\. Copie o campo blocoSimulacao como veio/);
    expect(text).toMatch(/o bloco simulacao, a frase de comparacaoDepoisDaSaida quando vier \(com a hora em negrito\), o passo e as perguntas/);
    expect(text).not.toMatch(/…/);
  });
});

/**
 * Os dois blocos da Mesa de análise. O formato é o contrato com a tela (o quadro lê exatamente
 * isto): os exemplos do prompt são conferidos linha a linha, com um leitor que segue o contrato.
 */
describe('prompt do chat: os blocos tabela e grafico da Mesa de análise', () => {
  const blockIn = (text: string, name: string) => {
    const m = new RegExp('\\n```' + name + '\\n([\\s\\S]*?)\\n```\\n').exec(text);
    return m ? (m[1] as string).split('\n') : null;
  };
  const TONES = ['bom', 'ruim', 'atraso', 'espera', 'peca', 'execucao'];

  it('o exemplo da tabela está no formato exato do contrato', () => {
    const lines = blockIn(prompt(), 'tabela');
    expect(lines).toEqual([
      'titulo: Carros que derrubaram o MKBF',
      'colunas: Carro:carro | Quebras:num | MKBF do carro:num | Falha mais repetida | Preventiva:selo',
      '81759 ~ Millennium V · Diesel | 9 | 491 km ~ meta 5.000 km | Sistema de arrefecimento | Vencida ~ atraso',
      '81318 ~ eMillennium · Elétrico | 6 | 913 km ~ meta 10.000 km | Carregador de bordo | Na tolerância ~ espera',
      'nota: Mostrando 15 de 42.',
    ]);
    const cols = (lines as string[])[1]!.replace('colunas: ', '').split(' | ');
    expect(cols.length).toBeGreaterThanOrEqual(2);
    expect(cols.length).toBeLessThanOrEqual(8);
    // Toda coluna é "Nome" ou "Nome:tipo", com tipo do contrato.
    for (const c of cols) expect(c).toMatch(/^[^:|]+(?::(?:num|carro|selo))?$/);
    const rows = (lines as string[]).slice(2, -1);
    for (const r of rows) {
      const cells = r.split(' | ');
      // Uma célula por coluna, o carro pelo prefixo do CCO e o selo com tom do contrato.
      expect(cells).toHaveLength(cols.length);
      expect(cells[0]!.split(' ~ ')[0]).toMatch(/^8[01]\d{3}$/);
      const [seal, tone] = cells[4]!.split(' ~ ');
      expect(seal!.length).toBeLessThanOrEqual(15);
      expect(TONES).toContain(tone);
    }
    // As metas do exemplo são as do MKBF por tecnologia.
    expect(rows[0]).toContain('Diesel | 9 | 491 km ~ meta 5.000 km');
    expect(rows[1]).toContain('Elétrico | 6 | 913 km ~ meta 10.000 km');
  });

  it('o exemplo do gráfico está no formato exato do contrato', () => {
    const lines = blockIn(prompt(), 'grafico');
    expect(lines).toEqual(['titulo: Disponibilidade e meta', 'tipo: linha', 'unidade: %', 'meta: 93', 'serie: Frota', '01/12 | 93,4', '02/12 | 92,9']);
  });

  it('diz quando usar cada bloco e mantém os pequenos para o que é pequeno', () => {
    const text = prompt();
    expect(text).toMatch(/```tabela: lista de carros, itens, peças, OS ou linhas com 4 ou mais linhas e 2 ou mais atributos por linha\. Essa lista vai SEMPRE em tabela, nunca em tópicos com "-" nem em tabela de markdown\./);
    expect(text).toMatch(/Com menos de 4 linhas ou um atributo só, fique com texto, numeros ou barras\./);
    expect(text).toMatch(/```grafico: um valor ao longo de dias, semanas ou meses com 6 pontos ou mais/);
    expect(text).toMatch(/```serie: tendência curta no tempo \(por dia, semana ou mês\), com menos de 6 pontos; com 6 pontos ou mais, use grafico\./);
    expect(text).toMatch(/Resposta com tabela ou grafico: o texto antes do bloco continua curto \(até 2 frases\) e traz a conclusão/);
  });

  it('o título é obrigatório e curto nos dois blocos', () => {
    const text = prompt();
    expect(text).toMatch(/"titulo: \.\.\." obrigatório, curto \(até 32 letras\), sem ponto final: é o nome da aba quando a tabela abre no quadro\./);
    expect(text).toMatch(/"titulo: \.\.\." obrigatório, curto \(até 32 letras\): é o nome da aba\./);
  });

  it('ensina os tipos de coluna carro, num e selo, a linha de apoio e a célula vazia', () => {
    const text = prompt();
    expect(text).toMatch(/"colunas: \.\.\." obrigatória, de 2 a 8 colunas separadas por " \| ", cada uma "Nome" ou "Nome:tipo"\./);
    expect(text).toMatch(/Tipo "num": número \(quantidade, km, horas, R\$, %\), no padrão brasileiro, com a unidade na própria célula\./);
    expect(text).toMatch(/Tipo "carro": o prefixo do CCO como a ferramenta devolveu \(81759\) e só ele na linha principal, nunca a placa/);
    expect(text).toMatch(/Tipo "selo": a situação do item, escrita "Texto ~ tom"\./);
    expect(text).toMatch(/" ~ " separa a linha principal de uma linha de apoio menor/);
    expect(text).toMatch(/Toda linha tem o mesmo número de células que "colunas"/);
    expect(text).toMatch(/Célula sem valor é "—"\./);
  });

  it('os tons do selo são as cores de estado do sistema, com ruim só para o crítico', () => {
    const text = prompt();
    expect(text).toMatch(/Tom do selo, pelas cores de estado do sistema: atraso \(atrasada, vencida, prazo vencido\), espera \(aguardando, na fila, pendente, na tolerância\), peca \(aguardando peça, Bacalhau, estoque\), execucao \(em serviço, em andamento\), bom \(concluída, liberada, em dia, na meta\), ruim \(só o que é crítico: segurança, carro crítico\)\. Sem tom vale espera\. Texto do selo com até 15 letras\./);
  });

  it('a tabela cabe na resposta: até 60 linhas, com "Mostrando N de M" na nota', () => {
    const text = prompt();
    expect(text).toMatch(/Até 60 linhas por tabela\. Havendo mais, entram as 60 mais relevantes para a pergunta e a nota diz "Mostrando 60 de M\."/);
    expect(text).toMatch(/"rótulo \| valor", de 6 a 120 pontos\. O valor é só o número, no padrão brasileiro, sem unidade\. Dia sem dado fica sem ponto, nunca zero\./);
  });

  it('o gráfico tem uma série só e nunca meta única para o MKBF da frota inteira', () => {
    const text = prompt();
    expect(text).toMatch(/"tipo: linha" ou "tipo: barras"; sem essa linha vale linha\./);
    expect(text).toMatch(/"meta: número" opcional, só com a meta que a ferramenta devolveu para aquele recorte\. MKBF da frota inteira, ou de recorte com diesel e elétrico juntos, não tem meta: fica sem essa linha\./);
    expect(text).toMatch(/Uma série só por gráfico: para comparar duas \(diesel e elétrico, E8 e AR9\), um bloco grafico para cada\./);
    // A regra das metas por tecnologia segue no glossário.
    expect(text).toContain('Não existe meta única para a frota inteira.');
  });

  it('os blocos novos não trazem palavra proibida', () => {
    const text = prompt();
    const added = text.slice(text.indexOf('- ```serie:'), text.indexOf('- ```simulacao:'));
    expect(added).toContain('```tabela');
    expect(added).toContain('```grafico');
    expect(added).not.toMatch(/estourad|fora da rua|\bJB\b|\bERP\b|\bplaca [A-Z]{3}/);
  });
});
