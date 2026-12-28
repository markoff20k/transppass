import { z } from 'zod';

// ---------------------------------------------------------------------------
// Ações recomendadas (tela Preventiva): o sistema acha os candidatos e calcula o
// ganho pelos dados dos últimos 90 dias; a ia.Transppass prioriza e redige. Um
// clique abre a confirmação e a confirmação dispara o fluxo de verdade (OS,
// parada, aviso ao Almoxarifado). Recalculadas a cada 2 h.
// ---------------------------------------------------------------------------

export const RECOMMENDED_ACTION_KINDS = ['SEIZE', 'ADVANCE', 'INSPECT', 'CAMPAIGN', 'PARTS'] as const;
export type RecommendedActionKind = (typeof RECOMMENDED_ACTION_KINDS)[number];

/** O nome do tipo, como a tela escreve acima do título. */
export const RECOMMENDED_ACTION_KIND_LABELS: Record<RecommendedActionKind, string> = {
  SEIZE: 'Encaixar preventiva',
  ADVANCE: 'Preventiva antecipada',
  INSPECT: 'Inspeção dirigida',
  CAMPAIGN: 'Inspeção em grupo',
  PARTS: 'Peça antecipada',
};

export const RECOMMENDED_ACTION_STATUSES = ['OPEN', 'DONE', 'DISMISSED', 'EXPIRED'] as const;
export type RecommendedActionStatus = (typeof RECOMMENDED_ACTION_STATUSES)[number];

/** De quanto em quanto tempo a análise roda sozinha. */
export const RECOMMENDATIONS_REFRESH_HOURS = 2;
/** O período da conta: os últimos 90 dias até o último dia com km da frota. */
export const RECOMMENDATIONS_WINDOW_DAYS = 90;
/** Quantas ações abertas a tela mostra no máximo (as de maior ganho). */
export const RECOMMENDATIONS_MAX_OPEN = 6;
/** Ação dispensada não volta por este tempo, mesmo que os dados continuem pedindo. */
export const RECOMMENDATIONS_DISMISS_DAYS = 30;

/** Um carro da ação: o prefixo do CCO e o porquê dele estar na lista. */
export interface RecommendedActionVehicle {
  vehicleId: string;
  code: string;
  ccoPrefix: string | null;
  /** "modelo · tecnologia". */
  model: string | null;
  /** O motivo do carro, curto: "4 voltas do ar-condicionado", "parado na OS-0123". */
  note: string | null;
  /** O carro já tem OS aberta: fica fora da confirmação (o serviço entra por ela). */
  blocked: string | null;
  /**
   * Horas estimadas da preventiva do carro (Encaixar preventiva e Preventiva antecipada): a soma das
   * tarefas do pacote, de meia em meia hora. O simulador do mês e a linha "Liberação prevista" da
   * confirmação usam essa duração. Sem estimativa (null): 7 h, dita como padrão.
   */
  hours?: number | null;
}

/** Uma peça que falta para as preventivas da semana. */
export interface RecommendedActionPart {
  materialId: string;
  code: string;
  description: string;
  unit: string;
  need: number;
  stock: number;
  missing: number;
}

/**
 * O potencial da ação, pelo que aconteceu nos últimos 90 dias: quantas quebras ela pode
 * evitar, o MKBF da frota sem elas e o custo de peças de corretiva que deixa de existir.
 */
export interface RecommendedActionGain {
  /** Quebras evitáveis no período da conta (estimativa). */
  breakdowns: number;
  /** MKBF da frota hoje e com as quebras evitadas, em km. */
  mkbfNow: number | null;
  mkbfAfter: number | null;
  /** mkbfAfter − mkbfNow, em km (0 sem ganho). */
  mkbfGain: number;
  /** Reais por mês em peças de corretiva (30 dias). */
  costMonth: number;
  /** Força do ganho entre as ações abertas: 1 (menor) a 3 (maior). */
  level: 1 | 2 | 3;
  /** Quando a ação não mexe nas quebras: o que ela evita (ex.: "Evita parar o carro de novo"). */
  note: string | null;
}

/** O que a confirmação criou, com o caminho para abrir. */
export interface RecommendedActionResultItem {
  label: string;
  href: string | null;
}

