import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { KitSeparationStatus, MaterialPurchaseStatus, MaterialRequestStatus, ScheduleStatus, UserRole, WorkOrderStatus } from '@prisma/client';
import { REPLENISHMENT_DEMAND_DAYS, scheduleDay, subOsNumber, type CreatePurchaseInput, type PurchaseResult, type Replenishment } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { NotificationsService } from '../common/notifications.service';
import { dateOnly, spDayOf } from '../common/schedule-day-range';
import { PreventiveSituationService } from '../scheduling/preventive-situation.service';
import { KIT_ENTITY, KIT_PART_ARRIVED_ACTION, OPEN_SCHEDULE_STATUSES, kitHeldQty, kitHoldsByMaterial } from './kit-separation';
import { isMissingTable } from './material-purchase';
import { MaterialsService } from './materials.service';
import { partialLinks } from './partial-delivery';
import { buildReplenishment, dayMonth, type DemandIn, type MaterialIn, type PreventiveIn, type PurchaseIn, type RequestIn, type StopIn } from './replenishment';

const DAY_MS = 86_400_000;
const PURCHASE_ENTITY = 'MaterialPurchase';
const OPEN_REQUEST: MaterialRequestStatus[] = [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.SEPARATED, MaterialRequestStatus.WAITING_PART];
/** OS que não conta o carro como parado: liberada, cancelada ou ainda aguardando a entrada na garagem. */
const WO_NOT_HOLDING: WorkOrderStatus[] = [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY];

const fmtQty = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 3 });

export { isMissingTable };

/**
 * Agenda de reposição do Almoxarifado (aba Estoque): os materiais sem saldo para o que vem pela
 * frente, na ordem em que vão fazer falta, e o registro da compra (quantidade e previsão de
 * chegada). As contas ficam em replenishment.ts; aqui só a carga e as gravações.
 */
