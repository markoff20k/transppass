import { BadRequestException } from '@nestjs/common';
import { availabilityDayMinutes, availabilityPlannedReserveMinutes, type WhatIfRequest } from '@app/shared';
import { dayNumber } from '../metrics/availability-model';
import { localMidnight, type DayCalc } from '../metrics/availability.service';
import { WhatIfService } from './what-if.service';

const H = 3_600_000;
const at = (iso: string, hours = 0) => localMidnight(dayNumber(iso)) + hours * H;
const NOW = new Date(at('2026-12-24', 10));
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const OUT = '33333333-3333-4333-8333-333333333333';

function day(iso: string, fleet: number, share = 1): DayCalc {
  const base = fleet * (availabilityDayMinutes('DIESEL') - availabilityPlannedReserveMinutes(31)) * share;
  return {
    day: dayNumber(iso),
    estimate: null,
    fleet,
    elapsed: 1440 * share,
    carDays: fleet * share,
    baseMinutes: base,
    targetMinutes: base * 0.93,
    targetRateSum: 0.93 * fleet * share,
    plannedMinutes: 0,
    reserveMinutes: 0,
    cars: new Map([['x', { intervals: [], minutes: base * 0.05, base, planned: 0, reserve: 0, notReady: false, byWorkOrder: false }]]),
  };
}

/** Banco de mentira: só leitura (nenhum método de escrita existe aqui). */
function build(over: { workOrders?: unknown[]; schedules?: unknown[]; plan?: unknown } = {}) {
  const prisma = {
    vehicle: {
      findMany: jest.fn().mockResolvedValue([
        { id: A, code: '759', ccoPrefix: '81759', model: 'Modelo X', technology: 'DIESEL', application: 'FROTA', isActive: true },
        { id: B, code: '760', ccoPrefix: '81760', model: 'Modelo X', technology: 'DIESEL', application: 'FROTA', isActive: true },
        { id: OUT, code: '15', ccoPrefix: '80015', model: 'Modelo Y', technology: 'DIESEL', application: 'FROTA', isActive: true },
      ]),
    },
    workOrder: { findMany: jest.fn().mockResolvedValue(over.workOrders ?? []) },
    scheduledMaintenance: { findMany: jest.fn().mockResolvedValue(over.schedules ?? []) },
    aiReading: { findUnique: jest.fn().mockResolvedValue(over.plan ?? null) },
  };
  const days = [] as DayCalc[];
  for (let d = 1; d <= 24; d += 1) days.push(day(`2026-12-${String(d).padStart(2, '0')}`, 2, d === 24 ? 600 / 1440 : 1));
  const availability = {
    projectionInputs: jest.fn().mockResolvedValue({
      realized: days,
      recent: [],
      fleet: [
        { vehicleId: A, tech: 'DIESEL' },
        { vehicleId: B, tech: 'DIESEL' },
      ],
      operationThrough: '2026-12-20',
      today: dayNumber('2026-12-24'),
    }),
  };
  const metrics = { mkbfUntilData: jest.fn().mockResolvedValue({ kmTraveled: 200_000, unscheduledReturns: 50, mkbf: 4000, periodStart: '', periodEnd: '', through: { day: '2026-12-20', by: 'fichas' } }) };
  const advice = {
    riskOf: jest.fn().mockResolvedValue({
      cars: new Map([
        [A, { b90: 6, km90: 9000, km14: 1400, inTop: true }],
        [B, { b90: 1, km90: 9000, km14: 1400, inTop: false }],
      ]),
      fleetRate: 1 / 3000,
      backtest: { weeks: 26, hitPer20: 13.4, basePer20: 8.7, capturePct: 30, from: '2026-06-01', to: '2026-12-14' },
      dataThrough: '2026-12-20',
    }),
  };
  // Só leitura de verdade: qualquer método fora de find/count/aggregate/groupBy (ou $transaction,
  // $executeRaw…) falha o teste na hora em que o serviço o acessa.
  const writes: string[] = [];
  const READ = /^(find|count|aggregate|groupBy)/;
  const guarded = new Proxy(prisma as Record<string, unknown>, {
    get(target, model: string) {
      if (model.startsWith('$')) {
        writes.push(model);
        throw new Error(`acesso proibido: prisma.${model}`);
      }
      const delegate = target[model] as Record<string, unknown> | undefined;
      if (!delegate) throw new Error(`modelo sem mock: prisma.${model}`);
      return new Proxy(delegate, {
        get(d, method: string) {
          if (!READ.test(method)) {
            writes.push(`${model}.${method}`);
            throw new Error(`escrita proibida: prisma.${model}.${method}`);
          }
          return d[method];
        },
      });
    },
  });
  const svc = new WhatIfService(guarded as never, availability as never, metrics as never, advice as never);
  return { svc, prisma, writes };
}

const run = (svc: WhatIfService, req: WhatIfRequest) => svc.simulate(req, NOW);

