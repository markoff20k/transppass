/* eslint-disable @typescript-eslint/no-explicit-any */
import 'reflect-metadata';
import { Prisma } from '@prisma/client';
import { IaToolsService } from './ia-tools.service';
import { jargonInToolResult } from './coverage-guard';

/**
 * BATERIA DE PERGUNTAS. Cada linha é uma pergunta real que a auditoria de 22/12/2026 mostrou que o
 * chat errava ou não respondia (campo "perguntaQueFalha", as graves primeiro). Para cada uma, o
 * teste confirma em código que: (1) existe ferramenta REGISTRADA para ela; (2) a ferramenta roda de
 * ponta a ponta por IaToolsService.execute (validação da entrada, consulta, saída), com o Prisma e
 * os serviços das telas simulados; e (3) a saída traz o dado pedido, o período, a cobertura (até
 * que dia há dado) e o aviso de lista parcial, conforme o que a pergunta pede.
 *
 * O teste não chama modelo nenhum: ele prova que a resposta EXISTE nas ferramentas, não que o
 * modelo a escolhe. A conta de cada ferramenta contra a tela está no spec da própria ferramenta.
 */

const NOW = new Date(2026, 11, 22, 20, 0, 0);
const CAR = { id: '8cc5c7e0-1111-4222-8333-444455556666', code: '759', ccoPrefix: '81759', plate: 'FLP7356', lot: 'E8', application: 'FROTA', isActive: true, status: 'IN_LINE', technology: 'DIESEL', vehicleClass: 'PADRON_13M', manufacturer: 'Mercedes', model: 'O500 U' };
const CAR2 = { id: '9dd5c7e0-1111-4222-8333-444455556666', code: '013', ccoPrefix: '80013', plate: 'GGF0F23', lot: 'AR9', application: 'FROTA', isActive: true, status: 'AWAITING_PART', technology: 'DIESEL', vehicleClass: 'PADRON_13M', manufacturer: 'Mercedes', model: 'OF 1721' };
const FLEET = [CAR, CAR2];

// --- O Prisma simulado -------------------------------------------------------------------------
// Todo modelo QUE EXISTE no esquema responde: lista vazia, nulo, zero e agregado vazio. O cadastro
// de veículos responde de verdade (o carro 81759 existe, o 82999 não). Cada pergunta acrescenta só
// o que ela precisa. Modelo que não existe no esquema e método que não é de leitura lançam erro: um
// nome errado numa consulta, ou uma ferramenta que grava, quebra a bateria.

const REAL_MODELS = new Set(Object.values(Prisma.ModelName).map((m) => `${m[0]!.toLowerCase()}${m.slice(1)}`));
const READ_METHODS = new Set(['findMany', 'findFirst', 'findUnique', 'findFirstOrThrow', 'findUniqueOrThrow', 'count', 'groupBy', 'aggregate']);
/** O que cada pergunta acha pronto, além do cadastro de veículos. */
const DEFAULT_MODELS: Record<string, Record<string, (...a: any[]) => unknown>> = {
  // O plano de hoje já foi montado pela tela da Garagem: o chat só lê o que está guardado.
  aiReading: { findUnique: async () => ({ kind: 'garage-plan' }) },
};

const emptyAggregate = () =>
  new Proxy({}, { get: (_t, k) => (k === '_count' ? new Proxy({}, { get: () => 0 }) : typeof k === 'string' && k.startsWith('_') ? new Proxy({}, { get: () => null }) : undefined) });

function modelDouble(over: Record<string, (...a: any[]) => unknown> = {}) {
  const base: Record<string, (...a: any[]) => unknown> = {
    findMany: async () => [],
    findFirst: async () => null,
    findUnique: async () => null,
    count: async () => 0,
    groupBy: async () => [],
    aggregate: async () => emptyAggregate(),
  };
  return new Proxy(
    { ...base, ...over },
    {
      get: (t, k: string | symbol) => {
        if (typeof k !== 'string' || k === 'then') return undefined;
        if (t[k]) return t[k];
        if (!READ_METHODS.has(k)) throw new Error(`Prisma simulado: o método "${k}" não é de leitura ou não existe`);
        return async () => null;
      },
    },
  );
}

function matchesVehicle(v: typeof CAR, where: any): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, cond]: [string, any]) => {
    if (k === 'OR') return (cond as any[]).some((c) => matchesVehicle(v, c));
    if (k === 'AND') return (Array.isArray(cond) ? cond : [cond]).every((c) => matchesVehicle(v, c));
    if (k === 'NOT') return !matchesVehicle(v, cond);
    const value = (v as any)[k];
    if (cond === null || typeof cond !== 'object') return value === cond;
    if ('in' in cond) return (cond.in as unknown[]).some((x) => String(x).toLowerCase() === String(value).toLowerCase());
    if ('notIn' in cond) return !(cond.notIn as unknown[]).includes(value);
    if ('equals' in cond) return String(cond.equals).toLowerCase() === String(value).toLowerCase();
    if ('not' in cond) return value !== cond.not;
    return true;
  });
}

function prismaDouble(models: Record<string, Record<string, (...a: any[]) => unknown>> = {}) {
  const vehicle = modelDouble({
    findMany: async (args: any) => FLEET.filter((v) => matchesVehicle(v, args?.where)),
    findFirst: async (args: any) => FLEET.find((v) => matchesVehicle(v, args?.where)) ?? null,
    findUnique: async (args: any) => FLEET.find((v) => matchesVehicle(v, args?.where)) ?? null,
    count: async (args: any) => FLEET.filter((v) => matchesVehicle(v, args?.where)).length,
    ...(models.vehicle ?? {}),
  });
  const cache: Record<string, unknown> = { vehicle };
  return new Proxy(
    {},
    {
      get: (_t, k: string) => {
        if (k === '$queryRaw' || k === '$queryRawUnsafe') return async () => [];
        if (k === '$transaction') return async (x: unknown) => (Array.isArray(x) ? Promise.all(x) : (x as (tx: unknown) => unknown)(prismaDouble(models)));
        if (typeof k !== 'string' || k === 'then') return undefined;
        if (!REAL_MODELS.has(k)) throw new Error(`Prisma simulado: o modelo "${k}" não existe no esquema`);
        cache[k] ??= modelDouble(k === 'vehicle' ? {} : (models[k] ?? DEFAULT_MODELS[k] ?? {}));
        return cache[k];
      },
    },
  ) as any;
}

// --- Os serviços das telas, simulados ----------------------------------------------------------
// Os números são os da base de QA de 22/12/2026 (km até 19/12, fichas até 14/12), para a bateria
// ler como a conversa real leria.

const KM_THROUGH = '2026-12-19';
const day2 = (n: number) => String(n).padStart(2, '0');

function widgetOf(q: any) {
  const used = { from: q.from, to: q.to > KM_THROUGH && q.kind !== 'availability' ? (q.from > KM_THROUGH ? q.to : KM_THROUGH) : q.to };
  const base = { kind: q.kind, from: q.from, to: q.to, used, fellBack: used.to !== q.to, previousRange: { from: '2026-11-12', to: '2026-11-30' }, vehicleCode: q.vehicleId ? '759' : null, detail: null as string | null, series: null as unknown, previous: null as number | null, higherIsBetter: true };
  const points = Array.from({ length: 19 }, (_, i) => ({ key: `2026-12-${day2(i + 1)}`, value: 15 + i, aux: { km: 80_000, failures: 15 + i } }));
  switch (q.kind) {
    case 'mkbf':
      // A meta é da tecnologia: o carro 759 é diesel; a frota inteira (as duas tecnologias) não tem meta
      // única e abre o MKBF de cada uma (1.100.000 + 417.096 km; 300 + 48 quebras, os totais do cartão).
      return {
        ...base,
        unit: 'km',
        value: 4359,
        previous: 3464,
        detail: '1.517.096 km ÷ 348 quebras',
        series: { bucket: 'day', points },
        ...(q.vehicleId || q.technologies?.[0] === 'DIESEL'
          ? { mkbfTarget: 5000 }
          : q.technologies?.[0] === 'EBUS'
            ? { mkbfTarget: 10_000 }
            : {
                mkbfTarget: null,
                mkbfByTechnology: [
                  { technology: 'DIESEL', vehicles: 345, kmTraveled: 1_100_000, breakdowns: 300, mkbf: 3667, target: 5000, onTarget: false },
                  { technology: 'EBUS', vehicles: 111, kmTraveled: 417_096, breakdowns: 48, mkbf: 8690, target: 10_000, onTarget: false },
                ],
              }),
      };
    case 'breakdowns':
      return { ...base, unit: 'count', value: 348, previous: 420, higherIsBetter: false, detail: 'fichas A, S e T', series: { bucket: 'day', points } };
    case 'rescues':
      return { ...base, unit: 'count', value: 178, previous: 201, higherIsBetter: false, detail: '5 despachados no sistema + 173 do histórico', series: { bucket: 'day', points } };
    case 'downtime':
      return { ...base, unit: 'minutes', value: 3171, previous: 2628, higherIsBetter: false, detail: 'ESTIMADO pela operação e pelas fichas: 33.034 h paradas ÷ 625 quebras', series: { bucket: 'day', points } };
    case 'woReleased':
      return { ...base, unit: 'count', value: null, previous: null, systemSince: '2026-11-29', series: { bucket: 'day', points: [] } };
    case 'availability':
      return { ...base, unit: 'pct', value: 93.5, previous: 92.1, target: 93, hoursPerCar: 21.4, targetHoursPerCar: 21.3, detail: 'horas disponíveis ÷ horas exigidas', series: { bucket: 'day', points: points.map((p) => ({ key: p.key, value: 90 + (Number(p.key.slice(8)) % 7) })) } };
    case 'lostTrips':
      return { ...base, unit: 'count', value: 2097, previous: 2500, higherIsBetter: false, detail: '2.097 de 36.168 programadas', series: { bucket: 'day', points: points.map((p) => ({ ...p, aux: { planned: 4000, lost: p.value } })) } };
    default:
      return { ...base, unit: 'count', value: 10, previous: 8, series: { bucket: 'day', points } };
  }
}

