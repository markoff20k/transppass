import { useUiState } from '@/features/auth/use-ui-pref';
import { CCO_LOT_NAMES, type CcoLot } from '@/components/ui/car-code';
import { groupLabel, normalizeGroup, parseGroup, useFleetGroupTest, type FleetGroup } from '@/lib/fleet-group';

/**
 * Filtros por coluna de toda tabela que já tem as linhas na tela: um controle
 * embaixo de cada título (texto, lista, número ou período), salvos na conta.
 * A tabela paginada na API (Eventos) usa a mesma linha, mas filtra no servidor.
 *
 * Uso:
 *   const filters = useTableFilters('preventiva', rows, [
 *     { key: 'carro', kind: 'text', label: 'carro', get: (r) => `${r.code} ${r.plate}` },
 *     { key: 'tec', kind: 'select', label: 'tecnologia', get: (r) => LABELS[r.technology] },
 *   ]);
 *   // filters.rows segue para a ordenação e a paginação; filters.resetKey entra no usePager.
 *   // No JSX: <FilterTools> no topo do cartão, <FilterRow> no thead e <FilterEmpty> no tbody.
 *
 * Uma coluna por <th>, na ordem da tabela; `kind: 'none'` deixa a célula vazia
 * (coluna de ações).
 */
export type FilterCol<T> =
  /** Busca por trecho, sem diferenciar maiúscula nem acento. `get` devolve tudo o que a célula mostra. */
  | { key: string; kind: 'text'; label: string; get: (row: T) => string | number | null | undefined; placeholder?: string }
  /** Lista com os valores que existem na coluna (ou `options`, na ordem dada). `get` devolve o rótulo da célula. */
  | { key: string; kind: 'select'; label: string; get: (row: T) => string | null | undefined; options?: readonly string[]; all?: string; /** Vários valores marcados (caixas de marcar), guardados como "A|B". */ multi?: boolean; /** Rótulo que a célula já teve → o de hoje: o filtro salvo com o texto antigo segue valendo. */ renamed?: Readonly<Record<string, string>> }
  /** Número: trecho ("1034"), comparação (">1000", "<=500", "=3") ou faixa ("1000-2000"). */
  | { key: string; kind: 'number'; label: string; get: (row: T) => number | null | undefined; placeholder?: string }
  /** Período: de/até, pelo dia de Brasília. `get` devolve a data ISO. */
  | { key: string; kind: 'date'; label: string; get: (row: T) => string | null | undefined }
  | { key: string; kind: 'none' };

export interface TableFilters<T> {
  cols: readonly FilterCol<T>[];
  values: Record<string, string>;
  set: (key: string, value: string) => void;
  /**
   * Liga UM filtro e desliga os demais da tabela (com valor vazio, limpa tudo). É o que o indicador do topo
   * usa: o número dele conta a lista inteira, então somar com um filtro já salvo daria uma lista menor.
   */
  only: (key: string, value: string) => void;
  clear: () => void;
  /** Há algum filtro ligado. */
  active: boolean;
  /** As linhas que passam nos filtros (a mesma lista de entrada quando não há filtro). */
  rows: readonly T[];
  /** Total sem filtro. */
  total: number;
  /** Muda quando um filtro muda: entra no `resetKey` do paginador para voltar à página 1. */
  resetKey: string;
  /** Opções de uma coluna de lista. */
  optionsOf: (key: string) => string[];
  /** Recorte da frota (lote, tecnologia, classe, modelo) no topo da tabela; só existe quando a tabela tem carro. */
  fleet: { group: FleetGroup | null; set: (g: FleetGroup | null) => void; label: string } | null;
}

export interface TableFiltersOptions<T> {
  /** Número do carro da linha: liga o recorte da frota no topo da tabela. */
  car?: (row: T) => string | null | undefined;
}

