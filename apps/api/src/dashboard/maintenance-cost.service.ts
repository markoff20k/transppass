import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Subscription } from 'rxjs';
import { Prisma } from '@prisma/client';
import type { MaintenanceCost, MaintenanceCostQuery, MaintenanceCostSideKey } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { LiveService } from '../live/live.service';
import { MetricsService } from '../metrics/metrics.service';
import { brtDay, brtStart, dayNum, dayOf } from './preventive-burndown';
import { costSideSql } from './maintenance-cost-sql';
import { computeMaintenanceCost, costPeriod, type CostClassRow, type CostDayRow } from './maintenance-cost';
import { previousRangeOf } from './previous-range';
import { fleetGroupOf, resolveFleetGroup } from './fleet-group';
import { forgetThrough, lastKmDay } from './km-through';
import type { VehicleScope } from '../common/vehicle-scope';

/** Trocar o recorte do cartão e voltar não vai ao banco de novo. */
const TTL_MS = 60_000;
/** As peças chegam pela integração com as fichas; o lote do carro muda no cadastro de carros. */
const RELATED_AREAS = new Set(['integracao', 'vehicles']);

/**
 * Custo de manutenção (peças) por período, preventiva × On-Condition × corretiva (cartão do Dashboard).
 *
 * As peças são as linhas de `maintenance_record_materials` ligadas a uma ficha; o carro é o da
 * ficha, e só a frota entra (guincho e carro de treinamento ficam fora, como no MKBF). O dia é o
 * da aplicação da peça no fuso de São Paulo. O km rodado é o mesmo do MKBF (MetricsService.mkbf),
 * no mesmo recorte e período.
 */
@Injectable()
export class MaintenanceCostService implements OnModuleInit, OnModuleDestroy {
  private readonly memo = new Map<string, { at: number; value: Promise<MaintenanceCost> }>();
  /** O último dia com peça da frota: a mesma resposta para o carro, o grupo e a frota do mesmo pedido. */
  private lastDayMemo: { today: string; at: number; value: Promise<string | null> } | null = null;
  private sub?: Subscription;

  constructor(
    private readonly prisma: PrismaService,
    private readonly live: LiveService,
    private readonly metrics: MetricsService,
  ) {}

  onModuleInit(): void {
    this.sub = this.live.stream.subscribe((c) => {
      if (RELATED_AREAS.has(c.area)) {
        this.memo.clear();
        this.lastDayMemo = null;
        // O corte por km e por fichas também: a conta refeita agora não pode sair com o corte de antes.
        forgetThrough(this.prisma);
      }
    });
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
  }

  build(q: MaintenanceCostQuery, now = new Date()): Promise<MaintenanceCost> {
    const today = brtDay(now);
    const key = `${q.from}|${q.to}|${q.vehicleId ?? ''}|${today}|${q.vehicleId ? '' : JSON.stringify(fleetGroupOf(q))}`;
    const at = Date.now();
    for (const [k, e] of this.memo) if (at - e.at >= TTL_MS) this.memo.delete(k);
    const hit = this.memo.get(key);
    if (hit) return hit.value;
    const value = this.compute(q, today);
    this.memo.set(key, { at, value });
    value.catch(() => {
      if (this.memo.get(key)?.value === value) this.memo.delete(key);
    });
    return value;
  }

  private async compute(q: MaintenanceCostQuery, today: string): Promise<MaintenanceCost> {
    const reqTo = q.to > today ? today : q.to;
    const reqFrom = q.from > reqTo ? reqTo : q.from;
    const requested = { from: reqFrom, to: reqTo };
    // Um carro vale sobre o grupo (a mesma regra dos indicadores); sem nenhum, a frota inteira.
    const group = q.vehicleId ? null : await resolveFleetGroup(this.prisma, q);
    const scope: VehicleScope | undefined = q.vehicleId ?? group?.ids;
    const car = q.vehicleId ? await this.prisma.vehicle.findUnique({ where: { id: q.vehicleId }, select: { id: true, code: true, ccoPrefix: true } }) : undefined;

    const dataThrough = await this.lastDay(today);
    const { used } = costPeriod(requested, dataThrough);
    const prev = previousRangeOf(requested, used);
    // O custo por km para no último dia com km da frota inteira (a remessa de km chega depois da de peças).
    const kmDay = await lastKmDay(this.prisma, dayOf(dayNum(used.to) + 1));
    const kmTo = kmDay !== null && kmDay < used.to ? kmDay : used.to;
    const [current, previous, correctiveClasses, km] = await Promise.all([
      this.byDay(used.from, used.to, scope),
      this.byDay(prev.from, prev.to, scope),
      this.byClass(used.from, used.to, scope),
      kmDay !== null && kmTo >= used.from
        ? this.metrics.mkbf(brtStart(used.from), new Date(brtStart(dayOf(dayNum(kmTo) + 1)).getTime() - 1), scope).then((r) => Number(r.kmTraveled) || 0)
        : Promise.resolve(0),
    ]);
    return computeMaintenanceCost({
      requested,
      dataThrough,
      current,
      previous,
      correctiveClasses,
      km,
      kmThrough: kmDay === null ? null : kmTo,
      ...(q.vehicleId ? { vehicle: car ?? null } : {}),
      ...(group ? { fleetScope: group.scope } : {}),
    });
  }

