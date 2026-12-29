import { http, HttpResponse } from 'msw';
import {
  DowntimeCause,
  EventStatus,
  MaterialRequestStatus,
  PoolComponentStatus,
  QueueStatus,
  ScheduleStatus,
  TaskStatus,
  WorkOrderStatus,
  WorkOrderType,
  scheduleDay,
  type FailureCodeRule,
  type KitQueueItem,
  type KitQueueRow,
  type MaterialQueue,
  type MaterialRequestRow,
  type PoolComponentRow,
  type QueueChangeRow,
  type QueueEntryRow,
  type R1Metrics,
  type KanbanRow,
  type MaintenanceHistoryRow,
  type MaintenanceHistorySummary,
  type ToolRow,
  type WorkOrderDetail,
  type WorkOrderOpeningCheck,
  type WorkOrderSummary,
} from '@app/shared';
import { catalogItems, reasonCodes, vehicles } from './fixtures';
import { buildDashboard, mockDowntime, recentEvents } from './dashboard.mock';

/**
 * Leitura das telas do R1 no modo mock.
 *
 * Cobre o que as telas precisam para renderizar com dados plausíveis. As
 * escritas devolvem sucesso sem mudar estado — a máquina de estados de verdade
 * mora na API e é o que o teste ponta a ponta exercita.
 */

const H = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * H).toISOString();

const specialties = [
  { id: 'sp-1', code: 'MEC', name: 'Mecânica' },
  { id: 'sp-2', code: 'ELE', name: 'Elétrica' },
  { id: 'sp-3', code: 'PNE', name: 'Pneus' },
  { id: 'sp-4', code: 'AC', name: 'Ar-condicionado' },
];

const queue: QueueEntryRow[] = [
  { id: 'q-1', position: 1, criticality: 100, isFastTrack: true, status: QueueStatus.IN_SERVICE, vehicleId: vehicles[1]!.id, vehicleCode: '10002', vehiclePlate: 'ABC1D24', vehicleModel: null, vehicleTechnology: 'DIESEL', vehicleClass: null, vehicleStatus: 'IN_MAINTENANCE', eventId: 'ev-EV-2026-000141', eventCode: 'EV-2026-000141', failureDescription: 'Válvula APU com vazamento', isSafety: true, workOrderId: 'wo-1', workOrderCode: 'OS-2026-000041', workOrderType: 'CORRECTIVE', enteredAt: ago(4.2), startedAt: ago(3.8), estimatedCompletionAt: new Date(Date.now() + 1.5 * H).toISOString(), estimatedRepairMinutes: 120, waitingHours: 4.2, isManual: false, stage: { key: 'IN_PROGRESS', label: 'Em execução', detail: '0 de 1 serviço pronto', tone: 'info', owner: 'Mecânico', action: 'concluir o serviço' }, tasks: [{ id: 't-1', description: 'Trocar a válvula da APU', specialtyName: 'Mecânica', status: 'IN_PROGRESS', isRework: false, technicianName: 'Dario', startedAt: ago(1.2) }], recentCorrectives: 2, repeatsSameSystem: true },
  { id: 'q-2', position: 1, criticality: 100, isFastTrack: true, status: QueueStatus.WAITING, vehicleId: vehicles[2]!.id, vehicleCode: '10003', vehiclePlate: 'ABC1D25', vehicleModel: null, vehicleTechnology: 'DIESEL', vehicleClass: null, vehicleStatus: 'IN_MAINTENANCE', eventId: 'ev-EV-2026-000142', eventCode: 'EV-2026-000142', failureDescription: 'Cuíca de freio inoperante', isSafety: true, workOrderId: 'wo-2', workOrderCode: 'OS-2026-000040', workOrderType: 'CORRECTIVE', enteredAt: ago(31.5), startedAt: null, estimatedCompletionAt: new Date(Date.now() + 4 * H).toISOString(), estimatedRepairMinutes: 150, waitingHours: 31.5, isManual: false, stage: null, tasks: [], recentCorrectives: 1, repeatsSameSystem: false },
  { id: 'q-3', position: 2, criticality: 30, isFastTrack: false, status: QueueStatus.WAITING, vehicleId: 'v-207', vehicleCode: '20004', vehiclePlate: 'EBS1A04', vehicleModel: null, vehicleTechnology: 'EBUS', vehicleClass: null, vehicleStatus: 'IN_MAINTENANCE', eventId: 'ev-x', eventCode: 'EV-2026-000137', failureDescription: 'Porta não fecha completamente', isSafety: true, workOrderId: 'wo-3', workOrderCode: 'OS-2026-000039', workOrderType: 'CORRECTIVE', enteredAt: ago(3.1), startedAt: null, estimatedCompletionAt: new Date(Date.now() + 5.5 * H).toISOString(), estimatedRepairMinutes: 90, waitingHours: 3.1, isManual: false, stage: null, tasks: [], recentCorrectives: 1, repeatsSameSystem: false },
];

const queueHistory: QueueChangeRow[] = [
  { id: 'qc-1', fromPosition: null, toPosition: 1, reasonCode: 'SISTEMA', reasonDescription: 'Priorização automática do sistema (fast-track do catálogo)', actorName: null, isSystemGenerated: true, note: 'Fast-track automático por flag do catálogo', createdAt: ago(31.5) },
  { id: 'qc-2', fromPosition: 2, toPosition: 1, reasonCode: 'SEG', reasonDescription: 'Risco de segurança', actorName: 'Analista PCM', isSystemGenerated: false, note: 'Falha de freio — não pode esperar', createdAt: ago(20) },
];

function workOrder(id: string): WorkOrderDetail {
  const isFirst = id === 'wo-1';
  const v = isFirst ? vehicles[1]! : vehicles[2]!;
  return {
    id,
    code: isFirst ? 'OS-2026-000041' : 'OS-2026-000040',
    type: WorkOrderType.CORRECTIVE,
    status: isFirst ? WorkOrderStatus.IN_PROGRESS : WorkOrderStatus.WAITING_PART,
    vehicleId: v.id,
    vehicleCode: v.code,
    vehiclePlate: v.plate,
    vehicleClass: v.vehicleClass ?? null,
    technology: v.technology,
    reason: isFirst ? 'Válvula APU com vazamento' : 'Cuíca de freio inoperante',
    eventId: isFirst ? 'ev-EV-2026-000141' : 'ev-EV-2026-000142',
    eventCode: isFirst ? 'EV-2026-000141' : 'EV-2026-000142',
    eventFailure: null,
    openedAt: ago(isFirst ? 4.2 : 31.5),
    estimatedCompletionAt: new Date(Date.now() + (isFirst ? 1.5 : -6) * H).toISOString(),
    signalledAt: null,
    isManual: false,
    cancelledAt: null,
    cancelReason: null,
    entry: null,
    awaitingSiblings: [],
    origin: null,
    linked: [],
    techClosedAt: null,
    releasedAt: null,
    releasedByName: null,
    jbWorkOrderNumber: isFirst ? 'OS-EXT-88213' : null,
    execution: 'INTERNAL',
    supplierName: null,
    correctiveKit: null,
    downtimeMinutes: isFirst ? 252 : 1_890,
    isOverdue: !isFirst,
    tasks: [
      {
        id: `${id}-t1`, code: 'S01', number: `${isFirst ? 'OS-2026-000041' : 'OS-2026-000040'}/01`, description: isFirst ? 'Substituir válvula APU' : 'Substituir cuíca de freio dianteira', specialtyId: 'sp-3', specialtyName: 'Pneus',
        status: isFirst ? TaskStatus.IN_PROGRESS : TaskStatus.BLOCKED_BY_MATERIAL, assignedToId: null, assignedToName: 'Mecânico de turno', technicianId: null, technicianName: null,
        startedAt: ago(isFirst ? 3.5 : 30), finishedAt: null, confirmedCatalogItemId: null, confirmedCause: null, confirmedFailureCode: null, confirmedFailureLabel: null, reopenedCount: 0,
        checklist: [
          { id: `${id}-c1`, sequence: 1, description: 'Despressurizar o sistema', isChecked: true, checkedAt: ago(3), measurement: null, unit: null },
          { id: `${id}-c2`, sequence: 2, description: 'Substituir o componente', isChecked: isFirst, checkedAt: isFirst ? ago(1) : null, measurement: null, unit: null },
          { id: `${id}-c3`, sequence: 3, description: 'Teste de estanqueidade', isChecked: false, checkedAt: null, measurement: null, unit: 'bar' },
        ],
        openMaterialRequests: isFirst ? 0 : 1,
        pendingWithdrawals: isFirst ? 1 : 0,
        isEventItem: false,
        materials: [],
        lastInspection: null,
      },
      ...(isFirst
        ? [{
            id: `${id}-t2`, code: 'S02', number: 'OS-2026-000041/02', description: 'Verificar sistema de carga', specialtyId: 'sp-2', specialtyName: 'Elétrica',
            status: TaskStatus.APPROVED, assignedToId: null, assignedToName: 'Eletricista', technicianId: null, technicianName: null, startedAt: ago(4), finishedAt: ago(2.2),
            confirmedCatalogItemId: catalogItems[0]!.id, confirmedCause: `${catalogItems[0]!.code} — ${catalogItems[0]!.description}`, confirmedFailureCode: 'NC-030-001', confirmedFailureLabel: 'Não carrega / não pressuriza · Geração e partida', reopenedCount: 1,
            checklist: [], openMaterialRequests: 0, pendingWithdrawals: 0, isEventItem: false, materials: [],
            lastInspection: { result: 'APPROVED' as const, inspectedAt: ago(1.8), note: null, reasonDescription: null, inspectorName: null },
          }]
        : []),
    ],
    breakdown: isFirst
      ? [
          { cause: DowntimeCause.QUEUE, minutes: 24, share: 24 / 252 },
          { cause: DowntimeCause.EXECUTION, minutes: 228, share: 228 / 252 },
        ]
      : [
          { cause: DowntimeCause.QUEUE, minutes: 90, share: 90 / 1890 },
          { cause: DowntimeCause.EXECUTION, minutes: 110, share: 110 / 1890 },
          { cause: DowntimeCause.MATERIAL, minutes: 1690, share: 1690 / 1890 },
        ],
    cleaning: null,
    gates: {
      allTasksSettled: false,
      allInspectionsApproved: false,
      cleaningDone: false,
      canTechClose: false,
      canRelease: false,
      blockingReasons: isFirst
        ? ['1 serviço ainda não concluído: S01', 'A limpeza ainda não foi concluída']
        : ['1 serviço ainda não concluído: S01', 'Há 1 solicitação de material em aberto'],
    },
  };
}

