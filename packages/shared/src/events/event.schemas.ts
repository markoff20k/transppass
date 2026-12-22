import { z } from 'zod';
import { FAILURE_MODE_CODES, POSITION_CODES, VMRS_SUBSYSTEM_CODES, positionRefinement, type ResolvedFlags } from '../catalog/failure-codes.js';
import { UserRole } from '../auth/auth.schemas.js';
import type { VehicleTechnology } from '../fleet/vehicle.schemas.js';
// Só valor daqui para lá: o dashboard importa deste arquivo apenas tipos, então não há ciclo em execução.
import { fleetGroupShape } from '../dashboard/dashboard.schemas.js';

/**
 * E1 — Eventos corretivos (RF-01 a RF-06).
 *
 * O evento é a porta de entrada do ciclo que o PRD chama de núcleo do MKBF:
 * falha → triagem → fila → OS → portões → liberação.
 */

export const EventOrigin = {
  CCO: 'CCO',
  OPERATOR: 'OPERATOR',
  GARAGE: 'GARAGE',
  INSPECTION: 'INSPECTION',
  CLEANING: 'CLEANING',
} as const;
export type EventOrigin = (typeof EventOrigin)[keyof typeof EventOrigin];

export const EVENT_ORIGIN_LABELS: Record<EventOrigin, string> = {
  CCO: 'CCO',
  OPERATOR: 'Operador',
  GARAGE: 'Garagem',
  INSPECTION: 'Inspeção',
  CLEANING: 'Limpeza',
};

export const EventStatus = {
  REGISTERED: 'REGISTERED',
  IN_TRIAGE: 'IN_TRIAGE',
  FIELD_SERVICE: 'FIELD_SERVICE',
  RECALLED: 'RECALLED',
  DEFERRED: 'DEFERRED',
  IN_MAINTENANCE: 'IN_MAINTENANCE',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED',
} as const;
export type EventStatus = (typeof EventStatus)[keyof typeof EventStatus];

export const EVENT_STATUS_LABELS: Record<EventStatus, string> = {
  REGISTERED: 'Registrado',
  IN_TRIAGE: 'Em triagem',
  FIELD_SERVICE: 'Socorro em campo',
  RECALLED: 'Recolhido',
  DEFERRED: 'Deferido',
  IN_MAINTENANCE: 'Em manutenção',
  CLOSED: 'Encerrado',
  CANCELLED: 'Cancelado',
};

/**
 * Item 17 — atendimento na rua: PAM (Ponto de Apoio de Manutenção, solução em até
 * 30 min) ou Socorro (carro parado há mais de 30 min, afetando a linha). Um PAM que
 * passa de PAM_LIMIT_MINUTES é reclassificado como Socorro automaticamente.
 */
export const FieldServiceKind = {
  PAM: 'PAM',
  SOCORRO: 'SOCORRO',
} as const;
export type FieldServiceKind = (typeof FieldServiceKind)[keyof typeof FieldServiceKind];

export const FIELD_SERVICE_KIND_LABELS: Record<FieldServiceKind, string> = {
  PAM: 'PAM',
  SOCORRO: 'Socorro',
};

export const FIELD_SERVICE_KIND_HINTS: Record<FieldServiceKind, string> = {
  PAM: 'Ponto de Apoio de Manutenção: solução na rua em até 30 minutos',
  SOCORRO: 'Carro parado há mais de 30 minutos, afetando a linha',
};

/** Minutos que um PAM pode durar antes de virar Socorro. */
export const PAM_LIMIT_MINUTES = 30;

/** RF-03 — os destinos da triagem (item 1: na rua, oficina ou segue na linha). */
export const TriageDestination = {
  FIELD: 'FIELD',
  RECALL: 'RECALL',
  DEFER: 'DEFER',
} as const;
export type TriageDestination = (typeof TriageDestination)[keyof typeof TriageDestination];

export const TRIAGE_DESTINATION_LABELS: Record<TriageDestination, string> = {
  FIELD: 'Atendimento na rua',
  RECALL: 'Oficina',
  DEFER: 'Segue na linha (manutenção à noite)',
};

