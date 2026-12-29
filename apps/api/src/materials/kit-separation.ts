import { BadRequestException, NotFoundException } from '@nestjs/common';
import { KitSeparationStatus, MaterialRequestStatus, ScheduleStatus, UserRole } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import type { KitQueueSituation } from '@app/shared';
import type { NotifyInput } from '../common/notifications.service';

/**
 * Kit da preventiva no Almoxarifado: as regras que valem tanto para a fila do balcão quanto
 * para o botão "Kit separado" da Preventiva. Ficam fora dos serviços para os dois gravarem
 * dentro da própria transação, como em material-request.ts.
 *
 * Separar não baixa saldo: a baixa é na entrega do kit. O item sem saldo vira um pedido de
 * peça "aguardando" sem OS e sem falha, ligado à separação do kit pela trilha de auditoria
 * (o pedido não tem coluna para a parada).
 */

type Db = Prisma.TransactionClient;

/** O pedido de peça do kit: sem OS, sem serviço e sem falha. */
export const KIT_REQUEST_WHERE = { workOrderId: null, eventId: null, workOrderTaskId: null } as const;

/** A ação da trilha que liga o pedido de peça à separação do kit. */
export const KIT_WAIT_ACTION = 'kit.waitForPart';
export const KIT_ENTITY = 'KitSeparation';

/**
 * O que impede a liberação da OS da preventiva: o kit separado continua no almoxarifado, com o saldo
 * reservado, e só baixa na entrega. Sem ponto final: entra na lista do que falta para liberar.
 */
export const KIT_NOT_DELIVERED =
  'O kit desta preventiva está separado e ainda não foi entregue. O Almoxarifado precisa entregar o kit antes da liberação';

/** As ações da trilha da devolução do kit entregue (parada cancelada depois da entrega). */
export const KIT_DELIVER_ACTION = 'kit.deliver';
export const KIT_RETURN_ACTION = 'kit.return';
/** O kit entregue foi consumido na oficina: sai da fila de devolução sem mexer no saldo. */
export const KIT_USED_ACTION = 'kit.used';
/** A chegada da peça de um item do kit (por "Peça chegou" ou pelo recebimento da compra). */
export const KIT_PART_ARRIVED_ACTION = 'kit.partArrived';

/** Parada que ainda não terminou. */
export const OPEN_SCHEDULE_STATUSES: ScheduleStatus[] = [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED, ScheduleStatus.IN_EXECUTION];

/** Só o aviso em transação: o serviço de avisos, ou o que o teste puser no lugar. */
export interface KitNotifier {
  notify(tx: Prisma.TransactionClient, input: NotifyInput): Promise<unknown>;
}

/** Uma espera de peça em aberto de um item do kit. */
export interface KitWait {
  kitSeparationId: string;
  requestId: string;
  materialId: string;
  quantity: number;
  partWaitingId: string | null;
  reasonDescription: string;
  expectedAt: Date;
}

/**
 * As esperas de peça em aberto de cada kit. O vínculo pedido → kit está na trilha
 * (`kit.waitForPart`, gravada na mesma transação do pedido); só conta o pedido que
 * continua "aguardando peça".
 */
export async function kitWaits(db: Db, kitSeparationIds: string[]): Promise<Map<string, KitWait[]>> {
  const out = new Map<string, KitWait[]>();
  const ids = [...new Set(kitSeparationIds)];
  if (!ids.length) return out;
  const links = await db.auditLog.findMany({
    where: { entity: KIT_ENTITY, entityId: { in: ids }, action: KIT_WAIT_ACTION },
    select: { entityId: true, after: true },
  });
  const kitOf = new Map<string, string>();
  for (const l of links) {
    const requestId = (l.after as { materialRequestId?: unknown } | null)?.materialRequestId;
    if (l.entityId && typeof requestId === 'string') kitOf.set(requestId, l.entityId);
  }
  if (!kitOf.size) return out;
  const requests = await db.materialRequest.findMany({
    where: { id: { in: [...kitOf.keys()] }, status: MaterialRequestStatus.WAITING_PART, ...KIT_REQUEST_WHERE },
    select: { id: true, materialId: true, quantity: true, partWaiting: { select: { id: true, expectedAt: true, reasonCode: { select: { description: true } } } } },
    orderBy: { requestedAt: 'asc' },
  });
  for (const r of requests) {
    const kitSeparationId = kitOf.get(r.id)!;
    out.set(kitSeparationId, [
      ...(out.get(kitSeparationId) ?? []),
      {
        kitSeparationId,
        requestId: r.id,
        materialId: r.materialId,
        quantity: Number(r.quantity),
        partWaitingId: r.partWaiting?.id ?? null,
        reasonDescription: r.partWaiting?.reasonCode.description ?? '',
        expectedAt: r.partWaiting?.expectedAt ?? new Date(0),
      },
    ]);
  }
  return out;
}

