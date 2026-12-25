import { useDeferredValue, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronDown, Clock3, Info, LayoutGrid, List, Plus, Search, X } from 'lucide-react';
import {
  WORK_ORDER_TYPE_LABELS,
  WorkOrderExecution,
  WorkOrderStatus,
  WorkOrderType,
  type Paginated,
  type WorkOrderSummary,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatDateTime, formatMinutes } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { OfficeStatusBadge } from '@/components/garage/office-status';
import { useOfficeStatus, type OfficeStatusOf } from '@/components/garage/use-office-status';
import { useUiState } from '@/features/auth/use-ui-pref';
import { MaintenancePendingCard } from '@/components/work-orders/maintenance-pending';
import { NewWorkOrderDrawer } from '@/components/work-orders/new-work-order-drawer';
import { usePageHeader } from '@/components/shell/page-header.context';
import { BusRender } from '@/components/bus/bus-render';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { FleetGroupFilter } from '@/components/ui/fleet-group-filter';
import { groupQuery, useFleetGroupState, useFleetGroupTest } from '@/lib/fleet-group';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { Pager } from '@/components/ui/pager';
import { pagerOf, usePagerState } from '@/lib/pager';
import { SortTh, useSortState } from '@/components/ui/sort-th';
import type { WidgetPeriod, WidgetPeriodPreset, WorkOrderSort } from '@app/shared';
import { WidgetPeriodPicker, resolveWidgetPeriod } from '@/components/dashboard/widgets';
import { MaintenanceHistorySection } from './work-orders-history';
import { PageReading } from '@/features/ia/page-reading';
import { StageLine } from '@/components/work-orders/stage-line';
import { shortFailure } from '@/components/queue/garage-board';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';

/**
 * Filtro de estado com os nomes da oficina, os mesmos da Garagem (21/12/2026). Os da OS aberta
 * (Pendente, Serviço, liberação, Aguardando, Bacalhau) saem da mesma conta da Garagem e filtram as
 * OS abertas agora; Operação, Encerrada e Cancelada são uma situação da OS e a API filtra.
 */
const STATE_FILTERS = [
  { key: 'PENDENTE', label: 'Pendente' },
  { key: 'SERVICO', label: 'Serviço (todas as etapas)' },
  { key: 'LIBERACAO', label: 'Serviço · liberação (encerrar, inspeção, limpeza, liberar)' },
  { key: 'AGUARDANDO', label: 'Aguardando (peça solicitada)' },
  { key: 'BACALHAU', label: 'Bacalhau (parado por peça)' },
  { key: 'OPERACAO', label: 'Operação (aguarda atuação)' },
  { key: 'ENCERRADA', label: 'Encerrada' },
  { key: 'CANCELADA', label: 'Cancelada' },
] as const;
type StateFilter = (typeof STATE_FILTERS)[number]['key'];
/** Os estados que só a OS aberta tem: a tabela filtra as OS abertas agora, com a conta da Garagem. */
const OPEN_FILTERS: readonly string[] = ['PENDENTE', 'SERVICO', 'LIBERACAO', 'AGUARDANDO', 'BACALHAU'];
/** Os estados que a API filtra pela situação da OS. */
const API_STATUS: Partial<Record<StateFilter, WorkOrderStatus>> = {
  OPERACAO: WorkOrderStatus.AWAITING_ENTRY,
  ENCERRADA: WorkOrderStatus.RELEASED,
  CANCELADA: WorkOrderStatus.CANCELLED,
};
/** Filtro salvo na conta (ou link antigo do Dashboard) com a situação da OS: vira o nome da oficina. */
const LEGACY_FILTER: Record<string, StateFilter> = {
  OPEN: 'PENDENTE',
  IN_PROGRESS: 'SERVICO',
  WAITING_PART: 'BACALHAU',
  TECH_CLOSED: 'LIBERACAO',
  IN_INSPECTION: 'LIBERACAO',
  IN_CLEANING: 'LIBERACAO',
  RELEASING: 'LIBERACAO',
  AWAITING_ENTRY: 'OPERACAO',
  RELEASED: 'ENCERRADA',
  CANCELLED: 'CANCELADA',
};
const normalizeFilter = (value: string): StateFilter | '' => {
  if (STATE_FILTERS.some((f) => f.key === value)) return value as StateFilter;
  return LEGACY_FILTER[value] ?? '';
};

