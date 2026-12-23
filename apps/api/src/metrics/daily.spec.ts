/* eslint-disable @typescript-eslint/no-explicit-any */
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { GarageFlowService } from '../dashboard/garage-flow.service';
import { MaintenanceCostService } from '../dashboard/maintenance-cost.service';
import { brtDay, dayNum, dayOf } from '../dashboard/preventive-burndown';
import { PrismaService } from '../prisma/prisma.service';
import { AvailabilityService } from './availability.service';
import { MetricsService } from './metrics.service';

/**
 * A Daily 15 min (defeitos 6, 31 e 32): Viagens perdidas dizem até que dia há ocorrência do CCO e não
 * contam zero depois dela; "Na fila" e "Aguardando peça" saem do fluxo da garagem; o custo de peças
 * dos 30 dias sai da base do cartão Custo de manutenção.
 *
 * A base de mentira repete o retrato da base de QA: ocorrências do CCO até 09/12 e hoje 23/12/2026.
 */

const at = (iso: string, hour = 10) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, hour, 0, 0, 0);
};
const NOW = at('2026-12-23');

interface Occurrence {
  reportedAt: Date;
  lostTrips: number;
  ccoGroup: string | null;
  application: 'FROTA' | 'TREINAMENTO';
}

/** O `where` do Prisma, só com os campos que as contas de viagens perdidas usam. */
function matches(row: Occurrence, where: Record<string, any> = {}): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'reportedAt') {
      const t = row.reportedAt.getTime();
      if (cond.gte && t < cond.gte.getTime()) return false;
      if (cond.lte && t > cond.lte.getTime()) return false;
      if (cond.lt && t >= cond.lt.getTime()) return false;
    } else if (key === 'vehicle') {
      if (cond.application && row.application !== cond.application) return false;
    } else if (key === 'OR') {
      const ok = (cond as Record<string, any>[]).some((c) => (c.ccoGroup ? row.ccoGroup !== null : c.lostTrips ? row.lostTrips > c.lostTrips.gt : false));
      if (!ok) return false;
    } else {
      throw new Error(`where não previsto no teste: ${key}`);
    }
  }
  return true;
}

/** Toda tabela responde vazio; só as ocorrências e as janelas de reposição têm dado. */
function fakePrisma(occurrences: Occurrence[], missedWindows = 0) {
  const empty = {
    count: jest.fn(async () => 0),
    findMany: jest.fn(async () => []),
    findFirst: jest.fn(async () => null),
    groupBy: jest.fn(async () => []),
    aggregate: jest.fn(async () => ({ _sum: {}, _max: {} })),
  };
  const failureEvent = {
    ...empty,
    // As contas de quebra (BREAKDOWN_WHERE) ficam vazias: o teste é das viagens perdidas.
    count: jest.fn(async () => 0),
    findMany: jest.fn(async () => []),
    groupBy: jest.fn(async () => []),
    findFirst: jest.fn(async ({ where }: any) => {
      if (!where.OR) return null;
      const rows = occurrences.filter((o) => matches(o, where)).sort((a, b) => b.reportedAt.getTime() - a.reportedAt.getTime());
      return rows[0] ? { reportedAt: rows[0].reportedAt } : null;
    }),
    aggregate: jest.fn(async ({ where }: any) => ({ _sum: { lostTrips: occurrences.filter((o) => matches(o, where)).reduce((s, o) => s + o.lostTrips, 0) || null } })),
  };
  const workOrder = { ...empty, count: jest.fn(async () => 0) };
  const replacementDemand = { count: jest.fn(async () => missedWindows) };
  const models: Record<string, any> = { failureEvent, workOrder, replacementDemand };
  return new Proxy(models, { get: (target, name: string) => target[name] ?? empty }) as any;
}

const flowOf = (queue: number, part: number) => ({ stages: { queue: { count: queue }, part: { count: part } } });

