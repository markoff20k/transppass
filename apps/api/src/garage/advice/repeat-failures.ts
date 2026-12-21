import { REPEAT_RECENT_DAYS, REPEAT_WINDOW_DAYS } from '@app/shared';
import { classifyFoundDefect, FOUND_DEFECT_FAMILIES, type FoundDefectFamilyKey } from '../../dashboard/found-defects';

/**
 * Serviço que não resolveu, sem banco: a mesma falha (família do defeito constatado, a mesma
 * classificação das Maiores falhas e da reincidência dos Carros críticos) voltando no mesmo carro
 * em até 30 dias.
 *
 * - Fichas de quebra (A/S/T) do mesmo sistema a menos de 48 h uma da outra são o mesmo episódio
 *   (o socorro e a recolhida da mesma falha).
 * - Cadeia = episódios seguidos do mesmo sistema, cada um até 30 dias depois do anterior.
 * - A cadeia aparece enquanto a última vez tem até 30 dias (o serviço da última vez ainda está à
 *   prova). Cadeia encerrada = 60 dias sem nova volta: a última ficha dela é a que resolveu.
 */

export interface RepeatRecord {
  id: string;
  vehicleId: string;
  openedAt: Date;
  kind: string;
  kindLabel: string | null;
  foundCode: string | null;
  foundText: string | null;
  actions: string | null;
}

export interface Episode {
  at: number;
  day: string;
  records: RepeatRecord[];
  /** Item do defeito, por extenso ("Motor: sensor de rotação"). */
  found: string;
  rescue: boolean;
}

export interface Chain {
  vehicleId: string;
  family: FoundDefectFamilyKey;
  label: string;
  episodes: Episode[];
}

const DAY_MS = 86_400_000;
const SAME_EPISODE_MS = 48 * 3_600_000;
/** Sem nova volta por tantos dias depois da última vez: a cadeia acabou (o último serviço resolveu). */
export const CLOSED_AFTER_DAYS = 60;

/** Dia civil de São Paulo (UTC−3). */
export const brtDay = (d: Date) => new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);

/** Episódios por carro e por sistema, em ordem. Fichas sem defeito constatado ficam de fora. */
export function episodesByCarFamily(records: readonly RepeatRecord[]): Map<string, Map<FoundDefectFamilyKey, Episode[]>> {
  const out = new Map<string, Map<FoundDefectFamilyKey, Episode[]>>();
  const sorted = [...records].sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime());
  for (const r of sorted) {
    const k = classifyFoundDefect(r.foundCode, r.foundText);
    if (k.notDefect) continue;
    const byFamily = out.get(r.vehicleId) ?? new Map<FoundDefectFamilyKey, Episode[]>();
    out.set(r.vehicleId, byFamily);
    const list = byFamily.get(k.family) ?? [];
    byFamily.set(k.family, list);
    const at = r.openedAt.getTime();
    const last = list[list.length - 1];
    if (last && at - last.records[last.records.length - 1]!.openedAt.getTime() < SAME_EPISODE_MS) {
      last.records.push(r);
      last.rescue ||= r.kind === 'S';
    } else {
      list.push({ at, day: brtDay(r.openedAt), records: [r], found: k.label, rescue: r.kind === 'S' });
    }
  }
  return out;
}

/** Todas as cadeias (2 ou mais vezes) de uma lista de episódios do mesmo carro e sistema. */
export function chainsOf(vehicleId: string, family: FoundDefectFamilyKey, episodes: readonly Episode[]): Chain[] {
  const out: Chain[] = [];
  let cur: Episode[] = [];
  const flush = () => {
    if (cur.length >= 2) out.push({ vehicleId, family, label: FOUND_DEFECT_FAMILIES[family], episodes: cur });
  };
  for (const e of episodes) {
    const prev = cur[cur.length - 1];
    if (prev && e.at - prev.at <= REPEAT_WINDOW_DAYS * DAY_MS) cur.push(e);
    else {
      flush();
      cur = [e];
    }
  }
  flush();
  return out;
}

/**
 * Cadeias abertas: a última vez foi até 30 dias antes de `today`. Ordem: mais vezes primeiro, depois
 * a volta mais recente.
 */
export function openChains(records: readonly RepeatRecord[], today: string): Chain[] {
  const limit = Date.parse(`${today}T03:00:00Z`) - REPEAT_RECENT_DAYS * DAY_MS;
  const out: Chain[] = [];
  for (const [vehicleId, byFamily] of episodesByCarFamily(records)) {
    for (const [family, episodes] of byFamily) {
      // A cadeia vale só se termina na última vez do sistema (nada depois dela) e se essa vez é recente.
      const last = chainsOf(vehicleId, family, episodes).at(-1);
      const end = last?.episodes[last.episodes.length - 1];
      if (last && end === episodes[episodes.length - 1] && end!.at >= limit) out.push(last);
    }
  }
  return out.sort((a, b) => b.episodes.length - a.episodes.length || b.episodes.at(-1)!.at - a.episodes.at(-1)!.at);
}

