import { z } from 'zod';
import type { VehicleClass, VehicleStatus, VehicleTechnology } from '../fleet/vehicle.schemas.js';
import type { DowntimeByCause } from '../metrics/metrics.schemas.js';
import type { FailureEventSummary } from '../events/event.schemas.js';
import type { ScheduleStatus } from '../scheduling/scheduling.schemas.js';
import type { EventStatus } from '../events/event.schemas.js';
import type { WorkOrderStatus, WorkOrderType } from '../work-orders/work-order.schemas.js';

/**
 * Dashboard — a tela que abre depois do login.
 *
 * Uma chamada só: o gestor quer a foto da garagem em um segundo, não seis
 * requisições encadeadas. Tudo aqui é derivado dos estados do processo, nada
 * é digitado — é o princípio do PRD (seção 1) aplicado à tela principal.
 */

/** Janelas de histórico que o Dashboard oferece, em dias. */
export const DASHBOARD_PERIODS = [7, 30, 90, 180, 365] as const;
export type DashboardPeriodDays = (typeof DASHBOARD_PERIODS)[number];
export const DEFAULT_DASHBOARD_PERIOD: DashboardPeriodDays = 30;

export const dashboardQuerySchema = z.object({
  /** Janela do histórico (MKBF do período, quebras, tempo parado, eventos). */
  days: z.coerce
    .number()
    .int()
    .refine((d) => d === 1 || (DASHBOARD_PERIODS as readonly number[]).includes(d), 'Período inválido')
    .default(DEFAULT_DASHBOARD_PERIOD),
  /** Quantos dias atrás a janela termina: 0 = até agora, 1 = ontem (D-1), 2 = anteontem (D-2). */
  back: z.coerce.number().int().min(0).max(2).default(0),
  /** Intervalo livre (dias civis AAAA-MM-DD); quando vem, vence days/back. */
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Meses da série mensal do MKBF; por padrão cobre o período com folga. */
  months: z.coerce.number().int().min(3).max(24).optional(),
});

export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;

export interface MkbfPoint {
  /** Primeiro dia do mês, ISO. */
  month: string;
  kmTraveled: number;
  unscheduledReturns: number;
  mkbf: number | null;
}

export interface HourAvailability {
  /** Hora em que a faixa começa, na ordem da janela de operação: 4, 5 … 23, 0. */
  hour: number;
  /** Fração da frota disponível naquela faixa, na média dos dias com dado do período; nulo sem dado. */
  rate: number | null;
  /** A mesma fração no dia mostrado; nulo nas horas que ainda não chegaram. */
  today: number | null;
}

export interface DayCount {
  date: string;
  count: number;
}

export interface DashboardVehicle {
  id: string;
  code: string;
  plate: string;
  technology: VehicleTechnology;
  vehicleClass: VehicleClass | null;
  status: VehicleStatus;
  /** Nome curto do que prende o carro, quando houver — a falha ou a OS. */
  reason: string | null;
  /** Horas desde que entrou no estado atual, quando o processo sabe. */
  hoursInState: number | null;
  /** Item 3: identificação do carro no cartão — modelo, ano, lote e linha. */
  model: string | null;
  modelYear: number | null;
  lot: string | null;
  /** Linha da ocorrência em aberto; sem ela, a última linha em que o carro rodou (30 dias). */
  line: string | null;
}

export interface DashboardData {
  generatedAt: string;

  /** Janela do histórico pedida (o "agora" da garagem não depende dela). */
  period: { days: number; from: string; to: string };

  fleet: {
    total: number;
    available: number;
    availabilityRate: number;
    byStatus: Record<VehicleStatus, number>;
    /**
     * Carros com a OS encerrada e a limpeza ainda por fazer (esperando ou em limpeza). O status
     * do carro não separa "esperando limpeza" de "limpo, esperando a liberação": a etapa Limpeza
     * do fluxo sai daqui, e a Liberação fica com o resto.
     */
    cleaning: number;
    /**
     * Carros em Bacalhau (a mesma regra da Garagem / Fila) que o status ainda mostra em outra etapa:
     * a OS aguarda peça ou tem serviço parado por material, e o carro segue "em manutenção".
     * Por status do carro; o fluxo e o resumo os contam no Bacalhau, não na etapa do status.
     */
    bacalhauFrom?: Partial<Record<VehicleStatus, number>>;
    /** Delta da disponibilidade em pontos percentuais versus 7 dias atrás. */
    availabilityDelta: number | null;
  };

  mkbf: {
    /** MKBF do mês corrente (último ponto da série). */
    current: number | null;
    series: MkbfPoint[];
    /** MKBF da janela escolhida: km rodados ÷ retornos não programados. */
    period: { kmTraveled: number; unscheduledReturns: number; mkbf: number | null };
    /** MKBF dos últimos 30 dias até agora: o número do cartão "Indicadores de agora", que não segue o período. */
    last30: { kmTraveled: number; unscheduledReturns: number; mkbf: number | null };
    /** MKBF do mês corrente até o último dia com dado: o número da seção "Agora" (o cliente fecha o MKBF por mês). */
    month: { month: string; from: string; to: string; kmTraveled: number; unscheduledReturns: number; mkbf: number | null };
    /** O mês anterior fechado, para a comparação ao lado. */
    previousMonth: { month: string; kmTraveled: number; unscheduledReturns: number; mkbf: number | null };
  };

  /** Até quando a remessa do ERP-JB chegou (ISO yyyy-mm-dd): o "dia mais recente com dados" da seção "Agora". */
  dataThrough: { km: string | null; failures: string | null };

  queue: {
    waiting: number;
    inService: number;
    oldestWaitingHours: number | null;
  };

  workOrders: {
    open: number;
    overdue: number;
    /** Liberadas na janela escolhida. */
    releasedInPeriod: number;
    /** Liberadas hoje (o cartão "Indicadores de agora" não segue o período). */
    releasedToday: number;
    averageDowntimeMinutes: number | null;
  };

  materials: {
    pending: number;
    overdueParts: number;
  };

  alerts: {
    degradedKm: number;
    pendingTriage: number;
    safetyEventsOpen: number;
  };

  /** Verso dos três cartões do painel: o porquê do número da frente. */
  backs: DashboardBacks;

  vehicles: DashboardVehicle[];
}

