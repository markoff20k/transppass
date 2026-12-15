import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { cancelWorkOrderSchema, enterWorkOrderSchema } from '@app/shared';
import { WorkOrdersService } from './work-orders.service';
import { QueueService } from '../queue/queue.service';
import { DowntimeService } from '../common/downtime.service';

const CAR = '22222222-2222-4222-8222-222222222222';
const WO_ID = '44444444-4444-4444-8444-444444444444';
const TARGET_ID = '55555555-5555-4555-8555-555555555555';
const ACTOR = '88888888-8888-4888-8888-888888888888';
const SIGNALLED_AT = new Date('2026-11-30T12:00:00.000Z');

type Row = Record<string, unknown>;

/** O que a OS sinalizada encontra na hora da entrada, do cancelamento ou da incorporação. */
interface Scene {
  /** A OS sinalizada; null é a OS que não existe. */
  workOrder?: Row | null;
  vehicleActive?: boolean;
  /** A OS que já segura o carro na garagem. */
  holding?: Row | null;
  /** Evento do carro ainda sem destino (triagem ou atendimento na rua). */
  openEvent?: Row | null;
  /** Pedidos de material da OS sinalizada já dados como peça em falta. */
  missingParts?: number;
  /** Os serviços ainda vivos da OS sinalizada. */
  tasks?: Row[];
  /** Quantos serviços a OS que recebe já tem. */
  targetTaskCount?: number;
  /** Pedidos em falta na OS que recebe, depois de receber os serviços. */
  targetMissingParts?: number;
  /** A sub-OS que se tenta executar. */
  task?: Row | null;
  /** A entrada da OS na fila. */
  queueEntry?: Row | null;
}

/** Prisma de mentira com as OS em memória: o que uma ação grava, a leitura seguinte encontra. */
function build(scene: Scene = {}) {
  const signalled: Row | null =
    scene.workOrder === null
      ? null
      : {
          id: WO_ID,
          code: 'OS-2026-000042',
          status: 'AWAITING_ENTRY',
          vehicleId: CAR,
          openedAt: SIGNALLED_AT,
          signalledAt: SIGNALLED_AT,
          estimatedCompletionAt: null,
          vehicle: { code: '1234' },
          ...scene.workOrder,
        };
  const holding: Row | null = scene.holding
    ? { id: TARGET_ID, code: 'OS-2026-000040', status: 'IN_PROGRESS', vehicleId: CAR, ...scene.holding }
    : null;
  const byId = (id: string) => (id === WO_ID ? signalled : id === TARGET_ID ? holding : null);

  // A ordem em que as coisas acontecem dentro da transação.
  const steps: string[] = [];
  const models = {
    vehicle: {
      findUnique: jest.fn().mockResolvedValue({ isActive: scene.vehicleActive ?? true }),
      update: jest.fn().mockResolvedValue({}),
    },
    workOrder: {
      findUnique: jest.fn().mockImplementation(({ where }: { where: { id: string } }) => {
        steps.push('read');
        return Promise.resolve(byId(where.id));
      }),
      findFirst: jest.fn().mockImplementation(() => Promise.resolve(holding)),
      update: jest.fn().mockImplementation(({ where, data }: { where: { id: string }; data: Row }) => {
        const row = byId(where.id);
        Object.assign(row ?? {}, data);
        return Promise.resolve(row ?? {});
      }),
    },
    failureEvent: { findFirst: jest.fn().mockResolvedValue(scene.openEvent ?? null) },
    materialRequest: {
      count: jest.fn().mockImplementation(({ where }: { where: { workOrderId?: string } }) =>
        Promise.resolve(where.workOrderId === TARGET_ID ? (scene.targetMissingParts ?? 0) : (scene.missingParts ?? 0)),
      ),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      // Peças pedidas na triagem que passam para a OS ao iniciar: nenhuma nestes cenários.
      findMany: jest.fn().mockResolvedValue([]),
    },
    partWaiting: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    workOrderTask: {
      findUnique: jest.fn().mockResolvedValue(scene.task ?? null),
      findMany: jest.fn().mockResolvedValue(scene.tasks ?? [{ id: 't1', code: 'S01' }]),
      count: jest.fn().mockResolvedValue(scene.targetTaskCount ?? 2),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    taskChecklistItem: { count: jest.fn().mockResolvedValue(0) },
    downtimeSegment: {
      findFirst: jest.fn().mockResolvedValue({ id: 'seg1', cause: 'EXECUTION', startedAt: new Date(Date.now() - 600_000) }),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    queueEntry: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(scene.queueEntry ?? null),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: 'q1' }),
    },
  };
  const prisma = {
    ...models,
    $transaction: jest.fn(),
    $queryRaw: jest.fn().mockImplementation(() => {
      steps.push('lock');
      return Promise.resolve([{ id: CAR }]);
    }),
  };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const queue = new QueueService(prisma as never, audit as never, {} as never);
  const downtime = new DowntimeService(prisma as never);
  const svc = new WorkOrdersService(prisma as never, audit as never, downtime, {} as never, queue, {} as never);
  const findOne = jest.spyOn(svc, 'findOne').mockImplementation((id: string) => Promise.resolve({ id } as never));
  return { svc, prisma: models, lock: prisma.$queryRaw, audit, steps, signalled, holding, findOne };
}

