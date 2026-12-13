import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Area,
  AreaChart,
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  LabelList,
  Line,
  Pie,
  PieChart,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  DOWNTIME_CAUSE_LABELS,
  type AvailabilityDayPoint,
  type DowntimeByCause,
  type HourAvailability,
  type MetricHistoryPoint,
  type MetricKey,
  type DayCount,
  type MkbfSeriesPoint,
  type PreventiveBurndownMonth,
  type PreventiveBurndownPoint,
  type WidgetBucket,
  type WidgetSeries,
  type WidgetUnit,
} from '@app/shared';
import { formatMinutes, formatNumber } from '@/lib/format';
import { canHover, useChartZoom } from './use-chart-zoom';
import { ZoomTools } from './chart-zoom';
import { CHART_ANIM } from './chart-anim';

/**
 * Gráficos do dashboard sobre Recharts.
 *
 * Cor sempre por variável CSS do kit, nunca literal — o tema troca sem
 * re-render. Cada gráfico tem tooltip próprio porque o padrão do Recharts é
 * branco fixo e quebra no escuro.
 */

const MONTHS_PT = [
  'jan',
  'fev',
  'mar',
  'abr',
  'mai',
  'jun',
  'jul',
  'ago',
  'set',
  'out',
  'nov',
  'dez',
];

function monthLabel(iso: string): string {
  const d = new Date(iso);
  return `${MONTHS_PT[d.getMonth()]}/${String(d.getFullYear()).slice(2)}`;
}

// --- Tooltip -----------------------------------------------------------------

interface TipRow {
  label: string;
  value: string;
  color?: string;
}

function Tip({ title, rows, children }: { title: string; rows: TipRow[]; children?: ReactNode }) {
  return (
    <div className="chart-tip">
      <div className="chart-tip__label">{title}</div>
      {rows.map((r) => (
        <div key={r.label} className="chart-tip__row">
          <span>
            {r.color && <i className="chart-tip__swatch" style={{ background: r.color }} />}
            {r.label}
          </span>
          <b>{r.value}</b>
        </div>
      ))}
      {children}
    </div>
  );
}

const TIP_GAP = 16;
const TIP_EDGE = 8;

/**
 * Tooltip grande (uma lista por ponto): sai do gráfico e flutua sobre a
 * página, ao lado do cursor, sem passar da borda da tela. O do Recharts fica
 * preso ao cartão e cortaria a lista. `x` e `y` são a posição que o Recharts
 * dá, dentro do gráfico; a âncora acha o gráfico na tela.
 *
 * `pinned`: a dica fixada pelo clique no ponto. Para de seguir o mouse, aceita
 * clique (os carros viram link) e fecha no X, no Esc, num clique fora ou ao rolar a página.
 */
function FloatingTip({ x, y, pinned, onClose, children }: { x: number; y: number; pinned?: boolean; onClose?: () => void; children: ReactNode }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    const a = anchor.current;
    const chart = a?.closest('.recharts-wrapper') ?? a?.closest('.chart')?.querySelector('.recharts-wrapper');
    if (!el || !chart) return;
    const place = () => {
      const c = chart.getBoundingClientRect();
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const cx = c.left + x;
      let left = cx + TIP_GAP;
      if (left + w > vw - TIP_EDGE) left = cx - TIP_GAP - w;
      left = Math.max(TIP_EDGE, Math.min(left, vw - TIP_EDGE - w));
      const top = Math.max(TIP_EDGE, Math.min(c.top + y - h / 2, vh - TIP_EDGE - h));
      setPos((p) => (p && p.left === left && p.top === top ? p : { left, top }));
    };
    place();
    // A lista chega depois do tooltip abrir: o tamanho muda e a posição acompanha.
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [x, y]);
  useEffect(() => {
    if (!pinned || !onClose) return;
    const inside = (t: EventTarget | null) => t instanceof Node && !!box.current?.contains(t);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const onDown = (e: PointerEvent) => !inside(e.target) && onClose();
    const onScroll = (e: Event) => !inside(e.target) && onClose();
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onClose);
    };
  }, [pinned, onClose]);
  return (
    <>
      <span ref={anchor} hidden />
      {createPortal(
        <div
          ref={box}
          className={`chart-float${pinned ? ' is-pinned' : ''}`}
          role={pinned ? 'dialog' : undefined}
          style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: 'hidden' }}
        >
          {pinned && onClose && (
            <button type="button" className="chart-float__close" onClick={onClose} aria-label="Fechar" title="Fechar (Esc)">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          )}
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}

/** O que a lista da dica precisa saber: se está fixada (carros clicáveis) e como fechar. */
export interface TipEventsCtx {
  pinned: boolean;
  close: () => void;
}

/**
 * Dica fixada pelo clique no ponto. Passando o mouse, a dica segue o cursor e não dá para clicar
 * nela; o clique no ponto a prende no lugar para o usuário escolher o carro. Sem lista na dica
 * (toque, ou lista desligada), o clique segue para `fallback`.
 */
function usePinnedTip(enabled: boolean) {
  const [pin, setPin] = useState<{ key: string; x: number; y: number } | null>(null);
  const last = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!enabled) setPin(null);
  }, [enabled]);
  const close = useRef(() => setPin(null)).current;
  return {
    pin: enabled ? pin : null,
    close,
    /** Guarda onde o cursor está (o Recharts só dá a posição no tooltip). */
    track: (c: { x?: number; y?: number } | undefined) => {
      if (c && c.x !== undefined && c.y !== undefined) last.current = { x: c.x, y: c.y };
    },
    pinAt: (key: string) => {
      const c = last.current;
      if (c) setPin((p) => (p?.key === key ? null : { key, x: c.x, y: c.y }));
    },
  };
}

