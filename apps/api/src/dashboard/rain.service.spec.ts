import { toRainDays } from './rain.service';

const hours = (day: string, mm: (number | null)[]) => ({
  time: mm.map((_, h) => `${day}T${String(h).padStart(2, '0')}:00`),
  precipitation: mm,
});

describe('chuva por dia (rain_days)', () => {
  it('soma o dia e separa o pico da manhã (6h–10h) e da tarde (16h–20h)', () => {
    const mm = Array.from({ length: 24 }, () => 0);
    mm[5] = 1; // fora do pico
    mm[6] = 2;
    mm[9] = 3;
    mm[10] = 4; // fora do pico
    mm[16] = 5.5;
    mm[19] = 0.5;
    mm[20] = 7; // fora do pico
    const [d] = toRainDays({ hourly: hours('2026-01-22', mm) }, true);
    expect(d).toMatchObject({ date: '2026-01-22', totalMm: 23, morningPeakMm: 5, eveningPeakMm: 6, peakMm: 11, final: true });
    expect(d!.hourlyMm).toHaveLength(24);
    expect(d!.hourlyMm[16]).toBe(5.5);
  });

  it('deixa de fora o dia que ainda não fechou (menos de 20 horas lidas)', () => {
    const half = Array.from({ length: 24 }, (_, h) => (h < 12 ? 1 : null));
    const full = Array.from({ length: 24 }, () => 0.1);
    const a = hours('2026-12-10', full);
    const b = hours('2026-12-11', half);
    const out = toRainDays({ hourly: { time: [...a.time, ...b.time], precipitation: [...a.precipitation, ...b.precipitation] } }, false);
    expect(out.map((d) => d.date)).toEqual(['2026-12-10']);
    expect(out[0]!.totalMm).toBe(2.4);
    expect(out[0]!.final).toBe(false);
  });

  it('resposta vazia não quebra', () => {
    expect(toRainDays({}, true)).toEqual([]);
  });
});
