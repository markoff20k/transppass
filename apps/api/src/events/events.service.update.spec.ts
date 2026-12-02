import 'reflect-metadata';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { updateEventSchema } from '@app/shared';
import { EventsService } from './events.service';
import { QueueService } from '../queue/queue.service';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const CAR_A = '22222222-2222-4222-8222-222222222222';
const CAR_B = '33333333-3333-4333-8333-333333333333';
const WO_ID = '44444444-4444-4444-8444-444444444444';

/** Regra que faz do freio (021-000) uma falha de segurança. */
const SAFETY_RULE = { id: 'r1', failureModeCode: null, subsystemCode: '021-000', isFastTrack: false, isSafety: true, isDeferrable: false, note: null, isActive: true };

type Row = Record<string, unknown>;

/** Evento como o Prisma devolve na carga da edição; cada teste muda o que precisa. */
function baseEvent(overrides: Row = {}): Row {
  return {
    id: EVENT_ID,
    code: 'EV-000123',
    vehicleId: CAR_A,
    catalogItemId: null,
    catalogItem: null,
    reportedDescription: 'Barulho no motor',
    origin: 'CCO',
    status: 'REGISTERED',
    reportedAt: new Date(Date.now() - 2 * 3_600_000),
    reporterRegistration: '1234',
    operatorId: null,
    lineCode: '101',
    locationDescription: null,
    latitude: null,
    longitude: null,
    isImported: false,
    failureModeCode: 'BA',
    subsystemCode: '011-001',
    position: null,
    failureCode: 'BA-011-001',
    isSafety: false,
    isFastTrack: false,
    triage: null,
    fieldService: null,
    workOrder: null,
    queueEntry: null,
    _count: { dailyChecks: 0 },
    ...overrides,
  };
}

