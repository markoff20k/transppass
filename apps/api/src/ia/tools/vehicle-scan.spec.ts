/* eslint-disable @typescript-eslint/no-explicit-any -- os testes leem campos fundos da saída em JSON das ferramentas */
import 'reflect-metadata';
import type { MaintenanceCost } from '@app/shared';
import { buildVehicleScanTools, criticalCarsSchema, rankCritical, reincidenceByVehicle, vehicleScanSchema, type BreakdownRecord, type VehicleScanDeps } from './vehicle-scan';

const NOW = new Date('2026-12-16T12:00:00-03:00');
const at = (day: string, hour = 10) => new Date(`${day}T${String(hour).padStart(2, '0')}:00:00-03:00`);

/** O cartão de custo de mentira. */
const cost = (corrective: number, perKm: number | null, over: Partial<MaintenanceCost> = {}): MaintenanceCost =>
  ({
    preventive: { cost: 1_000, perKm: perKm === null ? null : 0.1 },
    onCondition: { cost: 0, perKm: perKm === null ? null : 0 },
    corrective: { cost: corrective, perKm },
    total: corrective + 1_000,
    preventiveShare: 0.1,
    km: 10_000,
    perKmThrough: '2026-11-30',
    previous: { preventive: 0, onCondition: 0, corrective: 0, total: 0, preventiveShare: null },
    shareDelta: null,
    bucket: 'month',
    series: [],
    topCorrective: [{ key: 'MOTOR', label: 'Motor', cost: corrective / 2, share: 0.5 }],
    previousRange: { from: '2026-08-01', to: '2026-08-31' },
    requested: { from: '2026-09-01', to: '2026-11-30' },
    used: { from: '2026-09-01', to: '2026-11-30' },
    fellBack: false,
    dataThrough: '2026-12-09',
    ...over,
  }) as MaintenanceCost;

const overview = (over: Record<string, unknown> = {}) => ({
  vehicle: {},
  projectedKm: 500_000,
  daysSinceLastReading: 0,
  nextPackage: { name: 'Revisão 30.000 km', windowKm: 498_800, kmToWindow: -1_200, progress: 1, daysToWindow: -5 },
  openWorkOrder: null,
  awaitingEntryWorkOrders: [],
  components: [{ id: 'c1', kind: 'ALTERNADOR', label: 'Alternador', lifePct: 91, remainingKm: 18_000, status: 'NEAR' }],
  ...over,
});

const mkbf = (km: number, n: number) => ({ kmTraveled: km, unscheduledReturns: n, mkbf: n ? Math.round(km / n) : null, periodStart: '', periodEnd: '' });

