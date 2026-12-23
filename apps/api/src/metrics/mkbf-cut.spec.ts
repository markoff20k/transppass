/* eslint-disable @typescript-eslint/no-explicit-any */
import 'reflect-metadata';
import { BREAKDOWN_WHERE, fichasThrough, lastFullFichaDay, mkbfEnd, mkbfThrough, mkbfThroughOf } from '../dashboard/km-through';
import { DashboardService } from '../dashboard/dashboard.service';
import { WidgetsService } from '../dashboard/widgets.service';
import { BoardService, readingMatchesTotals } from './board.service';
import { MetricsService } from './metrics.service';

/**
 * A conta do MKBF e das Quebras (defeitos 2, 4 e 5): o cartão do Dashboard, o "MKBF do mês" da
 * seção Agora e o quadro do mês da tela Indicadores dão o mesmo número, que termina no último dia
 * com km e com fichas de quebra, só de carro da frota e sem ficha cancelada.
 *
 * A base de mentira repete o retrato da base de QA em 23/12/2026: km até 19/12, fichas de quebra
 * completas até 09/12, quatro fichas soltas em 10/12 (o dia veio pela metade na remessa) e eventos
 * registrados no próprio sistema em 11/12.
 */

const at = (iso: string, hour = 10) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, hour, 0, 0, 0);
};
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (day: string, n: number) => {
  const d = at(day);
  d.setDate(d.getDate() + n);
  return iso(d);
};
const daysOf = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
};

interface Ev {
  reportedAt: Date;
  isUnscheduledReturn: boolean;
  isImported: boolean;
  status: string;
  vehicleId: string;
  ccoDefect: string | null;
}
interface Reading {
  readAt: Date;
  deltaKm: number;
  status: string;
  vehicleId: string;
}

const APPLICATION: Record<string, string> = { frota: 'FROTA', treino: 'TREINAMENTO' };

/** O `where` do Prisma, só com os campos que a conta usa. Campo desconhecido derruba o teste. */
function matches(row: Record<string, any>, where: Record<string, any> = {}, dateKey = 'reportedAt'): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (key === dateKey) {
      const t = (row[dateKey] as Date).getTime();
      if (cond.gte && t < cond.gte.getTime()) return false;
      if (cond.gt && t <= cond.gt.getTime()) return false;
      if (cond.lte && t > cond.lte.getTime()) return false;
      if (cond.lt && t >= cond.lt.getTime()) return false;
    } else if (key === 'vehicle') {
      if (cond.application && APPLICATION[row.vehicleId] !== cond.application) return false;
    } else if (key === 'vehicleId') {
      if (typeof cond === 'string' ? row.vehicleId !== cond : !cond.in.includes(row.vehicleId)) return false;
    } else if (key === 'status') {
      if (cond.not !== undefined && row.status === cond.not) return false;
    } else if (key === 'deltaKm') {
      if (cond.gt !== undefined && !(row.deltaKm > cond.gt)) return false;
    } else if (key === 'isUnscheduledReturn' || key === 'isImported') {
      if (row[key] !== cond) return false;
    } else {
      throw new Error(`where não previsto no teste: ${key}`);
    }
  }
  return true;
}

