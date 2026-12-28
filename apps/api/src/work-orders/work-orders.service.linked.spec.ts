import 'reflect-metadata';
import { WorkOrderStatus } from '@prisma/client';
import { WorkOrdersService } from './work-orders.service';

const CAR = '22222222-2222-4222-8222-222222222222';
const WO_ID = '44444444-4444-4444-8444-444444444444';
const CLEANING_WO = '66666666-6666-4666-8666-666666666666';
const PREVENTIVE_WO = '77777777-7777-4777-8777-777777777777';
const ACTOR = '88888888-8888-4888-8888-888888888888';
const YEAR = new Date().getFullYear();

type Row = Record<string, unknown>;

/**
 * A OS corretiva (WO_ID) que segura o carro e as OS ligadas a ela, em memória. `cleaning` é o
 * registro da limpeza da origem, quando já existe.
 */
function build({ origin = {} as Row, others = {} as Record<string, Row>, cleaning = null as Row | null, task = null as Row | null } = {}) {
  const rows: Record<string, Row> = {
    [WO_ID]: {
      id: WO_ID,
      code: 'OS-2026-000050',
      type: 'CORRECTIVE',
      status: WorkOrderStatus.IN_PROGRESS,
      vehicleId: CAR,
      eventId: 'ev1',
      signalledAt: null,
      originWorkOrderId: null,
      vehicle: { code: '1234' },
      ...origin,
    },
    ...others,
  };
  const prisma = {
    workOrder: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) => Promise.resolve(rows[where.id] ?? null)),
      // A numeração sequencial das OS: a última do ano.
      findFirst: jest.fn().mockResolvedValue({ code: `OS-${YEAR}-000041` }),
      create: jest.fn(({ data }: { data: Row }) => Promise.resolve({ id: CLEANING_WO, ...data })),
      update: jest.fn(({ where, data }: { where: { id: string }; data: Row }) => {
        Object.assign(rows[where.id] ?? {}, data);
        return Promise.resolve(rows[where.id] ?? {});
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
    cleaning: {
      findUnique: jest.fn().mockResolvedValue(cleaning),
      findFirst: jest.fn().mockResolvedValue(cleaning),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    cleaningChecklistItem: { count: jest.fn().mockResolvedValue(0) },
    workOrderTask: { findUnique: jest.fn().mockResolvedValue(task), update: jest.fn().mockResolvedValue({}) },
    reasonCode: { findUnique: jest.fn().mockResolvedValue({ id: 'r1', list: 'INSPECTION_REJECTION' }) },
    inspection: { create: jest.fn().mockResolvedValue({ id: 'insp1' }) },
    inspectionMeasurement: { createMany: jest.fn() },
    vehicle: { update: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const downtime = { switchCause: jest.fn().mockResolvedValue(undefined) };
  const svc = new WorkOrdersService(prisma as never, audit as never, downtime as never, {} as never, {} as never, {} as never);
  // Os portões têm teste próprio: aqui o encerramento técnico está liberado.
  jest
    .spyOn(svc as unknown as { evaluateGates: () => Promise<unknown> }, 'evaluateGates')
    .mockResolvedValue({ canTechClose: true, canRelease: false, blockingReasons: [] });
  jest.spyOn(svc, 'findOne').mockImplementation((id: string) => Promise.resolve({ id } as never));
  return { svc, prisma, downtime, rows };
}

describe('Encerramento técnico: a OS de limpeza ligada', () => {
  it('cria a OS de limpeza ligada à origem, aberta e já encerrada tecnicamente, e liga o registro da limpeza a ela', async () => {
    const { svc, prisma, rows } = build();
    await svc.techClose(WO_ID, ACTOR);

    expect(rows[WO_ID]!.status).toBe(WorkOrderStatus.TECH_CLOSED);
    expect(prisma.workOrder.create).toHaveBeenCalledTimes(1);
    const data = prisma.workOrder.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({
      code: `OS-${YEAR}-000042`,
      vehicleId: CAR,
      type: 'CLEANING',
      status: WorkOrderStatus.OPEN,
      originWorkOrderId: WO_ID,
      createdById: ACTOR,
    });
    expect(data.techClosedAt).toBeInstanceOf(Date);
    // O registro da limpeza segue preso à origem, com a OS de limpeza ligada.
    const cleaning = prisma.cleaning.create.mock.calls[0]![0].data;
    expect(cleaning).toMatchObject({ workOrderId: WO_ID, cleaningWorkOrderId: CLEANING_WO });
    expect(cleaning.checklistItems.create.length).toBeGreaterThan(0);
  });

  it('a limpeza que já existe (OS reaberta e encerrada de novo) não ganha outra OS de limpeza', async () => {
    const { svc, prisma } = build({ cleaning: { id: 'c1', workOrderId: WO_ID, cleaningWorkOrderId: CLEANING_WO } });
    await svc.techClose(WO_ID, ACTOR);
    expect(prisma.cleaning.findUnique).toHaveBeenCalledWith({ where: { workOrderId: WO_ID } });
    expect(prisma.workOrder.create).not.toHaveBeenCalled();
    expect(prisma.cleaning.create).not.toHaveBeenCalled();
  });

  it('a OS ligada não se encerra sozinha: encerra junto com a origem', async () => {
    const { svc, prisma, downtime } = build({
      others: { [PREVENTIVE_WO]: { id: PREVENTIVE_WO, type: 'PREVENTIVE', status: WorkOrderStatus.IN_PROGRESS, vehicleId: CAR, originWorkOrderId: WO_ID } },
    });
    await expect(svc.techClose(PREVENTIVE_WO, ACTOR)).rejects.toThrow('Esta OS é ligada a outra: ela se encerra junto com a OS de origem');
    expect(prisma.workOrder.update).not.toHaveBeenCalled();
    expect(prisma.workOrder.create).not.toHaveBeenCalled();
    expect(downtime.switchCause).not.toHaveBeenCalled();
  });
});

describe('Limpeza pela OS de limpeza ligada', () => {
  const linkedCleaning = (status: string = WorkOrderStatus.TECH_CLOSED) => ({
    id: 'c1',
    workOrderId: WO_ID,
    cleaningWorkOrderId: CLEANING_WO,
    startedAt: null,
    workOrder: { status, type: 'CORRECTIVE' },
  });

  it('a limpeza se acha pela OS de origem ou pela OS de limpeza ligada', async () => {
    const { svc, prisma } = build({ origin: { status: WorkOrderStatus.TECH_CLOSED }, cleaning: linkedCleaning() });
    await svc.startCleaning(CLEANING_WO, ACTOR);
    expect(prisma.cleaning.findFirst.mock.calls[0]![0].where).toEqual({ OR: [{ workOrderId: CLEANING_WO }, { cleaningWorkOrderId: CLEANING_WO }] });
  });

  it('começar: a origem entra em limpeza (relógio e carro) e a OS de limpeza acompanha', async () => {
    const { svc, prisma, downtime } = build({ origin: { status: WorkOrderStatus.TECH_CLOSED }, cleaning: linkedCleaning() });
    await svc.startCleaning(CLEANING_WO, ACTOR);
    expect(prisma.workOrder.update).toHaveBeenCalledWith({ where: { id: CLEANING_WO }, data: { status: WorkOrderStatus.IN_CLEANING } });
    expect(prisma.workOrder.update).toHaveBeenCalledWith({ where: { id: WO_ID }, data: { status: WorkOrderStatus.IN_CLEANING } });
    expect(downtime.switchCause).toHaveBeenCalledWith(prisma, WO_ID, 'CLEANING');
    expect(prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: CAR }, data: { status: 'IN_CLEANING' } });
  });

  it('concluir: a origem volta a aguardar a liberação e a OS de limpeza fica encerrada tecnicamente', async () => {
    const { svc, prisma, downtime } = build({ origin: { status: WorkOrderStatus.IN_CLEANING }, cleaning: linkedCleaning(WorkOrderStatus.IN_CLEANING) });
    await svc.finishCleaning(CLEANING_WO, ACTOR);
    expect(prisma.workOrder.update).toHaveBeenCalledWith({ where: { id: WO_ID }, data: { status: WorkOrderStatus.TECH_CLOSED } });
    expect(prisma.workOrder.update).toHaveBeenCalledWith({ where: { id: CLEANING_WO }, data: { status: WorkOrderStatus.TECH_CLOSED } });
    expect(downtime.switchCause).toHaveBeenCalledWith(prisma, WO_ID, 'RELEASE_WAIT');
  });
});

describe('Portões com OS ligadas', () => {
  type Gates = { canTechClose: boolean; canRelease: boolean; blockingReasons: string[] };
  const gatesOf = (svc: WorkOrdersService, id: string) => (svc as unknown as { evaluateGates: (id: string) => Promise<Gates> }).evaluateGates(id);
  const approved = (code: string, status = 'APPROVED') => ({ code, status, inspections: [{ result: 'APPROVED' }] });

  it('o serviço aberto da preventiva encaixada segura o encerramento e a liberação da origem', async () => {
    const { svc } = build({
      origin: {
        status: WorkOrderStatus.IN_PROGRESS,
        techClosedAt: null,
        tasks: [approved('S01', 'DONE')],
        cleaning: null,
        linked: [{ tasks: [{ code: 'S01', status: 'IN_PROGRESS', inspections: [] }] }],
      },
    });
    jest.restoreAllMocks();
    const gates = await gatesOf(svc, WO_ID);
    expect(gates.canTechClose).toBe(false);
    // O serviço da preventiva ligada aparece como P01 (a S01 é a da própria OS).
    expect(gates.blockingReasons).toContain('1 serviço ainda não concluído: P01');
  });

  it('a OS de limpeza ligada responde com os portões da origem', async () => {
    const ready = { status: WorkOrderStatus.TECH_CLOSED, techClosedAt: new Date(), tasks: [approved('S01')], cleaning: { status: 'DONE', damageReports: [] }, linked: [] };
    const { svc } = build({
      origin: ready,
      others: { [CLEANING_WO]: { id: CLEANING_WO, type: 'CLEANING', status: WorkOrderStatus.TECH_CLOSED, originWorkOrderId: WO_ID, tasks: [], cleaning: null, linked: [] } },
    });
    jest.restoreAllMocks();
    expect(await gatesOf(svc, CLEANING_WO)).toMatchObject({ canRelease: true, blockingReasons: [] });
  });

  it('a preventiva encaixada não encerra nem libera sozinha', async () => {
    const { svc } = build({
      others: {
        [PREVENTIVE_WO]: { id: PREVENTIVE_WO, type: 'PREVENTIVE', status: WorkOrderStatus.IN_PROGRESS, originWorkOrderId: WO_ID, origin: { code: 'OS-2026-000050' }, tasks: [approved('S01', 'DONE')], cleaning: null, linked: [] },
      },
    });
    jest.restoreAllMocks();
    expect(await gatesOf(svc, PREVENTIVE_WO)).toMatchObject({
      canTechClose: false,
      canRelease: false,
      blockingReasons: ['Ligada à OS-2026-000050: encerra e libera junto com ela'],
    });
  });
});

describe('Portões: o kit da preventiva separado e ainda não entregue', () => {
  type Gates = { canTechClose: boolean; canRelease: boolean; blockingReasons: string[] };
  const gatesOf = (svc: WorkOrdersService, id: string) => (svc as unknown as { evaluateGates: (id: string) => Promise<Gates> }).evaluateGates(id);
  const KIT_REASON = 'O kit desta preventiva está separado e ainda não foi entregue. O Almoxarifado precisa entregar o kit antes da liberação';
  /** A OS da preventiva pronta para liberar: encerrada, inspecionada e limpa. Só o kit muda. */
  const ready = (kit: string | null, extra: Row = {}) => ({
    type: 'PREVENTIVE',
    status: WorkOrderStatus.TECH_CLOSED,
    techClosedAt: new Date(),
    tasks: [{ code: 'S01', status: 'APPROVED', inspections: [{ result: 'APPROVED' }] }],
    cleaning: { status: 'DONE', damageReports: [] },
    linked: [],
    scheduledMaintenance: kit === null ? { kitSeparation: null } : { kitSeparation: { status: kit } },
    ...extra,
  });
  const gates = async (origin: Row) => {
    const { svc } = build({ origin });
    jest.restoreAllMocks();
    return gatesOf(svc, WO_ID);
  };

  it('kit separado e não entregue: a liberação é recusada com o motivo', async () => {
    const g = await gates(ready('SEPARATED'));
    expect(g.canRelease).toBe(false);
    expect(g.blockingReasons).toEqual([KIT_REASON]);
    // O encerramento técnico não depende do kit.
    expect(g.canTechClose).toBe(true);
  });

  it('kit entregue: nada impede a liberação', async () => {
    expect(await gates(ready('CONFIRMED'))).toMatchObject({ canRelease: true, blockingReasons: [] });
  });

  it('kit nunca separado, kit cancelado e parada sem kit não seguram a liberação', async () => {
    for (const kit of ['PENDING', 'CANCELLED', null]) {
      expect(await gates(ready(kit))).toMatchObject({ canRelease: true, blockingReasons: [] });
    }
  });

  it('o kit separado da preventiva encaixada segura a liberação da OS que segura o carro', async () => {
    const approved = { code: 'S01', status: 'APPROVED', inspections: [{ result: 'APPROVED' }] };
    const g = await gates(ready(null, { type: 'CORRECTIVE', scheduledMaintenance: null, linked: [{ tasks: [approved], scheduledMaintenance: { kitSeparation: { status: 'SEPARATED' } } }] }));
    expect(g.canRelease).toBe(false);
    expect(g.blockingReasons).toEqual([KIT_REASON]);
  });

  it('a recusa chega a quem tenta liberar', async () => {
    const { svc, prisma } = build({ origin: ready('SEPARATED') });
    jest.restoreAllMocks();
    await expect(svc.release(WO_ID, ACTOR, 'MANUTENCAO' as never)).rejects.toThrow(KIT_REASON);
    expect(prisma.workOrder.update).not.toHaveBeenCalled();
  });
});

describe('Inspeção reprovada no serviço da preventiva encaixada', () => {
  it('a ligada e a OS que segura o carro voltam para execução, sem o encerramento técnico', async () => {
    const { svc, prisma } = build({
      origin: { status: WorkOrderStatus.TECH_CLOSED },
      others: { [PREVENTIVE_WO]: { id: PREVENTIVE_WO, type: 'PREVENTIVE', status: WorkOrderStatus.TECH_CLOSED, vehicleId: CAR, signalledAt: null, eventId: null, originWorkOrderId: WO_ID } },
      task: { id: 't1', workOrderId: PREVENTIVE_WO, status: 'DONE' },
    });
    await svc.inspect('t1', { result: 'REJECTED', reasonCodeId: 'r1', measurements: [] } as never, ACTOR);
    expect(prisma.workOrder.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [PREVENTIVE_WO, WO_ID] } },
      data: { status: WorkOrderStatus.IN_PROGRESS, techClosedAt: null },
    });
    expect(prisma.workOrderTask.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 't1' }, data: expect.objectContaining({ status: 'PENDING' }) }));
  });
});
