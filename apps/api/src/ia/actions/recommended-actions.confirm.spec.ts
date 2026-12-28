import { UserRole, WorkOrderType } from '@prisma/client';
import { confirmRecommendedActionSchema, scheduleDay, scheduleStartInstant, scheduleStartTime } from '@app/shared';
import { RecommendedActionsService } from './recommended-actions.service';

const ACTOR = '11111111-1111-4111-8111-111111111111';

function row(kind: string, payload: Record<string, unknown>, status = 'OPEN') {
  return {
    id: 'act-1',
    key: `${kind}:x`,
    kind,
    status,
    rank: 1,
    title: 'Título',
    reason: 'Motivo',
    payload: { button: 'Ok', steps: [], detail: {}, shares: [], facts: {}, vehicles: [], ...payload },
    gain: { breakdowns: 1, mkbfNow: 1, mkbfAfter: 2, mkbfGain: 1, costMonth: 10, level: 1, note: null },
    writtenBy: 'rules',
    generatedAt: new Date('2026-12-19T12:00:00Z'),
    decidedAt: null,
    decidedById: null,
    dismissReason: null,
    result: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

const veh = (id: string, blocked: string | null = null) => ({ vehicleId: id, code: id, ccoPrefix: `81${id}`, model: null, note: null, blocked });

function setup(r: ReturnType<typeof row>, busy: Record<string, string> = {}) {
  const prisma = {
    recommendedAction: {
      findUnique: jest.fn().mockResolvedValue(r),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...r, ...data })),
    },
    workOrder: { findFirst: jest.fn(async ({ where }: { where: { vehicleId: string } }) => (busy[where.vehicleId] ? { code: busy[where.vehicleId] } : null)) },
    user: { findUnique: jest.fn().mockResolvedValue({ name: 'Ana PCM' }) },
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn({})),
  };
  const scheduling = {
    seize: jest.fn(async (i: { vehicleId: string }) => ({ workOrderId: `wo-${i.vehicleId}`, workOrderCode: `OS-P-${i.vehicleId}`, originWorkOrderCode: `OS-C-${i.vehicleId}` })),
    create: jest.fn(async () => ({ packageName: 'Revisão A' })),
  };
  const workOrders = { open: jest.fn(async (i: { vehicleId: string }) => ({ id: `wo-${i.vehicleId}`, code: `OS-I-${i.vehicleId}` })) };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const live = { emit: jest.fn() };
  const svc = new RecommendedActionsService(prisma as never, live as never, audit as never, notifications as never, {} as never, {} as never, scheduling as never, workOrders as never, null);
  return { svc, prisma, scheduling, workOrders, notifications, audit };
}

