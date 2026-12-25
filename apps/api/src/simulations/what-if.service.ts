import { BadRequestException, Injectable } from '@nestjs/common';
import { ScheduleStatus, WorkOrderStatus, WorkOrderType } from '@prisma/client';
import { DAY_PLAN_SLOTS, type DayPlanItem, type VehicleTechnology, type WhatIfRequest, type WhatIfResponse } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AvailabilityService, localDay, localMidnight, toDay } from '../metrics/availability.service';
import { dayNumber, isoOfDay } from '../metrics/availability-model';
import { MetricsService } from '../metrics/metrics.service';
import { WorkshopAdviceService } from '../garage/advice/workshop-advice.service';
import { HOLDING_FIRST, isManualWorkOrder } from '../common/manual-work-order';
import { summarizeWhatIf, type OpenKind, type ResolvedAction, type WhatIfCarInput } from './what-if';

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
/** Início um pouco antes de agora (o tempo de digitar a pergunta) vale como agora. */
const PAST_TOLERANCE_MS = 5 * MIN_MS;
/** Plano do dia guardado pela Garagem (só leitura aqui). */
const PLAN_KIND = 'garage-plan';
const PENDING_SCHEDULE = [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED, ScheduleStatus.RESCHEDULED];

/** O dia civil de uma data da programação: meia-noite UTC exata é coluna de data (sem hora). */
function civilDay(d: Date): number {
  if (d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0) return dayNumber(d.toISOString().slice(0, 10));
  return localDay(d);
}

/**
 * Simulador "e se": lê o que a conta precisa (realizado da disponibilidade, frota, OS abertas,
 * programações, risco de quebra, MKBF do mês) e entrega às contas puras de what-if.ts. Só
 * leitura: nada é gravado. Recusa com motivo o que não dá para simular.
 */
