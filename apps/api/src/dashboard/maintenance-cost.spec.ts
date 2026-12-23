import { formatReaisPerKm, formatReaisPerKmFloor, formatReaisScaled, formatReaisShort, formatShareSplit, INDICATOR_LARGE_KINDS, maintenanceCostQuerySchema, maintenanceCostSide, reaisScale, type MaintenanceCostSideKey } from '@app/shared';
import { computeMaintenanceCost, costBucket, costBuckets, costClassLabel, costPeriod, type CostDayRow, type MaintenanceCostInput } from './maintenance-cost';

/** `true` = preventiva, `false` = corretiva (os testes de antes do On-Condition), ou o lado pelo nome. */
const day = (d: string, side: boolean | MaintenanceCostSideKey, cost: number): CostDayRow => ({ day: d, side: side === true ? 'preventive' : side === false ? 'corrective' : side, cost });

function compute(over: Partial<MaintenanceCostInput> = {}) {
  return computeMaintenanceCost({
    requested: { from: '2026-11-01', to: '2026-11-30' },
    dataThrough: '2026-12-09',
    current: [],
    previous: [],
    correctiveClasses: [],
    km: 0,
    ...over,
  });
}

describe('computeMaintenanceCost: preventiva × corretiva', () => {
  it('separa a peça da ficha preventiva de todo o resto e soma os dois lados', () => {
    const r = compute({
      current: [day('2026-11-03', true, 1000), day('2026-11-03', false, 3000), day('2026-11-20', true, 500), day('2026-11-28', false, 5500)],
      km: 20_000,
    });
    expect(r.preventive.cost).toBe(1500);
    expect(r.corrective.cost).toBe(8500);
    expect(r.total).toBe(10_000);
    // A fatia da preventiva no total.
    expect(r.preventiveShare).toBeCloseTo(0.15, 10);
    // R$/km: cada lado ÷ os km rodados do mesmo período e recorte.
    expect(r.preventive.perKm).toBeCloseTo(0.075, 10);
    expect(r.corrective.perKm).toBeCloseTo(0.425, 10);
    expect(r.km).toBe(20_000);
  });

  it('o custo por km para no último dia com km: a peça do dia sem km fica fora dele, não do total', () => {
    const r = compute({
      requested: { from: '2026-11-17', to: '2026-12-09' },
      current: [day('2026-11-20', true, 200), day('2026-11-20', false, 800), day('2026-12-09', false, 1000)],
      km: 10_000,
      kmThrough: '2026-12-08',
    });
    expect(r.corrective.cost).toBe(1800);
    expect(r.preventive.perKm).toBeCloseTo(0.02, 10);
    expect(r.corrective.perKm).toBeCloseTo(0.08, 10);
    expect(r.perKmThrough).toBe('2026-12-08');
  });

  it('remessa de km antes do período inteiro: sem custo por km', () => {
    const r = compute({ current: [day('2026-11-03', true, 100)], km: 0, kmThrough: '2026-10-20' });
    expect(r.preventive.perKm).toBeNull();
    expect(r.perKmThrough).toBeNull();
  });

  it('sem km no período o custo por km fica nulo (nunca infinito)', () => {
    const r = compute({ current: [day('2026-11-03', true, 100)], km: 0 });
    expect(r.preventive.perKm).toBeNull();
    expect(r.corrective.perKm).toBeNull();
  });

  it('variação da fatia em pontos percentuais contra o período anterior de mesmo tamanho', () => {
    const r = compute({
      current: [day('2026-11-10', true, 300), day('2026-11-10', false, 700)],
      previous: [day('2026-10-15', true, 100), day('2026-10-15', false, 900)],
    });
    expect(r.previousRange).toEqual({ from: '2026-10-02', to: '2026-10-31' });
    expect(r.previous).toMatchObject({ preventive: 100, corrective: 900, total: 1000 });
    expect(r.previous.preventiveShare).toBeCloseTo(0.1, 10);
    expect(r.shareDelta).toBeCloseTo(20, 10);
  });

  it('sem custo no período anterior não há variação', () => {
    const r = compute({ current: [day('2026-11-10', true, 300)] });
    expect(r.shareDelta).toBeNull();
    expect(r.previous.preventiveShare).toBeNull();
  });

  it('linhas fora do período não entram (o anterior também só conta os dias dele)', () => {
    const r = compute({
      current: [day('2026-10-31', true, 999), day('2026-11-01', true, 10), day('2026-12-01', false, 999)],
      previous: [day('2026-10-01', true, 999), day('2026-10-02', true, 5)],
    });
    expect(r.total).toBe(10);
    expect(r.previous.total).toBe(5);
  });

  it('período vazio: tudo zero, sem fatia, sem variação e sem grupo (a tela diz "Sem dados para este período")', () => {
    const r = compute({ km: 12_000 });
    expect(r.total).toBe(0);
    expect(r.preventiveShare).toBeNull();
    expect(r.shareDelta).toBeNull();
    expect(r.topCorrective).toEqual([]);
    expect(r.preventive.perKm).toBe(0);
    // O eixo segue com o período inteiro, zerado.
    expect(r.series.every((p) => p.preventive === 0 && p.corrective === 0)).toBe(true);
  });

  it('onde a corretiva mais gasta: até 5 grupos, do maior para o menor, com a fatia da corretiva', () => {
    const r = compute({
      current: [day('2026-11-05', false, 1000)],
      correctiveClasses: [
        { className: 'MOTOR', cost: 300 },
        { className: 'ELETRICA', cost: 200 },
        { className: 'motor ', cost: 100 },
        { className: 'PNEU', cost: 150 },
        { className: 'FREIO RECON.', cost: 120 },
        { className: 'FUNILARIA', cost: 80 },
        { className: 'VIDROS', cost: 50 },
        { className: 'ESTORNO', cost: -10 },
      ],
    });
    expect(r.topCorrective.map((c) => [c.label, c.cost])).toEqual([
      ['Motor', 400],
      ['Elétrica', 200],
      ['Pneu', 150],
      ['Freio (recond.)', 120],
      ['Funilaria', 80],
    ]);
    expect(r.topCorrective[0]!.share).toBeCloseTo(0.4, 10);
  });
});

