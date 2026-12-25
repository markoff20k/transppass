/* eslint-disable @typescript-eslint/no-explicit-any -- os testes leem campos fundos da saída em JSON das ferramentas */
import {
  buildFuelAndTripsTools,
  CCO_NOT_LOADED,
  fitOutput,
  NOME_CCO,
  NOME_PLANILHA,
  SEM_DADOS,
  shown,
  sourcesByDay,
  tripsDonePct,
  type FuelAndTripsDeps,
} from './fuel-and-trips';

/** Hoje nos testes: 22/12/2026, 10 h (hora local, como o servidor conta os dias). */
const NOW = new Date(2026, 11, 22, 10, 0, 0);
const local = (iso: string, h = 12, min = 0) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, h, min, 0);
};
const utc = (iso: string) => new Date(`${iso}T00:00:00Z`);
const isoOf = (d: Date) => d.toISOString().slice(0, 10);

const FLEET = [
  { id: 'v759', code: '759', ccoPrefix: '81759', plate: 'FLP7356', lot: 'E8', technology: 'DIESEL', vehicleClass: 'PADRON_15M', manufacturer: 'Mercedes-Benz', model: 'O500 U' },
  { id: 'v015', code: '015', ccoPrefix: '80015', plate: 'ABC1D23', lot: 'AR9', technology: 'DIESEL', vehicleClass: 'BASICO_12M', manufacturer: 'Volkswagen', model: '17.230' },
  { id: 'v300', code: '300', ccoPrefix: '81300', plate: 'XYZ9A88', lot: 'E8', technology: 'DIESEL', vehicleClass: 'PADRON_15M', manufacturer: 'Mercedes-Benz', model: 'O500 U' },
];

type Trip = { date: string; line: string; direction: string; planned: number; monitored: number; lost: number };
type Ev = { vehicleId: string; reportedAt: Date; lostTrips: number; ccoDefect: string | null; ccoGroup: string | null; lineCode: string | null; isUnscheduledReturn: boolean; fichaKind?: string | null };

interface World {
  fuelRecords?: any[];
  fuelTotals?: { liters: number; records: number; vehicles: number };
  shifts?: any;
  ocr?: any[];
  fleet?: any;
  vehicleDetail?: any;
  readings?: { date: string; source: string | null; n: number; amount: number; vehicleId?: string }[];
  cost?: any;
  costByFilter?: (q: any) => any;
  raw?: Record<string, any[]>;
  trips?: Trip[];
  events?: Ev[];
  lineDays?: { vehicleId: string; line: string; trips: number; km: number; days: number }[];
  boardDay?: any;
  now?: Date;
}

const sumBy = <T>(rows: T[], key: (r: T) => number) => rows.reduce((s, r) => s + key(r), 0);

function world(w: World = {}) {
  const trips = w.trips ?? [];
  const events = w.events ?? [];
  const tripMatch = (where: any) => (t: Trip) =>
    (!where?.date?.gte || t.date >= isoOf(where.date.gte)) && (!where?.date?.lte || t.date <= isoOf(where.date.lte)) && (!where?.date?.lt || t.date < isoOf(where.date.lt)) && (!where?.line?.in || where.line.in.includes(t.line)) && (!where?.planned?.gt || t.planned > 0);
  const evMatch = (where: any) => (e: Ev) =>
    (!where?.vehicleId || e.vehicleId === where.vehicleId) &&
    (!where?.lineCode?.in || (e.lineCode !== null && where.lineCode.in.includes(e.lineCode))) &&
    (!where?.reportedAt?.gte || e.reportedAt >= where.reportedAt.gte) &&
    (!where?.reportedAt?.lt || e.reportedAt < where.reportedAt.lt) &&
    (where?.lostTrips?.gt === undefined || e.lostTrips > where.lostTrips.gt) &&
    (where?.ccoGroup === undefined || e.ccoGroup !== null);
  const rawCalls: string[] = [];
  const prisma = {
    vehicle: {
      findMany: jest.fn(async () => FLEET),
      count: jest.fn(async () => FLEET.length),
    },
    fuelRecord: {
      aggregate: jest.fn(async () => {
        const all = (w.fuelRecords ?? []).map((r) => new Date(r.recordedAt).getTime());
        return { _count: { _all: all.length }, _min: { recordedAt: all.length ? new Date(Math.min(...all)) : null }, _max: { recordedAt: all.length ? new Date(Math.max(...all)) : null } };
      }),
      findMany: jest.fn(async (q: any) => (w.ocr ?? []).filter((o) => q.where.id.in.includes(o.id))),
    },
    consumptionReading: {
      findFirst: jest.fn(async () => {
        const days = (w.readings ?? []).map((r) => r.date).sort();
        return days.length ? { date: utc(days[days.length - 1]!) } : null;
      }),
      groupBy: jest.fn(async () => (w.readings ?? []).map((r) => ({ date: utc(r.date), source: r.source, _count: { _all: r.n }, _sum: { amount: r.amount } }))),
      findMany: jest.fn(async (q: any) => (w.readings ?? []).filter((r) => r.vehicleId === q.where.vehicleId).map((r) => ({ date: utc(r.date), source: r.source, amount: r.amount }))),
    },
    lineTripDay: {
      findFirst: jest.fn(async (q: any) => {
        const days = trips.filter(tripMatch(q.where)).map((t) => t.date).sort();
        if (!days.length) return null;
        return { date: utc(q.orderBy.date === 'desc' ? days[days.length - 1]! : days[0]!) };
      }),
      findMany: jest.fn(async (q: any) => {
        const want: string = q.where.OR[0].line.equals;
        const prefix: string = q.where.OR[1].line.startsWith;
        const base: string = q.where.OR[2].line.equals;
        return [...new Set(trips.map((t) => t.line).filter((l) => l === want || l.startsWith(prefix) || l === base))].map((line) => ({ line }));
      }),
      groupBy: jest.fn(async (q: any) => {
        const rows = trips.filter(tripMatch(q.where));
        const groups = new Map<string, Trip[]>();
        for (const t of rows) {
          const k = (q.by as string[]).map((b) => (t as any)[b]).join('|');
          groups.set(k, [...(groups.get(k) ?? []), t]);
        }
        return [...groups.values()].map((g) => ({
          ...Object.fromEntries((q.by as string[]).map((b) => [b, b === 'date' ? utc(g[0]!.date) : (g[0] as any)[b]])),
          _sum: { planned: sumBy(g, (t) => t.planned), monitored: sumBy(g, (t) => t.monitored), lost: sumBy(g, (t) => t.lost) },
        }));
      }),
      aggregate: jest.fn(async (q: any) => {
        const rows = trips.filter(tripMatch(q.where));
        return { _sum: { planned: rows.length ? sumBy(rows, (t) => t.planned) : null, monitored: rows.length ? sumBy(rows, (t) => t.monitored) : null, lost: rows.length ? sumBy(rows, (t) => t.lost) : null } };
      }),
    },
    vehicleLineDay: {
      groupBy: jest.fn(async (q: any) => (w.lineDays ?? []).filter((r) => q.where.line.in.includes(r.line)).map((r) => ({ vehicleId: r.vehicleId, _sum: { trips: r.trips, kmInLine: r.km }, _count: { _all: r.days } }))),
    },
    failureEvent: {
      findMany: jest.fn(async (q: any) => events.filter(evMatch(q.where))),
      findFirst: jest.fn(async (q: any) => {
        const rows = events.filter(evMatch(q.where)).sort((a, b) => b.reportedAt.getTime() - a.reportedAt.getTime());
        return rows[0] ? { reportedAt: rows[0].reportedAt } : null;
      }),
      aggregate: jest.fn(async (q: any) => {
        const rows = events.filter(evMatch(q.where));
        return { _sum: { lostTrips: rows.length ? sumBy(rows, (e) => e.lostTrips) : null }, _count: { _all: rows.length } };
      }),
    },
    $queryRaw: jest.fn(async (sql: any) => {
      const text: string = sql.sql ?? sql.strings.join('?');
      rawCalls.push(text);
      const key = /\/\* custo:(\w+) \*\//.exec(text)?.[1] ?? '';
      return w.raw?.[key] ?? [];
    }),
  };
  const fuel = {
    records: jest.fn(async () => {
      const records = w.fuelRecords ?? [];
      return { records, totals: w.fuelTotals ?? { liters: Math.round(sumBy(records, (r) => r.liters) * 100) / 100, records: records.length, vehicles: new Set(records.map((r) => r.vehicleId)).size } };
    }),
    shifts: jest.fn(async () => w.shifts ?? { shifts: [], totals: { liters: 0, records: 0, shifts: 0, divergent: 0, open: 0 } }),
  };
  const consumption = {
    fleet: jest.fn(async () => w.fleet),
    vehicle: jest.fn(async () => w.vehicleDetail),
    group: jest.fn(async () => ({ km: 1000, amount: 500, ratio: 2, vehicles: 2, high: 1 })),
  };
  const maintenanceCost = { build: jest.fn(async (q: any) => (w.costByFilter ? w.costByFilter(q) : w.cost)) };
  const board = { day: jest.fn(async () => w.boardDay) };
  const deps = { prisma, fuel, consumption, maintenanceCost, board, now: () => w.now ?? NOW } as unknown as FuelAndTripsDeps;
  const tools = Object.fromEntries(buildFuelAndTripsTools(deps).map((t) => [t.name, t]));
  const run = async (name: string, input: Record<string, unknown>) => {
    const parsed = tools[name]!.schema.safeParse(input);
    if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues));
    return (await tools[name]!.run(parsed.data)) as Record<string, any>;
  };
  return { tools, run, prisma, fuel, consumption, maintenanceCost, board, rawCalls };
}

