import { useMemo, useState } from 'react';
import { CalendarClock } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  EVENT_STATUS_LABELS,
  PREVENTIVE_RANGE_BANDS,
  PREVENTIVE_RANGE_BAND_LABELS,
  SCHEDULE_STATUS_LABELS,
  ScheduleStatus,
  UserRole,
  VEHICLE_STATUS_HINTS,
  VEHICLE_STATUS_LABELS,
  WORK_ORDER_TYPE_LABELS,
  type PreventiveRange,
  type PreventiveRangeBand,
  type PreventiveRangeItem,
  type ScheduleSummary,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { gapText } from '@/lib/preventive-range';
import { useTableFilters } from '@/lib/table-filters';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { usePager } from '@/lib/pager';
import { describeFilters, type ReportSpec, type ReportTone } from '@/lib/report/report';
import { useAuth } from '@/features/auth/use-auth';
import { OfficeStatusBadge } from '@/components/garage/office-status';
import { useOfficeStatus, useVehicleOfficeStatus } from '@/components/garage/use-office-status';
import { useUiState } from '@/features/auth/use-ui-pref';
import { navItemsFor } from '@/components/shell/nav';
import { familyOf } from '@/components/fleet/fleet-legend.utils';
import { BrandLoader } from '@/components/brand/brand-loader';
import { ExportButtons } from '@/components/ui/export-buttons';
import { Pager } from '@/components/ui/pager';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow } from '@/components/ui/table-filters';
import { ActiveFilters } from '@/components/ui/active-filters';
import { FleetGroupFilter } from '@/components/ui/fleet-group-filter';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { CardSummary, CollapsibleCard } from '@/components/ui/collapsible-card';
import { JoinPreventiveButton, mostUrgentJoin, useJoinPreventive } from '@/components/scheduling/join-preventive';
import { StepsTip } from '@/components/scheduling/steps-tip';
import { RangeBandBadge } from '@/components/scheduling/range-band-tip';
import { CreateScheduleDrawer } from '@/components/scheduling/create-schedule-drawer';
import { PackageName } from '@/components/scheduling/package-name';
import { dayMonth as stopDayMonth, missedStop, stopDayOf, stopTimeOf, todayInSaoPaulo } from '@/components/scheduling/stops';
import './preventive-range.css';

type RangeSort = 'car' | 'package' | 'band' | 'km' | 'gap' | 'state';
type Show = 'all' | 'seize' | 'week' | 'nostop';
/** Onde a lista aparece: em Eventos, para o CCO; na Preventiva, para quem programa a parada. */
type Place = 'eventos' | 'preventiva';

const NONE: PreventiveRangeItem[] = [];
const REPORT_TONE: Record<PreventiveRangeBand, ReportTone> = { opportunity: 'neutral', due: 'neutral', limit: 'warning', overdue: 'pending' };
const TITLE = 'Preventivas na tolerância';
const STOPPED = 'Carro parado';
const STOPPED_HINT = 'Na tolerância e já parado, ou com OS ou evento aberto, sem preventiva em andamento';

const dayMonth = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

/** Domingo da semana do dia (semana de segunda a domingo), em AAAA-MM-DD. */
function weekEnd(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + ((7 - d.getUTCDay()) % 7));
  return d.toISOString().slice(0, 10);
}

/** "Esta semana": as vencidas e as próximas do limite cuja tolerância acaba até domingo (sem leitura recente, não dá para tirar da conta). */
const inWeek = (r: PreventiveRangeItem, end: string) => r.band === 'overdue' || (r.band === 'limit' && (r.limitDay === null || r.limitDay <= end));

const limitText = (r: PreventiveRangeItem) =>
  `limite ${formatNumber(r.upperKm)} km${r.limitDay ? ` · por volta de ${dayMonth(r.limitDay)}` : ''}`;

/** O carro agora: na oficina, o nome que a Garagem dá ("Serviço", "Bacalhau"); fora dela, o estado do carro. */
type VehicleOffice = ReturnType<typeof useVehicleOfficeStatus>;
const stateText = (r: PreventiveRangeItem, office: VehicleOffice) => office(r.vehicleId, r.vehicleStatus)?.label ?? (r.vehicleStatus ? VEHICLE_STATUS_LABELS[r.vehicleStatus] : null);
/** "Sem parada": vencida ou próxima do limite e ainda sem parada programada (a linha "Sem data" da visão Semana). */
export const rangeNoStop = (r: PreventiveRangeItem) => (r.band === 'overdue' || r.band === 'limit') && !r.schedule;