describe('confirmar uma ação recomendada dispara o fluxo de sempre', () => {
  it('Encaixar: uma preventiva ligada por carro marcado, na OS que segura o carro', async () => {
    const t = setup(
      row('SEIZE', {
        vehicles: [veh('a'), veh('b')],
        targets: [
          { vehicleId: 'a', packageId: 'p1', packageName: 'Revisão A', targetKm: 15000, workOrderId: 'wa' },
          { vehicleId: 'b', packageId: 'p1', packageName: 'Revisão A', targetKm: 15000, workOrderId: 'wb' },
        ],
      }),
    );
    const out = await t.svc.confirm('act-1', { vehicleIds: ['b'] }, ACTOR);
    expect(t.scheduling.seize).toHaveBeenCalledTimes(1);
    expect(t.scheduling.seize).toHaveBeenCalledWith({ vehicleId: 'b', workOrderId: 'wb', packageId: 'p1', targetKm: 15000 }, ACTOR);
    expect(out.status).toBe('DONE');
    expect(out.result).toEqual([{ label: 'OS-P-b · carro 81b, ligada à OS-C-b', href: '/os/wo-b' }]);
    expect(out.decidedByName).toBe('Ana PCM');
    expect(t.audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: 'recommendation.confirm', actorId: ACTOR }));
  });

  it('Inspeção: uma OS avulsa por carro livre; o carro que ganhou OS no meio do caminho fica de fora e aparece no resultado', async () => {
    const t = setup(
      row('CAMPAIGN', { vehicles: [veh('a'), veh('b'), veh('c', 'já tem a OS-1 aberta')], detail: { service: 'Inspeção dirigida: Transmissão (quebras repetidas no modelo)' } }),
      { b: 'OS-77' },
    );
    const out = await t.svc.confirm('act-1', {}, ACTOR);
    expect(t.workOrders.open).toHaveBeenCalledTimes(1);
    expect(t.workOrders.open).toHaveBeenCalledWith({ vehicleId: 'a', type: WorkOrderType.CORRECTIVE, description: 'Inspeção dirigida: Transmissão (quebras repetidas no modelo)' }, ACTOR);
    expect(out.result).toEqual([
      { label: 'OS-I-a · carro 81a', href: '/os/wo-a' },
      { label: 'Não aberto · 81b: já tem a OS-77 aberta', href: null },
    ]);
  });

  it('Inspeção: nada aberto vira erro, e a ação continua aberta', async () => {
    const t = setup(row('INSPECT', { vehicles: [veh('a')] }), { a: 'OS-5' });
    await expect(t.svc.confirm('act-1', {}, ACTOR)).rejects.toThrow('Nada foi aberto: 81a: já tem a OS-5 aberta');
    expect(t.prisma.recommendedAction.update).not.toHaveBeenCalled();
  });

  it('Preventiva antecipada: programa a parada de cada carro no dia escolhido', async () => {
    const t = setup(row('ADVANCE', { vehicles: [veh('a')], detail: { plannedDate: '2099-01-04' }, targets: [{ vehicleId: 'a', packageId: 'p1', packageName: 'Revisão A', targetKm: 30000 }] }));
    const out = await t.svc.confirm('act-1', { plannedDate: '2099-01-05' }, ACTOR);
    expect(t.scheduling.create).toHaveBeenCalledWith({ vehicleId: 'a', packageId: 'p1', targetKm: 30000, plannedDate: new Date('2099-01-05T08:00:00-03:00'), backlogItemIds: [] }, ACTOR);
    expect(out.result).toEqual([{ label: 'Revisão A · carro 81a · 05/01', href: '/preventiva' }]);
  });

  it('Preventiva antecipada: grava a hora de início escolhida (Brasília) e diz no resultado', async () => {
    const t = setup(row('ADVANCE', { vehicles: [veh('a')], detail: { plannedDate: '2099-01-04' }, targets: [{ vehicleId: 'a', packageId: 'p1', packageName: 'Revisão A', targetKm: 30000 }] }));
    const out = await t.svc.confirm('act-1', { plannedDate: '2099-01-05', startTime: '09:00' }, ACTOR);
    expect(t.scheduling.create).toHaveBeenCalledWith({ vehicleId: 'a', packageId: 'p1', targetKm: 30000, plannedDate: new Date('2099-01-05T09:00:00-03:00'), backlogItemIds: [] }, ACTOR);
    expect(out.result).toEqual([{ label: 'Revisão A · carro 81a · 05/01, a partir das 9h', href: '/preventiva' }]);
  });

  it('Preventiva antecipada: a hora vai de 0h a 23h59 e o dia de São Paulo não muda', () => {
    for (const ok of ['00:00', '20:59', '21:00', '23:59']) expect(confirmRecommendedActionSchema.safeParse({ startTime: ok }).success).toBe(true);
    for (const bad of ['24:00', '9:00', '23:60']) expect(confirmRecommendedActionSchema.safeParse({ startTime: bad }).success).toBe(false);
    // 21h00 de Brasília é meia-noite UTC exata: o instante ganha 1 s para não virar "só data" do dia seguinte.
    expect(scheduleStartInstant('2099-01-05', '21:00')).toBe('2099-01-06T00:00:01.000Z');
    for (const t of ['00:00', '21:00', '22:00', '23:59']) {
      expect(scheduleDay(scheduleStartInstant('2099-01-05', t))).toBe('2099-01-05');
      expect(scheduleStartTime(scheduleStartInstant('2099-01-05', t))).toBe(t);
    }
  });

  it('Preventiva antecipada: parada às 23h59 é gravada no dia escolhido', async () => {
    const t = setup(row('ADVANCE', { vehicles: [veh('a')], detail: { plannedDate: '2099-01-04' }, targets: [{ vehicleId: 'a', packageId: 'p1', packageName: 'Revisão A', targetKm: 30000 }] }));
    const out = await t.svc.confirm('act-1', { plannedDate: '2099-01-05', startTime: '23:59' }, ACTOR);
    const planned = (t.scheduling.create.mock.calls[0] as unknown as [{ plannedDate: Date }])[0].plannedDate;
    expect(planned.toISOString()).toBe('2099-01-06T02:59:00.000Z');
    expect(scheduleDay(planned)).toBe('2099-01-05');
    expect(out.result).toEqual([{ label: 'Revisão A · carro 81a · 05/01, a partir das 23h59', href: '/preventiva' }]);
  });

  it('Preventiva antecipada: dia no passado é recusado', async () => {
    const t = setup(row('ADVANCE', { vehicles: [veh('a')], targets: [{ vehicleId: 'a', packageId: 'p1', packageName: 'Revisão A', targetKm: 30000 }] }));
    await expect(t.svc.confirm('act-1', { plannedDate: '2020-01-01' }, ACTOR)).rejects.toThrow('O dia da parada não pode ser no passado');
  });

  it('Peça antecipada: avisa o time do Almoxarifado com as peças e as quantidades', async () => {
    const t = setup(
      row('PARTS', { detail: { preventives: 5, parts: [{ materialId: 'm', code: '001468', description: 'OLEO DIF', unit: 'L', need: 10, stock: 1, missing: 9 }] } }),
    );
    const out = await t.svc.confirm('act-1', {}, ACTOR);
    expect(t.notifications.notify).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        role: UserRole.ESTOQUE,
        title: 'Peças para as preventivas da semana (1)',
        body: '5 preventivas vencem em até 7 dias sem saldo destas peças: 001468 OLEO DIF: faltam 9 L.',
        href: '/estoque',
        severity: 'warning',
      }),
    );
    expect(out.result).toEqual([{ label: 'Aviso enviado ao Almoxarifado (1 peça)', href: null }]);
  });

  it('ação já resolvida não dispara de novo', async () => {
    const t = setup(row('INSPECT', { vehicles: [veh('a')] }, 'DONE'));
    await expect(t.svc.confirm('act-1', {}, ACTOR)).rejects.toThrow('Esta ação já foi resolvida');
    expect(t.workOrders.open).not.toHaveBeenCalled();
  });

  it('carro de fora da ação não entra', async () => {
    const t = setup(row('INSPECT', { vehicles: [veh('a')] }));
    await expect(t.svc.confirm('act-1', { vehicleIds: ['zzz'] }, ACTOR)).rejects.toThrow('Marque pelo menos um carro');
  });

  it('dispensar grava o motivo e quem dispensou', async () => {
    const t = setup(row('INSPECT', { vehicles: [veh('a')] }));
    const out = await t.svc.dismiss('act-1', { reason: 'Já está sendo tratado' }, ACTOR);
    expect(out.status).toBe('DISMISSED');
    expect(out.dismissReason).toBe('Já está sendo tratado');
    expect(t.audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: 'recommendation.dismiss' }));
  });
});
