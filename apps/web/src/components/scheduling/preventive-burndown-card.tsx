import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { PreventiveBurndown, PreventiveBurndownPoint, WidgetPeriod } from '@app/shared';
import { useI18n } from '@/i18n/i18n.context';
import { isoOf, shiftDays } from '@/lib/period';
import { useUiState } from '@/features/auth/use-ui-pref';
import { CardSummary, CollapsibleCard } from '@/components/ui/collapsible-card';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { PreventiveMonthsChart } from '@/components/charts/charts';
import { CardError, ChartLoading, NoSeries, useQueryFailed } from '@/components/dashboard/chart-cards';
import { PreventiveBurndownDrawer, type PreventiveBurndownDrawerView } from '@/components/dashboard/preventive-burndown-drawer';
import { WidgetPeriodPicker } from '@/components/dashboard/widgets';
import { dayMonth, todayInSaoPaulo, weekdayDay } from './stops';
import { monthText, useMonthBurndown } from './use-month-burndown';
import './preventive-burndown-card.css';

const num = (v: number | undefined) => (v === undefined ? '—' : v.toLocaleString('pt-BR'));
const THIS_MONTH: WidgetPeriod = { preset: 'thisMonth' };

/**
 * As datas do período a partir do "hoje" de São Paulo, o mesmo da tela Preventiva (indicadores e
 * agenda): na virada do mês, fora do fuso, o cartão e o indicador apontam o mesmo mês. Os atalhos
 * são os do seletor do Dashboard.
 */
function periodDays(p: WidgetPeriod, today: string): { from: string; to: string } {
  const [y, m] = today.split('-').map(Number) as [number, number];
  const m0 = m - 1;
  switch (p.preset) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday':
      return { from: shiftDays(today, -1), to: shiftDays(today, -1) };
    case 'd2':
      return { from: shiftDays(today, -2), to: shiftDays(today, -2) };
    case 'last7':
      return { from: shiftDays(today, -6), to: today };
    case 'last30':
      return { from: shiftDays(today, -29), to: today };
    case 'last90':
      return { from: shiftDays(today, -89), to: today };
    case 'lastMonth':
      return { from: isoOf(y, m0 - 1, 1), to: isoOf(y, m0, 0) };
    case 'thisQuarter':
      return { from: isoOf(y, Math.floor(m0 / 3) * 3, 1), to: today };
    case 'thisYear':
      return { from: isoOf(y, 0, 1), to: today };
    case 'custom': {
      const to = p.to && p.to <= today ? p.to : today;
      const from = p.from && p.from <= to ? p.from : to;
      return { from, to };
    }
    default:
      return { from: isoOf(y, m0, 1), to: today };
  }
}

/**
 * Cartão "Burndown" da tela Preventiva: o que falta fazer no mês, planejado × executado, dia a dia.
 * É a conta do cartão do Dashboard (mesma rota e mesmas regras: planejado pelo vencimento de km,
 * executado dentro da tolerância, herdadas fora dos números), aqui sem recorte de frota e com o
 * gráfico "o que falta". Período de vários meses soma os meses e mostra planejadas × executadas
 * mês a mês, como no Dashboard. `wide`: o cartão ocupa a linha inteira, mais baixo, com os quatro
 * números ao lado do gráfico (quando as paradas estão na visão Semana).
 */