/** A previsão que a tela "Dar entrada na garagem" manda, pelo mesmo schema da rota. */
const forecast = (hoursFromNow = 4) =>
  enterWorkOrderSchema.parse({ estimatedCompletionAt: new Date(Date.now() + hoursFromNow * 3_600_000).toISOString() });

const reason = (text = 'Serviço feito na revisão da semana') => cancelWorkOrderSchema.parse({ reason: text });

describe('Iniciar a atuação', () => {
  it('a previsão de conclusão é obrigatória', () => {
    expect(enterWorkOrderSchema.safeParse({}).success).toBe(false);
  });

  it('a OS entra na oficina (abertura, previsão e fila), mas o carro não conta como parado', async () => {
    const { svc, prisma, signalled, audit } = build();
    const input = forecast();
    const before = Date.now();
    await svc.enter(WO_ID, input, ACTOR);

    const data = prisma.workOrder.update.mock.calls[0][0].data as Row;
    expect(data.status).toBe('OPEN');
    expect(data.estimatedCompletionAt).toEqual(input.estimatedCompletionAt);
    // A abertura passa a ser a entrada; o momento do sinal fica em signalledAt.
    expect((data.openedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    expect(data.signalledAt).toBeUndefined();
    expect(signalled?.signalledAt).toBe(SIGNALLED_AT);

    // OS aberta à mão: sem relógio de indisponibilidade, em etapa nenhuma.
    expect(prisma.downtimeSegment.create).not.toHaveBeenCalled();
    expect(prisma.queueEntry.create.mock.calls[0][0].data).toMatchObject({
      vehicleId: CAR,
      workOrderId: WO_ID,
      position: 1,
      // OS manual: atrás de socorro/PAM (40) e do corretivo comum (30), seja corretiva ou preventiva.
      criticality: 20,
      isFastTrack: false,
    });
    // O carro pode estar no estacionamento ou rodando: o status dele não muda.
    expect(prisma.vehicle.update).not.toHaveBeenCalled();

    expect(audit.write.mock.calls[0][0]).toMatchObject({
      action: 'workOrder.enter',
      entityId: WO_ID,
      before: { status: 'AWAITING_ENTRY', signalledAt: SIGNALLED_AT },
      after: { status: 'OPEN', estimatedCompletionAt: input.estimatedCompletionAt },
    });
  });

  it('trava o carro antes de conferir a OS: duas entradas no mesmo carro se enfileiram', async () => {
    const { svc, steps, prisma } = build();
    await svc.enter(WO_ID, forecast(), ACTOR);
    // Uma leitura só para achar o carro, a trava, e só então a OS que vale.
    expect(steps.slice(0, 3)).toEqual(['read', 'lock', 'read']);
    expect(prisma.workOrder.findUnique.mock.calls[0][0].select).toEqual({ vehicleId: true });
  });

  it('com peça já dada como em falta, a OS entra aguardando peça, sem parar o carro', async () => {
    const { svc, prisma } = build({ missingParts: 1 });
    await svc.enter(WO_ID, forecast(), ACTOR);

    expect(prisma.workOrder.update.mock.calls[0][0].data.status).toBe('WAITING_PART');
    expect(prisma.downtimeSegment.create).not.toHaveBeenCalled();
    expect(prisma.vehicle.update).not.toHaveBeenCalled();
    expect(prisma.materialRequest.count).toHaveBeenCalledWith({ where: { workOrderId: WO_ID, status: 'WAITING_PART' } });
  });

  it('recusa previsão que já passou, sem tocar em nada', async () => {
    const { svc, prisma, lock } = build();
    await expect(svc.enter(WO_ID, forecast(-1), ACTOR)).rejects.toThrow('A previsão de conclusão precisa ser depois de agora');
    expect(lock).not.toHaveBeenCalled();
    expect(prisma.workOrder.update).not.toHaveBeenCalled();
  });

  it('carro que já está em manutenção por outra OS: a OS se junta a ela, sem segundo relógio', async () => {
    const { svc, prisma } = build({ holding: { status: 'IN_PROGRESS' } });
    await expect(svc.enter(WO_ID, forecast(), ACTOR)).rejects.toThrow(
      'O carro já está em manutenção pela OS-2026-000040: junte esta OS a ela',
    );
    expect(prisma.workOrder.update).not.toHaveBeenCalled();
    expect(prisma.downtimeSegment.create).not.toHaveBeenCalled();
    expect(prisma.queueEntry.create).not.toHaveBeenCalled();
    expect(prisma.vehicle.update).not.toHaveBeenCalled();
    // Quem segura o carro é a OS que já deu entrada: a sinalizada não conta, nem a ligada a outra
    // (limpeza, preventiva encaixada), que nunca é a que segura o carro.
    expect(prisma.workOrder.findFirst.mock.calls[0][0].where).toEqual({
      vehicleId: CAR,
      status: { notIn: ['RELEASED', 'CANCELLED', 'AWAITING_ENTRY'] },
      originWorkOrderId: null,
    });
  });

  it('OS da garagem já encerrada tecnicamente: espera a liberação dela', async () => {
    const { svc } = build({ holding: { status: 'IN_CLEANING' } });
    await expect(svc.enter(WO_ID, forecast(), ACTOR)).rejects.toThrow(
      'O carro já está em manutenção pela OS-2026-000040, que não recebe mais serviço: aguarde a liberação dela',
    );
  });

  it('evento do carro sem destino: quem traz o carro é a triagem ou o desfecho do atendimento', async () => {
    const triage = build({ openEvent: { code: 'EV-2026-000310', status: 'AWAITING_TRIAGE' } });
    await expect(triage.svc.enter(WO_ID, forecast(), ACTOR)).rejects.toThrow(
      'O carro tem o evento EV-2026-000310 aguardando triagem: é a triagem que traz o carro para a garagem',
    );
    const field = build({ openEvent: { code: 'EV-2026-000311', status: 'FIELD_SERVICE' } });
    await expect(field.svc.enter(WO_ID, forecast(), ACTOR)).rejects.toThrow(
      'O carro tem o evento EV-2026-000311 em atendimento na rua: a atuação começa depois do desfecho do atendimento',
    );
    expect(triage.prisma.workOrder.update).not.toHaveBeenCalled();
    expect(field.prisma.workOrder.update).not.toHaveBeenCalled();
  });

  it('carro inativo não dá entrada', async () => {
    const { svc, prisma } = build({ vehicleActive: false });
    await expect(svc.enter(WO_ID, forecast(), ACTOR)).rejects.toThrow('Carro inativo não recebe atuação');
    expect(prisma.workOrder.update).not.toHaveBeenCalled();
  });

  it('a segunda entrada na mesma OS é recusada', async () => {
    const { svc, prisma } = build();
    await svc.enter(WO_ID, forecast(), ACTOR);
    await expect(svc.enter(WO_ID, forecast(), ACTOR)).rejects.toThrow('A atuação desta OS já começou');
    expect(prisma.queueEntry.create).toHaveBeenCalledTimes(1);
  });

  it('OS cancelada não dá entrada; OS que não existe: 404', async () => {
    const cancelled = build({ workOrder: { status: 'CANCELLED' } });
    await expect(cancelled.svc.enter(WO_ID, forecast(), ACTOR)).rejects.toThrow('Esta OS foi cancelada');
    const missing = build({ workOrder: null });
    await expect(missing.svc.enter(WO_ID, forecast(), ACTOR)).rejects.toThrow(NotFoundException);
    expect(missing.lock).not.toHaveBeenCalled();
  });
});

describe('Cancelar a OS que aguarda atuação', () => {
  it('pede o motivo', () => {
    expect(cancelWorkOrderSchema.safeParse({}).success).toBe(false);
    expect(cancelWorkOrderSchema.safeParse({ reason: ' a ' }).success).toBe(false);
  });

  it('cancela a OS, os serviços e o que foi pedido ao Estoque, guardando o motivo', async () => {
    const { svc, prisma, audit, signalled } = build();
    await svc.cancel(WO_ID, reason(), ACTOR);

    expect(signalled).toMatchObject({ status: 'CANCELLED', cancelReason: 'Serviço feito na revisão da semana' });
    expect(signalled?.cancelledAt).toBeInstanceOf(Date);
    expect(prisma.workOrderTask.updateMany).toHaveBeenCalledWith({
      where: { workOrderId: WO_ID, status: { not: 'CANCELLED' } },
      data: { status: 'CANCELLED' },
    });
    const blocking = { in: ['REQUESTED', 'SEPARATED', 'WAITING_PART'] };
    expect(prisma.materialRequest.updateMany).toHaveBeenCalledWith({
      where: { workOrderId: WO_ID, status: blocking },
      data: { status: 'CANCELLED' },
    });
    // A espera por peça fecha antes de o pedido mudar de status, senão o filtro não a acha mais.
    const waiting = prisma.partWaiting.updateMany.mock.calls[0][0];
    expect(waiting.where).toEqual({ resolvedAt: null, materialRequest: { workOrderId: WO_ID, status: blocking } });
    expect(waiting.data.resolvedAt).toBe(signalled?.cancelledAt);
    expect(prisma.partWaiting.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.materialRequest.updateMany.mock.invocationCallOrder[0] as number,
    );
    expect(audit.write.mock.calls[0][0]).toMatchObject({
      action: 'workOrder.cancel',
      entityId: WO_ID,
      after: { status: 'CANCELLED', reason: 'Serviço feito na revisão da semana' },
    });
  });

  it('o carro nunca parou por ela: nada de relógio, fila ou status do carro', async () => {
    const { svc, prisma, lock } = build();
    await svc.cancel(WO_ID, reason(), ACTOR);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(prisma.downtimeSegment.create).not.toHaveBeenCalled();
    expect(prisma.downtimeSegment.update).not.toHaveBeenCalled();
    expect(prisma.queueEntry.updateMany).not.toHaveBeenCalled();
    expect(prisma.vehicle.update).not.toHaveBeenCalled();
  });

  it('depois do início da atuação não cancela mais: o serviço se encerra pela liberação', async () => {
    const { svc, prisma } = build({ workOrder: { status: 'OPEN' } });
    await expect(svc.cancel(WO_ID, reason(), ACTOR)).rejects.toThrow(
      'A atuação desta OS já começou e ela não pode mais ser cancelada: o serviço se encerra pela liberação',
    );
    expect(prisma.workOrder.update).not.toHaveBeenCalled();
    expect(prisma.workOrderTask.updateMany).not.toHaveBeenCalled();
  });

  it('ficha de evento que saiu para rodar pela Garagem (caixinha O) não se cancela, não se junta e não entra por aqui', async () => {
    const street = { workOrder: { signalledAt: null, eventId: 'ev1' } };
    const out = /saiu para rodar pela Garagem/;
    const cancelled = build(street);
    await expect(cancelled.svc.cancel(WO_ID, reason(), ACTOR)).rejects.toThrow(out);
    expect(cancelled.prisma.workOrder.update).not.toHaveBeenCalled();
    await expect(build({ ...street, holding: {} }).svc.merge(WO_ID, ACTOR)).rejects.toThrow(out);
    await expect(build(street).svc.enter(WO_ID, forecast(), ACTOR)).rejects.toThrow(out);
  });

  it('não cancela duas vezes', async () => {
    const { svc, audit } = build();
    await svc.cancel(WO_ID, reason(), ACTOR);
    await expect(svc.cancel(WO_ID, reason(), ACTOR)).rejects.toThrow('Esta OS foi cancelada');
    expect(audit.write).toHaveBeenCalledTimes(1);
  });
});

describe('Executar junto com a OS que já segura o carro', () => {
  it('os serviços mudam de OS com a numeração seguinte, e a sinalizada aponta para onde foi', async () => {
    const { svc, prisma, audit, signalled, holding, findOne } = build({
      holding: { status: 'IN_PROGRESS' },
      tasks: [
        { id: 't1', code: 'S01' },
        { id: 't2', code: 'S02' },
      ],
      targetTaskCount: 3,
    });
    const result = await svc.merge(WO_ID, ACTOR);

    expect(prisma.workOrderTask.update.mock.calls.map((c) => c[0])).toEqual([
      { where: { id: 't1' }, data: { workOrderId: TARGET_ID, code: 'S04' } },
      { where: { id: 't2' }, data: { workOrderId: TARGET_ID, code: 'S05' } },
    ]);
    // Só os serviços vivos vão; o pedido de material acompanha o serviço.
    expect(prisma.workOrderTask.findMany.mock.calls[0][0].where).toEqual({ workOrderId: WO_ID, status: { not: 'CANCELLED' } });
    expect(prisma.materialRequest.updateMany).toHaveBeenCalledWith({
      where: { workOrderId: WO_ID, workOrderTaskId: { in: ['t1', 't2'] } },
      data: { workOrderId: TARGET_ID },
    });

    expect(signalled).toMatchObject({ status: 'CANCELLED', cancelReason: 'Incorporada à OS-2026-000040' });
    expect(signalled?.cancelledAt).toBeInstanceOf(Date);
    // A OS que recebe segue como estava: mesmo status, mesmo relógio, mesmo lugar na fila.
    expect(holding?.status).toBe('IN_PROGRESS');
    expect(prisma.downtimeSegment.create).not.toHaveBeenCalled();
    expect(prisma.queueEntry.create).not.toHaveBeenCalled();
    expect(prisma.vehicle.update).not.toHaveBeenCalled();

    expect(audit.write.mock.calls[0][0]).toMatchObject({
      action: 'workOrder.merge',
      entityId: WO_ID,
      after: {
        status: 'CANCELLED',
        intoWorkOrderId: TARGET_ID,
        intoWorkOrderCode: 'OS-2026-000040',
        tasks: [
          { from: 'S01', to: 'S04' },
          { from: 'S02', to: 'S05' },
        ],
      },
    });
    // A tela segue para a OS que recebeu os serviços.
    expect(findOne).toHaveBeenCalledWith(TARGET_ID);
    expect(result).toEqual({ id: TARGET_ID });
  });

  it('serviço que chega com peça em falta segura a OS que o recebe', async () => {
    const { svc, prisma, holding } = build({ holding: { status: 'IN_PROGRESS' }, targetMissingParts: 1 });
    await svc.merge(WO_ID, ACTOR);

    expect(holding?.status).toBe('WAITING_PART');
    // O relógio é o mesmo: fecha a execução e abre a espera por material.
    expect(prisma.downtimeSegment.update.mock.calls[0][0].where).toEqual({ id: 'seg1' });
    expect(prisma.downtimeSegment.create.mock.calls[0][0].data).toMatchObject({ workOrderId: TARGET_ID, cause: 'MATERIAL' });
    expect(prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: CAR }, data: { status: 'AWAITING_PART' } });
  });

  it('OS aberta à mão em atuação recebe o serviço com peça em falta sem relógio nem carro parado', async () => {
    const { svc, prisma, holding } = build({ holding: { status: 'IN_PROGRESS', signalledAt: SIGNALLED_AT }, targetMissingParts: 1 });
    await svc.merge(WO_ID, ACTOR);

    expect(holding?.status).toBe('WAITING_PART');
    expect(prisma.downtimeSegment.create).not.toHaveBeenCalled();
    expect(prisma.downtimeSegment.update).not.toHaveBeenCalled();
    expect(prisma.vehicle.update).not.toHaveBeenCalled();
  });

  it('OS que já aguardava peça recebe o serviço sem trocar a causa do relógio', async () => {
    const { svc, prisma } = build({ holding: { status: 'WAITING_PART' }, targetMissingParts: 2 });
    await svc.merge(WO_ID, ACTOR);
    expect(prisma.downtimeSegment.create).not.toHaveBeenCalled();
    expect(prisma.vehicle.update).not.toHaveBeenCalled();
  });

  it('sem OS em atuação, o caminho é iniciar a atuação nesta', async () => {
    const { svc, prisma } = build();
    await expect(svc.merge(WO_ID, ACTOR)).rejects.toThrow('O carro não tem OS em atuação: inicie a atuação nesta OS');
    expect(prisma.workOrderTask.update).not.toHaveBeenCalled();
    expect(prisma.workOrder.update).not.toHaveBeenCalled();
  });

  it('OS já encerrada tecnicamente não recebe mais serviço', async () => {
    const { svc, prisma } = build({ holding: { status: 'TECH_CLOSED' } });
    await expect(svc.merge(WO_ID, ACTOR)).rejects.toThrow('A OS-2026-000040 já foi encerrada tecnicamente e não recebe mais serviço');
    expect(prisma.workOrderTask.update).not.toHaveBeenCalled();
  });

  it('só a OS que ainda aguarda atuação se junta a outra', async () => {
    const { svc } = build({ workOrder: { status: 'IN_PROGRESS' }, holding: { status: 'IN_PROGRESS' } });
    await expect(svc.merge(WO_ID, ACTOR)).rejects.toThrow('A atuação desta OS já começou');
  });

  it('com a OS aberta à mão e a da preventiva juntas no carro, a junção e a entrada leem a que segura o carro', async () => {
    // A de evento ou preventiva (signalledAt vazio) vem antes da aberta à mão; depois, a mais recente.
    const holdingFirst = [{ signalledAt: { sort: 'asc', nulls: 'first' } }, { openedAt: 'desc' }];
    const merged = build({ holding: { status: 'IN_PROGRESS' } });
    await merged.svc.merge(WO_ID, ACTOR);
    expect(merged.prisma.workOrder.findFirst.mock.calls[0][0].orderBy).toEqual(holdingFirst);

    const entered = build({ holding: { status: 'IN_PROGRESS', signalledAt: null } });
    await expect(entered.svc.enter(WO_ID, forecast(), ACTOR)).rejects.toThrow('O carro já está em manutenção pela OS-2026-000040: junte esta OS a ela');
    expect(entered.prisma.workOrder.findFirst.mock.calls[0][0].orderBy).toEqual(holdingFirst);
  });
});