const WEEKDAYS_PT = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
/** "qua, 18/11": no dia a dia da garagem o dia da semana explica metade do número. */
function weekdayLabel(iso: string): string {
  const wd = new Date(`${iso}T12:00:00Z`).getUTCDay();
  return `${WEEKDAYS_PT[wd]}, ${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
}

// --- Legenda curta acima do gráfico -----------------------------------------

function Legend({
  items,
  note,
  tools,
}: {
  items: { kind: 'line' | 'dash' | 'bar' | 'area' | 'hatch'; color: string; label: string }[];
  note?: ReactNode;
  tools?: ReactNode;
}) {
  return (
    <div className="chart__legend">
      {items.map((it) => (
        <span key={it.label} className="chart__legend-item">
          <i
            className={`chart__key chart__key--${it.kind}`}
            style={{ '--key-color': it.color } as CSSProperties}
          />
          {it.label}
        </span>
      ))}
      {note && <span className="chart__legend-note">{note}</span>}
      {tools && <span className="chart__legend-tools">{tools}</span>}
    </div>
  );
}

function niceStep(span: number): number {
  const raw = span / 4;
  const mag = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  const norm = raw / mag;
  const f = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  return f * mag;
}

// --- MKBF por mês ----------------------------------------------------------

/** Um dia só, hora a hora: barras de quebras por hora; o MKBF do dia fica na legenda. */
export function MkbfHourChart({
  points,
  dayTotal,
}: {
  points: MkbfSeriesPoint[];
  dayTotal: { kmTraveled: number; unscheduledReturns: number; mkbf: number | null } | null;
}) {
  const rows = points.map((p) => ({ ...p, label: `${p.key}h` }));
  const max = Math.max(1, ...rows.map((r) => r.unscheduledReturns));
  return (
    <div className="chart chart--fill">
      <Legend
        items={[{ kind: 'bar', color: 'var(--chart-1)', label: 'quebras na hora' }]}
        note={
          dayTotal ? (
            <>
              MKBF do dia{' '}
              <b>{dayTotal.mkbf === null ? '—' : `${formatNumber(dayTotal.mkbf)} km`}</b> ·{' '}
              {formatNumber(dayTotal.kmTraveled)} km ÷ {dayTotal.unscheduledReturns} quebras
            </>
          ) : undefined
        }
      />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 12, right: 12, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} interval={2} />
          <YAxis
            axisLine={false}
            tickLine={false}
            width={36}
            allowDecimals={false}
            domain={[0, Math.max(2, max)]}
          />
          <Tooltip
            cursor={{ fill: 'var(--color-surface-hover)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              return (
                <Tip
                  title={`faixa ${p.label}`}
                  rows={[
                    {
                      label: 'Quebras',
                      value: String(p.unscheduledReturns),
                      color: 'var(--chart-1)',
                    },
                    ...(p.kmTraveled > 0
                      ? [{ label: 'Km lidos', value: formatNumber(p.kmTraveled) }]
                      : []),
                  ]}
                />
              );
            }}
          />
          <Bar
            dataKey="unscheduledReturns"
            fill="var(--chart-1)"
            radius={[4, 4, 0, 0]}
            {...CHART_ANIM}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

export function MkbfTrendChart({
  points,
  bucket,
  target,
  events,
  onPick,
}: {
  points: MkbfSeriesPoint[];
  bucket: 'day' | 'month';
  /** Meta do MKBF (km): entra na dica, com o ponto comparado a ela. */
  target?: number;
  /** O que entra na dica do ponto, abaixo dos números: os carros que quebraram (dia AAAA-MM-DD ou mês AAAA-MM). */
  events?: (key: string, ctx: TipEventsCtx) => ReactNode;
  /** Clique no ponto sem lista na dica (toque): abre os eventos daquele dia ou mês. Com a lista, o clique fixa a dica. */
  onPick?: (key: string) => void;
}) {
  const tip = usePinnedTip(!!events);
  // Por mês, cada ponto é o MKBF do mês; por dia, a linha é o acumulado do período (o do dia fica no tooltip).
  const all = points.map((p) => ({
    ...p,
    month: p.key,
    label:
      bucket === 'month'
        ? monthLabel(`${p.key}-01T12:00:00`)
        : `${p.key.slice(8, 10)}/${p.key.slice(5, 7)}`,
    y: bucket === 'month' ? p.mkbf : p.mkbfToDate,
  }));
  // Zoom por mês: arrastar sobre o gráfico ou as lupas; mínimo de dois meses.
  const zoom = useChartZoom({
    prefKey: 'dash.zoom.mkbf',
    rows: all,
    keyOf: (r) => r.month,
    min: 2,
    onPick: events ? (r) => tip.pinAt(r.month) : onPick ? (r) => onPick(r.month) : undefined,
  });
  const rows = zoom.visible;
  const valid = rows.filter((r) => r.y !== null).map((r) => r.y as number);
  const avg =
    bucket === 'month' && valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;

  // Eixo apertado no intervalo real: a variação entre meses é o que importa,
  // não a distância até zero.
  const min = valid.length ? Math.min(...valid) : 0;
  const max = valid.length ? Math.max(...valid) : 1;
  const step = niceStep(Math.max(max - min, 1) * 1.6);
  const lo = Math.max(0, Math.floor((min - step) / step) * step);
  const hi = Math.ceil((max + step * 0.6) / step) * step;
  const ticks: number[] = [];
  for (let v = lo; v <= hi + 0.001; v += step) ticks.push(Math.round(v));

  const first = rows[0];
  const last = rows[rows.length - 1];
  const pointTip = (p: (typeof all)[number]) => {
    const km = (v: number | null) => (v === null ? '—' : `${formatNumber(v)} km`);
    // Por dia a linha é o acumulado: a dica diz os dois, com nome, para o número não contradizer a linha.
    const tipRows: TipRow[] =
      bucket === 'day'
        ? [
            { label: 'MKBF do dia', value: km(p.mkbf) },
            { label: 'Acumulado no período', value: km(p.mkbfToDate), color: 'var(--chart-1)' },
          ]
        : [{ label: 'MKBF do mês', value: km(p.mkbf), color: 'var(--chart-1)' }];
    if (target !== undefined) tipRows.push({ label: 'Meta', value: `${formatNumber(target)} km` });
    tipRows.push({ label: 'Km rodados', value: formatNumber(p.kmTraveled) }, { label: 'Quebras', value: String(p.unscheduledReturns) });
    const title = bucket === 'day' ? weekdayLabel(p.month) : p.label;
    return { title, tipRows };
  };
  const pinned = tip.pin && events ? all.find((r) => r.month === tip.pin!.key) : undefined;
  const pinTip = pinned ? pointTip(pinned) : null;
  return (
    <div className="chart chart--fill chart--zoomable">
      {pinned && pinTip && tip.pin && events && (
        <FloatingTip x={tip.pin.x} y={tip.pin.y} pinned onClose={tip.close}>
          <Tip title={pinTip.title} rows={pinTip.tipRows}>
            {events(pinned.month, { pinned: true, close: tip.close })}
          </Tip>
        </FloatingTip>
      )}
      <Legend
        items={[
          {
            kind: 'area',
            color: 'var(--chart-1)',
            label: bucket === 'month' ? 'MKBF do mês' : 'MKBF acumulado no período',
          },
          ...(avg !== null
            ? [
                {
                  kind: 'dash' as const,
                  color: 'var(--color-text-muted)',
                  label: `média do período ${formatNumber(Math.round(avg))} km`,
                },
              ]
            : []),
        ]}
        tools={
          <ZoomTools
            zoom={zoom}
            rangeLabel={first && last ? `${first.label} – ${last.label}` : ''}
          />
        }
      />
      <ResponsiveContainer>
        <AreaChart
          data={rows}
          margin={{ top: 18, right: 16, left: 0, bottom: 0 }}
          {...zoom.chartProps}
        >
          <defs>
            <linearGradient id="mkbfFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--chart-1)" stopOpacity={0.26} />
              <stop offset="100%" stopColor="var(--chart-1)" stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="label"
            axisLine={false}
            tickLine={false}
            padding={{ left: 18, right: 18 }}
          />
          <YAxis
            axisLine={false}
            tickLine={false}
            width={52}
            domain={[lo, hi]}
            ticks={ticks}
            tickFormatter={(v: number) => formatNumber(v)}
          />
          {avg !== null && <ReferenceLine y={avg} />}
          {zoom.drag && rows[zoom.drag.a] && rows[zoom.drag.b] && (
            <ReferenceArea
              x1={rows[zoom.drag.a]!.label}
              x2={rows[zoom.drag.b]!.label}
              fill="var(--color-text-muted)"
              fillOpacity={0.12}
              stroke="var(--color-text-muted)"
              strokeOpacity={0.5}
            />
          )}
          <Tooltip
            cursor={{ stroke: 'var(--color-border-strong)' }}
            content={({ active, payload, coordinate }) => {
              tip.track(coordinate);
              if (!active || !payload?.length || tip.pin) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              const { title, tipRows } = pointTip(p);
              const dragging = zoom.drag !== null && zoom.drag.a !== zoom.drag.b;
              if (!events || dragging || !coordinate) return <Tip title={title} rows={tipRows} />;
              return (
                <FloatingTip x={coordinate.x} y={coordinate.y}>
                  <Tip title={title} rows={tipRows}>
                    {events(p.month, { pinned: false, close: tip.close })}
                  </Tip>
                </FloatingTip>
              );
            }}
          />
          <Area
            type="monotone"
            dataKey="y"
            stroke="var(--chart-1)"
            strokeWidth={2.4}
            fill="url(#mkbfFill)"
            connectNulls={false}
            dot={{ r: 3.5, fill: 'var(--chart-1)', stroke: 'var(--color-surface)', strokeWidth: 2 }}
            activeDot={{
              r: 5.5,
              fill: 'var(--chart-1)',
              stroke: 'var(--color-surface)',
              strokeWidth: 2,
            }}
            {...CHART_ANIM}
          >
            <LabelList
              dataKey="y"
              content={({ x, y, value, index }) => {
                // Só o último mês leva o número: é o que o gestor lê de longe.
                if (
                  index !== rows.length - 1 ||
                  value === null ||
                  value === undefined ||
                  x === undefined ||
                  y === undefined
                )
                  return null;
                return (
                  <text
                    x={Number(x)}
                    y={Number(y) - 12}
                    textAnchor="end"
                    className="chart__endlabel"
                  >
                    {formatNumber(Number(value))} km
                  </text>
                );
              }}
            />
          </Area>
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Disponibilidade dia a dia -----------------------------------------------

/**
 * Vários dias: a disponibilidade operacional de cada dia, a frota apta na saída e a meta; zoom por dia.
 * Com `events`, o tooltip do dia leva junto o que derrubou o número (os carros
 * indisponíveis) e flutua sobre a página; clicar no dia chama `onPickDay`.
 */
export function AvailabilityByDayChart({
  data,
  target = 0.85,
  events,
  onPickDay,
}: {
  data: AvailabilityDayPoint[];
  target?: number;
  /** O que entra no tooltip do dia, abaixo dos números (data ISO). */
  events?: (date: string, ctx: TipEventsCtx) => ReactNode;
  onPickDay?: (date: string) => void;
}) {
  const tip = usePinnedTip(!!events);
  const all = data.map((d) => ({
    key: d.date,
    label: `${d.date.slice(8, 10)}/${d.date.slice(5, 7)}`,
    pct: Math.round(d.rate * 1000) / 10,
    ready: Math.round(d.ready * 1000) / 10,
  }));
  const zoom = useChartZoom({
    prefKey: 'dash.zoom.availabilityDays',
    rows: all,
    keyOf: (r) => r.key,
    min: 3,
    // Com a lista na dica, o clique prende a dica no dia; sem ela, abre os carros direto.
    onPick: events ? (r) => tip.pinAt(r.key) : onPickDay ? (r) => onPickDay(r.key) : undefined,
  });
  const rows = zoom.visible;
  const targetPct = Math.round(target * 100);
  const minPct = rows.length ? Math.min(...rows.map((r) => r.pct)) : 0;
  const minShown = rows.length ? Math.min(minPct, ...rows.map((r) => r.ready)) : 0;
  const lo = Math.max(0, Math.floor(Math.min(minShown - 2, targetPct - 3) / 5) * 5);
  const ticks: number[] = [];
  for (let v = lo; v <= 100; v += 5) ticks.push(v);
  const belowTarget = minPct < targetPct;
  const color = belowTarget ? 'var(--chart-5)' : 'var(--chart-4)';
  const avg = rows.length ? rows.reduce((a, r) => a + r.pct, 0) / rows.length : null;
  const worst = rows.length ? rows.reduce((a, b) => (b.pct < a.pct ? b : a)) : null;
  const tickEvery = rows.length > 40 ? 6 : rows.length > 20 ? 3 : rows.length > 10 ? 1 : 0;
  const dayTipRows = (p: (typeof all)[number]): TipRow[] => [
    { label: 'Operacional', value: `${p.pct.toLocaleString('pt-BR')}%`, color },
    { label: 'Apta na saída', value: `${p.ready.toLocaleString('pt-BR')}%`, color: 'var(--chart-2)' },
    { label: 'Meta', value: `${targetPct}%` },
  ];
  const pinned = tip.pin && events ? all.find((r) => r.key === tip.pin!.key) : undefined;
  return (
    <div className="chart chart--fill chart--zoomable">
      {pinned && tip.pin && events && (
        <FloatingTip x={tip.pin.x} y={tip.pin.y} pinned onClose={tip.close}>
          <Tip title={weekdayLabel(pinned.key)} rows={dayTipRows(pinned)}>
            {events(pinned.key, { pinned: true, close: tip.close })}
          </Tip>
        </FloatingTip>
      )}
      <Legend
        items={[
          { kind: 'area', color, label: 'operacional' },
          { kind: 'line', color: 'var(--chart-2)', label: 'apta na saída' },
          { kind: 'dash', color: 'var(--color-text-muted)', label: `meta ${targetPct}%` },
        ]}
        note={
          worst && avg !== null ? (
            <>
              média <b>{avg.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%</b> · pior dia <b>{worst.label}</b> · {worst.pct.toLocaleString('pt-BR')}%
            </>
          ) : undefined
        }
        tools={<ZoomTools zoom={zoom} rangeLabel={rows.length ? `${rows[0]!.label} – ${rows[rows.length - 1]!.label}` : ''} />}
      />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 12, right: 12, left: 0, bottom: 0 }} {...zoom.chartProps}>
          <defs>
            <linearGradient id="availDayFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.26} />
              <stop offset="100%" stopColor={color} stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} interval={tickEvery} />
          <YAxis axisLine={false} tickLine={false} width={44} domain={[lo, 100]} ticks={ticks} tickFormatter={(v: number) => `${v}%`} />
          <ReferenceLine y={targetPct} />
          {zoom.drag && rows[zoom.drag.a] && rows[zoom.drag.b] && (
            <ReferenceArea x1={rows[zoom.drag.a]!.label} x2={rows[zoom.drag.b]!.label} fill="var(--color-text-muted)" fillOpacity={0.12} stroke="var(--color-text-muted)" strokeOpacity={0.5} />
          )}
          <Tooltip
            cursor={{ stroke: 'var(--color-border-strong)' }}
            content={({ active, payload, coordinate }) => {
              tip.track(coordinate);
              // Dica fixada: a do mouse some, para não cobrir a que o usuário está lendo.
              if (!active || !payload?.length || tip.pin) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              // Arrastando para aproximar, a lista só atrapalha: fica o tooltip curto.
              const dragging = zoom.drag !== null && zoom.drag.a !== zoom.drag.b;
              if (!events || dragging || !coordinate) return <Tip title={p.label} rows={dayTipRows(p)} />;
              return (
                <FloatingTip x={coordinate.x} y={coordinate.y}>
                  <Tip title={weekdayLabel(p.key)} rows={dayTipRows(p)}>
                    {events(p.key, { pinned: false, close: tip.close })}
                  </Tip>
                </FloatingTip>
              );
            }}
          />
          <Area type="monotone" dataKey="pct" stroke={color} strokeWidth={2.4} fill="url(#availDayFill)" dot={rows.length <= 31 ? { r: 3, fill: color, stroke: 'var(--color-surface)', strokeWidth: 2 } : false} activeDot={{ r: 5, fill: color, stroke: 'var(--color-surface)', strokeWidth: 2 }} {...CHART_ANIM} />
          <Line type="monotone" dataKey="ready" stroke="var(--chart-2)" strokeWidth={1.8} strokeOpacity={0.8} dot={false} activeDot={{ r: 4, fill: 'var(--chart-2)', stroke: 'var(--color-surface)', strokeWidth: 2 }} {...CHART_ANIM} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Disponibilidade por faixa horária --------------------------------------

export function AvailabilityByHourChart({
  data,
  target = 0.85,
  days = 7,
  dayLabel = 'hoje',
  events,
  onPick,
}: {
  data: HourAvailability[];
  target?: number;
  /** Dias da média, para a legenda. */
  days?: number;
  /** Nome da curva do dia ("hoje", "21/11"); nulo quando só há média. */
  dayLabel?: string | null;
  /** O que entra no tooltip da faixa, abaixo dos números (hora de 0 a 23). */
  events?: (hour: number, ctx: TipEventsCtx) => ReactNode;
  onPick?: () => void;
}) {
  const tip = usePinnedTip(!!events);
  const all = data.map((d) => ({
    hour: `${String(d.hour).padStart(2, '0')}h`,
    key: String(d.hour),
    pct: d.rate === null ? null : Math.round(d.rate * 1000) / 10,
    today: d.today === null ? null : Math.round(d.today * 1000) / 10,
  }));
  // Zoom por faixa horária: arrastar sobre o gráfico ou as lupas; mínimo de três faixas.
  const zoom = useChartZoom({
    prefKey: 'dash.zoom.availability',
    rows: all,
    keyOf: (r) => r.key,
    min: 3,
    onPick: events ? (r) => tip.pinAt(r.key) : onPick ? () => onPick() : undefined,
  });
  const rows = zoom.visible;
  const todays = rows.filter((r) => r.today !== null);
  const pcts = rows.flatMap((r) => [r.pct, r.today]).filter((v): v is number => v !== null);
  const minPct = pcts.length ? Math.min(...pcts) : 0;
  const worst = todays.length
    ? todays.reduce((a, b) => ((b.today as number) < (a.today as number) ? b : a))
    : null;
  const targetPct = Math.round(target * 100);
  // Janela do eixo: do que couber abaixo da meta e do pior ponto até 100%.
  const lo = Math.max(0, Math.floor(Math.min(minPct - 2, targetPct - 3) / 5) * 5);
  const ticks: number[] = [];
  for (let v = lo; v <= 100; v += 5) ticks.push(v);
  const belowTarget = minPct < targetPct;
  const color = belowTarget ? 'var(--chart-5)' : 'var(--chart-4)';

  const tickEvery = rows.length > 12 ? 2 : rows.length > 8 ? 1 : 0;
  const hourTipRows = (p: (typeof all)[number]): TipRow[] => [
    {
      label: dayLabel ? dayLabel.charAt(0).toUpperCase() + dayLabel.slice(1) : 'Dia',
      value: p.today === null ? '—' : `${p.today.toLocaleString('pt-BR')}%`,
      color,
    },
    {
      label: `Média ${days} dias`,
      value: p.pct === null ? '—' : `${p.pct.toLocaleString('pt-BR')}%`,
      color: 'var(--chart-2)',
    },
    { label: 'Meta', value: `${targetPct}%` },
  ];
  const pinned = tip.pin && events ? all.find((r) => r.key === tip.pin!.key) : undefined;
  return (
    <div className="chart chart--fill chart--zoomable">
      {pinned && tip.pin && events && (
        <FloatingTip x={tip.pin.x} y={tip.pin.y} pinned onClose={tip.close}>
          <Tip title={`faixa ${pinned.hour}`} rows={hourTipRows(pinned)}>
            {events(Number(pinned.key), { pinned: true, close: tip.close })}
          </Tip>
        </FloatingTip>
      )}
      <Legend
        items={[
          ...(dayLabel ? [{ kind: 'area' as const, color, label: dayLabel }] : []),
          { kind: 'line', color: 'var(--chart-2)', label: `média ${days} dias` },
          { kind: 'dash', color: 'var(--color-text-muted)', label: `meta ${targetPct}%` },
        ]}
        note={
          worst && dayLabel ? (
            <>
              pior faixa de {dayLabel} <b>{worst.hour}</b> ·{' '}
              {(worst.today as number).toLocaleString('pt-BR')}%
            </>
          ) : undefined
        }
        tools={
          <ZoomTools
            zoom={zoom}
            rangeLabel={rows.length ? `${rows[0]!.hour} – ${rows[rows.length - 1]!.hour}` : ''}
          />
        }
      />
      <ResponsiveContainer>
        <ComposedChart
          data={rows}
          margin={{ top: 12, right: 12, left: 0, bottom: 0 }}
          {...zoom.chartProps}
        >
          <defs>
            <linearGradient id="availFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.26} />
              <stop offset="100%" stopColor={color} stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="hour" axisLine={false} tickLine={false} interval={tickEvery} />
          <YAxis
            axisLine={false}
            tickLine={false}
            width={44}
            domain={[lo, 100]}
            ticks={ticks}
            tickFormatter={(v: number) => `${v}%`}
          />
          <ReferenceLine y={targetPct} />
          {zoom.drag && rows[zoom.drag.a] && rows[zoom.drag.b] && (
            <ReferenceArea
              x1={rows[zoom.drag.a]!.hour}
              x2={rows[zoom.drag.b]!.hour}
              fill="var(--color-text-muted)"
              fillOpacity={0.12}
              stroke="var(--color-text-muted)"
              strokeOpacity={0.5}
            />
          )}
          <Tooltip
            cursor={{ stroke: 'var(--color-border-strong)' }}
            content={({ active, payload, coordinate }) => {
              tip.track(coordinate);
              if (!active || !payload?.length || tip.pin) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              const dragging = zoom.drag !== null && zoom.drag.a !== zoom.drag.b;
              if (!events || dragging || !coordinate) return <Tip title={`faixa ${p.hour}`} rows={hourTipRows(p)} />;
              return (
                <FloatingTip x={coordinate.x} y={coordinate.y}>
                  <Tip title={`faixa ${p.hour}`} rows={hourTipRows(p)}>
                    {events(Number(p.key), { pinned: false, close: tip.close })}
                  </Tip>
                </FloatingTip>
              );
            }}
          />
          <Area
            type="monotone"
            dataKey="today"
            stroke={color}
            strokeWidth={2.4}
            fill="url(#availFill)"
            connectNulls={false}
            dot={false}
            activeDot={{ r: 5, fill: color, stroke: 'var(--color-surface)', strokeWidth: 2 }}
            {...CHART_ANIM}
          />
          <Line
            type="monotone"
            dataKey="pct"
            stroke="var(--chart-2)"
            strokeWidth={1.8}
            strokeOpacity={0.8}
            dot={false}
            activeDot={{
              r: 4,
              fill: 'var(--chart-2)',
              stroke: 'var(--color-surface)',
              strokeWidth: 2,
            }}
            {...CHART_ANIM}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Eventos por dia -------------------------------------------------------

export function EventsPerDayChart({
  data,
  bucket = 'day',
}: {
  data: DayCount[];
  bucket?: 'hour' | 'day' | 'week';
}) {
  // Barras = quebras do dia (da semana, da hora); linha = média móvel de 7 dias (4 semanas, 3 horas), que tira o ruído.
  const win = bucket === 'week' ? 4 : bucket === 'hour' ? 3 : 7;
  const rows = data.map((d, i) => {
    const dt = new Date(bucket === 'hour' ? `${d.date.slice(0, 10)}T12:00:00` : `${d.date}T12:00:00`);
    const slice = data.slice(Math.max(0, i - (win - 1)), i + 1);
    const avg = Math.round((slice.reduce((s, x) => s + x.count, 0) / slice.length) * 10) / 10;
    return {
      ...d,
      avg,
      label: bucket === 'hour' ? `${d.date.slice(11, 13)}h` : `${String(dt.getDate()).padStart(2, '0')}/${String(dt.getMonth() + 1).padStart(2, '0')}`,
    };
  });
  const last = rows[rows.length - 1];
  const total = rows.reduce((s, r) => s + r.count, 0);
  const unit = bucket === 'week' ? 'semana' : bucket === 'hour' ? 'hora' : 'dia';
  const tick = Math.max(0, Math.ceil(rows.length / 7) - 1);

  return (
    <div className="chart chart--fill">
      <Legend
        items={[
          { kind: 'bar', color: 'var(--chart-3)', label: `quebras na ${unit}` },
          {
            kind: 'line',
            color: 'var(--chart-1)',
            label: bucket === 'week' ? 'média de 4 semanas' : bucket === 'hour' ? 'média de 3 horas' : 'média de 7 dias',
          },
        ]}
        note={
          last ? (
            <>
              {bucket === 'hour' ? 'total do dia' : bucket === 'week' ? 'semana atual' : 'último dia'}{' '}
              <b>{bucket === 'hour' ? formatNumber(total) : last.count}</b>
              {bucket === 'hour' ? '' : ` · período ${formatNumber(total)}`}
            </>
          ) : undefined
        }
      />
      <ResponsiveContainer>
        <ComposedChart
          data={rows}
          margin={{ top: 16, right: 12, left: 0, bottom: 0 }}
          barCategoryGap="35%"
        >
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} interval={tick} />
          <YAxis axisLine={false} tickLine={false} width={30} allowDecimals={false} />
          <Tooltip
            cursor={{ fill: 'var(--color-surface-hover)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              return (
                <Tip
                  title={bucket === 'week' ? `semana de ${p.label}` : p.label}
                  rows={[
                    { label: 'Quebras', value: String(p.count), color: 'var(--chart-3)' },
                    {
                      label: bucket === 'week' ? 'Média 4 semanas' : 'Média 7 dias',
                      value: p.avg.toLocaleString('pt-BR'),
                      color: 'var(--chart-1)',
                    },
                  ]}
                />
              );
            }}
          />
          <Bar dataKey="count" radius={[4, 4, 0, 0]} {...CHART_ANIM}>
            {rows.map((r, i) => (
              <Cell
                key={r.date}
                fill="var(--chart-3)"
                fillOpacity={i === rows.length - 1 ? 1 : 0.5}
              />
            ))}
            <LabelList
              dataKey="count"
              content={({ x, y, width, value, index }) => {
                if (
                  index !== rows.length - 1 ||
                  x === undefined ||
                  y === undefined ||
                  width === undefined
                )
                  return null;
                return (
                  <text
                    x={Number(x) + Number(width) / 2}
                    y={Number(y) - 6}
                    textAnchor="middle"
                    className="chart__endlabel"
                  >
                    {String(value)}
                  </text>
                );
              }}
            />
          </Bar>
          <Line
            type="monotone"
            dataKey="avg"
            stroke="var(--chart-1)"
            strokeWidth={2.2}
            dot={false}
            activeDot={{
              r: 4,
              fill: 'var(--chart-1)',
              stroke: 'var(--color-surface)',
              strokeWidth: 2,
            }}
            {...CHART_ANIM}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Burndown das preventivas ------------------------------------------------

/**
 * Preventivas do mês, dia a dia: a linha "Ideal" (tracejada) desce do total
 * planejado a zero no último dia; "Faltam" (laranja) é o que ainda falta
 * executar e para em hoje; as barras discretas são as executadas no dia, num
 * eixo próprio escondido (ocupam o terço de baixo, para não competir com as
 * linhas; o número exato está no tooltip).
 */
export function PreventiveBurndownChart({
  points,
  asOf,
  labels,
}: {
  points: PreventiveBurndownPoint[];
  asOf: string;
  /** axisLeft/axisDay: o nome de cada eixo (o da esquerda é o acumulado, o da direita, o do dia). */
  labels: { ideal: string; remaining: string; plannedDay: string; executedDay: string; due: string; axisLeft?: string; axisDay?: string };
}) {
  // Planejadas no dia: as janelas que vencem naquele dia (a diferença do acumulado).
  const rows = points.map((p, i) => ({ ...p, label: p.day.slice(8, 10), plannedDay: p.dueCumulative - (i > 0 ? points[i - 1]!.dueCumulative : 0) }));
  const lastIdx = rows.reduce((acc, r, i) => (r.remaining !== null ? i : acc), -1);
  const last = lastIdx >= 0 ? rows[lastIdx] : undefined;
  const maxDay = rows.reduce((m, r) => Math.max(m, r.executedDay, r.plannedDay), 0);
  const today = rows.find((r) => r.day === asOf && r.day !== rows[rows.length - 1]?.day);
  // No toque o Recharts só abre o tooltip sem o atraso dos eventos agrupados.
  const touch = typeof window !== 'undefined' && !canHover() ? { throttledEvents: [] as ReadonlyArray<keyof GlobalEventHandlersEventMap> } : {};
  return (
    <div className="chart chart--fill">
      <Legend
        items={[
          { kind: 'dash', color: 'var(--color-text-muted)', label: labels.ideal },
          { kind: 'line', color: 'var(--chart-1)', label: labels.remaining },
          { kind: 'bar', color: 'var(--color-text-muted)', label: labels.plannedDay },
          { kind: 'bar', color: 'var(--chart-3)', label: labels.executedDay },
        ]}
      />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 26, right: 4, left: 0, bottom: 0 }} barCategoryGap="22%" barGap={1} {...touch}>
          <CartesianGrid vertical={false} yAxisId="left" />
          <XAxis dataKey="label" axisLine={false} tickLine={false} interval="preserveStartEnd" minTickGap={14} />
          <YAxis
            yAxisId="left"
            axisLine={false}
            tickLine={false}
            width={34}
            allowDecimals={false}
            tickFormatter={(v: number) => formatNumber(v)}
            label={{ value: labels.axisLeft ?? 'acumulado', position: 'top', offset: 12, className: 'chart__axis-name', textAnchor: 'start', dx: -14 }}
          />
          {/* Escala das barras do dia, à direita: as barras ficam no terço de baixo, sob as linhas. */}
          <YAxis
            yAxisId="day"
            orientation="right"
            axisLine={false}
            tickLine={false}
            width={30}
            allowDecimals={false}
            domain={[0, Math.max(1, maxDay) * 2.5]}
            tickFormatter={(v: number) => (v <= maxDay ? formatNumber(v) : '')}
            label={{ value: labels.axisDay ?? 'por dia', position: 'top', offset: 12, className: 'chart__axis-name', textAnchor: 'end', dx: 12 }}
          />
          {today && <ReferenceLine yAxisId="left" x={today.label} stroke="var(--color-border-strong)" strokeDasharray="2 3" />}
          <Tooltip
            cursor={{ fill: 'var(--color-surface-hover)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              return (
                <Tip
                  title={weekdayLabel(p.day)}
                  rows={[
                    { label: labels.remaining, value: p.remaining === null ? '—' : formatNumber(p.remaining), color: 'var(--chart-1)' },
                    { label: labels.ideal, value: formatNumber(Math.round(p.idealRemaining * 10) / 10), color: 'var(--color-text-muted)' },
                    { label: labels.plannedDay, value: formatNumber(p.plannedDay), color: 'var(--color-text-muted)' },
                    { label: labels.executedDay, value: formatNumber(p.executedDay), color: 'var(--chart-3)' },
                    { label: labels.due, value: formatNumber(p.dueCumulative) },
                  ]}
                />
              );
            }}
          />
          <Bar yAxisId="day" dataKey="plannedDay" fill="var(--color-text-muted)" fillOpacity={0.35} radius={[3, 3, 0, 0]} maxBarSize={10} {...CHART_ANIM} />
          <Bar yAxisId="day" dataKey="executedDay" fill="var(--chart-3)" fillOpacity={0.7} radius={[3, 3, 0, 0]} maxBarSize={10} {...CHART_ANIM} />
          <Line
            yAxisId="left"
            type="linear"
            dataKey="idealRemaining"
            stroke="var(--color-text-muted)"
            strokeWidth={1.6}
            strokeDasharray="5 4"
            dot={false}
            activeDot={false}
            {...CHART_ANIM}
          />
          <Line
            yAxisId="left"
            type="linear"
            dataKey="remaining"
            stroke="var(--chart-1)"
            strokeWidth={2.4}
            connectNulls={false}
            dot={false}
            activeDot={{ r: 4.5, fill: 'var(--chart-1)', stroke: 'var(--color-surface)', strokeWidth: 2 }}
            {...CHART_ANIM}
          >
            <LabelList
              dataKey="remaining"
              content={({ x, y, value, index }) => {
                // Só o último dia contado leva o número: quanto ainda falta hoje.
                if (index !== lastIdx || !last || value === null || value === undefined || x === undefined || y === undefined) return null;
                return (
                  <text x={Number(x)} y={Number(y) - 10} textAnchor={lastIdx > rows.length - 4 ? 'end' : 'middle'} className="chart__endlabel">
                    {formatNumber(Number(value))}
                  </text>
                );
              }}
            />
          </Line>
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Evolução da aderência das preventivas --------------------------------------

/**
 * Aderência das preventivas mês a mês: uma barra por mês num eixo fixo de 0 a
 * 100% (os meses se comparam de relance) e a meta em linha tracejada, por cima
 * das barras. O mês ainda em curso vem hachurado: a conta dele vai só até hoje.
 * Mês sem janela vencida fica em branco, nunca em zero.
 */
export function AdherenceHistory({
  months,
  goal,
  labels,
}: {
  months: PreventiveBurndownMonth[];
  goal: number;
  labels: { months: readonly string[]; adherence: string; planned: string; executed: string; overdue: string; goal: string; partial: string; toDate: string };
}) {
  const hatchId = `adh-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const color = 'var(--chart-1)';
  const pct = (v: number) => `${v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  const rows = months.map((m) => ({ ...m, label: labels.months[Number(m.month.slice(5, 7)) - 1] ?? m.month.slice(5, 7) }));
  const legend: { kind: 'bar' | 'hatch' | 'dash'; color: string; label: string }[] = [{ kind: 'bar', color, label: labels.adherence }];
  if (rows.some((r) => r.partial)) legend.push({ kind: 'hatch', color, label: labels.partial });
  legend.push({ kind: 'dash', color: 'var(--color-text-secondary)', label: labels.goal });
  // No toque o Recharts só abre o tooltip sem o atraso dos eventos agrupados.
  const touch = typeof window !== 'undefined' && !canHover() ? { throttledEvents: [] as ReadonlyArray<keyof GlobalEventHandlersEventMap> } : {};
  return (
    <div className="chart chart--fill">
      <Legend items={legend} />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 18, right: 8, left: 0, bottom: 0 }} barCategoryGap="28%" {...touch}>
          <defs>
            <pattern id={hatchId} width={6} height={6} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width={6} height={6} fill={color} fillOpacity={0.16} />
              <rect width={2} height={6} fill={color} fillOpacity={0.75} />
            </pattern>
          </defs>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} interval={0} />
          <YAxis axisLine={false} tickLine={false} width={40} domain={[0, 100]} ticks={[0, 25, 50, 75, 100]} tickFormatter={(v: number) => `${v}%`} />
          <Tooltip
            cursor={{ fill: 'var(--color-surface-hover)' }}
            // Mês sem aderência (nada venceu) também abre o tooltip: ele explica o vazio.
            filterNull={false}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              return (
                <Tip
                  title={`${p.label}/${p.month.slice(2, 4)}${p.partial ? ` · ${labels.toDate}` : ''}`}
                  rows={[
                    { label: labels.adherence, value: p.adherence === null ? '—' : pct(p.adherence), color },
                    { label: labels.planned, value: formatNumber(p.planned) },
                    { label: labels.executed, value: formatNumber(p.executed) },
                    { label: labels.overdue, value: formatNumber(p.overdue) },
                  ]}
                />
              );
            }}
          />
          <Bar dataKey="adherence" radius={[4, 4, 0, 0]} maxBarSize={38} {...CHART_ANIM}>
            {rows.map((r) => (
              <Cell key={r.month} fill={r.partial ? `url(#${hatchId})` : color} stroke={r.partial ? color : 'none'} strokeWidth={r.partial ? 1 : 0} />
            ))}
            <LabelList
              dataKey="adherence"
              content={({ x, y, width, value }) => {
                if (value === null || value === undefined || x === undefined || y === undefined) return null;
                return (
                  <text x={Number(x) + Number(width ?? 0) / 2} y={Number(y) - 6} textAnchor="middle" className="chart__barlabel">
                    {pct(Number(value))}
                  </text>
                );
              }}
            />
          </Bar>
          <ReferenceLine y={goal} className="chart__goal" stroke="var(--color-text-secondary)" strokeDasharray="5 4" />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

