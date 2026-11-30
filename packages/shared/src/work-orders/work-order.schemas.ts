import { z } from 'zod';
import type { VehicleClass, VehicleTechnology } from '../fleet/vehicle.schemas.js';
import type { MaterialRequestStatus } from '../materials/material.schemas.js';
import { FAILURE_MODE_CODES, POSITION_CODES, VMRS_SUBSYSTEM_CODES, positionRefinement } from '../catalog/failure-codes.js';

/**
 * E4 — Execução da manutenção (RF-17 a RF-22).
 *
 * A OS-mãe é o único relógio de indisponibilidade (RN-02). Ela abre quando o
 * carro entra na garagem e só para na liberação, que é exclusiva da Manutenção
 * e conta o evento no MKBF (RN-14).
 */

export const WorkOrderType = {
  CORRECTIVE: 'CORRECTIVE',
  PREVENTIVE: 'PREVENTIVE',
} as const;
export type WorkOrderType = (typeof WorkOrderType)[keyof typeof WorkOrderType];

export const WORK_ORDER_TYPE_LABELS: Record<WorkOrderType, string> = {
  CORRECTIVE: 'Corretiva',
  PREVENTIVE: 'Preventiva',
};

export const WorkOrderStatus = {
  OPEN: 'OPEN',
  IN_PROGRESS: 'IN_PROGRESS',
  WAITING_PART: 'WAITING_PART',
  TECH_CLOSED: 'TECH_CLOSED',
  IN_INSPECTION: 'IN_INSPECTION',
  IN_CLEANING: 'IN_CLEANING',
  RELEASED: 'RELEASED',
  CANCELLED: 'CANCELLED',
} as const;
export type WorkOrderStatus = (typeof WorkOrderStatus)[keyof typeof WorkOrderStatus];

export const WORK_ORDER_STATUS_LABELS: Record<WorkOrderStatus, string> = {
  OPEN: 'Aberta',
  IN_PROGRESS: 'Em execução',
  WAITING_PART: 'Aguardando peça',
  TECH_CLOSED: 'Encerrada tecnicamente',
  IN_INSPECTION: 'Em inspeção',
  IN_CLEANING: 'Em limpeza',
  RELEASED: 'Liberada',
  CANCELLED: 'Cancelada',
};

export const TaskStatus = {
  PENDING: 'PENDING',
  IN_PROGRESS: 'IN_PROGRESS',
  BLOCKED_BY_MATERIAL: 'BLOCKED_BY_MATERIAL',
  DONE: 'DONE',
  IN_INSPECTION: 'IN_INSPECTION',
  REJECTED: 'REJECTED',
  APPROVED: 'APPROVED',
  CANCELLED: 'CANCELLED',
} as const;
export type TaskStatus = (typeof TaskStatus)[keyof typeof TaskStatus];

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  PENDING: 'Pendente',
  IN_PROGRESS: 'Em execução',
  BLOCKED_BY_MATERIAL: 'Bloqueada por material',
  DONE: 'Concluída',
  IN_INSPECTION: 'Em inspeção',
  REJECTED: 'Reprovada',
  APPROVED: 'Aprovada',
  CANCELLED: 'Cancelada',
};

/** Estados em que a sub-OS já cumpriu sua parte para o portão 1 (RF-19). */
export const TASK_STATUSES_SETTLED: readonly TaskStatus[] = [
  TaskStatus.DONE,
  TaskStatus.IN_INSPECTION,
  TaskStatus.APPROVED,
  TaskStatus.CANCELLED,
];

export const DowntimeCause = {
  QUEUE: 'QUEUE',
  MATERIAL: 'MATERIAL',
  EXECUTION: 'EXECUTION',
  INSPECTION: 'INSPECTION',
  CLEANING: 'CLEANING',
  RELEASE_WAIT: 'RELEASE_WAIT',
} as const;
export type DowntimeCause = (typeof DowntimeCause)[keyof typeof DowntimeCause];

export const DOWNTIME_CAUSE_LABELS: Record<DowntimeCause, string> = {
  QUEUE: 'Fila',
  MATERIAL: 'Material',
  EXECUTION: 'Execução',
  INSPECTION: 'Inspeção',
  CLEANING: 'Limpeza',
  RELEASE_WAIT: 'Aguardando liberação',
};

