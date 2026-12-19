import type { MaintenanceCost, MaintenanceCostBucket, MaintenanceCostClass, MaintenanceCostPoint, MaintenanceCostSideKey, WidgetScope } from '@app/shared';
import { previousRangeOf } from './previous-range';

/**
 * Custo de manutenção (peças) por período, preventiva × On-Condition × corretiva, sem banco.
 *
 * On-Condition = peça das classes de `ON_CONDITION_CLASSES` (pneu, recapagem) fora de ficha de
 * quebra (A, S, T): troca pelo estado, sem falha (decisão do cliente em 19/12/2026).
 * Preventiva = as outras peças de ficha preventiva (`isPreventive`: ficha com item de KM LIM > 0);
 * corretiva = as outras peças de qualquer outra ficha ("preventiva × todo o resto"). Peça
 * sem ficha fica fora (o serviço não passa essas linhas). Não há mão de obra nos dados: é o custo
 * das peças.
 */

const DAY_MS = 86_400_000;
/** Até quantos dias o gráfico vai por dia; até `WEEK_MAX_DAYS`, por semana; acima, por mês. */
export const COST_DAY_MAX_DAYS = 14;
export const COST_WEEK_MAX_DAYS = 62;
/** Quantos grupos de peça entram em "Onde a corretiva mais gasta". */
export const COST_TOP_CLASSES = 5;

const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

const dayNum = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
const dayOf = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
/** Dias do intervalo, contando os dois extremos. */
export const spanDays = (from: string, to: string) => dayNum(to) - dayNum(from) + 1;

/** Custo de um dia (dia civil de São Paulo) num dos lados. */
export interface CostDayRow {
  day: string;
  side: MaintenanceCostSideKey;
  cost: number;
}

/** Custo da corretiva por grupo de peça (a classe do material, como vem no cadastro). */
export interface CostClassRow {
  className: string | null;
  cost: number;
}

/**
 * O período da conta: sempre o pedido; só encurta quando a remessa da frota inteira (o último dia
 * com peça aplicada em qualquer carro da frota, nunca o do carro ou do grupo) ainda não chegou até
 * o fim dele. Remessa que nem chegou ao começo: o período pedido fica, sem dado.
 */
export function costPeriod(requested: { from: string; to: string }, dataThrough: string | null): { used: { from: string; to: string }; fellBack: boolean } {
  if (dataThrough && dataThrough >= requested.from && dataThrough < requested.to) {
    return { used: { from: requested.from, to: dataThrough }, fellBack: true };
  }
  return { used: { ...requested }, fellBack: false };
}

/** Por dia até 2 semanas, por semana até ~2 meses, por mês acima disso. */
export function costBucket(from: string, to: string): MaintenanceCostBucket {
  const n = spanDays(from, to);
  if (n <= COST_DAY_MAX_DAYS) return 'day';
  if (n <= COST_WEEK_MAX_DAYS) return 'week';
  return 'month';
}

/** Os pontos do eixo, cobrindo o período inteiro (o ponto sem peça fica com zero). */
export function costBuckets(from: string, to: string, bucket: MaintenanceCostBucket): { key: string; from: string; to: string }[] {
  const out: { key: string; from: string; to: string }[] = [];
  const end = dayNum(to);
  let n = dayNum(from);
  while (n <= end) {
    const day = dayOf(n);
    let last: number;
    if (bucket === 'day') last = n;
    else if (bucket === 'week') {
      // Semana de segunda a domingo; a primeira e a última são recortadas no período.
      const weekday = (new Date(n * DAY_MS).getUTCDay() + 6) % 7;
      last = n + (6 - weekday);
    } else {
      const [y, m] = day.split('-').map(Number) as [number, number];
      last = Math.round(Date.UTC(y, m, 0) / DAY_MS);
    }
    last = Math.min(last, end);
    out.push({ key: bucket === 'month' ? day.slice(0, 7) : day, from: day, to: dayOf(last) });
    n = last + 1;
  }
  return out;
}

/** O nome do grupo de peça como a tela mostra: "MOTOR RECON." → "Motor (recond.)". */
const ACCENTED: Record<string, string> = {
  ACESSORIOS: 'acessórios',
  CAMBIO: 'câmbio',
  DIRECAO: 'direção',
  ELETRICA: 'elétrica',
  MANUTENCAO: 'manutenção',
  MECANICA: 'mecânica',
  OLEO: 'óleo',
  PNEUMATICOS: 'pneumáticos',
  SERVICO: 'serviço',
  SERVICOS: 'serviços',
  SUSPENSAO: 'suspensão',
  TAPECARIA: 'tapeçaria',
  'RECON.': '(recond.)',
  RECON: '(recond.)',
};
const ACRONYMS = new Set(['ARLA']);