/** Etapas do Serviço que já são o caminho da liberação (depois do serviço do mecânico). */
const RELEASE_STEPS = ['Serv. encerrar', 'Serv. inspeção', 'Serv. avaria', 'Serv. limpeza', 'Serv. liberar'];
const isReleaseStep = (o: OfficeStatusOf) => o.status === 'SERVICO' && RELEASE_STEPS.includes(o.label);

/** O estado da oficina cabe no filtro escolhido? */
function officeMatches(o: OfficeStatusOf, filter: StateFilter | ''): boolean {
  if (!filter) return true;
  if (filter === 'LIBERACAO') return isReleaseStep(o);
  return o.status === filter;
}

type View = 'board' | 'table';
type ColumnKey = 'pendente' | 'servico' | 'peca' | 'liberacao';

/**
 * As quatro colunas do quadro, com os nomes da Garagem: o caminho da OS da abertura à liberação.
 * Cada cartão traz o selo exato da Garagem ("Serviço", "Serv. inspeção", "Bacalhau").
 */
const COLUMNS: {
  key: ColumnKey;
  title: string;
  hint: string;
  tone: 'waiting' | 'working' | 'stopped' | 'running';
}[] = [
  { key: 'pendente', title: 'Pendente', hint: 'ninguém começou o serviço', tone: 'waiting' },
  { key: 'servico', title: 'Serviço', hint: 'mecânico trabalhando no carro', tone: 'working' },
  { key: 'peca', title: 'Aguardando · Bacalhau', hint: 'peça solicitada ou carro parado por peça', tone: 'stopped' },
  // Encerrar, inspeção, limpeza e liberar: ainda é Serviço na Garagem, então azul (10/12/2026).
  { key: 'liberacao', title: 'Serviço · liberação', hint: 'encerrar, inspeção, limpeza e liberar', tone: 'working' },
];

/** Operação (o carro segue rodando) e OS fechada não estão em coluna nenhuma: devolve null. */
function columnOf(o: OfficeStatusOf): ColumnKey | null {
  switch (o.status) {
    case 'PENDENTE':
      return 'pendente';
    case 'SERVICO':
      return isReleaseStep(o) ? 'liberacao' : 'servico';
    case 'AGUARDANDO':
    case 'BACALHAU':
      return 'peca';
    default:
      return null;
  }
}

function filterToColumn(filter: StateFilter | ''): ColumnKey | null {
  if (filter === 'PENDENTE') return 'pendente';
  if (filter === 'SERVICO') return 'servico';
  if (filter === 'LIBERACAO') return 'liberacao';
  if (filter === 'AGUARDANDO' || filter === 'BACALHAU') return 'peca';
  return null;
}

/** Ordem do estado na tabela filtrada no navegador (a mesma dos contadores da Garagem). */
const OFFICE_ORDER = ['PENDENTE', 'SERVICO', 'OPERACAO', 'AGUARDANDO', 'BACALHAU', 'ENCERRADA', 'CANCELADA'];

/** Tipo da OS na lista: a corretiva que recebeu uma preventiva diz as duas (os itens dela são sub-OS). */
const typeLabel = (row: WorkOrderSummary) => (row.withPreventive ? 'Corretiva + preventiva' : WORK_ORDER_TYPE_LABELS[row.type]);

/**
 * Próximo passo da OS na tabela, numa linha embaixo do selo: quem age e o quê ("Mecânico: concluir o
 * serviço"; no Bacalhau, "Almoxarifado: entregar a peça"). O selo já diz a etapa, então a linha não a
 * repete (R15, 24/12/2026). A lista não traz o nome da peça: a ficha da OS mostra qual é.
 */
