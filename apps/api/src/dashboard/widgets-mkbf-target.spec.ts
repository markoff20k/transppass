import 'reflect-metadata';
import { MetricsService } from '../metrics/metrics.service';
import { WidgetsService } from './widgets.service';

/**
 * A meta do cartão MKBF (definição do cliente em 29/12/2026): diesel 5.000 km, elétrico 10.000 km e
 * nenhuma meta única para a frota. Recorte de uma tecnologia leva a meta dela; recorte com as duas
 * leva o MKBF de cada tecnologia, pela mesma conta do cartão (o MetricsService de verdade, sobre
 * uma base em memória), de modo que o km e as quebras das duas somem os do cartão.
 */
type Where = Record<string, any>;

const at = (iso: string, h = 10) => new Date(`${iso}T${String(h).padStart(2, '0')}:00:00`);

/** Dois diesel e dois elétricos da frota, e um guincho (fora da frota dos indicadores). */
const CARS = [
  { id: 'd1', code: '101', technology: 'DIESEL', lot: 'E8', application: 'FROTA' },
  { id: 'd2', code: '102', technology: 'DIESEL', lot: 'AR9', application: 'FROTA' },
  { id: 'e1', code: '201', technology: 'EBUS', lot: 'E8', application: 'FROTA' },
  { id: 'e2', code: '202', technology: 'EBUS', lot: 'E8', application: 'FROTA' },
  { id: 'g1', code: '900', technology: 'DIESEL', lot: null, application: 'GUINCHO' },
];
const carOf = (id: string) => CARS.find((c) => c.id === id)!;

