import { rainNotes, rainyLostDays, type TripDay } from './rain-notes';

/** Janeiro de 2026 com 3% de perdidas em todo dia útil, menos o dia de chuva. */
function january(over: Record<string, number>): TripDay[] {
  const out: TripDay[] = [];
  for (let d = 1; d <= 31; d += 1) {
    const date = `2026-01-${String(d).padStart(2, '0')}`;
    out.push({ date, planned: 4000, lost: over[date] ?? 120 });
  }
  return out;
}

describe('chuva forte no pico × viagens perdidas', () => {
  it('aponta o dia útil com chuva forte e perdidas bem acima do normal do mês', () => {
    const days = january({ '2026-01-22': 380 });
    const found = rainyLostDays(days, new Map([['2026-01-22', 16.2]]), '2026-01-01', '2026-01-31');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ date: '2026-01-22', lost: 380, expected: 120 });
    const [note] = rainNotes(found);
    expect(note).toContain('22/01');
    // Uma casa decimal quando há: o mesmo número que a consulta da rua mostra.
    expect(note).toContain('(16,2 mm)');
    expect(note).toContain('3,2 vezes o normal do mês');
    expect(note).toContain('Causa externa provável, não comprovada.');
    // Chuva no dia não isenta a manutenção: a nota não afirma isso.
    expect(note).not.toContain('não a manutenção');
  });

  it('ignora chuva fraca, perdidas normais, fim de semana e dia fora do período', () => {
    const days = january({ '2026-01-20': 380, '2026-01-21': 130, '2026-01-24': 400, '2026-01-27': 400 });
    const rain = new Map([
      ['2026-01-20', 3], // chuva fraca no pico
      ['2026-01-21', 20], // chuva forte, perdidas normais
      ['2026-01-24', 20], // sábado
      ['2026-01-27', 20], // fora do período pedido
    ]);
    expect(rainyLostDays(days, rain, '2026-01-01', '2026-01-26')).toEqual([]);
  });

  it('junta vários dias numa frase só, com o excesso somado', () => {
    const days = january({ '2026-01-07': 300, '2026-01-14': 260, '2026-01-22': 380, '2026-01-28': 240 });
    const rain = new Map([['2026-01-07', 9], ['2026-01-14', 6], ['2026-01-22', 16], ['2026-01-28', 7]]);
    const notes = rainNotes(rainyLostDays(days, rain, '2026-01-01', '2026-01-31'));
    expect(notes).toEqual([
      'Chuva forte no horário de pico em 4 dias (07/01 com 9 mm, 14/01 com 6 mm, 22/01 com 16 mm e mais 1): cerca de 700 perdidas acima do normal. Causa externa provável, não comprovada.',
    ]);
  });

  it('sem dia assim, sem aviso', () => {
    expect(rainNotes([])).toEqual([]);
  });
});
