import { z } from 'zod';
import type { VehicleTechnology } from '../fleet/vehicle.schemas.js';
import type { PreventiveRangeBand } from '../dashboard/dashboard.schemas.js';

/**
 * E3 — Preventiva e quilometragem (RF-10 a RF-13, RF-25).
 *
 * A jornada do PRD (6.2): o sistema projeta o km diariamente, antecipa a
 * janela quando o carro roda acima do previsto, o PCM monta o escopo somando
 * o pacote vigente ao backlog do carro, o Estoque separa o kit em D-1 e a
 * Manutenção reserva a equipe. O carro só sai da escala com tudo confirmado
 * (RN-10); pendência dispara reprogramação com motivo (RF-13).
 */

export const ScheduleStatus = {
  PLANNED: 'PLANNED',
  CONFIRMED: 'CONFIRMED',
  IN_EXECUTION: 'IN_EXECUTION',
  DONE: 'DONE',
  RESCHEDULED: 'RESCHEDULED',
  CANCELLED: 'CANCELLED',
} as const;
export type ScheduleStatus = (typeof ScheduleStatus)[keyof typeof ScheduleStatus];

export const SCHEDULE_STATUS_LABELS: Record<ScheduleStatus, string> = {
  PLANNED: 'Programada',
  CONFIRMED: 'Confirmada',
  IN_EXECUTION: 'Em execução',
  DONE: 'Concluída',
  RESCHEDULED: 'Reprogramada',
  CANCELLED: 'Cancelada',
};

export const KitSeparationStatus = {
  PENDING: 'PENDING',
  SEPARATED: 'SEPARATED',
  CONFIRMED: 'CONFIRMED',
  CANCELLED: 'CANCELLED',
} as const;
export type KitSeparationStatus = (typeof KitSeparationStatus)[keyof typeof KitSeparationStatus];

export const KIT_STATUS_LABELS: Record<KitSeparationStatus, string> = {
  PENDING: 'Kit pendente',
  SEPARATED: 'Kit separado',
  CONFIRMED: 'Kit entregue',
  CANCELLED: 'Kit cancelado',
};

/**
 * Quantos km antes da janela o sistema começa a avisar. O PRD fala em
 * "antecipar a janela quando o carro roda acima do previsto" (RF-10).
 * ARBITRADO: 1.000 km, a validar com o PCM.
 */
export const WINDOW_ALERT_KM = 1_000;

/** Dias de antecedência para o kit (RF-25: D-1). */
export const KIT_LEAD_DAYS = 1;

// --- Entrada -----------------------------------------------------------------

export const createScheduleSchema = z.object({
  vehicleId: z.string().uuid('Selecione o carro'),
  packageId: z.string().uuid('Selecione o pacote'),
  /** Km em que a janela vence. Sugerido pela linha do tempo; o PCM pode ajustar. */
  targetKm: z.coerce.number().int().positive(),
  plannedDate: z.coerce.date().optional(),
  /** Itens do backlog do carro que entram no escopo desta parada (RF-11). */
  backlogItemIds: z.array(z.string().uuid()).default([]),
  kitId: z.string().uuid().optional(),
});

/**
 * "Encaixar preventiva": a preventiva da janela entra na OS que já segura o carro na
 * garagem. Sem parada em aberto, ela nasce com este pacote e km; com uma
 * programada, é ela que entra.
 */
export const seizeScheduleSchema = z.object({
  vehicleId: z.string().uuid('Selecione o carro'),
  /** A OS que a tela mostrou como destino: a preventiva entra nela, e não em outra escolhida depois. */
  workOrderId: z.string().uuid('Selecione a OS'),
  packageId: z.string().uuid('Selecione o pacote'),
  targetKm: z.coerce.number().int().positive(),
});

export const rescheduleSchema = z.object({
  toDate: z.coerce.date({ message: 'Informe a nova data' }),
  /** RF-13 — reprogramação sempre com código de motivo. */
  reasonCodeId: z.string().uuid({ message: 'Selecione o motivo' }),
  note: z.string().trim().max(255).optional(),
});

/** Cancelar o agendamento: mesmo motivo obrigatório da reprogramação (a mesma lista de códigos), sem data nova. */
export const cancelScheduleSchema = z.object({
  reasonCodeId: z.string({ message: 'Selecione o motivo' }).uuid({ message: 'Selecione o motivo' }),
  note: z.string().trim().max(255).optional(),
});

