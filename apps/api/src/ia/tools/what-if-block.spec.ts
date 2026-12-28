import type { WhatIfRequest, WhatIfResponse } from '@app/shared';
import { coverageJargon } from '../coverage-guard';
import { IaToolReply } from './common';
import { afterPullOutSentence, avoidedText, pullOutAlternative, simulationBasis, simulationBlock, simulationTiles, simulationTitle } from './what-if-block';
import { buildWhatIfTools, whatIfToolInput } from './what-if';

const IDS: Record<string, string> = {
  '81759': '11111111-1111-4111-8111-111111111111',
  '81760': '22222222-2222-4222-8222-222222222222',
  '80015': '33333333-3333-4333-8333-333333333333',
};
const findVehicle = async (ref: string) => {
  if (ref === '7') throw new IaToolReply({ erro: 'ambíguo' });
  const id = IDS[ref];
  return id ? { id, code: ref.slice(2), ccoPrefix: ref } : null;
};

const NOTES = [
  'Projeção: o resto do mês segue a perda média do mês até hoje (8,5% das horas exigidas).',
  'Na preventiva a hora parada sai da base: a disponibilidade quase não muda, mas as horas disponíveis da frota caem.',
];
const BASIS = 'Estimativa pelas quebras de cada carro nos últimos 90 dias e pelo km dele, comparadas com a frota. 81759 está entre os 20 Carros em risco.';

/** As saídas do motor de 28/12/2026 (3 carros, preventiva de 7 h em 26/12): à 0h e às 9h. */
const AT_0H: WhatIfResponse = {
  month: '2026-12',
  dataThrough: '2026-12-20',
  coverage: 'Dados atualizados até 20/12.',
  availability: {
    month: { realized: 91.5, realizedThrough: '2026-12-24', before: 91.5, after: 91.5, delta: 0, target: 93 },
    hours: { before: 194_364.3, after: 194_344, delta: -20.3 },
    readyAtPullOut: [{ day: '2026-12-26', fleet: 300, carsDelta: -3, before: 96, after: 95 }],
    days: [{ day: '2026-12-26', before: 91.4, after: 91.3 }],
  },
  mkbf: { before: 3644, afterLow: 3646, afterHigh: 3651, avoidedLow: 0.3, avoidedHigh: 1, basis: BASIS },
  cars: [{ vehicleId: IDS['81759']!, label: '81759', model: 'O 500 U · diesel', action: 'Segurar para preventiva por 7 h', minutes: 420, hoursDelta: -6.8, effect: '−6,8 h disponíveis no mês', inRiskTop: true }],
  notes: NOTES,
};
/** A mesma saída com os 3 carros do pedido na lista do motor. */
const AT_0H_3: WhatIfResponse = { ...AT_0H, cars: [AT_0H.cars[0]!, { ...AT_0H.cars[0]!, vehicleId: IDS['81760']!, label: '81760', inRiskTop: false }, { ...AT_0H.cars[0]!, vehicleId: IDS['80015']!, label: '80015', inRiskTop: false }] };
const AT_9H: WhatIfResponse = { ...AT_0H, availability: { ...AT_0H.availability, readyAtPullOut: [] } };

const hold = (start?: string): WhatIfRequest => ({
  actions: [{ kind: 'HOLD', vehicleIds: [IDS['81759']!, IDS['81760']!, IDS['80015']!], stop: 'PREVENTIVE', ...(start ? { start } : {}), durationHours: 7 }],
});

