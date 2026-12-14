import 'reflect-metadata';
import { formatDuration } from '@app/shared';
import { mkbfEnd } from './km-through';
import { lastFullOpenedDay, previousRangeOf } from './widgets.service';

describe('período de comparação do cartão', () => {
  it('período inteiro: os mesmos dias logo antes', () => {
    expect(previousRangeOf({ from: '2026-11-01', to: '2026-11-30' }, { from: '2026-11-01', to: '2026-11-30' })).toEqual({ from: '2026-10-02', to: '2026-10-31' });
  });

  it('encurtado para menos de uma semana: os mesmos dias da semana anterior', () => {
    // Últimos 7 dias (07 a 13/12) com dado só até 08/12: segunda e terça contra segunda e terça.
    expect(previousRangeOf({ from: '2026-12-07', to: '2026-12-13' }, { from: '2026-12-07', to: '2026-12-08' })).toEqual({ from: '2026-11-30', to: '2026-12-01' });
  });

  it('encurtado, mas com uma semana ou mais: os dias logo antes', () => {
    expect(previousRangeOf({ from: '2026-11-14', to: '2026-12-13' }, { from: '2026-11-14', to: '2026-12-08' })).toEqual({ from: '2026-10-20', to: '2026-11-13' });
  });

  it('janela recuada inteira (não encurtada) e dia único: os dias logo antes', () => {
    expect(previousRangeOf({ from: '2026-12-10', to: '2026-12-13' }, { from: '2026-12-05', to: '2026-12-08' })).toEqual({ from: '2026-12-01', to: '2026-12-04' });
    expect(previousRangeOf({ from: '2026-12-13', to: '2026-12-13' }, { from: '2026-12-08', to: '2026-12-08' })).toEqual({ from: '2026-12-07', to: '2026-12-07' });
  });
});

describe('último dia completo das OS abertas', () => {
  const addDays = (iso: string, n: number) => {
    const d = new Date(`${iso}T12:00:00`);
    d.setDate(d.getDate() + n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  /** 250 por dia útil e 120 no fim de semana até `through`; depois, o que vier em `tail`. */
  const counts = (through: string, tail: Record<string, number> = {}) => {
    const out = new Map<string, number>();
    for (let d = addDays(through, -60); d <= through; d = addDays(d, 1)) {
      const weekday = new Date(`${d}T12:00:00`).getDay();
      out.set(d, weekday === 0 || weekday === 6 ? 120 : 250);
    }
    for (const [d, n] of Object.entries(tail)) out.set(d, n);
    return out;
  };

  it('remessa pela metade no fim: corta no último dia completo', () => {
    const c = counts('2026-12-09', { '2026-12-10': 95, '2026-12-11': 8, '2026-12-12': 4 });
    expect(lastFullOpenedDay(c, '2026-12-14', '2026-12-13')).toBe('2026-12-09');
    expect(lastFullOpenedDay(c, '2026-12-13', '2026-12-13')).toBe('2026-12-09');
  });

  it('tudo completo: nada a cortar', () => {
    expect(lastFullOpenedDay(counts('2026-12-12'), '2026-12-13', '2026-12-13')).toBeNull();
  });

  it('só o dia de hoje ainda enchendo: nada a cortar', () => {
    const c = counts('2026-12-12', { '2026-12-13': 3 });
    expect(lastFullOpenedDay(c, '2026-12-14', '2026-12-13')).toBeNull();
  });

  it('fim de semana com menos volume não é remessa pela metade', () => {
    // 12/12 é sábado: 120 é o normal do sábado.
    expect(lastFullOpenedDay(counts('2026-12-12'), '2026-12-13', '2026-12-14')).toBeNull();
  });

  it('sem volume de histórico para comparar, o dia vale como está', () => {
    const few = new Map([['2026-12-10', 3], ['2026-12-11', 1]]);
    expect(lastFullOpenedDay(few, '2026-12-13', '2026-12-13')).toBeNull();
  });
});

describe('tempo no formato do sistema', () => {
  it('abaixo de 1 hora: minutos', () => {
    expect(formatDuration(0)).toBe('0 min');
    expect(formatDuration(0.4)).toBe('menos de 1 min');
    expect(formatDuration(45)).toBe('45 min');
    expect(formatDuration(59.4)).toBe('59 min');
  });

  it('de 1 hora a 99h59: XhYY', () => {
    expect(formatDuration(59.6)).toBe('1h00');
    expect(formatDuration(60)).toBe('1h00');
    expect(formatDuration(1935)).toBe('32h15');
    expect(formatDuration(3336)).toBe('55h36');
    expect(formatDuration(5999)).toBe('99h59');
  });

  it('de 100 horas em diante: horas inteiras com ponto de milhar', () => {
    expect(formatDuration(6000)).toBe('100 h');
    expect(formatDuration(11064)).toBe('184 h');
    expect(formatDuration(17866 * 60)).toBe('17.866 h');
  });

  it('sem valor: 0 min', () => {
    expect(formatDuration(null)).toBe('0 min');
    expect(formatDuration(undefined)).toBe('0 min');
    expect(formatDuration(-5)).toBe('0 min');
  });
});

describe('fim da conta do MKBF', () => {
  const now = new Date(2026, 11, 13, 10, 0, 0);

  it('km parou antes: a conta termina no fim do último dia com km', () => {
    expect(mkbfEnd(now, '2026-12-08')).toEqual(new Date(2026, 11, 8, 23, 59, 59, 999));
  });

  it('km em dia: vale o fim pedido', () => {
    expect(mkbfEnd(now, '2026-12-13')).toBe(now);
    expect(mkbfEnd(new Date(2026, 10, 30, 23, 59, 59, 999), '2026-12-08')).toEqual(new Date(2026, 10, 30, 23, 59, 59, 999));
  });

  it('sem km nenhum: vale o fim pedido', () => {
    expect(mkbfEnd(now, null)).toBe(now);
  });
});