/** Palavras que a tela não usa mais: não podem aparecer em descrição nem em saída. */
const FORBIDDEN = /estourad|on-?condition|fora da rua|\bJB\b|\bERP\b/i;

describe('declaração', () => {
  const { tools } = world();
  it('cinco ferramentas, todas com período obrigatório e descrição sem palavra proibida', () => {
    expect(Object.keys(tools)).toEqual(['abastecimentos_app', 'consumo_por_dia', 'custo_pecas', 'viagens', 'viagens_perdidas']);
    for (const t of Object.values(tools)) {
      expect(t.schema.safeParse({}).success).toBe(false);
      expect(t.schema.safeParse({ de: '2026-12-01', ate: '2026-12-10' }).success).toBe(true);
      expect(t.schema.safeParse({ de: '01/12/2026', ate: '2026-12-10' }).success).toBe(false);
      expect(t.description).not.toMatch(FORBIDDEN);
      expect((t.inputSchema as any).required).toEqual(['de', 'ate']);
      expect(t.label({ de: '2026-12-01', ate: '2026-12-10' })).toContain('01/12 a 10/12');
    }
  });
  it('o campo de carro é o mesmo de toda ferramenta (prefixo do CCO, número ou placa)', () => {
    for (const name of ['abastecimentos_app', 'consumo_por_dia', 'custo_pecas', 'viagens_perdidas']) {
      expect((tools[name]!.inputSchema as any).properties.carro.description).toMatch(/prefixo do CCO/);
    }
  });
});

