import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Subscription } from 'rxjs';
import type { Prisma } from '@prisma/client';
import type { FoundDefects, FoundDefectsQuery } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { LiveService } from '../live/live.service';
import { brtDay, brtStart, dayNum, dayOf } from './preventive-burndown';
import { computeFoundDefects, lastClassifiedDay, type FoundDefectRow } from './found-defects';
import { previousRangeOf } from './previous-range';
import { byVehicle } from '../common/vehicle-scope';
import { FLEET_UNIVERSE, fleetGroupOf, resolveFleetGroup } from './fleet-group';

/** Trocar o recorte do cartão e voltar não vai ao banco de novo. */
const TTL_MS = 60_000;
/** As fichas chegam pela integração; o lote do carro muda no cadastro de carros. */
const RELATED_AREAS = new Set(['integracao', 'vehicles']);
/** A quebra da carta: recolhida anormal, socorro e troca de carro. */
const BREAKDOWN_KINDS = ['A', 'S', 'T'];
/** Preventiva e oficina não trazem defeito constatado: ficam fora até do "sem código". */
const NO_DEFECT_KINDS = ['PV', 'OF'];
/** Até quantos dias antes do começo pedido se procura o último dia com ficha classificada. */
const CLASSIFIED_LOOKBACK_DAYS = 60;

/** Defeitos constatados nas fichas por família de defeito semelhante (cartão do Dashboard). */
@Injectable()
export class FoundDefectsService implements OnModuleInit, OnModuleDestroy {
  private readonly memo = new Map<string, { at: number; value: Promise<FoundDefects> }>();
  private sub?: Subscription;

  constructor(
    private readonly prisma: PrismaService,
    private readonly live: LiveService,
  ) {}

  onModuleInit(): void {
    this.sub = this.live.stream.subscribe((c) => {
      if (RELATED_AREAS.has(c.area)) this.memo.clear();
    });
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
  }

  build(q: FoundDefectsQuery, now = new Date()): Promise<FoundDefects> {
    const today = brtDay(now);
    const key = `${q.from}|${q.to}|${q.lot ?? ''}|${q.scope}|${today}|${JSON.stringify(fleetGroupOf(q))}`;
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

  private async compute(q: FoundDefectsQuery, today: string): Promise<FoundDefects> {
    const reqTo = q.to > today ? today : q.to;
    const reqFrom = q.from > reqTo ? reqTo : q.from;
    // Filtro de grupo dos indicadores (lote, tecnologia, classe, fabricante + modelo): só as fichas
    // dos carros do grupo. Soma-se ao `lot` do próprio cartão, que segue valendo como antes.
    const group = await resolveFleetGroup(this.prisma, q);
    const scopeWhere: Prisma.MaintenanceRecordWhereInput = {
      kind: q.scope === 'breakdowns' ? { in: BREAKDOWN_KINDS } : { notIn: NO_DEFECT_KINDS },
      ...byVehicle(group?.ids),
      // Só a frota (guincho e carro de treinamento ficam fora, como no MKBF e na disponibilidade).
      // Lote pelo começo do prefixo do CCO, a mesma regra do cartão das preventivas.
      vehicle: { ...FLEET_UNIVERSE, ...(q.lot ? { ccoPrefix: { startsWith: q.lot } } : {}) },
    };
    const range = (from: string, to: string): Prisma.MaintenanceRecordWhereInput => ({
      ...scopeWhere,
      openedAt: { gte: brtStart(from), lt: brtStart(dayOf(dayNum(to) + 1)) },
    });

    // O período vale até o último dia com ficha classificada (menos de 20% sem código, regra de
    // lastClassifiedDay): as fichas dos últimos dias chegam sem código, e contá-las comparava dias
    // por codificar com dias já codificados. Se esse dia ficou antes do começo pedido, a janela
    // inteira recua para terminar nele, com o mesmo tamanho; se caiu no meio, a janela termina nele.
    let from = reqFrom;
    let to = reqTo;
    let fellBack = false;
    const span = dayNum(reqTo) - dayNum(reqFrom);
    const lookFrom = dayOf(dayNum(reqFrom) - CLASSIFIED_LOOKBACK_DAYS);
    const stamps = await this.prisma.maintenanceRecord.findMany({ where: range(lookFrom, reqTo), select: { openedAt: true, foundCode: true } });
    const days = new Map<string, { total: number; unclassified: number }>();
    for (const s of stamps) {
      const d = days.get(brtDay(s.openedAt)) ?? { total: 0, unclassified: 0 };
      d.total += 1;
      if (!s.foundCode || !s.foundCode.trim()) d.unclassified += 1;
      days.set(brtDay(s.openedAt), d);
    }
    let last = lastClassifiedDay(days, reqTo);
    if (!last && stamps.length === 0) {
      // Nada na janela nem nos dias antes dela: o último dia com ficha, como antes.
      const prior = await this.prisma.maintenanceRecord.findFirst({
        where: { ...scopeWhere, openedAt: { lt: brtStart(lookFrom) } },
        orderBy: { openedAt: 'desc' },
        select: { openedAt: true },
      });
      last = prior ? brtDay(prior.openedAt) : null;
    }
    if (last && last < reqFrom) {
      to = last;
      from = dayOf(dayNum(to) - span);
      fellBack = true;
    } else if (last && last < reqTo) {
      to = last;
      fellBack = true;
    }
    // A mesma régua de comparação dos demais cartões (previousRangeOf).
    const { from: prevFrom, to: prevTo } = previousRangeOf({ from: reqFrom, to: reqTo }, { from, to });

    // O banco soma por carro e código: carros distintos e trocas saem dessas linhas.
    const load = async (a: string, b: string): Promise<FoundDefectRow[]> => {
      const rows = await this.prisma.maintenanceRecord.groupBy({
        by: ['vehicleId', 'foundCode', 'foundText'],
        where: range(a, b),
        _count: { _all: true },
      });
      return rows.map((r) => ({ vehicleId: r.vehicleId, foundCode: r.foundCode, foundText: r.foundText, count: r._count._all }));
    };
    const [current, previous] = await Promise.all([load(from, to), load(prevFrom, prevTo)]);
    const ids = [...new Set(current.map((r) => r.vehicleId))];
    const cars = ids.length ? await this.prisma.vehicle.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, ccoPrefix: true } }) : [];

    const out = computeFoundDefects({
      current,
      previous,
      vehicles: new Map(cars.map((v) => [v.id, { code: v.code, ccoPrefix: v.ccoPrefix }])),
      scope: q.scope,
      lot: q.lot ?? null,
      previousRange: { from: prevFrom, to: prevTo },
      requested: { from: reqFrom, to: reqTo },
      used: { from, to },
      fellBack,
    });
    return group ? { ...out, fleetScope: group.scope } : out;
  }
}
