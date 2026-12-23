/**
 * Trânsito pesado no pico × rendimento do diesel. O estudo de 11/12/2026 (766 dias úteis de 2024
 * a 2026, lentidão da CET) mostrou que, nos dias com a Zona Oeste bem mais travada que o normal
 * do mês, o diesel rende menos (mediana de −1,9% nos meses com esses dias, até −5%), enquanto
 * viagens perdidas e quebras quase não mudam. Esta conta separa esses dias para o cartão de
 * consumo dizer que parte da queda tem causa externa provável.
 */
export interface DieselDay {
  /** 'AAAA-MM-DD' */
  date: string;
  km: number;
  /** Litros. */
  amount: number;
}

/** Dia pesado: lentidão no pico ao menos isto vezes o normal do mês (mediana dos dias úteis). */
export const HEAVY_TRAFFIC_RATIO = 1.25;
/** A nota só sai com pelo menos tantos dias pesados (e tantos dias normais para comparar)... */
const MIN_DAYS = 3;
/** ...e quando o diesel rendeu ao menos isto a menos nesses dias, em %. */
const MIN_DROP_PCT = 2;

const weekday = (iso: string) => new Date(`${iso}T12:00:00Z`).getUTCDay();
export const isWorkday = (iso: string) => weekday(iso) >= 1 && weekday(iso) <= 5;
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const fmt1 = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** Trânsito pesado: a lentidão no pico do dia chegou a `HEAVY_TRAFFIC_RATIO` vezes o normal. */
export const isHeavyTraffic = (peakKm: number, normalKm: number) => peakKm >= HEAVY_TRAFFIC_RATIO * normalKm;

/**
 * O normal da lentidão no pico de cada mês ('AAAA-MM'): a mediana dos dias úteis do mês.
 * Mês com menos de 5 dias úteis medidos fica sem normal.
 */
export function slowNormalByMonth(slow: Map<string, number>): Map<string, number> {
  const byMonth = new Map<string, number[]>();
  for (const [d, km] of slow) {
    if (!isWorkday(d)) continue;
    const m = d.slice(0, 7);
    byMonth.set(m, [...(byMonth.get(m) ?? []), km]);
  }
  return new Map([...byMonth].filter(([, xs]) => xs.length >= 5).map(([m, xs]) => [m, median(xs)] as const));
}

/**
 * Nota do cartão de diesel da frota, ou nada. `slow` traz a lentidão no pico por dia (km) dos
 * meses inteiros que o período toca; `diesel` traz km e litros por dia do período.
 */
export function trafficDieselNotes(diesel: DieselDay[], slow: Map<string, number>, from: string, to: string): string[] {
  const normal = slowNormalByMonth(slow);
  const heavy = { km: 0, l: 0, days: 0 };
  const rest = { km: 0, l: 0, days: 0 };
  for (const d of diesel) {
    if (d.date < from || d.date > to || !isWorkday(d.date) || d.km <= 0 || d.amount <= 0) continue;
    const s = slow.get(d.date);
    const ref = normal.get(d.date.slice(0, 7));
    if (s === undefined || !ref) continue;
    const g = isHeavyTraffic(s, ref) ? heavy : rest;
    g.km += d.km;
    g.l += d.amount;
    g.days += 1;
  }
  if (heavy.days < MIN_DAYS || rest.days < MIN_DAYS) return [];
  const drop = (1 - heavy.km / heavy.l / (rest.km / rest.l)) * 100;
  if (drop < MIN_DROP_PCT) return [];
  return [
    `Trânsito pesado no horário de pico em ${heavy.days} dias úteis: nesses dias o diesel rendeu ${fmt1(drop)}% menos. Causa externa provável, não comprovada.`,
  ];
}
