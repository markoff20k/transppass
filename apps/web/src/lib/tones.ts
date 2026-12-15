/**
 * Tom do badge de estado. O estado "neutro" (aguardando entrada, aberta,
 * solicitado, cancelada) fica no selo suave; os estados que pedem o olho (em
 * execução, parada por peça, nos portões, liberada) ganham preenchimento sólido.
 */
import { isAwaitingWithdrawal, isAwaitingWorkOrder, type MaterialRequestStatus, type PreventiveBurndownStatus, type PreventiveRangeBand, type TaskStatus, type WorkOrderStatus } from '@app/shared';

/** Serviço da OS: em execução e em inspeção em azul, Bacalhau em âmbar (o mesmo de "Aguardando peça"), reprovado em vermelho. */
export function taskStatusTone(status: TaskStatus | string): string {
  switch (status) {
    case 'APPROVED':
    case 'DONE':
      return 'tp-badge--success';
    case 'IN_PROGRESS':
    case 'IN_INSPECTION':
      return 'tp-badge--info';
    case 'BLOCKED_BY_MATERIAL':
      return 'tp-badge--warning';
    case 'REJECTED':
      return 'tp-badge--danger';
    default:
      return '';
  }
}

/** Preventiva do mês: no prazo em verde; com atraso e vencida em roxo (atraso é roxo em toda tela, âmbar é peça); a vencer fica neutra. */
export function preventiveBurndownTone(status: PreventiveBurndownStatus): string {
  switch (status) {
    case 'done':
      return 'tp-badge--success';
    case 'late':
    case 'overdue':
      return 'tp-badge--pending';
    default:
      return '';
  }
}

/** Tolerância da preventiva: escala roxa própria, que não repete a cor de nenhuma criticidade. */
export function preventiveRangeTone(band: PreventiveRangeBand): string {
  return `tp-badge--tol-${band}`;
}

export function workOrderStatusTone(status: WorkOrderStatus | string): string {
  switch (status) {
    case 'IN_PROGRESS':
      return 'tp-badge--info';
    case 'WAITING_PART':
      return 'tp-badge--warning';
    // Concluída: o serviço está pronto, verde como a liberada (cliente, 13/12/2026).
    case 'TECH_CLOSED':
      return 'tp-badge--success';
    // Inspeção e limpeza: ainda tem gente no carro, o mesmo azul de "Em execução".
    // Laranja fica só para botão (10/12/2026).
    case 'IN_INSPECTION':
    case 'IN_CLEANING':
      return 'tp-badge--info';
    case 'RELEASED':
      return 'tp-badge--success';
    // Aguardando entrada: o carro segue rodando, nada parou e nada pede o olho.
    case 'AWAITING_ENTRY':
      return '';
    default:
      return '';
  }
}

/**
 * Tom do pedido de material: o "a retirar" (pedido com saldo) lê como informativo, não como espera;
 * o da triagem que aguarda a OS da falha, espera (cinza).
 */
export function materialRequestTone(r: { status: MaterialRequestStatus; blocksTask: boolean; workOrderId?: string | null; eventId?: string | null }): string {
  if (isAwaitingWorkOrder(r)) return r.status === 'SEPARATED' ? '' : materialRequestStatusTone(r.status);
  return isAwaitingWithdrawal(r) ? 'tp-badge--info' : materialRequestStatusTone(r.status);
}

export function materialRequestStatusTone(status: MaterialRequestStatus | string): string {
  switch (status) {
    case 'SEPARATED':
      return 'tp-badge--info';
    case 'DELIVERED':
      return 'tp-badge--success';
    case 'WAITING_PART':
      return 'tp-badge--warning';
    default:
      return '';
  }
}
