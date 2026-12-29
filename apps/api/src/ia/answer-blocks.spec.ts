import { CUT_NOTICE, closeCutAnswer, dataBlockCount, isDataBlock, withoutDataRows } from './answer-blocks';
import { coverageJargon, usesCoverageJargon } from './coverage-guard';
import { deniedSystemData, deniesSystemData, stripSystemDenial, SYSTEM_DENIAL_FACT } from './denial-guard';
import { STREET_FACT, deniesStreetData, stripStreetDenial } from './street-guard';

/**
 * Os blocos tabela e grafico da Mesa de análise diante das travas da resposta. As linhas da tabela e
 * os pontos do gráfico são dado: nenhuma trava lê célula como frase da IA, nenhuma correção mexe no
 * bloco, e a resposta que para no teto de tamanho fecha o bloco na última linha inteira.
 */

const TABLE = [
  '```tabela',
  'titulo: Carros que derrubaram o MKBF',
  'colunas: Carro:carro | Quebras:num | MKBF do carro:num | Falha mais repetida | Preventiva:selo',
  '81759 ~ Millennium V · Diesel | 9 | 491 km ~ meta 5.000 km | Sistema de arrefecimento | Vencida ~ atraso',
  '80412 ~ Torino · Diesel | 8 | 623 km ~ meta 5.000 km | Compressor de ar | Vencida ~ atraso',
  '81318 ~ eMillennium · Elétrico | 6 | 913 km ~ meta 10.000 km | Carregador de bordo | Na tolerância ~ espera',
  'nota: Lista dos 15 carros com mais quebras em dezembro.',
  '```',
].join('\n');

const CHART = ['```grafico', 'titulo: Disponibilidade e meta', 'tipo: linha', 'unidade: %', 'meta: 93', 'serie: Frota', '01/12 | 93,4', '02/12 | 92,9', '03/12 | 91,8', '04/12 | 93,1', '05/12 | 94,0', '06/12 | 93,6', '```'].join('\n');

const QUESTIONS = '```perguntas\nQuais carros estão com a preventiva vencida?\nComo ficou o MKBF do diesel?\n```';
const answer = (prose: string, ...blocks: string[]) => [prose, ...blocks, QUESTIONS].join('\n\n');

/** Uma tabela do tamanho que a Mesa de análise pede: 60 linhas, 5 colunas. */
const bigTable = (rows: number) =>
  ['```tabela', 'titulo: Preventivas vencidas', 'colunas: Carro:carro | Pacote | Km além do limite:num | Situação:selo | Parada', ...Array.from({ length: rows }, (_, i) => `81${String(100 + i)} ~ Millennium V · Diesel | Revisão 20.000 km | ${(1200 + i * 37).toLocaleString('pt-BR')} km | Vencida ~ atraso | —`), '```'].join('\n');

describe('blocos de dado: o que é frase e o que é registro', () => {
  it('reconhece tabela e grafico pelo nome, com ou sem acento e maiúscula', () => {
    expect(isDataBlock('tabela')).toBe(true);
    expect(isDataBlock(' Gráfico ')).toBe(true);
    expect(isDataBlock('numeros')).toBe(false);
    expect(isDataBlock('passo')).toBe(false);
  });

  it('withoutDataRows deixa o texto, o título e a nota, e tira colunas, linhas e pontos', () => {
    const out = withoutDataRows(answer('Quinze carros concentram as quebras de dezembro.', TABLE, CHART));
    expect(out).toContain('Quinze carros concentram as quebras de dezembro.');
    expect(out).toContain('Carros que derrubaram o MKBF');
    expect(out).toContain('Lista dos 15 carros com mais quebras em dezembro.');
    expect(out).toContain('Disponibilidade e meta');
    expect(out).not.toContain('81759');
    expect(out).not.toContain('colunas:');
    expect(out).not.toContain('93,4');
    // Os outros blocos seguem como vieram.
    expect(out).toContain(QUESTIONS);
  });

  it('texto sem bloco de dado volta igual', () => {
    const plain = 'MKBF de dezembro: **3.888 km**.\n\n```numeros\nMKBF | 3.888 km\n```';
    expect(withoutDataRows(plain)).toBe(plain);
    expect(withoutDataRows('Sem bloco nenhum.')).toBe('Sem bloco nenhum.');
  });

  it('conta só os blocos tabela e grafico fechados', () => {
    expect(dataBlockCount(answer('Resumo.', TABLE, CHART))).toBe(2);
    expect(dataBlockCount(answer('Resumo.', TABLE))).toBe(1);
    expect(dataBlockCount('Resumo.\n\n```numeros\nMKBF | 3.888 km\n```')).toBe(0);
    expect(dataBlockCount('Resumo.\n\n```tabela\ntitulo: Aberta\ncolunas: A | B\n1 | 2')).toBe(0);
  });
});

