import { useDeferredValue, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Clock3, LayoutGrid, List, Search, Wrench } from 'lucide-react';
import {
  KM_DEGRADATION_DAYS,
  KM_SOURCE_LABELS,
  KmSource,
  VEHICLE_CLASS_LABELS,
  VEHICLE_STATUS_HINTS,
  VEHICLE_APPLICATIONS,
  VEHICLE_APPLICATION_LABELS,
  VEHICLE_STATUS_LABELS,
  VEHICLE_TECHNOLOGY_LABELS,
  VehicleTechnology,
  type VehicleClass,
  type VehicleApplication,
  type VehicleStatus,
  type FleetPanelRow,
  type FleetPanelSummary,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { usePageHeader } from '@/components/shell/page-header.context';
import { FleetCard, TechIcon } from '@/components/fleet/fleet-card';
import { readingOf } from '@/components/fleet/fleet-card.utils';
import { FleetLegend } from '@/components/fleet/fleet-legend';
import { familyOf, type Family } from '@/components/fleet/fleet-legend.utils';
import { BrandLoader } from '@/components/brand/brand-loader';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { InfoTip } from '@/components/ui/info-tip';
import { CarCode, LotSegmented, useCarLabel, useCcoPrefixes, type CcoLot } from '@/components/ui/car-code';
import { Pager } from '@/components/ui/pager';
import { ActiveFilters } from '@/components/ui/active-filters';
import { pagerOf, usePagerState } from '@/lib/pager';
import { useUiState } from '@/features/auth/use-ui-pref';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';

type SortKey = 'code' | 'plate' | 'class' | 'technology' | 'status' | 'currentKm' | 'avgDailyKm' | 'projectedKm' | 'reading' | 'kmSource';

interface PanelResponse {
  summary: FleetPanelSummary;
  rows: FleetPanelRow[];
}

type View = 'grid' | 'table';

/** Lote do cadastro e o começo do prefixo do CCO: E8 é 81, AR9 é 80. */
const CCO_TO_LOT: Record<CcoLot, string> = { '81': 'E8', '80': 'AR9' };
const LOT_TO_CCO: Record<string, CcoLot> = { E8: '81', AR9: '80' };

/** Meta de disponibilidade — ARBITRADO em 85% até o PCM fixar (RF-38). */
const AVAILABILITY_TARGET = 85;

function ProjectionTip({ align = 'end' }: { align?: 'start' | 'center' | 'end' }) {
  return (
    <InfoTip label="O que é a projeção de km" align={align} className="fleet-tip">
      <b>Projeção de km</b>
      <span>
        A partir da média diária de cada carro, o sistema estima o km de hoje e em que dia ele chega
        à próxima preventiva. É o que alimenta a programação.
      </span>
      <span>
        Sem leitura de odômetro há mais de {KM_DEGRADATION_DAYS} dias a estimativa fica
        desatualizada e o carro entra em alerta até alguém lançar o km. Carros com telemetria
        atualizam sozinhos.
      </span>
    </InfoTip>
  );
}

/**
 * RF-37 — painel da frota com estados ao vivo e KPIs no topo.
 *
 * Duas leituras da mesma frota: a grade de cards, para bater o olho e ver a
 * garagem; a tabela, para conferir km e leitura carro a carro. A preferência
 * e os filtros ficam na conta; a URL, quando traz o filtro, vence e é gravada.
 * A legenda das famílias é também o filtro rápido.
 */
export function FleetPanelPage() {
  const [params, setParams] = useSearchParams();
  const [view, setView] = useUiState<View>('frota.view', 'grid');
  const [family, setFamily] = useUiState<Family | null>('frota.family', null);
  const [hovered, setHovered] = useState<Family | null>(null);

  const [savedTechnology, setSavedTechnology] = useUiState<string>('frota.energy', '');
  const [savedStatus, setSavedStatus] = useUiState<string>('frota.status', '');
  const [savedSearch, setSavedSearch] = useUiState<string>('frota.search', '');
  const [savedClass, setSavedClass] = useUiState<string>('frota.cls', '');
  const [savedLot, setSavedLot] = useUiState<string>('frota.lot', '');
  const [savedApplication, setSavedApplication] = useUiState<string>('frota.application', '');
  const [savedOnlyStale, setSavedOnlyStale] = useUiState<boolean>('frota.onlyStale', false);
  const [sort, toggleSort] = useSortState<SortKey>('frota.sort', { key: 'code', dir: 'desc' }, {
    currentKm: 'desc',
    avgDailyKm: 'desc',
    projectedKm: 'desc',
    reading: 'desc',
  });

  const fromUrl = (key: string, saved: string) =>
    params.has(key) ? (params.get(key) ?? '') : saved;
  const technology = fromUrl('technology', savedTechnology) as VehicleTechnology | '';
  const status = fromUrl('status', savedStatus) as VehicleStatus | '';
  const search = fromUrl('search', savedSearch);
  const vehicleClass = fromUrl('class', savedClass) as VehicleClass | '';
  const lot = fromUrl('lot', savedLot);
  const application = fromUrl('app', savedApplication) as VehicleApplication | '';
  const onlyStale = params.has('stale') ? params.get('stale') === '1' : savedOnlyStale;

  const savedSetters: Record<string, (value: string) => void> = {
    technology: setSavedTechnology,
    status: setSavedStatus,
    search: setSavedSearch,
    class: setSavedClass,
    lot: setSavedLot,
    app: setSavedApplication,
    stale: (value) => setSavedOnlyStale(value === '1'),
  };

  const setParam = (key: string, value: string) => {
    savedSetters[key]?.(value);
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };

  // Filtros salvos na conta voltam na próxima visita: a barra mostra que estão ligados e limpa tudo de uma vez.
  const filtersOn = Boolean(technology || status || search.trim() || vehicleClass || lot || application || onlyStale || family);
  const clearFilters = () => {
    for (const set of Object.values(savedSetters)) set('');
    setFamily(null);
    const next = new URLSearchParams(params);
    for (const key of Object.keys(savedSetters)) next.delete(key);
    setParams(next, { replace: true });
  };

  const changeView = (v: View) => setView(v);

  usePageHeader({
    eyebrow: 'Operação',
    title: 'Painel da frota',
    description: 'Onde está cada carro agora e se o km dele está em dia.',
    actions: (
      <div className="tp-segmented" role="radiogroup" aria-label="Modo de visualização">
        <button
          type="button"
          role="radio"
          aria-checked={view === 'grid'}
          className={`tp-segmented__item${view === 'grid' ? ' is-active' : ''}`}
          onClick={() => changeView('grid')}
        >
          <LayoutGrid size={14} /> Grade
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={view === 'table'}
          className={`tp-segmented__item${view === 'table' ? ' is-active' : ''}`}
          onClick={() => changeView('table')}
        >
          <List size={14} /> Tabela
        </button>
      </div>
    ),
  });

  // A busca vai para a API com um passo de atraso (o campo responde a cada letra) e a
  // consulta nova mantém a tela anterior sob o véu: digitar não remonta a página nem tira o foco.
  const searchTerm = useDeferredValue(search.trim());
  const prefixes = useCcoPrefixes();
  const carLabel = useCarLabel();
  // A API busca pelo número do carro: quem digita o prefixo do CCO ("81759") busca o 759.
  const searchQ = useMemo(() => {
    for (const [car, pre] of prefixes) if (pre === searchTerm) return car;
    return searchTerm;
  }, [prefixes, searchTerm]);
  const query = useMemo(() => {
    const p = new URLSearchParams();
    if (technology) p.set('technology', technology);
    if (status) p.set('status', status);
    if (searchQ) p.set('search', searchQ);
    if (vehicleClass) p.set('vehicleClass', vehicleClass);
    if (lot) p.set('lot', lot);
    if (application) p.set('application', application);
    return p.toString();
  }, [technology, status, searchQ, vehicleClass, lot, application]);

  const { data, isPending, isError, error, isPlaceholderData } = useQuery({
    queryKey: ['fleet-panel', query],
    queryFn: () => api.get<PanelResponse>(`/vehicles/panel${query ? `?${query}` : ''}`),
    placeholderData: keepPreviousData,
    // O painel precisa refletir a garagem quase em tempo real (seção 8 do PRD).
    refetchInterval: 30_000,
  });

  const allRows = data?.rows;
  const visible = useMemo(
    () =>
      (allRows ?? [])
        .filter((r) => (family ? familyOf(r.status) === family : true))
        .filter((r) => (onlyStale ? r.isKmDegraded : true)),
    [allRows, family, onlyStale],
  );
  // A tabela ordena pelo cabeçalho; a grade segue na ordem do prefixo.
  const sortedVisible = useSortedRows(visible, sort, {
    code: (r) => carLabel(r.code),
    // A coluna da placa saiu da tabela: ordem salva por placa passa a valer como a do prefixo.
    plate: (r) => carLabel(r.code),
    class: (r) => (r.vehicleClass ? VEHICLE_CLASS_LABELS[r.vehicleClass] : null),
    technology: (r) => VEHICLE_TECHNOLOGY_LABELS[r.technology],
    status: (r) => VEHICLE_STATUS_LABELS[r.status],
    currentKm: (r) => r.currentKm,
    avgDailyKm: (r) => r.avgDailyKm,
    projectedKm: (r) => r.projectedKm,
    reading: (r) => r.lastReadingAt,
    kmSource: (r) => KM_SOURCE_LABELS[r.kmSource],
  });

  const resetKey = `${technology}|${status}|${search}|${vehicleClass}|${lot}|${application}|${onlyStale}|${family}`;
  // Centenas de carros ilustrados pesam no navegador: a grade também é paginada.
  const gridPaging = usePagerState('frota-grade', resetKey);
  const tablePaging = usePagerState('frota-tabela', `${resetKey}|${sort.key}:${sort.dir}`);

  if (isPending) return <BrandLoader size={44} label="Carregando painel" />;
  if (isError && !data) return <div className="tp-alert tp-alert--danger">{(error as Error).message}</div>;
  if (!data) return <BrandLoader size={44} label="Carregando painel" />;

  const { summary, rows } = data;
  const availabilityPct = Math.round(summary.availabilityRate * 1000) / 10;
  const diesel = rows.filter((r) => r.technology === VehicleTechnology.DIESEL).length;
  const ebus = rows.length - diesel;
  const manualStale = rows.filter((r) => r.isKmDegraded && r.kmSource === KmSource.MANUAL).length;

  const focus = hovered ?? family;
  const stale = summary.degradedKmCount;
  // Odômetro atrasado é prazo estourado: roxo em toda tela (o cartão do carro e a Preventiva também).
  const staleTone = stale === 0 ? 'tp-kpi--good' : 'tp-kpi--pending';

  const pager = pagerOf(tablePaging, visible.length);
  const gridPager = pagerOf(gridPaging, visible.length);
  return (
    <>
      <div className="tp-kpi-row">
        <div className="tp-kpi">
          <span className="tp-kpi__label">Frota</span>
          <strong className="tp-kpi__value">{summary.total}</strong>
          <span className="tp-kpi__note">
            {diesel} diesel · {ebus} {ebus === 1 ? 'elétrico' : 'elétricos'}
          </span>
        </div>
        <div className="tp-kpi tp-kpi--good">
          <span className="tp-kpi__label">Disponíveis</span>
          <strong className="tp-kpi__value">
            {summary.available}
            <small className="tp-kpi__of"> / {summary.total}</small>
          </strong>
          <span className="tp-kpi__note">em linha ou prontos no pátio</span>
        </div>
        <div
          className={`tp-kpi ${availabilityPct >= AVAILABILITY_TARGET ? 'tp-kpi--good' : availabilityPct >= AVAILABILITY_TARGET - 10 ? 'tp-kpi--warn' : 'tp-kpi--danger'}`}
        >
          <span className="tp-kpi__label">Disponibilidade</span>
          <strong className="tp-kpi__value">{availabilityPct.toLocaleString('pt-BR')}%</strong>
          <span className="tp-kpi__note">
            meta {AVAILABILITY_TARGET}% ·{' '}
            {availabilityPct >= AVAILABILITY_TARGET
              ? 'dentro da meta'
              : `faltam ${(AVAILABILITY_TARGET - availabilityPct).toLocaleString('pt-BR')} pp`}
          </span>
        </div>
        <div className={`tp-kpi ${staleTone}`}>
          <span className="tp-kpi__label">
            Odômetro atrasado <ProjectionTip />
          </span>
          <strong className="tp-kpi__value">
            {stale}
            <small className="tp-kpi__of"> / {summary.total}</small>
          </strong>
          <span className="tp-kpi__note">
            {stale === 0 ? (
              `todos os carros com km lido nos últimos ${KM_DEGRADATION_DAYS} dias`
            ) : manualStale > 0 ? (
              <>
                sem leitura há mais de {KM_DEGRADATION_DAYS} dias ·{' '}
                <Link to="/km" className="tp-kpi__link">
                  lançar km
                </Link>
              </>
            ) : (
              `sem leitura há mais de ${KM_DEGRADATION_DAYS} dias`
            )}
          </span>
        </div>
      </div>

      <section className="tp-card dash-fleet">
        <div className="tp-card__head dash-fleet__head">
          <div>
            <h3>A frota agora</h3>
            <span className="chart__hint">
              cada carro no estado em que está — a legenda filtra por família
            </span>
          </div>
          <FleetLegend
            statuses={rows.map((r) => r.status)}
            selected={family}
            onSelect={setFamily}
            onHover={setHovered}
          />
        </div>

        <div className="tp-toolbar">
          <label className="tp-search">
            <Search size={15} aria-hidden />
            <input
              type="search"
              className="tp-input"
              placeholder="Prefixo ou placa"
              aria-label="Buscar por prefixo ou placa"
              value={search}
              onChange={(e) => setParam('search', e.target.value)}
            />
          </label>
          <select
            className="tp-select"
            aria-label="Tecnologia"
            value={technology}
            onChange={(e) => setParam('technology', e.target.value)}
          >
            <option value="">Todas as tecnologias</option>
            {Object.entries(VEHICLE_TECHNOLOGY_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <select
            className="tp-select"
            aria-label="Classe"
            value={vehicleClass}
            onChange={(e) => setParam('class', e.target.value)}
          >
            <option value="">Todas as classes</option>
            {Object.entries(VEHICLE_CLASS_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          {/* Carros 81 são o lote E8 e carros 80 o AR9: o filtro vai para a API, e os KPIs acompanham. */}
          <LotSegmented
            value={LOT_TO_CCO[lot] ?? ''}
            onChange={(v) => setParam('lot', v ? CCO_TO_LOT[v] : '')}
          />
          {/* Aplicação do cadastro: a frota que roda e conta no MKBF, ou os carros de apoio. */}
          <select
            className="tp-select"
            aria-label="Aplicação"
            value={application}
            onChange={(e) => setParam('app', e.target.value)}
          >
            <option value="">Todas as aplicações</option>
            {VEHICLE_APPLICATIONS.map((value) => (
              <option key={value} value={value}>
                {VEHICLE_APPLICATION_LABELS[value]}
              </option>
            ))}
          </select>
          <select
            className="tp-select"
            aria-label="Estado"
            value={status}
            onChange={(e) => setParam('status', e.target.value)}
          >
            <option value="">Todos os estados</option>
            {Object.entries(VEHICLE_STATUS_LABELS).map(([value, label]) => (
              <option key={value} value={value} title={VEHICLE_STATUS_HINTS[value as VehicleStatus]}>
                {label}
              </option>
            ))}
          </select>
          <label className="tp-check tp-check--inline">
            <input
              type="checkbox"
              checked={onlyStale}
              onChange={(e) => setParam('stale', e.target.checked ? '1' : '')}
            />
            só odômetro atrasado
          </label>
          <ActiveFilters
            on={filtersOn}
            shown={visible.length}
            total={visible.length === rows.length ? null : rows.length}
            unit={visible.length === 1 ? 'carro' : 'carros'}
            onClear={clearFilters}
          />
        </div>

        <ul className="fleet-guide" aria-label="Como ler os cards">
          <li>
            <span className="fleet-guide__swatch" aria-hidden /> chip = estado do carro agora ·
            clique no card para abrir o carro
          </li>
          <li>
            <span className="fleet-guide__flip" aria-hidden>
              <Wrench size={10} />
            </span>{' '}
            vira o card e mostra a manutenção sem sair da tela
          </li>
          <li>
            <Clock3 size={12} aria-hidden /> odômetro = quando o km foi lido pela última vez
          </li>
          <li>
            <TechIcon technology={VehicleTechnology.DIESEL} /> diesel ·{' '}
            <TechIcon technology={VehicleTechnology.EBUS} /> elétrico
          </li>
        </ul>

        <RefreshVeil active={isPlaceholderData} label="Filtrando a frota">
        {visible.length === 0 ? (
          <div className="tp-table__empty">Nenhum carro encontrado com esses filtros.</div>
        ) : view === 'grid' ? (
          <>
            <div className="fleet-grid" data-focus={focus ?? undefined}>
              {gridPager.slice(visible).map((row) => (
                <FleetCard key={row.id} row={row} />
              ))}
            </div>
            <div className="fleet-grid__pager">
              <Pager pager={gridPager} label="carros" />
            </div>
          </>
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table">
              <thead>
                <tr>
                  <SortTh col="code" sort={sort} onSort={toggleSort}>Prefixo</SortTh>
                  <SortTh col="class" sort={sort} onSort={toggleSort}>Classe</SortTh>
                  <SortTh col="technology" sort={sort} onSort={toggleSort}>Tecnologia</SortTh>
                  <SortTh col="status" sort={sort} onSort={toggleSort}>Estado</SortTh>
                  <SortTh col="currentKm" sort={sort} onSort={toggleSort} className="is-num">Km atual</SortTh>
                  <SortTh col="avgDailyKm" sort={sort} onSort={toggleSort} className="is-num">Média/dia</SortTh>
                  <SortTh col="projectedKm" sort={sort} onSort={toggleSort} className="is-num" after={<ProjectionTip align="center" />}>
                    Km projetado hoje
                  </SortTh>
                  <SortTh col="reading" sort={sort} onSort={toggleSort}>Odômetro</SortTh>
                  <SortTh col="kmSource" sort={sort} onSort={toggleSort}>Fonte de km</SortTh>
                </tr>
              </thead>
              <tbody>
                {pager.slice(sortedVisible).map((row) => {
                  const fam = familyOf(row.status);
                  const reading = readingOf(row);
                  return (
                    <tr key={row.id}>
                      <td className="is-strong"><CarCode code={row.code} /></td>
                      <td className="tp-muted">
                        {row.vehicleClass ? VEHICLE_CLASS_LABELS[row.vehicleClass] : '—'}
                        {row.lot ? ` · ${row.lot}` : ''}
                      </td>
                      <td>
                        <span className="fleet-tech-cell">
                          <TechIcon technology={row.technology} />{' '}
                          {VEHICLE_TECHNOLOGY_LABELS[row.technology]}
                        </span>
                      </td>
                      <td>
                        <span className={`tp-state tp-state--${fam}`} title={VEHICLE_STATUS_HINTS[row.status]}>
                          {VEHICLE_STATUS_LABELS[row.status]}
                        </span>
                      </td>
                      <td className="is-num">{formatNumber(row.currentKm)}</td>
                      <td className="is-num">
                        {row.avgDailyKm === null ? '—' : formatNumber(Math.round(row.avgDailyKm))}
                      </td>
                      <td className="is-num">
                        {row.projectedKm === null ? '—' : formatNumber(row.projectedKm)}
                      </td>
                      <td>
                        <span className={`fleet-reading fleet-reading--${reading.tone}`}>
                          <Clock3 size={12} aria-hidden /> {reading.text.replace('odômetro ', '')}
                        </span>
                      </td>
                      <td className="tp-muted">{KM_SOURCE_LABELS[row.kmSource]}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <Pager pager={pager} label="carros" />
          </div>
        )}
        </RefreshVeil>
      </section>
    </>
  );
}