export interface DashboardBacks {
  mkbf: {
    /** Os 30 dias logo antes dos últimos 30 (o cartão não segue o período). */
    previous: { kmTraveled: number; unscheduledReturns: number; mkbf: number | null };
    /** Até três sistemas com mais quebras no período (nome do catálogo ou grupo do CCO). */
    topSystems: { name: string; count: number }[];
    worstVehicle: { code: string; count: number } | null;
  };
  queue: {
    /** Até três carros há mais tempo na fila. */
    oldest: { code: string; hours: number }[];
    /** Espera média (h) de quem começou o serviço no período. */
    averageWaitHours: number | null;
    enteredToday: number;
    startedToday: number;
  };
  workOrders: {
    byStage: { open: number; inProgress: number; waitingPart: number; techClosed: number; inInspection: number; inCleaning: number };
    mostOverdue: { id: string; code: string; vehicleCode: string; lateHours: number } | null;
  };
}

// ---------------------------------------------------------------------------
// Avisos e alertas — o cartão de cima do Dashboard.
//
// Uma lista só, já ordenada por gravidade, com tudo o que pede atenção agora:
// o que está preso na garagem (segurança, peça, OS, triagem, fila, preventiva),
// até quando os dados do ERP-JB chegaram, o que a planilha de consumo deixou
// de registrar, a caixa de notificações de quem está olhando e as leituras do
// quadro de indicadores que pioraram. Nada é digitado: cada item nasce de um
// estado do sistema e abre a tela onde se resolve.
// ---------------------------------------------------------------------------

export const NOTICE_SEVERITIES = ['critical', 'warning', 'info', 'good'] as const;
export type NoticeSeverity = (typeof NOTICE_SEVERITIES)[number];

export type NoticeKind =
  | 'rescue'
  | 'triage'
  | 'safety'
  | 'workorders'
  | 'parts'
  | 'queue'
  | 'replacement'
  | 'preventive'
  | 'inspection'
  | 'release'
  | 'garage'
  /** Condições da rua (chuva, trânsito): informação, não entra na contagem de avisos. */
  | 'street';

/**
 * Uma linha do letreiro do Dashboard: um fato real em andamento no sistema
 * ("carro 81-123 quebrado na linha 8012 há 52 min, aguardando reboque"),
 * com a área responsável na frente e o caminho para a tela onde se resolve.
 */
export interface DashboardNotice {
  id: string;
  severity: NoticeSeverity;
  kind: NoticeKind;
  /** Área responsável, como aparece entre colchetes: "Socorro", "Oficina", "Almoxarifado". */
  area: string;
  /** A frase do letreiro, já com o tempo decorrido ("há 52 min"). */
  title: string;
  /** Detalhe a mais, mostrado ao parar o mouse. */
  text: string;
  /** Rota no app onde o assunto se resolve; null quando é só para saber. */
  to: string | null;
  /** Quando começou, ou a data a que se refere (ISO). */
  at: string | null;
  /** Prefixo do carro envolvido, quando há um. */
  vehicleCode: string | null;
}

export interface DashboardNotices {
  generatedAt: string;
  items: DashboardNotice[];
  counts: Record<NoticeSeverity, number>;
  /** Até quando cada planilha do ERP-JB chegou (ISO yyyy-mm-dd), null sem dado. */
  dataThrough: { km: string | null; consumption: string | null; failures: string | null; lineDays: string | null };
}

// ---------------------------------------------------------------------------
// Widgets do Dashboard: um indicador, um período, um número. A lista de widgets
// de cada pessoa (e o período de cada um) fica em preferences.ui["dash.widgets"].
// ---------------------------------------------------------------------------

export const WIDGET_KINDS = [
  'mkbf',
  'breakdowns',
  'km',
  'availability',
  'fleetReady',
  'lostTrips',
  'tripsDone',
  'downtime',
  'woReleased',
  'woOpened',
  'rescues',
  'fieldResolution',
  'triageSla',
  'rework',
  'consumptionDiesel',
  'consumptionEbus',
  'topFailures',
] as const;
export type WidgetKind = (typeof WIDGET_KINDS)[number];

/** Os dois indicadores-chave do PCM: cartões grandes, sempre na primeira linha da seção. */
export const WIDGET_LARGE_KINDS: readonly WidgetKind[] = ['mkbf', 'availability'];

/**
 * Cartões do painel com endpoint próprio, fora de /dashboard/widget: o burndown
 * das preventivas e os defeitos constatados por família. A leitura da IA recebe
 * o mês do burndown à parte (iaIndicatorsInputSchema); os defeitos ainda não entram nela.
 */
export const INDICATOR_EXTRA_KINDS = ['preventiveBurndown', 'foundDefects'] as const;
export const INDICATOR_KINDS = [...WIDGET_KINDS, ...INDICATOR_EXTRA_KINDS] as const;
export type IndicatorKind = (typeof INDICATOR_KINDS)[number];
/** Cartões grandes da seção Indicadores: dois por linha, nunca misturados com os pequenos. */
export const INDICATOR_LARGE_KINDS: readonly IndicatorKind[] = [...WIDGET_LARGE_KINDS, 'preventiveBurndown', 'foundDefects'];
export const isWidgetKind = (kind: IndicatorKind): kind is WidgetKind => (WIDGET_KINDS as readonly string[]).includes(kind);

/** Lotes da frota no recorte das preventivas (começo do prefixo do CCO). */
export const PREVENTIVE_BURNDOWN_LOTS = ['80', '81'] as const;
export type PreventiveBurndownLot = (typeof PREVENTIVE_BURNDOWN_LOTS)[number];
/** "AAAA-MM", só anos 20xx: cada mês pedido abre meses de histórico de km. */
const burndownMonthSchema = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'Mês no formato AAAA-MM');
/** Nome do pacote como vem em `packages` (o cadastro aceita até 120 letras). */
const burndownPackageSchema = z.string().trim().min(1).max(120);

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** O dia existe no calendário (31/02 não vira 03/03). */
const isRealDay = (d: string) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
export const widgetQuerySchema = z.object({
  kind: z.enum(WIDGET_KINDS),
  /** Dias civis (AAAA-MM-DD), inclusivos, no fuso de São Paulo. */
  from: z.string().regex(ISO_DAY),
  to: z.string().regex(ISO_DAY),
  /** Um carro só; sem ele, a frota inteira. */
  vehicleId: z.string().uuid().optional(),
});
export type WidgetQuery = z.infer<typeof widgetQuerySchema>;