describe('OS em execução com o carro ainda na fila', () => {
  // A peça chegou para a OS que entrou aguardando peça, antes do conserto: OS em
  // execução, carro esperando na fila até a liberação.
  const stuck = { workOrder: { status: 'IN_PROGRESS' }, queueEntry: { id: 'q1', status: 'WAITING' } };
  const task = { id: 't1', workOrderId: WO_ID, status: 'PENDING', startedAt: null, assignedToId: null };

  it('iniciar a OS de evento tira o carro da fila e o põe em serviço', async () => {
    const { svc, prisma } = build({ ...stuck, workOrder: { status: 'IN_PROGRESS', signalledAt: null, eventId: 'ev1' } });
    await svc.start(WO_ID, ACTOR);
    expect(prisma.queueEntry.update.mock.calls[0][0]).toMatchObject({ where: { id: 'q1' }, data: { status: 'IN_SERVICE' } });
    expect(prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: CAR }, data: { status: 'IN_MAINTENANCE' } });
  });

  it('iniciar a OS aberta à mão anda a fila, mas não mexe no carro nem no relógio', async () => {
    const { svc, prisma } = build(stuck);
    await svc.start(WO_ID, ACTOR);
    expect(prisma.queueEntry.update.mock.calls[0][0]).toMatchObject({ where: { id: 'q1' }, data: { status: 'IN_SERVICE' } });
    expect(prisma.workOrder.update.mock.calls[0][0].data).toEqual({ status: 'IN_PROGRESS' });
    expect(prisma.vehicle.update).not.toHaveBeenCalled();
    expect(prisma.downtimeSegment.create).not.toHaveBeenCalled();
    expect(prisma.downtimeSegment.update).not.toHaveBeenCalled();
  });

  it('iniciar um serviço também tira o carro da fila', async () => {
    const { svc, prisma } = build({ ...stuck, task });
    await svc.startTask('t1', ACTOR);
    expect(prisma.queueEntry.update.mock.calls[0][0]).toMatchObject({ where: { id: 'q1' }, data: { status: 'IN_SERVICE' } });
  });

  it('o retrabalho (serviço reprovado, pendente com início) ganha um início novo; o serviço já em execução mantém o seu', async () => {
    const serving = { workOrder: { status: 'IN_PROGRESS' }, queueEntry: { id: 'q1', status: 'IN_SERVICE' } };
    const first = new Date('2026-12-06T11:00:00.000Z');
    const rework = build({ ...serving, task: { id: 't1', workOrderId: WO_ID, status: 'PENDING', reopenedCount: 1, startedAt: first, assignedToId: ACTOR } });
    await rework.svc.startTask('t1', ACTOR);
    const restarted = rework.prisma.workOrderTask.update.mock.calls[0][0].data.startedAt as Date;
    expect(restarted.getTime()).toBeGreaterThan(Date.now() - 60_000);
    const running = build({ ...serving, task: { id: 't1', workOrderId: WO_ID, status: 'IN_PROGRESS', reopenedCount: 0, startedAt: first, assignedToId: ACTOR } });
    await running.svc.startTask('t1', ACTOR);
    expect(running.prisma.workOrderTask.update.mock.calls[0][0].data.startedAt).toBe(first);
  });

  it('com o carro já em atendimento, iniciar a OS de novo é recusado e o serviço não mexe na fila', async () => {
    const serving = { workOrder: { status: 'IN_PROGRESS' }, queueEntry: { id: 'q1', status: 'IN_SERVICE' } };
    const a = build(serving);
    await expect(a.svc.start(WO_ID, ACTOR)).rejects.toThrow('A OS já está em atendimento');
    const b = build({ ...serving, task });
    await b.svc.startTask('t1', ACTOR);
    expect(b.prisma.queueEntry.update).not.toHaveBeenCalled();
  });
});

