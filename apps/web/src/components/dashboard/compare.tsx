import { useState, type CSSProperties } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowDownRight, ArrowLeftRight, ArrowUpRight, GitCompareArrows, Minus } from 'lucide-react';
import type { DashboardWidget, WidgetKind, WidgetSeries, WidgetUnit } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { cumulativeMkbf } from '@/lib/mkbf-series';
import { formatDelta } from '@/lib/figures';
import { rangeLabel } from '@/lib/period';
import { useI18n } from '@/i18n/i18n.context';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { CompareSeriesChart } from '@/components/charts/charts';
import { groupLabel, groupQuery, normalizeGroup, optionLabel, type FleetGroup } from '@/lib/fleet-group';
import { CardError, ChartLoading, NoSeries, mkbfTargetHint, useQueryFailed } from './chart-cards';
import { availabilityHoursPerCar, availabilityTargetPct, formatTargetPct } from './availability-goal';
import { AvailabilityCarsDrawer, type CompareDaySide } from './availability-cars';
import { CompareBreakdownsDrawer } from './compare-day';
import { formatValue } from './widgets';

/**
 * Modo Comparar dos cartões de Disponibilidade operacional, MKBF e Quebras: o mesmo indicador em
 * dois lados da frota (Diesel × Elétrico ou E8 × AR9), lado a lado e no mesmo gráfico. Cada lado é
 * a mesma consulta do cartão (/dashboard/widget) com o recorte do lado; com um recorte ativo no
 * cartão, os dois lados herdam o recorte. Ligado e par escolhido ficam salvos na conta, por cartão.
 */

export type ComparePair = 'tech' | 'lot';
export interface CompareMode {
  on: boolean;
  pair: ComparePair;
}

/** Os cartões que têm o modo Comparar. */
export const COMPARE_KINDS: readonly WidgetKind[] = ['availability', 'mkbf', 'breakdowns'];

type PairDim = 'technologies' | 'lots';
interface Side {
  label: string;
  /** Como o lado entra na frase ("o elétrico", "o AR9"). */
  word: string;
  dim: PairDim;
  value: string;
  color: string;
}

const PAIRS: Record<ComparePair, { label: string; sides: [Side, Side] }> = {
  tech: {
    label: 'Diesel × Elétrico',
    sides: [
      { label: 'Diesel', word: 'o diesel', dim: 'technologies', value: 'DIESEL', color: 'var(--chart-1)' },
      { label: 'Elétrico', word: 'o elétrico', dim: 'technologies', value: 'EBUS', color: 'var(--color-success)' },
    ],
  },
  lot: {
    label: 'E8 × AR9',
    sides: [
      { label: 'E8', word: 'o E8', dim: 'lots', value: 'E8', color: 'var(--chart-1)' },
      { label: 'AR9', word: 'o AR9', dim: 'lots', value: 'AR9', color: 'var(--chart-3)' },
    ],
  },
};
const PAIR_KEYS: ComparePair[] = ['tech', 'lot'];

const UNIT_OF: Partial<Record<WidgetKind, WidgetUnit>> = { availability: 'pct', mkbf: 'km', breakdowns: 'count' };

type WidgetData = DashboardWidget & { scope?: { vehicles: number; fleet: number } };

/**
 * O recorte de cada lado. Quando o recorte do cartão já fixa a dimensão do par (só Diesel, só o
 * E8), comparar daria um lado vazio: `fixed` diz o que o recorte fixou. `rest` é o recorte que vale
 * para os dois lados (sem a dimensão do par), para a tela dizer qual é.
 */
function pairCut(group: FleetGroup | null, pair: ComparePair): { fixed: string | null; groups: [FleetGroup, FleetGroup]; rest: FleetGroup | null } {
  const { sides } = PAIRS[pair];
  const dim = sides[0].dim;
  const cur = group?.[dim] ?? [];
  const coversBoth = sides.every((s) => cur.includes(s.value));
  const fixed = cur.length > 0 && !coversBoth ? `${dim === 'technologies' ? 'a tecnologia' : 'o lote'} (${cur.map((v) => optionLabel(dim, v)).join(', ')})` : null;
  const groups = sides.map((s) => ({ ...(group ?? {}), [dim]: [s.value] })) as [FleetGroup, FleetGroup];
  const rest = normalizeGroup({ ...(group ?? {}), [dim]: [] });
  return { fixed, groups, rest };
}