describe('trava da cobertura com tabela e grafico', () => {
  it('célula de tabela e ponto de gráfico não são frase: "fora da conta" e "remessa" numa célula passam', () => {
    const table = ['```tabela', 'titulo: Fichas por dia', 'colunas: Dia | Fichas:num | Observação', '21/12 | 12 | Remessa de peças recebida', '22/12 | 9 | Fichas ainda fora da conta do dia', '23/12 | 7 | —', '24/12 | 4 | —', '```'].join('\n');
    expect(usesCoverageJargon(answer('Dezembro teve 32 fichas de quebra. Dados atualizados até 24/12.', table))).toBe(false);
    expect(usesCoverageJargon(answer('A disponibilidade ficou em 93,1%.', CHART))).toBe(false);
  });

  it('a resposta do contrato passa inteira', () => {
    expect(usesCoverageJargon(answer('Quinze carros concentram as quebras de dezembro. Dados atualizados até 20/12.', TABLE, CHART))).toBe(false);
  });

  it('o título e a nota são lidos: mecânica dos dados na nota não passa', () => {
    const noted = TABLE.replace('nota: Lista dos 15 carros com mais quebras em dezembro.', 'nota: A remessa de km ainda não entrou.');
    expect(coverageJargon(answer('Resumo.', noted))?.clause).toBe('A remessa de km ainda não entrou.');
    const charted = CHART.replace('```grafico\n', '```grafico\nnota: As fichas de quebra ainda não chegaram para parte do período.\n');
    expect(usesCoverageJargon(answer('Resumo.', charted))).toBe(true);
  });

  it('a frase fora do bloco continua valendo, antes ou depois da tabela', () => {
    expect(usesCoverageJargon(answer('44 fichas de quebra desses dias já chegaram e ficam fora da conta até a remessa de km.', TABLE))).toBe(true);
    expect(usesCoverageJargon(`${answer('Resumo.', TABLE)}\n\nA remessa de km ainda não entrou.`)).toBe(true);
  });
});

describe('trava geral ("o sistema não registra X") com tabela e grafico', () => {
  it('célula que parece negação não dispara a trava', () => {
    const table = ['```tabela', 'titulo: Viagens por carro', 'colunas: Carro:carro | Observação', '81759 | O sistema não registra viagens por carro', '81760 | —', '81761 | —', '81762 | —', '```'].join('\n');
    expect(deniesSystemData(answer('O carro 81759 rodou em 3 linhas em novembro.', table))).toBe(false);
  });

  it('a negação no texto é achada e, no último recurso, sai sem tocar na tabela nem no gráfico', () => {
    const text = answer('O carro 81759 rodou em 3 linhas em novembro. O sistema não registra viagens por carro.', TABLE, CHART);
    expect(deniedSystemData(text)).toBe('O sistema não registra viagens por carro.');
    const fixed = stripSystemDenial(text);
    expect(fixed).not.toMatch(/não registra viagens/);
    expect(fixed).toContain(SYSTEM_DENIAL_FACT);
    expect(fixed).toContain(TABLE);
    expect(fixed).toContain(CHART);
    expect(fixed.endsWith(QUESTIONS)).toBe(true);
    expect(fixed.indexOf(SYSTEM_DENIAL_FACT)).toBeLessThan(fixed.indexOf('```tabela'));
  });
});

