import { useState, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import {
  formatReaisPerKm,
  formatReaisShort,
  formatSharePct,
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
import { ChartLoading, NoSeries } from './chart-cards';
import { WidgetPeriodPicker, fmtDay, resolveWidgetPeriod } from './widgets';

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
  const d = query.data;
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
  const perKm = (v: number | null) => (v === null ? b.perKmNone : formatReaisPerKm(v));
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
        {iaOn && <CardIaButton open={iaOpen} onToggle={() => setIaOpen((v) => !v)} />}
      </div>

      <div className="ind-card__headline pbd__kpis mcost__kpis">
        {/* O número principal: quanto da verba de peças foi para a preventiva. Subir é bom. */}
        <div className={`pbd__kpi mcost__share${deltaTone}`}>
          <span className="tp-kpi__label" title={b.shareHint}>{b.share}</span>
          {d ? <strong>{empty || d.preventiveShare === null ? '—' : formatSharePct(d.preventiveShare)}</strong> : <span className="skeleton pbd__sk" />}
          {d && !empty && (
            <small title={d.previous.total > 0 ? b.deltaHint.replace('{p}', formatSharePct(d.previous.preventiveShare ?? 0)) : undefined}>
              {d.shareDelta === null ? b.previousNone : b.vsPrevious.replace('{d}', formatDelta(d.shareDelta, ' pp'))}
            </small>
          )}
        </div>
        <div className="pbd__kpi mcost__side mcost__side--prev">
          <span className="tp-kpi__label">{b.preventive}</span>
          {d ? <strong>{empty ? '—' : formatReaisShort(d.preventive.cost)}</strong> : <span className="skeleton pbd__sk" />}
          {d && !empty && <small title={kmTitle}>{perKm(d.preventive.perKm)}</small>}
        </div>
        <div className="pbd__kpi mcost__side mcost__side--cond">
          <span className="tp-kpi__label" title={b.onConditionHint}>{b.onCondition}</span>
          {d ? <strong>{empty ? '—' : formatReaisShort(d.onCondition.cost)}</strong> : <span className="skeleton pbd__sk" />}
          {d && !empty && <small title={kmTitle}>{perKm(d.onCondition.perKm)}</small>}
        </div>
        <div className="pbd__kpi mcost__side mcost__side--corr">
          <span className="tp-kpi__label">{b.corrective}</span>
          {d ? <strong>{empty ? '—' : formatReaisShort(d.corrective.cost)}</strong> : <span className="skeleton pbd__sk" />}
          {d && !empty && <small title={kmTitle}>{perKm(d.corrective.perKm)}</small>}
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
          query.isError ? <NoSeries text={t.dash.widgets.loadError} /> : <ChartLoading />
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