@Injectable()
export class WhatIfService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: AvailabilityService,
    private readonly metrics: MetricsService,
    private readonly advice: WorkshopAdviceService,
  ) {}

  async simulate(req: WhatIfRequest, nowDate = new Date()): Promise<WhatIfResponse> {
    const now = nowDate.getTime();
    const today = localDay(nowDate);
    const current = isoOfDay(today).slice(0, 7);
    const month = req.month ?? current;
    if (month < current) throw new BadRequestException('A simulação não mexe no passado: escolha o mês corrente ou um mês à frente.');

    const ids = [...new Set(req.actions.flatMap((a) => (a.kind === 'HOLD' ? a.vehicleIds : [a.vehicleId])))];
    const [vehicles, inputs, risk, open, schedules] = await Promise.all([
      this.prisma.vehicle.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, ccoPrefix: true, model: true, technology: true, application: true, isActive: true } }),
      this.availability.projectionInputs(month),
      this.advice.riskOf(ids),
      this.prisma.workOrder.findMany({
        where: { vehicleId: { in: ids }, releasedAt: null, status: { notIn: [WorkOrderStatus.CANCELLED, WorkOrderStatus.RELEASED] } },
        select: {
          id: true,
          code: true,
          vehicleId: true,
          type: true,
          status: true,
          signalledAt: true,
          eventId: true,
          originWorkOrderId: true,
          estimatedCompletionAt: true,
          linked: { where: { type: WorkOrderType.PREVENTIVE, status: { not: WorkOrderStatus.CANCELLED } }, select: { id: true }, take: 1 },
        },
        orderBy: HOLDING_FIRST,
      }),
      this.prisma.scheduledMaintenance.findMany({
        where: { vehicleId: { in: ids }, status: { in: PENDING_SCHEDULE } },
        select: { id: true, vehicleId: true, plannedDate: true, projectedDate: true },
      }),
    ]);

    // Carro: existe e está na frota em operação.
    const fleet = new Set(inputs.fleet.map((c) => c.vehicleId));
    const byId = new Map(vehicles.map((v) => [v.id, v]));
    const labelOf = (id: string) => {
      const v = byId.get(id);
      return v ? (v.ccoPrefix ?? v.code) : id;
    };
    for (const id of ids) {
      const v = byId.get(id);
      if (!v) throw new BadRequestException('Carro não encontrado no cadastro.');
      if (v.application !== 'FROTA' || !v.isActive || !fleet.has(id)) {
        throw new BadRequestException(`${labelOf(id)} não está na frota em operação (imobilizado, inativo ou sem rodar): a simulação só conta carros da frota.`);
      }
    }

    const notes: string[] = [];
    // A OS aberta de cada carro: a que segura o carro primeiro (HOLDING_FIRST).
    let planItems: DayPlanItem[] | null = null;
    const planSlot = async (workOrderId: string): Promise<number | null> => {
      if (planItems === null) {
        const stored = await this.prisma.aiReading.findUnique({ where: { kind_key: { kind: PLAN_KIND, key: isoOfDay(today) } }, select: { insights: true } });
        planItems = ((stored?.insights as { items?: DayPlanItem[] } | null)?.items ?? []) as DayPlanItem[];
      }
      const item = planItems.find((i) => i.workOrderId === workOrderId);
      return item ? localMidnight(today) + DAY_PLAN_SLOTS[item.slot].hour * HOUR_MS : null;
    };
    const openOf = new Map<string, WhatIfCarInput['open']>();
    for (const id of ids) {
      const mine = open.filter((w) => w.vehicleId === id);
      const classify = (w: (typeof open)[number]): { kind: OpenKind; why?: string } => {
        if (w.originWorkOrderId) return { kind: 'NONE', why: 'é ligada a outra OS' };
        if (isManualWorkOrder(w)) return { kind: 'NONE', why: 'é avulsa' };
        if (w.status === WorkOrderStatus.AWAITING_ENTRY) return { kind: 'NONE', why: 'aguarda atuação' };
        if (w.type === WorkOrderType.PREVENTIVE || w.linked.length > 0) return { kind: 'PLANNED' };
        return { kind: 'UNPLANNED' };
      };
      const w = mine.find((x) => classify(x).kind !== 'NONE') ?? mine[0];
      if (!w) {
        openOf.set(id, null);
        continue;
      }
      const c = classify(w);
      let expectedAt = w.estimatedCompletionAt?.getTime() ?? null;
      if (expectedAt === null && c.kind !== 'NONE') {
        expectedAt = await planSlot(w.id);
        if (expectedAt !== null) notes.push(`${labelOf(id)}: previsão pela faixa do Plano de hoje (até as ${new Date(expectedAt).getHours()}h).`);
      }
      openOf.set(id, { kind: c.kind, code: w.code, why: c.why, expectedAt });
    }

    // A próxima preventiva programada de cada carro (a data planejada, ou a projetada pelo km).
    const scheduleDay = (s: (typeof schedules)[number]) => civilDay(s.plannedDate ?? s.projectedDate);
    const nextOf = (id: string) =>
      schedules
        .filter((s) => s.vehicleId === id)
        .sort((a, b) => scheduleDay(a) - scheduleDay(b))[0];

    // As ações, com as datas resolvidas e o que não dá para simular recusado.
    const startOf = (iso: string | undefined) => {
      if (!iso) return now;
      const t = Date.parse(iso);
      if (t < now - PAST_TOLERANCE_MS) throw new BadRequestException('O início já passou: a simulação não mexe no passado.');
      return Math.max(t, now);
    };
    const actions: ResolvedAction[] = [];
    for (const a of req.actions) {
      if (a.kind === 'HOLD') {
        const start = startOf(a.start);
        actions.push({ kind: 'HOLD', vehicleIds: [...new Set(a.vehicleIds)], stop: a.stop, start, end: start + a.durationHours * HOUR_MS });
      } else if (a.kind === 'MOVE_PREVENTIVE') {
        const s = a.scheduleId ? schedules.find((x) => x.id === a.scheduleId && x.vehicleId === a.vehicleId) : nextOf(a.vehicleId);
        if (!s) throw new BadRequestException(`${labelOf(a.vehicleId)}: sem preventiva programada para este carro.`);
        const toDay = dayNumber(a.toDate);
        if (toDay < today) throw new BadRequestException('A nova data da preventiva já passou: a simulação não mexe no passado.');
        const minutes = (a.durationHours ?? 7) * 60;
        actions.push({ kind: 'MOVE_PREVENTIVE', vehicleId: a.vehicleId, from: localMidnight(scheduleDay(s)), to: Math.max(localMidnight(toDay), toDay === today ? now : 0), minutes });
      } else {
        const at = startOf(a.at);
        const o = openOf.get(a.vehicleId);
        if (!o) throw new BadRequestException(`${labelOf(a.vehicleId)}: sem OS aberta para liberar.`);
        const expectedAt = a.expectedAt ? Date.parse(a.expectedAt) : o.kind === 'NONE' ? at : o.expectedAt;
        if (expectedAt === null) throw new BadRequestException(`${labelOf(a.vehicleId)}: informe a previsão atual de liberação; o carro não está no Plano de hoje e a OS não tem previsão.`);
        actions.push({ kind: 'RELEASE', vehicleId: a.vehicleId, at, expectedAt });
      }
    }

    // MKBF do mês corrente: a conta do cartão, até o último dia com km e fichas.
    let mkbf = null as Parameters<typeof summarizeWhatIf>[0]['mkbf'];
    if (month === current) {
      const first = new Date(localMidnight(dayNumber(`${month}-01`)));
      const r = await this.metrics.mkbfUntilData(first, nowDate);
      const through = r.through?.beforePeriod ? null : (r.through?.day ?? isoOfDay(today));
      mkbf = { km: r.kmTraveled, breakdowns: r.unscheduledReturns, through, fleetRate: risk.fleetRate, backtest: risk.backtest };
    }

    const techName = (t: VehicleTechnology | null) => (t === 'EBUS' ? 'elétrico' : 'diesel');
    const cars: WhatIfCarInput[] = ids.map((id) => {
      const v = byId.get(id)!;
      const next = nextOf(id);
      return {
        vehicleId: id,
        label: labelOf(id),
        model: [v.model, techName(v.technology as VehicleTechnology)].filter(Boolean).join(' · '),
        tech: v.technology as VehicleTechnology,
        open: openOf.get(id) ?? null,
        nextPreventive: next ? localMidnight(scheduleDay(next)) : null,
        risk: risk.cars.get(id) ?? null,
      };
    });

    const realized = inputs.realized.map(toDay);
    return summarizeWhatIf({
      month,
      now,
      realized,
      recent: inputs.recent.map(toDay),
      fleet: inputs.fleet,
      cars,
      actions,
      mkbf,
      dataThrough: mkbf?.through ?? realized[realized.length - 1]?.date ?? inputs.operationThrough,
      notes,
    });
  }
}