describe('fitOutput e shown', () => {
  it('lista cortada diz "mostrando N de M"; inteira diz "todos"', () => {
    expect(shown([1, 2, 3], 2)).toEqual({ total: 3, mostrando: 'mostrando 2 de 3', itens: [1, 2] });
    expect(shown([1, 2], 5).mostrando).toBe('todos os 2');
  });
  it('acima do teto, encolhe a maior lista, corrige o "mostrando" e avisa qual encolheu', () => {
    const out = fitOutput({ a: { lista: shown(Array.from({ length: 200 }, (_, i) => ({ n: i, texto: 'x'.repeat(40) })), 200) }, b: shown([1, 2, 3], 3) }, 2000);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(2200);
    expect(out.a.lista.itens.length).toBeLessThan(200);
    expect(out.a.lista.mostrando).toBe(`mostrando ${out.a.lista.itens.length} de 200`);
    expect((out as any).listasEncurtadas).toContain('a.lista');
    expect(out.b.itens).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------------------------

const rec = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  recordedAt: local('2026-12-19', 21, 20).toISOString(),
  vehicleId: 'v759',
  vehicleCode: '759',
  user: 'João Abastecedor',
  odometerKm: 123456,
  liters: 148.6,
  pumpStart: 1000,
  pumpEnd: 1148.6,
  corrected: { vehicle: false, odometer: false, liters: false, pumpStart: false },
  photos: { bus: true, odometer: true, pump: true, pumpStart: true },
  ...over,
});

describe('abastecimentos_app', () => {
  const records = [
    rec(),
    rec({ id: 'r2', vehicleId: 'v015', vehicleCode: '015', liters: 100, user: 'Maria Souza', recordedAt: local('2026-12-19', 22, 5).toISOString(), corrected: { vehicle: false, odometer: true, liters: true, pumpStart: false } }),
    rec({ id: 'r3', vehicleId: 'v015', vehicleCode: '015', liters: 50.4, user: 'Maria Souza', recordedAt: local('2026-12-20', 6, 0).toISOString(), pumpStart: null, pumpEnd: null }),
  ];
  const ocr = [{ id: 'r2', ocrVehicle: '80015', ocrOdometer: '123', ocrLiters: null, ocrPumpStart: '10' }];

  it('sem recorte, os totais são os da tela (o serviço), e o carro sai pelo prefixo do CCO', async () => {
    const { run, fuel } = world({ fuelRecords: records, fuelTotals: { liters: 299, records: 3, vehicles: 2 }, ocr });
    const out = await run('abastecimentos_app', { de: '2026-12-19', ate: '2026-12-20' });
    expect(fuel.records).toHaveBeenCalledWith({ from: '2026-12-19', to: '2026-12-20' });
    expect(out.totais).toEqual({ registros: 3, litros: 299, carros: 2 });
    expect(out.periodo).toBe('19/12/2026 a 20/12/2026');
    expect(out.cobertura).toMatchObject({ primeiroRegistro: '19/12/2026', ultimoRegistro: '20/12/2026', registrosNoTotal: 3 });
    expect(out.porDia.itens).toEqual([
      { dia: '19/12/2026', registros: 2, litros: 248.6, carros: 2, comValorDigitado: 1 },
      { dia: '20/12/2026', registros: 1, litros: 50.4, carros: 1, comValorDigitado: 0 },
    ]);
    expect(out.porCarro.itens.map((c: any) => c.carro)).toEqual(['80015', '81759']);
    expect(out.porPessoa.itens[0]).toMatchObject({ pessoa: 'Maria Souza', registros: 2, comValorDigitado: 1 });
    expect(out.registros.itens[0]).toMatchObject({ quando: '19/12 21:20', carro: '81759', pessoa: 'João Abastecedor', litros: 148.6, hodometroKm: 123456, bombaInicio: 1000, bombaFim: 1148.6 });
    expect(JSON.stringify(out)).not.toMatch(FORBIDDEN);
  });

  it('mostra o que foi digitado no lugar da foto e o que a foto tinha lido', async () => {
    const { run } = world({ fuelRecords: records, ocr });
    const out = await run('abastecimentos_app', { de: '2026-12-19', ate: '2026-12-20' });
    expect(out.valoresDigitados).toMatchObject({ registrosComAlgumValorDigitado: 1, hodometro: 1, leituraDoFimDaBomba: 1, numeroDoCarro: 0, leituraDoInicioDaBomba: 0 });
    expect(out.registros.itens[1].digitadoNoLugarDaFoto).toEqual(['odômetro (a foto leu 123)', 'leitura do fim da bomba (a foto não foi lida)']);
    expect(out.registros.itens[0].digitadoNoLugarDaFoto).toBeUndefined();
    expect(out.registros.itens[2].obs).toMatch(/só com os litros/);
    const only = await run('abastecimentos_app', { de: '2026-12-19', ate: '2026-12-20', soDigitados: true });
    expect(only.totais).toEqual({ registros: 1, litros: 100, carros: 1 });
  });

  it('carro pelo número interno ou pela placa filtra; abastecedor por parte do nome, sem acento', async () => {
    const { run } = world({ fuelRecords: records, ocr });
    for (const carro of ['759', '81759', 'FLP-7356']) {
      const out = await run('abastecimentos_app', { de: '2026-12-19', ate: '2026-12-20', carro });
      expect(out.carro).toBe('81759');
      expect(out.totais).toEqual({ registros: 1, litros: 148.6, carros: 1 });
    }
    const who = await run('abastecimentos_app', { de: '2026-12-19', ate: '2026-12-20', abastecedor: 'joao' });
    expect(who.totais.registros).toBe(1);
  });

  it('lista cortada traz o total e "mostrando N de M"', async () => {
    const { run } = world({ fuelRecords: records, ocr });
    const out = await run('abastecimentos_app', { de: '2026-12-19', ate: '2026-12-20', limite: 1 });
    expect(out.registros).toMatchObject({ total: 3, mostrando: 'mostrando 1 de 3 (do mais recente para o mais antigo)' });
    expect(out.registros.itens).toHaveLength(1);
    expect(out.totais.registros).toBe(3);
  });

  it('sem registro no período diz "Sem dados para este período" e até onde há dado; nunca zero', async () => {
    const w = world({ fuelRecords: records });
    (w.fuel.records as jest.Mock).mockResolvedValueOnce({ records: [], totals: { liters: 0, records: 0, vehicles: 0 } });
    const out = await w.run('abastecimentos_app', { de: '2026-12-01', ate: '2026-12-10' });
    expect(out.semDados).toBe(SEM_DADOS);
    expect(out.totais).toBeUndefined();
    expect(out.cobertura.ultimoRegistro).toBe('20/12/2026');
  });

  it('carro que não existe devolve erro e não consulta os abastecimentos', async () => {
    const { run, fuel } = world({ fuelRecords: records });
    const out = await run('abastecimentos_app', { de: '2026-12-19', ate: '2026-12-20', carro: '99999' });
    expect(out.encontrado).toBe(false);
    expect(out.erro).toMatch(/não encontrado/);
    expect(fuel.records).not.toHaveBeenCalled();
  });

  it('turno com divergência aparece; sem turno, explica que o aplicativo novo não tem turno', async () => {
    const shifts = { shifts: [{ id: 's1', pump: '2', openedBy: 'Maria Souza', closedBy: 'Maria Souza', openedAt: local('2026-12-19', 18).toISOString(), closedAt: local('2026-12-19', 23).toISOString(), openMeter: 0, closeMeter: 300, pumpLiters: 300, recordsLiters: 248.6, recordCount: 2, divergencePct: 17.133, status: 'DIVERGENT' }], totals: { liters: 248.6, records: 2, shifts: 1, divergent: 1, open: 0 } };
    const a = await world({ fuelRecords: records, shifts }).run('abastecimentos_app', { de: '2026-12-19', ate: '2026-12-20' });
    expect(a.turnosDaBomba).toMatchObject({ turnos: 1, comDivergencia: 1 });
    expect(a.turnosDaBomba.divergentes.itens[0]).toMatchObject({ bomba: '2', litrosDaBomba: 300, somaDosCarros: 248.6, divergenciaPct: 17.13 });
    const b = await world({ fuelRecords: records }).run('abastecimentos_app', { de: '2026-12-19', ate: '2026-12-20' });
    expect(b.turnosDaBomba).toMatch(/Sem turno de bomba/);
  });
});

// ---------------------------------------------------------------------------------------------

const carRow = (over: Record<string, unknown>) => ({ vehicleId: 'v759', code: '759', plate: 'FLP7356', model: 'O500 U', vehicleClass: 'PADRON_15M', tech: 'Padron 15m', km: 1000, amount: 500, ratio: 2, reference: 2.2, deviation: 0.1, days: 9, daysKmWithoutFuel: 0, flag: 'WATCH', stall: null, ...over });
const dayPoint = (date: string, km: number, amount: number, vehicles = 3) => ({ date, km, amount, ratio: amount > 0 ? km / amount : null, rolling7: null, vehicles });
function fleetOf(over: Record<string, unknown> = {}) {
  return {
    energy: 'DIESEL',
    from: '2026-12-17',
    to: '2026-12-19',
    source: 'Aplicativo',
    current: { km: 3000, amount: 1500, ratio: 2, days: 3, vehicles: 3 },
    previous: { km: 2800, amount: 1500, ratio: 1.867, days: 3, vehicles: 3 },
    previousFrom: '2026-12-14',
    previousTo: '2026-12-16',
    fleetVehicles: 3,
    daily: [dayPoint('2026-12-17', 1000, 400), dayPoint('2026-12-18', 1000, 600), dayPoint('2026-12-19', 1000, 500)],
    monthly: [],
    firstMonth: '2024-01',
    byTech: [{ tech: 'Padron 15m', vehicles: 2, km: 2000, amount: 1000, ratio: 2, reference: 2.2, high: 0, watch: 1 }],
    vehicles: [carRow({}), carRow({ vehicleId: 'v015', code: '015', deviation: 0.9, days: 2, flag: 'FEW_DAYS', amount: 900 }), carRow({ vehicleId: 'v300', code: '300', deviation: -0.05, flag: 'OK', amount: 100 })],
    quality: {
      vehiclesWithoutData: 0,
      daysKmWithoutFuel: 3,
      daysFuelWithoutKm: 0,
      lastDate: '2026-12-19',
      lastKmDate: '2026-12-19',
      missingDates: ['2026-12-18'],
      stalledVehicles: [{ vehicleId: 'v300', code: '300', from: '2026-12-10', to: '2026-12-18' }],
      kmWithoutFuel: [{ vehicleId: 'v015', code: '015', plate: 'ABC1D23', days: 3, dates: ['2026-12-19', '2026-12-18', '2026-12-17'] }],
      fuelWithoutKm: [],
    },
    ...over,
  };
}
const READINGS = [
  { date: '2026-12-17', source: '5-VBM0406_lt_total.xlsx', n: 3, amount: 400, vehicleId: 'v759' },
  { date: '2026-12-18', source: '5-VBM0406_lt_total.xlsx', n: 3, amount: 600, vehicleId: 'v759' },
  { date: '2026-12-19', source: '5-VBM0406_lt_total.xlsx', n: 2, amount: 350 },
  { date: '2026-12-19', source: 'Aplicativo', n: 1, amount: 150, vehicleId: 'v759' },
];

describe('consumo_por_dia', () => {
  it('sourcesByDay: a fonte de cada dia e o resumo por fonte, sem citar o nome do arquivo', () => {
    const { byDay, summary } = sourcesByDay(READINGS.map((r) => ({ date: utc(r.date), source: r.source, _count: { _all: r.n }, _sum: { amount: r.amount } })));
    expect(byDay.get('2026-12-17')).toBe('Lançamento');
    expect(byDay.get('2026-12-19')).toBe('Aplicativo (1 carro) + Lançamento (2 carros)');
    expect(summary).toEqual([
      { origem: 'Lançamento', carroDias: 8, consumo: 1350, dias: 3, de: '17/12/2026', ate: '19/12/2026' },
      { origem: 'Aplicativo', carroDias: 1, consumo: 150, dias: 1, de: '19/12/2026', ate: '19/12/2026' },
    ]);
  });

  it('frota: os totais são os do serviço da tela e cada dia diz a fonte', async () => {
    const { run, consumption } = world({ fleet: fleetOf(), readings: READINGS });
    const out = await run('consumo_por_dia', { de: '2026-12-17', ate: '2026-12-19' });
    expect(consumption.fleet).toHaveBeenCalledWith({ energy: 'DIESEL', from: '2026-12-17', to: '2026-12-19', months: 12 });
    expect(out.totaisDaFrota).toMatchObject({ km: 3000, consumo: 1500, rendimento: 2, carrosComRegistro: 3 });
    expect(out.cobertura).toMatchObject({ consumoDaTecnologiaAte: '19/12/2026', ultimoDiaComKmNoPeriodo: '19/12/2026' });
    expect(out.serie.itens.map((d: any) => [d.dia, d.origem])).toEqual([
      ['17/12 qui', 'Lançamento'],
      ['18/12 sex', 'Lançamento'],
      ['19/12 sáb', 'Aplicativo (1 carro) + Lançamento (2 carros)'],
    ]);
    expect(out.piorDia).toMatchObject({ dia: '18/12/2026', rendimento: 1.667 });
    expect(out.melhorDia).toMatchObject({ dia: '17/12/2026', rendimento: 2.5 });
    expect(JSON.stringify(out)).not.toContain('xlsx');
    expect(JSON.stringify(out)).not.toMatch(FORBIDDEN);
  });

  it('carro com poucos dias fica fora do ranking de piores, mesmo com o maior desvio, e é contado à parte', async () => {
    const { run } = world({ fleet: fleetOf(), readings: READINGS });
    const out = await run('consumo_por_dia', { de: '2026-12-17', ate: '2026-12-19' });
    expect(out.carros.itens.map((c: any) => c.carro)).toEqual(['81759', '81300']);
    expect(out.carros.total).toBe(2);
    expect(out.situacaoDosCarros).toEqual({ 'Atenção': 1, 'Poucos dias': 1, 'No padrão': 1 });
    expect(out.legendaSituacao['Poucos dias']).toMatch(/menos de 5 dias/);
    const best = await run('consumo_por_dia', { de: '2026-12-17', ate: '2026-12-19', ordem: 'melhores', limite: 1 });
    expect(best.carros).toMatchObject({ total: 2, mostrando: 'mostrando 1 de 2' });
    expect(best.carros.itens[0].carro).toBe('81300');
    const most = await run('consumo_por_dia', { de: '2026-12-17', ate: '2026-12-19', ordem: 'mais_consumo' });
    expect(most.carros.itens[0]).toMatchObject({ carro: '80015', situacao: 'Poucos dias' });
  });

  it('as listas de qualidade do dado vêm com o carro pelo prefixo', async () => {
    const { run } = world({ fleet: fleetOf(), readings: READINGS });
    const q = (await run('consumo_por_dia', { de: '2026-12-17', ate: '2026-12-19' })).qualidadeDoDado;
    expect(q.diasSemLancamento).toBe('18/12');
    expect(q.odometroParado.itens).toEqual([{ carro: '81300', de: '10/12/2026', ate: '18/12/2026' }]);
    expect(q.rodaramSemRegistroDeConsumo.itens[0]).toEqual({ carro: '80015', dias: 3, datas: '19/12, 18/12, 17/12' });
  });

  it('período acima de 62 dias sai mês a mês, e a saída diz isso', async () => {
    const daily = [dayPoint('2026-10-01', 1000, 500), dayPoint('2026-10-02', 1000, 500), dayPoint('2026-11-10', 900, 300), ...Array.from({ length: 70 }, (_, i) => dayPoint(isoOf(new Date(Date.UTC(2026, 9, 3 + i))), 0, 0, 0))].sort((a, b) => a.date.localeCompare(b.date));
    const { run } = world({ fleet: fleetOf({ from: '2026-10-01', to: '2026-12-11', daily }), readings: [{ date: '2026-10-01', source: 'x.xlsx', n: 1, amount: 500 }] });
    const out = await run('consumo_por_dia', { de: '2026-10-01', ate: '2026-12-11' });
    expect(out.serie.granularidade).toMatch(/^mês/);
    expect(out.serie.itens).toEqual([
      { mes: 'out/26', km: 2000, consumo: 1000, rendimento: 2, diasComDado: 2, origem: 'Lançamento' },
      { mes: 'nov/26', km: 900, consumo: 300, rendimento: 3, diasComDado: 1, origem: 'Sem origem registrada' },
    ]);
  });

  it('sem registro no período: "Sem dados para este período" com a cobertura', async () => {
    const { run } = world({ fleet: fleetOf({ current: { km: 0, amount: 0, ratio: null, days: 0, vehicles: 0 }, vehicles: [], daily: [] }), readings: READINGS });
    const out = await run('consumo_por_dia', { de: '2026-12-20', ate: '2026-12-21' });
    expect(out.semDados).toBe(SEM_DADOS);
    expect(out.cobertura.consumoDaTecnologiaAte).toBe('19/12/2026');
    expect(out.totaisDaFrota).toBeUndefined();
  });

  it('um carro: o dia a dia dele com a fonte de cada dia e a posição no grupo', async () => {
    const vehicleDetail = {
      vehicle: { id: 'v759', code: '759' },
      energy: 'DIESEL',
      tech: 'Padron 15m',
      from: '2026-12-17',
      to: '2026-12-19',
      current: { km: 600, amount: 400, ratio: 1.5, days: 3, vehicles: 1 },
      previous: { km: 500, amount: 300, ratio: 1.667, days: 3, vehicles: 1 },
      previousFrom: '2026-12-14',
      previousTo: '2026-12-16',
      reference: 2.2,
      deviation: 0.4667,
      flag: 'HIGH',
      rank: { position: 22, of: 23 },
      daily: [dayPoint('2026-12-17', 200, 100, 1), dayPoint('2026-12-18', 200, 150, 1), dayPoint('2026-12-19', 200, 150, 1)],
      monthly: [],
      daysKmWithoutFuel: 0,
      stalls: [],
    };
    const { run, consumption } = world({ vehicleDetail, readings: READINGS });
    const out = await run('consumo_por_dia', { de: '2026-12-17', ate: '2026-12-19', carro: 'FLP7356' });
    expect(consumption.vehicle).toHaveBeenCalledWith('v759', { from: '2026-12-17', to: '2026-12-19' });
    expect(out.carro).toBe('81759');
    expect(out).toMatchObject({ situacao: 'Acima do grupo', desvioPct: 46.7, posicaoNoGrupo: '22º de 23 carros comparáveis (1º = o que menos gasta)' });
    expect(out.serie.itens.map((d: any) => d.origem)).toEqual(['Lançamento', 'Lançamento', 'Aplicativo']);
    expect(out.origens.map((f: any) => [f.origem, f.dias])).toEqual([['Lançamento', 2], ['Aplicativo', 1]]);
  });

  it('lote que não existe e período recusado pelo serviço viram erro, nunca número', async () => {
    const a = await world({ fleet: fleetOf(), readings: READINGS }).run('consumo_por_dia', { de: '2026-12-17', ate: '2026-12-19', lote: 'Z9' });
    expect(a.erro).toMatch(/Lotes: AR9, E8/);
    const w = world({ readings: READINGS });
    (w.consumption.fleet as jest.Mock).mockRejectedValueOnce(new Error('Período máximo de 400 dias'));
    expect((await w.run('consumo_por_dia', { de: '2024-01-01', ate: '2026-12-19' })).erro).toBe('Período máximo de 400 dias');
    const lote = await world({ fleet: fleetOf(), readings: READINGS }).run('consumo_por_dia', { de: '2026-12-17', ate: '2026-12-19', lote: 'e8' });
    expect(lote.totaisDoLote).toMatchObject({ km: 1000, rendimento: 2, carrosAcimaDoGrupo: 1 });
    expect(lote.carros.itens.map((c: any) => c.carro)).toEqual(['81759', '81300']);
  });
});

// ---------------------------------------------------------------------------------------------

function costOf(over: Record<string, unknown> = {}) {
  return {
    preventive: { cost: 1000, perKm: 0.1 },
    onCondition: { cost: 500, perKm: 0.05 },
    corrective: { cost: 2500, perKm: 0.2 },
    total: 4000,
    preventiveShare: 0.25,
    km: 10000,
    perKmThrough: '2026-12-17',
    previous: { preventive: 800, onCondition: 500, corrective: 2000, total: 3300, preventiveShare: 0.2424 },
    shareDelta: 0.76,
    bucket: 'week',
    series: [
      { key: '2026-12-01', from: '2026-12-01', to: '2026-12-06', preventive: 400, onCondition: 0, corrective: 1000 },
      { key: '2026-12-07', from: '2026-12-07', to: '2026-12-13', preventive: 600, onCondition: 500, corrective: 1500 },
    ],
    topCorrective: [{ key: 'MOTOR', label: 'Motor', cost: 1500, share: 0.6 }],
    previousRange: { from: '2026-11-10', to: '2026-11-30' },
    requested: { from: '2026-12-01', to: '2026-12-22' },
    used: { from: '2026-12-01', to: '2026-12-21' },
    fellBack: true,
    dataThrough: '2026-12-21',
    ...over,
  };
}
const RAW_OK = {
  lados: [
    { side: 'preventive', cost: 1000, n: 10 },
    { side: 'onCondition', cost: 500, n: 4 },
    { side: 'corrective', cost: 2500, n: 30 },
  ],
  grupos: [
    { className: 'MOTOR', side: 'corrective', cost: 1500 },
    { className: 'MOTOR', side: 'preventive', cost: 200 },
    { className: 'PNEU', side: 'onCondition', cost: 500 },
    { className: 'FREIO', side: 'corrective', cost: 1000 },
    { className: 'FREIO', side: 'preventive', cost: 800 },
  ],
  materiais: [{ code: '003684', description: 'PNEU NOVO 295/80 R22.5', cost: 500, qty: 2, total: 37 }],
  carros: [
    { vehicleId: 'v759', cost: 3000, total: 25 },
    { vehicleId: 'v015', cost: 1000, total: 25 },
  ],
  fora: [
    { kind: 'semFicha', n: 3, cost: 120.5 },
    { kind: 'apoio', n: 5, cost: 2003.85 },
  ],
};

describe('custo_pecas', () => {
  it('os números são os do cartão (MaintenanceCostService.build) e os três lados levam os nomes da tela', async () => {
    const { run, maintenanceCost } = world({ cost: costOf(), raw: RAW_OK });
    const out = await run('custo_pecas', { de: '2026-12-01', ate: '2026-12-22' });
    expect(maintenanceCost.build).toHaveBeenCalledWith({ from: '2026-12-01', to: '2026-12-22' }, NOW);
    expect(out.total).toBe('R$ 4.000,00');
    expect(Object.keys(out.lados)).toEqual(['Preventiva', 'Pneus', 'Corretiva']);
    expect(out.lados.Pneus).toMatchObject({ valor: 'R$ 500,00', parteDoTotal: '12,5%', periodoAnterior: 'R$ 500,00', variacao: '+0%', custoPorKm: 'R$ 0,05/km' });
    expect(out.lados.Corretiva).toMatchObject({ valor: 'R$ 2.500,00', variacao: '+25%' });
    expect(out.totalDoPeriodoAnterior).toEqual({ periodo: '10/11/2026 a 30/11/2026', valor: 'R$ 3.300,00', variacao: '+21,2%' });
    expect(out.ondeACorretivaMaisGasta).toEqual([{ grupo: 'Motor', valor: 'R$ 1.500,00', parteDaCorretiva: '60%' }]);
    expect(out.evolucao.itens[1]).toEqual({ ponto: '07/12 a 13/12', Preventiva: 'R$ 600,00', Pneus: 'R$ 500,00', Corretiva: 'R$ 1.500,00', total: 'R$ 2.600,00' });
    expect(JSON.stringify(out)).not.toMatch(FORBIDDEN);
    expect(JSON.stringify(out)).not.toMatch(/onCondition|preventive|corrective/);
  });

  it('diz o período usado, até que dia há peça e até que dia vale o custo por km', async () => {
    const { run } = world({ cost: costOf(), raw: RAW_OK });
    const out = await run('custo_pecas', { de: '2026-12-01', ate: '2026-12-22' });
    expect(out).toMatchObject({ periodoPedido: '01/12/2026 a 22/12/2026', periodoUsado: '01/12/2026 a 21/12/2026' });
    expect(out).toMatchObject({ dadosAte: '21/12/2026', fraseParaOUsuario: 'Peças aplicadas atualizadas até 21/12.' });
    expect(out.avisoPeriodo).toBeUndefined();
    expect(out.cobertura).toMatchObject({ pecasAplicadasAte: '21/12/2026', kmAte: '17/12/2026' });
    expect(out.custoPorKm.calculadoAte).toBe('17/12/2026');
    expect(out.custoPorKm.frase).toBe('Custo por km calculado de 01/12/2026 até 17/12/2026. Não refaça a divisão: use o custo por km de cada lado.');
    expect(out.custoPorKm.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\): as peças de 18\/12\/2026 a 21\/12\/2026 .*"Custo por km até 17\/12\."/);
    // O valor do trecho com km fecha com o custo por km do cartão: 0,2 × 10.000 km.
    expect(out.lados.Corretiva.valorAteOUltimoDiaComKm).toBe('R$ 2.000,00');
  });

  it('o detalhe usa a base do cartão (peça com ficha, carro da ficha, só a frota, dia de São Paulo) e confere a soma', async () => {
    const { run, rawCalls } = world({ cost: costOf(), raw: RAW_OK });
    const out = await run('custo_pecas', { de: '2026-12-01', ate: '2026-12-22' });
    expect(out.detalhe.conferencia).toBe('A soma do detalhe fecha com o total do cartão.');
    for (const key of ['lados', 'grupos', 'materiais', 'carros']) {
      const sql = rawCalls.find((s) => s.includes(`custo:${key}`))!;
      expect(sql).toMatch(/JOIN maintenance_records r ON r\.id = m\."recordId"/);
      expect(sql).toMatch(/JOIN vehicles v ON v\.id = r\."vehicleId"/);
      expect(sql).toMatch(/v\.application = 'FROTA'/);
      expect(sql).toMatch(/interval '3 hours'/);
      expect(sql).toMatch(/interval '1 day 3 hours'/);
    }
    expect(out.detalhe.porGrupoDePeca.itens).toEqual([
      { grupo: 'Freio', valor: 'R$ 1.800,00', parte: '45%', Preventiva: 'R$ 800,00', Corretiva: 'R$ 1.000,00' },
      { grupo: 'Motor', valor: 'R$ 1.700,00', parte: '42,5%', Preventiva: 'R$ 200,00', Corretiva: 'R$ 1.500,00' },
      { grupo: 'Pneu', valor: 'R$ 500,00', parte: '12,5%', Pneus: 'R$ 500,00' },
    ]);
    expect(out.detalhe.materiaisMaisCaros).toMatchObject({ total: 37, mostrando: 'mostrando 1 de 37' });
    expect(out.detalhe.carrosQueMaisGastaram).toMatchObject({ total: 25, mostrando: 'mostrando 2 de 25' });
    expect(out.detalhe.carrosQueMaisGastaram.itens).toEqual([{ carro: '81759', valor: 'R$ 3.000,00' }, { carro: '80015', valor: 'R$ 1.000,00' }]);
  });

  it('detalhe que não fecha com o cartão é denunciado na própria saída', async () => {
    const { run } = world({ cost: costOf(), raw: { ...RAW_OK, lados: [{ side: 'corrective', cost: 3999, n: 1 }] } });
    const out = await run('custo_pecas', { de: '2026-12-01', ate: '2026-12-22' });
    expect(out.detalhe.conferencia).toMatch(/^ATENÇÃO: a soma do detalhe \(R\$ 3\.999,00\) não fecha com o total do cartão \(R\$ 4\.000,00\)/);
    expect(out.total).toBe('R$ 4.000,00');
  });

  it('o que fica fora da base vem à parte: peça sem ficha e veículo de apoio', async () => {
    const { run } = world({ cost: costOf(), raw: RAW_OK });
    const out = await run('custo_pecas', { de: '2026-12-01', ate: '2026-12-22' });
    expect(out.foraDaBase.pecasSemFicha).toEqual({ linhas: 3, valor: 'R$ 120,50' });
    expect(out.foraDaBase.pecasDeVeiculosDeApoio).toEqual({ linhas: 5, valor: 'R$ 2.003,85' });
    expect(out.regra).toMatch(/o custo de mão de obra em reais não é calculado/);
  });

  it('filtro de lado, grupo e material vale no detalhe e mostra a parte do total do cartão', async () => {
    const { run, rawCalls } = world({ cost: costOf(), raw: { ...RAW_OK, lados: [{ side: 'onCondition', cost: 500, n: 4 }], anterior: [{ cost: 400 }] } });
    const out = await run('custo_pecas', { de: '2026-12-01', ate: '2026-12-22', lado: 'pneus', material: 'pneu novo' });
    expect(out.detalhe.filtro).toEqual({ lado: 'Pneus', material: 'pneu novo' });
    expect(out.detalhe).toMatchObject({ totalDoFiltro: 'R$ 500,00', parteDoTotalDoCartao: '12,5%', linhasDePeca: 4 });
    expect(out.detalhe.periodoAnterior).toEqual({ periodo: '10/11/2026 a 30/11/2026', valor: 'R$ 400,00', variacao: '+25%' });
    expect(out.detalhe.conferencia).toBeUndefined();
    expect(rawCalls.find((s) => s.includes('custo:lados'))).toMatch(/ILIKE/);
    // Com filtro, a resposta é o total do filtro, no topo; o número do cartão inteiro vai rotulado, e a evolução segue o filtro.
    expect(out.totalDoFiltro).toBe('R$ 500,00');
    expect(out.recorte.filtro).toEqual({ lado: 'Pneus', material: 'pneu novo' });
    expect(out).not.toHaveProperty('total');
    expect(out).not.toHaveProperty('lados');
    expect(out).not.toHaveProperty('evolucao');
    expect(out).toHaveProperty('totalDoCartaoSemOFiltro');
    expect(out).toHaveProperty('evolucaoDoCartaoSemOFiltro');
    expect(out.evolucaoDoFiltro).toBeDefined();
    expect(rawCalls.find((s) => s.includes('custo:evolucaoDoFiltro'))).toMatch(/ILIKE/);
    expect(out.atencao).toMatch(/SEM o filtro/);
  });

  it('carro pelo número interno vira o carro do cartão; classe por extenso vira a do cadastro', async () => {
    const a = world({ cost: costOf({ vehicle: { id: 'v759', code: '759', ccoPrefix: '81759' } }), raw: RAW_OK });
    const one = await a.run('custo_pecas', { de: '2026-12-01', ate: '2026-12-22', carro: '759' });
    expect(a.maintenanceCost.build).toHaveBeenCalledWith({ from: '2026-12-01', to: '2026-12-22', vehicleId: 'v759' }, NOW);
    expect(one.recorte.carro).toBe('81759');
    expect(one.detalhe.carrosQueMaisGastaram).toBeUndefined();
    const b = world({ cost: costOf({ fleetScope: { vehicles: 2, fleet: 3 } }), raw: RAW_OK });
    const cls = await b.run('custo_pecas', { de: '2026-12-01', ate: '2026-12-22', classe: 'Padron 15 m', lote: 'e8' });
    expect(b.maintenanceCost.build).toHaveBeenCalledWith({ from: '2026-12-01', to: '2026-12-22', lots: ['E8'], classes: ['PADRON_15M'] }, NOW);
    expect(cls.recorte).toMatchObject({ lote: 'E8', classe: 'PADRON_15M', carrosNoRecorte: 2, carrosDaFrota: 3 });
    const bad = await world({ cost: costOf(), raw: RAW_OK }).run('custo_pecas', { de: '2026-12-01', ate: '2026-12-22', classe: 'biarticulado' });
    expect(bad.erro).toMatch(/Classes: BASICO_12M, PADRON_15M/);
    const ghost = await world({ cost: costOf(), raw: RAW_OK }).run('custo_pecas', { de: '2026-12-01', ate: '2026-12-22', carro: '4242' });
    expect(ghost.encontrado).toBe(false);
  });

  it('sem peça no período e no anterior: "Sem dados para este período", com a cobertura', async () => {
    const zero = { cost: 0, perKm: null };
    const { run } = world({ cost: costOf({ preventive: zero, onCondition: zero, corrective: zero, total: 0, previous: { preventive: 0, onCondition: 0, corrective: 0, total: 0, preventiveShare: null }, fellBack: false, used: { from: '2026-12-22', to: '2026-12-22' }, requested: { from: '2026-12-22', to: '2026-12-22' } }), raw: RAW_OK });
    const out = await run('custo_pecas', { de: '2026-12-22', ate: '2026-12-22' });
    expect(out.semDados).toBe(SEM_DADOS);
    expect(out.total).toBeUndefined();
    expect(out.cobertura.pecasAplicadasAte).toBe('21/12/2026');
  });

  it('período inteiro depois da última peça aplicada: sem dados, nunca R$ 0,00 com queda de 100%', async () => {
    const zero = { cost: 0, perKm: null };
    const { run } = world({ cost: costOf({ preventive: zero, onCondition: zero, corrective: zero, total: 0, dataThrough: '2026-12-09', fellBack: false, used: { from: '2026-12-12', to: '2026-12-22' }, requested: { from: '2026-12-12', to: '2026-12-22' } }), raw: RAW_OK });
    const out = await run('custo_pecas', { de: '2026-12-12', ate: '2026-12-22' });
    expect(out.semDados).toBe('Sem dados para este período. Dados atualizados até 09/12.');
    expect(out.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\): .*não trate como R\$ 0,00/);
    expect(out.periodoUsado).toBeNull();
    expect(out).not.toHaveProperty('total');
    expect(out).not.toHaveProperty('totalDoPeriodoAnterior');
    expect(out).not.toHaveProperty('evolucao');
  });

  it('compararPor lote chama o cartão uma vez por lote e ordena pelo custo', async () => {
    const costByFilter = (q: any) => (q.lots?.[0] === 'AR9' ? costOf({ total: 9000 }) : q.lots?.[0] === 'E8' ? costOf({ total: 7000 }) : costOf());
    const { run, maintenanceCost } = world({ costByFilter, raw: RAW_OK });
    const out = await run('custo_pecas', { de: '2026-12-01', ate: '2026-12-22', compararPor: 'lote' });
    expect(maintenanceCost.build).toHaveBeenCalledWith({ from: '2026-12-01', to: '2026-12-22', lots: ['AR9'] }, NOW);
    expect(out.comparacao.itens.map((g: any) => [g.grupo, g.carros, g.total])).toEqual([['AR9', 1, 'R$ 9.000,00'], ['E8', 2, 'R$ 7.000,00']]);
    expect(out.comparacao.itens[0].custoPorKm).toBe('R$ 0,35/km');
    expect(out.comparacao.mostrando).toBe('todos os 2');
  });
});