export interface RecommendedAction {
  id: string;
  kind: RecommendedActionKind;
  status: RecommendedActionStatus;
  rank: number;
  title: string;
  /** Uma frase com o porquê, em números. */
  reason: string;
  /** O texto do botão: o que o clique faz ("Abrir 6 inspeções"). */
  button: string;
  vehicles: RecommendedActionVehicle[];
  /** O que acontece ao confirmar, passo a passo (o painel mostra numerado). */
  steps: string[];
  gain: RecommendedActionGain;
  detail: {
    packageId?: string;
    packageName?: string;
    targetKm?: number;
    /** Sistema da falha que volta (Inspeção dirigida e em grupo). */
    system?: string;
    /** Serviço que a OS leva (S01). */
    service?: string;
    /** OS que segura o carro (Encaixar). */
    workOrderId?: string;
    workOrderCode?: string;
    /** Peças que faltam (Peça antecipada). */
    parts?: RecommendedActionPart[];
    /** Preventivas da semana que usam as peças. */
    preventives?: number;
    /** Dia sugerido para a parada (Preventiva antecipada), AAAA-MM-DD. */
    plannedDate?: string;
    /** Grupo da inspeção em grupo: modelo e lote. */
    group?: string;
  };
  writtenBy: 'ia' | 'rules';
  generatedAt: string;
  decidedAt: string | null;
  decidedByName: string | null;
  dismissReason: string | null;
  result: RecommendedActionResultItem[] | null;
}

/** A base da conta: a frota nos 90 dias. */
export interface RecommendedActionsBaseline {
  from: string;
  to: string;
  km: number;
  breakdowns: number;
  mkbf: number | null;
  /** Custo de peças de corretiva por mês (30 dias) no período. */
  correctiveMonth: number;
}

export interface RecommendedActions {
  /** never: a análise ainda não rodou; ready: rodou (com ou sem ação aberta). */
  status: 'never' | 'ready';
  generatedAt: string | null;
  nextAt: string | null;
  /** A análise está rodando agora (o botão Atualizar espera). */
  running: boolean;
  writtenBy: 'ia' | 'rules' | null;
  baseline: RecommendedActionsBaseline | null;
  /** Se todas as ações abertas forem feitas: quebras evitáveis, MKBF e custo (sem contar o mesmo carro duas vezes). */
  summary: { actions: number; breakdowns: number; mkbfAfter: number | null; mkbfGain: number; costMonth: number } | null;
  /** Abertas, da de maior ganho para a de menor. */
  items: RecommendedAction[];
  /** Feitas ou dispensadas nos últimos 7 dias, da mais recente para a mais antiga. */
  recent: RecommendedAction[];
}

/**
 * Até que hora a parada pode começar: o dia todo de Brasília. O instante sai de
 * `scheduleStartInstant` e toda tela lê o dia por `scheduleDay` (fuso de São Paulo), então uma
 * parada às 23h59 continua no dia escolhido.
 */
export const RECOMMENDED_ACTION_LAST_START = '23:59';

/** Confirmação: os carros que seguem marcados e, na preventiva antecipada, o dia e a hora de início. */
export const confirmRecommendedActionSchema = z.object({
  vehicleIds: z.array(z.string().uuid()).max(40).optional(),
  plannedDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Escolha o dia')
    .optional(),
  /** Hora de início da parada (HH:mm, Brasília), de 00:00 a 23:59; sem ela, 08:00. */
  startTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A hora de início vai de 0h a 23h59')
    .optional(),
});
export type ConfirmRecommendedActionInput = z.infer<typeof confirmRecommendedActionSchema>;

export const dismissRecommendedActionSchema = z.object({
  reason: z.string().trim().min(3, 'Diga o motivo').max(300),
});
export type DismissRecommendedActionInput = z.infer<typeof dismissRecommendedActionSchema>;

/** Os motivos mais comuns para dispensar, em um toque. */
export const RECOMMENDATION_DISMISS_REASONS = [
  'Já está sendo tratado',
  'Não faz sentido para estes carros',
  'Sem equipe ou valeta agora',
] as const;
