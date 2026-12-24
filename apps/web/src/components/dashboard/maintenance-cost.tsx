import { useState, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import {
  formatReaisPerKmFloor,
  formatReaisScaled,
  formatReaisShort,
  formatSharePct,
  formatShareSplit,
  reaisScale,
  type DashboardVehicle,
  type DashboardWidgetPref,
  type IaMaintenanceCostReadingBody,
  type MaintenanceCost,
  type WidgetPeriod,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { formatDelta } from '@/lib/figures';
import { rangeLabel } from '@/lib/period';
import { useI18n } from '@/i18n/i18n.context';
import { useUiState } from '@/features/auth/use-ui-pref';
import { InfoTip } from '@/components/ui/info-tip';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { useCarLabel } from '@/components/ui/car-code';
import { MaintenanceCostChart } from '@/components/charts/charts';
import { groupLabel, groupQuery, normalizeGroup, type FleetGroup } from '@/lib/fleet-group';
import { useIa } from '@/features/ia/ia.context';
import { CardIaButton, CardReadingPanel } from './indicators-reading';
import { burndownGroupParams } from './preventive-burndown-group';
import { WidgetFleetPicker } from './fleet-picker';
import { CardError, ChartLoading, NoSeries, useQueryFailed } from './chart-cards';
import { WidgetPeriodPicker, fmtDay, resolveWidgetPeriod } from './widgets';

/** Os lados do custo, na ordem padrão; `tone` é a cor da série no gráfico (ponto do rótulo e barra). */
type SideKey = 'preventive' | 'onCondition' | 'corrective';
const SIDES: { key: SideKey; tone: 'prev' | 'cond' | 'corr' }[] = [
  { key: 'preventive', tone: 'prev' },
  { key: 'onCondition', tone: 'cond' },
  { key: 'corrective', tone: 'corr' },
];

/** Onde o recorte do cartão fica salvo na conta. */
const GROUP_PREF = 'dash.maintenanceCost.group';
const VEHICLE_PREF = 'dash.maintenanceCost.vehicle';

/**
 * Cartão grande "Custo de manutenção": o custo das peças aplicadas nas fichas do período,
 * preventiva, On-Condition (pneu e recapagem trocados pelo estado) e corretiva (não há mão de obra
 * nos dados). O número principal é a fatia da
 * preventiva no custo, com a variação em pontos percentuais; embaixo, o valor e o custo por km de
 * cada lado, o gráfico empilhado (por dia, semana ou mês) e os grupos de peça que mais pesam na
 * corretiva. Endpoint próprio (/dashboard/maintenance-cost), com a leitura da ia.Transppass do
 * próprio cartão, no mesmo período e recorte.
 * Os três valores e o total saem na mesma unidade (a do total) e o maior vem primeiro, em destaque,
 * com a fatia do custo; as três fatias são calculadas juntas e fecham 100. A barra de composição
 * repete a proporção.
 */
export function MaintenanceCostCard({
  pref,
  grip,
  vehicles,
  onPeriod,
  onRemove,
  onApplyGroupAll,
}: {
  pref: DashboardWidgetPref;
  grip?: ReactNode;
  vehicles: DashboardVehicle[];
  onPeriod: (p: WidgetPeriod) => void;
  onRemove: () => void;
  /** "Aplicar a todos os cartões": o mesmo recorte da frota nos outros cartões de indicador. */
  onApplyGroupAll: (group: FleetGroup | null) => void;
}) {
  const { t } = useI18n();
  const meta = t.dash.widgets.kinds.maintenanceCost;
  const about = t.dash.widgets.about.maintenanceCost;
  const b = t.dash.widgets.maintenanceCost;
  const carLabel = useCarLabel();
  const { from, to } = resolveWidgetPeriod(pref.period);
  const [savedGroup, setGroup] = useUiState<FleetGroup | null>(GROUP_PREF, null);
  const [savedVehicle, setVehicle] = useUiState<string | null>(VEHICLE_PREF, null);
  // Um carro vale sobre o recorte (a mesma regra dos outros cartões); o recorte fica guardado.
  const vehicleId = savedVehicle || null;
  const group = vehicleId ? null : normalizeGroup(savedGroup);
  const gq = vehicleId ? `&vehicleId=${encodeURIComponent(vehicleId)}` : groupQuery(group);
  const query = useQuery({
    queryKey: ['dashboard', 'maintenance-cost', from, to, gq],
    queryFn: () => api.get<MaintenanceCost>(`/dashboard/maintenance-cost?from=${from}&to=${to}${gq}`),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const failed = useQueryFailed(query);
  const d = failed ? undefined : query.data;
  const stale = query.isPlaceholderData;
  const settled = !!d && !stale;
  const iaOn = useIa().status?.enabled ?? false;
  const [iaOpen, setIaOpen] = useState(false);
  const iaBody: IaMaintenanceCostReadingBody = { from, to, ...(vehicleId ? { vehicleId } : burndownGroupParams(group)) };
  const carName = vehicleId ? carLabel(vehicles.find((v) => v.id === vehicleId)?.code ?? d?.vehicle?.code ?? '') : '';
  const iaScope = vehicleId ? `${t.dash.widgets.ia.oneCar} ${carName}`.trim() : group ? t.dash.widgets.ia.cut.replace('{g}', groupLabel(group)) : t.dash.widgets.ia.fleet;
  // O período pedido troca na hora; com a resposta, o que a conta usou (encurtado só pela remessa da frota).
  const shownFrom = settled ? d.used.from : from;
  const shownTo = settled ? d.used.to : to;
  const empty = !!d && d.total <= 0;
  const deltaTone = d && d.shareDelta !== null && !empty ? (d.shareDelta >= 0.05 ? ' is-good' : d.shareDelta <= -0.05 ? ' is-danger' : '') : '';
  // Os três lados na ordem do valor do período (empate mantém Preventiva, Pneus, Corretiva) e na
  // mesma unidade, a do total, que aparece ao lado: "R$ 0,34 mi" e "R$ 2,04 mi" com "Total R$ 2,68 mi",
  // nunca "R$ 344 mil" nem "R$ 889 mil" ao lado de "Total R$ 1,21 mi".
  const has = !!d && !empty;
  // Sem resposta: carregando (esqueleto, sem nomear os lados: a ordem ainda não é conhecida) ou falha.
  const loading = !d && !failed;
  const sideLabel: Record<SideKey, string> = { preventive: b.preventive, onCondition: b.onCondition, corrective: b.corrective };
  const sorted = SIDES.map((s) => ({ ...s, cost: has ? d[s.key].cost : 0, perKm: has ? d[s.key].perKm : null })).sort((x, y) => y.cost - x.cost);
  // As fatias saem juntas, fechando 100; números, texto da barra e dica dos segmentos usam o mesmo trio.
  const shares = formatShareSplit(sorted.map((s) => s.cost));
  const ordered = sorted.map((s, i) => ({ ...s, pct: shares[i] ?? '' }));
  const scale = reaisScale(has ? d.total : 0);
  const blank = (v: ReactNode) => (loading ? <span className="skeleton mcost__sk" /> : has ? v : <span className="mcost__dash">—</span>);
  // Custo por km do lado: sem km no período, o texto curto (o completo na dica); lado zerado não tem linha.
  const perKm = (s: { cost: number; perKm: number | null }) => (s.cost <= 0 ? '' : s.perKm === null ? b.perKmNone : formatReaisPerKmFloor(s.perKm));
  const prevPct = ordered.find((s) => s.key === 'preventive')?.pct ?? '';
  const kmTitle =
    d && d.km > 0 && d.perKmThrough
      ? b.perKmHint.replace('{k}', formatNumber(Math.round(d.km))).replace('{d}', d.perKmThrough.split('-').reverse().slice(0, 2).join('/'))
      : undefined;

  return (
    <article
      data-kind={pref.kind}
      className={`ind-card ind-card--large mcost widget--neutral${query.isFetching ? ' is-refreshing' : ''}${stale ? ' is-stale' : ''}`}
      aria-label={meta.label}
    >
      <div className="widget__head">
        <span className="widget__title">
          {grip}
          <span className="tp-kpi__label" title={meta.label}><span className="widget__title-text">{meta.label}</span></span>
          <InfoTip label={`${t.dash.widgets.about.title}: ${meta.label}`} align="center" className="widget__info">
            <span className="tp-tip__title"><i className="tp-tip__dot" aria-hidden />{meta.label}</span>
            <span className="tp-tip__body"><b>{t.dash.widgets.about.goal}:</b> {about.goal}</span>
            <span className="tp-tip__body"><b>{t.dash.widgets.about.formula}:</b> {about.formula}</span>
          </InfoTip>
        </span>
        <span className="ind-card__range tp-muted" title={rangeLabel(shownFrom, shownTo)}>{rangeLabel(shownFrom, shownTo)}</span>
        {/* A leitura da ia.Transppass fica no cabeçalho, ao lado do fechar: a barra de filtros cabe numa linha. */}
        {iaOn && <CardIaButton open={iaOpen} onToggle={() => setIaOpen((v) => !v)} />}
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm widget__remove" onClick={onRemove} aria-label={t.dash.widgets.remove} title={t.dash.widgets.remove}>
          <X size={14} aria-hidden />
        </button>
      </div>
      <div className="widget__filters">
        <WidgetPeriodPicker value={pref.period} onChange={onPeriod} previousRange={settled && !empty ? d.previousRange : null} />
        <WidgetFleetPicker
          vehicleId={vehicleId}
          group={group}
          vehicles={vehicles}
          count={group && settled ? (d.fleetScope?.vehicles ?? null) : null}
          onChange={(next) => {
            setVehicle(next.vehicleId);
            if (!next.vehicleId) setGroup(next.group);
          }}
          onApplyAll={(g) => {
            setVehicle(null);
            setGroup(g);
            onApplyGroupAll(g);
          }}
        />
      </div>

      {/* O maior gasto do período vem primeiro, em corpo maior; os três na mesma unidade (a do total). */}
      <div className="ind-card__headline mcost__kpis" aria-busy={loading || undefined}>
        {ordered.map((s, i) => (
          <div key={loading ? i : s.key} className={`pbd__kpi mcost__side${loading ? '' : ` mcost__side--${s.tone}`}${i === 0 ? ' mcost__lead' : ''}`}>
            {loading ? (
              <span className="tp-kpi__label" aria-hidden><span className="skeleton mcost__sk-label" /></span>
            ) : (
              <span className="tp-kpi__label" title={s.key === 'onCondition' ? b.onConditionHint : undefined}>{sideLabel[s.key]}</span>
            )}
            <strong>{blank(formatReaisScaled(s.cost, scale))}</strong>
            <small>
              <span className="mcost__pct">{has ? b.ofCost.replace('{v}', s.pct) : ''}</span>
              <span className="mcost__km" title={has && s.cost > 0 ? (s.perKm === null ? b.perKmNoneHint : kmTitle) : undefined}>{has ? perKm(s) : ''}</span>
            </small>
          </div>
        ))}
        {/* Quanto da verba de peças foi para a preventiva, com a variação. Subir é bom. */}
        <div className={`pbd__kpi mcost__share${deltaTone}`}>
          <span className="tp-kpi__label" title={b.shareHint}>{b.share}</span>
          <strong>{blank(d?.preventiveShare === null || d?.preventiveShare === undefined ? '—' : prevPct)}</strong>
          <small title={has && d.previous.total > 0 ? b.deltaHint.replace('{p}', formatSharePct(d.previous.preventiveShare ?? 0)) : undefined}>
            {has ? (d.shareDelta === null ? b.previousNone : b.vsPrevious.replace('{d}', formatDelta(d.shareDelta, ' pp'))) : ''}
          </small>
        </div>
        {/* A composição numa barra só, na ordem e nas cores dos números; lado zerado não ganha segmento. */}
        <div className="mcost__comp">
          <span
            className="mcost__comp-track"
            role="img"
            aria-label={
              has
                ? b.compositionOf.replace('{l}', ordered.map((s) => `${sideLabel[s.key]} ${s.pct}`).join(', '))
                : d
                  ? `${b.composition}: ${t.dash.widgets.noChart}`
                  : failed
                    ? `${b.composition}: ${t.dash.widgets.loadError}`
                    : b.composition
            }
          >
            {has &&
              ordered
                .filter((s) => s.cost > 0)
                .map((s) => (
                  <i
                    key={s.key}
                    className={`mcost__side--${s.tone}`}
                    style={{ flexGrow: (s.cost / d.total) * 100 }}
                    title={b.segment.replace('{n}', sideLabel[s.key]).replace('{v}', formatReaisScaled(s.cost, scale)).replace('{p}', s.pct)}
                  />
                ))}
          </span>
          <span className="mcost__comp-total">
            <span>{b.total}</span>
            <b>{loading ? <span className="skeleton mcost__sk" /> : has ? formatReaisScaled(d.total, scale) : '—'}</b>
          </span>
        </div>
      </div>

      <div className="ind-card__chart mcost__body">
        {iaOn && iaOpen && (
          <CardReadingPanel
            label={meta.label}
            path="/ia/indicators/card/maintenance-cost"
            queryKey={['ia', 'card', 'maintenanceCost', from, to, gq]}
            body={iaBody}
            question={t.dash.widgets.ia.question.replace('{k}', meta.label).replace('{p}', rangeLabel(from, to)).replace('{s}', iaScope)}
            onClose={() => setIaOpen(false)}
          />
        )}
        {!d || (stale && query.isError) ? (
          failed ? <CardError onRetry={() => void query.refetch()} busy={query.isFetching} /> : <ChartLoading />
        ) : empty ? (
          <RefreshVeil active={stale} delay={0}>
            <NoSeries />
          </RefreshVeil>
        ) : (
          <RefreshVeil active={stale} delay={0}>
            <div className="mcost__grid">
              <MaintenanceCostChart
                points={d.series}
                bucket={d.bucket}
                labels={{ months: t.dash.widgets.burndown.months, preventive: b.preventive, onCondition: b.onCondition, corrective: b.corrective, total: b.total, share: b.share, weekOf: b.weekOf }}
              />
              <section className="mcost__top" aria-label={b.topTitle}>
                <span className="ind-card__foot-label" title={b.topHint}>{b.topTitle}</span>
                <ol className="mcost__top-list">
                  {d.topCorrective.map((c) => (
                    <li key={c.key} className="mcost__top-item">
                      <span className="mcost__top-name" title={c.label}>{c.label}</span>
                      <span className="mcost__top-num">
                        <b>{formatReaisShort(c.cost)}</b>
                        <em title={b.topShare.replace('{v}', formatSharePct(c.share))}>{formatSharePct(c.share)}</em>
                      </span>
                      <span className="mcost__top-bar" aria-hidden>
                        <i style={{ width: `${Math.max(0, Math.min(100, c.share * 100))}%` }} />
                      </span>
                    </li>
                  ))}
                </ol>
              </section>
            </div>
          </RefreshVeil>
        )}
      </div>

      {d && !empty && (
        <div className={`ind-card__foot mcost__foot${stale ? ' is-stale' : ''}`}>
          <span>
            {stale
              ? rangeLabel(from, to)
              : d.fellBack
                ? b.fellBack.replace('{d}', fmtDay(d.used.to))
                : b.period.replace('{p}', rangeLabel(d.previousRange.from, d.previousRange.to))}
          </span>
          <span>{b.partsOnly}</span>
        </div>
      )}
    </article>
  );
}
