import 'reflect-metadata';
import { eventQuerySchema, maintenanceHistoryQuerySchema, vehicleQuerySchema, workOrderQuerySchema } from '@app/shared';
import { EventsService } from '../events/events.service';
import { VehiclesService } from '../vehicles/vehicles.service';
import { MaintenanceHistoryService } from '../work-orders/maintenance-history.service';
import { WorkOrdersService } from '../work-orders/work-orders.service';
import { carSearchWhere, ccoPrefixSearch, pickVehicle } from './car-ref';
import * as iaCarRef from '../ia/tools/car-ref';

/**
 * Busca por carro nas listas (OS, histórico de OS, Eventos, Veículos): o prefixo do CCO que a
 * tela mostra ("81759") acha o carro, inteiro (por igualdade) ou ainda pela metade ("817", "8175").
 */

const typed = (text: string) => ({ ccoPrefix: { contains: text, mode: 'insensitive' } });

const E8 = { ccoPrefix: '81759' };
const E8_DERIVED = { ccoPrefix: null, code: '759', lot: 'E8' };
const AR9 = { ccoPrefix: '80013' };
const AR9_DERIVED = { ccoPrefix: null, code: '013', OR: [{ lot: null }, { lot: { not: 'E8' } }] };

describe('ccoPrefixSearch', () => {
  it('81759 é o 759 do lote E8; 80013 é o 013 fora do E8', () => {
    expect(ccoPrefixSearch('81759')).toEqual({ prefix: '81759', code: '759', e8: true });
    expect(ccoPrefixSearch('80013')).toEqual({ prefix: '80013', code: '013', e8: false });
  });

  it('aceita o prefixo com espaço, ponto ou a palavra "carro"', () => {
    expect(ccoPrefixSearch(' 8 1759 ')?.prefix).toBe('81759');
    expect(ccoPrefixSearch('81.759')?.prefix).toBe('81759');
    expect(ccoPrefixSearch('carro 80013')?.prefix).toBe('80013');
  });

  it.each(['759', '75', '8175', '817590', '82759', 'FLP7356', 'OS-2026-000041', 'E8 759', 'freio'])('"%s" não é prefixo inteiro: procura o texto dentro do prefixo gravado, sem igualdade', (text) => {
    expect(ccoPrefixSearch(text)).toBeNull();
    expect(carSearchWhere(text)).toEqual([typed(text)]);
  });

  it.each(['', '   '])('texto vazio ("%s") não soma condição nenhuma', (text) => {
    expect(ccoPrefixSearch(text)).toBeNull();
    expect(carSearchWhere(text)).toEqual([]);
  });

  it('prefixo ainda pela metade acha o carro que a tela mostra (a lista não volta vazia enquanto se digita)', () => {
    const shown = ['81759', '81750', '80759', '81175', '80013'];
    const found = (text: string) => shown.filter((prefix) => prefix.includes((carSearchWhere(text)[0] as ReturnType<typeof typed>).ccoPrefix.contains));
    expect(found('817')).toEqual(['81759', '81750']);
    expect(found('8175')).toEqual(['81759', '81750']);
    expect(found('81759')).toEqual(['81759']);
    // O espaço em volta não entra na busca.
    expect(carSearchWhere(' 8175 ')).toEqual([typed('8175')]);
  });

  it('vazio ou ausente não quebra', () => {
    expect(carSearchWhere(undefined)).toEqual([]);
    expect(carSearchWhere(null)).toEqual([]);
  });
});

