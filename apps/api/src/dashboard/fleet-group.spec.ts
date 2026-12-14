import 'reflect-metadata';
import { VehicleTechnology } from '@prisma/client';
import { foundDefectsQuerySchema, makeModelKey, topFailuresQuerySchema, widgetQuerySchema } from '@app/shared';
import { byEventVehicle, byTaskVehicle, byVehicle, isGroupScope, scopeMatcher, vehicleIdFilter } from '../common/vehicle-scope';
import { fuelledCars, groupTotals, totalsOf, type CarDay } from '../consumption/consumption.calc';
import { calcDay } from '../metrics/availability.service';
import { buildAvailabilityModel, dayNumber } from '../metrics/availability-model';
import { FLEET_UNIVERSE, fleetFacets, fleetGroupOf, fleetGroupWhere, resolveFleetGroup } from './fleet-group';
import { WidgetsService } from './widgets.service';

const CAR = '11111111-1111-4111-8111-111111111111';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const BASE = { kind: 'mkbf', from: '2026-11-01', to: '2026-11-30' };

describe('escopo de carros: o where do Prisma', () => {
  it('frota inteira não filtra nada', () => {
    expect(vehicleIdFilter(undefined)).toBeUndefined();
    expect(byVehicle(undefined)).toEqual({});
    expect(byEventVehicle(undefined)).toEqual({});
    expect(byTaskVehicle(undefined)).toEqual({});
    expect(isGroupScope(undefined)).toBe(false);
  });

  it('um carro filtra pelo id dele, direto e pelas relações', () => {
    expect(byVehicle(CAR)).toEqual({ vehicleId: CAR });
    expect(byEventVehicle(CAR)).toEqual({ event: { vehicleId: CAR } });
    expect(byTaskVehicle(CAR)).toEqual({ task: { workOrder: { vehicleId: CAR } } });
    expect(isGroupScope(CAR)).toBe(false);
  });

  it('um grupo filtra pela lista, direto e pelas relações', () => {
    expect(byVehicle([A, B])).toEqual({ vehicleId: { in: [A, B] } });
    expect(byEventVehicle([A, B])).toEqual({ event: { vehicleId: { in: [A, B] } } });
    expect(byTaskVehicle([A, B])).toEqual({ task: { workOrder: { vehicleId: { in: [A, B] } } } });
    expect(isGroupScope([A, B])).toBe(true);
  });

  it('grupo vazio não vira frota inteira: a lista vazia não acha ninguém', () => {
    expect(byVehicle([])).toEqual({ vehicleId: { in: [] } });
    expect(isGroupScope([])).toBe(true);
    expect(scopeMatcher([])(A)).toBe(false);
  });

  it('pertença na conta em memória', () => {
    expect(scopeMatcher(undefined)(A)).toBe(true);
    expect(scopeMatcher(A)(A)).toBe(true);
    expect(scopeMatcher(A)(B)).toBe(false);
    expect(scopeMatcher([A, B])(B)).toBe(true);
    expect(scopeMatcher([A, B])(C)).toBe(false);
  });
});

