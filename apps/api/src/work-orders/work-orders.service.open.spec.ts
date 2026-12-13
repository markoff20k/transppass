import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { openWorkOrderSchema, type OpenWorkOrderInput } from '@app/shared';
import { WorkOrdersService } from './work-orders.service';
import { QueueService } from '../queue/queue.service';
import { DowntimeService } from '../common/downtime.service';

const CAR = '22222222-2222-4222-8222-222222222222';
const WO_ID = '44444444-4444-4444-8444-444444444444';
const OPEN_WO_ID = '55555555-5555-4555-8555-555555555555';
const MEC = '66666666-6666-4666-8666-666666666666';
const ELE = '77777777-7777-4777-8777-777777777777';
const ACTOR = '88888888-8888-4888-8888-888888888888';
const PLAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TASK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BRAKES = 'Verificar espessura de lonas/pastilhas e curso das catracas de freio';

type Row = Record<string, unknown>;

/** O que o carro tem por trás na hora da abertura; cada teste muda o que precisa. */
interface Scene {
  vehicle?: Row | null;
  /** As OS do carro ainda não liberadas, na garagem ou aguardando entrada. */
  openWorkOrders?: Row[];
  openSchedule?: Row | null;
  specialties?: Row[];
  /** A tarefa do cadastro que o formulário escolheu. */
  task?: Row | null;
  plans?: Row[];
  /** As tarefas do plano, como o banco devolve: repetidas a cada pacote. */
  planTasks?: Row[];
}

/** Prisma de mentira: a transação roda com o próprio dublê; só o que a abertura chama. */
function build(scene: Scene = {}) {
  const vehicle =
    scene.vehicle === undefined
      ? { id: CAR, code: '1234', isActive: true, technology: 'DIESEL', model: 'O500U', manufacturer: 'Mercedes-Benz' }
      : scene.vehicle;
  const task =
    scene.task === undefined
      ? { id: TASK, code: 'I05', description: BRAKES, specialtyId: MEC, package: { plan: { isActive: true, technology: 'DIESEL' } } }
      : scene.task;
  const specialties = scene.specialties ?? [
    { id: ELE, code: 'ELE' },
    { id: MEC, code: 'MEC' },
  ];
  const models = {
    vehicle: { findUnique: jest.fn().mockResolvedValue(vehicle), update: jest.fn().mockResolvedValue({}) },
    workOrder: {
      // Só a sequência do código procura a última OS.
      findFirst: jest.fn().mockResolvedValue({ code: `OS-${new Date().getFullYear()}-000041` }),
      findMany: jest.fn().mockResolvedValue(scene.openWorkOrders ?? []),
      create: jest.fn().mockImplementation(({ data }: { data: Row }) => Promise.resolve({ id: WO_ID, ...data })),
      update: jest.fn().mockResolvedValue({}),
    },
    failureEvent: { findFirst: jest.fn().mockResolvedValue(null) },
    scheduledMaintenance: { findFirst: jest.fn().mockResolvedValue(scene.openSchedule ?? null) },
    specialty: {
      findUnique: jest.fn().mockImplementation(({ where }: { where: { id?: string; code?: string } }) =>
        Promise.resolve(specialties.find((s) => (where.id ? s.id === where.id : s.code === where.code)) ?? null),
      ),
      findFirst: jest.fn().mockImplementation(() => Promise.resolve(specialties[0] ?? null)),
    },
    maintenancePlan: {
      findMany: jest.fn().mockResolvedValue(scene.plans ?? [{ id: PLAN, technology: 'DIESEL', vehicleModel: 'O500U', manufacturer: null }]),
    },
    maintenanceTask: {
      findUnique: jest.fn().mockResolvedValue(task),
      findMany: jest.fn().mockResolvedValue(scene.planTasks ?? []),
    },
    workOrderTask: { create: jest.fn().mockResolvedValue({}) },
    downtimeSegment: { create: jest.fn().mockResolvedValue({}) },
    queueEntry: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: 'q1' }),
    },
  };
  const prisma = { ...models, $transaction: jest.fn(), $queryRaw: jest.fn().mockResolvedValue([{ id: CAR }]) };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const queue = new QueueService(prisma as never, audit as never, {} as never);
  const downtime = new DowntimeService(prisma as never);
  const svc = new WorkOrdersService(prisma as never, audit as never, downtime, {} as never, queue, {} as never);
  jest.spyOn(svc, 'findOne').mockResolvedValue({ id: WO_ID } as never);
  return { svc, prisma: models, lock: prisma.$queryRaw, audit };
}