export function costClassLabel(className: string | null | undefined): string {
  const raw = (className ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
  if (!raw) return 'Sem grupo';
  const words = raw.split(' ').map((w) =>
    w
      .split('/')
      .map((part) => (ACRONYMS.has(part) ? part : (ACCENTED[part] ?? part.toLowerCase())))
      .join('/'),
  );
  const text = words.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Rótulo curto do ponto do eixo: "16/12" no dia e na semana, "dez/26" no mês. */
export function costPointLabel(key: string): string {
  if (key.length === 7) return `${MONTHS[Number(key.slice(5, 7)) - 1]}/${key.slice(2, 4)}`;
  return `${key.slice(8, 10)}/${key.slice(5, 7)}`;
}

export interface MaintenanceCostInput {
  requested: { from: string; to: string };
  /** O último dia com peça aplicada na frota inteira. */
  dataThrough: string | null;
  /** Custo por dia e lado no período usado (`costPeriod`). */
  current: CostDayRow[];
  /** Custo por dia e lado no período anterior (`previousRange`). */
  previous: CostDayRow[];
  /** Custo da corretiva por grupo de peça no período usado. */
  correctiveClasses: CostClassRow[];
  /** Km rodados entre o início do período usado e `kmThrough`, no mesmo recorte. */
  km: number;
  /** Último dia com km da frota inteira; o custo por km para nele (custo e km do mesmo intervalo). */
  kmThrough?: string | null;
  vehicle?: MaintenanceCost['vehicle'];
  fleetScope?: WidgetScope;
}

const round2 = (v: number) => Math.round(v * 100) / 100;
const sumSide = (rows: CostDayRow[], side: MaintenanceCostSideKey) => rows.reduce((s, r) => (r.side === side ? s + r.cost : s), 0);

export function computeMaintenanceCost(input: MaintenanceCostInput): MaintenanceCost {
  const { used, fellBack } = costPeriod(input.requested, input.dataThrough);
  const previousRange = previousRangeOf(input.requested, used);
  // Só os dias do período usado (quem chama já filtra; aqui garante a conta).
  const inUsed = input.current.filter((r) => r.day >= used.from && r.day <= used.to);
  const preventive = round2(sumSide(inUsed, 'preventive'));
  const onCondition = round2(sumSide(inUsed, 'onCondition'));
  const corrective = round2(sumSide(inUsed, 'corrective'));
  const total = round2(preventive + onCondition + corrective);
  const inPrev = input.previous.filter((r) => r.day >= previousRange.from && r.day <= previousRange.to);
  const prevPreventive = round2(sumSide(inPrev, 'preventive'));
  const prevOnCondition = round2(sumSide(inPrev, 'onCondition'));
  const prevCorrective = round2(sumSide(inPrev, 'corrective'));
  const prevTotal = round2(prevPreventive + prevOnCondition + prevCorrective);
  const share = total > 0 ? preventive / total : null;
  const prevShare = prevTotal > 0 ? prevPreventive / prevTotal : null;
  const km = Math.max(0, input.km);
  // O custo por km usa só os dias com km: a peça do dia em que o km ainda não chegou fica de fora dele.
  const kmTo = input.kmThrough === undefined ? used.to : input.kmThrough !== null && input.kmThrough < used.to ? input.kmThrough : input.kmThrough === null ? null : used.to;
  const withKm = kmTo !== null && kmTo >= used.from ? inUsed.filter((r) => r.day <= kmTo) : [];
  const perKmThrough = km > 0 && kmTo !== null && kmTo >= used.from ? kmTo : null;
  const perKm = (side: MaintenanceCostSideKey) => (perKmThrough ? round2(sumSide(withKm, side)) / km : null);

  const bucket = costBucket(used.from, used.to);
  const axis = costBuckets(used.from, used.to, bucket);
  const series: MaintenanceCostPoint[] = axis.map((b) => ({ ...b, preventive: 0, onCondition: 0, corrective: 0 }));
  for (const r of inUsed) {
    // Os pontos estão em ordem: o primeiro cujo fim alcança o dia.
    const p = series.find((s) => r.day >= s.from && r.day <= s.to);
    if (!p) continue;
    p[r.side] += r.cost;
  }
  for (const p of series) {
    p.preventive = round2(p.preventive);
    p.onCondition = round2(p.onCondition);
    p.corrective = round2(p.corrective);
  }

  // Grupos com o mesmo nome (maiúsculas, espaços) somam juntos; custo zero ou negativo fica fora da lista.
  const byClass = new Map<string, { label: string; cost: number }>();
  for (const c of input.correctiveClasses) {
    const key = (c.className ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
    const cur = byClass.get(key) ?? { label: costClassLabel(c.className), cost: 0 };
    cur.cost += c.cost;
    byClass.set(key, cur);
  }
  const topCorrective: MaintenanceCostClass[] = [...byClass.entries()]
    .filter(([, c]) => c.cost > 0)
    .map(([key, c]) => ({ key: key || '-', label: c.label, cost: round2(c.cost), share: corrective > 0 ? c.cost / corrective : 0 }))
    .sort((a, b) => b.cost - a.cost || a.label.localeCompare(b.label, 'pt-BR'))
    .slice(0, COST_TOP_CLASSES);

  return {
    preventive: { cost: preventive, perKm: perKm('preventive') },
    onCondition: { cost: onCondition, perKm: perKm('onCondition') },
    corrective: { cost: corrective, perKm: perKm('corrective') },
    total,
    preventiveShare: share,
    km,
    perKmThrough,
    previous: { preventive: prevPreventive, onCondition: prevOnCondition, corrective: prevCorrective, total: prevTotal, preventiveShare: prevShare },
    shareDelta: share !== null && prevShare !== null ? (share - prevShare) * 100 : null,
    bucket,
    series,
    topCorrective,
    previousRange,
    requested: input.requested,
    used,
    fellBack,
    dataThrough: input.dataThrough,
    ...(input.vehicle !== undefined ? { vehicle: input.vehicle } : {}),
    ...(input.fleetScope ? { fleetScope: input.fleetScope } : {}),
  };
}
