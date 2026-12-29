import { http, HttpResponse } from 'msw';
import {
  KitSeparationStatus,
  ReplacementDemandStatus,
  SCHEDULE_TZ,
  ScheduleStatus,
  scheduleStartInstant,
  VehicleStatus,
  type BacklogItemRow,
  type DemandRow,
  type ExpectedReturnRow,
  type KitSeparationRow,
  type KmTimelineRow,
  DAILY_CHECK_ITEMS,
  type DailyBoard,
  type DailyCheckRow,
  AUDIT_AREAS,
  type AuditAreaStatus,
  type AuditKind,
  type AuditRow,
  type ComponentRow,
  type OperatorCandidate,
  type PartInspectionRow,
  type SupplierRow,
  type TechnicianRow,
  type OperatorRow,
  type PlanPackageRow,
  type PlanTaskRow,
  type PlanTree,
  type ReserveCandidate,
  type ScheduleDetail,
  type ScheduleSummary,
} from '@app/shared';
import { vehicles } from './fixtures';

/**
 * R2 no modo mock — preventiva (E3) e plantão (E6).
 * Leitura com dados plausíveis; escritas devolvem sucesso e mexem no estado
 * em memória o suficiente para a tela reagir.
 */

const H = 3_600_000;
const DAY = 24 * H;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();

const packages: PlanPackageRow[] = [
  { id: 'pkg-1', planId: 'plan-1', planName: 'Plano preventivo — frota diesel', planCode: 'PLAN-DIESEL', planVersion: 1, controlledDocument: 'IT.MAN-01', technology: 'DIESEL', code: 'P1', name: 'Revisão de 7.500 km', intervalKm: 7500, toleranceKm: 500, toleranceBelowKm: null, offsetKm: 0, vehicleModel: null, taskCount: 6, estimatedMinutes: 360, kitId: 'kit-1', kitName: 'Kit 7.500 km diesel' },
  { id: 'pkg-2', planId: 'plan-1', planName: 'Plano preventivo — frota diesel', planCode: 'PLAN-DIESEL', planVersion: 1, controlledDocument: 'IT.MAN-01', technology: 'DIESEL', code: 'P2', name: 'Revisão de 15.000 km', intervalKm: 15000, toleranceKm: 500, toleranceBelowKm: null, offsetKm: 0, vehicleModel: null, taskCount: 11, estimatedMinutes: 660, kitId: 'kit-2', kitName: 'Kit 15.000 km diesel' },
  { id: 'pkg-3', planId: 'plan-2', planName: 'Plano preventivo — eBUS', planCode: 'PLAN-EBUS', planVersion: 1, controlledDocument: 'IT.MAN-54', technology: 'EBUS', code: 'E1', name: 'Revisão de 10.000 km', intervalKm: 10000, toleranceKm: 500, toleranceBelowKm: null, offsetKm: 0, vehicleModel: null, taskCount: 5, estimatedMinutes: 300, kitId: 'kit-3', kitName: 'Kit 10.000 km eBUS' },
];

function nextWindow(km: number, interval: number) {
  return (Math.floor(km / interval) + 1) * interval;
}

const avg: Record<string, number> = { '10001': 218.4, '10002': 195.2, '10003': 231.7, '20001': 176.5, '20002': 168.9 };

function buildTimeline(): KmTimelineRow[] {
  return vehicles.map((v) => {
    const pkg = packages.find((p) => p.technology === v.technology)!;
    const projected = v.currentKm + Math.round((avg[v.code] ?? 200) * 1.5);
    const windowKm = v.code === '10001' ? nextWindow(v.currentKm, 7500) - 7500 + 300 : nextWindow(v.currentKm, pkg.intervalKm);
    const kmTo = windowKm - projected;
    const days = Math.round(kmTo / (avg[v.code] ?? 200));
    const sched = schedules.find((s) => s.vehicleCode === v.code && s.status !== ScheduleStatus.DONE && s.status !== ScheduleStatus.CANCELLED);
    return {
      vehicleId: v.id,
      vehicleCode: v.code,
      vehiclePlate: v.plate,
      technology: v.technology,
      currentKm: v.currentKm,
      projectedKm: projected,
      avgDailyKm: avg[v.code] ?? null,
      isKmDegraded: v.code === '10003',
      nextPackageId: pkg.id,
      nextPackageName: pkg.name,
      vehicleModel: null,
      planId: pkg.planId,
      nextWindowKm: windowKm,
      kmToWindow: kmTo,
      daysToWindow: days,
      projectedWindowDate: iso(days * DAY),
      scheduleId: sched?.id ?? null,
      scheduleStatus: sched?.status ?? null,
      backlogCount: v.code === '10001' ? 2 : v.code === '10003' ? 1 : 0,
      alert: kmTo < 0 ? 'overdue' : kmTo <= 1000 ? 'due-soon' : 'ok',
      preventive: null,
    };
  });
}

/** Dia civil de São Paulo, a tantos dias de hoje, e o instante de uma parada nesse dia à hora marcada (Brasília). */
const spDay = (offset: number) => new Date(Date.now() + offset * DAY).toLocaleDateString('sv-SE', { timeZone: SCHEDULE_TZ });
const at = (offset: number, time: string) => scheduleStartInstant(spDay(offset), time);

