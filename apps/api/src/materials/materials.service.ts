import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  DowntimeCause,
  EventStatus,
  MaterialRequestStatus,
  PoolComponentStatus,
  QueueStatus,
  ReasonCodeList,
  TaskStatus,
  UserRole,
  WorkOrderStatus,
} from '@prisma/client';
import type { Prisma } from '@prisma/client';
import {
  MATERIAL_STATUSES_BLOCKING,
  isAwaitingWithdrawal,
  TASK_STATUSES_SETTLED,
  type CreatePoolComponentInput,
  type ConfirmReceiptInput,
  type DeliverMaterialInput,
  type DeliverPartialInput,
  type LoanToolInput,
  type MaterialOption,
  type MaterialQuery,
  type MaterialQueue,
  type MaterialRequestRow,
  type OpenPurchaseRef,
  type PoolComponentRow,
  type PoolMovementInput,
  type RequestMaterialInput,
  type SeparateMaterialInput,
  type KanbanRow,
  type ToolRow,
  type WaitForPartInput,
  subOsNumber,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { DowntimeService } from '../common/downtime.service';
import { holderOf, linkGroupOf } from '../common/linked-work-order';
import { syncVehicleWithWorkOrder } from '../common/vehicle-status';
import { NotificationsService } from '../common/notifications.service';
import { createEventTask } from '../work-orders/event-task';
import { createMaterialRequestInTx } from './material-request';
import { closeKitWaitByPurchaseInTx, kitHeldQty, kitHoldsByMaterial, openKitWaitStops, type KitWaitStop } from './kit-separation';
import { heldAheadWhere, holdsAhead, partialLinks, round, writePartialLink, type PartialLink, type QueuePlace } from './partial-delivery';
import { PURCHASE_ON_THE_WAY, openPurchasesByMaterial } from './material-purchase';
import { fmtScheduleDay } from '../common/schedule-day-range';
import { loadTechnicianNames, taskTechnicianIds, technicianNamesOf } from '../common/task-technicians';

/**
 * E5 — materiais, pool e ferramentas (RF-23 a RF-28).
 *
 * O PRD lista "indisponibilidade sem causa medida" entre as cinco dores e quer
 * reduzir a fatia de material a cada trimestre. Por isso material em aberto não
 * é só um aviso: bloqueia a sub-OS e muda a causa do relógio da OS-mãe, para
 * que o tempo perdido com peça apareça separado na decomposição.
 */
@Injectable()
export class MaterialsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly downtime: DowntimeService,
    private readonly notifications: NotificationsService,
  ) {}

  /** RF-23 — início da cadeia solicitado → separado → entregue. */
  async request(input: RequestMaterialInput, actorId: string): Promise<MaterialRequestRow> {
    const created = await this.prisma.$transaction(async (tx) => {
      const target = input.eventId ? await this.eventTarget(tx, input.eventId) : await this.taskTarget(tx, input.workOrderTaskId!);
      return createMaterialRequestInTx(tx, {
        materialId: input.materialId,
        quantity: input.quantity,
        blocksTask: input.blocksTask,
        ...target,
        actorId,
      });
    });

    await this.audit.write({
      actorId,
      action: 'material.request',
      entity: 'MaterialRequest',
      entityId: created.id,
      after: { materialId: input.materialId, quantity: input.quantity, blocksTask: created.blocksTask, eventId: input.eventId ?? null },
    });

    return this.findOne(created.id);
  }

  /** Pedido da oficina: a sub-OS precisa estar numa OS ainda aberta. */
  private async taskTarget(tx: Prisma.TransactionClient, workOrderTaskId: string) {
    const task = await tx.workOrderTask.findUnique({
      where: { id: workOrderTaskId },
      include: { workOrder: { select: { id: true, status: true } } },
    });
    if (!task) throw new NotFoundException('Serviço não encontrado');
    if (task.workOrder.status === WorkOrderStatus.RELEASED) throw new BadRequestException('A OS já foi liberada');
    if (task.workOrder.status === WorkOrderStatus.CANCELLED) throw new BadRequestException('A OS foi cancelada');
    return { workOrderId: task.workOrderId, workOrderTaskId: task.id };
  }

  /**
   * Pedido pela falha (triagem): sem OS, o pedido fica preso à falha e passa para a OS
   * quando ela abrir; com a OS já aberta, vai direto para o serviço aberto dela.
   */
  private async eventTarget(tx: Prisma.TransactionClient, eventId: string) {
    // Trava a falha até gravar o pedido: o desfecho do socorro (que fecha a falha ou abre a OS)
    // espera, e depois enxerga o pedido para cancelar ou passar para a OS. Nunca fica órfão.
    await tx.$queryRaw`SELECT id FROM failure_events WHERE id = ${eventId}::uuid FOR UPDATE`;
    const event = await tx.failureEvent.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        status: true,
        isImported: true,
        triage: { select: { id: true } },
        workOrder: { select: { id: true, status: true, techClosedAt: true, tasks: { select: { id: true, code: true, status: true }, orderBy: { code: 'asc' } } } },
      },
    });
    if (!event) throw new NotFoundException('Falha não encontrada');
    const wo = event.workOrder;
    if (!wo) {
      if (event.isImported || event.status === EventStatus.CLOSED || event.status === EventStatus.CANCELLED) {
        throw new BadRequestException('A falha já foi encerrada: não recebe solicitação de peça');
      }
      // Antes da triagem o carro da falha ainda pode ser corrigido: a peça se pede na própria triagem.
      if (!event.triage) throw new BadRequestException('A peça desta falha se solicita na triagem');
      return { workOrderId: null, workOrderTaskId: null, eventId };
    }
    if (wo.status === WorkOrderStatus.RELEASED) throw new BadRequestException('A OS desta falha já foi liberada');
    if (wo.status === WorkOrderStatus.CANCELLED) throw new BadRequestException('A OS desta falha foi cancelada');
    if (wo.techClosedAt) throw new BadRequestException('A OS desta falha já foi encerrada tecnicamente');
    const isOpen = (t: { status: TaskStatus }) => t.status !== TaskStatus.CANCELLED && !TASK_STATUSES_SETTLED.includes(t.status);
    let task = wo.tasks.find((t) => t.code === 'S01' && isOpen(t)) ?? wo.tasks.find(isOpen);
    if (!task && !wo.tasks.some((t) => t.status !== TaskStatus.CANCELLED)) {
      // A OS da falha ainda sem serviço: o serviço da falha nasce aqui, como na Garagem.
      await createEventTask(tx, wo.id);
      task = (await tx.workOrderTask.findMany({ where: { workOrderId: wo.id }, select: { id: true, code: true, status: true } })).find(isOpen);
    }
    if (!task) throw new BadRequestException('A OS desta falha não tem serviço aberto para receber a peça');
    return { workOrderId: wo.id, workOrderTaskId: task.id, eventId };
  }

  async separate(
    id: string,
    input: SeparateMaterialInput,
    actorId: string,
  ): Promise<MaterialRequestRow> {
    const request = await this.requirePending(id);
    if (request.status !== MaterialRequestStatus.REQUESTED &&
        request.status !== MaterialRequestStatus.WAITING_PART) {
      throw new BadRequestException('Só é possível separar uma solicitação em aberto');
    }
    // A peça em falta chega pelo "Material chegou", que dá entrada no saldo; separar sem ela
    // baixaria na entrega o que outros pedidos reservaram.
    // Entre pedidos que esperam saldo vale a fila: o mais novo não reserva à frente do mais antigo.
    const others = await this.prisma.materialRequest.aggregate({
      where: heldAheadWhere(request),
      _sum: { quantity: true },
    });
    // O kit de preventiva já separado também segura o saldo até a entrega dele.
    const kitHeld = kitHeldQty((await kitHoldsByMaterial(this.prisma, [request.materialId])).get(request.materialId));
    const free = Number(request.material.stockQty) - Number(others._sum.quantity ?? 0) - kitHeld;
    if (request.blocksTask && (request.status === MaterialRequestStatus.WAITING_PART || free < Number(request.quantity))) {
      throw new BadRequestException('Sem saldo livre: registre a chegada da peça em "Material chegou"');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.materialRequest.update({
        where: { id },
        data: {
          status: MaterialRequestStatus.SEPARATED,
          separatedById: actorId,
          separatedAt: new Date(),
          serialNumber: input.serialNumber,
        },
      });

      // A chegada da peça encerra a espera e devolve o relógio para execução.
      if (request.partWaiting && !request.partWaiting.resolvedAt) {
        await tx.partWaiting.update({
          where: { id: request.partWaiting.id },
          data: { resolvedAt: new Date(), arrivalNotifiedAt: new Date() },
        });
        await this.restoreExecutionClock(tx, request.workOrderId);
      }
    });

    return this.findOne(id);
  }

  /**
   * "Material chegou": a peça que faltava (sem saldo ou aguardando peça) entrou no
   * almoxarifado. A quantidade pedida entra no saldo e sai separada para o pedido;
   * a espera termina e, se nada mais falta, a OS deixa "aguardando peça" (o relógio
   * volta para a execução, ou para a fila se o carro ainda não entrou na valeta).
   * Manutenção e PCM ficam sabendo; a entrega na valeta é que solta a sub-OS.
   */
  async arrived(id: string, actorId: string): Promise<MaterialRequestRow> {
    const request = await this.requirePending(id);
    if (!request.blocksTask) throw new BadRequestException('Este material está a retirar: não falta no almoxarifado');
    if (request.status !== MaterialRequestStatus.REQUESTED && request.status !== MaterialRequestStatus.WAITING_PART) {
      throw new BadRequestException('A chegada vale para o material em falta, ainda não separado');
    }
    // Com compra a caminho, a peça entra pelo recebimento da compra ("Compra chegou"), que soma o saldo
    // uma vez e libera os pedidos que aguardam. Somar por aqui também daria entrada em dobro.
    // Lido fora da transação (ver openPurchasesByMaterial).
    if ((await openPurchasesByMaterial(this.prisma, [request.materialId])).has(request.materialId)) {
      throw new BadRequestException(PURCHASE_ON_THE_WAY);
    }

    await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      // Só passa quem ainda vê o estado lido: dois toques juntos não somam o saldo duas vezes.
      const claimed = await tx.materialRequest.updateMany({
        where: { id, status: request.status },
        data: { status: MaterialRequestStatus.SEPARATED, separatedById: actorId, separatedAt: now },
      });
      if (claimed.count === 0) throw new BadRequestException('Esta solicitação acabou de mudar: atualize a tela');
      await tx.material.update({ where: { id: request.materialId }, data: { stockQty: { increment: request.quantity } } });

      if (request.partWaiting && !request.partWaiting.resolvedAt) {
        await tx.partWaiting.update({ where: { id: request.partWaiting.id }, data: { resolvedAt: now, arrivalNotifiedAt: now } });
      }
      await this.restoreExecutionClock(tx, request.workOrderId);
      await this.notifyArrival(tx, request, false);
    });

    await this.audit.write({
      actorId,
      action: 'material.arrived',
      entity: 'MaterialRequest',
      entityId: id,
      after: { quantity: Number(request.quantity), workOrderId: request.workOrderId, eventId: request.eventId },
    });

    return this.findOne(id);
  }

  /** O aviso da chegada da peça para Manutenção e PCM: o mesmo no "Peça chegou" e na chegada pela compra. */
  private async notifyArrival(tx: Prisma.TransactionClient, request: ArrivalRequest, viaPurchase: boolean): Promise<void> {
    // O carro pelo prefixo do CCO, como no resto da tela.
    const vehicle = request.workOrder?.vehicle ?? request.event?.vehicle;
    const car = vehicle?.ccoPrefix ?? vehicle?.code ?? '—';
    const part = `${request.material.code} — ${request.material.description} (${Number(request.quantity)}).`;
    const title = request.workOrder
      ? `Peça chegou para a ${request.workOrder.code} do carro ${car}`
      : `Peça chegou para a falha ${request.event?.code ?? ''} do carro ${car}`;
    const body = viaPurchase
      ? request.workOrder
        ? `${part} Chegou com a compra: o Almoxarifado separa e entrega na valeta.`
        : `${part} Chegou com a compra: o Almoxarifado separa e a peça fica reservada até a OS da falha abrir.`
      : request.workOrder
        ? `${part} O Almoxarifado entrega na valeta; o serviço pode seguir.`
        : `${part} Fica separada até a OS da falha abrir.`;
    await this.notifications.notifyMany(tx, [
      { role: UserRole.MANUTENCAO, title, body, entity: 'MaterialRequest', entityId: request.id },
      { role: UserRole.PCM, title, body, entity: 'MaterialRequest', entityId: request.id },
    ]);
  }

  /**
   * "Compra chegou" (Agenda de reposição): com o saldo da compra já somado, UMA vez, os pedidos que
   * aguardavam esta peça deixam de aguardar SEM nova entrada de saldo. Vale a fila: do mais antigo
   * para o mais novo, cada um é liberado se o saldo livre (o saldo menos os pedidos solicitados e
   * separados à frente dele, os kits separados e o que esta mesma chegada já liberou) cobre a
   * quantidade dele. O que o saldo não cobre continua aguardando, e a fila segue para o próximo.
   *
   * O pedido de OS ou da triagem volta a "solicitado" com saldo: aparece como "A separar" no balcão,
   * a espera termina e a OS deixa "aguardando peça". O pedido de peça de um item de kit se encerra,
   * como no "Peça chegou" do kit, para o kit poder ser separado.
   *
   * Roda dentro da transação do recebimento, com o material travado por quem chama.
   */
  async releaseWaitingForPurchase(
    tx: Prisma.TransactionClient,
    input: { materialId: string; actorId: string; now: Date },
  ): Promise<PurchaseRelease[]> {
    const { materialId, actorId, now } = input;
    const waiting = await tx.materialRequest.findMany({
      where: { materialId, status: MaterialRequestStatus.WAITING_PART },
      orderBy: [{ requestedAt: 'asc' }, { id: 'asc' }],
      include: arrivalInclude,
    });
    if (!waiting.length) return [];

    const isKit = (r: { workOrderId: string | null; eventId: string | null }) => !r.workOrderId && !r.eventId;
    const [material, open, kitHolds, kitStops] = await Promise.all([
      tx.material.findUnique({ where: { id: materialId }, select: { stockQty: true } }),
      tx.materialRequest.findMany({
        where: { materialId, status: { in: [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.SEPARATED] } },
        select: { id: true, quantity: true, status: true, blocksTask: true, requestedAt: true },
      }),
      kitHoldsByMaterial(tx, [materialId]),
      waiting.some(isKit) ? openKitWaitStops(tx) : Promise.resolve(new Map<string, KitWaitStop>()),
    ]);
    const stock = Number(material?.stockQty ?? 0);
    const kitHeld = kitHeldQty(kitHolds.get(materialId));
    const holds: (QueuePlace & { quantity: number })[] = open.map((h) => ({ id: h.id, quantity: Number(h.quantity), status: h.status, blocksTask: h.blocksTask, requestedAt: h.requestedAt }));
    // O que os kits liberados nesta chegada vão usar: o kit ainda não está separado, mas a peça é dele.
    let forKits = 0;

    const released: PurchaseRelease[] = [];
    for (const w of waiting) {
      const quantity = Number(w.quantity);
      // O lugar do pedido na fila depois de liberado: solicitado, segurando o serviço, na data em que foi pedido.
      const place: QueuePlace = { id: w.id, status: MaterialRequestStatus.REQUESTED, blocksTask: true, requestedAt: w.requestedAt };
      const ahead = holds.filter((h) => holdsAhead(h, place)).reduce((t, h) => t + h.quantity, 0);
      const free = round(stock - ahead - kitHeld - forKits);
      if (free < quantity) continue;

      if (isKit(w)) {
        const stop = kitStops.get(w.id);
        // Pedido de kit sem parada em aberto: não há kit para liberar.
        if (!stop) continue;
        const done = await closeKitWaitByPurchaseInTx(tx, { kitSeparationId: stop.kitSeparationId, requestId: w.id }, actorId, now);
        if (!done.closed) continue;
        forKits = round(forKits + quantity);
        await this.notifications.notify(tx, {
          role: UserRole.PCM,
          title: `Peça do kit chegou: carro ${stop.vehicle.ccoPrefix ?? stop.vehicle.code}`,
          body: `${w.material.code} — ${w.material.description} (${qtyText(quantity)}). Chegou com a compra. ${done.ready ? `O ${lowerKit(stop.kitName)} já pode ser separado.` : 'O kit ainda aguarda outro item.'}`,
          entity: 'ScheduledMaintenance',
          entityId: stop.scheduleId,
        });
        released.push({ requestId: w.id, quantity, workOrderId: null, eventId: null, kit: { kitSeparationId: stop.kitSeparationId, scheduleId: stop.scheduleId } });
        continue;
      }

      // Só passa quem ainda vê o pedido aguardando.
      const claimed = await tx.materialRequest.updateMany({
        where: { id: w.id, status: MaterialRequestStatus.WAITING_PART },
        data: { status: MaterialRequestStatus.REQUESTED },
      });
      if (claimed.count === 0) continue;
      if (w.partWaiting && !w.partWaiting.resolvedAt) {
        await tx.partWaiting.update({ where: { id: w.partWaiting.id }, data: { resolvedAt: now, arrivalNotifiedAt: now } });
      }
      await this.restoreExecutionClock(tx, w.workOrderId);
      await this.notifyArrival(tx, w, true);
      holds.push({ ...place, quantity });
      released.push({ requestId: w.id, quantity, workOrderId: w.workOrderId, eventId: w.eventId, kit: null });
    }
    return released;
  }

  /**
   * RF-23 — a entrega registra quem recebeu. O pedido que segura o serviço sai separado
   * para a valeta; a peça "a retirar" o Almoxarifado entrega no balcão, sem separar antes
   * (decisão do cliente em 13/12/2026). Quem pediu segue podendo confirmar na OS.
   */
  async deliver(
    id: string,
    input: DeliverMaterialInput,
    actorId: string,
  ): Promise<MaterialRequestRow> {
    const request = await this.requirePending(id);
    if (!request.workOrderId) throw new BadRequestException('A peça é entregue quando a OS da falha abrir');
    if (!request.blocksTask && !isAwaitingWithdrawal(request)) {
      throw new BadRequestException('Este material não está a retirar');
    }
    if (request.blocksTask && request.status !== MaterialRequestStatus.SEPARATED) {
      throw new BadRequestException('Separe a solicitação antes de entregar');
    }
    await this.markDelivered(request, input.receivedByName, input.serialNumber, actorId, 'material.deliver');
    return this.findOne(id);
  }

  /**
   * Peça "a retirar": o recebimento é de quem pediu (regra do dono). O pedido
   * que segura o serviço continua com a entrega do Almoxarifado na valeta.
   */
  async confirmReceipt(
    id: string,
    input: ConfirmReceiptInput,
    actorId: string,
  ): Promise<MaterialRequestRow> {
    const request = await this.requirePending(id);
    if (!request.workOrderId) throw new BadRequestException('A peça é entregue quando a OS da falha abrir');
    if (request.blocksTask) {
      throw new BadRequestException('Este material segura o serviço: o Almoxarifado entrega na valeta');
    }
    if (!isAwaitingWithdrawal(request)) {
      throw new BadRequestException('Este material não está a retirar');
    }
    let receivedByName = input.receivedByName;
    if (!receivedByName) {
      const actor = await this.prisma.user.findUnique({ where: { id: actorId }, select: { name: true } });
      receivedByName = actor?.name ?? 'Não informado';
    }
    await this.markDelivered(request, receivedByName, input.serialNumber, actorId, 'material.confirmReceipt');
    return this.findOne(id);
  }

  /**
   * Entrega parcial: o saldo livre cobre só uma parte do pedido que segura o serviço. O que há sai
   * agora, como uma entrega comum (o pedido passa a valer a quantidade entregue), e o que falta vira
   * um pedido novo para o mesmo serviço, com a mesma data e o mesmo solicitante: mantém a posição na
   * fila e segue "sem saldo" até informarem o prazo ou a peça chegar. O serviço continua aguardando
   * material enquanto o restante estiver em aberto. O vínculo fica na trilha (partial-delivery.ts).
   */
  async deliverPartial(id: string, input: DeliverPartialInput, actorId: string): Promise<MaterialRequestRow> {
    const done = await this.prisma.$transaction(async (tx) => {
      const head = await tx.materialRequest.findUnique({ where: { id }, select: { materialId: true } });
      if (!head) throw new NotFoundException('Solicitação não encontrada');
      // Trava o material até o fim: duas entregas parciais juntas não saem em cima do mesmo saldo.
      await tx.$queryRaw`SELECT id FROM materials WHERE id = ${head.materialId}::uuid FOR UPDATE`;

      const request = await this.requirePending(id, tx);
      if (!request.workOrderId) throw new BadRequestException('A peça é entregue quando a OS da falha abrir');
      if (!request.blocksTask) throw new BadRequestException('Este material está a retirar: registre a retirada inteira');
      if (request.status === MaterialRequestStatus.SEPARATED) throw new BadRequestException('Este pedido já foi separado inteiro: use Entregar na valeta');
      if (request.status !== MaterialRequestStatus.REQUESTED) {
        throw new BadRequestException('Este pedido já tem prazo informado: registre a chegada em "Peça chegou"');
      }

      // O saldo livre da fila, lido com o material travado: o saldo menos o que os pedidos à frente deste
      // (separados, a retirar e os mais antigos que também esperam saldo) e os kits separados reservaram.
      const requested = Number(request.quantity);
      const [stock, ahead, kitHolds] = await Promise.all([
        tx.material.findUnique({ where: { id: request.materialId }, select: { stockQty: true } }),
        tx.materialRequest.aggregate({ where: heldAheadWhere(request), _sum: { quantity: true } }),
        kitHoldsByMaterial(tx, [request.materialId]),
      ]);
      const free = round(Math.max(0, Number(stock?.stockQty ?? 0) - Number(ahead._sum.quantity ?? 0) - kitHeldQty(kitHolds.get(request.materialId))));
      if (free <= 0) throw new BadRequestException('Sem saldo livre para entregar');
      if (free >= requested) throw new BadRequestException('O saldo cobre o pedido inteiro: use Separar');
      const deliveredQty = round(input.quantity ?? free);
      if (deliveredQty <= 0) throw new BadRequestException('Quantidade deve ser maior que zero');
      if (deliveredQty > free) throw new BadRequestException(`O saldo livre é ${qtyText(free)}: não dá para entregar ${qtyText(deliveredQty)}`);
      const remainingQty = round(requested - deliveredQty);

      await this.claimDelivery(tx, request, input.receivedByName, input.serialNumber, actorId, deliveredQty);

      // O restante: mesmo serviço, OS, falha, solicitante e data. Segura o serviço como o original segurava.
      const remainder = await tx.materialRequest.create({
        data: {
          workOrderId: request.workOrderId,
          workOrderTaskId: request.workOrderTaskId,
          eventId: request.eventId,
          materialId: request.materialId,
          quantity: remainingQty,
          blocksTask: true,
          requestedById: request.requestedById,
          requestedAt: request.requestedAt,
        },
      });
      const link = await writePartialLink(tx, { remainderId: remainder.id, originalId: id, deliveredQty, remainingQty, actorId });

      // O restante em aberto mantém o serviço aguardando material; o relógio da OS não muda por aqui.
      await this.unblockTaskIfClear(tx, request.workOrderTaskId);
      await this.restoreExecutionClock(tx, request.workOrderId);
      return { remainderId: remainder.id, deliveredQty, remainingQty, link };
    });

    await this.audit.write({
      actorId,
      action: 'material.deliver',
      entity: 'MaterialRequest',
      entityId: id,
      before: { quantity: round(done.deliveredQty + done.remainingQty) },
      after: { receivedByName: input.receivedByName, quantity: done.deliveredQty, partial: true, remainderId: done.remainderId, remainingQty: done.remainingQty },
    });

    return this.findOne(done.remainderId);
  }

  /** Núcleo da entrega: baixa o saldo e solta o serviço e o relógio, se nada mais segura. */
  private async markDelivered(
    request: Awaited<ReturnType<MaterialsService['requirePending']>>,
    receivedByName: string,
    serialNumber: string | undefined,
    actorId: string,
    action: string,
  ): Promise<void> {
    const id = request.id;
    this.assertSerial(request, serialNumber);

    await this.prisma.$transaction(async (tx) => {
      await this.claimDelivery(tx, request, receivedByName, serialNumber, actorId);
      await this.unblockTaskIfClear(tx, request.workOrderTaskId);
      await this.restoreExecutionClock(tx, request.workOrderId);
    });

    await this.audit.write({
      actorId,
      action,
      entity: 'MaterialRequest',
      entityId: id,
      after: { receivedByName },
    });
  }

  private assertSerial(request: Awaited<ReturnType<MaterialsService['requirePending']>>, serialNumber: string | undefined): void {
    if (request.material.isSerialized && !(serialNumber ?? request.serialNumber)) {
      throw new BadRequestException(
        'Este material é controlado por número de série — informe o número entregue',
      );
    }
  }

  /**
   * A entrega em si, dentro da transação de quem chama: marca o pedido como entregue e baixa o saldo.
   * Na entrega parcial, `quantity` é o que sai agora: o pedido passa a valer essa quantidade.
   */
  private async claimDelivery(
    tx: Prisma.TransactionClient,
    request: Awaited<ReturnType<MaterialsService['requirePending']>>,
    receivedByName: string,
    serialNumber: string | undefined,
    actorId: string,
    quantity?: number,
  ): Promise<void> {
    this.assertSerial(request, serialNumber);
    const now = new Date();
    // Só passa quem ainda vê o estado lido: duas confirmações juntas não baixam o saldo duas vezes.
    const claimed = await tx.materialRequest.updateMany({
      where: { id: request.id, status: request.status },
      data: {
        status: MaterialRequestStatus.DELIVERED,
        ...(quantity === undefined ? {} : { quantity }),
        // A peça a retirar não passa pela separação: a confirmação vale pelas duas.
        ...(request.separatedAt ? {} : { separatedById: actorId, separatedAt: now }),
        deliveredById: actorId,
        deliveredAt: now,
        receivedByName,
        serialNumber: serialNumber ?? request.serialNumber,
      },
    });
    if (claimed.count === 0) {
      throw new BadRequestException('Esta solicitação acabou de mudar: atualize a tela');
    }

    // A peça saiu do almoxarifado: o saldo cai, sem ficar negativo se o cadastro estava errado.
    const stock = await tx.material.findUnique({ where: { id: request.materialId }, select: { stockQty: true } });
    const left = Math.max(0, round(Number(stock?.stockQty ?? 0) - (quantity ?? Number(request.quantity))));
    await tx.material.update({ where: { id: request.materialId }, data: { stockQty: left } });
  }

  /**
   * RF-24 — estado aguardando peça, com motivo e prazo. A partir daqui o tempo
   * parado passa a ser contado como material na decomposição do RF-39.
   */
  async waitForPart(
    id: string,
    input: WaitForPartInput,
    actorId: string,
  ): Promise<MaterialRequestRow> {
    const request = await this.requirePending(id);

    const reason = await this.prisma.reasonCode.findUnique({ where: { id: input.reasonCodeId } });
    if (!reason || reason.list !== ReasonCodeList.PART_WAITING) {
      throw new BadRequestException('Motivo inválido para a espera de peça');
    }
    if (!reason.isActive) throw new BadRequestException('Este código de motivo está desativado');

    // O pedido "a retirar" que dá em falta (o saldo estava errado) volta a segurar o
    // serviço; o serviço já concluído não volta atrás por causa disso.
    const task = request.workOrderTaskId
      ? await this.prisma.workOrderTask.findUnique({ where: { id: request.workOrderTaskId }, select: { status: true } })
      : null;
    const taskSettled = !!task && (TASK_STATUSES_SETTLED.includes(task.status) || task.status === TaskStatus.CANCELLED);

    await this.prisma.$transaction(async (tx) => {
      await tx.materialRequest.update({
        where: { id },
        data: { status: MaterialRequestStatus.WAITING_PART, blocksTask: true },
      });

      await tx.partWaiting.upsert({
        where: { materialRequestId: id },
        create: {
          materialRequestId: id,
          reasonCodeId: input.reasonCodeId,
          expectedAt: input.expectedAt,
        },
        update: { reasonCodeId: input.reasonCodeId, expectedAt: input.expectedAt, resolvedAt: null },
      });

      // A OS que só sinaliza o serviço não segura carro: a falta fica no pedido e no
      // serviço, e vira "aguardando peça" na entrada na garagem, se ainda faltar.
      // Peça de serviço da OS ligada (preventiva encaixada): a espera vale para a OS que segura o
      // carro, como valia quando o passo era dela; a ligada acompanha.
      const holderId = request.workOrderId ? await holderOf(tx, request.workOrderId) : null;
      const current = holderId
        ? await tx.workOrder.findUnique({ where: { id: holderId }, select: { status: true } })
        : null;
      const awaitingEntry = current?.status === WorkOrderStatus.AWAITING_ENTRY;

      if (request.workOrderId && holderId && !awaitingEntry && !taskSettled) {
        await tx.workOrder.update({
          where: { id: holderId },
          data: { status: WorkOrderStatus.WAITING_PART },
        });
        if (holderId !== request.workOrderId) {
          await tx.workOrder.update({ where: { id: request.workOrderId }, data: { status: WorkOrderStatus.WAITING_PART } });
        }
        await this.downtime.switchCause(tx, holderId, DowntimeCause.MATERIAL);
        await syncVehicleWithWorkOrder(tx, holderId);
      }

      if (request.workOrderTaskId && !taskSettled) {
        await tx.workOrderTask.update({
          where: { id: request.workOrderTaskId },
          data: { status: TaskStatus.BLOCKED_BY_MATERIAL },
        });
      }

      // O carro pelo prefixo do CCO, como no resto da tela.
      const vehicle = request.workOrder?.vehicle ?? request.event?.vehicle;
      const car = vehicle?.ccoPrefix ?? vehicle?.code ?? '—';
      await this.notifications.notify(tx, {
        role: UserRole.PCM,
        title: !request.workOrder
          ? `Peça em falta para a falha ${request.event?.code ?? '—'} do carro ${car}`
          : awaitingEntry
            ? `Peça em falta para a OS ${request.workOrder.code} do carro ${car}`
            : `Carro ${car} em Bacalhau: aguardando peça`,
        body: `${reason.description}. Prazo previsto: ${input.expectedAt.toLocaleDateString('pt-BR')}.`,
        entity: 'MaterialRequest',
        entityId: id,
      });
    });

    await this.audit.write({
      actorId,
      action: 'material.waitForPart',
      entity: 'MaterialRequest',
      entityId: id,
      after: { reasonCode: reason.code, expectedAt: input.expectedAt },
    });

    return this.findOne(id);
  }

  /**
   * RF-24 — escalonamento por prazo vencido. Exposto como endpoint porque a
   * infraestrutura de agendamento é questão aberta do PRD (seção 12); quando
   * ela existir, o mesmo método vira o corpo de um job.
   */
  async escalateOverdue(now = new Date()): Promise<{ escalated: number }> {
    const overdue = await this.prisma.partWaiting.findMany({
      where: { resolvedAt: null, escalatedAt: null, expectedAt: { lt: now } },
      include: {
        reasonCode: true,
        materialRequest: {
          include: {
            material: true,
            workOrder: { include: { vehicle: { select: { code: true, ccoPrefix: true } } } },
            event: { select: { code: true, vehicle: { select: { code: true, ccoPrefix: true } } } },
          },
        },
      },
    });

    // Peça de kit da preventiva (sem OS e sem falha): o carro e a parada vêm do kit.
    const kitStops: Map<string, KitWaitStop> = overdue.some((w) => !w.materialRequest.workOrder && !w.materialRequest.event)
      ? await openKitWaitStops(this.prisma)
      : new Map();

    for (const waiting of overdue) {
      await this.prisma.$transaction(async (tx) => {
        await tx.partWaiting.update({
          where: { id: waiting.id },
          data: { escalatedAt: now },
        });

        const mr = waiting.materialRequest;
        const isKit = !mr.workOrder && !mr.event;
        const stop = isKit ? kitStops.get(mr.id) : undefined;
        // Pedido de kit sem parada em aberto: não há quem avisar.
        if (isKit && !stop) return;
        const vehicle = mr.workOrder?.vehicle ?? mr.event?.vehicle ?? stop?.vehicle;
        const vehicleCode = vehicle?.ccoPrefix ?? vehicle?.code ?? '—';
        const body =
          `${mr.material.code} — ${mr.material.description}. ` +
          `Prazo era ${waiting.expectedAt.toLocaleDateString('pt-BR')} (${waiting.reasonCode.description}).` +
          (!mr.workOrder && mr.event ? ` Falha ${mr.event.code}, OS ainda não aberta.` : '') +
          (stop ? ` Kit da preventiva, ${stop.plannedDate && stop.scheduleStatus !== 'IN_EXECUTION' ? `parada em ${fmtScheduleDay(stop.plannedDate)}` : 'preventiva em execução na oficina'}.` : '');

        // O Almoxarifado já tem a pendência "Peça com prazo vencido"; o PCM recebe o escalonamento.
        await this.notifications.notify(tx, {
          role: UserRole.PCM,
          title: `Prazo de peça vencido — carro ${vehicleCode}`,
          body,
          entity: 'PartWaiting',
          entityId: waiting.id,
          severity: 'warning',
        });
      });
    }

    return { escalated: overdue.length };
  }

  // --- Pool rotativo (RF-26) ------------------------------------------------

  async createPoolComponent(
    input: CreatePoolComponentInput,
    actorId: string,
  ): Promise<PoolComponentRow> {
    const material = await this.prisma.material.findUnique({ where: { id: input.materialId } });
    if (!material) throw new NotFoundException('Material não encontrado');
    if (!material.isSerialized) {
      throw new BadRequestException('Só materiais controlados por número de série entram no pool');
    }

    const component = await this.prisma.poolComponent.create({
      data: { materialId: input.materialId, serialNumber: input.serialNumber },
    });

    await this.audit.write({
      actorId,
      action: 'pool.create',
      entity: 'PoolComponent',
      entityId: component.id,
      after: { serialNumber: input.serialNumber },
    });

    return this.findPoolComponent(component.id);
  }

  /** Cada movimento do pool fica registrado: saldo → carro → Oficina → saldo. */
  async movePoolComponent(
    id: string,
    input: PoolMovementInput,
    actorId: string,
  ): Promise<PoolComponentRow> {
    const component = await this.prisma.poolComponent.findUnique({ where: { id } });
    if (!component) throw new NotFoundException('Componente do pool não encontrado');
    if (component.status === input.toStatus) {
      throw new BadRequestException('O componente já está neste estado');
    }
    if (component.status === PoolComponentStatus.SCRAPPED) {
      throw new BadRequestException('Componente sucateado não volta ao pool');
    }

    let currentVehicleId: string | null = component.currentVehicleId;
    if (input.toStatus === PoolComponentStatus.IN_USE) {
      if (!input.workOrderTaskId) {
        throw new BadRequestException('Informe o serviço em que o componente foi aplicado');
      }
      const task = await this.prisma.workOrderTask.findUnique({
        where: { id: input.workOrderTaskId },
        include: { workOrder: { select: { vehicleId: true } } },
      });
      if (!task) throw new NotFoundException('Serviço não encontrado');
      currentVehicleId = task.workOrder.vehicleId;
    } else {
      currentVehicleId = null;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.poolMovement.create({
        data: {
          componentId: id,
          fromStatus: component.status,
          toStatus: input.toStatus,
          workOrderTaskId: input.workOrderTaskId,
          actorId,
          note: input.note,
        },
      });
      await tx.poolComponent.update({
        where: { id },
        data: { status: input.toStatus, currentVehicleId },
      });
    });

    return this.findPoolComponent(id);
  }

  async listPool(): Promise<PoolComponentRow[]> {
    const rows = await this.prisma.poolComponent.findMany({
      orderBy: [{ status: 'asc' }, { serialNumber: 'asc' }],
      include: { material: true, currentVehicle: { select: { code: true } } },
    });
    return rows.map(toPoolRow);
  }

  private async findPoolComponent(id: string): Promise<PoolComponentRow> {
    const row = await this.prisma.poolComponent.findUniqueOrThrow({
      where: { id },
      include: { material: true, currentVehicle: { select: { code: true } } },
    });
    return toPoolRow(row);
  }

  // --- Ferramentas (RF-28) --------------------------------------------------

  /** Calibração vencida bloqueia o empréstimo: medição sem fé não vale nada. */
  async loanTool(input: LoanToolInput, actorId: string): Promise<ToolRow[]> {
    const tool = await this.prisma.tool.findUnique({ where: { id: input.toolId } });
    if (!tool?.isActive) throw new NotFoundException('Ferramenta não encontrada');

    if (tool.calibrationDueAt && tool.calibrationDueAt < new Date()) {
      throw new BadRequestException(
        `Calibração da ferramenta ${tool.code} venceu em ${tool.calibrationDueAt.toLocaleDateString('pt-BR')} — empréstimo bloqueado`,
      );
    }

    const open = await this.prisma.toolLoan.findFirst({
      where: { toolId: input.toolId, returnedAt: null },
    });
    if (open) throw new BadRequestException('Esta ferramenta já está emprestada');

    await this.prisma.toolLoan.create({
      data: {
        toolId: input.toolId,
        borrowerId: actorId,
        workOrderTaskId: input.workOrderTaskId,
      },
    });

    return this.listTools();
  }

  async returnTool(toolId: string): Promise<ToolRow[]> {
    const open = await this.prisma.toolLoan.findFirst({
      where: { toolId, returnedAt: null },
    });
    if (!open) throw new BadRequestException('Esta ferramenta não está emprestada');

    await this.prisma.toolLoan.update({
      where: { id: open.id },
      data: { returnedAt: new Date() },
    });

    return this.listTools();
  }

  /** Cadastro de materiais ativos — a lista de onde a valeta e o socorro escolhem. */
  async listMaterials(): Promise<MaterialOption[]> {
    const [rows, held, kitHolds] = await Promise.all([
      this.prisma.material.findMany({ where: { isActive: true }, orderBy: { description: 'asc' } }),
      // O que já foi pedido e não saiu: a mesma conta do pedido, para a tela prever o que ele faz.
      this.prisma.materialRequest.groupBy({
        by: ['materialId'],
        where: { status: { in: [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.SEPARATED] } },
        _sum: { quantity: true },
      }),
      // E o que os kits de preventiva separados seguram até a entrega.
      kitHoldsByMaterial(this.prisma),
    ]);
    const heldBy = new Map(held.map((h) => [h.materialId, Number(h._sum.quantity ?? 0) + kitHeldQty(kitHolds.get(h.materialId))]));
    for (const [materialId, holds] of kitHolds) if (!heldBy.has(materialId)) heldBy.set(materialId, kitHeldQty(holds));
    return rows.map((m) => ({
      id: m.id,
      code: m.code,
      description: m.description,
      unit: m.unit,
      isSerialized: m.isSerialized,
      manufacturerRef: m.manufacturerRef,
      location: m.location,
      stockQty: Number(m.stockQty),
      availableQty: Math.max(0, Number(m.stockQty) - (heldBy.get(m.id) ?? 0)),
    }));
  }

  async listTools(): Promise<ToolRow[]> {
    const tools = await this.prisma.tool.findMany({
      where: { isActive: true },
      orderBy: { code: 'asc' },
      include: { loans: { where: { returnedAt: null }, take: 1 } },
    });

    const borrowerIds = tools.flatMap((t) => t.loans.map((l) => l.borrowerId));
    const users = borrowerIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: borrowerIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    const now = new Date();

    return tools.map((t) => ({
      id: t.id,
      code: t.code,
      description: t.description,
      requiredQty: t.requiredQty,
      availableQty: t.availableQty,
      calibrationDueAt: t.calibrationDueAt?.toISOString() ?? null,
      isCalibrationExpired: Boolean(t.calibrationDueAt && t.calibrationDueAt < now),
      loanedToName: t.loans[0] ? (nameById.get(t.loans[0].borrowerId) ?? null) : null,
      loanedAt: t.loans[0]?.loanedAt.toISOString() ?? null,
    }));
  }

  // --- Kanban (A3): ponto de pedido ------------------------------------------

  /** Materiais no ponto de pedido ou abaixo, os mais críticos primeiro. */
  async listKanban(): Promise<KanbanRow[]> {
    const rows = await this.prisma.material.findMany({
      where: { isActive: true, reorderPoint: { not: null } },
      include: { supplier: { select: { name: true, claimSlaDays: true } } },
    });
    const below = rows.filter((m) => Number(m.stockQty) <= (m.reorderPoint ?? 0));
    const ids = below.map((m) => m.id);
    const pending = ids.length
      ? await this.prisma.materialRequest.groupBy({ by: ['materialId'], where: { materialId: { in: ids }, status: { in: [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.WAITING_PART] } }, _count: { _all: true } })
      : [];
    const pendingById = new Map(pending.map((p) => [p.materialId, p._count._all]));
    return below
      .map((m) => ({
        id: m.id,
        code: m.code,
        description: m.description,
        unit: m.unit,
        stockQty: Number(m.stockQty),
        reorderPoint: m.reorderPoint ?? 0,
        reorderQty: m.reorderQty,
        location: m.location,
        abcClass: m.abcClass,
        isPreventive: m.isPreventive,
        supplierName: m.supplier?.name ?? null,
        supplierSlaDays: m.supplier?.claimSlaDays ?? null,
        pendingRequests: pendingById.get(m.id) ?? 0,
      }))
      .sort((a, b) => a.stockQty / Math.max(1, a.reorderPoint) - b.stockQty / Math.max(1, b.reorderPoint) || b.pendingRequests - a.pendingRequests);
  }

  // --- Consultas ------------------------------------------------------------

  async list(query: MaterialQuery): Promise<MaterialRequestRow[]> {
    const where: Prisma.MaterialRequestWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.workOrderId ? { workOrderId: query.workOrderId } : {}),
      ...(query.eventId ? { eventId: query.eventId } : {}),
      ...(query.onlyPending ? { status: { in: [...MATERIAL_STATUSES_BLOCKING] } } : {}),
      // O pedido de peça do kit da preventiva (sem OS e sem falha) só aparece dentro da linha do kit.
      NOT: { workOrderId: null, eventId: null },
    };

    const rows = await this.prisma.materialRequest.findMany({
      where,
      // Fila única do Estoque: o mais antigo primeiro, é o que segura carro.
      orderBy: { requestedAt: 'asc' },
      include: materialInclude,
    });

    const [held, names, techName, partials, purchases] = await Promise.all([
      this.heldBy(rows.map((r) => r.materialId)),
      this.requesterNames(rows.map((r) => r.requestedById)),
      loadTechnicianNames(this.prisma, rows.flatMap((r) => (r.workOrderTask ? taskTechnicianIds(r.workOrderTask) : []))),
      // O pedido que é o restante de uma entrega parcial: o vínculo está na trilha.
      partialLinks(this.prisma, rows.map((r) => r.id)),
      // A compra a caminho só importa para quem ainda espera a peça: é a linha que troca "Peça chegou" por "Compra chegou".
      openPurchasesByMaterial(this.prisma, rows.filter(awaitsArrival).map((r) => r.materialId)),
    ]);
    return rows.map((r) => toRequestRow(r, held, names, techName, partials.get(r.id), awaitsArrival(r) ? purchases.get(r.materialId) : undefined));
  }

  /** A fila do balcão: os pedidos em aberto, o mais antigo primeiro, e quantos saíram hoje. */
  async queue(now = new Date()): Promise<Pick<MaterialQueue, 'rows' | 'deliveredToday'>> {
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const [rows, deliveredToday] = await Promise.all([
      this.list({ onlyPending: true }),
      // O pedido de peça do kit fecha na chegada da peça: não é entrega (a do kit conta à parte).
      this.prisma.materialRequest.count({ where: { status: MaterialRequestStatus.DELIVERED, deliveredAt: { gte: startOfToday }, workOrderId: { not: null } } }),
    ]);
    return { rows, deliveredToday };
  }

  /** O nome de quem pediu, para o balcão saber a quem entregar. */
  private async requesterNames(ids: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const users = await this.prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  async findOne(id: string): Promise<MaterialRequestRow> {
    const row = await this.prisma.materialRequest.findUnique({
      where: { id },
      include: materialInclude,
    });
    if (!row) throw new NotFoundException('Solicitação não encontrada');
    const techName = await loadTechnicianNames(this.prisma, row.workOrderTask ? taskTechnicianIds(row.workOrderTask) : []);
    const partial = (await partialLinks(this.prisma, [row.id])).get(row.id);
    const purchase = awaitsArrival(row) ? (await openPurchasesByMaterial(this.prisma, [row.materialId])).get(row.materialId) : undefined;
    return toRequestRow(row, await this.heldBy([row.materialId]), await this.requesterNames([row.requestedById]), techName, partial, purchase);
  }

  /**
   * O que cada material tem reservado por pedidos em aberto (a mesma conta do pedido), por pedido,
   * mais o que os kits de preventiva já separados seguram até a entrega.
   */
  private async heldBy(materialIds: string[]): Promise<Map<string, Hold[]>> {
    const ids = [...new Set(materialIds)];
    const [open, kitHolds] = await Promise.all([
      this.prisma.materialRequest.findMany({
        where: { materialId: { in: ids }, status: { in: [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.SEPARATED] } },
        select: { id: true, materialId: true, quantity: true, status: true, blocksTask: true, requestedAt: true },
      }),
      kitHoldsByMaterial(this.prisma, ids),
    ]);
    const out = new Map<string, Hold[]>();
    for (const r of open) {
      out.set(r.materialId, [...(out.get(r.materialId) ?? []), { id: r.id, quantity: Number(r.quantity), status: r.status, blocksTask: r.blocksTask, requestedAt: r.requestedAt }]);
    }
    for (const [materialId, holds] of kitHolds) {
      out.set(materialId, [...(out.get(materialId) ?? []), ...holds.map((h) => ({ id: h.kitSeparationId, quantity: h.quantity }))]);
    }
    return out;
  }

  private async requirePending(id: string, db: Prisma.TransactionClient = this.prisma) {
    const request = await db.materialRequest.findUnique({
      where: { id },
      include: arrivalInclude,
    });
    if (!request) throw new NotFoundException('Solicitação não encontrada');
    if (request.status === MaterialRequestStatus.DELIVERED) {
      throw new BadRequestException('Esta solicitação já foi entregue');
    }
    if (request.status === MaterialRequestStatus.CANCELLED) {
      throw new BadRequestException('Esta solicitação foi cancelada');
    }
    return request;
  }

  /** A sub-OS só sai do bloqueio quando nada mais está pendente para ela. */
  private async unblockTaskIfClear(
    tx: Prisma.TransactionClient,
    taskId: string | null,
  ): Promise<void> {
    if (!taskId) return;

    // O pedido "a retirar" não segura o serviço (isRequestBlocking).
    const stillBlocking = await tx.materialRequest.count({
      where: { workOrderTaskId: taskId, blocksTask: true, status: { in: [...MATERIAL_STATUSES_BLOCKING] } },
    });
    if (stillBlocking > 0) return;

    const task = await tx.workOrderTask.findUnique({ where: { id: taskId } });
    if (task?.status === TaskStatus.BLOCKED_BY_MATERIAL) {
      await tx.workOrderTask.update({
        where: { id: taskId },
        data: { status: task.startedAt ? TaskStatus.IN_PROGRESS : TaskStatus.PENDING },
      });
    }
  }

  /**
   * Quando nenhuma peça mais segura a OS, o relógio volta para execução. A OS que
   * entrou na garagem já esperando peça nunca saiu da fila: volta para a fila, e
   * o início do serviço é que a tira de lá.
   */
  private async restoreExecutionClock(
    tx: Prisma.TransactionClient,
    workOrderId: string | null,
  ): Promise<void> {
    if (!workOrderId) return;

    // A ligada (preventiva encaixada) volta a andar quando a peça dela chegou; a OS que segura o
    // carro, quando nada mais do grupo espera peça, como quando os passos eram da mesma OS.
    const group = await linkGroupOf(tx, workOrderId);
    if (group.linked) {
      const own = await tx.materialRequest.count({ where: { workOrderId, status: MaterialRequestStatus.WAITING_PART } });
      const self = await tx.workOrder.findUnique({ where: { id: workOrderId }, select: { status: true } });
      if (own === 0 && self?.status === WorkOrderStatus.WAITING_PART) {
        // Carro ainda na fila (a origem entrou esperando peça): a ligada volta a "aberta", como a origem.
        const entry = await tx.queueEntry.findFirst({ where: { workOrderId: group.holderId }, select: { status: true } });
        const inQueue = entry?.status === QueueStatus.WAITING;
        await tx.workOrder.update({ where: { id: workOrderId }, data: { status: inQueue ? WorkOrderStatus.OPEN : WorkOrderStatus.IN_PROGRESS } });
      }
    }
    const holderId = group.holderId;
    const stillWaiting = await tx.materialRequest.count({
      where: { workOrderId: { in: group.ids }, status: MaterialRequestStatus.WAITING_PART },
    });
    if (stillWaiting > 0) return;
    workOrderId = holderId;

    const workOrder = await tx.workOrder.findUnique({ where: { id: workOrderId } });
    if (workOrder?.status === WorkOrderStatus.WAITING_PART) {
      const entry = await tx.queueEntry.findFirst({ where: { workOrderId }, select: { status: true } });
      const inQueue = entry?.status === QueueStatus.WAITING;
      await tx.workOrder.update({
        where: { id: workOrderId },
        data: { status: inQueue ? WorkOrderStatus.OPEN : WorkOrderStatus.IN_PROGRESS },
      });
      await this.downtime.switchCause(tx, workOrderId, inQueue ? DowntimeCause.QUEUE : DowntimeCause.EXECUTION);
      await syncVehicleWithWorkOrder(tx, workOrderId);
    }
  }
}

