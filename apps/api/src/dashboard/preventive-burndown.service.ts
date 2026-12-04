import { Injectable } from '@nestjs/common';
import { OdometerStatus, ScheduleStatus, WorkOrderStatus, WorkOrderType } from '@prisma/client';
import type { PreventiveBurndown, PreventiveBurndownQuery } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { packagesFor } from '../scheduling/scheduling.service';
import {
  brtDay,
  brtStart,
  computePreventiveBurndown,
  dayNum,
  dayOf,
  isWindowFicha,
  monthBounds,
  type BurndownService,
} from './preventive-burndown';

/** Histórico de km antes do mês: dá a janela anterior para o casamento e a antecipada. */
const HISTORY_DAYS = 120;

/** Preventivas planejadas x executadas no mês (card de burndown do Dashboard). */
@Injectable()
export class PreventiveBurndownService {
  constructor(private readonly prisma: PrismaService) {}

  async build(query: PreventiveBurndownQuery, now = new Date()): Promise<PreventiveBurndown> {
    const today = brtDay(now);
    const month = query.month ?? today.slice(0, 7);
    const input = await this.load(month, now);
    return computePreventiveBurndown({ ...input, month, today });
  }

  /** Carrega os dados do mês no formato da conta pura (também usado na conferência com a base real). */
  async load(month: string, now = new Date()) {
    const { from, to } = monthBounds(month);
    const since = brtStart(dayOf(dayNum(from) - HISTORY_DAYS));
    const until = brtStart(dayOf(dayNum(to) + 1));

    const [vehicles, packages, readings, fichas, orders] = await Promise.all([
      this.prisma.vehicle.findMany({
        where: { isActive: true, application: 'FROTA' },
        select: { id: true, code: true, ccoPrefix: true, technology: true, model: true, manufacturer: true, kmProjection: { select: { avgDailyKm: true } } },
      }),
      this.prisma.maintenancePackage.findMany({
        where: { intervalKm: { gt: 0 }, plan: { isActive: true, effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] } },
        include: { plan: true },
      }),
      this.prisma.odometerReading.findMany({
        where: { status: OdometerStatus.VALID, readAt: { gte: since, lt: until }, vehicle: { isActive: true, application: 'FROTA' } },
        select: { vehicleId: true, readAt: true, adjustedKm: true },
      }),
      // Só a ficha PV com inspeção ou revisão fecha janela (ver isWindowFicha).
      this.prisma.maintenanceRecord.findMany({
        where: {
          kind: 'PV',
          openedAt: { gte: since, lt: until },
          items: { some: { OR: [{ componentLabel: { startsWith: 'INSPECAO' } }, { componentLabel: { startsWith: 'REVISAO PREVENTIVA' } }] } },
        },
        select: { vehicleId: true, openedAt: true, items: { select: { componentLabel: true } } },
      }),
      this.prisma.workOrder.findMany({
        where: {
          type: WorkOrderType.PREVENTIVE,
          OR: [
            { status: WorkOrderStatus.RELEASED, releasedAt: { gte: since, lt: until } },
            { scheduledMaintenance: { status: ScheduleStatus.DONE }, techClosedAt: { gte: since, lt: until } },
          ],
        },
        select: { vehicleId: true, releasedAt: true, techClosedAt: true, openedAt: true },
      }),
    ]);

    const readingsBy = new Map<string, { day: string; km: number }[]>();
    for (const r of readings) {
      const list = readingsBy.get(r.vehicleId) ?? [];
      list.push({ day: brtDay(r.readAt), km: r.adjustedKm });
      readingsBy.set(r.vehicleId, list);
    }

    const services: BurndownService[] = [
      ...fichas
        .filter((f) => isWindowFicha(f.items.map((i) => i.componentLabel)))
        .map((f) => ({ vehicleId: f.vehicleId, day: brtDay(f.openedAt), source: 'ficha' as const })),
      ...orders.map((o) => ({ vehicleId: o.vehicleId, day: brtDay(o.releasedAt ?? o.techClosedAt ?? o.openedAt), source: 'os' as const })),
    ];

    return {
      vehicles: vehicles.map((v) => ({
        id: v.id,
        code: v.code,
        ccoPrefix: v.ccoPrefix,
        packages: packagesFor(packages, v).map((p) => ({
          name: p.name,
          intervalKm: p.intervalKm,
          offsetKm: p.offsetKm,
          toleranceKm: p.toleranceKm,
          toleranceBelowKm: p.toleranceBelowKm,
        })),
        readings: readingsBy.get(v.id) ?? [],
        avgDailyKm: v.kmProjection ? Number(v.kmProjection.avgDailyKm) : null,
      })),
      services,
    };
  }
}
