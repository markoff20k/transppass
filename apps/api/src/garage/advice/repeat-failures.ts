import { REPEAT_RECENT_DAYS, REPEAT_WINDOW_DAYS } from '@app/shared';
import { classifyFoundDefect, FOUND_DEFECT_FAMILIES, type FoundDefectFamilyKey } from '../../dashboard/found-defects';

/**
 * Falha reincidente, sem banco: a mesma falha (família do defeito constatado, a mesma
 * classificação das Maiores falhas e da reincidência dos Carros críticos) voltando no mesmo carro
 * em até 30 dias.
 *
 * - Fichas de quebra (A/S/T) do mesmo sistema a menos de 48 h uma da outra são o mesmo episódio
 *   (o socorro e a recolhida da mesma falha).
 * - Cadeia = episódios seguidos do mesmo sistema, cada um até 30 dias depois do anterior.
 * - A cadeia aparece enquanto a última vez tem até 30 dias (o serviço da última vez ainda está à
 *   prova). Cadeia encerrada = 60 dias sem nova volta: a última ficha dela é a que resolveu.
 * - Ao abrir um caso: onde a causa costuma estar (o item constatado na ficha que encerrou a mesma
 *   falha em outros carros, pela escada carros iguais → família de chassi → tecnologia → frota),
 *   a taxa de volta de cada serviço já feito e, de complemento, a peça do conserto que encerrou.
 *   Medido no histórico de 2026: o item certo está entre os 3 mostrados em 2 de cada 3 casos; a
 *   peça sozinha acertava 1 em 4, por isso ela não é mais a resposta principal.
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

/** Material de consumo (óleo, fita, abraçadeira, parafuso...): entra em quase toda ficha e não explica o conserto. */
const CONSUMABLE = /^(oleo|fluido|graxa|fita|abrac|parafuso|paraf|porca|arruela|rebite|cola|silicone|veda|estopa|pano|limpa|desengripante|lixa|tinta|spray|agua|aditivo|arla|lubrificante|presilha|grampo|terminal eletrico|abracadeira|serv )/;
/** Palavras que só dizem a versão da peça (modelo, marca, lado, recondicionada): ficam fora do nome-base. */
const PART_VARIANT = /^(rec|recon|recond|recondicionado|novo|nova|mbb|mb|o500|o-500|of|vw|scania|byd|volvo|euro|led|orig|original|ld|le|dd|de|td|te|diant|tras|dianteiro|traseiro|dir|esq|l\.d|l\.e|c\/|p\/)$/;

/**
 * Nome-base da peça: as duas primeiras palavras, sem medida, modelo, marca nem "recondicionado"
 * ("ALTERNADOR 80A 1721/O500 REC" → "alternador"). As variações da mesma peça contam juntas.
 * Vazio para material de consumo.
 */
export function partBaseKey(description: string): string {
  const full = partKey(description);
  if (!full || CONSUMABLE.test(full)) return '';
  const out: string[] = [];
  for (const t of full.replace(/[()[\],.]/g, ' ').split(/[\s/]+/).filter(Boolean)) {
    if (/\d/.test(t) || PART_VARIANT.test(t)) {
      if (out.length) break;
      continue;
    }
    out.push(t.length > 4 ? t.replace(/s$/, '') : t);
    if (out.length === 2) break;
  }
  const base = out.join(' ');
  return CONSUMABLE.test(base) ? '' : base;
}