/**
 * OS aberta à mão ("Nova OS"): nasce aguardando entrada — sem previsão, sem
 * relógio e sem fila, o carro segue rodando. `over` é o que a entrada na
 * garagem ou o cancelamento mudam nela. Fica fora de `workOrderList`: a lista
 * do mock é a das OS que seguram carro.
 */
const SIGNALLED_ID = 'wo-3';

function signalledWorkOrder(over: Partial<WorkOrderDetail> = {}): WorkOrderDetail {
  const base = workOrder(SIGNALLED_ID);
  const v = vehicles[3]!;
  return {
    ...base,
    code: 'OS-2026-000042',
    status: WorkOrderStatus.AWAITING_ENTRY,
    vehicleId: v.id,
    vehicleCode: v.code,
    vehiclePlate: v.plate,
    vehicleClass: v.vehicleClass ?? null,
    technology: v.technology,
    reason: 'Verificar baterias e terminais',
    eventId: null,
    eventCode: null,
    openedAt: ago(2),
    signalledAt: ago(2),
    isManual: true,
    estimatedCompletionAt: null,
    entry: { activeWorkOrder: null, blocker: null },
    downtimeMinutes: 0,
    isOverdue: false,
    tasks: [{
      ...base.tasks[0]!, description: 'Verificar baterias e terminais', specialtyId: 'sp-2', specialtyName: 'Elétrica',
      status: TaskStatus.PENDING, assignedToName: null, startedAt: null, checklist: [], openMaterialRequests: 0, pendingWithdrawals: 0,
    }],
    breakdown: [],
    gates: { ...base.gates, blockingReasons: ['1 serviço ainda não concluído: S01'] },
    ...over,
  };
}

const workOrderList: WorkOrderSummary[] = ['wo-1', 'wo-2'].map((id) => {
  const w = workOrder(id);
  return {
    id: w.id, code: w.code, type: w.type, status: w.status, vehicleCode: w.vehicleCode, vehiclePlate: w.vehiclePlate, vehicleClass: w.vehicleClass, technology: w.technology, reason: w.reason,
    openedAt: w.openedAt, estimatedCompletionAt: w.estimatedCompletionAt, downtimeMinutes: w.downtimeMinutes, isManual: w.isManual,
    isOverdue: w.isOverdue, execution: w.execution, supplierName: w.supplierName, taskCount: w.tasks.length, tasksDone: w.tasks.filter((t) => t.status === TaskStatus.APPROVED).length,
    stage: { key: 'IN_PROGRESS', label: 'Em execução', detail: null, tone: 'info', owner: 'Mecânico', action: 'concluir o serviço' },
  };
});

/** Fichas do ERP-JB (histórico importado): registros fechados, sem relógio nem portões. */
const historyVehicles = [
  { id: vehicles[0]!.id, code: '10001', plate: 'ABC1D23' },
  { id: vehicles[1]!.id, code: '10002', plate: 'ABC1D24' },
  { id: vehicles[2]!.id, code: '10003', plate: 'ABC1D25' },
  { id: '00000000-0000-4000-8000-000000009004', code: '10004', plate: 'ABC1D26' },
  { id: '00000000-0000-4000-8000-000000009005', code: '10005', plate: 'ABC1D27' },
];
const historyKindLabels: Record<string, string> = { A: 'Recolhida Anormal', S: 'Socorro', T: 'Troca', G: 'Garagem', PV: 'Preventiva por km', R: 'Recolhida Normal', OF: 'Oficina (sem ficha)', V: 'Valetamento' };
const historyRecord = (
  n: number,
  vehicle: (typeof historyVehicles)[number],
  hoursAgo: number,
  kind: string,
  fields: Partial<MaintenanceHistoryRow>,
): MaintenanceHistoryRow => {
  const materials = fields.materials ?? [];
  return {
    id: `mh-${n}`,
    externalOs: String(880_100 + n),
    ficha: null,
    vehicleId: vehicle.id,
    vehicleCode: vehicle.code,
    vehiclePlate: vehicle.plate,
    openedAt: ago(hoursAgo),
    kind,
    kindLabel: historyKindLabels[kind] ?? kind,
    isPreventive: false,
    isBreakdown: ['A', 'S', 'T'].includes(kind),
    allegedCode: null,
    allegedText: null,
    allegedDetail: null,
    foundCode: null,
    foundText: null,
    actions: null,
    fieldActions: null,
    driverName: null,
    line: null,
    lot: 'E8',
    mechanicReg: null,
    cost: null,
    items: [],
    ...fields,
    materials,
    partsCost: materials.reduce((sum, m) => sum + m.totalCost, 0),
  };
};