describe('filtro de grupo: os parâmetros da URL', () => {
  it('lista separada por vírgula vira lista, sem espaço, repetido nem vazio', () => {
    const q = widgetQuerySchema.parse({ ...BASE, lots: ' E8, AR9 ,,E8', technologies: 'EBUS' });
    expect(q.lots).toEqual(['E8', 'AR9']);
    expect(q.technologies).toEqual(['EBUS']);
    expect(q.makeModels).toBeUndefined();
    expect(q.classes).toBeUndefined();
  });

  it('parâmetro vazio é o mesmo que não mandar', () => {
    const q = widgetQuerySchema.parse({ ...BASE, lots: '', classes: ' , ', makeModels: ' | ' });
    expect(q.lots).toBeUndefined();
    expect(q.classes).toBeUndefined();
    expect(q.makeModels).toBeUndefined();
    expect(fleetGroupOf(q)).toBeNull();
  });

  it('sem filtro nenhum, o pedido de antes segue igual', () => {
    expect(widgetQuerySchema.parse(BASE)).toEqual(BASE);
    expect(widgetQuerySchema.parse({ ...BASE, vehicleId: CAR })).toEqual({ ...BASE, vehicleId: CAR });
  });

  it('recusa tecnologia que não existe, valor comprido demais e valores demais', () => {
    expect(() => widgetQuerySchema.parse({ ...BASE, technologies: 'GNV' })).toThrow();
    expect(() => widgetQuerySchema.parse({ ...BASE, classes: 'x'.repeat(61) })).toThrow();
    expect(() => widgetQuerySchema.parse({ ...BASE, makeModels: `Scania::${'x'.repeat(61)}` })).toThrow();
    expect(() => widgetQuerySchema.parse({ ...BASE, lots: Array.from({ length: 41 }, (_, i) => `L${i}`).join(',') })).toThrow();
  });

  it('fabricante e modelo vêm em pares separados por barra; o modelo pode ter vírgula e espaço', () => {
    const q = widgetQuerySchema.parse({ ...BASE, makeModels: 'Mercedes-Benz::O500 U-AC| Scania::e-Bus |Scania::e-Bus|::e-Bus|Volvo::' });
    expect(q.makeModels).toEqual([
      { manufacturer: 'Mercedes-Benz', model: 'O500 U-AC' },
      { manufacturer: 'Scania', model: 'e-Bus' },
      { manufacturer: '', model: 'e-Bus' },
      { manufacturer: 'Volvo', model: '' },
    ]);
    expect(widgetQuerySchema.parse({ ...BASE, makeModels: 'VW::18.280 OT, LE' }).makeModels).toEqual([{ manufacturer: 'VW', model: '18.280 OT, LE' }]);
  });

  it('par sem o separador é recusado: modelo solto não diz de qual fabricante é', () => {
    expect(() => widgetQuerySchema.parse({ ...BASE, makeModels: 'e-Bus' })).toThrow();
    expect(() => widgetQuerySchema.parse({ ...BASE, makeModels: 'Scania::e-Bus|e-Bus' })).toThrow();
  });

  it('a chave do par que a tela manda é a que a API lê de volta', () => {
    const key = [makeModelKey('Scania', 'e-Bus'), makeModelKey(null, 'e-Bus'), makeModelKey('Volvo', null)].join('|');
    expect(key).toBe('Scania::e-Bus|::e-Bus|Volvo::');
    expect(widgetQuerySchema.parse({ ...BASE, makeModels: key }).makeModels).toHaveLength(3);
  });

  it('as rotas das maiores falhas e dos defeitos constatados aceitam os mesmos parâmetros', () => {
    const q = topFailuresQuerySchema.parse({ from: '2026-11-01', to: '2026-11-30', lots: 'E8', classes: 'PADRON_13M,BASICO_12M', makeModels: 'Scania::e-Bus' });
    expect(q.by).toBe('cco');
    expect(q.lots).toEqual(['E8']);
    expect(q.classes).toEqual(['PADRON_13M', 'BASICO_12M']);
    expect(q.makeModels).toEqual([{ manufacturer: 'Scania', model: 'e-Bus' }]);
    const d = foundDefectsQuerySchema.parse({ from: '2026-11-01', to: '2026-11-30', lot: '81', technologies: 'EBUS', makeModels: 'Scania::e-Bus' });
    expect(d).toMatchObject({ lot: '81', scope: 'all', technologies: ['EBUS'], makeModels: [{ manufacturer: 'Scania', model: 'e-Bus' }] });
  });
});

/** Prisma de mentira: a frota em memória, filtrada como o banco filtraria. */
function fakePrisma() {
  const fleet = [
    { id: A, code: '001', application: 'FROTA', lot: 'E8', technology: 'DIESEL', vehicleClass: 'PADRON_13M', manufacturer: 'Mercedes-Benz', model: 'O500U' },
    { id: B, code: '002', application: 'FROTA', lot: 'AR9', technology: 'EBUS', vehicleClass: 'EPADRON_13M', manufacturer: 'BYD', model: 'D9W' },
    { id: C, code: '003', application: 'FROTA', lot: null, technology: 'DIESEL', vehicleClass: null, manufacturer: null, model: 'D9W' },
    { id: CAR, code: '900', application: 'GUINCHO', lot: 'E8', technology: 'DIESEL', vehicleClass: null, manufacturer: 'Mercedes-Benz', model: 'Atego' },
  ];
  type Where = Record<string, unknown>;
  const matches = (row: Record<string, unknown>, where: Where): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'OR') return (cond as Where[]).some((alt) => matches(row, alt));
      if (cond !== null && typeof cond === 'object') return (cond as { in: string[] }).in.includes(row[key] as string);
      return row[key] === cond;
    });
  const vehicle = {
    findMany: jest.fn(async ({ where, select }: { where: Where; select: Record<string, true> }) =>
      fleet.filter((v) => matches(v, where)).map((v) => Object.fromEntries(Object.keys(select).map((k) => [k, (v as Record<string, unknown>)[k]]))),
    ),
    count: jest.fn(async ({ where }: { where: Where }) => fleet.filter((v) => matches(v, where)).length),
  };
  return { vehicle };
}