  /** O filtro de carro (ou grupo) sobre a ficha; a frota inteira não filtra. */
  private scopeSql(scope: VehicleScope | undefined): Prisma.Sql {
    if (scope === undefined) return Prisma.empty;
    if (typeof scope === 'string') return Prisma.sql`AND r."vehicleId" = ${scope}::uuid`;
    if (scope.length === 0) return Prisma.sql`AND FALSE`;
    return Prisma.sql`AND r."vehicleId" IN (${Prisma.join(scope.map((id) => Prisma.sql`${id}::uuid`))})`;
  }

  /**
   * Dias civis de São Paulo, inclusivos: `appliedAt` guarda o instante em UTC, e o dia de São Paulo
   * começa às 03:00 UTC (sem horário de verão desde 2019, a mesma conta de `brtDay`).
   */
  private rangeSql(from: string, to: string): Prisma.Sql {
    return Prisma.sql`m."appliedAt" >= (${from}::date + interval '3 hours') AND m."appliedAt" < (${to}::date + interval '1 day 3 hours')`;
  }

  /** Último dia com peça aplicada (em ficha) na frota inteira, até hoje: a remessa, nunca a do recorte. */
  private lastDay(today: string): Promise<string | null> {
    const hit = this.lastDayMemo;
    if (hit && hit.today === today && Date.now() - hit.at < TTL_MS) return hit.value;
    const entry = { today, at: Date.now(), value: this.readLastDay(today) };
    this.lastDayMemo = entry;
    entry.value.catch(() => {
      if (this.lastDayMemo === entry) this.lastDayMemo = null;
    });
    return entry.value;
  }

  private async readLastDay(today: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<{ d: string | null }[]>`
      SELECT to_char(max(m."appliedAt") - interval '3 hours', 'YYYY-MM-DD') AS d
      FROM maintenance_record_materials m
      JOIN maintenance_records r ON r.id = m."recordId"
      JOIN vehicles v ON v.id = r."vehicleId"
      WHERE v.application = 'FROTA' AND m."appliedAt" < (${today}::date + interval '1 day 3 hours')`;
    return rows[0]?.d ?? null;
  }

  private async byDay(from: string, to: string, scope: VehicleScope | undefined): Promise<CostDayRow[]> {
    const rows = await this.prisma.$queryRaw<{ day: string; side: MaintenanceCostSideKey; cost: number }[]>`
      SELECT to_char(m."appliedAt" - interval '3 hours', 'YYYY-MM-DD') AS day, ${costSideSql} AS side, coalesce(sum(m."totalCost"), 0)::float AS cost
      FROM maintenance_record_materials m
      JOIN maintenance_records r ON r.id = m."recordId"
      JOIN vehicles v ON v.id = r."vehicleId"
      WHERE v.application = 'FROTA' AND ${this.rangeSql(from, to)} ${this.scopeSql(scope)}
      GROUP BY 1, 2`;
    return rows.map((r) => ({ day: r.day, side: r.side, cost: Number(r.cost) }));
  }

  private async byClass(from: string, to: string, scope: VehicleScope | undefined): Promise<CostClassRow[]> {
    const rows = await this.prisma.$queryRaw<{ className: string | null; cost: number }[]>`
      SELECT m."className" AS "className", coalesce(sum(m."totalCost"), 0)::float AS cost
      FROM maintenance_record_materials m
      JOIN maintenance_records r ON r.id = m."recordId"
      JOIN vehicles v ON v.id = r."vehicleId"
      WHERE v.application = 'FROTA' AND (${costSideSql}) = 'corrective' AND ${this.rangeSql(from, to)} ${this.scopeSql(scope)}
      GROUP BY 1`;
    return rows.map((r) => ({ className: r.className, cost: Number(r.cost) }));
  }
}