/** O serviço com as contas vizinhas (MKBF, disponibilidade, retrabalho) fora do teste. */
function service(prisma: any, moduleRef?: any) {
  const svc = new MetricsService(prisma, {} as never, moduleRef);
  const mkbf = { mkbf: null, kmTraveled: 0, unscheduledReturns: 0 };
  jest.spyOn(svc as any, 'mkbfUntilData').mockResolvedValue(mkbf);
  jest.spyOn(svc as any, 'mkbf').mockResolvedValue(mkbf);
  jest.spyOn(svc as any, 'availabilityLastDays').mockResolvedValue(null);
  jest.spyOn(svc as any, 'internalRework').mockResolvedValue({ rate: null, inspections: 0, rejections: 0 });
  return svc;
}

/** O ModuleRef de mentira: entrega o fluxo e o custo pedidos pela classe. */
function refOf(flow: any, cost: any) {
  return { get: jest.fn((token: unknown) => (token === GarageFlowService ? flow : token === MaintenanceCostService ? cost : undefined)) };
}
const noFlow = { build: jest.fn(async () => flowOf(0, 0)) };
const noCost = { build: jest.fn(async () => ({ total: 0, dataThrough: null, used: { from: '', to: '' } })) };

const cco = (day: string, lostTrips: number, application: Occurrence['application'] = 'FROTA'): Occurrence => ({ reportedAt: at(day), lostTrips, ccoGroup: 'T', application });

describe('Daily · Viagens perdidas (defeito 6)', () => {
  it('ocorrências até 09/12 e hoje 23/12: ontem e a semana vêm sem dado (nulo), não zero, com o último dia', async () => {
    const prisma = fakePrisma([cco('2026-12-01', 700), cco('2026-12-09', 678), cco('2026-11-10', 999)]);
    const d = await service(prisma, refOf(noFlow, noCost)).daily(NOW);
    expect(d.lostTrips).toMatchObject({ yesterday: null, last7: null, last30: 1378, through: '2026-12-09' });
    expect(d.lostTrips.estimated).toBeUndefined();
  });

  it('ocorrência de guincho ou carro de treinamento não entra na soma nem move o último dia', async () => {
    const prisma = fakePrisma([cco('2026-12-09', 100), cco('2026-12-08', 42, 'TREINAMENTO'), cco('2026-12-22', 5, 'TREINAMENTO')]);
    const d = await service(prisma, refOf(noFlow, noCost)).daily(NOW);
    expect(d.lostTrips).toMatchObject({ yesterday: null, last7: null, last30: 100, through: '2026-12-09' });
  });

  it('ocorrências em dia: os três números, sem aviso de data; ontem sem viagem perdida é zero de verdade', async () => {
    const prisma = fakePrisma([cco('2026-12-22', 0), cco('2026-12-20', 4), cco('2026-12-02', 30)]);
    const d = await service(prisma, refOf(noFlow, noCost)).daily(NOW);
    expect(d.lostTrips).toMatchObject({ yesterday: 0, last7: 4, last30: 34 });
    expect(d.lostTrips.through).toBeUndefined();
  });

  it('a semana com dado só no começo mostra o que há e avisa o último dia', async () => {
    const prisma = fakePrisma([cco('2026-12-18', 7), cco('2026-12-02', 30)]);
    const d = await service(prisma, refOf(noFlow, noCost)).daily(NOW);
    expect(d.lostTrips).toMatchObject({ yesterday: null, last7: 7, last30: 37, through: '2026-12-18' });
  });

  it('ocorrências do CCO paradas há mais de 30 dias: os três números sem dado e o último dia, nunca a estimativa', async () => {
    const prisma = fakePrisma([cco('2026-10-01', 50)], 3);
    const d = await service(prisma, refOf(noFlow, noCost)).daily(NOW);
    expect(d.lostTrips).toMatchObject({ yesterday: null, last7: null, last30: null, through: '2026-10-01' });
    expect(d.lostTrips.estimated).toBeUndefined();
  });

  it('ocorrências em dia e nenhuma viagem perdida em 30 dias: zero de verdade, sem estimativa', async () => {
    const prisma = fakePrisma([cco('2026-12-22', 0)], 3);
    const d = await service(prisma, refOf(noFlow, noCost)).daily(NOW);
    expect(d.lostTrips).toMatchObject({ yesterday: 0, last7: 0, last30: 0 });
    expect(d.lostTrips.estimated).toBeUndefined();
    expect(d.lostTrips.through).toBeUndefined();
  });

  it('base sem ocorrência do CCO: a estimativa vem marcada, para a tela dar título próprio', async () => {
    const prisma = fakePrisma([], 3);
    const d = await service(prisma, refOf(noFlow, noCost)).daily(NOW);
    expect(d.lostTrips).toMatchObject({ yesterday: 3, last7: 3, last30: 3, estimated: true });
    expect(d.lostTrips.through).toBeUndefined();
    expect(d.lostTrips.note).toContain('janelas de reposição vencidas');
  });
});