/** O verbo do serviço, como as fichas escrevem ("TR", "TROCOU", "REGULOU"...). */
const SERVICE_VERBS: [RegExp, string][] = [
  [/^(TR|TROCA|TROCOU|TROCADO|TROCADA|TROCAR|SUBST\w*)$/, 'Troca'],
  [/^(REPAR\w*|REP|CONSERT\w*|ARRUM\w*|CORRIG\w*|REFEZ|REVIS\w*|SOLD\w*|ISOL\w*|VED\w*)$/, 'Reparo'],
  [/^(REGUL\w*|AJUST\w*|ALINH\w*|ESTIC\w*|CONFIGUR\w*)$/, 'Regulagem'],
  [/^(FIX\w*|APERT\w*|REAP\w*|ENCAIX\w*|CONECT\w*|RELIG\w*|LIGOU|PARAFUS\w*|RECOLOC\w*)$/, 'Fixação'],
  [/^(LIMP\w*|LAV\w*|SANGR\w*|DESTRAV\w*|LUBRIF\w*|ELIM\w*|TIROU|RETIR\w*|REMOV\w*)$/, 'Limpeza'],
  [/^(COMPLET\w*|COLOC\w*|COL|CARREG\w*)$/, 'Completou'],
  [/^(RESET\w*|APAG\w*|REPROGRAMOU)$/, 'Reset'],
];
/** Ficha sem serviço: nada constatado, reprogramado, em observação. */
const NO_SERVICE = /(NADA CONSTA|NAO CONSTA|NAO APRESENTO|ND CONSTA|SEM DEFEITO|SERVICO REPROGRAMADO|^REPROGRAMADO|NAO FOI CONSTATADO|NADA CONSTATADO|EM OBSERVACAO|NORMAL$)/;
/** Palavras que não distinguem o serviço: preposições, o lado e a posição da peça. */
const SERVICE_FILLER = new Set(
  'DE DA DO DAS DOS E NA NO NAS NOS EM A O COM PARA P/ FOI FEITO EFETUOU REALIZOU FEZ EXECUTADO UM UMA KIT REPARO LD LE DD TD TE T/D T/E D/D D/E DIANT TRAS DIANTEIRO DIANTEIRA TRASEIRO TRASEIRA DIREITO DIREITA ESQUERDO ESQUERDA LADO NOVO NOVA AC DAGUA'.split(' '),
);

/**
 * O serviço da ficha em forma comparável: o verbo e as duas primeiras palavras do que foi mexido
 * ("TR ALTERNADOR LD" e "TROCOU O ALTERNADOR" → "Troca: alternador"). Nulo quando a ficha não
 * traz serviço ("examinado e nada consta").
 */
export function serviceKey(text: string | null | undefined): string | null {
  const a = (text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9/ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!a || NO_SERVICE.test(a)) return null;
  let verb: string | null = null;
  const obj: string[] = [];
  for (const t of a.split(' ')) {
    const v = SERVICE_VERBS.find(([re]) => re.test(t))?.[1];
    if (!verb && v) {
      verb = v;
      continue;
    }
    if (SERVICE_FILLER.has(t) || /^\d+$/.test(t)) continue;
    // Segundo serviço na mesma frase: fica o primeiro.
    if (v && obj.length) break;
    obj.push(t.length > 4 ? t.replace(/S$/, '') : t);
    if (obj.length === 2) break;
  }
  return obj.length ? `${verb ?? 'Serviço'}: ${obj.join(' ').toLowerCase()}` : null;
}

/** Itens do defeito constatado nas fichas de um episódio (chave → nome). */
function itemsOf(e: Episode): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of e.records) {
    const k = classifyFoundDefect(r.foundCode, r.foundText);
    if (!k.notDefect) out.set(k.item, k.label);
  }
  return out;
}

/** Resposta firme: o item aparece em 3 ou mais cadeias encerradas, de pelo menos 3, e em 15% delas. */
export const CAUSE_MIN_CASES = 3;
export const CAUSE_MIN_RATE = 0.15;
/** Indício: 2 casos bastam, e a tela diz que é indício. */
export const CAUSE_HINT_CASES = 2;
/** Quantos itens a resposta mostra. */
export const CAUSE_LIST_SIZE = 3;

/**
 * Onde a causa costuma estar: nas cadeias encerradas da mesma família, o item constatado na ficha
 * que encerrou (a última vez, sem nova volta em 60 dias). Os mais frequentes, até 3. Nulo quando
 * nenhum item chega ao mínimo de casos.
 */
export function causesOf(closed: readonly Chain[], family: FoundDefectFamilyKey, minCases = CAUSE_MIN_CASES): { of: number; items: { label: string; cases: number }[] } | null {
  const mine = closed.filter((c) => c.family === family);
  if (mine.length < minCases) return null;
  const count = new Map<string, { label: string; cases: number }>();
  for (const c of mine) {
    for (const [k, label] of itemsOf(c.episodes[c.episodes.length - 1]!)) {
      const cur = count.get(k) ?? { label, cases: 0 };
      cur.cases += 1;
      count.set(k, cur);
    }
  }
  const items = [...count.values()]
    .filter((x) => x.cases >= minCases && x.cases / mine.length >= CAUSE_MIN_RATE)
    .sort((a, b) => b.cases - a.cases || a.label.localeCompare(b.label, 'pt-BR'))
    .slice(0, CAUSE_LIST_SIZE);
  return items.length ? { of: mine.length, items } : null;
}