const historyRows: MaintenanceHistoryRow[] = [
  historyRecord(1, historyVehicles[1]!, 6, 'A', {
    ficha: '41237', allegedCode: 'FR01', allegedText: 'Freio baixo', allegedDetail: 'Pedal afundando na descida da Av. Brasil', foundCode: '021-004', foundText: 'Vazamento na cuíca dianteira direita', actions: 'Substituída cuíca dianteira direita; teste de estanqueidade OK', driverName: 'J. Pereira', line: '3011-10', mechanicReg: '4471',
    items: [{ componentCode: '021-004', componentLabel: 'Cuíca de freio dianteira', kmAtService: 241_870, kmLimit: null, note: 'Vazamento pela haste' }],
    materials: [{ materialCode: 'CUI-FR-DT', description: 'Cuíca de freio dianteira 24"', quantity: 1, unitCost: 486.9, totalCost: 486.9 }, { materialCode: 'ABR-FR-01', description: 'Abraçadeira de mangueira de ar', quantity: 2, unitCost: 4.75, totalCost: 9.5 }],
  }),
  historyRecord(2, historyVehicles[2]!, 30, 'S', {
    ficha: '41240', allegedCode: 'NP01', allegedText: 'Não pega', allegedDetail: 'Parou no ponto final, painel apagado', foundCode: '030-001', foundText: 'Alternador sem carga', fieldActions: 'Socorro trocou a correia e fez ponte; carro rebocado para a garagem', driverName: 'M. Souza', line: '2290-10', mechanicReg: '4418',
    items: [{ componentCode: '030-001', componentLabel: 'Alternador', kmAtService: 312_045, kmLimit: null, note: null }],
    materials: [{ materialCode: 'CORR-ALT', description: 'Correia do alternador', quantity: 1, unitCost: 92.4, totalCost: 92.4 }],
  }),
  historyRecord(3, historyVehicles[0]!, 52, 'T', {
    ficha: '41251', allegedCode: 'PT02', allegedText: 'Porta não fecha', allegedDetail: 'Porta traseira travando aberta', foundCode: '174-010', foundText: 'Cilindro pneumático da porta traseira com folga', actions: 'Carro trocado em linha; cilindro substituído na garagem', driverName: 'A. Lima', line: '3011-10', mechanicReg: '4471',
    items: [{ componentCode: '174-010', componentLabel: 'Cilindro da porta traseira', kmAtService: 184_320, kmLimit: null, note: null }],
    materials: [{ materialCode: 'CIL-PT-TR', description: 'Cilindro pneumático de porta', quantity: 1, unitCost: 318, totalCost: 318 }],
  }),
  historyRecord(4, historyVehicles[3]!, 75, 'G', {
    ficha: '41262', allegedCode: 'AC03', allegedText: 'Ar-condicionado fraco', foundCode: '171-002', foundText: 'Filtro do evaporador saturado', actions: 'Filtro limpo e gás completado', mechanicReg: '4502',
  }),
  historyRecord(5, historyVehicles[1]!, 24 * 9, 'PV', {
    isPreventive: true, allegedText: 'Preventiva por km', foundText: 'Revisão de 240.000 km', actions: 'Troca de óleo e filtros; regulagem de freios', mechanicReg: '4418',
    items: [
      { componentCode: '011-001', componentLabel: 'Óleo do motor', kmAtService: 240_010, kmLimit: 260_000, note: null },
      { componentCode: '011-002', componentLabel: 'Filtro de óleo', kmAtService: 240_010, kmLimit: 260_000, note: null },
      { componentCode: '021-000', componentLabel: 'Regulagem de freios', kmAtService: 240_010, kmLimit: 250_000, note: 'Lonas em 40%' },
    ],
    materials: [{ materialCode: 'OLEO-15W40', description: 'Óleo motor 15W40', quantity: 28, unitCost: 21.9, totalCost: 613.2 }, { materialCode: 'FIL-OL-01', description: 'Filtro de óleo', quantity: 1, unitCost: 68.5, totalCost: 68.5 }],
  }),
  historyRecord(6, historyVehicles[4]!, 24 * 12, 'R', {
    ficha: '41280', allegedCode: 'LM01', allegedText: 'Lâmpada de freio queimada', foundText: 'Lâmpada traseira direita queimada', actions: 'Lâmpada substituída ao recolher', driverName: 'C. Ramos', line: '2290-10', mechanicReg: '4502',
    materials: [{ materialCode: 'LAMP-21W', description: 'Lâmpada 24V 21W', quantity: 1, unitCost: 6.3, totalCost: 6.3 }],
  }),
  historyRecord(7, historyVehicles[2]!, 24 * 15, 'OF', {
    foundText: 'Ajuste de folga do volante', actions: 'Caixa de direção regulada na oficina', mechanicReg: '4471',
  }),
  historyRecord(8, historyVehicles[3]!, 24 * 20, 'V', {
    ficha: '41301', allegedText: 'Inspeção na valeta', foundText: 'Bucha da barra estabilizadora gasta', actions: 'Buchas substituídas', mechanicReg: '4418',
    items: [{ componentCode: '033-004', componentLabel: 'Bucha da barra estabilizadora', kmAtService: 61_200, kmLimit: null, note: null }],
    materials: [{ materialCode: 'BUCH-EST', description: 'Bucha da barra estabilizadora', quantity: 2, unitCost: 38.9, totalCost: 77.8 }],
  }),
];

const historyText = (r: MaintenanceHistoryRow) => [r.externalOs, r.ficha, r.vehicleCode, r.vehiclePlate, r.allegedText, r.allegedDetail, r.foundText, r.actions, r.fieldActions].filter(Boolean).join(' ').toLowerCase();

const filterHistory = (url: URL): MaintenanceHistoryRow[] => {
  const search = (url.searchParams.get('search') ?? '').trim().toLowerCase();
  const kind = url.searchParams.get('kind') ?? '';
  const from = url.searchParams.get('from') ?? '';
  const to = url.searchParams.get('to') ?? '';
  const onlyBreakdowns = url.searchParams.get('onlyBreakdowns') === 'true';
  const onlyPreventive = url.searchParams.get('onlyPreventive') === 'true';
  return historyRows
    .filter((r) => !search || historyText(r).includes(search))
    .filter((r) => !kind || r.kind === kind)
    .filter((r) => !from || r.openedAt.slice(0, 10) >= from)
    .filter((r) => !to || r.openedAt.slice(0, 10) <= to)
    .filter((r) => !onlyBreakdowns || r.isBreakdown)
    .filter((r) => !onlyPreventive || r.isPreventive);
};

const historySummaryOf = (rows: MaintenanceHistoryRow[]): MaintenanceHistorySummary => {
  const byKind = new Map<string, number>();
  for (const r of rows) byKind.set(r.kind, (byKind.get(r.kind) ?? 0) + 1);
  const dates = rows.map((r) => r.openedAt).sort();
  return {
    total: rows.length,
    breakdowns: rows.filter((r) => r.isBreakdown).length,
    preventive: rows.filter((r) => r.isPreventive).length,
    partsCost: rows.reduce((sum, r) => sum + r.partsCost, 0),
    firstAt: dates[0] ?? null,
    lastAt: dates[dates.length - 1] ?? null,
    kinds: [...byKind.entries()].map(([kind, count]) => ({ kind, label: historyKindLabels[kind] ?? kind, count })).sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind)),
  };
};
const historySummary: MaintenanceHistorySummary = historySummaryOf(historyRows);

const materialRequests: MaterialRequestRow[] = [
  { id: 'mr-1', status: MaterialRequestStatus.WAITING_PART, materialId: 'm-1', materialCode: 'CUI-FR-DT', materialDescription: 'Cuíca de freio dianteira 24"', isSerialized: true, quantity: 1, blocksTask: true, stockQty: 0, availableQty: 0, serialNumber: null, workOrderId: 'wo-2', workOrderCode: 'OS-2026-000040', workOrderType: 'CORRECTIVE', workOrderTaskId: 'wo-2-t1', taskNumber: 'OS-2026-000040/01', taskDescription: 'Substituir cuíca de freio dianteira', vehicleCode: '10003', eventId: null, eventCode: null, requestedAt: ago(30), requestedByName: null, technicianName: null, separatedAt: null, deliveredAt: null, receivedByName: null, partWaiting: { reasonDescription: 'Aguardando compra', expectedAt: ago(20), isOverdue: true, escalatedAt: ago(2), arrivedAt: null } },
  { id: 'mr-2', status: MaterialRequestStatus.REQUESTED, materialId: 'm-2', materialCode: 'FIL-AR-01', materialDescription: 'Filtro de ar motor', isSerialized: false, quantity: 2, blocksTask: false, stockQty: 4, availableQty: 4, serialNumber: null, workOrderId: 'wo-1', workOrderCode: 'OS-2026-000041', workOrderType: 'CORRECTIVE', workOrderTaskId: 'wo-1-t1', taskNumber: 'OS-2026-000041/01', taskDescription: 'Substituir válvula APU', vehicleCode: '10002', eventId: null, eventCode: null, requestedAt: ago(1.2), requestedByName: null, technicianName: null, separatedAt: null, deliveredAt: null, receivedByName: null, partWaiting: null },
  { id: 'mr-3', status: MaterialRequestStatus.SEPARATED, materialId: 'm-3', materialCode: 'VAL-APU-01', materialDescription: 'Válvula APU', isSerialized: true, quantity: 1, blocksTask: true, stockQty: 1, availableQty: 1, serialNumber: 'APU-77812', workOrderId: 'wo-1', workOrderCode: 'OS-2026-000041', workOrderType: 'CORRECTIVE', workOrderTaskId: 'wo-1-t1', taskNumber: 'OS-2026-000041/01', taskDescription: 'Substituir válvula APU', vehicleCode: '10002', eventId: null, eventCode: null, requestedAt: ago(3.9), requestedByName: null, technicianName: null, separatedAt: ago(2.5), deliveredAt: null, receivedByName: null, partWaiting: null },
];