export function PreventiveBurndownCard({ wide = false }: { wide?: boolean }) {
  const { t } = useI18n();
  const b = t.dash.widgets.burndown;
  const c = b.card;
  const [period, setPeriod] = useUiState<WidgetPeriod>('preventiva.burndown.periodo', THIS_MONTH);
  const { from, to } = periodDays(period, todayInSaoPaulo());
  // O corpo segue o período PEDIDO: o subtítulo troca na hora e o véu cobre o gráfico até o novo chegar.
  const month = to.slice(0, 7);
  const fromMonth = from.slice(0, 7) < month ? from.slice(0, 7) : month;
  const range = fromMonth !== month;
  // "jan – dez/2026" no mesmo ano; "nov/2025 – fev/2026" quando atravessa o ano.
  const firstMonth = fromMonth.slice(0, 4) === month.slice(0, 4) ? (b.months[Number(fromMonth.slice(5, 7)) - 1] ?? fromMonth.slice(5, 7)) : monthText(fromMonth, b.months);
  const shown = range ? `${firstMonth} – ${monthText(month, b.months)}` : monthText(month, b.months);
  const query = useMonthBurndown(month, fromMonth);
  const failed = useQueryFailed(query);
  const d = failed ? undefined : query.data;
  const stale = query.isPlaceholderData;
  const k = d?.kpis;
  const [drawer, setDrawer] = useState<PreventiveBurndownDrawerView | null>(null);
  const closed = d ? d.closed : false;

  const figures = (
    <div className="pvb-figs">
      <Fig label={b.planned} value={num(k?.planned)} note={range ? c.inPeriod : c.dueInMonth} />
      <Fig label={b.executed} value={num(k?.executed)} note={k && k.executedLate > 0 ? c.onTimeN.replace('{n}', num(k.executedOnTime)) : c.inTolerance} tone="info" />
      <Fig label={b.overdue} value={num(k?.overdue)} note={c.behindPlan} tone={k && k.overdue > 0 ? 'pending' : undefined} />
      <Fig label={c.toDo} value={num(k?.pending)} note={d ? (closed ? (range ? c.periodClosed : c.monthClosed) : c.until.replace('{d}', dayMonth(d.to))) : ''} />
    </div>
  );

  return (
    <CollapsibleCard
      id="preventiva.burndown"
      className={`tp-card pvb${wide ? ' pvb--wide' : ''}`}
      headClassName="tp-card__head"
      label={c.label}
      head={
        <>
          <div>
            <h3>{c.title}</h3>
            {/* Dois trechos que não se partem: em cartão estreito a quebra cai sempre entre eles, com qualquer período. */}
            <span className="chart__hint pvb-hint">
              <span>{c.subtitle}</span> <span>· {shown}</span>
            </span>
            {k && k.planned > 0 && (
              <CardSummary>
                <SummaryLine text={c.summary} planned={num(k.planned)} executed={num(k.executed)} overdue={num(k.overdue)} late={k.overdue > 0} />
              </CardSummary>
            )}
          </div>
          <WidgetPeriodPicker value={period} onChange={setPeriod} noCompare />
        </>
      }
    >
      {!d || (stale && query.isError) ? (
        <div className="pvb-state">{failed ? <CardError onRetry={() => void query.refetch()} busy={query.isFetching} /> : <ChartLoading />}</div>
      ) : (
        <RefreshVeil active={stale} delay={0} className="pvb-veil">
          <div className="pvb-body">
            {figures}
            <div className="pvb-plot">
              {d.kpis.planned === 0 ? (
                <NoSeries text={c.noData} />
              ) : d.range ? (
                <PreventiveMonthsChart
                  months={d.history}
                  noLabels={wide}
                  labels={{ months: b.months, planned: b.planned, executed: b.executedToDateLong, executedInMonth: b.executedInMonth, overdue: b.overdue, overdueInMonth: b.overdueInMonth, executedAfterMonth: b.executedAfterMonth, adherence: b.adherence, toDate: b.toDate }}
                />
              ) : (
                <>
                  <div className="pvb-legend" aria-hidden>
                    <span><i className="is-dash" />{c.legendPlan}</span>
                    <span><i className="is-line" />{c.legendDone}</span>
                    <span><i className="is-area" />{c.legendLate}</span>
                  </div>
                  <RemainingChart data={d} />
                </>
              )}
            </div>
          </div>
          <div className="pvb-foot">
            {k && k.carried > 0 ? (
              <button type="button" className="pvb-link" title={b.carriedHint} onClick={() => setDrawer('carried')}>
                {c.carried}: <b>{num(k.carried)}</b>
                <ChevronRight size={13} aria-hidden />
              </button>
            ) : (
              <span className="tp-muted">{c.noCarried}</span>
            )}
            <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" disabled={d.items.length === 0} onClick={() => setDrawer('all')}>
              {b.seeCars}
            </button>
          </div>
        </RefreshVeil>
      )}
      {drawer && d && <PreventiveBurndownDrawer data={d} stale={stale} monthLabel={shown} initialView={drawer} onClose={() => setDrawer(null)} />}
    </CollapsibleCard>
  );
}

/** "64 planejadas · 46 executadas · 12 atrasadas", com o primeiro trecho em destaque e as atrasadas na cor de atraso. */
function SummaryLine({ text, planned, executed, overdue, late }: { text: string; planned: string; executed: string; overdue: string; late: boolean }) {
  const [first = '', second = '', third = ''] = text.replace('{a}', planned).replace('{b}', executed).replace('{c}', overdue).split(' · ');
  return (
    <>
      <b>{first}</b> · {second} · {late ? <em>{third}</em> : third}
    </>
  );
}

