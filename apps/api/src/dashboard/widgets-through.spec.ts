import 'reflect-metadata';
import { OdometerStatus } from '@prisma/client';
import { consumptionThroughOf, forgetThrough, KM_READING_WHERE, lastKmDay, rescuesThroughOf } from './km-through';
import { NoticesService } from './notices.service';
import { DashboardService } from './dashboard.service';
import { WidgetsService } from './widgets.service';

const at = (iso: string, h = 10) => new Date(`${iso}T${String(h).padStart(2, '0')}:00:00`);

describe('Socorros: até que dia vale o cartão', () => {
  it('socorro importado até 10/12 e despacho no sistema até 14/12: vale o dia da remessa', () => {
    expect(rescuesThroughOf('2026-12-14', '2026-12-10')).toBe('2026-12-10');
  });

  it('remessa à frente do último despacho: vale a remessa', () => {
    expect(rescuesThroughOf('2026-12-05', '2026-12-10')).toBe('2026-12-10');
  });

  it('período pedido inteiro depois da remessa, com despacho do sistema nele: vale o sistema', () => {
    // Importados até 10/12, despacho em 18/12, pedido 17 a 23/12: o despacho da semana aparece.
    expect(rescuesThroughOf('2026-12-18', '2026-12-10', '2026-12-17')).toBe('2026-12-18');
    // Sem despacho dentro do período pedido, recua para a remessa.
    expect(rescuesThroughOf('2026-12-14', '2026-12-10', '2026-12-17')).toBe('2026-12-10');
    // Período que ainda toca a remessa termina nela.
    expect(rescuesThroughOf('2026-12-18', '2026-12-10', '2026-12-01')).toBe('2026-12-10');
  });

  it('base sem socorro importado: vale o sistema; sem nenhum, nulo', () => {
    expect(rescuesThroughOf('2026-12-14', null)).toBe('2026-12-14');
    expect(rescuesThroughOf(null, null)).toBeNull();
  });
});

describe('consumo: diesel e elétrico em remessas separadas', () => {
  it('vale o último dia em que as duas tecnologias têm dado', () => {
    expect(consumptionThroughOf('2026-12-19', '2026-12-09')).toBe('2026-12-09');
    expect(consumptionThroughOf('2026-12-09', '2026-12-19')).toBe('2026-12-09');
  });

  it('tecnologia sem leitura nenhuma não conta', () => {
    expect(consumptionThroughOf('2026-12-19', null)).toBe('2026-12-19');
    expect(consumptionThroughOf(null, null)).toBeNull();
  });
});