/** Prisma de mentira: a transação roda com o próprio dublê; só o que a edição chama. */
function build(event: Row, extra: { queueEntry?: Row | null; task?: Row | null; rules?: Row[] } = {}) {
  const models = {
    failureEvent: { findUnique: jest.fn().mockResolvedValue(event), update: jest.fn().mockResolvedValue({}) },
    failureCodeRule: { findMany: jest.fn().mockResolvedValue(extra.rules ?? [SAFETY_RULE]) },
    failureCatalogItem: { findUnique: jest.fn().mockResolvedValue(null) },
    vehicle: {
      findUnique: jest.fn().mockImplementation(({ where, select }: { where: { id: string }; select?: Row }) =>
        Promise.resolve(
          select
            ? { status: where.id === CAR_A ? 'AWAITING_TRIAGE' : 'AVAILABLE', workOrders: [], queueEntries: [], failureEvents: where.id === CAR_B ? [{ status: 'REGISTERED' }] : [] }
            : { id: where.id, isActive: true },
        ),
      ),
      update: jest.fn().mockResolvedValue({}),
    },
    triage: { update: jest.fn().mockResolvedValue({}) },
    workOrderTask: { findUnique: jest.fn().mockResolvedValue(extra.task ?? null), update: jest.fn().mockResolvedValue({}) },
    queueEntry: { findUnique: jest.fn().mockResolvedValue(extra.queueEntry ?? null), update: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
    reasonCode: { findUnique: jest.fn().mockResolvedValue({ id: 'reason-sys' }) },
    // Sem socorro/PAM: a criticidade é a das flags do código.
    fieldService: { findUnique: jest.fn().mockResolvedValue(null) },
    queueChangeLog: { create: jest.fn().mockResolvedValue({}) },
    metricSnapshot: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
  };
  const prisma = { ...models, $transaction: jest.fn() };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const queue = new QueueService(prisma as never, audit as never, {} as never);
  const svc = new EventsService(prisma as never, audit as never, queue, {} as never);
  jest.spyOn(svc, 'findOne').mockResolvedValue({ id: EVENT_ID } as never);
  return { svc, prisma: models, audit };
}

/** Os dados gravados no evento pela edição. */
const savedData = (prisma: ReturnType<typeof build>['prisma']) =>
  (prisma.failureEvent.update.mock.calls[0]?.[0] as { data: Row } | undefined)?.data;

describe('EventsService.update', () => {
  it('troca a observação de um evento registrado e audita antes e depois', async () => {
    const { svc, prisma, audit } = build(baseEvent());
    await svc.update(EVENT_ID, { reportedDescription: 'Ronco no motor' }, 'user-1', 'CCO');
    expect(savedData(prisma)).toEqual({ reportedDescription: 'Ronco no motor' });
    expect(audit.write).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'event.update',
        entity: 'FailureEvent',
        entityId: EVENT_ID,
        before: { reportedDescription: 'Barulho no motor' },
        after: { reportedDescription: 'Ronco no motor' },
      }),
    );
  });

  it('sem mudança de fato, não grava nem audita', async () => {
    const { svc, prisma, audit } = build(baseEvent());
    await svc.update(EVENT_ID, { reportedDescription: 'Barulho no motor', lineCode: '101' }, 'user-1', 'CCO');
    expect(prisma.failureEvent.update).not.toHaveBeenCalled();
    expect(audit.write).not.toHaveBeenCalled();
  });

  it('código novo recalcula o código composto e as flags pelas regras', async () => {
    const { svc, prisma, audit } = build(baseEvent());
    await svc.update(EVENT_ID, { failureModeCode: 'BX', subsystemCode: '021-000' }, 'user-1', 'CCO');
    expect(savedData(prisma)).toEqual(
      expect.objectContaining({ failureModeCode: 'BX', subsystemCode: '021-000', failureCode: 'BX-021-000', isSafety: true, isFastTrack: false }),
    );
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ reason: 'Passou a ser falha de segurança' }));
  });

  it('troca o carro antes da triagem e refaz o status dos dois carros', async () => {
    const { svc, prisma, audit } = build(baseEvent());
    await svc.update(EVENT_ID, { vehicleId: CAR_B }, 'user-1', 'CCO');
    expect(savedData(prisma)).toEqual({ vehicleId: CAR_B });
    // O carro antigo não tem mais nada aberto: volta ao pátio. O novo espera a triagem.
    expect(prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: CAR_A }, data: { status: 'AVAILABLE' } });
    expect(prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: CAR_B }, data: { status: 'AWAITING_TRIAGE' } });
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ before: { vehicleId: CAR_A }, after: expect.objectContaining({ vehicleId: CAR_B }) }));
  });

  it('recusa trocar o carro com OS ou depois da triagem', async () => {
    const withWo = build(baseEvent({ status: 'IN_MAINTENANCE', workOrder: { id: WO_ID, openedAt: new Date() } }));
    await expect(withWo.svc.update(EVENT_ID, { vehicleId: CAR_B }, 'user-1', 'PCM')).rejects.toBeInstanceOf(BadRequestException);
    const triaged = build(baseEvent({ status: 'FIELD_SERVICE', triage: { decidedAt: new Date(), slaSeconds: 60 } }));
    await expect(triaged.svc.update(EVENT_ID, { vehicleId: CAR_B }, 'user-1', 'ADMIN')).rejects.toBeInstanceOf(BadRequestException);
    expect(withWo.prisma.failureEvent.update).not.toHaveBeenCalled();
  });

  it('data depois da triagem é recusada; data válida refaz o SLA', async () => {
    const reportedAt = new Date(Date.now() - 3 * 3_600_000);
    const decidedAt = new Date(reportedAt.getTime() + 600_000);
    const triage = { decidedAt, slaSeconds: 600 };
    const late = build(baseEvent({ status: 'FIELD_SERVICE', reportedAt, triage }));
    await expect(late.svc.update(EVENT_ID, { reportedAt: new Date(decidedAt.getTime() + 60_000) }, 'user-1', 'PCM')).rejects.toThrow(
      'A data do evento não pode ficar depois da triagem',
    );

    const ok = build(baseEvent({ status: 'FIELD_SERVICE', reportedAt, triage }));
    await ok.svc.update(EVENT_ID, { reportedAt: new Date(reportedAt.getTime() - 1_800_000) }, 'user-1', 'PCM');
    expect(ok.prisma.triage.update).toHaveBeenCalledWith({ where: { eventId: EVENT_ID }, data: { slaSeconds: 2400 } });
  });

  it('evento importado devolve 409', async () => {
    const { svc } = build(baseEvent({ isImported: true, status: 'CLOSED' }));
    await expect(svc.update(EVENT_ID, { reportedDescription: 'x' }, 'user-1', 'ADMIN')).rejects.toBeInstanceOf(ConflictException);
  });

  it('depois da triagem, o CCO não reclassifica (403) e o PCM sim', async () => {
    const triaged = () => baseEvent({ status: 'FIELD_SERVICE', triage: { decidedAt: new Date(), slaSeconds: 60 }, fieldService: { dispatchedAt: new Date() } });
    const cco = build(triaged());
    await expect(cco.svc.update(EVENT_ID, { subsystemCode: '011-003' }, 'user-1', 'CCO')).rejects.toBeInstanceOf(ForbiddenException);
    // O texto segue livre para o CCO.
    await expect(cco.svc.update(EVENT_ID, { lineCode: '202' }, 'user-1', 'CCO')).resolves.toBeDefined();
    const pcm = build(triaged());
    await pcm.svc.update(EVENT_ID, { subsystemCode: '011-003' }, 'user-1', 'PCM');
    expect(savedData(pcm.prisma)).toEqual(expect.objectContaining({ subsystemCode: '011-003', failureCode: 'BA-011-003' }));
  });

  it('com o carro aguardando na fila, a falha de segurança sobe a criticidade e o S01 pendente ganha o texto novo', async () => {
    const event = baseEvent({ status: 'IN_MAINTENANCE', triage: { decidedAt: new Date(), slaSeconds: 60 }, workOrder: { id: WO_ID, openedAt: new Date() }, queueEntry: { id: 'q1' } });
    const { svc, prisma, audit } = build(event, {
      queueEntry: { id: 'q1', status: 'WAITING', position: 4, criticality: 0, isFastTrack: false },
      task: { id: 't1', status: 'PENDING', description: 'Barulho / batendo anormal · Motor — conjunto geral' },
    });
    await svc.update(EVENT_ID, { failureModeCode: 'BX', subsystemCode: '021-000' }, 'user-1', 'PCM');
    const update = prisma.queueEntry.update.mock.calls[0]?.[0] as { data: { criticality: number } };
    expect(update.data.criticality).toBeGreaterThan(0);
    expect(prisma.queueChangeLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ queueEntryId: 'q1', fromPosition: 4, toPosition: 4, note: 'Reclassificação do evento' }),
    });
    expect(prisma.workOrderTask.update).toHaveBeenCalledWith({ where: { id: 't1' }, data: { description: 'Baixo / insuficiente · Freios — subsistema não identificado' } });
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ after: expect.objectContaining({ 'queueEntry.criticality': update.data.criticality }) }));
  });

  it('S01 com texto mudado à mão fica como está', async () => {
    const event = baseEvent({ status: 'IN_MAINTENANCE', triage: { decidedAt: new Date(), slaSeconds: 60 }, workOrder: { id: WO_ID, openedAt: new Date() } });
    const { svc, prisma } = build(event, { task: { id: 't1', status: 'PENDING', description: 'Trocar correia' } });
    await svc.update(EVENT_ID, { failureModeCode: 'BX', subsystemCode: '021-000' }, 'user-1', 'PCM');
    expect(prisma.workOrderTask.update).not.toHaveBeenCalled();
  });

  it('evento deferido não aceita código que o catálogo não deixa deferir', async () => {
    const rules = [SAFETY_RULE, { ...SAFETY_RULE, id: 'r2', subsystemCode: '011-003', isSafety: false, isDeferrable: false }];
    const { svc, prisma } = build(baseEvent({ status: 'DEFERRED', triage: { decidedAt: new Date(), slaSeconds: 60 } }), { rules });
    await expect(svc.update(EVENT_ID, { subsystemCode: '011-003' }, 'user-1', 'PCM')).rejects.toThrow('não é deferível');
    expect(prisma.failureEvent.update).not.toHaveBeenCalled();
  });

  it('evento deferido não aceita código de segurança', async () => {
    const { svc, prisma } = build(baseEvent({ status: 'DEFERRED', triage: { decidedAt: new Date(), slaSeconds: 60 } }));
    await expect(svc.update(EVENT_ID, { failureModeCode: 'BX', subsystemCode: '021-000' }, 'user-1', 'PCM')).rejects.toThrow('não pode ficar deferida');
    expect(prisma.failureEvent.update).not.toHaveBeenCalled();
  });

  it('evento encerrado: só ADMIN e PCM corrigem, sem mexer na fila', async () => {
    const closed = () => baseEvent({ status: 'CLOSED', triage: { decidedAt: new Date(), slaSeconds: 60 }, workOrder: { id: WO_ID, openedAt: new Date() } });
    const cco = build(closed());
    await expect(cco.svc.update(EVENT_ID, { reportedDescription: 'x' }, 'user-1', 'CCO')).rejects.toBeInstanceOf(ForbiddenException);
    const admin = build(closed());
    await admin.svc.update(EVENT_ID, { subsystemCode: '011-003' }, 'user-1', 'ADMIN');
    expect(admin.prisma.queueEntry.findUnique).not.toHaveBeenCalled();
    expect(admin.prisma.workOrderTask.findUnique).not.toHaveBeenCalled();
    // A hora do evento encerrado o ADMIN corrige, mas não passa do encerramento.
    const closedAt = new Date(Date.now() - 3_600_000);
    const fixed = build(baseEvent({ status: 'CLOSED', closedAt, reportedAt: new Date(Date.now() - 5 * 3_600_000) }));
    const corrected = new Date(Date.now() - 4 * 3_600_000);
    await fixed.svc.update(EVENT_ID, { reportedAt: corrected }, 'user-1', 'ADMIN');
    expect(savedData(fixed.prisma)).toEqual({ reportedAt: corrected });
    const late = build(baseEvent({ status: 'CLOSED', closedAt }));
    await expect(late.svc.update(EVENT_ID, { reportedAt: new Date(closedAt.getTime() + 60_000) }, 'user-1', 'ADMIN')).rejects.toThrow('depois do encerramento');
    await expect(build(closed()).svc.update(EVENT_ID, { reportedAt: new Date(Date.now() - 4 * 3_600_000) }, 'user-1', 'CCO')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('evento aberto e triado: quem registra também corrige a hora', async () => {
    const reportedAt = new Date(Date.now() - 3 * 3_600_000);
    const { svc, prisma } = build(baseEvent({ status: 'IN_MAINTENANCE', reportedAt, triage: { decidedAt: new Date(reportedAt.getTime() + 600_000), slaSeconds: 600 } }));
    await svc.update(EVENT_ID, { reportedAt: new Date(reportedAt.getTime() - 1_800_000) }, 'user-1', 'CCO');
    expect(prisma.failureEvent.update).toHaveBeenCalled();
  });

  describe('com o relógio parado', () => {
    // Só a data é fingida: as promessas dos dublês seguem rodando.
    const NOW = new Date(2026, 11, 3, 12);
    beforeEach(() => jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] }));
    afterEach(() => jest.useRealTimers());

    it('mudar a data para um mês passado apaga os indicadores guardados daquele mês', async () => {
      // Primeiro dia do mês corrente, ao meio-dia: a janela de 7 dias cai no mês anterior.
      const reportedAt = new Date(NOW.getFullYear(), NOW.getMonth(), 1, 12);
      const { svc, prisma } = build(baseEvent({ reportedAt }));
      await svc.update(EVENT_ID, { reportedAt: new Date(reportedAt.getTime() - 2 * 86_400_000) }, 'user-1', 'CCO');
      expect(prisma.metricSnapshot.deleteMany).toHaveBeenCalledTimes(1);
    });

    it('a janela de 7 dias conta de agora: edições seguidas não empurram a data para trás', async () => {
      const day = 86_400_000;
      // Já editado para 6 dias atrás: mais 6 seria 12 dias, além da janela.
      const moved = build(baseEvent({ reportedAt: new Date(NOW.getTime() - 6 * day) }));
      await expect(moved.svc.update(EVENT_ID, { reportedAt: new Date(NOW.getTime() - 12 * day) }, 'user-1', 'CCO')).rejects.toThrow('no máximo 7 dias');
      // Evento mais antigo que a janela: vai para a frente, mas não volta mais.
      const old = new Date(NOW.getTime() - 10 * day);
      const back = build(baseEvent({ reportedAt: old }));
      await expect(back.svc.update(EVENT_ID, { reportedAt: new Date(old.getTime() - 3_600_000) }, 'user-1', 'CCO')).rejects.toThrow('no máximo 7 dias');
      const forward = build(baseEvent({ reportedAt: old }));
      await forward.svc.update(EVENT_ID, { reportedAt: new Date(old.getTime() + 3_600_000) }, 'user-1', 'CCO');
      expect(savedData(forward.prisma)).toEqual({ reportedAt: new Date(old.getTime() + 3_600_000) });
    });
  });
});

describe('updateEventSchema', () => {
  it('aceita só a posição: quem confere contra o subsistema guardado é o servidor', () => {
    expect(updateEventSchema.safeParse({ position: 'FE' }).success).toBe(true);
  });

  it('com o subsistema junto, a posição é conferida já na entrada', () => {
    const r = updateEventSchema.safeParse({ subsystemCode: '011-001', position: 'FE' });
    expect(r.success).toBe(false);
  });
});
