import { http, HttpResponse } from 'msw';
import {
  PREVENTIVE_RANGE_BAND_LABELS,
  createPurchaseSchema,
  type PreventiveRangeBand,
  type Replenishment,
  type ReplenishmentBand,
  type ReplenishmentNeed,
  type ReplenishmentPurchase,
  type ReplenishmentRow,
} from '@app/shared';

/**
 * Agenda de reposição do Almoxarifado, em dados de exemplo: 16 materiais nas quatro faixas.
 * As datas são contadas a partir de hoje. A conta é a mesma do servidor (o saldo livre atende
 * na ordem das faixas), refeita aqui só para o exemplo responder ao registro da compra.
 */

const pad = (n: number) => String(n).padStart(2, '0');
/** O dia de hoje + n, em AAAA-MM-DD (calendário de São Paulo). */
const day = (n: number) => {
  const [y, m, d] = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }).split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d + n));
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
};
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const at = (n: number) => new Date(`${day(n)}T15:00:00.000Z`).toISOString();
const dm = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;

const REV_A = 'Revisão A — 10.000 km';
const REV_B = 'Revisão B — 20.000 km';
const REV_C = 'Revisão C — 40.000 km';

/** Paradas com data, o kit ainda a separar. */
const P1 = { scheduleId: 'sch-rp-1', vehicleCode: '017', day: 1, packageName: REV_A };
const P2 = { scheduleId: 'sch-rp-2', vehicleCode: '409', day: 2, packageName: REV_B };
const P3 = { scheduleId: 'sch-rp-3', vehicleCode: '112', day: 2, packageName: REV_A };
const P4 = { scheduleId: 'sch-rp-4', vehicleCode: '233', day: 7, packageName: REV_A };
/** Carros na tolerância ou perto do prazo, ainda sem parada. */
const S1 = { vehicleCode: '026', packageName: REV_A, band: 'overdue' as PreventiveRangeBand, kmToLimit: -620 };
const S2 = { vehicleCode: '051', packageName: REV_C, band: 'limit' as PreventiveRangeBand, kmToLimit: 180 };
const S3 = { vehicleCode: '122', packageName: REV_C, band: 'due' as PreventiveRangeBand, kmToLimit: 1_240 };
const S4 = { vehicleCode: '230', packageName: REV_C, band: 'opportunity' as PreventiveRangeBand, kmToLimit: 2_900 };
const S5 = { vehicleCode: '041', packageName: 'Inspeção — 5.000 km', band: 'opportunity' as PreventiveRangeBand, kmToLimit: 3_400 };

type Stop = typeof P1;
type Prev = typeof S1;
interface Wait {
  id: string;
  vehicleCode: string;
  reference: string;
  stopped: boolean;
  requestedAt: string;
  expectedAt: string | null;
  partial: { totalQty: number; deliveredQty: number } | null;
}

interface Seed {
  id: string;
  code: string;
  description: string;
  unit: string;
  supplierName: string | null;
  stockQty: number;
  reorderPoint: number | null;
  reorderQty: number | null;
  avgCost: number | null;
  /** Pedidos em 90 dias: peças aplicadas nas OS e pedidos do sistema. */
  applied: [count: number, quantity: number];
  requested: [count: number, quantity: number];
  waits?: [Wait, quantity: number][];
  stops?: [Stop, quantity: number][];
  prevs?: [Prev, quantity: number][];
}

