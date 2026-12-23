import 'reflect-metadata';
import { computeCriticalCars, mainCriterion, resolveScanPeriod, shareOf, type CriticalDeps } from './critical-cars';

const NOW = new Date('2026-12-16T12:00:00-03:00');
const at = (day: string, hour = 10) => new Date(`${day}T${String(hour).padStart(2, '0')}:00:00-03:00`);

/** Frota de mentira: o carro i tem i+1 quebras, (i+1) mil de corretiva e 10 mil km; o v1 tem 100 h paradas. */
function fleet(n: number, opts: { lastKm?: string | null; withAvailability?: boolean } = {}) {
  const cars = Array.from({ length: n }, (_, i) => ({ id: `v${i + 1}`, code: `${700 + i}`, ccoPrefix: `81${700 + i}`, technology: 'DIESEL', vehicleClass: 'PADRON_13M', manufacturer: null, model: null, status: 'AVAILABLE' }));
  const lastKm = opts.lastKm === undefined ? '2026-11-30' : opts.lastKm;
  const prisma = {
    vehicle: { findMany: jest.fn().mockResolvedValue(cars), count: jest.fn().mockResolvedValue(456) },
    // Sem ficha importada: só o km corta (o corte das fichas tem teste próprio, abaixo).
    failureEvent: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), groupBy: jest.fn().mockResolvedValue(cars.map((c, i) => ({ vehicleId: c.id, _count: { _all: i + 1 } }))) },
    odometerReading: {
      findFirst: jest.fn().mockResolvedValue(lastKm ? { readAt: at(lastKm) } : null),
      groupBy: jest.fn().mockResolvedValue(cars.map((c) => ({ vehicleId: c.id, _sum: { deltaKm: 10_000 } }))),
    },
    $queryRaw: jest.fn().mockResolvedValue(cars.map((c, i) => ({ vehicleId: c.id, corrective: (i + 1) * 1_000, preventive: 100 }))),
    maintenanceRecord: {
      // O v1 volta no mesmo sistema (freios) duas vezes.
      findMany: jest.fn().mockResolvedValue([
        { vehicleId: 'v1', openedAt: at('2026-11-02'), foundCode: '1401', foundText: 'CUICAS DE FREIO' },
        { vehicleId: 'v1', openedAt: at('2026-11-12'), foundCode: '1401', foundText: 'CUICAS DE FREIO' },
        { vehicleId: 'v1', openedAt: at('2026-11-25'), foundCode: '1401', foundText: 'CUICAS DE FREIO' },
      ]),
    },
  };
  const availability = opts.withAvailability
    ? { impact: jest.fn().mockResolvedValue({ summary: {}, cars: [{ vehicleId: 'v1', minutes: 6_000, retainedDays: 4, partialDays: 0, lastRun: null }, { vehicleId: 'x', minutes: 60_000, retainedDays: 30, partialDays: 0, lastRun: null }] }) }
    : undefined;
  const deps = { prisma, vehicles: {}, metrics: {}, maintenanceCost: {}, availability, now: () => NOW } as unknown as CriticalDeps;
  return { deps, prisma, availability };
}

