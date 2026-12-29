import 'reflect-metadata';
import { BadRequestException, ForbiddenException, NotFoundException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole, deliverKitSchema, kitUsedSchema, returnKitSchema } from '@app/shared';
import { KitQueueService } from './kit-queue.service';
import { MaterialsController } from './materials.controller';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { ACTOR, FILTER, OIL, REASON_ID, SEP_ID, STOP_ID, buildKitDb, type KitScene } from '../../test/kit-fake-db';

/** 28/12/2026, 10h de São Paulo: a parada do cenário (30/12) é depois de amanhã. */
const NOW = new Date('2026-12-28T13:00:00.000Z');
const REQUEST_ROW = { id: 'mr-1', status: 'REQUESTED', workOrderId: 'wo-1', workOrderType: 'CORRECTIVE', requestedAt: '2026-12-28T11:00:00.000Z' };

function build(scene: KitScene = {}, base: { rows?: unknown[]; deliveredToday?: number } = {}) {
  const db = buildKitDb(scene);
  const baseQueue = { queue: jest.fn().mockResolvedValue({ rows: base.rows ?? [REQUEST_ROW], deliveredToday: base.deliveredToday ?? 0 }) };
  const svc = new KitQueueService(db.prisma as never, db.audit as never, db.notifications as never, baseQueue as never);
  return { svc, baseQueue, ...db };
}

const wait = { reasonCodeId: REASON_ID, expectedAt: new Date('2031-12-29T15:00:00.000Z') };