function deps(opts: { records?: BreakdownRecord[]; empty?: boolean; carCost?: MaintenanceCost; overview?: Record<string, unknown> } = {}) {
  const records = opts.records ?? [];
  const prisma = {
    vehicle: {
      findUnique: jest.fn().mockResolvedValue({ id: 'v1', code: '759', ccoPrefix: '81759', technology: 'DIESEL', vehicleClass: 'PADRON_13M', manufacturer: 'Mercedes-Benz', model: 'O500', lot: 'E8', status: 'AVAILABLE', currentKm: 500_000, isActive: true, application: 'FROTA' }),
      findMany: jest.fn().mockResolvedValue([{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }]),
    },
    materialRequest: { findMany: jest.fn().mockResolvedValue([]) },
    failureEvent: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue(
        opts.empty ? [] : [{ reportedAt: at('2026-11-20'), fichaKind: 'A', externalOs: '9001', ccoDefect: null, reportedDescription: null, isImported: true, lostTrips: 2, catalogItem: null }],
      ),
    },
    maintenanceRecord: {
      findMany: jest.fn().mockImplementation((args: { where: Record<string, unknown> }) =>
        Promise.resolve(args.where.externalOs ? [{ externalOs: '9001', foundCode: '1611', foundText: 'RADIADOR' }] : records),
      ),
    },
    odometerReading: {
      findFirst: jest.fn().mockResolvedValue({ readAt: at('2026-11-30') }),
      groupBy: jest.fn().mockResolvedValue(opts.empty ? [] : [{ vehicleId: 'v1', _sum: { deltaKm: 9_000 } }, { vehicleId: 'v2', _sum: { deltaKm: 9_000 } }]),
    },
  };
  const metrics = {
    mkbf: jest.fn().mockImplementation((_f: Date, _t: Date, scope?: unknown) =>
      Promise.resolve(opts.empty ? mkbf(0, 0) : typeof scope === 'string' ? mkbf(9_000, 6) : Array.isArray(scope) ? mkbf(18_000, 7) : mkbf(100_000, 30)),
    ),
    availability: jest.fn().mockResolvedValue(null),
  };
  const carCost = opts.empty ? cost(0, null, { total: 0 }) : (opts.carCost ?? cost(24_000, 2.4));
  const maintenanceCost = { build: jest.fn().mockImplementation((q: { vehicleId?: string }) => Promise.resolve(q.vehicleId ? carCost : cost(100_000, 1.0))) };
  const vehicles = { overview: jest.fn().mockResolvedValue(overview(opts.overview)) };
  const findVehicle = jest.fn().mockImplementation((code: string) => Promise.resolve(code.endsWith('759') ? { id: 'v1', code: '759', plate: 'ABC1D23' } : null));
  const d = { prisma, metrics, maintenanceCost, vehicles, findVehicle, now: () => NOW } as unknown as VehicleScanDeps;
  return { d, prisma, metrics, maintenanceCost, vehicles, findVehicle };
}

const tool = (d: VehicleScanDeps, name: string) => {
  const t = buildVehicleScanTools(d).find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
};

describe('reincidenceByVehicle', () => {
  it('volta = mesmo sistema em até 30 dias; fichas a menos de 48 h são um episódio; o anterior pode ser de antes do período', () => {
    const rows: BreakdownRecord[] = [
      { vehicleId: 'v1', openedAt: at('2026-08-25'), foundCode: '1611', foundText: 'RADIADOR' },
      // Socorro e recolhida da mesma quebra: um episódio só.
      { vehicleId: 'v1', openedAt: at('2026-09-10'), foundCode: '1611', foundText: 'RADIADOR' },
      { vehicleId: 'v1', openedAt: at('2026-09-11'), foundCode: '1611', foundText: 'RADIADOR' },
      { vehicleId: 'v1', openedAt: at('2026-10-05'), foundCode: '1610', foundText: 'RESERVATORIO DE AGUA' },
      // Outro sistema, longe: não é volta.
      { vehicleId: 'v1', openedAt: at('2026-09-20'), foundCode: '1401', foundText: 'CUICAS DE FREIO' },
      // Sem defeito constatado: fora da conta.
      { vehicleId: 'v1', openedAt: at('2026-09-21'), foundCode: null, foundText: null },
      // Mais de 30 dias: não é volta.
      { vehicleId: 'v2', openedAt: at('2026-09-01'), foundCode: '1611', foundText: 'RADIADOR' },
      { vehicleId: 'v2', openedAt: at('2026-10-15'), foundCode: '1611', foundText: 'RADIADOR' },
    ];
    const r = reincidenceByVehicle(rows, '2026-09-01', '2026-11-30');
    const v1 = r.get('v1');
    expect(v1?.returns).toBe(2);
    expect(v1?.episodes).toBe(3);
    expect(v1?.unclassified).toBe(1);
    expect(v1?.families).toHaveLength(1);
    expect(v1?.families[0]?.label).toBe('Arrefecimento');
    expect(v1?.families[0]?.days).toEqual(['2026-08-25', '2026-09-10', '2026-10-05']);
    expect(v1?.families[0]?.repeatedItems[0]).toEqual({ label: expect.any(String), count: 2 });
    expect(r.get('v2')?.returns).toBe(0);
  });
});

