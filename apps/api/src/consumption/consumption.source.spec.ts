import { CONSUMPTION_SYNTHETIC_SOURCE, FUEL_APP_SOURCE, consumptionOrigin } from '@app/shared';
import { VehicleTechnology } from '@prisma/client';
import { mergeCarDays, periodSource, periodSources, type CarDay } from './consumption.calc';
import { ConsumptionService } from './consumption.service';

const day = (vehicleId: string, date: string, source: string | null, amount: number | null = 100): CarDay => ({ vehicleId, date, km: 200, amount, tech: null, source });

describe('origem do consumo do período', () => {
  it('é a que tem mais carro-dias com consumo no período, e a lista traz todas', () => {
    const days = [
      ...Array.from({ length: 5 }, (_, i) => day(`a${i}`, '2026-12-19', 'Aplicativo')),
      ...Array.from({ length: 179 }, (_, i) => day(`s${i}`, '2026-12-19', 'consumo-dezembro.xlsx')),
    ];
    expect(periodSource(days)).toBe('consumo-dezembro.xlsx');
    expect(periodSources(days)).toEqual([
      { source: 'consumo-dezembro.xlsx', carDays: 179, days: 1, lastDate: '2026-12-19' },
      { source: 'Aplicativo', carDays: 5, days: 1, lastDate: '2026-12-19' },
    ]);
  });

  it('carro-dia sem consumo não conta; empate fica com a origem do dia mais recente; sem registro, nula', () => {
    expect(periodSource([day('a', '2026-12-18', 'Aplicativo', null), day('b', '2026-12-18', 'x.xlsx')])).toBe('x.xlsx');
    expect(periodSource([day('a', '2026-12-18', 'x.xlsx'), day('b', '2026-12-19', 'Aplicativo')])).toBe('Aplicativo');
    expect(periodSource([])).toBeNull();
    expect(periodSource([day('a', '2026-12-18', null)])).toBeNull();
  });

  it('mergeCarDays guarda a origem do registro de consumo no carro-dia', () => {
    const merged = mergeCarDays([{ vehicleId: 'a', date: '2026-12-19', km: 210 }], [{ vehicleId: 'a', date: '2026-12-19', amount: 90, tech: 'Padron AC', source: 'Aplicativo' }, { vehicleId: 'b', date: '2026-12-19', amount: 80, tech: null, source: 'x.xlsx' }]);
    expect(merged.get('a|2026-12-19')).toMatchObject({ km: 210, amount: 90, source: 'Aplicativo' });
    expect(merged.get('b|2026-12-19')).toMatchObject({ km: 0, amount: 80, source: 'x.xlsx' });
  });
});

describe('texto da tela: aplicativo, registros diários ou os dois, sem nome de arquivo', () => {
  const share = (source: string | null, carDays: number, lastDate = '2026-12-19') => ({ source, carDays, days: 1, lastDate });

  it('período misto (19/12: 5 pelo aplicativo, 179 pelo registro diário) mostra os dois, com os carro-dias', () => {
    expect(consumptionOrigin({ source: 'consumo-dezembro.xlsx', sources: [share('consumo-dezembro.xlsx', 179), share(FUEL_APP_SOURCE, 5)] }, FUEL_APP_SOURCE)).toEqual({ kind: 'mixed', app: 5, records: 179 });
  });

  it('cargas com nomes diferentes somam num lado só: o aplicativo não vira maioria por causa do nome do arquivo', () => {
    const fleet = { source: FUEL_APP_SOURCE, sources: [share(FUEL_APP_SOURCE, 60), share('carga-1.xlsx', 50, '2026-12-17'), share('carga-2.xlsx', 40, '2026-12-21')] };
    expect(consumptionOrigin(fleet, FUEL_APP_SOURCE)).toEqual({ kind: 'mixed', app: 60, records: 90 });
  });

  it('uma origem só, base de desenvolvimento, sem registro e resposta antiga (sem a lista)', () => {
    expect(consumptionOrigin({ source: FUEL_APP_SOURCE, sources: [share(FUEL_APP_SOURCE, 7)] }, FUEL_APP_SOURCE).kind).toBe('app');
    expect(consumptionOrigin({ source: 'Integração', sources: [share('Integração', 7)] }, FUEL_APP_SOURCE).kind).toBe('records');
    expect(consumptionOrigin({ source: CONSUMPTION_SYNTHETIC_SOURCE, sources: [share(CONSUMPTION_SYNTHETIC_SOURCE, 7)] }, FUEL_APP_SOURCE).kind).toBe('synthetic');
    expect(consumptionOrigin({ source: null, sources: [] }, FUEL_APP_SOURCE).kind).toBe('none');
    expect(consumptionOrigin({ source: null, sources: [share(null, 3)] }, FUEL_APP_SOURCE).kind).toBe('none');
    expect(consumptionOrigin({ source: 'Integração' }, FUEL_APP_SOURCE).kind).toBe('records');
    expect(consumptionOrigin({ source: FUEL_APP_SOURCE }, FUEL_APP_SOURCE).kind).toBe('app');
  });
});

