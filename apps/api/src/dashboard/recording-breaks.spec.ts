import { breakNotes, detectRecordingBreaks, type MonthlyPoint } from './recording-breaks';

// Fichas A/S/T e km da frota de operação, remessa de 10/12/2026 (jan/2024 a nov/2026, meses fechados).
const REAL: [string, number, number][] = [
  ['2024-01', 217, 1966160],
  ['2024-02', 198, 1845877],
  ['2024-03', 229, 1953899],
  ['2024-04', 357, 2082786],
  ['2024-05', 380, 2039097],
  ['2024-06', 376, 1962162],
  ['2024-07', 762, 2078457],
  ['2024-08', 1016, 2062176],
  ['2024-09', 1005, 2032203],
  ['2024-10', 780, 2225434],
  ['2024-11', 899, 1985711],
  ['2024-12', 938, 2059274],
  ['2025-01', 1009, 2158552],
  ['2025-02', 1021, 1968286],
  ['2025-03', 949, 2135439],
  ['2025-04', 930, 2122177],
  ['2025-05', 693, 2236335],
  ['2025-06', 577, 2160845],
  ['2025-07', 593, 2228788],
  ['2025-08', 704, 2231050],
  ['2025-09', 825, 2195658],
  ['2025-10', 657, 2300396],
  ['2025-11', 607, 2127061],
  ['2025-12', 813, 2196587],
  ['2026-01', 716, 2344341],
  ['2026-02', 968, 2200873],
  ['2026-03', 936, 2420666],
  ['2026-04', 756, 2332807],
  ['2026-05', 694, 2416701],
  ['2026-06', 806, 2437019],
  ['2026-07', 647, 2487862],
  ['2026-08', 659, 2494120],
  ['2026-09', 625, 2430114],
  ['2026-10', 626, 2544291],
  ['2026-11', 604, 2365932],
];
const series: MonthlyPoint[] = REAL.map(([month, count, km]) => ({ month, count, km }));

describe('detectRecordingBreaks — mudança na forma de lançar', () => {
  it('acha a virada de jul/2024 na série real e nada mais', () => {
    const breaks = detectRecordingBreaks(series);
    expect(breaks.map((b) => b.month)).toEqual(['2024-07']);
    expect(breaks[0]!.after / breaks[0]!.before).toBeGreaterThan(2.5);
  });

  it('não confunde piora real (km subindo junto) com mudança de lançamento', () => {
    const grow = series
      .map((p, i) => (i >= 6 ? { ...p, count: p.count * 2, km: p.km * 2 } : p))
      .slice(12);
    expect(detectRecordingBreaks(grow)).toEqual([]);
  });

  it('série estável não tem virada; mês isolado fora da curva também não', () => {
    const flat = series.slice(24).map((p, i) => (i === 3 ? { ...p, count: p.count * 3 } : p));
    expect(detectRecordingBreaks(flat)).toEqual([]);
  });
});

describe('breakNotes — o aviso do cartão', () => {
  const breaks = detectRecordingBreaks(series);
  it('período antes da virada', () => {
    const n = breakNotes(
      breaks,
      'quebras',
      { from: '2024-03-01', to: '2024-03-31' },
      '2024-02-01',
    );
    expect(n).toHaveLength(1);
    expect(n[0]).toMatch(/^Período anterior a jul\/2024: as quebras passaram de cerca de \d[\d.]*0 para cerca de \d[\d.]*0 por mês em jul\/2024, com o km estável: mudou a forma de lançar, não a frota\. Não compare com os meses de jul\/2024 em diante\.$/);
    expect(n[0]).not.toMatch(/~|km\/mês|A\/S\/T/);
  });
  it('período que atravessa e comparação que atravessa', () => {
    expect(
      breakNotes(breaks, 'quebras', { from: '2024-06-01', to: '2024-08-31' }, '2024-03-01')[0],
    ).toMatch(/atravessa jul\/2024/);
    expect(
      breakNotes(breaks, 'quebras', { from: '2024-07-01', to: '2024-07-31' }, '2024-06-01')[0],
    ).toMatch(/^A comparação/);
  });
  it('período todo depois da virada: sem aviso', () => {
    expect(
      breakNotes(breaks, 'quebras', { from: '2026-11-01', to: '2026-11-30' }, '2026-10-01'),
    ).toEqual([]);
  });
});