/** O corpo do formulário "Nova OS", passado pelo mesmo schema da rota. */
function body(overrides: Row = {}): OpenWorkOrderInput {
  return openWorkOrderSchema.parse({ vehicleId: CAR, maintenanceTaskId: TASK, ...overrides });
}

/** O mesmo formulário com o serviço digitado, fora do cadastro. */
function typed(description: string, overrides: Row = {}): OpenWorkOrderInput {
  return openWorkOrderSchema.parse({ vehicleId: CAR, description, ...overrides });
}

const created = (prisma: ReturnType<typeof build>['prisma']) => prisma.workOrder.create.mock.calls[0][0].data as Row;

describe('Nova OS: o formulário', () => {
  it('nasce corretiva quando a tela não diz outra coisa', () => {
    expect(body().type).toBe('CORRECTIVE');
  });

  it('o serviço é a tarefa do cadastro ou o texto digitado: um dos dois', () => {
    const base = { vehicleId: CAR };
    expect(openWorkOrderSchema.safeParse({ ...base, maintenanceTaskId: TASK }).success).toBe(true);
    expect(openWorkOrderSchema.safeParse({ ...base, description: 'Trocar a lona do freio traseiro' }).success).toBe(true);
    expect(openWorkOrderSchema.safeParse(base).success).toBe(false);
    expect(openWorkOrderSchema.safeParse({ ...base, description: '  ' }).success).toBe(false);
    expect(openWorkOrderSchema.safeParse({ ...base, maintenanceTaskId: TASK, description: 'Trocar a lona' }).success).toBe(false);
    expect(openWorkOrderSchema.safeParse({ ...base, maintenanceTaskId: 'lona do freio' }).success).toBe(false);
  });

  it('não pede previsão de conclusão: ela é do início da atuação', () => {
    const input = body({ estimatedCompletionAt: new Date().toISOString() }) as Row;
    expect(input.estimatedCompletionAt).toBeUndefined();
  });

  it('não aceita vínculo com evento nem com parada programada', () => {
    const input = body({ eventId: OPEN_WO_ID, scheduledMaintenanceId: OPEN_WO_ID }) as Row;
    expect(input.eventId).toBeUndefined();
    expect(input.scheduledMaintenanceId).toBeUndefined();
  });
});