/** kml: diesel em km por litro (maior é melhor); kwhkm: elétrico em kWh por km (menor é melhor). */
export type WidgetUnit = 'km' | 'count' | 'pct' | 'minutes' | 'kml' | 'kwhkm';

/** Eixo do gráfico do widget: por hora (um dia), por dia (até ~3 meses) ou por mês. */
export type WidgetBucket = 'hour' | 'day' | 'month';

export interface WidgetSeriesPoint {
  /** Hora ("00".."23"), dia (AAAA-MM-DD) ou mês (AAAA-MM). */
  key: string;
  /** O indicador no ponto, na mesma unidade do widget; nulo sem dado (ex.: MKBF sem quebra). */
  value: number | null;
  /** A conta por trás do ponto, quando ajuda no tooltip (km e quebras do MKBF, OS da média…). */
  aux?: Record<string, number>;
}

/** O gráfico do widget: todo indicador tem um, exceto o ranking de falhas. */
export interface WidgetSeries {
  bucket: WidgetBucket;
  points: WidgetSeriesPoint[];
}

export interface DashboardWidget {
  kind: WidgetKind;
  from: string;
  to: string;
  value: number | null;
  /** Mesmo indicador no período igual logo antes, para a variação. */
  previous: number | null;
  unit: WidgetUnit;
  /** A conta por trás do número ("2.107.112 km ÷ 575 quebras"). */
  detail: string | null;
  /** Quanto maior, melhor? Decide a cor da variação. */
  higherIsBetter: boolean;
  /** Prefixo do carro, quando o widget é de um carro só. */
  vehicleCode: string | null;
  /** O período mostrado de fato: igual ao pedido, ou recuado até o dia mais recente com dado. */
  used: { from: string; to: string };
  fellBack: boolean;
  /** O indicador nunca teve dado (ex.: depende de OS liberada pelo sistema e nenhuma foi liberada ainda). */
  neverHadData?: boolean;
  /**
   * Avisos sobre o dado do período: hoje, a mudança na forma de lançar (as quebras mudaram de
   * patamar com o km estável). Mostrados no cartão e lidos pela ia.Transppass, que só redige.
   */
  notes?: string[];
  /**
   * Causa externa provável no período: hoje, dias úteis com chuva forte no horário de pico em que
   * as viagens perdidas passaram bem do normal do mês. Mostrado no cartão e lido pela ia.Transppass.
   */
  weatherNotes?: string[];
  /** Trânsito pesado no pico com o diesel rendendo menos (cartão de diesel da frota). */
  trafficNotes?: string[];
  /** O gráfico do período (nulo no ranking de falhas, que tem corpo próprio). */
  series: WidgetSeries | null;
}

export const WIDGET_PERIOD_PRESETS = ['today', 'yesterday', 'd2', 'last7', 'last30', 'last90', 'thisMonth', 'lastMonth', 'thisQuarter', 'thisYear', 'custom'] as const;
export type WidgetPeriodPreset = (typeof WIDGET_PERIOD_PRESETS)[number];

export interface WidgetPeriod {
  preset: WidgetPeriodPreset;
  /** Só em "custom": dias civis AAAA-MM-DD. */
  from?: string;
  to?: string;
}

export interface DashboardWidgetPref {
  id: string;
  kind: IndicatorKind;
  period: WidgetPeriod;
  /** Carro específico; null ou ausente = frota inteira. */
  vehicleId?: string | null;
}

// ---------------------------------------------------------------------------
// Período dos gráficos do Dashboard (MKBF e disponibilidade por faixa horária):
// atalhos Hoje / Ontem / 30 dias / 12 meses / personalizado. Quando o período
// pedido não tem dado, a API recua para o dia mais próximo com dado e avisa.
// ---------------------------------------------------------------------------

export const CHART_PERIOD_PRESETS = ['today', 'yesterday', 'last30', 'months12', 'custom'] as const;
export type ChartPeriodPreset = (typeof CHART_PERIOD_PRESETS)[number];

export interface ChartPeriod {
  preset: ChartPeriodPreset;
  /** Só em "custom": dias civis AAAA-MM-DD. */
  from?: string;
  to?: string;
}

export const mkbfSeriesQuerySchema = z.object({
  from: z.string().regex(ISO_DAY),
  to: z.string().regex(ISO_DAY),
  /** Um ponto por hora (um dia só), por dia (períodos curtos) ou por mês. */
  bucket: z.enum(['hour', 'day', 'month']).default('day'),
});
export type MkbfSeriesQuery = z.infer<typeof mkbfSeriesQuerySchema>;

export interface MkbfSeriesPoint {
  /** Hora ("00".."23"), dia (AAAA-MM-DD) ou mês (AAAA-MM). */
  key: string;
  kmTraveled: number;
  unscheduledReturns: number;
  /** MKBF do próprio ponto; nulo sem quebra. */
  mkbf: number | null;
  /** MKBF acumulado do início do período até este ponto. */
  mkbfToDate: number | null;
}

export interface MkbfSeries {
  bucket: 'hour' | 'day' | 'month';
  points: MkbfSeriesPoint[];
  /** Só por hora: o MKBF do dia inteiro (km do dia ÷ quebras do dia). */
  dayTotal: { kmTraveled: number; unscheduledReturns: number; mkbf: number | null } | null;
  requested: { from: string; to: string };
  /** O que foi mostrado de fato: igual ao pedido, ou recuado até o último dia com dado. */
  used: { from: string; to: string };
  fellBack: boolean;
}

export const availabilityHoursQuerySchema = z.object({
  /** Dia da curva "hoje"; sem ele, só a média. */
  day: z.string().regex(ISO_DAY).optional(),
  /** Janela da média, dias civis inclusivos. */
  from: z.string().regex(ISO_DAY),
  to: z.string().regex(ISO_DAY),
});
export type AvailabilityHoursQuery = z.infer<typeof availabilityHoursQuerySchema>;

