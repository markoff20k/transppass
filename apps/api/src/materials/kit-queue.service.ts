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
  type MaterialQueue,
  type WaitForPartInput,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { NotificationsService } from '../common/notifications.service';
import { addDaysIso, beforeDay, dateOnly, fmtScheduleDay, spDayOf, spDayStart } from '../common/schedule-day-range';
import { MaterialsService } from './materials.service';
import {
  KIT_ENTITY,
  KIT_REQUEST_WHERE,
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
    const [base, seps, deliveredKitsToday] = await Promise.all([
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
      this.prisma.kitSeparation.count({ where: { status: KitSeparationStatus.CONFIRMED, confirmedAt: { gte: startOfToday } } }),
    ]);
    const kits = await this.toRows(seps, now);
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
      action: 'kit.deliver',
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
      action: 'kit.partArrived',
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

  private async toRows(seps: KitWithRelations[], now: Date): Promise<KitQueueRow[]> {
    if (!seps.length) return [];
    const separatorIds = [...new Set(seps.map((s) => s.separatedById).filter((id): id is string => Boolean(id)))];
    const [waits, free, users] = await Promise.all([
      kitWaits(this.prisma, seps.map((s) => s.id)),
      freeByMaterial(this.prisma, seps.flatMap((s) => s.kit.items.map((i) => i.materialId))),
      separatorIds.length ? this.prisma.user.findMany({ where: { id: { in: separatorIds } }, select: { id: true, name: true } }) : Promise.resolve([]),
    ]);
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
