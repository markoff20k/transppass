import { useDeferredValue, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronDown, Clock3, Info, LayoutGrid, List, Plus, Search, X } from 'lucide-react';
import {
  WORK_ORDER_STATUS_LABELS,
  WORK_ORDER_TYPE_LABELS,
  WorkOrderExecution,
  WorkOrderStatus,
  WorkOrderType,
  type Paginated,
  type WorkOrderSummary,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatDateTime, formatMinutes } from '@/lib/format';
import { workOrderStatusTone } from '@/lib/tones';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { MaintenancePendingCard } from '@/components/work-orders/maintenance-pending';
import { NewWorkOrderDrawer } from '@/components/work-orders/new-work-order-drawer';
import { usePageHeader } from '@/components/shell/page-header.context';
import { BusRender } from '@/components/bus/bus-render';
import { CarCode, useCarLabel, useCcoPrefixes } from '@/components/ui/car-code';
import { FleetGroupFilter } from '@/components/ui/fleet-group-filter';
import { groupQuery, useFleetGroupState, useFleetGroupTest } from '@/lib/fleet-group';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Pager } from '@/components/ui/pager';
import { pagerOf, usePagerState } from '@/lib/pager';
import { SortTh, useSortState } from '@/components/ui/sort-th';
import type { WidgetPeriod, WidgetPeriodPreset, WorkOrderSort } from '@app/shared';
import { WidgetPeriodPicker, resolveWidgetPeriod } from '@/components/dashboard/widgets';
import { MaintenanceHistorySection } from './work-orders-history';
import { PageReading } from '@/features/ia/page-reading';
import { StageLine } from '@/components/work-orders/stage-line';
import { shortFailure } from '@/components/queue/garage-board';

/** Filtro virtual: os três portões antes de liberar o carro (RN-04). */
const RELEASING = 'RELEASING';
const RELEASING_STATUSES: string[] = [
  WorkOrderStatus.TECH_CLOSED,
  WorkOrderStatus.IN_INSPECTION,
  WorkOrderStatus.IN_CLEANING,
];

type View = 'board' | 'table';
type ColumnKey = 'open' | 'progress' | 'part' | 'release';

/** As quatro colunas do quadro: o caminho da OS da abertura à liberação. */
const COLUMNS: {
  key: ColumnKey;
  title: string;
  hint: string;
  statuses: string[];
  tone: 'waiting' | 'working' | 'stopped' | 'running';
}[] = [
  {
    key: 'open',
    title: 'Aberta',
    hint: 'aguardando o mecânico',
    statuses: [WorkOrderStatus.OPEN],
    tone: 'waiting',
  },
  {
    key: 'progress',
    title: 'Em execução',
    hint: 'na valeta agora',
    statuses: [WorkOrderStatus.IN_PROGRESS],
    tone: 'working',
  },
  {
    key: 'part',
    title: 'Aguardando peça (Bacalhau)',
    hint: 'parada pelo Estoque',
    statuses: [WorkOrderStatus.WAITING_PART],
    tone: 'stopped',
  },
  {
    key: 'release',
    title: 'Liberação',
    hint: 'encerramento, inspeção e limpeza',
    statuses: RELEASING_STATUSES,
    // Encerramento, inspeção e limpeza: ainda tem gente no carro, então azul (10/12/2026).
    tone: 'working',
  },
];

/** AWAITING_ENTRY não está em coluna nenhuma (o carro segue rodando): devolve null e a OS fica na faixa de cima. */
function columnOf(status: string): ColumnKey | null {
  return COLUMNS.find((c) => c.statuses.includes(status))?.key ?? null;
}

function statusToColumn(status: string): ColumnKey | null {
  if (status === RELEASING) return 'release';
  return status ? columnOf(status) : null;
}

/** Tipo da OS na lista: a corretiva que recebeu uma preventiva diz as duas (os itens dela são sub-OS). */
const typeLabel = (row: WorkOrderSummary) => (row.withPreventive ? 'Corretiva + preventiva' : WORK_ORDER_TYPE_LABELS[row.type]);