export interface AvailabilityHours {
  /** rate = média da janela; today = curva do dia pedido (nulo nas horas futuras ou sem dia). */
  hours: HourAvailability[];
  /** Dia mostrado na curva, já com o recuo aplicado; nulo quando só há média. */
  day: string | null;
  requestedDay: string | null;
  fellBack: boolean;
  /** Dias que entraram na média. */
  days: number;
}

export const availabilityDaysQuerySchema = z.object({
  from: z.string().regex(ISO_DAY),
  to: z.string().regex(ISO_DAY),
});
export type AvailabilityDaysQuery = z.infer<typeof availabilityDaysQuerySchema>;

export interface AvailabilityDayPoint {
  date: string;
  /** Disponibilidade operacional do dia: horas disponíveis ÷ horas da janela (4h à 1h). */
  rate: number;
  /** Frota apta na saída: carros aptos às 4h ÷ frota em operação. */
  ready: number;
}

/** Disponibilidade dia a dia num intervalo: o eixo do gráfico quando o período tem vários dias. */
export interface AvailabilityDays {
  points: AvailabilityDayPoint[];
  /** O período mostrado de fato: igual ao pedido, ou recuado até o último dia com dado. */
  from: string;
  to: string;
  requested: { from: string; to: string };
  fellBack: boolean;
}

export const availabilityCarsQuerySchema = z.object({
  day: z.string().regex(ISO_DAY),
});
export type AvailabilityCarsQuery = z.infer<typeof availabilityCarsQuerySchema>;

/**
 * Como o carro entrou na conta do dia: retido (não saiu, tem ficha ou quebra), parcial (quebrou
 * e rodou menos), reserva (não saiu e não tem ficha: não derruba o número) ou imobilizado
 * (mais de 30 dias sem rodar e sem ficha: fora da frota em operação).
 */
export const AVAILABILITY_CAR_STATES = ['RETAINED', 'PARTIAL', 'IDLE', 'IMMOBILIZED'] as const;
export type AvailabilityCarState = (typeof AVAILABILITY_CAR_STATES)[number];

export interface AvailabilityCar {
  vehicleId: string;
  code: string;
  plate: string;
  state: AvailabilityCarState;
  /** Último dia em que o carro rodou antes do dia mostrado (ou a última atividade, no imobilizado). */
  lastRun: string | null;
  /** Dias seguidos sem rodar até o dia mostrado. */
  stoppedDays: number | null;
  /** Hora da ficha de quebra do dia ("14:20"), quando a parada é parcial. */
  fichaTime: string | null;
  /** Minutos indisponíveis dentro da janela do dia. */
  minutes: number;
  /** Os trechos indisponíveis, em minutos desde a 0h do dia (a janela vai de 240 a 1500). */
  intervals: [number, number][];
  /** A parada veio (também) de OS aberta no sistema. */
  byWorkOrder: boolean;
}

/** Os carros por trás da disponibilidade de um dia: a lista para a oficina conferir. */
export interface AvailabilityCars {
  /** Dia mostrado, já com o recuo aplicado; nulo quando não há dado nenhum. */
  day: string | null;
  requestedDay: string;
  fellBack: boolean;
  /** Primeiro e último dia com dado: os limites de quem troca o dia. */
  firstDay: string | null;
  lastDay: string | null;
  /** Dia útil de operação cheia (fim de semana e feriado têm frota reduzida). */
  fullOperation: boolean;
  /** O dia é estimado pela operação (verdadeiro) ou medido só pelas OS do sistema. */
  estimated: boolean;
  fleet: number;
  operational: number | null;
  ready: number | null;
  /** Minutos de janela do dia por carro: 21 h (4h à 1h), menos no dia em andamento. */
  windowMinutes: number;
  cars: AvailabilityCar[];
}

// --- Cards de baixo do Dashboard, cada um com o próprio período ---------------

/** Quebras por hora (um dia), por dia (até 120 dias) ou por semana. Na hora, `date` = "AAAA-MM-DDTHH". */
export interface DashboardEventsSeries {
  points: DayCount[];
  bucket: 'hour' | 'day' | 'week';
  from: string;
  to: string;
  requested: { from: string; to: string };
  /** O que foi mostrado de fato: igual ao pedido, ou recuado até o último dia com quebra. */
  used: { from: string; to: string };
  fellBack: boolean;
}

/** Últimos eventos de um período, com o mesmo recuo quando o período não tem nenhum. */
export interface DashboardRecentEvents {
  events: import('../events/event.schemas.js').FailureEventSummary[];
  requested: { from: string; to: string };
  used: { from: string; to: string };
  fellBack: boolean;
}

/** Tempo parado das OS liberadas no período, por etapa. */
export interface DashboardDowntime {
  downtimeByCause: DowntimeByCause[];
  totalDowntimeMinutes: number;
  from: string;
  to: string;
  /** Item 4: carros distintos que ficaram parados no período — o denominador da média. */
  vehicleCount: number;
  /** Horas paradas ÷ carros distintos que pararam (minutos). */
  avgMinutesPerVehicle: number | null;
  /** A mesma média em cada causa: horas da causa ÷ carros que pararam nela. */
  perCause: { cause: DowntimeByCause['cause']; vehicles: number; avgMinutesPerVehicle: number }[];
  /** Detalhamento: cada carro com as horas paradas, por causa. */
  cars: DowntimeCar[];
}

export interface DowntimeCar {
  vehicleId: string;
  code: string;
  plate: string;
  minutes: number;
  workOrders: number;
  byCause: Partial<Record<DowntimeByCause['cause'], number>>;
}

// --- Top 10 falhas -------------------------------------------------------------

export const TOP_FAILURES_BY = ['cco', 'code'] as const;
export type TopFailuresBy = (typeof TOP_FAILURES_BY)[number];

export const topFailuresQuerySchema = z.object({
  from: z.string().regex(ISO_DAY),
  to: z.string().regex(ISO_DAY),
  /** cco = defeito apontado pelo CCO; code = código composto (modo × subsistema). */
  by: z.enum(TOP_FAILURES_BY).default('cco'),
});
export type TopFailuresQuery = z.infer<typeof topFailuresQuerySchema>;