// ---------------------------------------------------------------------------------------------

const trip = (date: string, line: string, planned: number, lost: number, direction = 'TPTS'): Trip => ({ date, line, direction, planned, monitored: planned - lost, lost });
const ev = (date: string, vehicleId: string, lostTrips: number, over: Partial<Ev> = {}): Ev => ({ vehicleId, reportedAt: local(date), lostTrips, ccoDefect: 'Mecânica', ccoGroup: 'SOS', lineCode: '8050-10', isUnscheduledReturn: true, fichaKind: 'S', ...over });
const TRIPS = [
  trip('2026-12-07', '8050-10', 100, 5),
  trip('2026-12-07', '8050-10', 100, 3, 'TSTP'),
  trip('2026-12-07', '8050-21', 20, 0),
  trip('2026-12-07', '7545-10', 200, 30),
  trip('2026-12-08', '8050-10', 100, 12),
  trip('2026-12-08', '7545-10', 200, 10),
  trip('2026-12-09', '7545-10', 200, 40),
];
const EVENTS = [
  ev('2026-12-07', 'v759', 4),
  ev('2026-12-07', 'v015', 2, { ccoDefect: 'Suspensão', ccoGroup: 'RAM', lineCode: '8050' }),
  ev('2026-12-08', 'v759', 6, { ccoDefect: 'Mecânica', ccoGroup: 'PAM', isUnscheduledReturn: false, lineCode: '7545' }),
  ev('2026-12-08', 'v300', 0, { ccoDefect: 'Elétrica', ccoGroup: 'FRO', isUnscheduledReturn: false }),
  ev('2026-12-09', 'v300', 3, { ccoDefect: null, ccoGroup: 'TRO', lineCode: null }),
];