/**
 * Preventivas de um período de vários meses: planejadas e executadas lado a
 * lado em cada mês, com a aderência no topo. As barras somam os números do
 * cartão (a executada depois da virada conta no mês em que venceu).
 */
export function PreventiveMonthsChart({
  months,
  labels,
}: {
  months: PreventiveBurndownMonth[];
  labels: { months: readonly string[]; planned: string; executed: string; executedInMonth: string; overdue: string; adherence: string; toDate: string };
}) {
  const pct = (v: number) => `${v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  const rows = months.map((m) => ({ ...m, label: labels.months[Number(m.month.slice(5, 7)) - 1] ?? m.month.slice(5, 7) }));
  const touch = typeof window !== 'undefined' && !canHover() ? { throttledEvents: [] as ReadonlyArray<keyof GlobalEventHandlersEventMap> } : {};
  // O percentual sobre a barra só cabe com uns 38 px por mês; abaixo disso (12 meses no celular) fica no tooltip.
  const box = useRef<HTMLDivElement>(null);
  const [roomy, setRoomy] = useState(true);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const check = () => setRoomy((el.clientWidth - 48) / Math.max(1, rows.length) >= 38);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [rows.length]);
  return (
    <div className="chart chart--fill" ref={box}>
      <Legend
        items={[
          { kind: 'bar', color: 'var(--color-text-muted)', label: labels.planned },
          { kind: 'bar', color: 'var(--chart-3)', label: labels.executed },
        ]}
      />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 18, right: 8, left: 0, bottom: 0 }} barCategoryGap="22%" barGap={2} {...touch}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} interval={0} />
          <YAxis axisLine={false} tickLine={false} width={40} allowDecimals={false} />
          <Tooltip
            cursor={{ fill: 'var(--color-surface-hover)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              return (
                <Tip
                  title={`${p.label}/${p.month.slice(2, 4)}${p.partial ? ` · ${labels.toDate}` : ''}`}
                  rows={[
                    { label: labels.planned, value: formatNumber(p.planned), color: 'var(--color-text-muted)' },
                    { label: labels.executed, value: formatNumber(p.executed), color: 'var(--chart-3)' },
                    ...(p.executedInMonth !== undefined && p.executedInMonth !== p.executed ? [{ label: labels.executedInMonth, value: formatNumber(p.executedInMonth) }] : []),
                    { label: labels.overdue, value: formatNumber(p.overdue) },
                    { label: labels.adherence, value: p.adherence === null ? '—' : pct(p.adherence) },
                  ]}
                />
              );
            }}
          />
          <Bar dataKey="planned" fill="var(--color-text-muted)" fillOpacity={0.35} radius={[3, 3, 0, 0]} maxBarSize={22} {...CHART_ANIM} />
          <Bar dataKey="executed" fill="var(--chart-3)" fillOpacity={0.75} radius={[3, 3, 0, 0]} maxBarSize={22} {...CHART_ANIM}>
            {/* A aderência do mês fica sobre a barra das executadas; com a barra fina (12 meses no celular) ela fica só no tooltip. */}
            <LabelList
              dataKey="adherence"
              content={({ x, y, width, value }) => {
                if (!roomy || value === null || value === undefined || x === undefined || y === undefined) return null;
                return (
                  <text x={Number(x) + Number(width ?? 0) / 2} y={Number(y) - 6} textAnchor="middle" className="chart__barlabel">
                    {pct(Number(value))}
                  </text>
                );
              }}
            />
          </Bar>
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Rosca das causas ------------------------------------------------------

export function DowntimeDonut({
  data,
  totalMinutes,
  center,
  perCar,
  onPick,
}: {
  data: DowntimeByCause[];
  totalMinutes: number;
  center?: ReactNode;
  /** Item 4: média de horas por carro em cada causa, ao lado das horas. */
  perCar?: Partial<Record<DowntimeByCause['cause'], { vehicles: number; avgMinutes: number }>>;
  /** Clique numa causa da legenda (abre o detalhamento por carro). */
  onPick?: (cause: DowntimeByCause['cause']) => void;
}) {
  if (data.length === 0) {
    return <p className="tp-muted">Nenhum tempo de indisponibilidade registrado no período.</p>;
  }
  const size = 184;
  const hours = (min: number) => `${formatNumber(Math.round(min / 60))} h`;

  return (
    <div className="donut">
      <div className="donut__ring" style={{ width: size, height: size }}>
        <ResponsiveContainer>
          <PieChart>
            <Pie
              data={data}
              dataKey="minutes"
              nameKey="cause"
              innerRadius={size / 2 - 30}
              outerRadius={size / 2 - 4}
              paddingAngle={2}
              cornerRadius={3}
              stroke="var(--color-surface)"
              strokeWidth={2}
              {...CHART_ANIM}
            >
              {data.map((d) => (
                <Cell
                  key={d.cause}
                  fill={`var(--color-cause-${d.cause.toLowerCase().replace('_', '-')})`}
                />
              ))}
            </Pie>
            <Tooltip
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null;
                const p = payload[0]!.payload as DowntimeByCause;
                return (
                  <Tip
                    title={DOWNTIME_CAUSE_LABELS[p.cause]}
                    rows={[
                      { label: 'Tempo', value: formatMinutes(p.minutes) },
                      { label: 'Fatia', value: `${(p.share * 100).toFixed(0)}%` },
                    ]}
                  />
                );
              }}
            />
          </PieChart>
        </ResponsiveContainer>
        <div className="donut__center">
          {center ?? (
            <>
              <span className="donut__big">{hours(totalMinutes)}</span>
              <span className="donut__small">carro parado</span>
            </>
          )}
        </div>
      </div>
      <ul className="donut__legend">
        {data.map((d) => {
          const cls = `cause-${d.cause.toLowerCase()}`;
          const car = perCar?.[d.cause];
          const body = (
            <>
              <i className={`tp-swatch ${cls}`} />
              <span className="donut__name">{DOWNTIME_CAUSE_LABELS[d.cause]}</span>
              <span className="donut__hours">
                {hours(d.minutes)}
                {car && car.vehicles > 0 && (
                  <span className="donut__percar" title={`${car.vehicles} carro(s) pararam nesta etapa`}>
                    {' '}· {hoursShort(car.avgMinutes)}/carro
                  </span>
                )}
              </span>
              <b>{(d.share * 100).toFixed(0)}%</b>
              <span className="donut__track">
                <i className={cls} style={{ width: `${Math.max(1, d.share * 100)}%` }} />
              </span>
            </>
          );
          return (
            <li key={d.cause}>
              {onPick ? (
                <button type="button" className="donut__pick" onClick={() => onPick(d.cause)} title="Ver os carros desta causa">
                  {body}
                </button>
              ) : (
                body
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Horas com uma casa abaixo de 10 h — a média por carro costuma ser pequena. */
function hoursShort(minutes: number): string {
  const h = minutes / 60;
  return `${h.toLocaleString('pt-BR', { maximumFractionDigits: h < 10 ? 1 : 0 })} h`;
}

// --- Sparkline -------------------------------------------------------------

export function Sparkline({
  values,
  color = 'var(--chart-1)',
  width = 120,
  height = 36,
}: {
  values: (number | null)[];
  color?: string;
  width?: number;
  height?: number;
}) {
  const gradientId = useId();
  const nums = values.filter((v): v is number => v !== null);
  if (nums.length < 2) return <svg className="spark" viewBox={`0 0 ${width} ${height}`} />;

  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min || 1;
  const step = width / (values.length - 1);
  const pad = 4;

  const pts = values
    .map((v, i) =>
      v === null ? null : ([i * step, pad + (height - pad * 2) * (1 - (v - min) / span)] as const),
    )
    .filter((p): p is readonly [number, number] => p !== null);

  const line = pts
    .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`)
    .join(' ');
  const area = `${line} L${pts[pts.length - 1]![0].toFixed(1)} ${height} L${pts[0]![0].toFixed(1)} ${height} Z`;
  const last = pts[pts.length - 1]!;

  return (
    <svg
      className="spark"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      aria-hidden
    >
      <defs>
        <linearGradient id={`${gradientId}-a`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity={0.55} />
          <stop offset="100%" stopColor={color} stopOpacity={0} />
        </linearGradient>
      </defs>
      <path d={area} className="spark__area" fill={`url(#${gradientId}-a)`} />
      {/* pathLength 1: o CSS desenha a linha da esquerda para a direita, qualquer que seja o tamanho. */}
      <path d={line} className="spark__line" stroke={color} pathLength={1} />
      <circle cx={last[0]} cy={last[1]} r={3} fill={color} className="spark__dot" />
    </svg>
  );
}