describe('resolução do grupo', () => {
  it('sem filtro não há grupo e o banco nem é consultado', async () => {
    const prisma = fakePrisma();
    expect(await resolveFleetGroup(prisma as never, {})).toBeNull();
    expect(prisma.vehicle.findMany).not.toHaveBeenCalled();
  });

  it('OU dentro da dimensão, E entre as dimensões, sempre dentro da frota', () => {
    expect(fleetGroupWhere({ lots: ['E8', 'AR9'], technologies: ['DIESEL'] })).toEqual({
      ...FLEET_UNIVERSE,
      lot: { in: ['E8', 'AR9'] },
      technology: { in: ['DIESEL'] },
    });
    expect(fleetGroupWhere({ classes: ['PADRON_13M'], makeModels: [{ manufacturer: 'BYD', model: 'D9W' }, { manufacturer: '', model: 'D9W' }] })).toEqual({
      application: 'FROTA',
      vehicleClass: { in: ['PADRON_13M'] },
      OR: [{ manufacturer: 'BYD', model: 'D9W' }, { manufacturer: null, model: 'D9W' }],
    });
  });

  it('o par separa o mesmo modelo de fabricantes diferentes; texto vazio é o campo sem valor', async () => {
    const byd = await resolveFleetGroup(fakePrisma() as never, { makeModels: [{ manufacturer: 'BYD', model: 'D9W' }] });
    expect(byd?.ids).toEqual([B]);
    const none = await resolveFleetGroup(fakePrisma() as never, { makeModels: [{ manufacturer: '', model: 'D9W' }] });
    expect(none?.ids).toEqual([C]);
    const both = await resolveFleetGroup(fakePrisma() as never, { makeModels: [{ manufacturer: 'BYD', model: 'D9W' }, { manufacturer: '', model: 'D9W' }] });
    expect(both?.scope).toEqual({ vehicles: 2, fleet: 3 });
  });

  it('as facetas são o universo do filtro: a contagem da tela bate com a do grupo', async () => {
    const prisma = fakePrisma();
    const facets = await fleetFacets(prisma as never);
    expect(facets.map((v) => v.code)).toEqual(['001', '002', '003']);
    expect(Object.keys(facets[0] ?? {}).sort()).toEqual(['code', 'id', 'lot', 'manufacturer', 'model', 'technology', 'vehicleClass']);
    const group = await resolveFleetGroup(prisma as never, { lots: ['E8'] });
    expect(group?.scope).toEqual({ vehicles: facets.filter((v) => v.lot === 'E8').length, fleet: facets.length });
  });

  it('o guincho do lote E8 fica fora: o grupo é da frota, e o total também', async () => {
    const group = await resolveFleetGroup(fakePrisma() as never, { lots: ['E8'] });
    expect(group).toEqual({ ids: [A], scope: { vehicles: 1, fleet: 3 } });
  });

  it('os dois lotes juntos não pegam o carro sem lote', async () => {
    const group = await resolveFleetGroup(fakePrisma() as never, { lots: ['E8', 'AR9'] });
    expect(group?.ids).toEqual([A, B]);
    expect(group?.scope).toEqual({ vehicles: 2, fleet: 3 });
  });

  it('dimensões que não se encontram dão grupo vazio, não a frota', async () => {
    const group = await resolveFleetGroup(fakePrisma() as never, { lots: ['E8'], technologies: ['EBUS'] });
    expect(group).toEqual({ ids: [], scope: { vehicles: 0, fleet: 3 } });
  });
});

describe('cartão com filtro de grupo', () => {
  const service = (prisma: unknown, metrics: unknown = {}) =>
    new WidgetsService(prisma as never, metrics as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);

  it('viagens perdidas e cumpridas não aceitam grupo: sem número, com o aviso', async () => {
    for (const kind of ['lostTrips', 'tripsDone'] as const) {
      const w = await service(fakePrisma()).build(widgetQuerySchema.parse({ ...BASE, kind, lots: 'E8' }));
      expect(w).toMatchObject({ value: null, previous: null, series: null, detail: null, scopeUnsupported: true, scope: { vehicles: 1, fleet: 3 } });
    }
  });

  it('grupo sem carro: valor e série nulos, sem erro e sem aviso de não suportado', async () => {
    const metrics = { mkbf: jest.fn() };
    const w = await service(fakePrisma(), metrics).build(widgetQuerySchema.parse({ ...BASE, lots: 'E8', technologies: 'EBUS' }));
    expect(w).toMatchObject({ value: null, previous: null, series: null, scope: { vehicles: 0, fleet: 3 } });
    expect(w.scopeUnsupported).toBeUndefined();
    expect(metrics.mkbf).not.toHaveBeenCalled();
  });
});

