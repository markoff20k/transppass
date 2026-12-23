/**
 * Chuva forte no horário de pico × viagens perdidas. O estudo de 10/12/2026 (767 dias úteis de
 * 2024 a 2026) mostrou que, nos dias com 5 mm ou mais no pico, as perdidas sobem ~21% contra o
 * normal do mês, enquanto km, consumo e quebras não mudam. Esta conta separa esses dias para o
 * cartão dizer que parte das perdidas coincide com a chuva (causa externa provável, não
 * comprovada). A ia.Transppass só redige.
 */
export interface TripDay {
  /** 'AAAA-MM-DD' */
  date: string;
  planned: number;
  lost: number;
}

export interface RainyLostDay {
  date: string;
  /** Chuva no pico (6h–10h e 16h–20h), em mm. */
  peakMm: number;
  lost: number;
  /** Perdidas esperadas no dia pelo normal do mês (mediana dos dias úteis). */
  expected: number;
  ratio: number;
}

/** Janelas de pico, em hora local: 6h às 10h e 16h às 20h. */
export const PEAK_HOURS = (h: number) => (h >= 6 && h < 10) || (h >= 16 && h < 20);
/** Chuva forte no pico, como no estudo. */
export const HEAVY_PEAK_MM = 5;
/** O dia só entra se as perdidas passaram disto vezes o normal... */
const MIN_RATIO = 1.5;
/** ...e se o excesso é de pelo menos isto de viagens (tira o ruído de dia pequeno). */
const MIN_EXCESS = 20;

const weekday = (iso: string) => new Date(`${iso}T12:00:00Z`).getUTCDay();
const isWorkday = (iso: string) => weekday(iso) >= 1 && weekday(iso) <= 5;
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** Chuva forte no pico: a soma das duas janelas de pico do dia chegou a `HEAVY_PEAK_MM`. */
export const isHeavyPeakRain = (peakMm: number) => peakMm >= HEAVY_PEAK_MM;

/**
 * O normal das perdidas de cada mês ('AAAA-MM'): a mediana, nos dias úteis, da parte das viagens
 * programadas que se perdeu. Mês com menos de 5 dias úteis com viagem fica sem normal.
 */
export function lostRateNormalByMonth(days: TripDay[]): Map<string, number> {
  const normal = new Map<string, number>();
  const byMonth = new Map<string, number[]>();
  for (const d of days) {
    if (!isWorkday(d.date) || d.planned <= 0) continue;
    const m = d.date.slice(0, 7);
    byMonth.set(m, [...(byMonth.get(m) ?? []), d.lost / d.planned]);
  }
  for (const [m, xs] of byMonth) if (xs.length >= 5) normal.set(m, median(xs));
  return normal;
}

/**
 * Dias úteis do período com chuva forte no pico e perdidas bem acima do normal do mês.
 * `days` traz os meses inteiros que o período toca (o normal é a mediana dos dias úteis do mês).
 */
export function rainyLostDays(days: TripDay[], peakMm: Map<string, number>, from: string, to: string): RainyLostDay[] {
  const normal = lostRateNormalByMonth(days);
  const out: RainyLostDay[] = [];
  for (const d of days) {
    if (d.date < from || d.date > to || !isWorkday(d.date) || d.planned <= 0) continue;
    const mm = peakMm.get(d.date) ?? 0;
    const ref = normal.get(d.date.slice(0, 7));
    if (mm < HEAVY_PEAK_MM || !ref) continue;
    const expected = ref * d.planned;
    const ratio = d.lost / expected;
    if (ratio >= MIN_RATIO && d.lost - expected >= MIN_EXCESS) {
      out.push({ date: d.date, peakMm: mm, lost: d.lost, expected: Math.round(expected), ratio });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const fmtNum = (n: number, digits = 0) => n.toLocaleString('pt-BR', { maximumFractionDigits: digits, minimumFractionDigits: digits });
/** Chuva com uma casa quando há (8,1 mm; 9 mm): o mesmo número que a ia.Transppass lê na consulta da rua. */
const fmtMm = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
/** O fecho das notas: coincidência medida, sem isentar a manutenção (no mesmo dia as quebras também podem ter subido). */
const CLOSING = 'Causa externa provável, não comprovada.';

/** O texto do cartão (e o fato que a ia.Transppass lê). Vazio quando não houve dia assim. */
export function rainNotes(found: RainyLostDay[]): string[] {
  if (!found.length) return [];
  if (found.length === 1) {
    const d = found[0]!;
    return [
      `${fmtDay(d.date)}: chuva forte no horário de pico (${fmtMm(d.peakMm)} mm) e ${fmtNum(d.lost)} perdidas, ${fmtNum(d.ratio, 1)} vezes o normal do mês. ${CLOSING}`,
    ];
  }
  const excess = found.reduce((s, d) => s + d.lost - d.expected, 0);
  const shown = found.slice(0, 3).map((d) => `${fmtDay(d.date)} com ${fmtMm(d.peakMm)} mm`);
  const rest = found.length - shown.length;
  const list = rest > 0 ? `${shown.join(', ')} e mais ${rest}` : `${shown.slice(0, -1).join(', ')} e ${shown[shown.length - 1]}`;
  return [
    `Chuva forte no horário de pico em ${found.length} dias (${list}): cerca de ${fmtNum(excess)} perdidas acima do normal. ${CLOSING}`,
  ];
}