/** A parada de um pedido de peça do kit, para os avisos dizerem o carro e a data. */
export interface KitWaitStop {
  kitSeparationId: string;
  scheduleId: string;
  kitName: string;
  scheduleStatus: ScheduleStatus;
  plannedDate: Date | null;
  vehicle: { code: string; ccoPrefix: string | null };
}

/**
 * Pedido de peça do kit → a parada dele, só das paradas em aberto com o kit ainda a separar.
 * O pedido que não aparece aqui ficou sem parada em aberto: os avisos o ignoram.
 */
export async function openKitWaitStops(db: Db): Promise<Map<string, KitWaitStop>> {
  const seps = await db.kitSeparation.findMany({
    where: { status: KitSeparationStatus.PENDING, scheduledMaintenance: { status: { in: OPEN_SCHEDULE_STATUSES } } },
    select: {
      id: true,
      kit: { select: { name: true } },
      scheduledMaintenance: { select: { id: true, status: true, plannedDate: true, vehicle: { select: { code: true, ccoPrefix: true } } } },
    },
  });
  const out = new Map<string, KitWaitStop>();
  if (!seps.length) return out;
  const waits = await kitWaits(db, seps.map((s) => s.id));
  for (const s of seps) {
    for (const w of waits.get(s.id) ?? []) {
      out.set(w.requestId, {
        kitSeparationId: s.id,
        scheduleId: s.scheduledMaintenance.id,
        kitName: s.kit.name,
        scheduleStatus: s.scheduledMaintenance.status,
        plannedDate: s.scheduledMaintenance.plannedDate,
        vehicle: s.scheduledMaintenance.vehicle,
      });
    }
  }
  return out;
}

/** O que um kit já separado segura de um material até a entrega. */
export interface KitHold {
  kitSeparationId: string;
  quantity: number;
}

/**
 * O que os kits separados e ainda não entregues seguram de cada material. Separar não baixa o
 * saldo (a baixa é na entrega), então o kit separado reserva os itens como o pedido separado:
 * sem isso, dois kits, ou um kit e um pedido, sairiam separados em cima do mesmo saldo.
 * Sem a lista de materiais, devolve todos.
 */
export async function kitHoldsByMaterial(db: Db, materialIds?: string[]): Promise<Map<string, KitHold[]>> {
  const out = new Map<string, KitHold[]>();
  const only = materialIds ? new Set(materialIds) : null;
  if (only && !only.size) return out;
  const seps = await db.kitSeparation.findMany({
    where: { status: KitSeparationStatus.SEPARATED, scheduledMaintenance: { status: { in: OPEN_SCHEDULE_STATUSES } } },
    select: { id: true, kit: { select: { items: { select: { materialId: true, quantity: true } } } } },
  });
  for (const s of seps) {
    for (const i of s.kit.items) {
      if (only && !only.has(i.materialId)) continue;
      out.set(i.materialId, [...(out.get(i.materialId) ?? []), { kitSeparationId: s.id, quantity: Number(i.quantity) }]);
    }
  }
  return out;
}

/** A soma do que os kits separados seguram de um material. */
export function kitHeldQty(holds: KitHold[] | undefined, exceptKitSeparationId?: string): number {
  return (holds ?? []).filter((h) => h.kitSeparationId !== exceptKitSeparationId).reduce((t, h) => t + h.quantity, 0);
}

/** O saldo de um material e o que está reservado dele. */
export interface MaterialBalance {
  stockQty: number;
  /** Saldo livre: o saldo menos o que os pedidos solicitados e separados e os kits separados reservaram. */
  free: number;
  /** Reservado pelos pedidos solicitados e separados. */
  requestHeld: number;
  /** Reservado pelos kits separados e ainda não entregues. */
  kitHolds: KitHold[];
}

