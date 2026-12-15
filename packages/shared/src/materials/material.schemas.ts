import { z } from 'zod';
import type { WorkOrderType } from '../work-orders/work-order.schemas.js';

/**
 * E5 — Materiais, pool e ferramentas (RF-23 a RF-28).
 *
 * A cadeia solicitado → separado → entregue registra quem recebeu na valeta,
 * e o estado "aguardando peça" tem prazo e escalona sozinho quando vence.
 */

export const MaterialRequestStatus = {
  REQUESTED: 'REQUESTED',
  SEPARATED: 'SEPARATED',
  DELIVERED: 'DELIVERED',
  WAITING_PART: 'WAITING_PART',
  CANCELLED: 'CANCELLED',
} as const;
export type MaterialRequestStatus =
  (typeof MaterialRequestStatus)[keyof typeof MaterialRequestStatus];

export const MATERIAL_REQUEST_STATUS_LABELS: Record<MaterialRequestStatus, string> = {
  REQUESTED: 'Solicitado',
  SEPARATED: 'Separado',
  DELIVERED: 'Entregue',
  WAITING_PART: 'Aguardando peça',
  CANCELLED: 'Cancelado',
};

/** Estados em que a solicitação ainda está em aberto: bloqueia a sub-OS quando `blocksTask` (RF-18). */
export const MATERIAL_STATUSES_BLOCKING: readonly MaterialRequestStatus[] = [
  MaterialRequestStatus.REQUESTED,
  MaterialRequestStatus.SEPARATED,
  MaterialRequestStatus.WAITING_PART,
];

/**
 * A solicitação segura a sub-OS? Só a que nasceu sem saldo (ou caiu em
 * "aguardando peça") e ainda não foi entregue. Com saldo no almoxarifado o
 * serviço segue, e a peça fica "a retirar" até a retirada ser confirmada.
 */
export function isRequestBlocking(r: { status: MaterialRequestStatus; blocksTask: boolean }): boolean {
  return r.blocksTask && MATERIAL_STATUSES_BLOCKING.includes(r.status);
}

/**
 * Pedido feito na triagem que ainda não tem OS: está preso à falha. Separa e reserva saldo,
 * mas só é entregue (ou retirado) depois que a OS da falha abre e o pedido passa para ela.
 */
export function isAwaitingWorkOrder(r: { workOrderId?: string | null; eventId?: string | null; status: MaterialRequestStatus }): boolean {
  return !r.workOrderId && Boolean(r.eventId) && MATERIAL_STATUSES_BLOCKING.includes(r.status);
}

/** Pedida com saldo e ainda não retirada: o serviço já pode seguir, falta confirmar a retirada. */
export function isAwaitingWithdrawal(r: { status: MaterialRequestStatus; blocksTask: boolean; workOrderId?: string | null; eventId?: string | null }): boolean {
  if (isAwaitingWorkOrder(r)) return false;
  return !r.blocksTask && (r.status === MaterialRequestStatus.REQUESTED || r.status === MaterialRequestStatus.SEPARATED);
}

/** Nome do estado para a tela: a que não segura o serviço aparece como "A retirar"; a da triagem sem OS, "Aguarda a OS". */
export function materialRequestLabel(r: { status: MaterialRequestStatus; blocksTask: boolean; workOrderId?: string | null; eventId?: string | null }): string {
  if (isAwaitingWorkOrder(r) && r.status === MaterialRequestStatus.SEPARATED) return 'Aguarda a OS';
  if (isAwaitingWorkOrder(r)) return MATERIAL_REQUEST_STATUS_LABELS[r.status];
  return isAwaitingWithdrawal(r) ? 'A retirar' : MATERIAL_REQUEST_STATUS_LABELS[r.status];
}

/** Quem pode pedir material: a oficina e o PCM (este também na triagem, antes de a OS abrir). */
export const MATERIAL_REQUEST_ROLES = ['ADMIN', 'PCM', 'MANUTENCAO', 'MECANICO'] as const;

