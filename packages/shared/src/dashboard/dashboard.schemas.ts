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
  /** Hora em que a faixa começa: 0, 1 … 23 (o dia inteiro, 24 faixas). */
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
  /** Fabricante do chassi, como está no cadastro: uma das opções do filtro de grupo dos indicadores. */
  manufacturer: string | null;
  modelYear: number | null;
  lot: string | null;
  /** Linha da ocorrência em aberto; sem ela, a última linha em que o carro rodou (30 dias). */
  line: string | null;
  /**
   * Carro travado por peça (Bacalhau), pela regra da Garagem / Fila: status AWAITING_PART, ou OS
   * aguardando peça / serviço parado por material com o carro ainda em outra etapa (inclusive na
   * fila da valeta). Esse carro já conta em `fleet.byStatus.AWAITING_PART`.
   */
  blockedByPart?: boolean;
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
     * a OS aguarda peça ou tem serviço parado por material, e o carro segue "em manutenção" ou na
     * fila. Por status do carro, só para dizer de onde saíram: `byStatus` JÁ os conta em
     * AWAITING_PART (e fora da etapa do status). Não subtrair de novo.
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
    /** `toBy`: a fonte que parou em `to` ('fichas' quando as fichas de quebra pararam antes do km). */
    month: { month: string; from: string; to: string; toBy?: 'km' | 'fichas'; kmTraveled: number; unscheduledReturns: number; mkbf: number | null };
    /** O mês anterior fechado, para a comparação ao lado. */
    previousMonth: { month: string; kmTraveled: number; unscheduledReturns: number; mkbf: number | null };
  };

  /** Até quando a remessa do ERP-JB chegou (ISO yyyy-mm-dd): o "dia mais recente com dados" da seção "Agora". */
  dataThrough: DashboardDataThrough;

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

/**
 * O último dia com dado de cada fonte (AAAA-MM-DD; null sem dado nenhum). Cada fonte chega num
 * dia diferente, e é por isso que "Hoje" e "Ontem" recuam para dias diferentes em cada cartão:
 * com isto a tela mostra uma faixa só, "dados da operação até …".
 */
export interface DashboardDataThrough {
  /** Km rodado (odômetro da frota): vale para o cartão Km; MKBF, Quebras e Maiores falhas valem até `mkbf`. */
  km: string | null;
  /**
   * Fichas de quebra recebidas por remessa (A, S e T): o último dia completo com ficha importada.
   * O evento registrado no próprio sistema não conta aqui (entra na hora e não diz que a remessa
   * chegou). Sem ficha importada na base, o último evento de quebra.
   */
  failures: string | null;
  /** O último dia com as duas fontes do MKBF (o menor entre `km` e `failures`): até onde valem MKBF, Quebras e Maiores falhas. */
  mkbf?: string | null;
  /** Viagens programadas e perdidas por linha. */
  trips?: string | null;
  /** Socorros: atendimento despachado pelo sistema, ficha de socorro ou chamado SOS. */
  rescues?: string | null;
  /**
   * OS do histórico importado: o último dia completo (a mesma regra do cartão OS abertas), não o
   * dia da ficha mais recente. As fichas (quebras) têm o próprio campo, `failures`.
   */
  records?: string | null;
  /** Abastecimento de diesel. */
  consumptionDiesel?: string | null;
  /** Recarga dos elétricos. */
  consumptionEbus?: string | null;
  /** Disponibilidade (operação carro-linha-dia e OS do sistema). */
  availability?: string | null;
}

