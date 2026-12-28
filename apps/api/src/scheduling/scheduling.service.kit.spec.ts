import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { SchedulingService } from './scheduling.service';
import { ACTOR, OIL, SEP_ID, STOP_ID, buildKitDb, type KitScene } from '../../test/kit-fake-db';

const REASON = { id: 'r1', code: 'OPE', description: 'Necessidade da operação', list: 'SCHEDULE_RESCHEDULE', isActive: true };
const TO = new Date('2027-01-05T00:00:00.000Z');

function build(scene: KitScene = {}) {
  const db = buildKitDb({ reason: REASON, ...scene });
  Object.assign(db.prisma, {
    scheduledMaintenance: {
      ...db.models.scheduledMaintenance,
      findUnique: jest.fn().mockImplementation(() => Promise.resolve(db.stop)),
    },
    scheduleReschedule: { create: jest.fn().mockResolvedValue({}) },
  });
  const service = new SchedulingService(db.prisma as never, db.audit as never, {} as never, db.notifications as never, {} as never, {} as never);
  jest.spyOn(service, 'findOne').mockResolvedValue({ id: STOP_ID } as never);
  return { service, ...db };
}

describe('SchedulingService.separateKit — o botão "Kit separado" da Preventiva', () => {
  it('segue a regra da fila: sem saldo livre recusa e a parada não fica com o kit pronto', async () => {
    const { service, sep, stop, audit } = build({ stock: { [OIL]: 2 } });
    await expect(service.separateKit(STOP_ID, ACTOR)).rejects.toThrow(
      new BadRequestException('Sem saldo para 1 item do kit. O prazo da peça se informa na fila do Almoxarifado, onde o kit aparece 3 dias antes da parada.'),
    );
    expect(sep.status).toBe('PENDING');
    expect(stop.kitReady).toBe(false);
    expect(audit.write).not.toHaveBeenCalled();
  });

  it('com saldo separa, sem baixar o saldo', async () => {
    const { service, sep, stop, material, audit } = build();
    await service.separateKit(STOP_ID, ACTOR);
    expect(sep.status).toBe('SEPARATED');
    expect(stop.kitReady).toBe(true);
    expect(material(OIL).stockQty).toBe(10);
    expect(audit.write).toHaveBeenCalledWith({ actorId: ACTOR, action: 'kit.separate', entity: 'KitSeparation', entityId: SEP_ID });
  });

  it('kit já separado não separa de novo', async () => {
    const { service } = build({ status: 'SEPARATED' });
    await expect(service.separateKit(STOP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Este kit já foi separado'));
  });
});

describe('SchedulingService.reschedule — o kit na reprogramação', () => {
  const input = { toDate: TO, reasonCodeId: REASON.id };

  it('kit separado para a data antiga volta a pendente', async () => {
    const { service, sep, stop, notifications } = build({ status: 'SEPARATED', stop: { kitReady: true } });
    await service.reschedule(STOP_ID, input, ACTOR);
    expect(sep.status).toBe('PENDING');
    expect(stop).toMatchObject({ kitReady: false, plannedDate: TO, status: 'PLANNED' });
    const sent = notifications.notifyMany.mock.calls[0]![1] as { body: string }[];
    expect(sent[0]!.body).toBe('Nova data 05/01/2027 — Necessidade da operação. Kit volta a pendente.');
  });

  it('kit já entregue continua entregue e pronto: não volta à fila nem baixa o saldo de novo', async () => {
    const delivered = new Date('2026-12-28T12:00:00.000Z');
    const { service, sep, stop, notifications } = build({ status: 'CONFIRMED', stop: { kitReady: true } });
    sep.confirmedAt = delivered;
    await service.reschedule(STOP_ID, input, ACTOR);
    expect(sep).toMatchObject({ status: 'CONFIRMED', confirmedAt: delivered });
    expect(stop).toMatchObject({ kitReady: true, plannedDate: TO });
    const sent = notifications.notifyMany.mock.calls[0]![1] as { body: string }[];
    expect(sent[0]!.body).toBe('Nova data 05/01/2027 — Necessidade da operação. O kit já foi entregue.');
  });
});