/** Filtro de lote da versão antiga (80/81), lido como recorte por lote. */
const LOT_KEY = '_lote';
const GROUP_KEY = '_recorte';

const NONE: Record<string, string> = {};
const TZ = 'America/Sao_Paulo';
const collator = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });

/** Texto para comparar: minúsculo e sem acento. */
export const foldText = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Dia de Brasília (aaaa-mm-dd) de uma data ISO; data sem hora passa direto. */
const dayOf = (iso: string) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : new Date(iso).toLocaleDateString('sv-SE', { timeZone: TZ }));

/** Minuto de Brasília (aaaa-mm-ddThh:mm) de uma data ISO. */
const stampOf = (iso: string) =>
  new Date(iso).toLocaleString('sv-SE', { timeZone: TZ, hour12: false }).slice(0, 16).replace(' ', 'T');

/** "1.234,5" ou "1234.5" vira número; o ponto de milhar sai. */
function parseNumber(s: string): number | null {
  const t = s.trim().replace(/\s/g, '').replace(/[−–]/g, '-');
  if (!t) return null;
  const n = Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t.replace(/\.(?=\d{3}(\D|$))/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** Monta o teste de um filtro de número; `null` quando o que foi digitado ainda não diz nada. */
function numberTest(raw: string): ((n: number) => boolean) | null {
  const q = raw.trim().replace(/[−–]/g, '-').replace(/≥/g, '>=').replace(/≤/g, '<=');
  if (!q) return null;
  const cmp = /^(>=|<=|>|<|=)\s*(.+)$/.exec(q);
  if (cmp) {
    const v = parseNumber(cmp[2]!);
    if (v === null) return null;
    switch (cmp[1]) {
      case '>=': return (n) => n >= v;
      case '<=': return (n) => n <= v;
      case '>': return (n) => n > v;
      case '<': return (n) => n < v;
      default: return (n) => n === v;
    }
  }
  const range = /^(-?[\d.,]+)\s*(?:-|a|até)\s*(-?[\d.,]+)$/i.exec(q);
  if (range) {
    const a = parseNumber(range[1]!);
    const b = parseNumber(range[2]!);
    if (a !== null && b !== null) return (n) => n >= Math.min(a, b) && n <= Math.max(a, b);
  }
  // Trecho do número como aparece na célula, sem o ponto de milhar: "1034" acha 1.034 e "2,3" acha 2,35.
  const digits = q.replace(/\.(?=\d{3}(\D|$))/g, '').replace('.', ',').replace(/[^\d,-]/g, '');
  if (!digits) return () => false;
  return (n) => n.toLocaleString('pt-BR', { maximumFractionDigits: 2, useGrouping: false }).includes(digits);
}

function rowTest<T>(col: FilterCol<T>, values: Record<string, string>): ((row: T) => boolean) | null {
  if (col.kind === 'none') return null;
  if (col.kind === 'date') {
    const from = values[`${col.key}.from`] ?? '';
    const to = values[`${col.key}.to`] ?? '';
    if (!from && !to) return null;
    // Limite com hora ("aaaa-mm-ddThh:mm") compara até o minuto; só a data, o dia inteiro.
    return (row) => {
      const v = col.get(row);
      if (!v) return false;
      const day = dayOf(v);
      const stamp = from.includes('T') || to.includes('T') ? stampOf(v) : '';
      const okFrom = !from || (from.includes('T') ? stamp >= from : day >= from);
      const okTo = !to || (to.includes('T') ? stamp <= to : day <= to);
      return okFrom && okTo;
    };
  }
  const raw = values[col.key] ?? '';
  if (col.kind === 'select') {
    if (!raw) return null;
    if (col.multi) {
      const picked = new Set(raw.split('|'));
      return (row) => picked.has(col.get(row) ?? '');
    }
    return (row) => col.get(row) === raw;
  }
  if (col.kind === 'number') {
    const test = numberTest(raw);
    return test
      ? (row) => {
          const v = col.get(row);
          return v !== null && v !== undefined && test(v);
        }
      : null;
  }
  const q = foldText(raw.trim());
  return q ? (row) => foldText(String(col.get(row) ?? '')).includes(q) : null;
}

/**
 * O filtro de lista guarda o rótulo da célula. Quando o rótulo muda ("pendente" virou "Pendente"), o valor
 * salvo com o texto antigo é lido como o de hoje: a lista abre com o mesmo filtro, e não vazia.
 */
function currentLabels<T>(saved: Record<string, string>, cols: readonly FilterCol<T>[]): Record<string, string> {
  let next: Record<string, string> | null = null;
  for (const col of cols) {
    if (col.kind !== 'select' || !col.renamed) continue;
    const raw = saved[col.key];
    if (!raw) continue;
    const renamed = col.renamed;
    const now = col.multi ? raw.split('|').map((v) => renamed[v] ?? v).join('|') : (renamed[raw] ?? raw);
    if (now !== raw) (next ??= { ...saved })[col.key] = now;
  }
  return next ?? saved;
}

/**
 * Filtros por coluna de uma tabela em memória, salvos na conta em
 * `<prefKey>.filters`. Devolve as linhas filtradas e o que a linha de filtros
 * precisa para se desenhar.
 */
export function useTableFilters<T>(prefKey: string, rows: readonly T[], cols: readonly FilterCol<T>[], opts: TableFiltersOptions<T> = {}): TableFilters<T> {
  const [saved, setValues] = useUiState<Record<string, string>>(`${prefKey}.filters`, NONE);
  const values = currentLabels(saved, cols);

  const set = (key: string, value: string) =>
    setValues((stored) => {
      const prev = currentLabels(stored, cols);
      if ((prev[key] ?? '') === value) return stored;
      const next = { ...prev };
      if (value) next[key] = value;
      else delete next[key];
      return next;
    });
  const clear = () => setValues(NONE);
  const only = (key: string, value: string) => setValues(value ? { [key]: value } : NONE);

  // Só vale o que é de uma coluna que existe: filtro salvo de coluna retirada não esconde linha.
  const tests = cols.map((c) => rowTest(c, values)).filter((t): t is (row: T) => boolean => t !== null);
  const car = opts.car;
  const legacyLot = CCO_LOT_NAMES[values[LOT_KEY] as CcoLot] as string | undefined;
  const group = parseGroup(values[GROUP_KEY]) ?? (legacyLot ? { lots: [legacyLot] } : null);
  const groupTest = useFleetGroupTest(car ? group : null);
  if (car && groupTest) tests.push((row) => groupTest(car(row)));
  const setGroup = (g: FleetGroup | null) =>
    setValues((stored) => {
      const next = { ...currentLabels(stored, cols) };
      delete next[LOT_KEY];
      const n = normalizeGroup(g);
      if (n) next[GROUP_KEY] = JSON.stringify(n);
      else delete next[GROUP_KEY];
      return next;
    });
  const filtered = tests.length === 0 ? rows : rows.filter((row) => tests.every((t) => t(row)));

  const optionsOf = (key: string) => {
    const col = cols.find((c) => c.key === key);
    if (!col || col.kind !== 'select') return [];
    const picked = values[key];
    const list = col.options
      ? [...col.options]
      : [...new Set(rows.map((r) => col.get(r)).filter((v): v is string => Boolean(v)))].sort(collator.compare);
    // O valor salvo continua na lista mesmo sem linha com ele: dá para ver e desligar.
    return picked && !list.includes(picked) ? [...list, picked] : list;
  };

  return {
    cols,
    values,
    set,
    only,
    clear,
    active: tests.length > 0,
    rows: filtered,
    total: rows.length,
    resetKey: JSON.stringify(values),
    optionsOf,
    fleet: car ? { group, set: setGroup, label: groupLabel(group) } : null,
  };
}