export const PoolComponentStatus = {
  IN_STOCK: 'IN_STOCK',
  IN_USE: 'IN_USE',
  IN_WORKSHOP: 'IN_WORKSHOP',
  SCRAPPED: 'SCRAPPED',
} as const;
export type PoolComponentStatus =
  (typeof PoolComponentStatus)[keyof typeof PoolComponentStatus];

export const POOL_STATUS_LABELS: Record<PoolComponentStatus, string> = {
  IN_STOCK: 'Em saldo',
  IN_USE: 'Aplicado no carro',
  IN_WORKSHOP: 'Na Oficina',
  SCRAPPED: 'Sucateado',
};

export const requestMaterialSchema = z
  .object({
    /** Pedido da oficina: a sub-OS que precisa da peça. */
    workOrderTaskId: z.string().uuid().optional(),
    /** Pedido da triagem: a falha. Sem OS aberta, o pedido fica preso a ela até a OS abrir. */
    eventId: z.string().uuid().optional(),
    materialId: z.string().uuid('Selecione o material'),
    quantity: z.coerce.number().positive('Quantidade deve ser maior que zero'),
    /**
     * Força o bloqueio da sub-OS até a entrega (RF-18). Sem ele, quem decide é o
     * saldo: com saldo o serviço segue e a peça fica "a retirar"; sem, bloqueia.
     */
    blocksTask: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.workOrderTaskId) !== Boolean(v.eventId), {
    message: 'Informe a tarefa da OS ou a falha',
    path: ['workOrderTaskId'],
  });

/** Uma peça pedida na triagem: material e quantidade. */
export const triageMaterialSchema = z.object({
  materialId: z.string().uuid('Selecione o material'),
  quantity: z.coerce.number().positive('Quantidade deve ser maior que zero'),
});

export const separateMaterialSchema = z.object({
  serialNumber: z.string().trim().max(64).optional(),
});

export const deliverMaterialSchema = z.object({
  /** RF-23 — quem recebeu na valeta (ou retirou no balcão) fica registrado. */
  receivedByName: z.string().trim().min(2, 'Informe quem recebeu').max(120),
  serialNumber: z.string().trim().max(64).optional(),
});

/** Peça "a retirar": quem pediu confirma o recebimento na OS. Sem nome, vale o de quem confirma. */
export const confirmReceiptSchema = z.object({
  receivedByName: z.string().trim().min(2, 'Informe quem recebeu').max(120).optional(),
  serialNumber: z.string().trim().max(64).optional(),
});

/** RF-24 — aguardando peça com motivo e prazo. */
export const waitForPartSchema = z.object({
  reasonCodeId: z.string().uuid({ message: 'Selecione o motivo' }),
  expectedAt: z.coerce.date({ message: 'Informe o prazo previsto' }),
});

export const materialQuerySchema = z.object({
  status: z.nativeEnum(MaterialRequestStatus).optional(),
  workOrderId: z.string().uuid().optional(),
  /** Os pedidos de uma falha (feitos na triagem), com ou sem OS. */
  eventId: z.string().uuid().optional(),
  /** Fila única do Estoque: tudo que ainda não foi entregue. */
  onlyPending: z.coerce.boolean().default(false),
});

// --- Pool rotativo (RF-26) --------------------------------------------------

export const poolMovementSchema = z.object({
  toStatus: z.nativeEnum(PoolComponentStatus),
  workOrderTaskId: z.string().uuid().optional(),
  note: z.string().trim().max(255).optional(),
});

export const createPoolComponentSchema = z.object({
  materialId: z.string().uuid(),
  serialNumber: z.string().trim().min(1, 'Informe o número de série').max(64),
});

// --- Ferramentas (RF-28) ----------------------------------------------------

export const loanToolSchema = z.object({
  toolId: z.string().uuid(),
  workOrderTaskId: z.string().uuid().optional(),
});

export type RequestMaterialInput = z.infer<typeof requestMaterialSchema>;
export type TriageMaterialInput = z.infer<typeof triageMaterialSchema>;
export type SeparateMaterialInput = z.infer<typeof separateMaterialSchema>;
export type DeliverMaterialInput = z.infer<typeof deliverMaterialSchema>;
export type ConfirmReceiptInput = z.infer<typeof confirmReceiptSchema>;
export type WaitForPartInput = z.infer<typeof waitForPartSchema>;
export type MaterialQuery = z.infer<typeof materialQuerySchema>;
export type PoolMovementInput = z.infer<typeof poolMovementSchema>;
export type CreatePoolComponentInput = z.infer<typeof createPoolComponentSchema>;
export type LoanToolInput = z.infer<typeof loanToolSchema>;

