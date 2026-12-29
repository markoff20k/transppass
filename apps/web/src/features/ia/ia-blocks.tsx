/**
 * Blocos da resposta da ia.Transppass.
 *
 * A resposta continua texto; trechos cercados por crases triplas com nome
 * (numeros, barras, serie, simulacao, passo, perguntas) viram desenho. Durante a
 * escrita ao vivo, um bloco ainda aberto vira um esqueleto discreto, nunca o texto cru.
 * Referência visual: protótipo do painel aprovado em 14/12/2026; o bloco simulacao
 * é o console antes × depois do simulador "e se" (prévia A, aprovada em 28/12/2026).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { WhatIfBasis, WhatIfConsole, type WhatIfTile } from '@/components/simulations';
import { AnswerSeriesChart } from '@/components/charts/charts';
import { CarCode } from '@/components/ui/car-code';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { SortTh, useSortedRows, type SortState, type SortValue } from '@/components/ui/sort-th';
import './ia-blocks.css';

export type IaTone = 'bom' | 'ruim' | 'neutro';

export interface IaNumberRow {
  label: string;
  value: string;
  delta?: string;
  tone: IaTone;
}

export interface IaBarRow {
  label: string;
  value: string;
  now: number;
  prior?: number;
  delta?: string;
  tone: IaTone;
}

export interface IaSeriesPoint {
  label: string;
  value: string;
  n: number;
}

/** Uma peça do console da simulação: "Prontos na saída de 26/12 | 285 de 300 | antes 288 | −3 carros | ruim". */
export interface IaSimRow {
  label: string;
  value: string;
  before?: string;
  delta?: string;
  tone: IaTone;
}

/** Tipo da coluna da tabela: texto (padrão), número, carro (prefixo do CCO) ou selo do sistema. */
export type IaColumnType = 'texto' | 'num' | 'carro' | 'selo';

/** Tom do selo de uma célula: as cores de estado do sistema. */
export type IaSealTone = 'bom' | 'ruim' | 'atraso' | 'espera' | 'peca' | 'execucao';

export interface IaTableColumn {
  label: string;
  type: IaColumnType;
}

/** Uma célula: a linha principal, a linha de apoio (depois do "~") e, no selo, o tom. */
export interface IaTableCell {
  text: string;
  sub?: string;
  tone?: IaSealTone;
}

export interface IaTablePart {
  kind: 'tabela';
  title: string;
  columns: IaTableColumn[];
  rows: IaTableCell[][];
  note?: string;
}

export interface IaChartPart {
  kind: 'grafico';
  title: string;
  type: 'linha' | 'barras';
  unit?: string;
  meta?: number;
  series?: string;
  points: IaSeriesPoint[];
  note?: string;
}

export type IaPart =
  | { kind: 'text'; text: string }
  | { kind: 'numeros'; rows: IaNumberRow[] }
  | { kind: 'barras'; title?: string; legend?: string; rows: IaBarRow[] }
  | { kind: 'serie'; title?: string; meta?: number; points: IaSeriesPoint[] }
  | { kind: 'simulacao'; title?: string; legend?: string; base?: string; rows: IaSimRow[] }
  | { kind: 'passo'; text: string }
  | IaTablePart
  | IaChartPart
  | { kind: 'pending'; block?: string };

export interface IaParsedAnswer {
  parts: IaPart[];
  questions: string[];
}

type BlockName = 'numeros' | 'barras' | 'serie' | 'simulacao' | 'passo' | 'perguntas' | 'tabela' | 'grafico';

const BLOCK_NAMES: readonly BlockName[] = ['numeros', 'barras', 'serie', 'simulacao', 'passo', 'perguntas', 'tabela', 'grafico'];

/** Limites do contrato da Mesa de análise (tabela: até 200 linhas; gráfico: de 2 a 120 pontos). */
export const TABLE_MAX_ROWS = 200;
export const CHART_MAX_POINTS = 120;
const FENCE = /^\s*```\s*([\p{L}]+)?\s*$/u;

function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .toLowerCase();
}

function blockName(raw: string | undefined): BlockName | null {
  if (!raw) return null;
  const name = fold(raw);
  return (BLOCK_NAMES as readonly string[]).includes(name) ? (name as BlockName) : null;
}

/** Primeiro número de um texto no padrão brasileiro: "2.342 km" → 2342, "−3,5%" → -3.5. */
const NUM_TOKEN = /[-−+]?\d{1,3}(?:\.\d{3})+(?:,\d+)?|[-−+]?\d+(?:,\d+)?/;

export function parseBr(text: string): number {
  const m = text.match(NUM_TOKEN);
  if (!m) return Number.NaN;
  return Number(m[0].replace(/\./g, '').replace(',', '.').replace('−', '-'));
}

function toneOf(cell: string): IaTone | null {
  const t = fold(cell);
  return t === 'bom' || t === 'ruim' || t === 'neutro' ? t : null;
}

function cells(line: string): string[] {
  return line.split('|').map((c) => c.trim());
}

/** "titulo: ...", "legenda: ...", "meta: ..." (sem barra vertical na linha). */
function header(line: string): { key: string; value: string } | null {
  if (line.includes('|')) return null;
  const m = line.match(/^\s*([\p{L}]+)\s*:\s*(.*)$/u);
  if (!m) return null;
  const key = fold(m[1] as string);
  return key === 'titulo' || key === 'legenda' || key === 'meta' ? { key, value: (m[2] as string).trim() } : null;
}

function parseNumeros(lines: string[]): IaPart | null {
  const rows: IaNumberRow[] = [];
  for (const line of lines) {
    if (!line.includes('|')) continue;
    const [label = '', value = '', ...rest] = cells(line);
    if (!label || !value) continue;
    let tone: IaTone | null = null;
    let delta: string | undefined;
    for (const c of rest) {
      if (!c) continue;
      const t = toneOf(c);
      if (t) tone = t;
      else if (delta === undefined) delta = c;
    }
    rows.push({ label, value, delta, tone: tone ?? 'neutro' });
  }
  return rows.length ? { kind: 'numeros', rows: rows.slice(0, 4) } : null;
}

function parseBarras(lines: string[]): IaPart | null {
  let title: string | undefined;
  let legend: string | undefined;
  const rows: IaBarRow[] = [];
  for (const line of lines) {
    const h = header(line);
    if (h) {
      if (h.key === 'titulo') title = h.value || undefined;
      else if (h.key === 'legenda') legend = h.value || undefined;
      continue;
    }
    if (!line.includes('|')) continue;
    const [label = '', value = '', ...rest] = cells(line);
    const now = parseBr(value);
    if (!label || !Number.isFinite(now)) continue;
    let tone: IaTone | null = null;
    let prior: number | undefined;
    let delta: string | undefined;
    for (const c of rest) {
      if (!c) continue;
      const t = toneOf(c);
      if (t) {
        tone = t;
        continue;
      }
      const looksPlain = !/[%+−-]/.test(c) && Number.isFinite(parseBr(c));
      if (looksPlain && prior === undefined && delta === undefined) prior = parseBr(c);
      else if (delta === undefined) delta = c;
    }
    rows.push({ label, value, now, prior, delta, tone: tone ?? 'neutro' });
  }
  return rows.length ? { kind: 'barras', title, legend, rows: rows.slice(0, 6) } : null;
}

function parseSerie(lines: string[]): IaPart | null {
  let title: string | undefined;
  let meta: number | undefined;
  const points: IaSeriesPoint[] = [];
  for (const line of lines) {
    const h = header(line);
    if (h) {
      if (h.key === 'titulo') title = h.value || undefined;
      else if (h.key === 'meta') {
        const n = parseBr(h.value);
        meta = Number.isFinite(n) ? n : undefined;
      }
      continue;
    }
    if (!line.includes('|')) continue;
    const [label = '', value = ''] = cells(line);
    const n = parseBr(value);
    if (!Number.isFinite(n)) continue;
    points.push({ label, value, n });
  }
  return points.length ? { kind: 'serie', title, meta, points: points.slice(-31) } : null;
}

/**
 * ```simulacao: "titulo:", "legenda:", "base:" e até 4 linhas
 * "rótulo | valor | antes X | variação | tom" (antes, variação e tom opcionais).
 */