describe('viagens', () => {
  it('tripsDonePct é a conta do cartão Viagens cumpridas: (programadas − perdidas) ÷ programadas', () => {
    expect(tripsDonePct(112092, 6732)).toBe(Math.round(((112092 - 6732) / 112092) * 1000) / 10);
    expect(tripsDonePct(0, 0)).toBeNull();
  });

  it('intervalo livre: total, dia a dia e todas as linhas, com o período encurtado até onde há planilha', async () => {
    const { run } = world({ trips: TRIPS, events: EVENTS });
    const out = await run('viagens', { de: '2026-12-07', ate: '2026-12-22', limite: 2 });
    expect(out).toMatchObject({ periodoPedido: '07/12/2026 a 22/12/2026', periodoUsado: '07/12/2026 a 09/12/2026', diasComDado: '3 de 3 dias do período usado', nomeDaMedida: NOME_PLANILHA });
    expect(out.dadosAte).toBe('09/12/2026');
    expect(out.fraseParaOUsuario).toBe('Viagens atualizadas até 09/12.');
    expect(out.avisoPeriodo).toMatch(/^Nota interna \(não repita ao usuário\)/);
    expect(out.cobertura).toMatchObject({ planilhaDeViagensDe: '07/12/2026', planilhaDeViagensAte: '09/12/2026' });
    expect(out.totais).toEqual({ programadas: 920, realizadasMonitoradas: 820, perdidas: 100, cumprimentoPct: 89.1 });
    expect(out.porPeriodo.itens).toEqual([
      { dia: '07/12 seg', programadas: 420, perdidas: 38, cumprimentoPct: 91 },
      { dia: '08/12 ter', programadas: 300, perdidas: 22, cumprimentoPct: 92.7 },
      { dia: '09/12 qua', programadas: 200, perdidas: 40, cumprimentoPct: 80 },
    ]);
    expect(out.diasComMaisViagensPerdidas[0]).toMatchObject({ dia: '09/12/2026 qua', perdidas: 40 });
    expect(out.porLinha).toMatchObject({ total: 3, mostrando: 'mostrando 2 de 3' });
    expect(out.porLinha.itens[0]).toEqual({ linha: '7545-10', programadas: 600, perdidas: 80, cumprimentoPct: 86.7 });
    // A outra conta vem com o nome dela, e o aviso do que não é carregado vem sempre.
    expect(out.outraConta).toMatchObject({ nome: NOME_CCO, total: 15, ocorrenciasComPerda: 4 });
    expect(out.naoCarregado).toMatch(/Falta de frota/);
    expect(JSON.stringify(out)).not.toMatch(FORBIDDEN);
  });

  it('feriado aparece no dia', async () => {
    const { run } = world({ trips: [trip('2026-11-02', '8050-10', 50, 1), trip('2026-11-03', '8050-10', 100, 2)] });
    const out = await run('viagens', { de: '2026-11-02', ate: '2026-11-03' });
    expect(out.porPeriodo.itens[0]).toMatchObject({ dia: '02/11 seg', feriado: 'Finados' });
    expect(out.porPeriodo.itens[1].feriado).toBeUndefined();
  });

  it('linha sem o sufixo pega as variações; com o sufixo, só ela; as fichas valem com e sem sufixo', async () => {
    const lineDays = [
      { vehicleId: 'v759', line: '8050', trips: 0, km: 300, days: 3 },
      { vehicleId: 'v015', line: '8050-10', trips: 12, km: 900, days: 2 },
    ];
    const { run } = world({ trips: TRIPS, events: EVENTS, lineDays });
    const all = await run('viagens', { de: '2026-12-07', ate: '2026-12-09', linha: '8050' });
    expect(all.linha).toBe('8050-10, 8050-21');
    expect(all.totais).toMatchObject({ programadas: 320, perdidas: 20 });
    expect(all.porSentido).toHaveLength(3);
    const one = await run('viagens', { de: '2026-12-07', ate: '2026-12-09', linha: '8050-10' });
    expect(one.linha).toBe('8050-10');
    expect(one.totais).toMatchObject({ programadas: 300, perdidas: 20 });
    expect(one.porSentido).toEqual([
      { linha: '8050-10', sentido: 'TPTS', programadas: 200, realizadasMonitoradas: 183, perdidas: 17, cumprimentoPct: 91.5 },
      { linha: '8050-10', sentido: 'TSTP', programadas: 100, realizadasMonitoradas: 97, perdidas: 3, cumprimentoPct: 97 },
    ]);
    expect(one.carrosQueRodaramNaLinha.itens).toEqual([
      { carro: '80015', dias: 2, kmEmLinha: 900, viagens: 12 },
      { carro: '81759', dias: 3, kmEmLinha: 300 },
    ]);
    expect(one.ocorrenciasDeManutencaoNaLinha).toMatchObject({ linhasConsideradas: '8050-10, 8050', ocorrencias: 3, quebras: 2, viagensPerdidasApuradasPeloCCO: 6 });
    expect(one.ocorrenciasDeManutencaoNaLinha.ultimasQuebras.itens.map((q: any) => q.carro).sort()).toEqual(['80015', '81759']);
    expect(one.outraConta.total).toBe(6);
  });

  it('linha que não existe e período sem planilha não viram zero', async () => {
    const { run } = world({ trips: TRIPS, events: EVENTS });
    expect((await run('viagens', { de: '2026-12-07', ate: '2026-12-09', linha: '9999' })).erro).toMatch(/não existe no registro de viagens/);
    expect((await run('viagens', { de: '2026-12-07', ate: '2026-12-09', linha: '8050-99' })).erro).toMatch(/Parecidas: 8050-10, 8050-21/);
    const late = await run('viagens', { de: '2026-12-15', ate: '2026-12-20' });
    expect(late.semDados).toBe(SEM_DADOS);
    expect(late.fraseParaOUsuario).toBe('Sem dados para este período. Viagens atualizadas até 09/12.');
    expect(late.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\)/);
    expect(late.totais).toBeUndefined();
    const empty = await world({}).run('viagens', { de: '2026-12-15', ate: '2026-12-20' });
    // Sem viagem nenhuma no sistema: só "Sem dados para este período", sem data a citar e sem explicar a carga.
    expect(empty.semDados).toBe(SEM_DADOS);
    expect(empty.fraseParaOUsuario).toBeUndefined();
    // A nota não manda citar uma data que não existe.
    expect(empty.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\): não há viagem em data nenhuma, então não há data a citar/);
    expect(empty.totais).toBeUndefined();
  });

  it('um dia só traz o dia aberto do quadro, com as quebras pelo prefixo do CCO', async () => {
    const boardDay = {
      date: '2026-12-08',
      holiday: null,
      fleet: { covered: 858, programmed: 903, estimated: true, vehicles: 424, scheduled: 430, pct: 95, note: null },
      failures: [{ id: 'e1', code: 'EV-1', vehicleId: 'v759', vehicleCode: '759', line: '8050-10', fichaKind: 'S', defect: 'Mecânica', reportedAt: local('2026-12-08', 9, 45).toISOString() }],
      trips: [],
      tripsTotal: { planned: 300, lost: 22, pct: 92.7 },
    };
    const { run, board } = world({ trips: TRIPS, events: EVENTS, boardDay });
    const out = await run('viagens', { de: '2026-12-08', ate: '2026-12-08' });
    expect(board.day).toHaveBeenCalledWith('2026-12-08');
    expect(out.diaAberto.frota).toMatchObject({ carrosQueRodaram: 424, cumprimentoDeFrotaPct: 95 });
    expect(out.diaAberto.quebrasDoDia.itens).toEqual([{ hora: '09:45', carro: '81759', linha: '8050-10', ficha: 'S', defeito: 'Mecânica' }]);
    const range = await run('viagens', { de: '2026-12-07', ate: '2026-12-08' });
    expect(range.diaAberto).toBeUndefined();
  });
});