describe('Daily · Na fila e Aguardando peça (defeito 31)', () => {
  it('os dois números são as etapas do fluxo da garagem, não OS contadas pelo status', async () => {
    const prisma = fakePrisma([]);
    const flow = { build: jest.fn(async () => flowOf(3, 8)) };
    const d = await service(prisma, refOf(flow, noCost)).daily(NOW);
    expect(d.workOrders).toMatchObject({ inQueue: 3, waitingPart: 8 });
    expect(flow.build).toHaveBeenCalledWith(NOW);
    // Nenhuma contagem de OS só pelo status Aberta ou Aguardando peça.
    const byStatusOnly = prisma.workOrder.count.mock.calls.filter(([a]: any[]) => typeof a.where.status === 'string');
    expect(byStatusOnly).toEqual([]);
  });

  it('sem o módulo do Dashboard à mão, lê o fluxo direto do banco (mesma conta)', async () => {
    const d = await service(fakePrisma([])).daily(NOW);
    expect(d.workOrders).toMatchObject({ inQueue: 0, waitingPart: 0 });
  });
});

describe('Daily · custo de peças dos 30 dias (defeito 32)', () => {
  const records = (prisma: any) => {
    prisma.maintenanceRecord = { findMany: jest.fn(async () => [{ foundCode: '01', foundText: 'LONA GASTA' }, { foundCode: null, foundText: null }]) };
    return prisma;
  };
  const today = brtDay(NOW);
  const from = dayOf(dayNum(today) - 29);

  it('é o total do cartão Custo de manutenção para hoje e os 29 dias anteriores', async () => {
    const cost = { build: jest.fn(async () => ({ total: 1_685_951.54, dataThrough: today, used: { from, to: today } })) };
    const d = await service(records(fakePrisma([])), refOf(noFlow, cost)).daily(NOW);
    expect(cost.build).toHaveBeenCalledWith({ from, to: today }, NOW);
    expect(d.maintenanceRecords).toEqual({ last30: 2, partsCostLast30: 1_685_952, topFound: [{ code: '01', label: 'LONA GASTA', count: 1 }] });
  });

  it('peças recebidas só até 09/12: o custo vai até esse dia e a Daily diz a data', async () => {
    const cost = { build: jest.fn(async () => ({ total: 900_000, dataThrough: '2026-12-09', used: { from, to: '2026-12-09' } })) };
    const d = await service(records(fakePrisma([])), refOf(noFlow, cost)).daily(NOW);
    expect(d.maintenanceRecords).toMatchObject({ partsCostLast30: 900_000, partsThrough: '2026-12-09' });
  });

  it('nenhuma peça recebida nos 30 dias: custo nulo (sem dado), não R$ 0', async () => {
    const cost = { build: jest.fn(async () => ({ total: 0, dataThrough: '2026-10-31', used: { from, to: today } })) };
    const d = await service(records(fakePrisma([])), refOf(noFlow, cost)).daily(NOW);
    expect(d.maintenanceRecords).toMatchObject({ last30: 2, partsCostLast30: null });
    expect(d.maintenanceRecords?.partsThrough).toBeUndefined();
  });

  it('o custo não é mais somado das peças das fichas abertas na janela', async () => {
    const prisma = records(fakePrisma([]));
    await service(prisma, refOf(noFlow, noCost)).daily(NOW);
    expect(prisma.maintenanceRecord.findMany.mock.calls[0][0].select).toEqual({ foundCode: true, foundText: true });
  });
});

