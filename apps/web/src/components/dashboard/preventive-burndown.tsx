import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import {
  PREVENTIVE_BURNDOWN_STATUSES,
  type DashboardWidgetPref,
  type PreventiveBurndown,
  type PreventiveBurndownItem,
  type PreventiveBurndownStatus,
  type WidgetPeriod,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { preventiveBurndownTone } from '@/lib/tones';
import { useTableFilters } from '@/lib/table-filters';
import { usePager } from '@/lib/pager';
import { useI18n } from '@/i18n/i18n.context';
import { useUiState } from '@/features/auth/use-ui-pref';
import { Drawer } from '@/components/ui/drawer';
import { InfoTip } from '@/components/ui/info-tip';
import { Pager } from '@/components/ui/pager';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { PreventiveBurndownChart } from '@/components/charts/charts';
import { ChartLoading, NoSeries } from './chart-cards';
import { WidgetPeriodPicker, fmtDay, formatValue, resolveWidgetPeriod } from './widgets';

/** "nov/2026" a partir de "2026-11". */
function monthText(month: string, months: readonly string[]): string {
  return `${months[Number(month.slice(5, 7)) - 1] ?? month.slice(5, 7)}/${month.slice(0, 4)}`;
}

/** Ordem da coluna de situação: o que pede ação primeiro. */
const STATUS_ORDER: Record<PreventiveBurndownStatus, number> = { overdue: 0, late: 1, pending: 2, done: 3 };

/**
 * Cartão grande "Preventivas: planejadas x executadas": o burndown do mês das
 * preventivas por km. O burndown é mensal, então o período do cartão (o mesmo
 * seletor dos outros) vale pelo mês em que termina, e o subtítulo diz qual.
 * Tem endpoint próprio (/dashboard/preventive-burndown), fora da série
 * genérica dos widgets e da leitura da IA.
 */
export function PreventiveBurndownCard({
  pref,
  grip,
  onPeriod,
  onRemove,
}: {
  pref: DashboardWidgetPref;
  grip?: ReactNode;
  onPeriod: (p: WidgetPeriod) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const meta = t.dash.widgets.kinds.preventiveBurndown;
  const about = t.dash.widgets.about.preventiveBurndown;
  const b = t.dash.widgets.burndown;
  const { to } = resolveWidgetPeriod(pref.period);
  // O corpo segue o mês PEDIDO: o subtítulo troca na hora e o véu cobre o gráfico até o novo chegar.
  const month = to.slice(0, 7);
  const shownMonth = monthText(month, b.months);
  const query = useQuery({
    queryKey: ['dashboard', 'preventive-burndown', month],
    queryFn: () => api.get<PreventiveBurndown>(`/dashboard/preventive-burndown?month=${month}`),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const d = query.data;
  const stale = query.isPlaceholderData;
  const k = d?.kpis;
  // Mês fechado (o último dia já passou em Brasília): nada fica "a vencer", o rodapé diz quando fechou.
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const closed = !!d && d.to.slice(0, 10) < today;
  const [carsOpen, setCarsOpen] = useState(false);
  const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : (formatValue(v, 'pct') ?? '—'));
  const num = (v: number | undefined) => (v === undefined ? '—' : formatNumber(v));

  return (
    <article
      data-kind={pref.kind}
      className={`ind-card ind-card--large pbd widget--neutral${query.isFetching ? ' is-refreshing' : ''}${stale ? ' is-stale' : ''}`}
      aria-label={meta.label}
    >
      <div className="widget__head">
        <span className="widget__title">
          {grip}
          <span className="tp-kpi__label" title={meta.hint}>{meta.label}</span>
          {/* Centrado: o título longo deixa o ícone no meio do cartão, e o balão de 248 px cabe dos dois lados até em 390 px. */}
          <InfoTip label={`${t.dash.widgets.about.title}: ${meta.label}`} align="center" className="widget__info">
            <span className="tp-tip__title"><i className="tp-tip__dot" aria-hidden />{meta.label}</span>
            <span className="tp-tip__body"><b>{t.dash.widgets.about.goal}:</b> {about.goal}</span>
            <span className="tp-tip__body"><b>{t.dash.widgets.about.formula}:</b> {about.formula}</span>
          </InfoTip>
        </span>
        <span className="ind-card__range tp-muted" title={b.monthHint.replace('{m}', shownMonth)}>{b.monthOf.replace('{m}', shownMonth)}</span>
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm widget__remove" onClick={onRemove} aria-label={t.dash.widgets.remove} title={t.dash.widgets.remove}>
          <X size={14} aria-hidden />
        </button>
      </div>
      <div className="widget__filters">
        <WidgetPeriodPicker value={pref.period} onChange={onPeriod} />
      </div>

      <div className="ind-card__headline pbd__kpis">
        <div className="pbd__kpi">
          <span className="tp-kpi__label">{b.planned}</span>
          {k ? <strong>{num(k.planned)}</strong> : <span className="skeleton pbd__sk" />}
        </div>
        <div className="pbd__kpi is-good">
          <span className="tp-kpi__label">{b.executed}</span>
          {k ? <strong>{num(k.executed)}</strong> : <span className="skeleton pbd__sk" />}
          {k && <small>{b.split.replace('{a}', num(k.executedOnTime)).replace('{b}', num(k.executedLate))}</small>}
        </div>
        <div className="pbd__kpi is-brand">
          <span className="tp-kpi__label">{b.adherence}</span>
          {k ? <strong>{pct(k.adherence)}</strong> : <span className="skeleton pbd__sk" />}
          {k && k.onTimeRate !== null && <small>{b.onTime.replace('{v}', pct(k.onTimeRate))}</small>}
        </div>
        <div className={`pbd__kpi${k && k.overdue > 0 ? ' is-danger' : ''}`}>
          <span className="tp-kpi__label">{b.overdue}</span>
          {k ? <strong>{num(k.overdue)}</strong> : <span className="skeleton pbd__sk" />}
        </div>
      </div>

      <div className="ind-card__chart">
        {!d || (stale && query.isError) ? (
          // Falhou o mês pedido: nada do mês anterior fica à mostra sob o subtítulo novo.
          query.isError ? <NoSeries /> : <ChartLoading />
        ) : (
          <RefreshVeil active={stale} delay={0}>
            {d.kpis.planned === 0 ? (
              <NoSeries text={b.empty} />
            ) : (
              <PreventiveBurndownChart
                points={d.series}
                asOf={d.asOf}
                labels={{ ideal: b.ideal, remaining: b.remaining, plannedDay: b.plannedDay, executedDay: b.executedDay, due: b.due }}
              />
            )}
          </RefreshVeil>
        )}
      </div>
      <div className="ind-card__foot">
        <span className="tp-muted">{!k || !d ? '' : closed ? b.closedOn.replace('{d}', fmtDay(d.to)) : b.pending.replace('{n}', num(k.pending))}</span>
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" disabled={!d || d.items.length === 0} onClick={() => setCarsOpen(true)}>
          {b.seeCars}
        </button>
      </div>
      {carsOpen && d && <PreventiveBurndownDrawer data={d} stale={stale} monthLabel={shownMonth} onClose={() => setCarsOpen(false)} />}
    </article>
  );
}

/**
 * As preventivas por trás do cartão: cada janela de km que vence no mês, com
 * a situação e o serviço que a cumpriu. Filtros por coluna, seletor 80/81,
 * ordem e página ficam salvos na conta.
 */
function PreventiveBurndownDrawer({ data, stale, monthLabel, onClose }: { data: PreventiveBurndown; stale: boolean; monthLabel: string; onClose: () => void }) {
  const { t } = useI18n();
  const b = t.dash.widgets.burndown;
  const carLabel = useCarLabel();
  const [statusFilter, setStatusFilter] = useUiState<PreventiveBurndownStatus | 'ALL'>('dash.burndownCars.status', 'ALL');
  const [sortBy, setSortBy] = useUiState<'due' | 'car' | 'trigger' | 'status'>('dash.burndownCars.sort', 'due');
  const label = (s: PreventiveBurndownStatus) => b.status[s];
  const executedText = (r: PreventiveBurndownItem) =>
    r.executedAt ? `${fmtDay(r.executedAt)}${r.executedKm !== null ? ` · ${formatNumber(r.executedKm)} km` : ''}` : '';
  const counts = Object.fromEntries(PREVENTIVE_BURNDOWN_STATUSES.map((s) => [s, 0])) as Record<PreventiveBurndownStatus, number>;
  for (const r of data.items) counts[r.status] += 1;
  const chipRows = data.items.filter((r) => statusFilter === 'ALL' || r.status === statusFilter);
  const filters = useTableFilters(
    'dash.burndownCars',
    chipRows,
    [
      // O pacote entra na busca do carro: no painel estreito a coluna Pacote some e ele vai para baixo do carro.
      { key: 'car', kind: 'text', label: 'carro', get: (r) => `${r.vehicleCode} ${r.ccoPrefix ?? carLabel(r.vehicleCode)} ${r.packageName}`, placeholder: 'Prefixo, pacote' },
      { key: 'package', kind: 'select', label: 'pacote', get: (r) => r.packageName, all: b.allPackages },
      { key: 'trigger', kind: 'number', label: 'km do gatilho', get: (r) => r.triggerKm, placeholder: '>100000' },
      { key: 'due', kind: 'date', label: 'vencimento', get: (r) => r.dueDate },
      { key: 'status', kind: 'select', label: 'situação', get: (r) => label(r.status), options: PREVENTIVE_BURNDOWN_STATUSES.map(label), all: b.allStatus },
      { key: 'executed', kind: 'date', label: 'execução', get: (r) => r.executedAt },
    ],
    { car: (r) => r.vehicleCode },
  );
  const byCar = (a: PreventiveBurndownItem, z: PreventiveBurndownItem) =>
    (a.ccoPrefix ?? carLabel(a.vehicleCode)).localeCompare(z.ccoPrefix ?? carLabel(z.vehicleCode), 'pt-BR', { numeric: true });
  const rows = [...filters.rows].sort((a, z) => {
    switch (sortBy) {
      case 'car':
        return byCar(a, z) || a.dueDate.localeCompare(z.dueDate);
      case 'trigger':
        return a.triggerKm - z.triggerKm;
      case 'status':
        return STATUS_ORDER[a.status] - STATUS_ORDER[z.status] || a.dueDate.localeCompare(z.dueDate);
      default:
        return a.dueDate.localeCompare(z.dueDate) || byCar(a, z);
    }
  });
  const pager = usePager('dash.burndownCars', rows.length, `${filters.resetKey}|${data.month}|${statusFilter}|${sortBy}`);
  const sortHead = (key: typeof sortBy, text: string) => (
    <button type="button" className={`dtc__sort${sortBy === key ? ' is-active' : ''}`} onClick={() => setSortBy(key)}>
      {text}
    </button>
  );

  return (
    <Drawer open wide onClose={onClose} eyebrow={`${t.dash.widgets.kinds.preventiveBurndown.label} · ${monthLabel}`} title={b.drawerTitle} description={b.drawerDescription}>
      <RefreshVeil active={stale} delay={0}>
        <div className="tp-stack">
          <div className="dtc__summary pbd__summary">
            <div>
              <span className="tp-kpi__label">{b.planned}</span>
              <strong>{formatNumber(data.kpis.planned)}</strong>
            </div>
            <div>
              <span className="tp-kpi__label">{b.executed}</span>
              <strong>{formatNumber(data.kpis.executed)}</strong>
            </div>
            <div>
              <span className="tp-kpi__label">{b.adherence}</span>
              <strong>{data.kpis.adherence === null ? '—' : formatValue(data.kpis.adherence, 'pct')}</strong>
            </div>
            <div>
              <span className="tp-kpi__label">{b.overdue}</span>
              <strong>{formatNumber(data.kpis.overdue)}</strong>
            </div>
          </div>

          <div className="dtc__filters" role="group" aria-label={b.colStatus}>
            <button type="button" className={`dtc__chip${statusFilter === 'ALL' ? ' is-active' : ''}`} onClick={() => setStatusFilter('ALL')}>
              {b.allStatus} <span>{data.items.length}</span>
            </button>
            {PREVENTIVE_BURNDOWN_STATUSES.map((s) => (
              <button key={s} type="button" className={`dtc__chip${statusFilter === s ? ' is-active' : ''}`} onClick={() => setStatusFilter(s)}>
                {label(s)} <span>{counts[s]}</span>
              </button>
            ))}
            <FilterTools filters={filters} />
          </div>

          <div className="tp-table-wrap pbd__wrap">
            <table className="tp-table dtc__table tp-table--filters pbd__table">
              <thead>
                <tr>
                  <th>{sortHead('car', b.colCar)}</th>
                  <th>{b.colPackage}</th>
                  <th className="is-num">{sortHead('trigger', b.colTrigger)}</th>
                  <th>{sortHead('due', b.colDue)}</th>
                  <th>{sortHead('status', b.colStatus)}</th>
                  <th>{b.colExecuted}</th>
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={6}>{b.noneFiltered}</FilterEmpty>
                {pager.slice(rows).map((r) => (
                  <tr key={`${r.vehicleId}-${r.triggerKm}`}>
                    <td>
                      <Link to={`/frota/${r.vehicleId}`} className="dtc__car">
                        <b><CarCode code={r.vehicleCode} prefix={r.ccoPrefix} /></b>
                      </Link>
                      <span className="pbd__inline tp-muted">{r.packageName} · {formatNumber(r.triggerKm)} km</span>
                    </td>
                    <td>{r.packageName}</td>
                    <td className="is-num">{formatNumber(r.triggerKm)} km</td>
                    <td>{fmtDay(r.dueDate)}</td>
                    <td>
                      <span className={`tp-badge ${preventiveBurndownTone(r.status)}`}>{label(r.status)}</span>
                    </td>
                    <td>
                      {r.executedAt ? (
                        <span className="avc__detail">
                          {executedText(r)}
                          {r.source && <span className="tp-muted">{r.source === 'os' ? b.sourceOs : b.sourceFicha}</span>}
                        </span>
                      ) : (
                        <span className="tp-muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
                {chipRows.length === 0 && !filters.active && (
                  <tr>
                    <td colSpan={6} className="tp-muted">{b.none}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <Pager pager={pager} label={b.rows} />
        </div>
      </RefreshVeil>
    </Drawer>
  );
}