describe('carSearchWhere', () => {
  it('casa por igualdade: o prefixo gravado, ou o número e o lote do carro sem prefixo gravado', () => {
    expect(carSearchWhere('81759')).toEqual([typed('81759'), E8, E8_DERIVED]);
    expect(carSearchWhere('80013')).toEqual([typed('80013'), AR9, AR9_DERIVED]);
    // Escrito com espaço ou ponto, a igualdade usa o prefixo limpo.
    expect(carSearchWhere('8 1759')).toEqual([typed('8 1759'), E8, E8_DERIVED]);
  });

  it('escolhe os mesmos carros de pickVehicle (a regra da ia.Transppass)', () => {
    const rows = [
      { id: 'a', code: '759', ccoPrefix: '81759', plate: 'AAA1A11', lot: 'E8' },
      { id: 'b', code: '759X', ccoPrefix: '80759', plate: 'BBB1B11', lot: 'AR9' },
      { id: 'c', code: '013', ccoPrefix: null, plate: 'CCC1C11', lot: 'AR9' },
      { id: 'd', code: '7590', ccoPrefix: null, plate: 'DDD1D11', lot: 'E8' },
      { id: 'e', code: '175', ccoPrefix: '81175', plate: 'EEE1E11', lot: 'E8' },
    ];
    // O filtro do Prisma aplicado à mão sobre as linhas.
    const matches = (text: string) => {
      const p = ccoPrefixSearch(text)!;
      return rows.filter((v) => v.ccoPrefix === p.prefix || (v.ccoPrefix === null && v.code === p.code && (p.e8 ? v.lot === 'E8' : v.lot !== 'E8'))).map((v) => v.id);
    };
    for (const text of ['81759', '80759', '80013', '81175']) {
      const picked = pickVehicle(text, rows);
      expect(matches(text)).toEqual(picked.status === 'found' ? [picked.vehicle.id] : []);
    }
    expect(matches('81759')).toEqual(['a']);
    expect(matches('80013')).toEqual(['c']);
    // "81013" não é o 013 do AR9.
    expect(matches('81013')).toEqual([]);
  });
});

describe('a regra da ia.Transppass segue a mesma, agora vinda de common/car-ref', () => {
  it('ia/tools/car-ref reexporta a regra e mantém os textos da ferramenta', () => {
    expect(iaCarRef.pickVehicle).toBe(pickVehicle);
    expect(iaCarRef.parseCarRef('8 1759')?.key).toBe('81759');
    expect(iaCarRef.carNotFoundMessage('999')).toBe('Carro "999" não encontrado no cadastro. Informe o prefixo do CCO (ex.: 81759), o número do carro (759) ou a placa.');
    expect(iaCarRef.carRefInput.parse(' 81759 ')).toBe('81759');
  });
});

