import { z } from 'zod';
import { fleetGroupShape, type WidgetScope } from './dashboard.schemas.js';
import type { VehicleStatus, VehicleTechnology } from '../fleet/vehicle.schemas.js';
import type { PreventiveCarSituation } from '../scheduling/scheduling.schemas.js';

// ---------------------------------------------------------------------------
// Carros críticos (cartão do Dashboard) e Raio-x do carro (ficha do carro). A conta é a mesma das
// ferramentas carros_criticos e raio_x_carro da ia.Transppass (apps/api/src/dashboard/critical-cars.ts):
// tela e IA dão o mesmo número.
// ---------------------------------------------------------------------------

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const isRealDay = (d: string) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD').refine(isRealDay, 'Dia inexistente');
const dayNum = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);

/** Teto do período das duas consultas: um ano. */
export const CRITICAL_MAX_DAYS = 366;
/** Quantos carros o cartão mostra (e o corte do "entre os 10 piores da frota"). */
export const CRITICAL_DEFAULT_LIMIT = 10;

/**
 * Os critérios do ranking, com os nomes da ferramenta da IA: quebras (retornos não programados),
 * custo corretivo de peças, reincidência (voltas do mesmo sistema em até 30 dias) e horas paradas
 * por manutenção não programada.
 */
export const CRITICAL_CRITERIA = ['quebras', 'custoCorretivo', 'reincidencias', 'horasParadas'] as const;
export type CriticalCriterion = (typeof CRITICAL_CRITERIA)[number];

const periodOk = (x: { from?: string; to?: string }) => !x.from || !x.to || x.from <= x.to;
const spanOk = (x: { from?: string; to?: string }) => !x.from || !x.to || dayNum(x.to) - dayNum(x.from) + 1 <= CRITICAL_MAX_DAYS;

const criticalCarsShape = {
  /** Dias civis (AAAA-MM-DD), inclusivos, no fuso de São Paulo. */
  from: day,
  to: day,
  /** Quantos carros (5 a 30, padrão 10): a fatia do resumo é a desses carros. */
  limit: z.coerce.number().int().min(5).max(30).default(CRITICAL_DEFAULT_LIMIT),
  /** O mesmo filtro de grupo dos indicadores. */
  ...fleetGroupShape,
};

export const criticalCarsQuerySchema = z
  .object(criticalCarsShape)
  .refine(periodOk, { message: 'A data inicial precisa vir antes da final', path: ['to'] })
  .refine(spanOk, { message: `Período de no máximo ${CRITICAL_MAX_DAYS} dias`, path: ['from'] });
export type CriticalCarsQuery = z.infer<typeof criticalCarsQuerySchema>;

/** Leitura da ia.Transppass do cartão Carros críticos: os mesmos parâmetros da consulta do cartão. */
export const iaCriticalCarsReadingInputSchema = z
  .object({ ...criticalCarsShape, force: z.boolean().default(false) })
  .refine(periodOk, { message: 'A data inicial precisa vir antes da final', path: ['to'] })
  .refine(spanOk, { message: `Período de no máximo ${CRITICAL_MAX_DAYS} dias`, path: ['from'] });
export type IaCriticalCarsReadingInput = z.infer<typeof iaCriticalCarsReadingInputSchema>;
export type IaCriticalCarsReadingBody = z.input<typeof iaCriticalCarsReadingInputSchema>;

/** Raio-x do carro: sem período, os últimos 90 dias até o último dia com km da frota. */
export const vehicleScanQuerySchema = z
  .object({ from: day.optional(), to: day.optional() })
  .refine(periodOk, { message: 'A data inicial precisa vir antes da final', path: ['to'] })
  .refine(spanOk, { message: `Período de no máximo ${CRITICAL_MAX_DAYS} dias`, path: ['from'] });
export type VehicleScanQuery = z.infer<typeof vehicleScanQuerySchema>;