export interface DashboardBacks {
  mkbf: {
    /** Os 30 dias logo antes dos últimos 30 (o cartão não segue o período). */
    previous: { kmTraveled: number; unscheduledReturns: number; mkbf: number | null };
    /** Até três sistemas com mais quebras no período (nome do catálogo ou grupo do CCO); só quebras classificadas. */
    topSystems: { name: string; count: number }[];
    /** Quebras do período sem classificação (sem item do catálogo nem defeito do CCO), fora do ranking. */
    unclassified?: number;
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
 * das preventivas, os defeitos constatados por família e o custo de manutenção (peças, preventiva ×
 * corretiva) e os carros críticos (ranking e concentração, critical-cars.schemas.ts). A leitura da IA recebe
 * o mês do burndown à parte (iaIndicatorsInputSchema); os defeitos ainda não entram nela. Cada um
 * dos dois tem a sua leitura de cartão (iaBurndownReadingInputSchema, iaFoundDefectsReadingInputSchema).
 */
export const INDICATOR_EXTRA_KINDS = ['preventiveBurndown', 'foundDefects', 'maintenanceCost', 'criticalCars'] as const;
export const INDICATOR_KINDS = [...WIDGET_KINDS, ...INDICATOR_EXTRA_KINDS] as const;
export type IndicatorKind = (typeof INDICATOR_KINDS)[number];
/** Cartões grandes da seção Indicadores: dois por linha, nunca misturados com os pequenos. */
export const INDICATOR_LARGE_KINDS: readonly IndicatorKind[] = [...WIDGET_LARGE_KINDS, 'preventiveBurndown', 'foundDefects', 'maintenanceCost', 'criticalCars'];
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

// --- Grupo de carros: o terceiro escopo dos indicadores (frota inteira, um carro, um grupo) ---

/** Quantos valores cabem em cada dimensão do filtro de grupo e o tamanho de cada valor. */
export const FLEET_GROUP_MAX_VALUES = 40;
export const FLEET_GROUP_MAX_VALUE_LENGTH = 60;
/** As quatro dimensões do filtro de grupo, na ordem em que a tela as mostra. */
export const FLEET_GROUP_KEYS = ['lots', 'technologies', 'classes', 'makeModels'] as const;
export type FleetGroupKey = (typeof FLEET_GROUP_KEYS)[number];

/**
 * Lista separada por vírgula na URL ("E8,AR9"): vira a lista de valores, sem espaços nas pontas,
 * sem repetidos e sem vazios. Lista vazia (ou só vírgulas) é o mesmo que não mandar o parâmetro.
 */
const csvList = <T extends z.ZodTypeAny>(item: T) =>
  z
    .string()
    .max(FLEET_GROUP_MAX_VALUES * (FLEET_GROUP_MAX_VALUE_LENGTH + 1))
    .optional()
    .transform((raw) => [...new Set((raw ?? '').split(',').map((part) => part.trim()).filter((part) => part.length > 0))])
    .pipe(z.array(item).max(FLEET_GROUP_MAX_VALUES))
    .transform((list) => (list.length ? (list as z.infer<T>[]) : undefined));
const groupText = z.string().max(FLEET_GROUP_MAX_VALUE_LENGTH);

/** Separadores do parâmetro `makeModels`: `Fabricante::Modelo|Fabricante::Modelo`. */
export const MAKE_MODEL_SEPARATOR = '::';
export const MAKE_MODEL_LIST_SEPARATOR = '|';

/** Um par fabricante + modelo do cadastro; texto vazio é o campo sem valor no cadastro. */
export interface FleetMakeModel {
  manufacturer: string;
  model: string;
}

/** O par como vai na URL: "Scania::e-Bus"; fabricante ou modelo sem valor no cadastro vira texto vazio ("::e-Bus"). */
export const makeModelKey = (manufacturer: string | null | undefined, model: string | null | undefined): string =>
  `${manufacturer ?? ''}${MAKE_MODEL_SEPARATOR}${model ?? ''}`;

/**
 * Lista de pares `Fabricante::Modelo` separados por `|`. Fabricante e modelo andam juntos porque
 * o mesmo nome de modelo existe em mais de um fabricante ("e-Bus" da Scania e da Volkswagen).
 * Cada parte precisa ter o `::`; lista vazia é o mesmo que não mandar o parâmetro.
 */
const makeModelList = z
  .string()
  .max(FLEET_GROUP_MAX_VALUES * (2 * FLEET_GROUP_MAX_VALUE_LENGTH + 3))
  .optional()
  .transform((raw) => [...new Set((raw ?? '').split(MAKE_MODEL_LIST_SEPARATOR).map((part) => part.trim()).filter((part) => part.length > 0))])
  .pipe(z.array(z.string().refine((part) => part.includes(MAKE_MODEL_SEPARATOR), 'Par no formato Fabricante::Modelo')).max(FLEET_GROUP_MAX_VALUES))
  .transform((list) =>
    list.map((part): FleetMakeModel => {
      const at = part.indexOf(MAKE_MODEL_SEPARATOR);
      return { manufacturer: part.slice(0, at).trim(), model: part.slice(at + MAKE_MODEL_SEPARATOR.length).trim() };
    }),
  )
  .pipe(z.array(z.object({ manufacturer: groupText, model: groupText })))
  .transform((list) => (list.length ? list : undefined));

/**
 * Filtro de grupo: carros da frota por lote, tecnologia, classe e fabricante + modelo. Dentro de
 * uma dimensão vale OU (qualquer um dos valores); entre dimensões vale E. Os valores são os do
 * cadastro do carro, exatamente como vêm em GET /dashboard/fleet-facets (`FleetFacetVehicle`).
 * Sem nenhuma dimensão, não há grupo: é a frota inteira.
 */
export const fleetGroupShape = {
  /** Lote de operação do cadastro: "E8", "AR9". */
  lots: csvList(groupText),
  /** Tecnologia do carro: DIESEL, EBUS. */
  technologies: csvList(z.enum(['DIESEL', 'EBUS'])),
  /** Classe operacional do cadastro (`vehicleClass`): "PADRON_13M", "EPADRON_15M"… */
  classes: csvList(groupText),
  /** Pares fabricante + modelo: "Mercedes-Benz::O500 U-AC|Scania::e-Bus". */
  makeModels: makeModelList,
} as const;
export const fleetGroupSchema = z.object(fleetGroupShape);
export type FleetGroupFilter = z.infer<typeof fleetGroupSchema>;

/** O filtro tem alguma dimensão preenchida? */
export const hasFleetGroup = (q: FleetGroupFilter): boolean => FLEET_GROUP_KEYS.some((k) => (q[k]?.length ?? 0) > 0);

/**
 * Um carro do universo do filtro de grupo (GET /dashboard/fleet-facets): todo carro de aplicação
 * FROTA, ativo ou não, o mesmo conjunto em que `scope.fleet` é contado. A tela monta as opções e
 * as contagens de cada opção a partir desta lista, e a contagem de um recorte bate com o
 * `scope.vehicles` que o indicador devolve para ele.
 */
export interface FleetFacetVehicle {
  id: string;
  code: string;
  lot: string | null;
  technology: VehicleTechnology;
  vehicleClass: string | null;
  manufacturer: string | null;
  model: string | null;
}

/** O tamanho do grupo ao lado do tamanho da frota, no mesmo universo (carros de aplicação FROTA). */
export interface WidgetScope {
  /** Carros que o filtro de grupo pegou. */
  vehicles: number;
  /** Carros da frota inteira. */
  fleet: number;
}

/** Indicadores da linha (viagens programadas e perdidas): não têm leitura por carro, então não aceitam grupo. */
export const WIDGET_KINDS_WITHOUT_GROUP: readonly WidgetKind[] = ['lostTrips', 'tripsDone'];

export const widgetQuerySchema = z.object({
  kind: z.enum(WIDGET_KINDS),
  /** Dias civis (AAAA-MM-DD), inclusivos, no fuso de São Paulo. */
  from: z.string().regex(ISO_DAY),
  to: z.string().regex(ISO_DAY),
  /** Um carro só; sem ele, a frota inteira. Com ele, o filtro de grupo é ignorado. */
  vehicleId: z.string().uuid().optional(),
  /** Um grupo de carros: lots, technologies e classes em lista separada por vírgula; makeModels em pares separados por `|`. */
  ...fleetGroupShape,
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
  /**
   * O mesmo indicador no período de comparação (`previousRange`), para a variação. Nulo quando não
   * há o que comparar, inclusive quando os dois períodos foram medidos por métodos diferentes
   * (tempo parado medido nas OS contra o estimado).
   */
  previous: number | null;
  /**
   * O intervalo de fato comparado em `previous`. Em geral, os mesmos dias logo antes do período
   * mostrado. Quando o período pedido foi encurtado por falta de dado e sobrou menos de uma semana,
   * são os mesmos dias da semana anterior (terminando 7 dias antes): dois dias úteis não são
   * comparados com um fim de semana.
   */
  previousRange?: { from: string; to: string };
  unit: WidgetUnit;
  /** A conta por trás do número ("2.107.112 km ÷ 575 quebras"). */
  detail: string | null;
  /** Quanto maior, melhor? Decide a cor da variação. */
  higherIsBetter: boolean;
  /** Prefixo do carro, quando o widget é de um carro só. */
  vehicleCode: string | null;
  /**
   * Só quando o pedido veio com filtro de grupo (e sem `vehicleId`): quantos carros o grupo tem e
   * quantos a frota tem, no mesmo universo. Grupo sem carro nenhum vem com `vehicles: 0`, valor e
   * série nulos.
   */
  scope?: WidgetScope;
  /**
   * O indicador não tem leitura por carro (viagens programadas e perdidas vêm por linha) e o pedido
   * veio com filtro de grupo: `value`, `previous`, `series` e `detail` vêm nulos. O cartão diz que o
   * indicador só existe para a frota inteira; nunca mostra o número da frota como se fosse do grupo.
   */
  scopeUnsupported?: true;
  /** O período mostrado de fato: igual ao pedido, ou recuado até o dia mais recente com dado. */
  used: { from: string; to: string };
  fellBack: boolean;
  /**
   * Só em MKBF, Quebras e Maiores falhas, quando o período foi encurtado porque as fichas de quebra
   * pararam antes do km: o cartão diz "fichas até dd/mm" no lugar de "dados de dd/mm".
   */
  fellBackBy?: 'fichas';
  /**
   * Só nas OS abertas no período, quando o histórico importado parou antes do fim pedido: `used.to`
   * é o último dia completo do histórico, e as OS abertas no próprio sistema contam até este dia
   * (AAAA-MM-DD), o fim do período pedido. O gráfico vai até `used.to`.
   */
  systemThrough?: string;
  /** O indicador nunca teve dado (ex.: depende de OS liberada pelo sistema e nenhuma foi liberada ainda). */
  neverHadData?: boolean;
  /**
   * Só nos indicadores medidos pelo próprio sistema (triagem, inspeção, despacho de socorro,
   * liberação de OS), que o histórico importado não alimenta: o primeiro dia com registro
   * (AAAA-MM-DD), ou null se ainda não há nenhum. Período anterior a esse dia não tem o que mostrar.
   */
  systemSince?: string | null;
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
  /**
   * Só na disponibilidade operacional: a meta do período, na mesma unidade do valor (percentual,
   * 86,6 = 86,6%), ponderada pelos carros de cada tecnologia do recorte. Nula sem dado.
   */
  target?: number | null;
  /**
   * Só no MKBF: a meta do recorte, em km. Existe quando todos os carros do recorte são da mesma
   * tecnologia (5.000 diesel, 10.000 elétrico), inclusive no cartão de um carro só. Nula no recorte
   * com as duas tecnologias (a frota inteira): aí vale `mkbfByTechnology`.
   */
  mkbfTarget?: number | null;
  /**
   * Só no MKBF de recorte com as duas tecnologias: o MKBF de cada uma no mesmo período do cartão
   * (`used`), contra a meta dela. Na ordem Diesel, Elétrico; tecnologia sem carro no recorte não vem.
   */
  mkbfByTechnology?: MkbfByTechnology[];
  /** Só na disponibilidade operacional: horas disponíveis por carro por dia (20,4) e as que a meta pede. */
  hoursPerCar?: number | null;
  targetHoursPerCar?: number | null;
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
  /** Meta da disponibilidade operacional (fração) da frota nos dias da média. Nula sem dado. */
  target?: number | null;
}

export const availabilityDaysQuerySchema = z.object({
  from: z.string().regex(ISO_DAY),
  to: z.string().regex(ISO_DAY),
});
export type AvailabilityDaysQuery = z.infer<typeof availabilityDaysQuerySchema>;

export interface AvailabilityDayPoint {
  date: string;
  /** Disponibilidade operacional do dia: horas disponíveis ÷ horas exigidas (base de 24 h menos os descontos). */
  rate: number;
  /** Frota apta na saída: carros aptos às 4h ÷ frota em operação. */
  ready: number;
  /** Meta do dia (fração), ponderada pelos carros de cada tecnologia. */
  target: number | null;
  /** Horas disponíveis por carro no dia (média da frota). */
  hoursPerCar: number | null;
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
  /** Recorte da frota (o mesmo dos widgets): só os carros do grupo, com o número do grupo. */
  ...fleetGroupShape,
});
export type AvailabilityCarsQuery = z.infer<typeof availabilityCarsQuerySchema>;

/**
 * Como o carro entrou na conta do dia: retido (não saiu, tem ficha ou quebra), parcial (quebrou
 * e rodou menos), preventiva (parada em preventiva apurada, que sai da base: não derruba o
 * número), reserva (não saiu e não tem ficha: não derruba o número) ou imobilizado (mais de 30
 * dias sem rodar e sem ficha: fora da frota em operação).
 */
export const AVAILABILITY_CAR_STATES = ['RETAINED', 'PARTIAL', 'PLANNED', 'IDLE', 'IMMOBILIZED'] as const;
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
  /** Minutos indisponíveis no dia, limitados à base do carro. */
  minutes: number;
  /** Base (minutos exigidos) do carro no dia: 24 h menos os descontos da tecnologia dele. */
  baseMinutes: number;
  /** Minutos de preventiva apurados no dia: saem da base do carro (não derrubam o número). */
  plannedMinutes: number;
  /** Os trechos indisponíveis, em minutos desde a 0h do dia (0 a 1440). */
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
  /** Meta do dia (fração), ponderada pelos carros de cada tecnologia. */
  target: number | null;
  /** Horas disponíveis por carro no dia, e as que a meta pede. */
  hoursPerCar: number | null;
  targetHoursPerCar: number | null;
  ready: number | null;
  /** Minutos do dia já decorridos: 1440 em dia fechado. É o eixo (0h às 24h) da linha do tempo dos carros. */
  dayMinutes: number;
  /** Minutos exigidos do dia, somados os carros. */
  baseMinutes: number;
  /** Preventiva apurada no dia (minutos, somados os carros): saiu da base. */
  plannedMinutes: number;
  /** Preventiva tirada da base pela média de 7 h/mês, nos carros sem apuração no dia (minutos). */
  reserveMinutes: number;
  cars: AvailabilityCar[];
  /** Com recorte: o tamanho do grupo ao lado do da frota. */
  scope?: WidgetScope;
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
  /** Um carro só (aba "Um carro"): o ranking das quebras dele. Vence o filtro de grupo. */
  vehicleId: z.string().uuid().optional(),
  /** O mesmo filtro de grupo dos indicadores: só as quebras dos carros do grupo. */
  ...fleetGroupShape,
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
  /** Só com filtro de grupo: o tamanho do grupo e o da frota. */
  scope?: WidgetScope;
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
    /**
     * Cada cartão como está na tela: o recorte da frota (listas em texto, como na URL do cartão) e,
     * no modo Comparar, o par (os mesmos de COMPARE_PAIRS, escritos aqui porque o par vem abaixo).
     */
    widgets: z.array(iaWidgetRefSchema.extend({ ...fleetGroupShape, compare: z.enum(['tech', 'lot']).optional() })).max(24),
    /** O cartão das preventivas (burndown) tem endpoint próprio: vão o período (mês ou meses) e o recorte que estão na tela. */
    preventiveBurndown: z
      // O recorte da frota vai como na URL do cartão (listas em texto: "E8,AR9").
      .object({ month: burndownMonthSchema, fromMonth: burndownMonthSchema.optional(), lot: z.enum(PREVENTIVE_BURNDOWN_LOTS).optional(), package: burndownPackageSchema.optional(), ...fleetGroupShape })
      .optional(),
    /** Redige de novo, mesmo havendo leitura recente para estes cartões. */
    force: z.boolean().default(false),
  })
  .refine((v) => v.widgets.length > 0 || !!v.preventiveBurndown, { message: 'Nenhum cartão para ler', path: ['widgets'] });