describe('costPeriod: o período pedido, encurtado só pela remessa da frota inteira', () => {
  const nov = { from: '2026-11-01', to: '2026-11-30' };
  it('remessa depois do fim: o período pedido inteiro', () => {
    expect(costPeriod(nov, '2026-12-09')).toEqual({ used: nov, fellBack: false });
    expect(costPeriod(nov, '2026-11-30')).toEqual({ used: nov, fellBack: false });
  });
  it('remessa no meio do período: termina no último dia com peça da frota', () => {
    expect(costPeriod(nov, '2026-11-20')).toEqual({ used: { from: '2026-11-01', to: '2026-11-20' }, fellBack: true });
  });
  it('remessa antes do começo ou sem remessa: o período pedido, sem dado (nunca recua para outro período)', () => {
    expect(costPeriod(nov, '2026-10-15')).toEqual({ used: nov, fellBack: false });
    expect(costPeriod(nov, null)).toEqual({ used: nov, fellBack: false });
  });
  it('o encurtamento vale para a conta: o anterior tem o tamanho do usado', () => {
    const r = compute({ requested: { from: '2026-12-01', to: '2026-12-16' }, dataThrough: '2026-12-09', current: [day('2026-12-10', true, 50), day('2026-12-02', false, 10)] });
    expect(r.used).toEqual({ from: '2026-12-01', to: '2026-12-09' });
    expect(r.requested).toEqual({ from: '2026-12-01', to: '2026-12-16' });
    expect(r.fellBack).toBe(true);
    expect(r.total).toBe(10);
    expect(r.previousRange).toEqual({ from: '2026-11-22', to: '2026-11-30' });
  });
});