/** Uma base de comparação: as cadeias encerradas dos carros daquele degrau (sem o próprio carro). */
export interface CausePool<S extends string = string> {
  scope: S;
  scopeLabel: string;
  closed: readonly Chain[];
}

/**
 * A escada: a resposta firme do degrau mais parecido que tiver casos (carros iguais → família de
 * chassi → tecnologia → frota); sem nenhuma, o indício (2 casos) na mesma ordem. Nulo quando a
 * falha ainda não se encerrou em outro carro.
 */
export function causeLadder<S extends string>(pools: readonly CausePool<S>[], family: FoundDefectFamilyKey): { scope: S; scopeLabel: string; confidence: 'FIRM' | 'HINT'; of: number; items: { label: string; cases: number }[] } | null {
  for (const [confidence, min] of [
    ['FIRM', CAUSE_MIN_CASES],
    ['HINT', CAUSE_HINT_CASES],
  ] as const) {
    for (const p of pools) {
      const found = causesOf(p.closed, family, min);
      if (found) return { scope: p.scope, scopeLabel: p.scopeLabel, confidence, ...found };
    }
  }
  return null;
}

/** Casos mínimos para citar a peça: em 3 cadeias encerradas ou mais, e em 15% delas. */
export const FIX_MIN_CASES = 3;
export const FIX_MIN_CHAINS = 3;
export const FIX_MIN_RATE = 0.15;

/**
 * A peça do conserto que encerrou: a mais aplicada na ficha que encerrou as cadeias da mesma
 * família em carros iguais, pelo nome-base (medida, lado e recondicionada contam juntas) e sem
 * material de consumo. O nome mostrado é o de catálogo mais usado. Nulo sem casos suficientes.
 */
export function bestFix(closed: readonly Chain[], family: FoundDefectFamilyKey, partsByRecord: ReadonlyMap<string, readonly string[]>): { part: string; key: string; cases: number; of: number } | null {
  const mine = closed.filter((c) => c.family === family);
  if (mine.length < FIX_MIN_CHAINS) return null;
  const closing = new Map<string, { n: number; names: Map<string, number> }>();
  for (const c of mine) {
    const seen = new Map<string, string>();
    for (const r of c.episodes[c.episodes.length - 1]!.records) {
      for (const p of partsByRecord.get(r.id) ?? []) {
        const k = partBaseKey(p);
        if (k && !seen.has(k)) seen.set(k, p.replace(/\s+/g, ' ').trim());
      }
    }
    for (const [k, name] of seen) {
      const cur = closing.get(k) ?? { n: 0, names: new Map<string, number>() };
      cur.n += 1;
      cur.names.set(name, (cur.names.get(name) ?? 0) + 1);
      closing.set(k, cur);
    }
  }
  const best = [...closing.entries()]
    .map(([key, v]) => ({ key, n: v.n, part: [...v.names.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR'))[0]![0] }))
    .filter((x) => x.n >= FIX_MIN_CASES && x.n / mine.length >= FIX_MIN_RATE)
    .sort((a, b) => b.n - a.n || a.part.localeCompare(b.part, 'pt-BR'))[0];
  return best ? { part: best.part, key: best.key, cases: best.n, of: mine.length } : null;
}

/**
 * Taxa de volta por serviço: em cada vez que a família apareceu nesses carros, o serviço feito e se
 * a falha voltou em até 30 dias. Só entram as vezes com o prazo de volta já vencido em `until`
 * (ms). Chave = serviceKey.
 */
export function returnRates(records: readonly RepeatRecord[], family: FoundDefectFamilyKey, until: number): Map<string, { returned: number; of: number }> {
  const out = new Map<string, { returned: number; of: number }>();
  for (const byFamily of episodesByCarFamily(records).values()) {
    const episodes = byFamily.get(family) ?? [];
    episodes.forEach((e, i) => {
      if (e.at > until - REPEAT_WINDOW_DAYS * DAY_MS) return;
      const next = episodes[i + 1];
      const returned = !!next && next.at - e.at <= REPEAT_WINDOW_DAYS * DAY_MS;
      for (const k of new Set(e.records.map((r) => serviceKey(r.actions)).filter((x): x is string => !!x))) {
        const cur = out.get(k) ?? { returned: 0, of: 0 };
        cur.of += 1;
        if (returned) cur.returned += 1;
        out.set(k, cur);
      }
    });
  }
  return out;
}