/** Resumo de um período: episódios de quebra com defeito, voltas (episódio até 30 dias depois do anterior do mesmo sistema) e socorros entre as voltas. */
export function repeatSummary(records: readonly RepeatRecord[], from: string, to: string): { breakdowns: number; returns: number; rescueReturns: number } {
  const fromMs = Date.parse(`${from}T03:00:00Z`);
  const toMs = Date.parse(`${to}T03:00:00Z`) + DAY_MS;
  let breakdowns = 0;
  let returns = 0;
  let rescueReturns = 0;
  for (const byFamily of episodesByCarFamily(records).values()) {
    for (const episodes of byFamily.values()) {
      episodes.forEach((e, i) => {
        if (e.at < fromMs || e.at >= toMs) return;
        breakdowns += 1;
        const prev = episodes[i - 1];
        if (prev && e.at - prev.at <= REPEAT_WINDOW_DAYS * DAY_MS) {
          returns += 1;
          if (e.rescue) rescueReturns += 1;
        }
      });
    }
  }
  return { breakdowns, returns, rescueReturns };
}

/**
 * Cadeias encerradas de um conjunto de carros (os do mesmo modelo): a última vez foi há mais de 60
 * dias de `today` e não houve nova volta. A ficha da última vez é a que resolveu.
 */
export function closedChains(records: readonly RepeatRecord[], today: string): Chain[] {
  const limit = Date.parse(`${today}T03:00:00Z`) - CLOSED_AFTER_DAYS * DAY_MS;
  const out: Chain[] = [];
  for (const [vehicleId, byFamily] of episodesByCarFamily(records)) {
    for (const [family, episodes] of byFamily) {
      for (const c of chainsOf(vehicleId, family, episodes)) {
        const last = c.episodes[c.episodes.length - 1]!;
        if (last.at > limit) continue;
        const next = episodes[episodes.indexOf(last) + 1];
        if (next && next.at - last.at <= CLOSED_AFTER_DAYS * DAY_MS) continue;
        out.push(c);
      }
    }
  }
  return out;
}

/** Nome da peça para comparar ("FILTRO DE AR  MANN" → "filtro de ar mann"). */
export const partKey = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/** Casos mínimos para dizer o que resolve: a peça precisa ter encerrado pelo menos 3 cadeias. */
export const FIX_MIN_CASES = 3;
export const FIX_MIN_CHAINS = 3;
/** E aparecer em pelo menos 15% dos consertos que resolveram: abaixo disso é palpite, não padrão. */
export const FIX_MIN_RATE = 0.15;
/** Material de consumo (óleo, fita, abraçadeira, parafuso...): entra em quase toda ficha e não explica o conserto. */
const CONSUMABLE = /^(oleo|fluido|graxa|fita|abrac|parafuso|porca|arruela|rebite|cola|silicone|veda|estopa|pano|limpa|desengripante|lixa|tinta|spray|agua|aditivo|arla|lubrificante|presilha|grampo|terminal eletrico|abracadeira)/;

/**
 * O que resolveu: a peça aplicada na ficha que encerrou as cadeias do mesmo sistema em carros do
 * mesmo modelo, e que aparece bem menos nas tentativas que não resolveram (as vezes anteriores das
 * mesmas cadeias). Material de consumo fica de fora. Nulo sem casos suficientes.
 */
export function bestFix(closed: readonly Chain[], family: FoundDefectFamilyKey, partsByRecord: ReadonlyMap<string, readonly string[]>): { part: string; cases: number; of: number } | null {
  const mine = closed.filter((c) => c.family === family);
  if (mine.length < FIX_MIN_CHAINS) return null;
  const partsOf = (e: Episode) => {
    const out = new Map<string, string>();
    for (const r of e.records) for (const p of partsByRecord.get(r.id) ?? []) {
      const k = partKey(p);
      if (k && !CONSUMABLE.test(k)) out.set(k, p.trim());
    }
    return out;
  };
  const closing = new Map<string, { label: string; n: number }>();
  const tried = new Map<string, number>();
  let attempts = 0;
  for (const c of mine) {
    for (const [k, label] of partsOf(c.episodes[c.episodes.length - 1]!)) {
      const cur = closing.get(k) ?? { label, n: 0 };
      cur.n += 1;
      closing.set(k, cur);
    }
    for (const e of c.episodes.slice(0, -1)) {
      attempts += 1;
      for (const k of partsOf(e).keys()) tried.set(k, (tried.get(k) ?? 0) + 1);
    }
  }
  const best = [...closing.entries()]
    .map(([k, v]) => ({ ...v, closeRate: v.n / mine.length, failRate: attempts ? (tried.get(k) ?? 0) / attempts : 0 }))
    // A peça resolve quando aparece no conserto que funcionou pelo menos o dobro das vezes em que apareceu nos que não funcionaram.
    .filter((x) => x.n >= FIX_MIN_CASES && x.closeRate >= FIX_MIN_RATE && x.closeRate >= 2 * x.failRate)
    .sort((a, b) => b.closeRate - b.failRate - (a.closeRate - a.failRate) || b.n - a.n || a.label.localeCompare(b.label, 'pt-BR'))[0];
  return best ? { part: best.label, cases: best.n, of: mine.length } : null;
}
