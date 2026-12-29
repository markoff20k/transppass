import {
  PREVENTIVE_RANGE_BAND_LABELS,
  type PreventiveRangeBand,
  type Replenishment,
  type ReplenishmentAction,
  type ReplenishmentBand,
  type ReplenishmentNeed,
  type ReplenishmentPurchase,
  type ReplenishmentRow,
} from '@app/shared';

/**
 * Agenda de reposição: as contas, sem banco. O serviço carrega e esta função decide.
 *
 * Entra o material ativo cujo saldo livre não cobre quem precisa dele, ou que está zerado, ou no
 * ponto de pedido ou abaixo. Cada material fica na faixa mais alta em que falta peça:
 *   1. "Já falta": pedido de OS aguardando a peça, com o serviço travado.
 *   2. "Falta para parada programada": item do kit de uma parada com data, kit ainda não separado.
 *   3. "Falta para preventiva sem parada": item do kit do pacote de carro na tolerância ou perto do prazo.
 *   4. "Zerado e muito pedido": saldo zerado ou no ponto de pedido ou abaixo, sem carro esperando.
 * O saldo livre atende nessa ordem: o que a faixa de cima consome não cobre a de baixo.
 */

/** O material, com o saldo e o que já está reservado dele. */
export interface MaterialIn {
  id: string;
  code: string;
  description: string;
  unit: string;
  supplierName: string | null;
  stockQty: number;
  reorderPoint: number | null;
  reorderQty: number | null;
  avgCost: number | null;
  /** Pedidos separados, kits separados e não entregues, e pedidos "a retirar": saldo já prometido. */
  firmHeld: number;
  /** Pedidos solicitados que seguram o serviço (são eles que disputam o saldo na faixa "Já falta"). */
  blockingRequested: number;
}

/** Pedido de OS (ou da triagem) que segura o serviço e ainda não saiu separado. */
export interface RequestIn {
  id: string;
  materialId: string;
  quantity: number;
  vehicleCode: string | null;
  reference: string;
  /** O pedido segura o serviço de uma OS que conta o carro como parado. */
  stopped: boolean;
  requestedAt: Date;
  /** Prazo informado ("Informar prazo"), ainda em aberto. */
  expectedAt: Date | null;
  partial: { totalQty: number; deliveredQty: number } | null;
}

/** Parada programada com o kit ainda a separar. */
export interface StopIn {
  scheduleId: string;
  vehicleCode: string;
  /** Dia de São Paulo (AAAA-MM-DD); nulo com a preventiva já em execução na oficina. */
  day: string | null;
  inShop: boolean;
  packageName: string;
  items: { materialId: string; quantity: number }[];
}

/** Carro na tolerância ou perto do prazo, ainda sem parada. */
export interface PreventiveIn {
  vehicleCode: string;
  packageName: string;
  band: PreventiveRangeBand;
  kmToLimit: number | null;
  items: { materialId: string; quantity: number }[];
}

export interface DemandIn {
  applied: { count: number; quantity: number };
  requested: { count: number; quantity: number };
}

export interface PurchaseIn {
  id: string;
  materialId: string;
  quantity: number;
  /** Dia previsto de chegada (AAAA-MM-DD). */
  expectedDay: string;
  note: string | null;
  createdAt: Date;
  createdByName: string | null;
}