export const reserveTeamSchema = z.object({
  specialtyId: z.string().uuid('Selecione a especialidade'),
  headcount: z.coerce.number().int().min(1).max(20).default(1),
});

export const scheduleQuerySchema = z.object({
  status: z.nativeEnum(ScheduleStatus).optional(),
  vehicleId: z.string().uuid().optional(),
  /** Só o que ainda não aconteceu. */
  upcoming: z.coerce.boolean().default(true),
});

export type CreateScheduleInput = z.infer<typeof createScheduleSchema>;
export type SeizeScheduleInput = z.infer<typeof seizeScheduleSchema>;

/** O que o "Encaixar preventiva" fez: a parada, a OS que a recebeu e quantos serviços entraram nela. */
export interface SeizeScheduleResult {
  scheduleId: string;
  workOrderId: string;
  workOrderCode: string;
  /** A OS que segura o carro e recebeu a preventiva ligada (a OS acima é a Preventiva nova). */
  originWorkOrderId: string;
  originWorkOrderCode: string;
  packageName: string;
  tasks: number;
}
export type RescheduleInput = z.infer<typeof rescheduleSchema>;
export type CancelScheduleInput = z.infer<typeof cancelScheduleSchema>;
export type ReserveTeamInput = z.infer<typeof reserveTeamSchema>;
export type ScheduleQuery = z.infer<typeof scheduleQuerySchema>;

// --- Saída -------------------------------------------------------------------

/**
 * Situação da preventiva de um carro, pela conta do cartão das preventivas e da lista
 * Preventivas na tolerância (cada janela de km casa com um serviço):
 *  - overdue: passou do limite da tolerância sem serviço (a "Vencida" da lista);
 *  - skipped: uma janela anterior ficou sem serviço e o carro já entrou na faixa da seguinte;
 *  - in-range: na tolerância da janela, ainda sem serviço;
 *  - served: a janela atual já tem serviço (a tela mostra a próxima);
 *  - before: ainda não entrou na tolerância da próxima janela;
 *  - unknown: sem leitura de km ou fora da conta (carro de apoio, inativo): só o plano à frente do km.
 */
export const PREVENTIVE_CAR_STATES = ['overdue', 'skipped', 'in-range', 'served', 'before', 'unknown'] as const;
export type PreventiveCarState = (typeof PREVENTIVE_CAR_STATES)[number];

export interface PreventiveCarSituation {
  state: PreventiveCarState;
  /** Faixa da janela atual sem serviço, a mesma da lista Preventivas na tolerância; nula fora dela. */
  band: PreventiveRangeBand | null;
  /** A janela que a tela mostra: a atual sem serviço (vencida ou na tolerância); com ela cumprida, a próxima. */
  packageId: string;
  packageName: string;
  windowKm: number;
  intervalKm: number;
  /** Km do carro usado na conta (o de hoje com leitura recente; sem ela, o da última leitura). */
  kmNow: number;
  /**
   * `kmNow` é estimado para hoje pela média do carro, porque a última leitura de km é de um dia
   * anterior: a situação (e o "vencida") pode depender dessa estimativa. A tela que mostra o km
   * do cadastro ao lado diz com que km a situação foi calculada.
   */
  kmEstimated: boolean;
  /** Dia (AAAA-MM-DD) da última leitura de km usada na conta; nulo fora da conta do cartão. */
  lastReadingDay: string | null;
  /** Km até o gatilho da janela: negativo = já passou dele. */
  kmToWindow: number;
  /** Limite da tolerância da janela atual sem serviço e os km até ele (negativo = vencida); nulos fora dela. */
  limitKm: number | null;
  kmToLimit: number | null;
  /** Janela anterior que ficou sem serviço e não pode mais ser executada. */
  skipped: { packageName: string; triggerKm: number } | null;
}

