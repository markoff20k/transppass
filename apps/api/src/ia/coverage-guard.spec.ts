import { asksAboutCoverage, coverageJargon, coverageJargonCorrection, coverageJargonIn, COVERAGE_RULE_SHORT, jargonInToolResult, usesCoverageJargon } from './coverage-guard';
import { AFTER_LAST_DAY_NOTE, internalNote, noDataAfter, updatedThrough, updatedThroughBoth } from './tools/common';

/**
 * A forma de dizer até quando há dado. Em 23/12/2026 o cliente reprovou uma resposta certa no
 * conteúdo e errada na forma: ela narrava como o sistema recebe e cruza os dados. Daqui em diante a
 * ia.Transppass diz só a data, em uma frase; a honestidade (dia sem dado não é zero) continua, em
 * silêncio. Estes testes travam a detecção das expressões e o que nunca pode ser pego por engano.
 */
const CLIENT_SAW = 'De 21/12 a 23/12 ainda é sem dado de km e de viagens, não zero; 44 fichas de quebra desses dias já chegaram e ficam fora da conta até a remessa de km.';

describe('coverage-guard: a IA diz só a data, sem a mecânica dos dados', () => {
  it('pega a frase que o cliente reprovou, com as expressões que ela usa', () => {
    const hit = coverageJargon(`MKBF de dezembro: 3.888 km. ${CLIENT_SAW}`);
    expect(hit?.clause).toBe(CLIENT_SAW);
    expect(hit?.terms).toEqual(expect.arrayContaining(['não zero', 'fora da conta', 'remessa', 'chegou / ainda não chegou']));
  });

  it.each([
    'A remessa de km ainda não entrou.',
    'Esses dias são sem dado, não zero.',
    'Dia sem dado não é zero.',
    'As 44 fichas ficam fora da conta.',
    'As fichas desses dias ficam de fora por enquanto.',
    'O km de 21/12 ainda não chegou.',
    'As fichas de quebra já chegaram, mas o km não.',
    'Ainda não chegaram os dados de viagens.',
    'A planilha de viagens vai até 09/12.',
    'A planilha de km só tem dado até 17/12.',
    'As planilhas vieram pela metade.',
    'Cada fonte para num dia diferente.',
    'A fonte de dados de viagens parou antes.',
    'A cobertura dos dados vai até 20/12.',
    // O que as consultas entregavam em 23/12 e passava pela trava.
    'O km chegou até 19/12 e as fichas de quebra chegaram até 09/12.',
    'As fichas de quebra estão carregadas só até 10/12/2026: os 13 dias seguintes entram nas janelas sem ficha nenhuma.',
    'O período foi encurtado: há peça aplicada só até 09/12/2026.',
    'O período pedido vai além do último dia com socorro carregado.',
    'As peças de 18/12 a 21/12 entram no valor e ficam fora do custo por km.',
    'O zero desta janela é falta de registro, não um dia sem quebra.',
    'Sobre colisão, o dado não vem na carga.',
    'As planilhas cobrem o mês até 19/12; os dias seguintes ficam em branco até a próxima remessa.',
    'O rendimento tira os dias de lacuna da planilha.',
    'As 27 fichas de 21/12 a 23/12 ficam fora do MKBF.',
  ])('pega: %s', (text) => {
    expect(usesCoverageJargon(text)).toBe(true);
  });

  it.each([
    // A forma certa.
    'Dados atualizados até 20/12.',
    'Os números vão até 20/12.',
    'Km e viagens atualizados até 20/12; fichas de quebra até 23/12.',
    'Sem dados para este período. Dados atualizados até 20/12.',
    'MKBF de dezembro: **3.888 km**, de 01/12 a 20/12. Dados atualizados até 20/12.',
    'Chuva medida até 13/12.',
    // "Chegar" e "fora" do dia a dia da garagem não são mecânica de dado.
    'O carro 81759 chegou à garagem às 14h10.',
    'A peça ainda não chegou: o carro segue em Bacalhau.',
    'As preventivas herdadas ficam fora da aderência do mês.',
    'O estoque zerou: 3 materiais com saldo zero.',
    // Nomes do sistema com a palavra planilha.
    'Pela planilha da Garagem, 12 fichas estão em Serviço.',
    'Viagens perdidas da planilha de viagens: 1.535 em dezembro.',
    'No dia 08/12 a fonte do consumo foi o Aplicativo; no dia 09/12, a Planilha.',
    // Cobertura de estoque é outra coisa.
    'Risco de faltar: 4 materiais com cobertura abaixo de 7 dias.',
    // Regra de negócio e rotina da garagem: nada a ver com a atualização dos dados.
    'Guincho e carro de treinamento ficam fora do MKBF.',
    'As 12 herdadas de novembro ficam fora da conta.',
    'Veículos de apoio ficam fora do cálculo.',
    'há 2 registros de pedido de material e a peça ainda não chegou.',
    'A peça já chegou ao almoxarifado, e o consumo dela é de 3 por mês.',
    'isso é zero de verdade, não é zero por falta de registro',
    // Km à frente das fichas: a única ressalva que acompanha a data.
    'Km atualizados até 19/12; fichas de quebra até 10/12. O MKBF pode cair quando as quebras desses dias entrarem.',
    'Tempo parado atualizado até 11/12.',
  ])('deixa passar: %s', (text) => {
    expect(usesCoverageJargon(text)).toBe(false);
  });

  it('os blocos de dado ficam de fora, mas o texto depois deles e o bloco passo contam', () => {
    expect(usesCoverageJargon('Dados atualizados até 20/12.\n\n```perguntas\nA remessa de hoje já entrou?\n```')).toBe(false);
    expect(usesCoverageJargon('MKBF de dezembro.\n\n```numeros\nMKBF | 3.888 km\n```\n\nDados atualizados até 20/12.')).toBe(false);
    // A frase reprovada escrita DEPOIS de um bloco (o prompt manda pôr a data no fim).
    expect(coverageJargon(`MKBF de dezembro.\n\n\`\`\`numeros\nMKBF | 3.888 km\n\`\`\`\n\n${CLIENT_SAW}`)?.clause).toBe(CLIENT_SAW);
    // Entre dois blocos também.
    expect(usesCoverageJargon('Resumo.\n\n```numeros\nMKBF | 3.888 km\n```\n\nA remessa de km ainda não entrou.\n\n```perguntas\nE novembro?\n```')).toBe(true);
    // O bloco passo é frase para o usuário: o painel mostra como texto.
    expect(usesCoverageJargon('MKBF de dezembro: 3.888 km.\n\n```passo\nAguardar a remessa de km de 21/12 a 23/12; 27 fichas ficam fora da conta.\n```')).toBe(true);
    expect(usesCoverageJargon('MKBF de dezembro: 3.888 km.\n\n```passo\nPriorizar o carro 81759 na fila.\n```')).toBe(false);
  });

  it('quem pergunta de até quando há dado recebe a explicação: a trava não vale', () => {
    for (const q of ['Por que só até dia 20?', 'Até quando tem dado de viagens?', 'os dados estão atualizados?', 'por que essas fichas não entram no MKBF?', 'a remessa de hoje entrou?']) {
      expect(asksAboutCoverage(q)).toBe(true);
      expect(coverageJargonIn(q, CLIENT_SAW)).toBeNull();
    }
    for (const q of [
      'Como está o MKBF de dezembro?',
      'quantas quebras no mês?',
      'quais carros estão em Bacalhau?',
      // Palavras soltas não dispensam a trava: só a pergunta sobre o dado.
      'como está o MKBF atualizado de dezembro?',
      'Qual o MKBF atualizado de dezembro?',
      'qual a cobertura de estoque do filtro de ar?',
      'me mostra a planilha da garagem',
      'Me passa a planilha de viagens perdidas de dezembro',
      'por que o carro 81759 não aparece na garagem?',
    ]) {
      expect(asksAboutCoverage(q)).toBe(false);
      expect(coverageJargonIn(q, CLIENT_SAW)).not.toBeNull();
    }
  });

  it('o pedido de correção cita o trecho, dá a frase certa e mantém a honestidade', () => {
    const text = coverageJargonCorrection(coverageJargon(CLIENT_SAW)!);
    expect(text).toContain('De 21/12 a 23/12 ainda é sem dado');
    expect(text).toContain('"Dados atualizados até DD/MM."');
    expect(text).toContain('"Sem dados para este período. Dados atualizados até DD/MM."');
    expect(text).toMatch(/dia sem dado não vira zero e você não afirma que nada aconteceu nele/);
    // A reescrita troca só a explicação da atualização: regra de negócio e ressalvas do número ficam.
    expect(text).toMatch(/trocando só essa explicação sobre a atualização dos dados/);
    expect(text).toMatch(/Mantenha tudo o que não é sobre a atualização dos dados: as regras de negócio/);
  });

  it('a regra curta dos cartões e da frase do dia traz a forma certa e o exemplo reprovado como errado', () => {
    expect(COVERAGE_RULE_SHORT).toContain('"Dados atualizados até 20/12."');
    expect(COVERAGE_RULE_SHORT).toContain(`Errado: "${CLIENT_SAW}"`);
    expect(COVERAGE_RULE_SHORT).toMatch(/sem tratar dia sem dado como zero/);
  });
});