function Fig({ label, value, note, tone }: { label: string; value: string; note: string; tone?: 'info' | 'pending' }) {
  return (
    <div className="pvb-fig" data-tone={tone}>
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{note}</small>
    </div>
  );
}

/** Passo redondo do eixo (1, 2, 5, 10...): 4 a 5 marcas até o topo, sempre em números inteiros. */
function axisTicks(max: number): number[] {
  const raw = Math.max(1, max) / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(1, [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? 10 * pow);
  const out: number[] = [];
  for (let v = 0; v <= max + 0.001; v += step) out.push(Math.round(v));
  return out;
}

interface Row {
  day: string;
  /** Planejado: o que ainda falta vencer no mês. */
  plan: number;
  /** Executado: o que ainda falta fazer; nulo nos dias que ainda não chegaram. */
  left: number | null;
}

/**
 * "O que falta fazer": duas linhas descendo do total planejado. A tracejada é o plano (o que ainda
 * falta vencer, pelo vencimento de km); a azul é o real (o que ainda falta fazer). O vão entre as
 * duas até hoje é o atraso. Desenho próprio em SVG, na medida do cartão.
 */
function RemainingChart({ data }: { data: PreventiveBurndown }) {
  const { t } = useI18n();
  const c = t.dash.widgets.burndown.card;
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const planned = data.kpis.planned;
  const rows: Row[] = data.series.map((p: PreventiveBurndownPoint) => ({ day: p.day, plan: Math.max(0, planned - p.dueCumulative), left: p.remaining }));
  const { w, h } = size;
  const ready = w > 0 && h > 0 && rows.length > 1;
  const L = 34;
  const R = 30;
  const T = 18;
  const B = 24;
  const pw = Math.max(1, w - L - R);
  const ph = Math.max(1, h - T - B);
  const top = Math.max(planned, ...rows.map((r) => Math.max(r.plan, r.left ?? 0)), 1);
  const ticks = axisTicks(top);
  const hi = Math.max(top, ticks[ticks.length - 1] ?? top);
  const X = (i: number) => L + (i / Math.max(1, rows.length - 1)) * pw;
  const Y = (v: number) => T + (1 - v / hi) * ph;
  const path = (pts: [number, number][]) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const lastIdx = rows.reduce((acc, r, i) => (r.left !== null ? i : acc), -1);
  const done = rows.slice(0, lastIdx + 1);
  const planPts = rows.map((r, i) => [X(i), Y(r.plan)] as [number, number]);
  const leftPts = done.map((r, i) => [X(i), Y(r.left ?? 0)] as [number, number]);
  // A faixa do atraso: entre o real e o plano, só onde o real está acima (falta fazer mais do que o plano previa).
  const band = done.length > 1 ? `${path(done.map((r, i) => [X(i), Y(Math.max(r.left ?? 0, r.plan))]))} ${done.map((r, i) => `L${X(i).toFixed(1)},${Y(r.plan).toFixed(1)}`).reverse().join(' ')} Z` : '';
  const today = lastIdx >= 0 ? rows[lastIdx]! : null;
  const showToday = !!today && !data.closed;
  const tx = lastIdx >= 0 ? X(lastIdx) : 0;
  // Marcas do eixo dos dias: primeiro, último e os de 7 em 7.
  const xTicks = rows.map((_, i) => i).filter((i) => i === 0 || i === rows.length - 1 || (i % 7 === 0 && rows.length - 1 - i >= 4));
  const behind = today ? (today.left ?? 0) - today.plan : 0;
  const tip = hover !== null ? rows[hover] : null;
  const labelLeft = tx > L + pw - 4;
  const apart = today ? Math.abs(Y(today.plan) - Y(today.left ?? 0)) >= 20 : true;
  const side = labelLeft ? { x: tx - 9, anchor: 'end' as const } : { x: tx + 9, anchor: 'start' as const };
  const n = (v: number) => v.toLocaleString('pt-BR');

  return (
    <div
      ref={box}
      className="pvb-chart"
      onMouseMove={(e) => {
        if (!ready) return;
        const r = e.currentTarget.getBoundingClientRect();
        const i = Math.round(((e.clientX - r.left - L) / pw) * (rows.length - 1));
        setHover(i >= 0 && i < rows.length ? i : null);
      }}
      onMouseLeave={() => setHover(null)}
    >
      {ready && (
        <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`${c.aria.replace('{a}', n(planned))}${today ? ` ${dayMonth(today.day)}: ${c.tipDone.replace('{n}', n(today.left ?? 0))}; ${c.tipPlan.replace('{n}', n(today.plan))}.` : ''}`}>
          {ticks.map((v) => (
            <g key={v}>
              <line x1={L} x2={w - R} y1={Y(v)} y2={Y(v)} className="pvb-chart__grid" />
              <text x={L - 8} y={Y(v) + 4} textAnchor="end">{n(v)}</text>
            </g>
          ))}
          {xTicks.map((i) => (
            <text key={i} x={X(i)} y={h - 5} textAnchor={i === 0 ? 'start' : i === rows.length - 1 ? 'end' : 'middle'}>
              {dayMonth(rows[i]!.day)}
            </text>
          ))}
          {band && <path d={band} className="pvb-chart__band" />}
          <path d={path(planPts)} className="pvb-chart__plan" />
          {leftPts.length > 1 && <path d={path(leftPts)} className="pvb-chart__left" />}
          {showToday && (
            <>
              <line x1={tx} x2={tx} y1={T - 4} y2={T + ph} className="pvb-chart__today" />
              {/* Com o balão do dia aberto, o "hoje" sai: o balão diz o dia e não fica texto cortado por baixo dele. */}
              {hover === null && <text x={tx > L + 40 ? tx - 6 : tx + 6} y={T + 6} textAnchor={tx > L + 40 ? 'end' : 'start'} className="is-strong">{c.today}</text>}
            </>
          )}
          {today && (
            <>
              {/* Mês fechado: o plano termina em zero em cima do eixo, sem ponto nem número. */}
              {!data.closed && <circle cx={tx} cy={Y(today.plan)} r={3.5} className="pvb-chart__dot-plan" />}
              <circle cx={tx} cy={Y(today.left ?? 0)} r={4.5} className="pvb-chart__dot-left" />
              <text x={side.x} y={Y(today.left ?? 0) + (behind >= 0 ? -6 : 16)} textAnchor={side.anchor} className="is-left">{n(today.left ?? 0)}</text>
              {/* O número do plano fica do lado livre da tracejada (ela desce para a direita): atrasado, à direita e acima;
                  adiantado ou colado ao real, acima e à esquerda. */}
              {!data.closed && today.plan !== today.left && (
                behind > 0 && apart ? (
                  <text x={side.x} y={Y(today.plan) - 6} textAnchor={side.anchor} className="is-strong">{n(today.plan)}</text>
                ) : (
                  <text x={tx - 9} y={Y(today.plan) - 8} textAnchor="end" className="is-strong">{n(today.plan)}</text>
                )
              )}
            </>
          )}
          {hover !== null && tip && (
            <>
              <line x1={X(hover)} x2={X(hover)} y1={T} y2={T + ph} className="pvb-chart__cursor" />
              <circle cx={X(hover)} cy={Y(tip.plan)} r={3.5} className="pvb-chart__dot-plan" />
              {tip.left !== null && <circle cx={X(hover)} cy={Y(tip.left)} r={4.5} className="pvb-chart__dot-left" />}
            </>
          )}
        </svg>
      )}
      {ready && tip && hover !== null && (
        <div className="pvb-tip" style={X(hover) > w / 2 ? { right: w - X(hover) + 12 } : { left: X(hover) + 12 }}>
          <b>{weekdayDay(tip.day)}</b>
          <span><i className="is-dash" />{c.tipPlan.replace('{n}', n(tip.plan))}</span>
          <span><i className="is-line" />{tip.left === null ? c.tipNotYet : c.tipDone.replace('{n}', n(tip.left))}</span>
          {/* No ponto de hoje vale o número do cartão (Atrasadas); nos outros dias, a distância entre as duas linhas. */}
          {hover === lastIdx && !data.closed
            ? data.kpis.overdue > 0 && <span className="is-late">{c.tipOverdue.replace('{n}', n(data.kpis.overdue))}</span>
            : tip.left !== null && tip.left > tip.plan && <span className="is-late">{c.tipBehind.replace('{n}', n(tip.left - tip.plan))}</span>}
        </div>
      )}
    </div>
  );
}
