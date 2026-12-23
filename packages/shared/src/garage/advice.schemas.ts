import type { OfficeStatus } from '../queue/office-status.js';
import type { WorkOrderStageKey } from '../work-orders/work-order-stage.js';

/**
 * Apoio à decisão da oficina (ia.Transppass na Garagem):
 *
 * - Plano do dia: os carros que a oficina consegue devolver à rua hoje, em ordem e com a meta de
 *   horário, e as horas de operação que voltam com isso;
 * - Falha reincidente: a mesma falha voltando no mesmo carro em até 30 dias;
 * - Carros em risco: os carros com mais chance de quebrar nos próximos 14 dias, com o acerto da
 *   conta medido no próprio histórico.
 *
 * O sistema calcula tudo; a ia.Transppass só redige a frase do plano.
 */

// --- Plano do dia --------------------------------------------------------------------------

/** Metas de horário do plano: até as 10h, até as 15h (antes do pico da tarde) e até o fim do dia. */
export type DayPlanSlot = 'MORNING' | 'AFTERNOON' | 'EVENING';

export const DAY_PLAN_SLOTS: Record<DayPlanSlot, { label: string; hour: number; note: string }> = {
  MORNING: { label: 'Até as 10h', hour: 10, note: 'antes do fim do pico da manhã' },
  AFTERNOON: { label: 'Até as 15h', hour: 15, note: 'antes do pico da tarde' },
  EVENING: { label: 'Até o fim do dia', hour: 22, note: 'saem para a operação de amanhã' },
};

/** No máximo tantos carros num plano: o que a oficina consegue acompanhar num dia. */
export const DAY_PLAN_MAX_CARS = 8;

export interface DayPlanItem {
  workOrderId: string;
  workOrderCode: string;
  vehicleId: string;
  vehicleCode: string;
  /** A falha da ficha, curta ("Motor"). */
  failure: string;
  /** O que falta para liberar ("Falta a inspeção", "Faltam 2 de 3 tarefas"). */
  next: string;
  /** Peça: "Peça a retirar no Almoxarifado", "Sem peça pendente". */
  partNote: string | null;
  slot: DayPlanSlot;
  /** Status de agora, com os nomes da Garagem. */
  status: OfficeStatus;
  stageKey: WorkOrderStageKey;
  /** Liberado hoje: a hora da liberação. */
  releasedAt: string | null;
  /** O carro está entre os de maior risco de quebra: inspecionar antes de soltar. */
  atRisk: boolean;
  /** Horas de operação que voltam hoje se o carro sair na meta. */
  hoursBack: number;
}

/** Carro de risco que está na oficina agora (bloco "Inspecionar antes de soltar"). */
export interface DayPlanRiskCar {
  vehicleId: string;
  vehicleCode: string;
  workOrderId: string;
  /** A razão em palavras: "9 quebras em 30 dias, 16 em 90". */
  reason: string;
  /** 0 a 1, para a barra (1 = o maior risco da frota). */
  level: number;
  /** "Na garagem agora", "Em Bacalhau". */
  where: string;
}

export interface DayPlan {
  /** AAAA-MM-DD do plano, no horário de São Paulo. */
  day: string;
  /** Quando o plano foi montado (o plano fica o mesmo o dia todo, até alguém refazer). */
  builtAt: string;
  /** Quando os status foram lidos. */
  generatedAt: string;
  /** A frase do plano. Redigida pela ia.Transppass quando ela está ligada; senão, pelo sistema. */
  headline: string;
  /** Complemento da frase: "São 11 carros parados na oficina agora; 3 em Bacalhau." */
  subline: string;
  /** A frase veio da ia.Transppass. */
  written: boolean;
  items: DayPlanItem[];
  released: number;
  total: number;
  /** Horas de operação que voltam hoje com o plano todo cumprido. */
  hoursBack: number;
  /** Mesmas horas em pontos da disponibilidade do dia (horas ÷ horas exigidas da frota × 100). */
  pointsBack: number;
  /** Carros parados na oficina agora (fichas de corretiva e preventiva, sem as que aguardam atuação). */
  parked: number;
  /** Carros em Bacalhau, fora do plano. */
  bacalhau: number;
  riskCars: DayPlanRiskCar[];
  /** O acerto da conta de risco no histórico: "14 de cada 20". Nulo sem histórico. */
  riskHitPer20: number | null;
}

// --- Falha reincidente ----------------------------------------------------------------

/** A mesma falha volta no carro em até tantos dias: o serviço anterior não resolveu. */
export const REPEAT_WINDOW_DAYS = 30;
/** A cadeia aparece enquanto a última volta tem até tantos dias. */
export const REPEAT_RECENT_DAYS = 30;

export interface RepeatEpisode {
  /** AAAA-MM-DD. */
  day: string;
  /** Tipo da ficha: "Socorro", "Recolhida anormal", "Troca". */
  kind: string;
  /** O que foi constatado ("Motor: sensor de rotação"). */
  found: string;
  /** O que foi feito, como veio da ficha. */
  actions: string | null;
  /** Peças aplicadas na ficha. */
  parts: string[];
  /**
   * Em carros iguais, quantas vezes esse mesmo serviço foi feito nessa falha e em quantas a falha
   * voltou em até 30 dias. Nulo com menos de REPEAT_RETURN_MIN_CASES casos.
   */
  returnRate: { returned: number; of: number } | null;
}