// A agenda de exemplo: duas paradas que não aconteceram, uma em execução hoje, duas amanhã (uma sem kit) e quatro nos próximos dias.
const schedules: ScheduleSummary[] = [
  // Paradas cuja data passou sem o carro entrar na oficina: aparecem como "Não parou".
  { id: 'sch-3', status: ScheduleStatus.CONFIRMED, vehicleCode: '10003', vehiclePlate: 'ABC1D25', packageName: 'Revisão A — 15.000 km', targetKm: 312_300, currentKm: 312_845, projectedDate: at(-3, '08:00'), plannedDate: at(-2, '08:00'), kitReady: true, teamReserved: true, scopeCount: 8, rescheduleCount: 0 },
  { id: 'sch-4', status: ScheduleStatus.PLANNED, vehicleCode: '10004', vehiclePlate: 'ABC1D26', packageName: 'Inspeção I — 7.500 km', targetKm: 97_500, currentKm: 97_810, projectedDate: at(-2, '13:30'), plannedDate: at(-1, '13:30'), kitReady: false, teamReserved: true, scopeCount: 6, rescheduleCount: 0 },
  // Em execução hoje: já virou OS.
  { id: 'sch-5', status: ScheduleStatus.IN_EXECUTION, vehicleCode: '10002', vehiclePlate: 'ABC1D24', packageName: 'Revisão C — 60.000 km', targetKm: 240_000, currentKm: 240_120, projectedDate: at(0, '07:40'), plannedDate: at(0, '07:40'), kitReady: true, teamReserved: true, scopeCount: 19, rescheduleCount: 0 },
  // Amanhã: uma pronta e uma ainda sem o kit (a véspera é hoje).
  { id: 'sch-2', status: ScheduleStatus.CONFIRMED, vehicleCode: '20002', vehiclePlate: 'EBS1A02', packageName: 'Revisão de 10.000 km', targetKm: 40_000, currentKm: 38_902, projectedDate: at(2, '08:00'), plannedDate: at(1, '08:00'), kitReady: true, teamReserved: true, scopeCount: 5, rescheduleCount: 0 },
  { id: 'sch-6', status: ScheduleStatus.PLANNED, vehicleCode: '10005', vehiclePlate: 'ABC1D27', packageName: 'Revisão A — 15.000 km', targetKm: 150_000, currentKm: 149_640, projectedDate: at(1, '13:30'), plannedDate: at(1, '13:30'), kitReady: false, teamReserved: true, scopeCount: 8, rescheduleCount: 0 },
  // Nos próximos dias.
  { id: 'sch-1', status: ScheduleStatus.PLANNED, vehicleCode: '10001', vehiclePlate: 'ABC1D23', packageName: 'Inspeção I — 7.500 km', targetKm: 187_500, currentKm: 184_320, projectedDate: at(3, '08:00'), plannedDate: at(2, '08:00'), kitReady: false, teamReserved: true, scopeCount: 8, rescheduleCount: 1 },
  { id: 'sch-7', status: ScheduleStatus.PLANNED, vehicleCode: '10006', vehiclePlate: 'ABC1D28', packageName: 'Revisão A — 15.000 km', targetKm: 285_000, currentKm: 284_410, projectedDate: at(2, '13:30'), plannedDate: at(2, '13:30'), kitReady: false, teamReserved: true, scopeCount: 8, rescheduleCount: 0 },
  { id: 'sch-8', status: ScheduleStatus.PLANNED, vehicleCode: '20001', vehiclePlate: 'EBS1A01', packageName: 'Revisão de 10.000 km', targetKm: 60_000, currentKm: 58_730, projectedDate: at(5, '08:00'), plannedDate: at(5, '08:00'), kitReady: false, teamReserved: false, scopeCount: 5, rescheduleCount: 0 },
  { id: 'sch-9', status: ScheduleStatus.CONFIRMED, vehicleCode: '10007', vehiclePlate: 'ABC1D29', packageName: 'Inspeção I — 7.500 km', targetKm: 127_500, currentKm: 126_980, projectedDate: at(6, '08:00'), plannedDate: at(6, '08:00'), kitReady: true, teamReserved: true, scopeCount: 6, rescheduleCount: 0 },
];

/** O carro da parada: o da frota de exemplo ou, para as paradas além dela, um carro a diesel com o mesmo número. */
const carOf = (code: string) => vehicles.find((x) => x.code === code) ?? { id: `v-${code}`, code, plate: schedules.find((s) => s.vehicleCode === code)?.vehiclePlate ?? '', technology: 'DIESEL' as const };

function detail(id: string): ScheduleDetail {
  const s = schedules.find((x) => x.id === id) ?? schedules[0]!;
  const v = carOf(s.vehicleCode);
  const isFirst = v.technology !== 'EBUS';
  const running = s.status === ScheduleStatus.IN_EXECUTION;
  const blocking = [] as string[];
  if (!s.plannedDate) blocking.push('Defina a data da parada');
  if (!s.kitReady) blocking.push('Kit ainda não separado pelo Estoque (RF-25)');
  if (!s.teamReserved) blocking.push('Equipe ainda não reservada pela Manutenção (RF-12)');
  return {
    id: s.id,
    status: s.status,
    vehicleId: v.id,
    vehicleCode: v.code,
    vehiclePlate: v.plate,
    technology: v.technology,
    packageId: isFirst ? 'pkg-1' : 'pkg-3',
    packageName: s.packageName,
    planName: isFirst ? 'Plano preventivo — frota diesel v1' : 'Plano preventivo — eBUS v1',
    targetKm: s.targetKm,
    currentKm: s.currentKm,
    projectedDate: s.projectedDate,
    plannedDate: s.plannedDate,
    createdAt: iso(-3 * DAY),
    kitReady: s.kitReady,
    teamReserved: s.teamReserved,
    canLeaveSchedule: blocking.length === 0,
    blockingReasons: blocking,
    kit: {
      id: `ks-${s.id}`,
      kitId: isFirst ? 'kit-1' : 'kit-3',
      kitName: isFirst ? 'Kit 7.500 km diesel' : 'Kit 10.000 km eBUS',
      status: s.status === ScheduleStatus.CANCELLED ? KitSeparationStatus.CANCELLED : running ? KitSeparationStatus.CONFIRMED : s.kitReady ? KitSeparationStatus.SEPARATED : KitSeparationStatus.PENDING,
      separatedAt: s.kitReady ? iso(-6 * H) : null,
      confirmedAt: null,
      dueDate: s.plannedDate ? new Date(new Date(s.plannedDate).getTime() - DAY).toISOString() : null,
    },
    scope: isFirst
      ? [
          { id: 'sc-1', kind: 'task', description: 'Troca de óleo e filtro do motor', specialtyName: 'Mecânica', estimatedMinutes: 60 },
          { id: 'sc-2', kind: 'task', description: 'Filtro de ar', specialtyName: 'Mecânica', estimatedMinutes: 20 },
          { id: 'sc-3', kind: 'task', description: 'Filtro de combustível', specialtyName: 'Mecânica', estimatedMinutes: 25 },
          { id: 'sc-4', kind: 'task', description: 'Inspeção de freios e cuícas', specialtyName: 'Pneus', estimatedMinutes: 45 },
          { id: 'sc-5', kind: 'task', description: 'Verificação do sistema de carga', specialtyName: 'Elétrica', estimatedMinutes: 30 },
          { id: 'sc-6', kind: 'task', description: 'Lubrificação de articulações', specialtyName: 'Mecânica', estimatedMinutes: 30 },
          { id: 'sc-7', kind: 'backlog', description: 'Ar-condicionado sem refrigeração (adiado na triagem)', specialtyName: null, estimatedMinutes: null },
          { id: 'sc-8', kind: 'backlog', description: 'Banco 12 com estofado rasgado (avaria da limpeza)', specialtyName: null, estimatedMinutes: null },
        ]
      : [
          { id: 'sc-9', kind: 'task', description: 'Inspeção do pack de baterias', specialtyName: 'Elétrica', estimatedMinutes: 60 },
          { id: 'sc-10', kind: 'task', description: 'Torque das conexões de alta tensão', specialtyName: 'Elétrica', estimatedMinutes: 40 },
          { id: 'sc-11', kind: 'task', description: 'Filtro de ar do inversor', specialtyName: 'Elétrica', estimatedMinutes: 20 },
          { id: 'sc-12', kind: 'task', description: 'Inspeção de freios regenerativos', specialtyName: 'Pneus', estimatedMinutes: 45 },
          { id: 'sc-13', kind: 'task', description: 'Atualização de firmware', specialtyName: 'Elétrica', estimatedMinutes: 30 },
        ],
    reservations: s.teamReserved ? [{ id: 'tr-1', specialtyName: 'Elétrica', headcount: 2, reservedAt: iso(-5 * H) }] : [],
    reschedules: s.id === 'sch-1'
      ? [{ id: 'rs-1', fromDate: iso(-1 * DAY), toDate: s.plannedDate!, reasonCode: 'MAT', reasonDescription: 'Falta de material', actorName: 'Analista PCM', note: 'Filtro de combustível em compra', createdAt: iso(-2 * DAY) }]
      : [],
    workOrderId: running ? 'wo-1' : null,
    workOrderCode: running ? 'OS-2026-000101' : null,
  };
}

