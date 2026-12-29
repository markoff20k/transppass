import { http, HttpResponse } from 'msw';
import {
  DowntimeCause,
  EventOrigin,
  EventStatus,
  MKBF_TARGET_KM_BY_TECHNOLOGY,
  MKBF_TECHNOLOGIES,
  VehicleStatus,
  type DashboardData,
  type DashboardVehicle,
  type FailureEventSummary,
  type MkbfTechnology,
  type PreventiveBurndown,
  type PreventiveBurndownItem,
  type PreventiveBurndownMonth,
  type PreventiveBurndownPoint,
} from '@app/shared';
import { catalogItems, users, vehicles } from './fixtures';
import { composeFailureCode, describeFailureCode } from '@app/shared';

const delay = () => new Promise((r) => setTimeout(r, 120 + Math.random() * 180));

/**
 * Dashboard e notificações no modo mock.
 *
 * Os números são plausíveis para uma garagem de ônibus urbano — MKBF na faixa
 * de milhares de km, disponibilidade caindo nos picos das 6h e 17h, fila e
 * material como maiores fatias da indisponibilidade (as dores da seção 2 do
 * PRD). Servem para a tela ter o que mostrar, não para tirar conclusão.
 */

const now = () => new Date();

function monthStart(offset: number): Date {
  const d = now();
  return new Date(d.getFullYear(), d.getMonth() - offset, 1);
}

const MKBF_SERIES = [6_840, 7_120, 6_590, 7_880, 8_210, 8_420];

/** Disponibilidade cai nos picos: saída da manhã e retorno da tarde. */
function availabilityCurve(hour: number): number {
  const peaks = [6, 17];
  const dip = peaks.reduce((acc, p) => acc + Math.exp(-((hour - p) ** 2) / 4) * 0.11, 0);
  const night = hour < 5 || hour > 22 ? 0.04 : 0;
  return Math.max(0.72, Math.min(0.97, 0.93 - dip + night));
}

const extraVehicles: DashboardVehicle[] = [
  {
    id: 'v-201',
    code: '10004',
    plate: 'ABC1D26',
    technology: 'DIESEL',
    vehicleClass: 'BASICO_12M',
    status: VehicleStatus.IN_LINE,
    reason: null,
    hoursInState: null,
    model: 'O500U 1826', manufacturer: 'Mercedes-Benz', modelYear: 2019, lot: 'AR9', line: '8622-10',
  },
  {
    id: 'v-202',
    code: '10005',
    plate: 'ABC1D27',
    technology: 'DIESEL',
    vehicleClass: 'BASICO_12M',
    status: VehicleStatus.AWAITING_TRIAGE,
    reason: 'Ar-condicionado sem refrigeração',
    hoursInState: 0.4,
    model: 'O500U 1826', manufacturer: 'Mercedes-Benz', modelYear: 2019, lot: 'AR9', line: '8622-10',
  },
  {
    id: 'v-203',
    code: '10006',
    plate: 'ABC1D28',
    technology: 'DIESEL',
    vehicleClass: 'BASICO_12M',
    status: VehicleStatus.FIELD_SERVICE,
    reason: 'Alternador não carrega',
    hoursInState: 1.2,
    model: 'O500U 1826', manufacturer: 'Mercedes-Benz', modelYear: 2019, lot: 'AR9', line: '8622-10',
  },
  {
    id: 'v-204',
    code: '10007',
    plate: 'ABC1D29',
    technology: 'DIESEL',
    vehicleClass: 'BASICO_12M',
    status: VehicleStatus.IN_LINE,
    reason: null,
    hoursInState: null,
    model: 'O500U 1826', manufacturer: 'Mercedes-Benz', modelYear: 2019, lot: 'AR9', line: '8622-10',
  },
  {
    id: 'v-205',
    code: '10008',
    plate: 'ABC1D30',
    technology: 'DIESEL',
    vehicleClass: 'BASICO_12M',
    status: VehicleStatus.IN_INSPECTION,
    reason: 'OS OS-2026-000041',
    hoursInState: 5.5,
    model: 'O500U 1826', manufacturer: 'Mercedes-Benz', modelYear: 2019, lot: 'AR9', line: '8622-10',
  },
  {
    id: 'v-206',
    code: '20003',
    plate: 'EBS1A03',
    technology: 'EBUS',
    vehicleClass: 'EPADRON_13M',
    status: VehicleStatus.IN_LINE,
    reason: null,
    hoursInState: null,
    model: 'O500U 1826', manufacturer: 'Mercedes-Benz', modelYear: 2019, lot: 'AR9', line: '8622-10',
  },
  {
    id: 'v-207',
    code: '20004',
    plate: 'EBS1A04',
    technology: 'EBUS',
    vehicleClass: 'EPADRON_13M',
    status: VehicleStatus.AWAITING_MAINTENANCE,
    reason: 'Porta não fecha completamente',
    hoursInState: 3.1,
    model: 'O500U 1826', manufacturer: 'Mercedes-Benz', modelYear: 2019, lot: 'AR9', line: '8622-10',
  },
  {
    id: 'v-208',
    code: '20005',
    plate: 'EBS1A05',
    technology: 'EBUS',
    vehicleClass: 'EPADRON_13M',
    status: VehicleStatus.OUT_OF_SERVICE,
    reason: 'Aguardando vistoria',
    hoursInState: 72,
    model: 'O500U 1826', manufacturer: 'Mercedes-Benz', modelYear: 2019, lot: 'AR9', line: '8622-10',
  },
];