describe('costBucket e costBuckets: por dia, por semana ou por mês', () => {
  it('até 14 dias por dia, até 62 por semana, acima por mês', () => {
    expect(costBucket('2026-12-01', '2026-12-01')).toBe('day');
    expect(costBucket('2026-12-01', '2026-12-14')).toBe('day');
    expect(costBucket('2026-12-01', '2026-12-15')).toBe('week');
    expect(costBucket('2026-10-01', '2026-12-01')).toBe('week');
    expect(costBucket('2026-10-01', '2026-12-02')).toBe('month');
    expect(costBucket('2026-01-01', '2026-12-31')).toBe('month');
  });
  it('semanas de segunda a domingo, recortadas no período', () => {
    // 2026-11-01 é domingo.
    expect(costBuckets('2026-11-01', '2026-11-18', 'week')).toEqual([
      { key: '2026-11-01', from: '2026-11-01', to: '2026-11-01' },
      { key: '2026-11-02', from: '2026-11-02', to: '2026-11-08' },
      { key: '2026-11-09', from: '2026-11-09', to: '2026-11-15' },
      { key: '2026-11-16', from: '2026-11-16', to: '2026-11-18' },
    ]);
  });
  it('meses recortados no período', () => {
    expect(costBuckets('2026-01-15', '2026-03-10', 'month')).toEqual([
      { key: '2026-01', from: '2026-01-15', to: '2026-01-31' },
      { key: '2026-02', from: '2026-02-01', to: '2026-02-28' },
      { key: '2026-03', from: '2026-03-01', to: '2026-03-10' },
    ]);
  });
  it('a série soma cada lado no ponto do dia', () => {
    const r = compute({
      requested: { from: '2026-01-01', to: '2026-03-31' },
      current: [day('2026-01-05', true, 10), day('2026-01-20', false, 20), day('2026-03-31', false, 5), day('2026-03-01', true, 1)],
    });
    expect(r.bucket).toBe('month');
    expect(r.series).toEqual([
      { key: '2026-01', from: '2026-01-01', to: '2026-01-31', preventive: 10, onCondition: 0, corrective: 20 },
      { key: '2026-02', from: '2026-02-01', to: '2026-02-28', preventive: 0, onCondition: 0, corrective: 0 },
      { key: '2026-03', from: '2026-03-01', to: '2026-03-31', preventive: 1, onCondition: 0, corrective: 5 },
    ]);
  });
  it('período de um dia: um ponto só, por dia', () => {
    const r = compute({ requested: { from: '2026-11-10', to: '2026-11-10' }, current: [day('2026-11-10', true, 7)] });
    expect(r.bucket).toBe('day');
    expect(r.series).toEqual([{ key: '2026-11-10', from: '2026-11-10', to: '2026-11-10', preventive: 7, onCondition: 0, corrective: 0 }]);
  });
});