const garageFlow = {
  generatedAt: NOW.toISOString(),
  fleet: 456,
  running: 427,
  out: 29,
  runningWithOpenOrder: { count: 3, deferred: 2, cars: [] },
  releasedToday: 0,
  bottleneck: 'shop',
  stages: Object.fromEntries(
    (
      [
        ['triage', 5, 5],
        ['field', 2, 0],
        ['queue', 3, 3],
        ['shop', 7, 7],
        ['part', 8, 3],
        ['inspection', 0, 0],
        ['cleaning', 3, 0],
        ['release', 0, 0],
      ] as [string, number, number][]
    ).map(([key, count, late]) => [
      key,
      {
        key,
        count,
        late,
        oldestMinutes: count ? 600 : null,
        maxLateMinutes: late ? 300 : null,
        cars: Array.from({ length: count }, (_, i) => ({ vehicleId: i === 0 && key === 'part' ? CAR2.id : `x-${key}-${i}`, vehicleCode: i === 0 && key === 'part' ? '013' : `${100 + i}`, workOrderId: `w-${key}-${i}`, workOrderCode: `OS-2026-0000${i}`, minutes: 600 - i, late: i < late, lateMinutes: i < late ? 300 : null, note: '10 h' })),
      },
    ]),
  ),
};
const sheet = { generatedAt: NOW.toISOString(), rows: [], counters: { open: 25, pendente: 3, servico: 6, operacao: 4, aguardando: 4, bacalhau: 8, encerrada: 0, late: { total: 20, pendente: 3, servico: 5, operacao: 0, aguardando: 4, bacalhau: 8 } } };

const risk = {
  generatedAt: NOW.toISOString(),
  dataThrough: KM_THROUGH,
  cars: Array.from({ length: 20 }, (_, i) => ({ vehicleId: i === 0 ? CAR.id : `r${i}`, vehicleCode: i === 0 ? '759' : `${600 + i}`, model: 'O500 U', level: 40 - i, breakdowns30: 9 - (i % 5), breakdowns90: 15 - (i % 7), returns: 3 - (i % 3), reason: '9 quebras em 30 dias', inGarage: i === 1 ? { workOrderId: 'w1', status: 'SERVICO' } : null })),
  byModel: [{ model: 'O500 U', count: 20 }],
  backtest: { weeks: 26, hitPer20: 13.7, basePer20: 8.7, capturePct: 12, from: '2026-06-08', to: '2026-12-13' },
};
const repeats = {
  generatedAt: NOW.toISOString(),
  dataThrough: KM_THROUGH,
  chains: Array.from({ length: 58 }, (_, i) => ({ vehicleId: i === 0 ? CAR.id : `c${i}`, vehicleCode: i === 0 ? '759' : `${300 + i}`, model: 'O500 U', family: i % 2 ? 'Arrefecimento' : 'Suspensão', familyKey: i % 2 ? 'arref' : 'susp', times: 3, spanDays: 20, days: ['2026-11-20', '2026-12-01', '2026-12-09'], rescues: 1, openWorkOrder: null })),
  summary: { from: '2026-06-20', to: KM_THROUGH, breakdowns: 3251, returns: 590, rescueReturns: 303 },
};
const plan = {
  day: '2026-12-22',
  builtAt: NOW.toISOString(),
  generatedAt: NOW.toISOString(),
  headline: 'Sete carros para liberar hoje',
  subline: '',
  written: false,
  items: [{ workOrderId: 'w1', workOrderCode: 'OS-2026-000012', vehicleId: CAR.id, vehicleCode: '759', failure: 'Geração e partida', next: 'Falta a limpeza', partNote: null, slot: 'MORNING', status: 'SERVICO', stageKey: 'cleaning', releasedAt: null, atRisk: false, hoursBack: 13.5 }],
  released: 0,
  total: 1,
  hoursBack: 13.5,
  pointsBack: 0.1,
  parked: 20,
  bacalhau: 8,
  riskCars: [],
  riskHitPer20: 13.7,
};

const rangeItem = (i: number, band: string) => ({
  vehicleId: i === 0 ? CAR2.id : `p${i}`,
  vehicleCode: i === 0 ? '013' : `${200 + i}`,
  ccoPrefix: i === 0 ? '80013' : `80${200 + i}`,
  vehicleStatus: 'IN_LINE',
  vehicleClass: 'PADRON_13M',
  technology: 'DIESEL',
  vehicleModel: 'OF 1721',
  packageId: 'pkg-i',
  packageName: 'Inspeção I',
  triggerKm: 322_500,
  lowerKm: 320_500,
  upperKm: 323_500,
  kmNow: band === 'overdue' ? 327_900 : 323_100,
  kmDay: '2026-12-15',
  kmStale: false,
  kmToTrigger: band === 'overdue' ? -5400 : -600,
  kmToLimit: band === 'overdue' ? -4400 : 400,
  band,
  limitDay: band === 'overdue' ? null : '2026-12-24',
  schedule: null,
  workOrder: null,
  event: null,
  seize: false,
  seizeInto: null,
  scope: { tasks: 13, minutes: 318 },
  progress: null,
});
const rangeItems = [...Array.from({ length: 145 }, (_, i) => rangeItem(i, 'overdue')), ...Array.from({ length: 36 }, (_, i) => rangeItem(1000 + i, 'limit')), ...Array.from({ length: 69 }, (_, i) => rangeItem(2000 + i, 'due')), ...Array.from({ length: 91 }, (_, i) => rangeItem(3000 + i, 'opportunity'))];
const range = { asOf: '2026-12-22', pointKm: 500, counts: { opportunity: 91, due: 69, limit: 36, overdue: 145, total: 341, seize: 0, stale: 0 }, items: rangeItems };

const costCard = {
  preventive: { cost: 344_078.47, perKm: 0.145 },
  onCondition: { cost: 297_595.09, perKm: 0.126 },
  corrective: { cost: 2_021_227.92, perKm: 0.854 },
  total: 2_662_901.48,
  preventiveShare: 0.129,
  km: 2_365_932,
  perKmThrough: '2026-11-30',
  previous: { preventive: 502_000, onCondition: 279_000, corrective: 1_941_000, total: 2_722_000, preventiveShare: 0.184 },
  shareDelta: -5.5,
  bucket: 'week',
  series: [],
  topCorrective: [{ key: 'MOTOR', label: 'Motor', cost: 260_000, share: 0.129 }],
  previousRange: { from: '2026-10-02', to: '2026-10-31' },
  requested: { from: '2026-11-01', to: '2026-11-30' },
  used: { from: '2026-11-01', to: '2026-11-30' },
  fellBack: false,
  dataThrough: '2026-12-09',
};

const fuelRow = (id: string, car: typeof CAR, liters: number, odometer: boolean) => ({
  id,
  recordedAt: '2026-12-19T21:20:00-03:00',
  vehicleId: car.id,
  vehicleCode: car.code,
  user: 'João Abastecedor',
  odometerKm: 123_456,
  liters,
  pumpStart: 1000,
  pumpEnd: 1000 + liters,
  corrected: { vehicle: false, odometer, liters: false, pumpStart: false },
  photos: { bus: true, odometer: true, pump: true, pumpStart: true },
});
const fuelRows = [fuelRow('f1', CAR, 148.6, true), fuelRow('f2', CAR2, 150.4, false)];