export type IaIndicatorsInput = z.infer<typeof iaIndicatorsInputSchema>;
/** O corpo como a tela manda (o recorte da frota em texto, antes da validação). */
export type IaIndicatorsBody = z.input<typeof iaIndicatorsInputSchema>;

/**
 * Meta do MKBF por tecnologia, em km entre quebras (definição do cliente em 29/12/2026):
 * diesel 5.000 km, elétrico 10.000 km. Não existe meta única para a frota inteira: recorte com as
 * duas tecnologias não tem linha de meta, mostra as duas metas e o resultado de cada tecnologia.
 */
export const MKBF_TARGET_KM_BY_TECHNOLOGY = { DIESEL: 5000, EBUS: 10000 } as const;
export type MkbfTechnology = keyof typeof MKBF_TARGET_KM_BY_TECHNOLOGY;
export const MKBF_TECHNOLOGIES = ['DIESEL', 'EBUS'] as const satisfies readonly MkbfTechnology[];
export const MKBF_TECHNOLOGY_LABELS: Record<MkbfTechnology, string> = { DIESEL: 'Diesel', EBUS: 'Elétrico' };

/** A meta de MKBF de um carro, pela tecnologia do cadastro; nula quando a tecnologia não é conhecida. */
export function mkbfTargetOfTechnology(technology: string | null | undefined): number | null {
  return technology === 'DIESEL' || technology === 'EBUS' ? MKBF_TARGET_KM_BY_TECHNOLOGY[technology] : null;
}