/** As duas consultas do modo Comparar; desligado, não busca nada. */
export function useCompareData(kind: WidgetKind, from: string, to: string, group: FleetGroup | null, pair: ComparePair, enabled: boolean) {
  const cut = pairCut(group, pair);
  const run = enabled && !cut.fixed;
  const query = (g: FleetGroup) => {
    const gq = groupQuery(g);
    return {
      queryKey: ['dashboard', 'widget', kind, from, to, null, gq],
      queryFn: () => api.get<WidgetData>(`/dashboard/widget?kind=${kind}&from=${from}&to=${to}${gq}`),
      refetchInterval: 60_000,
      placeholderData: keepPreviousData,
      enabled: run,
    };
  };
  const qa = useQuery(query(cut.groups[0]));
  const qb = useQuery(query(cut.groups[1]));
  const failedA = useQueryFailed(qa);
  const failedB = useQueryFailed(qb);
  return {
    kind,
    pair,
    from,
    to,
    sides: PAIRS[pair].sides,
    /** O recorte de cada lado na URL (`&lots=E8`), para o detalhamento do dia abrir os mesmos carros. */
    gqs: [groupQuery(cut.groups[0]), groupQuery(cut.groups[1])] as const,
    fixed: cut.fixed,
    rest: cut.rest,
    // Em falha, o dado do período anterior sai da tela: números em travessão e o aviso com "Tentar de novo" no lugar do gráfico.
    data: (failedA || failedB ? [undefined, undefined] : [qa.data, qb.data]) as readonly [WidgetData | undefined, WidgetData | undefined],
    pending: run && !failedA && !failedB && (!qa.data || !qb.data),
    failed: failedA || failedB,
    retry: () => {
      if (failedA) void qa.refetch();
      if (failedB) void qb.refetch();
    },
    retrying: qa.isFetching || qb.isFetching,
    stale: !failedA && !failedB && (qa.isPlaceholderData || qb.isPlaceholderData),
    unit: qa.data?.unit ?? qb.data?.unit ?? UNIT_OF[kind] ?? 'count',
  };
}
export type CompareData = ReturnType<typeof useCompareData>;

/** O botão Comparar e, ligado, a escolha do par. */
export function CompareControls({ mode, onChange }: { mode: CompareMode; onChange: (m: CompareMode) => void }) {
  return (
    <>
      <button
        type="button"
        className={`wperiod__trigger cmp__toggle${mode.on ? ' is-on' : ''}`}
        aria-pressed={mode.on}
        title={mode.on ? 'Voltar ao número da frota' : 'Comparar dois grupos da frota no mesmo gráfico'}
        onClick={() => onChange({ ...mode, on: !mode.on })}
      >
        <GitCompareArrows size={13} aria-hidden className="wperiod__icon" />
        <span className="wperiod__label">Comparar</span>
      </button>
      {mode.on && (
        <span className="tp-segmented cmp__seg" role="radiogroup" aria-label="Grupos comparados">
          {PAIR_KEYS.map((p) => (
            <button key={p} type="button" role="radio" aria-checked={mode.pair === p} className={`tp-segmented__item${mode.pair === p ? ' is-active' : ''}`} onClick={() => onChange({ ...mode, pair: p })}>
              {PAIRS[p].label}
            </button>
          ))}
        </span>
      )}
    </>
  );
}