export const CleaningStatus = {
  PENDING: 'PENDING',
  IN_PROGRESS: 'IN_PROGRESS',
  DONE: 'DONE',
} as const;
export type CleaningStatus = (typeof CleaningStatus)[keyof typeof CleaningStatus];

export const InspectionResult = {
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
} as const;
export type InspectionResult = (typeof InspectionResult)[keyof typeof InspectionResult];

// --- Abertura e execução ----------------------------------------------------

/** Kaizen 6 — execução interna ou por terceiro. */
export const WorkOrderExecution = {
  INTERNAL: 'INTERNAL',
  THIRD_PARTY: 'THIRD_PARTY',
} as const;
export type WorkOrderExecution = (typeof WorkOrderExecution)[keyof typeof WorkOrderExecution];

export const WORK_ORDER_EXECUTION_LABELS: Record<WorkOrderExecution, string> = {
  INTERNAL: 'Oficina própria',
  THIRD_PARTY: 'Terceiro',
};

export const openWorkOrderSchema = z.object({
  vehicleId: z.string().uuid(),
  type: z.nativeEnum(WorkOrderType).default(WorkOrderType.CORRECTIVE),
  eventId: z.string().uuid().optional(),
  scheduledMaintenanceId: z.string().uuid().optional(),
  /** RN-03 — previsão de conclusão é obrigatória na abertura. */
  estimatedCompletionAt: z.coerce.date({ message: 'Informe a previsão de conclusão' }),
  jbWorkOrderNumber: z.string().trim().max(32).optional(),
  /** Kaizen 6 — quem executa: a oficina ou um terceiro. */
  execution: z.nativeEnum(WorkOrderExecution).default(WorkOrderExecution.INTERNAL),
  supplierName: z.string().trim().max(120).optional(),
});

export const createTaskSchema = z.object({
  specialtyId: z.string().uuid('Selecione a especialidade'),
  description: z.string().trim().min(3, 'Descreva o serviço').max(500),
  assignedToId: z.string().uuid().optional(),
  /** Técnico responsável (Kaizen 16). */
  technicianId: z.string().uuid().optional(),
  checklist: z
    .array(z.object({ description: z.string().trim().min(1).max(255) }))
    .default([]),
});

/** Técnico (null tira) e especialidade do item, trocáveis até a conclusão. */
export const updateTaskSchema = z
  .object({
    technicianId: z.string().uuid().nullable().optional(),
    specialtyId: z.string().uuid().optional(),
  })
  .refine((v) => v.technicianId !== undefined || v.specialtyId !== undefined, { message: 'Nada para alterar' });

/** RN-13 — causa constatada vem de lista, nunca de texto livre: o código composto ou um atalho do catálogo. */
export const finishTaskSchema = z
  .object({
    confirmedCatalogItemId: z.string().uuid().optional(),
    confirmedFailureModeCode: z.enum(FAILURE_MODE_CODES).optional(),
    confirmedSubsystemCode: z.enum(VMRS_SUBSYSTEM_CODES).optional(),
    confirmedPosition: z.enum(POSITION_CODES).optional(),
  })
  .refine((v) => v.confirmedCatalogItemId || (v.confirmedFailureModeCode && v.confirmedSubsystemCode), {
    message: 'Informe a causa constatada (modo de falha e subsistema)',
    path: ['confirmedSubsystemCode'],
  })
  .superRefine(positionRefinement('confirmedSubsystemCode', 'confirmedPosition'));

export const checklistItemSchema = z.object({
  isChecked: z.boolean(),
  measurement: z.coerce.number().optional(),
  unit: z.string().trim().max(16).optional(),
});

export const updateEstimateSchema = z.object({
  estimatedCompletionAt: z.coerce.date(),
  execution: z.nativeEnum(WorkOrderExecution).optional(),
  supplierName: z.string().trim().max(120).optional().nullable(),
});

// --- Inspeção (RF-20) -------------------------------------------------------

