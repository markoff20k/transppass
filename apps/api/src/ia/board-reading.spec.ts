import { plainBoardInsight, plainBoardInsights } from './board-reading';
import { jargonInToolResult, usesCoverageJargon } from './coverage-guard';

/**
 * A leitura do mês por regras chega à ia.Transppass (quadro_mes e prompt da leitura do mês) sem a
 * mecânica dos dados. Os textos abaixo são os que metrics/board.service.ts escreve, como saíram na
 * base de testes em 23/12/2026.
 */
const CUT = { mkbfThrough: { day: '2026-12-09', km: '2026-12-19', fichas: '2026-12-09', by: 'fichas' } };

const DATA = { kind: 'data' as const, tone: 'info' as const, date: '2026-12-19', title: 'Dados até 19/12', text: 'As planilhas cobrem o mês até 19/12; os dias seguintes ficam em branco até a próxima remessa.' };
const CUT_ITEM = {
  kind: 'data' as const,
  tone: 'info' as const,
  date: '2026-12-09',
  title: 'Fichas de quebra até 09/12',
  text: 'O km chegou até 19/12 e as fichas de quebra chegaram até 09/12: as quebras e o MKBF do mês contam até 09/12, o último dia com as duas fontes.',
};
const SHEET = {
  kind: 'day' as const,
  tone: 'warn' as const,
  date: '2026-12-05',
  title: '05/12 (sáb): planilha carro-linha-dia incompleta',
  text: 'A planilha escala 410 carros, mas só 212 aparecem com km em linha, enquanto as viagens perdidas ficaram em 3,1% e o km da frota foi de 71.204 km. É dado que faltou, não frota: o cumprimento de frota do dia fica em branco.',
};
const FLEET = {
  kind: 'fleet' as const,
  tone: 'warn' as const,
  date: '2026-12-19',
  title: '19/12: pior dia da frota, 88,4%',
  text: '380 de 430 tabelas cobertas, contra 95,2% no mês. É o último dia da remessa e pode ter vindo incompleto. A programação é estimada pelos dias comparáveis até a escala chegar.',
};
const TRIPS = { kind: 'trips' as const, tone: 'bad' as const, date: null, title: 'Viagens cumpridas 96,9%', text: '1.535 viagens perdidas no mês, 0,4 ponto abaixo de novembro.' };

describe('leitura do mês por regras: o que a ia.Transppass recebe', () => {
  it('os textos de origem narram a mecânica (é o que este filtro existe para tirar)', () => {
    for (const i of [DATA, CUT_ITEM, SHEET, FLEET]) expect(jargonInToolResult(i)).not.toBeNull();
  });

  it('o item de atualização vira só a data', () => {
    expect(plainBoardInsight(DATA, CUT)).toMatchObject({ title: 'Dados atualizados até 19/12', text: 'Dados atualizados até 19/12.', date: '2026-12-19', tone: 'info' });
  });

  it('o corte de quebras e MKBF vira as duas datas, sem "chegou" nem "fontes"', () => {
    expect(plainBoardInsight(CUT_ITEM, CUT)).toMatchObject({ title: 'Quebras e MKBF atualizados até 09/12', text: 'Km atualizado até 19/12; fichas de quebra até 09/12.' });
    // Corte pelo km: uma data só.
    expect(plainBoardInsight({ ...CUT_ITEM, title: 'Km rodado até 09/12', text: 'O km rodado chegou até 09/12: as quebras e o MKBF do mês contam até 09/12, o último dia com as duas fontes.' }, { mkbfThrough: { day: '2026-12-09', km: '2026-12-09', by: 'km' } }).text).toBe(
      'Quebras e MKBF atualizados até 09/12.',
    );
  });

  it('dia e frota: os números ficam, a frase sobre planilha, remessa e escala sai', () => {
    const day = plainBoardInsight(SHEET, CUT);
    expect(day.title).toBe('05/12 (sáb): dia com números incompletos');
    expect(day.text).toBe('A escala tem 410 carros, mas só 212 aparecem com km em linha, enquanto as viagens perdidas ficaram em 3,1% e o km da frota foi de 71.204 km. O cumprimento de frota do dia fica em branco.');
    const fleet = plainBoardInsight(FLEET, CUT);
    expect(fleet.title).toBe(FLEET.title);
    expect(fleet.text).toBe('380 de 430 tabelas cobertas, contra 95,2% no mês. Os números desse dia podem estar incompletos. A programação é estimada pelos dias comparáveis.');
  });

  it('nada do que sai narra a mecânica, e o que não tinha mecânica sai igual', () => {
    const out = plainBoardInsights([DATA, CUT_ITEM, SHEET, FLEET, TRIPS], CUT);
    expect(out).toHaveLength(5);
    expect(jargonInToolResult(out)).toBeNull();
    for (const i of out) expect(usesCoverageJargon(`${i.title}. ${i.text}`)).toBe(false);
    expect(out[4]).toEqual(TRIPS);
  });

  it('frase desconhecida que narre a mecânica sai inteira; o resto do item fica', () => {
    const odd = plainBoardInsight({ ...TRIPS, text: '1.535 viagens perdidas no mês. A remessa de viagens ainda não entrou para os últimos dias.' });
    expect(odd.text).toBe('1.535 viagens perdidas no mês.');
  });
});
