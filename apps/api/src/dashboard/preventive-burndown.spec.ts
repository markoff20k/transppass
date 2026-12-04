import { preventiveBurndownQuerySchema } from '@app/shared';
import {
  brtDay,
  computePreventiveBurndown,
  dayNum,
  dayOf,
  isWindowFicha,
  kmCurve,
  matchWindows,
  windowsBetween,
  type BurndownPackage,
  type BurndownVehicle,
} from './preventive-burndown';

// Plano diesel do IT.MAN-01: I a cada 15.000 a partir de 7.500, A a cada 30.000 a partir de 15.000.
const I: BurndownPackage = { name: 'Inspeção I', intervalKm: 15000, offsetKm: 7500, toleranceKm: 1000, toleranceBelowKm: 2000 };
const A: BurndownPackage = { name: 'Revisão A', intervalKm: 30000, offsetKm: 15000, toleranceKm: 1000, toleranceBelowKm: 2000 };
const B: BurndownPackage = { name: 'Revisão B', intervalKm: 120000, offsetKm: 30000, toleranceKm: 1000, toleranceBelowKm: 2000 };

/** Leituras diárias de fromDay a toDay, com km inicial e km por dia. */
function daily(fromDay: string, toDay: string, startKm: number, perDay: number) {
  const out: { day: string; km: number }[] = [];
  for (let n = dayNum(fromDay), k = startKm; n <= dayNum(toDay); n += 1, k += perDay) out.push({ day: dayOf(n), km: k });
  return out;
}

function car(over: Partial<BurndownVehicle> = {}): BurndownVehicle {
  return { id: 'v1', code: '001', ccoPrefix: '80001', packages: [I, A, B], readings: [], avgDailyKm: null, ...over };
}