const backlog: Record<string, BacklogItemRow[]> = {
  [vehicles[0]!.id]: [
    { id: 'bl-1', description: 'Ar-condicionado sem refrigeração (adiado na triagem)', source: 'DEFERRED_EVENT', createdAt: iso(-10 * DAY), catalogCode: 'AC-CLI-01' },
    { id: 'bl-2', description: 'Banco 12 com estofado rasgado', source: 'CLEANING', createdAt: iso(-4 * DAY), catalogCode: null },
  ],
  [vehicles[2]!.id]: [{ id: 'bl-3', description: 'Ruído no eixo traseiro em baixa velocidade', source: 'INSPECTION', createdAt: iso(-7 * DAY), catalogCode: null }],
};

function kits(): KitSeparationRow[] {
  // A parada cancelada leva o kit junto: ele sai da fila do Almoxarifado.
  return schedules.filter((s) => s.status !== ScheduleStatus.CANCELLED).map((s) => {
    const d = detail(s.id);
    const due = d.kit?.dueDate ? new Date(d.kit.dueDate) : null;
    const today = new Date();
    const sp = (x: Date) => x.toLocaleDateString('sv-SE', { timeZone: SCHEDULE_TZ });
    const same = due && sp(due) === sp(today);
    return {
      id: d.kit!.id,
      scheduleId: s.id,
      vehicleCode: s.vehicleCode,
      packageName: s.packageName,
      kitName: d.kit!.kitName,
      status: d.kit!.status,
      plannedDate: s.plannedDate,
      dueDate: d.kit!.dueDate,
      isDueToday: Boolean(same) && d.kit!.status === KitSeparationStatus.PENDING,
      isLate: Boolean(due && sp(due) < sp(today)) && d.kit!.status === KitSeparationStatus.PENDING,
      items:
        carOf(s.vehicleCode).technology !== 'EBUS'
          ? [
              { materialCode: 'OLEO-15W40', materialDescription: 'Óleo motor 15W40', quantity: 28, unit: 'L' },
              { materialCode: 'FIL-OL-01', materialDescription: 'Filtro de óleo', quantity: 1, unit: 'un' },
              { materialCode: 'FIL-AR-01', materialDescription: 'Filtro de ar motor', quantity: 1, unit: 'un' },
              { materialCode: 'FIL-CB-01', materialDescription: 'Filtro de combustível', quantity: 2, unit: 'un' },
            ]
          : [
              { materialCode: 'FIL-INV-01', materialDescription: 'Filtro de ar do inversor', quantity: 1, unit: 'un' },
              { materialCode: 'GRX-HT-01', materialDescription: 'Graxa dielétrica', quantity: 1, unit: 'un' },
            ],
    };
  });
}

// --- Plantão -----------------------------------------------------------------

const operators: OperatorRow[] = [
  { id: 'op-1', registration: '30412', name: 'Operador de reserva A', isActive: true, technologies: ['DIESEL', 'EBUS'], function: 'MOTORISTA', cnhCategory: 'D', lot: null, admittedAt: null, vehicleClasses: ['BASICO_12M', 'PADRON_13M'] },
  { id: 'op-2', registration: '30877', name: 'Operador de reserva B', isActive: true, technologies: ['DIESEL'], function: 'MOTORISTA', cnhCategory: 'D', lot: null, admittedAt: null, vehicleClasses: ['BASICO_12M', 'PADRON_13M'] },
  { id: 'op-3', registration: '31105', name: 'Operador de reserva C', isActive: true, technologies: ['EBUS'], function: 'MOTORISTA', cnhCategory: 'D', lot: null, admittedAt: null, vehicleClasses: ['BASICO_12M', 'PADRON_13M'] },
  { id: 'op-4', registration: '29980', name: 'Operador de reserva D', isActive: true, technologies: ['DIESEL'], function: 'MOTORISTA', cnhCategory: 'D', lot: null, admittedAt: null, vehicleClasses: ['BASICO_12M', 'PADRON_13M'] },
];

const demands: DemandRow[] = [
  {
    id: 'dm-1', status: ReplacementDemandStatus.OPEN, lineCode: '8012', originVehicleId: vehicles[2]!.id, originVehicleCode: '10003', originReason: 'Cuíca de freio inoperante',
    requestedAt: iso(-12 * 60_000), windowEndsAt: iso(28 * 60_000), secondsLeft: 28 * 60, metAt: null, assignment: null,
    titularReturn: { workOrderId: 'wo-2', workOrderCode: 'OS-2026-000040', estimatedCompletionAt: iso(-6 * H), status: 'WAITING_PART', isOverdue: true },
  },
  {
    id: 'dm-2', status: ReplacementDemandStatus.ASSIGNED, lineCode: '2290', originVehicleId: vehicles[1]!.id, originVehicleCode: '10002', originReason: 'Válvula APU com vazamento',
    requestedAt: iso(-4.5 * H), windowEndsAt: iso(-4 * H), secondsLeft: -4 * 3600, metAt: iso(-4.2 * H),
    assignment: { id: 'ra-1', vehicleId: 'v-201', vehicleCode: '10004', operatorId: 'op-2', operatorName: 'Operador de reserva B', assignedAt: iso(-4.2 * H), returnedAt: null },
    titularReturn: { workOrderId: 'wo-1', workOrderCode: 'OS-2026-000041', estimatedCompletionAt: iso(1.5 * H), status: 'IN_PROGRESS', isOverdue: false },
  },
  {
    id: 'dm-3', status: ReplacementDemandStatus.MISSED, lineCode: '3720', originVehicleId: null, originVehicleCode: null, originReason: null,
    requestedAt: iso(-26 * H), windowEndsAt: iso(-25.3 * H), secondsLeft: -25.3 * 3600, metAt: iso(-25 * H),
    assignment: { id: 'ra-2', vehicleId: 'v-206', vehicleCode: '20003', operatorId: 'op-3', operatorName: 'Operador de reserva C', assignedAt: iso(-25 * H), returnedAt: iso(-18 * H) },
    titularReturn: null,
  },
];