function buildVehicles(): DashboardVehicle[] {
  const base: DashboardVehicle[] = vehicles.map((v) => ({
    id: v.id,
    code: v.code,
    plate: v.plate,
    vehicleClass: v.technology === 'EBUS' ? 'EPADRON_13M' : 'PADRON_13M',
    technology: v.technology,
    status: v.status,
    model: 'O500U 1826',
    manufacturer: 'Mercedes-Benz',
    modelYear: 2019,
    lot: 'AR9',
    line: '8622-10',
    reason:
      v.status === VehicleStatus.IN_MAINTENANCE
        ? 'Válvula APU com vazamento'
        : v.status === VehicleStatus.AWAITING_PART
          ? 'Cuíca de freio inoperante'
          : v.status === VehicleStatus.IN_CLEANING
            ? 'OS OS-2026-000038'
            : null,
    hoursInState:
      v.status === VehicleStatus.IN_MAINTENANCE
        ? 4.2
        : v.status === VehicleStatus.AWAITING_PART
          ? 31.5
          : v.status === VehicleStatus.IN_CLEANING
            ? 0.6
            : null,
  }));
  return [...base, ...extraVehicles];
}

export function recentEvents(): FailureEventSummary[] {
  const items = [
    {
      code: 'EV-2026-000142',
      v: vehicles[2]!,
      cat: catalogItems[2]!,
      status: EventStatus.IN_MAINTENANCE,
      minsAgo: 1_890,
      line: '8012',
    },
    {
      code: 'EV-2026-000141',
      v: vehicles[1]!,
      cat: catalogItems[1]!,
      status: EventStatus.IN_MAINTENANCE,
      minsAgo: 252,
      line: '2290',
    },
    {
      code: 'EV-2026-000140',
      v: vehicles[0]!,
      cat: catalogItems[0]!,
      status: EventStatus.CLOSED,
      minsAgo: 410,
      line: '8012',
    },
    {
      code: 'EV-2026-000139',
      v: vehicles[3]!,
      cat: catalogItems[4]!,
      status: EventStatus.DEFERRED,
      minsAgo: 600,
      line: '3720',
    },
    {
      code: 'EV-2026-000138',
      v: vehicles[4]!,
      cat: catalogItems[5]!,
      status: EventStatus.CLOSED,
      minsAgo: 1_440,
      line: '2290',
    },
  ];

  return items.map((i) => ({
    id: `ev-${i.code}`,
    code: i.code,
    vehicleId: i.v.id,
    vehicleCode: i.v.code,
    vehiclePlate: i.v.plate,
    vehicleModel: i.v.model,
    vehicleLot: i.v.lot ?? null,
    vehicleTechnology: i.v.technology,
    catalogItemId: i.cat.id,
    catalog: {
      code: i.cat.code,
      description: i.cat.description,
      probableCause: i.cat.probableCause,
      estimatedRepairMinutes: i.cat.estimatedRepairMinutes,
      fieldResolutionRate: i.cat.fieldResolutionRate,
      fieldResolutionSamples: i.cat.fieldResolutionSamples,
      isFastTrack: i.cat.isFastTrack,
      isSafety: i.cat.isSafety,
      isDeferrable: i.cat.isDeferrable,
    },
    failureModeCode: i.cat.failureModeCode,
    subsystemCode: i.cat.subsystemCode,
    position: null,
    failureCode:
      i.cat.failureModeCode && i.cat.subsystemCode
        ? composeFailureCode(i.cat.failureModeCode, i.cat.subsystemCode)
        : null,
    failureLabel: describeFailureCode(i.cat.failureModeCode, i.cat.subsystemCode),
    flags: {
      isFastTrack: i.cat.isFastTrack,
      isSafety: i.cat.isSafety,
      isDeferrable: i.cat.isDeferrable,
      source: 'catalog-item' as const,
    },
    reportedDescription: null,
    origin: EventOrigin.CCO,
    status: i.status,
    reportedAt: new Date(Date.now() - i.minsAgo * 60_000).toISOString(),
    reporterRegistration: null,
    lineCode: i.line,
    locationDescription: null,
    isUnscheduledReturn: i.status !== EventStatus.DEFERRED,
    isImported: false,
    dailyChecks: 0,
    hasQueueEntry: false,
    closedAt: null,
    waitingSeconds: i.minsAgo * 60,
    triage: null,
    fieldService: null,
    workOrderId: null,
    workOrderCode: null,
    workOrderOpenedAt: null,
  }));
}