/**
 * Só na fila do balcão: um pedido de preventiva, um da triagem já separado (aguarda a OS), para a linha do tipo ter os
 * quatro casos, e um com saldo parcial (pediu 5, há 4): "Entregar 4 agora" entrega o que tem e cria a linha do restante.
 * O último aguarda uma peça que tem compra a caminho: o próximo passo dele é "Compra chegou", não "Peça chegou".
 */
const queueOnlyRequests: MaterialRequestRow[] = [
  { id: 'mr-6', status: MaterialRequestStatus.REQUESTED, materialId: 'm-7', materialCode: 'LONA-TR', materialDescription: 'Lona de freio traseira', isSerialized: false, quantity: 5, blocksTask: true, stockQty: 4, availableQty: 4, serialNumber: null, workOrderId: 'wo-2', workOrderCode: 'OS-2026-000040', workOrderType: 'CORRECTIVE', workOrderTaskId: 'wo-2-t1', taskNumber: 'OS-2026-000040/01', taskDescription: 'Substituir lonas de freio traseiras', vehicleCode: '10003', eventId: null, eventCode: null, requestedAt: ago(2.2), requestedByName: 'Paula Reis', technicianName: 'Carlos Souza', separatedAt: null, deliveredAt: null, receivedByName: null, partWaiting: null, partial: null },
  { id: 'mr-4', status: MaterialRequestStatus.REQUESTED, materialId: 'm-5', materialCode: 'PAL-LIM-01', materialDescription: 'Palheta do limpador', isSerialized: false, quantity: 2, blocksTask: true, stockQty: 14, availableQty: 14, serialNumber: null, workOrderId: 'wo-5', workOrderCode: 'OS-2026-000043', workOrderType: 'PREVENTIVE', workOrderTaskId: 'wo-5-t1', taskNumber: 'OS-2026-000043/01', taskDescription: 'Trocar palhetas do limpador', vehicleCode: '20002', eventId: null, eventCode: null, requestedAt: ago(0.4), requestedByName: null, technicianName: 'Bruno Lima', separatedAt: null, deliveredAt: null, receivedByName: null, partWaiting: null },
  { id: 'mr-5', status: MaterialRequestStatus.SEPARATED, materialId: 'm-6', materialCode: 'LAMP-H7', materialDescription: 'Lâmpada do farol H7', isSerialized: false, quantity: 2, blocksTask: true, stockQty: 30, availableQty: 30, serialNumber: null, workOrderId: null, workOrderCode: null, workOrderType: null, workOrderTaskId: null, taskNumber: null, taskDescription: null, vehicleCode: '10001', eventId: 'ev-29', eventCode: 'EV-2026-000029', requestedAt: ago(1.1), requestedByName: 'Paula Reis', technicianName: null, separatedAt: ago(0.6), deliveredAt: null, receivedByName: null, partWaiting: null },
  {
    id: 'mr-7', status: MaterialRequestStatus.WAITING_PART, materialId: 'm-8', materialCode: 'SENS-TEMP', materialDescription: 'Sensor de temperatura do motor', isSerialized: false, quantity: 1, blocksTask: true, stockQty: 0, availableQty: 0, serialNumber: null,
    workOrderId: 'wo-1', workOrderCode: 'OS-2026-000041', workOrderType: 'CORRECTIVE', workOrderTaskId: 'wo-1-t2', taskNumber: 'OS-2026-000041/02', taskDescription: 'Substituir sensor de temperatura', vehicleCode: '10002', eventId: null, eventCode: null,
    requestedAt: ago(5), requestedByName: 'Paula Reis', technicianName: 'Bruno Lima', separatedAt: null, deliveredAt: null, receivedByName: null,
    partWaiting: { reasonDescription: 'Aguardando compra', expectedAt: new Date(Date.now() + 2 * 24 * H).toISOString(), isOverdue: false, escalatedAt: null, arrivedAt: null },
    openPurchase: { id: 'pur-q1', quantity: 4, expectedAt: scheduleDay(new Date(Date.now() + 2 * 24 * H)) },
  },
];

/** O dia de São Paulo de hoje mais `days`, como "só a data" (meia-noite UTC): é assim que a parada guarda o dia. */
const stopDate = (days: number) => new Date(new Date(`${scheduleDay(new Date())}T00:00:00.000Z`).getTime() + days * 24 * H).toISOString();
const kitItem = (n: number, materialCode: string, materialDescription: string, quantity: number, availableQty: number, unit = 'un'): KitQueueItem => ({
  materialId: `km-${n}`, materialCode, materialDescription, unit, quantity, stockQty: availableQty, availableQty, covered: availableQty >= quantity, waiting: null,
});

/**
 * Os kits das preventivas na fila do Almoxarifado: um separado (parada de hoje, falta entregar), um com
 * saldo para todos os itens e um com item em falta. As rotas do kit mudam este estado, para a tela
 * mostrar o caminho inteiro: informar prazo, peça chegou, separar e entregar.
 */