/** Atalhos de período da tabela de OS (o mesmo botão do Dashboard). */
const OS_PRESETS: WidgetPeriodPreset[] = ['today', 'yesterday', 'last7', 'last30', 'last90', 'thisMonth', 'lastMonth', 'thisQuarter', 'thisYear'];
/** Três anos: cobre todo o histórico importado numa consulta. */
const OS_PERIOD_MAX_DAYS = 1100;

/**
 * OS importada do sistema legado: só consulta, sem página própria. Selo "Sistema legado" no lugar do
 * estado; o motivo traz o alegado e o constatado; relógio, previsão e sub-OS não existem nela.
 */
function LegacyRow({ row }: { row: WorkOrderSummary }) {
  const l = row.legacy!;
  const done = [l.actions, ...l.items].filter(Boolean).join(' · ');
  return (
    <tr className="wo-table__legacy">
      <td>
        <span className="tp-ref">{row.code}</span>
        {l.ficha && <span className="tp-muted wo-table__sub">Ficha {l.ficha}</span>}
      </td>
      <td>
        <CarCode code={row.vehicleCode} />
      </td>
      <td className="tp-muted" style={{ whiteSpace: 'normal', maxWidth: 260 }} title={done || undefined}>
        {row.reason ?? '—'}
        {l.found && <span className="wo-table__sub">Constatado: {l.found}</span>}
      </td>
      <td className="tp-muted">{WORK_ORDER_TYPE_LABELS[row.type]}</td>
      <td>
        <span className="tp-badge tp-badge--status tp-badge--legacy" title="OS importada do sistema legado: só consulta">
          Sistema legado
        </span>
        {l.kindLabel && <span className="wo-table__stage tp-muted">{l.kindLabel}</span>}
      </td>
      <td className="is-num">
        <span className="tp-muted" style={{ display: 'block', fontSize: 'var(--tp-text-xs)' }} title="Abertura da OS">
          {formatDateTime(row.openedAt)}
        </span>
        —
      </td>
      <td className="tp-muted">—</td>
      <td>
        <span className="tp-muted">—</span>
      </td>
    </tr>
  );
}