export function buildDashboard(): DashboardData {
  const vs = buildVehicles();
  const byStatus = Object.fromEntries(Object.values(VehicleStatus).map((s) => [s, 0])) as Record<
    VehicleStatus,
    number
  >;
  for (const v of vs) byStatus[v.status] += 1;
  const available = byStatus.AVAILABLE + byStatus.IN_LINE;


  return {
    generatedAt: now().toISOString(),
    period: {
      days: 30,
      from: new Date(now().getTime() - 29 * 86_400_000).toISOString(),
      to: now().toISOString(),
    },
    fleet: {
      total: vs.length,
      available,
      availabilityRate: available / vs.length,
      byStatus,
      cleaning: 0,
      availabilityDelta: 2.4,
    },
    mkbf: {
      current: MKBF_SERIES[MKBF_SERIES.length - 1] ?? null,
      series: MKBF_SERIES.map((mkbf, i) => ({
        month: monthStart(MKBF_SERIES.length - 1 - i).toISOString(),
        kmTraveled: mkbf * (11 + (i % 3)),
        unscheduledReturns: 11 + (i % 3),
        mkbf,
      })),
      period: { kmTraveled: 412_300, unscheduledReturns: 106, mkbf: 3_890 },
      last30: { kmTraveled: 412_300, unscheduledReturns: 106, mkbf: 3_890 },
      month: { month: '2026-11', from: monthStart(0).toISOString(), to: '2026-11-18', kmTraveled: 1_366_513, unscheduledReturns: 338, mkbf: 4_043 },
      previousMonth: { month: '2026-10', kmTraveled: 2_544_291, unscheduledReturns: 626, mkbf: 4_064 },
    },
    dataThrough: { km: '2026-11-18', failures: '2026-11-18' },
    queue: { waiting: 2, inService: 1, oldestWaitingHours: 3.1 },
    workOrders: { open: 4, overdue: 1, releasedInPeriod: 23, releasedToday: 2, averageDowntimeMinutes: 386 },
    materials: { pending: 3, overdueParts: 1 },
    alerts: { degradedKm: 1, pendingTriage: 1, safetyEventsOpen: 2 },
    backs: {
      mkbf: {
        previous: { kmTraveled: 398_100, unscheduledReturns: 112, mkbf: 3_554 },
        topSystems: [
          { name: 'Motor', count: 31 },
          { name: 'Elétrica', count: 24 },
          { name: 'Portas', count: 17 },
        ],
        worstVehicle: { code: '10003', count: 6 },
      },
      queue: {
        oldest: [
          { code: '10001', hours: 3.1 },
          { code: '10004', hours: 1.4 },
        ],
        averageWaitHours: 2.6,
        enteredToday: 3,
        startedToday: 2,
      },
      workOrders: {
        byStage: {
          open: 1,
          inProgress: 1,
          waitingPart: 1,
          techClosed: 0,
          inInspection: 1,
          inCleaning: 0,
        },
        mostOverdue: { id: 'wo-1', code: 'OS-2026-0392', vehicleCode: '10003', lateHours: 26.2 },
      },
    },
    vehicles: vs,
  };
}

const notifications: {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  readAt: string | null;
}[] = [
  {
    id: 'n-1',
    title: 'Previsão de retorno do carro 10002 mudou',
    body: 'Nova previsão de conclusão: hoje, 16:40.',
    createdAt: new Date(Date.now() - 22 * 60_000).toISOString(),
    readAt: null,
  },
  {
    id: 'n-2',
    title: 'Prazo de peça vencido — carro 10003',
    body: 'PNE-CUI-01 — Cuíca de freio. Prazo era ontem (Aguardando compra).',
    createdAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    readAt: null,
  },
  {
    id: 'n-3',
    title: 'Projeção de km degradada — carro 10003',
    body: 'Sem leitura de odômetro há 5 dias. A projeção segue publicada em modo degradado.',
    createdAt: new Date(Date.now() - 26 * 3_600_000).toISOString(),
    readAt: null,
  },
];

function buildNotices() {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const items = [
    {
      id: 'rescue:1',
      severity: 'critical',
      kind: 'rescue',
      area: 'Socorro',
      title:
        'Carro 10001 quebrado na linha 8012 (Av. Raimundo Pereira de Magalhães) há 52 min, aguardando socorro há 40 min',
      text: 'Ficha EV-2026-0418: motor sem partida. Registrada às 09:12.',
      to: '/socorro',
      at: ago(52),
      vehicleCode: '10001',
    },
    {
      id: 'wo:1',
      severity: 'critical',
      kind: 'workorders',
      area: 'Oficina',
      title: 'OS OS-2026-0392 do carro 10003 está atrasada há 1 dia, parada aguardando peça',
      text: 'Aberta há 3 dias, previsão de conclusão era 20/11, 16:00.',
      to: '/os/wo-1',
      at: ago(26 * 60),
      vehicleCode: '10003',
    },
    {
      id: 'triage:1',
      severity: 'warning',
      kind: 'triage',
      area: 'CCO',
      title: 'Carro 10004 na linha 8056 com porta não fecha aguardando triagem há 14 min',
      text: 'Ficha EV-2026-0421 sem decisão: ninguém disse ainda se o carro recebe socorro, recolhe ou segue viagem.',
      to: '/triagem',
      at: ago(14),
      vehicleCode: '10004',
    },
    {
      id: 'part:1',
      severity: 'warning',
      kind: 'parts',
      area: 'Almoxarifado',
      title:
        'Cuíca de freio dianteira do carro 10003 com prazo vencido há 5 h, OS OS-2026-0392 parada',
      text: 'Motivo da espera: aguardando compra. Escalonada ao PCM há 2 h.',
      to: '/os/wo-1',
      at: ago(5 * 60),
      vehicleCode: '10003',
    },
    {
      id: 'replacement:1',
      severity: 'warning',
      kind: 'replacement',
      area: 'Plantão',
      title: 'Linha 8012 ainda sem carro reserva, janela fecha em 12 min',
      text: 'Troca pedida há 18 min para substituir o carro 10001. Sem reserva a viagem se perde.',
      to: '/plantao',
      at: ago(-12),
      vehicleCode: '10001',
    },
    {
      id: 'preventive:1',
      severity: 'warning',
      kind: 'preventive',
      area: 'PCM',
      title: 'Parada de 18/11 do carro 10002 não aconteceu',
      text: 'Preventiva Revisão B: o carro seguiu rodando. Reprograme ou inicie a parada.',
      to: '/preventiva',
      at: ago(3 * 24 * 60),
      vehicleCode: '10002',
    },
    {
      id: 'release:1',
      severity: 'good',
      kind: 'release',
      area: 'Oficina',
      title: 'Carro 10005 liberado para a linha há 35 min após 6 h parado',
      text: 'OS OS-2026-0401 encerrada com inspeção aprovada.',
      to: '/os/wo-2',
      at: ago(35),
      vehicleCode: '10005',
    },
  ];
  const counts = { critical: 0, warning: 0, info: 0, good: 0 } as Record<string, number>;
  for (const i of items) counts[i.severity] = (counts[i.severity] ?? 0) + 1;
  return {
    generatedAt: new Date().toISOString(),
    items,
    counts,
    dataThrough: {
      km: '2026-11-18',
      consumption: '2026-11-18',
      failures: '2026-11-18',
      lineDays: '2026-11-18',
    },
  };
}