/** Saldo e saldo livre de cada material: o saldo menos o que os pedidos em aberto e os kits separados reservaram. */
export async function freeByMaterial(db: Db, materialIds: string[]): Promise<Map<string, MaterialBalance>> {
  const ids = [...new Set(materialIds)];
  const out = new Map<string, MaterialBalance>();
  if (!ids.length) return out;
  const [materials, held, kitHolds] = await Promise.all([
    db.material.findMany({ where: { id: { in: ids } }, select: { id: true, stockQty: true } }),
    db.materialRequest.groupBy({
      by: ['materialId'],
      where: { materialId: { in: ids }, status: { in: [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.SEPARATED] } },
      _sum: { quantity: true },
    }),
    kitHoldsByMaterial(db, ids),
  ]);
  const heldBy = new Map(held.map((h) => [h.materialId, Number(h._sum.quantity ?? 0)]));
  for (const m of materials) {
    const stockQty = Number(m.stockQty);
    const requestHeld = heldBy.get(m.id) ?? 0;
    const holds = kitHolds.get(m.id) ?? [];
    out.set(m.id, { stockQty, free: Math.max(0, stockQty - requestHeld - kitHeldQty(holds)), requestHeld, kitHolds: holds });
  }
  return out;
}

/** O saldo livre visto por um kit: o que ele próprio já separou continua sendo dele. */
export function freeForKit(balance: MaterialBalance | undefined, kitSeparationId: string): number {
  if (!balance) return 0;
  return Math.max(0, balance.stockQty - balance.requestHeld - kitHeldQty(balance.kitHolds, kitSeparationId));
}

/**
 * A situação do kit na fila. O que pede ação vem primeiro: item sem saldo e sem prazo
 * ("Sem saldo") antes do prazo vencido, e este antes da espera dentro do prazo.
 */
export function kitSituation(
  status: KitSeparationStatus,
  items: { covered: boolean; waiting: { isOverdue: boolean } | null }[],
): KitQueueSituation {
  if (status !== KitSeparationStatus.PENDING) return 'deliver';
  if (items.some((i) => !i.covered && !i.waiting)) return 'noStock';
  if (items.some((i) => i.waiting?.isOverdue)) return 'overdue';
  if (items.some((i) => i.waiting)) return 'waiting';
  return 'separate';
}