export const inspectionSchema = z
  .object({
    result: z.nativeEnum(InspectionResult),
    reasonCodeId: z.string().uuid().optional(),
    note: z.string().trim().max(500).optional(),
    measurements: z
      .array(
        z.object({
          description: z.string().trim().min(1).max(255),
          value: z.coerce.number(),
          unit: z.string().trim().max(16),
          minValue: z.coerce.number().optional(),
          maxValue: z.coerce.number().optional(),
        }),
      )
      .default([]),
  })
  .refine((v) => v.result !== InspectionResult.REJECTED || Boolean(v.reasonCodeId), {
    message: 'Reprovação exige código de motivo',
    path: ['reasonCodeId'],
  });

// --- Limpeza (RF-21) --------------------------------------------------------

export const cleaningChecklistSchema = z.object({ isChecked: z.boolean() });

export const cleaningDamageSchema = z.object({
  description: z.string().trim().min(3, 'Descreva a avaria').max(500),
  photoUrl: z.string().trim().max(500).optional(),
});

/**
 * A decisão da Manutenção sobre uma avaria vista na limpeza: consertar antes de o carro
 * rodar (volta à oficina como serviço da OS) ou deixar para a próxima preventiva.
 */
export const DamageDecision = { FIX_NOW: 'FIX_NOW', DEFER: 'DEFER' } as const;
export type DamageDecision = (typeof DamageDecision)[keyof typeof DamageDecision];
export const damageDecisionSchema = z
  .object({
    decision: z.nativeEnum(DamageDecision),
    /** Consertar agora: a especialidade do serviço que nasce na OS (quem conserta). */
    specialtyId: z.string().uuid().optional(),
  })
  .refine((v) => v.decision !== DamageDecision.FIX_NOW || Boolean(v.specialtyId), {
    message: 'Escolha a especialidade do conserto',
    path: ['specialtyId'],
  });
export type DamageDecisionInput = z.infer<typeof damageDecisionSchema>;

/** Colunas pelas quais a lista de OS pode ser ordenada; o servidor ordena antes de paginar. */
export const WORK_ORDER_SORT_KEYS = ['code', 'vehicleCode', 'type', 'status', 'openedAt', 'estimatedCompletionAt'] as const;
export type WorkOrderSort = (typeof WORK_ORDER_SORT_KEYS)[number];

export const workOrderQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  sort: z.enum(WORK_ORDER_SORT_KEYS).optional(),
  dir: z.enum(['asc', 'desc']).optional(),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
  status: z.nativeEnum(WorkOrderStatus).optional(),
  type: z.nativeEnum(WorkOrderType).optional(),
  vehicleId: z.string().uuid().optional(),
  /** Só as que ainda prendem o carro. */
  onlyOpen: z.coerce.boolean().default(false),
  /** Os três portões antes de liberar: encerrada, em inspeção, em limpeza. */
  releasing: z.coerce.boolean().default(false),
  onlyOverdue: z.coerce.boolean().default(false),
  /** Código da OS, prefixo ou placa. */
  search: z.string().trim().max(40).optional(),
});

export type OpenWorkOrderInput = z.infer<typeof openWorkOrderSchema>;
export type CreateTaskInput = z.infer<typeof createTaskSchema>;
export type FinishTaskInput = z.infer<typeof finishTaskSchema>;
export type UpdateTaskInput = z.infer<typeof updateTaskSchema>;
export type ChecklistItemInput = z.infer<typeof checklistItemSchema>;
export type UpdateEstimateInput = z.infer<typeof updateEstimateSchema>;
export type InspectionInput = z.infer<typeof inspectionSchema>;
export type CleaningChecklistInput = z.infer<typeof cleaningChecklistSchema>;
export type CleaningDamageInput = z.infer<typeof cleaningDamageSchema>;
export type WorkOrderQuery = z.infer<typeof workOrderQuerySchema>;

export interface ChecklistItemRow {
  id: string;
  sequence: number;
  description: string;
  isChecked: boolean;
  checkedAt: string | null;
  measurement: number | null;
  unit: string | null;
}

export interface TaskRow {
  id: string;
  code: string;
  description: string;
  specialtyId: string;
  specialtyName: string;
  status: TaskStatus;
  assignedToId: string | null;
  assignedToName: string | null;
  technicianId: string | null;
  technicianName: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  confirmedCatalogItemId: string | null;
  confirmedCause: string | null;
  confirmedFailureCode: string | null;
  confirmedFailureLabel: string | null;
  reopenedCount: number;
  checklist: ChecklistItemRow[];
  openMaterialRequests: number;
  /** O S01 de uma OS com evento: o serviço da falha que trouxe o carro. */
  isEventItem: boolean;
  /** Material pedido para o item, na ordem do pedido (sem os cancelados). */
  materials: {
    id: string;
    materialCode: string;
    materialDescription: string;
    quantity: number;
    unit: string;
    status: MaterialRequestStatus;
  }[];
  lastInspection: {
    result: InspectionResult;
    inspectedAt: string;
    note: string | null;
    reasonDescription: string | null;
  } | null;
}