describe('trava da rua com tabela e grafico', () => {
  it('linha de tabela com "sem medição de chuva" é dado, não negação do registro', () => {
    const table = ['```tabela', 'titulo: Chuva por linha', 'colunas: Linha | Chuva no pico | Observação', '8012-10 | 6,5 mm | —', '8022-10 | — | sem medição de chuva', '8023-10 | — | sem dado de trânsito', '8050-10 | 2,1 mm | —', '```'].join('\n');
    expect(deniesStreetData(answer('Choveu forte no pico em duas linhas.', table))).toBe(false);
  });

  it('a resposta do contrato não é negação', () => {
    expect(deniesStreetData(answer('Quinze carros concentram as quebras de dezembro.', TABLE, CHART))).toBe(false);
  });

  it('negação no título ou na nota continua valendo', () => {
    const noted = TABLE.replace('nota: Lista dos 15 carros com mais quebras em dezembro.', 'nota: O sistema não registra chuva nem trânsito.');
    expect(deniesStreetData(answer('Resumo.', noted))).toBe(true);
  });

  it('a negação no texto sai e o fato entra antes da tabela, que segue inteira', () => {
    const text = answer('Dezembro teve 3.412 viagens perdidas. Causa externa (chuva, trânsito) o sistema não registra.', TABLE, CHART);
    expect(deniesStreetData(text)).toBe(true);
    const fixed = stripStreetDenial(text);
    expect(deniesStreetData(fixed)).toBe(false);
    expect(fixed).toContain(STREET_FACT);
    expect(fixed).toContain(TABLE);
    expect(fixed).toContain(CHART);
    expect(fixed.indexOf(STREET_FACT)).toBeLessThan(fixed.indexOf('```tabela'));
  });
});

describe('resposta que parou no teto de tamanho', () => {
  it('tabela cortada no meio de uma linha: a linha pela metade sai, o bloco fecha e o aviso entra', () => {
    const whole = bigTable(60);
    const cutAt = whole.indexOf('81140');
    const cut = `Sessenta preventivas vencidas.\n\n${whole.slice(0, cutAt + 20)}`;
    const out = closeCutAnswer(cut);
    expect(out.endsWith(CUT_NOTICE)).toBe(true);
    expect(dataBlockCount(out)).toBe(1);
    const body = out.split('```')[1]!.split('\n').filter((l) => l.includes('|') && !l.startsWith('colunas:'));
    // As 40 linhas que chegaram inteiras ficam; a 41ª, pela metade, sai.
    expect(body).toHaveLength(40);
    expect(body.every((l) => l.split('|').length === 5)).toBe(true);
    expect(out).not.toContain('81140');
  });

  it('linha que terminou antes do corte fica', () => {
    const out = closeCutAnswer('Resumo.\n\n```tabela\ntitulo: Fila\ncolunas: Carro:carro | Espera:num\n81759 | 3 h\n81760 | 2 h\n');
    expect(out).toContain('81759 | 3 h\n81760 | 2 h\n```');
    expect(out.endsWith(CUT_NOTICE)).toBe(true);
  });

  it('gráfico cortado fecha no último ponto inteiro', () => {
    const out = closeCutAnswer(`Resumo.\n\n${CHART.replace(/\n```$/, '')}\n07/12 | 9`);
    expect(dataBlockCount(out)).toBe(1);
    expect(out).toContain('06/12 | 93,6\n```');
    expect(out).not.toContain('07/12');
  });

  it('bloco de dado que parou antes da primeira linha sai inteiro', () => {
    const out = closeCutAnswer('Sessenta preventivas vencidas.\n\n```tabela\ntitulo: Preventivas vencidas\ncolunas: Carro:carro | Pac');
    expect(out).toBe(`Sessenta preventivas vencidas.\n\n${CUT_NOTICE}`);
  });

  it('texto que parou fora de bloco só ganha o aviso', () => {
    expect(closeCutAnswer(`Resumo.\n\n${TABLE}\n\nO carro 81759`)).toBe(`Resumo.\n\n${TABLE}\n\nO carro 81759\n\n${CUT_NOTICE}`);
  });

  it('o aviso não usa palavra proibida nem aciona as travas', () => {
    expect(CUT_NOTICE).not.toMatch(/estourad|fora da rua|\bJB\b|\bERP\b|token|modelo/i);
    expect(usesCoverageJargon(CUT_NOTICE)).toBe(false);
    expect(deniesSystemData(CUT_NOTICE)).toBe(false);
    expect(deniesStreetData(CUT_NOTICE)).toBe(false);
  });
});