/**
 * Anel de progresso com brilho — a disponibilidade da frota no dashboard.
 * O arco começa no topo e cresce em sentido horário; a marca é a meta.
 * A animação de entrada e as cores ficam no CSS (`.ring`), lendo as duas
 * variáveis que o componente publica.
 */
export function RingGauge({
  value,
  target,
  size = 184,
  stroke = 13,
  tone = 'good',
  label,
}: {
  /** 0–100. */
  value: number;
  /** 0–100; desenha a marca da meta no arco. */
  target?: number;
  size?: number;
  stroke?: number;
  tone?: 'good' | 'warn' | 'danger';
  label?: string;
}) {
  const id = useId();
  const half = size / 2;
  const r = half - stroke / 2 - 2;
  const c = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(100, value));
  const offset = c * (1 - pct / 100);
  const style = { '--ring-c': c, '--ring-off': offset } as CSSProperties;
  // Margem no viewBox para o rótulo da meta caber fora do anel sem ser recortado.
  const pad = target !== undefined ? 30 : 0;

  return (
    <svg
      className={`ring ring--${tone}`}
      viewBox={`${-pad} ${-pad} ${size + 2 * pad} ${size + 2 * pad}`}
      style={style}
      role="img"
      aria-label={label ? `${label}: ${pct}%` : undefined}
    >
      <defs>
        <filter id={`${id}-glow`} x="-30%" y="-30%" width="160%" height="160%">
          <feGaussianBlur stdDeviation="3.5" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      <circle className="ring__track" cx={half} cy={half} r={r} fill="none" strokeWidth={stroke} />
      <g transform={`rotate(-90 ${half} ${half})`}>
        <circle
          className="ring__value"
          cx={half}
          cy={half}
          r={r}
          fill="none"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={offset}
          filter={`url(#${id}-glow)`}
        />
      </g>
      {target !== undefined &&
        (() => {
          // Marca da meta: um traço que atravessa o anel e um rótulo logo fora dele,
          // no ângulo da meta — para ninguém ter de adivinhar o que o risco significa.
          const a = ((target * 3.6 - 90) * Math.PI) / 180;
          const inner = r - stroke / 2 - 3;
          const outer = r + stroke / 2 + 3;
          const labelR = outer + 5;
          const lx = half + labelR * Math.cos(a);
          const ly = half + labelR * Math.sin(a);
          const anchor = Math.cos(a) < -0.2 ? 'end' : Math.cos(a) > 0.2 ? 'start' : 'middle';
          const baseline = Math.sin(a) < -0.2 ? 'auto' : Math.sin(a) > 0.2 ? 'hanging' : 'middle';
          return (
            <g className="ring__target-group">
              <line
                className="ring__target"
                x1={half + inner * Math.cos(a)}
                y1={half + inner * Math.sin(a)}
                x2={half + outer * Math.cos(a)}
                y2={half + outer * Math.sin(a)}
              />
              <text
                className="ring__target-label"
                x={lx}
                y={ly}
                textAnchor={anchor}
                dominantBaseline={baseline}
              >
                <tspan x={lx} dy={Math.sin(a) < -0.2 ? '-1.1em' : '0'}>
                  meta
                </tspan>
                <tspan x={lx} dy="1.1em">
                  {target}%
                </tspan>
              </text>
            </g>
          );
        })()}
    </svg>
  );
}