const queueKits: KitQueueRow[] = [
  {
    id: 'ks-q1', scheduleId: 'sch-q1', status: 'SEPARATED', situation: 'deliver', vehicleCode: '20001', packageName: 'Inspeção', targetKm: 10_000, kitName: 'Kit 10.000 km eBUS',
    scheduleStatus: ScheduleStatus.CONFIRMED, plannedDate: stopDate(0), dueDate: stopDate(-1), stopInDays: 0, queuedAt: ago(26), missingCount: 0, separatedAt: ago(20), separatedByName: 'Rogério Lima',
    items: [kitItem(1, 'FIL-SEC-01', 'Filtro do secador de ar', 1, 4), kitItem(2, 'PAL-LIM-01', 'Palheta do limpador', 2, 8), kitItem(3, 'GRX-CH-01', 'Graxa de chassi', 1, 20, 'kg'), kitItem(4, 'LAMP-H7', 'Lâmpada do farol H7', 2, 26), kitItem(5, 'FIL-CAB-01', 'Filtro da cabine', 1, 9)],
  },
  {
    id: 'ks-q2', scheduleId: 'sch-q2', status: 'PENDING', situation: 'separate', vehicleCode: '10001', packageName: 'Revisão B', targetKm: 30_000, kitName: 'Kit 30.000 km diesel',
    scheduleStatus: ScheduleStatus.CONFIRMED, plannedDate: stopDate(1), dueDate: stopDate(0), stopInDays: 1, queuedAt: ago(14), missingCount: 0, separatedAt: null, separatedByName: null,
    items: [
      kitItem(11, 'FIL-OL-01', 'Filtro de óleo do motor', 1, 5), kitItem(12, 'FIL-CB-01', 'Filtro de combustível', 1, 8), kitItem(13, 'FIL-AR-01', 'Filtro de ar do motor', 1, 4), kitItem(14, 'FIL-SEP-01', 'Filtro separador de água', 1, 5),
      kitItem(15, 'OLEO-15W40', 'Óleo do motor 15W40', 28, 160, 'L'), kitItem(16, 'OLEO-CX', 'Óleo da caixa', 12, 60, 'L'), kitItem(17, 'CORR-ALT', 'Correia do alternador', 1, 3), kitItem(18, 'LONA-TR', 'Lona de freio traseira', 4, 16),
      kitItem(19, 'GRX-CH-01', 'Graxa de chassi', 1, 22, 'kg'), kitItem(20, 'FIL-SEC-01', 'Filtro do secador de ar', 1, 6), kitItem(21, 'FLU-ARR', 'Fluido de arrefecimento', 5, 40, 'L'), kitItem(22, 'PAL-LIM-01', 'Palheta do limpador', 2, 12),
      kitItem(23, 'ANEL-BUJ', 'Anel de vedação do bujão', 1, 30), kitItem(24, 'FIL-HID-01', 'Filtro do óleo hidráulico', 1, 4),
    ],
  },
  {
    id: 'ks-q3', scheduleId: 'sch-q3', status: 'PENDING', situation: 'noStock', vehicleCode: '10003', packageName: 'Revisão A', targetKm: 15_000, kitName: 'Kit 15.000 km diesel',
    scheduleStatus: ScheduleStatus.PLANNED, plannedDate: stopDate(1), dueDate: stopDate(0), stopInDays: 1, queuedAt: ago(8), missingCount: 1, separatedAt: null, separatedByName: null,
    items: [
      kitItem(31, 'FIL-OL-01', 'Filtro de óleo do motor', 1, 4), kitItem(32, 'FIL-CB-01', 'Filtro de combustível', 1, 7), kitItem(33, 'FIL-AR-01', 'Filtro de ar do motor', 1, 0), kitItem(34, 'OLEO-15W40', 'Óleo do motor 15W40', 28, 132, 'L'),
      kitItem(35, 'GRX-CH-01', 'Graxa de chassi', 1, 21, 'kg'), kitItem(36, 'FIL-SEC-01', 'Filtro do secador de ar', 1, 5), kitItem(37, 'FLU-ARR', 'Fluido de arrefecimento', 5, 35, 'L'), kitItem(38, 'PAL-LIM-01', 'Palheta do limpador', 2, 10),
      kitItem(39, 'CORR-ALT', 'Correia do alternador', 1, 2),
    ],
  },
  // Kit entregue anteontem e a parada cancelada ontem: o saldo baixou na entrega e só volta em "Devolver kit".
  {
    id: 'ks-q4', scheduleId: 'sch-q4', status: 'CONFIRMED', situation: 'return', vehicleCode: '10002', packageName: 'Inspeção', targetKm: 10_000, kitName: 'Kit 10.000 km diesel',
    scheduleStatus: ScheduleStatus.CANCELLED, plannedDate: stopDate(0), dueDate: null, stopInDays: null, queuedAt: ago(19), missingCount: 0, separatedAt: null, separatedByName: null,
    deliveredAt: ago(44), cancelledAt: ago(19),
    items: [kitItem(41, 'FIL-SEC-01', 'Filtro do secador de ar', 1, 3), kitItem(42, 'PAL-LIM-01', 'Palheta do limpador', 2, 6), kitItem(43, 'GRX-CH-01', 'Graxa de chassi', 1, 19, 'kg')],
  },
];
let kitsDeliveredToday = 1;
/** Pedidos entregues nesta sessão (a entrega parcial conta uma entrega). */
let requestsDeliveredToday = 0;

/** A mesma conta do servidor: sem saldo e sem prazo, prazo vencido, aguardando, a separar; separado = levar à valeta. */
function refreshKit(k: KitQueueRow): KitQueueRow {
  // O kit a devolver não muda de situação: sai da fila na devolução.
  if (k.situation === 'return') return k;
  const missing = k.items.filter((i) => !i.covered && !i.waiting).length;
  const waits = k.items.filter((i) => i.waiting);
  k.missingCount = k.status === 'SEPARATED' ? 0 : missing;
  k.situation = k.status === 'SEPARATED' ? 'deliver' : missing > 0 ? 'noStock' : waits.some((i) => i.waiting!.isOverdue) ? 'overdue' : waits.length > 0 ? 'waiting' : 'separate';
  return k;
}
const kitError = (message: string, status = 400) => HttpResponse.json({ statusCode: status, code: status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message, timestamp: new Date().toISOString(), path: '/api/materials/kits' }, { status });

/** A fila do balcão: os pedidos em aberto (com o tipo da OS em cada linha), os kits das paradas e o que saiu hoje. */
function materialQueue(): MaterialQueue {
  const open: string[] = [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.SEPARATED, MaterialRequestStatus.WAITING_PART];
  return {
    rows: [...materialRequests, ...queueOnlyRequests].filter((r) => open.includes(r.status)).sort((a, b) => a.requestedAt.localeCompare(b.requestedAt)),
    kits: queueKits.map(refreshKit).sort((a, b) => a.queuedAt.localeCompare(b.queuedAt)),
    deliveredToday: 3 + kitsDeliveredToday + requestsDeliveredToday,
    deliveredKitsToday: kitsDeliveredToday,
  };
}

