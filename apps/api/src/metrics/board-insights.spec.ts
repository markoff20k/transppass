import type { BoardDay, BoardTotals } from '@app/shared';
import { buildInsights, type MonthCore } from './board.service';

const fleet = { covered: 0, programmed: null, estimated: true, vehicles: 0, scheduled: 0, pct: null, note: null } as const;
const trips = { planned: 0, lost: 0, pct: null };

/** Um mês com km todos os dias até `kmUntil` e quebras contadas só até `cut` (depois dele o dia fica pendente). */
function month(key: string, lastDay: number, kmUntil: number, cut: number, failuresOf: (day: number) => number): MonthCore {
  const days: BoardDay[] = [];
  let failuresToDate = 0;
  let kmToDate = 0;
  for (let d = 1; d <= lastDay; d += 1) {
    const date = `${key}-${String(d).padStart(2, '0')}`;
    const empty = d > kmUntil;
    const pending = d > cut;
    const km = empty ? 0 : 80000;
    const failures = pending ? 0 : failuresOf(d);
    if (!pending) {
      failuresToDate += failures;
      kmToDate += km;
    }
    days.push({ date, weekday: new Date(`${date}T12:00:00`).getDay(), holiday: null, empty, fleet: { ...fleet }, failures, km, failuresToDate, kmToDate, mkbfToDate: !pending && failuresToDate > 0 ? Math.round(kmToDate / failuresToDate) : null, ...(pending ? { mkbfPending: true as const } : {}), trips: { ...trips } });
  }
  const totals: BoardTotals = { fleet: { ...fleet }, failures: failuresToDate, km: kmToDate, mkbf: failuresToDate > 0 ? Math.round(kmToDate / failuresToDate) : null, trips: { ...trips } };
  const iso = (d: number) => `${key}-${String(d).padStart(2, '0')}`;
  return { month: key, from: iso(1), to: iso(lastDay), days, totals, lastDataDate: iso(kmUntil), mkbfThrough: { day: iso(Math.min(cut, kmUntil)), km: iso(kmUntil), fichas: iso(cut), by: cut < kmUntil ? 'fichas' : 'km' } };
}

describe('leitura do mês: quebras e divisor saem dos mesmos dias', () => {
  // Dezembro: km até 14/12, fichas de quebra até 09/12. 321 quebras de 01 a 09 (35,7 por dia).
  const decFailures = [36, 36, 36, 36, 36, 36, 35, 35, 35];
  const dec = month('2026-12', 22, 14, 9, (d) => decFailures[d - 1] ?? 0);
  // Novembro fechado: 19 por dia em 30 dias.
  const nov = month('2026-11', 30, 30, 30, () => 19);
  const insights = buildInsights(dec, nov, '2026-11', [], { diesel: null, ebus: null }, [], '2026-12-22');
  const failures = insights.find((i) => i.kind === 'failures')!;

  it('o total citado é o dos dias até o corte, e a média divide por esses mesmos dias', () => {
    expect(dec.totals.failures).toBe(321);
    expect(failures.title).toContain('321 quebras até 09/12');
    expect(failures.text).toContain('Média de 35,7 por dia');
    expect(failures.text).toContain('(19 em novembro)');
  });

  it('a comparação por dia usa a mesma média (35,7 contra 19: 87,7% mais)', () => {
    expect(failures.title).toContain('87,7% mais por dia que em novembro');
    expect(failures.tone).toBe('bad');
  });

  it('o pior dia é um dia contado, nunca um dia depois do corte', () => {
    expect(failures.date! <= '2026-12-09').toBe(true);
  });

  it('o MKBF da leitura divide o km dos mesmos dias pelas mesmas quebras', () => {
    const mkbf = insights.find((i) => i.kind === 'mkbf')!;
    expect(mkbf.text).toContain('720.000 km rodados ÷ 321 quebras');
    expect(mkbf.title).toContain(`MKBF ${Math.round(720000 / 321).toLocaleString('pt-BR')} km`);
  });

  it('avisa até que dia valem as quebras quando as fichas param antes do km', () => {
    const note = insights.find((i) => i.kind === 'data' && i.date === '2026-12-09')!;
    expect(note.title).toBe('Fichas de quebra até 09/12');
    expect(note.text).toContain('As quebras e o MKBF do mês contam até 09/12.');
  });
});