export interface DowntimeBreakdown {
  cause: DowntimeCause;
  minutes: number;
  share: number;
}

/** Um carro na tela Limpeza: a OS já encerrada tecnicamente e o checklist da limpeza. */
export interface CleaningQueueRow {
  workOrderId: string;
  workOrderCode: string;
  vehicleId: string;
  vehicleCode: string;
  vehiclePlate: string;
  vehicleClass: VehicleClass | null;
  technology: VehicleTechnology;
  status: CleaningStatus;
  /** Desde quando o carro espera a limpeza (encerramento técnico da OS). */
  waitingSince: string;
  startedAt: string | null;
  finishedAt: string | null;
  checklist: { id: string; description: string; isChecked: boolean }[];
  damageCount: number;
  /** Avarias ainda sem decisão da Manutenção: seguram a liberação. */
  pendingDamages: number;
  /** Todos os serviços aprovados na inspeção: com a limpeza feita, o carro pode ser liberado. */
  inspectionDone: boolean;
}

export interface CleaningQueue {
  items: CleaningQueueRow[];
  doneToday: number;
}

/** O tipo de pendência da Manutenção, na ordem em que a tela os mostra. */
export const MAINTENANCE_PENDING_KINDS = ['damage', 'rework', 'overdue', 'release', 'close', 'material', 'queue', 'unassigned', 'inspection', 'backlog'] as const;
export type MaintenancePendingKind = (typeof MAINTENANCE_PENDING_KINDS)[number];

/** Uma pendência da Manutenção: um fato que espera alguém da oficina, com o carro e o atalho para resolver. */
export interface MaintenancePendingItem {
  id: string;
  kind: MaintenancePendingKind;
  severity: 'critical' | 'warning' | 'info';
  vehicleId: string;
  vehicleCode: string;
  workOrderId: string | null;
  workOrderCode: string | null;
  title: string;
  detail: string;
  /** Desde quando a pendência existe (ISO). */
  since: string;
  /** Avaria da limpeza a decidir aqui mesmo. */
  damageId?: string;
}

export interface MaintenancePending {
  items: MaintenancePendingItem[];
  generatedAt: string;
}

export interface WorkOrderDetail {
  id: string;
  code: string;
  type: WorkOrderType;
  status: WorkOrderStatus;
  vehicleId: string;
  vehicleCode: string;
  vehiclePlate: string;
  vehicleClass: VehicleClass | null;
  technology: VehicleTechnology;
  /** O que trouxe o carro: a falha do evento ou o pacote da preventiva. */
  reason: string | null;
  eventId: string | null;
  eventCode: string | null;
  openedAt: string;
  estimatedCompletionAt: string;
  techClosedAt: string | null;
  releasedAt: string | null;
  releasedByName: string | null;
  jbWorkOrderNumber: string | null;
  execution: WorkOrderExecution;
  supplierName: string | null;
  /** Kit corretivo da falha que trouxe o carro, quando cadastrado (Kaizen 2). */
  correctiveKit: { id: string; name: string; items: { materialId: string; materialCode: string; materialDescription: string; unit: string; quantity: number }[] } | null;
  /** Relógio único: minutos decorridos, ou o total travado após a liberação. */
  downtimeMinutes: number;
  /** Previsão estourada e ainda sem liberação. */
  isOverdue: boolean;
  tasks: TaskRow[];
  breakdown: DowntimeBreakdown[];
  cleaning: {
    id: string;
    status: CleaningStatus;
    startedAt: string | null;
    finishedAt: string | null;
    checklist: { id: string; sequence: number; description: string; isChecked: boolean }[];
    /** decision: PENDING até a Manutenção decidir (segura a liberação). */
    damageReports: { id: string; description: string; createdAt: string; decision: 'PENDING' | DamageDecision }[];
  } | null;
  /** Portões do RF-19/RF-22, para a tela mostrar o que falta antes de liberar. */
  gates: {
    allTasksSettled: boolean;
    allInspectionsApproved: boolean;
    cleaningDone: boolean;
    canTechClose: boolean;
    canRelease: boolean;
    blockingReasons: string[];
  };
}