describe('ConsumptionService.fleet: a origem sai dos registros do período pedido', () => {
  const utc = (iso: string) => new Date(`${iso}T00:00:00Z`);
  const local = (iso: string) => new Date(`${iso}T12:00:00`);
  // Novembro veio todo de um arquivo; em dezembro o aplicativo registrou a maior parte.
  const readings = [
    { vehicleId: 'v1', date: utc('2026-11-10'), amount: 100, tech: 'Padron AC', source: 'consumo-novembro.xlsx', energy: 'DIESEL' },
    { vehicleId: 'v2', date: utc('2026-11-10'), amount: 100, tech: 'Padron AC', source: 'consumo-novembro.xlsx', energy: 'DIESEL' },
    { vehicleId: 'v1', date: utc('2026-12-05'), amount: 100, tech: 'Padron AC', source: 'Aplicativo', energy: 'DIESEL' },
    { vehicleId: 'v2', date: utc('2026-12-05'), amount: 100, tech: 'Padron AC', source: 'Aplicativo', energy: 'DIESEL' },
    { vehicleId: 'v1', date: utc('2026-12-06'), amount: 100, tech: 'Padron AC', source: 'consumo-dezembro.xlsx', energy: 'DIESEL' },
  ];
  const odometer = ['2026-11-10', '2026-12-05', '2026-12-06'].flatMap((d) => ['v1', 'v2'].map((vehicleId) => ({ vehicleId, readAt: local(d), deltaKm: 200 })));
  const findFirst = jest.fn(async (args: { orderBy?: { createdAt?: string; date?: string } }) => (args.orderBy?.date ? { date: utc('2026-11-10') } : { source: 'ULTIMO-DO-BANCO.xlsx' }));
  const prisma = {
    vehicle: { findMany: async () => ['v1', 'v2'].map((id) => ({ id, code: id, plate: id, model: 'O500U', manufacturer: 'MB', vehicleClass: 'PADRON_13M' })) },
    consumptionReading: {
      findMany: async (args: { where: { date: { gte: Date; lte: Date } } }) => readings.filter((r) => r.date >= args.where.date.gte && r.date <= args.where.date.lte),
      findFirst,
      groupBy: async () => [],
    },
    odometerReading: {
      findMany: async (args: { where: { readAt: { gte: Date; lt: Date } } }) => odometer.filter((r) => r.readAt >= args.where.readAt.gte && r.readAt < args.where.readAt.lt),
      groupBy: async () => [],
    },
  };
  const service = () => new ConsumptionService(prisma as never);

  it('dezembro mostra a origem de dezembro, com as outras na lista; novembro, a de novembro', async () => {
    const dec = await service().fleet({ energy: VehicleTechnology.DIESEL, from: '2026-12-01', to: '2026-12-10', months: 1 });
    expect(dec.source).toBe('Aplicativo');
    expect(dec.sources).toEqual([
      { source: 'Aplicativo', carDays: 2, days: 1, lastDate: '2026-12-05' },
      { source: 'consumo-dezembro.xlsx', carDays: 1, days: 1, lastDate: '2026-12-06' },
    ]);
    const nov = await service().fleet({ energy: VehicleTechnology.DIESEL, from: '2026-11-01', to: '2026-11-30', months: 1 });
    expect(nov.source).toBe('consumo-novembro.xlsx');
    expect(nov.sources).toHaveLength(1);
  });

  it('período sem registro de consumo fica sem origem, e nunca lê a última do banco inteiro', async () => {
    const oct = await service().fleet({ energy: VehicleTechnology.DIESEL, from: '2026-10-01', to: '2026-10-31', months: 1 });
    expect(oct.source).toBeNull();
    expect(oct.sources).toEqual([]);
    expect(findFirst.mock.calls.some(([a]) => a.orderBy?.createdAt)).toBe(false);
  });
});