const reserves: ReserveCandidate[] = [
  { vehicleId: 'v-204', vehicleCode: '10007', vehiclePlate: 'ABC1D29', technology: 'DIESEL', status: VehicleStatus.AVAILABLE },
  { vehicleId: vehicles[3]!.id, vehicleCode: '20001', vehiclePlate: 'EBS1A01', technology: 'EBUS', status: VehicleStatus.AVAILABLE },
];

function returns(): ExpectedReturnRow[] {
  return [
    { workOrderId: 'wo-1', workOrderCode: 'OS-2026-000041', vehicleId: vehicles[1]!.id, vehicleCode: '10002', vehiclePlate: 'ABC1D24', status: 'IN_PROGRESS', estimatedCompletionAt: iso(1.5 * H), isOverdue: false, minutesToReturn: 90, coveredByDemandId: 'dm-2' },
    { workOrderId: 'wo-2', workOrderCode: 'OS-2026-000040', vehicleId: vehicles[2]!.id, vehicleCode: '10003', vehiclePlate: 'ABC1D25', status: 'WAITING_PART', estimatedCompletionAt: iso(-6 * H), isOverdue: true, minutesToReturn: -360, coveredByDemandId: null },
    { workOrderId: 'wo-3', workOrderCode: 'OS-2026-000039', vehicleId: 'v-207', vehicleCode: '20004', vehiclePlate: 'EBS1A04', status: 'OPEN', estimatedCompletionAt: iso(5.5 * H), isOverdue: false, minutesToReturn: 330, coveredByDemandId: null },
  ];
}

const now = new Date();
const monthIso = (offset: number) => new Date(now.getFullYear(), now.getMonth() - offset, 1).toISOString();
const MKBF_HIST = [6_120, 6_480, 6_840, 7_120, 6_590, 7_880, 8_210, 8_420, 8_050, 8_600, 8_930, 8_420];
const history = MKBF_HIST.map((mkbf, i) => ({
  month: monthIso(MKBF_HIST.length - 1 - i),
  values: {
    MKBF: mkbf,
    FLEET_AVAILABILITY: 0.84 + ((i * 7) % 9) / 100,
    FIELD_RESOLUTION: 0.48 + ((i * 5) % 7) / 50,
    INTERNAL_REWORK: 0.04 + ((i * 3) % 5) / 100,
    PREVENTIVE_ADHERENCE: 0.7 + ((i * 11) % 9) / 40,
    ADOPTION: Math.min(0.98, 0.55 + i * 0.035),
    TRIAGE_SLA: 600 + ((i * 13) % 7) * 60,
  },
}));

const specialtyIds: Record<string, string> = { MEC: 'sp-1', ELE: 'sp-2', PNE: 'sp-3', AC: 'sp-4' };
const specialtyNames: Record<string, string> = { 'sp-1': 'Mecânica', 'sp-2': 'Elétrica', 'sp-3': 'Pneus', 'sp-4': 'Ar-condicionado' };
const task = (id: string, code: string, description: string, sp: string, min: number): PlanTaskRow => ({ id, code, description, specialtyId: specialtyIds[sp]!, specialtyName: specialtyNames[specialtyIds[sp]!]!, estimatedMinutes: min , section: null, equipmentCondition: null, tools: [], materials: [] });
const plansTree: PlanTree[] = [
  {
    id: 'plan-1', code: 'PLAN-DIESEL', name: 'Plano preventivo — frota diesel', technology: 'DIESEL', manufacturer: null, vehicleModel: null, version: 1, controlledDocument: 'IT.MAN-01', effectiveFrom: '2026-01-01T00:00:00.000Z', isActive: true,
    packages: [
      { id: 'pkg-1', code: 'P1', name: 'Revisão de 7.500 km', intervalKm: 7500, toleranceKm: 500, toleranceBelowKm: null, offsetKm: 0, periodDays: null, kitAuto: false, estimatedMinutes: 210,
        tasks: [task('t-1', 'T01', 'Troca de óleo e filtro do motor', 'MEC', 60), task('t-2', 'T02', 'Filtro de ar', 'MEC', 20), task('t-3', 'T03', 'Filtro de combustível', 'MEC', 25), task('t-4', 'T04', 'Inspeção de freios e cuícas', 'PNE', 45), task('t-5', 'T05', 'Verificação do sistema de carga', 'ELE', 30), task('t-6', 'T06', 'Lubrificação de articulações', 'MEC', 30)],
        kit: { id: 'kit-1', code: 'KIT-P1', name: 'Kit 7.500 km diesel', version: 1, isActive: true, items: [
          { materialId: 'm-5', materialCode: 'OLEO-15W40', materialDescription: 'Óleo motor 15W40', unit: 'L', quantity: 28 },
          { materialId: 'm-7', materialCode: 'FIL-OL-01', materialDescription: 'Filtro de óleo', unit: 'un', quantity: 1 },
          { materialId: 'm-2', materialCode: 'FIL-AR-01', materialDescription: 'Filtro de ar motor', unit: 'un', quantity: 1 },
        ] } },
      { id: 'pkg-2', code: 'P2', name: 'Revisão de 15.000 km', intervalKm: 15000, toleranceKm: 500, toleranceBelowKm: null, offsetKm: 0, periodDays: null, kitAuto: false, estimatedMinutes: 300,
        tasks: [task('t-7', 'T01', 'Troca de óleo e filtro do motor', 'MEC', 60), task('t-8', 'T02', 'Filtros de ar, combustível e cabine', 'MEC', 45), task('t-9', 'T03', 'Inspeção completa de freios', 'PNE', 90), task('t-10', 'T04', 'Sistema de carga e baterias', 'ELE', 45), task('t-11', 'T05', 'Ar-condicionado: carga e filtros', 'AC', 60)],
        kit: null },
    ],
  },
  {
    id: 'plan-2', code: 'PLAN-EBUS', name: 'Plano preventivo — eBUS', technology: 'EBUS', manufacturer: null, vehicleModel: null, version: 1, controlledDocument: 'IT.MAN-54', effectiveFrom: '2026-01-01T00:00:00.000Z', isActive: true,
    packages: [
      { id: 'pkg-3', code: 'E1', name: 'Revisão de 10.000 km', intervalKm: 10000, toleranceKm: 500, toleranceBelowKm: null, offsetKm: 0, periodDays: null, kitAuto: false, estimatedMinutes: 145,
        tasks: [task('t-12', 'T01', 'Inspeção do pack de baterias', 'ELE', 60), task('t-13', 'T02', 'Torque das conexões de alta tensão', 'ELE', 40), task('t-14', 'T03', 'Inspeção de freios regenerativos', 'PNE', 45)],
        kit: { id: 'kit-3', code: 'KIT-E1', name: 'Kit 10.000 km eBUS', version: 1, isActive: true, items: [{ materialId: 'm-8', materialCode: 'FIL-INV-01', materialDescription: 'Filtro de ar do inversor', unit: 'un', quantity: 1 }] } },
    ],
  },
];
const materialRows = [
  { id: 'm-1', code: 'CUI-FR-DT', description: 'Cuíca de freio dianteira 24"', unit: 'un', isSerialized: true, isActive: true, kitCount: 0 },
  { id: 'm-2', code: 'FIL-AR-01', description: 'Filtro de ar motor', unit: 'un', isSerialized: false, isActive: true, kitCount: 1 },
  { id: 'm-3', code: 'VAL-APU-01', description: 'Válvula APU', unit: 'un', isSerialized: true, isActive: true, kitCount: 0 },
  { id: 'm-4', code: 'ALT-24V', description: 'Alternador 24V 110A', unit: 'un', isSerialized: true, isActive: true, kitCount: 0 },
  { id: 'm-5', code: 'OLEO-15W40', description: 'Óleo motor 15W40', unit: 'L', isSerialized: false, isActive: true, kitCount: 1 },
  { id: 'm-6', code: 'CORR-ALT', description: 'Correia do alternador', unit: 'un', isSerialized: false, isActive: true, kitCount: 0 },
  { id: 'm-7', code: 'FIL-OL-01', description: 'Filtro de óleo', unit: 'un', isSerialized: false, isActive: true, kitCount: 1 },
  { id: 'm-8', code: 'FIL-INV-01', description: 'Filtro de ar do inversor', unit: 'un', isSerialized: false, isActive: true, kitCount: 1 },
  { id: 'm-9', code: 'PAST-FR-01', description: 'Pastilha de freio (jogo)', unit: 'jg', isSerialized: false, isActive: false, kitCount: 0 },
];