export interface TopFailureItem {
  /** Chave do filtro em Eventos: o defeito do CCO, ou o código "IN-022-000". */
  key: string;
  label: string;
  /** Só na visão por código: o código composto, para o chip, e o modo de falha como detalhe. */
  code: string | null;
  detail: string | null;
  count: number;
  /** Fatia do total de quebras do período (0–1). */
  share: number;
  /** Carros distintos com essa falha no período. */
  vehicles: number;
  /** Quebras da mesma falha no período anterior, de mesmo tamanho. */
  previous: number;
}

export interface TopFailures {
  by: TopFailuresBy;
  items: TopFailureItem[];
  /** Quebras (retornos não programados) no período. */
  total: number;
  /** Quebras sem defeito ou sem código: fora do ranking, para o total fechar. */
  unclassified: number;
  previousRange: { from: string; to: string };
  requested: { from: string; to: string };
  used: { from: string; to: string };
  fellBack: boolean;
}

// ---------------------------------------------------------------------------
// ia.Transppass na seção Indicadores: a leitura da seção e a de cada cartão.
// ---------------------------------------------------------------------------

/** Um cartão como está na tela: indicador, período já resolvido em datas e escopo. */
export const iaWidgetRefSchema = z.object({
  kind: z.enum(WIDGET_KINDS),
  from: z.string().regex(ISO_DAY),
  to: z.string().regex(ISO_DAY),
  vehicleId: z.string().uuid().optional(),
});
export type IaWidgetRef = z.infer<typeof iaWidgetRefSchema>;

export const iaIndicatorsInputSchema = z
  .object({
    widgets: z.array(iaWidgetRefSchema).max(24),
    /** O cartão das preventivas (burndown) tem endpoint próprio: vão o mês e o recorte que estão na tela. */
    preventiveBurndown: z
      .object({ month: burndownMonthSchema, lot: z.enum(PREVENTIVE_BURNDOWN_LOTS).optional(), package: burndownPackageSchema.optional() })
      .optional(),
    /** Redige de novo, mesmo havendo leitura recente para estes cartões. */
    force: z.boolean().default(false),
  })
  .refine((v) => v.widgets.length > 0 || !!v.preventiveBurndown, { message: 'Nenhum cartão para ler', path: ['widgets'] });
export type IaIndicatorsInput = z.infer<typeof iaIndicatorsInputSchema>;

export const iaWidgetReadingInputSchema = iaWidgetRefSchema.extend({ force: z.boolean().default(false) });
export type IaWidgetReadingInput = z.infer<typeof iaWidgetReadingInputSchema>;

export type IaTone = 'good' | 'bad' | 'warn' | 'info';

/** A leitura da seção: um parágrafo curto e os pontos que importam, cada um ligado a um cartão. */
export interface IaIndicatorsReading {
  summary: string;
  items: { kind: IndicatorKind; tone: IaTone; title: string; text: string }[];
  generatedAt: string;
}

/** A leitura de um cartão: duas ou três frases sobre aquele número. */
export interface IaWidgetReading {
  text: string;
  tone: IaTone;
  generatedAt: string;
}

/** Quanto tempo uma leitura dos indicadores vale antes de ser redigida de novo. */
export const IA_INDICATORS_TTL_MINUTES = 60;

/** Páginas que têm a leitura da ia.Transppass no topo. */
export const IA_PAGE_READINGS = ['work-orders', 'stock', 'preventive', 'queue', 'vehicle'] as const;
export type IaPageReadingName = (typeof IA_PAGE_READINGS)[number];
export const iaPageReadingParamsSchema = z.object({ page: z.enum(IA_PAGE_READINGS) });
/** `vehicleId` só na leitura de um carro (página do carro). */
export const iaPageReadingInputSchema = z.object({ force: z.boolean().default(false), vehicleId: z.string().uuid().optional() });
export type IaPageReadingInput = z.infer<typeof iaPageReadingInputSchema>;

/** A leitura de uma página: um parágrafo curto e os pontos que importam. */
export interface IaPageReading {
  summary: string;
  items: { tone: IaTone; title: string; text: string }[];
  generatedAt: string;
  /** Até que dia os dados lidos vão (a última data com registro). */
  dataThrough: string | null;
}

/* ───────── Análise de impacto: os carros por trás da Disponibilidade e do MKBF ───────── */

/** Indicadores que têm a análise de impacto por carro. */
export const IMPACT_KINDS = ['availability', 'mkbf'] as const;
export type ImpactKind = (typeof IMPACT_KINDS)[number];

/** Quantos carros entram no destaque (os de maior peso) e na simulação. */
export const IMPACT_TOP = 10;

/**
 * As partes de um total em porcentagem inteira, fechando em 100 (maiores restos): a tela e a
 * leitura da ia.Transppass mostram os mesmos números, e a soma dos grupos não vira 99 nem 101.
 */
