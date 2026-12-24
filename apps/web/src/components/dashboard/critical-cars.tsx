import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import {
  formatReaisShort,
  VEHICLE_CLASS_LABELS,
  VEHICLE_STATUS_LABELS,
  VEHICLE_TECHNOLOGY_LABELS,
  type CriticalCarRow,
  type CriticalCars,
  type CriticalCriterion,
  type DashboardWidgetPref,
  type IaCriticalCarsReadingBody,
  type VehicleClass,
  type WidgetPeriod,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { rangeLabel } from '@/lib/period';
import { useI18n } from '@/i18n/i18n.context';
import { useUiState } from '@/features/auth/use-ui-pref';
import { InfoTip } from '@/components/ui/info-tip';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { CarCode } from '@/components/ui/car-code';
import { groupLabel, groupQuery, normalizeGroup, type FleetGroup } from '@/lib/fleet-group';
import { useIa } from '@/features/ia/ia.context';
import { useVehicleOfficeStatus } from '@/components/garage/use-office-status';
import { CardIaButton, CardReadingPanel } from './indicators-reading';
import { burndownGroupParams } from './preventive-burndown-group';
import { WidgetFleetPicker } from './fleet-picker';
import { CardError, ChartLoading, NoSeries, useQueryFailed } from './chart-cards';
import { WidgetPeriodPicker, fmtDay, resolveWidgetPeriod } from './widgets';
import { CRITICAL_GROUP_PREF, CRITICAL_VIEW_PREF } from './critical-cars-prefs';

type View = 'summary' | 'ranking';

/** Estados em que o carro está rodando ou pronto: os outros entram no motivo ("agora: fila da oficina"). */
const RUNNING = new Set(['AVAILABLE', 'IN_LINE']);

const pctText = (share: number | null) => (share === null ? '—' : `${Math.round(share * 100).toLocaleString('pt-BR')}%`);
const dec1 = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
/** Preenche "{c}" de um texto do dicionário; o valor pode ser um nó (negrito). */
function fill(template: string, vars: Record<string, ReactNode>): ReactNode[] {
  return template.split(/(\{\w+\})/g).map((part, i) => {
    const m = /^\{(\w+)\}$/.exec(part);
    return m && m[1] && m[1] in vars ? <span key={i}>{vars[m[1]]}</span> : part;
  });
}
const text = (template: string, vars: Record<string, string | number>) => template.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ''));

type Dict = ReturnType<typeof useI18n>['t']['dash']['widgets']['criticalCars'];

/** O motivo curto do carro, pelo critério que mais pesa na nota dele. */
function reasonOf(r: CriticalCarRow, b: Dict, fleetPerKm: number | null, office: string | null): string {
  const w = b.why;
  const sys = r.systems[0];
  let main: string;
  switch (r.main) {
    case 'custoCorretivo': {
      const c = formatReaisShort(r.correctiveCost);
      // "Com só X km": o custo por km do carro passa de 10× o da frota (rodou pouco e gastou muito).
      main = r.km <= 0 ? text(w.costNoKm, { c }) : fleetPerKm && r.correctivePerKm !== null && r.correctivePerKm >= fleetPerKm * 10 ? text(w.cost, { c, k: formatNumber(r.km) }) : text(w.costPlain, { c });
      break;
    }
    case 'reincidencias': {
      const other = r.systems[1];
      main = sys ? (other ? text(w.returnsMore, { s: sys.label, r: sys.returns, o: other.label.toLowerCase(), r2: other.returns }) : text(w.returns, { s: sys.label, r: sys.returns })) : text(w.breakdowns, { n: r.breakdowns });
      break;
    }
    case 'horasParadas':
      main = r.retainedDays ? text(w.down, { h: formatNumber(r.downHours ?? 0), d: r.retainedDays }) : text(w.downPlain, { h: formatNumber(r.downHours ?? 0) });
      break;
    default:
      main = sys
        ? `${text(w.breakdowns, { n: r.breakdowns })}; ${text(w.systemBack, { s: sys.label.toLowerCase(), r: sys.returns })}`
        : r.mkbf !== null
          ? text(w.breakdownsMkbf, { n: r.breakdowns, k: formatNumber(r.mkbf) })
          : text(w.breakdowns, { n: r.breakdowns });
  }
  // Carro na oficina: o nome que a Garagem dá ("serviço", "bacalhau"), o mesmo de toda tela.
  if (office) return `${main}; ${text(w.now, { s: office.toLowerCase() })}`;
  return RUNNING.has(r.status) ? main : `${main}; ${text(w.now, { s: (VEHICLE_STATUS_LABELS[r.status] ?? r.status).toLowerCase() })}`;
}