describe('disponibilidade de um grupo', () => {
  const DAY = dayNumber('2026-11-10');
  // Três carros rodando todo dia; o carro A para de rodar com ficha aberta (retido), B e C seguem.
  const OTHERS = Array.from({ length: 18 }, (_, i) => `car-${i}`);
  const REST = [B, C, ...OTHERS];
  const runs = [];
  for (let d = DAY - 20; d <= DAY; d += 1) {
    for (const v of [A, ...REST]) if (!(v === A && d >= DAY - 1)) runs.push({ vehicleId: v, day: d, km: 200 });
  }
  const model = buildAvailabilityModel(runs, [{ vehicleId: A, day: DAY - 1, minute: 300, kind: 'A' }]);
  const now = Date.now();
  const members = (ids: string[]) => ({ ids, has: scopeMatcher(ids) });
  const down = (calc: ReturnType<typeof calcDay>) => [...(calc?.cars.values() ?? [])].reduce((sum, car) => sum + car.intervals.reduce((s, [a, b]) => s + (b - a), 0), 0);

  it('os grupos somados fecham com a frota: carros, janela e horas paradas', () => {
    const fleet = calcDay(DAY, model, new Set(), [], now);
    const first = calcDay(DAY, model, new Set(), [], now, members([A]));
    const rest = calcDay(DAY, model, new Set(), [], now, members(REST));
    expect(fleet?.fleet).toBe(21);
    expect(down(fleet)).toBeGreaterThan(0);
    expect((first?.fleet ?? 0) + (rest?.fleet ?? 0)).toBe(fleet?.fleet);
    expect(down(first) + down(rest)).toBe(down(fleet));
    expect(first?.elapsed).toBe(fleet?.elapsed);
    expect(down(rest)).toBe(0);
  });

  it('o grupo só enxerga os carros dele', () => {
    const rest = calcDay(DAY, model, new Set(), [], now, members(REST));
    expect(rest?.fleet).toBe(20);
    expect([...(rest?.cars.keys() ?? [])]).toEqual([]);
  });

  it('um carro só segue como era: frota de 1', () => {
    expect(calcDay(DAY, model, new Set(), [], now, members([A]))?.fleet).toBe(1);
  });

  it('grupo sem carro na frota do dia não tem dado', () => {
    expect(calcDay(DAY, model, new Set(), [], now, members([CAR]))).toBeNull();
    expect(calcDay(DAY, model, new Set(), [], now, members([]))).toBeNull();
  });
});

describe('consumo de um grupo', () => {
  const day = (vehicleId: string, date: string, km: number, amount: number | null): CarDay => ({ vehicleId, date, km, amount, tech: null });
  const days = [
    day(A, '2026-11-01', 210.4, 70.11),
    day(A, '2026-11-02', 190.3, null),
    day(B, '2026-11-01', 180.2, 61.07),
    day(B, '2026-11-02', 220.9, 73.33),
    // Rodou e não tem registro de consumo no período: fora da conta, como na frota.
    day(C, '2026-11-01', 300, null),
  ];
  const cars = fuelledCars(days);

  it('todos os carros juntos dão o total da frota', () => {
    const fleet = totalsOf(VehicleTechnology.DIESEL, days);
    expect(groupTotals(VehicleTechnology.DIESEL, cars, [A, B, C])).toEqual({ km: fleet.km, amount: fleet.amount, ratio: fleet.ratio, vehicles: fleet.vehicles });
  });

  it('a razão do grupo é soma de km ÷ soma de litros dos carros dele', () => {
    const g = groupTotals(VehicleTechnology.DIESEL, cars, [A]);
    expect(g).toEqual({ km: 401, amount: 70.11, ratio: Math.round((400.7 / 70.11) * 1000) / 1000, vehicles: 1 });
  });

  it('carro sem registro de consumo não entra, nem repetido conta duas vezes', () => {
    expect(groupTotals(VehicleTechnology.DIESEL, cars, [C])).toEqual({ km: 0, amount: 0, ratio: null, vehicles: 0 });
    expect(groupTotals(VehicleTechnology.DIESEL, cars, [A, A]).vehicles).toBe(1);
  });

  it('elétrico: kWh ÷ km', () => {
    expect(groupTotals(VehicleTechnology.EBUS, cars, [B]).ratio).toBe(Math.round(((61.07 + 73.33) / (180.2 + 220.9)) * 1000) / 1000);
  });
});
