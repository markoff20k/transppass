import { z } from 'zod';
import type { VehicleClass, VehicleTechnology } from '../fleet/vehicle.schemas.js';
import type { MaterialRequestStatus } from '../materials/material.schemas.js';
import type { WorkOrderStage } from './work-order-stage.js';
import { FAILURE_MODE_CODES, POSITION_CODES, VMRS_SUBSYSTEM_CODES, positionRefinement } from '../catalog/failure-codes.js';
// Só valor daqui para lá: o dashboard importa deste arquivo apenas tipos, então não há ciclo em execução.
import { fleetGroupShape } from '../dashboard/dashboard.schemas.js';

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
  /** OS de limpeza ("Solicitar limpeza"): sem evento, serviço nem inspeção; fora do MKBF e dos números da oficina. */
  CLEANING: 'CLEANING',
} as const;
export type WorkOrderType = (typeof WorkOrderType)[keyof typeof WorkOrderType];

export const WORK_ORDER_TYPE_LABELS: Record<WorkOrderType, string> = {
  CORRECTIVE: 'Corretiva',
  PREVENTIVE: 'Preventiva',
  CLEANING: 'Limpeza',
};

/** Os tipos que a "Nova OS" abre; a de limpeza nasce em "Solicitar limpeza". */
export const MANUAL_WORK_ORDER_TYPES = [WorkOrderType.CORRECTIVE, WorkOrderType.PREVENTIVE] as const;

export const WorkOrderStatus = {
  /**
   * OS aberta à mão que aguarda a atuação da oficina: sinaliza a necessidade e o
   * carro segue disponível, sem relógio e sem fila, até a atuação começar.
   */
  AWAITING_ENTRY: 'AWAITING_ENTRY',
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
  AWAITING_ENTRY: 'Aguarda atuação',
  OPEN: 'Aberta',
  IN_PROGRESS: 'Em execução',
  WAITING_PART: 'Aguardando peça',
  TECH_CLOSED: 'Concluída',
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
  // Serviço parado à espera de material: o mesmo nome do carro nesse estado.
  BLOCKED_BY_MATERIAL: 'Bacalhau',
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
  RELEASE_WAIT: 'Aguarda liberar',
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
  INTERNAL: 'Oficina',
  THIRD_PARTY: 'Terceiro',
};

/**
 * Abertura manual da OS ("Nova OS"): sem evento e sem parada programada. A OS
 * do evento nasce na triagem e a da preventiva do plano na entrada da parada;
 * por isso nenhum dos dois vínculos é aceito aqui. Quem executa é sempre a
 * oficina própria.
 *
 * Abrir só sinaliza a necessidade: a OS nasce aguardando entrada e o carro
 * segue em operação. A previsão de conclusão (RN-03) e o relógio (RN-02)
 * começam na entrada do carro na garagem (`enterWorkOrderSchema`).
 */
export const openWorkOrderSchema = z
  .object({
    vehicleId: z.string().uuid('Selecione o carro'),
    type: z.enum(MANUAL_WORK_ORDER_TYPES).default(WorkOrderType.CORRECTIVE),
    jbWorkOrderNumber: z.string().trim().max(32).optional(),
    /**
     * O serviço a executar vira o primeiro item da OS (S01). Sai do cadastro
     * de tarefas (Planos), com a especialidade da tarefa...
     */
    maintenanceTaskId: z.string().uuid('Selecione o serviço').optional(),
    /** ...ou, quando a tarefa não está no cadastro, vale o texto digitado. */
    description: z.string().trim().min(3, 'Descreva o serviço').max(500).optional(),
  })
  .refine((v) => Boolean(v.maintenanceTaskId) !== Boolean(v.description), {
    message: 'Informe o serviço a executar',
    path: ['description'],
  });

/** Entrada do carro na garagem: a OS que aguardava passa a segurar o carro. */
export const enterWorkOrderSchema = z.object({
  /** RN-03 — a previsão de conclusão é obrigatória quando o carro para. */
  estimatedCompletionAt: z.coerce.date({ message: 'Informe a previsão de conclusão' }),
});

/** Cancelamento da OS que ainda aguarda entrada: o carro nunca parou por ela. */
export const cancelWorkOrderSchema = z.object({
  reason: z.string().trim().min(3, 'Diga o motivo do cancelamento').max(300),
});

/** Tarefa do cadastro (Planos) que o carro pode receber na OS avulsa. */
export interface WorkOrderOpeningTask {
  id: string;
  code: string;
  description: string;
  /** Seção do plano (Motor, Freios e Ar, Elétrica...). */
  section: string | null;
  specialtyName: string | null;
  /** "Veículos equipados com elevador"...: a tarefa só vale para essa configuração. */
  equipmentCondition: string | null;
}

/**
 * O que a tela "Nova OS" precisa saber do carro antes de enviar. Nada aqui
 * impede a abertura de um carro ativo: a OS avulsa só sinaliza e não mexe no
 * carro. As OS em aberto e a parada programada vêm como aviso, para ninguém
 * abrir em duplicidade sem saber.
 */