describe('"km até": uma definição só', () => {
  it('a leitura que conta é a não rejeitada, com km rodado, de carro da frota', () => {
    expect(KM_READING_WHERE).toEqual({ status: { not: OdometerStatus.REJECTED }, deltaKm: { gt: 0 }, vehicle: { application: 'FROTA' } });
  });

  it('lastKmDay procura só entre as leituras que contam', async () => {
    const prisma = { odometerReading: { findFirst: jest.fn().mockResolvedValue({ readAt: at('2026-12-19') }) } };
    expect(await lastKmDay(prisma as never, '2026-12-24')).toBe('2026-12-19');
    expect(prisma.odometerReading.findFirst.mock.calls[0][0].where).toMatchObject(KM_READING_WHERE);
  });

  it('os avisos dizem o mesmo km e as mesmas fichas da linha "Dados recebidos"', async () => {
    // Leitura rejeitada em 21/12 e evento registrado no sistema em 22/12 não contam: o banco só
    // devolve o que o filtro deixa passar, e o filtro é o mesmo nas duas telas.
    const failureFindFirst = jest.fn().mockResolvedValue({ reportedAt: at('2026-12-14') });
    const prisma = {
      odometerReading: { findFirst: jest.fn().mockResolvedValue({ readAt: at('2026-12-19') }) },
      failureEvent: {
        findFirst: failureFindFirst,
        findMany: jest.fn().mockResolvedValue([]),
        aggregate: jest.fn().mockResolvedValue({ _max: { reportedAt: at('2026-12-22') } }),
      },
      consumptionReading: {
        aggregate: jest.fn(({ where }: { where: { energy: string } }) =>
          Promise.resolve({ _max: { date: new Date(where.energy === 'DIESEL' ? '2026-12-19T00:00:00Z' : '2026-12-09T00:00:00Z') } }),
        ),
      },
      vehicleLineDay: { aggregate: jest.fn().mockResolvedValue({ _max: { date: new Date('2026-12-08T00:00:00Z') } }) },
      lineTripDay: { aggregate: jest.fn().mockResolvedValue({ _max: { date: null } }) },
      fieldService: { aggregate: jest.fn().mockResolvedValue({ _max: { dispatchedAt: at('2026-12-14') } }) },
    };
    forgetThrough(prisma);
    const notices = new NoticesService(prisma as never, {} as never, {} as never);
    const fresh = await (notices as unknown as { freshness(): Promise<{ dataThrough: Record<string, string | null> }> }).freshness();
    expect(fresh.dataThrough).toEqual({ km: '2026-12-19', consumption: '2026-12-09', failures: '2026-12-14', lineDays: '2026-12-08' });
    // As fichas vêm só das importadas.
    expect(failureFindFirst.mock.calls[0][0].where).toMatchObject({ isImported: true, isUnscheduledReturn: true });

    const dashboard = Object.create(DashboardService.prototype) as DashboardService;
    Object.assign(dashboard, { prisma, fleetAvailability: { bounds: jest.fn().mockResolvedValue({ last: '2026-12-08' }) } });
    const through = await (dashboard as unknown as { dataThrough(): Promise<{ km: string | null; failures: string | null }> }).dataThrough();
    expect({ km: through.km, failures: through.failures }).toEqual({ km: fresh.dataThrough.km, failures: fresh.dataThrough.failures });
  });
});