const materialInclude = {
  material: true,
  partWaiting: { include: { reasonCode: true } },
  workOrder: { include: { vehicle: { select: { code: true } } } },
  workOrderTask: { select: { description: true, code: true, technicianId: true, technicianIds: true, technician: { select: { name: true } } } },
  event: { select: { code: true, vehicle: { select: { code: true } } } },
} satisfies Prisma.MaterialRequestInclude;

type RequestWithRelations = Prisma.MaterialRequestGetPayload<{ include: typeof materialInclude }>;

/** O que a chegada da peça precisa do pedido: o material, a espera, a OS e a falha, com o carro. */
const arrivalInclude = {
  material: true,
  partWaiting: true,
  workOrder: { include: { vehicle: { select: { code: true, ccoPrefix: true } } } },
  event: { select: { code: true, vehicle: { select: { code: true, ccoPrefix: true } } } },
} satisfies Prisma.MaterialRequestInclude;

type ArrivalRequest = Prisma.MaterialRequestGetPayload<{ include: typeof arrivalInclude }>;

/** Um pedido que deixou de aguardar a peça com a chegada da compra. */
export interface PurchaseRelease {
  requestId: string;
  quantity: number;
  workOrderId: string | null;
  eventId: string | null;
  /** O pedido era de um item de kit da preventiva: a separação do kit e a parada. */
  kit: { kitSeparationId: string; scheduleId: string } | null;
}