export const FieldOutcome = {
  RESOLVED_IN_FIELD: 'RESOLVED_IN_FIELD',
  TOWED: 'TOWED',
  RETURNED_UNDER_OWN_POWER: 'RETURNED_UNDER_OWN_POWER',
  NOT_FOUND: 'NOT_FOUND',
  CANCELLED: 'CANCELLED',
} as const;
export type FieldOutcome = (typeof FieldOutcome)[keyof typeof FieldOutcome];

export const FIELD_OUTCOME_LABELS: Record<FieldOutcome, string> = {
  RESOLVED_IN_FIELD: 'Resolvido em campo',
  TOWED: 'Rebocado',
  RETURNED_UNDER_OWN_POWER: 'Retornou por meios próprios',
  NOT_FOUND: 'Carro não localizado',
  CANCELLED: 'Atendimento cancelado',
};

/**
 * Desfechos em que o carro volta a rodar sem passar pela garagem. Falha de
 * segurança nunca chega aqui: o RF-05 bloqueia antes.
 */
export const FIELD_OUTCOMES_RETURNING_TO_LINE: readonly FieldOutcome[] = [
  FieldOutcome.RESOLVED_IN_FIELD,
  FieldOutcome.NOT_FOUND,
];

// --- Registro do evento (RF-01) --------------------------------------------

/** Código composto Modo × Subsistema × Posição (padrão de codificação de falhas). */
const failureCodeInput = {
  failureModeCode: z.enum(FAILURE_MODE_CODES).optional(),
  subsystemCode: z.enum(VMRS_SUBSYSTEM_CODES).optional(),
  position: z.enum(POSITION_CODES).optional(),
};

export const createEventSchema = z.object({
  vehicleId: z.string().uuid('Selecione o carro'),
  /** Atalho do catálogo (falhas frequentes). Opcional. */
  catalogItemId: z.string().uuid().optional(),
  ...failureCodeInput,
  reportedDescription: z.string().trim().max(500).optional(),
  origin: z.nativeEnum(EventOrigin).default(EventOrigin.CCO),
  operatorId: z.string().uuid().optional(),
  lineCode: z.string().trim().max(16).optional(),
  locationDescription: z.string().trim().max(255).optional(),
  latitude: z.coerce.number().min(-90).max(90).optional(),
  longitude: z.coerce.number().min(-180).max(180).optional(),
  /** Item 12: RE de quem registra. Sem ele, a API usa a matrícula do cadastro da pessoa. */
  reporterRegistration: z.string().trim().min(1, 'Informe o RE').max(32).optional(),
  /** Item 13: data e hora do evento. Sem ela, vale a hora do registro. */
  reportedAt: z.coerce.date().optional(),
}).superRefine(positionRefinement('subsystemCode', 'position'));

/** Item 13: até quanto tempo para trás a data do evento pode ser ajustada. */
export const EVENT_BACKDATE_MAX_DAYS = 7;

/**
 * O piso da data do evento: agora menos a janela. Na correção, um evento que já está
 * mais para trás pode ficar onde está, mas não volta além disso; a data guardada nunca
 * vira âncora sozinha, senão cada edição voltaria mais uma janela.
 */
export function eventDateFloor(stored?: Date | string | null, now = Date.now()): number {
  const floor = now - EVENT_BACKDATE_MAX_DAYS * 86_400_000;
  return stored ? Math.min(floor, new Date(stored).getTime()) : floor;
}

// --- Edição do evento ---------------------------------------------------------

/**
 * Correção de um evento já registrado. Escrito à mão (o `superRefine` do registro
 * impede `.partial()`): só vem o que mudou, e `null` limpa o campo. A posição é
 * conferida de novo no servidor contra o estado mesclado.
 */
