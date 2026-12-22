import 'reflect-metadata';
import { eventQuerySchema } from '@app/shared';
import { EventsService } from './events.service';

/** Regra que faz do freio (021-000) uma falha de segurança. */
const SAFETY_RULE = { id: 'r1', failureModeCode: null, subsystemCode: '021-000', isFastTrack: false, isSafety: true, isDeferrable: false, note: null, isActive: true };

type Row = Record<string, unknown>;

/** Evento em aberto como o Prisma devolve para o resumo. */
function openEvent(id: string, subsystemCode: string): Row {
  return {
    id,
    code: `EV-${id}`,
    vehicleId: 'car',
    vehicle: { id: 'car', code: '759', plate: 'ABC1D23', model: 'O500', ccoPrefix: '81759', lot: 'E8', technology: 'DIESEL' },
    catalogItemId: null,
    catalogItem: null,
    reportedDescription: 'Falha',
    origin: 'CCO',
    status: 'REGISTERED',
    reportedAt: new Date('2026-12-22T10:00:00Z'),
    failureModeCode: 'NR',
    subsystemCode,
    position: null,
    failureCode: `NR-${subsystemCode}`,
    isSafety: false,
    isFastTrack: false,
    triage: null,
    fieldService: null,
    workOrder: null,
    queueEntry: null,
    _count: { dailyChecks: 0 },
  };
}

/** Prisma de mentira: guarda o filtro que a lista manda ao banco. */
function build(open: Row[]) {
  const findMany = jest.fn().mockResolvedValue(open);
  const count = jest.fn().mockResolvedValue(0);
  const prisma = {
    failureEvent: { findMany, count },
    failureCodeRule: { findMany: jest.fn().mockResolvedValue([SAFETY_RULE]) },
    $transaction: jest.fn().mockResolvedValue([[], 0]),
  };
  const svc = new EventsService(prisma as never, {} as never, {} as never, {} as never);
  /** O `where` da consulta paginada (a última chamada de findMany é a da lista). */
  const listWhere = () => (findMany.mock.calls.at(-1)?.[0] as { where: Row }).where;
  return { svc, findMany, listWhere };
}

describe('EventsService.list com o recorte dos cartões (only)', () => {
  it('aguardando triagem: registrados e em triagem, e vence o filtro de estado', async () => {
    const { svc, listWhere } = build([]);
    await svc.list(eventQuerySchema.parse({ only: 'awaitingTriage', status: 'CLOSED' }));
    const where = listWhere();
    expect(where.status).toBeUndefined();
    expect(where.AND).toEqual([{ status: { in: ['REGISTERED', 'IN_TRIAGE'] } }]);
  });

  it('segurança em aberto: só os eventos que o resumo conta como falha de segurança', async () => {
    const { svc, listWhere } = build([openEvent('a', '021-000'), openEvent('b', '031-000'), openEvent('c', '021-000')]);
    const summary = await svc.summary();
    await svc.list(eventQuerySchema.parse({ only: 'safetyOpen' }));
    expect(summary.safetyOpen).toBe(2);
    expect(listWhere().AND).toEqual([{ id: { in: ['a', 'c'] } }]);
  });

  it('sem recorte, o filtro de estado continua valendo', async () => {
    const { svc, listWhere } = build([]);
    await svc.list(eventQuerySchema.parse({ status: 'DEFERRED' }));
    expect(listWhere().status).toBe('DEFERRED');
    expect(listWhere().AND).toBeUndefined();
  });

  it('recorte desconhecido é recusado', () => {
    expect(() => eventQuerySchema.parse({ only: 'qualquer' })).toThrow();
  });
});