/** A parada do carro como a lista das paradas a conhece (dia, hora, kit, equipe); a linha traz só o id e o estado. */
type StopOf = (r: PreventiveRangeItem) => ScheduleSummary | undefined;
interface StopLines {
  /** "Parada em 31/12 às 08:00" ou "Não parou em 26/12". */
  first: string;
  /** A primeira linha em trechos que não se partem: em coluna estreita a quebra cai no separador. */
  parts: string[];
  /** O estado da parada e o que falta: "Programada · sem kit". */
  second: string;
  tone: 'late' | 'run' | null;
}
/** As duas linhas da parada em aberto do carro; sem a lista das paradas (Eventos), só o estado dela. */
function stopLines(r: PreventiveRangeItem, stopOf: StopOf, today: string): StopLines | null {
  if (!r.schedule) return null;
  const s = stopOf(r);
  const state = SCHEDULE_STATUS_LABELS[r.schedule.status];
  const line = (parts: string[], second: string, tone: StopLines['tone']): StopLines => ({ first: parts.join(' '), parts, second, tone });
  if (!s) return line(['Parada preventiva'], state, r.schedule.status === ScheduleStatus.IN_EXECUTION ? 'run' : null);
  const day = stopDayMonth(stopDayOf(s));
  if (missedStop(s, today)) return line(['Não parou', `em ${day}`], 'reprograme ou inicie a parada', 'late');
  const time = stopTimeOf(s);
  const first = s.plannedDate ? [`Parada em ${day}`, ...(time ? [`às ${time}`] : [])] : ['Parada prevista', `para ${day}`];
  if (s.status === ScheduleStatus.IN_EXECUTION) return line(first, state, 'run');
  const missing = s.kitReady && s.teamReserved ? 'kit e equipe prontos' : !s.kitReady && !s.teamReserved ? 'sem kit e sem equipe' : !s.kitReady ? 'sem kit' : 'sem equipe';
  return line(first, `${state} · ${missing}`, null);
}
const stopText = (r: PreventiveRangeItem, stopOf: StopOf, today: string) => {
  const l = stopLines(r, stopOf, today);
  return l ? `${l.first} · ${l.second}` : null;
};
/** O estado da OS com os nomes da Garagem ("Serviço", "Bacalhau"), o mesmo de toda tela. */
type OfficeLabel = (r: PreventiveRangeItem) => string;
const orderText = (r: PreventiveRangeItem, state: OfficeLabel) =>
  r.workOrder ? `${r.workOrder.code} · ${WORK_ORDER_TYPE_LABELS[r.workOrder.type]} · ${state(r)}` : null;
/** O evento em manutenção de um carro na oficina diz o status da Garagem, não "Em manutenção". */
const eventState = (r: PreventiveRangeItem, office: VehicleOffice) =>
  r.event ? ((r.event.status === 'IN_MAINTENANCE' ? office(r.vehicleId, r.vehicleStatus)?.label : null) ?? EVENT_STATUS_LABELS[r.event.status]) : null;
const eventText = (r: PreventiveRangeItem, office: VehicleOffice) => (r.event ? `${r.event.code} · ${eventState(r, office)}` : null);
const openText = (r: PreventiveRangeItem, state: OfficeLabel, office: VehicleOffice, stopOf: StopOf, today: string) => [orderText(r, state), eventText(r, office), stopText(r, stopOf, today)].filter(Boolean).join(' / ');

/**
 * Preventivas na tolerância: quem já entrou na tolerância do plano (a de baixo
 * até o limite) e quem passou dele. A conta vem pronta da API, pela tolerância
 * cadastrada em cada pacote; aqui a lista mostra o que está aberto para o carro
 * e põe primeiro quem já está parado ou com OS/evento aberto. Em Eventos, para
 * o CCO, é só leitura. Na Preventiva, ADMIN e PCM agem na linha: "Encaixar preventiva"
 * leva a preventiva para a OS que já segura o carro; "Programar" abre a parada
 * já preenchida.
 */