function parseSimulacao(lines: string[]): IaPart | null {
  let title: string | undefined;
  let legend: string | undefined;
  let base: string | undefined;
  const rows: IaSimRow[] = [];
  for (const line of lines) {
    // A base é frase livre: pode ter qualquer pontuação, menos a barra das colunas.
    const h = line.match(/^\s*(t[ií]tulo|legenda|base)\s*:\s*(.*)$/iu);
    if (h && !(fold(h[1] as string) !== 'base' && line.includes('|'))) {
      const key = fold(h[1] as string);
      const value = (h[2] as string).trim() || undefined;
      if (key === 'titulo') title = value;
      else if (key === 'legenda') legend = value;
      else base = base && value ? `${base} ${value}` : (value ?? base);
      continue;
    }
    if (!line.includes('|')) continue;
    const [label = '', value = '', ...rest] = cells(line);
    if (!label || !value) continue;
    let tone: IaTone | null = null;
    let before: string | undefined;
    let delta: string | undefined;
    for (const c of rest) {
      if (!c) continue;
      const t = toneOf(c);
      if (t) tone = t;
      else if (before === undefined && delta === undefined && /^(antes|meta)\b/i.test(c)) before = c;
      else if (delta === undefined) delta = c;
    }
    rows.push({ label, value, before, delta, tone: tone ?? 'neutro' });
  }
  return rows.length ? { kind: 'simulacao', title, legend, base, rows: rows.slice(0, 4) } : null;
}

const COLUMN_TYPES: Record<string, IaColumnType> = { num: 'num', numero: 'num', carro: 'carro', selo: 'selo', texto: 'texto' };
const SEAL_TONES: Record<string, IaSealTone> = { bom: 'bom', ruim: 'ruim', atraso: 'atraso', espera: 'espera', peca: 'peca', execucao: 'execucao' };

/** "Nome" ou "Nome:tipo"; um sufixo que não é tipo fica no nome ("Hora: pico"). */
function parseColumn(raw: string): IaTableColumn | null {
  const at = raw.lastIndexOf(':');
  const type = at > 0 ? COLUMN_TYPES[fold(raw.slice(at + 1))] : undefined;
  const label = (type ? raw.slice(0, at) : raw).trim();
  return label ? { label, type: type ?? 'texto' } : null;
}

/** "491 km ~ meta 5.000 km": linha principal e linha de apoio; no selo, o que vem depois do "~" é o tom. */
function parseCell(raw: string, type: IaColumnType): IaTableCell {
  // Só o primeiro " ~ " com espaço dos dois lados separa: "~5 min" e "a~b" seguem como texto.
  const at = raw.indexOf(' ~ ');
  const main = (at > 0 ? raw.slice(0, at) : raw).trim();
  const rest = at > 0 ? raw.slice(at + 3).trim() : '';
  if (type === 'selo') return { text: main || '—', tone: main ? (SEAL_TONES[fold(rest)] ?? 'espera') : undefined };
  return { text: main || '—', sub: rest || undefined };
}

/**
 * ```tabela (contrato da Mesa de análise): "titulo:", "colunas: Nome:tipo | ...", as linhas com uma
 * célula por coluna e "nota:" opcional. Sem "colunas:" (ou com menos de duas) o bloco não se desenha;
 * linha com número de células diferente do de colunas é descartada.
 */