/** RF-10 — uma linha da linha do tempo por km projetado. */
export interface KmTimelineRow {
  vehicleId: string;
  vehicleCode: string;
  vehiclePlate: string;
  technology: VehicleTechnology;
  currentKm: number;
  projectedKm: number | null;
  avgDailyKm: number | null;
  isKmDegraded: boolean;
  /** Próxima janela pelo plano vigente. */
  nextPackageId: string | null;
  nextPackageName: string | null;
  /** Modelo do carro e o plano que vale para ele (nulo: o modelo não tem plano vigente). */
  vehicleModel: string | null;
  planId: string | null;
  nextWindowKm: number | null;
  /** Km que faltam até o gatilho da janela — negativo se já passou dele (vencida só com `alert` overdue). */
  kmToWindow: number | null;
  /** Dias até a janela, pela média diária. */
  daysToWindow: number | null;
  /** Data estimada em que o carro chega à janela. */
  projectedWindowDate: string | null;
  /** Já existe parada agendada para essa janela? */
  scheduleId: string | null;
  scheduleStatus: ScheduleStatus | null;
  /** Itens de backlog aguardando a próxima parada. */
  backlogCount: number;
  alert: 'overdue' | 'due-soon' | 'ok' | 'unknown';
  /** A situação pela conta do cartão: "Vencida" aqui é a mesma da lista Preventivas na tolerância. */
  preventive: PreventiveCarSituation | null;
}

export interface ScheduleScopeRow {
  id: string;
  kind: 'task' | 'backlog';
  description: string;
  specialtyName: string | null;
  estimatedMinutes: number | null;
}

export interface ScheduleReservationRow {
  id: string;
  specialtyName: string;
  headcount: number;
  reservedAt: string;
}

export interface ScheduleRescheduleRow {
  id: string;
  fromDate: string | null;
  toDate: string;
  reasonCode: string;
  reasonDescription: string;
  actorName: string | null;
  note: string | null;
  createdAt: string;
}

export interface ScheduleDetail {
  id: string;
  status: ScheduleStatus;
  vehicleId: string;
  vehicleCode: string;
  vehiclePlate: string;
  technology: VehicleTechnology;
  packageId: string;
  packageName: string;
  planName: string;
  targetKm: number;
  currentKm: number;
  projectedDate: string;
  plannedDate: string | null;
  createdAt: string;
  /** RF-12 — as duas travas da saída da escala. */
  kitReady: boolean;
  teamReserved: boolean;
  canLeaveSchedule: boolean;
  blockingReasons: string[];
  kit: {
    id: string;
    kitId: string;
    kitName: string;
    status: KitSeparationStatus;
    separatedAt: string | null;
    confirmedAt: string | null;
    dueDate: string | null;
  } | null;
  scope: ScheduleScopeRow[];
  reservations: ScheduleReservationRow[];
  reschedules: ScheduleRescheduleRow[];
  workOrderId: string | null;
  workOrderCode: string | null;
}

export interface ScheduleSummary {
  id: string;
  status: ScheduleStatus;
  vehicleCode: string;
  vehiclePlate: string;
  packageName: string;
  targetKm: number;
  currentKm: number;
  projectedDate: string;
  plannedDate: string | null;
  kitReady: boolean;
  teamReserved: boolean;
  scopeCount: number;
  rescheduleCount: number;
}

export interface PlanPackageRow {
  id: string;
  planId: string;
  planName: string;
  planCode: string;
  planVersion: number;
  controlledDocument: string | null;
  technology: VehicleTechnology;
  code: string;
  name: string;
  intervalKm: number;
  toleranceKm: number;
  toleranceBelowKm: number | null;
  offsetKm: number;
  vehicleModel: string | null;
  taskCount: number;
  /** Previsão de execução do pacote, em minutos (60 por passo sem estimativa). */
  estimatedMinutes: number;
  kitId: string | null;
  kitName: string | null;
}

/** Um passo da preventiva, com a duração prevista (60 min quando o plano não estima). */
export interface PreventiveStep {
  description: string;
  specialtyName: string | null;
  minutes: number;
  /** Falso quando o plano não traz a estimativa e o passo conta 60 min. */
  estimated: boolean;
}

export const preventiveStepsQuerySchema = z.object({
  packageId: z.string().uuid(),
  /** Com a parada já programada do mesmo pacote, os passos são o escopo dela (pacote + backlog). */
  scheduleId: z.string().uuid().optional(),
});
export type PreventiveStepsQuery = z.infer<typeof preventiveStepsQuerySchema>;

export interface BacklogItemRow {
  id: string;
  description: string;
  source: string;
  createdAt: string;
  catalogCode: string | null;
}

/** RF-25 — o que o Estoque separa em D-1, visível ao PCM. */
export interface KitSeparationRow {
  id: string;
  scheduleId: string;
  vehicleCode: string;
  packageName: string;
  kitName: string;
  status: KitSeparationStatus;
  plannedDate: string | null;
  dueDate: string | null;
  isDueToday: boolean;
  isLate: boolean;
  items: { materialCode: string; materialDescription: string; quantity: number; unit: string }[];
}
