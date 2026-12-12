import { trafficDieselNotes, type DieselDay } from './traffic-notes';

// Novembro de 2026: dias úteis de 02 a 27 (20 dias).
const workdays = Array.from({ length: 26 }, (_, i) => `2026-11-${String(i + 2).padStart(2, '0')}`).filter((d) => {
  const w = new Date(`${d}T12:00:00Z`).getUTCDay();
  return w >= 1 && w <= 5;
});
const HEAVY = new Set(workdays.slice(0, 4));

function build(heavyKmPerLiter: number) {
  const slow = new Map<string, number>();
  const diesel: DieselDay[] = [];
  for (const d of workdays) {
    const heavy = HEAVY.has(d);
    slow.set(d, heavy ? 60 : 40);
    diesel.push({ date: d, km: 10_000, amount: 10_000 / (heavy ? heavyKmPerLiter : 2.5) });
  }
  return { slow, diesel };
}

describe('trafficDieselNotes', () => {
  it('avisa quando o diesel rendeu bem menos nos dias de trânsito pesado', () => {
    const { slow, diesel } = build(2.4);
    expect(trafficDieselNotes(diesel, slow, '2026-11-01', '2026-11-30')).toEqual([
      'Trânsito pesado no horário de pico em 4 dias úteis: nesses dias o diesel rendeu 4,0% menos. Causa externa provável, não a manutenção.',
    ]);
  });

  it('fica quieto quando a diferença é pequena', () => {
    const { slow, diesel } = build(2.47);
    expect(trafficDieselNotes(diesel, slow, '2026-11-01', '2026-11-30')).toEqual([]);
  });

  it('fica quieto com poucos dias pesados no período', () => {
    const { slow, diesel } = build(2.2);
    expect(trafficDieselNotes(diesel, slow, '2026-11-04', '2026-11-30')).toEqual([]);
  });

  it('sem leitura de trânsito, nada', () => {
    const { diesel } = build(2.2);
    expect(trafficDieselNotes(diesel, new Map(), '2026-11-01', '2026-11-30')).toEqual([]);
  });
});