/** Trava a linha do kit até o fim da transação: dois toques juntos não passam os dois. */
export async function lockKitSeparation(tx: Db, kitSeparationId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM kit_separations WHERE id = ${kitSeparationId}::uuid FOR UPDATE`;
}

/** O kit não está mais a separar: diz por quê. */
export function assertKitPending(status: KitSeparationStatus): void {
  if (status === KitSeparationStatus.SEPARATED) throw new BadRequestException('Este kit já foi separado');
  if (status === KitSeparationStatus.CONFIRMED) throw new BadRequestException('Este kit já foi entregue');
  if (status === KitSeparationStatus.CANCELLED) throw new BadRequestException('Este kit foi cancelado');
}

/**
 * Separar o kit: exige saldo livre para todos os itens e nenhuma espera de peça em aberto.
 * Marca a parada com o kit pronto e avisa o PCM. Não mexe no saldo: a baixa é na entrega.
 */
export async function separateKitInTx(
  tx: Db,
  kitSeparationId: string,
  actorId: string,
  notifications: KitNotifier,
  now = new Date(),
): Promise<{ scheduleId: string }> {
  await lockKitSeparation(tx, kitSeparationId);
  const sep = await tx.kitSeparation.findUnique({
    where: { id: kitSeparationId },
    select: {
      id: true,
      status: true,
      scheduledMaintenanceId: true,
      scheduledMaintenance: { select: { status: true } },
      kit: { select: { items: { select: { materialId: true, quantity: true } } } },
    },
  });
  if (!sep) throw new NotFoundException('Kit não encontrado');
  assertKitPending(sep.status);
  if (!OPEN_SCHEDULE_STATUSES.includes(sep.scheduledMaintenance.status)) throw new BadRequestException('Esta parada já foi encerrada');

  const waits = (await kitWaits(tx, [sep.id])).get(sep.id) ?? [];
  if (waits.length) throw new BadRequestException('Registre a chegada da peça antes de separar o kit');

  const free = await freeByMaterial(tx, sep.kit.items.map((i) => i.materialId));
  const missing = sep.kit.items.filter((i) => (free.get(i.materialId)?.free ?? 0) < Number(i.quantity)).length;
  if (missing > 0) {
    throw new BadRequestException(`Sem saldo para ${missing} ${missing === 1 ? 'item' : 'itens'} do kit. O prazo da peça se informa na fila do Almoxarifado, onde o kit aparece 3 dias antes da parada.`);
  }

  await tx.kitSeparation.update({
    where: { id: sep.id },
    data: { status: KitSeparationStatus.SEPARATED, separatedById: actorId, separatedAt: now },
  });
  await tx.scheduledMaintenance.update({ where: { id: sep.scheduledMaintenanceId }, data: { kitReady: true } });
  await notifications.notify(tx, {
    role: UserRole.PCM,
    title: 'Kit separado',
    body: 'O Almoxarifado separou o kit da parada preventiva. Falta a reserva de equipe para sair da escala.',
    entity: 'ScheduledMaintenance',
    entityId: sep.scheduledMaintenanceId,
  });
  return { scheduleId: sep.scheduledMaintenanceId };
}

/**
 * A peça de um item do kit chegou com a compra ("Compra chegou"): o pedido de peça do kit se encerra
 * como no "Peça chegou" do kit, mas SEM somar saldo (a compra já somou, uma vez). Devolve se o kit
 * ficou pronto para separar: nenhuma outra espera em aberto e saldo livre para todos os itens.
 * Só passa quem ainda vê o pedido aguardando.
 */
export async function closeKitWaitByPurchaseInTx(
  tx: Db,
  wait: { kitSeparationId: string; requestId: string },
  actorId: string,
  now = new Date(),
): Promise<{ closed: boolean; ready: boolean }> {
  const claimed = await tx.materialRequest.updateMany({
    where: { id: wait.requestId, status: MaterialRequestStatus.WAITING_PART },
    data: { status: MaterialRequestStatus.DELIVERED, deliveredById: actorId, deliveredAt: now, receivedByName: 'Kit da preventiva' },
  });
  if (claimed.count === 0) return { closed: false, ready: false };
  await tx.partWaiting.updateMany({ where: { materialRequestId: wait.requestId, resolvedAt: null }, data: { resolvedAt: now, arrivalNotifiedAt: now } });

  const sep = await tx.kitSeparation.findUnique({
    where: { id: wait.kitSeparationId },
    select: { id: true, kit: { select: { items: { select: { materialId: true, quantity: true } } } } },
  });
  if (!sep) return { closed: true, ready: false };
  const [waits, free] = await Promise.all([kitWaits(tx, [sep.id]), freeByMaterial(tx, sep.kit.items.map((i) => i.materialId))]);
  const ready = (waits.get(sep.id) ?? []).length === 0 && sep.kit.items.every((i) => (free.get(i.materialId)?.free ?? 0) >= Number(i.quantity));
  return { closed: true, ready };
}

/**
 * A parada terminou (OS liberada) ou foi cancelada: os pedidos de peça do kit ainda
 * "aguardando" são cancelados e a espera termina. Não sobra espera de parada encerrada.
 */
export async function closeKitRequestsInTx(tx: Db, scheduledMaintenanceId: string, now = new Date()): Promise<string[]> {
  const sep = await tx.kitSeparation.findUnique({ where: { scheduledMaintenanceId }, select: { id: true } });
  if (!sep) return [];
  const waits = (await kitWaits(tx, [sep.id])).get(sep.id) ?? [];
  if (!waits.length) return [];
  const ids = waits.map((w) => w.requestId);
  await tx.partWaiting.updateMany({ where: { materialRequestId: { in: ids }, resolvedAt: null }, data: { resolvedAt: now } });
  await tx.materialRequest.updateMany({
    where: { id: { in: ids }, status: MaterialRequestStatus.WAITING_PART },
    data: { status: MaterialRequestStatus.CANCELLED },
  });
  return ids;
}