/**
 * A meta de MKBF de um recorte da frota, pelas tecnologias dos carros que ele tem: só existe
 * quando todos são da mesma tecnologia. Recorte misto, vazio ou com tecnologia desconhecida: nula.
 */
export function mkbfTargetOfScope(technologies: Iterable<string | null | undefined>): number | null {
  let only: number | null | undefined;
  for (const t of technologies) {
    const target = mkbfTargetOfTechnology(t);
    if (target === null) return null;
    if (only === undefined) only = target;
    else if (only !== target) return null;
  }
  return only ?? null;
}

/** O MKBF de uma tecnologia dentro do recorte do cartão, contra a meta dela. */
export interface MkbfByTechnology {
  technology: MkbfTechnology;
  /** Carros da tecnologia no recorte (mesmo universo de `scope`). */
  vehicles: number;
  kmTraveled: number;
  breakdowns: number;
  /** km ÷ quebras; nulo sem quebra (ou sem km) no período. */
  mkbf: number | null;
  target: number;
  /** Bateu a meta? Nulo quando não há MKBF a comparar. */
  onTarget: boolean | null;
}

/** Os cartões que têm o modo Comparar: dois lados da frota no lugar do número único. */
export const COMPARE_WIDGET_KINDS: readonly WidgetKind[] = ['availability', 'mkbf', 'breakdowns'];
/** Os pares do modo Comparar: Diesel × Elétrico (tecnologia) ou E8 × AR9 (lote). */
export const COMPARE_PAIRS = ['tech', 'lot'] as const;
export type ComparePairKey = (typeof COMPARE_PAIRS)[number];
/** Cada par: a dimensão do recorte que ele troca e os dois lados, na ordem em que a tela mostra. */
export const COMPARE_PAIR_SIDES: Record<ComparePairKey, { dim: 'technologies' | 'lots'; sides: readonly [{ label: string; value: string }, { label: string; value: string }] }> = {
  tech: { dim: 'technologies', sides: [{ label: 'Diesel', value: 'DIESEL' }, { label: 'Elétrico', value: 'EBUS' }] },
  lot: { dim: 'lots', sides: [{ label: 'E8', value: 'E8' }, { label: 'AR9', value: 'AR9' }] },
};