export interface WorkOrderSummary {
  id: string;
  code: string;
  type: WorkOrderType;
  status: WorkOrderStatus;
  vehicleCode: string;
  vehiclePlate: string;
  vehicleClass: VehicleClass | null;
  technology: VehicleTechnology;
  reason: string | null;
  openedAt: string;
  estimatedCompletionAt: string;
  downtimeMinutes: number;
  isOverdue: boolean;
  execution: WorkOrderExecution;
  supplierName: string | null;
  taskCount: number;
  tasksDone: number;
}

// --- Histórico de manutenção: as fichas e OS do ERP-JB ---------------------
//
// Importadas das planilhas da Transppass (3-VBM0503, 4-VBM0805 e 8-VBM0404).
// São registros fechados, sem relógio nem portões: o que a OS viva do sistema
// substitui daqui para a frente. Vivem em `MaintenanceRecord`, nunca viram
// `WorkOrder`, e por isso não entram nos KPIs da garagem.

/** Tipos de ficha que contam como quebra no MKBF (carta do cliente, item 3.1.5). */
export const MAINTENANCE_BREAKDOWN_KINDS: readonly string[] = ['A', 'S', 'T'];

/** Colunas pelas quais o histórico pode ser ordenado; o servidor ordena antes de paginar. */
export const MAINTENANCE_HISTORY_SORT_KEYS = ['openedAt', 'externalOs', 'vehicleCode', 'kind', 'mechanicReg'] as const;
export type MaintenanceHistorySort = (typeof MAINTENANCE_HISTORY_SORT_KEYS)[number];

export const maintenanceHistoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  sort: z.enum(MAINTENANCE_HISTORY_SORT_KEYS).default('openedAt'),
  dir: z.enum(['asc', 'desc']).default('desc'),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
  /** Data local (AAAA-MM-DD) da abertura, inclusive nas duas pontas. */
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida').optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida').optional(),
  /** Tipo da ficha (A, S, T, G, R, PV, OF…). */
  kind: z.string().trim().max(2).optional(),
  /** Só as quebras do MKBF: fichas A, S e T. */
  onlyBreakdowns: z.coerce.boolean().default(false),
  /** Só intervenções com item preventivo (KM LIM > 0). */
  onlyPreventive: z.coerce.boolean().default(false),
  vehicleId: z.string().uuid().optional(),
  /** Número da OS, ficha, prefixo, placa ou trecho do alegado/constatado. */
  search: z.string().trim().max(60).optional(),
});
export type MaintenanceHistoryQuery = z.infer<typeof maintenanceHistoryQuerySchema>;

export interface MaintenanceHistoryRow {
  id: string;
  externalOs: string;
  ficha: string | null;
  vehicleId: string;
  vehicleCode: string;
  vehiclePlate: string;
  openedAt: string;
  kind: string;
  kindLabel: string | null;
  isPreventive: boolean;
  /** Quebra do MKBF: ficha A, S ou T. */
  isBreakdown: boolean;
  allegedCode: string | null;
  allegedText: string | null;
  allegedDetail: string | null;
  foundCode: string | null;
  foundText: string | null;
  actions: string | null;
  fieldActions: string | null;
  driverName: string | null;
  line: string | null;
  lot: string | null;
  mechanicReg: string | null;
  cost: number | null;
  partsCost: number;
  items: { componentCode: string | null; componentLabel: string; kmAtService: number | null; kmLimit: number | null; note: string | null }[];
  materials: { materialCode: string | null; description: string; quantity: number; unitCost: number; totalCost: number }[];
}

/** Totais do período filtrado (mesmos filtros da lista, sem paginação). */
export interface MaintenanceHistorySummary {
  total: number;
  breakdowns: number;
  preventive: number;
  partsCost: number;
  firstAt: string | null;
  lastAt: string | null;
  /** Tipos presentes no período, para o filtro, com a contagem de cada um. */
  kinds: { kind: string; label: string; count: number }[];
}
