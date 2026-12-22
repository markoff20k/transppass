/**
 * Fluxo da garagem agora (cartão do Dashboard): o caminho real de um carro fora da rua, em
 * fluxograma. O sistema conta e escolhe o gargalo; a tela só desenha.
 *
 *   Rodando → Triagem ─┬─ deferir → segue rodando com a ficha aberta
 *                      ├─ socorro → resolveu na rua (volta a rodar) | rebocado → Fila
 *                      └─ recolher → Fila → Oficina → Inspeção ∥ Limpeza → Liberação → volta a rodar
 *                                      └── Bacalhau (sem peça) ──┘
 */
export const GARAGE_FLOW_STAGES = ['triage', 'field', 'queue', 'shop', 'part', 'inspection', 'cleaning', 'release'] as const;
export type GarageFlowStageKey = (typeof GARAGE_FLOW_STAGES)[number];

/** Raia do fluxograma em que a etapa fica. */
export type GarageFlowLane = 'street' | 'garage' | 'part';
export const GARAGE_FLOW_LANE: Record<GarageFlowStageKey, GarageFlowLane> = {
  triage: 'street',
  field: 'street',
  queue: 'garage',
  shop: 'garage',
  inspection: 'garage',
  cleaning: 'garage',
  release: 'garage',
  part: 'part',
};

export interface GarageFlowCar {
  vehicleId: string;
  /** Código do carro (a tela mostra pelo prefixo do CCO). */
  vehicleCode: string;
  workOrderId: string | null;
  workOrderCode: string | null;
  /** Há quanto tempo está nesta etapa, em minutos. */
  minutes: number;
  /** Passou do limite da etapa: SLA da triagem, previsão de saída da OS, prazo da peça. */
  late: boolean;
  /** Tamanho do atraso, em minutos, quando o limite tem data (previsão de saída, prazo da peça); nulo sem atraso ou sem data. */
  lateMinutes: number | null;
  /**
   * Texto curto do tempo, pronto para a tela. Um relógio por etapa: na espera (triagem, socorro,
   * fila, Bacalhau) é sempre o tempo de espera ("176 h"); no serviço (oficina, inspeção, limpeza,
   * liberação) o carro atrasado diz o tamanho do atraso ("atraso de 9 dias").
   */
  note: string;
}

export interface GarageFlowStage {
  key: GarageFlowStageKey;
  /** Carros nesta etapa agora. */
  count: number;
  /** Quantos deles estão atrasados. */
  late: number;
  /** A maior espera da etapa, em minutos; nulo com a etapa vazia. */
  oldestMinutes: number | null;
  /** O maior atraso com data da etapa, em minutos; nulo sem carro atrasado (ou sem data no limite). */
  maxLateMinutes: number | null;
  /**
   * TODOS os carros da etapa, na ordem do relógio dela: na espera, da espera mais longa para a mais
   * curta; no serviço, os atrasados primeiro (do maior atraso para o menor), depois os demais.
   */
  cars: GarageFlowCar[];
}

export interface GarageFlow {
  generatedAt: string;
  /** Frota em operação: denominador do anel (a mesma do Dashboard). */
  fleet: number;
  /** Carros rodando (disponíveis + em linha). */
  running: number;
  /** Carros fora da rua: a soma das etapas. */
  out: number;
  /**
   * Rodando com a ficha aberta: não saem do anel. `count` soma os deferidos na Triagem e os carros
   * marcados em Operação na Garagem; `deferred` conta só os que vieram de um deferimento da Triagem
   * (é o número do canal "deferido: segue rodando"; nulo só na leitura de uma resposta antiga, que
   * não trazia a origem da ficha).
   */
  runningWithOpenOrder: { count: number; deferred: number | null; cars: GarageFlowCar[] };
  /** Liberados hoje: voltaram a rodar. */
  releasedToday: number;
  stages: Record<GarageFlowStageKey, GarageFlowStage>;
  /** A etapa que mais segura carro agora (mais atrasados; empate, a espera mais longa); nulo sem carro fora. */
  bottleneck: GarageFlowStageKey | null;
}
