import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Subscription } from 'rxjs';
import type { Prisma } from '@prisma/client';
import type { FoundDefects, FoundDefectsQuery } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { LiveService } from '../live/live.service';
import { brtDay, brtStart, dayNum, dayOf } from './preventive-burndown';
import { computeFoundDefects, type FoundDefectRow } from './found-defects';

/** Trocar o recorte do cartão e voltar não vai ao banco de novo. */
const TTL_MS = 60_000;
/** As fichas chegam pela integração; o lote do carro muda no cadastro de carros. */
const RELATED_AREAS = new Set(['integracao', 'vehicles']);
/** A quebra da carta: recolhida anormal, socorro e troca de carro. */
const BREAKDOWN_KINDS = ['A', 'S', 'T'];
/** Preventiva e oficina não trazem defeito constatado: ficam fora até do "sem código". */
const NO_DEFECT_KINDS = ['PV', 'OF'];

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
    const key = `${q.from}|${q.to}|${q.lot ?? ''}|${q.scope}|${today}`;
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
    const scopeWhere: Prisma.MaintenanceRecordWhereInput = {
      kind: q.scope === 'breakdowns' ? { in: BREAKDOWN_KINDS } : { notIn: NO_DEFECT_KINDS },
      // Lote pelo começo do prefixo do CCO, a mesma regra do cartão das preventivas.
      ...(q.lot ? { vehicle: { ccoPrefix: { startsWith: q.lot } } } : {}),
    };
    const range = (from: string, to: string): Prisma.MaintenanceRecordWhereInput => ({
      ...scopeWhere,
      openedAt: { gte: brtStart(from), lt: brtStart(dayOf(dayNum(to) + 1)) },
    });

    // Janela sem ficha recua até o último dia com ficha, do mesmo tamanho (regra do Top 10 falhas).
    let from = reqFrom;
    let to = reqTo;
    let fellBack = false;
    const span = dayNum(reqTo) - dayNum(reqFrom);
    const any = await this.prisma.maintenanceRecord.count({ where: range(reqFrom, reqTo) });
    if (any === 0) {
      const last = await this.prisma.maintenanceRecord.findFirst({
        where: { ...scopeWhere, openedAt: { lt: brtStart(reqFrom) } },
        orderBy: { openedAt: 'desc' },
        select: { openedAt: true },
      });
      if (last) {
        to = brtDay(last.openedAt);
        from = dayOf(dayNum(to) - span);
        fellBack = true;
      }
    }
    const prevTo = dayOf(dayNum(from) - 1);
    const prevFrom = dayOf(dayNum(prevTo) - span);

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

    return computeFoundDefects({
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
  }
}