describe('On-Condition: pneu e recapagem trocados pelo estado', () => {
  it('pneu e recapagem fora de ficha de quebra são On-Condition, também em ficha preventiva', () => {
    expect(maintenanceCostSide({ className: 'PNEU', recordKind: 'G', isPreventive: false })).toBe('onCondition');
    expect(maintenanceCostSide({ className: ' recapagem ', recordKind: 'R', isPreventive: false })).toBe('onCondition');
    expect(maintenanceCostSide({ className: 'PNEU', recordKind: 'PV', isPreventive: true })).toBe('onCondition');
  });
  it('em ficha de quebra (A, S, T) o pneu segue a regra de sempre: estourou, é corretiva', () => {
    for (const k of ['A', 'S', 'T']) expect(maintenanceCostSide({ className: 'PNEU', recordKind: k, isPreventive: false })).toBe('corrective');
    expect(maintenanceCostSide({ className: 'RECAPAGEM', recordKind: 'S', isPreventive: true })).toBe('preventive');
  });
  it('as outras classes não mudam; insumo de pneu recondicionado não entra', () => {
    expect(maintenanceCostSide({ className: 'MOTOR', recordKind: 'G', isPreventive: false })).toBe('corrective');
    expect(maintenanceCostSide({ className: 'FREIO', recordKind: 'G', isPreventive: true })).toBe('preventive');
    expect(maintenanceCostSide({ className: 'INSUMOS PNEUMATICOS RECON', recordKind: 'G', isPreventive: false })).toBe('corrective');
    expect(maintenanceCostSide({ className: null, recordKind: null, isPreventive: false })).toBe('corrective');
  });
  it('o cartão soma o terceiro lado à parte: fora da corretiva e fora da fatia da preventiva', () => {
    const r = compute({
      requested: { from: '2026-11-01', to: '2026-11-30' },
      current: [day('2026-11-03', true, 1000), day('2026-11-03', 'onCondition', 2000), day('2026-11-04', false, 7000)],
      previous: [day('2026-10-03', 'onCondition', 500), day('2026-10-03', false, 500)],
      km: 10_000,
    });
    expect(r.preventive.cost).toBe(1000);
    expect(r.onCondition.cost).toBe(2000);
    expect(r.corrective.cost).toBe(7000);
    expect(r.total).toBe(10_000);
    expect(r.preventiveShare).toBeCloseTo(0.1, 10);
    expect(r.onCondition.perKm).toBeCloseTo(0.2, 10);
    expect(r.previous).toMatchObject({ preventive: 0, onCondition: 500, corrective: 500, total: 1000 });
    expect(r.series.find((p) => p.from <= '2026-11-03' && p.to >= '2026-11-03')).toMatchObject({ preventive: 1000, onCondition: 2000, corrective: 7000 });
  });
  it('o SQL usa a mesma lista de classes e de fichas de quebra', async () => {
    const { costSideSql } = await import('./maintenance-cost-sql');
    expect(costSideSql.values).toEqual(['PNEU', 'RECAPAGEM', 'A', 'S', 'T']);
    expect(costSideSql.sql).toContain(`THEN 'onCondition'`);
  });
});