describe('Daily · o serviço acha o fluxo e o custo no contêiner do Nest', () => {
  it('MetricsService recebe o ModuleRef e busca GarageFlowService e MaintenanceCostService pela classe', async () => {
    const flow = { build: jest.fn(async () => flowOf(2, 5)) };
    const cost = { build: jest.fn(async () => ({ total: 10, dataThrough: brtDay(NOW), used: { from: '', to: brtDay(NOW) } })) };
    const prisma = fakePrisma([]);
    prisma.maintenanceRecord = { findMany: jest.fn(async () => [{ foundCode: null, foundText: null }]) };
    const moduleRef = await Test.createTestingModule({
      providers: [
        MetricsService,
        { provide: PrismaService, useValue: prisma },
        { provide: AvailabilityService, useValue: {} },
        { provide: GarageFlowService, useValue: flow },
        { provide: MaintenanceCostService, useValue: cost },
      ],
    }).compile();
    const svc = moduleRef.get(MetricsService);
    const mkbf = { mkbf: null, kmTraveled: 0, unscheduledReturns: 0 };
    jest.spyOn(svc as any, 'mkbfUntilData').mockResolvedValue(mkbf);
    jest.spyOn(svc as any, 'mkbf').mockResolvedValue(mkbf);
    jest.spyOn(svc as any, 'availabilityLastDays').mockResolvedValue(null);
    jest.spyOn(svc as any, 'internalRework').mockResolvedValue({ rate: null, inspections: 0, rejections: 0 });
    const d = await svc.daily(NOW);
    expect(d.workOrders).toMatchObject({ inQueue: 2, waitingPart: 5 });
    expect(d.maintenanceRecords).toMatchObject({ partsCostLast30: 10 });
  });

  it('contêiner sem o módulo do Dashboard: a Daily responde, com o fluxo lido direto e o custo sem dado', async () => {
    const prisma = fakePrisma([]);
    prisma.maintenanceRecord = { findMany: jest.fn(async () => [{ foundCode: null, foundText: null }]) };
    const moduleRef = await Test.createTestingModule({
      providers: [MetricsService, { provide: PrismaService, useValue: prisma }, { provide: AvailabilityService, useValue: {} }],
    }).compile();
    const svc = moduleRef.get(MetricsService);
    const mkbf = { mkbf: null, kmTraveled: 0, unscheduledReturns: 0 };
    jest.spyOn(svc as any, 'mkbfUntilData').mockResolvedValue(mkbf);
    jest.spyOn(svc as any, 'mkbf').mockResolvedValue(mkbf);
    jest.spyOn(svc as any, 'availabilityLastDays').mockResolvedValue(null);
    jest.spyOn(svc as any, 'internalRework').mockResolvedValue({ rate: null, inspections: 0, rejections: 0 });
    jest.spyOn(GarageFlowService.prototype, 'build').mockResolvedValue(flowOf(1, 4) as never);
    const d = await svc.daily(NOW);
    expect(d.workOrders).toMatchObject({ inQueue: 1, waitingPart: 4 });
    expect(d.maintenanceRecords).toMatchObject({ partsCostLast30: null });
  });
});