function targetOf(kind: WidgetKind, w: WidgetData | undefined): number | null {
  if (!w || w.value === null) return null;
  // MKBF: a meta do lado vem da API e só existe quando o lado tem uma tecnologia só (5.000 km diesel, 10.000 km elétrico).
  if (kind === 'mkbf') return w.mkbfTarget ?? null;
  if (kind === 'availability') return availabilityTargetPct(w);
  return null;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const fmt1 = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmt2 = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * Quebras no modo Comparar: os lados têm frotas de tamanhos muito diferentes (345 diesel × 111
 * elétricos), e o número bruto engana. A comparação é por carro: quebras do lado ÷ carros do lado
 * (o mesmo total de carros que o bloco mostra, o do recorte do lado).
 */
function perCar(v: number | null | undefined, w: WidgetData | undefined): number | null {
  const cars = w?.scope?.vehicles;
  return v === null || v === undefined || !cars ? null : v / cars;
}
/** O valor que o bloco compara: quebras por carro nas Quebras; o número do cartão nos outros. */
function compared(kind: WidgetKind, w: WidgetData | undefined): number | null {
  if (!w) return null;
  return kind === 'breakdowns' ? perCar(w.value, w) : w.value;
}
const fmtH = (v: number) => `${v.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} h`;

/** A frase de leitura: quem ficou acima e por quanto, e como cada um está contra a meta. */
function readingText(c: CompareData): string {
  const [sa, sb] = c.sides;
  const [wa, wb] = c.data;
  const va = compared(c.kind, wa);
  const vb = compared(c.kind, wb);
  if (va === null && vb === null) return 'Sem dados para este período.';
  if (va === null) return `${sa.label}: sem dados para este período.`;
  if (vb === null) return `${sb.label}: sem dados para este período.`;
  // Disponibilidade: a diferença sai dos números como aparecem nos blocos (uma casa), para a conta
  // da frase fechar com o que a pessoa lê (92,4% − 91,0% = 1,4 ponto). Quebras por carro: duas casas.
  const shown = (v: number) => (c.kind === 'availability' ? Math.round(v * 10) / 10 : c.kind === 'breakdowns' ? Math.round(v * 100) / 100 : v);
  const diff = shown(vb) - shown(va);
  const [hi, lo, vHi, vLo] = diff >= 0 ? [sb, sa, vb, va] : [sa, sb, va, vb];
  const pct = vLo !== 0 ? formatDelta(((vHi - vLo) / Math.abs(vLo)) * 100) : null;
  const parts: string[] = [];
  if (c.kind === 'availability') {
    parts.push(Math.abs(diff) < 0.05 ? `${sa.label} e ${sb.word.slice(2)} empataram no período` : `${cap(hi.word)} ficou ${fmt1(Math.abs(diff))} ${fmt1(Math.abs(diff)) === '1,0' ? 'ponto' : 'pontos'} acima d${lo.word} no período`);
  } else if (c.kind === 'mkbf') {
    parts.push(Math.round(Math.abs(diff)) === 0 ? `${sa.label} e ${sb.word.slice(2)} empataram no período` : `${cap(hi.word)} ficou ${formatNumber(Math.round(Math.abs(diff)))} km acima d${lo.word} no período${pct ? ` (${pct})` : ''}`);
  } else {
    // Por carro: "O AR9 teve 0,23 quebra por carro a mais que o E8 no período (+28,4%)".
    const n = Math.abs(shown(vb) - shown(va));
    parts.push(
      n < 0.005
        ? `${sa.label} e ${sb.word.slice(2)} tiveram as mesmas quebras por carro no período`
        : `${cap(hi.word)} teve ${fmt2(n)} ${n < 2 ? 'quebra' : 'quebras'} por carro a mais que ${lo.word} no período${pct ? ` (${pct})` : ''}`,
    );
  }
  const ta = targetOf(c.kind, wa);
  const tb = targetOf(c.kind, wb);
  if (ta !== null && tb !== null) {
    const okA = va >= ta;
    const okB = vb >= tb;
    parts.push(okA && okB ? 'os dois acima da meta' : !okA && !okB ? 'os dois abaixo da meta' : `só ${okA ? sa.word : sb.word} acima da meta`);
  }
  return `${parts.join('; ')}.`;
}

/** Os dois blocos de número, lado a lado, e a frase de leitura. Toma o lugar do número único do cartão. */
export function CompareBlocks({ c }: { c: CompareData }) {
  const { t } = useI18n();
  if (c.fixed) {
    return (
      <div className="cmp__reading" role="status">
        <ArrowLeftRight size={16} aria-hidden />
        <span>O recorte já fixa {c.fixed}; escolha o outro par.</span>
      </div>
    );
  }
  const loading = c.pending && !c.stale;
  return (
    <>
      <div className={`cmp__blocks${c.stale ? ' is-stale' : ''}`}>
        {c.sides.map((s, i) => {
          const w = c.data[i];
          const breakdowns = c.kind === 'breakdowns';
          // Quebras: o número é por carro; o total e os carros do lado vão como apoio, embaixo.
          const now = breakdowns ? compared(c.kind, w) : (w?.value ?? null);
          const before = breakdowns ? perCar(w?.previous, w) : (w?.previous ?? null);
          const value = !w ? null : breakdowns ? (now === null ? null : `${fmt2(now)} por carro`) : formatValue(w.value, w.unit);
          const delta = w && now !== null && before !== null && before !== 0 ? ((now - before) / Math.abs(before)) * 100 : null;
          const flat = delta !== null && Math.abs(delta) < 0.05;
          const tone = delta === null || flat ? 'neutral' : delta > 0 === (w?.higherIsBetter ?? true) ? 'good' : 'danger';
          const target = targetOf(c.kind, w);
          const targetOk = target !== null && w?.value !== null && w?.value !== undefined ? w.value >= target : null;
          const hours = c.kind === 'availability' ? availabilityHoursPerCar(w) : null;
          const targetHours = c.kind === 'availability' ? (w?.targetHoursPerCar ?? null) : null;
          const cars = w?.scope?.vehicles;
          return (
            <div key={s.value} className="cmp__side" style={{ '--cmp-color': s.color, animationDelay: `${i * 80}ms` } as CSSProperties}>
              <div className="cmp__side-head">
                <i className="cmp__dot" aria-hidden />
                <b>{s.label}</b>
                {cars !== undefined && !breakdowns && <span className="cmp__cars">{formatNumber(cars)} {cars === 1 ? 'carro' : 'carros'}</span>}
              </div>
              <div className="cmp__side-main">
                {c.failed ? <strong className="ind-card__value">—</strong> : loading || !w ? <span className="skeleton widget__sk" /> : <strong className="ind-card__value">{value ?? '—'}</strong>}
                {w && now !== null && (
                  <span
                    className={`dash-kpi__delta dash-kpi__delta--${tone}`}
                    title={w.previousRange ? t.dash.widgets.vsPreviousHint.replace('{r}', rangeLabel(w.previousRange.from, w.previousRange.to)) : undefined}
                  >
                    {delta === null || flat ? <Minus size={14} aria-hidden /> : delta > 0 ? <ArrowUpRight size={14} aria-hidden /> : <ArrowDownRight size={14} aria-hidden />}
                    {delta === null ? t.dash.widgets.noPrevious : formatDelta(delta)}
                  </span>
                )}
                {target !== null && (
                  <span className={`tp-badge ${targetOk ? 'tp-badge--success' : 'tp-badge--danger'}`} title={c.kind === 'availability' ? t.dash.widgets.availTargetHint : mkbfTargetHint(t.dash.widgets.mkbfTargetHint)}>
                    {t.dash.widgets.target.replace('{v}', (c.kind === 'mkbf' ? formatValue(target, 'km') : formatTargetPct(target)) ?? '')}
                  </span>
                )}
              </div>
              {c.kind === 'availability' && (
                <span className="cmp__side-note">
                  {w && w.value === null ? (
                    t.dash.widgets.noData
                  ) : hours !== null ? (
                    <>
                      <b>≈ {fmt1(hours)} h/dia por carro</b>
                      {targetHours !== null && <> · meta {fmtH(targetHours)}</>}
                    </>
                  ) : (
                    ' '
                  )}
                </span>
              )}
              {breakdowns && w && (
                <span className="cmp__side-note">
                  {now === null ? (
                    t.dash.widgets.noData
                  ) : (
                    <>
                      {formatNumber(w.value ?? 0)} {w.value === 1 ? 'quebra' : 'quebras'} · {formatNumber(cars ?? 0)} {cars === 1 ? 'carro' : 'carros'}
                    </>
                  )}
                </span>
              )}
              {c.kind === 'mkbf' && w && w.value === null && <span className="cmp__side-note">{t.dash.widgets.noData}</span>}
            </div>
          );
        })}
      </div>
      {!c.failed && (
        <div className={`cmp__reading${c.stale ? ' is-stale' : ''}`}>
          <ArrowLeftRight size={16} aria-hidden />
          <span>
            {loading ? 'Calculando a comparação' : readingText(c)}
            {c.rest && <em className="cmp__rest"> Recorte {groupLabel(c.rest)} nos dois lados.</em>}
          </span>
        </div>
      )}
    </>
  );
}

/**
 * Quebras por 100 carros, ponto a ponto: as quebras do ponto ÷ carros do lado × 100. A conta por
 * carro de um dia dá números pequenos demais para ler (0,03); por 100 carros, "3,2".
 */
function per100Cars(w: WidgetData): WidgetSeries | null {
  const cars = w.scope?.vehicles;
  if (!w.series || !cars) return null;
  return { ...w.series, points: w.series.points.map((p) => ({ ...p, value: p.value === null ? null : (p.value / cars) * 100 })) };
}

const fmtPer100 = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 1 });

