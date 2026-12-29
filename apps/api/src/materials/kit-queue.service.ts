import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { KitSeparationStatus, MaterialRequestStatus, ReasonCodeList, ScheduleStatus, UserRole } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import {
  KIT_LEAD_DAYS,
  scheduleDay,
  type DeliverKitInput,
  type KitDeliveryResult,
  type KitQueueItem,
  type KitQueueRow,
  type KitReturnResult,
  type KitUsedInput,
  type MaterialQueue,
  type ReturnKitInput,
  type WaitForPartInput,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { NotificationsService } from '../common/notifications.service';
import { addDaysIso, beforeDay, dateOnly, fmtScheduleDay, spDayOf, spDayStart } from '../common/schedule-day-range';
import { MaterialsService } from './materials.service';
import {
  KIT_DELIVER_ACTION,
  KIT_ENTITY,
  KIT_REQUEST_WHERE,
  KIT_PART_ARRIVED_ACTION,
  KIT_RETURN_ACTION,
  KIT_USED_ACTION,
  KIT_WAIT_ACTION,
  OPEN_SCHEDULE_STATUSES,
  assertKitPending,
  freeByMaterial,
  freeForKit,
  kitSituation,
  kitWaits,
  lockKitSeparation,
  openKitWaitStops,
  separateKitInTx,
} from './kit-separation';
import { PURCHASE_ON_THE_WAY, openPurchasesByMaterial } from './material-purchase';
import { round } from './partial-delivery';

const DAY_MS = 86_400_000;
/** O kit entra na fila 3 dias antes da parada, como a pendência do sininho. */
const QUEUE_LEAD_DAYS = 3;
const fmtDay = (d: Date) => d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' });
const fmtQty = (n: number) => n.toLocaleString('pt-BR');

const kitInclude = {
  kit: { include: { items: { include: { material: true } } } },
  scheduledMaintenance: {
    select: {
      id: true,
      status: true,
      targetKm: true,
      plannedDate: true,
      createdAt: true,
      updatedAt: true,
      vehicle: { select: { code: true, ccoPrefix: true } },
      package: { select: { name: true } },
      workOrder: { select: { openedAt: true } },
    },
  },
} satisfies Prisma.KitSeparationInclude;

type KitWithRelations = Prisma.KitSeparationGetPayload<{ include: typeof kitInclude }>;

/**
 * O kit da preventiva na fila do Almoxarifado (conceito A): cada kit de parada próxima
 * é uma linha da mesma fila dos pedidos, com separar, informar prazo do item em falta,
 * registrar a chegada da peça e entregar na valeta. O saldo só baixa na entrega.
 */
@Injectable()
export class KitQueueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly materials: MaterialsService,
  ) {}

  /** A fila do balcão: os pedidos em aberto, os kits das paradas e o que saiu hoje. */
  async queue(now = new Date()): Promise<MaterialQueue> {
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    // Parada até 3 dias depois de hoje, contando o dia de São Paulo (antes do 4º dia).
    const horizonDay = addDaysIso(spDayOf(now), QUEUE_LEAD_DAYS + 1);
    // Kit com prazo de peça informado continua na fila mesmo se a parada foi reprogramada para longe:
    // é pela linha dele que se registra a chegada da peça.
    const waitingKitIds = [...new Set([...(await openKitWaitStops(this.prisma)).values()].map((s) => s.kitSeparationId))];
    const [base, seps, toReturn, deliveredKitsToday] = await Promise.all([
      this.materials.queue(now),
      this.prisma.kitSeparation.findMany({
        where: {
          status: { in: [KitSeparationStatus.PENDING, KitSeparationStatus.SEPARATED] },
          OR: [
            {
              scheduledMaintenance: {
                OR: [
                  ...beforeDay(horizonDay).map((f) => ({ status: { in: [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED] }, plannedDate: f })),
                  // A preventiva encaixada numa OS de falha: o kit já é para agora.
                  { status: ScheduleStatus.IN_EXECUTION },
                ],
              },
            },
            { id: { in: waitingKitIds }, scheduledMaintenance: { status: { in: OPEN_SCHEDULE_STATUSES } } },
          ],
        },
        include: kitInclude,
      }),
      // Kit entregue de parada cancelada depois: o saldo já baixou e só volta pela devolução.
      this.prisma.kitSeparation.findMany({
        where: { status: KitSeparationStatus.CONFIRMED, scheduledMaintenance: { status: ScheduleStatus.CANCELLED } },
        include: kitInclude,
      }),
      this.prisma.kitSeparation.count({ where: { status: KitSeparationStatus.CONFIRMED, confirmedAt: { gte: startOfToday } } }),
    ]);
    const kits = [...(await this.toRows(seps, now)), ...(await this.toReturnRows(toReturn))].sort(
      (a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.vehicleCode.localeCompare(b.vehicleCode),
    );
    return { rows: base.rows, kits, deliveredToday: base.deliveredToday + deliveredKitsToday, deliveredKitsToday };
  }

  /** Separa o kit: sem baixa de saldo; a parada fica com o kit pronto. */
  async separate(kitSeparationId: string, actorId: string): Promise<KitQueueRow> {
    await this.prisma.$transaction((tx) => separateKitInTx(tx, kitSeparationId, actorId, this.notifications));
    await this.audit.write({ actorId, action: 'kit.separate', entity: KIT_ENTITY, entityId: kitSeparationId });
    return this.findRow(kitSeparationId);
  }

  /**
   * Entrega o kit na valeta: é aqui que o saldo de cada item baixa (uma saída por item),
   * e quem recebeu fica na trilha. O kit sai da fila.
   */
  async deliver(kitSeparationId: string, input: DeliverKitInput, actorId: string): Promise<KitDeliveryResult> {
    const sep = await this.prisma.kitSeparation.findUnique({ where: { id: kitSeparationId }, include: kitInclude });
    if (!sep) throw new NotFoundException('Kit não encontrado');
    if (sep.status === KitSeparationStatus.PENDING) throw new BadRequestException('Separe o kit antes de entregar');
    if (sep.status === KitSeparationStatus.CONFIRMED) throw new BadRequestException('Este kit já foi entregue');
    if (sep.status === KitSeparationStatus.CANCELLED) throw new BadRequestException('Este kit foi cancelado');
    if (!OPEN_SCHEDULE_STATUSES.includes(sep.scheduledMaintenance.status)) throw new BadRequestException('Esta parada já foi encerrada');

    const now = new Date();
    const scheduleId = sep.scheduledMaintenance.id;
    const vehicle = sep.scheduledMaintenance.vehicle;
    await this.prisma.$transaction(async (tx) => {
      // Só passa quem ainda vê o kit separado: dois toques juntos não baixam o saldo duas vezes.
      const claimed = await tx.kitSeparation.updateMany({
        where: { id: kitSeparationId, status: KitSeparationStatus.SEPARATED },
        data: { status: KitSeparationStatus.CONFIRMED, confirmedAt: now },
      });
      if (claimed.count === 0) throw new BadRequestException('Este kit acabou de mudar: atualize a tela');

      // As peças saíram do almoxarifado: o saldo cai, sem ficar negativo se o cadastro estava errado.
      for (const item of sep.kit.items) {
        const stock = await tx.material.findUnique({ where: { id: item.materialId }, select: { stockQty: true } });
        const left = Math.max(0, Number(stock?.stockQty ?? 0) - Number(item.quantity));
        await tx.material.update({ where: { id: item.materialId }, data: { stockQty: left } });
      }

      await this.notifications.notify(tx, {
        role: UserRole.MANUTENCAO,
        title: `Kit da preventiva entregue: carro ${vehicle.ccoPrefix ?? vehicle.code}`,
        body: `${sep.kit.name} entregue na valeta a ${input.receivedByName}.`,
        entity: 'ScheduledMaintenance',
        entityId: scheduleId,
      });
    });

    await this.audit.write({
      actorId,
      action: KIT_DELIVER_ACTION,
      entity: KIT_ENTITY,
      entityId: kitSeparationId,
      after: {
        receivedByName: input.receivedByName,
        scheduledMaintenanceId: scheduleId,
        items: sep.kit.items.map((i) => ({ materialId: i.materialId, code: i.material.code, quantity: Number(i.quantity) })),
      },
    });

    return { id: kitSeparationId, scheduleId, status: 'CONFIRMED', deliveredAt: now.toISOString(), receivedByName: input.receivedByName };
  }

  /**
   * "Devolver kit": o kit foi entregue (o saldo baixou) e a parada foi cancelada depois. Os itens
   * voltam ao saldo uma vez só: por padrão na mesma quantidade que saiu na entrega; com `items`, na
   * quantidade informada para cada um (de 0 até a entregue). O que não volta fica na trilha como usado.
   * Se nada volta, vale como "Kit foi usado".
   *
   * Sem coluna nova: o kit devolvido passa de entregue (CONFIRMED) a cancelado (CANCELLED), que é o
   * estado do kit que não é mais devido, e a trilha `kit.return`, gravada na mesma transação, diz
   * que ele foi devolvido, por quem e com quais itens. A troca de estado é a trava: quem chega
   * depois não encontra mais o kit entregue.
   */
  async returnKit(kitSeparationId: string, actorId: string, input: ReturnKitInput = {}): Promise<KitReturnResult> {
    return this.closeDeliveredKit(kitSeparationId, actorId, 'return', input);
  }

  /**
   * "Kit foi usado": o kit entregue de uma parada cancelada foi consumido na oficina. Sai da fila de
   * devolução SEM mexer no saldo (as peças já saíram na entrega). O estado final é o mesmo do
   * devolvido (CANCELLED); quem distingue é a trilha `kit.used`, com quem baixou, quando, os itens e a
   * observação. Não repete, e o kit baixado não pode ser devolvido depois.
   */
  async markUsed(kitSeparationId: string, actorId: string, input: KitUsedInput = {}): Promise<KitReturnResult> {
    return this.closeDeliveredKit(kitSeparationId, actorId, 'used', input);
  }

  /** O fim do kit entregue de parada cancelada: devolvido (inteiro ou em parte) ou baixado como usado. */
  private async closeDeliveredKit(kitSeparationId: string, actorId: string, mode: 'return' | 'used', input: ReturnKitInput): Promise<KitReturnResult> {
    const now = new Date();
    const verb = mode === 'used' ? 'baixar' : 'devolver';
    return this.prisma.$transaction(async (tx) => {
      await lockKitSeparation(tx, kitSeparationId);
      const sep = await tx.kitSeparation.findUnique({ where: { id: kitSeparationId }, include: kitInclude });
      if (!sep) throw new NotFoundException('Kit não encontrado');
      if (sep.status === KitSeparationStatus.CANCELLED) {
        // O kit já saiu da fila: a trilha diz o que aconteceu com ele.
        const trail = await tx.auditLog.findMany({
          where: { entity: KIT_ENTITY, entityId: { in: [sep.id] }, action: { in: [KIT_RETURN_ACTION, KIT_USED_ACTION] } },
          select: { action: true },
        });
        if (trail.some((t) => t.action === KIT_USED_ACTION)) throw new BadRequestException('Este kit já foi baixado como usado');
        if (trail.some((t) => t.action === KIT_RETURN_ACTION)) throw new BadRequestException('Este kit já foi devolvido ao saldo');
        throw new BadRequestException(`Este kit foi cancelado sem entrega: não há o que ${verb}`);
      }
      if (sep.status !== KitSeparationStatus.CONFIRMED) throw new BadRequestException(`Este kit ainda não foi entregue: não há o que ${verb}`);
      if (sep.scheduledMaintenance.status !== ScheduleStatus.CANCELLED) {
        throw new BadRequestException(mode === 'used' ? 'Só se baixa como usado o kit de uma parada cancelada' : 'Só se devolve o kit de uma parada cancelada');
      }

      const delivered = (await deliveredItems(tx, [sep])).get(sep.id) ?? [];
      // Quanto de cada item volta: o informado, ou tudo o que saiu na entrega. No "Kit foi usado", nada.
      const asked = new Map((mode === 'return' ? (input.items ?? []) : []).map((i) => [i.materialId, i.quantity]));
      for (const materialId of asked.keys()) {
        if (!delivered.some((i) => i.materialId === materialId)) throw new BadRequestException('Este item não saiu na entrega do kit');
      }
      const returned: DeliveredItem[] = [];
      const used: DeliveredItem[] = [];
      for (const item of delivered) {
        const back = mode === 'used' ? 0 : round(asked.get(item.materialId) ?? item.quantity);
        if (back > item.quantity) {
          throw new BadRequestException(`Não dá para devolver mais do que saiu na entrega: ${item.code || 'o item'} saiu com ${fmtQty(item.quantity)}`);
        }
        if (back > 0) returned.push({ ...item, quantity: back });
        const rest = round(item.quantity - back);
        if (rest > 0) used.push({ ...item, quantity: rest });
      }
      const nothingBack = returned.length === 0;

      // Só passa quem ainda vê o kit entregue: dois toques juntos não somam o saldo duas vezes.
      const claimed = await tx.kitSeparation.updateMany({
        where: { id: sep.id, status: KitSeparationStatus.CONFIRMED },
        data: { status: KitSeparationStatus.CANCELLED },
      });
      if (claimed.count === 0) throw new BadRequestException('Este kit acabou de mudar: atualize a tela');
      for (const item of returned) {
        await tx.material.update({ where: { id: item.materialId }, data: { stockQty: { increment: item.quantity } } });
      }
      const note = input.note?.trim() || null;
      const scheduleId = sep.scheduledMaintenance.id;
      // A marca da devolução (ou da baixa como usado), na mesma transação da troca de estado: nunca uma sem a outra.
      await tx.auditLog.create({
        data: {
          actorId,
          action: nothingBack ? KIT_USED_ACTION : KIT_RETURN_ACTION,
          entity: KIT_ENTITY,
          entityId: sep.id,
          before: { status: KitSeparationStatus.CONFIRMED },
          after: nothingBack
            ? { status: KitSeparationStatus.CANCELLED, scheduledMaintenanceId: scheduleId, usedAt: now.toISOString(), items: used.map((i) => ({ ...i })), ...(note ? { note } : {}) }
            : {
                status: KitSeparationStatus.CANCELLED,
                scheduledMaintenanceId: scheduleId,
                returnedAt: now.toISOString(),
                items: returned.map((i) => ({ ...i })),
                ...(used.length ? { usedItems: used.map((i) => ({ ...i })) } : {}),
                ...(note ? { note } : {}),
              },
        },
      });

      const vehicle = sep.scheduledMaintenance.vehicle;
      const car = vehicle.ccoPrefix ?? vehicle.code;
      const back = returned.length === 1 ? '1 item voltou' : `${fmtQty(returned.length)} itens voltaram`;
      const noteText = note ? ` Observação: ${note}${/[.!?]$/.test(note) ? '' : '.'}` : '';
      await this.notifications.notify(tx, {
        role: UserRole.PCM,
        title: nothingBack ? `Kit baixado como usado: carro ${car}` : used.length ? `Kit devolvido em parte: carro ${car}` : `Kit devolvido ao saldo: carro ${car}`,
        body: nothingBack
          ? `${sep.kit.name} da parada cancelada: consumido na oficina, nenhum item voltou ao saldo.${noteText}`
          : used.length
            ? `${sep.kit.name} da parada cancelada: ${back} ao saldo e ${used.length === 1 ? '1 foi baixado como usado' : `${fmtQty(used.length)} foram baixados como usados`}.${noteText}`
            : `${sep.kit.name} da parada cancelada: ${back} ao saldo.${noteText}`,
        entity: 'ScheduledMaintenance',
        entityId: scheduleId,
      });
      return { id: sep.id, scheduleId, status: nothingBack ? ('USED' as const) : ('RETURNED' as const), returnedAt: now.toISOString(), items: returned, usedItems: used };
    });
  }

  /**
   * "Informar prazo" de um item do kit sem saldo: vira um pedido de peça aguardando, com
   * motivo e prazo, ligado ao kit pela trilha. O kit fica em "Aguardando peça" até a peça chegar.
   */
  async waitForItem(kitSeparationId: string, materialId: string, input: WaitForPartInput, actorId: string): Promise<KitQueueRow> {
    const reason = await this.prisma.reasonCode.findUnique({ where: { id: input.reasonCodeId } });
    if (!reason || reason.list !== ReasonCodeList.PART_WAITING) throw new BadRequestException('Motivo inválido para a espera de peça');
    if (!reason.isActive) throw new BadRequestException('Este código de motivo está desativado');

    await this.prisma.$transaction(async (tx) => {
      await lockKitSeparation(tx, kitSeparationId);
      const sep = await tx.kitSeparation.findUnique({ where: { id: kitSeparationId }, include: kitInclude });
      if (!sep) throw new NotFoundException('Kit não encontrado');
      assertKitPending(sep.status);
      const stop = sep.scheduledMaintenance;
      if (!OPEN_SCHEDULE_STATUSES.includes(stop.status)) throw new BadRequestException('Esta parada já foi encerrada');
      const item = sep.kit.items.find((i) => i.materialId === materialId);
      if (!item) throw new BadRequestException('Este item não faz parte do kit');

      const free = (await freeByMaterial(tx, [materialId])).get(materialId)?.free ?? 0;
      if (free >= Number(item.quantity)) throw new BadRequestException('Este item tem saldo: separe o kit');
      const waits = (await kitWaits(tx, [sep.id])).get(sep.id) ?? [];
      if (waits.some((w) => w.materialId === materialId)) throw new BadRequestException('Este item já tem prazo informado');

      const request = await tx.materialRequest.create({
        data: {
          ...KIT_REQUEST_WHERE,
          materialId,
          quantity: item.quantity,
          status: MaterialRequestStatus.WAITING_PART,
          blocksTask: true,
          requestedById: actorId,
        },
      });
      await tx.partWaiting.create({ data: { materialRequestId: request.id, reasonCodeId: reason.id, expectedAt: input.expectedAt } });
      // O vínculo pedido → kit: o pedido não tem coluna para a parada. Na mesma transação, para nunca ficar órfão.
      await tx.auditLog.create({
        data: {
          actorId,
          action: KIT_WAIT_ACTION,
          entity: KIT_ENTITY,
          entityId: sep.id,
          after: {
            materialRequestId: request.id,
            materialId,
            quantity: Number(item.quantity),
            reasonCode: reason.code,
            expectedAt: input.expectedAt.toISOString(),
            scheduledMaintenanceId: stop.id,
          },
        },
      });

      const where = stop.status === ScheduleStatus.IN_EXECUTION || !stop.plannedDate ? 'Preventiva em execução na oficina.' : `Parada em ${fmtScheduleDay(stop.plannedDate)}.`;
      await this.notifications.notify(tx, {
        role: UserRole.PCM,
        title: `Kit da preventiva do carro ${stop.vehicle.ccoPrefix ?? stop.vehicle.code}: peça em falta`,
        body: `${item.material.code} — ${item.material.description}. ${reason.description}. Prazo previsto: ${fmtDay(input.expectedAt)}. ${where}`,
        entity: 'ScheduledMaintenance',
        entityId: stop.id,
      });
    });

    return this.findRow(kitSeparationId);
  }

  /**
   * "Peça chegou" de um item do kit: a quantidade entra no saldo e o pedido de peça fecha.
   * O kit volta sozinho para "A separar" (ou "Sem saldo", se outro item ainda falta);
   * a baixa do item acontece uma vez só, na entrega do kit.
   */
  async itemArrived(kitSeparationId: string, materialId: string, actorId: string): Promise<KitQueueRow> {
    // Com compra a caminho, a peça entra pelo recebimento da compra, que soma o saldo uma vez e libera
    // o kit. Lido fora da transação (ver openPurchasesByMaterial).
    if ((await openPurchasesByMaterial(this.prisma, [materialId])).has(materialId)) throw new BadRequestException(PURCHASE_ON_THE_WAY);
    const result = await this.prisma.$transaction(async (tx) => {
      await lockKitSeparation(tx, kitSeparationId);
      const sep = await tx.kitSeparation.findUnique({ where: { id: kitSeparationId }, include: kitInclude });
      if (!sep) throw new NotFoundException('Kit não encontrado');
      const waits = (await kitWaits(tx, [sep.id])).get(sep.id) ?? [];
      const wait = waits.find((w) => w.materialId === materialId);
      if (!wait) throw new BadRequestException('Este item não está aguardando peça');

      const now = new Date();
      // Só passa quem ainda vê o pedido aguardando: dois toques juntos não somam o saldo duas vezes.
      const claimed = await tx.materialRequest.updateMany({
        where: { id: wait.requestId, status: MaterialRequestStatus.WAITING_PART },
        data: { status: MaterialRequestStatus.DELIVERED, deliveredById: actorId, deliveredAt: now, receivedByName: 'Kit da preventiva' },
      });
      if (claimed.count === 0) throw new BadRequestException('Este item acabou de mudar: atualize a tela');
      await tx.material.update({ where: { id: materialId }, data: { stockQty: { increment: wait.quantity } } });
      await tx.partWaiting.updateMany({ where: { materialRequestId: wait.requestId, resolvedAt: null }, data: { resolvedAt: now, arrivalNotifiedAt: now } });

      // O que ainda segura o kit: outra espera em aberto ou outro item sem saldo livre.
      const free = await freeByMaterial(tx, sep.kit.items.map((i) => i.materialId));
      const ready =
        waits.length === 1 && sep.kit.items.every((i) => (free.get(i.materialId)?.free ?? 0) >= Number(i.quantity));
      const item = sep.kit.items.find((i) => i.materialId === materialId);
      const stop = sep.scheduledMaintenance;
      const part = item ? `${item.material.code} — ${item.material.description} (${fmtQty(wait.quantity)}).` : '';
      await this.notifications.notify(tx, {
        role: UserRole.PCM,
        title: `Peça do kit chegou: carro ${stop.vehicle.ccoPrefix ?? stop.vehicle.code}`,
        body: `${part} ${ready ? `O ${lowerKit(sep.kit.name)} já pode ser separado.` : 'O kit ainda aguarda outro item.'}`.trim(),
        entity: 'ScheduledMaintenance',
        entityId: stop.id,
      });
      return { requestId: wait.requestId, quantity: wait.quantity, scheduleId: stop.id };
    });

    await this.audit.write({
      actorId,
      action: KIT_PART_ARRIVED_ACTION,
      entity: KIT_ENTITY,
      entityId: kitSeparationId,
      after: { materialRequestId: result.requestId, materialId, quantity: result.quantity, scheduledMaintenanceId: result.scheduleId },
    });

    return this.findRow(kitSeparationId);
  }

  /** A linha do kit como a fila mostra, para a resposta das ações. */
  async findRow(kitSeparationId: string, now = new Date()): Promise<KitQueueRow> {
    const sep = await this.prisma.kitSeparation.findUnique({ where: { id: kitSeparationId }, include: kitInclude });
    if (!sep) throw new NotFoundException('Kit não encontrado');
    const [row] = await this.toRows([sep], now);
    return row!;
  }

  /**
   * As linhas "A devolver": o kit entregue de uma parada cancelada. Os itens são os que saíram na
   * entrega; a linha entra na fila pela hora do cancelamento.
   */
  private async toReturnRows(seps: KitWithRelations[]): Promise<KitQueueRow[]> {
    if (!seps.length) return [];
    const [delivered, cancels] = await Promise.all([
      deliveredItems(this.prisma, seps),
      this.prisma.auditLog.findMany({
        where: { entity: 'ScheduledMaintenance', entityId: { in: seps.map((s) => s.scheduledMaintenance.id) }, action: 'schedule.cancel' },
        select: { entityId: true, createdAt: true },
      }),
    ]);
    const materialIds = [...new Set([...delivered.values()].flatMap((items) => items.map((i) => i.materialId)))];
    const [materials, free] = await Promise.all([
      this.prisma.material.findMany({ where: { id: { in: materialIds } }, select: { id: true, code: true, description: true, unit: true, stockQty: true } }),
      freeByMaterial(this.prisma, materialIds),
    ]);
    const materialById = new Map(materials.map((m) => [m.id, m]));
    const cancelledAt = new Map<string, Date>();
    for (const c of cancels) {
      if (c.entityId && c.createdAt && (!cancelledAt.has(c.entityId) || cancelledAt.get(c.entityId)! < c.createdAt)) cancelledAt.set(c.entityId, c.createdAt);
    }

    return seps.map((s): KitQueueRow => {
      const stop = s.scheduledMaintenance;
      // Sem a trilha do cancelamento (dado antigo), vale a última mudança da parada.
      const cancelled = cancelledAt.get(stop.id) ?? stop.updatedAt ?? stop.createdAt;
      const items: KitQueueItem[] = (delivered.get(s.id) ?? [])
        .map((i) => {
          const m = materialById.get(i.materialId);
          return {
            materialId: i.materialId,
            materialCode: m?.code ?? i.code,
            materialDescription: m?.description ?? i.code,
            unit: m?.unit ?? '',
            quantity: i.quantity,
            stockQty: Number(m?.stockQty ?? 0),
            availableQty: free.get(i.materialId)?.free ?? 0,
            covered: true,
            waiting: null,
          };
        })
        .sort((a, b) => a.materialCode.localeCompare(b.materialCode));
      return {
        id: s.id,
        scheduleId: stop.id,
        status: 'CONFIRMED',
        situation: 'return',
        vehicleCode: stop.vehicle.code,
        packageName: stop.package.name,
        targetKm: stop.targetKm,
        kitName: s.kit.name,
        scheduleStatus: stop.status,
        plannedDate: stop.plannedDate?.toISOString() ?? null,
        dueDate: null,
        stopInDays: null,
        queuedAt: cancelled.toISOString(),
        items,
        missingCount: 0,
        separatedAt: null,
        separatedByName: null,
        deliveredAt: s.confirmedAt?.toISOString() ?? null,
        cancelledAt: cancelled.toISOString(),
      };
    });
  }

  private async toRows(seps: KitWithRelations[], now: Date): Promise<KitQueueRow[]> {
    if (!seps.length) return [];
    const separatorIds = [...new Set(seps.map((s) => s.separatedById).filter((id): id is string => Boolean(id)))];
    const [waits, free, users] = await Promise.all([
      kitWaits(this.prisma, seps.map((s) => s.id)),
      freeByMaterial(this.prisma, seps.flatMap((s) => s.kit.items.map((i) => i.materialId))),
      separatorIds.length ? this.prisma.user.findMany({ where: { id: { in: separatorIds } }, select: { id: true, name: true } }) : Promise.resolve([]),
    ]);
    // A compra a caminho só importa no item que aguarda a peça: é onde "Peça chegou" vira "Compra chegou".
    const purchases = await openPurchasesByMaterial(this.prisma, [...waits.values()].flatMap((list) => list.map((w) => w.materialId)));
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    const today = spDayOf(now);

    return seps
      .map((s): KitQueueRow => {
        const stop = s.scheduledMaintenance;
        const open = waits.get(s.id) ?? [];
        const items: KitQueueItem[] = [...s.kit.items]
          .sort((a, b) => a.material.code.localeCompare(b.material.code))
          .map((i) => {
            const quantity = Number(i.quantity);
            const balance = free.get(i.materialId);
            // O que este kit já separou continua sendo dele; o que outro kit separou não está livre.
            const available = freeForKit(balance, s.id);
            const wait = open.find((w) => w.materialId === i.materialId) ?? null;
            return {
              materialId: i.materialId,
              materialCode: i.material.code,
              materialDescription: i.material.description,
              unit: i.material.unit,
              quantity,
              stockQty: balance?.stockQty ?? Number(i.material.stockQty),
              availableQty: available,
              covered: available >= quantity,
              waiting: wait
                ? { requestId: wait.requestId, reasonDescription: wait.reasonDescription, expectedAt: wait.expectedAt.toISOString(), isOverdue: wait.expectedAt < now }
                : null,
              ...(wait && purchases.has(i.materialId) ? { openPurchase: purchases.get(i.materialId)! } : {}),
            };
          });
        const status = s.status === KitSeparationStatus.SEPARATED ? 'SEPARATED' : 'PENDING';
        const stopDay = stop.plannedDate ? scheduleDay(stop.plannedDate) : null;
        return {
          id: s.id,
          scheduleId: stop.id,
          status,
          situation: kitSituation(s.status, items),
          vehicleCode: stop.vehicle.code,
          packageName: stop.package.name,
          targetKm: stop.targetKm,
          kitName: s.kit.name,
          scheduleStatus: stop.status,
          plannedDate: stop.plannedDate?.toISOString() ?? null,
          dueDate: stopDay ? dateOnly(addDaysIso(stopDay, -KIT_LEAD_DAYS)).toISOString() : null,
          stopInDays: stopDay ? Math.round((dateOnly(stopDay).getTime() - dateOnly(today).getTime()) / DAY_MS) : null,
          queuedAt: queuedAt(stop).toISOString(),
          items,
          missingCount: status === 'PENDING' ? items.filter((i) => !i.covered && !i.waiting).length : 0,
          separatedAt: status === 'SEPARATED' ? (s.separatedAt?.toISOString() ?? null) : null,
          separatedByName: status === 'SEPARATED' && s.separatedById ? (nameById.get(s.separatedById) ?? null) : null,
        };
      })
      .sort((a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.vehicleCode.localeCompare(b.vehicleCode));
  }
}

/** Um item que saiu na entrega do kit: é o que a devolução soma de volta. */
interface DeliveredItem {
  materialId: string;
  code: string;
  quantity: number;
}

/**
 * O que saiu na entrega de cada kit: os itens gravados na trilha `kit.deliver` (a mesma quantidade
 * baixada). Sem a trilha, os itens do kit, que são os que a entrega baixa.
 */
async function deliveredItems(
  db: Prisma.TransactionClient,
  seps: { id: string; kit: { items: { materialId: string; quantity: unknown; material: { code: string } }[] } }[],
): Promise<Map<string, DeliveredItem[]>> {
  const out = new Map<string, DeliveredItem[]>();
  if (!seps.length) return out;
  const trail = await db.auditLog.findMany({
    where: { entity: KIT_ENTITY, entityId: { in: seps.map((s) => s.id) }, action: KIT_DELIVER_ACTION },
    select: { entityId: true, after: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });
  // A entrega mais recente vale (o kit só é entregue uma vez; a ordem cobre dado antigo repetido).
  for (const row of trail) {
    const raw = (row.after as { items?: unknown } | null)?.items;
    if (!row.entityId || !Array.isArray(raw)) continue;
    const items = raw
      .map((i) => i as { materialId?: unknown; code?: unknown; quantity?: unknown })
      .filter((i): i is DeliveredItem => typeof i.materialId === 'string' && typeof i.quantity === 'number' && Number.isFinite(i.quantity) && i.quantity > 0)
      .map((i) => ({ materialId: i.materialId, code: typeof i.code === 'string' ? i.code : '', quantity: i.quantity }));
    if (items.length) out.set(row.entityId, items);
  }
  for (const s of seps) {
    if (!out.has(s.id)) out.set(s.id, s.kit.items.map((i) => ({ materialId: i.materialId, code: i.material.code, quantity: Number(i.quantity) })));
  }
  return out;
}

/** "Kit Revisão A" no meio da frase: "kit Revisão A". */
function lowerKit(name: string): string {
  return /^Kit\b/.test(name) ? `k${name.slice(1)}` : `kit ${name}`;
}

/**
 * Desde quando o kit está na fila: 3 dias antes da parada (ou a criação dela, se foi marcada
 * em cima da hora); na preventiva encaixada, a abertura da OS. É a chave que intercala o kit
 * com os pedidos, mais antigo primeiro.
 */
function queuedAt(stop: { status: ScheduleStatus; plannedDate: Date | null; createdAt: Date; workOrder: { openedAt: Date } | null }): Date {
  if (stop.status === ScheduleStatus.IN_EXECUTION && stop.workOrder) return stop.workOrder.openedAt;
  if (!stop.plannedDate) return stop.createdAt;
  const enters = new Date(spDayStart(scheduleDay(stop.plannedDate)).getTime() - QUEUE_LEAD_DAYS * DAY_MS);
  return enters > stop.createdAt ? enters : stop.createdAt;
}
