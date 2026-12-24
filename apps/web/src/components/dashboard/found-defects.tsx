import { Fragment, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowDownRight, ArrowUpRight, ChevronRight, Minus, X } from 'lucide-react';
import { FOUND_DEFECTS_SCOPES, type DashboardWidgetPref, type FoundDefectFamily, type FoundDefects, type FoundDefectsScope, type IaFoundDefectsReadingBody, type WidgetPeriod } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { formatDelta } from '@/lib/figures';
import { rangeLabel } from '@/lib/period';
import { useSeen } from '@/lib/use-in-view';
import { usePager } from '@/lib/pager';
import { useTableFilters } from '@/lib/table-filters';
import { useI18n } from '@/i18n/i18n.context';
import { useUiState } from '@/features/auth/use-ui-pref';
import { InfoTip } from '@/components/ui/info-tip';
import { Pager } from '@/components/ui/pager';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { CarCode } from '@/components/ui/car-code';
import { groupLabel, groupQuery, normalizeGroup, type FleetGroup } from '@/lib/fleet-group';
import { useIa } from '@/features/ia/ia.context';
import { CardIaButton, CardReadingPanel } from './indicators-reading';
import { burndownGroupParams } from './preventive-burndown-group';
import { WidgetFleetPicker } from './fleet-picker';
import { CardError, ChartLoading, NoSeries, useQueryFailed } from './chart-cards';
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

/** As larguras das seis colunas, iguais no cabeçalho e na lista (as medidas ficam no CSS, por largura do cartão). */
function FdfCols() {
  return (
    <colgroup>
      <col className="fdf__col fdf__col--fam" />
      <col className="fdf__col fdf__col--count" />
      <col className="fdf__col fdf__col--share" />
      <col className="fdf__col fdf__col--cars" />
      <col className="fdf__col fdf__col--delta" />
      <col className="fdf__col fdf__col--replaced" />
    </colgroup>
  );
}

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
 * indicador. Endpoint próprio (/dashboard/found-defects); fora da leitura da seção, mas com a
 * leitura da ia.Transppass do próprio cartão (o robô), com o mesmo período, escopo e recorte.
 */