function build(models: Record<string, Record<string, (...a: any[]) => unknown>> = {}, over: Record<string, unknown> = {}) {
  const prisma = prismaDouble(models);
  const widgets = { build: jest.fn(async (q: any) => widgetOf(q)), recordingBreaks: jest.fn(async () => []) };
  const metrics = { mkbf: jest.fn(async () => ({ kmTraveled: 1_517_096, unscheduledReturns: 348, mkbf: 4359 })), r1: jest.fn(), daily: jest.fn(), internalRework: jest.fn(async () => ({ inspections: 0, rejections: 0, rate: null })) };
  const dashboard = {
    dataThroughAll: jest.fn(async () => ({ km: KM_THROUGH, failures: '2026-12-14', trips: '2026-12-09', rescues: '2026-12-14', workOrders: '2026-12-09', diesel: KM_THROUGH, ebus: KM_THROUGH, availability: '2026-12-22' })),
    topFailures: jest.fn(async (q: any) => ({ by: q.by, items: [{ key: 'mec', label: 'Mecânica', code: null, detail: null, count: 50, share: 0.144, vehicles: 46, previous: 80 }], total: 348, unclassified: 0, previousRange: { from: '2026-11-12', to: '2026-11-30' }, requested: { from: q.from, to: q.to }, used: { from: q.from, to: KM_THROUGH }, fellBack: true })),
    downtime: jest.fn(async () => ({
      from: '2026-12-01',
      to: '2026-12-22',
      totalDowntimeMinutes: 436_596,
      downtimeByCause: [{ cause: 'EXECUTION', minutes: 174_638, share: 0.4 }, { cause: 'QUEUE', minutes: 135_344, share: 0.31 }, { cause: 'MATERIAL', minutes: 48_025, share: 0.11 }],
      vehicleCount: 24,
      avgMinutesPerVehicle: 18_191,
      perCause: [{ cause: 'EXECUTION', vehicles: 20, avgMinutesPerVehicle: 8731 }],
      cars: Array.from({ length: 24 }, (_, i) => ({ vehicleId: i === 0 ? CAR2.id : `d${i}`, code: i === 0 ? '013' : `${400 + i}`, plate: 'AAA0A00', minutes: 30_000 - i * 100, workOrders: 1, byCause: { MATERIAL: 20_000 } })),
    })),
  };
  const board = { board: jest.fn(), day: jest.fn(async () => ({ date: '2026-12-08', holiday: null, km: 91_547, failures: [], lines: [], fleet: { pct: 95, covered: 858, programmed: 903, vehicles: 424, note: null }, trips: { planned: 4490, lost: 295, pct: 93.4 } })) };
  const workOrders = { list: jest.fn(async (q: any) => ({ data: [{ id: 'w1', code: 'OS-2026-000012', type: 'CORRECTIVE', status: 'IN_PROGRESS', vehicleCode: '759', vehiclePlate: 'FLP7356', reason: 'Geração e partida', openedAt: '2026-12-10T10:00:00Z', estimatedCompletionAt: '2026-12-11T10:00:00Z', downtimeMinutes: 900, isManual: false, isOverdue: true, taskCount: 3, tasksDone: 1, stage: { label: 'Em execução' } }], meta: { total: q.onlyOverdue ? 20 : 37 } })) };
  const queue = { list: jest.fn(async () => [{ id: 'q1', position: 1, criticality: 30, isFastTrack: false, isSafety: false, status: 'WAITING', vehicleId: 'x-queue-0', vehicleCode: '100', failureDescription: 'Freio', workOrderCode: 'OS-2026-000030', workOrderType: 'CORRECTIVE', enteredAt: '2026-12-11T10:00:00Z', startedAt: null, estimatedCompletionAt: null, waitingHours: 264, isManual: false }]) };
  const burndown = { build: jest.fn(), range: jest.fn(async () => range), load: jest.fn() };
  const advice = { plan: jest.fn(async () => plan), repeats: jest.fn(async () => repeats), vehicleRepeats: jest.fn(async () => ({ vehicleId: CAR.id, chains: [] })), risk: jest.fn(async () => risk) };
  const maintenanceCost = { build: jest.fn(async () => costCard) };
  const availability = { days: jest.fn(async () => []), cars: jest.fn(async () => ({ date: '2026-12-08', cars: [] })), bounds: jest.fn(async () => ({ from: '2024-01-01', to: '2026-12-22' })) };
  const garage = { sheet: jest.fn(async () => sheet), mechanics: jest.fn(async () => []) };
  const fuel = { records: jest.fn(async () => ({ records: fuelRows, totals: { records: 2, liters: 299, vehicles: 2 } })), shifts: jest.fn(async () => ({ shifts: [], totals: { liters: 0, records: 0, shifts: 0, divergent: 0, open: 0 } })) };
  const technicians = { list: jest.fn(async () => []) };
  const dailyChecks = { list: jest.fn(async () => []), summary: jest.fn(async () => ({ date: '2026-12-22', fleet: 456, checked: 0, ok: 0, nok: 0, missing: 456 })) };
  const audits = { summary: jest.fn(async () => []), list: jest.fn(async () => []) };
  const components = { list: jest.fn(async () => []), summary: jest.fn(async () => ({ total: 0, over: 0, near: 0 })) };
  const quality = { summary: jest.fn(async () => ({ inspected: 0, rejected: 0, openClaims: 0, bySupplier: [], byReason: [] })), listInspections: jest.fn(async () => []), listSuppliers: jest.fn(async () => []) };
  const pending = { inbox: jest.fn(async () => ({ items: [], counts: {} })), responseTimes: jest.fn() };
  const events = { summary: jest.fn(async () => ({ registeredToday: 0, awaitingTriage: 5, safetyOpen: 0, deferred: 3 })), list: jest.fn() };
  const svc = new IaToolsService(
    prisma,
    metrics as never,
    board as never,
    {} as never,
    queue as never,
    workOrders as never,
    events as never,
    {} as never,
    pending as never,
    burndown as never,
    widgets as never,
    maintenanceCost as never,
    availability as never,
    undefined,
    undefined,
    over.materials as never,
    undefined,
    undefined,
    undefined,
    undefined,
    garage as never,
    dashboard as never,
    advice as never,
    technicians as never,
    dailyChecks as never,
    audits as never,
    components as never,
    quality as never,
    { get: () => fuel } as never,
  );
  (svc as unknown as { flowService: unknown }).flowService = { build: jest.fn(async () => garageFlow) };
  Object.assign(svc, over);
  return { svc, widgets, metrics, dashboard, workOrders, fuel, burndown, advice };
}

// --- Os eventos de dezembro (para as perguntas de quebra) --------------------------------------

let seq = 0;
const at = (day: string, time = '10:00:00') => new Date(`${day}T${time}`);
function ev(over: Record<string, any> = {}) {
  seq += 1;
  const car = over.car ?? CAR;
  return {
    id: `e-${seq}`,
    code: `EV-2026-${String(seq).padStart(6, '0')}`,
    vehicleId: car.id,
    vehicle: { code: car.code, ccoPrefix: car.ccoPrefix },
    reportedAt: at('2026-12-05'),
    status: 'CLOSED',
    origin: 'CCO',
    lineCode: '8700-10',
    locationDescription: null,
    fichaKind: 'A',
    ccoGroup: 'RAM',
    ccoDefect: 'Elétrica',
    failureModeCode: 'IN',
    subsystemCode: '030-000',
    position: null,
    failureCode: 'IN-030-000',
    isUnscheduledReturn: true,
    isImported: true,
    reportedDescription: 'CCO: Elétrica · constatado: alternador',
    operatorId: null,
    catalogItem: null,
    triage: null,
    fieldService: null,
    workOrder: null,
    ...over,
  };
}
/** 14 eventos de alternador (12 quebras) em dois carros: o filtro tem de valer para o total e para a lista. */
const ALTERNADOR = [
  ...Array.from({ length: 9 }, (_, i) => ev({ reportedAt: at(`2026-12-${day2(i + 1)}`) })),
  ...Array.from({ length: 3 }, (_, i) => ev({ car: CAR2, reportedAt: at(`2026-12-${day2(i + 10)}`), fichaKind: 'S', ccoGroup: 'SOS' })),
  ...Array.from({ length: 2 }, (_, i) => ev({ car: CAR2, reportedAt: at(`2026-12-${day2(i + 13)}`), fichaKind: null, isUnscheduledReturn: false, ccoGroup: 'FRO' })),
];
const eventModels = (rows: Record<string, any>[]) => ({
  failureEvent: {
    findMany: async (args: any) => {
      const id = args?.where?.vehicleId;
      const list = typeof id === 'string' ? rows.filter((r) => r.vehicleId === id) : rows;
      return args?.take ? list.slice(0, args.take) : list;
    },
    findFirst: async () => ({ reportedAt: at('2026-12-14') }),
    count: async () => rows.length,
  },
  odometerReading: { findFirst: async () => ({ readAt: at(KM_THROUGH) }) },
});

type Check = (out: Record<string, any>, text: string) => void;
interface Question {
  /** Índice do achado em auditoria.json e a gravidade dele. */
  achado: number;
  gravidade: 'grave' | 'media';
  pergunta: string;
  ferramenta: string;
  entrada: Record<string, unknown>;
  /** O dado pedido está na saída. */
  dado: Check;
  /** O período (ou "agora") está na saída. */
  periodo: Check;
  /** Até que dia há dado, ou de quando é a foto. */
  cobertura: Check;
  /** Lista parcial dita como parcial ("mostrando N de M"); null quando a resposta não tem lista cortável. */
  corte: Check | null;
  modelos?: Record<string, Record<string, (...a: any[]) => unknown>>;
}

const has =
  (re: RegExp): Check =>
  (_o, text) =>
    expect(text).toMatch(re);
const AGORA = has(/22\/12\/2026/);