const kitHandlers = [
  http.get('*/api/materials/queue', () => HttpResponse.json(materialQueue())),
  // Entrega parcial: o pedido passa a valer o que saiu e fica entregue; o que falta vira outro pedido, com a mesma data.
  http.post('*/api/materials/requests/:id/deliver-partial', async ({ params, request }) => {
    const body = (await request.json()) as { receivedByName?: string; serialNumber?: string; quantity?: number };
    const all = [...materialRequests, ...queueOnlyRequests];
    const r = all.find((x) => x.id === params.id);
    if (!r) return kitError('Solicitação não encontrada', 404);
    if (r.status === MaterialRequestStatus.DELIVERED) return kitError('Esta solicitação já foi entregue');
    if (!r.workOrderId) return kitError('A peça é entregue quando a OS da falha abrir');
    if (!r.blocksTask) return kitError('Este material está a retirar: registre a retirada inteira');
    if (r.status !== MaterialRequestStatus.REQUESTED) return kitError('Este pedido já tem prazo informado: registre a chegada em "Peça chegou"');
    if ((body.receivedByName ?? '').trim().length < 2) return kitError('Informe quem recebeu');
    if (r.availableQty <= 0) return kitError('Sem saldo livre para entregar');
    if (r.availableQty >= r.quantity) return kitError('O saldo cobre o pedido inteiro: use Separar');
    const now = body.quantity ?? r.availableQty;
    if (now > r.availableQty) return kitError(`O saldo livre é ${r.availableQty.toLocaleString('pt-BR')}: não dá para entregar ${now.toLocaleString('pt-BR')}`);
    if (r.isSerialized && !body.serialNumber) return kitError('Este material é controlado por número de série — informe o número entregue');
    const total = r.partial?.totalQty ?? r.quantity;
    const already = r.partial?.deliveredQty ?? 0;
    const rest: MaterialRequestRow = { ...r, id: `${r.id}-resto`, quantity: r.quantity - now, stockQty: r.stockQty - now, availableQty: r.availableQty - now, serialNumber: null, partial: { totalQty: total, deliveredQty: already + now } };
    Object.assign(r, { status: MaterialRequestStatus.DELIVERED, quantity: now, stockQty: r.stockQty - now, availableQty: 0, deliveredAt: new Date().toISOString(), separatedAt: new Date().toISOString(), receivedByName: body.receivedByName!.trim(), serialNumber: body.serialNumber ?? null });
    queueOnlyRequests.push(rest);
    requestsDeliveredToday += 1;
    return HttpResponse.json(rest, { status: 201 });
  }),
  http.post('*/api/materials/kits/:id/separate', ({ params }) => {
    const k = queueKits.find((x) => x.id === params.id);
    if (!k) return kitError('Kit não encontrado', 404);
    if (k.status !== 'PENDING') return kitError('Este kit já foi separado');
    if (k.items.some((i) => i.waiting)) return kitError('Registre a chegada da peça antes de separar o kit');
    const missing = k.items.filter((i) => !i.covered).length;
    if (missing > 0) return kitError(`Sem saldo para ${missing === 1 ? '1 item' : `${missing} itens`} do kit. O prazo da peça se informa na fila do Almoxarifado, onde o kit aparece 3 dias antes da parada.`);
    k.status = 'SEPARATED'; k.separatedAt = new Date().toISOString(); k.separatedByName = 'Almoxarifado';
    return HttpResponse.json(refreshKit(k), { status: 201 });
  }),
  http.post('*/api/materials/kits/:id/deliver', async ({ params, request }) => {
    const body = (await request.json()) as { receivedByName?: string };
    const at = queueKits.findIndex((x) => x.id === params.id);
    const k = queueKits[at];
    if (!k) return kitError('Kit não encontrado', 404);
    if (k.status !== 'SEPARATED') return kitError('Separe o kit antes de entregar');
    if ((body.receivedByName ?? '').trim().length < 2) return kitError('Informe quem recebeu');
    queueKits.splice(at, 1);
    kitsDeliveredToday += 1;
    return HttpResponse.json({ id: k.id, scheduleId: k.scheduleId, status: 'CONFIRMED', deliveredAt: new Date().toISOString(), receivedByName: body.receivedByName!.trim() }, { status: 201 });
  }),
  // "Compra chegou" pela fila: o saldo sobe uma vez e os pedidos que aguardavam a peça voltam para "A separar", sem nova entrada.
  http.post('*/api/materials/purchases/:id/receive', ({ params }) => {
    const all = [...materialRequests, ...queueOnlyRequests];
    const waiting = all.filter((r) => r.openPurchase?.id === params.id);
    const purchase = waiting[0]?.openPurchase;
    if (!purchase) return kitError('Compra não encontrada', 404);
    const materialId = waiting[0]!.materialId;
    const stockQty = waiting[0]!.stockQty + purchase.quantity;
    let free = stockQty;
    let released = 0;
    for (const r of waiting.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))) {
      r.openPurchase = null;
      r.stockQty = stockQty;
      r.availableQty = Math.max(0, free);
      if (r.status !== MaterialRequestStatus.WAITING_PART || free < r.quantity) continue;
      r.status = MaterialRequestStatus.REQUESTED;
      if (r.partWaiting) r.partWaiting.arrivedAt = new Date().toISOString();
      free -= r.quantity;
      released += 1;
    }
    return HttpResponse.json({ id: purchase.id, materialId, quantity: purchase.quantity, expectedDay: purchase.expectedAt, status: 'RECEIVED', stockQty, releasedRequests: released }, { status: 201 });
  }),
  // "Peça chegou" com compra a caminho é recusada: a chegada entra pelo recebimento da compra.
  http.post('*/api/materials/requests/:id/arrived', ({ params }) => {
    const r = [...materialRequests, ...queueOnlyRequests].find((x) => x.id === params.id);
    if (r?.openPurchase) return kitError('Este material tem uma compra a caminho: registre a chegada em Compra chegou, na Agenda de reposição.');
    return undefined;
  }),
  // Devolver kit: os itens entregues voltam ao saldo (na quantidade informada para cada um; sem lista, tudo) e a linha
  // sai da fila. O que não volta fica como usado; se nada volta, vale como "Kit foi usado". Só o kit entregue de parada cancelada.
  http.post('*/api/materials/kits/:id/return', async ({ params, request }) => {
    const body = ((await request.json().catch(() => ({}))) ?? {}) as { items?: { materialId: string; quantity: number }[]; note?: string };
    const at = queueKits.findIndex((x) => x.id === params.id);
    const k = queueKits[at];
    if (!k) return kitError('Kit não encontrado', 404);
    if (k.status !== 'CONFIRMED') return kitError('Este kit ainda não foi entregue: não há o que devolver');
    if (k.scheduleStatus !== ScheduleStatus.CANCELLED) return kitError('Só se devolve o kit de uma parada cancelada');
    const asked = new Map((body.items ?? []).map((i) => [i.materialId, Number(i.quantity)]));
    const over = k.items.find((i) => (asked.get(i.materialId) ?? 0) > i.quantity);
    if (over) return kitError(`Não dá para devolver mais do que saiu na entrega: ${over.materialCode} saiu com ${over.quantity.toLocaleString('pt-BR')}`);
    const back = k.items.map((i) => ({ materialId: i.materialId, code: i.materialCode, quantity: asked.get(i.materialId) ?? i.quantity })).filter((i) => i.quantity > 0);
    const used = k.items.map((i) => ({ materialId: i.materialId, code: i.materialCode, quantity: Math.round((i.quantity - (asked.get(i.materialId) ?? i.quantity)) * 1000) / 1000 })).filter((i) => i.quantity > 0);
    queueKits.splice(at, 1);
    return HttpResponse.json({ id: k.id, scheduleId: k.scheduleId, status: back.length ? 'RETURNED' : 'USED', returnedAt: new Date().toISOString(), items: back, usedItems: used }, { status: 201 });
  }),
  // Kit foi usado: o kit entregue foi consumido na oficina; sai da fila sem mexer no saldo.
  http.post('*/api/materials/kits/:id/used', ({ params }) => {
    const at = queueKits.findIndex((x) => x.id === params.id);
    const k = queueKits[at];
    if (!k) return kitError('Kit não encontrado', 404);
    if (k.status !== 'CONFIRMED') return kitError('Este kit ainda não foi entregue: não há o que baixar');
    if (k.scheduleStatus !== ScheduleStatus.CANCELLED) return kitError('Só se baixa como usado o kit de uma parada cancelada');
    queueKits.splice(at, 1);
    return HttpResponse.json(
      { id: k.id, scheduleId: k.scheduleId, status: 'USED', returnedAt: new Date().toISOString(), items: [], usedItems: k.items.map((i) => ({ materialId: i.materialId, code: i.materialCode, quantity: i.quantity })) },
      { status: 201 },
    );
  }),
  http.post('*/api/materials/kits/:id/items/:materialId/wait', async ({ params, request }) => {
    const body = (await request.json()) as { reasonCodeId?: string; expectedAt?: string };
    const k = queueKits.find((x) => x.id === params.id);
    const item = k?.items.find((i) => i.materialId === params.materialId);
    if (!k) return kitError('Kit não encontrado', 404);
    if (!item) return kitError('Este item não faz parte do kit');
    if (item.covered) return kitError('Este item tem saldo: separe o kit');
    if (item.waiting) return kitError('Este item já tem prazo informado');
    if (!body.reasonCodeId || !body.expectedAt) return kitError('Selecione o motivo');
    item.waiting = { requestId: `mr-kit-${item.materialId}`, reasonDescription: reasonCodes.find((r) => r.id === body.reasonCodeId)?.description ?? 'Aguardando compra', expectedAt: body.expectedAt, isOverdue: false };
    return HttpResponse.json(refreshKit(k), { status: 201 });
  }),
  http.post('*/api/materials/kits/:id/items/:materialId/arrived', ({ params }) => {
    const k = queueKits.find((x) => x.id === params.id);
    const item = k?.items.find((i) => i.materialId === params.materialId);
    if (!k) return kitError('Kit não encontrado', 404);
    if (!item?.waiting) return kitError('Este item não está aguardando peça');
    item.waiting = null; item.stockQty += item.quantity; item.availableQty += item.quantity; item.covered = item.availableQty >= item.quantity;
    return HttpResponse.json(refreshKit(k), { status: 201 });
  }),
];

const pool: PoolComponentRow[] = [
  { id: 'pc-1', serialNumber: 'ALT-20431', status: PoolComponentStatus.IN_STOCK, materialCode: 'ALT-24V', materialDescription: 'Alternador 24V 110A', currentVehicleCode: null },
  { id: 'pc-2', serialNumber: 'ALT-20432', status: PoolComponentStatus.IN_USE, materialCode: 'ALT-24V', materialDescription: 'Alternador 24V 110A', currentVehicleCode: '10001' },
  { id: 'pc-3', serialNumber: 'ALT-20433', status: PoolComponentStatus.IN_WORKSHOP, materialCode: 'ALT-24V', materialDescription: 'Alternador 24V 110A', currentVehicleCode: null },
  { id: 'pc-4', serialNumber: 'APU-77812', status: PoolComponentStatus.IN_STOCK, materialCode: 'VAL-APU-01', materialDescription: 'Válvula APU', currentVehicleCode: null },
];

