import { RISK_HORIZON_DAYS, RISK_LIST_SIZE } from '@app/shared';
import { classifyFoundDefect, type FoundDefectFamilyKey } from '../../dashboard/found-defects';
import { lastFullFichaDay } from '../../dashboard/km-through';

/**
 * Carros em risco de quebra, sem banco.
 *
 * Pontos do carro num dia D (só o que aconteceu antes de D):
 *   3 × quebras nos 30 dias + quebras nos 90 dias + 2 × voltas nos 60 dias
 * (quebra = ficha A/S/T, a mesma régua do MKBF; volta = a mesma família de defeito de novo em até
 * 30 dias). Entram só os carros rodando: pelo menos 500 km nos 14 dias antes de D.
 *
 * A conta é simples de propósito: em 2026 ela acertou tanto quanto uma regressão com 12 variáveis
 * (idade, km desde a preventiva, fichas de garagem...) e cada ponto se explica ao cliente. O teste
 * (backtest) refaz a lista em cada segunda-feira do período, sem olhar o futuro, e confere quem
 * quebrou nos 14 dias seguintes.
 */

export interface RiskBreak {
  vehicleId: string;
  /** Dia da ficha (AAAA-MM-DD, São Paulo). */
  day: string;
  foundCode: string | null;
  foundText: string | null;
}

/** km rodado por carro e dia. */
export type KmByCarDay = ReadonlyMap<string, ReadonlyMap<string, number>>;

export interface RiskScore {
  vehicleId: string;
  score: number;
  b30: number;
  b90: number;
  returns: number;
}

const DAY_MS = 86_400_000;
export const MIN_KM_14D = 500;
const dayNum = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
const isoOf = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
export const addDays = (iso: string, n: number) => isoOf(dayNum(iso) + n);

/**
 * Até que dia vale a conta: o último dia COMPLETO com ficha de quebra, pelos dias das próprias
 * fichas (um por ficha, AAAA-MM-DD). É o "hoje" de Carros em risco e de Falhas reincidentes: o dia
 * do calendário e o último dia com km passam do que as fichas cobrem, e aí as janelas de 30, 60 e
 * 90 dias contam dias sem ficha como dias sem quebra, e a cadeia some só pelo passar dos dias.
 * O último dia pela metade fica de fora, pela mesma regra do MKBF (`lastFullFichaDay`). Fichas com
 * data depois de `today` não contam. Nulo sem ficha nenhuma.
 */
export function breakdownsThrough(days: readonly string[], today: string): string | null {
  const counts = new Map<string, number>();
  let last: string | null = null;
  for (const d of days) {
    if (d > today) continue;
    counts.set(d, (counts.get(d) ?? 0) + 1);
    if (!last || d > last) last = d;
  }
  return last ? lastFullFichaDay(counts, last) : null;
}

/** Quebras indexadas por carro, com o número do dia e a família, em ordem. */
export interface RiskIndex {
  byCar: Map<string, { d: number; family: FoundDefectFamilyKey | null }[]>;
}

export function indexBreaks(breaks: readonly RiskBreak[]): RiskIndex {
  const byCar = new Map<string, { d: number; family: FoundDefectFamilyKey | null }[]>();
  for (const b of breaks) {
    const k = classifyFoundDefect(b.foundCode, b.foundText);
    const list = byCar.get(b.vehicleId) ?? [];
    list.push({ d: dayNum(b.day), family: k.notDefect ? null : k.family });
    byCar.set(b.vehicleId, list);
  }
  for (const list of byCar.values()) list.sort((a, b) => a.d - b.d);
  return { byCar };
}

/** km do carro nos `days` dias antes de `day` (sem contar `day`). */
export function kmBefore(km: KmByCarDay, vehicleId: string, day: string, days: number): number {
  const m = km.get(vehicleId);
  if (!m) return 0;
  let total = 0;
  for (let i = 1; i <= days; i++) total += m.get(addDays(day, -i)) ?? 0;
  return total;
}

