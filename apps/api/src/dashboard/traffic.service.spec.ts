import { toTrafficRows } from './traffic.service';

describe('toTrafficRows', () => {
  const reading = (fechamento: string, extra: Record<string, unknown> = {}) => ({
    data: '10/12/2026 00:00:00',
    idPeriodo: 165823,
    fechamento,
    centro: '0',
    leste: '7',
    norte: '4',
    oeste: '6',
    sul: '9',
    cidadeToda: '26',
    totalPrincipal: '8',
    totalLocal: '18',
    ...extra,
  });

  it('converte as leituras do dia em linhas com km inteiros', () => {
    const rows = toTrafficRows('2026-12-10', [reading('00:00'), reading('00:30', { oeste: '15' })]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ slot: '00:00', centro: 0, oeste: 6, cidadeToda: 26, periodId: 165823 });
    expect(rows[1]!.oeste).toBe(15);
    expect((rows[0]!.date as Date).toISOString()).toBe('2026-12-10T00:00:00.000Z');
  });

  it('descarta leitura sem horário, com valor vazio ou repetida', () => {
    const rows = toTrafficRows('2026-12-10', [reading(''), reading('01:00', { sul: '' }), reading('01:30'), reading('01:30')]);
    expect(rows.map((r) => r.slot)).toEqual(['01:30']);
  });

  it('resposta que não é lista vira nenhuma linha', () => {
    expect(toTrafficRows('2026-12-10', { message: 'Erro ao acessar banco de dados' })).toEqual([]);
    expect(toTrafficRows('2026-12-10', null)).toEqual([]);
  });
});
