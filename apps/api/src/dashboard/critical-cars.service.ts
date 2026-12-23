import { Injectable, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Subscription } from 'rxjs';
import type { CriticalCars, CriticalCarsQuery, FleetGroupFilter, VehicleScan } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { LiveService } from '../live/live.service';
import { MetricsService } from '../metrics/metrics.service';
import { AvailabilityService } from '../metrics/availability.service';
import { VehiclesService } from '../vehicles/vehicles.service';
import { MaintenanceCostService } from './maintenance-cost.service';
import { computeCriticalCars, computeVehicleScan, localDay, type CriticalDeps } from './critical-cars';
import { fleetGroupOf } from './fleet-group';
import { forgetThrough } from './km-through';

/** Trocar a visão do cartão e voltar (ou a IA pedir o mesmo período) não vai ao banco de novo. */
const TTL_MS = 60_000;
/** Fichas, peças e km chegam pela integração; OS, pedidos e situação mudam no dia a dia. */
const RELATED_AREAS = new Set(['integracao', 'vehicles', 'work-orders', 'materials', 'events', 'queue']);
/** As áreas que mudam até que dia há km e fichas (o corte do MKBF e do custo). */
const THROUGH_AREAS = new Set(['integracao', 'vehicles']);

/**
 * Carros críticos (cartão do Dashboard) e Raio-x do carro (ficha do carro): a conta de
 * `critical-cars.ts`, com memória de 60 s. As ferramentas carros_criticos e raio_x_carro da
 * ia.Transppass passam por aqui também: tela e IA dão o mesmo número.
 */
@Injectable()
export class CriticalCarsService implements OnModuleInit, OnModuleDestroy {
  private readonly memo = new Map<string, { at: number; value: Promise<unknown> }>();
  private sub?: Subscription;
  private readonly deps: CriticalDeps;

  constructor(
    prisma: PrismaService,
    private readonly live: LiveService,
    metrics: MetricsService,
    vehicles: VehiclesService,
    maintenanceCost: MaintenanceCostService,
    availability: AvailabilityService,
  ) {
    this.deps = { prisma, metrics, vehicles, maintenanceCost, availability };
  }

  onModuleInit(): void {
    this.sub = this.live.stream.subscribe((c) => {
      if (!RELATED_AREAS.has(c.area)) return;
      this.memo.clear();
      // Dado novo de km ou de fichas: o corte guardado também vai embora, senão o raio-x refeito agora
      // sairia com o corte de antes e ficaria guardado assim.
      if (THROUGH_AREAS.has(c.area)) forgetThrough(this.deps.prisma);
    });
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
  }

  /** O ranking e o resumo do cartão (e da ferramenta carros_criticos). */
  criticalCars(q: { from?: string; to?: string; limit?: number } & FleetGroupFilter): Promise<CriticalCars> {
    const group = fleetGroupOf(q);
    const limit = q.limit ?? 10;
    const key = `cc|${q.from ?? ''}|${q.to ?? ''}|${limit}|${localDay(new Date())}|${JSON.stringify(group)}`;
    return this.remember(key, () => computeCriticalCars(this.deps, { from: q.from, to: q.to, limit, group }));
  }

  /** A rota do cartão: a consulta validada. */
  build(q: CriticalCarsQuery): Promise<CriticalCars> {
    return this.criticalCars(q);
  }

  /** O raio-x de um carro; nulo quando o carro não existe. */
  scan(vehicleId: string, from?: string, to?: string): Promise<VehicleScan | null> {
    const key = `vs|${vehicleId}|${from ?? ''}|${to ?? ''}|${localDay(new Date())}`;
    return this.remember(key, () => computeVehicleScan(this.deps, vehicleId, from, to));
  }

  /** A rota da ficha: 404 quando o carro não existe. */
  async scanOrFail(vehicleId: string, from?: string, to?: string): Promise<VehicleScan> {
    const out = await this.scan(vehicleId, from, to);
    if (!out) throw new NotFoundException('Carro não encontrado');
    return out;
  }

  private remember<T>(key: string, compute: () => Promise<T>): Promise<T> {
    const at = Date.now();
    for (const [k, e] of this.memo) if (at - e.at >= TTL_MS) this.memo.delete(k);
    const hit = this.memo.get(key);
    if (hit) return hit.value as Promise<T>;
    const value = compute();
    this.memo.set(key, { at, value });
    value.catch(() => {
      if (this.memo.get(key)?.value === value) this.memo.delete(key);
    });
    return value;
  }
}