const uuid = (n: number) => `5e000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const seeds: Seed[] = [
  {
    id: uuid(1), code: '009001', description: 'COMPRESSOR DO AR-CONDICIONADO', unit: 'un', supplierName: 'Climabus', stockQty: 0, reorderPoint: 1, reorderQty: 2, avgCost: 4_860,
    applied: [2, 2], requested: [1, 1],
    waits: [[{ id: uuid(101), vehicleCode: '044', reference: 'OS-2026-000017/01', stopped: true, requestedAt: ago(30 * 60), expectedAt: at(2), partial: null }, 1]],
  },
  {
    id: uuid(2), code: '005870', description: 'MANGUEIRA SUPERIOR DO RADIADOR', unit: 'un', supplierName: 'Radiadores Paulista', stockQty: 0, reorderPoint: 4, reorderQty: 10, avgCost: 118,
    applied: [8, 10], requested: [1, 1],
    waits: [[{ id: uuid(102), vehicleCode: '027', reference: 'OS-2026-000019/01', stopped: true, requestedAt: ago(140), expectedAt: null, partial: null }, 1]],
  },
  {
    id: uuid(3), code: '004411', description: 'LONA DE FREIO TRASEIRA', unit: 'jg', supplierName: 'Freios Fras', stockQty: 0, reorderPoint: 12, reorderQty: 24, avgCost: 236,
    applied: [29, 112], requested: [2, 6],
    waits: [[{ id: uuid(103), vehicleCode: '759', reference: 'OS-2026-000014/02', stopped: false, requestedAt: ago(95), expectedAt: null, partial: { totalQty: 5, deliveredQty: 4 } }, 1]],
    stops: [[P2, 4]],
  },
  {
    id: uuid(4), code: '002260', description: 'FILTRO SEPARADOR DE ÁGUA', unit: 'un', supplierName: 'Filtros Brasil', stockQty: 0, reorderPoint: 8, reorderQty: 20, avgCost: 64,
    applied: [36, 36], requested: [2, 2],
    stops: [[P1, 1], [P2, 1], [P3, 1], [P4, 1]], prevs: [[S1, 1]],
  },
  {
    id: uuid(5), code: '100626', description: 'FILTRO DE ÓLEO DO MOTOR', unit: 'un', supplierName: 'Filtros Brasil', stockQty: 2, reorderPoint: 10, reorderQty: 30, avgCost: 42,
    applied: [40, 42], requested: [2, 2],
    stops: [[P1, 1], [P2, 1], [P3, 1], [P4, 1]], prevs: [[S1, 1]],
  },
  {
    id: uuid(6), code: '001468', description: 'ÓLEO DO MOTOR 15W40', unit: 'L', supplierName: 'Lubrax (Petrobras)', stockQty: 60, reorderPoint: 200, reorderQty: 400, avgCost: 21.9,
    applied: [38, 1_064], requested: [2, 56],
    stops: [[P1, 28], [P2, 28], [P3, 28], [P4, 28]],
  },
  {
    id: uuid(7), code: '006342', description: 'CORREIA DO ALTERNADOR', unit: 'un', supplierName: 'Correias Sul', stockQty: 0, reorderPoint: 3, reorderQty: 6, avgCost: 92.4,
    applied: [8, 8], requested: [0, 0],
    stops: [[P2, 1]],
  },
  {
    id: uuid(8), code: '003877', description: 'FILTRO DE AR DO MOTOR', unit: 'un', supplierName: 'Filtros Brasil', stockQty: 1, reorderPoint: 6, reorderQty: 12, avgCost: 138,
    applied: [16, 16], requested: [1, 1],
    stops: [[P2, 1], [P4, 1]],
  },
  {
    id: uuid(9), code: '003410', description: 'PALHETA DO LIMPADOR', unit: 'un', supplierName: 'Autopeças Centro', stockQty: 0, reorderPoint: 10, reorderQty: 20, avgCost: 28.5,
    applied: [20, 40], requested: [2, 4],
    prevs: [[S1, 2], [S5, 2]],
  },
  {
    id: uuid(10), code: '007150', description: 'FILTRO SECADOR DE AR', unit: 'un', supplierName: 'Freios Fras', stockQty: 0, reorderPoint: 4, reorderQty: 8, avgCost: 186,
    applied: [12, 12], requested: [0, 0],
    prevs: [[S2, 1], [S3, 1], [S4, 1]],
  },
  {
    id: uuid(11), code: '010233', description: 'GRAXA PARA CUBO DE RODA', unit: 'kg', supplierName: 'Lubrax (Petrobras)', stockQty: 3, reorderPoint: 10, reorderQty: 20, avgCost: 34,
    applied: [10, 30], requested: [1, 4],
    prevs: [[S2, 4], [S3, 4]],
  },
  {
    id: uuid(12), code: '002915', description: 'FILTRO DE COMBUSTÍVEL', unit: 'un', supplierName: 'Filtros Brasil', stockQty: 1, reorderPoint: 8, reorderQty: 20, avgCost: 57,
    applied: [27, 27], requested: [2, 2],
    prevs: [[S3, 1], [S4, 1]],
  },
  {
    id: uuid(13), code: '007315', description: 'LÂMPADA DO FAROL H7', unit: 'un', supplierName: 'Autopeças Centro', stockQty: 0, reorderPoint: 20, reorderQty: 50, avgCost: 18.9,
    applied: [33, 66], requested: [3, 5],
  },
  {
    id: uuid(14), code: '006120', description: 'SENSOR DE TEMPERATURA DO MOTOR', unit: 'un', supplierName: 'Eletrodiesel', stockQty: 0, reorderPoint: 2, reorderQty: 4, avgCost: 212,
    applied: [10, 10], requested: [1, 1],
  },
  {
    id: uuid(15), code: '008940', description: 'VÁLVULA DE DESCARGA RÁPIDA DO FREIO', unit: 'un', supplierName: 'Freios Fras', stockQty: 1, reorderPoint: 3, reorderQty: 6, avgCost: 340,
    applied: [7, 7], requested: [0, 0],
  },
  {
    id: uuid(16), code: '011502', description: 'ESPELHO RETROVISOR EXTERNO DIREITO', unit: 'un', supplierName: null, stockQty: 0, reorderPoint: null, reorderQty: null, avgCost: null,
    applied: [5, 5], requested: [0, 0],
  },
];

/** Compras em aberto, por material. O compressor (faixa "Já falta") já tem uma a caminho: o próximo passo dele é "Compra chegou". */
const purchases = new Map<string, ReplenishmentPurchase>([
  [uuid(1), { id: uuid(900), quantity: 2, expectedDay: day(2), overdue: false, note: 'Pedido 4502 na Climabus', createdAt: ago(26 * 60), createdByName: 'Paula Reis' }],
]);
let purchaseSeq = 0;

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const PREV_RANK: Record<PreventiveRangeBand, number> = { overdue: 0, limit: 1, due: 2, opportunity: 3 };
const BAND_ORDER: Record<ReplenishmentBand, number> = { now: 0, stop: 1, prev: 2, demand: 3 };

function rowOf(s: Seed, today: string): ReplenishmentRow {
  let pool = s.stockQty;
  const take = (quantity: number) => {
    const got = Math.min(pool, quantity);
    pool = round3(pool - got);
    return round3(quantity - got);
  };
  const needs: ReplenishmentNeed[] = [];
  for (const [w, quantity] of [...(s.waits ?? [])].sort((a, b) => Number(b[0].stopped) - Number(a[0].stopped) || a[0].requestedAt.localeCompare(b[0].requestedAt))) {
    const missing = take(quantity);
    needs.push({
      kind: 'request', vehicleCode: w.vehicleCode, quantity, covered: missing <= 0, missing,
      request: { id: w.id, reference: w.reference, stopped: w.stopped, requestedAt: w.requestedAt, expectedAt: w.expectedAt, overdue: Boolean(w.expectedAt && w.expectedAt < new Date().toISOString()), partial: w.partial },
    });
  }
  for (const [p, quantity] of [...(s.stops ?? [])].sort((a, b) => a[0].day - b[0].day || a[0].vehicleCode.localeCompare(b[0].vehicleCode))) {
    const missing = take(quantity);
    needs.push({ kind: 'stop', vehicleCode: p.vehicleCode, quantity, covered: missing <= 0, missing, stop: { scheduleId: p.scheduleId, day: day(p.day), packageName: p.packageName, inShop: false } });
  }
  for (const [p, quantity] of [...(s.prevs ?? [])].sort((a, b) => PREV_RANK[a[0].band] - PREV_RANK[b[0].band] || a[0].kmToLimit - b[0].kmToLimit)) {
    const missing = take(quantity);
    needs.push({ kind: 'preventive', vehicleCode: p.vehicleCode, quantity, covered: missing <= 0, missing, preventive: { packageName: p.packageName, band: p.band, kmToLimit: p.kmToLimit } });
  }
  const short = needs.filter((n) => !n.covered);
  const firstRequest = short.find((n) => n.kind === 'request');
  const firstStop = short.find((n) => n.kind === 'stop');
  const firstPrev = short.find((n) => n.kind === 'preventive');
  const band: ReplenishmentBand = firstRequest ? 'now' : firstStop ? 'stop' : firstPrev ? 'prev' : 'demand';
  const missingQty = round3(short.reduce((t, n) => t + n.missing, 0));
  const lot = s.reorderQty && s.reorderQty > 0 ? s.reorderQty : null;
  const purchase = purchases.get(s.id) ?? null;
  if (purchase) purchase.overdue = purchase.expectedDay < today;

  let situation: ReplenishmentRow['situation'];
  if (band === 'now') {
    const r = firstRequest!.request!;
    situation = r.stopped
      ? { kind: 'stopped', label: 'Carro parado', tone: 'danger' }
      : r.overdue
        ? { kind: 'deadline-overdue', label: 'Prazo vencido', tone: 'late' }
        : r.partial
          ? { kind: 'partial', label: 'Entrega parcial', tone: 'warning' }
          : { kind: 'waiting', label: 'Aguardando peça', tone: 'warning' };
  } else if (band === 'stop') {
    const d = firstStop!.stop!.day!;
    situation = { kind: 'stop', label: d === today ? 'Falta hoje' : `Falta em ${dm(d)}`, tone: 'warning' };
  } else if (band === 'prev') {
    const b = firstPrev!.preventive!.band;
    situation = { kind: b, label: PREVENTIVE_RANGE_BAND_LABELS[b], tone: b === 'overdue' ? 'late' : 'neutral' };
  } else if (s.stockQty <= 0) situation = { kind: 'zero', label: 'Saldo zerado', tone: 'neutral' };
  else situation = s.stockQty === s.reorderPoint ? { kind: 'at-point', label: 'Ponto de pedido', tone: 'neutral' } : { kind: 'below-point', label: 'Abaixo do ponto', tone: 'neutral' };
  if (purchase && band !== 'now') situation = { kind: 'purchase', label: 'Compra a caminho', tone: 'info' };

  // Com compra a caminho o próximo passo é o recebimento dela, também na faixa "Já falta".
  const action: ReplenishmentRow['action'] = purchase
    ? { kind: 'received', purchaseId: purchase.id }
    : band === 'now'
      ? firstRequest!.request!.expectedAt
        ? { kind: 'arrived', requestId: firstRequest!.request!.id }
        : { kind: 'deadline', requestId: firstRequest!.request!.id }
      : band === 'demand' && s.reorderPoint === null
        ? { kind: 'catalog' }
        : { kind: 'purchase' };

  return {
    materialId: s.id,
    code: s.code,
    description: s.description,
    unit: s.unit,
    supplierName: s.supplierName,
    band,
    stockQty: s.stockQty,
    freeQty: s.stockQty,
    reorderPoint: s.reorderPoint,
    reorderQty: s.reorderQty,
    avgCost: s.avgCost,
    missingQty,
    replenishQty: missingQty <= 0 ? lot : lot ? Math.ceil(round3(missingQty / lot)) * lot : missingQty,
    demand: {
      requests: s.applied[0] + s.requested[0],
      quantity: s.applied[1] + s.requested[1],
      applied: { count: s.applied[0], quantity: s.applied[1] },
      requested: { count: s.requested[0], quantity: s.requested[1] },
    },
    situation,
    needs,
    firstMissingDay: firstStop?.stop?.day ?? null,
    purchase,
    action,
  };
}

/** `tableMissing` simula o banco ainda sem a tabela de compras (a tela troca "Informar compra" por "Abrir cadastro"). */
export function replenishmentAgenda(tableMissing = false): Replenishment {
  const today = day(0);
  const rows = seeds
    .map((s) => rowOf(s, today))
    // Só fica na agenda quem falta, está zerado ou no ponto de pedido ou abaixo.
    .filter((r) => r.band !== 'demand' || r.stockQty <= 0 || (r.reorderPoint !== null && r.stockQty <= r.reorderPoint))
    .map((r): ReplenishmentRow => (tableMissing ? { ...r, purchase: null, situation: r.situation.kind === 'purchase' ? rowWithoutPurchase(r, today).situation : r.situation, action: r.action.kind === 'received' ? rowWithoutPurchase(r, today).action : r.action } : r));
  const key = (r: ReplenishmentRow) => {
    const short = r.needs.filter((n) => !n.covered);
    const reqs = short.filter((n) => n.kind === 'request');
    const prev = short.find((n) => n.kind === 'preventive')?.preventive;
    return {
      stopped: reqs.filter((n) => n.request!.stopped).length,
      oldest: reqs.map((n) => n.request!.requestedAt).sort()[0] ?? '',
      rank: prev ? PREV_RANK[prev.band] : 9,
      km: prev?.kmToLimit ?? 0,
    };
  };
  rows.sort((a, b) => {
    const band = BAND_ORDER[a.band] - BAND_ORDER[b.band];
    if (band) return band;
    if (a.band !== 'now') {
      const bought = Number(Boolean(a.purchase)) - Number(Boolean(b.purchase));
      if (bought) return bought;
    }
    const ka = key(a);
    const kb = key(b);
    const own =
      a.band === 'now' ? kb.stopped - ka.stopped || ka.oldest.localeCompare(kb.oldest) : a.band === 'stop' ? (a.firstMissingDay ?? '').localeCompare(b.firstMissingDay ?? '') : a.band === 'prev' ? ka.rank - kb.rank || ka.km - kb.km : 0;
    return own || b.demand.requests - a.demand.requests || b.demand.quantity - a.demand.quantity || b.missingQty - a.missingQty || a.description.localeCompare(b.description, 'pt-BR');
  });

  const of = (band: ReplenishmentBand) => rows.filter((r) => r.band === band);
  const stopNeeds = of('stop').flatMap((r) => r.needs.filter((n) => n.kind === 'stop'));
  const stopDays = stopNeeds.map((n) => n.stop!.day!).sort();
  const firstDays = of('stop').map((r) => r.firstMissingDay).filter((d): d is string => Boolean(d)).sort();
  const prevNeeds = of('prev').flatMap((r) => r.needs.filter((n) => n.kind === 'preventive'));
  return {
    today,
    purchasesAvailable: !tableMissing,
    rows,
    summary: {
      now: { count: of('now').length, stoppedCars: new Set(of('now').flatMap((r) => r.needs.filter((n) => n.kind === 'request' && !n.covered && n.request!.stopped).map((n) => n.vehicleCode))).size },
      stop: { count: of('stop').length, stops: new Set(stopNeeds.map((n) => n.stop!.scheduleId)).size, lastDay: stopDays[stopDays.length - 1] ?? null, firstMissingDay: firstDays[0] ?? null },
      prev: { count: of('prev').length, cars: new Set(prevNeeds.map((n) => n.vehicleCode)).size, overdue: new Set(prevNeeds.filter((n) => n.preventive!.band === 'overdue').map((n) => n.vehicleCode)).size },
      demand: { count: of('demand').length },
    },
  };
}

/** A linha como seria sem a compra em aberto (o banco sem a tabela de compras não as conhece). */
function rowWithoutPurchase(r: ReplenishmentRow, today: string): ReplenishmentRow {
  const seed = seeds.find((s) => s.id === r.materialId)!;
  const kept = purchases.get(seed.id);
  purchases.delete(seed.id);
  const row = rowOf(seed, today);
  if (kept) purchases.set(seed.id, kept);
  return row;
}

const error = (message: string, status = 400) =>
  HttpResponse.json({ statusCode: status, code: status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message, timestamp: new Date().toISOString(), path: '/api/materials' }, { status });

export const replenishmentHandlers = [
  http.get('*/api/materials/replenishment', () => HttpResponse.json(replenishmentAgenda())),

  http.post('*/api/materials/purchases/:id/receive', ({ params }) => {
    const entry = [...purchases.entries()].find(([, p]) => p.id === params.id);
    // Compra que não é da agenda: pode ser a de um pedido da fila do balcão (r1.mock responde por ela).
    if (!entry) return undefined;
    const [materialId, purchase] = entry;
    const seed = seeds.find((s) => s.id === materialId)!;
    seed.stockQty = round3(seed.stockQty + purchase.quantity);
    purchases.delete(materialId);
    // Os pedidos de OS que aguardavam a peça e o novo saldo cobre: liberados sem nova entrada de saldo.
    let free = seed.stockQty;
    let released = 0;
    for (const [w, quantity] of [...(seed.waits ?? [])].sort((a, b) => a[0].requestedAt.localeCompare(b[0].requestedAt))) {
      if (!w.expectedAt || free < quantity) continue;
      free = round3(free - quantity);
      released += 1;
    }
    return HttpResponse.json({ id: purchase.id, materialId, quantity: purchase.quantity, expectedDay: purchase.expectedDay, status: 'RECEIVED', stockQty: seed.stockQty, releasedRequests: released }, { status: 201 });
  }),

  http.post('*/api/materials/purchases/:id/cancel', ({ params }) => {
    const entry = [...purchases.entries()].find(([, p]) => p.id === params.id);
    if (!entry) return error('Compra não encontrada', 404);
    const [materialId, purchase] = entry;
    purchases.delete(materialId);
    return HttpResponse.json({ id: purchase.id, materialId, quantity: purchase.quantity, expectedDay: purchase.expectedDay, status: 'CANCELLED' }, { status: 201 });
  }),

  http.post('*/api/materials/:id/purchases', async ({ params, request }) => {
    const seed = seeds.find((s) => s.id === params.id);
    if (!seed) return error('Material não encontrado', 404);
    const parsed = createPurchaseSchema.safeParse(await request.json());
    if (!parsed.success) return error(parsed.error.issues[0]?.message ?? 'Dados inválidos', 422);
    if (parsed.data.expectedAt < day(0)) return error('A previsão de chegada não pode ser anterior a hoje');
    if (purchases.has(seed.id)) return error('Este material já tem uma compra a caminho: registre a chegada ou cancele antes de informar outra');
    const purchase: ReplenishmentPurchase = {
      id: uuid(900 + ++purchaseSeq),
      quantity: parsed.data.quantity,
      expectedDay: parsed.data.expectedAt,
      overdue: false,
      note: parsed.data.note || null,
      createdAt: new Date().toISOString(),
      createdByName: 'Almoxarifado',
    };
    purchases.set(seed.id, purchase);
    return HttpResponse.json({ id: purchase.id, materialId: seed.id, quantity: purchase.quantity, expectedDay: purchase.expectedDay, status: 'OPEN' }, { status: 201 });
  }),
];