/** O período da conta: sempre o pedido; só encurta quando o km da frota inteira ainda não chegou ao fim dele. */
export interface ScanPeriod {
  requested: { from: string; to: string };
  used: { from: string; to: string };
  fellBack: boolean;
  /** Último dia com km da frota inteira (nulo sem nenhum). */
  dataThrough: string | null;
  /** Sem período pedido: os últimos 90 dias até o último dia com km. */
  isDefault: boolean;
  /**
   * Só quando as quebras e o MKBF contam até antes do fim do período: o último dia com km e fichas
   * de quebra (o corte dos cartões MKBF e Quebras). O km, o custo e a disponibilidade seguem até `used.to`.
   */
  breakdownsThrough?: string;
}

/** Um sistema que voltou a quebrar (mesma família de defeito constatado em até 30 dias). */
export interface ReincidenceSystem {
  label: string;
  returns: number;
  /** Os episódios envolvidos, AAAA-MM-DD, em ordem. */
  days: string[];
  /** Defeitos (itens) que se repetem nesses episódios. */
  repeatedItems: { label: string; count: number }[];
}

export interface CriticalCarRow {
  vehicleId: string;
  code: string;
  ccoPrefix: string | null;
  technology: VehicleTechnology;
  vehicleClass: string | null;
  status: VehicleStatus;
  /** Posição no ranking (1 = o que mais pesa). */
  rank: number;
  /** Nota: soma, em cada critério, do valor do carro ÷ o maior valor do recorte. */
  score: number;
  breakdowns: number;
  km: number;
  mkbf: number | null;
  correctiveCost: number;
  preventiveCost: number;
  /** R$/km da corretiva; nulo sem km. */
  correctivePerKm: number | null;
  /** Voltas do mesmo sistema. */
  returns: number;
  /** Os sistemas que voltam, do que mais volta para o que menos (até 3). */
  systems: { label: string; returns: number }[];
  /** Horas paradas por manutenção não programada; nulo quando o critério não entra. */
  downHours: number | null;
  /** Dias retido na saída; nulo quando o critério não entra. */
  retainedDays: number | null;
  /** Posição do carro em cada critério (1 = o pior da frota recortada); nulo quando o valor é zero. */
  positions: Partial<Record<CriticalCriterion, number | null>>;
  /** O critério que mais pesa na nota do carro (o motivo principal). */
  main: CriticalCriterion;
}

/** Soma de cada critério (custo em reais, horas paradas em horas). */
export interface CriticalTotals {
  breakdowns: number;
  correctiveCost: number;
  returns: number;
  /** Nulo quando as horas paradas não entram na conta. */
  downHours: number | null;
}

export interface CriticalCars extends ScanPeriod {
  /** Os critérios que entraram no ranking. */
  criteria: CriticalCriterion[];
  /** Carros da frota no recorte. */
  cars: number;
  /** Carros que rodaram no período (km > 0). */
  running: number;
  /** Km rodados no período, somados os carros do recorte. */
  km: number;
  /** A frota recortada inteira. */
  totals: CriticalTotals;
  /** Só os carros do ranking (os `limit` primeiros). */
  top: CriticalTotals & { count: number };
  /** A fatia dos carros do ranking no total (0 a 1); nula quando o total é zero. */
  shares: { breakdowns: number | null; correctiveCost: number | null; returns: number | null; downHours: number | null };
  /** Média por carro que rodou; nula sem carro rodando. */
  perCar: { breakdowns: number | null; correctiveCost: number | null; returns: number | null; downHours: number | null; mkbf: number | null };
  /** "Entre os N piores da frota": o corte das posições em negrito. */
  cut: number;
  ranking: CriticalCarRow[];
  /** Só com filtro de grupo: o tamanho do grupo e o da frota. */
  fleetScope?: WidgetScope;
}

/** Tipo de cada alerta do Raio-x: decide o selo. */
export type VehicleScanAlertKind =
  | 'bacalhau'
  | 'stopped'
  | 'part'
  | 'awaiting'
  | 'mkbf'
  | 'breakdowns'
  | 'reincidence'
  | 'cost'
  | 'availability'
  | 'preventiveOverdue'
  | 'preventiveSoon'
  | 'component'
  | 'data';