function fakePrisma(events: Ev[], readings: Reading[]) {
  const byDate = <T>(rows: T[], key: keyof T, dir: 'asc' | 'desc') => [...rows].sort((a, b) => ((a[key] as Date).getTime() - (b[key] as Date).getTime()) * (dir === 'asc' ? 1 : -1));
  const dirOf = (args: any, key: string): 'asc' | 'desc' => args?.orderBy?.[key] ?? 'asc';
  const none = { findMany: async () => [], findFirst: async () => null, findUnique: async () => null, groupBy: async () => [], aggregate: async () => ({ _max: {}, _min: {}, _sum: {} }), count: async () => 0 };
  return {
    failureEvent: {
      findMany: async (args: any) => events.filter((e) => matches(e, args?.where)),
      findFirst: async (args: any) => byDate(events.filter((e) => matches(e, args?.where)), 'reportedAt', dirOf(args, 'reportedAt'))[0] ?? null,
      count: async (args: any) => events.filter((e) => matches(e, args?.where)).length,
      aggregate: async (args: any) => ({ _max: { reportedAt: byDate(events.filter((e) => matches(e, args?.where)), 'reportedAt', 'desc')[0]?.reportedAt ?? null } }),
    },
    odometerReading: {
      findMany: async (args: any) => readings.filter((r) => matches(r, args?.where, 'readAt')),
      findFirst: async (args: any) => byDate(readings.filter((r) => matches(r, args?.where, 'readAt')), 'readAt', dirOf(args, 'readAt'))[0] ?? null,
      aggregate: async (args: any) => ({ _sum: { deltaKm: readings.filter((r) => matches(r, args?.where, 'readAt')).reduce((s, r) => s + r.deltaKm, 0) } }),
    },
    vehicleLineDay: none,
    lineTripDay: none,
    vehicle: none,
    appSetting: none,
    aiReading: none,
    $queryRaw: async () => [],
  };
}

const ficha = (day: string, over: Partial<Ev> = {}): Ev => ({ reportedAt: at(day), isUnscheduledReturn: true, isImported: true, status: 'CLOSED', vehicleId: 'frota', ccoDefect: 'Mecânica', ...over });

function qaLikeBase() {
  const events: Ev[] = [];
  // Novembro inteiro e 01 a 09/12: 20 fichas de quebra por dia (a remessa completa).
  for (const d of daysOf('2026-11-01', '2026-12-09')) for (let i = 0; i < 20; i += 1) events.push(ficha(d));
  // 10/12 veio pela metade na remessa: 4 fichas num dia que tem 20.
  for (let i = 0; i < 4; i += 1) events.push(ficha('2026-12-10'));
  // Eventos registrados no próprio sistema depois da remessa: não dizem que as fichas chegaram.
  for (let i = 0; i < 3; i += 1) events.push(ficha('2026-12-11', { isImported: false, status: 'IN_MAINTENANCE' }));
  // Defeito 5: carro de treinamento e ficha cancelada, dentro do período, não são quebra da frota.
  events.push(ficha('2026-12-05', { vehicleId: 'treino' }));
  events.push(ficha('2026-12-06', { status: 'CANCELLED' }));
  // Ocorrência importada que não é quebra.
  events.push(ficha('2026-12-07', { isUnscheduledReturn: false }));
  const readings: Reading[] = [];
  // 1.000 km por dia da frota até 19/12; o carro de treinamento também roda e não entra.
  for (const d of daysOf('2026-11-01', '2026-12-19')) {
    readings.push({ readAt: at(d, 23), deltaKm: 1000, status: 'VALID', vehicleId: 'frota' });
    readings.push({ readAt: at(d, 23), deltaKm: 500, status: 'VALID', vehicleId: 'treino' });
  }
  return { events, readings };
}

function build() {
  const { events, readings } = qaLikeBase();
  const prisma = fakePrisma(events, readings);
  const metrics = new MetricsService(prisma as never, {} as never);
  const consumption = { fleet: jest.fn().mockRejectedValue(new Error('sem consumo no teste')) };
  const board = new BoardService(prisma as never, consumption as never);
  const availability = { lastDay: async () => null, bounds: async () => ({ first: null, last: null }), summary: async () => ({ days: 0 }), days: async () => [] };
  const dashboard = new DashboardService(prisma as never, metrics, {} as never, board, availability as never);
  const widgets = new WidgetsService(prisma as never, metrics, board, consumption as never, dashboard, availability as never, {} as never, {} as never);
  return { prisma, metrics, board, widgets };
}