/**
 * A leitura de um cartão de /dashboard/widget como ele está na tela: o período, e o escopo que o
 * número mede: um carro (`vehicleId`), um recorte da frota (as listas do filtro de grupo, como na
 * URL do cartão) ou a frota inteira; com `compare`, o modo Comparar com o par escolhido.
 */
export const iaWidgetReadingInputSchema = iaWidgetRefSchema.extend({
  ...fleetGroupShape,
  compare: z.enum(COMPARE_PAIRS).optional(),
  force: z.boolean().default(false),
});
export type IaWidgetReadingInput = z.infer<typeof iaWidgetReadingInputSchema>;
/** O corpo como a tela manda (o recorte da frota em texto, antes da validação). */
export type IaWidgetReadingBody = z.input<typeof iaWidgetReadingInputSchema>;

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

/** As quebras do período abertas por carro, com o recorte da frota opcional (o mesmo dos widgets). */
export const mkbfImpactQuerySchema = impactQuerySchema.extend(fleetGroupShape);
export type MkbfImpactQuery = z.infer<typeof mkbfImpactQuerySchema>;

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
  /** Prefixo do CCO ("80035"): é como o carro é citado nos textos e na leitura da ia.Transppass. */
  ccoPrefix?: string | null;
  plate: string | null;
  model: string | null;
  group: AvailabilityImpactGroup;
  /** Minutos indisponíveis, somados os dias do período. */
  minutes: number;
  /** Quanto o carro tirou do indicador: minutos dele ÷ minutos exigidos da frota (fração; 0,0022 = 0,22 ponto). */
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
  /** Meta do período (fração), ponderada pelos carros de cada tecnologia. */
  target: number | null;
  /** Horas disponíveis por carro por dia, e as que a meta pede. */
  hoursPerCar: number | null;
  targetHoursPerCar: number | null;
  /** Minutos exigidos (base) da frota no período. */
  baseMinutes: number;
  downMinutes: number;
  /** Preventiva apurada no período (minutos): saiu da base, não é perda. */
  plannedMinutes: number;
  /** Preventiva tirada da base pela média de 7 h/mês, nos carros-dia sem apuração (minutos). */
  reserveMinutes: number;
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
  /** Prefixo do CCO ("80035"): é como o carro é citado nos textos e na leitura da ia.Transppass. */
  ccoPrefix?: string | null;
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
  /** Só os carros do lote (começo do prefixo do CCO). Antigo: o cartão manda o recorte da frota abaixo. */
  lot: z.enum(PREVENTIVE_BURNDOWN_LOTS).optional(),
  /** Só as janelas deste pacote (nome como vem em `packages`). */
  package: burndownPackageSchema.optional(),
  /** O recorte da frota (lote, tecnologia, classe, fabricante + modelo), o mesmo dos indicadores. */
  ...fleetGroupShape,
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
  /** Limite de cima da tolerância do pacote: depois dele a janela está vencida. */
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
   * negativo = quanto falta para vencer. Nulo se a janela já tem serviço ou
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
  /** Num período de vários meses: as atrasadas como o cartão do mês mostra (sem contar as feitas depois do mês). */
  overdueInMonth?: number;
  /**
   * Executadas ÷ vencidas até o fim do mês (ou até hoje, no mês em curso), em %. É sempre o número
   * do cartão do mês: num período de vários meses, conta só as feitas dentro do mês (`executedInMonth`);
   * as feitas depois (`executed` − `executedInMonth`) são informação à parte.
   */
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
  /** Recorte pedido (lote antigo, pacote e o recorte da frota); nulo = todos. */
  filter: { lot: PreventiveBurndownLot | null; package: string | null; group: FleetGroupFilter | null };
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