const kanbanRows: KanbanRow[] = [
  { id: 'kb-1', code: 'FIL-OL-01', description: 'Filtro de óleo', unit: 'un', stockQty: 4, reorderPoint: 12, reorderQty: 24, location: 'A-03-2', abcClass: 'A', isPreventive: true, supplierName: 'Mann Filter', supplierSlaDays: 15, pendingRequests: 1 },
  { id: 'kb-2', code: 'PAST-FR-01', description: 'Pastilha de freio (jogo)', unit: 'jg', stockQty: 0, reorderPoint: 6, reorderQty: 12, location: 'B-01-4', abcClass: 'A', isPreventive: false, supplierName: null, supplierSlaDays: null, pendingRequests: 2 },
];

const tools: ToolRow[] = [
  { id: 'tl-1', code: 'TORQ-01', description: 'Torquímetro 40–200 N·m', requiredQty: 2, availableQty: 2, calibrationDueAt: new Date(Date.now() + 40 * 24 * H).toISOString(), isCalibrationExpired: false, loanedToName: 'Mecânico de turno', loanedAt: ago(2) },
  { id: 'tl-2', code: 'TORQ-02', description: 'Torquímetro 200–800 N·m', requiredQty: 2, availableQty: 2, calibrationDueAt: ago(5 * 24), isCalibrationExpired: true, loanedToName: null, loanedAt: null },
  { id: 'tl-3', code: 'MAN-01', description: 'Manômetro de ar 0–12 bar', requiredQty: 2, availableQty: 2, calibrationDueAt: new Date(Date.now() + 120 * 24 * H).toISOString(), isCalibrationExpired: false, loanedToName: null, loanedAt: null },
];

const materialOptions = [
  { id: 'm-1', code: 'CUI-FR-DT', description: 'Cuíca de freio dianteira 24"', unit: 'un', isSerialized: true, manufacturerRef: null, location: null, stockQty: 4 },
  { id: 'm-2', code: 'FIL-AR-01', description: 'Filtro de ar motor', unit: 'un', isSerialized: false, manufacturerRef: null, location: null, stockQty: 4 },
  { id: 'm-3', code: 'VAL-APU-01', description: 'Válvula APU', unit: 'un', isSerialized: true, manufacturerRef: null, location: null, stockQty: 4 },
  { id: 'm-4', code: 'ALT-24V', description: 'Alternador 24V 110A', unit: 'un', isSerialized: true, manufacturerRef: null, location: null, stockQty: 4 },
  { id: 'm-5', code: 'OLEO-15W40', description: 'Óleo motor 15W40', unit: 'L', isSerialized: false, manufacturerRef: null, location: null, stockQty: 4 },
  { id: 'm-6', code: 'CORR-ALT', description: 'Correia do alternador', unit: 'un', isSerialized: false, manufacturerRef: null, location: null, stockQty: 4 },
];

const catalogVersions = {
  draft: { id: 'cv-2', version: 2, notes: null as string | null, publishedAt: null as string | null, createdAt: ago(48) },
  published: { id: 'cv-1', version: 1, notes: 'Carga inicial a partir do ranking IIO', publishedAt: ago(30 * 24), createdAt: ago(31 * 24) } as { id: string; version: number; notes: string | null; publishedAt: string | null; createdAt: string } | null,
};

const failureRules: FailureCodeRule[] = [
  { id: 'rule-1', failureModeCode: 'SF', subsystemCode: null, isFastTrack: true, isSafety: true, isDeferrable: false, note: 'Sem freio, em qualquer sistema', isActive: true },
  { id: 'rule-2a', failureModeCode: null, subsystemCode: '021-000', isFastTrack: true, isSafety: true, isDeferrable: false, note: 'Freios: qualquer modo', isActive: true },
  { id: 'rule-2', failureModeCode: null, subsystemCode: '021-004', isFastTrack: true, isSafety: true, isDeferrable: false, note: 'Sistema de ar dos freios', isActive: true },
  { id: 'rule-3', failureModeCode: 'AF', subsystemCode: '174-010', isFastTrack: false, isSafety: true, isDeferrable: false, note: 'Porta pneumática que não fecha', isActive: true },
  { id: 'rule-4', failureModeCode: 'SA', subsystemCode: '011-003', isFastTrack: true, isSafety: true, isDeferrable: false, note: 'Superaquecimento do motor', isActive: true },
  { id: 'rule-5', failureModeCode: 'NC', subsystemCode: '030-001', isFastTrack: true, isSafety: false, isDeferrable: false, note: 'Alternador não carrega', isActive: true },
  { id: 'rule-6', failureModeCode: 'NR', subsystemCode: null, isFastTrack: false, isSafety: false, isDeferrable: true, note: 'Ar-condicionado: cabe na próxima parada', isActive: true },
  { id: 'rule-7', failureModeCode: 'FA', subsystemCode: null, isFastTrack: false, isSafety: false, isDeferrable: true, note: 'Item ausente: cabe na próxima parada', isActive: true },
];

function metrics(): R1Metrics {
  const d = buildDashboard();
  return {
    mkbf: { kmTraveled: 101_040, unscheduledReturns: 12, mkbf: d.mkbf.current, periodStart: d.mkbf.series[d.mkbf.series.length - 1]!.month, periodEnd: d.generatedAt },
    downtimeByCause: mockDowntime().downtimeByCause,
    totalDowntimeMinutes: mockDowntime().totalDowntimeMinutes,
    triageSla: { count: 38, medianSeconds: 11 * 60, p90Seconds: 34 * 60 },
    fieldResolution: { total: 17, resolvedInField: 9, rate: 9 / 17 },
    internalRework: { inspections: 41, rejections: 3, rate: 3 / 41 },
    workOrdersReleased: 27,
    averageDowntimeMinutes: 386,
    adherence: { preventive: { due: 9, onTime: 7, rate: 7 / 9 }, adoption: { released: 27, complete: 23, rate: 23 / 27 } },
    codeAlignment: { compared: 31, systemMatch: 27, fullMatch: 19, systemRate: 27 / 31, fullRate: 19 / 31 },
  };
}

const pageOf = <T,>(rows: T[], url: URL) => {
  const page = Number(url.searchParams.get('page') ?? 1);
  const perPage = Number(url.searchParams.get('perPage') ?? 20);
  return { data: rows.slice((page - 1) * perPage, page * perPage), meta: { page, perPage, total: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / perPage)) } };
};