export const updateEventSchema = z
  .object({
    vehicleId: z.string().uuid('Selecione o carro').optional(),
    catalogItemId: z.string().uuid().nullable().optional(),
    failureModeCode: z.enum(FAILURE_MODE_CODES).optional(),
    subsystemCode: z.enum(VMRS_SUBSYSTEM_CODES).optional(),
    position: z.enum(POSITION_CODES).nullable().optional(),
    reportedDescription: z.string().trim().max(500).nullable().optional(),
    // Sem padrão aqui: origem ausente quer dizer "não mudou".
    origin: z.nativeEnum(EventOrigin).optional(),
    operatorId: z.string().uuid().nullable().optional(),
    lineCode: z.string().trim().max(16).nullable().optional(),
    locationDescription: z.string().trim().max(255).nullable().optional(),
    latitude: z.coerce.number().min(-90).max(90).nullable().optional(),
    longitude: z.coerce.number().min(-180).max(180).nullable().optional(),
    reporterRegistration: z.string().trim().min(1, 'Informe o RE').max(32).optional(),
    reportedAt: z.coerce.date().optional(),
  })
  // Só dá para conferir a posição aqui quando o subsistema veio junto; sem ele (só a
  // posição mudou), quem confere é o servidor, contra o subsistema guardado.
  .superRefine((v, ctx) => {
    if (v.subsystemCode !== undefined) positionRefinement<typeof v>('subsystemCode', 'position')(v, ctx);
  });

/** Estados em que o evento já terminou: só ADMIN e PCM corrigem, e sem efeito na fila nem na OS. */
export const EVENT_FINISHED_STATUSES: readonly EventStatus[] = [
  EventStatus.CLOSED,
  EventStatus.CANCELLED,
  EventStatus.DEFERRED,
];

/** Perfis que reclassificam a falha depois da triagem (os mesmos da triagem). */
export const EVENT_RECLASSIFY_ROLES: readonly UserRole[] = [UserRole.ADMIN, UserRole.PCM];

export type EventEditGroup = 'text' | 'code' | 'reportedAt' | 'vehicle';

/** Campos de cada grupo da edição; o servidor recusa o que estiver fora do alcance. */
export const EVENT_EDIT_FIELDS: Record<EventEditGroup, readonly (keyof UpdateEventInput)[]> = {
  text: ['reportedDescription', 'lineCode', 'locationDescription', 'operatorId', 'reporterRegistration', 'origin', 'latitude', 'longitude'],
  code: ['failureModeCode', 'subsystemCode', 'position', 'catalogItemId'],
  reportedAt: ['reportedAt'],
  vehicle: ['vehicleId'],
};

export interface EventEditScope {
  text: boolean;
  code: boolean;
  reportedAt: boolean;
  vehicle: boolean;
  /** Por que cada grupo bloqueado não pode mudar, para a tela explicar. */
  reasons: Partial<Record<EventEditGroup, string>>;
}

/**
 * O que ainda pode mudar no evento, pelo estado dele e pelo perfil de quem edita.
 * A mesma regra na tela (campos apagados com o motivo) e na API (recusa).
 *
 * - Antes da triagem, quem registra corrige tudo; o carro só troca enquanto nada
 *   foi copiado dele (OS, fila, atendimento na rua, checklist).
 * - Depois da triagem (ou com OS ou atendimento na rua), o texto segue livre; código
 *   e data mexem na fila e no SLA, e por isso são do ADMIN e do PCM.
 * - Encerrado, cancelado ou deferido: só ADMIN e PCM, sem data nem carro.
 * - Importado: nada muda aqui, a próxima remessa sobrescreveria.
 */