describe('cartões medidos pelo próprio sistema não recuam', () => {
  const released = (count: number) => ({ count, stopped: count, averageMinutes: count ? 120 : null });
  /** OS liberadas só em 29/11, 09/12 e 11/12 (a base de QA de 22/12/2026). */
  const service = (firstRelease: Date | null = at('2026-11-29')) => {
    const releasedWorkOrders = jest.fn((from: Date, to: Date) => {
      const days = ['2026-11-29', '2026-12-09', '2026-12-11'].map((d) => at(d)).filter((d) => d >= from && d <= to);
      return Promise.resolve(released(firstRelease ? days.length : 0));
    });
    const prisma = {
      workOrder: {
        // A primeira liberação (ordem crescente) responde `systemSince`; a última, o antigo recuo.
        findFirst: jest.fn(({ orderBy }: { orderBy: { releasedAt: string } }) =>
          Promise.resolve(firstRelease ? { releasedAt: orderBy.releasedAt === 'asc' ? firstRelease : at('2026-12-11') } : null),
        ),
        findMany: jest.fn().mockResolvedValue([]),
      },
      vehicle: { findUnique: jest.fn() },
    };
    const widgets = new WidgetsService(prisma as never, { releasedWorkOrders } as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    return { widgets, releasedWorkOrders };
  };

  it('12/12 a 22/12 sem liberação: zero no período pedido, sem recuar para 01/12 a 11/12', async () => {
    const { widgets } = service();
    const w = await widgets.build({ kind: 'woReleased', from: '2026-12-12', to: '2026-12-22' } as never);
    expect(w).toMatchObject({ value: 0, used: { from: '2026-12-12', to: '2026-12-22' }, fellBack: false, neverHadData: false, systemSince: '2026-11-29' });
    expect(w.series?.points).toHaveLength(11);
    expect(w.series?.points.every((p) => p.value === 0)).toBe(true);
  });

  it('período com registro segue contando o que há nele', async () => {
    const { widgets } = service();
    const w = await widgets.build({ kind: 'woReleased', from: '2026-12-01', to: '2026-12-11' } as never);
    expect(w).toMatchObject({ value: 2, used: { from: '2026-12-01', to: '2026-12-11' }, fellBack: false });
  });

  it('outubro, antes do primeiro registro: sem número e sem gráfico, nunca zero', async () => {
    const { widgets, releasedWorkOrders } = service();
    const w = await widgets.build({ kind: 'woReleased', from: '2026-10-01', to: '2026-10-31' } as never);
    expect(w).toMatchObject({ value: null, previous: null, detail: null, series: null, used: { from: '2026-10-01', to: '2026-10-31' }, fellBack: false, neverHadData: false, systemSince: '2026-11-29' });
    expect(releasedWorkOrders).not.toHaveBeenCalled();
  });

  it('período anterior todo antes do primeiro registro: sem variação', async () => {
    const { widgets } = service();
    // 29/11 a 05/12: o período anterior (22 a 28/11) é de antes de o sistema medir.
    const w = await widgets.build({ kind: 'woReleased', from: '2026-11-29', to: '2026-12-05' } as never);
    expect(w).toMatchObject({ value: 1, previous: null, previousRange: { from: '2026-11-22', to: '2026-11-28' } });
  });

  it('sistema sem nenhum registro: nunca teve dado', async () => {
    const { widgets } = service(null);
    const w = await widgets.build({ kind: 'woReleased', from: '2026-12-12', to: '2026-12-22' } as never);
    expect(w).toMatchObject({ value: null, series: null, neverHadData: true, systemSince: null, fellBack: false });
  });
});

describe('as taxas medidas pelo sistema (retrabalho, triagem, resolvidos na rua) seguem a mesma regra', () => {
  /** Primeiro registro em 29/11 nas três fontes; nenhuma conta devolve valor (período sem registro). */
  const service = () => {
    const first = { decidedAt: at('2026-11-29'), inspectedAt: at('2026-11-29'), dispatchedAt: at('2026-11-29') };
    const source = { findFirst: jest.fn().mockResolvedValue(first), findMany: jest.fn().mockResolvedValue([]) };
    const prisma = { triage: source, inspection: source, fieldService: source, vehicle: { findUnique: jest.fn() } };
    const metrics = {
      internalRework: jest.fn().mockResolvedValue({ rate: null, inspections: 0, rejections: 0 }),
      triageSla: jest.fn().mockResolvedValue({ medianSeconds: null, p90Seconds: null, count: 0 }),
      fieldResolution: jest.fn().mockResolvedValue({ rate: null, total: 0, resolvedInField: 0 }),
    };
    const widgets = new WidgetsService(prisma as never, metrics as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    return { widgets, metrics };
  };
  const calc = { rework: 'internalRework', triageSla: 'triageSla', fieldResolution: 'fieldResolution' } as const;

  it.each(['rework', 'triageSla', 'fieldResolution'] as const)('%s: período sem registro fica no período pedido, sem recuar', async (kind) => {
    const { widgets, metrics } = service();
    const w = await widgets.build({ kind, from: '2026-12-12', to: '2026-12-22' } as never);
    expect(w).toMatchObject({ used: { from: '2026-12-12', to: '2026-12-22' }, fellBack: false, neverHadData: false, systemSince: '2026-11-29' });
    // A conta é feita no período pedido (12/12), não numa janela recuada.
    expect(metrics[calc[kind]].mock.calls[0][0]).toEqual(new Date(2026, 11, 12, 0, 0, 0, 0));
  });

  it.each(['rework', 'triageSla', 'fieldResolution'] as const)('%s: período antes do primeiro registro não tem número nem gráfico, e a conta nem é feita', async (kind) => {
    const { widgets, metrics } = service();
    const w = await widgets.build({ kind, from: '2026-10-01', to: '2026-10-31' } as never);
    expect(w).toMatchObject({ value: null, previous: null, detail: null, series: null, used: { from: '2026-10-01', to: '2026-10-31' }, fellBack: false, neverHadData: false });
    expect(metrics[calc[kind]]).not.toHaveBeenCalled();
  });
});

describe('cartão OS abertas no período: o corte do histórico não recua as OS do sistema', () => {
  type Range = { gte?: Date; lte?: Date; lt?: Date };
  const within = (d: Date, r: Range = {}) => (!r.gte || d >= r.gte) && (!r.lte || d <= r.lte) && (!r.lt || d < r.lt);
  /** Fonte que responde count, findMany e findFirst filtrando pela data de abertura pedida. */
  const source = (dates: Date[]) => {
    const pick = (a: { where?: { openedAt?: Range } }) => dates.filter((d) => within(d, a.where?.openedAt));
    return {
      count: jest.fn((a) => Promise.resolve(pick(a).length)) as jest.Mock,
      findMany: jest.fn((a) => Promise.resolve(pick(a).map((openedAt) => ({ openedAt })))) as jest.Mock,
      findFirst: jest.fn((a: { where?: { openedAt?: Range }; orderBy: { openedAt: string } }) => {
        const s = pick(a).sort((x, y) => x.getTime() - y.getTime());
        const openedAt = a.orderBy.openedAt === 'asc' ? s[0] : s[s.length - 1];
        return Promise.resolve(openedAt ? { openedAt } : null);
      }),
    };
  };
  /** Histórico importado completo até 09/12 (20 fichas por dia desde 01/11); OS do sistema em 05, 11, 12, 14 e 20/12. */
  const service = (system = ['2026-12-05', '2026-12-11', '2026-12-12', '2026-12-14', '2026-12-20']) => {
    const imported: Date[] = [];
    for (let d = new Date(2026, 10, 1, 9); d <= at('2026-12-09'); d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 9)) {
      for (let i = 0; i < 20; i += 1) imported.push(d);
    }
    const workOrder = source(system.map((d) => at(d)));
    const prisma = { workOrder, maintenanceRecord: source(imported), vehicle: { findUnique: jest.fn() } };
    const widgets = new WidgetsService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    return { widgets, workOrder, maintenanceRecord: prisma.maintenanceRecord };
  };

  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date(2026, 11, 22, 12)));
  afterEach(() => jest.useRealTimers());

  it('01 a 22/12 com o histórico até 09/12: as fichas param em 09/12 e as OS do sistema contam até 22/12', async () => {
    const { widgets, workOrder, maintenanceRecord } = service();
    const w = await widgets.build({ kind: 'woOpened', from: '2026-12-01', to: '2026-12-22' } as never);
    // 9 dias × 20 fichas + as 5 OS do sistema do período pedido (antes, só a de 05/12 entrava: 181).
    expect(w).toMatchObject({ value: 185, used: { from: '2026-12-01', to: '2026-12-09' }, fellBack: true, systemThrough: '2026-12-22' });
    expect(w.detail).toBe('5 do sistema até 22/12 · 180 do histórico importado até 09/12');
    expect(workOrder.count.mock.calls[0][0].where.openedAt).toEqual({ gte: new Date(2026, 11, 1, 0, 0, 0, 0), lte: new Date(2026, 11, 22, 23, 59, 59, 999) });
    expect(maintenanceRecord.count.mock.calls[0][0].where.openedAt.lte).toEqual(new Date(2026, 11, 9, 23, 59, 59, 999));
    // Período anterior (22 a 30/11): as fichas nesses 9 dias; as OS do sistema nos mesmos 22 dias
    // da parte do sistema do período atual, terminando em 30/11 (09 a 30/11).
    expect(w).toMatchObject({ previous: 180, previousRange: { from: '2026-11-22', to: '2026-11-30' } });
    expect(workOrder.count.mock.calls[1][0].where.openedAt).toEqual({ gte: new Date(2026, 10, 9, 0, 0, 0, 0), lte: new Date(2026, 10, 30, 23, 59, 59, 999) });
    expect(maintenanceRecord.count.mock.calls[1][0].where.openedAt).toEqual({ gte: new Date(2026, 10, 22, 0, 0, 0, 0), lte: new Date(2026, 10, 30, 23, 59, 59, 999) });
    // O gráfico vai até o corte do histórico: soma 181, as 4 OS do sistema depois de 09/12 ficam fora dele.
    expect(w.series?.points.reduce((s, p) => s + (p.value ?? 0), 0)).toBe(181);
  });

  it('a variação compara a parte do sistema no mesmo número de dias: 08 a 22/12 conta 15 dias de OS do sistema nos dois períodos', async () => {
    const { widgets, workOrder } = service(['2026-11-20', '2026-11-25', '2026-12-05', '2026-12-11', '2026-12-12', '2026-12-14', '2026-12-20']);
    const w = await widgets.build({ kind: 'woOpened', from: '2026-12-08', to: '2026-12-22' } as never);
    // Atual: fichas de 08 e 09/12 (40) + OS do sistema de 08 a 22/12 (4). Anterior: fichas de 01 e
    // 02/12 (40) + OS do sistema de 18/11 a 02/12 (2). Sem a regra, o anterior teria 0 do sistema.
    expect(w).toMatchObject({ value: 44, previous: 42, used: { from: '2026-12-08', to: '2026-12-09' }, previousRange: { from: '2026-12-01', to: '2026-12-02' } });
    expect(w.detail).toBe('4 do sistema até 22/12 · 40 do histórico importado até 09/12');
    expect(workOrder.count.mock.calls[1][0].where.openedAt).toEqual({ gte: new Date(2026, 10, 18, 0, 0, 0, 0), lte: new Date(2026, 11, 2, 23, 59, 59, 999) });
  });

  it('fim pedido depois de hoje: o histórico corta no mesmo dia e as OS do sistema contam até hoje', async () => {
    const { widgets, workOrder, maintenanceRecord } = service();
    const w = await widgets.build({ kind: 'woOpened', from: '2026-12-01', to: '2026-12-31' } as never);
    // Antes, os dias futuros valiam como completos: o período ia até 20/12 e os dias sem ficha contavam zero.
    expect(w).toMatchObject({ value: 185, used: { from: '2026-12-01', to: '2026-12-09' }, fellBack: true, systemThrough: '2026-12-22' });
    expect(w.detail).toBe('5 do sistema até 22/12 · 180 do histórico importado até 09/12');
    expect(workOrder.count.mock.calls[0][0].where.openedAt.lte).toEqual(new Date(2026, 11, 22, 23, 59, 59, 999));
    expect(maintenanceRecord.count.mock.calls[0][0].where.openedAt.lte).toEqual(new Date(2026, 11, 9, 23, 59, 59, 999));
  });

  it('período sem corte: as duas partes terminam no mesmo dia e o detalhe não cita data', async () => {
    const { widgets, workOrder } = service();
    const w = await widgets.build({ kind: 'woOpened', from: '2026-12-01', to: '2026-12-08' } as never);
    expect(w).toMatchObject({ value: 161, used: { from: '2026-12-01', to: '2026-12-08' }, fellBack: false, detail: '1 do sistema · 160 do histórico importado' });
    expect(workOrder.count.mock.calls[0][0].where.openedAt.lte).toEqual(new Date(2026, 11, 8, 23, 59, 59, 999));
  });

  it('período inteiro depois do corte do histórico: mostra só o que há, as OS do sistema', async () => {
    const { widgets } = service();
    const w = await widgets.build({ kind: 'woOpened', from: '2026-12-11', to: '2026-12-22' } as never);
    expect(w).toMatchObject({ value: 4, used: { from: '2026-12-11', to: '2026-12-20' } });
    // O período termina na OS mais recente (20/12), que não é o corte do histórico (09/12): o
    // detalhe não põe data nenhuma no histórico, e o cartão não leva `systemThrough`.
    expect(w.detail).toBe('4 do sistema · 0 do histórico importado');
    expect(w.systemThrough).toBeUndefined();
  });

  it('últimos 7 dias (16 a 22/12), depois do corte: o mesmo, sem data falsa para o histórico', async () => {
    const { widgets } = service();
    const w = await widgets.build({ kind: 'woOpened', from: '2026-12-16', to: '2026-12-22' } as never);
    expect(w).toMatchObject({ value: 1, detail: '1 do sistema · 0 do histórico importado' });
    expect(w.systemThrough).toBeUndefined();
  });
});