describe('regra do corte: o último dia com as duas fontes', () => {
  it('o menor entre o último dia com km e o último dia com fichas', () => {
    expect(mkbfThroughOf('2026-12-19', '2026-12-09')).toEqual({ day: '2026-12-09', km: '2026-12-19', fichas: '2026-12-09', by: 'fichas' });
    expect(mkbfThroughOf('2026-12-17', '2026-12-21')).toEqual({ day: '2026-12-17', km: '2026-12-17', fichas: '2026-12-21', by: 'km' });
    expect(mkbfThroughOf('2026-12-17', '2026-12-17').by).toBe('km');
  });

  it('base sem ficha importada: só o km corta; sem km nenhum: sem corte', () => {
    expect(mkbfThroughOf('2026-12-17', null)).toEqual({ day: '2026-12-17', km: '2026-12-17', fichas: null, by: 'km' });
    expect(mkbfThroughOf(null, '2026-12-09').day).toBeNull();
    const now = new Date(2026, 11, 23, 10);
    expect(mkbfEnd(now, mkbfThroughOf(null, '2026-12-09').day)).toBe(now);
  });

  it('último dia da remessa pela metade não vale: recua ao último dia completo', () => {
    const counts = new Map<string, number>();
    for (const d of daysOf('2026-11-01', '2026-12-09')) counts.set(d, 40);
    counts.set('2026-12-10', 4);
    expect(lastFullFichaDay(counts, '2026-12-10')).toBe('2026-12-09');
    // Dia com volume normal (ou base pequena, sem com o que comparar) vale como está.
    counts.set('2026-12-10', 25);
    expect(lastFullFichaDay(counts, '2026-12-10')).toBe('2026-12-10');
    expect(lastFullFichaDay(new Map([['2026-12-10', 2]]), '2026-12-10')).toBe('2026-12-10');
  });

  it('dia fraco de verdade (feriado, 35% do normal) é dia completo, e só o último dia é posto em dúvida', () => {
    const counts = new Map<string, number>();
    for (const d of daysOf('2026-11-01', '2026-12-09')) counts.set(d, 40);
    // Com a regra da metade este dia era tratado como incompleto e o MKBF perdia um dia real.
    counts.set('2026-12-10', 14);
    expect(lastFullFichaDay(counts, '2026-12-10')).toBe('2026-12-10');
    // Último dia pela metade depois de um dia fraco: recua UM dia, não em cadeia (a regra antiga voltava a 08/12).
    counts.set('2026-12-09', 14);
    counts.set('2026-12-10', 4);
    expect(lastFullFichaDay(counts, '2026-12-10')).toBe('2026-12-09');
  });

  it('"fichas até" é a ficha de quebra IMPORTADA, não o evento registrado no próprio sistema', async () => {
    const { prisma } = build();
    // O último evento de quebra de qualquer origem é de 11/12 (registrado no sistema): não é a data das fichas.
    expect(await fichasThrough(prisma as never)).toBe('2026-12-09');
    expect(await mkbfThrough(prisma as never, '2026-12-24')).toEqual({ day: '2026-12-09', km: '2026-12-19', fichas: '2026-12-09', by: 'fichas' });
    // Mês fechado: o corte das fichas não mexe nele.
    expect((await mkbfThrough(prisma as never, '2026-12-01')).day).toBe('2026-11-30');
  });
});

