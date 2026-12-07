import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowDownRight, ArrowUpRight, ChevronRight, Minus, X } from 'lucide-react';
import { FOUND_DEFECTS_SCOPES, type DashboardWidgetPref, type FoundDefectFamily, type FoundDefects, type FoundDefectsScope, type WidgetPeriod } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { rangeLabel } from '@/lib/period';
import { usePager } from '@/lib/pager';
import { useTableFilters } from '@/lib/table-filters';
import { useI18n } from '@/i18n/i18n.context';
import { useUiState } from '@/features/auth/use-ui-pref';
import { InfoTip } from '@/components/ui/info-tip';
import { Pager } from '@/components/ui/pager';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { CCO_LOTS, CarCode, LotSegmented, type CcoLot } from '@/components/ui/car-code';
import { ChartLoading, NoSeries, useFallbackToast } from './chart-cards';
import { WidgetPeriodPicker, resolveWidgetPeriod } from './widgets';

/** Colunas da tabela de famílias: ao mexer nelas, acertar os nth-child de .fdf__table em styles.css. */
const COLUMNS = 6;
const NO_OPEN: string[] = [];

const pct = (v: number) => `${(v * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
/** "1 ficha" / "3 fichas", a partir de "ficha|fichas". */
const plural = (n: number, forms: string) => {
  const [one, many] = forms.split('|');
  return `${formatNumber(n)} ${n === 1 ? one : (many ?? one)}`;
};

/** Frase com {n}: a primeira forma para 1, a segunda para o resto ("{n} ficha …|{n} fichas …"). */
const pick = (n: number, forms: string) => {
  const [one, many] = forms.split('|');
  return (n === 1 ? one! : (many ?? one!)).replace('{n}', formatNumber(n));
};

type DeltaKind = 'new' | 'flat' | 'up' | 'down';
/** Variação contra o período anterior: abaixo de 5% conta como estável; sem ficha antes, é novo. */
function deltaOf(current: number, previous: number): { kind: DeltaKind; change: number } {
  if (previous === 0) return { kind: current > 0 ? 'new' : 'flat', change: 0 };
  const change = (current - previous) / previous;
  return { kind: Math.abs(change) < 0.05 ? 'flat' : change > 0 ? 'up' : 'down', change };
}

/**
 * Cartão grande "Defeitos constatados": as fichas do período agrupadas por
 * família de defeitos semelhantes (taxonomia fixa por código, na API), numa
 * tabela em que cada família abre os itens juntados (posição, troca, plural)
 * e os carros que mais repetem. Escopo (todas as fichas ou só as quebras
 * A/S/T) e lote 80/81 recortam a conta; período do cartão como em todo
 * indicador. Endpoint próprio (/dashboard/found-defects); fora da leitura da IA.
 */
export function FoundDefectsCard({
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
  const meta = t.dash.widgets.kinds.foundDefects;
  const about = t.dash.widgets.about.foundDefects;
  const b = t.dash.widgets.foundDefects;
  const { from, to } = resolveWidgetPeriod(pref.period);
  const [savedScope, setScope] = useUiState<FoundDefectsScope>('dash.foundDefects.scope', 'all');
  const [savedLot, setLot] = useUiState<CcoLot | ''>('dash.foundDefects.lot', '');
  const [openRows, setOpenRows] = useUiState<string[]>('dash.foundDefects.open', NO_OPEN);
  const scope: FoundDefectsScope = FOUND_DEFECTS_SCOPES.includes(savedScope) ? savedScope : 'all';
  const lot: CcoLot | '' = CCO_LOTS.includes(savedLot as CcoLot) ? savedLot : '';
  const params = new URLSearchParams({ from, to, scope });
  if (lot) params.set('lot', lot);
  const query = useQuery({
    queryKey: ['dashboard', 'found-defects', from, to, lot, scope],
    queryFn: () => api.get<FoundDefects>(`/dashboard/found-defects?${params.toString()}`),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const d = query.data;
  const stale = query.isPlaceholderData;
  useFallbackToast(d?.fellBack ? `fdf:${d.requested.to}>${d.used.to}` : null, d?.requested.to ?? null, d?.used.to ?? null);

  const families = d?.families ?? [];
  const deltaText = { new: b.deltaNew, flat: b.deltaFlat, up: b.deltaUp, down: b.deltaDown } as const;
  const filters = useTableFilters('dash.foundDefects', families, [
    // A busca acha a família também pelo nome de um item dela ou por um código.
    { key: 'family', kind: 'text', label: b.filterFamily, placeholder: b.filterFamilyPlaceholder, get: (f) => `${f.label} ${f.items.map((i) => `${i.label} ${i.codes.join(' ')}`).join(' ')}` },
    { key: 'count', kind: 'number', label: b.colCount, placeholder: b.filterNumShort, get: (f) => f.count },
    { key: 'share', kind: 'number', label: b.colShare, placeholder: b.filterNumShort, get: (f) => Math.round(f.share * 1000) / 10 },
    { key: 'vehicles', kind: 'number', label: b.colVehicles, placeholder: b.filterNumShort, get: (f) => f.vehicles },
    { key: 'delta', kind: 'select', label: b.colDelta, get: (f) => deltaText[deltaOf(f.count, f.previous).kind], options: [b.deltaUp, b.deltaDown, b.deltaFlat, b.deltaNew], all: b.allDelta },
    { key: 'replaced', kind: 'number', label: b.colReplaced, placeholder: b.filterNumShort, get: (f) => f.replaced },
  ]);
  const rows = filters.rows as FoundDefectFamily[];
  const pager = usePager('dash.foundDefects', rows.length, `${filters.resetKey}|${from}|${to}|${scope}|${lot}`);
  const max = families[0]?.count ?? 0;
  const openSet = new Set(openRows);
  const toggle = (key: string) => setOpenRows((list) => (list.includes(key) ? list.filter((k) => k !== key) : [...list, key]));

  const totalDelta = d ? deltaOf(d.total, d.previousTotal) : null;
  const totalTone = totalDelta?.kind === 'up' ? ' is-danger' : totalDelta?.kind === 'down' ? ' is-good' : '';
  const notDefectNames = d?.notDefect.items.map((i) => i.label.charAt(0).toLowerCase() + i.label.slice(1)) ?? [];

  return (
    <article
      data-kind={pref.kind}
      className={`ind-card ind-card--large fdf widget--neutral${query.isFetching ? ' is-refreshing' : ''}${stale ? ' is-stale' : ''}`}
      aria-label={meta.label}
    >
      <div className="widget__head">
        <span className="widget__title">
          {grip}
          <span className="tp-kpi__label" title={meta.hint}>{meta.label}</span>
          <InfoTip label={`${t.dash.widgets.about.title}: ${meta.label}`} align="center" className="widget__info">
            <span className="tp-tip__title"><i className="tp-tip__dot" aria-hidden />{meta.label}</span>
            <span className="tp-tip__body"><b>{t.dash.widgets.about.goal}:</b> {about.goal}</span>
            <span className="tp-tip__body"><b>{t.dash.widgets.about.formula}:</b> {about.formula}</span>
          </InfoTip>
        </span>
        {/* O período pedido: troca na hora, e o véu cobre a tabela até a resposta nova chegar. */}
        <span className="ind-card__range tp-muted">{rangeLabel(from, to)}</span>
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm widget__remove" onClick={onRemove} aria-label={t.dash.widgets.remove} title={t.dash.widgets.remove}>
          <X size={14} aria-hidden />
        </button>
      </div>
      <div className="widget__filters">
        <WidgetPeriodPicker value={pref.period} onChange={onPeriod} />
        <span className="tp-segmented fdf__scope" role="radiogroup" aria-label={b.scopeLabel}>
          {FOUND_DEFECTS_SCOPES.map((s) => (
            <button key={s} type="button" role="radio" aria-checked={scope === s} title={b.scopeHints[s]} className={`tp-segmented__item${scope === s ? ' is-active' : ''}`} onClick={() => setScope(s)}>
              {b.scopes[s]}
            </button>
          ))}
        </span>
        <LotSegmented value={lot} onChange={setLot} />
      </div>

      <div className="ind-card__headline pbd__kpis fdf__kpis">
        {/* O ponto do total segue a variação: defeito que sobe é ruim. */}
        <div className={`pbd__kpi${totalTone}`}>
          <span className="tp-kpi__label">{b.total}</span>
          {d ? <strong>{formatNumber(d.total)}</strong> : <span className="skeleton pbd__sk" />}
          {d && totalDelta && (
            <small title={b.deltaHint.replace('{p}', formatNumber(d.previousTotal))}>
              {d.previousTotal === 0 ? b.previousNone : b.vsPrevious.replace('{d}', `${d.total >= d.previousTotal ? '+' : '−'}${Math.round(Math.abs(totalDelta.change) * 100)}%`)}
            </small>
          )}
        </div>
        <div className="pbd__kpi is-brand">
          <span className="tp-kpi__label">{b.families}</span>
          {d ? <strong>{formatNumber(families.length)}</strong> : <span className="skeleton pbd__sk" />}
          {families[0] && <small title={families[0].label}>{b.biggest.replace('{f}', families[0].label)}</small>}
        </div>
        <div className="pbd__kpi">
          <span className="tp-kpi__label">{b.vehicles}</span>
          {d ? <strong>{formatNumber(d.vehicles)}</strong> : <span className="skeleton pbd__sk" />}
          {d && d.vehicles > 0 && <small>{b.perCar.replace('{v}', (d.total / d.vehicles).toLocaleString('pt-BR', { maximumFractionDigits: 1 }))}</small>}
        </div>
        <div className="pbd__kpi">
          <span className="tp-kpi__label" title={b.notDefectTitle}>{b.notDefect}</span>
          {d ? <strong>{formatNumber(d.notDefect.count)}</strong> : <span className="skeleton pbd__sk" />}
          {d && <small>{b.outOfTotal}</small>}
        </div>
      </div>

      <div className="ind-card__chart fdf__body">
        <div className="fdf__tools">
          <FilterTools filters={filters}>{b.hint}</FilterTools>
        </div>
        {!d || (stale && query.isError) ? (
          // Falhou o período pedido: nada do anterior fica à mostra sob o período novo.
          query.isError ? <NoSeries /> : <ChartLoading />
        ) : families.length === 0 ? (
          <RefreshVeil active={stale} delay={0}>
            <NoSeries text={lot || scope !== 'all' ? b.emptyFiltered : b.empty} />
          </RefreshVeil>
        ) : (
          <RefreshVeil active={stale} delay={0}>
            <div className="fdf__scroll">
              <div className="tp-table-wrap tp-table-wrap--flat fdf__wrap">
                <table className="tp-table tp-table--filters fdf__table">
                  <thead>
                    <tr>
                      <th>{b.colFamily}</th>
                      <th className="is-num">{b.colCount}</th>
                      <th className="is-num">{b.colShare}</th>
                      <th className="is-num">{b.colVehicles}</th>
                      <th className="is-num">{b.colDelta}</th>
                      <th className="is-num" title={b.replacedHint}>{b.colReplaced}</th>
                    </tr>
                    <FilterRow filters={filters} />
                  </thead>
                  <tbody>
                    <FilterEmpty filters={filters} colSpan={COLUMNS}>{b.noneFiltered}</FilterEmpty>
                    {pager.slice(rows).map((f) => {
                      const open = openSet.has(f.key);
                      const detailId = `fdf-${pref.id}-${f.key}`;
                      return (
                        <Fragment key={f.key}>
                          <tr className={`fdf__row${open ? ' is-open' : ''}`}>
                            <td className="fdf__fam">
                              <button
                                type="button"
                                className="fdf__toggle"
                                aria-expanded={open}
                                aria-controls={open ? detailId : undefined}
                                title={(open ? b.close : b.open).replace('{f}', f.label)}
                                onClick={() => toggle(f.key)}
                              >
                                <ChevronRight size={14} aria-hidden className="fdf__chev" />
                                <span className="fdf__name">{f.label}</span>
                              </button>
                              {/* As colunas que somem por largura do cartão reaparecem aqui, embaixo do nome. */}
                              <span className="fdf__in fdf__in--mid tp-muted">
                                {b.inShare.replace('{v}', pct(f.share))}
                                {f.replaced > 0 && ` · ${plural(f.replaced, b.trocas)}`}
                                {/* No celular a coluna Carros também some: entra na mesma linha. */}
                                <span className="fdf__in-cars"> · {plural(f.vehicles, b.cars)}</span>
                              </span>
                            </td>
                            <td className="is-num">
                              <span className="fdf__count">
                                <b>{formatNumber(f.count)}</b>
                                <span className="fdf__bar" aria-hidden>
                                  <i style={{ width: `${max ? (f.count / max) * 100 : 0}%` }} />
                                </span>
                              </span>
                            </td>
                            <td className="is-num">{pct(f.share)}</td>
                            <td className="is-num">{formatNumber(f.vehicles)}</td>
                            <td className="is-num"><Delta current={f.count} previous={f.previous} /></td>
                            <td className="is-num">{f.replaced > 0 ? formatNumber(f.replaced) : <span className="tp-muted">—</span>}</td>
                          </tr>
                          {open && (
                            <tr className="fdf__detail" id={detailId}>
                              <td colSpan={COLUMNS}>
                                <FamilyDetail family={f} />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
            <Pager pager={pager} label={b.rows} />
          </RefreshVeil>
        )}
      </div>

      <div className={`ind-card__foot fdf__foot${stale ? ' is-stale' : ''}`}>
        <span>
          {!d || stale
            ? rangeLabel(from, to)
            : d.fellBack
              ? b.fellBack.replace('{r}', rangeLabel(d.used.from, d.used.to))
              : b.period.replace('{r}', rangeLabel(d.used.from, d.used.to)).replace('{p}', rangeLabel(d.previousRange.from, d.previousRange.to))}
        </span>
        {d && d.unclassified > 0 && <span>{pick(d.unclassified, b.unclassified)}</span>}
        {d && d.notDefect.count > 0 && (
          <span className="fdf__nd">
            <span>
              {b.notDefectLine
                .replace('{l}', `${notDefectNames.slice(0, 3).join(' · ')}${notDefectNames.length > 3 ? '…' : ''}`)
                .replace('{n}', formatNumber(d.notDefect.count))}
            </span>
            <InfoTip label={`${b.notDefect}: ${formatNumber(d.notDefect.count)}`} align="end">
              <span className="tp-tip__title"><i className="tp-tip__dot" aria-hidden />{b.notDefect} · {b.outOfTotal}</span>
              {d.notDefect.items.map((i) => (
                <span key={i.label} className="tp-tip__body">
                  {i.label}: <b>{formatNumber(i.count)}</b>
                </span>
              ))}
            </InfoTip>
          </span>
        )}
      </div>
    </article>
  );
}

/** Família aberta: os defeitos semelhantes juntados (com os códigos de origem) e os carros que mais repetem. */
function FamilyDetail({ family }: { family: FoundDefectFamily }) {
  const { t } = useI18n();
  const b = t.dash.widgets.foundDefects;
  return (
    <div className="fdf__detail-grid">
      <section className="fdf__items" aria-label={b.items}>
        <span className="ind-card__foot-label">{b.items}</span>
        <ul className="fdf__item-list">
          {family.items.map((it) => (
            <li key={it.key} className="fdf__item">
              <span className="fdf__item-name">
                <b>{it.label}</b>
                <small className="fdf__codes" title={`${b.codes}: ${it.codes.join(', ')}`}>{it.codes.join(' · ')}</small>
              </span>
              <span className="fdf__item-num">
                <b>{formatNumber(it.count)}</b>
                <em>{b.itemShare.replace('{v}', pct(it.share))}</em>
              </span>
              <span className="fdf__item-meta tp-muted">
                {plural(it.vehicles, b.cars)}
                {it.replaced > 0 && ` · ${plural(it.replaced, b.trocas)}`}
              </span>
              <Delta current={it.count} previous={it.previous} />
              <span className="fdf__item-bar" aria-hidden>
                <i style={{ width: `${Math.max(0, Math.min(100, it.share * 100))}%` }} />
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="fdf__cars" aria-label={b.topCars}>
        <span className="ind-card__foot-label">{b.topCars}</span>
        {family.topVehicles.length === 0 ? (
          <p className="tp-muted fdf__cars-none">{b.topCarsNone}</p>
        ) : (
          <ol className="fdf__car-list">
            {family.topVehicles.map((v) => (
              <li key={v.vehicleId}>
                <Link to={`/frota/${v.vehicleId}`} className="fdf__car">
                  <CarCode code={v.code} prefix={v.ccoPrefix} />
                </Link>
                <span className="fdf__car-count">{plural(v.count, b.fichas)}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

/** Variação contra o período anterior: defeito que sobe é ruim (vermelho), que cai é bom (verde). */
function Delta({ current, previous }: { current: number; previous: number }) {
  const { t } = useI18n();
  const b = t.dash.widgets.foundDefects;
  const { kind, change } = deltaOf(current, previous);
  if (kind === 'new') {
    return (
      <span className="fdf__delta is-new" title={b.newHint}>
        {b.new}
      </span>
    );
  }
  return (
    <span className={`fdf__delta${kind === 'up' ? ' is-bad' : kind === 'down' ? ' is-good' : ''}`} title={b.deltaHint.replace('{p}', formatNumber(previous))}>
      {kind === 'flat' ? <Minus size={12} aria-hidden /> : kind === 'up' ? <ArrowUpRight size={12} aria-hidden /> : <ArrowDownRight size={12} aria-hidden />}
      {kind === 'flat' ? b.flat : `${kind === 'up' ? '+' : '−'}${Math.round(Math.abs(change) * 100)}%`}
    </span>
  );
}