describe('KitQueueService.queue — a fila com pedidos e kits', () => {
  it('traz os pedidos como vieram e o kit da parada próxima como linha, com itens e saldo', async () => {
    const { svc } = build();
    const queue = await svc.queue(NOW);
    expect(queue.rows).toEqual([REQUEST_ROW]);
    expect(queue.kits).toHaveLength(1);
    expect(queue.kits[0]).toEqual({
      id: SEP_ID,
      scheduleId: STOP_ID,
      status: 'PENDING',
      situation: 'separate',
      vehicleCode: '759',
      packageName: 'Revisão de 10.000 km',
      targetKm: 10000,
      kitName: 'Kit Revisão A',
      scheduleStatus: 'PLANNED',
      plannedDate: '2026-12-30T00:00:00.000Z',
      dueDate: '2026-12-29T00:00:00.000Z',
      stopInDays: 2,
      // 3 dias antes do dia da parada, à meia-noite de São Paulo.
      queuedAt: '2026-12-27T03:00:00.000Z',
      items: [
        { materialId: FILTER, materialCode: 'FIL-OLEO-01', materialDescription: 'Filtro de óleo', unit: 'un', quantity: 1, stockQty: 10, availableQty: 10, covered: true, waiting: null },
        { materialId: OIL, materialCode: 'OLE-15W40', materialDescription: 'Óleo de motor 15W40', unit: 'L', quantity: 4, stockQty: 10, availableQty: 10, covered: true, waiting: null },
      ],
      missingCount: 0,
      separatedAt: null,
      separatedByName: null,
    });
  });

  it('parada marcada em cima da hora: o kit entra na fila quando a parada foi criada', async () => {
    const { svc } = build({ stop: { createdAt: new Date('2026-12-28T12:30:00.000Z') } });
    expect((await svc.queue(NOW)).kits[0]!.queuedAt).toBe('2026-12-28T12:30:00.000Z');
  });

  it('parada distante (mais de 3 dias) ainda não entra; a de daqui a 3 dias entra', async () => {
    const far = build({ stop: { plannedDate: new Date('2027-01-01T00:00:00.000Z') } });
    expect((await far.svc.queue(NOW)).kits).toEqual([]);
    const edge = build({ stop: { plannedDate: new Date('2026-12-31T00:00:00.000Z') } });
    expect((await edge.svc.queue(NOW)).kits).toHaveLength(1);
  });

  it('kit entregue, kit cancelado e parada encerrada ficam fora da fila', async () => {
    for (const scene of [{ status: 'CONFIRMED' }, { status: 'CANCELLED' }, { stop: { status: 'DONE' } }, { stop: { status: 'CANCELLED' } }] as KitScene[]) {
      expect((await build(scene).svc.queue(NOW)).kits).toEqual([]);
    }
  });

  it('preventiva encaixada (em execução) entra mesmo com a data distante, na ordem da abertura da OS', async () => {
    const { svc } = build({ stop: { status: 'IN_EXECUTION', plannedDate: new Date('2027-02-01T00:00:00.000Z'), workOrder: { openedAt: new Date('2026-12-28T09:00:00.000Z') } } });
    const [kit] = (await svc.queue(NOW)).kits;
    expect(kit).toMatchObject({ scheduleStatus: 'IN_EXECUTION', queuedAt: '2026-12-28T09:00:00.000Z' });
  });

  it('item sem saldo livre: Sem saldo, com o item marcado e contado', async () => {
    const { svc } = build({ stock: { [OIL]: 5 }, requests: [{ id: 'r1', materialId: OIL, quantity: 2, status: 'REQUESTED', workOrderId: 'wo' }] });
    const [kit] = (await svc.queue(NOW)).kits;
    expect(kit).toMatchObject({ situation: 'noStock', missingCount: 1 });
    expect(kit!.items.find((i) => i.materialId === OIL)).toMatchObject({ stockQty: 5, availableQty: 3, covered: false, waiting: null });
  });

  it('kit separado: Levar à valeta, com quem separou e quando', async () => {
    const { svc, sep } = build({ status: 'SEPARATED' });
    Object.assign(sep, { separatedById: ACTOR, separatedAt: new Date('2026-12-28T12:00:00.000Z') });
    const [kit] = (await svc.queue(NOW)).kits;
    expect(kit).toMatchObject({ status: 'SEPARATED', situation: 'deliver', separatedAt: '2026-12-28T12:00:00.000Z', separatedByName: 'Marta Almoxarife' });
  });

  it('o kit separado segura o saldo até a entrega: o outro kit do mesmo material fica Sem saldo', async () => {
    const other = {
      id: 'sep-2',
      scheduledMaintenanceId: 'stop-2',
      status: 'PENDING',
      scheduledMaintenance: {
        id: 'stop-2', status: 'CONFIRMED', targetKm: 20000, plannedDate: new Date('2026-12-29T00:00:00.000Z'), createdAt: new Date('2026-12-01T00:00:00.000Z'),
        vehicle: { code: '120', ccoPrefix: '80120' }, package: { name: 'Revisão de 20.000 km' }, workOrder: null,
      },
    };
    // 4 L de óleo no saldo e dois kits que pedem 4 L cada: o separado fica com eles.
    const { svc, material } = build({ status: 'SEPARATED', stock: { [OIL]: 4 }, extraSeps: [other] });
    const kits = (await svc.queue(NOW)).kits;
    const mine = kits.find((k) => k.id === SEP_ID)!;
    const theirs = kits.find((k) => k.id === 'sep-2')!;
    expect(mine.situation).toBe('deliver');
    expect(mine.items.find((i) => i.materialId === OIL)).toMatchObject({ stockQty: 4, availableQty: 4, covered: true });
    expect(theirs).toMatchObject({ situation: 'noStock', missingCount: 1 });
    expect(theirs.items.find((i) => i.materialId === OIL)).toMatchObject({ stockQty: 4, availableQty: 0, covered: false });
    await expect(svc.separate('sep-2', ACTOR)).rejects.toThrow('Sem saldo para 1 item do kit');
    // Entregue o primeiro, o saldo baixa uma vez e o segundo segue sem saldo, agora pelo saldo real.
    await svc.deliver(SEP_ID, { receivedByName: 'João Líder' }, ACTOR);
    expect(material(OIL).stockQty).toBe(0);
    const after = (await svc.queue(NOW)).kits;
    expect(after.map((k) => k.id)).toEqual(['sep-2']);
    expect(after[0]!.items.find((i) => i.materialId === OIL)).toMatchObject({ stockQty: 0, availableQty: 0, covered: false });
  });

  it('kit com prazo de peça informado continua na fila se a parada for reprogramada para longe', async () => {
    const { svc, stop } = build({ stock: { [OIL]: 0 } });
    await svc.waitForItem(SEP_ID, OIL, wait, ACTOR);
    stop.plannedDate = new Date('2027-01-20T00:00:00.000Z');
    const kits = (await svc.queue(NOW)).kits;
    expect(kits).toHaveLength(1);
    expect(kits[0]).toMatchObject({ id: SEP_ID, situation: 'waiting', stopInDays: 23 });
    // A peça chega pela linha do kit; sem espera em aberto, a parada distante sai da fila de novo.
    await svc.itemArrived(SEP_ID, OIL, ACTOR);
    expect((await svc.queue(NOW)).kits).toEqual([]);
  });

  it('os kits saem ordenados pela entrada na fila, o mais antigo primeiro', async () => {
    const other = {
      id: 'sep-2',
      scheduledMaintenanceId: 'stop-2',
      status: 'PENDING',
      scheduledMaintenance: {
        id: 'stop-2', status: 'CONFIRMED', targetKm: 20000, plannedDate: new Date('2026-12-29T00:00:00.000Z'), createdAt: new Date('2026-12-01T00:00:00.000Z'),
        vehicle: { code: '120', ccoPrefix: '80120' }, package: { name: 'Revisão de 20.000 km' }, workOrder: null,
      },
    };
    const { svc } = build({ extraSeps: [other] });
    expect((await svc.queue(NOW)).kits.map((k) => [k.vehicleCode, k.stopInDays])).toEqual([['120', 1], ['759', 2]]);
  });

  it('entregues hoje soma os kits entregues e diz quantos são kits', async () => {
    const { svc, models } = build({ extraSeps: [{ id: 'sep-ontem', scheduledMaintenanceId: 's-o', status: 'CONFIRMED', confirmedAt: new Date('2026-12-20T12:00:00.000Z'), scheduledMaintenance: { id: 's-o', status: 'DONE' } }] }, { deliveredToday: 5 });
    models.kitSeparation.count.mockResolvedValueOnce(2);
    const queue = await svc.queue(NOW);
    expect(queue.deliveredToday).toBe(7);
    expect(queue.deliveredKitsToday).toBe(2);
    expect(models.kitSeparation.count.mock.calls[0]![0].where).toMatchObject({ status: 'CONFIRMED', confirmedAt: { gte: expect.any(Date) } });
  });
});