/** Lista das OS-mãe: o quadro da garagem, da abertura à liberação. */
export function WorkOrdersPage() {
  // O dashboard chega aqui com ?status=IN_PROGRESS (Oficina) ou ?status=RELEASING (Liberação).
  // Na URL o parâmetro vence e fica salvo na conta; sem ele, vale o que a pessoa escolheu da última vez.
  const [params, setParams] = useSearchParams();
  const [savedStatus, setSavedStatus] = useUiState<string>('os.status', '');
  const status = params.has('status') ? (params.get('status') ?? '') : savedStatus;
  const setStatus = (value: string) => {
    setSavedStatus(value);
    const next = new URLSearchParams(params);
    if (value) next.set('status', value);
    else next.delete('status');
    setParams(next, { replace: true });
  };
  const [onlyOverdue, setOnlyOverdue] = useUiState<boolean>('os.onlyOverdue', false);
  const [search, setSearch] = useUiState<string>('os.search', '');
  // Recorte da frota (lote, tecnologia, classe, fabricante · modelo), o mesmo dos cartões do Dashboard.
  // O quadro e a faixa de aguardando filtram aqui; a tabela manda o recorte para a API.
  const [group, setGroup] = useFleetGroupState('os');
  const inGroup = useFleetGroupTest(group);
  const groupQs = groupQuery(group);
  // Corretiva, preventiva ou limpeza: vale para o quadro, a faixa de aguardando e a tabela.
  const [savedType, setType] = useUiState<string>('os.type', '');
  const type = (Object.values(WorkOrderType) as string[]).includes(savedType) ? (savedType as WorkOrderType) : '';
  // Período da tabela: as OS do sistema que estiveram abertas nele e as importadas abertas nele.
  const [period, setPeriod] = useUiState<WidgetPeriod>('os.periodo', { preset: 'last30' });
  const range = resolveWidgetPeriod(period);
  const [view, setView] = useUiState<View>('os.view', 'board');
  const changeView = (v: View) => setView(v);
  // "Nova OS": a OS aberta à mão, sem evento nem parada programada. Os mesmos perfis que a API aceita.
  const role = useAuth().user?.role;
  const canOpen = role === 'ADMIN' || role === 'PCM' || role === 'MANUTENCAO';
  const [creating, setCreating] = useState(false);
  const prefixes = useCcoPrefixes();
  const carLabel = useCarLabel();

  usePageHeader({
    eyebrow: 'Execução',
    title: 'Ordens de serviço',
    description:
      'O que está prendendo carro na garagem agora, e o que já foi sinalizado e aguarda a atuação da oficina.',
    actions: (
      <>
        <div className="tp-segmented wob-view" role="radiogroup" aria-label="Modo de visualização">
          <button
            type="button"
            role="radio"
            aria-checked={view === 'board'}
            className={`tp-segmented__item${view === 'board' ? ' is-active' : ''}`}
            onClick={() => changeView('board')}
          >
            <LayoutGrid size={14} /> Quadro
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
        {canOpen && (
          <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={() => setCreating(true)}>
            <Plus size={14} /> Nova OS
          </button>
        )}
      </>
    ),
  });

  // Quadro e KPIs: as OS que prendem carro agora. Tabela: paginada na API com os filtros.
  const openQuery = useQuery({
    queryKey: ['work-orders', 'open'],
    queryFn: () => api.get<Paginated<WorkOrderSummary>>('/work-orders?onlyOpen=true&perPage=100'),
    refetchInterval: 30_000,
  });
  // Aguardando atuação: a OS só sinaliza, o carro segue disponível. Vem à parte e não entra nos KPIs.
  const awaitingQuery = useQuery({
    queryKey: ['work-orders', 'awaiting'],
    queryFn: () =>
      api.get<Paginated<WorkOrderSummary>>(
        '/work-orders?status=AWAITING_ENTRY&perPage=100&sort=openedAt&dir=asc',
      ),
    refetchInterval: 30_000,
  });
  const [awaitingOpen, setAwaitingOpen] = useUiState<boolean>('os.awaiting.open', true);
  const typed = useDeferredValue(search.trim());
  // O servidor busca pelo número do carro: o prefixo do CCO digitado ("81759") vira o número.
  const term = useMemo(() => {
    for (const [code, prefix] of prefixes) if (prefix === typed) return code;
    return typed;
  }, [typed, prefixes]);
  // Ordenação pelo cabeçalho da tabela, salva na conta; o servidor ordena antes de paginar.
  const [sort, toggleSort] = useSortState<WorkOrderSort>('os.sort', { key: 'openedAt', dir: 'desc' }, { openedAt: 'desc', estimatedCompletionAt: 'asc' });
  const paging = usePagerState('work-orders', `${range.from}|${range.to}|${status}|${type}|${term}|${onlyOverdue}|${groupQs}|${sort.key}:${sort.dir}`);
  const listQuery = useQuery({
    queryKey: ['work-orders', 'list', paging.page, paging.pageSize, range.from, range.to, status, type, term, onlyOverdue, groupQs, sort.key, sort.dir],
    queryFn: () =>
      api.get<Paginated<WorkOrderSummary>>(
        `/work-orders?page=${paging.page}&perPage=${paging.pageSize}&sort=${sort.key}&dir=${sort.dir}&from=${range.from}&to=${range.to}&legacy=true${status === RELEASING ? '&releasing=true' : status ? `&status=${status}` : ''}${type ? `&type=${type}` : ''}${term ? `&search=${encodeURIComponent(term)}` : ''}${onlyOverdue ? '&onlyOverdue=true' : ''}${groupQs}`,
      ),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
    enabled: view === 'table',
  });
  const isPending = view === 'board' ? openQuery.isPending : listQuery.isPending;

  const open = openQuery.data?.data ?? [];
  // Os cartões contam os carros presos: a OS ligada (limpeza do encerramento, preventiva encaixada)
  // é do mesmo carro da OS de origem e fica fora, como quando era parte dela.
  const holding = open.filter((r) => !r.origin);
  const openTotal = (openQuery.data?.meta.total ?? open.length) - (open.length - holding.length);
  const inProgress = holding.filter((r) => r.status === WorkOrderStatus.IN_PROGRESS).length;
  const waitingPart = holding.filter((r) => r.status === WorkOrderStatus.WAITING_PART).length;
  const overdue = holding.filter((r) => r.isOverdue).length;
  const clock = holding.reduce((sum, r) => sum + r.downtimeMinutes, 0);

  const q = search.trim().toLowerCase();
  const matchesSearch = (r: WorkOrderSummary) =>
    (!inGroup || inGroup(r.vehicleCode)) &&
    (!type || r.type === type || (type === WorkOrderType.PREVENTIVE && !!r.withPreventive)) &&
    (!q ||
      r.code.toLowerCase().includes(q) ||
      r.vehicleCode.toLowerCase().includes(q) ||
      carLabel(r.vehicleCode).includes(q) ||
      r.vehiclePlate.toLowerCase().includes(q));
  const matches = (r: WorkOrderSummary) => matchesSearch(r) && (!onlyOverdue || r.isOverdue);

  const rows = listQuery.data?.data ?? [];
  const pager = pagerOf(paging, listQuery.data?.meta.total ?? 0);

  const board = useMemo(() => {
    const byColumn = new Map<ColumnKey, WorkOrderSummary[]>(COLUMNS.map((c) => [c.key, []]));
    for (const r of open.filter(matches)) {
      const col = columnOf(r.status);
      if (col) byColumn.get(col)!.push(r);
    }
    for (const list of byColumn.values())
      list.sort(
        (a, b) =>
          Number(b.isOverdue) - Number(a.isOverdue) || b.downtimeMinutes - a.downtimeMinutes,
      );
    return byColumn;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, q, onlyOverdue, inGroup, type, carLabel]);
  const focus = statusToColumn(status);
  // Busca e filtros ficam salvos na conta: com eles ligados, o quadro diz o que escondeu, para não
  // parecer que os cartões de cima (que contam todas as OS abertas) estão errados.
  const shown = [...board.values()].reduce((s, l) => s + l.length, 0);
  const filtersOn = Boolean(q) || onlyOverdue || Boolean(status) || Boolean(group) || Boolean(type);
  const hiddenIn = (col: ColumnKey) => open.filter((r) => columnOf(r.status) === col && !matches(r)).length;
  const clearFilters = () => {
    setSearch('');
    setGroup(null);
    setType('');
    setOnlyOverdue(false);
    setStatus('');
  };
  // O cartão "Prazo estourado" conta todas as OS abertas; com "só estouradas" e outro filtro ligado
  // (tipo, recorte da frota, busca, estado, período), a lista pode mostrar menos. A tela avisa e oferece ver todas.
  const overdueListed = onlyOverdue
    ? view === 'board'
      ? holding.filter((r) => r.isOverdue && matches(r)).length
      : listQuery.data
        ? pager.total
        : overdue
    : overdue;
  const overdueHidden = onlyOverdue ? Math.max(0, overdue - overdueListed) : 0;
  const showAllOverdue = () => {
    setSearch('');
    setGroup(null);
    setType('');
    setStatus('');
    setPeriod({ preset: 'last30' });
    setOnlyOverdue(true);
  };
  // A faixa das que aguardam entrada segue a busca, mas não o "só estouradas": sem relógio, nenhuma estoura.
  const awaiting = awaitingQuery.data?.data ?? [];
  const awaitingShown = awaiting.filter(matchesSearch);
  // A faixa traz as 100 mais antigas; o resto fica a um clique, na tabela filtrada (nenhuma lista esconde itens).
  const awaitingTotal = awaitingQuery.data?.meta.total ?? awaiting.length;

  return (
    <>
      <div className="tp-kpi-row">
        <div className="tp-kpi">
          <span className="tp-kpi__label">OS abertas</span>
          <strong className="tp-kpi__value">{openTotal}</strong>
          <span className="tp-kpi__note">carros presos na garagem</span>
        </div>
        <div className={`tp-kpi ${inProgress > 0 ? 'tp-kpi--info' : ''}`}>
          <span className="tp-kpi__label">Em execução</span>
          <strong className="tp-kpi__value">{inProgress}</strong>
          <span className="tp-kpi__note">mecânico na valeta agora</span>
        </div>
        <div className={`tp-kpi ${waitingPart > 0 ? 'tp-kpi--warn' : ''}`}>
          <span className="tp-kpi__label">Aguardando peça (Bacalhau)</span>
          <strong className="tp-kpi__value">{waitingPart}</strong>
          <span className="tp-kpi__note">serviço parado pelo estoque</span>
        </div>
        <div className={`tp-kpi ${overdue > 0 ? 'tp-kpi--pending' : 'tp-kpi--good'}`}>
          <span className="tp-kpi__label">Prazo estourado</span>
          <strong className="tp-kpi__value">{overdue}</strong>
          <span className="tp-kpi__note">previsão de conclusão vencida</span>
        </div>
        <div className="tp-kpi">
          <span className="tp-kpi__label">Relógio acumulado</span>
          <strong className="tp-kpi__value">{formatMinutes(clock)}</strong>
          <span className="tp-kpi__note">indisponibilidade das OS abertas</span>
        </div>
      </div>

      <MaintenancePendingCard />

      <PageReading page="work-orders" subject="as ordens de serviço" />

      <section className="tp-card">
        <div className="tp-card__head">
          <div>
            <h3>{view === 'board' ? 'Quadro da garagem' : 'Ordens de serviço'}</h3>
            <span className="chart__hint">
              {view === 'board'
                ? 'cada OS anda da esquerda para a direita; as mais antigas e as estouradas ficam no topo'
                : 'as OS do sistema e as importadas do sistema legado no período; clique na OS do sistema para abrir as sub-OS, os portões e o relógio'}
            </span>
          </div>
        </div>
        <div className="tp-toolbar">
          <label className="tp-search">
            <Search size={15} aria-hidden />
            <input
              type="search"
              className="tp-input"
              placeholder="OS, prefixo ou placa"
              aria-label="Buscar OS"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          {view === 'table' && (
            <WidgetPeriodPicker
              value={period}
              onChange={setPeriod}
              presetIds={OS_PRESETS}
              maxDays={OS_PERIOD_MAX_DAYS}
              tooLong="No máximo três anos por consulta."
              noCompare
              title="Ver as OS de outro período"
            />
          )}
          <FleetGroupFilter value={group} onChange={setGroup} />
          <span className="tp-segmented" role="radiogroup" aria-label="Tipo da OS">
            {(['', WorkOrderType.CORRECTIVE, WorkOrderType.PREVENTIVE, WorkOrderType.CLEANING] as const).map((k) => (
              <button
                key={k || 'all'}
                type="button"
                role="radio"
                aria-checked={type === k}
                className={`tp-segmented__item${type === k ? ' is-active' : ''}`}
                onClick={() => setType(k)}
              >
                {k ? WORK_ORDER_TYPE_LABELS[k] : 'Todos os tipos'}
              </button>
            ))}
          </span>
          <select
            className="tp-select"
            style={{ maxWidth: 260 }}
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            aria-label="Estado"
          >
            <option value="">Todos os estados</option>
            <option value={RELEASING}>Na liberação (encerrada, inspeção, limpeza)</option>
            {Object.entries(WORK_ORDER_STATUS_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <label className="tp-check tp-check--inline">
            <input
              type="checkbox"
              checked={onlyOverdue}
              onChange={(e) => setOnlyOverdue(e.target.checked)}
            />{' '}
            só estouradas
          </label>
          <span className="tp-muted tp-toolbar__count">
            {view === 'board'
              ? shown < open.length
                ? <><b className="wob__filtered">{shown} de {open.length}</b> OS no quadro</>
                : `${shown} OS no quadro`
              : `${pager.total.toLocaleString('pt-BR')} OS`}
            {filtersOn && (
              <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={clearFilters}>
                <X size={13} /> Limpar filtros
              </button>
            )}
          </span>
        </div>

        {overdueHidden > 0 && (
          <p className="tp-note tp-note--warning" role="status">
            <Info size={14} aria-hidden />
            <span>
              {overdue === 1 ? 'Há 1 OS' : `Há ${overdue} OS`} com prazo estourado, mas os filtros desta lista
              escondem {overdueHidden === 1 ? '1' : overdueHidden}.{' '}
              <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={showAllOverdue}>
                Mostrar todas as estouradas
              </button>
            </span>
          </p>
        )}

        {awaitingShown.length > 0 && (
          <section className="wob-await" aria-label="Aguardando atuação">
            <header className="wob__head">
              <div className="wob__title">
                <b>
                  Aguardando atuação ·{' '}
                  {awaitingShown.length < awaiting.length
                    ? `${awaitingShown.length} de ${awaiting.length}`
                    : awaitingShown.length}
                </b>
                <span>a OS só sinaliza a necessidade; aberta à mão, ela nunca conta o carro como parado</span>
              </div>
              <button
                type="button"
                className="tp-btn tp-btn--ghost tp-btn--sm wob-await__toggle"
                aria-expanded={awaitingOpen}
                aria-controls={awaitingOpen ? 'wob-await-list' : undefined}
                title={awaitingOpen ? 'Recolher' : 'Expandir'}
                aria-label={`${awaitingOpen ? 'Recolher' : 'Expandir'} as OS aguardando atuação`}
                onClick={() => setAwaitingOpen(!awaitingOpen)}
              >
                <ChevronDown size={16} aria-hidden />
              </button>
            </header>
            {awaitingOpen && (
              <div id="wob-await-list" className="wob-await__grid">
                {awaitingShown.map((r) => (
                  <BoardCard key={r.id} row={r} awaiting />
                ))}
              </div>
            )}
            {awaitingOpen && awaitingTotal > awaiting.length && (
              <p className="tp-note">
                <Info size={14} aria-hidden />
                <span>
                  Mostrando as {awaiting.length} mais antigas de {awaitingTotal}.{' '}
                  <button
                    type="button"
                    className="tp-btn tp-btn--ghost tp-btn--sm"
                    onClick={() => {
                      setStatus(WorkOrderStatus.AWAITING_ENTRY);
                      setView('table');
                    }}
                  >
                    Ver todas na tabela
                  </button>
                </span>
              </p>
            )}
          </section>
        )}

        {isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : view === 'board' ? (
          <div className="wob" data-focus={focus ?? undefined}>
            {COLUMNS.map((col) => {
              const list = board.get(col.key) ?? [];
              const colClock = list.reduce((s, r) => s + r.downtimeMinutes, 0);
              return (
                <section
                  key={col.key}
                  className={`wob__col wob__col--${col.key} wob__col--${col.tone}${focus === col.key ? ' is-focus' : ''}`}
                  aria-label={col.title}
                >
                  <header className="wob__head">
                    <span className={`wob__dot wob__dot--${col.tone}`} aria-hidden />
                    <div className="wob__title">
                      <b>{col.title}</b>
                      <span>{col.hint}</span>
                    </div>
                    <span className="wob__count">{list.length}</span>
                  </header>
                  <span className="wob__clock">
                    <Clock3 size={12} aria-hidden /> {colClock ? formatMinutes(colClock) : '—'}{' '}
                    acumulado
                  </span>
                  <div className="wob__list">
                    {list.length === 0 && (
                      <div className="wob__empty">
                        {hiddenIn(col.key) > 0
                          ? `${hiddenIn(col.key)} OS fora da busca atual`
                          : 'Nenhuma OS aqui.'}
                      </div>
                    )}
                    {list.map((r) => (
                      <BoardCard key={r.id} row={r} />
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        ) : rows.length === 0 ? (
          <div className="tp-table__empty">Nenhuma OS com esses filtros.</div>
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table">
              <thead>
                <tr>
                  <SortTh col="code" sort={sort} onSort={toggleSort}>OS</SortTh>
                  <SortTh col="vehicleCode" sort={sort} onSort={toggleSort}>Carro</SortTh>
                  <th>Motivo</th>
                  <SortTh col="type" sort={sort} onSort={toggleSort}>Tipo</SortTh>
                  <SortTh col="status" sort={sort} onSort={toggleSort}>Estado</SortTh>
                  <SortTh col="openedAt" sort={sort} onSort={toggleSort} className="is-num">Relógio</SortTh>
                  <SortTh col="estimatedCompletionAt" sort={sort} onSort={toggleSort}>Previsão</SortTh>
                  <th>Sub-OS</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const pct = row.taskCount ? Math.round((row.tasksDone / row.taskCount) * 100) : 0;
                                  // Aguardando entrada: sem relógio nem previsão, então a linha nunca aparece como estourada.
                  const awaitingEntry = row.status === WorkOrderStatus.AWAITING_ENTRY;
                  const late = row.isOverdue && !awaitingEntry;
                  // OS aberta à mão não conta o carro como parado: a coluna mostra só a abertura.
                  // A OS ligada não tem relógio: o tempo do carro corre na OS de origem.
                  const noClock = awaitingEntry || row.isManual || Boolean(row.origin);
                  // Sem previsão, a OS nunca deu entrada na garagem: o relógio não chegou a correr.
                  const neverEntered = awaitingEntry || !row.estimatedCompletionAt;
                  const cancelled = row.status === WorkOrderStatus.CANCELLED;
                  if (row.legacy) return <LegacyRow key={row.id} row={row} />;
                  return (
                    <tr key={row.id} className={late ? 'is-pending' : undefined}>
                      <td className="is-strong">
                        <Link to={`/os/${row.id}`} className="tp-ref">{row.code}</Link>
                        {row.origin && (
                          <span className="tp-muted wo-table__sub" title="OS ligada: sai junto com a OS de origem, que segura o carro e corre o relógio">
                            ligada à <span className="tp-ref-sub">{row.origin.code}</span>
                          </span>
                        )}
                      </td>
                      <td>
                        <CarCode code={row.vehicleCode} />
                      </td>
                      <td className="tp-muted" style={{ whiteSpace: 'normal', maxWidth: 260 }}>
                        {shortFailure(row.reason)}
                      </td>
                      <td className="tp-muted">{typeLabel(row)}</td>
                      <td>
                        <span
                          className={`tp-badge tp-badge--status ${workOrderStatusTone(row.status)}`}
                        >
                          {WORK_ORDER_STATUS_LABELS[row.status]}
                        </span>
                        {row.execution === WorkOrderExecution.THIRD_PARTY && (
                          <span
                            className="tp-badge tp-badge--status tp-badge--warning td-badge-below"
                            title={row.supplierName ?? undefined}
                          >
                            terceiro
                          </span>
                        )}
                        {/* O selo diz a situação; embaixo, a etapa e o que falta (a mesma das outras telas). */}
                        {row.status !== WorkOrderStatus.AWAITING_ENTRY && (
                          <span className="wo-table__stage">
                            <StageLine stage={row.stage} />
                          </span>
                        )}
                      </td>
                      <td className={`is-num${late && !row.isManual ? ' tp-pending-text' : ''}`}>
                        <span
                          className="tp-muted"
                          style={{ display: 'block', fontSize: 'var(--tp-text-xs)' }}
                          title={awaitingEntry ? 'Sinalizada nesta data: a oficina ainda não iniciou a atuação' : row.isManual ? 'Início da atuação: OS aberta à mão não conta o carro como parado' : 'Abertura da OS'}
                        >
                          {formatDateTime(row.openedAt)}
                        </span>
                        {noClock || neverEntered ? '—' : formatMinutes(row.downtimeMinutes)}
                      </td>
                      <td className="tp-muted">
                        {row.estimatedCompletionAt ? formatDateTime(row.estimatedCompletionAt) : '—'}
                        {late && (
                          <span className="tp-badge tp-badge--pending td-badge-below">
                            Estourada
                          </span>
                        )}
                      </td>
                      <td>
                        {cancelled ? (
                          <span className="tp-muted">—</span>
                        ) : (
                          <span
                            className="tp-progress"
                            title={`${row.tasksDone} de ${row.taskCount} sub-OS concluída(s)`}
                          >
                            <i className="tp-progress__bar" aria-hidden>
                              <b style={{ width: `${pct}%` }} />
                            </i>
                            <span className="tp-progress__text">
                              {row.tasksDone}/{row.taskCount}
                            </span>
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <Pager pager={pager} label="OS" />
          </div>
        )}
      </section>

      <MaintenanceHistorySection />
      <NewWorkOrderDrawer open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

/**
 * Card da OS no quadro: o carro, o motivo, o relógio e quanto do serviço já andou.
 * Com `awaiting` é o cartão compacto da faixa "Aguardando entrada": o carro segue rodando,
 * então saem o estado, o andamento, o relógio e a previsão, e fica só quando a OS foi sinalizada.
 */
function BoardCard({ row, awaiting = false }: { row: WorkOrderSummary; awaiting?: boolean }) {
  // Sem relógio não há atraso: a OS que aguarda entrada nunca aparece como estourada.
  const late = row.isOverdue && !awaiting;
  const carLabel = useCarLabel();
  return (
    <Link
      to={`/os/${row.id}`}
      className={`wob-card${awaiting ? ' wob-card--await' : ''}${late ? ' is-overdue' : ''}`}
    >
      <header className="wob-card__head">
        <span className="wob-card__code">
          {row.code}
          {row.origin && <small className="wob-card__origin"> · ligada à {row.origin.code}</small>}
        </span>
        {!awaiting && (
          <span className={`tp-badge tp-badge--status ${late ? 'tp-badge--pending' : workOrderStatusTone(row.status)}`}>
            {late ? 'Estourada' : WORK_ORDER_STATUS_LABELS[row.status]}
          </span>
        )}
      </header>
      <div className="wob-card__car">
        <span className="wob-card__render">
          <BusRender
            vehicleClass={row.vehicleClass}
            technology={row.technology}
            code={row.vehicleCode}
            width={96}
            title={`Carro ${carLabel(row.vehicleCode)}`}
          />
        </span>
        <div className="wob-card__vehicle">
          <b><CarCode code={row.vehicleCode} /></b>
          <span className="wob-card__type">
            {typeLabel(row)}
            {row.execution === WorkOrderExecution.THIRD_PARTY ? ' · terceiro' : ''}
          </span>
        </div>
      </div>
      <p className="wob-card__reason">{row.reason ? shortFailure(row.reason) : 'Sem motivo registrado'}</p>
      {/* Em que pé está a OS e o que falta: a mesma etapa da Fila, da TV e da página da OS. */}
      {!awaiting && (
        <div className="wob-card__stage">
          <StageLine stage={row.stage} />
        </div>
      )}
      <footer className="wob-card__foot">
        {awaiting ? (
          <span className="tp-muted">sinalizada {formatDateTime(row.openedAt)}</span>
        ) : (
          <>
            {/* OS aberta à mão não conta o carro como parado: sem minutos de relógio no cartão. */}
            <span className={late && !row.isManual ? 'tp-pending-text' : undefined}>
              <Clock3 size={12} aria-hidden /> {row.isManual ? 'sem relógio' : formatMinutes(row.downtimeMinutes)}
            </span>
            <span className="tp-muted">
              {row.estimatedCompletionAt
                ? `previsão ${formatDateTime(row.estimatedCompletionAt)}`
                : 'sem previsão'}
            </span>
          </>
        )}
      </footer>
    </Link>
  );
}