const DAYS = Array.from({ length: 10 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
/** Km por dia de cada carro, de 01/12 a 10/12; o guincho também roda, e uma leitura do d1 foi recusada. */
const KM_PER_DAY: Record<string, number> = { d1: 300, d2: 250, e1: 400, e2: 350, g1: 80 };
const READINGS = [
  ...DAYS.flatMap((d) => Object.entries(KM_PER_DAY).map(([vehicleId, deltaKm]) => ({ vehicleId, readAt: at(d), deltaKm, status: 'VALIDATED' }))),
  { vehicleId: 'd1', readAt: at('2026-12-05', 15), deltaKm: 90_000, status: 'REJECTED' },
];
const event = (vehicleId: string, day: string, over: Record<string, unknown> = {}) => ({ vehicleId, reportedAt: at(day, 14), isUnscheduledReturn: true, status: 'CLOSED', isImported: false, ...over });
/** Quebras: 3 do d1, 2 do d2, 1 do e1; mais três registros que não contam em conta nenhuma. */
const EVENTS = [
  event('d1', '2026-12-02'),
  event('d1', '2026-12-06'),
  event('d1', '2026-12-09'),
  event('d2', '2026-12-03'),
  event('d2', '2026-12-08'),
  event('e1', '2026-12-04'),
  // Guincho, ficha cancelada e ocorrência que não tirou o carro da rua: fora do MKBF.
  event('g1', '2026-12-05'),
  event('e2', '2026-12-05', { status: 'CANCELLED' }),
  event('e2', '2026-12-07', { isUnscheduledReturn: false }),
];

const inRange = (d: Date, r?: { gte?: Date; lte?: Date; lt?: Date }) => !r || ((!r.gte || d >= r.gte) && (!r.lte || d <= r.lte) && (!r.lt || d < r.lt));
const ofVehicle = (vehicleId: string, f?: string | { in: string[] }) => f === undefined || (typeof f === 'string' ? vehicleId === f : f.in.includes(vehicleId));
const ofApplication = (vehicleId: string, v?: { application?: string }) => !v?.application || carOf(vehicleId).application === v.application;

/** O Prisma em memória: aplica os filtros que a conta do MKBF usa (período, frota, recusada, cancelada, carro). */
function prismaDouble() {
  const readings = (where: Where) =>
    READINGS.filter((r) => inRange(r.readAt, where.readAt) && ofVehicle(r.vehicleId, where.vehicleId) && ofApplication(r.vehicleId, where.vehicle) && (!where.status?.not || r.status !== where.status.not) && (where.deltaKm?.gt === undefined || r.deltaKm > where.deltaKm.gt));
  const events = (where: Where) =>
    EVENTS.filter(
      (e) =>
        inRange(e.reportedAt, where.reportedAt) &&
        ofVehicle(e.vehicleId, where.vehicleId) &&
        ofApplication(e.vehicleId, where.vehicle) &&
        (where.isUnscheduledReturn === undefined || e.isUnscheduledReturn === where.isUnscheduledReturn) &&
        (!where.status?.not || e.status !== where.status.not) &&
        (where.isImported === undefined || e.isImported === where.isImported),
    );
  const cars = (where: Where = {}) =>
    CARS.filter(
      (c) =>
        (!where.application || c.application === where.application) &&
        (where.id === undefined || (typeof where.id === 'string' ? c.id === where.id : where.id.in.includes(c.id))) &&
        (!where.lot || where.lot.in.includes(c.lot)) &&
        (!where.technology || where.technology.in.includes(c.technology)),
    );
  return {
    odometerReading: {
      aggregate: jest.fn(async ({ where }: { where: Where }) => ({ _sum: { deltaKm: readings(where).reduce((s, r) => s + r.deltaKm, 0) || null } })),
      findFirst: jest.fn(async ({ where }: { where: Where }) => readings(where).sort((a, b) => b.readAt.getTime() - a.readAt.getTime())[0] ?? null),
      findMany: jest.fn(async ({ where }: { where: Where }) => readings(where)),
    },
    failureEvent: {
      count: jest.fn(async ({ where }: { where: Where }) => events(where).length),
      findFirst: jest.fn(async ({ where }: { where: Where }) => events(where).sort((a, b) => b.reportedAt.getTime() - a.reportedAt.getTime())[0] ?? null),
      findMany: jest.fn(async ({ where }: { where: Where }) => events(where)),
    },
    vehicle: {
      findMany: jest.fn(async ({ where }: { where?: Where } = {}) => cars(where)),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => CARS.find((c) => c.id === where.id) ?? null),
      count: jest.fn(async ({ where }: { where?: Where } = {}) => cars(where).length),
    },
    $queryRaw: jest.fn(async () => []),
  };
}

function service() {
  const prisma = prismaDouble();
  const metrics = new MetricsService(prisma as never, {} as never);
  const mkbf = jest.spyOn(metrics, 'mkbf');
  const widgets = new WidgetsService(prisma as never, metrics, { board: jest.fn(async () => null) } as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  return { widgets, prisma, mkbf };
}
const PERIOD = { from: '2026-12-01', to: '2026-12-10' };
const card = (over: Record<string, unknown> = {}) => service().widgets.build({ kind: 'mkbf', ...PERIOD, ...over } as never);

describe('cartão MKBF: a meta é da tecnologia', () => {
  it('só diesel: meta de 5.000 km, sem abertura por tecnologia', async () => {
    const w = await card({ technologies: ['DIESEL'] });
    // 5.500 km ÷ 5 quebras: o guincho (diesel, fora da frota) não entra.
    expect(w).toMatchObject({ value: 1100, detail: '5.500 km ÷ 5 quebras', mkbfTarget: 5000, scope: { vehicles: 2, fleet: 4 } });
    expect(w).not.toHaveProperty('mkbfByTechnology');
  });

  it('só elétrico: meta de 10.000 km', async () => {
    const w = await card({ technologies: ['EBUS'] });
    expect(w).toMatchObject({ value: 7500, detail: '7.500 km ÷ 1 quebra', mkbfTarget: 10_000 });
    expect(w).not.toHaveProperty('mkbfByTechnology');
  });

  it('um carro só: a meta da tecnologia dele (diesel 5.000 km, elétrico 10.000 km)', async () => {
    const diesel = await card({ vehicleId: 'd1' });
    expect(diesel).toMatchObject({ vehicleCode: '101', value: 1000, mkbfTarget: 5000 });
    const ebus = await card({ vehicleId: 'e1' });
    expect(ebus).toMatchObject({ vehicleCode: '201', value: 4000, mkbfTarget: 10_000 });
    // Carro que rodou sem quebrar segue com a meta da tecnologia.
    expect(await card({ vehicleId: 'e2' })).toMatchObject({ value: null, detail: 'Sem quebra no período · 3.500 km rodados', mkbfTarget: 10_000 });
    for (const w of [diesel, ebus]) expect(w).not.toHaveProperty('mkbfByTechnology');
  });

  it('frota inteira: sem meta; o MKBF de cada tecnologia contra a meta dela, somando o km e as quebras do cartão', async () => {
    const w = await card();
    expect(w).toMatchObject({ value: 2167, detail: '13.000 km ÷ 6 quebras', mkbfTarget: null });
    expect(w.mkbfByTechnology).toEqual([
      { technology: 'DIESEL', vehicles: 2, kmTraveled: 5500, breakdowns: 5, mkbf: 1100, target: 5000, onTarget: false },
      { technology: 'EBUS', vehicles: 2, kmTraveled: 7500, breakdowns: 1, mkbf: 7500, target: 10_000, onTarget: false },
    ]);
    const sum = (k: 'kmTraveled' | 'breakdowns' | 'vehicles') => w.mkbfByTechnology!.reduce((s, t) => s + t[k], 0);
    expect([sum('kmTraveled'), sum('breakdowns')]).toEqual([13_000, 6]);
    // Os carros somam a frota dos indicadores: o guincho fica de fora, como no número do cartão.
    expect(sum('vehicles')).toBe(4);
  });

  it('recorte com as duas tecnologias (lote E8): sem meta, aberto por tecnologia só com os carros do recorte', async () => {
    const w = await card({ lots: ['E8'] });
    // d1 (3.000 km, 3 quebras) + e1 e e2 (7.500 km, 1 quebra).
    expect(w).toMatchObject({ value: 2625, detail: '10.500 km ÷ 4 quebras', mkbfTarget: null, scope: { vehicles: 3, fleet: 4 } });
    expect(w.mkbfByTechnology).toEqual([
      { technology: 'DIESEL', vehicles: 1, kmTraveled: 3000, breakdowns: 3, mkbf: 1000, target: 5000, onTarget: false },
      { technology: 'EBUS', vehicles: 2, kmTraveled: 7500, breakdowns: 1, mkbf: 7500, target: 10_000, onTarget: false },
    ]);
  });

  it('a abertura usa o período que o cartão de fato usou: pedido até 20/12 com km até 10/12', async () => {
    const { widgets, mkbf } = service();
    const w = await widgets.build({ kind: 'mkbf', from: '2026-12-06', to: '2026-12-20' } as never);
    expect(w).toMatchObject({ used: { from: '2026-12-06', to: '2026-12-10' }, fellBack: true, value: 2167, detail: '6.500 km ÷ 3 quebras', mkbfTarget: null });
    expect(w.mkbfByTechnology!.map((t) => [t.technology, t.kmTraveled, t.breakdowns, t.mkbf])).toEqual([['DIESEL', 2750, 3, 917], ['EBUS', 3750, 0, null]]);
    // Sem quebra não há MKBF a comparar com a meta.
    expect(w.mkbfByTechnology![1]).toMatchObject({ onTarget: null, target: 10_000 });
    // As contas por tecnologia são a conta do cartão (metrics.mkbf), no mesmo intervalo do número.
    const used = mkbf.mock.calls.filter(([from, to]) => from.getTime() === new Date(2026, 11, 6).getTime() && to.getTime() === new Date(2026, 11, 10, 23, 59, 59, 999).getTime());
    expect(used.map(([, , scope]) => scope)).toEqual([undefined, ['d1', 'd2'], ['e1', 'e2']]);
  });

  it('cada tecnologia contra a própria meta: 5.000 km bate no diesel; 9.000 km não bate no elétrico', async () => {
    const { widgets, mkbf } = service();
    const result = (kmTraveled: number, unscheduledReturns: number) => ({ kmTraveled, unscheduledReturns, mkbf: Math.round(kmTraveled / unscheduledReturns), periodStart: '', periodEnd: '' });
    mkbf.mockImplementation(async (_from, _to, scope) => (!Array.isArray(scope) ? result(150_000, 22) : scope[0] === 'd1' ? result(60_000, 12) : result(90_000, 10)));
    const w = await widgets.build({ kind: 'mkbf', ...PERIOD } as never);
    expect(w.mkbfTarget).toBeNull();
    expect(w.mkbfByTechnology!.map((t) => [t.technology, t.mkbf, t.target, t.onTarget])).toEqual([['DIESEL', 5000, 5000, true], ['EBUS', 9000, 10_000, false]]);
  });

  it('outros cartões não levam a meta do MKBF', async () => {
    const w = await service().widgets.build({ kind: 'breakdowns', ...PERIOD } as never);
    expect(w).not.toHaveProperty('mkbfTarget');
    expect(w).not.toHaveProperty('mkbfByTechnology');
  });
});
