import 'reflect-metadata';
import { BadRequestException, ForbiddenException, NotFoundException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { cancelScheduleSchema, UserRole } from '@app/shared';
import { SchedulingService } from './scheduling.service';
import { SchedulingController } from './scheduling.controller';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';

const CAR = '22222222-2222-4222-8222-222222222222';
const SCHEDULE_ID = '33333333-3333-4333-8333-333333333333';
const REASON_ID = '44444444-4444-4444-8444-444444444444';
const ACTOR = '88888888-8888-4888-8888-888888888888';

type Schedule = {
  status: string;
  plannedDate?: Date | null;
  kitReady?: boolean;
  teamReserved?: boolean;
  kitSeparation?: { status: string } | null;
  workOrder?: { code: string; status: string } | null;
};
type Reason = { id: string; code: string; description: string; list: string; isActive: boolean } | null;

const REASON: Reason = { id: REASON_ID, code: 'MAT', description: 'Falta de material', list: 'SCHEDULE_RESCHEDULE', isActive: true };

/** Prisma de mentira: a parada, o motivo e quantos kits a baixa alcançou. */
function build(schedule: Schedule | null, opts: { reason?: Reason; kits?: number } = {}) {
  const models = {
    scheduledMaintenance: {
      findUnique: jest.fn().mockResolvedValue(
        schedule && {
          id: SCHEDULE_ID,
          vehicleId: CAR,
          plannedDate: new Date('2026-12-30T00:00:00Z'),
          kitReady: true,
          teamReserved: true,
          kitSeparation: { status: 'SEPARATED' },
          workOrder: null,
          vehicle: { code: '1234' },
          package: { name: 'Revisão de 10.000 km' },
          ...schedule,
        },
      ),
      update: jest.fn().mockResolvedValue({}),
    },
    // findUnique: a consulta dos pedidos de peça do kit a fechar (aqui, parada sem prazo informado).
    kitSeparation: { updateMany: jest.fn().mockResolvedValue({ count: opts.kits ?? 1 }), findUnique: jest.fn().mockResolvedValue(null) },
    scheduleReschedule: { create: jest.fn() },
    reasonCode: { findUnique: jest.fn().mockResolvedValue(opts.reason === undefined ? REASON : opts.reason) },
  };
  const prisma = { ...models, $transaction: (fn: (tx: typeof models) => unknown) => fn(models) };
  const audit = { write: jest.fn() };
  const notifications = { notifyMany: jest.fn().mockResolvedValue([]) };
  const service = new SchedulingService(prisma as never, audit as never, {} as never, notifications as never, {} as never, {} as never);
  jest.spyOn(service, 'findOne').mockResolvedValue({ id: SCHEDULE_ID, status: 'CANCELLED' } as never);
  return { service, models, audit, notifications };
}

const body = { reasonCodeId: REASON_ID, note: 'Carro vai para a reforma' };

describe('SchedulingService.cancel — cancelar o agendamento', () => {
  it('cancela a parada planejada com o motivo: sai da programação, sem kit pronto nem equipe reservada', async () => {
    const { service, models, audit, notifications } = build({ status: 'PLANNED' });
    await expect(service.cancel(SCHEDULE_ID, body, ACTOR)).resolves.toEqual({ id: SCHEDULE_ID, status: 'CANCELLED' });
    expect(models.scheduledMaintenance.update).toHaveBeenCalledWith({
      where: { id: SCHEDULE_ID },
      data: { status: 'CANCELLED', kitReady: false, teamReserved: false },
    });
    // O motivo e quem cancelou ficam na auditoria; o histórico de reprogramação não recebe o cancelamento.
    expect(models.scheduleReschedule.create).not.toHaveBeenCalled();
    expect(audit.write).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: ACTOR,
        action: 'schedule.cancel',
        entity: 'ScheduledMaintenance',
        entityId: SCHEDULE_ID,
        reason: 'MAT — Falta de material',
        before: expect.objectContaining({ status: 'PLANNED', kitStatus: 'SEPARATED' }),
        after: expect.objectContaining({ status: 'CANCELLED', reasonCodeId: REASON_ID, note: 'Carro vai para a reforma', kitCancelled: true }),
      }),
    );
    // Almoxarifado, Manutenção e Plantão recebem o aviso, com o dia da parada lido em São Paulo.
    const sent = notifications.notifyMany.mock.calls[0]![1] as { role: string; title: string; body: string }[];
    expect(sent.map((n) => n.role)).toEqual([UserRole.ESTOQUE, UserRole.MANUTENCAO, UserRole.PLANTAO]);
    expect(sent[0]!.title).toBe('Parada do carro 1234 cancelada');
    expect(sent[0]!.body).toBe('Revisão de 10.000 km de 30/12/2026 — Falta de material. O kit desta parada foi cancelado.');
  });

  it.each(['CONFIRMED', 'RESCHEDULED'])('cancela também a parada %s', async (status) => {
    const { service, models } = build({ status });
    await service.cancel(SCHEDULE_ID, body, ACTOR);
    expect(models.scheduledMaintenance.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELLED' }) }));
  });

  it('o kit pendente ou separado vira cancelado; o já confirmado fica fora da baixa', async () => {
    const { service, models } = build({ status: 'CONFIRMED' });
    await service.cancel(SCHEDULE_ID, body, ACTOR);
    expect(models.kitSeparation.updateMany).toHaveBeenCalledWith({
      where: { scheduledMaintenanceId: SCHEDULE_ID, status: { in: ['PENDING', 'SEPARATED'] } },
      data: { status: 'CANCELLED' },
    });
  });

  it('item do kit com prazo informado: o pedido de peça é cancelado junto e a espera termina', async () => {
    const { service, models } = build({ status: 'PLANNED', kitSeparation: { status: 'PENDING' } });
    models.kitSeparation.findUnique.mockResolvedValue({ id: 'sep-1' });
    const kitModels = {
      auditLog: { findMany: jest.fn().mockResolvedValue([{ entityId: 'sep-1', after: { materialRequestId: 'mr-kit' } }]) },
      materialRequest: {
        findMany: jest.fn().mockResolvedValue([{ id: 'mr-kit', materialId: 'm1', quantity: 4, partWaiting: { id: 'pw-1', expectedAt: new Date('2026-12-29T12:00:00Z'), reasonCode: { description: 'Compra' } } }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      partWaiting: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    Object.assign(models, kitModels);
    await service.cancel(SCHEDULE_ID, body, ACTOR);
    expect(models.kitSeparation.findUnique).toHaveBeenCalledWith({ where: { scheduledMaintenanceId: SCHEDULE_ID }, select: { id: true } });
    expect(kitModels.partWaiting.updateMany).toHaveBeenCalledWith({ where: { materialRequestId: { in: ['mr-kit'] }, resolvedAt: null }, data: { resolvedAt: expect.any(Date) } });
    expect(kitModels.materialRequest.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['mr-kit'] }, status: 'WAITING_PART' }, data: { status: 'CANCELLED' } });
  });

  it('sem kit a cancelar, o aviso do Almoxarifado diz que não há kit', async () => {
    const { service, audit, notifications } = build({ status: 'PLANNED', kitSeparation: null, plannedDate: null }, { kits: 0 });
    await service.cancel(SCHEDULE_ID, { reasonCodeId: REASON_ID }, ACTOR);
    const sent = notifications.notifyMany.mock.calls[0]![1] as { body: string }[];
    expect(sent[0]!.body).toBe('Revisão de 10.000 km — Falta de material. Não há kit a separar para ela.');
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ after: expect.objectContaining({ kitCancelled: false, note: null }) }));
  });

  it('o kit já entregue não é estornado sozinho: fica entregue, e o aviso manda o Almoxarifado devolver pela fila', async () => {
    const { service, audit, notifications } = build({ status: 'CONFIRMED', kitSeparation: { status: 'CONFIRMED' } }, { kits: 0 });
    await service.cancel(SCHEDULE_ID, body, ACTOR);
    const sent = notifications.notifyMany.mock.calls[0]![1] as { body: string }[];
    expect(sent[0]!.body).toBe('Revisão de 10.000 km de 30/12/2026 — Falta de material. O kit já foi entregue: devolva os itens ao saldo em "Devolver kit", na fila do Almoxarifado.');
    expect(audit.write).toHaveBeenCalledWith(
      expect.objectContaining({ before: expect.objectContaining({ kitStatus: 'CONFIRMED' }), after: expect.objectContaining({ kitCancelled: false, kitToReturn: true }) }),
    );
  });

  it('recusa sem motivo: o corpo não passa na validação', () => {
    expect(cancelScheduleSchema.safeParse({}).success).toBe(false);
    expect(cancelScheduleSchema.safeParse({ reasonCodeId: '', note: 'x' }).success).toBe(false);
    const missing = cancelScheduleSchema.safeParse({ note: 'x' });
    expect(missing.success ? [] : missing.error.issues.map((i) => i.message)).toEqual(['Selecione o motivo']);
    expect(cancelScheduleSchema.safeParse({ reasonCodeId: REASON_ID }).success).toBe(true);
  });

  it.each<[string, Reason]>([
    ['que não existe', null],
    ['de outra lista', { ...REASON!, list: 'OS_CANCEL' }],
    ['desativado', { ...REASON!, isActive: false }],
  ])('recusa o motivo %s e não mexe na parada', async (_label, reason) => {
    const { service, models, audit } = build({ status: 'PLANNED' }, { reason });
    await expect(service.cancel(SCHEDULE_ID, body, ACTOR)).rejects.toThrow(new BadRequestException('Código de motivo inválido para cancelar o agendamento'));
    expect(models.scheduledMaintenance.update).not.toHaveBeenCalled();
    expect(models.kitSeparation.updateMany).not.toHaveBeenCalled();
    expect(audit.write).not.toHaveBeenCalled();
  });

  it('recusa a parada concluída', async () => {
    const { service, models } = build({ status: 'DONE', workOrder: { code: 'OS-2026-000041', status: 'RELEASED' } });
    await expect(service.cancel(SCHEDULE_ID, body, ACTOR)).rejects.toThrow(new BadRequestException('Esta parada já foi concluída: não dá mais para cancelar'));
    expect(models.scheduledMaintenance.update).not.toHaveBeenCalled();
  });

  it('recusa a parada já cancelada', async () => {
    const { service, models } = build({ status: 'CANCELLED' });
    await expect(service.cancel(SCHEDULE_ID, body, ACTOR)).rejects.toThrow(new BadRequestException('Este agendamento já foi cancelado'));
    expect(models.scheduledMaintenance.update).not.toHaveBeenCalled();
  });

  it('recusa com a OS de preventiva aberta e diz qual é', async () => {
    const { service, models, audit } = build({ status: 'IN_EXECUTION', workOrder: { code: 'OS-2026-000099', status: 'IN_PROGRESS' } });
    await expect(service.cancel(SCHEDULE_ID, body, ACTOR)).rejects.toThrow(
      new BadRequestException('Esta parada já virou a OS-2026-000099. Para desistir dela, cancele a OS.'),
    );
    expect(models.scheduledMaintenance.update).not.toHaveBeenCalled();
    expect(models.kitSeparation.updateMany).not.toHaveBeenCalled();
    expect(audit.write).not.toHaveBeenCalled();
  });

  it('a OS cancelada não segura a parada: o agendamento pode ser cancelado', async () => {
    const { service, models } = build({ status: 'PLANNED', workOrder: { code: 'OS-2026-000050', status: 'CANCELLED' } });
    await service.cancel(SCHEDULE_ID, body, ACTOR);
    expect(models.scheduledMaintenance.update).toHaveBeenCalled();
  });

  it('parada que não existe: não encontrada', async () => {
    const { service } = build(null);
    await expect(service.cancel(SCHEDULE_ID, body, ACTOR)).rejects.toThrow(new NotFoundException('Parada não encontrada'));
  });
});

describe('POST /scheduling/:id/cancel — perfil', () => {
  const guard = new RolesGuard(new Reflector());
  const as = (role: UserRole, handler: (...args: never[]) => unknown) =>
    ({
      getHandler: () => handler,
      getClass: () => SchedulingController,
      switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
    }) as unknown as ExecutionContext;

  it('a guarda é a mesma de reprogramar: Administrador e PCM', () => {
    const cancelRoles = Reflect.getMetadata(ROLES_KEY, SchedulingController.prototype.cancel);
    expect(cancelRoles).toEqual([UserRole.ADMIN, UserRole.PCM]);
    expect(cancelRoles).toEqual(Reflect.getMetadata(ROLES_KEY, SchedulingController.prototype.reschedule));
  });

  it.each([UserRole.ADMIN, UserRole.PCM])('%s cancela', (role) => {
    expect(guard.canActivate(as(role, SchedulingController.prototype.cancel))).toBe(true);
  });

  it.each([UserRole.ESTOQUE, UserRole.MANUTENCAO, UserRole.PLANTAO])('%s não tem permissão', (role) => {
    expect(() => guard.canActivate(as(role, SchedulingController.prototype.cancel))).toThrow(ForbiddenException);
  });
});