/** "Dentro do prazo" (due) = até tantos km antes ou depois do vencimento. */
export const PREVENTIVE_RANGE_POINT_KM = 500;

/**
 * Onde o carro está na faixa: entrou e ainda não chegou ao ponto (opportunity),
 * no ponto (due), passou do ponto e segue na tolerância (limit) ou passou da
 * tolerância sem serviço (overdue).
 */
export const PREVENTIVE_RANGE_BANDS = ['opportunity', 'due', 'limit', 'overdue'] as const;
export type PreventiveRangeBand = (typeof PREVENTIVE_RANGE_BANDS)[number];

export const PREVENTIVE_RANGE_BAND_LABELS: Record<PreventiveRangeBand, string> = {
  opportunity: 'Próximo ao prazo',
  due: 'Dentro do prazo',
  limit: 'Próximo do limite',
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
    /** Os passos ainda não concluídos (total − done), com os em andamento marcados. */
    pending: { code: string; description: string; running?: boolean }[];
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
  /** O mesmo filtro de grupo dos indicadores (soma-se ao `lot`, quando os dois vêm). */
  ...fleetGroupShape,
});
export type FoundDefectsQuery = z.infer<typeof foundDefectsQuerySchema>;

/**
 * Leitura da ia.Transppass do cartão das preventivas: os mesmos parâmetros da consulta do cartão
 * (mês, primeiro mês do período, pacote e recorte da frota), com o mês obrigatório.
 */
export const iaBurndownReadingInputSchema = preventiveBurndownQuerySchema.extend({ month: burndownMonthSchema, force: z.boolean().default(false) });
export type IaBurndownReadingInput = z.infer<typeof iaBurndownReadingInputSchema>;
export type IaBurndownReadingBody = z.input<typeof iaBurndownReadingInputSchema>;

/** Leitura da ia.Transppass do cartão dos defeitos constatados: os mesmos parâmetros da consulta do cartão. */
export const iaFoundDefectsReadingInputSchema = foundDefectsQuerySchema.extend({ force: z.boolean().default(false) });
export type IaFoundDefectsReadingInput = z.infer<typeof iaFoundDefectsReadingInputSchema>;
export type IaFoundDefectsReadingBody = z.input<typeof iaFoundDefectsReadingInputSchema>;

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
  /** Só com filtro de grupo: o tamanho do grupo e o da frota. */
  fleetScope?: WidgetScope;
}

// ---------------------------------------------------------------------------
// Custo de manutenção: o custo das peças aplicadas nas fichas, preventiva × On-Condition × corretiva
// (conta em apps/api/src/dashboard/maintenance-cost.ts). Não há mão de obra nos dados.
// ---------------------------------------------------------------------------

export const maintenanceCostQuerySchema = z.object({
  /** Dias civis (AAAA-MM-DD), inclusivos, no fuso de São Paulo. */
  from: z.string().regex(ISO_DAY).refine(isRealDay, 'Dia inexistente'),
  to: z.string().regex(ISO_DAY).refine(isRealDay, 'Dia inexistente'),
  /** Um carro só; com ele, o filtro de grupo é ignorado (a mesma regra dos indicadores). */
  vehicleId: z.string().uuid().optional(),
  /** O mesmo filtro de grupo dos indicadores. */
  ...fleetGroupShape,
});
export type MaintenanceCostQuery = z.infer<typeof maintenanceCostQuerySchema>;

