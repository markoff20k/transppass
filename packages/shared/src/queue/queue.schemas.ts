import { z } from 'zod';
import type { VehicleStatus, VehicleTechnology } from '../fleet/vehicle.schemas.js';
import type { TaskStatus, WorkOrderType } from '../work-orders/work-order.schemas.js';
import type { WorkOrderStage } from '../work-orders/work-order-stage.js';

/**
 * E2 — Priorização e fila (RF-07 a RF-09).
 *
 * O PRD chama esta a jornada da "autoridade que vira registro": arrastar um
 * carro na fila é uma decisão de gestão, e o sistema exige o motivo antes de
 * confirmar. O registro é imutável e as previsões de todos os afetados são
 * recalculadas.
 */

export const QueueStatus = {
  WAITING: 'WAITING',
  IN_SERVICE: 'IN_SERVICE',
  DONE: 'DONE',
  CANCELLED: 'CANCELLED',
} as const;
export type QueueStatus = (typeof QueueStatus)[keyof typeof QueueStatus];

export const QUEUE_STATUS_LABELS: Record<QueueStatus, string> = {
  WAITING: 'Aguardando',
  IN_SERVICE: 'Em atendimento',
  DONE: 'Concluído',
  CANCELLED: 'Cancelado',
};

/**
 * Criticidade que define a ordem padrão automática (RF-07).
 *
 * ARBITRADO: o PRD pede "ordem padrão automática por criticidade" sem definir
 * a escala. Esta é a proposta, derivada das flags do catálogo que o próprio
 * PRD usa para dirigir o processo. Deve ser validada com PCM e Manutenção.
 */
export const CRITICALITY = {
  /** Falha de segurança: não pode rodar, não pode ser deferida (RF-05). */
  SAFETY: 100,
  /** Fast-track do catálogo: entra na frente por decisão do próprio catálogo. */
  FAST_TRACK: 80,
  /** Preventiva com janela agendada: tem data para cumprir. */
  PREVENTIVE: 50,
  /** Carro trazido pelo socorro ou pelo PAM: já parou a operação na rua. */
  FIELD_SERVICE: 40,
  /** Corretivo comum. */
  STANDARD: 30,
  /** OS aberta à mão: entra atrás de toda quebra; a fila se reordena à mão se preciso. */
  MANUAL: 20,
  /** Deferido antes: já esperou uma vez, entra pelo backlog. */
  DEFERRED: 10,
} as const;

/** Nome da criticidade para a tela; valor fora da escala cai na faixa de baixo mais próxima. */
export function criticalityLabel(value: number): string {
  if (value >= CRITICALITY.SAFETY) return 'Segurança';
  if (value >= CRITICALITY.FAST_TRACK) return 'Fast-track';
  if (value >= CRITICALITY.PREVENTIVE) return 'Preventiva';
  if (value >= CRITICALITY.FIELD_SERVICE) return 'Socorro/PAM';
  // Corretiva sem prioridade especial. O tipo da OS (Corretiva, Preventiva) vai em cima, no mesmo selo.
  if (value >= CRITICALITY.STANDARD) return 'Normal';
  if (value >= CRITICALITY.MANUAL) return 'OS manual';
  return 'Adiada';
}

/** Minutos assumidos quando o catálogo não estima o reparo. */
export const DEFAULT_REPAIR_MINUTES = 180;

export const reorderQueueSchema = z.object({
  queueEntryId: z.string().uuid(),
  toPosition: z.coerce.number().int().min(1),
  /** Opcional: arrastar o cartão muda a posição na hora; a mudança fica no histórico com quem moveu. */
  reasonCodeId: z.string().uuid({ message: 'Motivo inválido' }).optional(),
  note: z.string().trim().max(255).optional(),
});

export const queueQuerySchema = z.object({
  status: z.nativeEnum(QueueStatus).optional(),
  includeFinished: z.coerce.boolean().default(false),
});

export type ReorderQueueInput = z.infer<typeof reorderQueueSchema>;
export type QueueQuery = z.infer<typeof queueQuerySchema>;