const isoDayOf = (iso: string, n: number) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

/**
 * O que o clique num ponto abre: o dia (por dia), o dia do período (por hora, num dia só) ou o mês
 * (por mês, sem passar do período). A disponibilidade abre por dia: no mês, o último dia dele.
 */
function pointRange(key: string, bucket: string | undefined, from: string, to: string): { from: string; to: string } {
  if (bucket === 'hour') return { from: to, to };
  if (key.length === 7) {
    const last = isoDayOf(`${key}-01`, 32).slice(0, 8);
    const monthEnd = isoDayOf(`${last}01`, -1);
    const a = `${key}-01` < from ? from : `${key}-01`;
    const b = monthEnd > to ? to : monthEnd;
    return { from: a, to: b };
  }
  return { from: key, to: key };
}

/** O gráfico do modo Comparar, com o véu na troca de período ou de par. O clique no ponto abre os carros de cada lado. */
export function CompareChart({ c, label }: { c: CompareData; label: string }) {
  const { t } = useI18n();
  const [picked, setPicked] = useState<{ from: string; to: string } | null>(null);
  if (c.fixed) return <NoSeries text="Sem comparação para este recorte" />;
  const [wa, wb] = c.data;
  if (c.failed) return <CardError onRetry={c.retry} busy={c.retrying} />;
  if (!wa || !wb) return <ChartLoading />;
  const empty = (w: WidgetData) => !w.series || w.series.points.every((p) => p.value === null);
  const [sa, sb] = c.sides;
  const breakdowns = c.kind === 'breakdowns';
  // MKBF: a linha é o acumulado no período, como no cartão normal; o último ponto é o número do bloco.
  // Quebras: por 100 carros de cada lado, porque as frotas têm tamanhos diferentes.
  const line = (w: WidgetData) => (c.kind === 'mkbf' ? cumulativeMkbf(w.series) : breakdowns ? per100Cars(w) : w.series);
  const sides: [CompareDaySide, CompareDaySide] = [
    { label: sa.label, color: sa.color, gq: c.gqs[0] },
    { label: sb.label, color: sb.color, gq: c.gqs[1] },
  ];
  const bucket = wa.series?.bucket ?? wb.series?.bucket;
  return (
    <>
      <RefreshVeil active={c.stale} delay={0}>
        {empty(wa) && empty(wb) ? (
          <NoSeries text={t.dash.widgets.noData} />
        ) : (
          <CompareSeriesChart
            // Remonta na troca de par: as linhas desenham de novo, como na entrada.
            key={c.pair}
            a={{ label: sa.label, color: sa.color, target: targetOf(c.kind, wa), series: line(wa) }}
            b={{ label: sb.label, color: sb.color, target: targetOf(c.kind, wb), series: line(wb) }}
            unit={c.unit}
            label={label}
            note={breakdowns ? 'quebras por 100 carros' : undefined}
            format={breakdowns ? fmtPer100 : (v) => formatValue(v, c.unit) ?? ''}
            onPick={(key) => setPicked(pointRange(key, bucket, c.from, c.to))}
          />
        )}
      </RefreshVeil>
      {picked && c.kind === 'availability' && <AvailabilityCarsDrawer day={picked.to} sides={sides} onClose={() => setPicked(null)} />}
      {picked && c.kind !== 'availability' && <CompareBreakdownsDrawer from={picked.from} to={picked.to} sides={sides} title={label} onClose={() => setPicked(null)} />}
    </>
  );
}