describe('KitQueueService.separate — separar o kit', () => {
  it('separa sem baixar saldo, grava a trilha e devolve a linha em Levar à valeta', async () => {
    const { svc, material, stop, audit, models } = build();
    const row = await svc.separate(SEP_ID, ACTOR);
    expect(row).toMatchObject({ id: SEP_ID, status: 'SEPARATED', situation: 'deliver', separatedByName: 'Marta Almoxarife' });
    expect(stop.kitReady).toBe(true);
    expect(models.material.update).not.toHaveBeenCalled();
    expect(material(OIL).stockQty).toBe(10);
    expect(audit.write).toHaveBeenCalledWith({ actorId: ACTOR, action: 'kit.separate', entity: 'KitSeparation', entityId: SEP_ID });
  });

  it('sem saldo recusa com o motivo e não grava a trilha', async () => {
    const { svc, audit } = build({ stock: { [FILTER]: 0 } });
    await expect(svc.separate(SEP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Sem saldo para 1 item do kit. O prazo da peça se informa na fila do Almoxarifado, onde o kit aparece 3 dias antes da parada.'));
    expect(audit.write).not.toHaveBeenCalled();
  });
});

describe('KitQueueService.deliver — entregar o kit', () => {
  const body = { receivedByName: 'João Líder' };

  it('baixa o saldo de cada item uma vez, marca entregue e grava quem recebeu na trilha', async () => {
    const { svc, material, sep, stop, audit, notes } = build({ status: 'SEPARATED', stop: { kitReady: true } });
    const result = await svc.deliver(SEP_ID, body, ACTOR);
    expect(result).toMatchObject({ id: SEP_ID, scheduleId: STOP_ID, status: 'CONFIRMED', receivedByName: 'João Líder' });
    expect(sep.status).toBe('CONFIRMED');
    expect(sep.confirmedAt).toBeInstanceOf(Date);
    expect(result.deliveredAt).toBe((sep.confirmedAt as Date).toISOString());
    expect(material(OIL).stockQty).toBe(6);
    expect(material(FILTER).stockQty).toBe(9);
    // O kit segue pronto para a parada.
    expect(stop.kitReady).toBe(true);
    expect(audit.write).toHaveBeenCalledWith({
      actorId: ACTOR,
      action: 'kit.deliver',
      entity: 'KitSeparation',
      entityId: SEP_ID,
      after: {
        receivedByName: 'João Líder',
        scheduledMaintenanceId: STOP_ID,
        items: [
          { materialId: OIL, code: 'OLE-15W40', quantity: 4 },
          { materialId: FILTER, code: 'FIL-OLEO-01', quantity: 1 },
        ],
      },
    });
    expect(notes[0]).toMatchObject({
      role: 'MANUTENCAO',
      title: 'Kit da preventiva entregue: carro 81759',
      body: 'Kit Revisão A entregue na valeta a João Líder.',
      entity: 'ScheduledMaintenance',
      entityId: STOP_ID,
    });
  });

  it('o saldo não fica negativo se o cadastro estava errado', async () => {
    const { svc, material } = build({ status: 'SEPARATED', stock: { [OIL]: 1 } });
    await svc.deliver(SEP_ID, body, ACTOR);
    expect(material(OIL).stockQty).toBe(0);
  });

  it('segundo toque não baixa de novo: o kit já foi entregue', async () => {
    const { svc, material } = build({ status: 'SEPARATED' });
    await svc.deliver(SEP_ID, body, ACTOR);
    await expect(svc.deliver(SEP_ID, body, ACTOR)).rejects.toThrow(new BadRequestException('Este kit já foi entregue'));
    expect(material(OIL).stockQty).toBe(6);
  });

  it('dois toques juntos: só um passa, o outro pede para atualizar a tela', async () => {
    const { svc, models, material, audit } = build({ status: 'SEPARATED' });
    models.kitSeparation.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(svc.deliver(SEP_ID, body, ACTOR)).rejects.toThrow(new BadRequestException('Este kit acabou de mudar: atualize a tela'));
    expect(material(OIL).stockQty).toBe(10);
    expect(audit.write).not.toHaveBeenCalled();
  });

  it('kit ainda não separado: separe antes de entregar', async () => {
    const { svc, material } = build();
    await expect(svc.deliver(SEP_ID, body, ACTOR)).rejects.toThrow(new BadRequestException('Separe o kit antes de entregar'));
    expect(material(OIL).stockQty).toBe(10);
  });

  it('kit cancelado, parada encerrada e kit que não existe recusam', async () => {
    await expect(build({ status: 'CANCELLED' }).svc.deliver(SEP_ID, body, ACTOR)).rejects.toThrow(new BadRequestException('Este kit foi cancelado'));
    await expect(build({ status: 'SEPARATED', stop: { status: 'DONE' } }).svc.deliver(SEP_ID, body, ACTOR)).rejects.toThrow(new BadRequestException('Esta parada já foi encerrada'));
    await expect(build().svc.deliver('00000000-0000-4000-8000-000000000000', body, ACTOR)).rejects.toThrow(new NotFoundException('Kit não encontrado'));
  });

  it('quem recebeu é obrigatório', () => {
    expect(deliverKitSchema.safeParse({ receivedByName: ' ' }).success).toBe(false);
    expect(deliverKitSchema.safeParse({}).success).toBe(false);
    expect(deliverKitSchema.parse({ receivedByName: '  João Líder ' })).toEqual({ receivedByName: 'João Líder' });
  });
});

describe('KitQueueService.waitForItem — informar prazo de item do kit', () => {
  it('cria o pedido de peça sem OS, sem serviço e sem falha, a espera e o vínculo na trilha', async () => {
    const { svc, requests, waitings, audits, models, notes } = build({ stock: { [OIL]: 1 } });
    const row = await svc.waitForItem(SEP_ID, OIL, wait, ACTOR);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      workOrderId: null,
      workOrderTaskId: null,
      eventId: null,
      materialId: OIL,
      quantity: 4,
      status: 'WAITING_PART',
      blocksTask: true,
      requestedById: ACTOR,
    });
    expect(waitings[0]).toMatchObject({ materialRequestId: requests[0]!.id, reasonCodeId: REASON_ID, expectedAt: wait.expectedAt });
    // O vínculo é gravado na transação (tx.auditLog.create), não depois.
    expect(models.auditLog.create).toHaveBeenCalledTimes(1);
    expect(audits[0]).toEqual({
      actorId: ACTOR,
      action: 'kit.waitForPart',
      entity: 'KitSeparation',
      entityId: SEP_ID,
      after: { materialRequestId: requests[0]!.id, materialId: OIL, quantity: 4, reasonCode: 'COMPRA', expectedAt: '2031-12-29T15:00:00.000Z', scheduledMaintenanceId: STOP_ID },
    });
    expect(notes[0]).toMatchObject({
      role: 'PCM',
      title: 'Kit da preventiva do carro 81759: peça em falta',
      body: 'OLE-15W40 — Óleo de motor 15W40. Compra em andamento. Prazo previsto: 29/12. Parada em 30/12.',
      entity: 'ScheduledMaintenance',
      entityId: STOP_ID,
    });

    // O kit passa a aguardar a peça; o pedido não reserva saldo.
    expect(row.situation).toBe('waiting');
    expect(row.missingCount).toBe(0);
    expect(row.items.find((i) => i.materialId === OIL)).toMatchObject({
      covered: false,
      availableQty: 1,
      waiting: { requestId: requests[0]!.id, reasonDescription: 'Compra em andamento', expectedAt: '2031-12-29T15:00:00.000Z' },
    });
  });

  it('prazo que já passou aparece como Prazo vencido', async () => {
    const { svc } = build({ stock: { [OIL]: 1 } });
    await svc.waitForItem(SEP_ID, OIL, { ...wait, expectedAt: new Date('2026-12-20T15:00:00.000Z') }, ACTOR);
    const [kit] = (await svc.queue(NOW)).kits;
    expect(kit!.situation).toBe('overdue');
    expect(kit!.items.find((i) => i.materialId === OIL)!.waiting!.isOverdue).toBe(true);
  });

  it('outro item ainda sem saldo e sem prazo: o kit segue em Sem saldo', async () => {
    const { svc } = build({ stock: { [OIL]: 1, [FILTER]: 0 } });
    const row = await svc.waitForItem(SEP_ID, OIL, wait, ACTOR);
    expect(row).toMatchObject({ situation: 'noStock', missingCount: 1 });
  });

  it('item com saldo recusa: é só separar', async () => {
    const { svc, requests } = build();
    await expect(svc.waitForItem(SEP_ID, OIL, wait, ACTOR)).rejects.toThrow(new BadRequestException('Este item tem saldo: separe o kit'));
    expect(requests).toHaveLength(0);
  });

  it('item que não é do kit recusa', async () => {
    const { svc } = build({ items: { [OIL]: 4 }, stock: { [FILTER]: 0 } });
    await expect(svc.waitForItem(SEP_ID, FILTER, wait, ACTOR)).rejects.toThrow(new BadRequestException('Este item não faz parte do kit'));
  });

  it('prazo repetido para o mesmo item recusa', async () => {
    const { svc, requests } = build({ stock: { [OIL]: 1 } });
    await svc.waitForItem(SEP_ID, OIL, wait, ACTOR);
    await expect(svc.waitForItem(SEP_ID, OIL, wait, ACTOR)).rejects.toThrow(new BadRequestException('Este item já tem prazo informado'));
    expect(requests).toHaveLength(1);
  });

  it('motivo de outra lista ou desativado recusa, como no pedido', async () => {
    const other = build({ stock: { [OIL]: 1 }, reason: { id: REASON_ID, code: 'X', description: 'X', list: 'SCHEDULE_RESCHEDULE', isActive: true } });
    await expect(other.svc.waitForItem(SEP_ID, OIL, wait, ACTOR)).rejects.toThrow(new BadRequestException('Motivo inválido para a espera de peça'));
    const off = build({ stock: { [OIL]: 1 }, reason: { id: REASON_ID, code: 'X', description: 'X', list: 'PART_WAITING', isActive: false } });
    await expect(off.svc.waitForItem(SEP_ID, OIL, wait, ACTOR)).rejects.toThrow(new BadRequestException('Este código de motivo está desativado'));
    expect(off.requests).toHaveLength(0);
  });

  it('kit já separado não recebe prazo', async () => {
    const { svc } = build({ status: 'SEPARATED', stock: { [OIL]: 1 } });
    await expect(svc.waitForItem(SEP_ID, OIL, wait, ACTOR)).rejects.toThrow(new BadRequestException('Este kit já foi separado'));
  });
});