export function percentShares(parts: readonly number[]): number[] {
  const total = parts.reduce((sum, p) => sum + p, 0);
  if (total <= 0) return parts.map(() => 0);
  const exact = parts.map((p) => (p / total) * 100);
  const out = exact.map(Math.floor);
  let left = 100 - out.reduce((sum, p) => sum + p, 0);
  const order = exact.map((p, i) => [p - Math.floor(p), i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) {
    if (left <= 0) break;
    out[i] = (out[i] as number) + 1;
    left -= 1;
  }
  return out;
}

export const impactQuerySchema = z.object({
  from: z.string().regex(ISO_DAY),
  to: z.string().regex(ISO_DAY),
});
export type ImpactQuery = z.infer<typeof impactQuerySchema>;

/**
 * Como o carro pesou na disponibilidade do período:
 *  - ALL: retido na saída em todos os dias do período (parado o período todo);
 *  - RETAINED: retido na saída em parte dos dias;
 *  - PARTIAL: saiu todos os dias e só perdeu horas por quebra em operação.
 */
export const AVAILABILITY_IMPACT_GROUPS = ['ALL', 'RETAINED', 'PARTIAL'] as const;
export type AvailabilityImpactGroup = (typeof AVAILABILITY_IMPACT_GROUPS)[number];

export interface AvailabilityImpactCar {
  vehicleId: string;
  code: string;
  plate: string | null;
  model: string | null;
  group: AvailabilityImpactGroup;
  /** Minutos indisponíveis dentro da janela, somados os dias do período. */
  minutes: number;
  /** Quanto o carro tirou do indicador: minutos dele ÷ minutos de janela da frota (fração; 0,0022 = 0,22 ponto). */
  share: number;
  /** Dias em que não estava apto na saída. */
  retainedDays: number;
  /** Dias em que saiu e perdeu horas por quebra em operação. */
  partialDays: number;
  /** Último dia em que rodou, quando termina o período ainda retido. */
  lastRun: string | null;
}

/** A disponibilidade do período aberta por carro. A soma dos carros fecha com o cartão. */
export interface AvailabilityImpact {
  requested: { from: string; to: string };
  /** A janela de onde o número saiu (igual à do cartão). */
  used: { from: string; to: string };
  fellBack: boolean;
  /** Dias com dado dentro da janela. */
  days: number;
  /** Frota média em operação. */
  fleet: number;
  /** Disponibilidade operacional do período (fração). Nulo sem dado. */
  operational: number | null;
  windowMinutes: number;
  downMinutes: number;
  groups: { group: AvailabilityImpactGroup; cars: number; minutes: number }[];
  /** Os carros de maior peso juntos, e a disponibilidade do período se eles estivessem disponíveis. */
  top: { cars: number; minutes: number; simulated: number | null };
  /** Todo carro com hora indisponível no período, do que mais pesou para o que menos pesou. */
  cars: AvailabilityImpactCar[];
}

/** Quantas quebras o carro teve no período: 3 ou mais, 2 ou 1. */
export const MKBF_IMPACT_GROUPS = ['R3', 'R2', 'R1'] as const;
export type MkbfImpactGroup = (typeof MKBF_IMPACT_GROUPS)[number];

export interface MkbfImpactCar {
  vehicleId: string;
  code: string;
  plate: string | null;
  model: string | null;
  km: number;
  breakdowns: number;
  /** MKBF do carro no período. Nulo quando não tem km. */
  mkbf: number | null;
  /**
   * Quanto o carro tirou do MKBF da frota: MKBF da frota sem ele − MKBF da frota.
   * Positivo puxa o indicador para baixo; negativo, o carro está acima da média.
   * Nulo quando todas as quebras do período são dele.
   */
  loss: number | null;
  /** Os defeitos que mais se repetem nas quebras dele (até três). */
  defects: { label: string; count: number }[];
}

/** O MKBF do período aberto por carro. Km e quebras somados fecham com o cartão. */
export interface MkbfImpact {
  requested: { from: string; to: string };
  used: { from: string; to: string };
  fellBack: boolean;
  km: number;
  breakdowns: number;
  mkbf: number | null;
  /** Carros da frota que rodaram no período. */
  running: number;
  groups: { group: MkbfImpactGroup; cars: number; breakdowns: number }[];
  /** Os carros de maior peso juntos, e o MKBF da frota sem eles na conta. */
  top: { cars: number; km: number; breakdowns: number; simulated: number | null };
  /** Todo carro com quebra no período, do que mais pesou para o que menos pesou. */
  cars: MkbfImpactCar[];
}

export const iaImpactInputSchema = impactQuerySchema.extend({
  kind: z.enum(IMPACT_KINDS),
  force: z.boolean().default(false),
});
export type IaImpactInput = z.infer<typeof iaImpactInputSchema>;

/** A leitura da análise de impacto: um parágrafo e até três pontos. */
export interface IaImpactReading {
  summary: string;
  items: { tone: IaTone; title: string; text: string }[];
  generatedAt: string;
}

// ---------------------------------------------------------------------------
// Preventivas planejadas x executadas (burndown do mês). Planejada = janela de
// km do plano do carro (a mesma conta da tela de Preventiva) que vence no mês;
// executada = ficha de preventiva ou OS preventiva do sistema dentro da
// tolerância do pacote (no prazo) ou antes da janela seguinte (com atraso).
// ---------------------------------------------------------------------------

export const preventiveBurndownQuerySchema = z.object({
  /** "AAAA-MM"; sem ele, o mês corrente. É o último mês do período. */
  month: burndownMonthSchema.optional(),
  /** Primeiro mês do período ("AAAA-MM"), quando o cartão pede mais de um mês (este ano, trimestre…). */
  fromMonth: burndownMonthSchema.optional(),
  /** Só os carros do lote (começo do prefixo do CCO). */
  lot: z.enum(PREVENTIVE_BURNDOWN_LOTS).optional(),
  /** Só as janelas deste pacote (nome como vem em `packages`). */
  package: burndownPackageSchema.optional(),
});
export type PreventiveBurndownQuery = z.infer<typeof preventiveBurndownQuerySchema>;

/** Período mais longo que o cartão soma, em meses. */
export const PREVENTIVE_MAX_RANGE_MONTHS = 24;

/** Meta de aderência das preventivas enquanto ninguém define outra, em %. */
export const PREVENTIVE_ADHERENCE_DEFAULT_GOAL = 90;
/** Faixa de atenção abaixo da meta, em pontos percentuais. */
export const PREVENTIVE_ADHERENCE_WARN_BAND = 10;
/** Janela do recorte "vencem nos próximos dias". */
export const PREVENTIVE_UPCOMING_DAYS = 7;
/** Meses da evolução da aderência (o do cartão e os anteriores). */
export const PREVENTIVE_HISTORY_MONTHS = 6;

export const preventiveGoalSchema = z.object({
  goal: z.number().int().min(1).max(100),
});
export type PreventiveGoalInput = z.infer<typeof preventiveGoalSchema>;

/** Aderência contra a meta: na meta, até 10 pontos abaixo (atenção) ou além disso. */
export function preventiveAdherenceTone(value: number | null | undefined, goal: number): 'good' | 'warn' | 'danger' | null {
  if (value === null || value === undefined) return null;
  if (value >= goal) return 'good';
  return value >= goal - PREVENTIVE_ADHERENCE_WARN_BAND ? 'warn' : 'danger';
}

export const PREVENTIVE_BURNDOWN_STATUSES = ['done', 'late', 'overdue', 'pending'] as const;
export type PreventiveBurndownStatus = (typeof PREVENTIVE_BURNDOWN_STATUSES)[number];

export interface PreventiveBurndownPoint {
  /** Dia de Brasília, "AAAA-MM-DD". */
  day: string;
  /** Linha ideal: do total planejado a zero no último dia do mês. */
  idealRemaining: number;
  /** Planejadas menos executadas até o dia; nulo nos dias que ainda não chegaram. */
  remaining: number | null;
  /** Janelas vencidas até o dia. */
  dueCumulative: number;
  /** Janelas executadas no dia (as antecipadas antes do mês caem no dia 1). */
  executedDay: number;
}

export interface PreventiveBurndownItem {
  vehicleId: string;
  vehicleCode: string;
  ccoPrefix: string | null;
  /** Situação do carro agora (rodando, em manutenção, aguardando peça...). */
  vehicleStatus: VehicleStatus | null;
  packageId: string;
  packageName: string;
  triggerKm: number;
  /** Limite de cima da tolerância do pacote: depois dele a janela está estourada. */
  limitKm: number;
  /** Dia em que o km do carro alcança o gatilho (lido ou projetado). */
  dueDate: string;
  status: PreventiveBurndownStatus;
  executedAt: string | null;
  executedKm: number | null;
  source: 'ficha' | 'os' | null;
  /** Venceu num mês anterior sem serviço e entrou neste mês como saldo (herdada). */
  carried: boolean;
  /** Mês fechado: o serviço veio depois do último dia; no mês a janela segue vencida. */
  executedAfterClose: boolean;
  /**
   * Km do carro hoje menos o limite da tolerância: positivo = quanto passou,
   * negativo = quanto falta para estourar. Nulo se a janela já tem serviço ou
   * se o km de hoje não é conhecido.
   */
  kmPastLimit: number | null;
  /** O carro já entrou na faixa da janela seguinte: esta não tem mais como ser executada. */
  superseded: boolean;
  /** Parada preventiva em aberto do carro (tela de Preventiva), se houver. */
  scheduleId: string | null;
  scheduleStatus: ScheduleStatus | null;
}

/** Recorte do mês por lote ou por pacote. */
export interface PreventiveBurndownSlice {
  key: string;
  planned: number;
  executed: number;
  overdue: number;
  /** Janelas do recorte que já venceram e, delas, as executadas. */
  dueToDate: number;
  executedToDate: number;
  /** Aderência até hoje do recorte, em %. */
  adherence: number | null;
}

/** Um mês da evolução da aderência. */
export interface PreventiveBurndownMonth {
  month: string;
  planned: number;
  executed: number;
  /** Num período de vários meses: das executadas, as feitas dentro do próprio mês (o que o cartão do mês mostra). */
  executedInMonth?: number;
  overdue: number;
  /** Executadas ÷ vencidas até o fim do mês (ou até hoje, no mês em curso), em %. */
  adherence: number | null;
  /** Mês ainda em curso. */
  partial: boolean;
}

export interface PreventiveBurndown {
  /** Último mês do período. */
  month: string;
  /** Primeiro mês do período; igual a `month` no burndown de um mês só. */
  fromMonth: string;
  /** Mais de um mês: os números somam o período, `series` vem vazia e `history` traz os meses dele. */
  range: boolean;
  from: string;
  to: string;
  /** Até que dia a conta vale: hoje no mês corrente, o último dia num mês fechado. */
  asOf: string;
  /** O último dia do mês já passou. */
  closed: boolean;
  /** Recorte pedido (lote e pacote); nulo = todos. */
  filter: { lot: PreventiveBurndownLot | null; package: string | null };
  /** Meta de aderência, em %. */
  goal: number;
  /** Os números do mês contam só as janelas que vencem nele; as herdadas vêm à parte. */
  kpis: {
    planned: number;
    executed: number;
    executedOnTime: number;
    executedLate: number;
    overdue: number;
    pending: number;
    /** Executadas ÷ planejadas do mês inteiro, em %. */
    adherence: number | null;
    /** No prazo ÷ planejadas do mês inteiro, em %. */
    onTimeRate: number | null;
    /** Janelas do mês que já venceram (gatilho alcançado antes de hoje). */
    dueToDate: number;
    /** Das que já venceram, as executadas. */
    executedToDate: number;
    /** Executadas ÷ vencidas até hoje, em %; num mês fechado é igual a `adherence`. */
    adherenceToDate: number | null;
    /** No prazo ÷ vencidas até hoje, em %. */
    onTimeRateToDate: number | null;
    /** Herdadas: venceram em meses anteriores e chegaram ao mês sem serviço. */
    carried: number;
    /** Herdadas executadas dentro deste mês. */
    carriedExecuted: number;
    /** Herdadas ainda sem serviço. */
    carriedOpen: number;
    /** Janelas sem serviço que vencem de hoje aos próximos dias (só no mês em curso). */
    upcoming: number;
  };
  series: PreventiveBurndownPoint[];
  /** Janelas do mês e, com `carried`, as herdadas. */
  items: PreventiveBurndownItem[];
  /** Janelas sem serviço que vencem de hoje a +PREVENTIVE_UPCOMING_DAYS, mesmo se já no mês seguinte. */
  upcoming: PreventiveBurndownItem[];
  /** Pacotes com janela no mês, para o seletor (não muda com o recorte). */
  packages: string[];
  /** Recortes do mês inteiro (não mudam com o recorte pedido). */
  breakdown: { lots: PreventiveBurndownSlice[]; packages: PreventiveBurndownSlice[] };
  /**
   * Evolução: os últimos meses até o do cartão, no recorte pedido. Num período
   * de vários meses, os meses dele, contados com as mesmas janelas do total
   * (a executada no mês seguinte conta no mês em que venceu): a soma fecha.
   */
  history: PreventiveBurndownMonth[];
}

// ---------------------------------------------------------------------------
// Carros na faixa da preventiva (lista do CCO, na tela de Eventos): quem já
// entrou na tolerância do pacote do plano e ainda não fez o serviço.
// ---------------------------------------------------------------------------

/** "No ponto" = até tantos km antes ou depois do vencimento. */
export const PREVENTIVE_RANGE_POINT_KM = 500;

/**
 * Onde o carro está na faixa: entrou e ainda não chegou ao ponto (opportunity),
 * no ponto (due), passou do ponto e segue na tolerância (limit) ou passou da
 * tolerância sem serviço (overdue).
 */
export const PREVENTIVE_RANGE_BANDS = ['opportunity', 'due', 'limit', 'overdue'] as const;
export type PreventiveRangeBand = (typeof PREVENTIVE_RANGE_BANDS)[number];

export const PREVENTIVE_RANGE_BAND_LABELS: Record<PreventiveRangeBand, string> = {
  opportunity: 'Oportunidade',
  due: 'No ponto',
  limit: 'No limite',
  overdue: 'Vencida',
};

export interface PreventiveRangeItem {
  vehicleId: string;
  vehicleCode: string;
  ccoPrefix: string | null;
  vehicleStatus: VehicleStatus | null;
  /** Classe, tecnologia e modelo do carro: a figura do ônibus e "modelo · tecnologia" nos cartões. */
  vehicleClass: string | null;
  technology: VehicleTechnology;
  vehicleModel: string | null;
  packageId: string;
  packageName: string;
  /** Km do vencimento e a faixa da tolerância do pacote em volta dele. */
  triggerKm: number;
  lowerKm: number;
  upperKm: number;
  /** Km do carro: o de hoje com leitura recente; sem ela (`kmStale`), o da última leitura. */
  kmNow: number;
  /** Dia da última leitura de km (AAAA-MM-DD). */
  kmDay: string;
  kmStale: boolean;
  /** Km até o vencimento: negativo = já passou. */
  kmToTrigger: number;
  /** Km até o fim da tolerância: negativo = já passou. */
  kmToLimit: number;
  band: PreventiveRangeBand;
  /** Dia estimado do fim da tolerância, pela média diária do carro; nulo sem leitura recente ou já passado. */
  limitDay: string | null;
  /** Parada preventiva em aberto do carro. */
  schedule: { id: string; status: ScheduleStatus } | null;
  /** OS aberta do carro (a corretiva antes da preventiva). */
  workOrder: { id: string; code: string; type: WorkOrderType; status: WorkOrderStatus } | null;
  /** Evento aberto do carro, ainda sem desfecho. */
  event: { id: string; code: string; status: EventStatus } | null;
  /**
   * O carro está parado ou com falha em aberto agora: é a hora de fazer a
   * preventiva junto. Falso quando a própria preventiva já está em execução.
   */
  seize: boolean;
  /**
   * OS de evento em atuação que pode receber a preventiva ("Encaixar preventiva"):
   * nula quando o carro não está na garagem por uma OS que ainda recebe serviço.
   */
  seizeInto: { id: string; code: string } | null;
  /**
   * O tamanho da preventiva: os passos (tarefas do pacote, ou o escopo da parada
   * já programada do mesmo pacote) e a previsão de execução, em minutos (60 por
   * passo sem estimativa). É também o que o "Encaixar preventiva" soma à OS.
   */
  scope: { tasks: number; minutes: number };
  /**
   * Preventiva já encaixada numa ficha e ainda não concluída: quantos passos foram feitos,
   * quantos estão em andamento e quais faltam. Nulo quando a preventiva não está em execução.
   */
  progress: {
    workOrderId: string;
    workOrderCode: string;
    total: number;
    done: number;
    running: number;
    /** Os passos que ainda não foram iniciados. */
    pending: { code: string; description: string }[];
  } | null;
}

export interface PreventiveRange {
  /** Dia de Brasília da conta. */
  asOf: string;
  pointKm: number;
  counts: Record<PreventiveRangeBand, number> & { total: number; seize: number; stale: number };
  items: PreventiveRangeItem[];
}

// ---------------------------------------------------------------------------
// Defeitos constatados nas fichas, agrupados por família de defeito semelhante
// (taxonomia fixa por código, em apps/api/src/dashboard/found-defects.ts).
// ---------------------------------------------------------------------------

/** all = toda ficha com defeito constatado; breakdowns = só A, S e T (a quebra da carta). */
export const FOUND_DEFECTS_SCOPES = ['all', 'breakdowns'] as const;
export type FoundDefectsScope = (typeof FOUND_DEFECTS_SCOPES)[number];

export const foundDefectsQuerySchema = z.object({
  /** Dias civis (AAAA-MM-DD), inclusivos, no fuso de São Paulo. */
  from: z.string().regex(ISO_DAY).refine(isRealDay, 'Dia inexistente'),
  to: z.string().regex(ISO_DAY).refine(isRealDay, 'Dia inexistente'),
  /** Só os carros do lote (começo do prefixo do CCO). */
  lot: z.enum(PREVENTIVE_BURNDOWN_LOTS).optional(),
  scope: z.enum(FOUND_DEFECTS_SCOPES).default('all'),
});
export type FoundDefectsQuery = z.infer<typeof foundDefectsQuerySchema>;

/** Um defeito: as variantes do mesmo item (posição, troca, plural) somadas. */
export interface FoundDefectItem {
  key: string;
  label: string;
  /** Códigos de defeito constatado que caem no item (os vistos no período e os do cadastro). */
  codes: string[];
  count: number;
  /** Parte do item dentro da família (0 a 1). */
  share: number;
  /** Carros distintos com o defeito. */
  vehicles: number;
  /** Fichas no período anterior de mesmo tamanho. */
  previous: number;
  /** Fichas de troca ("TR ...") entre as do item. */
  replaced: number;
}

export interface FoundDefectVehicle {
  vehicleId: string;
  code: string;
  ccoPrefix: string | null;
  count: number;
}

export interface FoundDefectFamily {
  key: string;
  label: string;
  count: number;
  /** Parte da família no total que é defeito (0 a 1). */
  share: number;
  vehicles: number;
  previous: number;
  replaced: number;
  items: FoundDefectItem[];
  /** Os 5 carros que mais repetem defeito da família. */
  topVehicles: FoundDefectVehicle[];
}

export interface FoundDefects {
  scope: FoundDefectsScope;
  lot: PreventiveBurndownLot | null;
  families: FoundDefectFamily[];
  /** Fichas com defeito (fora as que "não é defeito"). */
  total: number;
  /** Carros distintos com ao menos uma ficha com defeito. */
  vehicles: number;
  /** Fichas com defeito no período anterior de mesmo tamanho. */
  previousTotal: number;
  /** Serviço reprogramado, não consta defeito, aguardando material, ficha duplicada…: fora do total. */
  notDefect: { count: number; items: { label: string; count: number }[] };
  /** Fichas do escopo sem código de defeito constatado. */
  unclassified: number;
  previousRange: { from: string; to: string };
  requested: { from: string; to: string };
  used: { from: string; to: string };
  fellBack: boolean;
}
