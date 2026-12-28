import { Injectable, Logger } from '@nestjs/common';
import { CleaningStatus, EventStatus, KitSeparationStatus, MaterialRequestStatus, ReplacementDemandStatus, ScheduleStatus, TaskStatus, WorkOrderStatus } from '@prisma/client';
import { scheduleDay, subOsNumber, type AlertSeverity, type MaintenancePendingItem, type PendingKind } from '@app/shared';
import { addDaysIso, beforeDay, fmtScheduleDay, spDayOf, spDayStart } from '../common/schedule-day-range';
import { PrismaService } from '../prisma/prisma.service';
import { isManualWorkOrder } from '../common/manual-work-order';
import { WorkOrdersService } from '../work-orders/work-orders.service';
import { brtStart } from '../dashboard/preventive-burndown';
import { PreventiveBurndownService } from '../dashboard/preventive-burndown.service';
import { taskTechnicianIds } from '../common/task-technicians';
import { openKitWaitStops, type KitWaitStop } from '../materials/kit-separation';

/** Uma espera encontrada no estado atual, antes de virar linha da tabela. */
export interface DerivedPending {
  key: string;
  kind: PendingKind;
  title: string;
  detail: string | null;
  vehicleCode: string | null;
  href: string | null;
  entity: string | null;
  entityId: string | null;
  since: Date;
  /** Prazo próprio da espera (janela de reposição, véspera da parada); sem ele vale o do catálogo. */
  dueAt?: Date;
  /** Gravidade que a própria regra já dá (OS atrasada há mais de 24 h). */
  floor?: AlertSeverity;
  /** Espera de uma pessoa só. */
  userId?: string;
}