export function eventEditScope(
  event: {
    status: EventStatus;
    isImported: boolean;
    triage: unknown | null;
    fieldService: unknown | null;
    workOrderId: string | null;
    /** Só a API sabe: checklists ligados ao evento e entrada na fila. */
    dailyChecks?: number;
    hasQueueEntry?: boolean;
  },
  role: UserRole | string | null | undefined,
): EventEditScope {
  if (event.isImported) {
    const reason = 'Evento importado: corrija no sistema de origem';
    return { text: false, code: false, reportedAt: false, vehicle: false, reasons: { text: reason, code: reason, reportedAt: reason, vehicle: reason } };
  }
  const canReclassify = EVENT_RECLASSIFY_ROLES.includes(role as UserRole);
  if (EVENT_FINISHED_STATUSES.includes(event.status)) {
    const onlyPcm = canReclassify ? undefined : 'Evento encerrado: só o PCM corrige';
    return {
      text: canReclassify,
      code: canReclassify,
      reportedAt: canReclassify,
      vehicle: false,
      reasons: {
        ...(onlyPcm ? { text: onlyPcm, code: onlyPcm, reportedAt: onlyPcm } : {}),
        vehicle: 'Evento encerrado: o carro não muda',
      },
    };
  }
  const committed = Boolean(event.triage || event.fieldService || event.workOrderId || event.hasQueueEntry);
  const reasons: EventEditScope['reasons'] = {};
  const vehicleBlock = event.workOrderId
    ? 'Carro já tem OS: não pode trocar'
    : event.triage
      ? 'Evento já triado: o carro não pode trocar'
      : event.fieldService
        ? 'Evento com atendimento na rua: o carro não pode trocar'
        : event.hasQueueEntry
          ? 'Carro já está na fila: não pode trocar'
          : (event.dailyChecks ?? 0) > 0
            ? 'Evento aberto pelo checklist: o carro não pode trocar'
            : null;
  if (vehicleBlock) reasons.vehicle = vehicleBlock;
  if (committed && !canReclassify) {
    reasons.code = 'Depois da triagem, só o PCM reclassifica a falha';
  }
  return {
    text: true,
    code: !reasons.code,
    reportedAt: !reasons.reportedAt,
    vehicle: !vehicleBlock,
    reasons,
  };
}

/** Colunas pelas quais a lista de eventos pode ser ordenada; o servidor ordena antes de paginar. */
export const EVENT_SORT_KEYS = ['code', 'vehicleCode', 'failureCode', 'origin', 'status', 'reportedAt'] as const;
export type EventSort = (typeof EVENT_SORT_KEYS)[number];

/** Recortes dos cartões do topo da tela de Eventos. */
export const EVENT_ONLY_KEYS = ['awaitingTriage', 'safetyOpen'] as const;
export type EventOnly = (typeof EVENT_ONLY_KEYS)[number];

export const eventQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  /** Sem `sort`, vale a ordem de sempre (mais recente primeiro; na triagem, o mais antigo). */
  sort: z.enum(EVENT_SORT_KEYS).optional(),
  dir: z.enum(['asc', 'desc']).optional(),
  perPage: z.coerce.number().int().min(1).max(100).default(20),
  status: z.nativeEnum(EventStatus).optional(),
  vehicleId: z.string().uuid().optional(),
  /** Fila de triagem: só os que ainda esperam decisão. */
  pendingTriage: z.coerce.boolean().optional(),
  /**
   * Recorte dos cartões do topo da tela de Eventos, com a mesma conta de `GET /events/summary`:
   * `awaitingTriage` = registrados ou em triagem; `safetyOpen` = falha de segurança ainda em aberto.
   * Vence o filtro `status`.
   */
  only: z.enum(EVENT_ONLY_KEYS).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  // Filtros por coluna da tabela de eventos (texto = "contém", sem distinguir maiúsculas).
  code: z.string().trim().max(40).optional(),
  /** Prefixo ou placa do carro. */
  vehicle: z.string().trim().max(40).optional(),
  failureCode: z.string().trim().max(20).optional(),
  /** Descrição da falha: catálogo, texto do registro ou defeito do CCO. */
  failure: z.string().trim().max(80).optional(),
  origin: z.nativeEnum(EventOrigin).optional(),
  /** Só com OS aberta a partir do evento, ou só sem. */
  workOrder: z.enum(['with', 'without']).optional(),
  /** Carros 80 (lote AR9) ou 81 (lote E8): começo do prefixo do CCO. Antigo; a tela manda o recorte abaixo. */
  lot: z.enum(['80', '81']).optional(),
  /** Recorte da frota (lote, tecnologia, classe, fabricante · modelo), o mesmo dos cartões do Dashboard. */
  ...fleetGroupShape,
});