@Injectable()
export class ReplenishmentService {
  private readonly log = new Logger('Reposição');

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly situations: PreventiveSituationService,
    private readonly materials: MaterialsService,
  ) {}

  async agenda(now = new Date()): Promise<Replenishment> {
    const today = spDayOf(now);
    const since = new Date(now.getTime() - REPLENISHMENT_DEMAND_DAYS * DAY_MS);

    const [materials, open, kitHolds, seps, situations, openSchedules, appliedById, appliedByCode, requested, purchases] = await Promise.all([
      this.prisma.material.findMany({
        where: { isActive: true },
        select: { id: true, code: true, description: true, unit: true, stockQty: true, reorderPoint: true, reorderQty: true, avgCost: true, supplier: { select: { name: true } } },
      }),
      this.prisma.materialRequest.findMany({
        where: { status: { in: OPEN_REQUEST } },
        select: {
          id: true,
          materialId: true,
          quantity: true,
          status: true,
          blocksTask: true,
          requestedAt: true,
          workOrderId: true,
          eventId: true,
          workOrder: { select: { code: true, status: true, signalledAt: true, originWorkOrderId: true, vehicle: { select: { code: true } } } },
          workOrderTask: { select: { code: true } },
          event: { select: { code: true, vehicle: { select: { code: true } } } },
          partWaiting: { select: { expectedAt: true, resolvedAt: true } },
        },
      }),
      kitHoldsByMaterial(this.prisma),
      // Paradas em aberto com o kit ainda a separar: o kit separado já está reservado (kitHolds) e o entregue já baixou o saldo.
      this.prisma.kitSeparation.findMany({
        where: { status: KitSeparationStatus.PENDING, scheduledMaintenance: { status: { in: OPEN_SCHEDULE_STATUSES } } },
        select: {
          kit: { select: { items: { select: { materialId: true, quantity: true } } } },
          scheduledMaintenance: {
            select: { id: true, status: true, plannedDate: true, projectedDate: true, vehicle: { select: { code: true } }, package: { select: { name: true } } },
          },
        },
      }),
      this.situations.fleet(now),
      this.prisma.scheduledMaintenance.findMany({ where: { status: { in: OPEN_SCHEDULE_STATUSES } }, select: { vehicleId: true } }),
      // Procura em 90 dias, parcela 1: peças aplicadas nas OS (com o material ligado, ou só o código).
      this.prisma.maintenanceRecordMaterial.groupBy({ by: ['materialId'], where: { appliedAt: { gte: since }, materialId: { not: null } }, _count: { _all: true }, _sum: { quantity: true } }),
      this.prisma.maintenanceRecordMaterial.groupBy({
        by: ['materialCode'],
        where: { appliedAt: { gte: since }, materialId: null, materialCode: { not: null } },
        _count: { _all: true },
        _sum: { quantity: true },
      }),
      // Parcela 2: pedidos feitos no sistema, menos os cancelados.
      this.prisma.materialRequest.groupBy({
        by: ['materialId'],
        where: { requestedAt: { gte: since }, status: { not: MaterialRequestStatus.CANCELLED } },
        _count: { _all: true },
        _sum: { quantity: true },
      }),
      this.openPurchases(),
    ]);

    // O que cada material já tem prometido, e os pedidos que disputam o saldo na faixa "Já falta".
    const firmHeld = new Map<string, number>();
    const blockingRequested = new Map<string, number>();
    const add = (map: Map<string, number>, id: string, n: number) => map.set(id, (map.get(id) ?? 0) + n);
    for (const [materialId, holds] of kitHolds) add(firmHeld, materialId, kitHeldQty(holds));
    const waiting: typeof open = [];
    for (const r of open) {
      const quantity = Number(r.quantity);
      // O pedido de peça do kit da preventiva (sem OS e sem falha) é a própria parada: entra pela faixa das paradas.
      const kitRequest = !r.workOrderId && !r.eventId;
      if (r.status === MaterialRequestStatus.SEPARATED || (r.status === MaterialRequestStatus.REQUESTED && !r.blocksTask)) add(firmHeld, r.materialId, quantity);
      else if (r.status === MaterialRequestStatus.REQUESTED) {
        add(blockingRequested, r.materialId, quantity);
        if (!kitRequest) waiting.push(r);
      } else if (r.blocksTask && !kitRequest) waiting.push(r);
    }
    const partials = await partialLinks(this.prisma, waiting.map((r) => r.id));

    const requests: RequestIn[] = waiting.map((r) => {
      const wo = r.workOrder;
      const partial = partials.get(r.id);
      return {
        id: r.id,
        materialId: r.materialId,
        quantity: Number(r.quantity),
        vehicleCode: wo?.vehicle.code ?? r.event?.vehicle.code ?? null,
        reference: wo ? (r.workOrderTask ? subOsNumber(wo.code, r.workOrderTask.code) : wo.code) : r.event ? `Falha ${r.event.code}` : 'Pedido sem OS',
        // A mesma regra da leitura do estoque: só a OS de evento ou do plano, já na garagem, segura o carro.
        stopped: Boolean(wo && wo.signalledAt == null && wo.originWorkOrderId == null && !WO_NOT_HOLDING.includes(wo.status)),
        requestedAt: r.requestedAt,
        expectedAt: r.partWaiting && !r.partWaiting.resolvedAt ? r.partWaiting.expectedAt : null,
        partial: partial ? { totalQty: partial.totalQty, deliveredQty: partial.deliveredTotal } : null,
      };
    });

    const stops: StopIn[] = seps.map((s) => {
      const stop = s.scheduledMaintenance;
      const inShop = stop.status === ScheduleStatus.IN_EXECUTION;
      return {
        scheduleId: stop.id,
        vehicleCode: stop.vehicle.code,
        // Sem data marcada, vale a data projetada pelo km (como na ação "peça antecipada").
        day: inShop ? null : scheduleDay(stop.plannedDate ?? stop.projectedDate),
        inShop,
        packageName: stop.package.name,
        items: s.kit.items.map((i) => ({ materialId: i.materialId, quantity: Number(i.quantity) })),
      };
    });

    const preventives = await this.preventivesWithoutStop(situations, new Set(openSchedules.map((s) => s.vehicleId)), now);

    const idByCode = new Map(materials.map((m) => [m.code, m.id]));
    const demand = new Map<string, DemandIn>();
    const demandOf = (id: string) => {
      let d = demand.get(id);
      if (!d) demand.set(id, (d = { applied: { count: 0, quantity: 0 }, requested: { count: 0, quantity: 0 } }));
      return d;
    };
    for (const a of appliedById) {
      if (!a.materialId) continue;
      const d = demandOf(a.materialId);
      d.applied.count += a._count._all;
      d.applied.quantity += Number(a._sum.quantity ?? 0);
    }
    for (const a of appliedByCode) {
      const id = a.materialCode ? idByCode.get(a.materialCode) : undefined;
      if (!id) continue;
      const d = demandOf(id);
      d.applied.count += a._count._all;
      d.applied.quantity += Number(a._sum.quantity ?? 0);
    }
    for (const r of requested) {
      const d = demandOf(r.materialId);
      d.requested.count += r._count._all;
      d.requested.quantity += Number(r._sum.quantity ?? 0);
    }

    const materialsIn: MaterialIn[] = materials.map((m) => ({
      id: m.id,
      code: m.code,
      description: m.description,
      unit: m.unit,
      supplierName: m.supplier?.name ?? null,
      stockQty: Number(m.stockQty),
      reorderPoint: m.reorderPoint,
      reorderQty: m.reorderQty,
      avgCost: m.avgCost === null ? null : Number(m.avgCost),
      firmHeld: firmHeld.get(m.id) ?? 0,
      blockingRequested: blockingRequested.get(m.id) ?? 0,
    }));

    return buildReplenishment({ today, now, materials: materialsIn, requests, stops, preventives, demand, purchases });
  }

  /** Carros na tolerância ou perto do prazo, ainda sem parada, com os itens do kit vigente do pacote. */
  private async preventivesWithoutStop(
    situations: Awaited<ReturnType<PreventiveSituationService['fleet']>>,
    withStop: Set<string>,
    now: Date,
  ): Promise<PreventiveIn[]> {
    const due = [...situations].filter(([vehicleId, s]) => s.band !== null && !withStop.has(vehicleId));
    if (!due.length) return [];
    const [vehicles, kits] = await Promise.all([
      this.prisma.vehicle.findMany({ where: { id: { in: due.map(([id]) => id) } }, select: { id: true, code: true } }),
      this.prisma.kit.findMany({
        where: { packageId: { in: [...new Set(due.map(([, s]) => s.packageId))] }, isActive: true, OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] },
        orderBy: { version: 'desc' },
        select: { packageId: true, items: { select: { materialId: true, quantity: true } } },
      }),
    ]);
    const codeOf = new Map(vehicles.map((v) => [v.id, v.code]));
    // Vale a versão mais alta do kit do pacote.
    const kitOf = new Map<string, (typeof kits)[number]>();
    for (const k of kits) if (k.packageId && !kitOf.has(k.packageId)) kitOf.set(k.packageId, k);
    const out: PreventiveIn[] = [];
    for (const [vehicleId, s] of due) {
      const kit = kitOf.get(s.packageId);
      const vehicleCode = codeOf.get(vehicleId);
      if (!kit || !vehicleCode || !s.band) continue;
      out.push({
        vehicleCode,
        packageName: s.packageName,
        band: s.band,
        kmToLimit: s.kmToLimit,
        items: kit.items.map((i) => ({ materialId: i.materialId, quantity: Number(i.quantity) })),
      });
    }
    return out;
  }

  /**
   * As compras em aberto, por material. Enquanto o banco não tem a tabela (o modelo é novo e o
   * `db push` é do dono do projeto), a agenda segue sem compras e avisa a tela (null).
   */
  private async openPurchases(): Promise<Map<string, PurchaseIn> | null> {
    try {
      const rows = await this.prisma.materialPurchase.findMany({ where: { status: MaterialPurchaseStatus.OPEN }, orderBy: { createdAt: 'asc' } });
      const userIds = [...new Set(rows.map((r) => r.createdById))];
      const users = userIds.length ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
      const nameOf = new Map(users.map((u) => [u.id, u.name]));
      const out = new Map<string, PurchaseIn>();
      for (const r of rows) {
        // Uma compra em aberto por material; se houver mais de uma (gravada por fora), vale a mais antiga.
        if (out.has(r.materialId)) continue;
        out.set(r.materialId, {
          id: r.id,
          materialId: r.materialId,
          quantity: Number(r.quantity),
          expectedDay: scheduleDay(r.expectedAt),
          note: r.note,
          createdAt: r.createdAt,
          createdByName: nameOf.get(r.createdById) ?? null,
        });
      }
      return out;
    } catch (err) {
      if (!isMissingTable(err)) throw err;
      this.log.warn('Tabela de compras de material ainda não existe: a agenda segue sem o registro de compra');
      return null;
    }
  }

  /** "Informar compra": quantidade e previsão de chegada. Uma compra em aberto por material. */
  async createPurchase(materialId: string, input: CreatePurchaseInput, actorId: string, now = new Date()): Promise<PurchaseResult> {
    const today = spDayOf(now);
    if (input.expectedAt < today) throw new BadRequestException('A previsão de chegada não pode ser anterior a hoje');
    const expectedAt = dateOnly(input.expectedAt);
    if (Number.isNaN(expectedAt.getTime()) || scheduleDay(expectedAt) !== input.expectedAt) throw new BadRequestException('Informe a previsão de chegada');

    const created = await this.guard(() =>
      this.prisma.$transaction(async (tx) => {
        // Trava o material: dois toques juntos não abrem duas compras.
        await tx.$queryRaw`SELECT id FROM materials WHERE id = ${materialId}::uuid FOR UPDATE`;
        const material = await tx.material.findUnique({ where: { id: materialId }, select: { id: true, code: true, description: true, unit: true, isActive: true } });
        if (!material) throw new NotFoundException('Material não encontrado');
        if (!material.isActive) throw new BadRequestException('Este material está desativado');
        const open = await tx.materialPurchase.findFirst({ where: { materialId, status: MaterialPurchaseStatus.OPEN }, select: { id: true } });
        if (open) throw new BadRequestException('Este material já tem uma compra a caminho: registre a chegada ou cancele antes de informar outra');

        const purchase = await tx.materialPurchase.create({
          data: { materialId, quantity: input.quantity, expectedAt, note: input.note || null, createdById: actorId },
        });
        await this.notifications.notify(tx, {
          role: UserRole.PCM,
          title: `Compra registrada: ${material.description}`,
          body: `${material.code} — ${fmtQty(input.quantity)} ${material.unit}, previsão de chegada em ${dayMonth(input.expectedAt)}.`,
          entity: PURCHASE_ENTITY,
          entityId: purchase.id,
          href: '/estoque',
        });
        return purchase;
      }),
    );

    await this.audit.write({
      actorId,
      action: 'materialPurchase.create',
      entity: PURCHASE_ENTITY,
      entityId: created.id,
      after: { materialId, quantity: input.quantity, expectedAt: input.expectedAt, note: input.note ?? null },
    });
    return { id: created.id, materialId, quantity: input.quantity, expectedDay: input.expectedAt, status: 'OPEN' };
  }

  /**
   * "Compra chegou": numa transação só, com o material travado, a quantidade entra no saldo UMA vez,
   * a compra se encerra e os pedidos que aguardavam esta peça deixam de aguardar sem nova entrada de
   * saldo, do mais antigo para o mais novo, enquanto o saldo livre cobrir cada um
   * (MaterialsService.releaseWaitingForPurchase). Não recebe duas vezes.
   */
  async receivePurchase(id: string, actorId: string, now = new Date()): Promise<PurchaseResult> {
    const result = await this.guard(() =>
      this.prisma.$transaction(async (tx) => {
        const head = await tx.materialPurchase.findUnique({ where: { id }, select: { materialId: true } });
        if (!head) throw new NotFoundException('Compra não encontrada');
        // Trava o material até o fim: a chegada e a liberação dos pedidos leem e gravam o mesmo saldo.
        await tx.$queryRaw`SELECT id FROM materials WHERE id = ${head.materialId}::uuid FOR UPDATE`;
        const purchase = await tx.materialPurchase.findUnique({ where: { id }, include: { material: { select: { code: true, description: true, unit: true } } } });
        if (!purchase) throw new NotFoundException('Compra não encontrada');
        if (purchase.status === MaterialPurchaseStatus.RECEIVED) throw new BadRequestException('Esta compra já foi recebida');
        if (purchase.status === MaterialPurchaseStatus.CANCELLED) throw new BadRequestException('Esta compra foi cancelada');
        // Só passa quem ainda vê a compra em aberto: dois toques juntos não somam o saldo duas vezes.
        const claimed = await tx.materialPurchase.updateMany({
          where: { id, status: MaterialPurchaseStatus.OPEN },
          data: { status: MaterialPurchaseStatus.RECEIVED, receivedAt: now, receivedById: actorId },
        });
        if (claimed.count === 0) throw new BadRequestException('Esta compra acabou de mudar: atualize a tela');
        const material = await tx.material.update({ where: { id: purchase.materialId }, data: { stockQty: { increment: purchase.quantity } }, select: { stockQty: true } });

        // Os pedidos que aguardavam a peça: liberados sem somar saldo de novo.
        const released = await this.materials.releaseWaitingForPurchase(tx, { materialId: purchase.materialId, actorId, now });

        const title = `Compra chegou: ${purchase.material.description}`;
        const freed = released.length === 0 ? '' : released.length === 1 ? ' 1 pedido que aguardava a peça já pode ser separado.' : ` ${fmtQty(released.length)} pedidos que aguardavam a peça já podem ser separados.`;
        const body = `${purchase.material.code} — entraram ${fmtQty(Number(purchase.quantity))} ${purchase.material.unit} no saldo, que passa a ${fmtQty(Number(material.stockQty))}.${freed}`;
        await this.notifications.notifyMany(tx, [
          { role: UserRole.PCM, title, body, entity: PURCHASE_ENTITY, entityId: id, href: '/estoque' },
          { role: UserRole.MANUTENCAO, title, body, entity: PURCHASE_ENTITY, entityId: id, href: '/estoque' },
        ]);
        return { purchase, stockQty: Number(material.stockQty), released };
      }),
    );

    // A mesma trilha do "Peça chegou" em cada pedido liberado, marcada com a compra e sem entrada de saldo.
    for (const r of result.released) {
      if (r.kit) {
        await this.audit.write({
          actorId,
          action: KIT_PART_ARRIVED_ACTION,
          entity: KIT_ENTITY,
          entityId: r.kit.kitSeparationId,
          after: { materialRequestId: r.requestId, materialId: result.purchase.materialId, quantity: r.quantity, scheduledMaintenanceId: r.kit.scheduleId, purchaseId: id, stockAdded: false },
        });
      } else {
        await this.audit.write({
          actorId,
          action: 'material.arrived',
          entity: 'MaterialRequest',
          entityId: r.requestId,
          after: { quantity: r.quantity, workOrderId: r.workOrderId, eventId: r.eventId, purchaseId: id, stockAdded: false },
        });
      }
    }
    await this.audit.write({
      actorId,
      action: 'materialPurchase.receive',
      entity: PURCHASE_ENTITY,
      entityId: id,
      after: { materialId: result.purchase.materialId, quantity: Number(result.purchase.quantity), stockQty: result.stockQty, releasedRequestIds: result.released.map((r) => r.requestId) },
    });
    return {
      id,
      materialId: result.purchase.materialId,
      quantity: Number(result.purchase.quantity),
      expectedDay: scheduleDay(result.purchase.expectedAt),
      status: 'RECEIVED',
      stockQty: result.stockQty,
      releasedRequests: result.released.length,
    };
  }

  /** "Cancelar compra": o registro se encerra sem mexer no saldo. */
  async cancelPurchase(id: string, actorId: string, now = new Date()): Promise<PurchaseResult> {
    const purchase = await this.guard(() =>
      this.prisma.$transaction(async (tx) => {
        const found = await tx.materialPurchase.findUnique({ where: { id }, include: { material: { select: { code: true, description: true } } } });
        if (!found) throw new NotFoundException('Compra não encontrada');
        if (found.status === MaterialPurchaseStatus.RECEIVED) throw new BadRequestException('Esta compra já foi recebida');
        if (found.status === MaterialPurchaseStatus.CANCELLED) throw new BadRequestException('Esta compra já foi cancelada');
        const claimed = await tx.materialPurchase.updateMany({
          where: { id, status: MaterialPurchaseStatus.OPEN },
          data: { status: MaterialPurchaseStatus.CANCELLED, cancelledAt: now, cancelledById: actorId },
        });
        if (claimed.count === 0) throw new BadRequestException('Esta compra acabou de mudar: atualize a tela');
        await this.notifications.notify(tx, {
          role: UserRole.PCM,
          title: `Compra cancelada: ${found.material.description}`,
          body: `${found.material.code} — a compra de ${fmtQty(Number(found.quantity))} com previsão para ${dayMonth(scheduleDay(found.expectedAt))} foi cancelada. O material volta a pedir reposição.`,
          entity: PURCHASE_ENTITY,
          entityId: id,
          href: '/estoque',
        });
        return found;
      }),
    );

    await this.audit.write({
      actorId,
      action: 'materialPurchase.cancel',
      entity: PURCHASE_ENTITY,
      entityId: id,
      before: { status: 'OPEN' },
      after: { materialId: purchase.materialId, quantity: Number(purchase.quantity), status: 'CANCELLED' },
    });
    return {
      id,
      materialId: purchase.materialId,
      quantity: Number(purchase.quantity),
      expectedDay: scheduleDay(purchase.expectedAt),
      status: 'CANCELLED',
    };
  }

  /** Sem a tabela de compras no banco, a gravação responde com uma frase, não com erro interno. */
  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (isMissingTable(err)) throw new BadRequestException('O registro de compra ainda não está disponível neste ambiente');
      throw err;
    }
  }
}
