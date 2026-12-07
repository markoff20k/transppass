/**
 * Tom do badge de estado. O estado "neutro" (aguardando entrada, aberta,
 * solicitado, cancelada) fica no selo suave; os estados que pedem o olho (em
 * execução, parada por peça, nos portões, liberada) ganham preenchimento sólido.
 */
import { isAwaitingWithdrawal, type MaterialRequestStatus, type PreventiveBurndownStatus, type PreventiveRangeBand, type WorkOrderStatus } from '@app/shared';

/** Preventiva do mês: no prazo em verde, com atraso em âmbar, vencida sem serviço em vermelho; a vencer fica neutra. */
export function preventiveBurndownTone(status: PreventiveBurndownStatus): string {
  switch (status) {
    case 'done':
      return 'tp-badge--success';
    case 'late':
      return 'tp-badge--warning';
    case 'overdue':
      return 'tp-badge--danger';
    default:
      return '';
  }
}

/** Faixa da preventiva: oportunidade neutra, no ponto em azul, no limite em âmbar, vencida em vermelho. */
export function preventiveRangeTone(band: PreventiveRangeBand): string {
  switch (band) {
    case 'due':
      return 'tp-badge--info';
    case 'limit':
      return 'tp-badge--warning';
    case 'overdue':
      return 'tp-badge--danger';
    default:
      return '';
  }
}

export function workOrderStatusTone(status: WorkOrderStatus | string): string {
  switch (status) {
    case 'IN_PROGRESS':
      return 'tp-badge--info';
    case 'WAITING_PART':
      return 'tp-badge--warning';
    case 'TECH_CLOSED':
    case 'IN_INSPECTION':
    case 'IN_CLEANING':
      return 'tp-badge--brand';
    case 'RELEASED':
      return 'tp-badge--success';
    // Aguardando entrada: o carro segue rodando, nada parou e nada pede o olho.
    case 'AWAITING_ENTRY':
      return '';
    default:
      return '';
  }
}

/** Tom do pedido de material: o "a retirar" (pedido com saldo) lê como informativo, não como espera. */
export function materialRequestTone(r: { status: MaterialRequestStatus; blocksTask: boolean }): string {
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