export const r1Handlers = [
  http.get('*/api/events', ({ request }) => {
    const url = new URL(request.url);
    const all = recentEvents();
    const pending = url.searchParams.get('pendingTriage') === 'true';
    const status = url.searchParams.get('status');
    let rows = all;
    if (pending) rows = all.filter((e) => e.status === EventStatus.REGISTERED);
    else if (status) rows = all.filter((e) => e.status === status);
    // Um evento aguardando triagem e um socorro em campo, para os contadores da sidebar.
    if (pending && rows.length === 0) rows = [{ ...all[3]!, id: 'ev-pend', code: 'EV-2026-000143', status: EventStatus.REGISTERED, vehicleCode: '10005', vehiclePlate: 'ABC1D27', waitingSeconds: 25 * 60, reportedAt: ago(0.4) }];
    if (status === EventStatus.FIELD_SERVICE && rows.length === 0) rows = [{ ...all[2]!, id: 'ev-field', code: 'EV-2026-000144', status: EventStatus.FIELD_SERVICE, vehicleCode: '10006', vehiclePlate: 'ABC1D28', reportedAt: ago(1.2), fieldService: { id: 'fs-1', kind: 'SOCORRO', reclassifiedAt: ago(0.6), dispatchedAt: ago(1.1), arrivedAt: ago(0.7), startedAt: null, finishedAt: null, outcome: null, supportVehicleCode: 'APOIO-2', confirmedFailureCode: null, estimatedRepairMinutes: null, estimateSetAt: null, suggestedRepairMinutes: 30, suggestionSource: 'default' } }];
    return HttpResponse.json(pageOf(rows, url));
  }),
  http.get('*/api/events/summary', () => HttpResponse.json({ registeredToday: 4, awaitingTriage: 1, safetyOpen: 2, deferred: 6 })),
  http.post('*/api/events', () => HttpResponse.json(recentEvents()[0], { status: 201 })),
  // Correção do evento: devolve o evento com o que mudou por cima.
  http.patch('*/api/events/:id', async ({ request, params }) => {
    const all = recentEvents();
    const event = all.find((e) => e.id === params.id) ?? all[0]!;
    return HttpResponse.json({ ...event, ...((await request.json()) as object) });
  }),
  http.post('*/api/events/:id/triage', () => HttpResponse.json(recentEvents()[0], { status: 201 })),
  http.post('*/api/events/:id/field/step', () => HttpResponse.json(recentEvents()[2], { status: 201 })),
  http.post('*/api/events/:id/field/outcome', () => HttpResponse.json(recentEvents()[2], { status: 201 })),

  http.get('*/api/queue', () => HttpResponse.json(queue)),
  http.get('*/api/queue/board', () => HttpResponse.json({ generatedAt: new Date().toISOString(), bacalhau: [], awaitingEntry: [], releasedToday: [], oldestOpen: null })),
  http.get('*/api/queue/:id/history', () => HttpResponse.json(queueHistory)),
  http.post('*/api/queue/reorder', () => HttpResponse.json(queue, { status: 201 })),

  http.get('*/api/work-orders', ({ request }) => HttpResponse.json(pageOf(workOrderList, new URL(request.url)))),
  // Histórico do ERP-JB antes de ':id', senão o parâmetro engole "history".
  http.get('*/api/work-orders/history', ({ request }) => {
    const url = new URL(request.url);
    const rows = filterHistory(url).sort((a, b) => b.openedAt.localeCompare(a.openedAt));
    return HttpResponse.json(pageOf(rows, url));
  }),
  http.get('*/api/work-orders/history/summary', ({ request }) => {
    const url = new URL(request.url);
    return HttpResponse.json([...url.searchParams.keys()].length === 0 ? historySummary : historySummaryOf(filterHistory(url)));
  }),
  // "Nova OS": no mock o carro está ativo, sem outra OS e sem preventiva programada. Antes de ':id', pelo mesmo motivo.
  http.get('*/api/work-orders/opening/:vehicleId', ({ params }) =>
    HttpResponse.json({
      vehicleId: String(params.vehicleId),
      vehicleCode: '',
      blocker: null,
      openWorkOrders: [],
      scheduledPreventive: null,
      tasks: [
        { id: 'mt-1', code: 'I05', description: 'Verificar espessura de lonas/pastilhas e curso das catracas de freio', section: 'Freios e Ar', specialtyName: 'Mecânica', equipmentCondition: null },
        { id: 'mt-2', code: 'I09', description: 'Verificar baterias e terminais', section: 'Elétrica', specialtyName: 'Elétrica', equipmentCondition: null },
      ],
    } satisfies WorkOrderOpeningCheck),
  ),
  // A OS aberta à mão volta aguardando entrada, sem previsão.
  http.post('*/api/work-orders', () => HttpResponse.json(signalledWorkOrder(), { status: 201 })),
  http.get('*/api/work-orders/:id', ({ params }) => HttpResponse.json(params.id === SIGNALLED_ID ? signalledWorkOrder() : workOrder(String(params.id)))),
  // Entrada na garagem: a OS passa a segurar o carro, com a previsão informada e o relógio a partir de agora.
  http.post('*/api/work-orders/:id/enter', async ({ request }) => {
    const body = (await request.json()) as { estimatedCompletionAt: string };
    return HttpResponse.json(
      signalledWorkOrder({ status: WorkOrderStatus.OPEN, openedAt: new Date().toISOString(), estimatedCompletionAt: new Date(body.estimatedCompletionAt).toISOString(), entry: null }),
      { status: 201 },
    );
  }),
  // Cancelar só retira a sinalização: o carro nunca parou por esta OS.
  http.post('*/api/work-orders/:id/cancel', async ({ request }) => {
    const body = (await request.json()) as { reason: string };
    return HttpResponse.json(
      signalledWorkOrder({ status: WorkOrderStatus.CANCELLED, cancelledAt: new Date().toISOString(), cancelReason: body.reason, entry: null }),
      { status: 201 },
    );
  }),
  http.post('*/api/work-orders/*', () => HttpResponse.json(workOrder('wo-1'), { status: 201 })),
  http.patch('*/api/work-orders/*', () => HttpResponse.json(workOrder('wo-1'))),

  ...kitHandlers,
  http.get('*/api/materials/requests', () => HttpResponse.json(materialRequests)),
  http.get('*/api/materials/pool', () => HttpResponse.json(pool)),
  http.get('*/api/materials/tools', () => HttpResponse.json(tools)),
  http.get('*/api/materials/kanban', () => HttpResponse.json(kanbanRows)),
  http.post('*/api/materials/escalate-overdue', () => HttpResponse.json({ escalated: 1 }, { status: 201 })),
  http.post('*/api/materials/requests/:id/*', () => HttpResponse.json(materialRequests[0], { status: 201 })),

  http.get('*/api/materials/catalog', () => HttpResponse.json(materialOptions)),
  http.post('*/api/materials/tools/loan', async ({ request }) => {
    const body = (await request.json()) as { toolId: string };
    const t = tools.find((x) => x.id === body.toolId);
    if (t?.isCalibrationExpired) return HttpResponse.json({ statusCode: 400, code: 'BAD_REQUEST', message: 'Ferramenta com calibração vencida não pode ser emprestada (RF-28)', timestamp: new Date().toISOString(), path: '/api/materials/tools/loan' }, { status: 400 });
    if (t) { t.loanedToName = 'Administrador'; t.loanedAt = new Date().toISOString(); }
    return HttpResponse.json(tools, { status: 201 });
  }),
  http.post('*/api/materials/tools/:id/return', ({ params }) => {
    const t = tools.find((x) => x.id === params.id);
    if (t) { t.loanedToName = null; t.loanedAt = null; }
    return HttpResponse.json(tools, { status: 201 });
  }),
  http.post('*/api/materials/pool/:id/move', async ({ request, params }) => {
    const body = (await request.json()) as { toStatus: PoolComponentStatus };
    const c = pool.find((x) => x.id === params.id);
    if (c) { c.status = body.toStatus; if (body.toStatus !== PoolComponentStatus.IN_USE) c.currentVehicleCode = null; }
    return HttpResponse.json(c ?? pool[0], { status: 201 });
  }),
  http.get('*/api/catalog/versions/draft', () => HttpResponse.json(catalogVersions.draft)),
  http.get('*/api/catalog/versions/published', () => HttpResponse.json(catalogVersions.published)),
  http.post('*/api/catalog/versions/:id/publish', () => {
    catalogVersions.published = { ...catalogVersions.draft, publishedAt: new Date().toISOString() };
    catalogVersions.draft = { id: 'cv-next', version: catalogVersions.draft.version + 1, notes: null, publishedAt: null, createdAt: new Date().toISOString() };
    return HttpResponse.json(catalogVersions.published, { status: 201 });
  }),
  http.post('*/api/events/:id/field/dispatch', () => HttpResponse.json(recentEvents()[2], { status: 201 })),

  http.get('*/api/catalog/failure-rules', () => HttpResponse.json(failureRules)),
  http.post('*/api/catalog/failure-rules', async ({ request }) => {
    const body = (await request.json()) as Omit<FailureCodeRule, 'id' | 'isActive'>;
    const rule: FailureCodeRule = { id: `rule-${Date.now()}`, isActive: true, ...body, note: body.note ?? null, failureModeCode: body.failureModeCode ?? null, subsystemCode: body.subsystemCode ?? null };
    failureRules.push(rule);
    return HttpResponse.json(rule, { status: 201 });
  }),
  http.patch('*/api/catalog/failure-rules/:id', async ({ request, params }) => {
    const rule = failureRules.find((r) => r.id === params.id);
    if (rule) Object.assign(rule, await request.json());
    return HttpResponse.json(rule ?? failureRules[0]);
  }),

  http.get('*/api/metrics', () => HttpResponse.json(metrics())),
  http.get('*/api/catalog/specialties', () => HttpResponse.json(specialties)),
];