export interface ReplenishmentInput {
  /** Hoje em São Paulo (AAAA-MM-DD). */
  today: string;
  now: Date;
  materials: MaterialIn[];
  requests: RequestIn[];
  stops: StopIn[];
  preventives: PreventiveIn[];
  demand: Map<string, DemandIn>;
  /** Compras em aberto por material; null = a tabela de compras ainda não existe no banco. */
  purchases: Map<string, PurchaseIn> | null;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;
/** "29/12" de um dia AAAA-MM-DD. */
export const dayMonth = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

/** Vencida antes de próximo do limite, este antes de dentro do prazo, e por fim próximo ao prazo. */
const PREVENTIVE_RANK: Record<PreventiveRangeBand, number> = { overdue: 0, limit: 1, due: 2, opportunity: 3 };

const NO_DEMAND: DemandIn = { applied: { count: 0, quantity: 0 }, requested: { count: 0, quantity: 0 } };

/** Saldo livre: o saldo menos tudo o que já foi pedido e não saiu e o que os kits separados seguram. */
export function freeQty(m: Pick<MaterialIn, 'stockQty' | 'firmHeld' | 'blockingRequested'>): number {
  return round3(Math.max(0, m.stockQty - m.firmHeld - m.blockingRequested));
}

/**
 * Quanto repor. Com falta: a falta arredondada para cima no lote de reposição (sem lote, a própria
 * falta). Sem falta (zerado ou no ponto de pedido): o lote; sem lote cadastrado, fica a definir.
 */
export function replenishQty(missing: number, reorderQty: number | null): number | null {
  const lot = reorderQty && reorderQty > 0 ? reorderQty : null;
  if (missing <= 0) return lot;
  if (!lot) return round3(missing);
  return Math.ceil(round3(missing / lot)) * lot;
}

/** Os pedidos na ordem em que o saldo atende: carro parado primeiro, depois o mais antigo. */
function requestOrder(a: RequestIn, b: RequestIn): number {
  return Number(b.stopped) - Number(a.stopped) || a.requestedAt.getTime() - b.requestedAt.getTime() || a.id.localeCompare(b.id);
}

/** As paradas pela data; a preventiva já na oficina vem antes de todas. */
function stopOrder(a: StopIn, b: StopIn): number {
  return (a.day ?? '').localeCompare(b.day ?? '') || a.vehicleCode.localeCompare(b.vehicleCode);
}

function preventiveOrder(a: PreventiveIn, b: PreventiveIn): number {
  return (
    PREVENTIVE_RANK[a.band] - PREVENTIVE_RANK[b.band] ||
    (a.kmToLimit ?? Number.MAX_SAFE_INTEGER) - (b.kmToLimit ?? Number.MAX_SAFE_INTEGER) ||
    a.vehicleCode.localeCompare(b.vehicleCode)
  );
}

interface Draft {
  row: ReplenishmentRow;
  /** Chaves de ordem dentro da faixa. */
  stoppedCars: number;
  oldest: number;
  prevRank: number;
  prevKm: number;
}

export function buildReplenishment(input: ReplenishmentInput): Replenishment {
  const { today, now } = input;
  const requestsBy = groupBy(input.requests, (r) => r.materialId);
  const stopsBy = new Map<string, { stop: StopIn; quantity: number }[]>();
  for (const stop of [...input.stops].sort(stopOrder)) {
    for (const item of stop.items) push(stopsBy, item.materialId, { stop, quantity: item.quantity });
  }
  const prevBy = new Map<string, { prev: PreventiveIn; quantity: number }[]>();
  for (const prev of [...input.preventives].sort(preventiveOrder)) {
    for (const item of prev.items) push(prevBy, item.materialId, { prev, quantity: item.quantity });
  }

  const drafts: Draft[] = [];
  for (const m of input.materials) {
    const free = freeQty(m);
    // O saldo que a agenda distribui: os pedidos solicitados que seguram o serviço disputam o saldo
    // aqui, na ordem da faixa "Já falta" (por isso ainda não saem da conta).
    let pool = Math.max(0, m.stockQty - m.firmHeld);
    const take = (quantity: number) => {
      const got = Math.min(pool, quantity);
      pool = round3(pool - got);
      return round3(quantity - got);
    };

    const needs: ReplenishmentNeed[] = [];
    for (const r of [...(requestsBy.get(m.id) ?? [])].sort(requestOrder)) {
      const missing = take(r.quantity);
      needs.push({
        kind: 'request',
        vehicleCode: r.vehicleCode,
        quantity: r.quantity,
        covered: missing <= 0,
        missing,
        request: {
          id: r.id,
          reference: r.reference,
          stopped: r.stopped,
          requestedAt: r.requestedAt.toISOString(),
          expectedAt: r.expectedAt?.toISOString() ?? null,
          overdue: Boolean(r.expectedAt && r.expectedAt < now),
          partial: r.partial,
        },
      });
    }
    for (const { stop, quantity } of stopsBy.get(m.id) ?? []) {
      const missing = take(quantity);
      needs.push({
        kind: 'stop',
        vehicleCode: stop.vehicleCode,
        quantity,
        covered: missing <= 0,
        missing,
        stop: { scheduleId: stop.scheduleId, day: stop.day, packageName: stop.packageName, inShop: stop.inShop },
      });
    }
    for (const { prev, quantity } of prevBy.get(m.id) ?? []) {
      const missing = take(quantity);
      needs.push({
        kind: 'preventive',
        vehicleCode: prev.vehicleCode,
        quantity,
        covered: missing <= 0,
        missing,
        preventive: { packageName: prev.packageName, band: prev.band, kmToLimit: prev.kmToLimit },
      });
    }

    const short = needs.filter((n) => !n.covered);
    const firstRequest = short.find((n) => n.kind === 'request');
    const firstStop = short.find((n) => n.kind === 'stop');
    const firstPrev = short.find((n) => n.kind === 'preventive');
    const zero = m.stockQty <= 0;
    const atPoint = m.reorderPoint !== null && m.stockQty <= m.reorderPoint;
    const demandIn = input.demand.get(m.id) ?? NO_DEMAND;
    const demand = {
      requests: demandIn.applied.count + demandIn.requested.count,
      quantity: round3(demandIn.applied.quantity + demandIn.requested.quantity),
      applied: demandIn.applied,
      requested: demandIn.requested,
    };

    let band: ReplenishmentBand;
    if (firstRequest) band = 'now';
    else if (firstStop) band = 'stop';
    else if (firstPrev) band = 'prev';
    // Zerado sem ponto de pedido só entra se alguém pediu nos últimos 90 dias: o cadastro tem
    // muito item parado há anos com saldo zero, e esse não é reposição.
    else if (atPoint || (zero && demand.requests > 0)) band = 'demand';
    else continue;

    const missingQty = round3(short.reduce((t, n) => t + n.missing, 0));
    const purchaseIn = input.purchases?.get(m.id) ?? null;
    const purchase: ReplenishmentPurchase | null = purchaseIn
      ? {
          id: purchaseIn.id,
          quantity: purchaseIn.quantity,
          expectedDay: purchaseIn.expectedDay,
          overdue: purchaseIn.expectedDay < today,
          note: purchaseIn.note,
          createdAt: purchaseIn.createdAt.toISOString(),
          createdByName: purchaseIn.createdByName,
        }
      : null;

    const row: ReplenishmentRow = {
      materialId: m.id,
      code: m.code,
      description: m.description,
      unit: m.unit,
      supplierName: m.supplierName,
      band,
      stockQty: m.stockQty,
      freeQty: free,
      reorderPoint: m.reorderPoint,
      reorderQty: m.reorderQty,
      avgCost: m.avgCost,
      missingQty,
      replenishQty: replenishQty(missingQty, m.reorderQty),
      demand,
      situation: situationOf(band, { firstRequest, firstStop, firstPrev, zero, stockQty: m.stockQty, reorderPoint: m.reorderPoint, today }),
      needs,
      firstMissingDay: firstStop?.stop?.day ?? null,
      purchase,
      action: actionOf(band, firstRequest, purchase, m.reorderPoint),
    };
    // A OS esperando manda na linha: a compra a caminho só troca o selo das outras faixas.
    if (purchase && band !== 'now') row.situation = { kind: 'purchase', label: 'Compra a caminho', tone: 'info' };

    const shortRequests = short.filter((n) => n.kind === 'request');
    drafts.push({
      row,
      stoppedCars: new Set(shortRequests.filter((n) => n.request?.stopped).map((n) => n.vehicleCode ?? n.request!.id)).size,
      oldest: Math.min(...shortRequests.map((n) => new Date(n.request!.requestedAt).getTime()), Number.MAX_SAFE_INTEGER),
      prevRank: firstPrev?.preventive ? PREVENTIVE_RANK[firstPrev.preventive.band] : 9,
      prevKm: firstPrev?.preventive?.kmToLimit ?? Number.MAX_SAFE_INTEGER,
    });
  }

  const BAND_ORDER: Record<ReplenishmentBand, number> = { now: 0, stop: 1, prev: 2, demand: 3 };
  drafts.sort((a, b) => {
    const band = BAND_ORDER[a.row.band] - BAND_ORDER[b.row.band];
    if (band) return band;
    // Com compra registrada a linha desce para o fim da faixa (menos na "Já falta": a OS segue esperando).
    if (a.row.band !== 'now') {
      const bought = Number(Boolean(a.row.purchase)) - Number(Boolean(b.row.purchase));
      if (bought) return bought;
    }
    let key = 0;
    if (a.row.band === 'now') key = b.stoppedCars - a.stoppedCars || a.oldest - b.oldest;
    else if (a.row.band === 'stop') key = (a.row.firstMissingDay ?? '').localeCompare(b.row.firstMissingDay ?? '');
    else if (a.row.band === 'prev') key = a.prevRank - b.prevRank || a.prevKm - b.prevKm;
    return (
      key ||
      // No empate, vem antes o mais pedido em 90 dias; depois a falta maior.
      b.row.demand.requests - a.row.demand.requests ||
      b.row.demand.quantity - a.row.demand.quantity ||
      b.row.missingQty - a.row.missingQty ||
      a.row.description.localeCompare(b.row.description, 'pt-BR')
    );
  });

  const rows = drafts.map((d) => d.row);
  const of = (band: ReplenishmentBand) => rows.filter((r) => r.band === band);
  const stopRows = of('stop');
  const stopNeeds = stopRows.flatMap((r) => r.needs.filter((n) => n.kind === 'stop'));
  const stopDays = stopNeeds.map((n) => n.stop!.day).filter((d): d is string => Boolean(d)).sort();
  const firstDays = stopRows.map((r) => r.firstMissingDay).filter((d): d is string => Boolean(d)).sort();
  const prevNeeds = of('prev').flatMap((r) => r.needs.filter((n) => n.kind === 'preventive'));
  return {
    today,
    purchasesAvailable: input.purchases !== null,
    rows,
    summary: {
      now: {
        count: of('now').length,
        stoppedCars: new Set(
          of('now').flatMap((r) => r.needs.filter((n) => n.kind === 'request' && !n.covered && n.request?.stopped).map((n) => n.vehicleCode ?? n.request!.id)),
        ).size,
      },
      stop: {
        count: stopRows.length,
        stops: new Set(stopNeeds.map((n) => n.stop!.scheduleId)).size,
        lastDay: stopDays[stopDays.length - 1] ?? null,
        firstMissingDay: firstDays[0] ?? null,
      },
      prev: {
        count: of('prev').length,
        cars: new Set(prevNeeds.map((n) => n.vehicleCode)).size,
        overdue: new Set(prevNeeds.filter((n) => n.preventive!.band === 'overdue').map((n) => n.vehicleCode)).size,
      },
      demand: { count: of('demand').length },
    },
  };
}

function situationOf(
  band: ReplenishmentBand,
  x: {
    firstRequest?: ReplenishmentNeed;
    firstStop?: ReplenishmentNeed;
    firstPrev?: ReplenishmentNeed;
    zero: boolean;
    stockQty: number;
    reorderPoint: number | null;
    today: string;
  },
): ReplenishmentRow['situation'] {
  if (band === 'now') {
    const r = x.firstRequest!.request!;
    // Vermelho só com carro parado; o pedido da triagem ou da OS que não segura o carro fica em âmbar.
    if (r.stopped) return { kind: 'stopped', label: 'Carro parado', tone: 'danger' };
    if (r.overdue) return { kind: 'deadline-overdue', label: 'Prazo vencido', tone: 'late' };
    if (r.partial) return { kind: 'partial', label: 'Entrega parcial', tone: 'warning' };
    return { kind: 'waiting', label: 'Aguardando peça', tone: 'warning' };
  }
  if (band === 'stop') {
    const s = x.firstStop!.stop!;
    if (s.inShop || !s.day) return { kind: 'in-shop', label: 'Falta na oficina', tone: 'warning' };
    if (s.day === x.today) return { kind: 'stop', label: 'Falta hoje', tone: 'warning' };
    if (s.day < x.today) return { kind: 'stop', label: `Falta desde ${dayMonth(s.day)}`, tone: 'warning' };
    return { kind: 'stop', label: `Falta em ${dayMonth(s.day)}`, tone: 'warning' };
  }
  if (band === 'prev') {
    const b = x.firstPrev!.preventive!.band;
    return { kind: b, label: PREVENTIVE_RANGE_BAND_LABELS[b], tone: b === 'overdue' ? 'late' : 'neutral' };
  }
  if (x.zero) return { kind: 'zero', label: 'Saldo zerado', tone: 'neutral' };
  if (x.reorderPoint !== null && x.stockQty === x.reorderPoint) return { kind: 'at-point', label: 'Ponto de pedido', tone: 'neutral' };
  return { kind: 'below-point', label: 'Abaixo do ponto', tone: 'neutral' };
}

function actionOf(
  band: ReplenishmentBand,
  firstRequest: ReplenishmentNeed | undefined,
  purchase: ReplenishmentPurchase | null,
  reorderPoint: number | null,
): ReplenishmentAction {
  // Com compra a caminho, a chegada entra pelo recebimento da compra, também na faixa "Já falta":
  // é ele que soma o saldo (uma vez) e libera os pedidos que aguardam a peça.
  if (purchase) return { kind: 'received', purchaseId: purchase.id };
  if (band === 'now' && firstRequest?.request) {
    // Com prazo informado, o próximo passo é a chegada; sem prazo, informar o prazo.
    return firstRequest.request.expectedAt ? { kind: 'arrived', requestId: firstRequest.request.id } : { kind: 'deadline', requestId: firstRequest.request.id };
  }
  // Sem carro esperando e sem ponto de pedido: antes de comprar, o cadastro precisa dizer quanto repor.
  if (band === 'demand' && reorderPoint === null) return { kind: 'catalog' };
  return { kind: 'purchase' };
}

function groupBy<T>(list: T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of list) push(out, key(item), item);
  return out;
}

function push<T>(map: Map<string, T[]>, key: string, item: T): void {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}
