/**
 * Blocos da resposta da ia.Transppass.
 *
 * A resposta continua texto; trechos cercados por crases triplas com nome
 * (numeros, barras, serie, simulacao, passo, perguntas) viram desenho. Durante a
 * escrita ao vivo, um bloco ainda aberto vira um esqueleto discreto, nunca o texto cru.
 * Referência visual: protótipo do painel aprovado em 14/12/2026; o bloco simulacao
 * é o console antes × depois do simulador "e se" (prévia A, aprovada em 28/12/2026).
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { WhatIfBasis, WhatIfConsole, type WhatIfTile } from '@/components/simulations';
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

export type IaPart =
  | { kind: 'text'; text: string }
  | { kind: 'numeros'; rows: IaNumberRow[] }
  | { kind: 'barras'; title?: string; legend?: string; rows: IaBarRow[] }
  | { kind: 'serie'; title?: string; meta?: number; points: IaSeriesPoint[] }
  | { kind: 'simulacao'; title?: string; legend?: string; base?: string; rows: IaSimRow[] }
  | { kind: 'passo'; text: string }
  | { kind: 'pending'; block?: string };

export interface IaParsedAnswer {
  parts: IaPart[];
  questions: string[];
}

type BlockName = 'numeros' | 'barras' | 'serie' | 'simulacao' | 'passo' | 'perguntas';

const BLOCK_NAMES: readonly BlockName[] = ['numeros', 'barras', 'serie', 'simulacao', 'passo', 'perguntas'];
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

function Numeros({ part, delayMs, animate }: { part: Extract<IaPart, { kind: 'numeros' }>; delayMs: number; animate: boolean }) {
  return (
    <div className={`ia-b-nums${part.rows.some((r) => r.delta) ? ' ia-b-nums--delta' : ''}`} style={{ '--ia-n': part.rows.length === 4 ? 2 : part.rows.length } as CSSProperties}>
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

/** O esqueleto do bloco ainda aberto: o console tem a forma dele (4 peças), os outros uma faixa. */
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

export interface AnswerBodyProps {
  text: string;
  live?: boolean;
  /** Desenha os trechos de texto (o renderText do painel). */
  renderText: (text: string) => ReactNode;
  /** Falso para respostas antigas que não devem animar de novo. Padrão: verdadeiro. */
  animate?: boolean;
}

/** O corpo da resposta: texto e blocos. As perguntas de continuação ficam fora (parseAnswer().questions). */
export function AnswerBody({ text, live = false, renderText, animate = true }: AnswerBodyProps) {
  const { parts } = parseAnswer(text, { live });
  // A base da simulação vai no fim da resposta, em letra pequena (depois do passo), como na prévia A.
  const bases = parts.flatMap((p) => (p.kind === 'simulacao' && p.base ? [p.base] : []));
  return (
    <div className={`ia-b${animate ? '' : ' ia-b--still'}`}>
      {parts.map((part, i) => (
        <Part key={`${i}-${part.kind}`} index={i} live={live} animate={animate}>
          {(delayMs) => {
            switch (part.kind) {
              case 'text':
                return <div className="ia-b__text">{renderText(part.text)}</div>;
              case 'numeros':
                return <Numeros part={part} delayMs={delayMs} animate={animate} />;
              case 'barras':
                return <Barras part={part} />;
              case 'serie':
                return <Serie part={part} />;
              case 'simulacao':
                return <Simulacao part={part} />;
              case 'passo':
                return <Passo part={part} />;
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