describe('Serviço da preventiva encaixada (OS ligada à que segura o carro)', () => {
  // A OS do serviço é a Preventiva ligada (WO_ID); a de origem (TARGET_ID) segura o carro, a fila e o relógio.
  const linked = { status: 'OPEN', signalledAt: null, eventId: null, type: 'PREVENTIVE', originWorkOrderId: TARGET_ID };
  const task = { id: 't1', workOrderId: WO_ID, status: 'PENDING', startedAt: null, assignedToId: null };

  it('com a origem ainda aberta: a origem entra em execução (carro em serviço) e a ligada passa a em execução', async () => {
    const { svc, prisma, signalled, holding, findOne } = build({ workOrder: linked, holding: { status: 'OPEN', signalledAt: null, eventId: 'ev1' }, task });
    await svc.startTask('t1', ACTOR);
    expect(prisma.workOrder.update).toHaveBeenCalledWith({ where: { id: WO_ID }, data: { status: 'IN_PROGRESS' } });
    expect(prisma.workOrder.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: TARGET_ID }, data: { status: 'IN_PROGRESS' } }));
    expect(signalled!.status).toBe('IN_PROGRESS');
    expect(holding!.status).toBe('IN_PROGRESS');
    // O carro anda pela origem; o relógio da ligada não existe.
    expect(prisma.vehicle.update).toHaveBeenCalledWith({ where: { id: CAR }, data: { status: 'IN_MAINTENANCE' } });
    expect(prisma.downtimeSegment.create.mock.calls.every((c) => c[0].data.workOrderId !== WO_ID)).toBe(true);
    expect(prisma.workOrderTask.update.mock.calls[0][0]).toMatchObject({ where: { id: 't1' }, data: { status: 'IN_PROGRESS', assignedToId: ACTOR } });
    expect(findOne).toHaveBeenCalledWith(WO_ID);
  });

  it('com a origem já em execução: só a ligada muda, a origem e o carro ficam como estão', async () => {
    const { svc, prisma, signalled } = build({
      workOrder: linked,
      holding: { status: 'IN_PROGRESS', signalledAt: null, eventId: 'ev1' },
      task,
      queueEntry: { id: 'q1', status: 'IN_SERVICE' },
    });
    await svc.startTask('t1', ACTOR);
    expect(signalled!.status).toBe('IN_PROGRESS');
    expect(prisma.workOrder.update).toHaveBeenCalledTimes(1);
    expect(prisma.vehicle.update).not.toHaveBeenCalled();
    expect(prisma.queueEntry.update).not.toHaveBeenCalled();
  });

  it('a ligada já em execução não é regravada', async () => {
    const { svc, prisma } = build({ workOrder: { ...linked, status: 'IN_PROGRESS' }, holding: { status: 'IN_PROGRESS', signalledAt: null, eventId: 'ev1' }, task });
    await svc.startTask('t1', ACTOR);
    expect(prisma.workOrder.update).not.toHaveBeenCalled();
  });
});