/** Um indicador ao longo dos meses (snapshots do E8): área suave, último ponto em destaque. */
export function MetricHistoryChart({
  data,
  metric,
  title,
  color,
  percent = false,
}: {
  data: MetricHistoryPoint[];
  metric: MetricKey;
  title: string;
  color: string;
  percent?: boolean;
}) {
  const rows = data.map((p) => {
    const d = new Date(p.month);
    const v = p.values[metric];
    return {
      label: `${MONTHS_PT[d.getMonth()]}/${String(d.getFullYear()).slice(2)}`,
      value: v === undefined || v === null ? null : percent ? Math.round(v * 1000) / 10 : v,
    };
  });
  const fmt = (v: number) => (percent ? `${v.toLocaleString('pt-BR')}%` : formatNumber(v));
  const id = `hist-${metric.toLowerCase()}`;
  return (
    <div className="metrics-history__item">
      <div className="chart__title">
        <h3>{title}</h3>
      </div>
      <ResponsiveContainer width="100%" height={150}>
        <AreaChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.3} />
              <stop offset="100%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} stroke="var(--chart-grid)" />
          <XAxis
            dataKey="label"
            tickLine={false}
            axisLine={false}
            tick={{ fontSize: 10, fill: 'var(--chart-axis)' }}
            interval="preserveStartEnd"
          />
          <YAxis
            width={44}
            tickLine={false}
            axisLine={false}
            tick={{ fontSize: 10, fill: 'var(--chart-axis)' }}
            tickFormatter={(v: number) => (percent ? `${v}%` : formatNumber(v))}
            domain={percent ? [0, 100] : ['auto', 'auto']}
          />
          <Tooltip
            cursor={{ stroke: 'var(--chart-grid)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as { label: string; value: number | null };
              return (
                <Tip
                  title={p.label}
                  rows={[{ label: title, value: p.value === null ? '—' : fmt(p.value), color }]}
                />
              );
            }}
          />
          <Area
            type="monotone"
            dataKey="value"
            stroke={color}
            strokeWidth={2}
            fill={`url(#${id})`}
            connectNulls
            {...CHART_ANIM}
            dot={{ r: 2.5, fill: color, stroke: 'var(--color-surface)', strokeWidth: 1.5 }}
            activeDot={{ r: 4, fill: color, stroke: 'var(--color-surface)', strokeWidth: 2 }}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- A série genérica dos widgets -----------------------------------------------

const AUX_LABELS: Record<string, string> = {
  km: 'km rodados',
  failures: 'quebras',
  planned: 'programadas',
  lost: 'perdidas',
  workOrders: 'OS',
  total: 'socorros',
  triages: 'triagens',
  inspections: 'inspeções',
};

function seriesLabel(bucket: WidgetBucket, key: string): string {
  if (bucket === 'hour') return `${key}h`;
  if (bucket === 'month') return `${MONTHS_PT[Number(key.slice(5, 7)) - 1]}/${key.slice(2, 4)}`;
  return `${key.slice(8, 10)}/${key.slice(5, 7)}`;
}

/**
 * O gráfico de qualquer widget: contagens viram barras (o último ponto aceso),
 * taxas e médias viram linha; a meta, quando há, é a linha tracejada. Pontos
 * sem dado ficam em branco (a linha interrompe), nunca em zero. Uma cor só,
 * por indicador, para a seção ler como um sistema.
 */
export function WidgetSeriesChart({
  series,
  unit,
  label,
  format,
  target = null,
  color = 'var(--chart-1)',
  note,
}: {
  series: WidgetSeries;
  unit: WidgetUnit;
  label: string;
  format: (v: number) => string;
  target?: number | null;
  /** Aviso antes do resumo da legenda (ex.: "7 dias até 19/11, por dia" quando o período é um dia só). */
  note?: ReactNode;
  color?: string;
}) {
  const rows = series.points.map((p) => ({ key: p.key, label: seriesLabel(series.bucket, p.key), value: p.value, aux: p.aux }));
  // Tempo (minutos) vai em barras: um dia sem dado fica vazio, em vez de ponto solto numa linha com buracos.
  const isBar = unit === 'count' || unit === 'minutes';
  const lastIdx = rows.reduce((acc, r, i) => (r.value !== null ? i : acc), -1);
  const last = lastIdx >= 0 ? rows[lastIdx] : undefined;
  const total = rows.reduce((s, r) => s + (r.value ?? 0), 0);
  const tick = Math.max(0, Math.ceil(rows.length / 8) - 1);
  // Eixo de tempo em horas ("72 h"), como o número do cartão; em minutos só quando tudo fica abaixo de 2 h.
  const maxValue = rows.reduce((m, r) => Math.max(m, r.value ?? 0), 0);
  const inHours = unit === 'minutes' && maxValue >= 120;
  // Marcas redondas no eixo de horas (0, 50, 100, 150 h), em vez das que o gráfico escolhe sozinho.
  const hourStep = inHours ? niceStep(maxValue / 60 / 4) : 0;
  const hourTicks = inHours ? Array.from({ length: Math.ceil(maxValue / 60 / hourStep) + 1 }, (_, i) => i * hourStep * 60) : undefined;
  const compact = (v: number) =>
    unit === 'km' && Math.abs(v) >= 1000
      ? `${Math.round(v / 1000)}k`
      : unit === 'pct'
        ? `${v.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`
        : unit === 'minutes'
          ? inHours
            ? `${formatNumber(Math.round(v / 60))} h`
            : `${Math.round(v)} min`
          : String(v);
  const legend: { kind: 'bar' | 'line'; color: string; label: string }[] = [{ kind: isBar ? 'bar' : 'line', color, label }];
  if (target !== null) legend.push({ kind: 'line', color: 'var(--color-text-muted)', label: `meta ${format(target)}` });
  return (
    <div className="chart chart--fill chart--widget">
      <Legend
        items={legend}
        note={
          last || note ? (
            <>
              {note}
              {note && last ? ' · ' : ''}
              {last && (
                <>
                  {series.bucket === 'hour' ? 'última hora' : series.bucket === 'month' ? 'último mês' : 'último dia'} <b>{format(last.value as number)}</b>
                  {unit === 'count' && rows.length > 1 ? ` · período ${formatNumber(total)}` : ''}
                </>
              )}
            </>
          ) : undefined
        }
      />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 14, right: 12, left: 0, bottom: 0 }} barCategoryGap="35%">
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} interval={tick} />
          <YAxis axisLine={false} tickLine={false} width={unit === 'km' ? 40 : unit === 'pct' ? 48 : unit === 'minutes' ? 48 : 34} allowDecimals={unit !== 'count'} tickFormatter={(v: number) => compact(v)} domain={isBar ? [0, hourTicks ? hourTicks[hourTicks.length - 1]! : 'auto'] : ['auto', 'auto']} ticks={hourTicks} />
          <Tooltip
            cursor={isBar ? { fill: 'var(--color-surface-hover)' } : { stroke: 'var(--color-border-strong)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              const extra = Object.entries(p.aux ?? {}).map(([k, v]) => ({ label: AUX_LABELS[k] ?? k, value: formatNumber(v), color: 'var(--color-text-muted)' }));
              return <Tip title={series.bucket === 'month' ? p.label : series.bucket === 'hour' ? `${p.label}` : p.label} rows={[{ label, value: p.value === null ? '—' : format(p.value), color }, ...extra]} />;
            }}
          />
          {target !== null && <ReferenceLine y={target} stroke="var(--color-text-muted)" strokeDasharray="4 4" ifOverflow="extendDomain" />}
          {isBar ? (
            <Bar dataKey="value" radius={[4, 4, 0, 0]} {...CHART_ANIM}>
              {rows.map((r, i) => (
                <Cell key={r.key} fill={color} fillOpacity={i === lastIdx ? 1 : 0.5} />
              ))}
            </Bar>
          ) : (
            <Line
              type="monotone"
              dataKey="value"
              stroke={color}
              strokeWidth={2.2}
              dot={rows.length <= 31 ? { r: 2.5, fill: color, strokeWidth: 0 } : false}
              activeDot={{ r: 4, fill: color, stroke: 'var(--color-surface)', strokeWidth: 2 }}
              connectNulls={false}
              {...CHART_ANIM}
            />
          )}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}