const WIDGET_SAMPLE: Record<
  string,
  { value: number; previous: number; unit: string; detail: string; higherIsBetter: boolean; target?: number; hoursPerCar?: number; targetHoursPerCar?: number }
> = {
  mkbf: {
    value: 3890,
    previous: 3554,
    unit: 'km',
    detail: '412.300 km ÷ 106 quebras',
    higherIsBetter: true,
  },
  breakdowns: {
    value: 4,
    previous: 6,
    unit: 'count',
    detail: '13.900 km rodados',
    higherIsBetter: false,
  },
  km: { value: 13900, previous: 13410, unit: 'km', detail: '4 quebras', higherIsBetter: true },
  availability: {
    value: 91.4,
    previous: 89.2,
    unit: 'pct',
    detail: '≈ 19,9 h/dia por carro · 9.720h00 de parada em 124.600h00 exigidas',
    target: 86.2,
    hoursPerCar: 19.9,
    targetHoursPerCar: 19.8,
    higherIsBetter: true,
  },
  fleetReady: {
    value: 95.7,
    previous: 95.0,
    unit: 'pct',
    detail: 'média de 19,4 carros retidos na saída · frota de 448',
    higherIsBetter: true,
  },
  lostTrips: {
    value: 12,
    previous: 19,
    unit: 'count',
    detail: '2.310 programadas · 0,5% perdidas',
    higherIsBetter: false,
  },
  tripsDone: {
    value: 99.5,
    previous: 99.2,
    unit: 'pct',
    detail: '2.298 de 2.310 viagens',
    higherIsBetter: true,
  },
  downtime: {
    value: 386,
    previous: 412,
    unit: 'minutes',
    detail: '23 OS liberadas',
    higherIsBetter: false,
  },
  woReleased: {
    value: 23,
    previous: 20,
    unit: 'count',
    detail: 'média de 6 h parado por OS',
    higherIsBetter: true,
  },
  woOpened: { value: 25, previous: 22, unit: 'count', detail: '', higherIsBetter: false },
  rescues: {
    value: 3,
    previous: 5,
    unit: 'count',
    detail: '67% resolvidos na rua',
    higherIsBetter: false,
  },
  fieldResolution: {
    value: 66.7,
    previous: 60,
    unit: 'pct',
    detail: '2 de 3 socorros',
    higherIsBetter: true,
  },
  triageSla: {
    value: 6.5,
    previous: 8.1,
    unit: 'minutes',
    detail: '14 triagens · p90 12 min',
    higherIsBetter: false,
  },
  rework: {
    value: 4.2,
    previous: 5.1,
    unit: 'pct',
    detail: '2 reprovações em 48 inspeções',
    higherIsBetter: false,
  },
  consumptionDiesel: {
    value: 2.31,
    previous: 2.27,
    unit: 'kml',
    detail: '312 carros · 9 acima da faixa',
    higherIsBetter: true,
  },
  consumptionEbus: {
    value: 1.12,
    previous: 1.09,
    unit: 'kwhkm',
    detail: '148 carros · 3 acima da faixa',
    higherIsBetter: false,
  },
};

/**
 * Burndown das preventivas do mês (cartão do Dashboard e da tela Preventiva): 64 planejadas, com a
 * série dia a dia até hoje. Num período de vários meses, os números somam os meses e a série vem vazia.
 */