describe('textos do cartão', () => {
  it('reais curtos no padrão brasileiro', () => {
    expect(formatReaisShort(5_412_000)).toBe('R$ 5,4 mi');
    expect(formatReaisShort(999_960)).toBe('R$ 1,0 mi');
    expect(formatReaisShort(812_345)).toBe('R$ 812 mil');
    expect(formatReaisShort(8_490)).toBe('R$ 8,5 mil');
    expect(formatReaisShort(950)).toBe('R$ 950');
    expect(formatReaisPerKm(0.4512)).toBe('R$ 0,45/km');
  });
  it('valores lado a lado na mesma unidade, a do maior', () => {
    const side = (values: number[]) => { const s = reaisScale(Math.max(...values)); return values.map((v) => formatReaisScaled(v, s)); };
    // milhões: duas casas para todos (antes: "R$ 344 mil", "R$ 298 mil", "R$ 2,0 mi")
    expect(side([344_180, 298_420, 2_041_300])).toEqual(['R$ 0,34 mi', 'R$ 0,30 mi', 'R$ 2,04 mi']);
    expect(side([999_600, 120_000])).toEqual(['R$ 1,00 mi', 'R$ 0,12 mi']);
    expect(side([123_456_000, 9_870_000])).toEqual(['R$ 123,5 mi', 'R$ 9,9 mi']);
    // milhares: inteiro; uma casa quando o maior não chega a 10 mil
    expect(side([812_345, 85_400, 3_200])).toEqual(['R$ 812 mil', 'R$ 85 mil', 'R$ 3 mil']);
    expect(side([999_499, 500])).toEqual(['R$ 999 mil', 'R$ 1 mil']);
    expect(side([8_490, 950, 120])).toEqual(['R$ 8,5 mil', 'R$ 1,0 mil', 'R$ 0,1 mil']);
    // reais
    expect(side([950, 12.4, 0.2])).toEqual(['R$ 950', 'R$ 12', '< R$ 1']);
    // o valor que existe nunca vira zero; o zero não leva unidade
    expect(side([2_041_300, 4_999, 5_000, 0])).toEqual(['R$ 2,04 mi', '< R$ 0,01 mi', 'R$ 0,01 mi', 'R$ 0']);
    expect(side([812_345, 499, 0])).toEqual(['R$ 812 mil', '< R$ 1 mil', 'R$ 0']);
    expect(side([8_490, 49])).toEqual(['R$ 8,5 mil', '< R$ 0,1 mil']);
    expect(reaisScale(0)).toEqual({ unit: 'un', divisor: 1, digits: 0 });
  });
  it('com o total ao lado, a unidade é a do total: partes e total iguais', () => {
    const withTotal = (values: number[]) => { const total = values.reduce((a, v) => a + v, 0); const s = reaisScale(total); return [...values, total].map((v) => formatReaisScaled(v, s)); };
    // antes: "R$ 889 mil · R$ 189 mil · R$ 129 mil" ao lado de "Total R$ 1,21 mi"
    expect(withTotal([888_800, 188_800, 128_800])).toEqual(['R$ 0,89 mi', 'R$ 0,19 mi', 'R$ 0,13 mi', 'R$ 1,21 mi']);
    expect(withTotal([500_000, 500_000, 500_000])).toEqual(['R$ 0,50 mi', 'R$ 0,50 mi', 'R$ 0,50 mi', 'R$ 1,50 mi']);
    expect(withTotal([999_400, 400, 0.3])).toEqual(['R$ 1,00 mi', '< R$ 0,01 mi', '< R$ 0,01 mi', 'R$ 1,00 mi']);
    expect(withTotal([164_300, 36_200, 35_100])).toEqual(['R$ 164 mil', 'R$ 36 mil', 'R$ 35 mil', 'R$ 236 mil']);
    expect(withTotal([8_490, 950, 120])).toEqual(['R$ 8,5 mil', 'R$ 1,0 mil', 'R$ 0,1 mil', 'R$ 9,6 mil']);
  });
  it('as fatias fecham 100: calculadas juntas, pelo maior resto', () => {
    const sum = (list: string[]) => list.reduce((a, v) => a + Number(v.replace('%', '').replace(',', '.')), 0);
    // 2/3, 1/6, 1/6: sozinhas dariam 67 + 17 + 17 = 101
    expect(formatShareSplit([400_000, 100_000, 100_000])).toEqual(['67%', '17%', '16%']);
    // 75,2 / 12,4 / 12,4: sozinhas dariam 75 + 12 + 12 = 99; a sobra vai para o maior resto (no empate, a primeira)
    expect(formatShareSplit([752_000, 124_000, 124_000])).toEqual(['75%', '13%', '12%']);
    // empate: sozinhas dariam 33 + 33 + 33 = 99; a sobra vai para a primeira
    expect(formatShareSplit([500_000, 500_000, 500_000])).toEqual(['34%', '33%', '33%']);
    expect(formatShareSplit([2_041_300, 344_180, 298_420])).toEqual(['76%', '13%', '11%']);
    // parte abaixo de 10%: uma casa para todas, ainda fechando 100
    expect(formatShareSplit([853_000, 105_000, 42_000])).toEqual(['85,3%', '10,5%', '4,2%']);
    for (const v of [[400_000, 100_000, 100_000], [752_000, 124_000, 124_000], [500_000, 500_000, 500_000], [853_333, 104_444, 42_223], [164_300, 36_200, 35_100], [8_490, 950, 120]]) {
      expect(Math.round(sum(formatShareSplit(v)) * 10) / 10).toBe(100);
    }
    // zero é "0%"; o que existe nunca vira zero
    expect(formatShareSplit([2_041_300, 344_180, 0])).toEqual(['86%', '14%', '0%']);
    expect(formatShareSplit([999_400, 400, 0.3])).toEqual(['100,0%', '< 0,1%', '< 0,1%']);
    expect(formatShareSplit([1_400_000, 1_300_000, 5_000])).toEqual(['51,7%', '48,1%', '0,2%']);
    expect(formatShareSplit([12_400, 0, 0])).toEqual(['100%', '0%', '0%']);
    expect(formatShareSplit([0, 0, 0])).toEqual(['0%', '0%', '0%']);
  });
  it('custo por km que existe nunca vira zero', () => {
    expect(formatReaisPerKmFloor(0.0024)).toBe('< R$ 0,01/km');
    expect(formatReaisPerKmFloor(0.005)).toBe('R$ 0,01/km');
    expect(formatReaisPerKmFloor(1.546)).toBe('R$ 1,55/km');
    expect(formatReaisPerKmFloor(0)).toBe('R$ 0,00/km');
  });
  it('nome do grupo de peça com acento e sem maiúsculas gritadas', () => {
    expect(costClassLabel('SERVICOS DE TERCEIROS')).toBe('Serviços de terceiros');
    expect(costClassLabel('MOLAS/SUSPENSAO')).toBe('Molas/suspensão');
    expect(costClassLabel('ARLA 32')).toBe('ARLA 32');
    expect(costClassLabel(null)).toBe('Sem grupo');
  });
  it('a consulta aceita o carro e o recorte; o cartão é grande', () => {
    const q = maintenanceCostQuerySchema.parse({ from: '2026-11-01', to: '2026-11-30', lots: 'E8', technologies: 'EBUS' });
    expect(q).toEqual({ from: '2026-11-01', to: '2026-11-30', lots: ['E8'], technologies: ['EBUS'] });
    expect(maintenanceCostQuerySchema.safeParse({ from: '2026-02-30', to: '2026-03-01' }).success).toBe(false);
    expect(maintenanceCostQuerySchema.safeParse({ from: '2026-11-01', to: '2026-11-30', vehicleId: 'x' }).success).toBe(false);
    expect(INDICATOR_LARGE_KINDS).toContain('maintenanceCost');
  });
});