function parseTabela(lines: string[]): IaPart | null {
  let title = '';
  let note: string | undefined;
  let columns: IaTableColumn[] | null = null;
  const rows: IaTableCell[][] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const h = line.match(/^\s*([\p{L}]+)\s*:\s*(.*)$/u);
    const key = h ? fold(h[1] as string) : '';
    if (key === 'colunas' && !columns) {
      const parsed = cells(h?.[2] ?? '').map(parseColumn);
      if (parsed.every((c): c is IaTableColumn => c !== null)) columns = parsed;
      continue;
    }
    if (!line.includes('|')) {
      if (key === 'titulo') title = (h?.[2] ?? '').trim();
      else if (key === 'nota') note = (h?.[2] ?? '').trim() || undefined;
      continue;
    }
    if (!columns) continue;
    const raw = cells(line);
    if (raw.length !== columns.length) continue;
    if (rows.length < TABLE_MAX_ROWS) rows.push(raw.map((c, i) => parseCell(c, (columns as IaTableColumn[])[i]!.type)));
  }
  if (!columns || columns.length < 2 || rows.length === 0) return null;
  return { kind: 'tabela', title: title || 'Tabela', columns, rows, note };
}

/**
 * ```grafico (contrato da Mesa de análise): "titulo:", "tipo: linha|barras", "unidade:", "meta:",
 * "serie:", "nota:" e os pontos "rótulo | valor". Com menos de dois pontos o bloco não se desenha.
 */
function parseGrafico(lines: string[]): IaPart | null {
  let title = '';
  let type: 'linha' | 'barras' = 'linha';
  let unit: string | undefined;
  let meta: number | undefined;
  let series: string | undefined;
  let note: string | undefined;
  const points: IaSeriesPoint[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (!line.includes('|')) {
      const h = line.match(/^\s*([\p{L}]+)\s*:\s*(.*)$/u);
      if (!h) continue;
      const key = fold(h[1] as string);
      const value = (h[2] as string).trim();
      if (key === 'titulo') title = value;
      else if (key === 'tipo') type = fold(value).startsWith('barra') ? 'barras' : 'linha';
      else if (key === 'unidade') unit = value || undefined;
      else if (key === 'meta') {
        const n = parseBr(value);
        meta = Number.isFinite(n) ? n : undefined;
      } else if (key === 'serie') series = value || undefined;
      else if (key === 'nota') note = value || undefined;
      continue;
    }
    const [label = '', value = ''] = cells(line);
    const n = parseBr(value);
    if (!label || !Number.isFinite(n)) continue;
    points.push({ label, value, n });
  }
  if (points.length < 2) return null;
  return { kind: 'grafico', title: title || 'Gráfico', type, unit, meta, series, points: points.slice(-CHART_MAX_POINTS), note };
}

function parsePasso(lines: string[]): IaPart | null {
  let text = lines
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/^[-•*]\s+/, '')
    .replace(/^pr[oó]ximo passo\s*:\s*/i, '')
    .trim();
  if (!text) return null;
  // "Revisar o ar" vira "revisar o ar" depois de "Próximo passo:"; siglas (AR9, E8) ficam.
  if (/^\p{Lu}\p{Ll}/u.test(text)) text = text.charAt(0).toLowerCase() + text.slice(1);
  return { kind: 'passo', text };
}

function parseQuestions(lines: string[]): string[] {
  return lines
    .map((l) => l.trim().replace(/^(?:[-•*]|\d+[.)])\s+/, '').trim())
    .filter(Boolean)
    .slice(0, 3);
}

function parseBlock(name: BlockName, lines: string[]): IaPart | null {
  switch (name) {
    case 'numeros':
      return parseNumeros(lines);
    case 'barras':
      return parseBarras(lines);
    case 'serie':
      return parseSerie(lines);
    case 'simulacao':
      return parseSimulacao(lines);
    case 'passo':
      return parsePasso(lines);
    case 'tabela':
      return parseTabela(lines);
    case 'grafico':
      return parseGrafico(lines);
    default:
      return null;
  }
}

/**
 * Separa a resposta em trechos de texto e blocos. `live`: a resposta ainda está
 * chegando — bloco sem fechamento vira 'pending' e uma cerca pela metade no fim
 * ("``", "```bar") some até completar.
 */
export function parseAnswer(text: string, { live }: { live: boolean }): IaParsedAnswer {
  const lines = text.replace(/\r/g, '').split('\n');
  if (live) {
    // Cerca pela metade no fim ("`", "```", "```num") espera a linha completar.
    const last = lines[lines.length - 1] ?? '';
    const partial = last.match(/^\s*`{1,3}([\p{L}]*)\s*$/u);
    if (partial && !blockName(partial[1])) lines.pop();
  }
  const parts: IaPart[] = [];
  const questions: string[] = [];
  let buf: string[] = [];

  const flushText = () => {
    const joined = buf.join('\n');
    buf = [];
    if (!joined.trim()) return;
    const prev = parts[parts.length - 1];
    if (prev && prev.kind === 'text') prev.text = `${prev.text}\n\n${joined.trim()}`;
    else parts.push({ kind: 'text', text: joined.trim() });
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    const fence = line.match(FENCE);
    const name = fence ? blockName(fence[1]) : null;
    if (!name) {
      buf.push(line);
      i += 1;
      continue;
    }
    flushText();
    const body: string[] = [];
    let closed = false;
    i += 1;
    while (i < lines.length) {
      const inner = lines[i] as string;
      i += 1;
      if (/^\s*```\s*$/.test(inner)) {
        closed = true;
        break;
      }
      body.push(inner);
    }
    if (!closed && live) {
      if (name !== 'perguntas') parts.push({ kind: 'pending', block: name });
      break;
    }
    if (name === 'perguntas') {
      for (const q of parseQuestions(body)) if (questions.length < 3 && !questions.includes(q)) questions.push(q);
      continue;
    }
    const part = parseBlock(name, body);
    if (part) parts.push(part);
  }
  flushText();
  return { parts, questions };
}