export interface RepeatChain {
  vehicleId: string;
  vehicleCode: string;
  model: string | null;
  /** Família do defeito ("Motor", "Portas"). */
  family: string;
  familyKey: string;
  /** Quantas vezes a falha apareceu na cadeia (2 = voltou uma vez). */
  times: number;
  /** Dias entre a primeira e a última vez. */
  spanDays: number;
  days: string[];
  /** Quantas das vezes foram socorro na rua. */
  rescues: number;
  /** A ficha aberta agora na oficina, se houver. */
  openWorkOrder: { id: string; code: string } | null;
}

export interface RepeatFailures {
  generatedAt: string;
  /**
   * O último dia completo com ficha de quebra (AAAA-MM-DD): o "hoje" da conta. A cadeia é aberta
   * quando a última vez tem até 30 dias contados dele, e o resumo termina nele. Nulo sem ficha.
   */
  dataThrough: string | null;
  chains: RepeatChain[];
  /** Nos últimos 6 meses: quebras com defeito constatado, voltas e socorros entre as voltas. */
  summary: { from: string; to: string; breakdowns: number; returns: number; rescueReturns: number };
}

/** Taxa de volta de um serviço: só aparece com tantos casos em carros iguais. */
export const REPEAT_RETURN_MIN_CASES = 5;

/**
 * De onde veio a base da resposta, do mais parecido ao mais amplo: carros iguais (mesmo chassi),
 * mesma família de chassi (O500), mesma tecnologia (diesel ou elétrico) e a frota toda.
 */
export const REPEAT_SCOPES = ['MODEL', 'CHASSIS_FAMILY', 'TECHNOLOGY', 'FLEET'] as const;
export type RepeatScope = (typeof REPEAT_SCOPES)[number];

/** Onde a causa costuma estar: o item constatado na ficha que encerrou a mesma falha em outros carros. */
export interface RepeatCauses {
  scope: RepeatScope;
  /** O nome da base para a frase: o modelo ("O500 U-AC"), a família ("O500"), "a diesel" ou "elétricos"; vazio na frota toda. */
  scopeLabel: string;
  /** FIRM: 3 casos ou mais e 15% das vezes. HINT: indício, com 2 casos. */
  confidence: 'FIRM' | 'HINT';
  /** Quantas vezes essa falha parou de voltar na base (cadeias encerradas). */
  of: number;
  /** Os itens mais frequentes (até 3), com a contagem de cada um. */
  items: { label: string; cases: number }[];
}

/** A peça mais aplicada no conserto que encerrou a mesma falha em carros iguais. */
export interface RepeatFix {
  /** A peça, pelo nome de catálogo mais usado (variações de medida e recondicionado contam juntas). */
  part: string;
  /** Em quantas cadeias encerradas a peça apareceu, e de quantas. */
  cases: number;
  of: number;
}

export interface RepeatChainDetail extends RepeatChain {
  /** O que já foi feito neste carro, vez a vez. */
  episodes: RepeatEpisode[];
  /** Onde a causa costuma estar; nulo quando a falha ainda não se encerrou em outro carro da frota. */
  causes: RepeatCauses | null;
  /** A peça do conserto que encerrou, em carros iguais; nulo sem casos suficientes. */
  fix: RepeatFix | null;
  /** A peça sugerida já foi aplicada nas tentativas deste carro. */
  fixAlreadyTried: boolean;
}

export interface VehicleRepeats {
  vehicleId: string;
  chains: RepeatChainDetail[];
}

// --- Carros em risco ------------------------------------------------------------------------

export const RISK_HORIZON_DAYS = 14;
export const RISK_LIST_SIZE = 20;

export interface RiskCar {
  vehicleId: string;
  vehicleCode: string;
  model: string | null;
  /** 0 a 1, para a barra. */
  level: number;
  breakdowns30: number;
  breakdowns90: number;
  /** Falhas voltando (mesma família em até 30 dias) nos últimos 60 dias. */
  returns: number;
  reason: string;
  /** Ficha aberta na oficina agora. */
  inGarage: { workOrderId: string; status: OfficeStatus } | null;
}

export interface RiskBacktest {
  /** Semanas testadas (segundas-feiras com 14 dias de histórico depois). */
  weeks: number;
  /** De cada 20 carros apontados, quantos quebraram em até 14 dias (média). */
  hitPer20: number;
  /** O normal da frota: de 20 carros quaisquer, quantos quebraram no mesmo prazo. */
  basePer20: number;
  /** Parte das quebras da quinzena que estavam na lista (%). */
  capturePct: number;
  from: string;
  to: string;
}

export interface BreakdownRisk {
  generatedAt: string;
  /**
   * O último dia completo com ficha de quebra (AAAA-MM-DD): as janelas de 30, 60 e 90 dias terminam
   * nele e a lista vale para os 14 dias seguintes. Não é o dia de hoje nem o último dia com km.
   */
  dataThrough: string | null;
  cars: RiskCar[];
  /** Carros da lista por modelo. */
  byModel: { model: string; count: number }[];
  backtest: RiskBacktest | null;
}
