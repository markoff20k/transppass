import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { closeKitRequestsInTx, kitSituation, kitWaits, openKitWaitStops, separateKitInTx } from './kit-separation';
import { ACTOR, FILTER, OIL, SEP_ID, STOP_ID, buildKitDb } from '../../test/kit-fake-db';

const ok = { covered: true, waiting: null };
const missing = { covered: false, waiting: null };
const waiting = { covered: false, waiting: { isOverdue: false } };
const overdue = { covered: false, waiting: { isOverdue: true } };

/** Um pedido de peça do kit já informado (com o vínculo na trilha), como o "Informar prazo" grava. */
function withWait(db: ReturnType<typeof buildKitDb>, materialId = OIL, expectedAt = new Date('2026-12-29T12:00:00.000Z')) {
  const id = `wait-${materialId}`;
  db.requests.push({ id, materialId, quantity: 4, status: 'WAITING_PART', workOrderId: null, eventId: null, workOrderTaskId: null });
  db.waitings.push({ id: `pw-${materialId}`, materialRequestId: id, expectedAt, resolvedAt: null, reasonCode: { description: 'Compra em andamento' } });
  db.audits.push({ action: 'kit.waitForPart', entity: 'KitSeparation', entityId: SEP_ID, after: { materialRequestId: id } });
  return id;
}

describe('kitSituation — a placa do kit na fila', () => {
  it('saldo para todos: A separar', () => {
    expect(kitSituation('PENDING', [ok, ok])).toBe('separate');
  });

  it('item sem saldo e sem prazo: Sem saldo', () => {
    expect(kitSituation('PENDING', [ok, missing])).toBe('noStock');
  });

  it('item com prazo informado: Aguardando peça', () => {
    expect(kitSituation('PENDING', [ok, waiting])).toBe('waiting');
  });

  it('prazo vencido: Prazo vencido', () => {
    expect(kitSituation('PENDING', [waiting, overdue])).toBe('overdue');
  });

  it('kit separado: Levar à valeta, mesmo que o saldo tenha mudado depois', () => {
    expect(kitSituation('SEPARATED', [missing, ok])).toBe('deliver');
  });

  it('o que pede ação vem primeiro: Sem saldo > Prazo vencido > Aguardando peça > A separar', () => {
    expect(kitSituation('PENDING', [missing, overdue, waiting, ok])).toBe('noStock');
    expect(kitSituation('PENDING', [overdue, waiting, ok])).toBe('overdue');
    expect(kitSituation('PENDING', [waiting, ok])).toBe('waiting');
  });
});

