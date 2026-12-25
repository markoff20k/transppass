import { isBacalhau, workOrderStage, type WorkOrderStageInput, type WorkOrderStageKey } from '../work-orders/work-order-stage.js';

/**
 * O status da ficha na tela da Garagem, com os nomes que a oficina usa. Cada ficha tem um só
 * status, e quatro deles correspondem a uma caixinha marcada (O, A, B, L).
 *
 * - PENDENTE: ficha aberta, ninguém começou.
 * - SERVIÇO: mecânico trabalhando, ou as etapas seguintes (inspeção, limpeza, liberar).
 * - AGUARDANDO (A): há peça pedida, mas a ficha não está travada.
 * - BACALHAU (B): carro parado por falta de peça.
 * - OPERAÇÃO (O): carro na rua, rodando, com a ficha aberta.
 * - ENCERRADA (L): carro liberado.
 */
export const OfficeStatus = {
  PENDENTE: 'PENDENTE',
  SERVICO: 'SERVICO',
  AGUARDANDO: 'AGUARDANDO',
  BACALHAU: 'BACALHAU',
  OPERACAO: 'OPERACAO',
  ENCERRADA: 'ENCERRADA',
} as const;
export type OfficeStatus = (typeof OfficeStatus)[keyof typeof OfficeStatus];

export const OFFICE_STATUS_LABELS: Record<OfficeStatus, string> = {
  PENDENTE: 'Pendente',
  SERVICO: 'Serviço',
  AGUARDANDO: 'Aguardando',
  BACALHAU: 'Bacalhau',
  OPERACAO: 'Operação',
  ENCERRADA: 'Encerrada',
};

/** O que cada status quer dizer, em uma frase: a dica do selo e do filtro em toda tela. */
export const OFFICE_STATUS_HINTS: Record<OfficeStatus, string> = {
  PENDENTE: 'Ficha aberta na oficina e nenhum serviço começou.',
  SERVICO: 'Mecânico trabalhando no carro, ou uma das etapas seguintes: inspeção, limpeza ou liberação.',
  AGUARDANDO: 'Há peça solicitada ao Almoxarifado, mas o carro não está travado: outro serviço segue andando.',
  BACALHAU: 'Carro parado por falta de peça: nenhum serviço anda enquanto ela não chega.',
  OPERACAO: 'Carro rodando na rua com a ficha aberta; o serviço será feito quando ele entrar na garagem.',
  ENCERRADA: 'Serviço concluído e carro liberado para a operação.',
};

export type OfficeBox = 'O' | 'A' | 'B' | 'L';

/** A caixinha que cada status marca; PENDENTE e SERVIÇO não marcam nenhuma. */
export const OFFICE_STATUS_BOX: Record<OfficeStatus, OfficeBox | null> = {
  PENDENTE: null,
  SERVICO: null,
  AGUARDANDO: 'A',
  BACALHAU: 'B',
  OPERACAO: 'O',
  ENCERRADA: 'L',
};

/** Status de ficha aberta, na ordem dos contadores da tela. */
export const OFFICE_OPEN_STATUSES: readonly OfficeStatus[] = ['PENDENTE', 'SERVICO', 'OPERACAO', 'AGUARDANDO', 'BACALHAU'];

export interface OfficeStatusInput extends WorkOrderStageInput {
  /** Pedidos de peça ainda em aberto na ficha (solicitado ou separado, sem entrega). */
  openPartRequests: number;
}

/** A etapa dentro do SERVIÇO que a tela mostra ao lado do selo ("SERV. INSPEÇÃO"). */
const SERVICE_STEP: Partial<Record<WorkOrderStageKey, string>> = {
  REWORK: 'retrabalho',
  AWAITING_TECH_CLOSE: 'encerrar',
  AWAITING_INSPECTION: 'inspeção',
  CLEANING_DAMAGE: 'avaria',
  AWAITING_CLEANING: 'limpeza',
  IN_CLEANING: 'limpeza',
  READY_TO_RELEASE: 'liberar',
};

/** Enquanto o serviço não terminou, a peça pedida põe a ficha em AGUARDANDO. */
const BEFORE_TECH_CLOSE: readonly WorkOrderStageKey[] = ['NO_TASKS', 'TO_START', 'IN_PROGRESS', 'REWORK', 'BACALHAU'];

/**
 * Deriva o status da ficha. A ordem importa: liberada e na rua vêm antes de tudo; o Bacalhau
 * (carro travado por peça) vence a peça apenas pedida; a peça pedida vence o andamento do
 * serviço; o que sobra é serviço andando ou ficha que ninguém começou.
 */
export function officeStatusOf(wo: OfficeStatusInput): OfficeStatus {
  if (wo.releasedAt || wo.status === 'RELEASED') return 'ENCERRADA';
  if (wo.status === 'AWAITING_ENTRY') return 'OPERACAO';

  const stage = workOrderStage(wo).key;
  const tasks = wo.tasks.filter((t) => t.status !== 'CANCELLED');
  // Depois do encerramento técnico a ficha já está no caminho da liberação: peça não trava mais.
  const working = BEFORE_TECH_CLOSE.includes(stage);

  if (wo.status === 'WAITING_PART' || (working && isBacalhau({ status: wo.status, tasks }))) return 'BACALHAU';
  if (working && wo.openPartRequests > 0) return 'AGUARDANDO';

  if (stage === 'NO_TASKS' || stage === 'TO_START') return 'PENDENTE';
  return 'SERVICO';
}

/** A etapa do SERVIÇO em uma palavra, ou nulo quando é o próprio serviço andando. */
export function officeStageOf(wo: OfficeStatusInput): { key: WorkOrderStageKey; label: string | null } {
  const key = workOrderStage(wo).key;
  return { key, label: officeStatusOf(wo) === 'SERVICO' ? (SERVICE_STEP[key] ?? null) : null };
}