/** Janela da reincidência: OS corretivas do mesmo carro nestes dias contam como repetição. */
export const RECURRENCE_DAYS = 15;

/** Um serviço da OS na tela da garagem: o que é, em que pé está e quem pegou. */
export interface QueueTaskRow {
  id: string;
  description: string;
  specialtyName: string | null;
  status: TaskStatus;
  /** Reprovado na inspeção e de volta para o mecânico (mesma regra da etapa "Retrabalho"). */
  isRework: boolean;
  /** Como a garagem chama o mecânico: o primeiro nome do técnico. */
  technicianName: string | null;
  startedAt: string | null;
}

export interface QueueEntryRow {
  id: string;
  position: number;
  criticality: number;
  isFastTrack: boolean;
  status: QueueStatus;
  vehicleId: string;
  vehicleCode: string;
  vehiclePlate: string;
  /** Modelo do chassi e tecnologia: como a garagem reconhece o carro, junto do prefixo (a placa não). */
  vehicleModel: string | null;
  vehicleTechnology: VehicleTechnology;
  /** Classe e estado do carro: a figura do ônibus no cartão, como no Quadro de OS. */
  vehicleClass: string | null;
  vehicleStatus: VehicleStatus;
  eventId: string | null;
  eventCode: string | null;
  failureDescription: string | null;
  isSafety: boolean;
  workOrderId: string | null;
  workOrderCode: string | null;
  /** Tipo da OS (Corretiva, Preventiva): aparece ao lado do selo de criticidade, que diz só a prioridade. */
  workOrderType: WorkOrderType | null;
  enteredAt: string;
  startedAt: string | null;
  /** Previsão recalculada a cada mudança de fila (RF-09). */
  estimatedCompletionAt: string | null;
  /** Prazo dado na própria OS: a mesma régua dos Avisos e de "OS com prazo estourado". */
  workOrderDueAt?: string | null;
  estimatedRepairMinutes: number;
  /** Horas que o carro já está parado nesta fila. */
  waitingHours: number;
  /** OS aberta à mão: o carro segue rodando, então a linha não conta tempo parado. */
  isManual: boolean;
  /** Em que pé está a OS e o que falta: a etapa real do processo, a mesma da página da OS. */
  stage: WorkOrderStage | null;
  /** Os serviços abertos da OS, na ordem do código (os concluídos e cancelados ficam de fora). */
  tasks: QueueTaskRow[];
  /** OS corretivas do carro abertas nos últimos RECURRENCE_DAYS dias, contando a atual. */
  recentCorrectives: number;
  /** Alguma dessas outras OS foi no mesmo sistema da falha atual. */
  repeatsSameSystem: boolean;
}

/** Um carro numa contagem da garagem: a OS, o motivo e a hora que importa para a conta. */
export interface GarageCarRow {
  vehicleCode: string;
  workOrderId: string;
  workOrderCode: string;
  reason: string | null;
  /** Desde quando (pendência, bacalhau, aguarda atuação) ou quando saiu (liberados hoje). */
  at: string;
}

/** O placar da garagem: o que a tela da oficina mostra além da fila. */
export interface GarageBoard {
  generatedAt: string;
  /** Carros parados à espera de peça (estado Bacalhau). */
  bacalhau: GarageCarRow[];
  /** OS abertas à mão que esperam a oficina atuar; o carro segue rodando. */
  awaitingEntry: GarageCarRow[];
  /** OS liberadas desde a meia-noite, da mais recente para a mais antiga (conta OS, não carros). */
  releasedToday: GarageCarRow[];
  /**
   * A OS aberta mais antiga, contando desde quando foi sinalizada ou aberta. Inclui a OS que
   * aguarda atuação: é pendência da oficina, mesmo com o carro rodando.
   */
  oldestOpen: GarageCarRow | null;
}

export interface QueueChangeRow {
  id: string;
  fromPosition: number | null;
  toPosition: number | null;
  reasonCode: string;
  reasonDescription: string;
  actorName: string | null;
  isSystemGenerated: boolean;
  note: string | null;
  createdAt: string;
}