// --- Triagem (RF-03) --------------------------------------------------------

export const triageSchema = z
  .object({
    destination: z.nativeEnum(TriageDestination),
    /** Atendimento na rua: PAM (padrão) ou Socorro. */
    fieldKind: z.nativeEnum(FieldServiceKind).optional(),
    /** Obrigatório ao deferir: é decisão que adia atendimento. */
    reasonCodeId: z.string().uuid().optional(),
    note: z.string().trim().max(255).optional(),
    /** Confirmação da falha, quando o PCM reclassifica o que o CCO registrou. */
    catalogItemId: z.string().uuid().optional(),
    /**
     * Peças pedidas já na triagem. Nascem presas à falha e passam para a OS quando ela abre
     * (na hora, em Oficina e Segue na linha; no reboque, quando o atendimento na rua não resolve).
     */
    materials: z
      .array(
        z.object({
          materialId: z.string().uuid('Selecione o material'),
          quantity: z.coerce.number().positive('Quantidade deve ser maior que zero'),
        }),
      )
      .max(10, 'No máximo 10 peças por triagem')
      .optional(),
    ...failureCodeInput,
  })
  .refine((v) => v.destination !== TriageDestination.DEFER || Boolean(v.reasonCodeId), {
    message: 'Deferir exige código de motivo',
    path: ['reasonCodeId'],
  })
  .refine((v) => new Set((v.materials ?? []).map((m) => m.materialId)).size === (v.materials ?? []).length, {
    message: 'A mesma peça aparece duas vezes: some as quantidades numa linha só',
    path: ['materials'],
  })
  .superRefine(positionRefinement('subsystemCode', 'position'));

// --- Socorro em campo (RF-04) ----------------------------------------------

/** Apontamento por toque: cada passo é um botão, sem formulário. */
export const FieldStep = {
  ARRIVED: 'ARRIVED',
  STARTED: 'STARTED',
  FINISHED: 'FINISHED',
} as const;
export type FieldStep = (typeof FieldStep)[keyof typeof FieldStep];

export const fieldStepSchema = z.object({
  step: z.nativeEnum(FieldStep),
});

export const fieldOutcomeSchema = z.object({
  outcome: z.nativeEnum(FieldOutcome),
  confirmedCatalogItemId: z.string().uuid().optional(),
  /** Constatação em campo, no mesmo código do registro — base do alinhamento origem × diagnóstico. */
  confirmedFailureModeCode: z.enum(FAILURE_MODE_CODES).optional(),
  confirmedSubsystemCode: z.enum(VMRS_SUBSYSTEM_CODES).optional(),
  confirmedPosition: z.enum(POSITION_CODES).optional(),
  note: z.string().trim().max(500).optional(),
  materials: z
    .array(
      z.object({
        materialId: z.string().uuid(),
        quantity: z.coerce.number().positive(),
        serialNumber: z.string().trim().max(64).optional(),
      }),
    )
    .default([]),
})
  .superRefine(positionRefinement('confirmedSubsystemCode', 'confirmedPosition'));

/** Item 16: tempo estimado do reparo na rua, informado (ou confirmado) pelo técnico. */
export const fieldEstimateSchema = z.object({
  minutes: z.coerce.number().int('Minutos inteiros').min(5, 'No mínimo 5 minutos').max(720, 'No máximo 12 horas'),
});

/** Sugestão quando não há catálogo nem histórico: o limite do PAM. */
export const DEFAULT_FIELD_REPAIR_MINUTES = 30;

export const dispatchFieldServiceSchema = z.object({
  technicianId: z.string().uuid().optional(),
  supportVehicleCode: z.string().trim().max(16).optional(),
});