/** O que reserva saldo de um material: um pedido em aberto (com o lugar dele na fila) ou um kit separado. */
type Hold = { id: string; quantity: number } & Partial<QueuePlace>;

function toRequestRow(
  r: RequestWithRelations,
  held: Map<string, Hold[]>,
  names: Map<string, string> = new Map(),
  /** Os mecânicos do serviço (vários, no mesmo nível). */
  techName: Map<string, string> = new Map(),
  /** A entrega parcial que criou este pedido, se ele é o restante de uma. */
  partial?: PartialLink,
  /** A compra a caminho do material, no pedido que ainda espera a peça. */
  openPurchase?: OpenPurchaseRef,
): MaterialRequestRow {
  const now = new Date();
  // Livre para este pedido: o saldo menos o que os pedidos à frente dele e os kits separados reservaram.
  const others = (held.get(r.materialId) ?? []).filter((h) => holdsAhead(h, r)).reduce((t, h) => t + h.quantity, 0);
  return {
    id: r.id,
    status: r.status,
    materialId: r.materialId,
    materialCode: r.material.code,
    materialDescription: r.material.description,
    isSerialized: r.material.isSerialized,
    quantity: Number(r.quantity),
    blocksTask: r.blocksTask,
    stockQty: Number(r.material.stockQty),
    availableQty: Math.max(0, Number(r.material.stockQty) - others),
    serialNumber: r.serialNumber,
    workOrderId: r.workOrderId,
    workOrderCode: r.workOrder?.code ?? null,
    workOrderType: r.workOrder?.type ?? null,
    workOrderTaskId: r.workOrderTaskId,
    taskDescription: r.workOrderTask?.description ?? null,
    taskNumber: r.workOrder && r.workOrderTask ? subOsNumber(r.workOrder.code, r.workOrderTask.code) : null,
    vehicleCode: r.workOrder?.vehicle.code ?? r.event?.vehicle.code ?? null,
    eventId: r.eventId,
    eventCode: r.event?.code ?? null,
    requestedAt: r.requestedAt.toISOString(),
    requestedByName: names.get(r.requestedById) ?? null,
    technicianName: r.workOrderTask ? technicianNamesOf(r.workOrderTask, techName) : null,
    separatedAt: r.separatedAt?.toISOString() ?? null,
    deliveredAt: r.deliveredAt?.toISOString() ?? null,
    receivedByName: r.receivedByName,
    partWaiting: r.partWaiting
      ? {
          reasonDescription: r.partWaiting.reasonCode.description,
          expectedAt: r.partWaiting.expectedAt.toISOString(),
          isOverdue: !r.partWaiting.resolvedAt && r.partWaiting.expectedAt < now,
          escalatedAt: r.partWaiting.escalatedAt?.toISOString() ?? null,
          arrivedAt: r.partWaiting.resolvedAt ? (r.partWaiting.arrivalNotifiedAt ?? r.partWaiting.resolvedAt).toISOString() : null,
        }
      : null,
    partial: partial ? { totalQty: partial.totalQty, deliveredQty: partial.deliveredTotal } : null,
    openPurchase: openPurchase ?? null,
  };
}

/** O pedido ainda espera a peça entrar no almoxarifado: segura o serviço e não foi separado nem entregue. */
function awaitsArrival(r: { status: MaterialRequestStatus; blocksTask: boolean }): boolean {
  return r.blocksTask && (r.status === MaterialRequestStatus.REQUESTED || r.status === MaterialRequestStatus.WAITING_PART);
}

/** "Kit Revisão A" no meio da frase: "kit Revisão A". */
function lowerKit(name: string): string {
  return /^Kit\b/.test(name) ? `k${name.slice(1)}` : `kit ${name}`;
}

/** A quantidade nas mensagens: "4" ou "2,5". */
const qtyText = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 3 });

function toPoolRow(r: {
  id: string;
  serialNumber: string;
  status: PoolComponentStatus;
  material: { code: string; description: string };
  currentVehicle: { code: string } | null;
}): PoolComponentRow {
  return {
    id: r.id,
    serialNumber: r.serialNumber,
    status: r.status,
    materialCode: r.material.code,
    materialDescription: r.material.description,
    currentVehicleCode: r.currentVehicle?.code ?? null,
  };
}