describe('rankCritical', () => {
  it('soma as notas por critério, ordena do pior para o melhor e divide a posição no empate', () => {
    const r = rankCritical(
      [
        { vehicleId: 'a', values: { quebras: 10, custoCorretivo: 1_000 } },
        { vehicleId: 'b', values: { quebras: 5, custoCorretivo: 10_000 } },
        { vehicleId: 'c', values: { quebras: 5, custoCorretivo: 0 } },
        { vehicleId: 'd', values: { quebras: 0, custoCorretivo: 0 } },
      ],
      ['quebras', 'custoCorretivo'],
    );
    expect(r.map((x) => x.vehicleId)).toEqual(['b', 'a', 'c']);
    expect(r[0]?.score).toBeCloseTo(1.5);
    expect(r.find((x) => x.vehicleId === 'c')?.positions).toEqual({ quebras: 2, custoCorretivo: null });
    expect(r.find((x) => x.vehicleId === 'b')?.positions.quebras).toBe(2);
  });
});

describe('raio_x_carro', () => {
  it('valida a entrada', () => {
    expect(vehicleScanSchema.safeParse({ carro: '759', de: '2026-11-30', ate: '2026-11-01' }).success).toBe(false);
    expect(vehicleScanSchema.safeParse({ carro: '759', de: '2026-02-30' }).success).toBe(false);
    expect(vehicleScanSchema.safeParse({ carro: '759', de: '2025-01-01', ate: '2026-11-30' }).success).toBe(false);
    expect(vehicleScanSchema.safeParse({ carro: '759' }).success).toBe(true);
  });

  it('carro não encontrado: diz isso e não consulta mais nada', async () => {
    const { d, vehicles, maintenanceCost } = deps();
    const out = (await tool(d, 'raio_x_carro').run({ carro: '12345' })) as Record<string, unknown>;
    expect(out.encontrado).toBe(false);
    expect(String(out.erro)).toContain('12345');
    expect(vehicles.overview).not.toHaveBeenCalled();
    expect(maintenanceCost.build).not.toHaveBeenCalled();
  });

  it('período sem dado: avisa "Sem dados para este período"', async () => {
    const { d } = deps({ empty: true, overview: { nextPackage: null, components: [] } });
    const out = (await tool(d, 'raio_x_carro').run({ carro: '759', de: '2023-01-01', ate: '2023-01-31' })) as Record<string, any>;
    expect(out.aviso).toMatch(/^Sem dados para este período/);
    expect(out.quebras.aviso).toBe('Sem dados para este período');
    expect(out.custoPecas.aviso).toBe('Sem dados para este período');
    expect(out.alertas).toEqual([]);
  });

  it('padrão: 90 dias até o último dia com km; compara com o grupo (tecnologia + classe) e a frota', async () => {
    const { d, maintenanceCost, metrics } = deps();
    const out = (await tool(d, 'raio_x_carro').run({ carro: '81759' })) as Record<string, any>;
    expect(out.carro).toBe('81759');
    expect(out.periodo).toMatchObject({ de: '2026-09-02', ate: '2026-11-30' });
    expect(maintenanceCost.build).toHaveBeenCalledWith({ from: '2026-09-02', to: '2026-11-30', vehicleId: 'v1' });
    expect(maintenanceCost.build).toHaveBeenCalledWith({ from: '2026-09-02', to: '2026-11-30', technologies: ['DIESEL'], classes: ['PADRON_13M'] });
    expect(maintenanceCost.build).toHaveBeenCalledWith({ from: '2026-09-02', to: '2026-11-30' });
    expect(metrics.mkbf).toHaveBeenCalledTimes(3);
    // O carro é diesel: a meta de MKBF dele é a do diesel.
    expect(out.quebras.carro).toEqual({ quebras: 6, km: 9_000, mkbfKm: 1_500, metaKm: 5000, atingiuAMeta: false });
    expect(out.quebras.ultimas[0].defeito).toBe('Arrefecimento: Radiador');
    expect(out.custoPecas.carro.corretiva).toBe('R$ 24 mil');
  });

  it('alertas: reincidência, custo corretivo acima do grupo, preventiva vencida e componente perto do fim da vida', async () => {
    const records: BreakdownRecord[] = [
      { vehicleId: 'v1', openedAt: at('2026-10-01'), foundCode: '1401', foundText: 'CUICAS DE FREIO' },
      { vehicleId: 'v1', openedAt: at('2026-10-12'), foundCode: '1401', foundText: 'CUICAS DE FREIO' },
      { vehicleId: 'v1', openedAt: at('2026-10-30'), foundCode: '1401', foundText: 'CUICAS DE FREIO' },
      { vehicleId: 'v2', openedAt: at('2026-10-30'), foundCode: '1611', foundText: 'RADIADOR' },
    ];
    const { d } = deps({ records });
    const out = (await tool(d, 'raio_x_carro').run({ carro: '759', de: '2026-09-01', ate: '2026-11-30' })) as Record<string, any>;
    const alertas = out.alertas as string[];
    expect(alertas.some((a) => a.startsWith('3 quebras do mesmo sistema (Freios)'))).toBe(true);
    expect(alertas.some((a) => a.includes('2,4× a média do grupo'))).toBe(true);
    expect(alertas).toContain('Preventiva Revisão 30.000 km vencida há 1.200 km');
    expect(alertas.some((a) => a.startsWith('Alternador: 91%'))).toBe(true);
    expect(out.reincidencia.voltas).toBe(2);
    expect(out.reincidencia.sistemas[0]).toMatchObject({ sistema: 'Freios', voltas: 2, dias: ['01/10', '12/10', '30/10'] });
  });

  it('Bacalhau e OS aguardando atuação: o carro com OS aberta à mão segue disponível', async () => {
    const { d } = deps({
      overview: {
        openWorkOrder: { id: 'w1', code: 'OS-1', status: 'WAITING_PART', openedAt: '2026-12-10T10:00:00.000Z', stage: { key: 'WAITING_PART', label: 'Aguardando peça', detail: null, tone: 'warning', owner: 'Almoxarifado', action: 'separar a peça' }, bacalhau: true },
        awaitingEntryWorkOrders: [{ id: 'w2', code: 'OS-2', openedAt: '2026-12-11T10:00:00.000Z', reason: 'Vidro trincado' }],
      },
    });
    const out = (await tool(d, 'raio_x_carro').run({ carro: '759' })) as Record<string, any>;
    expect(out.situacaoAgora.bacalhau).toBe(true);
    expect(out.situacaoAgora.osAberta).toMatchObject({ codigo: 'OS-1', etapa: 'Aguardando peça' });
    expect(out.situacaoAgora.notaOsAguardando).toContain('segue disponível');
    expect(out.alertas[0]).toMatch(/^Bacalhau: carro parado aguardando peça na OS OS-1/);
    expect(out.alertas.some((a: string) => a.includes('OS aguarda atuação (carro disponível): OS-2'))).toBe(true);
  });

  it('rótulo curto para a tela', () => {
    const { d } = deps();
    expect(tool(d, 'raio_x_carro').label({ carro: '81759' })).toBe('Raio-x do carro 81759');
  });
});