describe('WhatIfService', () => {
  it('segura dois carros para preventiva: a resposta traz disponibilidade, horas, MKBF em faixa e a cobertura', async () => {
    const { svc, prisma, writes } = build();
    const r = await run(svc, { actions: [{ kind: 'HOLD', vehicleIds: [A, B], stop: 'PREVENTIVE', start: '2026-12-26T08:00:00-03:00', durationHours: 7 }] });
    expect(writes).toEqual([]);
    expect(prisma.workOrder.findMany).toHaveBeenCalled();
    expect(r.month).toBe('2026-12');
    expect(r.coverage).toBe('Dados atualizados até 20/12.');
    expect(r.availability.month).not.toBeNull();
    expect(r.availability.hours.delta).toBeLessThan(0);
    expect(r.mkbf!.afterHigh).toBeGreaterThanOrEqual(r.mkbf!.afterLow);
    expect(r.cars.map((c) => c.label)).toEqual(['81759', '81760']);
    expect(r.cars[0]!.inRiskTop).toBe(true);
    expect(r.cars[0]!.model).toBe('Modelo X · diesel');
  });

  it('recusa carro fora da frota em operação', async () => {
    const { svc } = build();
    await expect(run(svc, { actions: [{ kind: 'HOLD', vehicleIds: [OUT], stop: 'UNPLANNED', durationHours: 7 }] })).rejects.toThrow(/80015 não está na frota em operação/);
  });

  it('recusa início no passado', async () => {
    const { svc } = build();
    await expect(run(svc, { actions: [{ kind: 'HOLD', vehicleIds: [A], stop: 'UNPLANNED', start: '2026-12-23T08:00:00-03:00', durationHours: 7 }] })).rejects.toThrow(BadRequestException);
  });

  it('recusa mês passado', async () => {
    const { svc } = build();
    await expect(run(svc, { month: '2026-11', actions: [{ kind: 'HOLD', vehicleIds: [A], stop: 'UNPLANNED', durationHours: 7 }] })).rejects.toThrow(/não mexe no passado/);
  });

  it('liberar sem OS aberta: recusa com motivo', async () => {
    const { svc } = build();
    await expect(run(svc, { actions: [{ kind: 'RELEASE', vehicleId: A, at: '2026-12-24T15:00:00-03:00' }] })).rejects.toThrow(/sem OS aberta para liberar/);
  });

  it('liberar sem previsão na OS nem no Plano de hoje: pede a previsão', async () => {
    const { svc } = build({ workOrders: [{ id: 'w1', code: 'OS-1', vehicleId: A, type: 'CORRECTIVE', status: 'IN_PROGRESS', signalledAt: null, eventId: 'e1', originWorkOrderId: null, estimatedCompletionAt: null, linked: [] }] });
    await expect(run(svc, { actions: [{ kind: 'RELEASE', vehicleId: A, at: '2026-12-24T15:00:00-03:00' }] })).rejects.toThrow(/informe a previsão atual/);
  });

  it('liberar com a previsão pela faixa do Plano de hoje, e o sistema diz de onde veio', async () => {
    const { svc } = build({
      workOrders: [{ id: 'w1', code: 'OS-1', vehicleId: A, type: 'CORRECTIVE', status: 'IN_PROGRESS', signalledAt: null, eventId: 'e1', originWorkOrderId: null, estimatedCompletionAt: null, linked: [] }],
      plan: { insights: { items: [{ workOrderId: 'w1', slot: 'EVENING' }] } },
    });
    const r = await run(svc, { actions: [{ kind: 'RELEASE', vehicleId: A, at: '2026-12-24T15:00:00-03:00' }] });
    expect(r.availability.hours.delta).toBeGreaterThan(0);
    expect(r.notes.join(' ')).toMatch(/81759: previsão pela faixa do Plano de hoje \(até as 22h\)/);
  });

  it('OS avulsa: liberar não muda a disponibilidade', async () => {
    const { svc } = build({ workOrders: [{ id: 'w2', code: 'OS-2', vehicleId: A, type: 'CORRECTIVE', status: 'OPEN', signalledAt: new Date(), eventId: null, originWorkOrderId: null, estimatedCompletionAt: null, linked: [] }] });
    const r = await run(svc, { actions: [{ kind: 'RELEASE', vehicleId: A, at: '2026-12-24T15:00:00-03:00' }] });
    expect(r.availability.hours.delta).toBe(0);
    expect(r.notes.join(' ')).toMatch(/é avulsa; o carro já conta como em operação/);
  });

  it('antecipar sem preventiva programada: recusa; com programação, usa a próxima', async () => {
    const { svc } = build();
    await expect(run(svc, { actions: [{ kind: 'MOVE_PREVENTIVE', vehicleId: A, toDate: '2026-12-26' }] })).rejects.toThrow(/sem preventiva programada/);
    const withSchedule = build({ schedules: [{ id: 's1', vehicleId: A, plannedDate: new Date('2026-12-31T00:00:00Z'), projectedDate: new Date('2026-12-31T00:00:00Z') }] });
    const r = await run(withSchedule.svc, { actions: [{ kind: 'MOVE_PREVENTIVE', vehicleId: A, toDate: '2026-12-26' }] });
    expect(r.cars[0]!.action).toBe('Antecipar a preventiva de 31/12 para 26/12');
    expect(r.mkbf!.avoidedHigh).toBeGreaterThan(0);
  });

  it('parada às 22h de 30/12 conta em 30/12 (fuso de São Paulo), antes do "só data" de 31/12', async () => {
    const { svc } = build({
      schedules: [
        { id: 's2', vehicleId: A, plannedDate: new Date('2026-12-31T00:00:00Z'), projectedDate: new Date('2026-12-31T00:00:00Z') },
        { id: 's1', vehicleId: A, plannedDate: new Date('2026-12-30T22:00:00-03:00'), projectedDate: new Date('2026-12-31T00:00:00Z') },
      ],
    });
    const r = await run(svc, { actions: [{ kind: 'MOVE_PREVENTIVE', vehicleId: A, toDate: '2026-12-26' }] });
    expect(r.cars[0]!.action).toBe('Antecipar a preventiva de 30/12 para 26/12');
  });
});