const technicians: TechnicianRow[] = [
  { id: 'tec-1', registration: '04521', name: 'Carlos Henrique Souza', specialtyId: 'sp-1', specialtyCode: 'MEC', specialtyName: 'Mecânica', technologies: ['DIESEL'], level: 3, isInspector: true, isActive: true, userId: null, openTasks: 1, trainings: 2, trainingsExpiring: 0, missingHighVoltage: false },
  { id: 'tec-2', registration: '05110', name: 'Edson Luiz Ferreira', specialtyId: 'sp-2', specialtyCode: 'ELE', specialtyName: 'Elétrica', technologies: ['DIESEL', 'EBUS'], level: 2, isInspector: false, isActive: true, userId: null, openTasks: 0, trainings: 1, trainingsExpiring: 1, missingHighVoltage: false },
];

const dailyBoard: DailyBoard = {
  date: new Date().toISOString(),
  mkbf: { last30: 5820, previous30: 5410, kmLast30: 2_250_000, returnsLast30: 386 },
  availability: { now: 0.92, last7: 0.9, target: 0.93 },
  rework: { rateLast30: 0.06, inspectionsLast30: 120, rejectionsLast30: 7 },
  lostTrips: { yesterday: 1, last7: 4, last30: 11, note: 'janelas de reposição vencidas (RF-29) — proxy até a Operação apurar viagens perdidas' },
  workOrders: { open: 28, overdue: 3, openedYesterday: 14, releasedYesterday: 12, waitingPart: 4, inQueue: 7 },
  events: { yesterday: 13, last7: 92, avgPerDay7: 13.1 },
  dailyChecks: { fleet: 5, checked: 3, nok: 1 },
  topFailures7d: [{ key: 'AC-CLI-01', description: 'Ar-condicionado sem refrigeração', count: 21 }, { key: 'CAR-POR-01', description: 'Porta não fecha completamente', count: 15 }],
  repeatVehicles30d: [{ vehicleId: 'v-1', vehicleCode: '10003', count: 3, lastAt: new Date().toISOString() }],
  staleOdometer: 1,
  auditsOverdue: 3,
  kanbanBelow: 2,
  componentsOverLife: 1,
  maintenanceRecords: null,
  trips: null,
};
const dailyChecks: DailyCheckRow[] = [];

const suppliers: SupplierRow[] = [
  { id: 'sup-1', name: 'Mann Filter (distribuidor)', cnpj: null, contact: null, claimSlaDays: 15, isActive: true, materials: 4, rejections90d: 1, claimsOpen: 0 },
  { id: 'sup-2', name: 'Gardinotec', cnpj: null, contact: null, claimSlaDays: 30, isActive: true, materials: 2, rejections90d: 0, claimsOpen: 0 },
];
const partInspections: PartInspectionRow[] = [];

const audits: AuditRow[] = [];
const componentRows: ComponentRow[] = [
  { id: 'cp-1', vehicleId: 'v-1', vehicleCode: '82006', technology: 'DIESEL', kind: 'COMPRESSOR', kindLabel: 'Compressor de ar', serialNumber: 'COM-82006311', installedAt: new Date(Date.now() - 700 * 86_400_000).toISOString(), installedAtKm: 210_000, expectedLifeKm: 300_000, currentKm: 528_000, usedKm: 318_000, lifePct: 106, remainingKm: -18_000, daysToLife: null, status: 'OVER', installReason: 'FALHA', note: null, previousLifeKm: 212_000 },
  { id: 'cp-2', vehicleId: 'v-2', vehicleCode: '91004', technology: 'EBUS', kind: 'COMPRESSOR', kindLabel: 'Compressor de ar', serialNumber: null, installedAt: new Date(Date.now() - 500 * 86_400_000).toISOString(), installedAtKm: 40_000, expectedLifeKm: 300_000, currentKm: 304_000, usedKm: 264_000, lifePct: 88, remainingKm: 36_000, daysToLife: 150, status: 'NEAR', installReason: 'INICIAL', note: null, previousLifeKm: null },
];
const auditStatus = (kind: AuditKind): AuditAreaStatus[] => AUDIT_AREAS.map((area) => { const last = audits.find((a) => a.kind === kind && a.area === area); return { area, kind, lastScore: last?.score ?? null, previousScore: null, lastAt: last?.auditedAt ?? null, nextDueAt: last?.nextDueAt ?? null, isOverdue: !last }; });