describe('viagens_perdidas', () => {
  it('as duas contas saem lado a lado, cada uma com o nome certo e o cartão onde aparece', async () => {
    const { run } = world({ trips: TRIPS, events: EVENTS });
    const out = await run('viagens_perdidas', { de: '2026-12-07', ate: '2026-12-09' });
    expect(out.duasContas).toMatch(/DUAS contas/);
    expect(out.contaDaPlanilhaDeViagens).toMatchObject({ nome: NOME_PLANILHA, total: 100, programadas: 920, perdidasPct: '10,9%', cumprimentoPct: 89.1, dadosAte: '09/12/2026' });
    expect(out.contaDaPlanilhaDeViagens.ondeAparece).toMatch(/Dashboard/);
    expect(out.contaDoCCO).toMatchObject({ nome: NOME_CCO, total: 15, ocorrenciasComPerda: 4, dadosAte: '09/12/2026' });
    expect(out.contaDoCCO.ondeAparece).toMatch(/Dashboard/);
    expect(out.contaDoCCO.ondeAparece).not.toMatch(/Daily/);
    expect(NOME_PLANILHA).not.toBe(NOME_CCO);
    expect(JSON.stringify(out)).not.toMatch(FORBIDDEN);
  });

  it('abre a conta do CCO por quebra, defeito, grupo, linha, carro e dia', async () => {
    const { run } = world({ trips: TRIPS, events: EVENTS });
    const cco = (await run('viagens_perdidas', { de: '2026-12-07', ate: '2026-12-09' })).contaDoCCO;
    expect(cco.deQuebras).toMatchObject({ viagens: 9, ocorrencias: 3 });
    expect(cco.deOcorrenciasSemQuebra).toEqual({ viagens: 6, ocorrencias: 1 });
    expect(cco.porDefeitoDoCCO.itens).toEqual([
      { defeito: 'Mecânica', viagens: 10, ocorrencias: 2, parte: '66,7%' },
      { defeito: 'Sem defeito informado', viagens: 3, ocorrencias: 1, parte: '20%' },
      { defeito: 'Suspensão', viagens: 2, ocorrencias: 1, parte: '13,3%' },
    ]);
    expect(cco.porGrupoDoCCO[0]).toEqual({ grupo: 'PAM', nome: 'Ponto de atendimento da manutenção', viagens: 6, ocorrencias: 1 });
    expect(cco.porCarro.itens[0]).toEqual({ carro: '81759', viagens: 10, ocorrencias: 2 });
    expect(cco.porDia.itens).toEqual([
      { dia: '07/12 seg', viagens: 6, ocorrencias: 2 },
      { dia: '08/12 ter', viagens: 6, ocorrencias: 1 },
      { dia: '09/12 qua', viagens: 3, ocorrencias: 1 },
    ]);
  });

  it('a diferença entre as contas só sai quando as duas cobrem os mesmos dias', async () => {
    const { run } = world({ trips: TRIPS, events: EVENTS });
    const same = await run('viagens_perdidas', { de: '2026-12-07', ate: '2026-12-09' });
    expect(same.semOcorrenciaDeManutencaoLigada).toMatchObject({ viagens: 85, parteDaPlanilha: '85%' });
    const beyond = await run('viagens_perdidas', { de: '2026-12-07', ate: '2026-12-20' });
    expect(beyond.semOcorrenciaDeManutencaoLigada.aviso).toMatch(/Não calculado/);
    expect(beyond.contaDaPlanilhaDeViagens).toMatchObject({ dadosAte: '09/12/2026', fraseParaOUsuario: 'Viagens atualizadas até 09/12.' });
    expect(beyond.contaDaPlanilhaDeViagens.avisoPeriodo).toMatch(/^Nota interna \(não repita ao usuário\)/);
    expect(beyond.contaDoCCO.fraseParaOUsuario).toBe('Ocorrências do CCO atualizadas até 09/12.');
    expect(beyond.contaDoCCO.avisoPeriodo).toMatch(/^Nota interna \(não repita ao usuário\): .*não trate como zero perda/);
  });

  it('avisa o que não é carregado, pela mesma lista da integração', async () => {
    expect(CCO_NOT_LOADED).toEqual(expect.arrayContaining(['Colisão sem vítimas', 'Colisão com vítimas', 'Vandalismo', 'Falta de frota', 'Lacrado / Suspenso', 'Atraso falta de frota']));
    const out = await world({ trips: TRIPS, events: EVENTS }).run('viagens_perdidas', { de: '2026-12-07', ate: '2026-12-09' });
    for (const name of CCO_NOT_LOADED) expect(out.naoCarregado).toContain(name);
    expect(out.naoCarregado).toMatch(/nunca que não ocorreram/);
  });

  it('cartão da Daily: ontem (dia civil), 7 e 30 dias corridos até agora, e o aviso quando a fonte parou antes', async () => {
    const events = [...EVENTS, ev('2026-12-21', 'v759', 7), ev('2026-12-16', 'v015', 2), ev('2026-11-25', 'v015', 11), ev('2026-11-20', 'v015', 100)];
    const out = await world({ trips: TRIPS, events }).run('viagens_perdidas', { de: '2026-12-07', ate: '2026-12-09' });
    expect(out.cartaoDaDaily).toMatchObject({ ontem: 7, ultimos7Dias: 9, ultimos30Dias: 35, medida: NOME_CCO, ocorrenciasDoCCOAte: '21/12/2026' });
    expect(out.cartaoDaDaily.aviso).toBeUndefined();
    const stale = await world({ trips: TRIPS, events: EVENTS }).run('viagens_perdidas', { de: '2026-12-07', ate: '2026-12-09' });
    expect(stale.cartaoDaDaily).toMatchObject({ ontem: 0, ultimos30Dias: 15 });
    expect(stale.cartaoDaDaily).toMatchObject({ ocorrenciasDoCCOAte: '09/12/2026', fraseParaOUsuario: 'Ocorrências do CCO atualizadas até 09/12.' });
    expect(stale.cartaoDaDaily.aviso).toMatch(/^Nota interna \(não repita ao usuário\): .*falta de dado/);
    const none = await world({ trips: TRIPS, events: [] }).run('viagens_perdidas', { de: '2026-12-07', ate: '2026-12-09' });
    expect(none.cartaoDaDaily.aviso).toMatch(/Sem viagem perdida apurada pelo CCO/);
    expect(none.contaDoCCO.semDados).toBe(SEM_DADOS);
  });

  it('por carro só existe a conta do CCO; a da planilha diz que não existe por carro', async () => {
    const { run } = world({ trips: TRIPS, events: EVENTS });
    const out = await run('viagens_perdidas', { de: '2026-12-07', ate: '2026-12-09', carro: '8 1759' });
    expect(out.recorte).toEqual({ carro: '81759' });
    expect(out.contaDaPlanilhaDeViagens).toMatchObject({ valor: null });
    expect(out.contaDaPlanilhaDeViagens.aviso).toMatch(/não existe por carro/);
    expect(out.contaDoCCO.total).toBe(10);
    expect(out.contaDoCCO.porCarro).toBeUndefined();
    expect(out.cartaoDaDaily).toBeUndefined();
    expect(out.semOcorrenciaDeManutencaoLigada).toBeUndefined();
    const ghost = await run('viagens_perdidas', { de: '2026-12-07', ate: '2026-12-09', carro: '99999' });
    expect(ghost.encontrado).toBe(false);
  });

  it('por linha: a planilha da linha e as ocorrências anotadas nela, com e sem sufixo', async () => {
    const { run } = world({ trips: TRIPS, events: EVENTS });
    const out = await run('viagens_perdidas', { de: '2026-12-07', ate: '2026-12-09', linha: '8050-10' });
    expect(out.recorte).toEqual({ linha: '8050-10', linhasNasOcorrencias: '8050-10, 8050' });
    expect(out.contaDaPlanilhaDeViagens).toMatchObject({ total: 20, programadas: 300 });
    expect(out.contaDoCCO.total).toBe(6);
  });

  it('data final antes da inicial e período no futuro são erro', async () => {
    const { run } = world({ trips: TRIPS, events: EVENTS });
    expect((await run('viagens_perdidas', { de: '2026-12-09', ate: '2026-12-07' })).erro).toMatch(/antes da inicial/);
    expect((await run('viagens', { de: '2027-01-01', ate: '2027-01-02' })).erro).toMatch(/depois de hoje/);
  });
});

describe('tamanho da saída', () => {
  it('um mês cheio de linhas, dias e ocorrências cabe no teto do chat', async () => {
    const days = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);
    const lines = Array.from({ length: 64 }, (_, i) => `${8000 + i}-10`);
    const trips = days.flatMap((d) => lines.map((l, i) => trip(d, l, 100, i % 7)));
    const events = days.flatMap((d, k) => lines.map((l, i) => ev(d, FLEET[(i + k) % 3]!.id, 1 + (i % 3), { lineCode: l, ccoDefect: `Defeito ${i % 26}` })));
    const { run } = world({ trips, events });
    for (const name of ['viagens', 'viagens_perdidas']) {
      const out = await run(name, { de: '2026-11-01', ate: '2026-11-30', ...(name === 'viagens' ? { limite: 80 } : {}) });
      expect(JSON.stringify(out).length).toBeLessThan(14_000);
    }
  });
});