/** A resposta em texto corrido, para copiar: blocos viram linhas legíveis. */
export function plainAnswer(text: string): string {
  const { parts } = parseAnswer(text, { live: false });
  // A base da simulação fecha o texto, como na tela.
  const bases = parts.flatMap((p) => (p.kind === 'simulacao' && p.base ? [p.base] : []));
  return [...parts, ...bases.map((b): IaPart => ({ kind: 'text', text: b }))]
    .map((p) => {
      switch (p.kind) {
        case 'text':
          return p.text;
        case 'numeros':
          return p.rows.map((r) => `- ${r.label}: ${r.value}${r.delta ? ` (${r.delta})` : ''}`).join('\n');
        case 'barras':
          return [p.title, ...p.rows.map((r) => `- ${r.label}: ${r.value}${r.delta ? ` (${r.delta})` : ''}`)].filter(Boolean).join('\n');
        case 'serie': {
          const first = p.points[0];
          const last = p.points[p.points.length - 1];
          const range = first && last ? `${first.label}: ${first.value} → ${last.label}: ${last.value}` : '';
          return [p.title, range].filter(Boolean).join('\n');
        }
        case 'simulacao':
          return [
            [p.title, p.legend ? `(${p.legend})` : ''].filter(Boolean).join(' '),
            ...p.rows.map((r) => `- ${r.label}: ${r.value}${r.before || r.delta ? ` (${[r.before, r.delta].filter(Boolean).join('; ')})` : ''}`),
          ]
            .filter(Boolean)
            .join('\n');
        case 'passo':
          return `Próximo passo: ${p.text}`;
        case 'tabela':
          return [
            p.title,
            p.columns.map((c) => c.label).join(' | '),
            ...p.rows.map((r) => r.map((c) => (c.sub ? `${c.text} (${c.sub})` : c.text)).join(' | ')),
            p.note,
          ]
            .filter(Boolean)
            .join('\n');
        case 'grafico':
          return [p.title + (p.meta !== undefined ? ` (meta ${chartValue(p, p.meta, true)})` : ''), ...p.points.map((pt) => `- ${pt.label}: ${chartValue(p, pt.n)}`), p.note].filter(Boolean).join('\n');
        default:
          return '';
      }
    })
    .filter(Boolean)
    .join('\n\n');
}

/* ---------------------------------------------------------------------------
   Desenho
   --------------------------------------------------------------------------- */