export function PreventiveRangeList({
  onViewEvent,
  place = 'eventos',
  detail = false,
  onOpenStop,
}: {
  onViewEvent?: (id: string) => void;
  place?: Place;
  /** Bloco de detalhe da tela Preventiva: começa recolhido e mostra o resumo de uma linha no cabeçalho. */
  detail?: boolean;
  /** Abre o detalhe da parada do carro (o painel da lista de paradas); sem ele, a parada é só leitura. */
  onOpenStop?: (scheduleId: string) => void;
}) {
  const { user } = useAuth();
  const carLabel = useCarLabel();
  const office = useOfficeStatus();
  const officeLabel: OfficeLabel = (r) => (r.workOrder ? office(r.workOrder.id, r.workOrder.status).label : '');
  const vehicleOffice = useVehicleOfficeStatus();
  const stateOf = (r: PreventiveRangeItem) => stateText(r, vehicleOffice);
  const canOpenOrders = navItemsFor(user?.role).some((i) => i.to === '/os');
  // Encaixar preventiva e programar: só na Preventiva, e só quem a API deixa programar parada (POST /scheduling).
  const canAct = place === 'preventiva' && (user?.role === UserRole.ADMIN || user?.role === UserRole.PCM);
  const qc = useQueryClient();
  const { ask, modal } = useJoinPreventive();
  const [scheduling, setScheduling] = useState<PreventiveRangeItem | null>(null);
  const ui = `${place}.faixa`;
  const [show, setShow] = useUiState<Show>(`${ui}.show`, place === 'preventiva' ? 'week' : 'all');
  const [sort, toggleSort] = useSortState<RangeSort>(`${ui}.sort`, { key: 'band', dir: 'asc' }, { km: 'desc' });

  const query = useQuery({
    queryKey: ['dashboard', 'preventive-range'],
    queryFn: () => api.get<PreventiveRange>('/dashboard/preventive-range'),
    refetchInterval: 60_000,
  });
  const data = query.data;
  const items = data?.items ?? NONE;
  // A parada de cada carro, da lista das paradas (a mesma consulta da tela Preventiva, dividida no cache).
  const stops = useQuery({ queryKey: ['scheduling', 'list'], queryFn: () => api.get<ScheduleSummary[]>('/scheduling?upcoming=true'), refetchInterval: 60_000, enabled: place === 'preventiva' });
  const stopById = useMemo(() => new Map((stops.data ?? []).map((s) => [s.id, s])), [stops.data]);
  const stopOf: StopOf = (r) => (r.schedule ? stopById.get(r.schedule.id) : undefined);
  const today = todayInSaoPaulo();
  // A ordem da API é a de prioridade: os carros parados primeiro, depois quem está mais perto (ou além) do limite.
  const priority = useMemo(() => new Map(items.map((r, i) => [r.vehicleId, i])), [items]);
  const end = data ? weekEnd(data.asOf) : '';
  const viewRows = useMemo(
    () => (show === 'seize' ? items.filter((r) => r.seize) : show === 'week' ? items.filter((r) => inWeek(r, end)) : show === 'nostop' ? items.filter(rangeNoStop) : items),
    [items, show, end],
  );
  const seizeOption = { key: 'seize' as const, label: STOPPED, title: STOPPED_HINT };
  const allOption = { key: 'all' as const, label: 'Todas' };
  const shows: { key: Show; label: string; title?: string }[] =
    place === 'preventiva'
      ? [{ key: 'week', label: 'Esta semana', title: 'Vencidas e próximas do limite com a tolerância acabando até domingo' }, seizeOption, { key: 'nostop', label: 'Sem parada', title: 'Vencidas e próximas do limite ainda sem parada programada' }, allOption]
      : [allOption, seizeOption];

  const carText = (r: PreventiveRangeItem) => r.ccoPrefix ?? carLabel(r.vehicleCode);
  const filters = useTableFilters(
    ui,
    viewRows,
    [
      { key: 'car', kind: 'text', label: 'carro', get: (r) => `${r.vehicleCode} ${carText(r)}`, placeholder: 'Carro' },
      { key: 'package', kind: 'select', label: 'preventiva', get: (r) => r.packageName, all: 'Todas' },
      { key: 'band', kind: 'select', label: 'situação', get: (r) => PREVENTIVE_RANGE_BAND_LABELS[r.band], options: PREVENTIVE_RANGE_BANDS.map((k) => PREVENTIVE_RANGE_BAND_LABELS[k]), all: 'Todas' },
      { key: 'km', kind: 'number', label: 'km atual', get: (r) => r.kmNow, placeholder: '>100000' },
      { key: 'gap', kind: 'number', label: 'km até a preventiva', get: (r) => r.kmToTrigger, placeholder: '<500' },
      { key: 'state', kind: 'select', label: 'carro agora', get: stateOf, all: 'Todos' },
      { key: 'open', kind: 'text', label: 'em aberto', get: (r) => openText(r, officeLabel, vehicleOffice, stopOf, today), placeholder: 'OS ou evento' },
      ...(canAct ? [{ key: 'action', kind: 'none' as const }] : []),
    ],
    { car: (r) => r.vehicleCode },
  );
  const sorted = useSortedRows(filters.rows, sort, {
    car: carText,
    package: (r) => r.packageName,
    band: (r) => priority.get(r.vehicleId),
    km: (r) => r.kmNow,
    gap: (r) => r.kmToTrigger,
    state: stateOf,
  });
  const pager = usePager(ui, filters.rows.length, `${filters.resetKey}|${show}|${sort.key}:${sort.dir}`);

  const counts = data?.counts;
  const stale = counts?.stale ?? 0;

  // O relatório leva a lista inteira como está na tela: filtros e ordem, sem cortar pela página.
  const report = (): ReportSpec => ({
    section: 'Operação',
    title: TITLE,
    description: 'Carros que já entraram na tolerância da preventiva por km, e o que está aberto para cada um.',
    author: user?.name,
    scope: [...(show === 'seize' ? ['só os carros parados'] : show === 'week' ? [`vencidas e próximas do limite até ${dayMonth(end)}`] : show === 'nostop' ? ['vencidas e próximas do limite sem parada programada'] : []), ...(filters.fleet?.label ? [`frota: ${filters.fleet.label}`] : []), ...describeFilters(filters)],
    kpis: [
      { label: STOPPED, value: formatNumber(counts?.seize ?? 0), note: 'na tolerância e já parados ou com OS/evento aberto' },
      { label: 'Próximo ao prazo', value: formatNumber(counts?.opportunity ?? 0), note: 'entraram na tolerância, antes do km da preventiva' },
      { label: 'Dentro do prazo e próximo do limite', value: formatNumber((counts?.due ?? 0) + (counts?.limit ?? 0)), note: `${formatNumber(counts?.due ?? 0)} dentro do prazo · ${formatNumber(counts?.limit ?? 0)} próximo do limite` },
      { label: 'Vencidas', value: formatNumber(counts?.overdue ?? 0), note: 'passaram do limite da tolerância' },
    ],
    tableTitle: 'Carros',
    columns: [
      { key: 'car', label: 'Carro', kind: 'strong', weight: 0.7, xlsxWidth: 10 },
      { key: 'package', label: 'Preventiva', weight: 1.5, xlsxWidth: 26 },
      { key: 'trigger', label: 'Km da preventiva', align: 'right', weight: 0.9, xlsxWidth: 16 },
      { key: 'band', label: 'Situação', kind: 'badge', weight: 1, xlsxWidth: 14 },
      { key: 'seize', label: STOPPED, weight: 1, xlsxWidth: 14 },
      { key: 'km', label: 'Km atual', align: 'right', weight: 0.9, xlsxWidth: 12 },
      { key: 'gap', label: 'Falta / passou', weight: 1.7, xlsxWidth: 24 },
      { key: 'state', label: 'Carro agora', weight: 1.1, xlsxWidth: 18 },
      { key: 'open', label: 'Em aberto', kind: 'muted', weight: 1.9, xlsxWidth: 52 },
    ],
    rows: sorted.map((r) => ({
      car: carText(r),
      package: r.packageName,
      trigger: r.triggerKm,
      band: { text: PREVENTIVE_RANGE_BAND_LABELS[r.band], tone: REPORT_TONE[r.band] },
      seize: r.seize ? 'Sim' : '',
      km: r.kmNow,
      gap: gapText(r),
      state: stateOf(r),
      open: openText(r, officeLabel, vehicleOffice, stopOf, today),
    })),
    unit: ['carro', 'carros'],
    fileName: 'preventivas-na-tolerancia',
  });

  // O que a linha oferece a quem decide a parada: juntar à OS em atuação ou programar.
  const urgentId = mostUrgentJoin(sorted);
  const action = (r: PreventiveRangeItem) => {
    if (r.schedule?.status === ScheduleStatus.IN_EXECUTION) return null;
    if (r.seizeInto) {
      return (
        <JoinPreventiveButton r={r} urgent={r.vehicleId === urgentId} onClick={() => ask(r)} />
      );
    }
    // A parada já programada aparece em "Em aberto"; o carro não aceita outra.
    if (r.schedule) return null;
    return (
      <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" title="Programar a parada preventiva deste carro" onClick={() => setScheduling(r)}>
        Programar
      </button>
    );
  };
  const refresh = () => {
    for (const key of [['dashboard'], ['scheduling'], ['fleet-panel']]) void qc.invalidateQueries({ queryKey: key });
  };
  const columns = canAct ? 8 : 7;

  const head = (
    <>
      <div>
        <h3>{TITLE}</h3>
        <span className="chart__hint">
          pela tolerância de cada plano; os carros parados vêm primeiro
        </span>
        {detail && counts && (
          <CardSummary>
            <b>{formatNumber(counts.total)} {counts.total === 1 ? 'carro' : 'carros'}</b>
            {counts.overdue > 0 && <> · <em>{formatNumber(counts.overdue)} {counts.overdue === 1 ? 'vencida' : 'vencidas'}</em></>}
            {counts.limit > 0 && ` · ${formatNumber(counts.limit)} próximo do limite`}
          </CardSummary>
        )}
      </div>
      {/* A contagem e o "Limpar filtros" ficam na faixa acima da tabela: o cabeçalho não muda de altura quando um filtro liga. */}
      {filters.fleet && (
        <span className="tp-filter-tools">
          <FleetGroupFilter value={filters.fleet.group} onChange={filters.fleet.set} />
        </span>
      )}
      <span className="tp-segmented pvr__show" role="radiogroup" aria-label="Carros da lista">
        {shows.map((o) => (
          <button
            key={o.key}
            type="button"
            role="radio"
            aria-checked={show === o.key}
            className={`tp-segmented__item${show === o.key ? ' is-active' : ''}`}
            title={o.title}
            onClick={() => setShow(o.key)}
          >
            {o.label}
          </button>
        ))}
      </span>
      <ExportButtons build={report} disabled={query.isPending || sorted.length === 0} />
    </>
  );

  const body = (
    <>
    {query.isPending ? (
      <BrandLoader size={44} label="Carregando" />
    ) : query.isError && !data ? (
      <QueryError message="Não foi possível carregar a lista." onRetry={() => void query.refetch()} busy={query.isFetching} />
    ) : (
      <>
      <ActiveFilters on={filters.active} shown={filters.rows.length} total={viewRows.length} unit={(filters.active ? viewRows.length : filters.rows.length) === 1 ? 'carro' : 'carros'} onClear={filters.clear} className="pvr__count" />
      <div className="tp-table-wrap">
        <table className="tp-table tp-table--filters pvr__table">
          <thead>
            <tr>
              <SortTh col="car" sort={sort} onSort={toggleSort}>Carro</SortTh>
              <SortTh col="package" sort={sort} onSort={toggleSort}>Preventiva</SortTh>
              <SortTh col="band" sort={sort} onSort={toggleSort}>Situação</SortTh>
              <SortTh col="km" sort={sort} onSort={toggleSort} className="is-num">Km atual</SortTh>
              <SortTh col="gap" sort={sort} onSort={toggleSort}>Falta / passou</SortTh>
              <SortTh col="state" sort={sort} onSort={toggleSort}>Carro agora</SortTh>
              <th>Em aberto</th>
              {canAct && <th className="is-action" aria-label="Ações" />}
            </tr>
            <FilterRow filters={filters} />
          </thead>
          <tbody>
            <FilterEmpty filters={filters} colSpan={columns}>Nenhum carro com esses filtros.</FilterEmpty>
            {pager.slice(sorted).map((r) => (
              <tr key={r.vehicleId} className={r.seize ? 'pvr__row--seize' : undefined}>
                <td className="is-strong">
                  <Link to={`/frota/${r.vehicleId}`} className="dtc__car">
                    <b><CarCode code={r.vehicleCode} prefix={r.ccoPrefix} /></b>
                  </Link>
                </td>
                <td>
                  <PackageName name={r.packageName} className="pvr__pkg" />
                  <span className="pvr__sub">
                    aos {formatNumber(r.triggerKm)} km · <StepsTip packageId={r.packageId} scheduleId={r.schedule?.id} tasks={r.scope.tasks} minutes={r.scope.minutes} />
                  </span>
                </td>
                <td>
                  <span className="pvr__band">
                    <RangeBandBadge band={r.band} />
                  </span>
                </td>
                <td className="is-num">
                  {formatNumber(r.kmNow)}
                  {r.kmStale && (
                    <span className="pvr__sub" title="Sem leitura de km nos últimos 7 dias: vale o último km lido, sem estimar">
                      lido em {dayMonth(r.kmDay)}
                    </span>
                  )}
                </td>
                <td title={`Faixa da preventiva: de ${formatNumber(r.lowerKm)} a ${formatNumber(r.upperKm)} km`}>
                  <span className={r.band === 'overdue' ? 'pvr__gap is-over' : 'pvr__gap'}>{gapText(r)}</span>
                  <span className="pvr__sub">{limitText(r)}</span>
                </td>
                <td>
                  {vehicleOffice(r.vehicleId, r.vehicleStatus) ? (
                    <OfficeStatusBadge of={vehicleOffice(r.vehicleId, r.vehicleStatus)!} title={vehicleOffice(r.vehicleId, r.vehicleStatus)!.workOrderCode} />
                  ) : r.vehicleStatus ? (
                    <span className={`tp-state tp-state--${familyOf(r.vehicleStatus)}`} title={VEHICLE_STATUS_HINTS[r.vehicleStatus]}>
                      {VEHICLE_STATUS_LABELS[r.vehicleStatus]}
                    </span>
                  ) : (
                    <span className="tp-muted">—</span>
                  )}
                </td>
                <td>
                  {r.workOrder && (
                    <span className="pvr__open">
                      {canOpenOrders ? <Link to={`/os/${r.workOrder.id}`} className="tp-ref">{r.workOrder.code}</Link> : <span className="tp-ref">{r.workOrder.code}</span>}
                      <span className="pvr__sub">
                        {WORK_ORDER_TYPE_LABELS[r.workOrder.type]} · {office(r.workOrder.id, r.workOrder.status).label}
                      </span>
                    </span>
                  )}
                  {r.event && (
                    <span className="pvr__open">
                      {onViewEvent ? (
                        <button type="button" className="ev-codelink tp-ref" title="Ver evento" onClick={() => onViewEvent(r.event!.id)}>
                          {r.event.code}
                        </button>
                      ) : (
                        <span className="tp-ref">{r.event.code}</span>
                      )}
                      <span className="pvr__sub">{eventState(r, vehicleOffice)}</span>
                    </span>
                  )}
                  {r.schedule && (
                    <StopCell lines={stopLines(r, stopOf, today)!} onOpen={onOpenStop ? () => onOpenStop(r.schedule!.id) : undefined} />
                  )}
                  {!r.workOrder && !r.event && !r.schedule && <span className="tp-muted">—</span>}
                </td>
                {canAct && <td className="is-action">{action(r)}</td>}
              </tr>
            ))}
            {viewRows.length === 0 && !filters.active && (
              <tr>
                <td colSpan={columns}>
                  <EmptyState
                    title={
                      show === 'seize'
                        ? 'Nenhum carro na tolerância está parado agora'
                        : show === 'week'
                          ? `Nenhuma preventiva vencida ou próxima do limite até domingo, ${dayMonth(end)}`
                          : 'Nenhum carro na tolerância da preventiva'
                    }
                    hint={show === 'all' ? undefined : items.length > 0 ? 'Veja em Todas os outros carros na tolerância.' : undefined}
                  />
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <Pager pager={pager} label="carros" />
        {stale > 0 && (
          <p className="pvr__note">
            {formatNumber(stale)} {stale === 1 ? 'carro está' : 'carros estão'} sem leitura de km nos últimos 7 dias: para {stale === 1 ? 'ele' : 'eles'} vale o último km lido, sem estimar.
          </p>
        )}
      </div>
      </>
    )}
    </>
  );

  // Os números do topo levam à lista: "Carro parado" liga a opção de mesmo nome; as situações ligam o
  // filtro da coluna Situação, com a lista em "Todas" para a contagem bater. Clicar de novo limpa.
  const bandFilter = filters.values.band ?? '';
  const byBand = (band: PreventiveRangeBand, n: number) => {
    const on = bandFilter === PREVENTIVE_RANGE_BAND_LABELS[band];
    if (n === 0 && !on) return {};
    return {
      action: {
        label: n === 1 ? 'Ver o carro' : `Ver os ${formatNumber(n)} carros`,
        short: 'Ver',
        onClick: () => {
          if (on) {
            filters.set('band', '');
            return;
          }
          filters.only('band', PREVENTIVE_RANGE_BAND_LABELS[band]);
          setShow('all');
        },
      },
      selected: on,
    };
  };
  const seizeN = counts?.seize ?? 0;
  const seizeOn = show === 'seize';
  // "Carro parado" e as situações não somam: ligar um desliga o outro, e a lista bate com o número da peça.
  const toggleSeize = () => {
    if (seizeOn) {
      setShow('all');
      return;
    }
    filters.clear();
    setShow('seize');
  };

  return (
    <>
      {place === 'eventos' && (
        <KpiRow label="Indicadores das preventivas na tolerância" loading={query.isPending}>
          <Kpi
            name={STOPPED}
            value={seizeN}
            tone="warn"
            reading="já parados"
            readingExtra=" ou com OS/evento aberto"
            action={seizeN > 0 || seizeOn ? { label: seizeN === 1 ? 'Ver o carro' : `Ver os ${formatNumber(seizeN)} carros`, short: 'Ver', onClick: toggleSeize } : undefined}
            selected={seizeN > 0 || seizeOn ? seizeOn : undefined}
          />
          <Kpi name="Próximo ao prazo" value={counts?.opportunity ?? 0} reading="antes do km da preventiva" readingExtra=", já na tolerância" {...byBand('opportunity', counts?.opportunity ?? 0)} />
          <Kpi
            name="Prazo e limite"
            value={(counts?.due ?? 0) + (counts?.limit ?? 0)}
            tone={counts && counts.limit > 0 ? 'warn' : 'neutral'}
            reading={`${formatNumber(counts?.limit ?? 0)} próximo do limite`}
            readingExtra={` · ${formatNumber(counts?.due ?? 0)} dentro do prazo`}
          />
          <Kpi
            name="Vencidas"
            value={counts?.overdue ?? 0}
            tone="pending"
            reading="passaram do limite" readingExtra=" da tolerância"
            status={(counts?.overdue ?? 0) === 0 && bandFilter !== PREVENTIVE_RANGE_BAND_LABELS.overdue ? { label: 'Nenhuma vencida', good: true } : undefined}
            {...byBand('overdue', counts?.overdue ?? 0)}
          />
        </KpiRow>
      )}

      {place === 'preventiva' ? (
        // Na Preventiva a lista divide a tela com a linha do tempo: recolhe pelo canto, com o estado salvo na conta.
        <CollapsibleCard id="preventiva.faixa" className="tp-card" headClassName="tp-card__head" label={TITLE} head={head} defaultCollapsed={detail}>
          {body}
        </CollapsibleCard>
      ) : (
        <section className="tp-card">
          <div className="tp-card__head">{head}</div>
          {body}
        </section>
      )}

      {modal}

      {scheduling && (
        <CreateScheduleDrawer
          open
          seed={{ vehicleId: scheduling.vehicleId, packageId: scheduling.packageId, targetKm: scheduling.triggerKm }}
          onClose={() => setScheduling(null)}
          onCreated={() => {
            refresh();
            setScheduling(null);
          }}
        />
      )}
    </>
  );
}

/**
 * A parada em aberto do carro, na coluna "Em aberto": duas linhas com o ícone de parada, sem selo (a
 * linha já tem o da Situação). Com `onOpen`, é um botão que abre o detalhe da parada.
 */
function StopCell({ lines, onOpen }: { lines: StopLines; onOpen?: () => void }) {
  const body = (
    <>
      <CalendarClock size={16} aria-hidden />
      <span className="pvr-stopcell__text">
        <b>
          {/* Trechos que não se partem e se leem inteiros juntos ou em duas linhas ("Parada em 29/12" / "às 13:30"), sem separador solto no fim da linha. */}
          {lines.parts.map((part, i) => (
            <span key={i}>{part}</span>
          ))}
        </b>
        <small>
          {lines.second.split(' · ').map((part, i, all) => (
            <span key={i}>{i < all.length - 1 ? `${part} · ` : part}</span>
          ))}
        </small>
      </span>
    </>
  );
  const cls = `pvr__open pvr-stopcell${lines.tone ? ` is-${lines.tone}` : ''}`;
  return onOpen ? (
    <button type="button" className={cls} onClick={onOpen} title="Abrir o detalhe da parada">
      {body}
    </button>
  ) : (
    <span className={cls} title="O carro já tem parada preventiva em aberto">
      {body}
    </span>
  );
}
