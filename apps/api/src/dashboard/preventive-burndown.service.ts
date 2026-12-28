import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Subscription } from 'rxjs';
import { EventStatus, OdometerStatus, ScheduleStatus, VehicleStatus, WorkOrderStatus, WorkOrderType } from '@prisma/client';
import {
  PREVENTIVE_ADHERENCE_DEFAULT_GOAL,
  PREVENTIVE_HISTORY_MONTHS,
  PREVENTIVE_RANGE_POINT_KM,
  type PreventiveBurndown,
  type PreventiveBurndownQuery,
  type PreventiveRange,
  type PreventiveRangeItem,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { HOLDING_FIRST } from '../common/manual-work-order';
import { scheduleSortKey } from '../common/schedule-day-range';
import { LiveService } from '../live/live.service';
import { packagesFor } from '../scheduling/plan-packages';
import { fleetGroupOf, resolveFleetGroup } from './fleet-group';
import {
  HISTORY_DAYS,
  MATCH_MARGIN_DAYS,
  brtDay,
  brtStart,
  computePreventiveBurndown,
  dayNum,
  dayOf,
  isWindowFicha,
  monthBounds,
  monthsBetween,
  nearToleranceWindows,
  preventiveRangeWindows,
  rangeStart,
  shiftMonth,
  type BurndownMemo,
  type BurndownService,
  type BurndownVehicle,
  type NearToleranceWindow,
} from './preventive-burndown';

/** Meta de aderência das preventivas (AppSetting), em %. */
const GOAL_KEY = 'dashboard.preventiveBurndown.goal';
/** A carga do km é a parte cara: trocar o recorte do cartão não vai ao banco de novo. */
const LOAD_TTL_MS = 60_000;
/** A carga de um carro só: segundos, o bastante para as leituras de uma mesma consulta dividirem uma. */
const CAR_LOAD_TTL_MS = 15_000;
/** O sininho reconcilia toda hora; o km do carro muda uma vez por dia. */
const NEAR_TTL_MS = 10 * 60_000;
/**
 * Gravações que não mexem em km, serviço, parada, carro nem pacote (material
 * fica de fora da lista: a peça muda a situação do carro): as memórias
 * acima seguem valendo. Qualquer outra área as derruba na hora, para o cartão e
 * o sininho não mostrarem o que já foi resolvido.
 */
const UNRELATED_AREAS = new Set([
  'pendencias',
  'notifications',
  'live',
  'dashboard',
  'suppliers',
  'technicians',
  'quality',
  'audits',
  'catalog',
  'components',
  'consumption',
  'users',
]);
const OPEN_SCHEDULE = [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED, ScheduleStatus.IN_EXECUTION];
/** Começo do item da ficha PV que fecha janela (o filtro da carga; `isWindowFicha` confere depois). */
const WINDOW_ITEM_PREFIXES = ['INSPECAO', 'REVISAO PREVENTIVA'];
/** Carro rodando: fora destes estados, ele está parado em algum ponto do fluxo. */
const RUNNING: VehicleStatus[] = [VehicleStatus.AVAILABLE, VehicleStatus.IN_LINE];
/** OS que ainda recebe serviço (até o encerramento técnico): a preventiva pode entrar junto. */
const RECEIVES_SERVICES: WorkOrderStatus[] = [WorkOrderStatus.OPEN, WorkOrderStatus.IN_PROGRESS, WorkOrderStatus.WAITING_PART];

type OpenSchedule = NonNullable<BurndownVehicle['schedule']>;
interface Loaded {
  vehicles: BurndownVehicle[];
  services: BurndownService[];
  /** Meses da evolução já contados sobre esta carga. */
  memo: BurndownMemo;
}

/**
 * O tamanho de uma preventiva pelas tarefas dela: quantas são e a soma das previsões de execução,
 * 60 min por tarefa sem estimativa. A mesma conta vale para "13 tarefas · ~5h30" em Preventivas para
 * encaixar e para a duração da parada nas ações recomendadas.
 */
export function scopeSum(list: { minutes: number | null }[]): { tasks: number; minutes: number } {
  return { tasks: list.length, minutes: list.reduce((t, x) => t + (x.minutes ?? 60), 0) };
}

/** Preventivas planejadas x executadas no mês (card de burndown do Dashboard). */
@Injectable()
export class PreventiveBurndownService implements OnModuleInit, OnModuleDestroy {
  private readonly loads = new Map<string, { at: number; value: Promise<Loaded> }>();
  private readonly carLoads = new Map<string, { at: number; value: Promise<Loaded> }>();
  private near: { key: string; at: number; value: Promise<NearToleranceWindow[]> } | null = null;
  private sub?: Subscription;

  constructor(
    private readonly prisma: PrismaService,
    private readonly live: LiveService,
  ) {}

  onModuleInit(): void {
    this.sub = this.live.stream.subscribe((c) => {
      if (!UNRELATED_AREAS.has(c.area)) this.forget();
    });
  }

  onModuleDestroy(): void {
    this.sub?.unsubscribe();
  }

  /** Esquece as cargas e a conta do sininho: o próximo pedido lê o banco de novo. */
  forget(): void {
    this.loads.clear();
    this.carLoads.clear();
    this.near = null;
  }

  async build(query: PreventiveBurndownQuery, now = new Date()): Promise<PreventiveBurndown> {
    const today = brtDay(now);
    const month = query.month ?? today.slice(0, 7);
    const first = rangeStart(month, query.fromMonth);
    // A carga cobre a evolução (6 meses) ou o período pedido, o que for mais longo.
    const back = Math.max(PREVENTIVE_HISTORY_MONTHS - 1, monthsBetween(first, month));
    // O recorte da frota vira a lista de carros uma vez por pedido; a carga do km segue a mesma para todos.
    const [loaded, schedules, goal, group] = await Promise.all([this.loadCached(month, now, back), this.openSchedules(), this.goal(), resolveFleetGroup(this.prisma, query)]);
    return computePreventiveBurndown({
      month,
      fromMonth: first,
      today,
      vehicles: withSchedules(loaded.vehicles, schedules),
      services: loaded.services,
      lot: query.lot ?? null,
      package: query.package ?? null,
      group: fleetGroupOf(query),
      vehicleIds: group ? new Set(group.ids) : null,
      goal,
      memo: loaded.memo,
    });
  }

  /** Carros perto de vencer (ou já além de) a tolerância de uma preventiva — regra do sininho. */
  nearTolerance(now = new Date()): Promise<NearToleranceWindow[]> {
    const today = brtDay(now);
    if (this.near && this.near.key === today && Date.now() - this.near.at < NEAR_TTL_MS) return this.near.value;
    const value = Promise.all([this.loadCached(today.slice(0, 7), now, 0), this.openSchedules()]).then(([loaded, schedules]) =>
      nearToleranceWindows({ today, vehicles: withSchedules(loaded.vehicles, schedules), services: loaded.services }),
    );
    const entry = { key: today, at: Date.now(), value };
    this.near = entry;
    value.catch(() => {
      if (this.near === entry) this.near = null;
    });
    return value;
  }

  /**
   * Carros na faixa da preventiva, com o que está aberto para cada um agora
   * (lista do CCO na tela de Eventos). `seize` marca quem está parado ou com
   * falha em aberto: a hora de fazer a preventiva junto.
   */
  /**
   * A preventiva encaixada e ainda não concluída segue na lista com o andamento: os passos dela
   * são os serviços da ficha que vieram do escopo da parada (mesma descrição).
   */
  private async progress(
    items: PreventiveRangeItem[],
    orders: { id: string; code: string; scheduledMaintenanceId: string | null; status: WorkOrderStatus }[],
  ): Promise<void> {
    const running = items.filter((it) => it.schedule?.status === ScheduleStatus.IN_EXECUTION);
    if (!running.length) return;
    const orderOf = new Map(orders.filter((o) => o.scheduledMaintenanceId).map((o) => [o.scheduledMaintenanceId!, o]));
    const scheduleIds = running.map((it) => it.schedule!.id);
    const orderIds = scheduleIds.map((id) => orderOf.get(id)?.id).filter((id): id is string => !!id);
    if (!orderIds.length) return;
    const [scope, tasks] = await Promise.all([
      this.prisma.scheduleScopeItem.findMany({
        where: { scheduledMaintenanceId: { in: scheduleIds } },
        select: { scheduledMaintenanceId: true, maintenanceTask: { select: { description: true } }, backlogItem: { select: { description: true } } },
      }),
      this.prisma.workOrderTask.findMany({
        where: { workOrderId: { in: orderIds } },
        select: { workOrderId: true, code: true, description: true, status: true },
        orderBy: { code: 'asc' },
      }),
    ]);
    for (const it of running) {
      const order = orderOf.get(it.schedule!.id);
      if (!order) continue;
      const steps = new Set(
        scope.filter((s) => s.scheduledMaintenanceId === it.schedule!.id).map((s) => s.maintenanceTask?.description ?? s.backlogItem?.description ?? 'Item do escopo'),
      );
      const own = tasks.filter((t) => t.workOrderId === order.id && steps.has(t.description));
      if (!own.length) continue;
      const isDone = (s: string) => s === 'DONE' || s === 'APPROVED' || s === 'IN_INSPECTION';
      it.progress = {
        workOrderId: order.id,
        workOrderCode: order.code,
        total: own.length,
        done: own.filter((t) => isDone(t.status)).length,
        running: own.filter((t) => t.status === 'IN_PROGRESS').length,
        // Tudo o que falta concluir, para fechar com "X de N concluídas"; o que já começou vem marcado e primeiro.
        // Passo tirado da ficha na liberação (não iniciado) também conta como faltando.
        pending: own
          .filter((t) => !isDone(t.status))
          .sort((a, b) => Number(b.status === 'IN_PROGRESS') - Number(a.status === 'IN_PROGRESS'))
          .map((t) => ({ code: t.code, description: t.description, ...(t.status === 'IN_PROGRESS' ? { running: true } : {}) })),
      };
    }
  }

  /**
   * Com `vehicleId`, a lista sai só com a linha daquele carro (a mesma linha da lista inteira: cada
   * janela depende só das leituras, dos serviços e das OS do próprio carro), lendo só os dados
   * dele: quem quer UM carro (preventiva_carro, raio-x) não espera a carga da frota. Os contadores
   * dessa resposta são só do carro, não os da tela.
   */
  async range(now = new Date(), vehicleId?: string): Promise<PreventiveRange> {
    const today = brtDay(now);
    const [loaded, schedules] = await Promise.all([vehicleId ? this.load(today.slice(0, 7), now, 0, vehicleId) : this.loadCached(today.slice(0, 7), now, 0), this.openSchedules()]);
    const windows = preventiveRangeWindows({ today, vehicles: withSchedules(loaded.vehicles, schedules), services: loaded.services });
    const ids = windows.map((w) => w.vehicleId);
    const [orders, events, cars] = await Promise.all([
      this.prisma.workOrder.findMany({
        where: { vehicleId: { in: ids }, status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } },
        select: {
          id: true,
          code: true,
          vehicleId: true,
          type: true,
          status: true,
          signalledAt: true,
          scheduledMaintenanceId: true,
          originWorkOrderId: true,
          // Preventiva encaixada ainda aberta: a OS de origem já recebeu a preventiva.
          linked: {
            where: { type: WorkOrderType.PREVENTIVE, status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } },
            select: { id: true },
          },
        },
        // A que segura o carro vem primeiro (evento ou preventiva do plano, a mais recente), como no resto do sistema.
        orderBy: HOLDING_FIRST,
      }),
      this.prisma.failureEvent.findMany({
        where: { vehicleId: { in: ids }, status: { notIn: [EventStatus.CLOSED, EventStatus.CANCELLED] } },
        select: { id: true, code: true, vehicleId: true, status: true },
        orderBy: { reportedAt: 'desc' },
      }),
      this.prisma.vehicle.findMany({ where: { id: { in: ids } }, select: { id: true, vehicleClass: true, technology: true, model: true } }),
    ]);
    const carBy = new Map(cars.map((c) => [c.id, c]));
    const ordersBy = new Map<string, typeof orders>();
    for (const o of orders) ordersBy.set(o.vehicleId, [...(ordersBy.get(o.vehicleId) ?? []), o]);
    const eventBy = new Map<string, (typeof events)[number]>();
    for (const e of events) if (!eventBy.has(e.vehicleId)) eventBy.set(e.vehicleId, e);

    const items: PreventiveRangeItem[] = windows.map((w) => {
      const all = ordersBy.get(w.vehicleId) ?? [];
      // OS ligada (limpeza/preventiva encaixada) não segura o carro: fica fora da escolha da OS.
      const own = all.filter((o) => !o.originWorkOrderId);
      const corrective = own.find((o) => o.type === WorkOrderType.CORRECTIVE);
      const order = corrective ?? own[0] ?? null;
      const event = eventBy.get(w.vehicleId) ?? null;
      // A preventiva já em atendimento não é oportunidade: ela mesma fecha a janela.
      const running =
        w.schedule?.status === ScheduleStatus.IN_EXECUTION ||
        all.some(
          (o) =>
            ((o.type === WorkOrderType.PREVENTIVE && !o.originWorkOrderId) || o.scheduledMaintenanceId) &&
            o.status !== WorkOrderStatus.AWAITING_ENTRY,
        );
      const stopped = w.vehicleStatus !== null && !RUNNING.includes(w.vehicleStatus as VehicleStatus);
      const seize = !running && (stopped || !!corrective || !!event);
      // A OS de evento que segura o carro e ainda recebe serviço: é nela que a preventiva entra junto.
      const holding = own.find(
        (o) => o.signalledAt === null && RECEIVES_SERVICES.includes(o.status) && o.type !== WorkOrderType.PREVENTIVE &&
          !o.scheduledMaintenanceId &&
          !o.linked.length,
      );
      const car = carBy.get(w.vehicleId);
      return {
        ...w,
        vehicleClass: car?.vehicleClass ?? null,
        technology: car?.technology ?? 'DIESEL',
        vehicleModel: car?.model ?? null,
        workOrder: order ? { id: order.id, code: order.code, type: order.type, status: order.status } : null,
        event: event ? { id: event.id, code: event.code, status: event.status } : null,
        seize,
        seizeInto: seize && holding ? { id: holding.id, code: holding.code } : null,
        scope: { tasks: 0, minutes: 0 },
        progress: null,
      };
    });
    await this.scopes(items);
    await this.progress(items, orders);
    // Quem dá para aproveitar agora vem primeiro; dentro de cada grupo, o mais perto (ou mais além) do limite.
    items.sort((a, b) => Number(b.seize) - Number(a.seize));

    const counts = { total: items.length, seize: 0, stale: 0, opportunity: 0, due: 0, limit: 0, overdue: 0 };
    for (const it of items) {
      counts[it.band] += 1;
      if (it.seize) counts.seize += 1;
      if (it.kmStale) counts.stale += 1;
    }
    return { asOf: today, pointKm: PREVENTIVE_RANGE_POINT_KM, counts, items };
  }

  /**
   * O tamanho de cada preventiva: passos e previsão de execução (60 min por
   * passo sem estimativa, como no "Encaixar preventiva"). Com parada já programada do
   * mesmo pacote, vale o escopo dela; se ela for de outro pacote, o "Executar
   * junto" seria recusado, então a linha deixa de oferecê-lo.
   */
  private async scopes(items: PreventiveRangeItem[]): Promise<void> {
    if (!items.length) return;
    const scheduleIds = items.flatMap((it) => (it.schedule ? [it.schedule.id] : []));
    const [scheduled, scopes, tasks] = await Promise.all([
      this.prisma.scheduledMaintenance.findMany({ where: { id: { in: scheduleIds } }, select: { id: true, packageId: true } }),
      this.prisma.scheduleScopeItem.findMany({
        where: { scheduledMaintenanceId: { in: scheduleIds } },
        select: { scheduledMaintenanceId: true, maintenanceTask: { select: { estimatedMinutes: true } } },
      }),
      this.prisma.maintenanceTask.findMany({
        where: { packageId: { in: [...new Set(items.map((it) => it.packageId))] } },
        select: { packageId: true, estimatedMinutes: true },
      }),
    ]);
    const packageOf = new Map(scheduled.map((s) => [s.id, s.packageId]));
    const sum = scopeSum;
    for (const it of items) {
      const own = it.schedule && packageOf.get(it.schedule.id) === it.packageId;
      if (it.schedule && !own) it.seizeInto = null;
      it.scope = own
        ? sum(scopes.filter((s) => s.scheduledMaintenanceId === it.schedule!.id).map((s) => ({ minutes: s.maintenanceTask?.estimatedMinutes ?? null })))
        : sum(tasks.filter((t) => t.packageId === it.packageId).map((t) => ({ minutes: t.estimatedMinutes })));
    }
  }

  async goal(): Promise<number> {
    const row = await this.prisma.appSetting.findUnique({ where: { key: GOAL_KEY } }).catch(() => null);
    const n = row ? Number(row.value) : Number.NaN;
    return Number.isInteger(n) && n >= 1 && n <= 100 ? n : PREVENTIVE_ADHERENCE_DEFAULT_GOAL;
  }

  async setGoal(goal: number, userId: string): Promise<{ goal: number }> {
    const value = String(goal);
    await this.prisma.appSetting.upsert({ where: { key: GOAL_KEY }, update: { value, updatedBy: userId }, create: { key: GOAL_KEY, value, updatedBy: userId } });
    return { goal };
  }

  /**
   * `load` com memória curta: pedidos iguais em sequência (e ao mesmo tempo) dividem uma carga só.
   * Pública para a situação da preventiva por carro (scheduling/preventive-situation.service) ler
   * a mesma carga do cartão, sem outra consulta.
   */
  loadCached(month: string, now: Date, monthsBack: number): Promise<Loaded> {
    const key = `${month}|${monthsBack}|${brtDay(now)}`;
    const at = Date.now();
    for (const [k, e] of this.loads) if (at - e.at >= LOAD_TTL_MS) this.loads.delete(k);
    const hit = this.loads.get(key);
    if (hit) return hit.value;
    const value = this.load(month, now, monthsBack);
    this.loads.set(key, { at, value });
    value.catch(() => {
      if (this.loads.get(key)?.value === value) this.loads.delete(key);
    });
    return value;
  }

  /** A carga já em memória (a mesma chave de `loadCached`), sem disparar outra; nula se não há. */
  peekCached(month: string, now: Date, monthsBack: number): Promise<Loaded> | null {
    const hit = this.loads.get(`${month}|${monthsBack}|${brtDay(now)}`);
    return hit && Date.now() - hit.at < LOAD_TTL_MS ? hit.value : null;
  }

  /** Parada preventiva em aberto de cada carro: a em execução, senão a de data mais próxima. */
  private async openSchedules(): Promise<Map<string, OpenSchedule>> {
    const rows = await this.prisma.scheduledMaintenance.findMany({
      where: { status: { in: OPEN_SCHEDULE } },
      select: { id: true, vehicleId: true, status: true, plannedDate: true, projectedDate: true },
    });
    // Ordem pelo dia e pela hora de São Paulo: o instante cru põe o "só data" de 30/12 antes da parada às 22h de 29/12.
    const when = (r: (typeof rows)[number]) => (r.status === ScheduleStatus.IN_EXECUTION ? '' : scheduleSortKey(r.plannedDate ?? r.projectedDate));
    const out = new Map<string, OpenSchedule>();
    for (const r of [...rows].sort((a, b) => when(a).localeCompare(when(b)))) {
      if (!out.has(r.vehicleId)) out.set(r.vehicleId, { id: r.id, status: r.status });
    }
    return out;
  }

  /**
   * Carrega os dados no formato da conta pura (também usado na conferência com
   * a base real): do histórico (e da folga do casamento) do mês mais antigo
   * pedido até hoje. `monthsBack` são os meses anteriores que a evolução mostra. Com `vehicleId`,
   * a carga é só daquele carro (a ficha do carro não lê a frota inteira); a conta é a mesma.
   */
  load(month: string, now = new Date(), monthsBack = 0, vehicleId?: string): Promise<Loaded> {
    if (!vehicleId) return this.read(month, now, monthsBack);
    // A carga de um carro é pedida mais de uma vez na mesma consulta (a situação da ficha do carro e
    // a preventiva do carro, no raio-x): quem chega junto divide a mesma leitura por alguns segundos.
    const key = `${month}|${monthsBack}|${brtDay(now)}|${vehicleId}`;
    const at = Date.now();
    for (const [k, e] of this.carLoads) if (at - e.at >= CAR_LOAD_TTL_MS) this.carLoads.delete(k);
    const hit = this.carLoads.get(key);
    if (hit) return hit.value;
    const value = this.read(month, now, monthsBack, vehicleId);
    this.carLoads.set(key, { at, value });
    value.catch(() => {
      if (this.carLoads.get(key)?.value === value) this.carLoads.delete(key);
    });
    return value;
  }

  private async read(month: string, now: Date, monthsBack: number, vehicleId?: string): Promise<Loaded> {
    const one = vehicleId ? { vehicleId } : {};
    const { from } = monthBounds(shiftMonth(month, -monthsBack));
    const since = brtStart(dayOf(dayNum(from) - HISTORY_DAYS - MATCH_MARGIN_DAYS));
    const until = brtStart(dayOf(dayNum(brtDay(now)) + 1));

    const [vehicles, packages, readings, fichas, orders] = await Promise.all([
      this.prisma.vehicle.findMany({
        where: { isActive: true, application: 'FROTA', ...(vehicleId ? { id: vehicleId } : {}) },
        select: { id: true, code: true, ccoPrefix: true, lot: true, status: true, technology: true, model: true, manufacturer: true, kmProjection: { select: { avgDailyKm: true } } },
      }),
      this.prisma.maintenancePackage.findMany({
        where: { intervalKm: { gt: 0 }, plan: { isActive: true, effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] } },
        include: { plan: true },
      }),
      this.prisma.odometerReading.findMany({
        where: { status: OdometerStatus.VALID, readAt: { gte: since, lt: until }, vehicle: { isActive: true, application: 'FROTA' }, ...one },
        select: { vehicleId: true, readAt: true, adjustedKm: true },
      }),
      // Só a ficha PV com inspeção ou revisão fecha janela (ver isWindowFicha).
      this.prisma.maintenanceRecord.findMany({
        where: {
          kind: 'PV',
          ...one,
          openedAt: { gte: since, lt: until },
          // Na carga de um carro só, o filtro pelos itens sai da consulta (com o carro fixo, o banco
          // escolhe um plano que leva segundos) e é aplicado abaixo, igual, sobre as poucas fichas dele.
          ...(vehicleId ? {} : { items: { some: { OR: WINDOW_ITEM_PREFIXES.map((p) => ({ componentLabel: { startsWith: p } })) } } }),
        },
        select: { vehicleId: true, openedAt: true, items: { select: { componentLabel: true } } },
      }),
      // A OS preventiva avulsa (sinalizada à mão) fica fora do plano: não fecha janela. A de
      // evento que recebeu a preventiva ("Encaixar preventiva") fecha, pela parada ligada a ela.
      // A encaixada é OS ligada: só fecha com a parada; liberada em parte (parada solta), não conta.
      this.prisma.workOrder.findMany({
        where: {
          signalledAt: null,
          ...one,
          AND: [
            { OR: [{ type: WorkOrderType.PREVENTIVE, originWorkOrderId: null }, { scheduledMaintenanceId: { not: null } }] },
            {
              OR: [
                { status: WorkOrderStatus.RELEASED, releasedAt: { gte: since, lt: until } },
                { scheduledMaintenance: { status: ScheduleStatus.DONE }, techClosedAt: { gte: since, lt: until } },
              ],
            },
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
        .filter((f) => !vehicleId || f.items.some((i) => WINDOW_ITEM_PREFIXES.some((p) => i.componentLabel.startsWith(p))))
        .filter((f) => isWindowFicha(f.items.map((i) => i.componentLabel)))
        .map((f) => ({ vehicleId: f.vehicleId, day: brtDay(f.openedAt), source: 'ficha' as const })),
      ...orders.map((o) => ({ vehicleId: o.vehicleId, day: brtDay(o.releasedAt ?? o.techClosedAt ?? o.openedAt), source: 'os' as const })),
    ];

    return {
      memo: new Map(),
      vehicles: vehicles.map((v) => ({
        id: v.id,
        code: v.code,
        ccoPrefix: v.ccoPrefix,
        lot: v.lot,
        status: v.status,
        packages: packagesFor(packages, v).map((p) => ({
          id: p.id,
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

function withSchedules(vehicles: BurndownVehicle[], schedules: Map<string, OpenSchedule>): BurndownVehicle[] {
  return vehicles.map((v) => ({ ...v, schedule: schedules.get(v.id) ?? null }));
}