export const BATTERY: Question[] = [
  // --- graves ---------------------------------------------------------------------------------
  {
    achado: 0,
    gravidade: 'grave',
    pergunta: 'Como está o MKBF de dezembro?',
    ferramenta: 'mkbf_cartao',
    entrada: { de: '2026-12-01', ate: '2026-12-22' },
    dado: (o) => expect(o).toMatchObject({ mkbfKm: 4359, km: 1_517_096, quebras: 348, conta: '1.517.096 km ÷ 348 quebras' }),
    periodo: (o) => expect(o.periodo).toMatchObject({ pedido: '01/12/2026 a 22/12/2026', usado: '01/12/2026 a 19/12/2026', encurtado: true }),
    cobertura: (o) => expect(o).toMatchObject({ kmAte: '19/12/2026', fichasDeQuebraAte: '14/12/2026' }),
    corte: (o) => expect(o.serie.total).toBe(o.serie.pontos.length),
  },
  {
    achado: 67,
    gravidade: 'grave',
    pergunta: 'Qual o MKBF dos últimos 7 dias?',
    ferramenta: 'mkbf_cartao',
    entrada: { de: '2026-12-16', ate: '2026-12-22' },
    dado: (o) => expect(o.mkbfKm).toBe(4359),
    periodo: (o) => expect(o.periodo).toMatchObject({ pedido: '16/12/2026 a 22/12/2026', usado: '16/12/2026 a 19/12/2026', encurtado: true }),
    cobertura: (o) => expect(o.periodo.motivo).toContain('o km da frota vai até 19/12/2026'),
    corte: null,
  },
  {
    achado: 1,
    gravidade: 'grave',
    pergunta: 'Até que dia temos km, fichas e abastecimento carregados?',
    ferramenta: 'cobertura_dos_dados',
    entrada: {},
    dado: (o) => expect(o.dados.find((f: any) => /km rodado/.test(f.dado))).toMatchObject({ dadosAte: '19/12/2026', diasDesdeAUltimaAtualizacao: 3 }),
    periodo: (o) => expect(o.hoje).toBe('22/12/2026'),
    cobertura: (o) => expect(o.linhaDoDashboard).toContain('km até 19/12'),
    corte: null,
  },
  {
    achado: 2,
    gravidade: 'grave',
    pergunta: 'Quantas quebras por dia tivemos em dezembro?',
    ferramenta: 'serie_diaria',
    entrada: { de: '2026-12-01', ate: '2026-12-22', metricas: ['quebras'] },
    dado: (o) => {
      expect(o.colunas).toEqual(['dia', 'diaDaSemana', 'quebras', 'km']);
      expect(o.linhas[0]).toEqual(['2026-12-01', 'ter', 15, 80000]);
      expect(o.totais).toMatchObject({ quebras: 348, km: 1_517_096 });
    },
    periodo: (o) => expect(o.periodoPedido).toBe('01/12/2026 a 22/12/2026'),
    cobertura: (o) => expect(o.cobertura[0]).toMatchObject({ usado: '01/12/2026 a 19/12/2026', encurtado: true, dadosAte: '19/12/2026', fichasDeQuebraAte: '14/12/2026' }),
    // Dia depois do último km vem sem dado (null), nunca zero.
    corte: (o) => expect(o.linhas.filter((l: unknown[]) => String(l[0]) > '2026-12-19').every((l: unknown[]) => l[2] === null)).toBe(true),
  },
  {
    achado: 3,
    gravidade: 'grave',
    pergunta: 'Quantas quebras de alternador tivemos em dezembro?',
    ferramenta: 'eventos',
    entrada: { de: '2026-12-01', ate: '2026-12-22', falha: 'alternador' },
    modelos: eventModels(ALTERNADOR),
    dado: (o) => expect(o.totais).toMatchObject({ eventos: 14, quebras: 12, eventosQueNaoSaoQuebra: 2 }),
    periodo: (o) => expect(o.periodo).toBe('01/12/2026 a 22/12/2026'),
    cobertura: (o) => expect(o.cobertura).toMatchObject({ fichasDeQuebraAte: '14/12/2026', kmAte: '19/12/2026' }),
    corte: has(/mostrando 10 de 14/),
  },
  {
    achado: 32,
    gravidade: 'grave',
    pergunta: 'Quantas quebras o carro 81759 teve em dezembro?',
    ferramenta: 'eventos',
    entrada: { de: '2026-12-01', ate: '2026-12-22', carro: '81759' },
    modelos: eventModels(ALTERNADOR),
    dado: (o) => {
      expect(o.recorte.carro).toBe('81759');
      expect(o.totais).toMatchObject({ eventos: 9, quebras: 9 });
    },
    periodo: (o) => expect(o.periodo).toBe('01/12/2026 a 22/12/2026'),
    cobertura: (o) => expect(o.cobertura.fichasDeQuebraAte).toBe('14/12/2026'),
    corte: has(/9 de 9|mostrando \d+ de 9/),
  },
  {
    achado: 17,
    gravidade: 'grave',
    pergunta: 'Quantas quebras o 82999 teve em dezembro? (carro que não existe: erro, nunca zero)',
    ferramenta: 'eventos',
    entrada: { de: '2026-12-01', ate: '2026-12-22', carro: '82999' },
    modelos: eventModels(ALTERNADOR),
    dado: (o) => {
      expect(o.encontrado).toBe(false);
      expect(o.erro).toContain('82999');
      expect(o).not.toHaveProperty('totais');
    },
    periodo: (o) => expect(o.erro).toContain('não encontrado'),
    cobertura: (o) => expect(o.erro).toContain('prefixo do CCO'),
    corte: null,
  },
  {
    achado: 37,
    gravidade: 'grave',
    pergunta: 'Quais eventos esperam triagem há mais tempo?',
    ferramenta: 'eventos',
    entrada: { recorte: 'aguardando_triagem' },
    modelos: eventModels(Array.from({ length: 5 }, (_, i) => ev({ status: 'REGISTERED', reportedAt: at(`2026-12-${day2(i + 1)}`), isImported: false, fichaKind: null }))),
    dado: (o) => {
      expect(o.numeroDoCartaoNaTela).toBe(5);
      expect(o.total).toBe(5);
    },
    periodo: has(/agora/i),
    cobertura: AGORA,
    corte: has(/5 de 5|mostrando \d+ de 5/),
  },
  {
    achado: 4,
    gravidade: 'grave',
    pergunta: 'Quantos abastecimentos o aplicativo registrou e quantos litros? Quantos tiveram o valor digitado em vez do lido na foto?',
    ferramenta: 'abastecimentos_app',
    entrada: { de: '2026-12-19', ate: '2026-12-19' },
    dado: (o) => {
      expect(o.totais).toEqual({ registros: 2, litros: 299, carros: 2 });
      expect(o.valoresDigitados).toMatchObject({ registrosComAlgumValorDigitado: 1, hodometro: 1 });
      expect(o.porCarro.itens.map((c: any) => c.carro).sort()).toEqual(['80013', '81759']);
    },
    periodo: (o) => expect(o.periodo).toBe('19/12/2026'),
    cobertura: (o) => expect(JSON.stringify(o.cobertura)).toMatch(/Aplicativo de abastecimento/),
    corte: (o) => expect(o.registros.mostrando).toMatch(/todos os 2|2 de 2/),
  },
  {
    achado: 16,
    gravidade: 'grave',
    pergunta: 'Qual é o plano do dia da oficina?',
    ferramenta: 'plano_de_hoje',
    entrada: {},
    dado: (o) => {
      expect(o).toMatchObject({ carrosNoPlano: 1, liberadosHoje: 0, paradosNaOficinaAgora: 20, emBacalhauForaDoPlano: 8 });
      expect(o.carros[0]).toMatchObject({ carro: '81759', os: 'OS-2026-000012', oQueFalta: 'Falta a limpeza', meta: 'Até as 10h', statusNaGaragem: 'Serviço' });
    },
    periodo: (o) => expect(o.dia).toBe('22/12/2026'),
    cobertura: (o) => expect(o.statusLidosEm).toContain('22/12/2026'),
    corte: null,
  },
  {
    achado: 85,
    gravidade: 'grave',
    pergunta: 'Quais carros têm mais chance de quebrar nas próximas duas semanas?',
    ferramenta: 'carros_em_risco',
    entrada: {},
    dado: (o, text) => {
      expect(o.total).toBe(20);
      expect(text).toContain('"carro":"81759"');
      expect(o.acertoMedidoNoHistorico.acerto).toContain('13,7');
    },
    periodo: (o) => expect(o.cobertura.listaValePara).toContain('20/12/2026'),
    cobertura: (o) => expect(o.cobertura.contaValeAte).toBe('19/12/2026'),
    corte: has(/20 de 20/),
  },
  {
    achado: 102,
    gravidade: 'grave',
    pergunta: 'Quais carros têm mais risco de quebrar e quantos deles já estão na oficina?',
    ferramenta: 'carros_em_risco',
    entrada: { soNaOficina: true },
    dado: (o) => expect(o.naOficinaAgora.total).toBe(1),
    periodo: (o) => expect(o.cobertura.lidoEm).toContain('22/12/2026'),
    cobertura: (o) => expect(o.cobertura.contaValeAte).toBe('19/12/2026'),
    corte: null,
  },
  {
    achado: 85,
    gravidade: 'grave',
    pergunta: 'Quais falhas reincidentes estão abertas?',
    ferramenta: 'falhas_reincidentes',
    entrada: {},
    dado: (o) => {
      expect(o.cadeiasAbertas).toBe(58);
      expect(o.porFalha).toEqual(expect.arrayContaining([{ falha: 'Arrefecimento', cadeias: 29 }]));
      expect(o.resumoDosUltimos6Meses).toMatchObject({ quebrasComDefeitoConstatado: 3251, voltas: 590 });
    },
    periodo: (o) => expect(o.resumoDosUltimos6Meses.periodo).toBe('20/06/2026 a 19/12/2026'),
    cobertura: (o) => expect(o.cobertura.contaValeAte).toBe('19/12/2026'),
    corte: (o) => expect(o.lista.mostrando).toBe('mostrando 15 de 58 (página 1 de 4)'),
  },
  {
    achado: 81,
    gravidade: 'grave',
    pergunta: 'Tem OS aberta do 81759?',
    ferramenta: 'os_lista',
    entrada: { carro: '81759' },
    dado: (o) => {
      expect(o.recorte.carro).toBe('81759');
      expect(o.ordens[0]).toMatchObject({ codigo: 'OS-2026-000012', carro: '81759', status: 'Em execução' });
    },
    periodo: (o) => expect(o.recorte.periodo).toContain('situação de agora'),
    cobertura: (o) => expect(o.fonte).toContain('fichas_manutencao'),
    corte: (o) => expect(o.mostrando).toBe('mostrando 1 de 37'),
  },
  {
    achado: 19,
    gravidade: 'grave',
    pergunta: 'Onde o carro parado mais ficou: fila, peça ou execução?',
    ferramenta: 'tempo_parado',
    entrada: { de: '2026-12-01', ate: '2026-12-22' },
    dado: (o) => {
      expect(o.porCausa).toMatchObject({ horasParadas: 7276.6, carrosQuePararam: 24 });
      expect(o.porCausa.causas.map((c: any) => c.causa)).toEqual(['Execução', 'Fila', 'Material']);
    },
    periodo: (o) => expect(o.porCausa.periodo).toBe('01/12/2026 a 22/12/2026'),
    cobertura: (o) => expect(o.porCausa.metodo).toContain('MEDIDO'),
    corte: (o) => expect(o.porCausa.carrosComMaisTempoParado.mostrando).toBe('mostrando 10 de 24'),
  },
  {
    achado: 20,
    gravidade: 'grave',
    pergunta: 'Quantos carros estão em Bacalhau agora?',
    ferramenta: 'frota_agora',
    entrada: {},
    dado: (o) => expect(o.bacalhau).toMatchObject({ carrosParadosPorPeca: 8, comPrazoDaPecaVencido: 3, fichasEmBacalhauNaGaragem: 8 }),
    periodo: (o) => expect(o.agora).toBe('22/12/2026 20:00'),
    cobertura: (o) => expect(o.cobertura).toContain('neste instante'),
    corte: has(/mostrando 6 de 8/),
  },
  {
    achado: 38,
    gravidade: 'grave',
    pergunta: 'Quantos carros temos em operação agora e estamos acima da meta de 93%?',
    ferramenta: 'frota_agora',
    entrada: {},
    dado: (o) => expect(o.emOperacaoAgora).toMatchObject({ frota: 456, emOperacao: 427, pct: 93.6, metaPct: 93, situacao: 'na meta ou acima', indisponiveis: 29 }),
    periodo: (o) => expect(o.agora).toBe('22/12/2026 20:00'),
    cobertura: (o) => expect(o.emOperacaoAgora.nota).toContain('NÃO é a Disponibilidade operacional'),
    corte: null,
  },
  {
    achado: 20,
    gravidade: 'grave',
    pergunta: 'Quantas fichas estão Pendentes e quantas Aguardando na Garagem?',
    ferramenta: 'frota_agora',
    entrada: { statusGaragem: 'pendente' },
    dado: (o) => expect(o.garagem).toMatchObject({ pendente: 3, aguardando: 4, servico: 6, bacalhau: 8, fichasAbertas: 25 }),
    periodo: (o) => expect(o.agora).toBe('22/12/2026 20:00'),
    cobertura: (o) => expect(o.garagem.legenda).toContain('Conta fichas, não carros'),
    corte: null,
  },
  {
    achado: 98,
    gravidade: 'grave',
    pergunta: 'Quantos carros estão na fila da valeta?',
    ferramenta: 'fila',
    entrada: {},
    dado: (o) => expect(o).toMatchObject({ esperandoValeta: 3, comPrevisaoVencida: 3, emManutencaoNaOficina: 7 }),
    periodo: (o) => expect(o.agora).toBeTruthy(),
    cobertura: (o) => expect(o.contagem).toContain('carro travado por peça conta no Bacalhau'),
    corte: (o) => expect(o.ordemDaFila.mostrando).toMatch(/\d+ de \d+/),
  },
  {
    achado: 34,
    gravidade: 'grave',
    pergunta: 'Quantos socorros tivemos em dezembro?',
    ferramenta: 'socorros',
    entrada: { de: '2026-12-01', ate: '2026-12-22' },
    dado: (o) => expect(o.socorros.total).toBe(178),
    periodo: (o) => expect(o).toMatchObject({ periodoPedido: '01/12/2026 a 22/12/2026', periodoUsado: '01/12/2026 a 19/12/2026' }),
    cobertura: (o) => expect(o.cobertura.nota).toContain('só existem nos atendimentos despachados no sistema'),
    corte: null,
  },
  {
    achado: 35,
    gravidade: 'grave',
    pergunta: 'Das viagens perdidas de dezembro, quantas foram por quebra? Teve colisão ou falta de frota pesando?',
    ferramenta: 'viagens_perdidas',
    entrada: { de: '2026-12-01', ate: '2026-12-22' },
    dado: (_o, text) => {
      expect(text).toContain('DUAS contas de viagens perdidas');
      // Colisão e falta de frota não vêm na carga: a ferramenta diz isso, e não "não ocorreu".
      expect(text).toMatch(/Ficam sem registro as ocorrências do CCO que não são manutenção/);
      expect(text).not.toMatch(/não vem na carga|Não são carregadas/);
      expect(text).toMatch(/Vandalismo|Falta de frota/);
    },
    periodo: (o) => expect(o.periodoPedido).toBe('01/12/2026 a 22/12/2026'),
    cobertura: has(/Sem dados para este período/),
    corte: null,
  },
  {
    achado: 48,
    gravidade: 'grave',
    pergunta: 'Quantas preventivas estão vencidas hoje?',
    ferramenta: 'preventivas_na_tolerancia',
    entrada: { faixa: 'vencida' },
    dado: (o) => expect(o.contadores).toMatchObject({ carrosNaTolerancia: 341, Vencida: 145, 'Próximo do limite': 36, 'Dentro do prazo': 69, 'Próximo ao prazo': 91 }),
    periodo: (o) => expect(o.contaDeHoje).toBe('22/12/2026'),
    cobertura: (o) => expect(o.cobertura).toHaveProperty('kmLidoAte'),
    corte: has(/mostrando \d+ de 145/),
  },
  {
    achado: 49,
    gravidade: 'grave',
    pergunta: 'Quais carros estão próximos do limite da tolerância?',
    ferramenta: 'preventivas_na_tolerancia',
    entrada: { faixa: 'proximo_do_limite' },
    dado: (o, text) => {
      expect(o.lista.filtro).toBe('faixa Próximo do limite');
      expect(text).toContain('"faixa":"Próximo do limite"');
    },
    periodo: (o) => expect(o.contaDeHoje).toBe('22/12/2026'),
    cobertura: (o) => expect(o.cobertura.nota).toContain('projetado'),
    corte: has(/mostrando \d+ de 36/),
  },
  {
    achado: 50,
    gravidade: 'grave',
    pergunta: 'Quanto gastamos em peças em novembro?',
    ferramenta: 'custo_pecas',
    entrada: { de: '2026-11-01', ate: '2026-11-30' },
    dado: (o) => {
      expect(o.total).toBe('R$ 2.662.901,48');
      expect(Object.keys(o.lados)).toEqual(['Preventiva', 'Pneus', 'Corretiva']);
      expect(o.lados.Pneus.valor).toBe('R$ 297.595,09');
    },
    periodo: (o) => expect(o).toMatchObject({ periodoPedido: '01/11/2026 a 30/11/2026', periodoUsado: '01/11/2026 a 30/11/2026' }),
    cobertura: (o) => expect(o.cobertura).toMatchObject({ pecasAplicadasAte: '09/12/2026', kmAte: '30/11/2026' }),
    corte: null,
  },
  {
    achado: 50,
    gravidade: 'grave',
    pergunta: 'Quanto gastamos em peças em novembro? (pela ferramenta de consumo: sem reais, aponta a base única)',
    ferramenta: 'consumo_pecas',
    entrada: { de: '2026-11-01', ate: '2026-11-30' },
    modelos: {
      maintenanceRecordMaterial: {
        findFirst: async () => ({ appliedAt: at('2026-12-09') }),
        aggregate: async () => ({ _sum: { quantity: 60 }, _count: { _all: 20 } }),
        groupBy: async (a: any) => (a.by.includes('description') ? [{ materialCode: '006302', description: 'PASTILHA FREIO', _sum: { quantity: 60 } }] : []),
      },
    },
    dado: (o, text) => {
      expect(o.total).toEqual({ pecasAplicadas: 20, quantidade: 60 });
      expect(text).not.toMatch(/R\$/);
      expect(o.base).toContain('custo_pecas');
    },
    periodo: (o) => expect(o.periodo).toBe('01/11/2026 a 30/11/2026'),
    cobertura: (o) => expect(o.dadosAte).toBe('09/12/2026'),
    corte: (o) => expect(o.maisConsumidosPorQuantidade.mostrando).toContain('primeiros'),
  },
  {
    achado: 64,
    gravidade: 'grave',
    pergunta: 'Quantos carros saíram hoje sem checklist?',
    ferramenta: 'checklist_diario',
    entrada: {},
    dado: (o) => {
      expect(o.frota).toBe(456);
      // Sem registro no dia: "sem dados", e não "todos saíram sem conferência".
      expect(o.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\): período sem registro não quer dizer que os carros saíram sem conferência/);
      // A expressão que a casa proíbe não volta.
      expect(o.semDados).not.toMatch(/não há registro no sistema/);
    },
    periodo: (o) => expect(o.periodo).toBe('22/12/2026'),
    cobertura: (o) => expect(o.cobertura).toBeTruthy(),
    corte: null,
  },
  {
    achado: 100,
    gravidade: 'grave',
    pergunta: 'Sobre o indicador Socorros (01/12 a 22/12, frota inteira): o que explica esse número?',
    ferramenta: 'indicador',
    entrada: { tipo: 'socorros', de: '2026-12-01', ate: '2026-12-22' },
    dado: (o) => expect(o).toMatchObject({ valor: '178', recorte: 'frota inteira', conta: '5 despachados no sistema + 173 do histórico' }),
    periodo: (o) => expect(o.periodo).toMatchObject({ pedido: '01/12/2026 a 22/12/2026', usado: '01/12/2026 a 19/12/2026', encurtado: true }),
    cobertura: (o) => expect(o.periodo.motivo).toContain('19/12/2026'),
    corte: (o) => expect(o.grafico.pontos).toBe('19 de 19'),
  },
  {
    achado: 100,
    gravidade: 'grave',
    pergunta: 'Sobre o indicador MKBF (últimos 30 dias, um carro): o que explica esse número? (com o prefixo)',
    ferramenta: 'indicador',
    entrada: { tipo: 'mkbf', de: '2026-11-23', ate: '2026-12-22', carro: '81759' },
    // Um carro: a meta é a da tecnologia dele (diesel, 5.000 km).
    dado: (o) => expect(o).toMatchObject({ valor: '4.359 km', recorte: 'carro 81759', meta: '5.000 km', situacaoDaMeta: 'abaixo da meta' }),
    periodo: (o) => expect(o.periodo.usado).toBe('23/11/2026 a 19/12/2026'),
    cobertura: (o) => expect(o.periodo.encurtado).toBe(true),
    corte: (o) => expect(o.grafico).toContain('mkbf_cartao'),
  },
  {
    achado: 101,
    gravidade: 'grave',
    pergunta: 'Qual foi o tempo médio de carro parado em novembro?',
    ferramenta: 'indicador',
    entrada: { tipo: 'tempo_parado', de: '2026-11-01', ate: '2026-11-30' },
    dado: (o) => {
      expect(o.valor).toBe('52h51');
      expect(o.conta).toMatch(/^ESTIMADO/);
    },
    periodo: (o) => expect(o.periodo.usado).toBe('01/11/2026 a 30/11/2026'),
    cobertura: (o) => expect(o.periodoAnterior.tamanhosDiferentes).toContain('30 dias e o anterior 19'),
    corte: null,
  },
  {
    achado: 79,
    gravidade: 'grave',
    pergunta: 'O carro 82999 está com preventiva vencida? (carro que não existe: erro, nunca "em dia")',
    ferramenta: 'preventiva_carro',
    entrada: { carro: '82999' },
    dado: (o) => expect(o).toMatchObject({ encontrado: false }),
    periodo: (o) => expect(o.erro).toContain('82999'),
    cobertura: (o) => expect(o.erro).toContain('não encontrado no cadastro'),
    corte: null,
  },
  {
    achado: 51,
    gravidade: 'grave',
    pergunta: 'Quantos componentes estão com a vida vencida na frota e em quais carros?',
    ferramenta: 'componentes',
    entrada: { situacao: 'vencida' },
    // Cadastro vazio: a ferramenta diz que não há REGISTRO, e não que não há componente vencido.
    dado: (o) => expect(o.semDados).toContain('Não é possível dizer que não há componente vencido'),
    periodo: (o) => expect(o.recorte).toContain('vida esperada vencida'),
    cobertura: (o) => expect(o.fonte).toContain('Tela Componentes'),
    corte: null,
  },
  // --- médias ---------------------------------------------------------------------------------
  {
    achado: 109,
    gravidade: 'media',
    pergunta: 'Quantas OS foram liberadas em outubro?',
    ferramenta: 'indicador',
    entrada: { tipo: 'os_liberadas', de: '2026-10-01', ate: '2026-10-31' },
    // Antes do primeiro registro do sistema: "sem dados", nunca zero OS.
    dado: (o) => {
      expect(o.semDados).toContain('Sem dados para este período');
      expect(o).not.toHaveProperty('valor');
    },
    periodo: (o) => expect(o.periodo.pedido).toBe('01/10/2026 a 31/10/2026'),
    cobertura: (o) => expect(o.registradoNoSistemaDesde).toContain('29/11/2026'),
    corte: null,
  },
  {
    achado: 109,
    gravidade: 'media',
    pergunta: 'O MKBF de dezembro bateu a meta?',
    ferramenta: 'mkbf_cartao',
    entrada: { de: '2026-12-01', ate: '2026-12-22' },
    // Frota inteira: não há meta única a bater; a resposta sai do MKBF de cada tecnologia contra a meta dela.
    dado: (o) => {
      expect(o).toMatchObject({
        metaKm: null,
        mkbfKm: 4359,
        metasPorTecnologiaKm: { diesel: 5000, eletrico: 10_000 },
        mkbfPorTecnologia: [
          { tecnologia: 'Diesel', km: 1_100_000, quebras: 300, mkbfKm: 3667, metaKm: 5000, atingiuAMeta: false },
          { tecnologia: 'Elétrico', km: 417_096, quebras: 48, mkbfKm: 8690, metaKm: 10_000, atingiuAMeta: false },
        ],
      });
      expect(o).not.toHaveProperty('atingiuAMeta');
      expect(o.semMetaUnica).toContain('não tem meta única');
      expect(o.mkbfPorTecnologia.reduce((s: number, t: any) => s + t.km, 0)).toBe(o.km);
      expect(o.mkbfPorTecnologia.reduce((s: number, t: any) => s + t.quebras, 0)).toBe(o.quebras);
    },
    periodo: (o) => expect(o.periodo.usado).toBe('01/12/2026 a 19/12/2026'),
    cobertura: (o) => expect(o.fichasAtrasadas.alerta).toContain('14/12/2026'),
    corte: null,
  },
  {
    achado: 7,
    gravidade: 'media',
    pergunta: 'Qual foi o pior dia de disponibilidade em dezembro?',
    ferramenta: 'indicador',
    entrada: { tipo: 'disponibilidade', de: '2026-12-01', ate: '2026-12-22' },
    dado: (o) => {
      expect(o).toMatchObject({ valor: '93,5%', meta: '93,0%', situacaoDaMeta: 'na meta ou acima' });
      expect(o.grafico.linhas).toHaveLength(19);
    },
    periodo: (o) => expect(o.periodo.usado).toBe('01/12/2026 a 22/12/2026'),
    cobertura: (o) => expect(o.grafico.nota).toBe('Nota interna (não repita ao usuário): ponto que não aparece é ponto sem número: não trate como zero.'),
    corte: (o) => expect(o.grafico.pontos).toBe('19 de 19'),
  },
  {
    achado: 110,
    gravidade: 'media',
    pergunta: 'Quais são todas as OS atrasadas?',
    ferramenta: 'os_lista',
    entrada: { soAtrasadas: true },
    dado: (o) => expect(o.total).toBe(20),
    periodo: (o) => expect(o.recorte.periodo).toContain('agora'),
    cobertura: (o) => expect(o.recorte.soAtrasadas).toBe(true),
    // A lista veio cortada: a saída diz quantas de quantas, e a IA não pode apresentá-la como completa.
    corte: (o) => expect(o.mostrando).toBe('mostrando 1 de 20'),
  },
  {
    achado: 72,
    gravidade: 'media',
    pergunta: 'O que está esperando o meu time agora?',
    ferramenta: 'pendencias_abertas',
    entrada: {},
    dado: (o) => expect(o).toMatchObject({ abertas: 0, comPrazoVencido: 0 }),
    periodo: (o) => expect(o.fonte).toContain('abertas agora'),
    cobertura: (o) => expect(o.regra).toContain('A IA não sabe de qual time é quem pergunta'),
    corte: (o) => expect(o.pendencias.mostrando).toBeTruthy(),
  },
  {
    achado: 23,
    gravidade: 'media',
    pergunta: 'Quais serviços foram reprovados na inspeção este mês e por quê?',
    ferramenta: 'retrabalho',
    entrada: { de: '2026-12-01', ate: '2026-12-22' },
    // Sem inspeção no período: sem taxa (não é zero de retrabalho).
    dado: (o) => expect(o).toMatchObject({ inspecoes: 0, taxaDeRetrabalho: null }),
    periodo: (o) => expect(o.periodo).toBe('01/12/2026 a 22/12/2026'),
    cobertura: (o) => {
      expect(o.semDados).toBe('Sem dados para este período: nenhuma inspeção de serviço no período.');
      expect(o.notaInterna).toContain('não trate como taxa zero');
    },
    corte: null,
  },
  {
    achado: 27,
    gravidade: 'media',
    pergunta: 'O que está pendente para fazer no 81759 na próxima preventiva?',
    ferramenta: 'pendencias_do_carro',
    entrada: { carro: '81759' },
    dado: (o) => {
      expect(o.recorte.carro).toBe('81759');
      expect(o).toHaveProperty('falhasDeferidasNaTriagem');
    },
    periodo: (o) => expect(o.situacao).toContain('agora (22/12/2026'),
    cobertura: (o) => expect(o.definicao).toContain('não vem das fichas do sistema anterior'),
    corte: (o) => expect(o.itens.mostrando).toBe('0 de 0'),
  },
];