describe('KitQueueService.itemArrived — a peça do kit chegou', () => {
  it('soma o saldo, fecha o pedido e a espera, e o kit volta a A separar', async () => {
    const { svc, material, requests, waitings, audit, notes } = build({ stock: { [OIL]: 1 } });
    await svc.waitForItem(SEP_ID, OIL, wait, ACTOR);
    const row = await svc.itemArrived(SEP_ID, OIL, ACTOR);

    expect(material(OIL).stockQty).toBe(5);
    expect(requests[0]).toMatchObject({ status: 'DELIVERED', deliveredById: ACTOR, receivedByName: 'Kit da preventiva' });
    expect(waitings[0]!.resolvedAt).toBeInstanceOf(Date);
    expect(waitings[0]!.arrivalNotifiedAt).toBeInstanceOf(Date);
    expect(row).toMatchObject({ situation: 'separate', missingCount: 0 });
    expect(row.items.find((i) => i.materialId === OIL)).toMatchObject({ stockQty: 5, availableQty: 5, covered: true, waiting: null });
    expect(notes[1]).toMatchObject({
      role: 'PCM',
      title: 'Peça do kit chegou: carro 81759',
      body: 'OLE-15W40 — Óleo de motor 15W40 (4). O kit Revisão A já pode ser separado.',
    });
    expect(audit.write).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'kit.partArrived', entity: 'KitSeparation', entityId: SEP_ID, after: expect.objectContaining({ materialRequestId: requests[0]!.id, quantity: 4 }) }),
    );
    // Depois da chegada o kit separa e entrega: a baixa do item acontece uma vez só.
    await svc.separate(SEP_ID, ACTOR);
    await svc.deliver(SEP_ID, { receivedByName: 'João Líder' }, ACTOR);
    expect(material(OIL).stockQty).toBe(1);
  });

  it('com outro item ainda em falta, o kit volta a Sem saldo e o aviso diz que ainda aguarda', async () => {
    const { svc, notes } = build({ stock: { [OIL]: 1, [FILTER]: 0 } });
    await svc.waitForItem(SEP_ID, OIL, wait, ACTOR);
    const row = await svc.itemArrived(SEP_ID, OIL, ACTOR);
    expect(row).toMatchObject({ situation: 'noStock', missingCount: 1 });
    expect(notes[1]!.body).toBe('OLE-15W40 — Óleo de motor 15W40 (4). O kit ainda aguarda outro item.');
  });

  it('item sem espera em aberto recusa, e o segundo toque não soma o saldo de novo', async () => {
    const { svc, material } = build({ stock: { [OIL]: 1 } });
    await expect(svc.itemArrived(SEP_ID, OIL, ACTOR)).rejects.toThrow(new BadRequestException('Este item não está aguardando peça'));
    await svc.waitForItem(SEP_ID, OIL, wait, ACTOR);
    await svc.itemArrived(SEP_ID, OIL, ACTOR);
    await expect(svc.itemArrived(SEP_ID, OIL, ACTOR)).rejects.toThrow(new BadRequestException('Este item não está aguardando peça'));
    expect(material(OIL).stockQty).toBe(5);
  });
});