/** Leitura da ia.Transppass do cartão do custo de manutenção: os mesmos parâmetros da consulta do cartão. */
export const iaMaintenanceCostReadingInputSchema = maintenanceCostQuerySchema.extend({ force: z.boolean().default(false) });
export type IaMaintenanceCostReadingInput = z.infer<typeof iaMaintenanceCostReadingInputSchema>;
export type IaMaintenanceCostReadingBody = z.input<typeof iaMaintenanceCostReadingInputSchema>;

/** Eixo do gráfico do custo: por dia (até 2 semanas), por semana (até ~2 meses) ou por mês. */
export type MaintenanceCostBucket = 'day' | 'week' | 'month';

/**
 * On-Condition: peça trocada pelo estado (desgaste), fora do plano por km e sem quebra. Entram as
 * classes de material desta lista (como vêm no cadastro, sem acento, em maiúsculas), em qualquer
 * ficha que não seja de quebra (A, S ou T); na ficha de quebra a peça segue a regra de sempre
 * (pneu que estourou é corretiva). Decisão do cliente em 19/12/2026: por enquanto, pneu e recapagem.
 */
export const ON_CONDITION_CLASSES = ['PNEU', 'RECAPAGEM'] as const;
/** Fichas de quebra (retorno não programado): nelas a peça On-Condition volta à regra de sempre. */
export const BREAKDOWN_RECORD_KINDS = ['A', 'S', 'T'] as const;

/** O lado do custo de uma peça aplicada. */
export type MaintenanceCostSideKey = 'preventive' | 'onCondition' | 'corrective';

/** O lado de uma peça: a mesma regra do SQL dos serviços (`costSideSql`). */
export function maintenanceCostSide(row: { className: string | null | undefined; recordKind: string | null | undefined; isPreventive: boolean }): MaintenanceCostSideKey {
  const cls = (row.className ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
  const breakdown = (BREAKDOWN_RECORD_KINDS as readonly string[]).includes((row.recordKind ?? '').trim().toUpperCase());
  if (!breakdown && (ON_CONDITION_CLASSES as readonly string[]).includes(cls)) return 'onCondition';
  return row.isPreventive ? 'preventive' : 'corrective';
}

export interface MaintenanceCostPoint {
  /** Dia (AAAA-MM-DD), começo da semana (AAAA-MM-DD: a segunda-feira ou o 1º dia do período) ou mês (AAAA-MM). */
  key: string;
  /** Os dias que o ponto cobre, recortados no período. */
  from: string;
  to: string;
  preventive: number;
  onCondition: number;
  corrective: number;
}

/** Um grupo de peça (a classe do material) no custo da corretiva. */
export interface MaintenanceCostClass {
  key: string;
  label: string;
  cost: number;
  /** Parte do custo da corretiva (0 a 1). */
  share: number;
}

export interface MaintenanceCostSide {
  /** Reais. */
  cost: number;
  /** Reais por km rodado; nulo sem km no período. */
  perKm: number | null;
}

export interface MaintenanceCost {
  preventive: MaintenanceCostSide;
  /** Peças trocadas pelo estado, fora do plano e sem quebra (`ON_CONDITION_CLASSES`). */
  onCondition: MaintenanceCostSide;
  corrective: MaintenanceCostSide;
  /** Preventiva + On-Condition + corretiva. */
  total: number;
  /** Parte da preventiva no custo total (0 a 1); nula sem custo no período. */
  preventiveShare: number | null;
  /** Km rodados no período do custo por km (a mesma fonte do MKBF), no mesmo recorte. */
  km: number;
  /**
   * Último dia do custo por km: a remessa de km costuma chegar depois da de peças, então o custo
   * por km para no último dia com km da frota (custo e km do mesmo intervalo). Nulo sem km no período.
   */
  perKmThrough: string | null;
  previous: { preventive: number; onCondition: number; corrective: number; total: number; preventiveShare: number | null };
  /** Variação da parte da preventiva em pontos percentuais (12,5 = +12,5 pp); nula sem custo num dos dois períodos. */
  shareDelta: number | null;
  bucket: MaintenanceCostBucket;
  series: MaintenanceCostPoint[];
  /** Os grupos de peça com mais custo na corretiva (até 5), do maior para o menor. */
  topCorrective: MaintenanceCostClass[];
  previousRange: { from: string; to: string };
  requested: { from: string; to: string };
  used: { from: string; to: string };
  /** O período foi encurtado: a remessa da frota inteira só chegou até `used.to`. */
  fellBack: boolean;
  /** Último dia com peça aplicada na frota inteira (nulo sem nenhuma). */
  dataThrough: string | null;
  /** Só com um carro: o carro da conta. */
  vehicle?: { id: string; code: string; ccoPrefix: string | null } | null;
  /** Só com filtro de grupo: o tamanho do grupo e o da frota. */
  fleetScope?: WidgetScope;
}

/** Reais curtos, no padrão brasileiro: "R$ 5,4 mi", "R$ 812 mil", "R$ 8,5 mil", "R$ 950". */
export function formatReaisShort(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? '−' : '';
  const n = (v: number, digits: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  // Arredonda antes de escolher a unidade: 999.960 vira "R$ 1,0 mi", nunca "R$ 1.000 mil".
  if (abs >= 999_950) return `${sign}R$ ${n(abs / 1e6, abs >= 99_950_000 ? 0 : 1)} mi`;
  if (abs >= 9_999.5) return `${sign}R$ ${n(abs / 1e3, 0)} mil`;
  if (abs >= 999.5) return `${sign}R$ ${n(abs / 1e3, 1)} mil`;
  return `${sign}R$ ${n(abs, 0)}`;
}

/**
 * A escala em que um grupo de valores é escrito junto, para a comparação ser justa: a unidade vem
 * do MAIOR valor do grupo e vale para todos ("R$ 2,04 mi", "R$ 0,34 mi", "R$ 0,30 mi"; nunca
 * "R$ 344 mil" ao lado de "R$ 2,0 mi"). Quando o total aparece junto das partes, o maior valor do
 * grupo é o total: partes e total saem na mesma unidade ("R$ 0,89 mi" ao lado de "Total R$ 1,21 mi").
 * - maior a partir de R$ 999.500: milhões, duas casas (uma a partir de 100 milhões);
 * - maior a partir de R$ 999,50: milhares, inteiro (uma casa quando o maior não chega a 10 mil);
 * - abaixo disso: reais inteiros.
 * Os limites já contam o arredondamento: 999.600 vira "R$ 1,00 mi", nunca "R$ 1.000 mil".
 */
export interface ReaisScale {
  unit: 'mi' | 'mil' | 'un';
  divisor: number;
  digits: number;
}

export function reaisScale(largest: number): ReaisScale {
  const abs = Math.abs(largest);
  if (abs >= 999_500) return { unit: 'mi', divisor: 1e6, digits: abs >= 99_995_000 ? 1 : 2 };
  if (abs >= 999.5) return { unit: 'mil', divisor: 1e3, digits: abs >= 9_999.5 ? 0 : 1 };
  return { unit: 'un', divisor: 1, digits: 0 };
}

/**
 * Um valor na escala do grupo (ver reaisScale). Zero é "R$ 0", sem unidade. O valor que existe mas
 * não alcança o menor passo da escala nunca vira zero: sai como "< R$ 0,01 mi" (ou "< R$ 1 mil",
 * "< R$ 0,1 mil", "< R$ 1"), o menor valor que a escala escreve.
 */
export function formatReaisScaled(value: number, scale: ReaisScale): string {
  const abs = Math.abs(value);
  if (abs === 0) return 'R$ 0';
  const sign = value < 0 ? '−' : '';
  const suffix = scale.unit === 'un' ? '' : ` ${scale.unit}`;
  const n = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: scale.digits, maximumFractionDigits: scale.digits });
  // Arredonda em passos inteiros da escala (sem erro de ponto flutuante na borda): zero passos = abaixo do menor valor.
  const unit = 10 ** scale.digits;
  const steps = Math.round((abs / scale.divisor) * unit);
  if (steps === 0) return `${sign}< R$ ${n(1 / unit)}${suffix}`;
  return `${sign}R$ ${n(steps / unit)}${suffix}`;
}