export function FoundDefectsCard({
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
  /** "Aplicar a todos os cartões": o mesmo recorte da frota nos outros cartões de indicador. */
  onApplyGroupAll: (group: FleetGroup | null) => void;
}) {
  const { t } = useI18n();
  const meta = t.dash.widgets.kinds.foundDefects;
  const about = t.dash.widgets.about.foundDefects;
  const b = t.dash.widgets.foundDefects;
  const { from, to } = resolveWidgetPeriod(pref.period);
  const [savedScope, setScope] = useUiState<FoundDefectsScope>('dash.foundDefects.scope', 'all');
  // O recorte da frota (lote, tecnologia, classe, modelo). Quem tinha só o lote salvo (versão antiga:
  // "81" = E8, "80" = AR9) continua com ele, até mexer no recorte.
  const [savedLot, setLot] = useUiState<string>('dash.foundDefects.lot', '');
  const [savedGroup, setGroup] = useUiState<FleetGroup | null>('dash.foundDefects.group', null);
  const legacyLot = savedLot === '81' ? 'E8' : savedLot === '80' ? 'AR9' : '';
  const group = normalizeGroup(savedGroup) ?? (legacyLot ? { lots: [legacyLot] } : null);
  const gq = groupQuery(group);
  const chooseGroup = (g: FleetGroup | null) => {
    setGroup(g);
    if (savedLot) setLot('');
  };
  const [openRows, setOpenRows] = useUiState<string[]>('dash.foundDefects.open', NO_OPEN);
  const scope: FoundDefectsScope = FOUND_DEFECTS_SCOPES.includes(savedScope) ? savedScope : 'all';
  const params = new URLSearchParams({ from, to, scope });
  const query = useQuery({
    queryKey: ['dashboard', 'found-defects', from, to, gq, scope],
    queryFn: () => api.get<FoundDefects>(`/dashboard/found-defects?${params.toString()}${gq}`),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const failed = useQueryFailed(query);
  const d = failed ? undefined : query.data;
  const stale = query.isPlaceholderData;
  // A leitura da ia.Transppass vai com os mesmos parâmetros da consulta acima; trocou um deles, ela troca junto.
  const iaOn = useIa().status?.enabled ?? false;
  const [iaOpen, setIaOpen] = useState(false);
  const iaBody: IaFoundDefectsReadingBody = { from, to, scope, ...burndownGroupParams(group) };
  const iaScope = [b.scopes[scope], group ? t.dash.widgets.ia.cut.replace('{g}', groupLabel(group)) : t.dash.widgets.ia.fleet].join(' · ');
  const shownFrom = d && !stale ? (d.used?.from ?? from) : from;
  const shownTo = d && !stale ? (d.used?.to ?? to) : to;
  // Recuou para um dia sem nenhuma ficha com defeito: não há variação a mostrar (seria −100%).
  const emptyFallback = !!d && !stale && d.total === 0 && !!d.fellBack;

  const families = d?.families ?? [];
  // As barras da tabela só crescem quando o corpo do cartão entra na tela (antes disso esperam vazias).
  const bodyRef = useRef<HTMLDivElement>(null);
  const seen = useSeen(bodyRef);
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
  const pager = usePager('dash.foundDefects', rows.length, `${filters.resetKey}|${from}|${to}|${scope}|${gq}`);
  const max = families[0]?.count ?? 0;
  const openSet = new Set(openRows);
  const toggle = (key: string) => setOpenRows((list) => (list.includes(key) ? list.filter((k) => k !== key) : [...list, key]));

  const totalDelta = d ? deltaOf(d.total, d.previousTotal) : null;
  const totalTone = totalDelta?.kind === 'up' ? ' is-danger' : totalDelta?.kind === 'down' ? ' is-good' : '';
  // As fichas sem defeito contra o volume examinado (com defeito + sem defeito): "2,3% das 5.381".
  const examined = d ? d.total + d.notDefect.count : 0;
  // Abaixo de 10% com uma casa sempre ("4,0%", não "4%"); a partir de 10%, inteiro.
  const notDefectPct = (() => {
    if (!(examined > 0 && d)) return '0%';
    const v = (d.notDefect.count / examined) * 100;
    const digits = v < 10 ? 1 : 0;
    return `${v.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`;
  })();
  // Cada motivo com a sua contagem: "não consta defeito (105)".
  const notDefectNames = d?.notDefect.items.map((i) => `${i.label.charAt(0).toLowerCase() + i.label.slice(1)} (${formatNumber(i.count)})`) ?? [];

  return (
    <article
      data-kind={pref.kind}
      className={`ind-card ind-card--large fdf widget--neutral${query.isFetching ? ' is-refreshing' : ''}${stale ? ' is-stale' : ''}`}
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
        {/* O período pedido troca na hora (o véu cobre a tabela até a resposta nova chegar); com a
            resposta, o período que a conta usou de fato, que pode ter sido encurtado até o último dia com dado. */}
        <span className="ind-card__range tp-muted" title={rangeLabel(shownFrom, shownTo)}>{rangeLabel(shownFrom, shownTo)}</span>
        {/* A leitura da ia.Transppass fica no cabeçalho, ao lado do fechar: a barra de filtros cabe numa linha. */}
        {iaOn && <CardIaButton open={iaOpen} onToggle={() => setIaOpen((v) => !v)} />}
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm widget__remove" onClick={onRemove} aria-label={t.dash.widgets.remove} title={t.dash.widgets.remove}>
          <X size={14} aria-hidden />
        </button>
      </div>
      <div className="widget__filters">
        <WidgetPeriodPicker value={pref.period} onChange={onPeriod} />
        <WidgetFleetPicker
          vehicleId={null}
          group={group}
          carTab={false}
          onChange={(next) => chooseGroup(next.group)}
          onApplyAll={(g) => {
            chooseGroup(g);
            onApplyGroupAll(g);
          }}
        />
        <span className="tp-segmented fdf__scope" role="radiogroup" aria-label={b.scopeLabel}>
          {FOUND_DEFECTS_SCOPES.map((s) => (
            <button key={s} type="button" role="radio" aria-checked={scope === s} title={b.scopeHints[s]} className={`tp-segmented__item${scope === s ? ' is-active' : ''}`} onClick={() => setScope(s)}>
              {b.scopes[s]}
            </button>
          ))}
        </span>
      </div>

      <div className="ind-card__headline pbd__kpis fdf__kpis">
        {/* O ponto do total segue a variação: defeito que sobe é ruim. */}
        <div className={`pbd__kpi${totalTone}`}>
          <span className="tp-kpi__label">{b.total}</span>
          {d ? <strong>{formatNumber(d.total)}</strong> : failed ? <strong>—</strong> : <span className="skeleton pbd__sk" />}
          {/* Sem ficha no período: o aviso fica só na área da tabela, para não aparecer duas vezes. */}
          {d && totalDelta && !emptyFallback && !(d.total === 0 && d.previousTotal === 0) && (
            <small title={b.deltaHint.replace('{p}', formatNumber(d.previousTotal))}>
              {d.previousTotal === 0 ? b.previousNone : b.vsPrevious.replace('{d}', formatDelta((d.total >= d.previousTotal ? 1 : -1) * Math.abs(totalDelta.change) * 100))}
            </small>
          )}
        </div>
        <div className="pbd__kpi is-brand">
          <span className="tp-kpi__label">{b.families}</span>
          {d ? <strong>{formatNumber(families.length)}</strong> : failed ? <strong>—</strong> : <span className="skeleton pbd__sk" />}
          {families[0] && <small title={families[0].label}>{b.biggest.replace('{f}', families[0].label)}</small>}
        </div>
        <div className="pbd__kpi">
          <span className="tp-kpi__label">{b.vehicles}</span>
          {d ? <strong>{formatNumber(d.vehicles)}</strong> : failed ? <strong>—</strong> : <span className="skeleton pbd__sk" />}
          {d && d.vehicles > 0 && <small>{b.perCar.replace('{v}', (d.total / d.vehicles).toLocaleString('pt-BR', { maximumFractionDigits: 1 }))}</small>}
        </div>
        <div className="pbd__kpi">
          <span className="tp-kpi__label" title={b.notDefectTitle}>{b.notDefect}</span>
          {d ? <strong>{formatNumber(d.notDefect.count)}</strong> : failed ? <strong>—</strong> : <span className="skeleton pbd__sk" />}
          {d && <small title={b.notDefectTitle}>{examined > 0 ? b.notDefectShare.replace('{p}', notDefectPct).replace('{t}', formatNumber(examined)) : b.outOfTotal}</small>}
        </div>
      </div>

      <div className={`ind-card__chart fdf__body${seen ? '' : ' is-unseen'}`} ref={bodyRef}>
        {iaOn && iaOpen && (
          <CardReadingPanel
            label={meta.label}
            path="/ia/indicators/card/found-defects"
            queryKey={['ia', 'card', 'foundDefects', from, to, scope, gq]}
            body={iaBody}
            question={t.dash.widgets.ia.question.replace('{k}', meta.label).replace('{p}', rangeLabel(from, to)).replace('{s}', iaScope)}
            onClose={() => setIaOpen(false)}
          />
        )}
        {/* A dica e os filtros só com família na tabela: sobre a área vazia não há o que tocar. */}
        {families.length > 0 && (
          <div className="fdf__tools">
            <FilterTools filters={filters}>{b.hint}</FilterTools>
          </div>
        )}
        {!d || (stale && query.isError) ? (
          // Falhou o período pedido: nada do anterior fica à mostra sob o período novo.
          failed ? <CardError onRetry={() => void query.refetch()} busy={query.isFetching} /> : <ChartLoading />
        ) : families.length === 0 ? (
          <RefreshVeil active={stale} delay={0}>
            {/* Período sem nenhuma ficha com defeito: o mesmo "Sem dados para este período" dos outros cartões. */}
            {/* Sem defeito constatado, mas com fichas sem o código do defeito: a frase diz isso, e o rodapé conta essas fichas. */}
            <NoSeries text={d.total === 0 ? (d.unclassified > 0 ? b.emptyNoCode : undefined) : group || scope !== 'all' ? b.emptyFiltered : b.empty} />
          </RefreshVeil>
        ) : (
          <RefreshVeil active={stale} delay={0}>
            <div className="fdf__scroll">
              {/* O cabeçalho (títulos + filtros) fica FORA da área que rola: a lista nunca passa por trás dele.
                  As duas tabelas dividem as mesmas larguras de coluna (colgroup + table-layout fixo). */}
              <div className="fdf__headwrap">
                <table className="tp-table tp-table--filters fdf__table fdf__table--head">
                  <FdfCols />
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
                </table>
              </div>
              <div className="fdf__list">
              <div className="tp-table-wrap tp-table-wrap--flat fdf__wrap">
                <table className="tp-table fdf__table fdf__table--body" aria-label={meta.label}>
                  <FdfCols />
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
            </div>
            <Pager pager={pager} label={b.rows} />
          </RefreshVeil>
        )}
      </div>

      {!(d && !stale && d.total === 0 && d.unclassified === 0 && d.notDefect.count === 0) && <div className={`ind-card__foot fdf__foot${stale ? ' is-stale' : ''}`}>
        {!(d && !stale && d.total === 0) && <span>
          {!d || stale
            ? rangeLabel(from, to)
            : d.fellBack
              ? b.fellBack.replace('{r}', rangeLabel(shownFrom, shownTo))
              : d.previousRange
                ? b.period.replace('{r}', rangeLabel(shownFrom, shownTo)).replace('{p}', rangeLabel(d.previousRange.from, d.previousRange.to))
                : rangeLabel(shownFrom, shownTo)}
        </span>}
        {d && d.unclassified > 0 && <span>{pick(d.unclassified, b.unclassified)}</span>}
        {d && d.notDefect.count > 0 && (
          <span className="fdf__nd">
            <span>
              {pick(d.notDefect.count, b.notDefectLine).replace('{p}', notDefectPct).replace('{t}', formatNumber(examined)).replace('{l}', `${notDefectNames.slice(0, 3).join(' · ')}${notDefectNames.length > 3 ? ` · ${pick(notDefectNames.length - 3, b.moreReasons)}` : ''}`)}
            </span>
            <InfoTip label={`${b.notDefect}: ${formatNumber(d.notDefect.count)}`} align="end">
              <span className="tp-tip__title"><i className="tp-tip__dot" aria-hidden />{b.notDefect} · {b.outOfTotal}</span>
              <span className="tp-tip__body">{b.notDefectTitle}</span>
              {d.notDefect.items.map((i) => (
                <span key={i.label} className="tp-tip__body">
                  {i.label}: <b>{formatNumber(i.count)}</b>
                </span>
              ))}
            </InfoTip>
          </span>
        )}
      </div>}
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
              <span className="fdf__item-meta">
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
      {kind === 'flat' ? b.flat : formatDelta((kind === 'up' ? 1 : -1) * Math.abs(change) * 100)}
    </span>
  );
}
