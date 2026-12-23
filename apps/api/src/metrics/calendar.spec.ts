import { holidayName } from './calendar';

describe('calendário de São Paulo (feriados e datas especiais)', () => {
  it('feriados fixos: nacionais, o estadual e os da capital', () => {
    for (const year of [2024, 2025, 2026, 2027]) {
      expect(holidayName(`${year}-01-01`)).toBe('Confraternização Universal');
      expect(holidayName(`${year}-01-25`)).toBe('Aniversário de São Paulo');
      expect(holidayName(`${year}-04-21`)).toBe('Tiradentes');
      expect(holidayName(`${year}-05-01`)).toBe('Dia do Trabalho');
      expect(holidayName(`${year}-07-09`)).toBe('Revolução Constitucionalista');
      expect(holidayName(`${year}-09-07`)).toBe('Independência');
      expect(holidayName(`${year}-10-12`)).toBe('Nossa Senhora Aparecida');
      expect(holidayName(`${year}-11-02`)).toBe('Finados');
      expect(holidayName(`${year}-11-15`)).toBe('Proclamação da República');
      expect(holidayName(`${year}-11-20`)).toBe('Consciência Negra');
      expect(holidayName(`${year}-12-25`)).toBe('Natal');
      expect(holidayName(`${year}-12-24`)).toContain('ponto facultativo');
      expect(holidayName(`${year}-12-31`)).toContain('ponto facultativo');
    }
  });

  it.each([
    [2024, ['2024-02-12', '2024-02-13'], '2024-02-14', '2024-03-29', '2024-05-30'],
    [2025, ['2025-03-03', '2025-03-04'], '2025-03-05', '2025-04-18', '2025-06-19'],
    [2026, ['2026-02-16', '2026-02-17'], '2026-02-18', '2026-04-03', '2026-06-04'],
    [2027, ['2027-02-08', '2027-02-09'], '2027-02-10', '2027-03-26', '2027-05-27'],
  ])('feriados móveis de %i saem da Páscoa', (_year, carnival, ash, goodFriday, corpusChristi) => {
    for (const d of carnival) expect(holidayName(d)).toBe('Carnaval');
    expect(holidayName(ash)).toBe('Quarta-feira de Cinzas (ponto facultativo)');
    expect(holidayName(goodFriday)).toBe('Sexta-feira Santa');
    expect(holidayName(corpusChristi)).toBe('Corpus Christi');
  });

  it('eleições de 2024 e 2026 são datas especiais; dia comum não tem nome', () => {
    expect(holidayName('2024-10-06')).toBe('Eleições (1º turno)');
    expect(holidayName('2024-10-27')).toBe('Eleições (2º turno)');
    expect(holidayName('2026-10-04')).toBe('Eleições (1º turno)');
    expect(holidayName('2026-10-25')).toBe('Eleições (2º turno)');
    expect(holidayName('2026-12-16')).toBeNull();
    expect(holidayName('2026-12-14')).toBeNull();
  });
});