export interface MaterialRequestRow {
  id: string;
  status: MaterialRequestStatus;
  materialId: string;
  materialCode: string;
  materialDescription: string;
  isSerialized: boolean;
  quantity: number;
  /** Segura a sub-OS até a entrega; false = pedida com saldo, "a retirar". */
  blocksTask: boolean;
  /** Saldo do material agora, para o almoxarifado conferir antes de entregar. */
  stockQty: number;
  /** Saldo livre para este pedido: o saldo menos o que os outros pedidos em aberto já reservaram. */
  availableQty: number;
  serialNumber: string | null;
  workOrderId: string | null;
  workOrderCode: string | null;
  /** Corretiva (evento, socorro), preventiva...: o Almoxarifado vê para que serviço a peça falta. */
  workOrderType: WorkOrderType | null;
  workOrderTaskId: string | null;
  /** Número da sub-OS que pediu: "OS-2026-000006/01". */
  taskNumber: string | null;
  taskDescription: string | null;
  /** No pedido preso à falha (sem OS), o carro vem da falha. */
  vehicleCode: string | null;
  /** A falha em que o pedido nasceu (triagem). Sem OS, é a referência do pedido. */
  eventId: string | null;
  eventCode: string | null;
  requestedAt: string;
  requestedByName: string | null;
  /** O mecânico do serviço que pediu a peça: a primeira sugestão de quem recebe no balcão. */
  technicianName: string | null;
  separatedAt: string | null;
  deliveredAt: string | null;
  receivedByName: string | null;
  partWaiting: {
    reasonDescription: string;
    expectedAt: string;
    isOverdue: boolean;
    escalatedAt: string | null;
    /** Quando o Almoxarifado informou que a peça chegou ("Material chegou"). */
    arrivedAt: string | null;
  } | null;
}

/** A fila do balcão do Almoxarifado: os pedidos em aberto e quantos foram entregues hoje. */
export interface MaterialQueue {
  rows: MaterialRequestRow[];
  deliveredToday: number;
}

export interface PoolComponentRow {
  id: string;
  serialNumber: string;
  status: PoolComponentStatus;
  materialCode: string;
  materialDescription: string;
  currentVehicleCode: string | null;
}

/** Item do cadastro de materiais, para seleção em solicitações e no socorro. */
export interface MaterialOption {
  id: string;
  code: string;
  description: string;
  unit: string;
  isSerialized: boolean;
  /** Referência do fabricante e saldo, para a valeta escolher sem abrir o almoxarifado. */
  manufacturerRef: string | null;
  location: string | null;
  stockQty: number;
  /**
   * Saldo livre: o saldo menos o que já foi pedido e ainda não saiu do almoxarifado.
   * É a conta que decide se o pedido segura o serviço. Só no cadastro de /materials.
   */
  availableQty?: number;
}

export interface ToolRow {
  id: string;
  code: string;
  description: string;
  /** FR.168 — suficiência de ferramental: necessária × disponível. */
  requiredQty: number;
  availableQty: number;
  calibrationDueAt: string | null;
  /** RF-28 — calibração vencida bloqueia o empréstimo. */
  isCalibrationExpired: boolean;
  loanedToName: string | null;
  loanedAt: string | null;
}

/** Kanban do almoxarifado (A3): material no ponto de pedido ou abaixo dele. */
export interface KanbanRow {
  id: string;
  code: string;
  description: string;
  unit: string;
  stockQty: number;
  reorderPoint: number;
  reorderQty: number | null;
  location: string | null;
  abcClass: string | null;
  isPreventive: boolean;
  supplierName: string | null;
  /** SLA de resposta do fornecedor, em dias. */
  supplierSlaDays: number | null;
  /** Solicitações pendentes que pedem o material agora. */
  pendingRequests: number;
}