const OPEN_WO = { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] };
const TZ = 'America/Sao_Paulo';
const DAY_MS = 86_400_000;
/** Falha passageira na conta do km: os avisos de tolerância ficam como estavam por até isto. */
const TOLERANCE_KEEP_MS = 60 * 60_000;
const fmtKm = (km: number) => Math.round(km).toLocaleString('pt-BR');
const fmtDay = (d: Date) => d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: TZ });
/** Minúscula só em palavra comum: sigla e texto digitado ("QA", "ABS") ficam como vieram. */
const lowerFirst = (s: string) => (/^[A-ZÀ-Ý][a-zà-ÿ]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
/** O texto inteiro, sem corte nem reticências: a tela quebra a linha. O limite antigo fica só na assinatura. */
const short = (s: string | null | undefined, _max?: number) => s || null;

/**
 * O carro no texto da espera, como a tela mostra: "Carro 759 quebrado na rua" vira
 * "Carro 81759 quebrado na rua". O aviso sai do servidor já com o prefixo do CCO (o Web Push
 * e o aviso agrupado não passam pela tela); `vehicleCode` segue com o número do cadastro,
 * que é a chave do carro. Carro sem prefixo (apoio) fica como está.
 */
export function withCarLabel<T extends Pick<DerivedPending, 'title' | 'detail' | 'vehicleCode'>>(item: T, prefixByCode: ReadonlyMap<string, string>): T {
  const code = item.vehicleCode;
  const prefix = code ? prefixByCode.get(code) : undefined;
  if (!code || !prefix || prefix === code) return item;
  const car = new RegExp(`\\b([Cc]arro )${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g');
  const fix = (text: string) => text.replace(car, `$1${prefix}`);
  return { ...item, title: fix(item.title), detail: item.detail ? fix(item.detail) : item.detail };
}

/** Do cartão da Manutenção para o catálogo; "material" e "backlog" ficam de fora (Estoque e plano). */
const FROM_MAINTENANCE: Partial<Record<MaintenancePendingItem['kind'], PendingKind>> = {
  damage: 'damage',
  rework: 'rework',
  release: 'release',
  close: 'close',
  overdue: 'overdue',
  queue: 'queue',
  unassigned: 'unassigned',
  inspection: 'inspection',
};

/**
 * Onde cada espera nasce. As regras da oficina são as mesmas do cartão
 * "Pendências da Manutenção" (WorkOrdersService.maintenancePending): uma fonte só,
 * o cartão e o sininho não discordam. Nenhuma consulta corta a lista.
 */
@Injectable()
export class PendingRules {
  private readonly log = new Logger('Pendencias');
  /** Última conta boa da tolerância de km (ver tolerance). */
  private lastTolerance: { at: number; items: DerivedPending[] } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly workOrders: WorkOrdersService,
    private readonly burndown: PreventiveBurndownService,
  ) {}

  async derive(now = new Date()): Promise<DerivedPending[]> {
    const parts = await Promise.all([
      this.maintenance(),
      this.triage(),
      this.rescue(),
      this.replacement(),
      this.safety(),
      this.tasks(),
      this.cleaning(),
      this.materials(now),
      this.kits(now),
      this.preventive(now),
      this.tolerance(now),
    ]);
    const items = parts.flat();
    // Toda espera cita o carro pelo prefixo do CCO, como os avisos do Dashboard.
    const codes = [...new Set(items.flatMap((i) => (i.vehicleCode ? [i.vehicleCode] : [])))];
    if (!codes.length) return items;
    const cars = await this.prisma.vehicle.findMany({ where: { code: { in: codes } }, select: { code: true, ccoPrefix: true } });
    const prefixByCode = new Map(cars.flatMap((v) => (v.ccoPrefix ? [[v.code, v.ccoPrefix] as const] : [])));
    return items.map((i) => withCarLabel(i, prefixByCode));
  }

  private async maintenance(): Promise<DerivedPending[]> {
    const { items } = await this.workOrders.maintenancePending();
    return items.flatMap((i) => {
      const kind = FROM_MAINTENANCE[i.kind];
      if (!kind) return [];
      const href = i.workOrderId ? `/os/${i.workOrderId}` : '/os';
      return [
        {
          key: i.id,
          kind,
          title: kind === 'damage' ? `Carro ${i.vehicleCode}: avaria da limpeza a decidir (${short(i.title, 60)})` : `Carro ${i.vehicleCode}: ${lowerFirst(i.title)}`,
          detail: short(`${i.workOrderCode ? `${i.workOrderCode} · ` : ''}${i.detail}`, 400),
          vehicleCode: i.vehicleCode,
          href,
          entity: 'WorkOrder',
          entityId: i.workOrderId,
          since: new Date(i.since),
          floor: kind === 'overdue' ? i.severity : undefined,
        } satisfies DerivedPending,
      ];
    });
  }

  private async triage(): Promise<DerivedPending[]> {
    const rows = await this.prisma.failureEvent.findMany({
      where: { status: EventStatus.REGISTERED, triage: null },
      select: { id: true, code: true, reportedAt: true, lineCode: true, reportedDescription: true, catalogItem: { select: { description: true } }, vehicle: { select: { code: true } } },
    });
    return rows.map((e) => ({
      key: `triage:${e.id}`,
      kind: 'triage',
      title: `Carro ${e.vehicle.code}${e.lineCode ? ` na linha ${e.lineCode}` : ''} aguarda triagem`,
      detail: `Ficha ${e.code}: ${short(e.catalogItem?.description ?? e.reportedDescription) ?? 'falha registrada'}. Socorro na rua, oficina ou segue na linha?`,
      vehicleCode: e.vehicle.code,
      href: '/triagem',
      entity: 'FailureEvent',
      entityId: e.id,
      since: e.reportedAt,
    }));
  }

  private async rescue(): Promise<DerivedPending[]> {
    const rows = await this.prisma.fieldService.findMany({
      where: { outcome: null, event: { status: { notIn: [EventStatus.CLOSED, EventStatus.CANCELLED] } } },
      select: {
        id: true,
        kind: true,
        arrivedAt: true,
        dispatchedAt: true,
        supportVehicleCode: true,
        event: { select: { id: true, code: true, reportedAt: true, lineCode: true, locationDescription: true, vehicle: { select: { code: true } } } },
      },
    });
    return rows.map((f) => {
      const who = f.kind === 'PAM' ? 'PAM' : 'socorro';
      const where = [f.event.lineCode ? `linha ${f.event.lineCode}` : null, short(f.event.locationDescription, 60)].filter(Boolean).join(', ');
      return {
        key: `rescue:${f.id}`,
        kind: 'rescue',
        title: f.arrivedAt ? `Carro ${f.event.vehicle.code} quebrado na rua, ${who} no local` : `Carro ${f.event.vehicle.code} quebrado na rua, aguardando ${who}`,
        detail: `Ficha ${f.event.code}${where ? ` · ${where}` : ''}${f.supportVehicleCode ? ` · apoio ${f.supportVehicleCode}` : ''}`,
        vehicleCode: f.event.vehicle.code,
        href: '/socorro',
        entity: 'FieldService',
        entityId: f.id,
        since: f.event.reportedAt,
      } satisfies DerivedPending;
    });
  }

  private async replacement(): Promise<DerivedPending[]> {
    const rows = await this.prisma.replacementDemand.findMany({
      where: { status: ReplacementDemandStatus.OPEN },
      select: { id: true, lineCode: true, requestedAt: true, windowEndsAt: true, originVehicle: { select: { code: true } } },
    });
    return rows.map((d) => ({
      key: `replacement:${d.id}`,
      kind: 'replacement',
      title: `Linha ${d.lineCode} sem carro reserva`,
      detail: `${d.originVehicle ? `Substituir o carro ${d.originVehicle.code}. ` : ''}Janela fecha às ${d.windowEndsAt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: TZ })}.`,
      vehicleCode: d.originVehicle?.code ?? null,
      href: '/plantao',
      entity: 'ReplacementDemand',
      entityId: d.id,
      since: d.requestedAt,
      dueAt: d.windowEndsAt,
    }));
  }

  private async safety(): Promise<DerivedPending[]> {
    const rows = await this.prisma.failureEvent.findMany({
      where: { isSafety: true, status: { notIn: [EventStatus.CLOSED, EventStatus.CANCELLED] }, fieldService: { is: null } },
      select: { id: true, code: true, reportedAt: true, reportedDescription: true, catalogItem: { select: { description: true } }, vehicle: { select: { code: true } }, workOrder: { select: { id: true, code: true } } },
    });
    return rows.map((e) => ({
      key: `safety:${e.id}`,
      kind: 'safety',
      title: `Carro ${e.vehicle.code}: falha de segurança em aberto`,
      detail: `${short(e.catalogItem?.description ?? e.reportedDescription) ?? 'Falha de segurança'} · ficha ${e.code}${e.workOrder ? `, ${e.workOrder.code}` : ', ainda sem OS'}.`,
      vehicleCode: e.vehicle.code,
      href: e.workOrder ? `/os/${e.workOrder.id}` : '/eventos',
      entity: 'FailureEvent',
      entityId: e.id,
      since: e.reportedAt,
    }));
  }

  /** Serviço já atribuído a um técnico com conta no sistema e ainda não começado: espera dele. */
  private async tasks(): Promise<DerivedPending[]> {
    // Serviço com vários mecânicos: a espera é de cada um deles que tem conta no sistema.
    const tasks = await this.prisma.workOrderTask.findMany({
      where: { status: TaskStatus.PENDING, technicianId: { not: null }, workOrder: { status: { in: [WorkOrderStatus.IN_PROGRESS, WorkOrderStatus.WAITING_PART, WorkOrderStatus.OPEN] } } },
      select: { id: true, code: true, description: true, technicianId: true, technicianIds: true, workOrder: { select: { id: true, code: true, openedAt: true, vehicle: { select: { code: true } } } } },
    });
    const ids = [...new Set(tasks.flatMap((t) => taskTechnicianIds(t)))];
    const accounts = ids.length ? await this.prisma.technician.findMany({ where: { id: { in: ids }, userId: { not: null } }, select: { id: true, userId: true } }) : [];
    const userOf = new Map(accounts.map((a) => [a.id, a.userId!]));
    const rows = tasks.flatMap((t) => taskTechnicianIds(t).filter((id) => userOf.has(id)).map((id) => ({ ...t, userId: userOf.get(id)! })));
    return rows.map((t) => ({
      key: `task:${t.id}:${t.userId}`,
      kind: 'task',
      title: `Carro ${t.workOrder.vehicle.code}: serviço ${subOsNumber(t.workOrder.code, t.code)} atribuído a você`,
      detail: short(`${t.workOrder.code} · ${t.description}`, 400),
      vehicleCode: t.workOrder.vehicle.code,
      href: `/os/${t.workOrder.id}`,
      entity: 'WorkOrder',
      entityId: t.workOrder.id,
      since: t.workOrder.openedAt,
      userId: t.userId,
    }));
  }

  private async cleaning(): Promise<DerivedPending[]> {
    const rows = await this.prisma.cleaning.findMany({
      where: { status: { not: CleaningStatus.DONE }, workOrder: { status: { in: [WorkOrderStatus.TECH_CLOSED, WorkOrderStatus.IN_INSPECTION, WorkOrderStatus.IN_CLEANING] } } },
      select: { status: true, reason: true, workOrder: { select: { id: true, code: true, type: true, techClosedAt: true, openedAt: true, signalledAt: true, eventId: true, vehicle: { select: { code: true } } } } },
    });
    // A OS aberta à mão não libera carro: depois da limpeza, ela só é concluída.
    return rows.map((c) => ({
      key: `cleaning:${c.workOrder.id}`,
      kind: 'cleaning',
      title: c.status === CleaningStatus.IN_PROGRESS ? `Carro ${c.workOrder.vehicle.code}: limpeza em andamento` : `Carro ${c.workOrder.vehicle.code} esperando limpeza`,
      detail: c.workOrder.type === 'CLEANING'
        ? `${c.workOrder.code}: limpeza solicitada${c.reason ? ` (${c.reason})` : ''}. Depois da limpeza, o carro vai para a liberação.`
        : isManualWorkOrder(c.workOrder)
        ? `${c.workOrder.code} encerrada na oficina. Depois da limpeza, a OS fica pronta para concluir.`
        : `${c.workOrder.code} encerrada na oficina. Depois da limpeza, o carro vai para a liberação.`,
      vehicleCode: c.workOrder.vehicle.code,
      href: '/limpeza',
      entity: 'WorkOrder',
      entityId: c.workOrder.id,
      since: c.workOrder.techClosedAt ?? c.workOrder.openedAt,
    }));
  }

  /**
   * Material pedido (separar), separado (entregar na valeta), pedido com saldo a
   * retirar e peça com prazo vencido. O "a retirar" não segura o serviço, então
   * segue na lista da manutenção mesmo depois da liberação do carro, até quem
   * pediu confirmar o recebimento.
   */
  private async materials(now: Date): Promise<DerivedPending[]> {
    const [requests, parts] = await Promise.all([
      this.prisma.materialRequest.findMany({
        where: { status: { in: [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.SEPARATED] }, OR: [{ workOrderId: null }, { workOrder: { status: OPEN_WO } }, { blocksTask: false }] },
        select: { id: true, status: true, blocksTask: true, quantity: true, requestedAt: true, separatedAt: true, material: { select: { code: true, description: true, unit: true } }, workOrder: { select: { id: true, code: true, vehicle: { select: { code: true } } } }, event: { select: { code: true, vehicle: { select: { code: true } } } } },
      }),
      this.prisma.partWaiting.findMany({
        where: { resolvedAt: null, expectedAt: { lt: now } },
        select: { id: true, expectedAt: true, reasonCode: { select: { description: true } }, materialRequest: { select: { id: true, material: { select: { code: true, description: true } }, workOrder: { select: { id: true, code: true, status: true, signalledAt: true, eventId: true, vehicle: { select: { code: true } } } }, event: { select: { code: true, vehicle: { select: { code: true } } } } } } },
      }),
    ]);
    const out: DerivedPending[] = [];
    for (const r of requests) {
      const separated = r.status === MaterialRequestStatus.SEPARATED;
      // Pedido da triagem, ainda preso à falha: o Almoxarifado separa; a entrega espera a OS abrir.
      if (!r.workOrder && r.event) {
        if (separated) continue;
        out.push({
          key: `material:${r.id}`,
          kind: 'material',
          title: `Carro ${r.event.vehicle.code}: separar ${short(r.material.description, 60)}`,
          detail: `${r.material.code} · ${Number(r.quantity).toLocaleString('pt-BR')} ${r.material.unit} · ficha ${r.event.code}, OS ainda não aberta`,
          vehicleCode: r.event.vehicle.code,
          href: '/estoque',
          entity: 'MaterialRequest',
          entityId: r.id,
          since: r.requestedAt,
        });
        continue;
      }
      out.push(requestPending(r, separated));
    }
    // Peça de kit da preventiva (sem OS e sem falha): o carro e a parada vêm do kit.
    const kitStops: Map<string, KitWaitStop> = parts.some((p) => !p.materialRequest.workOrder && !p.materialRequest.event)
      ? await openKitWaitStops(this.prisma)
      : new Map();
    for (const p of parts) {
      const wo = p.materialRequest.workOrder;
      const ev = !wo ? p.materialRequest.event : null;
      const stop = !wo && !ev ? kitStops.get(p.materialRequest.id) : undefined;
      // Pedido de kit sem parada em aberto: não é mais espera de ninguém.
      if (!wo && !ev && !stop) continue;
      const vehicleCode = wo?.vehicle.code ?? ev?.vehicle.code ?? stop?.vehicle.code ?? null;
      out.push({
        key: `part:${p.id}`,
        kind: 'part',
        title: `${vehicleCode ? `Carro ${vehicleCode}: ` : ''}peça com prazo vencido`,
        detail: `${short(p.materialRequest.material.description, 60)} · prazo era ${fmtDay(p.expectedAt)} (${p.reasonCode.description.toLowerCase()})${wo ? ` · ${wo.code} ${wo.status === WorkOrderStatus.AWAITING_ENTRY ? 'aguarda atuação' : isManualWorkOrder(wo) ? 'em atuação' : 'parada'}` : ev ? ` · ficha ${ev.code}, OS ainda não aberta` : stop ? ` · kit da preventiva, ${stop.plannedDate && stop.scheduleStatus !== ScheduleStatus.IN_EXECUTION ? `parada em ${fmtScheduleDay(stop.plannedDate)}` : 'preventiva em execução na oficina'}` : ''}`,
        vehicleCode,
        href: '/estoque',
        entity: 'PartWaiting',
        entityId: p.id,
        since: p.expectedAt,
      });
    }
    return out;

    function requestPending(r: (typeof requests)[number], separated: boolean): DerivedPending {
      const car = r.workOrder ? `Carro ${r.workOrder.vehicle.code}: ` : '';
      if (!r.blocksTask) {
        return {
          key: `withdrawal:${r.id}`,
          kind: 'withdrawal',
          title: `${car}confirmar recebimento de ${short(r.material.description, 60)}`,
          detail: `${r.material.code} · ${Number(r.quantity).toLocaleString('pt-BR')} ${r.material.unit}${r.workOrder ? ` · ${r.workOrder.code}` : ''}`,
          vehicleCode: r.workOrder?.vehicle.code ?? null,
          // Quem pediu confirma o recebimento na própria OS.
          href: r.workOrder ? `/os/${r.workOrder.id}` : '/estoque',
          entity: 'MaterialRequest',
          entityId: r.id,
          since: r.requestedAt,
        };
      }
      return {
        key: `${separated ? 'delivery' : 'material'}:${r.id}`,
        kind: separated ? 'delivery' : 'material',
        title: `${car}${separated ? 'entregar' : 'separar'} ${short(r.material.description, 60)}`,
        detail: `${r.material.code} · ${Number(r.quantity).toLocaleString('pt-BR')} ${r.material.unit}${r.workOrder ? ` · ${r.workOrder.code}` : ''}`,
        vehicleCode: r.workOrder?.vehicle.code ?? null,
        href: '/estoque',
        entity: 'MaterialRequest',
        entityId: r.id,
        since: separated ? (r.separatedAt ?? r.requestedAt) : r.requestedAt,
      };
    }
  }

  /** Kit da parada preventiva ainda não separado, a partir de 3 dias antes da data. */
  private async kits(now: Date): Promise<DerivedPending[]> {
    // Parada até 3 dias depois de hoje, contando o dia de São Paulo (antes do 4º dia).
    const horizonDay = addDaysIso(spDayOf(now), 4);
    const rows = await this.prisma.kitSeparation.findMany({
      where: {
        status: KitSeparationStatus.PENDING,
        // A em execução sem kit é a preventiva incluída numa OS de evento ("Encaixar preventiva"): o kit já é para agora.
        scheduledMaintenance: {
          OR: [
            ...beforeDay(horizonDay).map((f) => ({ status: { in: [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED] }, plannedDate: f })),
            { status: ScheduleStatus.IN_EXECUTION },
          ],
        },
      },
      select: { id: true, kit: { select: { name: true } }, scheduledMaintenance: { select: { id: true, status: true, plannedDate: true, updatedAt: true, vehicle: { select: { code: true } } } } },
    });
    return rows.map((k) => {
      if (k.scheduledMaintenance.status === ScheduleStatus.IN_EXECUTION) {
        return {
          key: `kit:${k.id}`,
          kind: 'kit',
          title: `Carro ${k.scheduledMaintenance.vehicle.code}: separar o kit da preventiva`,
          detail: `${k.kit.name} · preventiva em execução na oficina`,
          vehicleCode: k.scheduledMaintenance.vehicle.code,
          href: '/estoque',
          entity: 'ScheduledMaintenance',
          entityId: k.scheduledMaintenance.id,
          since: k.scheduledMaintenance.updatedAt,
          dueAt: k.scheduledMaintenance.updatedAt,
        } satisfies DerivedPending;
      }
      const date = k.scheduledMaintenance.plannedDate!;
      const dayStart = spDayStart(scheduleDay(date)).getTime();
      return {
        key: `kit:${k.id}`,
        kind: 'kit',
        title: `Carro ${k.scheduledMaintenance.vehicle.code}: separar o kit da preventiva`,
        detail: `${k.kit.name} · parada em ${fmtScheduleDay(date)}`,
        vehicleCode: k.scheduledMaintenance.vehicle.code,
        href: '/estoque',
        entity: 'ScheduledMaintenance',
        entityId: k.scheduledMaintenance.id,
        since: new Date(dayStart - 3 * DAY_MS),
        dueAt: new Date(dayStart - DAY_MS),
      } satisfies DerivedPending;
    });
  }

  private async preventive(now: Date): Promise<DerivedPending[]> {
    // Vencida = dia da parada (São Paulo) antes de hoje; `beforeDay` não pega o "só data" de hoje.
    const before = beforeDay(spDayOf(now));
    const rows = await this.prisma.scheduledMaintenance.findMany({
      where: {
        status: { in: [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED] },
        OR: [...before.map((f) => ({ plannedDate: f })), ...before.map((f) => ({ plannedDate: null, projectedDate: f }))],
      },
      select: { id: true, plannedDate: true, projectedDate: true, targetKm: true, package: { select: { name: true } }, vehicle: { select: { code: true } } },
    });
    return rows.map((s) => {
      const date = s.plannedDate ?? s.projectedDate;
      // Com data de parada, o que aconteceu é que o carro não parou no dia; sem ela, só a previsão pelo km passou.
      const text = s.plannedDate
        ? {
            title: `Carro ${s.vehicle.code}: a parada de ${fmtScheduleDay(s.plannedDate)} não aconteceu`,
            detail: `Preventiva ${s.package.name} programada para ${fmtScheduleDay(s.plannedDate)}; o carro seguiu rodando. Reprograme ou inicie a parada.`,
          }
        : {
            title: `Carro ${s.vehicle.code}: preventiva ${s.package.name} vencida`,
            detail: `Venceu em ${fmtScheduleDay(date)} (${s.targetKm.toLocaleString('pt-BR')} km) e ainda não tem data de parada.`,
          };
      return {
        key: `preventive:${s.id}`,
        kind: 'preventive',
        ...text,
        vehicleCode: s.vehicle.code,
        href: '/preventiva',
        entity: 'ScheduledMaintenance',
        entityId: s.id,
        since: date,
      } satisfies DerivedPending;
    });
  }

  /**
   * Carro a poucos km do limite da tolerância de uma preventiva sem serviço, ou
   * que acabou de passar dele. A conta é a do cartão de burndown (uma janela por
   * carro, só com km lido há poucos dias); passou muito do limite, sai daqui e
   * fica na lista de vencidas do cartão.
   */
  private async tolerance(now: Date): Promise<DerivedPending[]> {
    try {
      const windows = await this.burndown.nearTolerance(now);
      const items = windows.flatMap((w) => {
        // Parada em execução: o serviço já está acontecendo.
        if (w.schedule?.status === ScheduleStatus.IN_EXECUTION) return [];
        const past = w.kmPastLimit > 0;
        const scheduled = w.schedule?.status === ScheduleStatus.PLANNED || w.schedule?.status === ScheduleStatus.CONFIRMED;
        return [
          {
            // Uma espera por carro e janela: o km de hoje muda o texto, não a chave.
            key: `prevtol:${w.vehicleId}:${w.triggerKm}`,
            kind: 'tolerance',
            title: `Carro ${w.vehicleCode}: preventiva ${w.packageName} ${past ? 'passou da tolerância' : 'perto de vencer a tolerância'}`,
            detail: `Gatilho ${fmtKm(w.triggerKm)} km, limite ${fmtKm(w.limitKm)} km; carro em ${fmtKm(w.kmNow)} km (${past ? `+${fmtKm(w.kmPastLimit)}` : `faltam ${fmtKm(w.limitKm - w.kmNow)}`} km).${scheduled ? ' Parada já programada.' : ''}`,
            vehicleCode: w.vehicleCode,
            // É na programação que o PCM marca (ou antecipa) a parada.
            href: '/preventiva',
            entity: 'Vehicle',
            entityId: w.vehicleId,
            // Dia em que o km entrou na faixa de aviso: fixo, o prazo não anda a cada rodada.
            since: brtStart(w.since),
            floor: past ? 'critical' : undefined,
          } satisfies DerivedPending,
        ];
      });
      this.lastTolerance = { at: now.getTime(), items };
      return items;
    } catch (err) {
      // As outras esperas não param por causa desta conta. Devolver vazio de cara
      // fecharia os avisos abertos e avisaria todos de novo na rodada seguinte.
      this.log.warn(`tolerância de km falhou: ${(err as Error).message}`);
      const last = this.lastTolerance;
      return last && now.getTime() - last.at < TOLERANCE_KEEP_MS ? last.items : [];
    }
  }
}