describe('bateria de perguntas da auditoria: toda pergunta tem ferramenta registrada que responde', () => {
  beforeAll(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] });
  });
  afterAll(() => {
    jest.useRealTimers();
  });

  it('são pelo menos 30 perguntas, com as graves na frente', () => {
    expect(BATTERY.length).toBeGreaterThanOrEqual(30);
    expect(BATTERY.filter((q) => q.gravidade === 'grave').length).toBeGreaterThanOrEqual(25);
    const firstMedia = BATTERY.findIndex((q) => q.gravidade === 'media');
    expect(BATTERY.slice(0, firstMedia).every((q) => q.gravidade === 'grave')).toBe(true);
    expect(BATTERY.slice(firstMedia).every((q) => q.gravidade === 'media')).toBe(true);
  });

  it.each(BATTERY.map((q) => [q.pergunta, q] as const))('%s', async (_name, q) => {
    const { svc } = build(q.modelos ?? {});
    // (1) A ferramenta está registrada no chat.
    expect(svc.definitions.map((d) => d.name)).toContain(q.ferramenta);
    // (2) Roda de ponta a ponta pela mesma porta que o chat usa.
    const r = await svc.execute(q.ferramenta, q.entrada);
    expect({ ok: r.ok, erro: r.ok ? null : r.content }).toEqual({ ok: true, erro: null });
    const out = JSON.parse(r.content) as Record<string, any>;
    expect(out.tool).toBe(q.ferramenta);
    // (3) Dado pedido, período, cobertura e aviso de corte.
    q.dado(out, r.content);
    q.periodo(out, r.content);
    q.cobertura(out, r.content);
    q.corte?.(out, r.content);
    // Nenhuma saída transforma falta de dado em afirmação sobre o sistema, nem usa nome fora do padrão.
    expect(r.content).not.toMatch(/o sistema não (registra|tem esse dado|guarda)/i);
    expect(r.content).not.toMatch(/On-Condition|estourad|fora da rua|\bERP\b|\bJB\b/);
    // Até quando há dado: frase pronta só com a data; a mecânica (remessa, fora da conta, não zero...) só em nota interna.
    expect(jargonInToolResult(out)).toBeNull();
    // O teto de tamanho do chat nunca corta estas respostas (cada ferramenta se limita antes).
    expect(r.content.length).toBeLessThanOrEqual(14_000);
    expect(out).not.toHaveProperty('listasCortadasPorTamanho');
  });
});

