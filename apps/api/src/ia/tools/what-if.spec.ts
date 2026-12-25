import type { WhatIfRequest, WhatIfResponse } from '@app/shared';
import { IaToolReply } from './common';
import { buildWhatIfTools, toWhatIfRequest, whatIfLabel, whatIfOut, whatIfToolInput } from './what-if';

const IDS: Record<string, string> = {
  '81759': '11111111-1111-4111-8111-111111111111',
  '81760': '22222222-2222-4222-8222-222222222222',
  '80015': '33333333-3333-4333-8333-333333333333',
};

const findVehicle = async (ref: string) => {
  if (ref === '7') throw new IaToolReply({ encontrado: false, erro: '"7" serve a mais de um carro (81007, 80007). Informe o prefixo do CCO completo, por exemplo 81759.' });
  const id = IDS[ref];
  return id ? { id, code: ref.slice(2), ccoPrefix: ref } : null;
};

const RESPONSE: WhatIfResponse = {
  month: '2026-12',
  dataThrough: '2026-12-20',
  coverage: 'Dados atualizados até 20/12.',
  availability: {
    month: { realized: 91.2, realizedThrough: '2026-12-24', before: 91.4, after: 91.4, delta: -0.01, target: 93 },
    hours: { before: 120_000, after: 119_979.7, delta: -20.3 },
    readyAtPullOut: [{ day: '2026-12-26', fleet: 300, carsDelta: -3, before: 96.1, after: 95.1 }],
    days: [{ day: '2026-12-26', before: 91.4, after: 91.3 }],
  },
  mkbf: { before: 4000, afterLow: 4010, afterHigh: 4050, avoidedLow: 0.2, avoidedHigh: 0.9, basis: 'Estimativa pelas quebras de cada carro nos últimos 90 dias e pelo km dele, comparadas com a frota.' },
  cars: [{ vehicleId: IDS['81759']!, label: '81759', model: 'Modelo X · diesel', action: 'Segurar para preventiva por 7 h', minutes: 420, hoursDelta: -6.8, effect: '-6,8 h disponíveis no mês', inRiskTop: true }],
  notes: ['Premissa do MKBF: a reserva cobre a linha, então o km da frota não muda com o carro segurado; as quebras do resto do mês seguem a taxa do mês.'],
};

describe('simular_e_se (ia.Transppass)', () => {
  it('a pergunta em português vira o pedido do motor, carro pelo prefixo do CCO', async () => {
    const input = whatIfToolInput.parse({
      acoes: [
        { tipo: 'segurar', carros: ['81759', '81760', '80015'], horas: 7, inicio: '2026-12-26T08:00' },
        { tipo: 'segurar', carros: ['81759'], parada: 'nao_programada', dias: 2 },
        { tipo: 'antecipar', carros: ['81760'], para: '2026-12-26' },
        { tipo: 'liberar', carros: ['80015'], liberarEm: '2026-12-24T15:00', previsaoAtual: '2026-12-25T10:00' },
      ],
    });
    const req = await toWhatIfRequest(input, findVehicle);
    expect(req.actions).toEqual([
      { kind: 'HOLD', vehicleIds: [IDS['81759'], IDS['81760'], IDS['80015']], stop: 'PREVENTIVE', start: '2026-12-26T08:00:00-03:00', durationHours: 7 },
      { kind: 'HOLD', vehicleIds: [IDS['81759']], stop: 'UNPLANNED', durationHours: 48 },
      { kind: 'MOVE_PREVENTIVE', vehicleId: IDS['81760'], toDate: '2026-12-26' },
      { kind: 'RELEASE', vehicleId: IDS['80015'], at: '2026-12-24T15:00:00-03:00', expectedAt: '2026-12-25T10:00:00-03:00' },
    ]);
  });

  it('prefixo ambíguo para a consulta com os candidatos; carro inexistente diz que não achou', async () => {
    const ambiguous = whatIfToolInput.parse({ acoes: [{ tipo: 'segurar', carros: ['7'], horas: 7 }] });
    await expect(toWhatIfRequest(ambiguous, findVehicle)).rejects.toMatchObject({ reply: { erro: expect.stringMatching(/serve a mais de um carro/) } });
    const missing = whatIfToolInput.parse({ acoes: [{ tipo: 'segurar', carros: ['99999'], horas: 7 }] });
    await expect(toWhatIfRequest(missing, findVehicle)).rejects.toMatchObject({ reply: { encontrado: false, erro: expect.stringMatching(/não encontrado/) } });
  });

  it('segurar sem duração e antecipar sem data são recusados na entrada', () => {
    expect(whatIfToolInput.safeParse({ acoes: [{ tipo: 'segurar', carros: ['81759'] }] }).success).toBe(false);
    expect(whatIfToolInput.safeParse({ acoes: [{ tipo: 'adiar', carros: ['81759'] }] }).success).toBe(false);
    expect(whatIfToolInput.safeParse({ acoes: [{ tipo: 'segurar', carros: ['81759'], horas: 7, extra: 1 }] }).success).toBe(false);
  });

  it('o rótulo diz a simulação', () => {
    expect(whatIfLabel({ acoes: [{ tipo: 'segurar', carros: ['81759', '81760', '80015'], horas: 7 }] })).toBe('Simulação: segurar 81759, 81760 e 80015 por 7 h');
    expect(whatIfLabel({ acoes: [{ tipo: 'antecipar', carros: ['81759'], para: '2026-12-26' }] })).toBe('Simulação: antecipar a preventiva de 81759 para 26/12');
  });

  it('a saída são os números do motor, com a faixa e a base do MKBF e a regra de redação', async () => {
    const simulate = jest.fn(async (_r: WhatIfRequest) => RESPONSE);
    const [tool] = buildWhatIfTools({ whatIf: { simulate }, findVehicle });
    const out = (await tool!.run(whatIfToolInput.parse({ acoes: [{ tipo: 'segurar', carros: ['81759'], horas: 7 }] }))) as Record<string, unknown>;
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(out.cobertura).toBe('Dados atualizados até 20/12.');
    expect(out.mkbfDoMes).toMatchObject({ antes: 4000, depoisDe: 4010, depoisAte: 4050, quebrasEvitadasDe: 0.2, quebrasEvitadasAte: 0.9 });
    expect(out.disponibilidadeDoMes).toMatchObject({ antes: 91.4, depois: 91.4, meta: 93, realizadoAte: '24/12' });
    expect(out.frotaAptaNaSaida).toEqual([{ dia: '26/12', frota: 300, carrosAMais: -3, antes: 96.1, depois: 95.1 }]);
    expect(String(out.regra)).toMatch(/faixa/);
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/\b(JB|ERP|anthropic|claude|gpt|openai)\b|estourad|fora da rua|passe o mouse/i);
  });

  it('sem dado: a saída diz "Sem dados para este período", nunca zero', () => {
    const out = whatIfOut({ ...RESPONSE, availability: { ...RESPONSE.availability, month: null }, mkbf: null });
    expect(out.disponibilidadeDoMes).toBe('Sem dados para este período');
    expect(out.mkbfDoMes).toBe('Sem dados para este período');
  });

  it('a descrição diz o que não cobre: não programa nem libera nada', () => {
    const [tool] = buildWhatIfTools({ whatIf: { simulate: async () => RESPONSE }, findVehicle });
    expect(tool!.name).toBe('simular_e_se');
    expect(tool!.description).toMatch(/O QUE NÃO COBRE: não programa nem libera nada/);
  });
});