describe('Nova OS: a abertura', () => {
  it('só sinaliza: nasce aguardando atuação, com a tarefa do cadastro como S01, sem previsão', async () => {
    const { svc, prisma, audit } = build();
    await svc.open(body(), ACTOR);

    const wo = created(prisma);
    expect(wo.code).toBe(`OS-${new Date().getFullYear()}-000042`);
    expect(wo).toMatchObject({ vehicleId: CAR, type: 'CORRECTIVE', status: 'AWAITING_ENTRY', createdById: ACTOR });
    expect(wo.signalledAt).toBeInstanceOf(Date);
    expect(wo.openedAt).toBe(wo.signalledAt);
    expect(wo.estimatedCompletionAt).toBeUndefined();
    expect(wo.eventId).toBeUndefined();
    expect(wo.scheduledMaintenanceId).toBeUndefined();

    expect(prisma.workOrderTask.create).toHaveBeenCalledWith({
      data: { workOrderId: WO_ID, code: 'S01', specialtyId: MEC, description: BRAKES },
    });
    expect(audit.write.mock.calls[0][0]).toMatchObject({
      action: 'workOrder.open',
      entityId: WO_ID,
      after: { manual: true, type: 'CORRECTIVE', status: 'AWAITING_ENTRY', maintenanceTaskId: TASK, maintenanceTaskCode: 'I05', description: BRAKES },
    });
  });

  it('o carro continua rodando: sem relógio, sem fila e sem mexer no status do carro', async () => {
    const { svc, prisma, lock } = build();
    await svc.open(body(), ACTOR);

    expect(prisma.downtimeSegment.create).not.toHaveBeenCalled();
    expect(prisma.queueEntry.create).not.toHaveBeenCalled();
    expect(prisma.queueEntry.updateMany).not.toHaveBeenCalled();
    expect(prisma.vehicle.update).not.toHaveBeenCalled();
    // Nada no carro muda, então a abertura não disputa a trava do carro.
    expect(lock).not.toHaveBeenCalled();
  });

  it('o S01 leva a especialidade do cadastro da tarefa', async () => {
    const { svc, prisma } = build({ task: { id: TASK, code: 'I09', description: 'Verificar baterias e terminais', specialtyId: ELE, package: { plan: { isActive: true, technology: 'DIESEL' } } } });
    await svc.open(body(), ACTOR);
    expect(prisma.workOrderTask.create.mock.calls[0][0].data).toMatchObject({ specialtyId: ELE, description: 'Verificar baterias e terminais' });
  });

  it('tarefa sem especialidade no cadastro: o S01 vai para a mecânica', async () => {
    const { svc, prisma } = build({ task: { id: TASK, code: 'I05', description: BRAKES, specialtyId: null, package: { plan: { isActive: true, technology: 'DIESEL' } } } });
    await svc.open(body(), ACTOR);
    expect(prisma.workOrderTask.create.mock.calls[0][0].data.specialtyId).toBe(MEC);
  });

  it('serviço digitado, fora do cadastro: vale como foi escrito, na mecânica', async () => {
    const { svc, prisma, audit } = build();
    await svc.open(typed('Trocar o retrovisor direito, quebrado na garagem'), ACTOR);

    expect(prisma.maintenanceTask.findUnique).not.toHaveBeenCalled();
    expect(prisma.workOrderTask.create).toHaveBeenCalledWith({
      data: { workOrderId: WO_ID, code: 'S01', specialtyId: MEC, description: 'Trocar o retrovisor direito, quebrado na garagem' },
    });
    const after = audit.write.mock.calls[0][0].after as Row;
    expect(after.description).toBe('Trocar o retrovisor direito, quebrado na garagem');
    expect(after.maintenanceTaskId).toBeUndefined();
  });

  it('serviço digitado sem a mecânica cadastrada: vai para a primeira especialidade', async () => {
    const { svc, prisma } = build({ specialties: [{ id: ELE, code: 'ELE' }] });
    await svc.open(typed('Trocar a lâmpada do itinerário'), ACTOR);
    expect(prisma.workOrderTask.create.mock.calls[0][0].data.specialtyId).toBe(ELE);
  });

  it('sem nenhuma especialidade cadastrada, pede o cadastro antes', async () => {
    const { svc, prisma } = build({ specialties: [] });
    await expect(svc.open(typed('Trocar a lâmpada do itinerário'), ACTOR)).rejects.toThrow('Cadastre uma especialidade antes de abrir a OS');
    expect(prisma.workOrder.create).not.toHaveBeenCalled();
  });

  it('recusa tarefa que não está no cadastro', async () => {
    const { svc, prisma } = build({ task: null });
    await expect(svc.open(body(), ACTOR)).rejects.toThrow('Tarefa não encontrada no cadastro');
    expect(prisma.workOrder.create).not.toHaveBeenCalled();
  });

  it('recusa tarefa de plano inativo ou de outra tecnologia', async () => {
    const of = (plan: Row) => build({ task: { id: TASK, code: 'I05', description: BRAKES, specialtyId: MEC, package: { plan } } });
    const inactive = of({ isActive: false, technology: 'DIESEL' });
    await expect(inactive.svc.open(body(), ACTOR)).rejects.toThrow('A tarefa escolhida não é do plano deste carro');
    const electric = of({ isActive: true, technology: 'EBUS' });
    await expect(electric.svc.open(body(), ACTOR)).rejects.toThrow('A tarefa escolhida não é do plano deste carro');
    expect(inactive.prisma.workOrder.create).not.toHaveBeenCalled();
    expect(electric.prisma.workOrder.create).not.toHaveBeenCalled();
  });

  it('abre sempre na oficina própria, mesmo que o pedido diga terceiro', async () => {
    const { svc, prisma } = build();
    await svc.open(body({ execution: 'THIRD_PARTY', supplierName: 'Retífica Paulista' }), ACTOR);
    // Sem os campos, vale o padrão da tabela: oficina própria, sem fornecedor.
    expect(created(prisma).execution).toBeUndefined();
    expect(created(prisma).supplierName).toBeUndefined();
  });

  it('a preventiva avulsa também só sinaliza', async () => {
    const { svc, prisma } = build();
    await svc.open(body({ type: 'PREVENTIVE' }), ACTOR);
    expect(created(prisma)).toMatchObject({ type: 'PREVENTIVE', status: 'AWAITING_ENTRY' });
    expect(prisma.queueEntry.create).not.toHaveBeenCalled();
  });

  it('recusa carro que não existe', async () => {
    const { svc } = build({ vehicle: null });
    await expect(svc.open(body(), ACTOR)).rejects.toThrow(NotFoundException);
  });

  it('recusa carro inativo', async () => {
    const { svc, prisma } = build({ vehicle: { id: CAR, code: '1234', isActive: false, technology: 'DIESEL', model: 'O500U', manufacturer: null } });
    await expect(svc.open(body(), ACTOR)).rejects.toThrow('Carro inativo não aceita OS');
    expect(prisma.workOrder.create).not.toHaveBeenCalled();
  });

  it('carro que já tem OS, evento ou parada programada recebe a sinalização do mesmo jeito', async () => {
    const { svc, prisma } = build({
      openWorkOrders: [{ id: OPEN_WO_ID, code: 'OS-2026-000007', status: 'IN_PROGRESS', type: 'CORRECTIVE', tasks: [], event: null, scheduledMaintenance: null }],
      openSchedule: { package: { name: 'Revisão A' } },
    });
    await svc.open(body({ type: 'PREVENTIVE' }), ACTOR);
    expect(prisma.workOrder.create).toHaveBeenCalledTimes(1);
    // A abertura nem pergunta o que o carro já tem: nada disso é trava.
    expect(prisma.workOrder.findMany).not.toHaveBeenCalled();
    expect(prisma.failureEvent.findFirst).not.toHaveBeenCalled();
    expect(prisma.scheduledMaintenance.findFirst).not.toHaveBeenCalled();
  });
});