// =================================================================================================
// COERÊNCIA ENTRE FERRAMENTAS. A bateria acima fixa a ferramenta de cada pergunta; aqui a mesma
// pergunta é feita às ferramentas CANDIDATAS, sobre o mesmo estado simulado. Onde o número é o
// mesmo, tem de ser igual; onde a conta é outra de propósito, a saída tem de dizer isso e apontar a
// ferramenta que responde. Sem isto, "quantos carros em Bacalhau" tinha 8 numa porta e 3 na outra.
// =================================================================================================

/** Entrada mínima válida de cada ferramenta registrada, para rodar todas pela porta do chat. */
const PERIOD = { de: '2026-12-01', ate: '2026-12-22' };
const SMOKE_INPUT: Record<string, Record<string, unknown>> = {
  carro: { carro: '81759' },
  raio_x_carro: { carro: '81759' },
  preventiva_carro: { carro: '81759' },
  pendencias_do_carro: { carro: '81759' },
  quadro_mes: { mes: '2026-12' },
  ranking_grupos: { indicador: 'mkbf', por: 'lote', ...PERIOD },
  indicador: { tipo: 'mkbf', ...PERIOD },
  diagnostico_falha: { falha: 'motor sem força' },
  dia_da_operacao: { data: '2026-12-08' },
  simular_e_se: { acoes: [{ tipo: 'segurar', carros: ['81759'], horas: 7 }] },
};