describe('Concluir serviço com peça a retirar', () => {
  it('só o pedido que segura o serviço impede a conclusão', async () => {
    const task = { id: 't1', workOrderId: WO_ID, status: 'IN_PROGRESS', startedAt: new Date(), assignedToId: ACTOR };
    const { svc, prisma } = build({ workOrder: { status: 'IN_PROGRESS' }, task });
    await svc.finishTask('t1', {} as never, ACTOR);
    expect(prisma.materialRequest.count.mock.calls[0][0].where).toEqual({
      workOrderTaskId: 't1',
      blocksTask: true,
      status: { in: ['REQUESTED', 'SEPARATED', 'WAITING_PART'] },
    });
    expect(prisma.workOrderTask.update.mock.calls[0][0].data.status).toBe('DONE');
  });
});

describe('A OS que só sinaliza não é executada', () => {
  const REFUSAL = 'Inicie a atuação antes: esta OS ainda só sinaliza o serviço';
  const task = { id: 't1', workOrderId: WO_ID, status: 'PENDING', startedAt: null, assignedToId: null };

  it('não inicia a OS nem a sub-OS', async () => {
    const { svc, prisma } = build({ task });
    await expect(svc.start(WO_ID, ACTOR)).rejects.toThrow(REFUSAL);
    await expect(svc.startTask('t1', ACTOR)).rejects.toThrow(REFUSAL);
    expect(prisma.workOrderTask.update).not.toHaveBeenCalled();
    expect(prisma.downtimeSegment.create).not.toHaveBeenCalled();
  });

  it('não finaliza sub-OS', async () => {
    const { svc, prisma } = build({ task });
    await expect(svc.finishTask('t1', {} as never, ACTOR)).rejects.toThrow(REFUSAL);
    expect(prisma.workOrderTask.update).not.toHaveBeenCalled();
  });

  it('não encerra tecnicamente, não muda previsão e não libera', async () => {
    const { svc, prisma } = build();
    await expect(svc.techClose(WO_ID, ACTOR)).rejects.toThrow(REFUSAL);
    await expect(svc.updateEstimate(WO_ID, { estimatedCompletionAt: new Date(), reason: 'x' } as never, ACTOR)).rejects.toThrow(REFUSAL);
    await expect(svc.release(WO_ID, ACTOR, UserRole.MANUTENCAO)).rejects.toThrow(REFUSAL);
    expect(prisma.workOrder.update).not.toHaveBeenCalled();
  });
});