export type CreateEventInput = z.infer<typeof createEventSchema>;
export type UpdateEventInput = z.infer<typeof updateEventSchema>;
export type EventQuery = z.infer<typeof eventQuerySchema>;
export type TriageInput = z.infer<typeof triageSchema>;
export type FieldStepInput = z.infer<typeof fieldStepSchema>;
export type FieldOutcomeInput = z.infer<typeof fieldOutcomeSchema>;
export type DispatchFieldServiceInput = z.infer<typeof dispatchFieldServiceSchema>;
export type FieldEstimateInput = z.infer<typeof fieldEstimateSchema>;

/** Inteligência do catálogo exibida no registro e na triagem (RF-02). */
export interface CatalogIntelligence {
  code: string;
  description: string;
  probableCause: string | null;
  estimatedRepairMinutes: number | null;
  fieldResolutionRate: number | null;
  fieldResolutionSamples: number;
  isFastTrack: boolean;
  isSafety: boolean;
  isDeferrable: boolean;
}

/** Os quatro números do topo da tela de Eventos, contados sobre toda a base. */
export interface EventsSummary {
  registeredToday: number;
  awaitingTriage: number;
  safetyOpen: number;
  deferred: number;
}

export interface FailureEventSummary {
  id: string;
  code: string;
  vehicleId: string;
  vehicleCode: string;
  vehiclePlate: string;
  /** Modelo do chassi, lote e tecnologia: como a garagem reconhece o carro na lista. */
  vehicleModel: string | null;
  vehicleLot: string | null;
  vehicleTechnology: VehicleTechnology;
  catalogItemId: string | null;
  catalog: CatalogIntelligence | null;
  /** Código composto do registro (Modo × Subsistema × Posição) e sua leitura. */
  failureModeCode: string | null;
  subsystemCode: string | null;
  position: string | null;
  failureCode: string | null;
  failureLabel: string | null;
  /** Flags resolvidas (regras por código > item do catálogo > padrão). */
  flags: ResolvedFlags;
  reportedDescription: string | null;
  origin: EventOrigin;
  status: EventStatus;
  reportedAt: string;
  /** Item 12: RE de quem registrou. */
  reporterRegistration: string | null;
  /**
   * Só no evento aberto um a um (GET /events/:id): o nome do dono do RE, achado no
   * cadastro de usuários, técnicos ou operadores, e o usuário que lançou no sistema.
   */
  reporterName?: string | null;
  reportedByName?: string | null;
  lineCode: string | null;
  locationDescription: string | null;
  isUnscheduledReturn: boolean;
  /** Veio da remessa de dados: só leitura aqui, a próxima remessa sobrescreve. */
  isImported: boolean;
  /** Checklists ligados ao evento e entrada na fila: a tela trava o carro como a API. */
  dailyChecks: number;
  hasQueueEntry: boolean;
  closedAt: string | null;
  /** Segundos desde o registro — o SLA de triagem corre sobre isto. */
  waitingSeconds: number;
  triage: {
    destination: TriageDestination;
    decidedAt: string;
    slaSeconds: number;
    note: string | null;
  } | null;
  fieldService: {
    id: string;
    kind: FieldServiceKind;
    /** Quando o PAM passou de 30 min e virou Socorro. */
    reclassifiedAt: string | null;
    dispatchedAt: string;
    arrivedAt: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    outcome: FieldOutcome | null;
    supportVehicleCode: string | null;
    confirmedFailureCode: string | null;
    /** Item 16: estimativa gravada pelo técnico (null enquanto ninguém confirmou). */
    estimatedRepairMinutes: number | null;
    estimateSetAt: string | null;
    /** O que o sistema sugere: a mediana real de rua do subsistema; sem ela, 30 min no PAM e o tempo do catálogo no Socorro. */
    suggestedRepairMinutes: number;
    suggestionSource: 'catalog' | 'history' | 'default';
  } | null;
  workOrderId: string | null;
  workOrderCode: string | null;
  /** Abertura da OS: a data do evento não passa dela na correção. */
  workOrderOpenedAt: string | null;
}