describe('preventive-burndown', () => {
  it('aceita só mês válido na consulta', () => {
    expect(preventiveBurndownQuerySchema.safeParse({ month: '2026-10' }).success).toBe(true);
    expect(preventiveBurndownQuerySchema.safeParse({ month: '2026-13' }).success).toBe(false);
    expect(preventiveBurndownQuerySchema.safeParse({ month: '2026-00' }).success).toBe(false);
  });

  it('converte instante para o dia de Brasília', () => {
    expect(brtDay(new Date('2026-06-02T02:00:00Z'))).toBe('2026-06-01');
    expect(brtDay(new Date('2026-06-02T03:00:00Z'))).toBe('2026-06-02');
  });

  it('gatilhos coincidentes viram uma janela, com o nome do pacote maior', () => {
    const w = windowsBetween([I, A, B], 0, 52500);
    expect(w.map((x) => x.triggerKm)).toEqual([7500, 15000, 22500, 30000, 37500, 45000, 52500]);
    expect(w.find((x) => x.triggerKm === 30000)?.packageName).toBe('Revisão B');
    expect(w.find((x) => x.triggerKm === 45000)?.packageName).toBe('Revisão A');
    expect(w[0]).toMatchObject({ lowerKm: 5500, upperKm: 8500 });
  });

  it('separa a ficha que fecha janela das trocas por componente', () => {
    expect(isWindowFicha(['INSPECAO (1)', 'REVISAO DE FREIOS (1)'])).toBe(true);
    expect(isWindowFicha(['REVISAO PREVENTIVA (2)'])).toBe(true);
    expect(isWindowFicha(['FILTRO AR CONDICIONADO (1)', 'OLEO MOTOR (1)'])).toBe(false);
  });

  it('interpola entre leituras e projeta depois da última', () => {
    const c = kmCurve([{ day: '2026-10-01', km: 1000 }, { day: '2026-10-03', km: 1400 }], 100, '2026-10-01', '2026-10-05');
    expect(c).toEqual([1000, 1200, 1400, 1500, 1600]);
    // Carro parado há muito tempo não é projetado.
    expect(kmCurve([{ day: '2026-08-01', km: 1000 }], 100, '2026-08-01', '2026-08-03', '2026-09-01')).toEqual([1000, null, null]);
  });

  it('casa um a um: no prazo, com atraso e sem execução', () => {
    const w = windowsBetween([I, A], 7000, 23000); // 7.500, 15.000, 22.500
    const m = matchWindows(w, [
      { day: 10, km: 7600, source: 'ficha' },
      { day: 11, km: 7700, source: 'ficha' }, // segunda ficha da mesma janela: sobra
      { day: 40, km: 16500, source: 'ficha' }, // depois da tolerância da A, antes da I seguinte
    ]);
    expect(m.get(0)).toMatchObject({ serviceDay: 10, late: false });
    expect(m.get(1)).toMatchObject({ serviceDay: 40, late: true });
    expect(m.has(2)).toBe(false);
    expect(m.size).toBe(2);
  });

  it('vencimento pelas leituras; status no prazo, com atraso, vencida e pendente', () => {
    // 250 km/dia: +7.500 a cada 30 dias.
    const readings = daily('2026-07-04', '2026-11-15', 247500, 250);
    const due = (km: number) => dayOf(dayNum('2026-07-04') + Math.ceil((km - 247500) / 250));
    const out = computePreventiveBurndown({
      month: '2026-11',
      today: '2026-11-16',
      vehicles: [car({ readings, avgDailyKm: 250 }), car({ id: 'v2', code: '002', readings, avgDailyKm: 250 })],
      services: [
        // v1: janela de 277.500 (vence em 01/11) feita no prazo em 01/11
        { vehicleId: 'v1', day: due(277500), source: 'ficha' },
        // v2: a mesma janela feita com atraso (km 279.000 > 278.500)
        { vehicleId: 'v2', day: dayOf(dayNum(due(277500)) + 7), source: 'os' },
      ],
    });
    expect(due(277500)).toBe('2026-11-01');
    // Por carro: 277.500 (01/11) e 285.000 (projetada, 01/12 — fora do mês).
    expect(out.kpis).toMatchObject({ planned: 2, executed: 2, executedOnTime: 1, executedLate: 1, overdue: 0, pending: 0 });
    const v2 = out.items.find((it) => it.vehicleId === 'v2')!;
    expect(v2).toMatchObject({ status: 'late', source: 'os', executedAt: '2026-11-08', packageName: 'Inspeção I' });
  });

  it('projeta o vencimento no fim do mês corrente e separa vencida de pendente', () => {
    const readings = daily('2026-07-10', '2026-11-10', 250000, 250);
    const out = computePreventiveBurndown({ month: '2026-11', today: '2026-11-11', vehicles: [car({ readings, avgDailyKm: 250 })], services: [] });
    // 250.000 em 10/07 → 277.500 em 28/10; 285.000 em 27/11 (projeção)
    expect(out.items.map((it) => [it.triggerKm, it.dueDate, it.status])).toEqual([[285000, '2026-11-27', 'pending']]);
    const closed = computePreventiveBurndown({ month: '2026-10', today: '2026-11-11', vehicles: [car({ readings, avgDailyKm: 250 })], services: [] });
    expect(closed.items.map((it) => [it.triggerKm, it.dueDate, it.status])).toEqual([[277500, '2026-10-28', 'overdue']]);
  });

  it('a antecipada antes do mês entra no dia 1 do burndown', () => {
    // 268.500 em 01/07 a 250 km/dia: a Inspeção I de 292.500 vence em 05/10; feita em 29/09 com 290.750 km.
    const readings = daily('2026-07-01', '2026-11-30', 268500, 250);
    const early = '2026-09-29';
    const out = computePreventiveBurndown({
      month: '2026-10',
      today: '2026-12-01',
      vehicles: [car({ readings, avgDailyKm: 250 })],
      services: [{ vehicleId: 'v1', day: early, source: 'ficha' }],
    });
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({ triggerKm: 292500, packageName: 'Inspeção I', status: 'done', dueDate: '2026-10-05', executedAt: early, executedKm: 290750 });
    expect(out.series[0]).toMatchObject({ day: '2026-10-01', executedDay: 1, remaining: 0 });
  });

  it('série: um ponto por dia, ideal até zero, restante nulo no futuro', () => {
    const readings = daily('2026-07-01', '2026-11-10', 270000, 250);
    const out = computePreventiveBurndown({ month: '2026-11', today: '2026-11-10', vehicles: [car({ readings, avgDailyKm: 250 })], services: [] });
    expect(out.series).toHaveLength(30);
    expect(out.series[29]).toMatchObject({ day: '2026-11-30', idealRemaining: 0, remaining: null });
    expect(out.series[9]!.remaining).toBe(out.kpis.planned);
    expect(out.series[10]!.remaining).toBeNull();
    expect(out.series[29]!.dueCumulative).toBe(out.kpis.planned);
    expect(out.asOf).toBe('2026-11-10');
  });
});