const formatBr = (n: number, decimals = 0) =>
  n.toLocaleString('pt-BR', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Progresso 0→1 com easing cúbico, começando após `delayMs`. */
function useProgress(durationMs: number, delayMs: number, enabled: boolean): number {
  const [p, setP] = useState(() => (enabled && !reducedMotion() ? 0 : 1));
  useEffect(() => {
    if (p >= 1) return;
    let raf = 0;
    const start = performance.now() + delayMs;
    const tick = (now: number) => {
      const x = Math.min(1, Math.max(0, (now - start) / durationMs));
      setP(1 - Math.pow(1 - x, 3));
      if (x < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // Roda uma vez, na entrada do bloco.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return p;
}

function inlineBold(s: string): ReactNode {
  return s.split(/(\*\*[^*]+\*\*)/g).map((p, i) => (p.startsWith('**') && p.endsWith('**') && p.length > 4 ? <b key={i}>{p.slice(2, -2)}</b> : <span key={i}>{p}</span>));
}

/** O valor conta de zero até o número do texto, mantendo prefixo e sufixo. */
function CountValue({ value, delayMs, animate }: { value: string; delayMs: number; animate: boolean }) {
  const m = value.match(NUM_TOKEN);
  const target = m ? parseBr(m[0]) : Number.NaN;
  const canCount = animate && m !== null && Number.isFinite(target);
  const p = useProgress(900, delayMs, canCount);
  if (!m || !canCount || p >= 1) return <>{value}</>;
  const decimals = m[0].includes(',') ? (m[0].split(',')[1] ?? '').length : 0;
  const before = value.slice(0, m.index);
  const after = value.slice((m.index ?? 0) + m[0].length);
  return (
    <>
      {before}
      {formatBr(target * p, decimals)}
      {after}
    </>
  );
}

function Numeros({ part, delayMs, animate, wide = false }: { part: Extract<IaPart, { kind: 'numeros' }>; delayMs: number; animate: boolean; wide?: boolean }) {
  return (
    <div className={`ia-b-nums${part.rows.some((r) => r.delta) ? ' ia-b-nums--delta' : ''}`} style={{ '--ia-n': part.rows.length === 4 && !wide ? 2 : part.rows.length } as CSSProperties}>
      {part.rows.map((r, i) => (
        <div key={i} className="ia-b-num">
          <span className="ia-b-num__label" title={r.label}>
            {r.label}
          </span>
          <span className="ia-b-num__value">
            <span aria-hidden>
              <CountValue value={r.value} delayMs={delayMs + 250} animate={animate} />
            </span>
            <span className="sr-only">{r.value}</span>
          </span>
          {r.delta && <span className={`ia-b-num__delta ia-b__tone--${r.tone}`}>{r.delta}</span>}
        </div>
      ))}
    </div>
  );
}

function Barras({ part }: { part: Extract<IaPart, { kind: 'barras' }> }) {
  const max = Math.max(...part.rows.map((r) => Math.max(r.now, r.prior ?? 0)), 0);
  const hasDelta = part.rows.some((r) => r.delta);
  const hasPrior = part.rows.some((r) => r.prior !== undefined);
  const pct = (v: number) => `${max > 0 ? Math.max(0, (v / max) * 100) : 0}%`;
  return (
    <div className="ia-b-bars">
      {(part.title || part.legend) && (
        <div className="ia-b__head">
          {part.title && <span className="ia-b__title">{part.title}</span>}
          {part.legend && <span className="ia-b__legend">{part.legend}</span>}
        </div>
      )}
      <div className={`ia-b-bars__grid${hasDelta ? '' : ' ia-b-bars__grid--no-delta'}`} role="list">
        {part.rows.map((r, i) => (
          <div key={i} role="listitem" style={{ display: 'contents', '--ia-r': i } as CSSProperties}>
            <span className="ia-b-bars__label" title={r.label}>
              {r.label}
              <span className="sr-only">
                {`: ${r.value}`}
                {r.prior !== undefined ? `, antes ${formatBr(r.prior, Number.isInteger(r.prior) ? 0 : 1)}` : ''}
              </span>
            </span>
            <span className={`ia-b-bars__track${hasPrior ? '' : ' ia-b-bars__track--single'}`} aria-hidden>
              <span className="ia-b-bars__now" style={{ width: pct(r.now) }} />
              {r.prior !== undefined && <span className="ia-b-bars__prior" style={{ width: pct(r.prior) }} />}
            </span>
            {hasDelta ? (
              <span className={`ia-b-bars__delta ia-b__tone--${r.tone}`}>{r.delta ?? ''}</span>
            ) : (
              <span className="ia-b-bars__value" aria-hidden>
                {r.value}
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

const SVG_W = 372;
const PLOT_W = 360;
const PLOT_TOP = 14;
const PLOT_BOTTOM = 78;

function Serie({ part }: { part: Extract<IaPart, { kind: 'serie' }> }) {
  const pts = part.points;
  const values = pts.map((p) => p.n);
  let lo = Math.min(...values, part.meta ?? Number.POSITIVE_INFINITY);
  let hi = Math.max(...values, part.meta ?? Number.NEGATIVE_INFINITY);
  if (hi === lo) {
    hi += 1;
    lo -= 1;
  }
  const pad = (hi - lo) * 0.08;
  lo -= pad;
  hi += pad;
  const x = (i: number) => (pts.length <= 1 ? PLOT_W : (i / (pts.length - 1)) * PLOT_W);
  const y = (v: number) => PLOT_BOTTOM - ((v - lo) / (hi - lo)) * (PLOT_BOTTOM - PLOT_TOP);
  const coords = pts.map((p, i) => [x(i), y(p.n)] as const);
  const line = coords.map(([cx, cy], i) => `${i ? 'L' : 'M'}${cx.toFixed(1)} ${cy.toFixed(1)}`).join(' ');
  const first = pts[0] as IaSeriesPoint;
  const last = pts[pts.length - 1] as IaSeriesPoint;
  const [lx, ly] = coords[coords.length - 1] as readonly [number, number];
  // A área fecha na linha de base do gráfico: os rótulos do eixo ficam fora dela.
  const area = pts.length > 1 ? `${line} L${lx.toFixed(1)} ${PLOT_BOTTOM} L0 ${PLOT_BOTTOM} Z` : '';
  const dotTone = part.meta === undefined ? '' : last.n < part.meta ? ' ia-b-serie__dot--ruim' : ' ia-b-serie__dot--bom';
  const metaText = part.meta !== undefined ? formatBr(part.meta, Number.isInteger(part.meta) ? 0 : 1) : '';
  const labelY = ly < PLOT_TOP + 12 ? ly + 18 : ly - 10;
  const aria =
    `${part.title ?? 'Série'}: de ${first.value} em ${first.label} a ${last.value} em ${last.label}` +
    (part.meta !== undefined ? `; meta de ${metaText}` : '');
  return (
    <figure className="ia-b-serie">
      {(part.title || part.meta !== undefined) && (
        <figcaption>
          <span className="ia-b__title">{part.title ?? ''}</span>
          {part.meta !== undefined && <span>tracejado: meta de {metaText}</span>}
        </figcaption>
      )}
      <svg viewBox={`0 0 ${SVG_W} 96`} role="img" aria-label={aria}>
        {part.meta !== undefined && <path className="ia-b-serie__meta" d={`M0 ${y(part.meta).toFixed(1)} H${SVG_W}`} />}
        {area && <path className="ia-b-serie__area" d={area} />}
        {pts.length > 1 && <path className="ia-b-serie__line" d={line} pathLength={1} />}
        <circle className={`ia-b-serie__dot${dotTone}`} cx={lx} cy={ly} r={4} />
        <text className="ia-b-serie__last" x={lx - 8} y={labelY} textAnchor="end">
          {last.value}
        </text>
        {pts.length > 1 && (
          <text className="ia-b-serie__tick" x={0} y={92}>
            {first.label}
          </text>
        )}
        <text className="ia-b-serie__tick" x={PLOT_W} y={92} textAnchor="end">
          {last.label}
        </text>
      </svg>
    </figure>
  );
}

/** "285 de 300" → valor "285" e complemento "de 300", como no console das confirmações. */
function splitUnit(value: string): { value: string; unit?: string } {
  const m = value.match(/^(.*\d)\s+(de\s+\d[\d.]*)$/u);
  return m ? { value: m[1] as string, unit: m[2] as string } : { value };
}

function Simulacao({ part }: { part: Extract<IaPart, { kind: 'simulacao' }> }) {
  const tiles: WhatIfTile[] = part.rows.map((r) => {
    const { value, unit } = splitUnit(r.value);
    return { label: r.label, value, unit, before: r.before, delta: r.delta, tone: r.tone, empty: !/\d/.test(r.value) };
  });
  return <WhatIfConsole className="ia-b-sim" title={part.title} legend={part.legend} tiles={tiles} />;
}

/* ---- tabela e grafico (Mesa de análise) --------------------------------- */

/** Casas decimais que os valores do gráfico trouxeram (até duas): eixo, dica e rótulos usam as mesmas. */
function chartDecimals(part: IaChartPart): number {
  return Math.min(2, Math.max(0, ...part.points.map((p) => (p.value.match(NUM_TOKEN)?.[0].split(',')[1] ?? '').length)));
}

/** Um valor do gráfico por extenso, com a unidade: "93,0%", "4.180 km", "R$ 1.250". */
export function chartValue(part: IaChartPart, n: number, whole = false): string {
  // `whole`: a meta redonda sai sem casas ("Meta 93%"), mesmo com a série em décimos.
  const text = formatBr(n, whole && Number.isInteger(n) ? 0 : chartDecimals(part));
  const unit = part.unit?.trim();
  if (!unit) return text;
  if (unit === '%') return `${text}%`;
  return /^r\$$/i.test(unit) ? `R$ ${text}` : `${text} ${unit}`;
}

/** Quantas linhas ou pontos o bloco traz, com o nome do que se conta: "15 carros", "28 dias". */
export function boardCount(part: IaTablePart | IaChartPart): string {
  if (part.kind === 'tabela') {
    const n = part.rows.length;
    const cars = part.columns[0]?.type === 'carro';
    return `${n} ${cars ? (n === 1 ? 'carro' : 'carros') : n === 1 ? 'linha' : 'linhas'}`;
  }
  const n = part.points.length;
  // "dias" só quando os rótulos são dias seguidos (01/12, 02/12...); por semana ou por mês são pontos.
  const day = (label: string) => {
    const m = label.match(/^(\d{1,2})\/(\d{1,2})$/);
    return m ? Date.UTC(2024, Number(m[2]) - 1, Number(m[1])) : Number.NaN;
  };
  const days = part.points.every((p, i) => i === 0 || day(p.label) - day(part.points[i - 1]!.label) === 86_400_000);
  return `${n} ${days ? 'dias' : 'pontos'}`;
}

/** Os selos do sistema por tom: verde pronto, vermelho só crítico, roxo atraso, cinza espera, âmbar peça, azul execução. */
const SEAL_CLASS: Record<IaSealTone, string> = { bom: 'tp-badge--success', ruim: 'tp-badge--danger', atraso: 'tp-badge--pending', espera: '', peca: 'tp-badge--warning', execucao: 'tp-badge--info' };
const SEAL_ORDER: Record<IaSealTone, number> = { ruim: 0, atraso: 1, peca: 2, execucao: 3, espera: 4, bom: 5 };

/** O carro pelo prefixo do CCO: os dois primeiros dígitos (o lote) em negrito, como em todo o sistema. */
function TableCar({ text }: { text: string }) {
  const digits = /^\d{4,6}$/.test(text);
  return digits ? <CarCode code={text.slice(2)} prefix={text} /> : <span className="car-code">{text}</span>;
}

/** "01/12" ou "01/12/2026" como número que ordena no tempo; sem ano, vale a ordem dia/mês. */
const DATE_CELL = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/;
function dateValue(text: string): number | null {
  const m = text.trim().match(DATE_CELL);
  if (!m) return null;
  const year = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : 0;
  return year * 10_000 + Number(m[2]) * 100 + Number(m[1]);
}

/** Coluna de texto em que toda célula preenchida é uma data: ordena pela data, não pelo texto. */
function isDateColumn(rows: IaTableCell[][], i: number): boolean {
  const filled = rows.map((r) => r[i]?.text ?? '—').filter((v) => v !== '—');
  return filled.length > 0 && filled.every((v) => dateValue(v) !== null);
}

function sortValue(cell: IaTableCell | undefined, type: IaColumnType, asDate = false): SortValue {
  if (!cell || cell.text === '—') return null;
  if (asDate) return dateValue(cell.text);
  if (type === 'num' || type === 'carro') {
    const n = parseBr(cell.text);
    return Number.isFinite(n) ? n : cell.text;
  }
  if (type === 'selo') return `${SEAL_ORDER[cell.tone ?? 'espera']} ${cell.text}`;
  return cell.text;
}

/** Largura mínima média por coluna antes de a tabela abrir mão de uma (lado a lado, quadro estreito). */
const TABLE_MIN_COLUMN = 120;

/**
 * Quais colunas saem quando a tabela não cabe: primeiro as de texto corrido, da última para a
 * primeira (a que identifica a linha, a primeira, nunca sai), depois as demais, também de trás para a frente.
 */
function dropOrder(columns: IaTableColumn[]): number[] {
  const rest = columns.map((_, i) => i).slice(1).reverse();
  return [...rest.filter((i) => columns[i]!.type === 'texto'), ...rest.filter((i) => columns[i]!.type !== 'texto')];
}

export interface TabelaProps {
  part: IaTablePart;
  /** Texto do aviso de colunas fora da tela: recebe quantas aparecem, o total e os nomes das que saíram. */
  hiddenNote?: (shown: number, total: number, names: string[]) => string;
}

/**
 * A tabela de uma resposta, no quadro da Mesa de análise: a tabela do sistema, ordenável pelo
 * cabeçalho. Nada rola de lado nem é cortado: o texto quebra a linha e, quando ainda assim não
 * cabe (duas respostas lado a lado), a coluna menos importante sai, com o aviso no rodapé.
 */
export function Tabela({ part, hiddenNote }: TabelaProps) {
  const [sort, setSort] = useState<SortState<string>>({ key: '', dir: 'asc' });
  const toggle = (key: string) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: part.columns[Number(key.slice(1))]?.type === 'num' ? 'desc' : 'asc' }));
  const accessors = useMemo(() => {
    const out: Record<string, (row: IaTableCell[]) => SortValue> = {};
    part.columns.forEach((c, i) => {
      const asDate = c.type === 'texto' && isDateColumn(part.rows, i);
      out[`c${i}`] = (row) => sortValue(row[i], c.type, asDate);
    });
    return out;
  }, [part.columns, part.rows]);
  const rows = useSortedRows(part.rows, sort, accessors);

  // Colunas que saem até a tabela caber na largura do quadro (medido no próprio contêiner).
  const boxRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const order = useMemo(() => dropOrder(part.columns), [part.columns]);
  const [width, setWidth] = useState(0);
  const widthRef = useRef(0);
  const [dropped, setDropped] = useState(0);
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(() => {
      const w = Math.round(el.clientWidth);
      if (w === widthRef.current) return;
      // Largura nova: mede de novo com todas as colunas.
      widthRef.current = w;
      setWidth(w);
      setDropped(0);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const box = boxRef.current;
    const table = tableRef.current;
    if (!box || !table || !width) return;
    const shown = part.columns.length - dropped;
    const tight = table.offsetWidth > box.clientWidth + 1 || box.clientWidth / shown < TABLE_MIN_COLUMN;
    if (tight && shown > 2 && dropped < order.length) setDropped((d) => d + 1);
  }, [width, dropped, order, part.columns.length, part.rows]);
  const hidden = new Set(order.slice(0, dropped));
  const hiddenNames = part.columns.filter((_, i) => hidden.has(i)).map((c) => c.label);
  const visible = part.columns.map((c, i) => ({ ...c, i })).filter((c) => !hidden.has(c.i));
  // A nota da resposta primeiro; o aviso das colunas fora da tela, numa linha própria.
  const notes = [part.note ?? '', hiddenNames.length ? (hiddenNote ?? defaultHiddenNote)(visible.length, part.columns.length, hiddenNames) : ''].filter(Boolean);

  return (
    <div className="mesa-table" ref={boxRef}>
      <table className="tp-table" ref={tableRef} aria-label={part.title}>
        <thead>
          <tr>
            {visible.map((c) => (
              <SortTh key={c.i} col={`c${c.i}`} sort={sort} onSort={toggle} className={c.type === 'num' ? 'is-num' : undefined}>
                {c.label}
              </SortTh>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, r) => (
            <tr key={r}>
              {visible.map((c) => {
                const cell = row[c.i] ?? { text: '—' };
                if (c.type === 'carro') {
                  return (
                    <td key={c.i} className="mesa-carcell">
                      <span className="mesa-car">
                        <TableCar text={cell.text} />
                        {cell.sub && <small>{cell.sub}</small>}
                      </span>
                    </td>
                  );
                }
                if (c.type === 'num') {
                  return (
                    <td key={c.i} className={`is-num${sort.key === `c${c.i}` ? ' is-strong' : ''}`}>
                      {cell.sub ? (
                        <span className="mesa-two">
                          <b>{cell.text}</b>
                          <small>{cell.sub}</small>
                        </span>
                      ) : (
                        cell.text
                      )}
                    </td>
                  );
                }
                if (c.type === 'selo') {
                  return <td key={c.i}>{cell.tone ? <span className={`tp-badge ${SEAL_CLASS[cell.tone]}`}>{cell.text}</span> : cell.text}</td>;
                }
                return (
                  <td key={c.i} className="is-wrap">
                    {cell.sub ? (
                      <span className="mesa-two mesa-two--text">
                        <span>{cell.text}</span>
                        <small>{cell.sub}</small>
                      </span>
                    ) : (
                      cell.text
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {notes.length > 0 && (
        <p className="mesa-table__note">
          {notes.map((n) => (
            <span key={n}>{n}</span>
          ))}
        </p>
      )}
    </div>
  );
}

const defaultHiddenNote = (shown: number, total: number, names: string[]) => `Mostrando ${shown} de ${total} colunas. Fora da tela: ${names.join(', ')}.`;

/**
 * A mesma tabela no modo apresentação: letra que acompanha a tela, todas as colunas, a linha de
 * apoio ao lado do valor. Sem ordenar: é para ler de longe.
 */
export function TabelaApresentacao({ part }: { part: IaTablePart }) {
  return (
    <table className={`mesa-ptable${part.rows.length <= 8 ? ' mesa-ptable--roomy' : ''}`} aria-label={part.title}>
      <thead>
        <tr>
          {part.columns.map((c, i) => (
            <th key={i} className={c.type === 'num' ? 'is-num' : undefined}>
              {c.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {part.rows.map((row, r) => (
          <tr key={r}>
            {part.columns.map((c, i) => {
              const cell = row[i] ?? { text: '—' };
              if (c.type === 'carro') {
                return (
                  <td key={i}>
                    <span className="mesa-pcar">
                      <TableCar text={cell.text} />
                      {cell.sub && <small>{cell.sub}</small>}
                    </span>
                  </td>
                );
              }
              if (c.type === 'selo') return <td key={i}>{cell.tone ? <span className={`tp-badge ${SEAL_CLASS[cell.tone]}`}>{cell.text}</span> : cell.text}</td>;
              return (
                <td key={i} className={c.type === 'num' ? 'is-num' : 'is-text'}>
                  {cell.text}
                  {cell.sub && <small className="mesa-ptable__sub">{cell.sub}</small>}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Tamanho da letra do gráfico conforme a largura do cartão: 12 px na conversa normal, maior na TV. */
function useChartFont(present: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  // Sem tamanho até medir: o gráfico já nasce com a letra certa (trocar no meio da animação apaga os rótulos).
  const [size, setSize] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => {
      const w = el.clientWidth;
      if (w > 0) setSize(present ? Math.max(14, Math.round(w / 78)) : w > 1500 ? 16 : w > 1100 ? 14 : 12);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [present]);
  return [ref, size] as const;
}

/**
 * O gráfico de uma resposta, no quadro: título, legenda (a série e a meta tracejada) e o gráfico
 * do sistema, com eixos, grade e dica. O véu com o loader cobre o cartão enquanto ele é desenhado.
 */
export function Grafico({ part, present = false }: { part: IaChartPart; present?: boolean }) {
  const [plotRef, fontSize] = useChartFont(present);
  const points = useMemo(() => part.points.map((p) => ({ label: p.label, value: p.n })), [part.points]);
  // O gráfico mede o cartão antes de desenhar: até lá, o véu avisa que ele está chegando.
  const [drawing, setDrawing] = useState(true);
  useEffect(() => {
    const timer = window.setTimeout(() => setDrawing(false), 300);
    return () => window.clearTimeout(timer);
  }, []);
  const series = part.series ?? part.title;
  const metaText = part.meta !== undefined ? chartValue(part, part.meta, true) : '';
  const first = part.points[0] as IaSeriesPoint;
  const last = part.points[part.points.length - 1] as IaSeriesPoint;
  const aria = `${part.title}: de ${chartValue(part, first.n)} em ${first.label} a ${chartValue(part, last.n)} em ${last.label}` + (metaText ? `; meta de ${metaText}` : '');
  return (
    <figure className={`mesa-chart${present ? ' mesa-chart--present' : ''}`} aria-label={aria}>
      <figcaption>
        <span className="mesa-chart__title">{part.title}</span>
        <span className="mesa-chart__legend">
          <span className="mesa-chart__legend-item">
            <i className={`mesa-chart__key${part.type === 'barras' ? ' mesa-chart__key--bar' : ''}`} aria-hidden />
            {series}
          </span>
          {metaText && (
            <span className="mesa-chart__legend-item">
              <i className="mesa-chart__key mesa-chart__key--meta" aria-hidden />
              Meta {metaText}
            </span>
          )}
        </span>
      </figcaption>
      <RefreshVeil active={drawing} label="Desenhando o gráfico" delay={0} className="mesa-chart__veil">
        <div className="mesa-chart__plot" ref={plotRef}>
          {fontSize !== null && (
          <AnswerSeriesChart
            key={fontSize}
            points={points}
            kind={part.type === 'barras' ? 'bar' : 'line'}
            seriesName={series}
            target={part.meta ?? null}
            format={(v) => chartValue(part, v)}
            decimals={chartDecimals(part)}
            percent={part.unit?.trim() === '%'}
            fontSize={fontSize}
          />
          )}
        </div>
      </RefreshVeil>
      {part.note && <p className="mesa-chart__note">{part.note}</p>}
    </figure>
  );
}

/** O esqueleto do bloco ainda aberto: o console tem a forma dele (4 peças), a tabela e o gráfico a deles, os outros uma faixa. */
function Pending({ block }: { block?: string }) {
  if (block === 'simulacao') {
    return (
      <div className="ia-b-pending ia-b-pending--sim" aria-hidden>
        <span />
        <span />
        <span />
        <span />
      </div>
    );
  }
  if (block === 'tabela') {
    return (
      <div className="ia-b-pending ia-b-pending--table" aria-hidden>
        <span />
        <span />
        <span />
        <span />
      </div>
    );
  }
  if (block === 'grafico') return <div className="ia-b-pending ia-b-pending--chart" aria-hidden />;
  return <div className="ia-b-pending" aria-hidden />;
}

function Passo({ part }: { part: Extract<IaPart, { kind: 'passo' }> }) {
  return (
    <div className="ia-b-step">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M5 12h14M13 6l6 6-6 6" />
      </svg>
      <span>
        <b>Próximo passo:</b> {inlineBold(part.text)}
      </span>
    </div>
  );
}

/** Um trecho da resposta, com o atraso da cascata fixado na entrada. */
function Part({ index, live, animate, children }: { index: number; live: boolean; animate: boolean; children: (delayMs: number) => ReactNode }) {
  const [delay] = useState(() => (animate && !live ? index * 0.1 : 0));
  return (
    <div className="ia-b__part" style={{ '--ia-d': `${delay}s` } as CSSProperties}>
      {children(delay * 1000)}
    </div>
  );
}

/** Tabela ou gráfico: o que abre no quadro da Mesa de análise. */
export type IaBoardPart = IaTablePart | IaChartPart;

export const isBoardPart = (part: IaPart): part is IaBoardPart => part.kind === 'tabela' || part.kind === 'grafico';

export interface AnswerPartsProps {
  parts: IaPart[];
  live?: boolean;
  /** Desenha os trechos de texto (o renderText do painel). */
  renderText: (text: string) => ReactNode;
  /** Falso para respostas antigas que não devem animar de novo. Padrão: verdadeiro. */
  animate?: boolean;
  /**
   * Como a tabela e o gráfico aparecem fora do quadro (painel lateral): um cartão que leva à Mesa
   * de análise. Sem esta função eles são desenhados inteiros (o quadro).
   */
  renderBoard?: (part: IaBoardPart, ordinal: number, total: number) => ReactNode;
  /** Quadro: os cartões de número ficam todos na mesma linha (no painel, quatro viram duas linhas). */
  wide?: boolean;
  /** Aviso das colunas que saíram da tabela por falta de largura. */
  hiddenNote?: TabelaProps['hiddenNote'];
  className?: string;
}

/** Os trechos de uma resposta já separada (parseAnswer), na ordem recebida. */
export function AnswerParts({ parts, live = false, renderText, animate = true, renderBoard, wide = false, hiddenNote, className }: AnswerPartsProps) {
  // A base da simulação vai no fim da resposta, em letra pequena (depois do passo), como na prévia A.
  const bases = parts.flatMap((p) => (p.kind === 'simulacao' && p.base ? [p.base] : []));
  // A posição de cada tabela ou gráfico entre os da resposta: é como a Mesa de análise os abre, um a um.
  const boards = parts.filter(isBoardPart);
  return (
    <div className={`ia-b${animate ? '' : ' ia-b--still'}${className ? ` ${className}` : ''}`}>
      {parts.map((part, i) => (
        <Part key={`${i}-${part.kind}`} index={i} live={live} animate={animate}>
          {(delayMs) => {
            switch (part.kind) {
              case 'text':
                return <div className="ia-b__text">{renderText(part.text)}</div>;
              case 'numeros':
                return <Numeros part={part} delayMs={delayMs} animate={animate} wide={wide} />;
              case 'barras':
                return <Barras part={part} />;
              case 'serie':
                return <Serie part={part} />;
              case 'simulacao':
                return <Simulacao part={part} />;
              case 'passo':
                return <Passo part={part} />;
              case 'tabela':
                return renderBoard ? renderBoard(part, boards.indexOf(part), boards.length) : <Tabela part={part} hiddenNote={hiddenNote} />;
              case 'grafico':
                return renderBoard ? renderBoard(part, boards.indexOf(part), boards.length) : <Grafico part={part} />;
              default:
                return <Pending block={part.block} />;
            }
          }}
        </Part>
      ))}
      {bases.map((b, i) => (
        <Part key={`base-${i}`} index={parts.length + i} live={live} animate={animate}>
          {() => <WhatIfBasis className="ia-b-sim-basis">{b}</WhatIfBasis>}
        </Part>
      ))}
    </div>
  );
}

export interface AnswerBodyProps extends Omit<AnswerPartsProps, 'parts'> {
  text: string;
}

/** O corpo da resposta: texto e blocos. As perguntas de continuação ficam fora (parseAnswer().questions). */
export function AnswerBody({ text, live = false, ...rest }: AnswerBodyProps) {
  const { parts } = parseAnswer(text, { live });
  return <AnswerParts parts={parts} live={live} {...rest} />;
}