/** Parte (0 a 1) em %, como o cartão escreve: uma casa abaixo de 10% ("4,0%"), inteiro a partir de 10% ("18%"). */
export function formatSharePct(share: number): string {
  const v = share * 100;
  const digits = Math.abs(v) < 9.95 ? 1 : 0;
  return `${v.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`;
}

/**
 * As partes de um todo em %, calculadas JUNTAS para fecharem 100 (método do maior resto): cada parte
 * arredondada sozinha dá "67% + 17% + 17%" = 101. Uma precisão só para o grupo: inteiro quando toda
 * parte com valor passa de 10%; uma casa para todas quando alguma fica abaixo ("85,3%", "10,5%",
 * "4,2%"). A sobra do arredondamento vai para o maior resto e, no empate, para quem vem primeiro na
 * lista. Parte zerada é "0%"; a que existe mas não alcança 0,1% sai "< 0,1%", nunca zero.
 */
export function formatShareSplit(values: number[]): string[] {
  const parts = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const total = parts.reduce((a, v) => a + v, 0);
  if (total <= 0) return parts.map(() => '0%');
  const digits = parts.some((v) => v > 0 && (v / total) * 100 < 9.95) ? 1 : 0;
  const unit = 10 ** digits;
  const raw = parts.map((v) => (v / total) * 100 * unit);
  const steps = raw.map((r) => Math.floor(r + 1e-9));
  const order = raw.map((r, i) => ({ i, rest: r - steps[i]! })).sort((a, b) => (Math.abs(b.rest - a.rest) > 1e-9 ? b.rest - a.rest : a.i - b.i));
  let left = 100 * unit - steps.reduce((a, v) => a + v, 0);
  for (const o of order) {
    if (left <= 0) break;
    steps[o.i]! += 1;
    left -= 1;
  }
  const n = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return parts.map((v, i) => (v === 0 ? '0%' : steps[i] === 0 ? `< ${n(1 / unit)}%` : `${n(steps[i]! / unit)}%`));
}

/** Reais por km, com centavos: "R$ 0,45/km". */
export const formatReaisPerKm = (value: number): string => `R$ ${value.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}/km`;

/** Reais por km de uma parte: o custo que existe mas não chega a meio centavo sai "< R$ 0,01/km", nunca "R$ 0,00/km". */
export const formatReaisPerKmFloor = (value: number): string => (value > 0 && value < 0.005 ? `< ${formatReaisPerKm(0.01)}` : formatReaisPerKm(value));