describe('frases das consultas: uma frase curta, só com a data', () => {
  it('a frase padrão, a de duas datas e a do período sem dado', () => {
    expect(updatedThrough('2026-12-20')).toBe('Dados atualizados até 20/12.');
    expect(updatedThrough('20/12/2026')).toBe('Dados atualizados até 20/12.');
    expect(updatedThroughBoth('Km e viagens', '2026-12-20', 'fichas de quebra', '2026-12-23')).toBe('Km e viagens atualizados até 20/12; fichas de quebra até 23/12.');
    expect(noDataAfter('2026-12-20')).toBe('Sem dados para este período. Dados atualizados até 20/12.');
    for (const s of [updatedThrough('2026-12-20'), updatedThroughBoth('Km', '2026-12-20', 'fichas de quebra', '2026-12-23'), noDataAfter('2026-12-20')]) expect(usesCoverageJargon(s)).toBe(false);
  });

  it('o aviso que impede erro do modelo sai marcado como nota interna, e a conferência das consultas o ignora', () => {
    expect(AFTER_LAST_DAY_NOTE).toMatch(/^Nota interna \(não repita ao usuário\): /);
    expect(internalNote('x')).toBe('Nota interna (não repita ao usuário): x');
    expect(jargonInToolResult({ semDados: noDataAfter('2026-12-20'), notaInterna: AFTER_LAST_DAY_NOTE, lista: [{ nota: internalNote('as fichas ficam fora da conta até a remessa de km: não é zero.') }] })).toBeNull();
    // Texto misto: vale o que vem antes da marca.
    expect(jargonInToolResult({ contaAte: `17/12/2026. ${internalNote('os dias seguintes não são zero quebra.')}` })).toBeNull();
    expect(jargonInToolResult({ a: [{ aviso: 'A remessa de km ainda não chegou.' }] })?.terms).toContain('remessa');
  });
});
