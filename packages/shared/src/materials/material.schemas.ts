import { z } from 'zod';
import { WORK_ORDER_TYPE_LABELS, type WorkOrderType } from '../work-orders/work-order.schemas.js';
import type { ScheduleStatus } from '../scheduling/scheduling.schemas.js';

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

/**
 * Pedido de peça do kit da preventiva: nasce de "Informar prazo" num item do kit sem saldo,
 * antes de a parada ter OS. Não tem OS nem falha; aparece dentro da linha do kit, nunca solto.
 */
export function isKitRequest(r: { workOrderId?: string | null; eventId?: string | null }): boolean {
  return !r.workOrderId && !r.eventId;
}

/** O tipo que a fila do Almoxarifado mostra embaixo da OS, na linha do kit. */
export const KIT_TYPE_LABEL = 'Kit da preventiva';

/** O tipo do pedido na fila do Almoxarifado: "Corretiva", "Preventiva", "Limpeza" ou "Pedido na triagem". */
export function requestTypeLabel(r: { workOrderId?: string | null; eventId?: string | null; workOrderType?: WorkOrderType | null }): string {
  if (isKitRequest(r)) return KIT_TYPE_LABEL;
  if (!r.workOrderId) return 'Pedido na triagem';
  return r.workOrderType ? WORK_ORDER_TYPE_LABELS[r.workOrderType] : '';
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
  IN_USE: 'No carro',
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
    message: 'Informe o serviço da OS ou a falha',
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

/**
 * Entrega parcial: o saldo livre não cobre o pedido inteiro. O Almoxarifado entrega o que tem,
 * e o que falta vira um pedido novo para o mesmo serviço, que segue aguardando a peça.
 */
export const deliverPartialSchema = z.object({
  receivedByName: z.string().trim().min(2, 'Informe quem recebeu').max(120),
  serialNumber: z.string().trim().max(64).optional(),
  /** Quanto entregar agora. Sem ela, todo o saldo livre. Sempre menor que a quantidade pedida. */
  quantity: z.coerce.number().positive('Quantidade deve ser maior que zero').optional(),
});

/** O pedido segura o serviço, ainda sem prazo, e o saldo livre cobre só uma parte: cabe a entrega parcial. */
export function canDeliverPartial(r: {
  status: MaterialRequestStatus;
  blocksTask: boolean;
  workOrderId?: string | null;
  quantity: number;
  availableQty: number;
}): boolean {
  return r.status === MaterialRequestStatus.REQUESTED && r.blocksTask && Boolean(r.workOrderId) && r.availableQty > 0 && r.availableQty < r.quantity;
}

/** Entrega do kit da preventiva na valeta: quem recebeu fica registrado, e o saldo de cada item baixa aqui. */
export const deliverKitSchema = z.object({
  receivedByName: z.string().trim().min(2, 'Informe quem recebeu').max(120),
});

/**
 * "Devolver kit": quanto de cada item volta ao saldo (de 0 até o que saiu na entrega). O item que
 * não vem na lista volta inteiro; o que não volta fica registrado como usado. Observação opcional.
 */
export const returnKitSchema = z.object({
  items: z
    .array(z.object({ materialId: z.string().min(1), quantity: z.coerce.number().min(0, 'A quantidade não pode ser negativa') }))
    .max(200)
    .optional(),
  note: z.string().trim().max(255).optional(),
});

/** "Kit foi usado": o kit entregue foi consumido na oficina; nada volta ao saldo. Observação opcional. */
export const kitUsedSchema = z.object({
  note: z.string().trim().max(255).optional(),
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
export type DeliverPartialInput = z.infer<typeof deliverPartialSchema>;
export type DeliverKitInput = z.infer<typeof deliverKitSchema>;
export type ReturnKitInput = z.infer<typeof returnKitSchema>;
export type KitUsedInput = z.infer<typeof kitUsedSchema>;

/**
 * Compra em aberto do material (registrada na Agenda de reposição e ainda não recebida). Com ela,
 * a chegada da peça se registra em "Compra chegou": "Peça chegou" somaria o saldo uma segunda vez.
 */
export interface OpenPurchaseRef {
  id: string;
  quantity: number;
  /** Previsão de chegada: o dia (AAAA-MM-DD, São Paulo). */
  expectedAt: string;
}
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
  /**
   * O pedido é o que faltou de uma entrega parcial: quanto foi pedido ao todo e quanto já saiu.
   * `quantity` é o que ainda falta. Null no pedido comum.
   */
  partial?: { totalQty: number; deliveredQty: number } | null;
  /** O material tem compra a caminho: a chegada se registra em "Compra chegou", não em "Peça chegou". */
  openPurchase?: OpenPurchaseRef | null;
}

/**
 * A situação do kit da preventiva na fila, já decidida no servidor:
 * separate "A separar", noStock "Sem saldo", waiting "Aguardando peça", overdue "Prazo vencido",
 * deliver "Levar à valeta" (kit separado, parada em aberto), return "A devolver" (kit entregue e a
 * parada foi cancelada depois: os itens voltam ao saldo pela ação "Devolver kit").
 */
export type KitQueueSituation = 'separate' | 'noStock' | 'waiting' | 'overdue' | 'deliver' | 'return';

/** Um item do kit, com o saldo de agora e a espera aberta (prazo informado), se houver. */
export interface KitQueueItem {
  materialId: string;
  materialCode: string;
  materialDescription: string;
  unit: string;
  quantity: number;
  stockQty: number;
  /** Saldo livre: o saldo menos o que os pedidos em aberto (solicitados e separados) já reservaram. */
  availableQty: number;
  /** O saldo livre cobre a quantidade do kit. */
  covered: boolean;
  /** Prazo informado para o item em falta: o pedido de peça do kit ainda em aberto. */
  waiting: { requestId: string; reasonDescription: string; expectedAt: string; isOverdue: boolean } | null;
  /** O material tem compra a caminho: a chegada do item se registra em "Compra chegou". */
  openPurchase?: OpenPurchaseRef | null;
}

/** O kit da preventiva como linha da fila do Almoxarifado, na mesma ordem dos pedidos (mais antigo primeiro). */
export interface KitQueueRow {
  /** A separação do kit (KitSeparation): é o `:id` das rotas /materials/kits. */
  id: string;
  /** A parada programada. */
  scheduleId: string;
  /** CONFIRMED só na linha "A devolver": o kit entregue de uma parada cancelada. */
  status: 'PENDING' | 'SEPARATED' | 'CONFIRMED';
  situation: KitQueueSituation;
  vehicleCode: string;
  packageName: string;
  targetKm: number;
  kitName: string;
  scheduleStatus: ScheduleStatus;
  plannedDate: string | null;
  /** A véspera da parada: até quando separar. */
  dueDate: string | null;
  /** Dias de São Paulo de hoje até a parada: 0 hoje, 1 amanhã, negativo já passou; null = em execução sem data. */
  stopInDays: number | null;
  /** A chave de ordem na fila, intercalada com o `requestedAt` dos pedidos. */
  queuedAt: string;
  items: KitQueueItem[];
  /** Itens sem saldo livre e ainda sem prazo informado. */
  missingCount: number;
  separatedAt: string | null;
  separatedByName: string | null;
  /** Só na linha "A devolver": quando o kit foi entregue e quando a parada foi cancelada. Os itens são os que saíram na entrega. */
  deliveredAt?: string | null;
  cancelledAt?: string | null;
}

/**
 * A resposta da devolução do kit: a linha sai da fila. RETURNED = algum item voltou ao saldo (`items`);
 * USED = o kit foi baixado como usado e nada voltou. O que não voltou está em `usedItems`.
 */
export interface KitReturnResult {
  id: string;
  scheduleId: string;
  status: 'RETURNED' | 'USED';
  returnedAt: string;
  /** O que voltou ao saldo. */
  items: { materialId: string; code: string; quantity: number }[];
  /** O que foi consumido na oficina e não voltou. */
  usedItems: { materialId: string; code: string; quantity: number }[];
}

/** A resposta da entrega do kit: ele sai da fila, com a baixa do saldo de cada item já feita. */
export interface KitDeliveryResult {
  id: string;
  scheduleId: string;
  status: 'CONFIRMED';
  deliveredAt: string;
  receivedByName: string;
}

/** A fila do balcão do Almoxarifado: os pedidos em aberto, os kits das paradas e quantos saíram hoje. */
export interface MaterialQueue {
  rows: MaterialRequestRow[];
  kits: KitQueueRow[];
  /** Pedidos e kits entregues hoje. */
  deliveredToday: number;
  /** Os kits dentro de `deliveredToday`. */
  deliveredKitsToday: number;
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
