import { Injectable } from '@nestjs/common';
import { OdometerStatus } from '@prisma/client';
import {
  IMPACT_TOP,
  type AvailabilityImpact,
  type AvailabilityImpactCar,
  type AvailabilityImpactGroup,
  type ImpactKind,
  type ImpactQuery,
  type MkbfImpact,
  type MkbfImpactCar,
  type MkbfImpactGroup,
  type MkbfImpactQuery,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AvailabilityService } from '../metrics/availability.service';
import { WidgetsService } from './widgets.service';
import { BREAKDOWN_WHERE } from './km-through';
import { resolveFleetGroup } from './fleet-group';

const DAY_MS = 86_400_000;

interface Window {
  from: string;
  to: string;
}

interface MkbfRow {
  vehicleId: string;
  km: number;
  breakdowns: number;
  defects: Map<string, number>;
}

/**
 * Análise de impacto: a Disponibilidade e o MKBF de um período abertos por carro.
 *
 * Usa as mesmas fontes e os mesmos filtros dos cartões (AvailabilityService e a conta do
 * MetricsService.mkbf) e a mesma regra de período (o recuo para o último dia com dado do
 * WidgetsService.build), para o total daqui fechar com o número do cartão.
 */
@Injectable()
export class ImpactService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fleetAvailability: AvailabilityService,
    private readonly widgets: WidgetsService,
  ) {}

  async availability(q: ImpactQuery): Promise<AvailabilityImpact> {
    const { used, fellBack, data } = await this.resolve(
      'availability',
      q,
      (w) => this.fleetAvailability.impact(w.from, w.to),
      (d) => d.summary.days > 0 && d.summary.operational !== null,
    );
    const s = data.summary;
    const info = await this.vehicles(data.cars.map((c) => c.vehicleId));
    const groupOf = (retainedDays: number): AvailabilityImpactGroup =>
      s.days >= 2 && retainedDays === s.days ? 'ALL' : retainedDays > 0 ? 'RETAINED' : 'PARTIAL';
    const cars: AvailabilityImpactCar[] = data.cars.map((c) => ({
      vehicleId: c.vehicleId,
      ...info(c.vehicleId),
      group: groupOf(c.retainedDays),
      minutes: c.minutes,
      share: s.baseMinutes > 0 ? c.minutes / s.baseMinutes : 0,
      retainedDays: c.retainedDays,
      partialDays: c.partialDays,
      lastRun: c.lastRun,
    }));
    // Empate em horas sai pela ordem do prefixo: a lista não muda de uma abertura para a outra.
    cars.sort((x, y) => y.minutes - x.minutes || x.code.localeCompare(y.code, 'pt-BR', { numeric: true }));
    const groups = (['ALL', 'RETAINED', 'PARTIAL'] as const).map((group) => {
      const list = cars.filter((c) => c.group === group);
      return { group, cars: list.length, minutes: list.reduce((sum, c) => sum + c.minutes, 0) };
    });
    const top = cars.slice(0, IMPACT_TOP);
    const topMinutes = top.reduce((sum, c) => sum + c.minutes, 0);
    return {
      requested: { from: q.from, to: q.to },
      used,
      fellBack,
      days: s.days,
      fleet: s.fleet,
      operational: s.days > 0 ? s.operational : null,
      target: s.days > 0 ? s.target : null,
      hoursPerCar: s.days > 0 ? s.hoursPerCar : null,
      targetHoursPerCar: s.days > 0 ? s.targetHoursPerCar : null,
      baseMinutes: s.baseMinutes,
      downMinutes: s.downMinutes,
      plannedMinutes: s.plannedMinutes,
      reserveMinutes: s.reserveMinutes,
      groups,
      top: {
        cars: top.length,
        minutes: topMinutes,
        simulated: s.days > 0 && s.baseMinutes > 0 ? 1 - (s.downMinutes - topMinutes) / s.baseMinutes : null,
      },
      cars,
    };
  }

  /** Com o recorte da frota (lote, tecnologia…), só os carros do grupo: o modo Comparar abre um lado. */
  async mkbf(q: MkbfImpactQuery): Promise<MkbfImpact> {
    const group = await resolveFleetGroup(this.prisma, q);
    // Com recorte, o lado que rodou e não quebrou no ponto tem dado (zero quebra): não recua para
    // outro dia, que seria outra conta que a do lado vizinho no modo Comparar.
    const { used, fellBack, data } = await this.resolve('mkbf', q, (w) => this.mkbfRows(w, group?.ids), (d) => d.breakdowns > 0 || (group !== null && d.km > 0));
    const { km, breakdowns, running } = data;
    const fleetMkbf = breakdowns > 0 ? km / breakdowns : null;
    const info = await this.vehicles(data.rows.map((r) => r.vehicleId));
    const cars: MkbfImpactCar[] = data.rows.map((r) => {
      const rest = breakdowns - r.breakdowns;
      return {
        vehicleId: r.vehicleId,
        ...info(r.vehicleId),
        km: r.km,
        breakdowns: r.breakdowns,
        mkbf: r.km > 0 ? Math.round(r.km / r.breakdowns) : null,
        loss: fleetMkbf !== null && rest > 0 ? (km - r.km) / rest - fleetMkbf : null,
        defects: [...r.defects.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR'))
          .slice(0, 3)
          .map(([label, count]) => ({ label, count })),
      };
    });
    // Do que mais tirou do indicador para o que menos tirou; quem concentra todas as quebras vem primeiro.
    cars.sort(
      (a, b) =>
        (b.loss ?? Infinity) - (a.loss ?? Infinity) || b.breakdowns - a.breakdowns || a.code.localeCompare(b.code, 'pt-BR', { numeric: true }),
    );
    const groupOf = (n: number): MkbfImpactGroup => (n >= 3 ? 'R3' : n === 2 ? 'R2' : 'R1');
    const groups = (['R3', 'R2', 'R1'] as const).map((group) => {
      const list = cars.filter((c) => groupOf(c.breakdowns) === group);
      return { group, cars: list.length, breakdowns: list.reduce((sum, c) => sum + c.breakdowns, 0) };
    });
    // Só entra no destaque quem puxa o indicador para baixo.
    const top = cars.filter((c) => c.loss === null || c.loss > 0).slice(0, IMPACT_TOP);
    const topKm = top.reduce((sum, c) => sum + c.km, 0);
    const topBreakdowns = top.reduce((sum, c) => sum + c.breakdowns, 0);
    return {
      requested: { from: q.from, to: q.to },
      used,
      fellBack,
      km,
      breakdowns,
      // O mesmo arredondamento do cartão.
      mkbf: fleetMkbf === null ? null : Math.round(fleetMkbf),
      running,
      groups,
      top: {
        cars: top.length,
        km: topKm,
        breakdowns: topBreakdowns,
        simulated: breakdowns - topBreakdowns > 0 ? Math.round((km - topKm) / (breakdowns - topBreakdowns)) : null,
      },
      cars,
    };
  }

  /** Km e quebras por carro, com os filtros de MetricsService.mkbf: a soma é o número do cartão. */
  private async mkbfRows(w: Window, ids?: string[]): Promise<{ km: number; breakdowns: number; running: number; rows: MkbfRow[] }> {
    const from = startOfDay(w.from);
    const to = endOfDay(w.to);
    const own = ids ? { vehicleId: { in: ids } } : {};
    const [readings, events] = await Promise.all([
      this.prisma.odometerReading.groupBy({
        by: ['vehicleId'],
        where: {
          readAt: { gte: from, lte: to },
          status: { not: OdometerStatus.REJECTED },
          deltaKm: { gt: 0 },
          vehicle: { application: 'FROTA' },
          ...own,
        },
        _sum: { deltaKm: true },
      }),
      this.prisma.failureEvent.findMany({
        where: { ...BREAKDOWN_WHERE, reportedAt: { gte: from, lte: to }, ...own },
        select: { vehicleId: true, ccoDefect: true, catalogItem: { select: { description: true } } },
      }),
    ]);
    const kmOf = new Map(readings.map((r) => [r.vehicleId, r._sum.deltaKm ?? 0]));
    const rows = new Map<string, MkbfRow>();
    for (const e of events) {
      const row = rows.get(e.vehicleId) ?? { vehicleId: e.vehicleId, km: kmOf.get(e.vehicleId) ?? 0, breakdowns: 0, defects: new Map<string, number>() };
      row.breakdowns += 1;
      // O defeito como o cartão de maiores falhas lê: o do CCO, senão o do catálogo.
      const defect = (e.ccoDefect ?? e.catalogItem?.description ?? '').trim();
      if (defect) row.defects.set(defect, (row.defects.get(defect) ?? 0) + 1);
      rows.set(e.vehicleId, row);
    }
    let km = 0;
    for (const v of kmOf.values()) km += v;
    return { km, breakdowns: events.length, running: readings.length, rows: [...rows.values()] };
  }

  /**
   * A janela de onde o número sai, pela regra do cartão (WidgetsService.build): o período só
   * vale até o último dia com dado; sem dado nenhum, a janela recua inteira para terminar nele.
   */
  private async resolve<T>(
    kind: ImpactKind,
    q: ImpactQuery,
    load: (w: Window) => Promise<T>,
    hasValue: (data: T) => boolean,
  ): Promise<{ used: Window; fellBack: boolean; data: T }> {
    const days = Math.round((startOfDay(q.to).getTime() - startOfDay(q.from).getTime()) / DAY_MS) + 1;
    let used: Window = { from: q.from, to: q.to };
    let fellBack = false;
    const last = await this.widgets.lastDay(kind, addDaysIso(q.to, 1));
    if (last && last < q.from) {
      used = { from: addDaysIso(last, -(days - 1)), to: last };
      fellBack = true;
    } else if (last && last < q.to) {
      used = { from: q.from, to: last };
      fellBack = true;
    }
    let data = await load(used);
    if (!hasValue(data) && !fellBack) {
      const prior = await this.widgets.lastDay(kind, q.from);
      if (prior) {
        used = { from: addDaysIso(prior, -(days - 1)), to: prior };
        data = await load(used);
        fellBack = true;
      }
    }
    return { used, fellBack, data };
  }

  private async vehicles(ids: string[]): Promise<(id: string) => { code: string; ccoPrefix: string | null; plate: string | null; model: string | null }> {
    const rows = ids.length
      ? await this.prisma.vehicle.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, ccoPrefix: true, plate: true, model: true } })
      : [];
    const byId = new Map(rows.map((v) => [v.id, v]));
    return (id) => {
      const v = byId.get(id);
      return { code: v?.code ?? '?', ccoPrefix: v?.ccoPrefix ?? null, plate: v?.plate ?? null, model: v?.model ?? null };
    };
  }
}

function startOfDay(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}
function endOfDay(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, 23, 59, 59, 999);
}
function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function addDaysIso(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return isoDay(new Date(y, m - 1, d + n));
}
