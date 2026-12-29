import { z } from 'zod';
import type { PreventiveRangeBand } from '../dashboard/dashboard.schemas.js';

/**
 * Agenda de reposição do Almoxarifado: os materiais sem saldo para o que vem pela frente,
 * na ordem em que vão fazer falta. Quatro faixas, do agora para o depois; o saldo livre
 * atende nessa ordem (o que a faixa de cima consome não cobre a de baixo).
 */
export const REPLENISHMENT_BANDS = ['now', 'stop', 'prev', 'demand'] as const;
export type ReplenishmentBand = (typeof REPLENISHMENT_BANDS)[number];

export const REPLENISHMENT_BAND_LABELS: Record<ReplenishmentBand, { title: string; short: string }> = {
  now: { title: 'Já falta', short: 'Já falta' },
  stop: { title: 'Falta para parada programada', short: 'Parada programada' },
  prev: { title: 'Falta para preventiva sem parada', short: 'Preventiva sem parada' },
  demand: { title: 'Zerado e muito pedido', short: 'Zerado e muito pedido' },
};

/** Procura do material: de quantos dias para trás. */
export const REPLENISHMENT_DEMAND_DAYS = 90;

/**
 * Cor do selo de Situação: danger só com carro parado; warning = falta com data ou pedido
 * esperando; late = preventiva vencida ou prazo vencido; info = compra a caminho; neutral = o resto.
 */
export type ReplenishmentTone = 'danger' | 'warning' | 'late' | 'neutral' | 'info';

/** Quem precisa do material, na ordem em que o saldo livre atende. */
export interface ReplenishmentNeed {
  /** request = pedido de OS; stop = parada com data; preventive = preventiva ainda sem parada. */
  kind: 'request' | 'stop' | 'preventive';
  vehicleCode: string | null;
  quantity: number;
  /** O saldo livre de hoje cobre esta linha inteira. */
  covered: boolean;
  /** Quanto falta para esta linha (0 quando coberta). */
  missing: number;
  /** Pedido de OS. */
  request?: {
    id: string;
    /** "OS-2026-000017/01", a OS, ou a falha do pedido feito na triagem. */
    reference: string;
    /** O pedido segura o serviço de uma OS que conta o carro como parado. */
    stopped: boolean;
    requestedAt: string;
    /** Prazo informado pelo Almoxarifado ("Informar prazo"); nulo = sem prazo. */
    expectedAt: string | null;
    overdue: boolean;
    /** Restante de uma entrega parcial: quanto foi pedido ao todo e quanto já saiu. */
    partial: { totalQty: number; deliveredQty: number } | null;
  };
  /** Parada programada: o dia (AAAA-MM-DD, São Paulo); nulo com o carro já na oficina. */
  stop?: { scheduleId: string; day: string | null; packageName: string; inShop: boolean };
  /** Preventiva na tolerância ou perto do prazo, sem parada. */
  preventive?: { packageName: string; band: PreventiveRangeBand; kmToLimit: number | null };
}

/** Compra registrada e ainda não recebida. */
export interface ReplenishmentPurchase {
  id: string;
  quantity: number;
  /** Previsão de chegada (AAAA-MM-DD, São Paulo). */
  expectedDay: string;
  /** A previsão já passou e a compra não chegou. */
  overdue: boolean;
  note: string | null;
  createdAt: string;
  createdByName: string | null;
}

export type ReplenishmentSituationKind =
  | 'stopped'
  | 'partial'
  | 'waiting'
  | 'deadline-overdue'
  | 'stop'
  | 'in-shop'
  | PreventiveRangeBand
  | 'zero'
  | 'at-point'
  | 'below-point'
  | 'purchase';

/**
 * O próximo passo da linha: arrived "Material chegou" e deadline "Informar prazo" (pedido de OS
 * esperando); purchase "Informar compra"; received "Compra chegou" (em qualquer faixa, com a compra
 * em aberto: a chegada entra pelo recebimento da compra); catalog "Abrir cadastro".
 */
export type ReplenishmentAction =
  | { kind: 'arrived'; requestId: string }
  | { kind: 'deadline'; requestId: string }
  | { kind: 'purchase' }
  | { kind: 'received'; purchaseId: string }
  | { kind: 'catalog' };

export interface ReplenishmentRow {
  materialId: string;
  code: string;
  description: string;
  unit: string;
  supplierName: string | null;
  band: ReplenishmentBand;
  stockQty: number;
  /** Saldo livre: o saldo menos os pedidos solicitados e separados e os kits separados e não entregues. */
  freeQty: number;
  reorderPoint: number | null;
  reorderQty: number | null;
  avgCost: number | null;
  /** Quanto falta para cobrir quem precisa (0 na faixa "Zerado e muito pedido"). */
  missingQty: number;
  /** Quanto repor: a falta arredondada para o lote; sem falta, o lote; nulo = a definir no cadastro. */
  replenishQty: number | null;
  /** Procura em 90 dias: peças aplicadas nas OS mais os pedidos feitos no sistema. */
  demand: {
    requests: number;
    quantity: number;
    applied: { count: number; quantity: number };
    requested: { count: number; quantity: number };
  };
  situation: { kind: ReplenishmentSituationKind; label: string; tone: ReplenishmentTone };
  /** A agenda do material, carro a carro. */
  needs: ReplenishmentNeed[];
  /** O dia (AAAA-MM-DD) da primeira parada que fica sem a peça. */
  firstMissingDay: string | null;
  purchase: ReplenishmentPurchase | null;
  action: ReplenishmentAction;
}

export interface Replenishment {
  /** Hoje em São Paulo (AAAA-MM-DD): a tela diz "amanhã" e "hoje" a partir dele. */
  today: string;
  /** false enquanto a tabela de compras não existe no banco: a tela não oferece o registro de compra. */
  purchasesAvailable: boolean;
  rows: ReplenishmentRow[];
  summary: {
    now: { count: number; stoppedCars: number };
    stop: { count: number; stops: number; lastDay: string | null; firstMissingDay: string | null };
    prev: { count: number; cars: number; overdue: number };
    demand: { count: number };
  };
}

/** Registro da compra: quantidade, previsão de chegada (dia) e observação opcional. */
export const createPurchaseSchema = z.object({
  quantity: z.coerce.number().positive('Quantidade deve ser maior que zero').max(999_999, 'Quantidade alta demais'),
  expectedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Informe a previsão de chegada'),
  note: z.string().trim().max(255).optional(),
});
export type CreatePurchaseInput = z.infer<typeof createPurchaseSchema>;

export interface PurchaseResult {
  id: string;
  materialId: string;
  quantity: number;
  expectedDay: string;
  status: 'OPEN' | 'RECEIVED' | 'CANCELLED';
  /** O saldo do material depois da chegada. */
  stockQty?: number;
  /** Na chegada: quantos pedidos que aguardavam esta peça foram liberados para separar (sem nova entrada de saldo). */
  releasedRequests?: number;
}