export const r2Handlers = [
  http.get('*/api/components/summary', () => HttpResponse.json({ tracked: componentRows.length, over: 1, near: 1, byKind: [{ kind: 'COMPRESSOR', label: 'Compressor de ar', expectedLifeKm: 300_000, active: 2, over: 1, near: 1, removals: 1, failures: 1, avgLifeAtRemovalKm: 212_000 }] })),
  http.get('*/api/components', () => HttpResponse.json(componentRows)),
  http.post('*/api/components', () => HttpResponse.json(componentRows, { status: 201 })),
  http.get('*/api/audits/summary', () => HttpResponse.json({ fiveS: auditStatus('FIVE_S'), compliance: auditStatus('COMPLIANCE'), averageFiveS: null, averageCompliance: null, overdue: 14 - audits.length })),
  http.get('*/api/audits', () => HttpResponse.json(audits)),
  http.post('*/api/audits', async ({ request }) => {
    const b = (await request.json()) as { kind: AuditKind; area: AuditRow['area']; items: { key: string; score: number; note?: string }[]; actions?: string };
    const max = b.kind === 'FIVE_S' ? 4 : 1;
    const score = Math.round((b.items.reduce((s, i) => s + i.score, 0) / (b.items.length * max)) * 100);
    const row: AuditRow = { id: `au-${Date.now()}`, kind: b.kind, area: b.area, auditedAt: new Date().toISOString(), auditorName: 'Administrador', score, items: b.items.map((i) => ({ key: i.key, label: i.key, score: i.score, max, note: i.note ?? null })), actions: b.actions ?? null, nextDueAt: new Date(Date.now() + (b.kind === 'FIVE_S' ? 30 : 90) * 86_400_000).toISOString() };
    audits.unshift(row);
    return HttpResponse.json(row, { status: 201 });
  }),
  http.get('*/api/technicians/:id/trainings', () => HttpResponse.json([])),
  http.post('*/api/technicians/:id/trainings', () => HttpResponse.json([])),
  http.delete('*/api/technicians/:id/trainings/:tid', () => HttpResponse.json([])),
  http.get('*/api/suppliers', () => HttpResponse.json(suppliers)),
  http.post('*/api/suppliers', async ({ request }) => { const b = (await request.json()) as Partial<SupplierRow>; const row: SupplierRow = { id: `sup-${Date.now()}`, name: b.name ?? '', cnpj: b.cnpj ?? null, contact: b.contact ?? null, claimSlaDays: b.claimSlaDays ?? null, isActive: true, materials: 0, rejections90d: 0, claimsOpen: 0 }; suppliers.push(row); return HttpResponse.json(row, { status: 201 }); }),
  http.patch('*/api/suppliers/:id', async ({ request, params }) => { const row = suppliers.find((s) => s.id === params.id); if (row) Object.assign(row, await request.json()); return HttpResponse.json(row ?? suppliers[0]); }),
  http.get('*/api/quality/part-inspections', () => HttpResponse.json(partInspections)),
  http.get('*/api/quality/summary', () => HttpResponse.json({ inspected90d: partInspections.length, rejected90d: partInspections.filter((p) => p.result === 'REJECTED').length, warrantyOpen: 0, bySupplier: suppliers.map((s) => ({ supplierId: s.id, supplierName: s.name, inspected: 0, rejected: s.rejections90d, claimsOpen: 0 })), byReason: [] })),
  http.post('*/api/quality/part-inspections', async ({ request }) => { const b = (await request.json()) as Partial<PartInspectionRow>; const row: PartInspectionRow = { id: `pi-${Date.now()}`, materialId: b.materialId ?? 'm-1', materialCode: 'FIL-OL-01', materialDescription: 'Filtro de óleo', supplierId: b.supplierId ?? null, supplierName: suppliers.find((s) => s.id === b.supplierId)?.name ?? null, workOrderId: null, workOrderCode: null, vehicleCode: null, serialNumber: b.serialNumber ?? null, quantity: Number(b.quantity ?? 1), result: b.result ?? 'REJECTED', reason: b.reason ?? 'OUTRO', kmInService: b.kmInService ?? null, underWarranty: Boolean(b.underWarranty), claimStatus: b.claimStatus ?? 'NONE', note: b.note ?? null, inspectedByName: 'Administrador', inspectedAt: new Date().toISOString() }; partInspections.unshift(row); return HttpResponse.json(row, { status: 201 }); }),
  http.patch('*/api/quality/part-inspections/:id', async ({ request, params }) => { const row = partInspections.find((p) => p.id === params.id); if (row) Object.assign(row, await request.json()); return HttpResponse.json(row ?? partInspections[0]); }),
  http.get('*/api/metrics/daily', () => HttpResponse.json(dailyBoard)),
  http.get('*/api/daily-checks/summary', () => HttpResponse.json({ date: new Date().toISOString().slice(0, 10), fleet: 5, checked: dailyChecks.length, ok: dailyChecks.filter((c) => c.result === 'OK').length, nok: dailyChecks.filter((c) => c.result === 'NOK').length, pending: Math.max(0, 5 - dailyChecks.length) })),
  http.get('*/api/daily-checks/template', () => HttpResponse.json(DAILY_CHECK_ITEMS)),
  http.get('*/api/daily-checks', () => HttpResponse.json(dailyChecks)),
  http.post('*/api/daily-checks', async ({ request }) => {
    const body = (await request.json()) as { vehicleId: string; items: { key: string; ok: boolean; note?: string }[]; odometerKm?: number; note?: string };
    const nok = body.items.filter((i) => !i.ok);
    const row: DailyCheckRow = { id: `dc-${Date.now()}`, vehicleId: body.vehicleId, vehicleCode: '10001', vehiclePlate: 'ABC1D23', technology: 'DIESEL', checkedAt: new Date().toISOString(), checkedByName: 'Administrador', operatorName: null, odometerKm: body.odometerKm ?? null, result: nok.length ? 'NOK' : 'OK', nokItems: nok.map((i) => ({ key: i.key, label: DAILY_CHECK_ITEMS.find((d) => d.key === i.key)?.label ?? i.key, note: i.note ?? null })), note: body.note ?? null, eventId: nok.length ? 'ev-1' : null, eventCode: nok.length ? 'EV-2026-000900' : null };
    dailyChecks.unshift(row);
    return HttpResponse.json(row, { status: 201 });
  }),
  http.get('*/api/technicians', () => HttpResponse.json(technicians)),
  http.post('*/api/technicians', async ({ request }) => {
    const body = (await request.json()) as Partial<TechnicianRow>;
    const row: TechnicianRow = { id: `tec-${Date.now()}`, registration: body.registration ?? '', name: body.name ?? '', specialtyId: body.specialtyId ?? 'sp-1', specialtyCode: 'MEC', specialtyName: specialtyNames[body.specialtyId ?? 'sp-1'] ?? 'Mecânica', technologies: body.technologies ?? ['DIESEL'], level: (body.level ?? 1) as TechnicianRow['level'], isInspector: Boolean(body.isInspector), isActive: true, userId: null, openTasks: 0, trainings: 0, trainingsExpiring: 0, missingHighVoltage: false };
    technicians.push(row);
    return HttpResponse.json(row, { status: 201 });
  }),
  http.patch('*/api/technicians/:id', async ({ request, params }) => {
    const row = technicians.find((t) => t.id === params.id);
    if (row) Object.assign(row, await request.json());
    return HttpResponse.json(row ?? technicians[0]);
  }),
  http.get('*/api/plans/catalog-kits', () => HttpResponse.json([])),
  http.post('*/api/plans/catalog-items/:id/kit', async ({ request, params }) => {
    const body = (await request.json()) as { code: string; name: string; items: { materialId: string; quantity: number }[] };
    return HttpResponse.json({ id: `ck-${Date.now()}`, code: body.code, name: body.name, version: 1, isActive: true, catalogItemId: params.id, items: [] }, { status: 201 });
  }),
  http.post('*/api/plans/tasks/:id/tools', () => HttpResponse.json([])),
  http.delete('*/api/plans/tasks/:id/tools/:toolId', () => HttpResponse.json([])),
  http.get('*/api/metrics/history', () => HttpResponse.json(history)),
  http.post('*/api/metrics/snapshot', () => new HttpResponse(null, { status: 204 })),
  http.get('*/api/plans/materials', () => HttpResponse.json(materialRows)),
  http.post('*/api/plans/materials', async ({ request }) => {
    const body = (await request.json()) as { code: string; description: string; unit: string; isSerialized: boolean };
    const row = { id: `m-${Date.now()}`, ...body, isActive: true, kitCount: 0 };
    materialRows.push(row);
    return HttpResponse.json(row, { status: 201 });
  }),
  http.patch('*/api/plans/materials/:id', async ({ request, params }) => {
    const row = materialRows.find((m) => m.id === params.id);
    if (row) Object.assign(row, await request.json());
    return HttpResponse.json(row ?? materialRows[0]);
  }),
  http.get('*/api/plans', () => HttpResponse.json(plansTree)),
  http.post('*/api/plans', async ({ request }) => {
    const body = (await request.json()) as { code: string; name: string; technology: 'DIESEL' | 'EBUS'; controlledDocument?: string };
    plansTree.push({ id: `plan-${Date.now()}`, code: body.code, name: body.name, technology: body.technology, manufacturer: null, vehicleModel: null, version: 1, controlledDocument: body.controlledDocument ?? null, effectiveFrom: new Date().toISOString(), isActive: true, packages: [] });
    return HttpResponse.json(plansTree[plansTree.length - 1], { status: 201 });
  }),
  http.patch('*/api/plans/:id', async ({ request, params }) => {
    const plan = plansTree.find((p) => p.id === params.id);
    if (plan) Object.assign(plan, await request.json());
    return HttpResponse.json(plan ?? plansTree[0]);
  }),
  http.post('*/api/plans/:id/packages', async ({ request, params }) => {
    const plan = plansTree.find((p) => p.id === params.id);
    const body = (await request.json()) as { code: string; name: string; intervalKm: number; toleranceKm: number };
    const pkg = { id: `pkg-${Date.now()}`, toleranceBelowKm: null, offsetKm: 0, periodDays: null, ...body, estimatedMinutes: 0, tasks: [], kit: null, kitAuto: false };
    plan?.packages.push(pkg);
    return HttpResponse.json(pkg, { status: 201 });
  }),
  http.post('*/api/plans/packages/:id/tasks', async ({ request, params }) => {
    const pkg = plansTree.flatMap((p) => p.packages).find((x) => x.id === params.id);
    const body = (await request.json()) as { code: string; description: string; specialtyId?: string; estimatedMinutes?: number };
    const row = { id: `t-${Date.now()}`, code: body.code, description: body.description, specialtyId: body.specialtyId ?? null, specialtyName: body.specialtyId ? (specialtyNames[body.specialtyId] ?? null) : null, estimatedMinutes: body.estimatedMinutes ?? null, section: null, equipmentCondition: null, tools: [], materials: [] };
    pkg?.tasks.push(row);
    if (pkg) pkg.estimatedMinutes += row.estimatedMinutes ?? 0;
    return HttpResponse.json(row, { status: 201 });
  }),
  http.patch('*/api/plans/tasks/:id', async ({ request, params }) => {
    const row = plansTree.flatMap((p) => p.packages).flatMap((x) => x.tasks).find((t) => t.id === params.id);
    if (row) Object.assign(row, await request.json());
    return HttpResponse.json(row ?? {});
  }),
  http.delete('*/api/plans/tasks/:id', ({ params }) => {
    for (const pkg of plansTree.flatMap((p) => p.packages)) pkg.tasks = pkg.tasks.filter((t) => t.id !== params.id);
    return new HttpResponse(null, { status: 204 });
  }),
  http.post('*/api/plans/packages/:id/kits', async ({ request, params }) => {
    const pkg = plansTree.flatMap((p) => p.packages).find((x) => x.id === params.id);
    const body = (await request.json()) as { code: string; name: string; items: { materialId: string; quantity: number }[] };
    const kit = { id: `kit-${Date.now()}`, code: body.code, name: body.name, version: 1, isActive: true, items: body.items.map((i) => { const m = materialRows.find((x) => x.id === i.materialId)!; return { materialId: i.materialId, materialCode: m.code, materialDescription: m.description, unit: m.unit, quantity: i.quantity }; }) };
    if (pkg) pkg.kit = kit;
    return HttpResponse.json(kit, { status: 201 });
  }),
  http.patch('*/api/plans/kits/:id', async ({ request, params }) => {
    const pkg = plansTree.flatMap((p) => p.packages).find((x) => x.kit?.id === params.id);
    const body = (await request.json()) as { name?: string; items?: { materialId: string; quantity: number }[] };
    if (pkg?.kit) {
      if (body.items) pkg.kit = { ...pkg.kit, id: `kit-${Date.now()}`, version: pkg.kit.version + 1, name: body.name ?? pkg.kit.name, items: body.items.map((i) => { const m = materialRows.find((x) => x.id === i.materialId)!; return { materialId: i.materialId, materialCode: m.code, materialDescription: m.description, unit: m.unit, quantity: i.quantity }; }) };
      else Object.assign(pkg.kit, body);
    }
    return HttpResponse.json(pkg?.kit ?? {});
  }),
  http.get('*/api/scheduling/timeline', () => HttpResponse.json(buildTimeline())),
  http.get('*/api/scheduling/packages', () => HttpResponse.json(packages)),
  http.get('*/api/scheduling/kits', () => HttpResponse.json(kits())),
  http.get('*/api/scheduling/backlog/:vehicleId', ({ params }) => HttpResponse.json(backlog[String(params.vehicleId)] ?? [])),
  http.get('*/api/scheduling', () => HttpResponse.json(schedules.filter((s) => s.status !== ScheduleStatus.DONE && s.status !== ScheduleStatus.CANCELLED))),
  http.get('*/api/scheduling/:id', ({ params }) => HttpResponse.json(detail(String(params.id)))),
  http.post('*/api/scheduling', async ({ request }) => {
    const body = (await request.json()) as { vehicleId: string; targetKm: number; plannedDate?: string; backlogItemIds?: string[] };
    const v = vehicles.find((x) => x.id === body.vehicleId);
    const s: ScheduleSummary = {
      id: `sch-${Date.now()}`, status: ScheduleStatus.PLANNED, vehicleCode: v?.code ?? '?', vehiclePlate: v?.plate ?? '', packageName: 'Revisão de 7.500 km',
      targetKm: body.targetKm, currentKm: v?.currentKm ?? 0, projectedDate: iso(5 * DAY), plannedDate: body.plannedDate ?? null,
      kitReady: false, teamReserved: false, scopeCount: 6 + (body.backlogItemIds?.length ?? 0), rescheduleCount: 0,
    };
    schedules.push(s);
    return HttpResponse.json(detail(s.id), { status: 201 });
  }),
  http.post('*/api/scheduling/:id/reschedule', async ({ params, request }) => {
    const body = (await request.json()) as { toDate: string };
    const s = schedules.find((x) => x.id === params.id);
    if (s) { s.plannedDate = body.toDate; s.kitReady = false; s.teamReserved = false; s.status = ScheduleStatus.PLANNED; s.rescheduleCount += 1; }
    return HttpResponse.json(detail(String(params.id)), { status: 201 });
  }),
  http.post('*/api/scheduling/:id/cancel', async ({ params, request }) => {
    const body = (await request.json()) as { reasonCodeId?: string; note?: string };
    const s = schedules.find((x) => x.id === params.id);
    if (!s) return HttpResponse.json({ message: 'Parada não encontrada' }, { status: 404 });
    if (!body.reasonCodeId) return HttpResponse.json({ message: 'Selecione o motivo' }, { status: 400 });
    if (s.status === ScheduleStatus.CANCELLED) return HttpResponse.json({ message: 'Este agendamento já foi cancelado' }, { status: 400 });
    if (s.status === ScheduleStatus.DONE) return HttpResponse.json({ message: 'Esta parada já foi concluída: não dá mais para cancelar' }, { status: 400 });
    if (s.status === ScheduleStatus.IN_EXECUTION) return HttpResponse.json({ message: 'Esta parada já virou a OS-2026-000101. Para desistir dela, cancele a OS.' }, { status: 400 });
    s.status = ScheduleStatus.CANCELLED; s.kitReady = false; s.teamReserved = false;
    return HttpResponse.json(detail(String(params.id)), { status: 201 });
  }),
  http.post('*/api/scheduling/:id/kit/separate', ({ params }) => {
    const s = schedules.find((x) => x.id === params.id);
    if (s) s.kitReady = true;
    return HttpResponse.json(detail(String(params.id)), { status: 201 });
  }),
  http.post('*/api/scheduling/:id/team', ({ params }) => {
    const s = schedules.find((x) => x.id === params.id);
    if (s) s.teamReserved = true;
    return HttpResponse.json(detail(String(params.id)), { status: 201 });
  }),
  http.post('*/api/scheduling/:id/confirm', ({ params }) => {
    const s = schedules.find((x) => x.id === params.id);
    if (s && s.kitReady && s.teamReserved && s.plannedDate) s.status = ScheduleStatus.CONFIRMED;
    else return HttpResponse.json({ statusCode: 400, code: 'BAD_REQUEST', message: 'Kit ainda não separado pelo Estoque (RF-25); Equipe ainda não reservada pela Manutenção (RF-12)', timestamp: new Date().toISOString(), path: '' }, { status: 400 });
    return HttpResponse.json(detail(String(params.id)), { status: 201 });
  }),
  http.post('*/api/scheduling/:id/start', ({ params }) => {
    const s = schedules.find((x) => x.id === params.id);
    if (s) s.status = ScheduleStatus.IN_EXECUTION;
    return HttpResponse.json(detail(String(params.id)), { status: 201 });
  }),

  http.get('*/api/operations/demands', () => HttpResponse.json(demands.map((d) => ({ ...d, secondsLeft: Math.round((new Date(d.windowEndsAt).getTime() - Date.now()) / 1000) })))),
  http.get('*/api/operations/demands/:id', ({ params }) => HttpResponse.json(demands.find((d) => d.id === params.id) ?? demands[0])),
  http.post('*/api/operations/demands', async ({ request }) => {
    const body = (await request.json()) as { lineCode: string; originVehicleId?: string; windowMinutes?: number };
    const v = vehicles.find((x) => x.id === body.originVehicleId);
    const d: DemandRow = {
      id: `dm-${Date.now()}`, status: ReplacementDemandStatus.OPEN, lineCode: body.lineCode, originVehicleId: body.originVehicleId ?? null, originVehicleCode: v?.code ?? null, originReason: null,
      requestedAt: iso(0), windowEndsAt: iso((body.windowMinutes ?? 40) * 60_000), secondsLeft: (body.windowMinutes ?? 40) * 60, metAt: null, assignment: null, titularReturn: null,
    };
    demands.unshift(d);
    return HttpResponse.json(d, { status: 201 });
  }),
  http.post('*/api/operations/demands/:id/assign', async ({ params, request }) => {
    const body = (await request.json()) as { vehicleId: string; operatorId: string };
    const d = demands.find((x) => x.id === params.id);
    const r = reserves.find((x) => x.vehicleId === body.vehicleId);
    const o = operators.find((x) => x.id === body.operatorId);
    if (d && r && o) {
      if (!o.technologies.includes(r.technology)) {
        return HttpResponse.json({ statusCode: 400, code: 'BAD_REQUEST', message: `${o.name} não tem habilitação vigente para ${r.technology === 'EBUS' ? 'eBUS' : 'diesel'}`, timestamp: new Date().toISOString(), path: '' }, { status: 400 });
      }
      const met = new Date(d.windowEndsAt).getTime() >= Date.now();
      d.status = met ? ReplacementDemandStatus.ASSIGNED : ReplacementDemandStatus.MISSED;
      d.metAt = iso(0);
      d.assignment = { id: `ra-${Date.now()}`, vehicleId: r.vehicleId, vehicleCode: r.vehicleCode, operatorId: o.id, operatorName: o.name, assignedAt: iso(0), returnedAt: null };
    }
    return HttpResponse.json(d ?? demands[0], { status: 201 });
  }),
  http.post('*/api/operations/demands/:id/return', ({ params }) => {
    const d = demands.find((x) => x.id === params.id);
    if (d?.assignment) { d.assignment.returnedAt = iso(0); if (d.status === ReplacementDemandStatus.ASSIGNED) d.status = ReplacementDemandStatus.MET; }
    return HttpResponse.json(d ?? demands[0], { status: 201 });
  }),
  http.post('*/api/operations/demands/:id/cancel', ({ params }) => {
    const d = demands.find((x) => x.id === params.id);
    if (d) d.status = ReplacementDemandStatus.CANCELLED;
    return HttpResponse.json(d ?? demands[0], { status: 201 });
  }),
  http.get('*/api/operations/reserves', () => HttpResponse.json(reserves)),
  http.get('*/api/operations/operators', () => HttpResponse.json(operators)),
  http.get('*/api/operations/operators/for-vehicle/:vehicleId', ({ params }) => {
    const r = reserves.find((x) => x.vehicleId === params.vehicleId);
    const list: OperatorCandidate[] = operators
      .filter((o) => !r || o.technologies.includes(r.technology))
      .map((o) => ({ operatorId: o.id, registration: o.registration, name: o.name, technologies: o.technologies, cnhCategory: o.cnhCategory }));
    return HttpResponse.json(list);
  }),
  http.get('*/api/operations/returns', () => HttpResponse.json(returns())),
];