describe('resolveScanPeriod', () => {
  const prisma = (day: string | null) => ({ odometerReading: { findFirst: jest.fn().mockResolvedValue(day ? { readAt: at(day) } : null) } }) as never;

  it('sem período: 90 dias até o último dia com km da frota', async () => {
    const p = await resolveScanPeriod(prisma('2026-12-08'), NOW);
    expect(p).toMatchObject({ used: { from: '2026-09-10', to: '2026-12-08' }, isDefault: true, fellBack: false, dataThrough: '2026-12-08' });
  });

  it('o período pedido fica inteiro quando o km já chegou ao fim dele', async () => {
    const p = await resolveScanPeriod(prisma('2026-12-08'), NOW, '2026-11-01', '2026-11-30');
    expect(p).toMatchObject({ requested: { from: '2026-11-01', to: '2026-11-30' }, used: { from: '2026-11-01', to: '2026-11-30' }, fellBack: false });
  });

  it('só encurta quando o km da frota inteira parou no meio do período', async () => {
    const p = await resolveScanPeriod(prisma('2026-12-08'), NOW, '2026-12-01', '2026-12-31');
    // O fim nunca passa de hoje; depois, para no último dia com km.
    expect(p).toMatchObject({ requested: { from: '2026-12-01', to: '2026-12-16' }, used: { from: '2026-12-01', to: '2026-12-08' }, fellBack: true });
  });

  it('km que nem chegou ao começo: o período pedido fica (sem dado)', async () => {
    const p = await resolveScanPeriod(prisma('2026-10-31'), NOW, '2026-11-01', '2026-11-30');
    expect(p).toMatchObject({ used: { from: '2026-11-01', to: '2026-11-30' }, fellBack: false });
  });
});