/** "Articulado 23M" (a classe do cadastro); sem classe, a tecnologia. */
const groupOf = (r: CriticalCarRow) => (r.vehicleClass ? (VEHICLE_CLASS_LABELS[r.vehicleClass as VehicleClass] ?? r.vehicleClass) : VEHICLE_TECHNOLOGY_LABELS[r.technology]);

/**
 * Cartão grande "Carros críticos": os carros que mais pesam no período (quebras, custo corretivo
 * de peças, reincidência e horas paradas) e quanto eles concentram da frota. Duas visões no mesmo
 * cartão (salvas na conta): o Resumo (a fatia dos 10 em cada critério e os 5 que mais pesam) e o
 * Ranking (a tabela dos 10). Clicar num carro abre a ficha dele na aba Raio-x, no mesmo período.
 * A conta é a mesma da ferramenta carros_criticos da ia.Transppass.
 */
export function CriticalCarsCard({
  pref,
  grip,
  onPeriod,
  onRemove,
  onApplyGroupAll,
}: {
  pref: DashboardWidgetPref;
  grip?: ReactNode;
  onPeriod: (p: WidgetPeriod) => void;
  onRemove: () => void;
  onApplyGroupAll: (group: FleetGroup | null) => void;
}) {
  const { t } = useI18n();
  const meta = t.dash.widgets.kinds.criticalCars;
  const about = t.dash.widgets.about.criticalCars;
  const b = t.dash.widgets.criticalCars;
  const navigate = useNavigate();
  const { from, to } = resolveWidgetPeriod(pref.period);
  const [savedGroup, setGroup] = useUiState<FleetGroup | null>(CRITICAL_GROUP_PREF, null);
  const [savedView, setView] = useUiState<View>(CRITICAL_VIEW_PREF, 'summary');
  const view: View = savedView === 'ranking' ? 'ranking' : 'summary';
  const group = normalizeGroup(savedGroup);
  const gq = groupQuery(group);
  const query = useQuery({
    queryKey: ['dashboard', 'critical-cars', from, to, gq],
    queryFn: () => api.get<CriticalCars>(`/dashboard/critical-cars?from=${from}&to=${to}${gq}`),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const failed = useQueryFailed(query);
  const d = failed ? undefined : query.data;
  const stale = query.isPlaceholderData;
  const settled = !!d && !stale;
  const iaOn = useIa().status?.enabled ?? false;
  const officeOf = useVehicleOfficeStatus();
  const [iaOpen, setIaOpen] = useState(false);
  const iaBody: IaCriticalCarsReadingBody = { from, to, ...burndownGroupParams(group) };
  const iaScope = group ? t.dash.widgets.ia.cut.replace('{g}', groupLabel(group)) : t.dash.widgets.ia.fleet;
  // O período pedido troca na hora; com a resposta, o que a conta usou (encurtado só pelo km da frota).
  const shownFrom = settled ? d.used.from : from;
  const shownTo = settled ? d.used.to : to;
  const empty = !!d && d.ranking.length === 0;
  const fleetPerKm = d && d.km > 0 ? d.totals.correctiveCost / d.km : null;
  const open = (r: CriticalCarRow) => {
    if (!d) return;
    const qs = new URLSearchParams({ aba: 'raio-x', de: d.used.from, ate: d.used.to });
    navigate(`/frota/${r.vehicleId}?${qs.toString()}`);
  };
  const lead = d && !empty ? (d.top.count === 1 ? b.leadOne : group ? b.leadCut : b.leadFleet) : '';
  const hasDown = !!d && d.criteria.includes('horasParadas');
  const bars = d
    ? [
        { key: 'cost', label: b.barCost, share: d.shares.correctiveCost, v: formatReaisShort(d.top.correctiveCost), total: formatReaisShort(d.totals.correctiveCost) },
        { key: 'breakdowns', label: b.barBreakdowns, share: d.shares.breakdowns, v: formatNumber(d.top.breakdowns), total: formatNumber(d.totals.breakdowns) },
        { key: 'down', label: b.barDown, share: hasDown ? d.shares.downHours : null, v: `${formatNumber(d.top.downHours ?? 0)} h`, total: `${formatNumber(d.totals.downHours ?? 0)} h` },
        { key: 'returns', label: b.barReturns, share: d.shares.returns, v: formatNumber(d.top.returns), total: formatNumber(d.totals.returns) },
      ]
    : [];
  const perCar =
    d && !empty && d.perCar.breakdowns !== null
      ? text(hasDown && d.perCar.downHours !== null ? b.perCar : b.perCarNoDown, {
          q: text(Math.round(d.perCar.breakdowns * 10) / 10 >= 2 ? b.breakdownsMany : b.breakdownsOne, { n: dec1(d.perCar.breakdowns) }),
          c: formatReaisShort(d.perCar.correctiveCost ?? 0),
          h: `${formatNumber(Math.round(d.perCar.downHours ?? 0))} h`,
        })
      : '';
  const bold = (r: CriticalCarRow, c: CriticalCriterion) => (d && (r.positions[c] ?? Infinity) <= d.cut ? ' is-top' : '');

  return (
    <article
      data-kind={pref.kind}
      className={`ind-card ind-card--large crit widget--neutral${query.isFetching ? ' is-refreshing' : ''}${stale ? ' is-stale' : ''}`}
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
        <WidgetPeriodPicker value={pref.period} onChange={onPeriod} noCompare />
        <WidgetFleetPicker
          vehicleId={null}
          group={group}
          carTab={false}
          count={group && settled ? (d.fleetScope?.vehicles ?? null) : null}
          onChange={(next) => setGroup(next.group)}
          onApplyAll={(g) => {
            setGroup(g);
            onApplyGroupAll(g);
          }}
        />
        <span className="tp-segmented crit__view" role="radiogroup" aria-label={b.viewLabel}>
          {(['summary', 'ranking'] as const).map((k) => (
            <button key={k} type="button" role="radio" aria-checked={view === k} className={`tp-segmented__item${view === k ? ' is-active' : ''}`} onClick={() => setView(k)}>
              {k === 'summary' ? b.summary : b.ranking}
            </button>
          ))}
        </span>
      </div>

      <div className="ind-card__headline crit__lead">
        {d ? <strong className="crit__count">{empty ? '—' : d.top.count}</strong> : failed ? <strong className="crit__count">—</strong> : <span className="skeleton pbd__sk" />}
        {d && !empty && (
          <span className="crit__lead-text">
            {fill(lead, { c: <b>{pctText(d.shares.correctiveCost)}</b>, q: <b>{pctText(d.shares.breakdowns)}</b>, n: formatNumber(d.running) })}
          </span>
        )}
      </div>

      <div className="ind-card__chart crit__body">
        {iaOn && iaOpen && (
          <CardReadingPanel
            label={meta.label}
            path="/ia/indicators/card/critical-cars"
            queryKey={['ia', 'card', 'criticalCars', from, to, gq]}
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
            {view === 'summary' ? (
              <div className="crit__summary">
                <div className="crit__bars">
                  {bars.map((x) => (
                    <div key={x.key} className="crit__bar" title={x.share === null ? b.noDown : text(b.barHint, { v: x.v, k: d.top.count, t: x.total })}>
                      <span className="crit__bar-label">{x.label}</span>
                      <b className="crit__bar-value">{pctText(x.share)}</b>
                      <span className="crit__bar-track" aria-hidden>
                        <i style={{ width: `${Math.max(0, Math.min(100, (x.share ?? 0) * 100))}%` }} />
                      </span>
                    </div>
                  ))}
                </div>
                <section className="crit__five" aria-label={b.topFive}>
                  <span className="ind-card__foot-label">{b.topFive}</span>
                  <ol className="crit__five-list">
                    {d.ranking.slice(0, 5).map((r) => {
                      const why = reasonOf(r, b, fleetPerKm, officeOf(r.vehicleId, r.status)?.label ?? null);
                      return (
                        <li key={r.vehicleId}>
                          <button type="button" className="crit__five-row" onClick={() => open(r)} title={text(b.open, { c: r.ccoPrefix ?? r.code })}>
                            <span className="crit__car"><CarCode code={r.code} prefix={r.ccoPrefix} /></span>
                            <span className="crit__why" title={why}>{why}</span>
                            {/* O motivo é categoria, não estado: selo cinza neutro. */}
                            <span className="tp-badge tp-badge--status crit__tag">{b.tags[r.main]}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                </section>
              </div>
            ) : (
              <div className="tp-table-wrap crit__table-wrap">
                <table className="tp-table tp-table--compact crit__table">
                  <thead>
                    <tr>
                      <th className="is-num crit__pos">#</th>
                      <th className="crit__col-car">{b.colCar}</th>
                      <th className="crit__col-why">{b.colWhy}</th>
                      <th className="is-num crit__col-n">{b.colBreakdowns}</th>
                      <th className="is-num crit__col-cost">{b.colCost}</th>
                      <th className="is-num crit__col-n">{b.colReturns}</th>
                      <th className="is-num crit__col-n">{b.colDown}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.ranking.map((r) => {
                      const why = reasonOf(r, b, fleetPerKm, officeOf(r.vehicleId, r.status)?.label ?? null);
                      return (
                        <tr key={r.vehicleId} className="crit__row" onClick={() => open(r)}>
                          <td className="is-num crit__pos tp-muted">{r.rank}</td>
                          <td className="crit__carcell">
                            <button type="button" className="crit__car-btn" onClick={(e) => { e.stopPropagation(); open(r); }} title={text(b.open, { c: r.ccoPrefix ?? r.code })}>
                              <CarCode code={r.code} prefix={r.ccoPrefix} />
                            </button>
                            <span className="crit__grp">{groupOf(r)}</span>
                            <span className="crit__sub crit__sub-why" title={why}>{why}</span>
                          </td>
                          <td className="crit__col-why"><span className="crit__why" title={why}>{why}</span></td>
                          <td className={`is-num${bold(r, 'quebras')}`}>{formatNumber(r.breakdowns)}</td>
                          <td className={`is-num${bold(r, 'custoCorretivo')}`}>{formatReaisShort(r.correctiveCost)}</td>
                          <td className={`is-num${bold(r, 'reincidencias')}`}>{formatNumber(r.returns)}</td>
                          <td className={`is-num${bold(r, 'horasParadas')}`}>{r.downHours === null ? '—' : `${formatNumber(r.downHours)} h`}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </RefreshVeil>
        )}
      </div>

      {d && !empty && (
        <div className={`ind-card__foot crit__foot${stale ? ' is-stale' : ''}`}>
          {view === 'summary' ? (
            <span>{[d.fellBack && d.dataThrough ? text(b.fellBack, { d: fmtDay(d.dataThrough) }) : '', d.breakdownsThrough ? `quebras até ${fmtDay(d.breakdownsThrough)}` : '', perCar].filter(Boolean).join(' · ')}</span>
          ) : (
            <>
              <span>{text(group ? b.legendCut : b.legend, { n: d.cut })}</span>
              <span>{b.clickHint}</span>
            </>
          )}
        </div>
      )}
    </article>
  );
}