/** Pontos de um carro no dia `day` (só o passado). */
export function scoreAt(idx: RiskIndex, vehicleId: string, day: string): RiskScore {
  const d = dayNum(day);
  const list = idx.byCar.get(vehicleId) ?? [];
  let b30 = 0;
  let b90 = 0;
  let returns = 0;
  const lastOfFamily = new Map<FoundDefectFamilyKey, number>();
  for (const b of list) {
    if (b.d >= d) break;
    if (b.d >= d - 90) b90 += 1;
    if (b.d >= d - 30) b30 += 1;
    if (b.family) {
      const prev = lastOfFamily.get(b.family);
      // Mesmo sistema a menos de 2 dias é o mesmo episódio (socorro e recolhida), não volta.
      if (prev !== undefined && b.d - prev >= 2 && b.d - prev <= 30 && b.d >= d - 60) returns += 1;
      lastOfFamily.set(b.family, b.d);
    }
  }
  return { vehicleId, score: 3 * b30 + b90 + 2 * returns, b30, b90, returns };
}

/**
 * Lista do dia: os carros rodando, do maior risco para o menor. `kmDay` é o dia de onde se contam
 * os 14 dias de km para trás, quando o km parou antes de `day` (o km chega em carga própria): sem
 * ele, os dias ainda sem km contariam zero e o carro rodando sairia da lista.
 */
export function rankAt(idx: RiskIndex, km: KmByCarDay, vehicleIds: readonly string[], day: string, kmDay: string = day): RiskScore[] {
  return vehicleIds
    .filter((id) => kmBefore(km, id, kmDay < day ? kmDay : day, 14) >= MIN_KM_14D)
    .map((id) => scoreAt(idx, id, day))
    .sort((a, b) => b.score - a.score || b.b90 - a.b90 || a.vehicleId.localeCompare(b.vehicleId));
}

function brokeWithin(idx: RiskIndex, vehicleId: string, day: string, days: number): boolean {
  const d = dayNum(day);
  return (idx.byCar.get(vehicleId) ?? []).some((b) => b.d >= d && b.d < d + days);
}

export interface Backtest {
  weeks: number;
  hitPer20: number;
  basePer20: number;
  capturePct: number;
  from: string;
  to: string;
}

/**
 * O teste no histórico: em cada segunda-feira de `from` até 14 dias antes de `through`, a lista
 * dos 20 carros com mais pontos e quem deles quebrou nos 14 dias seguintes. Nulo sem semana.
 */
export function backtest(idx: RiskIndex, km: KmByCarDay, vehicleIds: readonly string[], from: string, through: string): Backtest | null {
  let w = dayNum(from);
  while (new Date(w * DAY_MS).getUTCDay() !== 1) w += 1;
  const lastStart = dayNum(through) - RISK_HORIZON_DAYS + 1;
  let weeks = 0;
  let hits = 0;
  let listed = 0;
  let positives = 0;
  let operating = 0;
  let capturedPos = 0;
  let firstWeek: string | null = null;
  let lastWeek: string | null = null;
  for (; w <= lastStart; w += 7) {
    const day = isoOf(w);
    const ranked = rankAt(idx, km, vehicleIds, day);
    if (ranked.length < RISK_LIST_SIZE) continue;
    weeks += 1;
    firstWeek ??= day;
    lastWeek = day;
    const top = new Set(ranked.slice(0, RISK_LIST_SIZE).map((r) => r.vehicleId));
    for (const r of ranked) {
      const broke = brokeWithin(idx, r.vehicleId, day, RISK_HORIZON_DAYS);
      operating += 1;
      if (broke) positives += 1;
      if (top.has(r.vehicleId)) {
        listed += 1;
        if (broke) {
          hits += 1;
          capturedPos += 1;
        }
      }
    }
  }
  if (!weeks || !listed || !operating) return null;
  return {
    weeks,
    hitPer20: Math.round((hits / listed) * RISK_LIST_SIZE * 10) / 10,
    basePer20: Math.round((positives / operating) * RISK_LIST_SIZE * 10) / 10,
    capturePct: positives ? Math.round((capturedPos / positives) * 1000) / 10 : 0,
    from: firstWeek as string,
    to: addDays(lastWeek as string, RISK_HORIZON_DAYS - 1),
  };
}

/** A razão em palavras: "9 quebras em 30 dias, 16 em 90, 2 falhas voltando". */
export function riskReason(s: Pick<RiskScore, 'b30' | 'b90' | 'returns'>): string {
  const parts = [`${s.b30} ${s.b30 === 1 ? 'quebra' : 'quebras'} em 30 dias`, `${s.b90} em 90`];
  if (s.returns) parts.push(`${s.returns} ${s.returns === 1 ? 'falha voltando' : 'falhas voltando'}`);
  return parts.join(', ');
}