export interface WorkOrderOpeningCheck {
  vehicleId: string;
  vehicleCode: string;
  /** Só o carro inativo impede a abertura; null quando pode. */
  blocker: string | null;
  /** As OS do carro ainda não liberadas (na garagem ou aguardando entrada), da mais nova para a mais antiga. */
  openWorkOrders: { id: string; code: string; status: WorkOrderStatus; reason: string | null }[];
  /** A parada preventiva programada do carro, em texto pronto: aviso para a preventiva avulsa. */
  scheduledPreventive: string | null;
  /** As tarefas do plano do carro, uma vez cada: é delas que sai o serviço a executar. */
  tasks: WorkOrderOpeningTask[];
}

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
    /** Todos os mecânicos do serviço, no mesmo nível (substitui a lista inteira). */
    technicianIds: z.array(z.string().uuid()).max(12).optional(),
    specialtyId: z.string().uuid().optional(),
  })
  .refine((v) => v.technicianId !== undefined || v.technicianIds !== undefined || v.specialtyId !== undefined, { message: 'Nada para alterar' });

/** RN-13 — causa constatada vem de lista, nunca de texto livre: o código composto ou um atalho do catálogo. */
export const finishTaskSchema = z
  .object({
    confirmedCatalogItemId: z.string().uuid().optional(),
    confirmedFailureModeCode: z.enum(FAILURE_MODE_CODES).optional(),
    confirmedSubsystemCode: z.enum(VMRS_SUBSYSTEM_CODES).optional(),
    confirmedPosition: z.enum(POSITION_CODES).optional(),
    /** Código do defeito constatado na tabela da Transppass (ex.: 2503 correia do ar-condicionado). */
    confirmedFoundCode: z.string().trim().min(1).max(8).optional(),
  })
  .refine((v) => v.confirmedCatalogItemId || (v.confirmedSubsystemCode && (v.confirmedFailureModeCode || v.confirmedFoundCode)), {
    message: 'Informe o defeito constatado',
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

/** "Solicitar limpeza": abre a OS de limpeza; o carro fica parado até a Manutenção liberar. */
export const requestCleaningSchema = z.object({
  vehicleId: z.string().uuid('Selecione o carro'),
  /** Opcional, texto livre. */
  reason: z
    .string()
    .trim()
    .max(300, 'Até 300 caracteres')
    .optional()
    .transform((v) => (v ? v : undefined)),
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
  /** Carros 80 (lote AR9) ou 81 (lote E8), pelo prefixo do CCO. Antigo; a tela manda o recorte abaixo. */
  lot: z.enum(['80', '81']).optional(),
  /** Recorte da frota (lote, tecnologia, classe, fabricante · modelo), o mesmo dos cartões do Dashboard. */
  ...fleetGroupShape,
  /**
   * Período (dias de São Paulo, AAAA-MM-DD, inclusive): a OS que esteve aberta em algum momento
   * dele; a importada, pela data de abertura.
   */
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /**
   * Junta as OS importadas do sistema legado (todas encerradas) às do sistema, na mesma ordem e
   * paginação. Ficam de fora quando o filtro pede estado, liberação, atrasadas ou limpeza.
   */
  legacy: z.coerce.boolean().default(false),
});

export type OpenWorkOrderInput = z.infer<typeof openWorkOrderSchema>;
export type EnterWorkOrderInput = z.infer<typeof enterWorkOrderSchema>;
export type CancelWorkOrderInput = z.infer<typeof cancelWorkOrderSchema>;
export type CreateTaskInput = z.infer<typeof createTaskSchema>;
export type FinishTaskInput = z.infer<typeof finishTaskSchema>;
export type UpdateTaskInput = z.infer<typeof updateTaskSchema>;
export type ChecklistItemInput = z.infer<typeof checklistItemSchema>;
export type UpdateEstimateInput = z.infer<typeof updateEstimateSchema>;
export type InspectionInput = z.infer<typeof inspectionSchema>;
export type CleaningChecklistInput = z.infer<typeof cleaningChecklistSchema>;
export type CleaningDamageInput = z.infer<typeof cleaningDamageSchema>;
export type RequestCleaningInput = z.infer<typeof requestCleaningSchema>;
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

/**
 * Número da sub-OS para a tela: o número da OS e o sequencial dela, como
 * "OS-2026-000006/01". No banco a sub-OS segue "S01".
 */
export function subOsNumber(workOrderCode: string, taskCode: string): string {
  return `${workOrderCode}/${taskCode.replace(/^S/i, '').padStart(2, '0')}`;
}

export interface TaskRow {
  id: string;
  code: string;
  /** Número completo para a tela (subOsNumber): "OS-2026-000006/01". */
  number: string;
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
  /** Pedidos que seguram o serviço (sem saldo ou aguardando peça). */
  openMaterialRequests: number;
  /** Pedidos com saldo, sem o recebimento confirmado por quem pediu: não seguram o serviço. */
  pendingWithdrawals: number;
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
    blocksTask: boolean;
    /** Com número de série, quem recebe informa o número. */
    isSerialized: boolean;
    /** O pedido é o que faltou de uma entrega parcial: o pedido inteiro e quanto já saiu. `quantity` é o que falta. */
    partial?: { totalQty: number; deliveredQty: number } | null;
  }[];
  lastInspection: {
    result: InspectionResult;
    inspectedAt: string;
    note: string | null;
    reasonDescription: string | null;
    /** Quem inspecionou (o Líder que aprovou ou reprovou). */
    inspectorName: string | null;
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
  /** A OS de limpeza que nasceu no encerramento técnico da OS acima; nula na limpeza antiga e na OS de limpeza avulsa. */
  cleaningOrder: { id: string; code: string } | null;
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
  /** OS aberta à mão: o carro não parou por ela, então o fim é "concluir a OS", não liberar o carro. */
  isManual: boolean;
  /** OS de limpeza ("Solicitar limpeza"): o motivo (opcional), o perfil de quem pediu e quando. */
  request: { reason: string | null; byRole: string; at: string } | null;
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
  /** OS aberta à mão: a pendência fala em concluir a OS, não em liberar o carro. */
  isManual: boolean;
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
  /** Código alegado no evento (modo e subsistema): a conclusão do serviço já parte dele. */
  eventFailure: { failureModeCode: string | null; subsystemCode: string | null } | null;
  /** Aguardando entrada: quando a necessidade foi sinalizada. Depois da entrada: quando o carro parou. */
  openedAt: string;
  /** Sem previsão enquanto a OS aguarda entrada: ela é pedida na entrada (RN-03). */
  estimatedCompletionAt: string | null;
  /** OS aberta à mão: quando a necessidade foi sinalizada. Null na OS de evento ou de parada programada. */
  signalledAt: string | null;
  /** OS aberta à mão: nunca conta o carro como parado (sem relógio, carro no status em que está). */
  isManual: boolean;
  /** Só a OS que aguardava entrada é cancelada: quando e por quê. */
  cancelledAt: string | null;
  cancelReason: string | null;
  /**
   * Só na OS que aguarda entrada: o que a entrada na garagem encontra no carro.
   * Com outra OS já segurando o carro, o serviço se junta a ela em vez de abrir
   * um segundo relógio (RN-02).
   */
  entry: {
    /** `eventCode`: o evento (quebra) que trouxe o carro, quando a OS veio de um. */
    activeWorkOrder: { id: string; code: string; eventCode: string | null; canReceiveServices: boolean } | null;
    /** Impede a entrada agora (carro inativo, evento à espera de destino); null quando pode. */
    blocker: string | null;
  } | null;
  /** Na OS que segura o carro: as OS do mesmo carro que aguardam entrada e podem ser feitas junto. */
  awaitingSiblings: { id: string; code: string; reason: string | null }[];
  /**
   * OS ligada (limpeza que nasceu no encerramento técnico, preventiva encaixada): a OS de origem,
   * que segura o carro, corre o relógio e libera as duas juntas. Nula na OS que não é ligada.
   */
  origin: { id: string; code: string; type: WorkOrderType } | null;
  /** As OS ligadas a esta: a limpeza e a preventiva encaixada, com a situação de cada uma. */
  linked: { id: string; code: string; type: WorkOrderType; status: WorkOrderStatus }[];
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
  /** Previsão vencida e ainda sem liberação. */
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
  estimatedCompletionAt: string | null;
  downtimeMinutes: number;
  /** OS aberta à mão: nunca conta o carro como parado. */
  isManual: boolean;
  isOverdue: boolean;
  execution: WorkOrderExecution;
  supplierName: string | null;
  taskCount: number;
  tasksDone: number;
  /** Em que pé está a OS e o que falta (a mesma etapa da Fila, da TV e da página da OS). */
  stage: WorkOrderStage;
  /**
   * OS corretiva que recebeu uma preventiva ("Encaixar preventiva"): os itens da preventiva são
   * sub-OS dela. Conta nos dois filtros de tipo, Corretiva e Preventiva.
   */
  withPreventive?: boolean;
  /** OS ligada (limpeza do encerramento técnico, preventiva encaixada): a OS de origem, que segura o carro. */
  origin?: { id: string; code: string };
  /** OS importada do sistema legado: registro encerrado, sem relógio, previsão nem sub-OS. */
  legacy?: WorkOrderLegacyInfo;
}

export interface WorkOrderLegacyInfo {
  /** Número da ficha, quando a OS tem. */
  ficha: string | null;
  /** Tipo da ficha no sistema legado ("Recolhida anormal", "Socorro"…). */
  kindLabel: string | null;
  /** O que a oficina constatou, quando difere do alegado. */
  found: string | null;
  /** O que foi feito. */
  actions: string | null;
  /** Serviços e componentes lançados na ficha. */
  items: string[];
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
  /** Carros 80 (lote AR9) ou 81 (lote E8): começo do prefixo do CCO. Antigo; a tela manda o recorte abaixo. */
  lot: z.enum(['80', '81']).optional(),
  /** Recorte da frota (lote, tecnologia, classe, fabricante · modelo), o mesmo dos cartões do Dashboard. */
  ...fleetGroupShape,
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