describe('separateKitInTx — separar o kit', () => {
  it('com saldo para todos: kit separado, parada com o kit pronto e nenhum saldo baixado', async () => {
    const db = buildKitDb();
    const now = new Date('2026-12-29T13:00:00.000Z');
    await expect(separateKitInTx(db.prisma as never, SEP_ID, ACTOR, db.notifications, now)).resolves.toEqual({ scheduleId: STOP_ID });
    expect(db.sep).toMatchObject({ status: 'SEPARATED', separatedById: ACTOR, separatedAt: now });
    expect(db.stop.kitReady).toBe(true);
    expect(db.models.material.update).not.toHaveBeenCalled();
    expect(db.material(OIL).stockQty).toBe(10);
    expect(db.material(FILTER).stockQty).toBe(10);
    expect(db.notes[0]).toMatchObject({ role: 'PCM', title: 'Kit separado', entity: 'ScheduledMaintenance', entityId: STOP_ID });
    // A linha do kit fica travada até o fim da transação.
    expect(db.models.$queryRaw).toHaveBeenCalled();
  });

  it('recusa sem saldo e diz quantos itens faltam', async () => {
    const db = buildKitDb({ stock: { [OIL]: 3 } });
    await expect(separateKitInTx(db.prisma as never, SEP_ID, ACTOR, db.notifications)).rejects.toThrow(
      new BadRequestException('Sem saldo para 1 item do kit. O prazo da peça se informa na fila do Almoxarifado, onde o kit aparece 3 dias antes da parada.'),
    );
    expect(db.sep.status).toBe('PENDING');
    expect(db.stop.kitReady).toBe(false);
  });

  it('o que um pedido em aberto já reservou não conta como saldo do kit', async () => {
    const db = buildKitDb({
      stock: { [OIL]: 5, [FILTER]: 1 },
      requests: [
        { id: 'r1', materialId: OIL, quantity: 2, status: 'REQUESTED', workOrderId: 'wo' },
        { id: 'r2', materialId: FILTER, quantity: 1, status: 'SEPARATED', workOrderId: 'wo' },
      ],
    });
    await expect(separateKitInTx(db.prisma as never, SEP_ID, ACTOR, db.notifications)).rejects.toThrow(
      new BadRequestException('Sem saldo para 2 itens do kit. O prazo da peça se informa na fila do Almoxarifado, onde o kit aparece 3 dias antes da parada.'),
    );
  });

  it('o que outro kit já separado segura não conta como saldo: dois kits não saem do mesmo saldo', async () => {
    const other = (stopStatus: string) => ({ id: 'sep-2', scheduledMaintenanceId: 'stop-2', status: 'SEPARATED', scheduledMaintenance: { id: 'stop-2', status: stopStatus } });
    // 6 L de óleo: o outro kit separado segura 4, sobram 2 para este, que pede 4.
    const held = buildKitDb({ stock: { [OIL]: 6 }, extraSeps: [other('CONFIRMED')] });
    await expect(separateKitInTx(held.prisma as never, SEP_ID, ACTOR, held.notifications)).rejects.toThrow(
      new BadRequestException('Sem saldo para 1 item do kit. O prazo da peça se informa na fila do Almoxarifado, onde o kit aparece 3 dias antes da parada.'),
    );
    expect(held.sep.status).toBe('PENDING');
    // Kit separado de parada encerrada ou cancelada não segura mais nada.
    for (const closed of ['DONE', 'CANCELLED']) {
      const free = buildKitDb({ stock: { [OIL]: 6 }, extraSeps: [other(closed)] });
      await separateKitInTx(free.prisma as never, SEP_ID, ACTOR, free.notifications);
      expect(free.sep.status).toBe('SEPARATED');
    }
  });

  it('kit entregue já baixou o saldo: não segura mais', async () => {
    const db = buildKitDb({ stock: { [OIL]: 4 }, extraSeps: [{ id: 'sep-2', scheduledMaintenanceId: 'stop-2', status: 'CONFIRMED', scheduledMaintenance: { id: 'stop-2', status: 'CONFIRMED' } }] });
    await separateKitInTx(db.prisma as never, SEP_ID, ACTOR, db.notifications);
    expect(db.sep.status).toBe('SEPARATED');
  });

  it('recusa com espera de peça em aberto, mesmo com saldo', async () => {
    const db = buildKitDb();
    withWait(db);
    await expect(separateKitInTx(db.prisma as never, SEP_ID, ACTOR, db.notifications)).rejects.toThrow(
      new BadRequestException('Registre a chegada da peça antes de separar o kit'),
    );
  });

  it.each([
    ['SEPARATED', 'Este kit já foi separado'],
    ['CONFIRMED', 'Este kit já foi entregue'],
    ['CANCELLED', 'Este kit foi cancelado'],
  ])('fora de pendente (%s) recusa: %s', async (status, message) => {
    const db = buildKitDb({ status });
    await expect(separateKitInTx(db.prisma as never, SEP_ID, ACTOR, db.notifications)).rejects.toThrow(new BadRequestException(message));
    expect(db.models.kitSeparation.update).not.toHaveBeenCalled();
  });

  it('parada encerrada não separa kit', async () => {
    const db = buildKitDb({ stop: { status: 'DONE' } });
    await expect(separateKitInTx(db.prisma as never, SEP_ID, ACTOR, db.notifications)).rejects.toThrow(new BadRequestException('Esta parada já foi encerrada'));
  });
});

describe('kitWaits e closeKitRequestsInTx — o pedido de peça do kit', () => {
  it('a espera vem pelo vínculo da trilha e só enquanto o pedido aguarda', async () => {
    const db = buildKitDb();
    const id = withWait(db);
    const waits = await kitWaits(db.prisma as never, [SEP_ID]);
    expect(waits.get(SEP_ID)).toEqual([expect.objectContaining({ requestId: id, materialId: OIL, quantity: 4, reasonDescription: 'Compra em andamento' })]);
    db.requests[0]!.status = 'DELIVERED';
    expect((await kitWaits(db.prisma as never, [SEP_ID])).size).toBe(0);
  });

  it('pedido com OS ou falha nunca é tratado como pedido de kit, mesmo citado na trilha', async () => {
    const db = buildKitDb();
    withWait(db);
    db.requests[0]!.workOrderId = 'wo';
    expect((await kitWaits(db.prisma as never, [SEP_ID])).size).toBe(0);
  });

  it('openKitWaitStops dá o carro e a parada do pedido; kit de parada encerrada fica de fora', async () => {
    const db = buildKitDb();
    const id = withWait(db);
    const stops = await openKitWaitStops(db.prisma as never);
    expect(stops.get(id)).toMatchObject({ kitSeparationId: SEP_ID, scheduleId: STOP_ID, kitName: 'Kit Revisão A', vehicle: { code: '759', ccoPrefix: '81759' } });
    db.stop.status = 'CANCELLED';
    expect((await openKitWaitStops(db.prisma as never)).size).toBe(0);
  });

  it('parada encerrada: o pedido de peça do kit é cancelado e a espera termina', async () => {
    const db = buildKitDb();
    const id = withWait(db);
    const now = new Date('2026-12-30T18:00:00.000Z');
    await expect(closeKitRequestsInTx(db.prisma as never, STOP_ID, now)).resolves.toEqual([id]);
    expect(db.requests[0]!.status).toBe('CANCELLED');
    expect(db.waitings[0]!.resolvedAt).toEqual(now);
  });

  it('sem kit ou sem espera: nada a fechar', async () => {
    const db = buildKitDb();
    await expect(closeKitRequestsInTx(db.prisma as never, STOP_ID)).resolves.toEqual([]);
    await expect(closeKitRequestsInTx(db.prisma as never, 'outra-parada')).resolves.toEqual([]);
    expect(db.models.materialRequest.updateMany).not.toHaveBeenCalled();
  });
});