describe('busca por carro nas listas', () => {
  it('Eventos: o prefixo soma o carro por igualdade ao que a busca já fazia', async () => {
    const prisma = {
      failureEvent: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
      failureCodeRule: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
    };
    const svc = new EventsService(prisma as never, {} as never, {} as never, {} as never);
    await svc.list(eventQuerySchema.parse({ vehicle: '81759' }));
    const contains = { contains: '81759', mode: 'insensitive' };
    expect(prisma.failureEvent.findMany.mock.calls[0][0].where.AND).toEqual([
      { vehicle: { OR: [{ code: contains }, { plate: contains }, { model: contains }, { lot: contains }, typed('81759'), E8, E8_DERIVED] } },
    ]);

    prisma.failureEvent.findMany.mockClear();
    await svc.list(eventQuerySchema.parse({ vehicle: '759' }));
    const plain = { contains: '759', mode: 'insensitive' };
    expect(prisma.failureEvent.findMany.mock.calls[0][0].where.AND).toEqual([{ vehicle: { OR: [{ code: plain }, { plate: plain }, { model: plain }, { lot: plain }, typed('759')] } }]);
  });

  it('Histórico de OS: o prefixo entra no OU da busca', async () => {
    const prisma = { maintenanceRecord: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) } };
    const svc = new MaintenanceHistoryService(prisma as never);
    await svc.list(maintenanceHistoryQuerySchema.parse({ search: '80013' }));
    const or = prisma.maintenanceRecord.findMany.mock.calls[0][0].where.OR;
    expect(or).toHaveLength(9);
    expect(or).toEqual(expect.arrayContaining([{ vehicle: typed('80013') }, { vehicle: AR9 }, { vehicle: AR9_DERIVED }, { vehicle: { code: { contains: '80013', mode: 'insensitive' } } }]));

    prisma.maintenanceRecord.findMany.mockClear();
    await svc.list(maintenanceHistoryQuerySchema.parse({ search: '013' }));
    expect(prisma.maintenanceRecord.findMany.mock.calls[0][0].where.OR).toHaveLength(7);
    expect(prisma.maintenanceRecord.findMany.mock.calls[0][0].where.OR).toEqual(expect.arrayContaining([{ vehicle: typed('013') }]));
  });

  it('Veículos: o prefixo entra no OU da busca', async () => {
    const prisma = {
      vehicle: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
      $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
    };
    const svc = new VehiclesService(prisma as never, {} as never, {} as never, {} as never);
    await svc.list(vehicleQuerySchema.parse({ search: '81759' }));
    expect(prisma.vehicle.findMany.mock.calls[0][0].where.OR).toEqual([
      { code: { contains: '81759', mode: 'insensitive' } },
      { plate: { contains: '81759', mode: 'insensitive' } },
      typed('81759'),
      E8,
      E8_DERIVED,
    ]);

    prisma.vehicle.findMany.mockClear();
    await svc.list(vehicleQuerySchema.parse({ search: 'FLP' }));
    expect(prisma.vehicle.findMany.mock.calls[0][0].where.OR).toEqual([{ code: { contains: 'FLP', mode: 'insensitive' } }, { plate: { contains: 'FLP', mode: 'insensitive' } }, typed('FLP')]);
  });

  function workOrdersSvc() {
    const prisma = {
      workOrder: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
      maintenanceRecord: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    return { prisma, svc: new WorkOrdersService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never) };
  }

  it('OS (só as do sistema): o prefixo entra no OU da busca', async () => {
    const { svc, prisma } = workOrdersSvc();
    await svc.list(workOrderQuerySchema.parse({ search: '81759', onlyOpen: 'true' }));
    expect(prisma.workOrder.findMany.mock.calls[0][0].where.OR).toEqual([
      { code: { contains: '81759', mode: 'insensitive' } },
      { vehicle: { code: { contains: '81759' } } },
      { vehicle: { plate: { contains: '81759', mode: 'insensitive' } } },
      { vehicle: typed('81759') },
      { vehicle: E8 },
      { vehicle: E8_DERIVED },
    ]);

    prisma.workOrder.findMany.mockClear();
    await svc.list(workOrderQuerySchema.parse({ search: '8175', onlyOpen: 'true' }));
    expect(prisma.workOrder.findMany.mock.calls[0][0].where.OR).toHaveLength(4);
    expect(prisma.workOrder.findMany.mock.calls[0][0].where.OR[3]).toEqual({ vehicle: typed('8175') });
  });

  it('OS com as importadas (consulta unida): o prefixo vira igualdade nos dois lados', async () => {
    const { svc, prisma } = workOrdersSvc();
    await svc.list(workOrderQuerySchema.parse({ search: '81759', legacy: 'true' }));
    const page = prisma.$queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(page.sql.match(/v\."ccoPrefix" = \?/g)).toHaveLength(2);
    expect(page.sql.match(/v\."ccoPrefix" IS NULL AND v\."code" = \? AND v\."lot" = 'E8'/g)).toHaveLength(2);
    expect(page.values.filter((v) => v === '81759')).toHaveLength(2);
    expect(page.values.filter((v) => v === '759')).toHaveLength(2);
    // A busca por texto segue junto.
    expect(page.values.filter((v) => v === '%81759%').length).toBeGreaterThan(0);

    prisma.$queryRaw.mockClear();
    await svc.list(workOrderQuerySchema.parse({ search: '80013', legacy: 'true' }));
    const ar9 = prisma.$queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(ar9.sql.match(/v\."lot" IS DISTINCT FROM 'E8'/g)).toHaveLength(2);
    expect(ar9.values.filter((v) => v === '013')).toHaveLength(2);

    prisma.$queryRaw.mockClear();
    await svc.list(workOrderQuerySchema.parse({ search: '759', legacy: 'true' }));
    const plain = prisma.$queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(plain.sql).not.toContain('v."ccoPrefix" =');
    // Prefixo pela metade ou número curto: o prefixo gravado que contém o texto, nos dois lados.
    expect(plain.sql.match(/v\."ccoPrefix" ILIKE \?/g)).toHaveLength(2);
  });
});
