import { QueueService } from './queue.service';

const H = 3_600_000;
const DAY = 24 * H;
const ago = (ms: number) => new Date(Date.now() - ms);

/** OS como o placar a busca: carro, estado, serviços parados por material e o motivo. */
function wo(over: Record<string, unknown> = {}) {
  return {
    id: 'wo-1',
    code: 'OS-2026-000001',
    status: 'IN_PROGRESS',
    type: 'CORRECTIVE',
    eventId: 'ev-1',
    openedAt: ago(2 * H),
    signalledAt: null,
    releasedAt: null,
    cancelReason: null,
    vehicleId: 'v-1',
    vehicle: { code: '759', status: 'IN_MAINTENANCE' },
    event: { reportedDescription: 'Porta não fecha', failureModeCode: null, subsystemCode: null, catalogItem: null },
    scheduledMaintenance: null,
    tasks: [],
    // Preventiva encaixada (OS ligada): as tarefas dela somam às da OS.
    linked: [],
    ...over,
  };
}

/** Prisma de mentira: cada findMany de OS responde pelo filtro que o placar usa. */
function boardWith(open: unknown[], extra: { awaiting?: unknown[]; released?: unknown[] } = {}) {
  const findMany = jest.fn((args: { where: Record<string, unknown> }) => {
    if (args.where.status === 'AWAITING_ENTRY') return Promise.resolve(extra.awaiting ?? []);
    if ('releasedAt' in args.where) return Promise.resolve(extra.released ?? []);
    return Promise.resolve(open);
  });
  return new QueueService({ workOrder: { findMany } } as never, {} as never, {} as never);
}

describe('QueueService.board — o placar da garagem', () => {
  it('Bacalhau: carro em Aguardando peça, OS aguardando peça ou serviço parado por material sem outro andando', async () => {
    const service = boardWith([
      wo({ id: 'a', vehicleId: 'v-a', vehicle: { code: '101', status: 'AWAITING_PART' } }),
      wo({ id: 'b', vehicleId: 'v-b', vehicle: { code: '102', status: 'IN_MAINTENANCE' }, status: 'WAITING_PART' }),
      wo({ id: 'c', vehicleId: 'v-c', vehicle: { code: '103', status: 'IN_MAINTENANCE' }, tasks: [{ code: 'S1', description: 'Trocar o compressor', status: 'BLOCKED_BY_MATERIAL' }] }),
      wo({ id: 'd', vehicleId: 'v-d', vehicle: { code: '104', status: 'IN_MAINTENANCE' } }),
    ]);
    const board = await service.board();
    expect(board.bacalhau.map((r) => r.vehicleCode).sort()).toEqual(['101', '102', '103']);
  });

  it('com serviço em andamento o carro não é Bacalhau, mesmo com outro serviço esperando peça', async () => {
    const service = boardWith([
      wo({
        tasks: [
          { code: 'S1', description: 'Trocar o compressor', status: 'BLOCKED_BY_MATERIAL' },
          { code: 'S2', description: 'Revisar a correia', status: 'IN_PROGRESS' },
        ],
      }),
    ]);
    expect((await service.board()).bacalhau).toEqual([]);
  });

  it('preventiva encaixada parada por material põe o carro da OS de origem no Bacalhau', async () => {
    const service = boardWith([
      wo({ id: 'origem', linked: [{ tasks: [{ status: 'BLOCKED_BY_MATERIAL' }] }] }),
      wo({ id: 'andando', vehicleId: 'v-2', vehicle: { code: '200', status: 'IN_MAINTENANCE' }, linked: [{ tasks: [{ status: 'IN_PROGRESS' }, { status: 'BLOCKED_BY_MATERIAL' }] }] }),
    ]);
    const board = await service.board();
    expect(board.bacalhau.map((r) => r.workOrderId)).toEqual(['origem']);
  });

  it('o placar consulta só as OS de origem: a OS ligada não vira linha própria', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    await new QueueService({ workOrder: { findMany } } as never, {} as never, {} as never).board();
    for (const [args] of findMany.mock.calls) expect(args.where).toMatchObject({ originWorkOrderId: null });
  });

  it('a OS aberta à mão nunca entra no Bacalhau: o carro segue rodando', async () => {
    const service = boardWith([
      wo({ id: 'm', eventId: null, signalledAt: ago(DAY), tasks: [{ code: 'S1', description: 'Trocar o compressor', status: 'BLOCKED_BY_MATERIAL' }], status: 'IN_PROGRESS' }),
      wo({ id: 'w', eventId: null, signalledAt: ago(DAY), status: 'AWAITING_ENTRY', vehicleId: 'v-2', vehicle: { code: '200', status: 'AWAITING_PART' } }),
    ]);
    expect((await service.board()).bacalhau).toEqual([]);
  });

  it('um carro por linha no Bacalhau, mesmo com duas OS paradas por material', async () => {
    const service = boardWith([wo({ id: 'x', tasks: [{ code: 'S1', description: 'Trocar o compressor', status: 'BLOCKED_BY_MATERIAL' }] }), wo({ id: 'y', tasks: [{ code: 'S1', description: 'Trocar o compressor', status: 'BLOCKED_BY_MATERIAL' }] })]);
    const board = await service.board();
    expect(board.bacalhau).toHaveLength(1);
    expect(board.bacalhau[0]!.workOrderId).toBe('x');
  });

  it('a pendência mais antiga conta desde a sinalização quando ela veio antes da abertura', async () => {
    const service = boardWith([
      wo({ id: 'novo', openedAt: ago(3 * DAY) }),
      // OS à mão sinalizada há 10 dias e que entrou ontem: vale a sinalização.
      wo({ id: 'antigo', eventId: null, signalledAt: ago(10 * DAY), openedAt: ago(DAY), vehicleId: 'v-9', vehicle: { code: '909', status: 'IN_MAINTENANCE' } }),
    ]);
    const oldest = (await service.board()).oldestOpen;
    expect(oldest?.workOrderId).toBe('antigo');
    expect(Date.now() - new Date(oldest!.at).getTime()).toBeGreaterThan(9 * DAY);
  });

  it('a OS que aguarda atuação conta como pendência mais antiga (o serviço está pendente)', async () => {
    const service = boardWith([
      wo({ id: 'oficina', openedAt: ago(2 * DAY) }),
      wo({ id: 'avulsa', status: 'AWAITING_ENTRY', eventId: null, signalledAt: ago(40 * DAY), openedAt: ago(40 * DAY), vehicleId: 'v-7', vehicle: { code: '707', status: 'IN_LINE' } }),
    ]);
    const board = await service.board();
    expect(board.oldestOpen?.workOrderId).toBe('avulsa');
    // Mas o carro dela não entra no Bacalhau.
    expect(board.bacalhau).toEqual([]);
  });

  it('liberados hoje levam a hora da liberação; aguarda atuação, o motivo da OS', async () => {
    const releasedAt = ago(H);
    const service = boardWith([], {
      released: [wo({ id: 'r', releasedAt, status: 'RELEASED' })],
      awaiting: [wo({ id: 'e', status: 'AWAITING_ENTRY', eventId: null, event: null, signalledAt: ago(DAY), tasks: [{ code: 'S01', description: 'Vidro de janela' }] })],
    });
    const board = await service.board();
    expect(board.releasedToday[0]).toMatchObject({ workOrderId: 'r', at: releasedAt.toISOString() });
    expect(board.awaitingEntry[0]).toMatchObject({ workOrderId: 'e', reason: 'Vidro de janela' });
    expect(board.oldestOpen).toBeNull();
  });
});