function preventiveBurndown(month: string, fromMonth: string): PreventiveBurndown {
  const today = now().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const thisMonth = today.slice(0, 7);
  const [y, m] = month.split('-').map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const closed = month < thisMonth;
  const asOfDay = closed ? lastDay : month === thisMonth ? Number(today.slice(8, 10)) : 0;
  const planned = 64;
  const dayIso = (d: number) => `${month}-${String(d).padStart(2, '0')}`;
  // Vencem ao longo do mês em ritmo constante; a execução acompanha de perto e perde o passo na reta final.
  const dueAt = (d: number) => Math.round((planned * d) / lastDay);
  const doneAt = (d: number) => Math.min(dueAt(d), Math.round(dueAt(d) * (d <= lastDay * 0.6 ? 0.94 : 0.94 - 0.2 * ((d - lastDay * 0.6) / (lastDay * 0.4)))));
  const series: PreventiveBurndownPoint[] = Array.from({ length: lastDay }, (_, i) => {
    const d = i + 1;
    return {
      day: dayIso(d),
      idealRemaining: Math.round((planned * (lastDay - d)) / (lastDay - 1) * 10) / 10,
      remaining: d <= asOfDay ? planned - doneAt(d) : null,
      dueCumulative: dueAt(d),
      executedDay: d <= asOfDay ? Math.max(0, doneAt(d) - (d > 1 ? doneAt(d - 1) : 0)) : 0,
    };
  });
  const dueToDate = asOfDay ? dueAt(asOfDay) : 0;
  const executed = asOfDay ? doneAt(asOfDay) : 0;
  const overdue = dueToDate - executed;
  const adherenceToDate = dueToDate ? Math.round((executed / dueToDate) * 1000) / 10 : null;
  const pkgNames = ['Inspeção I — 7.500 km', 'Revisão A — 15.000 km', 'Revisão C — 60.000 km'];
  // Os itens seguem a série: a janela i vence no primeiro dia em que o acumulado a alcança; das que já
  // venceram, as primeiras (tantas quantas a série dá como executadas) têm serviço e as outras estão atrasadas.
  const monthItems: PreventiveBurndownItem[] = Array.from({ length: planned }, (_, i) => {
    const dueDay = Array.from({ length: lastDay }, (_, d) => d + 1).find((d) => dueAt(d) >= i + 1) ?? lastDay;
    const status = dueDay > asOfDay ? 'pending' : i < executed ? (i % 7 === 3 ? 'late' : 'done') : 'overdue';
    const v = vehicles[i % vehicles.length]!;
    const triggerKm = 15_000 * (4 + (i % 9));
    return {
      vehicleId: v.id,
      vehicleCode: v.code,
      ccoPrefix: null,
      vehicleStatus: VehicleStatus.IN_LINE,
      packageId: `pkg-${(i % 3) + 1}`,
      packageName: pkgNames[i % 3]!,
      triggerKm,
      limitKm: triggerKm + 500,
      dueDate: dayIso(dueDay),
      status,
      executedAt: status === 'done' || status === 'late' ? `${dayIso(dueDay)}T14:00:00.000Z` : null,
      executedKm: status === 'done' || status === 'late' ? triggerKm + (status === 'late' ? 780 : 120) : null,
      source: status === 'done' || status === 'late' ? 'os' : null,
      carried: false,
      executedAfterClose: false,
      kmPastLimit: status === 'overdue' ? 140 + i * 37 : status === 'pending' ? -(300 + i * 11) : null,
      superseded: false,
      scheduleId: null,
      scheduleStatus: null,
    };
  });
  // Herdadas: venceram em meses anteriores e chegaram a este sem serviço; 7 já feitas neste mês, 5 em aberto.
  const carriedItems: PreventiveBurndownItem[] = monthItems.slice(0, 12).map((it, i) => ({
    ...it,
    vehicleId: vehicles[(i + 2) % vehicles.length]!.id,
    vehicleCode: vehicles[(i + 2) % vehicles.length]!.code,
    dueDate: `${new Date(Date.UTC(y, m - 2, 20 + (i % 8))).toISOString().slice(0, 10)}`,
    status: i < 7 ? 'late' : 'overdue',
    executedAt: i < 7 ? `${dayIso(Math.min(lastDay, 2 + i))}T14:00:00.000Z` : null,
    executedKm: i < 7 ? it.triggerKm + 900 + i * 40 : null,
    source: i < 7 ? 'os' : null,
    carried: true,
    kmPastLimit: i < 7 ? null : 600 + i * 90,
  }));
  const items = [...monthItems, ...carriedItems];
  const count = (st: PreventiveBurndownItem['status']) => monthItems.filter((x) => x.status === st).length;
  const range = fromMonth !== month;
  const monthsBack = range ? Math.max(1, (y - Number(fromMonth.slice(0, 4))) * 12 + m - Number(fromMonth.slice(5, 7))) : 5;
  const history: PreventiveBurndownMonth[] = Array.from({ length: monthsBack + 1 }, (_, i) => {
    const d = new Date(Date.UTC(y, m - 1 - (monthsBack - i), 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const last = i === monthsBack;
    const p = last ? planned : 58 + ((i * 7) % 11);
    const e = last ? executed : Math.round(p * (0.8 + ((i * 3) % 4) / 25));
    return { month: key, planned: p, executed: e, executedInMonth: e, overdue: last ? overdue : p - e, overdueInMonth: last ? overdue : p - e, adherence: last ? adherenceToDate : Math.round((e / p) * 1000) / 10, partial: last && !closed };
  });
  const sum = (pick: (h: PreventiveBurndownMonth) => number) => history.reduce((acc, h) => acc + pick(h), 0);
  // Os números do mês saem dos itens: o cartão e o painel de carros dizem o mesmo.
  const total = range ? { planned: sum((h) => h.planned), executed: sum((h) => h.executed), overdue: sum((h) => h.overdue) } : { planned, executed: count('done') + count('late'), overdue: count('overdue') };
  const lateDone = range ? Math.round(total.executed / 7) : count('late');
  const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);
  return {
    month,
    fromMonth,
    range,
    from: `${fromMonth}-01`,
    to: dayIso(lastDay),
    asOf: closed ? dayIso(lastDay) : today,
    closed,
    filter: { lot: null, package: null, group: null },
    goal: 90,
    kpis: {
      planned: total.planned,
      executed: total.executed,
      executedOnTime: total.executed - lateDone,
      executedLate: lateDone,
      overdue: total.overdue,
      pending: total.planned - total.executed - total.overdue,
      adherence: pct(total.executed, total.planned),
      onTimeRate: pct(total.executed - lateDone, total.planned),
      dueToDate: range ? total.executed + total.overdue : dueToDate,
      executedToDate: total.executed,
      adherenceToDate: range ? pct(total.executed, total.executed + total.overdue) : adherenceToDate,
      onTimeRateToDate: pct(total.executed - lateDone, range ? total.executed + total.overdue : dueToDate),
      carried: carriedItems.length,
      carriedExecuted: carriedItems.filter((x) => x.executedAt).length,
      carriedOpen: carriedItems.filter((x) => !x.executedAt).length,
      upcoming: closed ? 0 : Math.min(6, count('pending')),
    },
    series: range ? [] : series,
    items,
    upcoming: closed ? [] : monthItems.filter((x) => x.status === 'pending').slice(0, 6),
    packages: pkgNames,
    breakdown: {
      lots: [
        { key: 'E8', planned: 38, executed: Math.round(executed * 0.62), overdue: Math.round(overdue * 0.4), dueToDate: Math.round(dueToDate * 0.6), executedToDate: Math.round(executed * 0.62), adherence: pct(Math.round(executed * 0.62), Math.round(dueToDate * 0.6)) },
        { key: 'AR9', planned: 26, executed: executed - Math.round(executed * 0.62), overdue: overdue - Math.round(overdue * 0.4), dueToDate: dueToDate - Math.round(dueToDate * 0.6), executedToDate: executed - Math.round(executed * 0.62), adherence: pct(executed - Math.round(executed * 0.62), dueToDate - Math.round(dueToDate * 0.6)) },
      ],
      packages: pkgNames.map((key, i) => ({ key, planned: [30, 24, 10][i]!, executed: Math.round(executed * [0.5, 0.36, 0.14][i]!), overdue: Math.round(overdue * [0.4, 0.4, 0.2][i]!), dueToDate: Math.round(dueToDate * [0.47, 0.38, 0.15][i]!), executedToDate: Math.round(executed * [0.5, 0.36, 0.14][i]!), adherence: pct(Math.round(executed * [0.5, 0.36, 0.14][i]!), Math.round(dueToDate * [0.47, 0.38, 0.15][i]!)) })),
    },
    history,
  };
}

export const dashboardHandlers = [
  http.get('*/api/dashboard/preventive-burndown', async ({ request }) => {
    await delay();
    const url = new URL(request.url);
    const month = url.searchParams.get('month') ?? now().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
    return HttpResponse.json(preventiveBurndown(month, url.searchParams.get('fromMonth') ?? month));
  }),
  http.get('*/api/dashboard/mkbf-series', async ({ request }) => {
    await delay();
    const url = new URL(request.url);
    const bucket = url.searchParams.get('bucket') ?? 'day';
    const from = url.searchParams.get('from') ?? '2026-11-01';
    const to = url.searchParams.get('to') ?? '2026-11-22';
    const points = [];
    let km = 0;
    let ret = 0;
    if (bucket === 'month') {
      MKBF_SERIES.forEach((mkbf, i) => {
        const d = monthStart(MKBF_SERIES.length - 1 - i);
        const kmM = mkbf * (11 + (i % 3));
        km += kmM;
        ret += 11 + (i % 3);
        points.push({
          key: d.toISOString().slice(0, 7),
          kmTraveled: kmM,
          unscheduledReturns: 11 + (i % 3),
          mkbf,
          mkbfToDate: Math.round(km / ret),
        });
      });
    } else {
      const start = new Date(`${from}T12:00:00`);
      const end = new Date(`${to}T12:00:00`);
      for (let d = new Date(start), i = 0; d <= end; d.setDate(d.getDate() + 1), i += 1) {
        const kmD = 13_000 + (i % 5) * 900;
        const r = i % 4 === 3 ? 5 : 3;
        km += kmD;
        ret += r;
        points.push({
          key: d.toISOString().slice(0, 10),
          kmTraveled: kmD,
          unscheduledReturns: r,
          mkbf: Math.round(kmD / r),
          mkbfToDate: Math.round(km / ret),
        });
      }
    }
    return HttpResponse.json({
      bucket,
      points,
      requested: { from, to },
      used: { from, to },
      fellBack: false,
    });
  }),
  http.get('*/api/dashboard/availability-days', async ({ request }) => {
    await delay();
    const url = new URL(request.url);
    const from = url.searchParams.get('from') ?? '2026-10-24';
    const to = url.searchParams.get('to') ?? '2026-11-22';
    const points = [];
    for (let d = new Date(`${from}T12:00:00`), i = 0; d <= new Date(`${to}T12:00:00`); d.setDate(d.getDate() + 1), i += 1) {
      points.push({ date: d.toISOString().slice(0, 10), rate: 0.9 + ((i * 7) % 10) / 100, ready: 0.92 + ((i * 3) % 7) / 100 });
    }
    return HttpResponse.json({ points, from, to, requested: { from, to }, fellBack: false });
  }),
  http.get('*/api/dashboard/availability-hours', async ({ request }) => {
    await delay();
    const url = new URL(request.url);
    const day = url.searchParams.get('day');
    // O dia inteiro, da 0h às 23h.
    const hours = Array.from({ length: 24 }, (_, hour) => hour).map((hour) => ({
      hour,
      rate: availabilityCurve(hour),
      today: day ? (hour >= 4 && hour <= 17 ? availabilityCurve(hour) - 0.02 : null) : null,
    }));
    return HttpResponse.json({ hours, day, requestedDay: day, fellBack: false, days: 30 });
  }),
  http.get('*/api/dashboard/availability-cars', async ({ request }) => {
    await delay();
    const day = new URL(request.url).searchParams.get('day') ?? '2026-11-22';
    const car = (i: number, state: string, minutes: number, extra: object = {}) => ({
      vehicleId: `v-${i}`, code: String(10001 + i), plate: `TPP${i}A${10 + i}`, state, lastRun: null, stoppedDays: null, fichaTime: null, minutes, intervals: minutes ? [[1440 - minutes, 1440]] : [], baseMinutes: 1386, plannedMinutes: 0, byWorkOrder: false, ...extra,
    });
    return HttpResponse.json({
      day, requestedDay: day, fellBack: false, firstDay: '2026-01-01', lastDay: day, fullOperation: true, estimated: true,
      fleet: 449, operational: 0.9495, ready: 0.9621, target: 0.862, hoursPerCar: 19.9, targetHoursPerCar: 19.8, dayMinutes: 1440, baseMinutes: 449 * 1386, plannedMinutes: 300, reserveMinutes: 0,
      cars: [
        car(1, 'RETAINED', 1386, { lastRun: '2026-11-18', stoppedDays: 3 }),
        car(2, 'RETAINED', 1386, { lastRun: '2026-11-20', stoppedDays: 1 }),
        car(3, 'PARTIAL', 310, { fichaTime: '07:42' }),
        car(4, 'PARTIAL', 60, { fichaTime: '18:05' }),
        car(7, 'PLANNED', 0, { lastRun: '2026-11-21', stoppedDays: 1, plannedMinutes: 300 }),
        car(5, 'IDLE', 0, { lastRun: '2026-11-19', stoppedDays: 2 }),
        car(6, 'IMMOBILIZED', 0, { lastRun: '2026-10-02', stoppedDays: 50 }),
      ],
    });
  }),
  http.get('*/api/dashboard/widget', async ({ request }) => {
    await delay();
    const url = new URL(request.url);
    const kind = url.searchParams.get('kind') ?? 'mkbf';
    const s = WIDGET_SAMPLE[kind] ?? WIDGET_SAMPLE['mkbf']!;
    if (kind === 'mkbf') return HttpResponse.json(mockMkbfWidget(url));
    return HttpResponse.json({
      kind,
      from: url.searchParams.get('from'),
      to: url.searchParams.get('to'),
      ...s,
      detail: s.detail || null,
      vehicleCode: url.searchParams.get('vehicleId') ? '10001' : null,
      used: { from: url.searchParams.get('from'), to: url.searchParams.get('to') },
      fellBack: false,
      series: kind === 'topFailures' ? null : mockSeries(url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? '', s.value, s.unit),
    });
  }),
  http.get('*/api/dashboard/notices', async () => {
    await new Promise((r) => setTimeout(r, 180));
    return HttpResponse.json(buildNotices());
  }),

  http.get('*/api/dashboard', async ({ request }) => {
    const auth = request.headers.get('Authorization');
    if (!auth || !users.some((u) => auth.endsWith(u.id))) {
      return HttpResponse.json(
        {
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Sessão inválida',
          timestamp: new Date().toISOString(),
          path: '/api/dashboard',
        },
        { status: 401 },
      );
    }
    await new Promise((r) => setTimeout(r, 220));
    return HttpResponse.json(buildDashboard());
  }),

  http.get('*/api/notifications', () => HttpResponse.json(notifications.filter((n) => !n.readAt))),

  http.post('*/api/notifications/:id/read', ({ params }) => {
    const n = notifications.find((x) => x.id === params.id);
    if (n) n.readAt = new Date().toISOString();
    return new HttpResponse(null, { status: 201 });
  }),
];

/**
 * MKBF do mock, com a meta por tecnologia (diesel 5.000 km, elétrico 10.000 km). Um carro ou um
 * recorte de uma tecnologia só: `mkbfTarget`. A frota com as duas: sem meta única, e o MKBF de
 * cada tecnologia em `mkbfByTechnology`. As duas partes somam o km e as quebras do cartão.
 */
const MKBF_BY_TECH: Record<MkbfTechnology, { vehicles: number; kmTraveled: number; breakdowns: number; previous: number }> = {
  DIESEL: { vehicles: 345, kmTraveled: 309_100, breakdowns: 97, previous: 2_968 },
  EBUS: { vehicles: 111, kmTraveled: 103_200, breakdowns: 9, previous: 10_480 },
};
function mockMkbfWidget(url: URL) {
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const vehicleId = url.searchParams.get('vehicleId');
  const car = vehicleId ? vehicles.find((v) => v.id === vehicleId) : undefined;
  const asked = (url.searchParams.get('technologies') ?? '').split(',').filter(Boolean);
  // Um carro: a tecnologia dele. Recorte: as tecnologias pedidas (sem filtro de tecnologia, as duas).
  const techs = vehicleId ? MKBF_TECHNOLOGIES.filter((t) => t === (car?.technology ?? 'DIESEL')) : MKBF_TECHNOLOGIES.filter((t) => asked.length === 0 || asked.includes(t));
  const parts = techs.map((technology) => {
    const p = vehicleId ? { vehicles: 1, kmTraveled: 6_480, breakdowns: 1, previous: 5_900 } : MKBF_BY_TECH[technology];
    const mkbf = p.breakdowns > 0 ? Math.round(p.kmTraveled / p.breakdowns) : null;
    const target = MKBF_TARGET_KM_BY_TECHNOLOGY[technology];
    return { technology, vehicles: p.vehicles, kmTraveled: p.kmTraveled, breakdowns: p.breakdowns, mkbf, target, onTarget: mkbf === null ? null : mkbf >= target, previous: p.previous };
  });
  const km = parts.reduce((a, p) => a + p.kmTraveled, 0);
  const breakdowns = parts.reduce((a, p) => a + p.breakdowns, 0);
  const value = breakdowns > 0 ? Math.round(km / breakdowns) : null;
  const mixed = parts.length > 1;
  const grouped = !vehicleId && ['technologies', 'lots', 'classes', 'makeModels'].some((k) => url.searchParams.has(k));
  const fmt = (n: number) => n.toLocaleString('pt-BR');
  return {
    kind: 'mkbf',
    from,
    to,
    value,
    previous: mixed ? WIDGET_SAMPLE['mkbf']!.previous : (parts[0]?.previous ?? null),
    unit: 'km',
    detail: value === null ? null : `${fmt(km)} km ÷ ${fmt(breakdowns)} ${breakdowns === 1 ? 'quebra' : 'quebras'}`,
    higherIsBetter: true,
    vehicleCode: vehicleId ? (car?.code ?? '10001') : null,
    ...(grouped ? { scope: { vehicles: parts.reduce((a, p) => a + p.vehicles, 0), fleet: 456 } } : {}),
    used: { from, to },
    fellBack: false,
    mkbfTarget: mixed ? null : (parts[0]?.target ?? null),
    ...(mixed ? { mkbfByTechnology: parts.map(({ previous: _previous, ...p }) => p) } : {}),
    series: value === null ? null : mockSeries(from ?? '', to ?? '', value, 'km'),
  };
}

/** Tempo parado por causa do mock (o Dashboard real busca na própria rota). */
export function mockDowntime(): { downtimeByCause: { cause: DowntimeCause; minutes: number; share: number }[]; totalDowntimeMinutes: number } {
  const downtime = [
    { cause: DowntimeCause.QUEUE, minutes: 2_310 },
    { cause: DowntimeCause.MATERIAL, minutes: 1_760 },
    { cause: DowntimeCause.EXECUTION, minutes: 1_490 },
    { cause: DowntimeCause.INSPECTION, minutes: 610 },
    { cause: DowntimeCause.CLEANING, minutes: 405 },
    { cause: DowntimeCause.RELEASE_WAIT, minutes: 205 },
  ];
  const total = downtime.reduce((a, b) => a + b.minutes, 0);
  return { downtimeByCause: downtime.map((d) => ({ ...d, share: d.minutes / total })), totalDowntimeMinutes: total };
}

/** Série de mentira para o gráfico do widget: o eixo pelo tamanho do período, valores em torno do número do cartão. */
function mockSeries(from: string, to: string, value: number, unit: string) {
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  const bucket = days === 1 ? 'hour' : days <= 92 ? 'day' : 'month';
  const n = bucket === 'hour' ? 24 : bucket === 'day' ? days : Math.max(2, Math.round(days / 30));
  const points = Array.from({ length: n }, (_, i) => {
    const key = bucket === 'hour' ? String(i).padStart(2, '0') : bucket === 'day' ? new Date(Date.parse(`${from}T12:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10) : `2026-${String(i + 1).padStart(2, '0')}`;
    const wave = 1 + Math.sin(i / 2.3) * 0.18 + ((i * 7) % 5) * 0.02;
    const v = unit === 'count' ? Math.max(0, Math.round((value / Math.max(1, n / 6)) * wave)) : Math.round(value * wave * 100) / 100;
    return { key, value: bucket === 'hour' && i > new Date().getHours() ? null : v };
  });
  return { bucket, points };
}