describe('carros_criticos', () => {
  function criticalDeps(n: number) {
    const base = deps();
    const cars = Array.from({ length: n }, (_, i) => ({ id: `v${i + 1}`, code: `${700 + i}`, ccoPrefix: `81${700 + i}`, technology: 'DIESEL', vehicleClass: 'PADRON_13M', manufacturer: null, model: null, status: 'AVAILABLE' }));
    const prisma = {
      ...base.prisma,
      vehicle: { ...base.prisma.vehicle, findMany: jest.fn().mockResolvedValue(cars) },
      // Quebras crescem com o número do carro: o último é o pior.
      failureEvent: { findFirst: jest.fn().mockResolvedValue(null), groupBy: jest.fn().mockResolvedValue(cars.map((c, i) => ({ vehicleId: c.id, _count: { _all: i + 1 } }))) },
      odometerReading: { ...base.prisma.odometerReading, groupBy: jest.fn().mockResolvedValue(cars.map((c) => ({ vehicleId: c.id, _sum: { deltaKm: 10_000 } }))) },
      $queryRaw: jest.fn().mockResolvedValue(cars.map((c, i) => ({ vehicleId: c.id, corrective: (i + 1) * 1_000, preventive: 100 }))),
    };
    return { ...base, d: { ...base.d, prisma } as unknown as VehicleScanDeps, prisma };
  }

  it('valida a entrada', () => {
    // Pedido fora da faixa devolve o limite mais próximo, não erro: erro de entrada gasta uma rodada do chat.
    expect(criticalCarsSchema.parse({ limite: 3 }).limite).toBe(5);
    expect(criticalCarsSchema.parse({ limite: 99 }).limite).toBe(15);
    // 80 e 81 são sinônimos de AR9 e E8; tecnologia aceita as duas grafias.
    expect(criticalCarsSchema.parse({ lote: '80' }).lote).toBe('AR9');
    expect(criticalCarsSchema.parse({ tecnologia: 'eletrico' }).tecnologia).toBe('EBUS');
    expect(criticalCarsSchema.safeParse({ lote: 'X9' }).success).toBe(false);
    expect(criticalCarsSchema.parse({}).limite).toBe(10);
  });

  it('ranking do pior para o melhor, com limite, posições por critério e motivo', async () => {
    const { d, prisma } = criticalDeps(12);
    const out = (await tool(d, 'carros_criticos').run({ de: '2026-11-01', ate: '2026-11-30', limite: 5 })) as Record<string, any>;
    expect(out.carros).toHaveLength(5);
    expect(out.carros.map((c: { carro: string }) => c.carro)).toEqual(['81711', '81710', '81709', '81708', '81707']);
    expect(out.carros[0]).toMatchObject({ posicao: 1, quebras: 12, custoCorretivo: 'R$ 12 mil', mkbfKm: 833, posicoes: { quebras: 1, custoCorretivo: 1, reincidencias: null } });
    expect(out.carros[0].motivo).toBe('1º em quebras (12); 1º em custo corretivo de peças (R$ 12 mil)');
    expect(out.recorte).toMatchObject({ carros: 12, carrosQueRodaram: 12 });
    expect(out.referencia.mkbfKm).toBe(Math.round(120_000 / 78));
    // Sem o serviço de disponibilidade o critério sai e a IA é avisada.
    expect(out.criterios).not.toContain('horas paradas');
    expect(out.aviso).toContain('Horas paradas indisponíveis');
    // Agregado no banco: uma consulta por critério, nunca uma por carro.
    expect(prisma.failureEvent.groupBy).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('com o serviço de disponibilidade entra o critério de horas paradas', async () => {
    const base = criticalDeps(6);
    const availability = { impact: jest.fn().mockResolvedValue({ summary: {}, cars: [{ vehicleId: 'v1', minutes: 60_000, retainedDays: 30, partialDays: 0, lastRun: null }] }) };
    const d = { ...base.d, availability } as unknown as VehicleScanDeps;
    const out = (await tool(d, 'carros_criticos').run({ de: '2026-11-01', ate: '2026-11-30', limite: 5 })) as Record<string, any>;
    expect(out.criterios).toContain('horas paradas');
    const v1 = out.carros.find((c: { carro: string }) => c.carro === '81700');
    expect(v1).toMatchObject({ horasParadas: 1_000, diasRetidoNaSaida: 30, posicoes: { horasParadas: 1 } });
  });

  it('período sem dado', async () => {
    const base = criticalDeps(3);
    const prisma = { ...base.prisma, failureEvent: { findFirst: jest.fn().mockResolvedValue(null), groupBy: jest.fn().mockResolvedValue([]) }, odometerReading: { ...base.prisma.odometerReading, groupBy: jest.fn().mockResolvedValue([]) }, $queryRaw: jest.fn().mockResolvedValue([]) };
    const out = (await tool({ ...base.d, prisma } as unknown as VehicleScanDeps, 'carros_criticos').run({ de: '2023-01-01', ate: '2023-01-31', limite: 10 })) as Record<string, any>;
    expect(out.aviso).toBe('Sem dados para este período');
  });
});