export interface VehicleScanAlert {
  kind: VehicleScanAlertKind;
  text: string;
}

export interface VehicleScanBreak {
  day: string;
  /** Ficha: A (recolhida anormal), S (socorro), T (troca). */
  kind: string | null;
  defect: string | null;
  lostTrips: number | null;
}

export interface VehicleScan extends ScanPeriod {
  vehicle: {
    id: string;
    code: string;
    ccoPrefix: string | null;
    technology: VehicleTechnology;
    vehicleClass: string | null;
    manufacturer: string | null;
    model: string | null;
    lot: string | null;
    status: VehicleStatus;
    isActive: boolean;
  };
  /** Grupo de comparação: mesma tecnologia e classe, só a frota. */
  group: { name: string; cars: number; running: number };
  fleet: { running: number };
  /** Sem km, quebra, peça nem episódio no período. */
  noData: boolean;
  mkbf: {
    car: { breakdowns: number; km: number; mkbf: number | null };
    group: { breakdowns: number; km: number; mkbf: number | null; breakdownsPerCar: number | null };
    fleet: { breakdowns: number; km: number; mkbf: number | null; breakdownsPerCar: number | null };
  };
  breakdowns: { total: number; byKind: Record<string, number>; list: VehicleScanBreak[] };
  reincidence: {
    returns: number;
    episodes: number;
    unclassified: number;
    /** Voltas ÷ episódios (0 a 1). */
    rate: number | null;
    groupRate: number | null;
    systems: ReincidenceSystem[];
  };
  cost: {
    used: { from: string; to: string };
    fellBack: boolean;
    dataThrough: string | null;
    /** On-Condition: pneu e recapagem trocados pelo estado, fora de ficha de quebra (`ON_CONDITION_CLASSES`). */
    car: { preventive: number; onCondition: number; corrective: number; total: number; correctivePerKm: number | null; preventivePerKm: number | null; km: number };
    group: { corrective: number; correctivePerKm: number | null; correctivePerCar: number | null };
    fleet: { corrective: number; correctivePerKm: number | null; correctivePerCar: number | null };
    topCorrective: { label: string; cost: number }[];
  };
  /** Nula sem o serviço de disponibilidade ou sem dia com dado. */
  availability: {
    days: number;
    car: { operational: number | null; target: number | null; hoursPerDay: number | null; downHours: number | null; retainedDays: number | null };
    group: { operational: number | null; downHoursPerCar: number | null };
    fleet: { operational: number | null; downHoursPerCar: number | null };
  } | null;
  /** `overdue` = Vencida pela conta do cartão (passou do limite da tolerância sem serviço); `situation` traz a faixa e a janela pulada. */
  preventive: { name: string; windowKm: number; kmToWindow: number; daysToWindow: number | null; overdue: boolean; situation: PreventiveCarSituation | null } | null;
  components: { label: string; lifePct: number; remainingKm: number; status: 'NEAR' | 'OVER' }[];
  now: {
    status: VehicleStatus;
    stopped: boolean;
    bacalhau: boolean;
    openWorkOrder: { id: string; code: string; openedAt: string; stage: string; detail: string | null; owner: string | null; action: string | null; bacalhau: boolean } | null;
    /** OS aberta à mão aguardando atuação: o carro segue disponível e não conta como parado. */
    awaitingEntry: { id: string; code: string; openedAt: string; reason: string | null }[];
    requests: {
      material: string;
      materialCode: string;
      quantity: number;
      unit: string | null;
      status: string;
      blocksTask: boolean;
      workOrderCode: string | null;
      requestedAt: string;
      stock: number;
      expectedAt: string | null;
    }[];
    km: number | null;
    daysSinceLastReading: number | null;
  };
  alerts: VehicleScanAlert[];
}