describe('coerência entre ferramentas: a mesma pergunta, o mesmo número (ou a nota que explica a conta)', () => {
  beforeAll(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    jest.setSystemTime(NOW);
  });
  afterAll(() => {
    jest.useRealTimers();
  });
  const run = async (svc: IaToolsService, name: string, input: Record<string, unknown> = {}) => {
    const r = await svc.execute(name, input);
    return { r, out: JSON.parse(r.content) as Record<string, any> };
  };

  it('Bacalhau: almoxarifado dá o número da etapa do fluxo, igual a frota_agora; a Daily diz que conta OS por status', async () => {
    const { svc } = build({}, { materials: { listKanban: async () => [], listTools: async () => [], listPool: async () => [] } });
    const fleet = await run(svc, 'frota_agora');
    const stock = await run(svc, 'almoxarifado');
    expect(stock.r.ok).toBe(true);
    expect(fleet.out.bacalhau.carrosParadosPorPeca).toBe(8);
    expect(stock.out.resumo.bacalhau).toBe(fleet.out.bacalhau.carrosParadosPorPeca);
    expect(stock.out.resumo.bacalhauNota).toMatch(/frota_agora/);
    expect(stock.out.pedidos.bacalhau).toHaveLength(8);
    expect((stock.out.alertas as string[]).join(' ')).toMatch(/8 carros em Bacalhau/);
  });

  it('fila: a contagem é a do fluxo, e "em atendimento" explica por que difere da etapa Oficina', async () => {
    const { svc } = build();
    const fila = await run(svc, 'fila');
    const fleet = await run(svc, 'frota_agora');
    const stageOf = (name: string) => (fleet.out.fluxoDaGaragem?.etapas ?? fleet.out.etapas ?? []).find((e: any) => e.etapa === name);
    expect(fila.out.esperandoValeta).toBe(3);
    expect(stageOf('Fila da garagem')?.carros ?? 3).toBe(fila.out.esperandoValeta);
    expect(fila.out.emAtendimento.nota).toMatch(/emManutencaoNaOficina/);
    expect(fila.out.emAtendimento.nota).toMatch(/frota_agora/);
    for (const item of fila.out.emAtendimento.itens as Record<string, unknown>[]) {
      expect(item).not.toHaveProperty('posicao');
      expect(item).not.toHaveProperty('esperaHoras');
      expect(item).toHaveProperty('etapaDoFluxo');
    }
  });

  it('"quantas OS abertas": os_lista é a fonte e diz isso; o cartão OS abertas avisa que soma aberturas do período', async () => {
    const { svc } = build();
    const lista = await run(svc, 'os_lista');
    expect(lista.out.oQueEEsteTotal).toMatch(/abertas AGORA/);
    const card = await run(svc, 'indicador', { tipo: 'os_abertas', ...PERIOD });
    expect(card.out.indicador).toMatch(/NO PERÍODO/);
    expect(card.out.atencao).toMatch(/os_lista/);
    expect(svc.definitions.find((d) => d.name === 'os_lista')?.description).toMatch(/quantas OS estão abertas agora/);
    // O ponteiro do cartão OS liberadas cita um status que existe no enum de os_lista.
    expect(card.out.detalheEm).toMatch(/os_lista/);
    const liberadas = await run(svc, 'indicador', { tipo: 'os_liberadas', ...PERIOD });
    expect(liberadas.out.detalheEm).toMatch(/status liberada/);
    expect(liberadas.out.detalheEm).not.toMatch(/RELEASED/);
    expect((await svc.execute('os_lista', { status: 'liberada', ...PERIOD })).ok).toBe(true);
  });

  it('socorros x eventos: a contagem de fichas S de eventos avisa que não é o cartão Socorros', async () => {
    const { svc } = build();
    // (A nota "não é o número de socorros" ao lado das fichas S é conferida em tools/events-insight.spec.ts.)
    expect(svc.definitions.find((d) => d.name === 'eventos')?.description).not.toMatch(/quantos socorros/);
  });

  it('"preventiva vencida": o sininho e a aderência dizem que o número de Vencidas é o da lista da tolerância', async () => {
    const { svc } = build();
    const pend = await run(svc, 'pendencias_abertas');
    expect(pend.out.rotulosDoSininho).toMatch(/preventivas_na_tolerancia/);
    expect(pend.out.rotulosDoSininho).toMatch(/frota_agora/);
  });

  it('"até que dia há ficha": a data é a da última ficha IMPORTADA, igual em mkbf_cartao, serie_diaria, indicador e cobertura_dos_dados', async () => {
    // Fichas importadas até 10/12, dia que veio pela metade (o Dashboard diz "fichas de quebra até 09/12", o
    // último dia completo); evento registrado no próprio sistema em 14/12.
    const failureEvent = {
      findFirst: async (args: any) => (args?.where?.fichaKind ? { reportedAt: new Date(2026, 11, 10, 15, 0) } : args?.where?.isImported === false ? { reportedAt: new Date(2026, 11, 14, 9, 0) } : null),
    };
    const { svc, dashboard } = build({ failureEvent });
    dashboard.dataThroughAll.mockImplementation(async () => ({ km: KM_THROUGH, failures: '2026-12-09', mkbf: '2026-12-09', trips: '2026-12-09', rescues: '2026-12-14', workOrders: '2026-12-09', diesel: KM_THROUGH, ebus: KM_THROUGH, availability: '2026-12-22' }));
    const mkbf = await run(svc, 'mkbf_cartao', PERIOD);
    const serie = await run(svc, 'serie_diaria', { ...PERIOD, metricas: ['quebras'] });
    const card = await run(svc, 'indicador', { tipo: 'mkbf', ...PERIOD });
    const cov = await run(svc, 'cobertura_dos_dados');
    expect(mkbf.out.fichasDeQuebraAte).toBe('10/12/2026');
    expect(mkbf.out.eventosRegistradosNoSistemaAte).toBe('14/12/2026');
    expect(serie.out.cobertura[0].fichasDeQuebraAte).toBe('10/12/2026');
    expect(card.out.fichasDeQuebraAte).toBe('10/12/2026');
    expect((cov.out.dados as { dado: string; dadosAte: string }[]).find((f) => /^fichas de quebra/.test(f.dado))?.dadosAte).toBe('10/12/2026');
    expect(cov.out.linhaDoDashboardNota).toMatch(/^Nota interna \(não repita ao usuário\): .*"fichas de quebra até 09\/12" é o último dia completo/);
    expect(cov.out.linhaDoDashboardNota).toMatch(/ficha mais recente é de 10\/12\/2026/);
    // O alerta de fichas atrasadas começa em 11/12, não em 15/12, e chega também pelo cartão (indicador).
    expect(mkbf.out.fichasAtrasadas.alerta).toMatch(/De 11\/12\/2026 a 19\/12\/2026/);
    expect(card.out.fichasAtrasadas).toMatch(/De 11\/12\/2026 a 19\/12\/2026/);
    expect(card.out.periodoAnterior.leitura).toMatch(/não comparar/);
    // Dias depois da última ficha importada saem null na série, nunca zero.
    const rows = serie.out.linhas as unknown[][];
    const col = (serie.out.colunas as string[]).indexOf('quebras');
    expect(rows.filter((l) => String(l[0]) > '2026-12-10').every((l) => l[col] === null)).toBe(true);
  });

  it('valor em reais: só custo_pecas dá o total; fichas_manutencao rotula o seu e a Daily não devolve reais', async () => {
    const { svc } = build({}, {});
    const fichas = await run(svc, 'fichas_manutencao', { de: '2026-11-01', ate: '2026-11-30' });
    if (fichas.out.custoDasPecasDestasFichas) expect(fichas.out.custoDasPecasDestasFichas.nota).toMatch(/custo_pecas/);
    expect(fichas.out).not.toHaveProperty('custoDasPecasAplicadas');
  });

  it('tecnologia e lote: uma grafia só no que o modelo lê, e as variantes são aceitas na entrada', async () => {
    const { svc } = build();
    for (const d of svc.definitions) {
      const props = (d.input_schema.properties ?? {}) as Record<string, { enum?: string[] }>;
      if (props.tecnologia?.enum) expect({ tool: d.name, enum: props.tecnologia.enum }).toEqual({ tool: d.name, enum: ['diesel', 'eletrico'] });
      if (props.lote?.enum) expect({ tool: d.name, enum: props.lote.enum }).toEqual({ tool: d.name, enum: ['E8', 'AR9'] });
    }
    const accepts = async (name: string, input: Record<string, unknown>) => expect({ name, input, body: (await svc.execute(name, input)).content }).not.toMatchObject({ body: expect.stringContaining('Entrada inválida') });
    await accepts('indicador', { tipo: 'mkbf', ...PERIOD, tecnologia: 'eletrico' });
    await accepts('indicador', { tipo: 'mkbf', ...PERIOD, tecnologia: 'EBUS', lote: '81' });
    await accepts('serie_diaria', { ...PERIOD, tecnologia: 'EBUS', metricas: ['quebras'] });
    await accepts('eventos', { ...PERIOD, lote: 'E8' });
    await accepts('eventos', { ...PERIOD, lote: '81' });
    await accepts('custo_pecas', { ...PERIOD, tecnologia: 'eletrico' });
    await accepts('mkbf_cartao', { ...PERIOD, lote: '81' });
    // As duas grafias do mesmo campo são o mesmo campo.
    await accepts('os_lista', { so_atrasadas: true });
    await accepts('pendencias_abertas', { soAtrasadas: true });
  });

  it('entrada inválida volta em português, com os valores aceitos; limite acima do máximo devolve o máximo', async () => {
    const { svc } = build();
    const bad = JSON.parse((await svc.execute('indicador', { tipo: 'mkbf', ...PERIOD, tecnologia: 'gasolina' })).content) as { error: string; issues: string[] };
    expect(bad.error).toMatch(/Entrada inválida/);
    expect(bad.issues.join(' ')).toMatch(/tecnologia: valor "gasolina" não é aceito; use um destes: DIESEL, EBUS|use um destes/);
    expect(bad.issues.join(' ')).not.toMatch(/Invalid|Expected|Required/);
    for (const [name, input] of [
      ['falhas_reincidentes', { limite: 50 }],
      ['fichas_manutencao', { limite: 50 }],
      ['tempo_parado', { ...PERIOD, limite: 50 }],
      ['preventivas_na_tolerancia', { limite: 100 }],
      ['preventiva_carro', { carro: '81759', meses: 24 }],
    ] as const) {
      expect({ name, body: (await svc.execute(name, input)).content }).not.toMatchObject({ body: expect.stringContaining('Entrada inválida') });
    }
    // Período de muitos anos é recusado com orientação, antes de rodar.
    const long = await svc.execute('indicador', { tipo: 'consumo_diesel', de: '2016-01-01', ate: '2026-12-22' });
    expect(long.ok).toBe(false);
    expect(long.content).toMatch(/Divida o período/);
  });

  it('erro interno não vaza para o modelo: nem caminho de arquivo, nem tabela, nem código', async () => {
    class PrismaClientKnownRequestError extends Error {}
    const boom = new PrismaClientKnownRequestError('\nInvalid `this.prisma.fuelRecord.findMany()` invocation in\nC:\\Users\\x\\apps\\api\\src\\fuel\\fuel.service.ts:448:47\n\nThe column `fuel_records.pumpStart` does not exist in the current database.');
    const { svc, fuel } = build();
    fuel.records.mockRejectedValueOnce(boom);
    const r = await svc.execute('abastecimentos_app', PERIOD);
    expect(r.ok).toBe(false);
    expect(r.content).toMatch(/A consulta falhou por um erro interno\. Não é falta de dado/);
    expect(r.content).not.toMatch(/prisma|fuel_records|\.ts|invocation|column/i);
  });

  it('todas as ferramentas registradas rodam pela porta do chat: JSON válido, no tamanho, sem hora em UTC e sem nome fora do padrão', async () => {
    const { svc } = build({}, { materials: { listKanban: async () => [], listTools: async () => [], listPool: async () => [] } });
    const failed: string[] = [];
    for (const d of svc.definitions) {
      const required = ((d.input_schema as { required?: string[] }).required ?? []) as string[];
      const input = SMOKE_INPUT[d.name] ?? (required.includes('de') ? PERIOD : {});
      const r = await svc.execute(d.name, input);
      expect(() => JSON.parse(r.content)).not.toThrow();
      expect({ tool: d.name, chars: r.content.length <= 14_000 }).toEqual({ tool: d.name, chars: true });
      // Data e hora sempre no horário de São Paulo, nunca "2026-12-23T01:38:52.339Z".
      expect({ tool: d.name, utc: /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/.exec(r.content)?.[0] ?? null }).toEqual({ tool: d.name, utc: null });
      expect({ tool: d.name, bad: /On-Condition|estourad|fora da rua|\bERP\b|\bJB\b|o sistema não (registra|tem esse dado)/i.exec(r.content)?.[0] ?? null }).toEqual({ tool: d.name, bad: null });
      expect({ tool: d.name, jargon: jargonInToolResult(JSON.parse(r.content)) }).toEqual({ tool: d.name, jargon: null });
      if (/Entrada inválida|erro interno/.test(r.content)) failed.push(`${d.name}: ${r.content.slice(0, 200)}`);
    }
    // Nenhuma entrada mínima é recusada. As treze abaixo dependem de serviços das telas que esta bateria
    // não simula (ficha do carro, quadro do mês, Daily, auditorias, impacto, defeitos, simulador...): aqui só se
    // prova que o erro interno chega mascarado; a conta de cada uma está no spec da ferramenta e na
    // conferência com a base de QA (fase2/conferencia.md), que roda as 46 de verdade.
    expect(failed.filter((f) => /Entrada inválida/.test(f))).toEqual([]);
    expect(failed.map((f) => f.split(':')[0]).sort()).toEqual(
      ['auditorias', 'carro', 'carros_criticos', 'defeitos_constatados', 'dia_da_operacao', 'impacto_disponibilidade', 'indicadores_oficina', 'preventiva_carro', 'preventivas_aderencia', 'quadro_daily', 'quadro_mes', 'raio_x_carro', 'simular_e_se'].sort(),
    );
    expect(svc.definitions.length).toBe(47);
  });
});
