import 'reflect-metadata';
import { eventQuerySchema, maintenanceHistoryQuerySchema } from '@app/shared';
import { EventsService } from '../events/events.service';
import { MaintenanceHistoryService } from '../work-orders/maintenance-history.service';

/** Seletor 80/81 das tabelas paginadas no servidor: filtra pelo começo do prefixo do CCO. */
describe('filtro de carros 80/81', () => {
  it('aceita só 80 ou 81', () => {
    expect(eventQuerySchema.parse({ lot: '81' }).lot).toBe('81');
    expect(maintenanceHistoryQuerySchema.parse({ lot: '80' }).lot).toBe('80');
    expect(() => eventQuerySchema.parse({ lot: '82' })).toThrow();
    expect(() => maintenanceHistoryQuerySchema.parse({ lot: '8' })).toThrow();
  });

  function eventsSvc() {
    const prisma = {
      failureEvent: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
      failureCodeRule: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
    };
    return { svc: new EventsService(prisma as never, {} as never, {} as never, {} as never), prisma };
  }

  it('eventos: soma o lote à busca do carro, sem trocar uma pela outra', async () => {
    const { svc, prisma } = eventsSvc();
    await svc.list(eventQuerySchema.parse({ lot: '81', vehicle: '759' }));
    const where = prisma.failureEvent.findMany.mock.calls[0][0].where;
    expect(where.AND).toEqual(
      expect.arrayContaining([
        { vehicle: { ccoPrefix: { startsWith: '81' } } },
        expect.objectContaining({ vehicle: expect.objectContaining({ OR: expect.any(Array) }) }),
      ]),
    );
    expect(prisma.failureEvent.count.mock.calls[0][0].where).toBe(where);
  });

  it('eventos: sem lote, nenhum filtro de prefixo', async () => {
    const { svc, prisma } = eventsSvc();
    await svc.list(eventQuerySchema.parse({}));
    expect(JSON.stringify(prisma.failureEvent.findMany.mock.calls[0][0].where)).not.toContain('ccoPrefix');
  });

  function historySvc() {
    const prisma = {
      maintenanceRecord: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
    };
    return { svc: new MaintenanceHistoryService(prisma as never), prisma };
  }

  it('histórico: lote no AND, busca no OR', async () => {
    const { svc, prisma } = historySvc();
    await svc.list(maintenanceHistoryQuerySchema.parse({ lot: '80', search: '123' }));
    const where = prisma.maintenanceRecord.findMany.mock.calls[0][0].where;
    expect(where.AND).toEqual([{ vehicle: { ccoPrefix: { startsWith: '80' } } }]);
    expect(where.OR).toEqual(expect.arrayContaining([{ vehicle: { code: expect.any(Object) } }]));
    expect(prisma.maintenanceRecord.count.mock.calls[0][0].where).toBe(where);
  });

  it('histórico: sem lote, nenhum filtro de prefixo', async () => {
    const { svc, prisma } = historySvc();
    await svc.list(maintenanceHistoryQuerySchema.parse({}));
    expect(prisma.maintenanceRecord.findMany.mock.calls[0][0].where.AND).toBeUndefined();
  });
});