describe('MKBF e Quebras: uma conta só para o cartão, o "MKBF do mês" e o quadro do mês', () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date(2026, 11, 23, 12, 0, 0), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }));
  afterEach(() => jest.useRealTimers());

  // A conta certa, só nos dias com as duas fontes (01 a 09/12): 9 × 1.000 km ÷ 9 × 20 quebras.
  const KM = 9000;
  const BREAKDOWNS = 180;
  const MKBF = 50;
  // A conta antiga do cartão: km até 19/12 ÷ todas as quebras até 19/12, de qualquer carro e cancelada (19.000 ÷ 189 = 101).

  it('defeito 5: só carro da frota e sem ficha cancelada, no km e nas quebras', async () => {
    const { metrics } = build();
    const r = await metrics.mkbf(at('2026-12-01', 0), new Date(2026, 11, 9, 23, 59, 59, 999));
    // Com a conta antiga eram 182 quebras (a do carro de treinamento e a cancelada entravam).
    expect(r.unscheduledReturns).toBe(BREAKDOWNS);
    expect(r.kmTraveled).toBe(KM);
    expect(r.mkbf).toBe(MKBF);
    expect(BREAKDOWN_WHERE).toEqual({ isUnscheduledReturn: true, status: { not: 'CANCELLED' }, vehicle: { application: 'FROTA' } });
  });

  it('defeito 2: dia com km e sem ficha não entra nem no km nem nas quebras', async () => {
    const { metrics } = build();
    const r = await metrics.mkbfUntilData(at('2026-12-01', 0), new Date());
    expect({ km: r.kmTraveled, quebras: r.unscheduledReturns, mkbf: r.mkbf }).toEqual({ km: KM, quebras: BREAKDOWNS, mkbf: MKBF });
    expect(r.through).toEqual({ day: '2026-12-09', by: 'fichas' });
    // O km de todo o período segue à parte, para o cartão Km.
    expect(r.kmReceived).toBe(19000);
    // Mês fechado não muda: novembro inteiro, sem corte.
    const nov = await metrics.mkbfUntilData(at('2026-11-01', 0), new Date(2026, 10, 30, 23, 59, 59, 999));
    expect({ km: nov.kmTraveled, quebras: nov.unscheduledReturns, mkbf: nov.mkbf, through: nov.through }).toEqual({ km: 30000, quebras: 600, mkbf: 50, through: undefined });
  });

  it('cartões MKBF, Quebras e Maiores falhas: mesmo período, mesmas quebras, "fichas até"', async () => {
    const { widgets } = build();
    const q = { from: '2026-12-01', to: '2026-12-23' };
    const [mkbf, breakdowns, top, km] = await Promise.all([
      widgets.build({ kind: 'mkbf', ...q } as never),
      widgets.build({ kind: 'breakdowns', ...q } as never),
      widgets.build({ kind: 'topFailures', ...q } as never),
      widgets.build({ kind: 'km', ...q } as never),
    ]);
    for (const w of [mkbf, breakdowns, top]) {
      expect(w.used).toEqual({ from: '2026-12-01', to: '2026-12-09' });
      expect(w.fellBack).toBe(true);
      expect(w.fellBackBy).toBe('fichas');
    }
    expect(mkbf.value).toBe(MKBF);
    expect(mkbf.detail).toBe('9.000 km ÷ 180 quebras');
    expect(breakdowns.value).toBe(BREAKDOWNS);
    expect(top.value).toBe(BREAKDOWNS);
    expect(top.detail).toBe('Mecânica · 100,0% de 180 quebras');
    // O cartão Km só depende do km: vai até 19/12 e diz até que dia contou as quebras.
    expect(km.used.to).toBe('2026-12-19');
    expect(km.value).toBe(19000);
    expect(km.detail).toBe('180 quebras até 09/12');
    expect(km.fellBackBy).toBeUndefined();
  });

  it('período inteiro depois da última ficha: nunca "0 quebras", no MKBF e no cartão Km', async () => {
    const { metrics, widgets } = build();
    // 12 a 19/12: há km, e nenhuma ficha de quebra chegou (as fichas param em 09/12).
    const r = await metrics.mkbfUntilData(at('2026-12-12', 0), new Date(2026, 11, 19, 23, 59, 59, 999));
    expect(r.through).toEqual({ day: '2026-12-09', by: 'fichas', beforePeriod: true });
    expect(r.mkbf).toBeNull();
    expect(r.kmReceived).toBe(8000);
    const km = await widgets.build({ kind: 'km', from: '2026-12-12', to: '2026-12-19' } as never);
    expect(km.value).toBe(8000);
    // A conta antiga dizia "0 quebras até 09/12" para um período que começa em 12/12.
    expect(km.detail).toBe('fichas de quebra até 09/12');
    expect(km.detail).not.toContain('0 quebras');
  });

  it('leitura redigida só vale sobre os números que o quadro mostra agora', () => {
    const saved = 'Dezembro até 19/12. [{"title":"348 quebras até 19/12, 10,8% menos por dia","text":"MKBF 4.359 km, melhorou 13,5% | 1.517.096 km ÷ 348"}]';
    expect(readingMatchesTotals(saved, { failures: 348, mkbf: 4359 })).toBe(true);
    // Depois do corte novo o quadro mostra 321 quebras e 2.338 km: a leitura guardada sai e entra a de regras.
    expect(readingMatchesTotals(saved, { failures: 321, mkbf: 2338 })).toBe(false);
    // Número dentro de outro não conta ("1.348" não cita 348; "4.359" não cita 359).
    expect(readingMatchesTotals('1.348 quebras, MKBF 4.359 km', { failures: 348, mkbf: 4359 })).toBe(false);
    expect(readingMatchesTotals('348 quebras, MKBF 14.359 km', { failures: 348, mkbf: 4359 })).toBe(false);
    expect(readingMatchesTotals('sem quebra no mês', { failures: 0, mkbf: null })).toBe(true);
  });

  it('defeito 4: o MKBF do mês do quadro é o do cartão', async () => {
    const { widgets, board } = build();
    const card = await widgets.build({ kind: 'mkbf', from: '2026-12-01', to: '2026-12-23' } as never);
    const core = await (board as any).monthCore('2026-12');
    expect(core.totals.mkbf).toBe(card.value);
    expect(core.totals).toMatchObject({ mkbf: MKBF, failures: BREAKDOWNS, km: KM, kmAll: 19000 });
    expect(core.mkbfThrough).toEqual({ day: '2026-12-09', km: '2026-12-19', fichas: '2026-12-09', by: 'fichas' });
    // Depois do corte o dia fica fora da conta: nunca "zero quebra" somado ao km do dia.
    const d10 = core.days.find((d: any) => d.date === '2026-12-10');
    expect(d10).toMatchObject({ km: 1000, failures: 0, mkbfToDate: null, mkbfPending: true, kmToDate: KM, failuresToDate: BREAKDOWNS });
    const d09 = core.days.find((d: any) => d.date === '2026-12-09');
    expect(d09.mkbfToDate).toBe(MKBF);
    expect(d09.mkbfPending).toBeUndefined();
    // Mês fechado: nada pendente, a conta do mês inteiro.
    const nov = await (board as any).monthCore('2026-11');
    expect(nov.totals).toMatchObject({ mkbf: 50, failures: 600, km: 30000 });
    expect(nov.days.some((d: any) => d.mkbfPending)).toBe(false);
  });

  it('ficha que chegou antes do km (produção em 21/12): o quadro não divide o km de uns dias pelas quebras de outros', async () => {
    // Km até 17/12 e fichas completas até 21/12: a conta termina em 17/12, no cartão e no quadro.
    const events: Ev[] = [];
    for (const d of daysOf('2026-11-01', '2026-12-21')) for (let i = 0; i < 20; i += 1) events.push(ficha(d));
    const readings: Reading[] = daysOf('2026-11-01', '2026-12-17').map((d) => ({ readAt: at(d, 23), deltaKm: 1000, status: 'VALID', vehicleId: 'frota' }));
    const prisma = fakePrisma(events, readings);
    const metrics = new MetricsService(prisma as never, {} as never);
    const board = new BoardService(prisma as never, { fleet: jest.fn().mockRejectedValue(new Error('x')) } as never);
    const core = await (board as any).monthCore('2026-12');
    const card = await metrics.mkbfUntilData(at('2026-12-01', 0), new Date());
    // A conta antiga do quadro: 17.000 km ÷ 420 quebras (21 dias) = 40.
    expect(core.totals).toMatchObject({ km: 17000, failures: 340, mkbf: 50 });
    expect(card.mkbf).toBe(core.totals.mkbf);
    expect(card.through).toEqual({ day: '2026-12-17', by: 'km' });
  });
});