describe('Nova OS: a consulta antes de abrir', () => {
  it('carro livre: nada impede e nada a avisar', async () => {
    const { svc } = build();
    await expect(svc.openingCheck(CAR)).resolves.toEqual({
      vehicleId: CAR,
      vehicleCode: '1234',
      blocker: null,
      openWorkOrders: [],
      scheduledPreventive: null,
      tasks: [],
    });
  });

  it('devolve as tarefas do plano do carro, uma vez cada, por seção', async () => {
    const row = (id: string, code: string, description: string, section: string | null, specialty = 'Mecânica') => ({
      id, code, description, section, equipmentCondition: null, specialty: { name: specialty },
    });
    const { svc, prisma } = build({
      plans: [
        { id: 'outro', technology: 'DIESEL', vehicleModel: 'OF 1721/E5', manufacturer: null },
        { id: PLAN, technology: 'DIESEL', vehicleModel: 'O500U/E3', manufacturer: null },
      ],
      planTasks: [
        row('t1', 'I01', 'Trocar o óleo e o filtro lubrificante do motor', 'Lubrificação'),
        row('t2', 'I05', BRAKES, 'Freios e Ar'),
        row('t3', 'I02', 'Lavar o chassi', null),
        // A mesma tarefa no pacote seguinte: aparece uma vez só.
        row('t4', 'I01', 'Trocar o óleo e o filtro lubrificante do motor', 'Lubrificação'),
        row('t5', 'I09', 'Verificar baterias e terminais', 'Elétrica', 'Elétrica'),
      ],
    });
    const { tasks } = await svc.openingCheck(CAR);

    expect(tasks.map((t) => t.id)).toEqual(['t5', 't2', 't1', 't3']);
    expect(tasks[0]).toEqual({ id: 't5', code: 'I09', description: 'Verificar baterias e terminais', section: 'Elétrica', specialtyName: 'Elétrica', equipmentCondition: null });
    // Só o plano do modelo do carro, e não todos os planos diesel.
    expect(prisma.maintenanceTask.findMany.mock.calls[0][0].where).toEqual({ package: { planId: { in: [PLAN] } } });
  });

  it('sem plano para o modelo, valem as tarefas dos planos da tecnologia do carro', async () => {
    const { svc, prisma } = build({
      vehicle: { id: CAR, code: '1234', isActive: true, technology: 'DIESEL', model: 'Modelo sem plano', manufacturer: null },
      plans: [
        { id: 'p1', technology: 'DIESEL', vehicleModel: 'OF 1721/E5', manufacturer: null },
        { id: 'p2', technology: 'DIESEL', vehicleModel: 'O500U/E3', manufacturer: null },
      ],
    });
    await svc.openingCheck(CAR);
    expect(prisma.maintenanceTask.findMany.mock.calls[0][0].where).toEqual({ package: { planId: { in: ['p1', 'p2'] } } });
  });

  it('as OS que o carro já tem vêm como aviso, com o motivo de cada uma, e não impedem', async () => {
    const { svc, prisma } = build({
      openWorkOrders: [
        { id: OPEN_WO_ID, code: 'OS-2026-000009', status: 'AWAITING_ENTRY', type: 'CORRECTIVE', event: null, scheduledMaintenance: null, tasks: [{ code: 'S01', description: 'Trocar o retrovisor direito' }] },
        { id: WO_ID, code: 'OS-2026-000007', status: 'IN_PROGRESS', type: 'PREVENTIVE', event: null, scheduledMaintenance: { package: { name: 'Revisão A' } }, tasks: [] },
      ],
    });
    const check = await svc.openingCheck(CAR);

    expect(check.blocker).toBeNull();
    expect(check.openWorkOrders.map((w) => ({ code: w.code, status: w.status }))).toEqual([
      { code: 'OS-2026-000009', status: 'AWAITING_ENTRY' },
      { code: 'OS-2026-000007', status: 'IN_PROGRESS' },
    ]);
    expect(check.openWorkOrders[0]?.reason).toContain('Trocar o retrovisor direito');
    expect(check.openWorkOrders[1]?.reason).toContain('Revisão A');
    // Entram as que seguram o carro e as que aguardam entrada: só liberada e cancelada ficam de fora.
    // A OS ligada (limpeza, preventiva encaixada) aparece dentro da origem, não como aviso próprio.
    const args = prisma.workOrder.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ vehicleId: CAR, status: { notIn: ['RELEASED', 'CANCELLED'] }, originWorkOrderId: null });
    expect(args.orderBy).toEqual({ openedAt: 'desc' });
  });

  it('parada preventiva programada vem como aviso, sem impedir', async () => {
    const { svc } = build({ openSchedule: { package: { name: 'Revisão A' } } });
    const check = await svc.openingCheck(CAR);
    expect(check.blocker).toBeNull();
    expect(check.scheduledPreventive).toContain('Revisão A');
  });

  it('só o carro inativo impede', async () => {
    const { svc } = build({ vehicle: { id: CAR, code: '1234', isActive: false, technology: 'DIESEL', model: 'O500U', manufacturer: null } });
    const check = await svc.openingCheck(CAR);
    expect(check.blocker).toBe('Carro inativo não aceita OS');
  });

  it('carro que não existe: 404', async () => {
    const { svc } = build({ vehicle: null });
    await expect(svc.openingCheck(CAR)).rejects.toThrow(NotFoundException);
  });
});