describe('cartão Socorros: recua para o dia da remessa, não para o último despacho', () => {
  it('pedido 17 a 23/12, depois da remessa de 10/12, com despacho em 18/12: mostra o despacho, sem recuar para 04 a 10/12', async () => {
    const count = jest.fn().mockResolvedValue(1);
    const prisma = {
      fieldService: {
        findFirst: jest.fn(({ orderBy }: { orderBy: { dispatchedAt: string } }) => Promise.resolve({ dispatchedAt: at(orderBy.dispatchedAt === 'asc' ? '2026-11-29' : '2026-12-18') })),
        count,
        findMany: jest.fn().mockResolvedValue([]),
      },
      failureEvent: {
        findFirst: jest.fn(({ orderBy }: { orderBy: { reportedAt: string } }) => Promise.resolve({ reportedAt: at(orderBy.reportedAt === 'asc' ? '2025-03-01' : '2026-12-10') })),
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
      vehicle: { findUnique: jest.fn() },
    };
    const metrics = { fieldResolution: jest.fn().mockResolvedValue({ rate: null, total: 0, resolvedInField: 0 }) };
    const widgets = new WidgetsService(prisma as never, metrics as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const w = await widgets.build({ kind: 'rescues', from: '2026-12-17', to: '2026-12-23' } as never);
    expect(w).toMatchObject({ value: 1, used: { from: '2026-12-17', to: '2026-12-18' }, fellBack: true });
    expect(count.mock.calls[0][0].where.dispatchedAt.gte).toEqual(new Date(2026, 11, 17, 0, 0, 0, 0));
  });

  it('importados até 10/12 e despachos até 14/12: o período de 01 a 22/12 termina em 10/12', async () => {
    const prisma = {
      fieldService: {
        findFirst: jest.fn(({ orderBy }: { orderBy: { dispatchedAt: string } }) => Promise.resolve({ dispatchedAt: at(orderBy.dispatchedAt === 'asc' ? '2026-11-29' : '2026-12-14') })),
        count: jest.fn().mockResolvedValue(3),
        findMany: jest.fn().mockResolvedValue([]),
      },
      failureEvent: {
        findFirst: jest.fn(({ orderBy }: { orderBy: { reportedAt: string } }) => Promise.resolve({ reportedAt: at(orderBy.reportedAt === 'asc' ? '2025-03-01' : '2026-12-10') })),
        count: jest.fn().mockResolvedValue(40),
        findMany: jest.fn().mockResolvedValue([]),
      },
      vehicle: { findUnique: jest.fn() },
    };
    const metrics = { fieldResolution: jest.fn().mockResolvedValue({ rate: null, total: 0, resolvedInField: 0 }) };
    const widgets = new WidgetsService(prisma as never, metrics as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const w = await widgets.build({ kind: 'rescues', from: '2026-12-01', to: '2026-12-22' } as never);
    expect(w).toMatchObject({ value: 43, used: { from: '2026-12-01', to: '2026-12-10' }, fellBack: true });
    // A contagem e o gráfico saem do período encurtado.
    expect(prisma.fieldService.count.mock.calls[0][0].where.dispatchedAt.lte).toEqual(new Date(2026, 11, 10, 23, 59, 59, 999));
  });
});