describe('KitQueueService.returnKit — devolver o kit entregue de parada cancelada', () => {
  const DELIVERED_AT = new Date('2026-12-26T14:00:00.000Z');
  const CANCELLED_AT = new Date('2026-12-27T18:30:00.000Z');
  /** O kit entregue (saldo já baixado: 6 de óleo, 9 de filtro) e a parada cancelada no dia seguinte. */
  function delivered(scene: KitScene = {}, trail = true) {
    const all = build({ status: 'CONFIRMED', stock: { [OIL]: 6, [FILTER]: 9 }, ...scene, stop: { status: 'CANCELLED', updatedAt: CANCELLED_AT, ...scene.stop } });
    all.sep.confirmedAt = DELIVERED_AT;
    if (trail) {
      all.audits.push(
        { action: 'kit.deliver', entity: 'KitSeparation', entityId: SEP_ID, createdAt: DELIVERED_AT, after: { receivedByName: 'João Líder', items: [{ materialId: OIL, code: 'OLE-15W40', quantity: 4 }, { materialId: FILTER, code: 'FIL-OLEO-01', quantity: 1 }] } },
        { action: 'schedule.cancel', entity: 'ScheduledMaintenance', entityId: STOP_ID, createdAt: CANCELLED_AT },
      );
    }
    return all;
  }

  it('a fila mostra o kit entregue de parada cancelada como A devolver, com os itens que saíram na entrega', async () => {
    const { svc } = delivered();
    const queue = await svc.queue(NOW);
    expect(queue.kits).toHaveLength(1);
    expect(queue.kits[0]).toMatchObject({
      id: SEP_ID,
      status: 'CONFIRMED',
      situation: 'return',
      scheduleStatus: 'CANCELLED',
      vehicleCode: '759',
      kitName: 'Kit Revisão A',
      deliveredAt: DELIVERED_AT.toISOString(),
      cancelledAt: CANCELLED_AT.toISOString(),
      // Entra na fila pela hora do cancelamento.
      queuedAt: CANCELLED_AT.toISOString(),
      missingCount: 0,
    });
    expect(queue.kits[0]!.items.map((i) => [i.materialCode, i.quantity, i.stockQty])).toEqual([
      ['FIL-OLEO-01', 1, 9],
      ['OLE-15W40', 4, 6],
    ]);
  });

  it('só de parada cancelada: kit entregue de parada em aberto ou concluída não aparece nem se devolve', async () => {
    for (const status of ['PLANNED', 'CONFIRMED', 'IN_EXECUTION', 'DONE']) {
      const { svc, material } = delivered({ stop: { status } });
      expect((await svc.queue(NOW)).kits).toEqual([]);
      await expect(svc.returnKit(SEP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Só se devolve o kit de uma parada cancelada'));
      expect(material(OIL).stockQty).toBe(6);
    }
  });

  it('devolve: soma ao saldo o que saiu na entrega, marca a devolução na trilha e tira o kit da fila', async () => {
    const { svc, material, sep, audits, notes } = delivered();
    const result = await svc.returnKit(SEP_ID, ACTOR);
    expect(result).toMatchObject({ id: SEP_ID, scheduleId: STOP_ID, status: 'RETURNED' });
    expect(result.items).toEqual([
      { materialId: OIL, code: 'OLE-15W40', quantity: 4 },
      { materialId: FILTER, code: 'FIL-OLEO-01', quantity: 1 },
    ]);
    expect(material(OIL).stockQty).toBe(10);
    expect(material(FILTER).stockQty).toBe(10);
    // Sem coluna nova: o kit devolvido fica cancelado, e a trilha diz que foi devolvido, por quem e o quê.
    expect(sep.status).toBe('CANCELLED');
    expect(sep.confirmedAt).toEqual(DELIVERED_AT);
    expect(audits.find((a) => a.action === 'kit.return')).toMatchObject({
      actorId: ACTOR,
      entity: 'KitSeparation',
      entityId: SEP_ID,
      before: { status: 'CONFIRMED' },
      after: { status: 'CANCELLED', scheduledMaintenanceId: STOP_ID, returnedAt: result.returnedAt, items: result.items },
    });
    expect(notes[0]).toMatchObject({ role: 'PCM', title: 'Kit devolvido ao saldo: carro 81759', body: 'Kit Revisão A da parada cancelada: 2 itens voltaram ao saldo.' });
    expect((await svc.queue(NOW)).kits).toEqual([]);
  });

  it('a quantidade devolvida é a da entrega, mesmo se o cadastro do kit mudou depois', async () => {
    const { svc, material, sep } = delivered();
    // O kit hoje pede 6 de óleo; na entrega saíram 4.
    (sep.kit.items as { materialId: string; quantity: number }[]).find((i) => i.materialId === OIL)!.quantity = 6;
    await svc.returnKit(SEP_ID, ACTOR);
    expect(material(OIL).stockQty).toBe(10);
  });

  it('sem a trilha da entrega (dado antigo), devolve os itens do kit e usa a última mudança da parada como data do cancelamento', async () => {
    const { svc, material } = delivered({}, false);
    expect((await svc.queue(NOW)).kits[0]).toMatchObject({ situation: 'return', cancelledAt: CANCELLED_AT.toISOString() });
    await svc.returnKit(SEP_ID, ACTOR);
    expect(material(OIL).stockQty).toBe(10);
    expect(material(FILTER).stockQty).toBe(10);
  });

  it('não devolve duas vezes: o segundo toque encontra o kit já devolvido e o saldo não soma de novo', async () => {
    const { svc, material } = delivered();
    await svc.returnKit(SEP_ID, ACTOR);
    await expect(svc.returnKit(SEP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Este kit já foi devolvido ao saldo'));
    expect(material(OIL).stockQty).toBe(10);
    expect(material(FILTER).stockQty).toBe(10);
  });

  it('dois toques juntos: só um passa, o outro pede para atualizar a tela e não mexe no saldo', async () => {
    const { svc, models, material, audits } = delivered();
    models.kitSeparation.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(svc.returnKit(SEP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Este kit acabou de mudar: atualize a tela'));
    expect(material(OIL).stockQty).toBe(6);
    expect(audits.some((a) => a.action === 'kit.return')).toBe(false);
    // A devolução roda com o kit travado.
    expect(models.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('kit que não foi entregue não tem o que devolver', async () => {
    await expect(build({ status: 'PENDING' }).svc.returnKit(SEP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Este kit ainda não foi entregue: não há o que devolver'));
    await expect(build({ status: 'SEPARATED' }).svc.returnKit(SEP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Este kit ainda não foi entregue: não há o que devolver'));
    await expect(build({ status: 'CANCELLED', stop: { status: 'CANCELLED' } }).svc.returnKit(SEP_ID, ACTOR)).rejects.toThrow(
      new BadRequestException('Este kit foi cancelado sem entrega: não há o que devolver'),
    );
    await expect(build().svc.returnKit('00000000-0000-4000-8000-000000000000', ACTOR)).rejects.toThrow(new NotFoundException('Kit não encontrado'));
  });

  it('devolução inteira: a resposta diz que nada ficou como usado e a trilha não ganha campo a mais', async () => {
    const { svc, audits } = delivered();
    const result = await svc.returnKit(SEP_ID, ACTOR, {});
    expect(result.status).toBe('RETURNED');
    expect(result.usedItems).toEqual([]);
    const trail = audits.find((a) => a.action === 'kit.return')!;
    expect(Object.keys(trail.after).sort()).toEqual(['items', 'returnedAt', 'scheduledMaintenanceId', 'status']);
  });

  describe('devolução parcial: parte volta ao saldo, parte foi usada', () => {
    it('soma só o informado, grava o que voltou e o que foi usado na trilha e avisa o PCM', async () => {
      const { svc, material, sep, audits, notes } = delivered();
      // Saíram 4 de óleo e 1 filtro: voltam 1,5 de óleo e nenhum filtro.
      const result = await svc.returnKit(SEP_ID, ACTOR, { items: [{ materialId: OIL, quantity: 1.5 }, { materialId: FILTER, quantity: 0 }], note: 'Troca de óleo feita antes do cancelamento' });
      expect(material(OIL).stockQty).toBe(7.5);
      expect(material(FILTER).stockQty).toBe(9);
      expect(sep.status).toBe('CANCELLED');
      expect(result).toMatchObject({ status: 'RETURNED', items: [{ materialId: OIL, code: 'OLE-15W40', quantity: 1.5 }] });
      expect(result.usedItems).toEqual([
        { materialId: OIL, code: 'OLE-15W40', quantity: 2.5 },
        { materialId: FILTER, code: 'FIL-OLEO-01', quantity: 1 },
      ]);
      expect(audits.find((a) => a.action === 'kit.return')).toMatchObject({
        actorId: ACTOR,
        entity: 'KitSeparation',
        entityId: SEP_ID,
        before: { status: 'CONFIRMED' },
        after: { status: 'CANCELLED', scheduledMaintenanceId: STOP_ID, items: result.items, usedItems: result.usedItems, note: 'Troca de óleo feita antes do cancelamento' },
      });
      expect(audits.some((a) => a.action === 'kit.used')).toBe(false);
      expect(notes[0]).toMatchObject({
        role: 'PCM',
        title: 'Kit devolvido em parte: carro 81759',
        body: 'Kit Revisão A da parada cancelada: 1 item voltou ao saldo e 2 foram baixados como usados. Observação: Troca de óleo feita antes do cancelamento.',
      });
      expect((await svc.queue(NOW)).kits).toEqual([]);
    });

    it('o item que não vem na lista volta inteiro', async () => {
      const { svc, material } = delivered();
      const result = await svc.returnKit(SEP_ID, ACTOR, { items: [{ materialId: FILTER, quantity: 0 }] });
      expect(material(OIL).stockQty).toBe(10);
      expect(material(FILTER).stockQty).toBe(9);
      expect(result.usedItems).toEqual([{ materialId: FILTER, code: 'FIL-OLEO-01', quantity: 1 }]);
    });

    it('não devolve mais do que saiu na entrega, nem item que não saiu nela', async () => {
      const { svc, material, sep } = delivered();
      await expect(svc.returnKit(SEP_ID, ACTOR, { items: [{ materialId: OIL, quantity: 5 }] })).rejects.toThrow(
        new BadRequestException('Não dá para devolver mais do que saiu na entrega: OLE-15W40 saiu com 4'),
      );
      await expect(svc.returnKit(SEP_ID, ACTOR, { items: [{ materialId: '33333333-3333-4333-8333-333333333333', quantity: 1 }] })).rejects.toThrow(
        new BadRequestException('Este item não saiu na entrega do kit'),
      );
      expect(material(OIL).stockQty).toBe(6);
      expect(sep.status).toBe('CONFIRMED');
    });

    it('todas as quantidades em zero valem como "Kit foi usado": nada soma e a trilha é kit.used', async () => {
      const { svc, material, audits } = delivered();
      const result = await svc.returnKit(SEP_ID, ACTOR, { items: [{ materialId: OIL, quantity: 0 }, { materialId: FILTER, quantity: 0 }] });
      expect(result.status).toBe('USED');
      expect(material(OIL).stockQty).toBe(6);
      expect(material(FILTER).stockQty).toBe(9);
      expect(audits.some((a) => a.action === 'kit.return')).toBe(false);
      expect(audits.some((a) => a.action === 'kit.used')).toBe(true);
    });

    it('a quantidade a devolver não pode ser negativa, e a lista é opcional', () => {
      expect(returnKitSchema.safeParse({ items: [{ materialId: OIL, quantity: -1 }] }).success).toBe(false);
      expect(returnKitSchema.parse({})).toEqual({});
      expect(returnKitSchema.parse({ items: [{ materialId: OIL, quantity: '2' }], note: '  ok ' })).toEqual({ items: [{ materialId: OIL, quantity: 2 }], note: 'ok' });
      expect(kitUsedSchema.parse({ note: ' consumido ' })).toEqual({ note: 'consumido' });
    });
  });
});

describe('KitQueueService.markUsed — kit entregue que foi consumido na oficina', () => {
  const DELIVERED_AT = new Date('2026-12-26T14:00:00.000Z');
  const CANCELLED_AT = new Date('2026-12-27T18:30:00.000Z');
  function delivered(scene: KitScene = {}) {
    const all = build({ status: 'CONFIRMED', stock: { [OIL]: 6, [FILTER]: 9 }, ...scene, stop: { status: 'CANCELLED', updatedAt: CANCELLED_AT, ...scene.stop } });
    all.sep.confirmedAt = DELIVERED_AT;
    all.audits.push(
      { action: 'kit.deliver', entity: 'KitSeparation', entityId: SEP_ID, createdAt: DELIVERED_AT, after: { receivedByName: 'João Líder', items: [{ materialId: OIL, code: 'OLE-15W40', quantity: 4 }, { materialId: FILTER, code: 'FIL-OLEO-01', quantity: 1 }] } },
      { action: 'schedule.cancel', entity: 'ScheduledMaintenance', entityId: STOP_ID, createdAt: CANCELLED_AT },
    );
    return all;
  }

  it('não soma saldo, sai da fila de devolução e grava quem, quando, os itens e a observação na trilha kit.used', async () => {
    const { svc, material, models, sep, audits, notes } = delivered();
    expect((await svc.queue(NOW)).kits.map((k) => k.situation)).toEqual(['return']);
    const result = await svc.markUsed(SEP_ID, ACTOR, { note: 'Kit aplicado no carro 81759 antes do cancelamento' });

    expect(material(OIL).stockQty).toBe(6);
    expect(material(FILTER).stockQty).toBe(9);
    expect(models.material.update).not.toHaveBeenCalled();
    // Sem coluna nova: o mesmo estado final do devolvido; quem distingue é a trilha.
    expect(sep.status).toBe('CANCELLED');
    expect(result).toMatchObject({ id: SEP_ID, scheduleId: STOP_ID, status: 'USED', items: [] });
    expect(result.usedItems).toEqual([
      { materialId: OIL, code: 'OLE-15W40', quantity: 4 },
      { materialId: FILTER, code: 'FIL-OLEO-01', quantity: 1 },
    ]);
    expect(audits.find((a) => a.action === 'kit.used')).toEqual({
      actorId: ACTOR,
      action: 'kit.used',
      entity: 'KitSeparation',
      entityId: SEP_ID,
      before: { status: 'CONFIRMED' },
      after: { status: 'CANCELLED', scheduledMaintenanceId: STOP_ID, usedAt: result.returnedAt, items: result.usedItems, note: 'Kit aplicado no carro 81759 antes do cancelamento' },
    });
    expect(audits.some((a) => a.action === 'kit.return')).toBe(false);
    expect(notes[0]).toMatchObject({
      role: 'PCM',
      title: 'Kit baixado como usado: carro 81759',
      body: 'Kit Revisão A da parada cancelada: consumido na oficina, nenhum item voltou ao saldo. Observação: Kit aplicado no carro 81759 antes do cancelamento.',
      entity: 'ScheduledMaintenance',
      entityId: STOP_ID,
    });
    expect((await svc.queue(NOW)).kits).toEqual([]);
  });

  it('não repete: a segunda baixa diz que o kit já foi baixado como usado', async () => {
    const { svc, audits, material } = delivered();
    await svc.markUsed(SEP_ID, ACTOR);
    await expect(svc.markUsed(SEP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Este kit já foi baixado como usado'));
    expect(audits.filter((a) => a.action === 'kit.used')).toHaveLength(1);
    expect(material(OIL).stockQty).toBe(6);
  });

  it('não devolve depois: o kit baixado como usado não volta ao saldo', async () => {
    const { svc, material } = delivered();
    await svc.markUsed(SEP_ID, ACTOR);
    await expect(svc.returnKit(SEP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Este kit já foi baixado como usado'));
    expect(material(OIL).stockQty).toBe(6);
    expect(material(FILTER).stockQty).toBe(9);
  });

  it('o kit já devolvido não pode ser baixado como usado', async () => {
    const { svc, material } = delivered();
    await svc.returnKit(SEP_ID, ACTOR);
    await expect(svc.markUsed(SEP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Este kit já foi devolvido ao saldo'));
    expect(material(OIL).stockQty).toBe(10);
  });

  it('dois toques juntos: só um passa, com o kit travado', async () => {
    const { svc, models, audits } = delivered();
    models.kitSeparation.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(svc.markUsed(SEP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Este kit acabou de mudar: atualize a tela'));
    expect(audits.some((a) => a.action === 'kit.used')).toBe(false);
    expect(models.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('só o kit entregue de parada cancelada', async () => {
    await expect(build({ status: 'SEPARATED' }).svc.markUsed(SEP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Este kit ainda não foi entregue: não há o que baixar'));
    await expect(build({ status: 'CANCELLED', stop: { status: 'CANCELLED' } }).svc.markUsed(SEP_ID, ACTOR)).rejects.toThrow(
      new BadRequestException('Este kit foi cancelado sem entrega: não há o que baixar'),
    );
    await expect(delivered({ stop: { status: 'DONE' } }).svc.markUsed(SEP_ID, ACTOR)).rejects.toThrow(new BadRequestException('Só se baixa como usado o kit de uma parada cancelada'));
    await expect(build().svc.markUsed('00000000-0000-4000-8000-000000000000', ACTOR)).rejects.toThrow(new NotFoundException('Kit não encontrado'));
  });
});

describe('Rotas do kit na fila — perfil', () => {
  const guard = new RolesGuard(new Reflector());
  const as = (role: UserRole, handler: (...args: never[]) => unknown) =>
    ({
      getHandler: () => handler,
      getClass: () => MaterialsController,
      switchToHttp: () => ({ getRequest: () => ({ user: { sub: ACTOR, role } }) }),
    }) as unknown as ExecutionContext;
  const routes = [
    ['separar', MaterialsController.prototype.separateKit],
    ['entregar', MaterialsController.prototype.deliverKit],
    ['informar prazo', MaterialsController.prototype.waitForKitItem],
    ['peça chegou', MaterialsController.prototype.kitItemArrived],
    ['devolver kit', MaterialsController.prototype.returnKit],
    ['kit foi usado', MaterialsController.prototype.kitUsed],
  ] as const;

  it.each(routes)('%s: só Almoxarifado e Administrador', (_name, handler) => {
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([UserRole.ADMIN, UserRole.ESTOQUE]);
    expect(guard.canActivate(as(UserRole.ESTOQUE, handler))).toBe(true);
    expect(guard.canActivate(as(UserRole.ADMIN, handler))).toBe(true);
    for (const role of [UserRole.PCM, UserRole.MANUTENCAO, UserRole.MECANICO, UserRole.PLANTAO]) {
      expect(() => guard.canActivate(as(role, handler))).toThrow(ForbiddenException);
    }
  });

  it('as rotas passam a observação e as quantidades ao serviço', async () => {
    const kitQueue = { returnKit: jest.fn().mockResolvedValue({}), markUsed: jest.fn().mockResolvedValue({}) };
    const controller = new MaterialsController({} as never, kitQueue as never);
    await controller.returnKit(SEP_ID, { items: [{ materialId: OIL, quantity: 2 }], note: 'obs' }, ACTOR);
    expect(kitQueue.returnKit).toHaveBeenCalledWith(SEP_ID, ACTOR, { items: [{ materialId: OIL, quantity: 2 }], note: 'obs' });
    await controller.kitUsed(SEP_ID, { note: 'consumido' }, ACTOR);
    expect(kitQueue.markUsed).toHaveBeenCalledWith(SEP_ID, ACTOR, { note: 'consumido' });
  });

  it('a fila é leitura de qualquer perfil logado e sai do serviço do kit', async () => {
    expect(Reflect.getMetadata(ROLES_KEY, MaterialsController.prototype.queue)).toBeUndefined();
    const kitQueue = { queue: jest.fn().mockResolvedValue({ rows: [], kits: [], deliveredToday: 0, deliveredKitsToday: 0 }) };
    const controller = new MaterialsController({} as never, kitQueue as never);
    await expect(controller.queue()).resolves.toEqual({ rows: [], kits: [], deliveredToday: 0, deliveredKitsToday: 0 });
  });
});