function NextStep({ stage }: { stage: WorkOrderSummary['stage'] }) {
  if (!stage) return null;
  const [who, what] = stage.owner && stage.action ? [stage.owner, stage.action] : [null, stage.detail ?? stage.label];
  return (
    <span className="wo-table__next">
      {who && <b>{who}:</b>} {what}
    </span>
  );
}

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
        <span className="wo-table__car"><CarCode code={row.vehicleCode} /></span>
        <span className="wo-table__type">{WORK_ORDER_TYPE_LABELS[row.type]}</span>
      </td>
      <td className="tp-muted wo-table__reason" title={done || undefined}>
        {row.reason ?? '—'}
        {l.found && <span className="wo-table__sub">Constatado: {l.found}</span>}
      </td>
      <td>
        <span className="tp-badge tp-badge--status tp-badge--legacy" title="Esta OS veio do histórico e não pode ser alterada aqui.">
          Sistema anterior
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
  // O dashboard chega aqui com ?status=SERVICO (Oficina) ou ?status=LIBERACAO (Liberação); link antigo
  // com a situação da OS (?status=IN_PROGRESS) vira o nome da oficina.
  // Na URL o parâmetro vence e fica salvo na conta; sem ele, vale o que a pessoa escolheu da última vez.
  const [params, setParams] = useSearchParams();
  const [savedStatus, setSavedStatus] = useUiState<string>('os.status', '');
  const status = normalizeFilter(params.has('status') ? (params.get('status') ?? '') : savedStatus);
  // Os estados da OS aberta saem da conta da Garagem: a tabela filtra as OS abertas agora, no navegador.
  const openFilter = OPEN_FILTERS.includes(status);
  const apiStatus = status ? API_STATUS[status] : undefined;
  const office = useOfficeStatus();
  const officeOf = (r: WorkOrderSummary) => office(r.id, r.status, r.stage?.key);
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
  // O servidor entende o prefixo do CCO digitado ("81759" é só o 759 do lote E8): a busca vai como foi escrita.
  const term = typed;
  // Ordenação pelo cabeçalho da tabela, salva na conta; o servidor ordena antes de paginar.
  const [savedSort, toggleSort] = useSortState<WorkOrderSort>('os.sort', { key: 'openedAt', dir: 'desc' }, { openedAt: 'desc', estimatedCompletionAt: 'asc' });
  // A coluna Tipo saiu da tabela (R15): a ordem por tipo salva na conta volta à padrão, que o cabeçalho mostra.
  const sort: typeof savedSort = savedSort.key === 'type' ? { key: 'openedAt', dir: 'desc' } : savedSort;
  const paging = usePagerState('work-orders', `${range.from}|${range.to}|${status}|${type}|${term}|${onlyOverdue}|${groupQs}|${sort.key}:${sort.dir}`);
  const listQuery = useQuery({
    queryKey: ['work-orders', 'list', paging.page, paging.pageSize, range.from, range.to, status, type, term, onlyOverdue, groupQs, sort.key, sort.dir],
    queryFn: () =>
      api.get<Paginated<WorkOrderSummary>>(
        `/work-orders?page=${paging.page}&perPage=${paging.pageSize}&sort=${sort.key}&dir=${sort.dir}&from=${range.from}&to=${range.to}&legacy=true${apiStatus ? `&status=${apiStatus}` : ''}${type ? `&type=${type}` : ''}${term ? `&search=${encodeURIComponent(term)}` : ''}${onlyOverdue ? '&onlyOverdue=true' : ''}${groupQs}`,
      ),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
    enabled: view === 'table' && !openFilter,
  });
  const isPending = view === 'board' || openFilter ? openQuery.isPending : listQuery.isPending;

  const open = openQuery.data?.data ?? [];
  // Os cartões contam os carros presos: a OS ligada (limpeza do encerramento, preventiva encaixada)
  // é do mesmo carro da OS de origem e fica fora, como quando era parte dela.
  const holding = open.filter((r) => !r.origin);
  const openTotal = (openQuery.data?.meta.total ?? open.length) - (open.length - holding.length);
  // Os contadores com os nomes e a conta da Garagem: o mesmo número que a planilha mostra.
  const holdingOffice = holding.map(officeOf);
  const countOf = (s: string) => holdingOffice.filter((o) => o.status === s).length;
  const pending = countOf('PENDENTE');
  const inService = countOf('SERVICO');
  const awaitingPart = countOf('AGUARDANDO');
  const bacalhau = countOf('BACALHAU');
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

  // Estado da OS aberta: as OS abertas agora com aquele estado da Garagem, ordenadas e paginadas aqui.
  const openRows = openFilter
    ? open
        .filter((r) => matches(r) && officeMatches(officeOf(r), status))
        .sort((a, b) => {
          const sign = sort.dir === 'asc' ? 1 : -1;
          const cmp = (x: string | number, y: string | number) => (x < y ? -1 : x > y ? 1 : 0);
          switch (sort.key) {
            case 'code':
              return sign * cmp(a.code, b.code);
            case 'vehicleCode':
              return sign * cmp(carLabel(a.vehicleCode), carLabel(b.vehicleCode));
            case 'status':
              return sign * (cmp(OFFICE_ORDER.indexOf(officeOf(a).status ?? ''), OFFICE_ORDER.indexOf(officeOf(b).status ?? '')) || cmp(officeOf(a).label, officeOf(b).label));
            case 'estimatedCompletionAt':
              return sign * cmp(a.estimatedCompletionAt ?? '9999', b.estimatedCompletionAt ?? '9999');
            default:
              return sign * cmp(a.openedAt, b.openedAt);
          }
        })
    : [];
  const pager = pagerOf(paging, openFilter ? openRows.length : (listQuery.data?.meta.total ?? 0));
  const rows = openFilter ? pager.slice(openRows) : (listQuery.data?.data ?? []);

  const board = useMemo(() => {
    const byColumn = new Map<ColumnKey, WorkOrderSummary[]>(COLUMNS.map((c) => [c.key, []]));
    for (const r of open.filter(matches)) {
      const col = columnOf(office(r.id, r.status, r.stage?.key));
      if (col) byColumn.get(col)!.push(r);
    }
    for (const list of byColumn.values())
      list.sort(
        (a, b) =>
          Number(b.isOverdue) - Number(a.isOverdue) || b.downtimeMinutes - a.downtimeMinutes,
      );
    return byColumn;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, q, onlyOverdue, inGroup, type, carLabel, office]);
  const focus = filterToColumn(status);
  // Busca e filtros ficam salvos na conta: com eles ligados, o quadro diz o que escondeu, para não
  // parecer que os cartões de cima (que contam todas as OS abertas) estão errados.
  const shown = [...board.values()].reduce((s, l) => s + l.length, 0);
  const filtersOn = Boolean(q) || onlyOverdue || Boolean(status) || Boolean(group) || Boolean(type);
  const hiddenIn = (col: ColumnKey) => open.filter((r) => columnOf(officeOf(r)) === col && !matches(r)).length;
  const clearFilters = () => {
    setSearch('');
    setGroup(null);
    setType('');
    setOnlyOverdue(false);
    setStatus('');
  };
  // O cartão "Prazo vencido" conta todas as OS abertas; com "só atrasadas" e outro filtro ligado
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
  // A faixa das que aguardam entrada segue a busca, mas não o "só atrasadas": sem relógio, nenhuma atrasa.
  const awaiting = awaitingQuery.data?.data ?? [];
  const awaitingShown = awaiting.filter(matchesSearch);
  // A faixa traz as 100 mais antigas; o resto fica a um clique, na tabela filtrada (nenhuma lista esconde itens).
  const awaitingTotal = awaitingQuery.data?.meta.total ?? awaiting.length;

  return (
    <>
      {/* Serviço, Bacalhau e Prazo vencido ligam o filtro que a barra do quadro já tem (estado e "só atrasadas"),
          salvo na conta; clicar de novo limpa. OS abertas e o relógio não têm lista própria: só informam. */}
      <KpiRow label="Indicadores das ordens de serviço" loading={openQuery.isPending}>
        {/* Quatro indicadores, no mesmo arranjo de Eventos e Plantão: o relógio acumulado das OS abertas
            vai na frase de OS abertas (R18, 24/12/2026). */}
        <Kpi
          name="OS abertas"
          value={openTotal}
          reading={clock ? `${formatMinutes(clock)} de relógio acumulado` : 'sem relógio acumulado'}
        />
        <Kpi
          name="Serviço"
          value={inService}
          tone="info"
          reading={pending ? `${pending} pendente${pending === 1 ? '' : 's'}` : 'nenhuma pendente'}
          readingExtra={pending ? ', sem serviço iniciado' : undefined}
          action={inService > 0 || status === 'SERVICO' ? { label: 'Ver', short: 'Ver', onClick: () => setStatus(status === 'SERVICO' ? '' : 'SERVICO') } : undefined}
          selected={inService > 0 || status === 'SERVICO' ? status === 'SERVICO' : undefined}
        />
        <Kpi
          name="Bacalhau"
          value={bacalhau}
          tone="warn"
          reading="parado por peça"
          readingExtra={awaitingPart ? ` · ${awaitingPart} aguardando` : undefined}
          action={bacalhau > 0 || status === 'BACALHAU' ? { label: 'Ver', short: 'Ver', onClick: () => setStatus(status === 'BACALHAU' ? '' : 'BACALHAU') } : undefined}
          selected={bacalhau > 0 || status === 'BACALHAU' ? status === 'BACALHAU' : undefined}
        />
        <Kpi
          name="Prazo vencido"
          value={overdue}
          tone="pending"
          reading="previsão de conclusão vencida"
          action={overdue > 0 || onlyOverdue ? { label: overdue === 1 ? 'Ver a OS' : `Ver as ${overdue.toLocaleString('pt-BR')} OS`, short: 'Ver', onClick: () => setOnlyOverdue(!onlyOverdue) } : undefined}
          selected={overdue > 0 || onlyOverdue ? onlyOverdue : undefined}
          status={overdue === 0 && !onlyOverdue ? { label: 'Nenhuma vencida', good: true } : undefined}
        />
      </KpiRow>

      <MaintenancePendingCard />

      <PageReading page="work-orders" subject="as ordens de serviço" />

      <CollapsibleCard
        id="os.lista"
        className="tp-card wo-ccard"
        label={view === 'board' ? 'Quadro da garagem' : 'Ordens de serviço'}
        head={
          <div>
            <h3>{view === 'board' ? 'Quadro da garagem' : 'Ordens de serviço'}</h3>
            <span className="chart__hint">
              {view === 'board'
                ? 'cada OS anda da esquerda para a direita; as mais antigas e as atrasadas ficam no topo'
                : 'as OS deste sistema e as do sistema anterior no período; clique na OS deste sistema para abrir os serviços, as etapas e o relógio'}
            </span>
          </div>
        }
      >
        <div className="tp-toolbar wo-toolbar">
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
          {/* Estado de OS aberta lista as abertas agora: o período não se aplica e sai da barra. */}
          {view === 'table' && !openFilter && (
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
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            aria-label="Estado"
          >
            <option value="">Todos os estados</option>
            {STATE_FILTERS.map((f) => (
              <option key={f.key} value={f.key}>
                {f.label}
              </option>
            ))}
          </select>
          <label className="tp-check tp-check--inline">
            <input
              type="checkbox"
              checked={onlyOverdue}
              onChange={(e) => setOnlyOverdue(e.target.checked)}
            />{' '}
            só atrasadas
          </label>
          <span className="tp-muted tp-toolbar__count">
            {view === 'board'
              ? shown < open.length
                ? <><b className="wob__filtered">{shown} de {open.length}</b> OS no quadro</>
                : `${shown} OS no quadro`
              : openFilter
                ? `${pager.total.toLocaleString('pt-BR')} OS abertas agora`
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
              {overdue === 1 ? 'Há 1 OS' : `Há ${overdue} OS`} com prazo vencido, mas os filtros desta lista
              escondem {overdueHidden === 1 ? '1' : overdueHidden}.{' '}
              <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={showAllOverdue}>
                Mostrar todas as atrasadas
              </button>
            </span>
          </p>
        )}

        {/* Com outro estado escolhido no filtro, a faixa da Operação sai: a lista mostra só aquele estado. */}
        {awaitingShown.length > 0 && (!status || status === 'OPERACAO') && (
          <section className="wob-await" aria-label="Operação · aguarda atuação">
            <header className="wob__head">
              <div className="wob__title">
                <b>
                  Operação · aguarda atuação ·{' '}
                  {awaitingShown.length < awaiting.length
                    ? `${awaitingShown.length} de ${awaiting.length}`
                    : awaitingShown.length}
                </b>
                <span>a OS avulsa só sinaliza a necessidade e nunca conta o carro como parado</span>
              </div>
              <button
                type="button"
                className="tp-btn tp-btn--ghost tp-btn--sm wob-await__toggle"
                aria-expanded={awaitingOpen}
                aria-controls={awaitingOpen ? 'wob-await-list' : undefined}
                title={awaitingOpen ? 'Recolher' : 'Expandir'}
                aria-label={`${awaitingOpen ? 'Recolher' : 'Expandir'} as OS que aguardam atuação`}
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
                      setStatus('OPERACAO');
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
        ) : (view === 'board' || openFilter ? openQuery.isError && !openQuery.data : listQuery.isError && !listQuery.data) ? (
          <QueryError
            onRetry={() => void (view === 'board' || openFilter ? openQuery : listQuery).refetch()}
            busy={(view === 'board' || openFilter ? openQuery : listQuery).isFetching}
          />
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
                      <BoardCard key={r.id} row={r} office={officeOf(r)} column={col.title} />
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        ) : rows.length === 0 ? (
          filtersOn ? (
            // O botão de limpar já está na linha da contagem, logo acima: aqui vai só o texto, para não repetir a ação.
            <EmptyState title="Nenhuma OS com esses filtros" hint="Use Limpar filtros, acima da tabela, para ver todas as OS." />
          ) : (
            <EmptyState title="Nenhuma OS no período" hint="Escolha outro período no botão de datas, acima da tabela." />
          )
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table wo-table">
              <thead>
                <tr>
                  <SortTh col="code" sort={sort} onSort={toggleSort}>OS</SortTh>
                  <SortTh col="vehicleCode" sort={sort} onSort={toggleSort}>Carro</SortTh>
                  <th>Motivo</th>
                  <SortTh col="status" sort={sort} onSort={toggleSort}>Estado</SortTh>
                  <SortTh col="openedAt" sort={sort} onSort={toggleSort} className="is-num">Relógio</SortTh>
                  <SortTh col="estimatedCompletionAt" sort={sort} onSort={toggleSort}>Previsão</SortTh>
                  <th>Serviços</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const pct = row.taskCount ? Math.round((row.tasksDone / row.taskCount) * 100) : 0;
                                  // Aguardando entrada: sem relógio nem previsão, então a linha nunca aparece como atrasada.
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
                      {/* O tipo vai embaixo do prefixo do carro e o motivo cabe numa linha (R15, 24/12/2026). */}
                      <td>
                        <span className="wo-table__car"><CarCode code={row.vehicleCode} /></span>
                        <span className="wo-table__type">
                          {row.withPreventive ? (
                            <>
                              Corretiva <span className="wo-table__plus">+ preventiva</span>
                            </>
                          ) : (
                            typeLabel(row)
                          )}
                        </span>
                      </td>
                      <td className="tp-muted wo-table__reason">
                        {shortFailure(row.reason)}
                      </td>
                      <td className="wo-table__state">
                        <OfficeStatusBadge of={officeOf(row)} />
                        {row.execution === WorkOrderExecution.THIRD_PARTY && (
                          <span
                            className="tp-badge tp-badge--status tp-badge--warning td-badge-below"
                            title={row.supplierName ?? undefined}
                          >
                            Terceiro
                          </span>
                        )}
                        {/* O selo diz a situação; embaixo, numa linha só, quem age e o quê. */}
                        {row.status !== WorkOrderStatus.AWAITING_ENTRY && <NextStep stage={row.stage} />}
                      </td>
                      <td className={`is-num${late && !row.isManual ? ' tp-pending-text' : ''}`}>
                        <span
                          className="tp-muted"
                          style={{ display: 'block', fontSize: 'var(--tp-text-xs)' }}
                          title={awaitingEntry ? 'Sinalizada nesta data: a oficina ainda não iniciou a atuação' : row.isManual ? 'Início da atuação: OS avulsa não conta o carro como parado' : 'Abertura da OS'}
                        >
                          {formatDateTime(row.openedAt)}
                        </span>
                        {noClock || neverEntered ? '—' : formatMinutes(row.downtimeMinutes)}
                      </td>
                      <td className="tp-muted">
                        {row.estimatedCompletionAt ? formatDateTime(row.estimatedCompletionAt) : '—'}
                        {late && (
                          <span className="tp-badge tp-badge--pending td-badge-below">
                            Atrasada
                          </span>
                        )}
                      </td>
                      <td>
                        {cancelled ? (
                          <span className="tp-muted">—</span>
                        ) : (
                          <span
                            className="tp-progress"
                            title={`${row.tasksDone} de ${row.taskCount} ${row.taskCount === 1 ? 'serviço concluído' : 'serviços concluídos'}`}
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
      </CollapsibleCard>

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
function BoardCard({
  row,
  office,
  column,
  awaiting = false,
}: {
  row: WorkOrderSummary;
  office?: OfficeStatusOf;
  /** Título da coluna: o selo que só repete o nome dela ("Pendente", "Bacalhau") sai do cartão. */
  column?: string;
  awaiting?: boolean;
}) {
  // Sem relógio não há atraso: a OS que aguarda entrada nunca aparece como atrasada.
  const late = row.isOverdue && !awaiting;
  const carLabel = useCarLabel();
  // O selo só entra quando diz algo além da coluna: "Serv. retrabalho", "Serv. liberar" (R16, 24/12/2026).
  const sameAsColumn = Boolean(office && column?.split(/\s*·\s*/).some((part) => part.trim() === office.label));
  const badge = !awaiting && office && !sameAsColumn ? office : null;
  return (
    <Link
      to={`/os/${row.id}`}
      className={`wob-card${awaiting ? ' wob-card--await' : ''}${late ? ' is-overdue' : ''}`}
    >
      {/* O prefixo do carro é o título do cartão: é o que a oficina procura. O desenho fica no canto. */}
      <header className="wob-card__head">
        <div className="wob-card__id">
          <b className="wob-card__prefix"><CarCode code={row.vehicleCode} /></b>
          <span className="wob-card__meta wob-card__os">{row.code}</span>
          {row.origin && <span className="wob-card__meta wob-card__origin">ligada à {row.origin.code}</span>}
          <span className="wob-card__meta">
            {typeLabel(row)}
            {row.execution === WorkOrderExecution.THIRD_PARTY && <span className="wob-card__third"> · terceiro</span>}
          </span>
        </div>
        <span className="wob-card__render">
          <BusRender
            vehicleClass={row.vehicleClass}
            technology={row.technology}
            code={row.vehicleCode}
            width={60}
            title={`Carro ${carLabel(row.vehicleCode)}`}
          />
        </span>
      </header>
      {badge && (
        <div className="wob-card__badge">
          <OfficeStatusBadge of={badge} />
        </div>
      )}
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
            {/* O selo diz o estado da Garagem; o prazo vencido (roxo) vai no lugar da previsão. */}
            {late ? (
              <span
                className="tp-badge tp-badge--pending wob-card__late"
                title={row.estimatedCompletionAt ? `Previsão ${formatDateTime(row.estimatedCompletionAt)}` : undefined}
              >
                Atrasada
              </span>
            ) : (
              <span className="tp-muted">
                {row.estimatedCompletionAt
                  ? `previsão ${formatDateTime(row.estimatedCompletionAt)}`
                  : 'sem previsão'}
              </span>
            )}
          </>
        )}
      </footer>
    </Link>
  );
}
