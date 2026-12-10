/**
 * Mudança na forma de lançar: o número de registros muda de patamar de um mês para o outro e
 * fica lá, enquanto o km rodado continua estável. Não é a frota que melhorou ou piorou, é o
 * jeito de registrar que mudou (ex.: até jun/2024 a Transppass lançava ~290 fichas A/S/T por
 * mês; a partir de jul/2024, ~920, com o mesmo km). Quem detecta é esta conta; a ia.Transppass
 * só redige o que vem pronto.
 */
export interface MonthlyPoint {
  /** 'AAAA-MM' */
  month: string;
  count: number;
  km: number;
}

export interface RecordingBreak {
  /** Primeiro mês do patamar novo, 'AAAA-MM'. */
  month: string;
  /** Mediana mensal de registros antes e depois. */
  before: number;
  after: number;
  kmBefore: number;
  kmAfter: number;
  /** Meses usados em cada lado (para quem quiser citar). */
  monthsBefore: number;
  monthsAfter: number;
}

const WINDOW = 6;
const MIN_SIDE = 3;
/** Registros que multiplicam (ou dividem) por pelo menos isto... */
const COUNT_RATIO = 1.8;
/** ...com o km rodado variando no máximo isto. */
const KM_TOLERANCE = 0.15;

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/**
 * Procura as viradas de patamar numa série mensal em ordem. O último mês só entra se estiver
 * fechado (quem chama tira o mês corrente, que ainda está pela metade).
 */
export function detectRecordingBreaks(series: MonthlyPoint[]): RecordingBreak[] {
  const pts = series.filter((p) => p.km > 0).sort((a, b) => a.month.localeCompare(b.month));
  const candidates: (RecordingBreak & { strength: number; index: number })[] = [];
  for (let i = MIN_SIDE; i <= pts.length - MIN_SIDE; i += 1) {
    const left = pts.slice(Math.max(0, i - WINDOW), i);
    const right = pts.slice(i, i + WINDOW);
    const before = median(left.map((p) => p.count));
    const after = median(right.map((p) => p.count));
    const kmBefore = median(left.map((p) => p.km));
    const kmAfter = median(right.map((p) => p.km));
    if (before <= 0 || after <= 0 || kmBefore <= 0) continue;
    const ratio = after / before;
    const kmShift = Math.abs(kmAfter / kmBefore - 1);
    if (kmShift > KM_TOLERANCE) continue;
    if (ratio < COUNT_RATIO && ratio > 1 / COUNT_RATIO) continue;
    // A virada tem de ser de verdade no mês: o mês anterior ainda no patamar velho e este já no novo.
    const prev = pts[i - 1]!.count;
    const cur = pts[i]!.count;
    const nearOld = (x: number) => Math.abs(x - before) < Math.abs(x - after);
    if (!nearOld(prev) || nearOld(cur)) continue;
    candidates.push({
      month: pts[i]!.month,
      before: Math.round(before),
      after: Math.round(after),
      kmBefore: Math.round(kmBefore),
      kmAfter: Math.round(kmAfter),
      monthsBefore: left.length,
      monthsAfter: right.length,
      strength: Math.abs(Math.log(ratio)),
      index: i,
    });
  }
  // Candidatos vizinhos são a mesma virada: fica o mais forte de cada grupo.
  const out: RecordingBreak[] = [];
  for (const c of candidates.sort((a, b) => b.strength - a.strength)) {
    if (out.some((o) => Math.abs(pts.findIndex((p) => p.month === o.month) - c.index) < WINDOW))
      continue;
    const { strength: _s, index: _i, ...rest } = c;
    out.push(rest);
  }
  return out.sort((a, b) => a.month.localeCompare(b.month));
}

const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
export const monthLabel = (ym: string): string =>
  `${MONTHS[Number(ym.slice(5, 7)) - 1]}/${ym.slice(0, 4)}`;
const fmt = (n: number) => n.toLocaleString('pt-BR');

/**
 * O aviso do cartão quando o período (ou a comparação com o período anterior) toca o trecho de
 * antes da virada. `what` diz o que é contado ("quebras (fichas A/S/T)").
 */
export function breakNotes(
  breaks: RecordingBreak[],
  what: string,
  period: { from: string; to: string },
  previousFrom: string,
): string[] {
  const notes: string[] = [];
  for (const b of breaks) {
    const start = `${b.month}-01`;
    const prevMonth = (() => {
      const y = Number(b.month.slice(0, 4));
      const m = Number(b.month.slice(5, 7));
      return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    })();
    const fact = `as ${what} passaram de ~${fmt(b.before)} para ~${fmt(b.after)} por mês em ${monthLabel(b.month)}, com o km estável (~${fmt(b.kmBefore)} km/mês): mudou a forma de lançar, não a frota`;
    if (period.to < start)
      notes.push(
        `Período anterior a ${monthLabel(b.month)}: ${fact}. Não compare com os meses depois de ${monthLabel(prevMonth)}.`,
      );
    else if (period.from < start)
      notes.push(
        `O período atravessa ${monthLabel(b.month)}: ${fact}. O número mistura os dois jeitos de lançar.`,
      );
    else if (previousFrom < start)
      notes.push(
        `A comparação com o período anterior atravessa ${monthLabel(b.month)}: ${fact}. A variação não reflete a frota.`,
      );
  }
  return notes;
}