describe('QueueService.list — serviços com o mecânico e a reincidência', () => {
  /** Uma entrada de fila com OS e serviços; o carro tem `recent` OS corretivas na janela. */
  function listWith(tasks: unknown[], recent: unknown[], event: Record<string, unknown> = {}, forecast: { queue?: Date | null; workOrder?: Date | null; status?: string; linked?: unknown[] } = {}) {
    const entry = {
      id: 'q-1',
      position: 1,
      criticality: 30,
      isFastTrack: false,
      status: forecast.status ?? 'IN_SERVICE',
      vehicleId: 'v-1',
      vehicle: { code: '759', plate: 'ABC1D23', model: null, technology: 'DIESEL', vehicleClass: null, status: 'IN_MAINTENANCE' },
      eventId: 'ev-1',
      event: { code: 'EV-1', failureModeCode: null, subsystemCode: 'MOT-001', position: null, catalogItemId: null, catalogItem: null, reportedDescription: 'Sem partida', isSafety: false, ...event },
      workOrderId: 'wo-1',
      workOrder: { code: 'OS-1', type: 'CORRECTIVE', tasks, linked: forecast.linked ?? [], scheduledMaintenance: null, estimatedCompletionAt: forecast.workOrder ?? null },
      enteredAt: ago(2 * H),
      startedAt: ago(H),
      estimatedCompletionAt: forecast.queue ?? null,
    };
    const prisma = {
      queueEntry: { findMany: jest.fn().mockResolvedValue([entry]) },
      workOrder: { findMany: jest.fn().mockResolvedValue(recent) },
      technician: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return new QueueService(prisma as never, {} as never, {} as never);
  }
  const task = (code: string, status: string, technician: string | null = null, reopenedCount = 0) => ({
    id: code,
    code,
    description: `Serviço ${code}`,
    status,
    reopenedCount,
    startedAt: status === 'IN_PROGRESS' ? ago(H) : null,
    specialty: { name: 'Mecânica' },
    technicianId: technician ? `tech-${technician}` : null,
    technicianIds: [] as string[],
    technician: technician ? { name: technician } : null,
  });

  it('mostra só os serviços abertos, em execução e Bacalhau primeiro, com o primeiro nome do mecânico', async () => {
    const service = listWith(
      [task('S01', 'PENDING'), task('S02', 'DONE'), task('S03', 'BLOCKED_BY_MATERIAL'), task('S04', 'IN_PROGRESS', 'Dario Souza Lima'), task('S05', 'CANCELLED')],
      [{ id: 'wo-1', vehicleId: 'v-1', event: { subsystemCode: 'MOT-001', catalogItemId: null } }],
    );
    const [row] = await service.list({ includeFinished: false });
    expect(row!.tasks.map((t) => [t.description, t.status, t.technicianName])).toEqual([
      ['Serviço S04', 'IN_PROGRESS', 'Dario'],
      ['Serviço S03', 'BLOCKED_BY_MATERIAL', null],
      ['Serviço S01', 'PENDING', null],
    ]);
    expect(row!.recentCorrectives).toBe(1);
    expect(row!.repeatsSameSystem).toBe(false);
  });

  it('serviço que voltou de Bacalhau conta a execução da entrega da peça, não do primeiro início', async () => {
    const delivered = ago(H / 2);
    const resumed = { ...task('S01', 'IN_PROGRESS', 'Dario'), startedAt: ago(5 * DAY), materialRequests: [{ deliveredAt: delivered }] };
    const fresh = { ...task('S02', 'IN_PROGRESS', 'Luiz'), materialRequests: [{ deliveredAt: ago(3 * H) }] };
    const service = listWith([resumed, fresh], []);
    const [row] = await service.list({ includeFinished: false });
    expect(row!.tasks.map((t) => t.startedAt)).toEqual([delivered.toISOString(), fresh.startedAt!.toISOString()]);
  });

  it('serviço reprovado na inspeção volta como pendente, mas a lista o marca como retrabalho e o põe antes do que espera', async () => {
    const service = listWith(
      [task('S01', 'PENDING'), task('S02', 'PENDING', 'Luiz Prado', 1), task('S03', 'IN_INSPECTION'), task('S04', 'IN_PROGRESS', 'Dario Souza Lima')],
      [],
    );
    const [row] = await service.list({ includeFinished: false });
    expect(row!.tasks.map((t) => [t.description, t.isRework, t.technicianName])).toEqual([
      ['Serviço S04', false, 'Dario'],
      ['Serviço S02', true, 'Luiz'],
      ['Serviço S03', false, null],
      ['Serviço S01', false, null],
    ]);
  });

  it('em atendimento vale a previsão de saída da OS; na espera, a previsão em cadeia da fila', async () => {
    const queue = new Date('2026-12-08T15:00:00.000Z');
    const workOrder = new Date('2026-12-08T19:30:00.000Z');
    const [inService] = await listWith([], [], {}, { queue, workOrder }).list({ includeFinished: false });
    expect(inService!.estimatedCompletionAt).toBe(workOrder.toISOString());
    // OS sem previsão informada: fica a conta da fila, para a linha não perder a hora.
    const [fallback] = await listWith([], [], {}, { queue }).list({ includeFinished: false });
    expect(fallback!.estimatedCompletionAt).toBe(queue.toISOString());
    const [waiting] = await listWith([], [], {}, { queue, workOrder, status: 'WAITING' }).list({ includeFinished: false });
    expect(waiting!.estimatedCompletionAt).toBe(queue.toISOString());
  });

  it('os serviços da preventiva encaixada aparecem junto com os da OS de origem', async () => {
    const prev = (code: string, status: string) => ({ ...task(code, status), description: `Preventiva ${code}` });
    const service = listWith([task('S01', 'IN_PROGRESS', 'Dario Souza')], [], {}, { linked: [{ tasks: [prev('S01', 'PENDING'), prev('S02', 'DONE')] }] });
    const [row] = await service.list({ includeFinished: false });
    expect(row!.tasks.map((t) => [t.description, t.status])).toEqual([
      ['Serviço S01', 'IN_PROGRESS'],
      ['Preventiva S01', 'PENDING'],
    ]);
  });

  it('outra OS corretiva do carro na janela conta como reincidência; no mesmo sistema, marca', async () => {
    const service = listWith([], [
      { id: 'wo-1', vehicleId: 'v-1', event: { subsystemCode: 'MOT-001', catalogItemId: null } },
      { id: 'wo-0', vehicleId: 'v-1', event: { subsystemCode: 'MOT-004', catalogItemId: null } },
      { id: 'wo-x', vehicleId: 'v-1', event: { subsystemCode: 'ELE-002', catalogItemId: null } },
    ]);
    const [row] = await service.list({ includeFinished: false });
    expect(row!.recentCorrectives).toBe(3);
    expect(row!.repeatsSameSystem).toBe(true);
  });
});
