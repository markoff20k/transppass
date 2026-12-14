import { preventiveBurndownQuerySchema } from '@app/shared';
import {
  brtDay,
  computePreventiveBurndown,
  dayNum,
  dayOf,
  isWindowFicha,
  kmCurve,
  matchWindows,
  nearToleranceWindows,
  preventiveRangeWindows,
  windowsBetween,
  type BurndownPackage,
  type BurndownVehicle,
} from './preventive-burndown';

// Plano diesel do IT.MAN-01: I a cada 15.000 a partir de 7.500, A a cada 30.000 a partir de 15.000.
const I: BurndownPackage = { id: 'pkg-i', name: 'Inspeção I', intervalKm: 15000, offsetKm: 7500, toleranceKm: 1000, toleranceBelowKm: 2000 };
const A: BurndownPackage = { id: 'pkg-a', name: 'Revisão A', intervalKm: 30000, offsetKm: 15000, toleranceKm: 1000, toleranceBelowKm: 2000 };
const B: BurndownPackage = { id: 'pkg-b', name: 'Revisão B', intervalKm: 120000, offsetKm: 30000, toleranceKm: 1000, toleranceBelowKm: 2000 };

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
    // Ano fora de 20xx abriria séculos de histórico.
    expect(preventiveBurndownQuerySchema.safeParse({ month: '0026-10' }).success).toBe(false);
    expect(preventiveBurndownQuerySchema.safeParse({ package: 'x'.repeat(120) }).success).toBe(true);
    expect(preventiveBurndownQuerySchema.safeParse({ package: 'x'.repeat(121) }).success).toBe(false);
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
    expect(out.items.filter((it) => !it.carried).map((it) => [it.triggerKm, it.dueDate, it.status])).toEqual([[285000, '2026-11-27', 'pending']]);
    const closed = computePreventiveBurndown({ month: '2026-10', today: '2026-11-11', vehicles: [car({ readings, avgDailyKm: 250 })], services: [] });
    // A Revisão B de 270.000 (28/09) chega a outubro sem serviço: herdada, fora das planejadas.
    expect(closed.items.filter((it) => !it.carried).map((it) => [it.triggerKm, it.dueDate, it.status])).toEqual([[277500, '2026-10-28', 'overdue']]);
    expect(closed.items.filter((it) => it.carried).map((it) => it.triggerKm)).toEqual([270000]);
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

  it('aderência até hoje: só as janelas já vencidas entram na conta', () => {
    // v1: 277.500 vence em 01/11 (feita). v2: 3.750 km atrás, vence em 16/11 (ainda não venceu no dia 10).
    const r1 = daily('2026-07-04', '2026-11-10', 247500, 250);
    const r2 = daily('2026-07-04', '2026-11-10', 243750, 250);
    const out = computePreventiveBurndown({
      month: '2026-11',
      today: '2026-11-11',
      vehicles: [car({ readings: r1, avgDailyKm: 250 }), car({ id: 'v2', code: '002', ccoPrefix: '81002', readings: r2, avgDailyKm: 250 })],
      services: [{ vehicleId: 'v1', day: '2026-11-01', source: 'ficha' }],
    });
    expect(out.kpis).toMatchObject({ planned: 2, executed: 1, pending: 1, adherence: 50, dueToDate: 1, executedToDate: 1, adherenceToDate: 100 });
    expect(out.closed).toBe(false);
    // No mês fechado as duas contas são a mesma.
    const closed = computePreventiveBurndown({
      month: '2026-11',
      today: '2026-12-02',
      vehicles: [car({ readings: r1, avgDailyKm: 250 }), car({ id: 'v2', code: '002', ccoPrefix: '81002', readings: r2, avgDailyKm: 250 })],
      services: [{ vehicleId: 'v1', day: '2026-11-01', source: 'ficha' }],
    });
    expect(closed.closed).toBe(true);
    expect(closed.kpis.adherenceToDate).toBe(closed.kpis.adherence);
    expect(closed.kpis.dueToDate).toBe(closed.kpis.planned);
  });

  it('feita depois da virada: vencida no mês de origem e herdada abatida no mês seguinte', () => {
    // 250.000 em 10/07 a 250 km/dia: a Inspeção I de 277.500 vence em 28/10; serviço em 03/11 com 278.750 km (atraso).
    const readings = daily('2026-07-10', '2026-11-10', 250000, 250);
    const services = [{ vehicleId: 'v1', day: '2026-11-03', source: 'ficha' as const }];
    const vehicles = [car({ readings, avgDailyKm: 250 })];
    const oct = computePreventiveBurndown({ month: '2026-10', today: '2026-11-11', vehicles, services });
    const own = oct.items.filter((it) => !it.carried);
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ triggerKm: 277500, status: 'overdue', carried: false, executedAfterClose: true, executedAt: '2026-11-03' });
    expect(oct.kpis).toMatchObject({ planned: 1, executed: 0, overdue: 1, adherence: 0 });

    const nov = computePreventiveBurndown({ month: '2026-11', today: '2026-11-11', vehicles, services });
    const carried = nov.items.filter((it) => it.carried);
    expect(carried).toHaveLength(1);
    expect(carried[0]).toMatchObject({ triggerKm: 277500, status: 'late', executedAt: '2026-11-03', executedAfterClose: false });
    // A herdada não entra nas planejadas nem na aderência do mês.
    expect(nov.kpis).toMatchObject({ planned: 1, executed: 0, carried: 1, carriedExecuted: 1, carriedOpen: 0 });
    expect(nov.series.every((p) => p.executedDay === 0)).toBe(true);
  });

  it('período de vários meses: soma as janelas do período e os meses fecham com o total', () => {
    // Mesma conta do caso acima: a 277.500 vence em 28/10 e é feita em 03/11, dentro do período out–nov.
    const readings = daily('2026-07-10', '2026-11-10', 250000, 250);
    const services = [{ vehicleId: 'v1', day: '2026-11-03', source: 'ficha' as const }];
    const vehicles = [car({ readings, avgDailyKm: 250 })];
    const both = computePreventiveBurndown({ month: '2026-11', fromMonth: '2026-10', today: '2026-11-11', vehicles, services });
    expect(both).toMatchObject({ range: true, fromMonth: '2026-10', month: '2026-11', from: '2026-10-01', to: '2026-11-30', series: [] });
    const oct = computePreventiveBurndown({ month: '2026-10', today: '2026-11-11', vehicles, services });
    const nov = computePreventiveBurndown({ month: '2026-11', today: '2026-11-11', vehicles, services });
    // As planejadas do período são as de outubro mais as de novembro; a de outubro feita em novembro conta como executada.
    expect(both.kpis.planned).toBe(oct.kpis.planned + nov.kpis.planned);
    expect(both.items.find((it) => it.triggerKm === 277500)).toMatchObject({ status: 'late', carried: false });
    expect(both.history.map((m) => m.month)).toEqual(['2026-10', '2026-11']);
    expect(both.history.reduce((s, m) => s + m.planned, 0)).toBe(both.kpis.planned);
    expect(both.history.reduce((s, m) => s + m.executed, 0)).toBe(both.kpis.executed);
    expect(both.history[0]).toMatchObject({ planned: 1, executed: 1, overdue: 0, partial: false });
    // Cada mês do período tem as mesmas planejadas do cartão do mês; "dentro do mês" é o executado que ele mostra.
    expect(both.history.map((m) => [m.planned, m.executedInMonth])).toEqual([[oct.kpis.planned, oct.kpis.executed], [nov.kpis.planned, nov.kpis.executed]]);
    // A aderência e as atrasadas de cada mês são as do cartão do mês: a de outubro feita em novembro não melhora outubro.
    expect(both.history.map((m) => [m.adherence, m.overdueInMonth])).toEqual([[oct.kpis.adherenceToDate, oct.kpis.overdue], [nov.kpis.adherenceToDate, nov.kpis.overdue]]);
    expect(both.history[0]?.adherence).toBe(0);
    // A aderência do período usa a régua das barras: feitas dentro do mês ÷ vencidas, somadas mês a mês.
    // A de outubro feita em novembro segue em `executed`, mas não sobe a aderência acima dos meses.
    expect(both.kpis.dueToDate).toBe(oct.kpis.dueToDate + nov.kpis.dueToDate);
    expect(both.kpis.executedToDate).toBe(oct.kpis.executedToDate + nov.kpis.executedToDate);
    expect(both.kpis.adherenceToDate ?? 0).toBeLessThanOrEqual(Math.max(...both.history.map((m) => m.adherence ?? 0)));
    // Mês só (sem fromMonth, ou fromMonth igual): o burndown de sempre.
    const single = computePreventiveBurndown({ month: '2026-11', fromMonth: '2026-11', today: '2026-11-11', vehicles, services });
    expect(single).toMatchObject({ range: false, fromMonth: '2026-11' });
    expect(single.series.length).toBe(30);
  });

  it('período mais longo que o limite começa no limite', () => {
    const out = computePreventiveBurndown({ month: '2026-12', fromMonth: '2023-01', today: '2026-12-07', vehicles: [], services: [] });
    expect(out.fromMonth).toBe('2025-01');
    expect(out.history).toHaveLength(24);
  });

  it('herdada sem serviço sai do saldo quando o carro entra na faixa da janela seguinte', () => {
    // 277.500 vence em 28/10 e fica sem serviço; a faixa da 285.000 (283.000) chega em 19/11.
    const readings = daily('2026-07-10', '2026-12-10', 250000, 250);
    const vehicles = [car({ readings, avgDailyKm: 250 })];
    const nov = computePreventiveBurndown({ month: '2026-11', today: '2026-11-11', vehicles: [car({ readings: readings.filter((r) => r.day <= '2026-11-10'), avgDailyKm: 250 })], services: [] });
    expect(nov.items.filter((it) => it.carried).map((it) => [it.triggerKm, it.status, it.superseded])).toEqual([[277500, 'overdue', false]]);
    expect(nov.kpis).toMatchObject({ carried: 1, carriedOpen: 1 });
    // Em dezembro a 277.500 já foi alcançada pela seguinte (19/11): some. A 285.000 (27/11) entra como herdada.
    const dec = computePreventiveBurndown({ month: '2026-12', today: '2026-12-11', vehicles, services: [] });
    expect(dec.items.filter((it) => it.carried).map((it) => it.triggerKm)).toEqual([285000]);
  });

  it('km além do limite da tolerância e janela já alcançada pela seguinte', () => {
    // 277.500 vence em 28/10; limite 278.500. Em 11/11 o km (leitura de 10/11 + média) é 281.000.
    const readings = daily('2026-07-10', '2026-11-10', 250000, 250);
    const out = computePreventiveBurndown({
      month: '2026-10',
      today: '2026-11-11',
      vehicles: [car({ readings, avgDailyKm: 250, status: 'AVAILABLE', schedule: { id: 's1', status: 'PLANNED' } })],
      services: [],
    });
    expect(out.items.find((it) => !it.carried)).toMatchObject({ limitKm: 278500, kmPastLimit: 2500, superseded: false, vehicleStatus: 'AVAILABLE', scheduleId: 's1', scheduleStatus: 'PLANNED', packageId: 'pkg-i' });
    // Dias depois o carro passa de 283.000 (faixa da Revisão A de 285.000): a janela não tem mais como ser feita.
    const later = computePreventiveBurndown({ month: '2026-10', today: '2026-11-25', vehicles: [car({ readings: daily('2026-07-10', '2026-11-24', 250000, 250), avgDailyKm: 250 })], services: [] });
    expect(later.items.find((it) => !it.carried)).toMatchObject({ triggerKm: 277500, superseded: true });
  });

  it('recorte por lote, pela frota e por pacote: os recortes somam o total', () => {
    const r1 = daily('2026-07-04', '2026-11-30', 247500, 250); // 277.500 (I) em 01/11
    const r2 = daily('2026-07-04', '2026-11-30', 255000, 250); // 285.000 (A) em 01/11
    const vehicles = [car({ lot: 'AR9', readings: r1, avgDailyKm: 250 }), car({ id: 'v2', code: '002', ccoPrefix: '81002', lot: 'E8', readings: r2, avgDailyKm: 250 })];
    const services = [{ vehicleId: 'v1', day: '2026-11-01', source: 'ficha' as const }];
    const base = { month: '2026-11', today: '2026-12-02', vehicles, services };
    const all = computePreventiveBurndown(base);
    const l80 = computePreventiveBurndown({ ...base, lot: '80' });
    const l81 = computePreventiveBurndown({ ...base, lot: '81' });
    expect(all.kpis.planned).toBeGreaterThan(1);
    expect(l80.kpis.planned + l81.kpis.planned).toBe(all.kpis.planned);
    expect(l80.items.every((it) => it.ccoPrefix?.startsWith('80'))).toBe(true);
    expect(l80.filter).toEqual({ lot: '80', package: null, group: null });
    // Os recortes por lote vêm do lote do cadastro (AR9 = 80, E8 = 81 aqui).
    expect(all.breakdown.lots.map((s) => [s.key, s.planned])).toEqual([['AR9', l80.kpis.planned], ['E8', l81.kpis.planned]]);
    expect(all.breakdown.lots[0]!.adherence).toBe(l80.kpis.adherenceToDate);
    // O recorte da frota (já resolvido em carros) dá o mesmo que o lote, e devolve o pedido em `filter`.
    const e8 = computePreventiveBurndown({ ...base, group: { lots: ['E8'] }, vehicleIds: new Set(['v2']) });
    expect(e8.kpis).toEqual(l81.kpis);
    expect(e8.filter).toEqual({ lot: null, package: null, group: { lots: ['E8'] } });
    expect(e8.breakdown).toEqual(all.breakdown);
    // Recorte sem carro: nada planejado (nunca o número da frota).
    expect(computePreventiveBurndown({ ...base, group: { lots: ['X'] }, vehicleIds: new Set() }).kpis.planned).toBe(0);
    const onlyA = computePreventiveBurndown({ ...base, package: 'Revisão A' });
    expect(onlyA.items.length).toBeGreaterThan(0);
    expect(onlyA.items.every((it) => it.packageName === 'Revisão A')).toBe(true);
    expect(onlyA.kpis.planned).toBe(all.breakdown.packages.find((s) => s.key === 'Revisão A')!.planned);
    expect(all.breakdown.packages.reduce((s, p) => s + p.planned, 0)).toBe(all.kpis.planned);
    // A lista do seletor e os recortes não mudam com o recorte pedido.
    expect(onlyA.packages).toEqual(all.packages);
    expect(l80.breakdown).toEqual(all.breakdown);
  });

  it('preventiva adiantada antes do corte do histórico fecha a janela que vence depois dele', () => {
    // Carro lento (40 km/dia): 22.500 vence em 08/07, dentro do histórico de outubro (desde 03/06).
    // A ficha é de 01/06 (21.000 km, adiantada): fora do histórico, dentro da folga do casamento.
    const readings = daily('2026-04-01', '2026-10-15', 18600, 40);
    const vehicles = [car({ readings, avgDailyKm: 40 })];
    const without = computePreventiveBurndown({ month: '2026-10', today: '2026-10-15', vehicles, services: [] });
    expect(without.items.filter((it) => it.carried).map((it) => it.triggerKm)).toEqual([22500]);
    const served = computePreventiveBurndown({ month: '2026-10', today: '2026-10-15', vehicles, services: [{ vehicleId: 'v1', day: '2026-06-01', source: 'ficha' }] });
    expect(served.kpis).toMatchObject({ carried: 0, carriedOpen: 0 });
    // No sininho também (faixa larga só para a janela de 22.500 caber nela com o carro em 26.480).
    expect(nearToleranceWindows({ today: '2026-10-15', vehicles, services: [] }, 4000, 7, 4000).map((w) => w.triggerKm)).toEqual([22500]);
    expect(nearToleranceWindows({ today: '2026-10-15', vehicles, services: [{ vehicleId: 'v1', day: '2026-06-01', source: 'ficha' }] }, 4000, 7, 4000)).toEqual([]);
  });

  it('sem média diária e sem leitura hoje, o km de agora é o último lido', () => {
    // 22.500 alcançado em 05/10; última leitura em 10/10 com 23.000 (limite 23.500).
    const readings = daily('2026-08-01', '2026-10-10', 16000, 100);
    const out = computePreventiveBurndown({ month: '2026-10', today: '2026-10-15', vehicles: [car({ readings, avgDailyKm: null })], services: [] });
    expect(out.items.find((it) => it.triggerKm === 22500)).toMatchObject({ status: 'overdue', kmPastLimit: -500, superseded: false });
  });

  it('vencimento projetado com o km parado abaixo do gatilho: excesso desconhecido', () => {
    // Última leitura em 20/10 com 18.000; a média leva o gatilho 22.500 para 07/11, mas o carro não foi mais lido.
    const readings = daily('2026-08-01', '2026-10-20', 18000 - 80 * 250, 250);
    const out = computePreventiveBurndown({ month: '2026-11', today: '2026-12-04', vehicles: [car({ readings, avgDailyKm: 250 })], services: [] });
    expect(out.items.find((it) => it.triggerKm === 22500)).toMatchObject({ status: 'overdue', dueDate: '2026-11-07', kmPastLimit: null, superseded: false });
  });

  it('memória da evolução: mesmos números, meses anteriores contados uma vez', () => {
    const readings = daily('2026-03-01', '2026-11-10', 200000, 250);
    const base = { month: '2026-11', today: '2026-11-11', vehicles: [car({ readings, avgDailyKm: 250 })], services: [{ vehicleId: 'v1', day: '2026-09-01', source: 'ficha' as const }] };
    const plain = computePreventiveBurndown(base);
    const memo = new Map<string, unknown>();
    expect(computePreventiveBurndown({ ...base, memo }).history).toEqual(plain.history);
    expect(memo.size).toBe(5);
    expect(computePreventiveBurndown({ ...base, memo, lot: '81' }).history.every((h) => h.planned === 0)).toBe(true);
    expect(computePreventiveBurndown({ ...base, memo }).history).toEqual(plain.history);
    expect(memo.size).toBe(5);
  });

  it('evolução: seis meses, o último igual ao cartão e cada mês igual a ele mesmo como cartão', () => {
    const readings = daily('2026-03-01', '2026-11-10', 200000, 250);
    const vehicles = [car({ readings, avgDailyKm: 250 })];
    const services = [{ vehicleId: 'v1', day: '2026-09-01', source: 'ficha' as const }];
    const nov = computePreventiveBurndown({ month: '2026-11', today: '2026-11-11', vehicles, services, goal: 85 });
    expect(nov.goal).toBe(85);
    expect(nov.history.map((h) => h.month)).toEqual(['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11']);
    const last = nov.history[5]!;
    expect(last).toMatchObject({ planned: nov.kpis.planned, executed: nov.kpis.executed, overdue: nov.kpis.overdue, adherence: nov.kpis.adherenceToDate, partial: true });
    for (const h of nov.history.slice(0, 5)) {
      const own = computePreventiveBurndown({ month: h.month, today: '2026-11-11', vehicles, services });
      expect(h).toEqual({ month: h.month, planned: own.kpis.planned, executed: own.kpis.executed, overdue: own.kpis.overdue, adherence: own.kpis.adherenceToDate, partial: false });
    }
    expect(nov.history.some((h) => h.executed > 0)).toBe(true);
  });

  it('próximos 7 dias: sem serviço, de hoje a +7, mesmo já no mês seguinte', () => {
    // 285.000 projetada para 27/11 (mês corrente) e, com outro carro, para 02/12 (mês seguinte).
    const r1 = daily('2026-07-10', '2026-11-24', 250000, 250);
    const r2 = daily('2026-07-10', '2026-11-24', 248750, 250);
    const out = computePreventiveBurndown({
      month: '2026-11',
      today: '2026-11-25',
      vehicles: [car({ readings: r1, avgDailyKm: 250 }), car({ id: 'v2', code: '002', readings: r2, avgDailyKm: 250 })],
      services: [],
    });
    expect(out.upcoming.map((it) => [it.vehicleCode, it.triggerKm, it.dueDate, it.status])).toEqual([
      ['001', 285000, '2026-11-27', 'pending'],
      ['002', 285000, '2026-12-02', 'pending'],
    ]);
    expect(out.kpis.upcoming).toBe(2);
    // A do mês seguinte não entra nas planejadas de novembro.
    expect(out.items.some((it) => it.vehicleCode === '002' && it.triggerKm === 285000)).toBe(false);
    // Fora do mês em curso não há "próximos dias".
    const closed = computePreventiveBurndown({ month: '2026-10', today: '2026-11-25', vehicles: [car({ readings: r1, avgDailyKm: 250 })], services: [] });
    expect(closed.upcoming).toEqual([]);
  });

  it('faixa da preventiva: da tolerância de baixo ao limite, depois vencida, até a janela seguinte', () => {
    // 277.500 vence em 28/10; faixa de 275.500 (20/10) a 278.500 (01/11); a seguinte começa em 283.000 (19/11).
    const upTo = (day: string) => [car({ readings: daily('2026-07-10', day, 250000, 250), avgDailyKm: 250 })];
    // A janela anterior (270.000, em 28/09) foi feita no dia: sem isso ela seguiria vencida até 20/10.
    const before = { vehicleId: 'v1', day: '2026-09-28', source: 'ficha' as const };
    const at = (today: string, last: string, services: { vehicleId: string; day: string; source: 'ficha' }[] = [before]) =>
      preventiveRangeWindows({ today, vehicles: upTo(last), services });
    expect(at('2026-10-19', '2026-10-18')).toEqual([]);
    expect(at('2026-10-19', '2026-10-18', [])[0]).toMatchObject({ band: 'overdue', triggerKm: 270000, packageName: 'Revisão B', kmToLimit: -4250 });
    expect(at('2026-10-21', '2026-10-20')[0]).toMatchObject({
      vehicleCode: '001',
      packageName: 'Inspeção I',
      triggerKm: 277500,
      lowerKm: 275500,
      upperKm: 278500,
      kmNow: 275750,
      kmDay: '2026-10-20',
      kmStale: false,
      kmToTrigger: 1750,
      kmToLimit: 2750,
      band: 'opportunity',
      limitDay: '2026-11-01',
    });
    expect(at('2026-10-27', '2026-10-26')[0]).toMatchObject({ band: 'due', kmToTrigger: 250 });
    expect(at('2026-10-31', '2026-10-30')[0]).toMatchObject({ band: 'limit', kmToTrigger: -750, kmToLimit: 250, limitDay: '2026-11-01' });
    expect(at('2026-11-03', '2026-11-02')[0]).toMatchObject({ band: 'overdue', triggerKm: 277500, kmToLimit: -500, limitDay: null });
    // Entrou na faixa da janela seguinte: a linha passa a ser a dela.
    expect(at('2026-11-20', '2026-11-19')[0]).toMatchObject({ band: 'opportunity', triggerKm: 285000, packageName: 'Revisão A' });
    // Serviço dentro da faixa: sai da lista.
    expect(at('2026-10-27', '2026-10-26', [before, { vehicleId: 'v1', day: '2026-10-25', source: 'ficha' }])).toEqual([]);
  });

  it('faixa da preventiva: sem leitura recente vale o último km lido, sem projetar', () => {
    // Última leitura em 26/10 com 277.000; em 10/11 a média levaria o carro a 280.750 (vencida).
    const vehicles = [car({ readings: daily('2026-07-10', '2026-10-26', 250000, 250), avgDailyKm: 250 })];
    const out = preventiveRangeWindows({ today: '2026-11-10', vehicles, services: [] });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kmNow: 277000, kmDay: '2026-10-26', kmStale: true, band: 'due', kmToTrigger: 500, limitDay: null });
  });

  it('faixa da preventiva: gatilho já alcançado na primeira leitura não entra', () => {
    // Primeira leitura já em 278.000: não dá para saber se a de 277.500 foi feita antes.
    const vehicles = [car({ readings: daily('2026-10-20', '2026-10-26', 278000, 10), avgDailyKm: 10 })];
    expect(preventiveRangeWindows({ today: '2026-10-27', vehicles, services: [] })).toEqual([]);
  });

  it('sininho: carro a 500 km do limite da tolerância, antes ou depois dele', () => {
    // 277.500 vence em 28/10; limite 278.500; aviso a partir de 278.000 (30/10).
    const upTo = (day: string) => [car({ readings: daily('2026-07-10', day, 250000, 250), avgDailyKm: 250 })];
    expect(nearToleranceWindows({ today: '2026-10-29', vehicles: upTo('2026-10-28'), services: [] })).toEqual([]);
    const near = nearToleranceWindows({ today: '2026-10-31', vehicles: upTo('2026-10-30'), services: [] });
    expect(near).toHaveLength(1);
    expect(near[0]).toMatchObject({ vehicleCode: '001', packageName: 'Inspeção I', triggerKm: 277500, limitKm: 278500, kmNow: 278250, kmPastLimit: -250, since: '2026-10-30' });
    const past = nearToleranceWindows({ today: '2026-11-03', vehicles: upTo('2026-11-02'), services: [] });
    expect(past[0]).toMatchObject({ triggerKm: 277500, kmPastLimit: 500, since: '2026-10-30' });
    // Com o serviço casado, sai.
    expect(nearToleranceWindows({ today: '2026-11-03', vehicles: upTo('2026-11-02'), services: [{ vehicleId: 'v1', day: '2026-11-02', source: 'os' }] })).toEqual([]);
    // Mais de 500 km além do limite: é vencida no cartão, não aviso.
    expect(nearToleranceWindows({ today: '2026-11-05', vehicles: upTo('2026-11-04'), services: [] })).toEqual([]);
    // Sem limite de km além, vale até a faixa da janela seguinte (283.000 em 19/11).
    expect(nearToleranceWindows({ today: '2026-11-05', vehicles: upTo('2026-11-04'), services: [] }, 500, 7, Infinity)).toHaveLength(1);
    expect(nearToleranceWindows({ today: '2026-11-20', vehicles: upTo('2026-11-19'), services: [] }, 500, 7, Infinity)).toEqual([]);
    // Tolerância menor que a faixa de aviso: avisa antes de alcançar o gatilho, mesmo sem projeção de km.
    const tight: BurndownPackage = { ...I, toleranceKm: 200 };
    const before = nearToleranceWindows({ today: '2026-10-25', vehicles: [car({ packages: [tight], readings: daily('2026-08-01', '2026-10-25', 277300 - 85 * 250, 250), avgDailyKm: null })], services: [] });
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ triggerKm: 277500, limitKm: 277700, kmNow: 277300, kmPastLimit: -400, since: '2026-10-25' });
    // Janela sem serviço vencida em 10/07, mais de 120 dias antes de dezembro: o carro quase parado segue no aviso depois da virada.
    const slow = [
      ...daily('2026-06-25', '2026-07-20', 277500 - 15 * 30, 30),
      { day: '2026-11-30', km: 278700 },
      { day: '2026-12-03', km: 278700 },
    ];
    const old = (today: string) => nearToleranceWindows({ today, vehicles: [car({ readings: slow, avgDailyKm: null })], services: [] });
    expect(old('2026-11-30')[0]).toMatchObject({ triggerKm: 277500, kmPastLimit: 200 });
    expect(old('2026-12-03')[0]).toMatchObject({ triggerKm: 277500, kmPastLimit: 200 });
    // Km lido há mais de 7 dias: o projetado não abre aviso.
    expect(nearToleranceWindows({ today: '2026-11-03', vehicles: upTo('2026-10-25'), services: [] })).toEqual([]);
  });
});