describe('computeCriticalCars', () => {
  it('concentração: a fatia dos N primeiros no total do recorte, somada no servidor', async () => {
    const { deps } = fleet(20);
    const d = await computeCriticalCars(deps, { from: '2026-11-01', to: '2026-11-30', limit: 5, group: null });
    expect(d.ranking.map((r) => r.ccoPrefix)).toEqual(['81719', '81718', '81717', '81716', '81715']);
    // Quebras 1..20 (total 210); os 5 primeiros: 20+19+18+17+16 = 90.
    expect(d.totals.breakdowns).toBe(210);
    expect(d.top).toMatchObject({ count: 5, breakdowns: 90, correctiveCost: 90_000 });
    expect(d.shares.breakdowns).toBeCloseTo(90 / 210);
    expect(d.shares.correctiveCost).toBeCloseTo(90_000 / 210_000);
    // O v1 é o único que volta: fora dos 5, a fatia das voltas é zero.
    expect(d.totals.returns).toBe(2);
    expect(d.shares.returns).toBe(0);
    // Sem disponibilidade, o critério de horas paradas não entra e a fatia sai nula.
    expect(d.criteria).not.toContain('horasParadas');
    expect(d.shares.downHours).toBeNull();
    expect(d.running).toBe(20);
    expect(d.perCar.breakdowns).toBeCloseTo(210 / 20);
    expect(d.perCar.mkbf).toBe(Math.round(200_000 / 210));
    expect(d.cut).toBe(10);
  });

  it('horas paradas: só os carros do recorte entram no total; motivo principal pelo critério que mais pesa', async () => {
    const { deps } = fleet(6, { withAvailability: true });
    const d = await computeCriticalCars(deps, { from: '2026-11-01', to: '2026-11-30', limit: 5, group: null });
    expect(d.criteria).toContain('horasParadas');
    // O carro "x" não é da frota recortada: as 1.000 h dele ficam fora.
    expect(d.totals.downHours).toBe(100);
    const v1 = d.ranking.find((r) => r.vehicleId === 'v1');
    expect(v1).toMatchObject({ downHours: 100, retainedDays: 4, returns: 2, positions: { horasParadas: 1, reincidencias: 1 } });
    expect(['horasParadas', 'reincidencias']).toContain(v1?.main);
    expect(d.shares.downHours).toBe(1);
  });

  it('filtro de grupo: só os carros do grupo, com o tamanho do grupo e o da frota', async () => {
    const { deps, prisma } = fleet(3);
    const d = await computeCriticalCars(deps, { from: '2026-11-01', to: '2026-11-30', limit: 10, group: { lots: ['E8'], technologies: ['DIESEL'] } });
    const where = prisma.vehicle.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ application: 'FROTA', lot: { in: ['E8'] }, technology: { in: ['DIESEL'] } });
    expect(prisma.failureEvent.groupBy.mock.calls[0][0].where.vehicleId).toEqual({ in: ['v1', 'v2', 'v3'] });
    expect(d.fleetScope).toEqual({ vehicles: 3, fleet: 456 });
    // Agregado no banco: uma consulta por critério, nunca uma por carro.
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.failureEvent.groupBy).toHaveBeenCalledTimes(1);
  });

  it('grupo sem carro: nada a ranquear, sem consulta', async () => {
    const { deps, prisma } = fleet(0);
    const d = await computeCriticalCars(deps, { from: '2026-11-01', to: '2026-11-30', limit: 10, group: { lots: ['ZZ'] } });
    expect(d.ranking).toEqual([]);
    expect(d.cars).toBe(0);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('quebras e MKBF contam até o último dia com km e fichas de quebra, no universo do cartão Quebras', async () => {
    // Km até 30/11 e fichas de quebra até 20/11: as quebras e o km do MKBF param em 20/11; o km do período segue até 30/11.
    const { deps, prisma } = fleet(3);
    prisma.failureEvent.findFirst.mockResolvedValue({ reportedAt: at('2026-11-20') });
    prisma.odometerReading.groupBy.mockImplementation(async (args: { where: { readAt: { lte: Date } } }) =>
      ['v1', 'v2', 'v3'].map((id) => ({ vehicleId: id, _sum: { deltaKm: args.where.readAt.lte < at('2026-11-25') ? 6_000 : 10_000 } })),
    );
    const d = await computeCriticalCars(deps, { from: '2026-11-01', to: '2026-11-30', limit: 3, group: null });
    expect(d.breakdownsThrough).toBe('2026-11-20');
    const where = prisma.failureEvent.groupBy.mock.calls[0][0].where;
    // A conta antiga contava toda ficha com isUnscheduledReturn, cancelada e de carro fora da frota, até 30/11.
    expect(where).toMatchObject({ isUnscheduledReturn: true, status: { not: 'CANCELLED' }, vehicle: { application: 'FROTA' } });
    expect(where.reportedAt.lte.getDate()).toBe(20);
    // v3 tem 3 quebras: o MKBF divide o km dos MESMOS dias (6.000), não o do período inteiro (10.000).
    const v3 = d.ranking.find((r) => r.vehicleId === 'v3');
    expect(v3).toMatchObject({ breakdowns: 3, km: 10_000, mkbf: 2_000 });
    expect(d.perCar.mkbf).toBe(Math.round(18_000 / 6));
    expect(d.km).toBe(30_000);
  });

  it('período sem dado: lista vazia e fatias nulas', async () => {
    const { deps, prisma } = fleet(3);
    prisma.failureEvent.groupBy.mockResolvedValue([]);
    prisma.odometerReading.groupBy.mockResolvedValue([]);
    prisma.$queryRaw.mockResolvedValue([]);
    prisma.maintenanceRecord.findMany.mockResolvedValue([]);
    const d = await computeCriticalCars(deps, { from: '2023-01-01', to: '2023-01-31', limit: 10, group: null });
    expect(d.ranking).toEqual([]);
    expect(d.shares).toEqual({ breakdowns: null, correctiveCost: null, returns: null, downHours: null });
    expect(d.used).toEqual({ from: '2023-01-01', to: '2023-01-31' });
  });
});

describe('ajudantes', () => {
  it('fatia nula sem total e nunca acima de 1', () => {
    expect(shareOf(5, 0)).toBeNull();
    expect(shareOf(5, 10)).toBe(0.5);
    expect(shareOf(12, 10)).toBe(1);
  });

  it('motivo principal: o critério de maior peso; no empate, a melhor posição', () => {
    expect(mainCriterion({ parts: { quebras: 0.4, custoCorretivo: 0.9 }, positions: { quebras: 3, custoCorretivo: 1 } }, ['quebras', 'custoCorretivo'])).toBe('custoCorretivo');
    expect(mainCriterion({ parts: { quebras: 1, reincidencias: 1 }, positions: { quebras: 4, reincidencias: 1 } }, ['quebras', 'reincidencias'])).toBe('reincidencias');
  });
});