describe('MaintenanceCostService: a remessa é a da frota inteira, também no carro', () => {
  it('o último dia vem sem filtro de carro, e o período do carro encurta por ele', async () => {
    const { MaintenanceCostService } = await import('./maintenance-cost.service');
    const car = '7c6f0b1e-58a5-4a39-9d52-3c2b8f7b0a11';
    const calls: { sql: string; values: unknown[] }[] = [];
    const prisma = {
      vehicle: { findUnique: jest.fn().mockResolvedValue({ id: car, code: '759', ccoPrefix: '81759' }) },
      // A remessa de km da frota parou um dia antes da de peças.
      odometerReading: { findFirst: jest.fn().mockResolvedValue({ readAt: new Date('2026-11-19T12:00:00') }) },
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join('?');
        calls.push({ sql, values });
        if (sql.includes('max(m."appliedAt")')) return [{ d: '2026-11-20' }];
        if (sql.includes("= 'corrective'")) return [{ className: 'MOTOR', cost: 80 }];
        return [{ day: '2026-11-10', side: 'preventive', cost: 20 }, { day: '2026-11-10', side: 'corrective', cost: 80 }];
      }),
    };
    const metrics = { mkbf: jest.fn().mockResolvedValue({ kmTraveled: 1000 }) };
    const svc = new MaintenanceCostService(prisma as never, { stream: { subscribe: jest.fn() } } as never, metrics as never);
    const r = await svc.build({ from: '2026-11-01', to: '2026-11-30', vehicleId: car }, new Date('2026-12-16T12:00:00Z'));
    const last = calls.find((c) => c.sql.includes('max(m."appliedAt")'))!;
    expect(JSON.stringify(last.values)).not.toContain(car);
    expect(calls.filter((c) => !c.sql.includes('max(')).every((c) => JSON.stringify(c.values).includes(car))).toBe(true);
    expect(r.used).toEqual({ from: '2026-11-01', to: '2026-11-20' });
    expect(r.fellBack).toBe(true);
    expect(r.vehicle).toEqual({ id: car, code: '759', ccoPrefix: '81759' });
    expect(r.preventiveShare).toBeCloseTo(0.2, 10);
    expect(r.preventive.perKm).toBeCloseTo(0.02, 10);
    // O km do MKBF no mesmo carro, do início do período até o último dia com km da frota.
    expect(r.perKmThrough).toBe('2026-11-19');
    expect(metrics.mkbf).toHaveBeenCalledWith(new Date('2026-11-01T03:00:00Z'), new Date('2026-11-20T02:59:59.999Z'), car);
  });
});