describe('bloco simulacao (simular_e_se)', () => {
  it('os quatro números saem no texto aprovado da prévia A', () => {
    const t = simulationTiles(AT_0H);
    expect(t).toEqual([
      { label: 'Disponibilidade do mês', value: '91,5%', before: 'antes 91,5% · meta 93%', delta: 'igual', tone: 'neutro' },
      { label: 'Horas disponíveis no mês', value: '194.344 h', before: 'antes 194.364 h', delta: '−20,3 h', tone: 'neutro' },
      { label: 'Prontos na saída de 26/12', value: '285 de 300', before: 'antes 288', delta: '−3 carros', tone: 'ruim' },
      { label: 'MKBF do mês', value: '3.646 a 3.651 km', before: 'antes 3.644 km', delta: '+2 a +7 km', tone: 'bom' },
    ]);
  });

  it('às 9h a saída não muda: a frota do dia vem da comparação à 0h', () => {
    expect(simulationTiles(AT_9H, AT_0H)[2]).toEqual({ label: 'Prontos na saída de 26/12', value: '288 de 300', before: 'antes 288', delta: 'nenhum a menos', tone: 'bom' });
    expect(simulationTiles(AT_9H)[2]).toEqual({ label: 'Prontos na saída das 4h', value: 'Sem mudança', tone: 'neutro' });
  });

  it('sem dado: "Sem dados para este período", nunca zero', () => {
    const t = simulationTiles({ ...AT_0H, availability: { ...AT_0H.availability, month: null }, mkbf: null });
    expect(t[0]).toMatchObject({ value: 'Sem dados para este período', before: 'meta 93%' });
    expect(t[3]).toMatchObject({ label: 'MKBF do mês', value: 'Sem dados para este período', tone: 'neutro' });
  });

  it('o título diz quantos carros, o dia e as horas; plural pelo número', () => {
    expect(simulationTitle(hold('2026-12-26T00:00:00-03:00'), AT_0H)).toBe('Simulação · 3 carros · 26/12, da 0h às 7h');
    expect(simulationTitle(hold('2026-12-26T09:00:00-03:00'), AT_0H)).toBe('Simulação · 3 carros · 26/12, das 9h às 16h');
    expect(simulationTitle({ actions: [{ kind: 'HOLD', vehicleIds: [IDS['81759']!], stop: 'PREVENTIVE', start: '2026-12-26T22:00:00-03:00', durationHours: 7 }] }, AT_0H)).toBe('Simulação · 81759 · das 22h de 26/12 às 5h de 27/12');
    expect(simulationTitle({ actions: [{ kind: 'HOLD', vehicleIds: ['outro-id'], stop: 'PREVENTIVE', start: '2026-12-26T00:00:00-03:00', durationHours: 7 }] }, AT_0H)).toBe('Simulação · 81759 · 26/12, da 0h às 7h');
    expect(simulationTitle(hold(), AT_0H)).toBe('Simulação · 3 carros · a partir de agora, por 7 h');
    expect(simulationTitle({ actions: [{ kind: 'MOVE_PREVENTIVE', vehicleId: IDS['81759']!, toDate: '2026-12-29' }] }, AT_0H)).toBe('Simulação · 81759 · preventiva para 29/12');
    expect(simulationTitle({ actions: [{ kind: 'RELEASE', vehicleId: IDS['81759']!, at: '2026-12-24T15:00:00-03:00' }] }, AT_0H)).toBe('Simulação · liberar 81759 às 15h de 24/12');
  });

  it('a base curta da prévia A: premissas, quebras evitadas com a origem, carros em risco e a data', () => {
    const b = simulationBasis({ ...AT_0H, notes: [...NOTES, 'Premissa do MKBF: a reserva cobre a linha.'] });
    expect(b).toBe(`${NOTES.join(' ')} Pode evitar de 0,3 a 1,0 quebra no mês, pelas quebras do carro nos últimos 90 dias e pelo km dele. O 81759 está entre os 20 Carros em risco. Dados atualizados até 20/12.`);
    const many = simulationBasis({ ...AT_0H, cars: [AT_0H.cars[0]!, { ...AT_0H.cars[0]!, vehicleId: IDS['81760']!, label: '81760' }], mkbf: { ...AT_0H.mkbf!, basis: 'Estimativa. 81759 e 81760 estão entre os 20 Carros em risco.' } });
    expect(many).toContain('pelas quebras de cada carro nos últimos 90 dias e pelo km dele. 81759 e 81760 estão entre os 20 Carros em risco.');
    expect(simulationBasis({ ...AT_0H, mkbf: null })).toBe(`${NOTES.join(' ')} Dados atualizados até 20/12.`);
    expect(avoidedText(-1.2, -0.5)).toBe('Pode somar de 0,5 a 1,2 quebra no mês.');
    expect(avoidedText(0, 0)).toBeNull();
  });

  it('o bloco pronto tem título, legenda, quatro linhas e a base; a trava de cobertura lê o título e a base', () => {
    const block = simulationBlock(hold('2026-12-26T00:00:00-03:00'), AT_0H);
    const lines = block.split('\n');
    expect(lines[0]).toBe('```simulacao');
    expect(lines[1]).toBe('titulo: Simulação · 3 carros · 26/12, da 0h às 7h');
    expect(lines[2]).toBe('legenda: antes → depois');
    expect(lines.slice(3, 7)).toEqual([
      'Disponibilidade do mês | 91,5% | antes 91,5% · meta 93% | igual | neutro',
      'Horas disponíveis no mês | 194.344 h | antes 194.364 h | −20,3 h | neutro',
      'Prontos na saída de 26/12 | 285 de 300 | antes 288 | −3 carros | ruim',
      'MKBF do mês | 3.646 a 3.651 km | antes 3.644 km | +2 a +7 km | bom',
    ]);
    expect(lines[7]).toMatch(/^base: Projeção:/);
    expect(lines[8]).toBe('```');
    expect(coverageJargon(`Resumo.\n\n${block}`)).toBeNull();
    expect(coverageJargon('Resumo.\n\n```simulacao\nbase: A remessa de km ainda não entrou.\n```')).not.toBeNull();
    // As linhas de número da simulação não são frase: nada nelas acende a trava.
    expect(coverageJargon('Resumo.\n\n```simulacao\nRemessa | fora da conta | antes 1 | igual | neutro\n```')).toBeNull();
  });

  it('comparação: começando até as 4h, a mesma parada às 9h; depois das 4h, à 0h só para a frota do dia', () => {
    expect(pullOutAlternative(hold('2026-12-26T00:00:00-03:00'))).toEqual({ request: hold('2026-12-26T09:00:00-03:00'), afterPullOut: true });
    expect(pullOutAlternative(hold('2026-12-26T04:00:00-03:00'))?.afterPullOut).toBe(true);
    expect(pullOutAlternative(hold('2026-12-26T09:00:00-03:00'))).toEqual({ request: hold('2026-12-26T00:00:00-03:00'), afterPullOut: false });
    expect(pullOutAlternative(hold())).toBeNull();
  });

  it('a frase da comparação depois da saída', () => {
    expect(afterPullOutSentence(AT_0H, AT_9H, '2026-12-26T09:00:00-03:00')).toBe('Começando às 9h, às 4h de 26/12 o carro ainda sai e só recolhe na hora da parada. As horas e o MKBF ficam iguais.');
    const still = { ...AT_9H, availability: { ...AT_9H.availability, readyAtPullOut: [{ day: '2026-12-26', fleet: 300, carsDelta: -1, before: 96, after: 95.7 }] } };
    expect(afterPullOutSentence(AT_0H_3, AT_9H, '2026-12-26T09:00:00-03:00')).toBe('Começando às 9h, às 4h de 26/12 os 3 carros ainda saem e só recolhem na hora da parada. As horas e o MKBF ficam iguais.');
    expect(afterPullOutSentence(AT_0H, still, '2026-12-26T09:00:00-03:00')).toBe('Começando às 9h, às 4h de 26/12 1 carro está na oficina e não sai. As horas e o MKBF ficam iguais.');
    expect(afterPullOutSentence(AT_9H, AT_0H, '2026-12-26T09:00:00-03:00')).toBeNull();
    // Parada longa: começando às 9h ela alcança a saída do dia seguinte, e a frase diz.
    const next = { ...AT_9H, availability: { ...AT_9H.availability, readyAtPullOut: [{ day: '2026-12-27', fleet: 300, carsDelta: -3, before: 96, after: 95 }] } };
    expect(afterPullOutSentence(AT_0H, next, '2026-12-26T09:00:00-03:00')).toBe('Começando às 9h, às 4h de 26/12 o carro ainda sai e só recolhe na hora da parada; às 4h de 27/12, 3 carros estão na oficina e não saem. As horas e o MKBF ficam iguais.');
  });

  it('a ferramenta roda as duas horas e devolve o bloco e a comparação prontos', async () => {
    const simulate = jest.fn(async (r: WhatIfRequest) => (r.actions[0]?.kind === 'HOLD' && r.actions[0].start?.includes('T09:00') ? AT_9H : AT_0H_3));
    const [tool] = buildWhatIfTools({ whatIf: { simulate }, findVehicle });
    const out = (await tool!.run(whatIfToolInput.parse({ acoes: [{ tipo: 'segurar', carros: ['81759', '81760', '80015'], horas: 7, inicio: '2026-12-26T00:00' }] }))) as Record<string, any>;
    expect(simulate).toHaveBeenCalledTimes(2);
    expect(out.blocoSimulacao).toContain('titulo: Simulação · 3 carros · 26/12, da 0h às 7h');
    expect(out.blocoSimulacao).toContain('Prontos na saída de 26/12 | 285 de 300 | antes 288 | −3 carros | ruim');
    expect(out.comparacaoDepoisDaSaida).toMatchObject({ inicio: '26/12 às 9h', frase: 'Começando às 9h, às 4h de 26/12 os 3 carros ainda saem e só recolhem na hora da parada. As horas e o MKBF ficam iguais.', frotaAptaNaSaida: [] });
    expect(String(out.regra)).toMatch(/Copie blocoSimulacao inteiro/);
  });

  it('pedida às 9h: o bloco tem a frota do dia pela conta à 0h e não traz comparação', async () => {
    const simulate = jest.fn(async (r: WhatIfRequest) => (r.actions[0]?.kind === 'HOLD' && r.actions[0].start?.includes('T09:00') ? AT_9H : AT_0H));
    const [tool] = buildWhatIfTools({ whatIf: { simulate }, findVehicle });
    const out = (await tool!.run(whatIfToolInput.parse({ acoes: [{ tipo: 'segurar', carros: ['81759', '81760', '80015'], horas: 7, inicio: '2026-12-26T09:00' }] }))) as Record<string, any>;
    expect(out.blocoSimulacao).toContain('Prontos na saída de 26/12 | 288 de 300 | antes 288 | nenhum a menos | bom');
    expect(out.comparacaoDepoisDaSaida).toBeUndefined();
  });

  it('a comparação que falha não derruba a resposta principal', async () => {
    const simulate = jest.fn(async (r: WhatIfRequest) => {
      if (r.actions[0]?.kind === 'HOLD' && r.actions[0].start?.includes('T09:00')) throw new Error('falhou');
      return AT_0H;
    });
    const [tool] = buildWhatIfTools({ whatIf: { simulate }, findVehicle });
    const out = (await tool!.run(whatIfToolInput.parse({ acoes: [{ tipo: 'segurar', carros: ['81759'], horas: 7, inicio: '2026-12-26T00:00' }] }))) as Record<string, any>;
    expect(out.blocoSimulacao).toContain('285 de 300');
    expect(out.comparacaoDepoisDaSaida).toBeUndefined();
  });
});
