import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Clock3, LayoutGrid, List, Search, Wrench } from 'lucide-react';
import {
  KM_DEGRADATION_DAYS,
  KM_SOURCE_LABELS,
  KmSource,
  VEHICLE_CLASS_LABELS,
  VEHICLE_APPLICATIONS,
  VEHICLE_APPLICATION_LABELS,
  vehicleStatusHint,
  vehicleStatusLabel,
  VEHICLE_TECHNOLOGY_LABELS,
  VehicleTechnology,
  type VehicleApplication,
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
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { OfficeStatusBadge } from '@/components/garage/office-status';
import { useVehicleOfficeStatus } from '@/components/garage/use-office-status';
import { CarCode, useCarLabel, useCcoPrefixes } from '@/components/ui/car-code';
import { FleetGroupFilter } from '@/components/ui/fleet-group-filter';
import { groupQuery, useFleetGroupState } from '@/lib/fleet-group';
import { Pager } from '@/components/ui/pager';
import { ActiveFilters } from '@/components/ui/active-filters';
import { FilterEmpty, FilterRow } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { pagerOf, usePagerState } from '@/lib/pager';
import { useUiState } from '@/features/auth/use-ui-pref';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { AVAILABILITY_TARGET_FALLBACK } from '@/components/dashboard/availability-goal';

type SortKey = 'code' | 'plate' | 'class' | 'technology' | 'status' | 'currentKm' | 'avgDailyKm' | 'projectedKm' | 'reading' | 'kmSource';

interface PanelResponse {
  summary: FleetPanelSummary;
  rows: FleetPanelRow[];
}

type View = 'grid' | 'table';

/** Meta de disponibilidade: 93%, a mesma do sistema todo (definida pelo cliente). */
const AVAILABILITY_TARGET = AVAILABILITY_TARGET_FALLBACK;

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

  const [savedSearch, setSavedSearch] = useUiState<string>('frota.search', '');
  // O recorte da frota (lote, tecnologia, classe, fabricante · modelo) no lugar dos botões de lote.
  const [group, setGroup] = useFleetGroupState('frota');
  const groupKey = JSON.stringify(group);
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
  // A busca da barra é da Grade; na Tabela o prefixo se filtra na coluna (R20). Nada filtra escondido: ao
  // passar para a Tabela (ou ao chegar nela por um link com ?search), o texto vai para o filtro da coluna Prefixo.
  const search = view === 'grid' ? fromUrl('search', savedSearch) : '';
  const application = fromUrl('app', savedApplication) as VehicleApplication | '';
  const onlyStale = params.has('stale') ? params.get('stale') === '1' : savedOnlyStale;

  const savedSetters: Record<string, (value: string) => void> = {
    search: setSavedSearch,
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
  const barFiltersOn = Boolean(search.trim() || group || application || onlyStale || family);
  const clearFilters = () => {
    for (const set of Object.values(savedSetters)) set('');
    setFamily(null);
    setGroup(null);
    tableFilters.clear();
    const next = new URLSearchParams(params);
    for (const key of Object.keys(savedSetters)) next.delete(key);
    setParams(next, { replace: true });
  };

  // Busca da Grade levada para a coluna Prefixo da Tabela, à vista, e tirada da URL e da conta.
  const moveSearchToColumn = (text: string) => {
    if (text.trim()) tableFilters.set('code', text.trim());
    setSavedSearch('');
    const next = new URLSearchParams(params);
    next.delete('search');
    setParams(next, { replace: true });
  };
  const changeView = (v: View) => {
    if (v === 'table' && view === 'grid' && search.trim()) moveSearchToColumn(search);
    setView(v);
  };
  const urlSearch = params.get('search');
  useEffect(() => {
    if (view === 'table' && urlSearch !== null) moveSearchToColumn(urlSearch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, urlSearch]);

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
  // Carro na oficina: o selo da Garagem (Pendente, Serviço, Aguardando, Bacalhau) no lugar do estado do carro.
  const vehicleOffice = useVehicleOfficeStatus();
  // A API busca pelo número do carro: quem digita o prefixo do CCO ("81759") busca o 759.
  const searchQ = useMemo(() => {
    for (const [car, pre] of prefixes) if (pre === searchTerm) return car;
    return searchTerm;
  }, [prefixes, searchTerm]);
  const recorte = groupQuery(group).slice(1);
  const query = useMemo(() => {
    const p = new URLSearchParams();
    if (searchQ) p.set('search', searchQ);
    if (application) p.set('application', application);
    // O recorte vai para a API (o mesmo dos indicadores): os KPIs do topo acompanham.
    const base = p.toString();
    return recorte ? (base ? `${base}&${recorte}` : recorte) : base;
  }, [searchQ, recorte, application]);

  const { data, isPending, isError, isFetching, refetch, isPlaceholderData } = useQuery({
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
  // R20 — Na Tabela, o filtro fica em cada coluna (como nas outras tabelas do sistema). Classe e tecnologia
  // ficam no seletor de frota; o odômetro atrasado é o mesmo filtro da Grade e do indicador do topo.
  const tableFilters = useTableFilters<FleetPanelRow>('frota.tabela', visible, [
    { key: 'code', kind: 'text', label: 'prefixo', placeholder: 'Prefixo', get: (r) => `${carLabel(r.code)} ${r.code} ${r.plate}` },
    { key: 'class', kind: 'none' },
    { key: 'technology', kind: 'none' },
    { key: 'status', kind: 'select', label: 'estado', get: (r) => vehicleOffice(r.id, r.status)?.label ?? vehicleStatusLabel(r) },
    { key: 'currentKm', kind: 'number', label: 'km atual', placeholder: '>30', get: (r) => r.currentKm },
    { key: 'avgDailyKm', kind: 'number', label: 'média por dia', placeholder: '>0', get: (r) => (r.avgDailyKm === null ? null : Math.round(r.avgDailyKm)) },
    { key: 'projectedKm', kind: 'number', label: 'km projetado hoje', placeholder: '>30', get: (r) => r.projectedKm },
    { key: 'reading', kind: 'none' },
    { key: 'kmSource', kind: 'select', label: 'fonte de km', all: 'Todas', get: (r) => KM_SOURCE_LABELS[r.kmSource] },
  ]);
  const tableRows = view === 'table' ? tableFilters.rows : visible;
  // A tabela ordena pelo cabeçalho; a grade segue na ordem do prefixo.
  const sortedVisible = useSortedRows(tableRows, sort, {
    code: (r) => carLabel(r.code),
    // A coluna da placa saiu da tabela: ordem salva por placa passa a valer como a do prefixo.
    plate: (r) => carLabel(r.code),
    class: (r) => (r.vehicleClass ? VEHICLE_CLASS_LABELS[r.vehicleClass] : null),
    technology: (r) => VEHICLE_TECHNOLOGY_LABELS[r.technology],
    status: (r) => vehicleOffice(r.id, r.status)?.label ?? vehicleStatusLabel(r),
    currentKm: (r) => r.currentKm,
    avgDailyKm: (r) => r.avgDailyKm,
    projectedKm: (r) => r.projectedKm,
    reading: (r) => r.lastReadingAt,
    kmSource: (r) => KM_SOURCE_LABELS[r.kmSource],
  });

  const resetKey = `${search}|${groupKey}|${application}|${onlyStale}|${family}`;
  // Centenas de carros ilustrados pesam no navegador: a grade também é paginada.
  const gridPaging = usePagerState('frota-grade', resetKey);
  const tablePaging = usePagerState('frota-tabela', `${resetKey}|${tableFilters.resetKey}|${sort.key}:${sort.dir}`);

  if (isPending) return <BrandLoader size={44} label="Carregando painel" />;
  if (isError && !data) {
    return (
      <section className="tp-card">
        <QueryError message="Não foi possível carregar o painel da frota." onRetry={() => void refetch()} busy={isFetching} />
      </section>
    );
  }
  if (!data) return <BrandLoader size={44} label="Carregando painel" />;

  const { summary, rows } = data;
  // Busca ou filtro sem carro nenhum: os indicadores não têm o que contar.
  const none = summary.total === 0;
  const availabilityPct = Math.round(summary.availabilityRate * 1000) / 10;
  const diesel = rows.filter((r) => r.technology === VehicleTechnology.DIESEL).length;
  const ebus = rows.length - diesel;
  const manualStale = rows.filter((r) => r.isKmDegraded && r.kmSource === KmSource.MANUAL).length;

  const focus = hovered ?? family;
  const stale = summary.degradedKmCount;
  const availabilityTone = availabilityPct >= AVAILABILITY_TARGET ? 'good' : availabilityPct >= AVAILABILITY_TARGET - 10 ? 'warn' : 'danger';

  const pager = pagerOf(tablePaging, tableRows.length);
  const filtersOn = barFiltersOn || (view === 'table' && tableFilters.active);
  const gridPager = pagerOf(gridPaging, visible.length);
  return (
    <>
      {/* Disponíveis, Disponibilidade e Odômetro atrasado são parte de um total da própria consulta: medidor.
          O arco é a fração do número exibido (22 de 24; 91,7% com o traço na meta). */}
      <KpiRow label="Indicadores da frota" busy={isPlaceholderData}>
        <Kpi
          name="Frota"
          value={summary.total}
          reading={none ? 'nenhum carro' : `${diesel} diesel · ${ebus} ${ebus === 1 ? 'elétrico' : 'elétricos'}`}
        />
        <Kpi
          name="Disponíveis"
          value={summary.available}
          unit={`de ${summary.total.toLocaleString('pt-BR')}`}
          tone={none ? 'neutral' : 'good'}
          gauge={{ value: summary.available, total: summary.total }}
          reading="em linha ou prontos"
          readingExtra=" no pátio"
        />
        <Kpi
          name="Disponibilidade"
          // Sem carro no recorte não há taxa: travessão neutro, nunca 0% em vermelho.
          value={none ? null : availabilityPct.toLocaleString('pt-BR')}
          unit={none ? undefined : '%'}
          tone={none ? 'neutral' : availabilityTone}
          gauge={none ? undefined : { value: availabilityPct, goal: AVAILABILITY_TARGET }}
          reading={`meta ${AVAILABILITY_TARGET}%`}
          readingExtra={
            none
              ? undefined
              : availabilityPct >= AVAILABILITY_TARGET
                ? ' · dentro da meta'
                : ` · faltam ${(AVAILABILITY_TARGET - availabilityPct).toLocaleString('pt-BR')} pp`
          }
        />
        {/* Odômetro atrasado é prazo vencido: roxo em toda tela (o cartão do carro e a Preventiva também).
            A peça liga o mesmo filtro "só odômetro atrasado" da barra, salvo na conta. */}
        <Kpi
          name="Odômetro atrasado"
          tip={<ProjectionTip />}
          value={stale}
          unit={`de ${summary.total.toLocaleString('pt-BR')}`}
          tone={none ? 'neutral' : 'pending'}
          gauge={{ value: stale, total: summary.total }}
          reading={
            none ? (
              'nenhum carro'
            ) : stale === 0 ? (
              `km lido nos últimos ${KM_DEGRADATION_DAYS} dias`
            ) : manualStale > 0 ? (
              <>
                sem leitura há mais de {KM_DEGRADATION_DAYS} dias · <Link to="/km">lançar km</Link>
              </>
            ) : (
              `sem leitura há mais de ${KM_DEGRADATION_DAYS} dias`
            )
          }
          action={
            stale > 0 || onlyStale
              ? { label: stale === 1 ? 'Ver o carro' : `Ver os ${stale.toLocaleString('pt-BR')} carros`, short: 'Ver', onClick: () => setParam('stale', onlyStale ? '' : '1') }
              : undefined
          }
          selected={stale > 0 || onlyStale ? onlyStale : undefined}
          status={stale === 0 && !onlyStale && !none ? { label: 'Todos em dia', good: true } : undefined}
        />
      </KpiRow>

      <section className="tp-card dash-fleet">
        <div className="tp-card__head dash-fleet__head">
          <div>
            {/* R22 — Como ler os cartões: na dica do título, no mesmo balão do resto do sistema (não mais em linhas fixas). */}
            <h3 className="dash-fleet__title">
              A frota agora
              {/* Só na Grade: a Tabela não tem cartões para ler. */}
              {view === 'grid' && (
              <InfoTip label="Como ler os cartões" align="start" className="fleet-tip fleet-guide-tip">
                <b>Como ler os cartões</b>
                <ul className="fleet-guide fleet-guide--tip">
                  <li>
                    <span className="fleet-guide__swatch" aria-hidden /> etiqueta = estado do carro agora · clique no cartão para abrir o carro
                  </li>
                  <li>
                    <span className="fleet-guide__flip" aria-hidden>
                      <Wrench size={10} />
                    </span>{' '}
                    vira o cartão e mostra a manutenção sem sair da tela
                  </li>
                  <li>
                    <Clock3 size={12} aria-hidden /> odômetro = quando o km foi lido pela última vez
                  </li>
                  <li>
                    <TechIcon technology={VehicleTechnology.DIESEL} /> diesel{' '}
                    <TechIcon technology={VehicleTechnology.EBUS} /> elétrico: tecnologia do carro
                  </li>
                </ul>
              </InfoTip>
              )}
            </h3>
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

        {/* R20 — Grade: a barra arrumada (busca, frota, aplicação e odômetro, todos com a forma de campo; o estado
            sai porque a legenda já filtra). Tabela: só o que não é coluna (frota e aplicação) e a contagem. */}
        <div className="tp-toolbar">
          {view === 'grid' && (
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
          )}
          {/* O recorte da frota (o mesmo painel dos cartões do Dashboard): vai para a API, e os KPIs acompanham.
              Tecnologia e classe ficam só nele (sem listas próprias repetindo o mesmo filtro). */}
          <FleetGroupFilter value={group} onChange={setGroup} />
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
          {view === 'grid' && (
            <select
              className="tp-select"
              aria-label="Odômetro"
              value={onlyStale ? '1' : ''}
              onChange={(e) => setParam('stale', e.target.value)}
            >
              <option value="">Odômetro: todos</option>
              <option value="1">Odômetro atrasado</option>
            </select>
          )}
          <ActiveFilters
            on={filtersOn}
            shown={tableRows.length}
            total={tableRows.length === rows.length ? null : rows.length}
            unit={tableRows.length === 1 ? 'carro' : 'carros'}
            onClear={clearFilters}
          />
        </div>

        <RefreshVeil active={isPlaceholderData} label="Filtrando a frota">
        {visible.length === 0 ? (
          <EmptyState
            title="Nenhum carro com esses filtros"
            hint="Confira o prefixo ou a placa, ou limpe os filtros para ver a frota inteira."
          />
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
            <table className="tp-table tp-table--filters tbl-panel">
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
                <FilterRow
                  filters={tableFilters}
                  cells={{
                    reading: (
                      <select
                        className="tp-select"
                        aria-label="Filtrar por odômetro"
                        value={onlyStale ? '1' : ''}
                        onChange={(e) => setParam('stale', e.target.value)}
                      >
                        <option value="">Todos</option>
                        <option value="1">Atrasado</option>
                      </select>
                    ),
                  }}
                />
              </thead>
              <tbody>
                <FilterEmpty filters={tableFilters} colSpan={9}>
                  Nenhum carro com esses filtros. Mude ou limpe os filtros das colunas.
                </FilterEmpty>
                {pager.slice(sortedVisible).map((row) => {
                  const fam = familyOf(row.status);
                  const inOffice = vehicleOffice(row.id, row.status);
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
                        {inOffice ? (
                          <OfficeStatusBadge of={inOffice} title={inOffice.workOrderCode} />
                        ) : (
                          <span className={`tp-state tp-state--${fam}`} title={vehicleStatusHint(row)}>
                            {vehicleStatusLabel(row)}
                          </span>
                        )}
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
