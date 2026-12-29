import { useMemo, useRef, useState, type RefObject } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import {
  KIT_STATUS_LABELS,
  SCHEDULE_STATUS_LABELS,
  UserRole,
  VEHICLE_TECHNOLOGY_LABELS,
  scheduleDay,
  scheduleStartTime,
  type KitSeparationRow,
  type KmTimelineRow,
  type PreventiveRange,
  type ScheduleDetail,
  type ScheduleSummary,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatDate, formatNumber, formatScheduleDay } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { usePageHeader } from '@/components/shell/page-header.context';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { CreateScheduleDrawer } from '@/components/scheduling/create-schedule-drawer';
import { CardSummary, CollapsibleCard } from '@/components/ui/collapsible-card';
import { useUiPref, useUiState } from '@/features/auth/use-ui-pref';
import { PreventiveRangeList, rangeNoStop } from '@/components/events/preventive-range';
import { RangeBandBadge } from '@/components/scheduling/range-band-tip';
import { skippedWindowText } from '@/lib/preventive-situation';
import { PageReading } from '@/features/ia/page-reading';
import { PreventiveJoinSection } from '@/components/queue/preventive-join';
import { RecommendedActionsCard } from '@/components/scheduling/recommended-actions';
import { PackageName } from '@/components/scheduling/package-name';
import { ScheduleDrawer } from '@/components/scheduling/schedule-drawer';
import { LevelLabel, PreventiveSummary } from '@/components/scheduling/preventive-summary';
import { PreventiveBurndownCard } from '@/components/scheduling/preventive-burndown-card';
import { STOPS_VIEWS, StopsCard, type StopsView } from '@/components/scheduling/stops-card';
import { useMonthBurndown } from '@/components/scheduling/use-month-burndown';
import {
  MISSED_STOP,
  groupStops,
  missedDay,
  missedStop,
  scheduleBadge,
  stopDay,
  stopStatusLabel,
  stopsText,
  todayInSaoPaulo,
  weekdayDay,
} from '@/components/scheduling/stops';
import '@/components/scheduling/preventive-layout.css';

type TimelineSortKey = 'vehicle' | 'technology' | 'currentKm' | 'projectedKm' | 'window' | 'kmToWindow' | 'windowDate' | 'backlog' | 'schedule';
type StopSortKey = 'vehicle' | 'package' | 'date' | 'kit' | 'team' | 'status';

type Panel =
  | { kind: 'closed' }
  | { kind: 'create'; row?: KmTimelineRow }
  | { kind: 'detail'; id: string; start?: 'reschedule' };

/**
 * E3 — Preventiva por quilometragem projetada (RF-10 a RF-13, RF-25), do geral ao detalhe.
 *
 * Resumo: a saúde das preventivas do mês em quatro indicadores e uma frase com o primeiro passo.
 * Controle: o burndown do mês ao lado das paradas programadas (agenda ou semana), o que o PCM
 * acompanha de perto. Detalhe: os blocos de trabalho, recolhidos, cada um com o resumo de uma linha.
 * O carro só sai da escala com kit e equipe confirmados: as duas travas ficam no detalhe da parada.
 */
export function SchedulingPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { user } = useAuth();
  const carLabel = useCarLabel();
  const [panel, setPanel] = useState<Panel>({ kind: 'closed' });
  const [sort, toggleSort] = useSortState<TimelineSortKey>('preventiva.sort', { key: 'vehicle', dir: 'desc' }, {
    currentKm: 'desc',
    projectedKm: 'desc',
    window: 'desc',
    kmToWindow: 'desc',
    windowDate: 'desc',
    backlog: 'desc',
  });
  // Ordem padrão das paradas: as que não pararam primeiro (da mais antiga para a mais recente), depois as próximas por data.
  const [stopSort, toggleStopSort] = useSortState<StopSortKey>('preventiva.paradas.sort', { key: 'date', dir: 'asc' });
  // Programar e reprogramar: só quem a API deixa (ADMIN e PCM).
  const canPlan = user?.role === UserRole.ADMIN || user?.role === UserRole.PCM;

  usePageHeader({
    eyebrow: 'Operação',
    title: 'Preventiva',
    description: 'Da quilometragem à janela: projeção diária, escopo somando o pacote e as pendências do carro, kit na véspera e equipe reservada.',
    actions: (
      <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={() => setPanel({ kind: 'create' })}>
        <Plus size={14} /> Programar parada
      </button>
    ),
  });

  const today = todayInSaoPaulo();
  const month = today.slice(0, 7);
  const timeline = useQuery({ queryKey: ['scheduling', 'timeline'], queryFn: () => api.get<KmTimelineRow[]>('/scheduling/timeline'), refetchInterval: 60_000 });
  const schedules = useQuery({ queryKey: ['scheduling', 'list'], queryFn: () => api.get<ScheduleSummary[]>('/scheduling?upcoming=true'), refetchInterval: 60_000 });
  const kits = useQuery({ queryKey: ['scheduling', 'kits'], queryFn: () => api.get<KitSeparationRow[]>('/scheduling/kits'), refetchInterval: 60_000 });
  // O burndown do mês corrente (a conta do Dashboard) e a lista das preventivas na tolerância, as mesmas
  // consultas dos blocos que as mostram: o cache é um só.
  const burndown = useMonthBurndown(month);
  const range = useQuery({ queryKey: ['dashboard', 'preventive-range'], queryFn: () => api.get<PreventiveRange>('/dashboard/preventive-range'), refetchInterval: 60_000 });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['scheduling'] });
    void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };

  const rows = timeline.data ?? [];
  const stops = schedules.data ?? [];
  const kitRows = kits.data ?? [];
  const overdue = rows.filter((r) => r.alert === 'overdue').length;
  const dueSoon = rows.filter((r) => r.alert === 'due-soon').length;
  // Kits para hoje ou já atrasados, e deles os atrasados.
  const kitsLate = kitRows.filter((k) => k.isLate || k.isDueToday).length;
  const kitsOverdue = kitRows.filter((k) => k.isLate).length;
  const overdueNoStop = rows.filter((r) => r.alert === 'overdue' && !r.scheduleStatus).length;
  // "Próxima" é a primeira parada de hoje em diante; parada com a data já passada não é próxima.
  const nextStop = stops
    .map((s) => s.plannedDate ?? s.projectedDate)
    .filter((d): d is string => !!d)
    .map(scheduleDay)
    .filter((d) => d >= today)
    .sort()[0];
  // A agenda: o que não parou, hoje, amanhã, os próximos dias.
  const groups = useMemo(() => groupStops(stops, today, kitRows), [stops, today, kitRows]);
  // O dia de cada parada, para a coluna Parada da linha do tempo (a linha traz só o id e o estado).
  const stopById = new Map(stops.map((s) => [s.id, s]));
  // A coluna Parada da linha do tempo diz o mesmo que a lista das paradas: a que não aconteceu aparece como "Não parou".
  const timelineMissed = (r: KmTimelineRow) => {
    const s = r.scheduleId ? stopById.get(r.scheduleId) : undefined;
    return !!s && missedStop(s, today);
  };
  const timelineStopLabel = (r: KmTimelineRow) => (!r.scheduleStatus ? NO_STOP : timelineMissed(r) ? MISSED_STOP : SCHEDULE_STATUS_LABELS[r.scheduleStatus]);
  // "Sem data": vencidas e próximas do limite ainda sem parada (a mesma conta do filtro "Sem parada" das Preventivas na tolerância).
  const noStop = useMemo(() => {
    if (!range.data) return null;
    const list = range.data.items.filter(rangeNoStop);
    const late = list.filter((r) => r.band === 'overdue').length;
    return { total: list.length, overdue: late, limit: list.length - late };
  }, [range.data]);

  // Filtros por coluna, salvos na conta: os números do topo contam a frota inteira, a tabela só o que passa.
  const filters = useTableFilters('preventiva', rows, [
    { key: 'vehicle', kind: 'text', label: 'carro', get: (r) => `${r.vehicleCode} ${carLabel(r.vehicleCode)} ${r.vehiclePlate}`, placeholder: 'Carro' },
    { key: 'technology', kind: 'select', label: 'tecnologia', get: (r) => VEHICLE_TECHNOLOGY_LABELS[r.technology], all: 'Todas' },
    { key: 'currentKm', kind: 'number', label: 'km atual', get: (r) => r.currentKm },
    { key: 'odometer', kind: 'select', label: 'leitura do odômetro', get: (r) => (r.isKmDegraded ? ODOMETER_LATE : ODOMETER_OK), options: [ODOMETER_LATE, ODOMETER_OK] },
    { key: 'window', kind: 'select', label: 'próxima janela', get: (r) => r.nextPackageName, all: 'Todas' },
    { key: 'alert', kind: 'select', label: 'situação da janela', get: (r) => WINDOW_ALERT_LABELS[r.alert], options: Object.values(WINDOW_ALERT_LABELS), all: 'Todas', renamed: { 'Vence em 1.000 km': 'Próximo ao prazo', 'No prazo': 'Dentro do prazo' } },
    { key: 'arrival', kind: 'select', label: 'chegada à janela', get: (r) => arrivalLabel(r), options: ARRIVAL_LABELS, all: 'Todas' },
    { key: 'backlog', kind: 'number', label: 'pendências', get: (r) => r.backlogCount, placeholder: '>0' },
    { key: 'schedule', kind: 'select', label: 'parada', get: (r) => timelineStopLabel(r), all: 'Todas', renamed: STATUS_RENAMED },
  ], { car: (r) => r.vehicleCode });
  const stopFilters = useTableFilters('preventiva.paradas', stops, [
    { key: 'vehicle', kind: 'text', label: 'carro', get: (s) => `${s.vehicleCode} ${carLabel(s.vehicleCode)}`, placeholder: 'Carro' },
    { key: 'package', kind: 'select', label: 'pacote', get: (s) => s.packageName },
    { key: 'date', kind: 'text', label: 'data', get: (s) => formatScheduleDay(s.plannedDate ?? s.projectedDate), placeholder: 'dd/mm' },
    { key: 'kit', kind: 'select', label: 'kit', get: (s) => gateText(s.kitReady), renamed: GATE_RENAMED },
    { key: 'team', kind: 'select', label: 'equipe', get: (s) => gateText(s.teamReserved), renamed: GATE_RENAMED },
    { key: 'status', kind: 'select', label: 'situação', get: (s) => stopStatusLabel(s, today), renamed: STATUS_RENAMED },
  ], { car: (s) => s.vehicleCode });

  const sortedRows = useSortedRows(filters.rows, sort, {
    vehicle: (r) => carLabel(r.vehicleCode),
    technology: (r) => VEHICLE_TECHNOLOGY_LABELS[r.technology],
    currentKm: (r) => r.currentKm,
    projectedKm: (r) => r.projectedKm,
    window: (r) => r.nextWindowKm,
    kmToWindow: (r) => r.kmToWindow,
    // A janela que já chegou vem antes de toda data projetada.
    windowDate: (r) => (arrived(r) ? '0000' : r.projectedWindowDate),
    backlog: (r) => r.backlogCount,
    schedule: (r) => timelineStopLabel(r),
  });
  const sortedSchedules = useSortedRows(stopFilters.rows, stopSort, {
    vehicle: (s) => carLabel(s.vehicleCode),
    package: (s) => s.packageName,
    // Pelo dia de São Paulo e depois pela hora de início: uma parada às 22h fica no seu dia.
    // A que não parou vem antes de todas (o "0" da frente), da mais antiga para a mais recente.
    date: (s) => {
      const v = s.plannedDate ?? s.projectedDate;
      return `${missedStop(s, today) ? 0 : 1} ${scheduleDay(v)} ${scheduleStartTime(v) ?? ''}`;
    },
    kit: (s) => gateText(s.kitReady),
    team: (s) => gateText(s.teamReserved),
    status: (s) => stopStatusLabel(s, today),
  });

  const pager = usePager('preventiva', filters.rows.length, `${filters.resetKey}|${sort.key}:${sort.dir}`);
  const schedulePager = usePager('preventiva-paradas', stopFilters.rows.length, `${stopFilters.resetKey}|${stopSort.key}:${stopSort.dir}`);

  // Os indicadores e os cartões do Controle levam ao bloco deles no Detalhe: abrem o bloco (recolhido por
  // padrão; quem já abriu ou fechou mantém a sua escolha), aplicam o filtro e rolam até ele.
  const agendaRef = useRef<HTMLDivElement>(null);
  const rangeRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const stopsRef = useRef<HTMLDivElement>(null);
  const kitsRef = useRef<HTMLDivElement>(null);
  const [, setAgendaCollapsed] = useUiPref<boolean>('collapsed.preventiva.agenda', false);
  const [, setRangeCollapsed] = useUiPref<boolean>('collapsed.preventiva.faixa', true);
  const [, setTimelineCollapsed] = useUiPref<boolean>('collapsed.preventiva.linha', true);
  const [, setStopsCollapsed] = useUiPref<boolean>('collapsed.preventiva.paradas', true);
  const [, setKitsCollapsed] = useUiPref<boolean>('collapsed.preventiva.kits', true);
  const [, setRangeShow] = useUiState<string>('preventiva.faixa.show', 'week');
  const [savedView, setView] = useUiState<StopsView>('preventiva.paradas.visao', 'agenda');
  const view: StopsView = STOPS_VIEWS.includes(savedView) ? savedView : 'agenda';
  const reveal = (ref: RefObject<HTMLDivElement | null>) =>
    requestAnimationFrame(() =>
      ref.current?.scrollIntoView({
        block: 'start',
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      }),
    );
  const alertFilter = filters.values.alert ?? '';
  const toggleAlert = (alert: KmTimelineRow['alert']) => {
    const label = WINDOW_ALERT_LABELS[alert];
    if (alertFilter === label) {
      filters.set('alert', '');
      return;
    }
    filters.set('alert', label);
    setTimelineCollapsed(false);
    reveal(timelineRef);
  };
  const openStop = (id: string) => setPanel({ kind: 'detail', id });
  const seeAllStops = (filter?: { status?: string; date?: string }) => {
    if (filter?.status) stopFilters.only('status', filter.status);
    else if (filter?.date) stopFilters.only('date', filter.date);
    else stopFilters.clear();
    setStopsCollapsed(false);
    reveal(stopsRef);
  };
  // "Ver a OS": a lista das paradas não traz a OS; o detalhe traz. Sem OS (ou sem resposta), abre o detalhe.
  const openOrder = async (id: string) => {
    try {
      const d = await queryClient.fetchQuery({ queryKey: ['scheduling', 'detail', id], queryFn: () => api.get<ScheduleDetail>(`/scheduling/${id}`), staleTime: 30_000 });
      if (d.workOrderId) navigate(`/os/${d.workOrderId}`);
      else openStop(id);
    } catch {
      openStop(id);
    }
  };

  const monthName = new Date(`${today}T12:00:00Z`).toLocaleDateString('pt-BR', { month: 'long', timeZone: 'UTC' });
  const burndownCard = <PreventiveBurndownCard key="burndown" wide={view === 'week'} />;
  const stopsCard = (
    <div key="stops" ref={agendaRef} className="pv-l2__stops kc-anchor">
      <StopsCard
        query={schedules}
        groups={groups}
        today={today}
        view={view}
        onView={setView}
        actions={{
          canReschedule: canPlan,
          onOpen: openStop,
          onReschedule: (id) => setPanel({ kind: 'detail', id, start: 'reschedule' }),
          onOpenOrder: (id) => void openOrder(id),
          onSeeAll: seeAllStops,
        }}
        noStop={noStop}
        canCreate={canPlan}
        onSeeNoStop={() => {
          setRangeShow('nostop');
          setRangeCollapsed(false);
          reveal(rangeRef);
        }}
        onCreate={() => setPanel({ kind: 'create' })}
      />
    </div>
  );

  return (
    <>
      {/* Nível 1 — Resumo: sempre à vista. */}
      <LevelLabel title="Resumo" hint={`${monthName} de ${today.slice(0, 4)}, até hoje, ${weekdayDay(today)}`} />
      <PreventiveSummary
        burndown={burndown}
        month={month}
        loading={timeline.isPending || schedules.isPending || kits.isPending || burndown.isPending}
        overdue={timeline.isSuccess || timeline.data ? overdue : null}
        overdueNoStop={overdueNoStop}
        overdueSelected={alertFilter === WINDOW_ALERT_LABELS.overdue}
        onSeeOverdue={() => toggleAlert('overdue')}
        stops={schedules.isSuccess || schedules.data ? { total: stops.length, missed: groups.missed.length, today: groups.today.length, tomorrow: groups.tomorrow.length, next: nextStop ?? null } : null}
        onSeeStops={() => {
          setAgendaCollapsed(false);
          reveal(agendaRef);
        }}
        kits={kits.isSuccess || kits.data ? { toSeparate: kitsLate, late: kitsOverdue } : null}
        onSeeKits={() => {
          setKitsCollapsed(false);
          reveal(kitsRef);
        }}
        onRetry={(what) => void (what === 'timeline' ? timeline : what === 'stops' ? schedules : kits).refetch()}
      />

      {/* Nível 2 — Controle: o burndown do mês e as paradas, lado a lado e da mesma altura. Com as paradas
          na visão Semana, elas ocupam a linha inteira e o burndown desce, mais baixo. */}
      <LevelLabel title="Controle" hint="o que o PCM acompanha de perto" />
      <div className={`pv-l2 pv-l2--${view}`}>{view === 'week' ? [stopsCard, burndownCard] : [burndownCard, stopsCard]}</div>

      {/* Nível 3 — Detalhe: cada bloco abre conforme o interesse; recolhido, diz o que tem dentro. */}
      <LevelLabel title="Detalhe" hint="abra o que interessa" />

      {/* O que fazer agora para subir o MKBF e baixar a corretiva: ações da ia.Transppass, com o ganho de cada uma. */}
      <RecommendedActionsCard detail />

      {/* Os carros já na oficina, em que a preventiva pode ser feita junto agora. */}
      <PreventiveJoinSection place="preventiva" detail />

      {/* O que já está na tolerância (ou passou dela): é o que pede ação agora. */}
      <div ref={rangeRef} className="kc-anchor">
        <PreventiveRangeList place="preventiva" detail onOpenStop={openStop} />
      </div>

      <div ref={timelineRef} className="kc-anchor">
      <CollapsibleCard
        id="preventiva.linha"
        className="tp-card"
        headClassName="tp-card__head"
        label="Linha do tempo por km projetado"
        defaultCollapsed
        head={
          <>
            <div>
              <h3>Linha do tempo por km projetado</h3>
              <span className="chart__hint">clique num carro para programar a parada</span>
              {timeline.data && (
                <CardSummary>
                  <b>{formatNumber(rows.length)} {rows.length === 1 ? 'carro' : 'carros'}</b>
                  {overdue > 0 && <> · <em>{formatNumber(overdue)} {overdue === 1 ? 'vencida' : 'vencidas'}</em></>}
                  {dueSoon > 0 && ` · ${formatNumber(dueSoon)} próximo ao prazo`}
                </CardSummary>
              )}
            </div>
            <FilterTools filters={filters} />
          </>
        }
      >
        {timeline.isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : timeline.isError && !timeline.data ? (
          <QueryError message="Não foi possível carregar a linha do tempo." onRetry={() => void timeline.refetch()} busy={timeline.isFetching} />
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters tbl-timeline">
              <thead>
                <tr>
                  <SortTh col="vehicle" sort={sort} onSort={toggleSort}>Carro</SortTh>
                  <SortTh col="technology" sort={sort} onSort={toggleSort}>Tecnologia</SortTh>
                  <SortTh col="currentKm" sort={sort} onSort={toggleSort} className="is-num">Km atual</SortTh>
                  <SortTh col="projectedKm" sort={sort} onSort={toggleSort} className="is-num">Projetado</SortTh>
                  <SortTh col="window" sort={sort} onSort={toggleSort}>Próxima janela</SortTh>
                  <SortTh col="kmToWindow" sort={sort} onSort={toggleSort} className="is-num">Faltam</SortTh>
                  <SortTh col="windowDate" sort={sort} onSort={toggleSort}>Chega em</SortTh>
                  <SortTh col="backlog" sort={sort} onSort={toggleSort} className="is-num">Pendências</SortTh>
                  <SortTh col="schedule" sort={sort} onSort={toggleSort}>Parada</SortTh>
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={9}>Nenhum carro com esses filtros.</FilterEmpty>
                {rows.length === 0 && !filters.active && (
                  <tr>
                    <td colSpan={9}>
                      <EmptyState title="Nenhum carro na linha do tempo" hint="Os carros aparecem aqui quando têm plano preventivo vigente e leitura de km." />
                    </td>
                  </tr>
                )}
                {pager.slice(sortedRows).map((r) => (
                  <tr
                    key={r.vehicleId}
                    className={`is-clickable${r.alert === 'overdue' ? ' is-pending' : r.alert === 'due-soon' ? ' is-warning' : ''}`}
                    onClick={() => (r.scheduleId ? setPanel({ kind: 'detail', id: r.scheduleId }) : setPanel({ kind: 'create', row: r }))}
                    tabIndex={0}
                    onKeyDown={(e) => e.key === 'Enter' && (r.scheduleId ? setPanel({ kind: 'detail', id: r.scheduleId }) : setPanel({ kind: 'create', row: r }))}
                  >
                    <td className="is-strong">
                      <CarCode code={r.vehicleCode} />
                    </td>
                    <td className="tp-muted">{VEHICLE_TECHNOLOGY_LABELS[r.technology]}</td>
                    <td className="is-num">{formatNumber(r.currentKm)}</td>
                    <td className="is-num">
                      {r.projectedKm === null ? '—' : formatNumber(r.projectedKm)}
                      {r.isKmDegraded && <span className="tp-badge tp-badge--pending td-badge-below" title="Sem leitura de odômetro há mais de 2 dias: a projeção está desatualizada">Odômetro atrasado</span>}
                    </td>
                    <td>
                      {r.nextPackageName ? <PackageName name={r.nextPackageName} className="tl-pkg" /> : '—'}
                      {r.nextWindowKm !== null && <span className="wo-table__sub">aos {formatNumber(r.nextWindowKm)} km</span>}
                      {r.preventive?.skipped && <span className="wo-table__sub" title={skippedWindowText(r.preventive) ?? undefined}><span className="tp-pending-text">{skippedWindowText(r.preventive, true)}</span></span>}
                    </td>
                    {/* A situação vem da conta do cartão das preventivas: vencida só depois do limite da tolerância, sem serviço. */}
                    <td className={`is-num tl-gap ${r.alert === 'overdue' ? 'tp-pending-text' : ''}`}>
                      {r.kmToWindow === null
                        ? '—'
                        : r.preventive?.state === 'overdue' && r.preventive.kmToLimit !== null
                          ? `${formatNumber(-r.preventive.kmToLimit)} km além do limite`
                          : r.kmToWindow < 0 && r.preventive?.band && r.preventive.kmToLimit !== null
                            ? `${formatNumber(r.preventive.kmToLimit)} km até o limite`
                            : `${r.kmToWindow < 0 ? '−' : ''}${formatNumber(Math.abs(r.kmToWindow))} km`}
                      {r.preventive?.band && <span className="td-badge-below"><RangeBandBadge band={r.preventive.band} align="end" /></span>}
                    </td>
                    <td className="tp-muted tl-arrive">
                      {/* Com o km no gatilho ou depois dele a janela já chegou: não há data a projetar. */}
                      {arrived(r) ? 'já chegou' : r.projectedWindowDate ? `${formatDate(r.projectedWindowDate)} · ${r.daysToWindow}d` : '—'}
                    </td>
                    <td className="is-num">{r.backlogCount || '—'}</td>
                    {/* A coluna só fala quando há parada: o selo com o dia logo abaixo. Sem parada, o carro vencido
                        ou a vencer ganha o próximo passo (Programar); os outros ficam com o traço. */}
                    <td className="tl-stop-cell">
                      {r.scheduleStatus && timelineMissed(r) ? (
                        <span className="tl-stop">
                          <span className="tp-badge tp-badge--status tp-badge--pending">{MISSED_STOP}</span>
                          <span className="tl-stop__when tp-pending-text">{missedDay(stopById.get(r.scheduleId!)!)}</span>
                        </span>
                      ) : r.scheduleStatus ? (
                        <span className="tl-stop">
                          <span className={`tp-badge tp-badge--status ${scheduleBadge(r.scheduleStatus)}`}>{SCHEDULE_STATUS_LABELS[r.scheduleStatus]}</span>
                          {r.scheduleId && stopDay(stopById.get(r.scheduleId), r.scheduleStatus, today) && (
                            <span className="tl-stop__when">{stopDay(stopById.get(r.scheduleId), r.scheduleStatus, today)}</span>
                          )}
                        </span>
                      ) : r.alert === 'overdue' || r.alert === 'due-soon' ? (
                        <span className="tl-stop">
                          <button
                            type="button"
                            className="tp-btn tp-btn--secondary tp-btn--sm tl-stop__btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              setPanel({ kind: 'create', row: r });
                            }}
                            onKeyDown={(e) => e.stopPropagation()}
                          >
                            Programar
                          </button>
                        </span>
                      ) : (
                        <span className="tl-stop tl-stop--none" aria-label={NO_STOP}>—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={pager} label="carros" />
          </div>
        )}
      </CollapsibleCard>
      </div>

      <div ref={stopsRef} className="kc-anchor">
        <CollapsibleCard
          id="preventiva.paradas"
          className="tp-card"
          headClassName="tp-card__head"
          label="Todas as paradas"
          defaultCollapsed
          head={
            <>
              <div>
                <h3>Todas as paradas</h3>
                <span className="chart__hint">clique numa parada para ver travas e escopo</span>
                {schedules.data && (
                  <CardSummary>
                    {stops.length === 0 ? (
                      'nenhuma parada programada'
                    ) : (
                      <>
                        <b>{stopsText(stops.length)}</b>
                        {groups.missed.length > 0 && <> · <em>{formatNumber(groups.missed.length)} {groups.missed.length === 1 ? 'não parou' : 'não pararam'}</em></>}
                      </>
                    )}
                  </CardSummary>
                )}
              </div>
              <FilterTools filters={stopFilters} />
            </>
          }
        >
          {schedules.isPending ? (
            <BrandLoader size={44} label="Carregando" />
          ) : schedules.isError && !schedules.data ? (
            <QueryError message="Não foi possível carregar as paradas." onRetry={() => void schedules.refetch()} busy={schedules.isFetching} />
          ) : stops.length === 0 ? (
            <EmptyState title="Nenhuma parada programada" hint="Clique num carro da linha do tempo para programar a parada." />
          ) : (
            <div className="tp-table-wrap">
              <table className="tp-table tp-table--filters tbl-stops">
                <thead>
                  <tr>
                    <SortTh col="vehicle" sort={stopSort} onSort={toggleStopSort}>Carro</SortTh>
                    <SortTh col="package" sort={stopSort} onSort={toggleStopSort}>Pacote</SortTh>
                    <SortTh col="date" sort={stopSort} onSort={toggleStopSort}>Data</SortTh>
                    <SortTh col="kit" sort={stopSort} onSort={toggleStopSort}>Kit</SortTh>
                    <SortTh col="team" sort={stopSort} onSort={toggleStopSort}>Equipe</SortTh>
                    <SortTh col="status" sort={stopSort} onSort={toggleStopSort}>Situação</SortTh>
                  </tr>
                  <FilterRow filters={stopFilters} />
                </thead>
                <tbody>
                  <FilterEmpty filters={stopFilters} colSpan={6}>Nenhuma parada com esses filtros.</FilterEmpty>
                  {schedulePager.slice(sortedSchedules).map((s) => (
                    <tr key={s.id} className="is-clickable" onClick={() => openStop(s.id)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && openStop(s.id)}>
                      <td className="is-strong"><CarCode code={s.vehicleCode} /></td>
                      <td className="is-wrap">{s.packageName}</td>
                      {missedStop(s, today) ? (
                        <td className="tp-pending-text">{missedDay(s)}</td>
                      ) : (
                        <td className="tp-muted">{s.plannedDate ? formatScheduleDay(s.plannedDate) : `prevista ${formatScheduleDay(s.projectedDate)}`}</td>
                      )}
                      <td><Gate ok={s.kitReady} /></td>
                      <td><Gate ok={s.teamReserved} /></td>
                      {/* Um selo por situação: a parada que não aconteceu troca o selo do estado, não ganha outro. */}
                      <td>
                        {missedStop(s, today) ? (
                          <span className="tp-badge tp-badge--status tp-badge--pending">{MISSED_STOP}</span>
                        ) : (
                          <span className={`tp-badge tp-badge--status ${scheduleBadge(s.status)}`}>{SCHEDULE_STATUS_LABELS[s.status]}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Pager pager={schedulePager} label="paradas" />
            </div>
          )}
        </CollapsibleCard>
      </div>

      <div ref={kitsRef} className="kc-anchor">
        <CollapsibleCard
          id="preventiva.kits"
          className="tp-card"
          headClassName="tp-card__head"
          label="Kits da véspera"
          defaultCollapsed
          head={
            <div>
              <h3>Kits da véspera</h3>
              <span className="chart__hint">o que o Almoxarifado separa na véspera</span>
              {kits.data && (
                <CardSummary>
                  {kitRows.length === 0 ? (
                    'nenhum kit pendente'
                  ) : kitsLate === 0 ? (
                    <>
                      <b>{formatNumber(kitRows.length)} {kitRows.length === 1 ? 'kit' : 'kits'}</b> · nada a separar hoje
                    </>
                  ) : (
                    <>
                      <b>{formatNumber(kitsLate)} a separar</b>
                      {kitsOverdue > 0 && <> · <em>{formatNumber(kitsOverdue)} {kitsOverdue === 1 ? 'atrasado' : 'atrasados'}</em></>}
                    </>
                  )}
                </CardSummary>
              )}
            </div>
          }
        >
          {kits.isPending ? (
            <BrandLoader size={44} label="Carregando" />
          ) : kits.isError && !kits.data ? (
            <QueryError message="Não foi possível carregar os kits." onRetry={() => void kits.refetch()} busy={kits.isFetching} />
          ) : kitRows.length === 0 ? (
            <EmptyState title="Nenhum kit pendente" hint="O kit entra aqui na véspera da parada programada." />
          ) : (
            <ul className="pvr-kits">
              {kitRows.map((k) => {
                const pending = k.status === 'PENDING';
                return (
                  <li key={k.id} className="pvr-kits__row">
                    <div className="pvr-kits__text">
                      <span className="pvr-kits__name">
                        <CarCode code={k.vehicleCode} /> <span className="tp-muted">· {k.kitName}</span>
                      </span>
                      <span className="pvr-kits__meta">
                        {k.dueDate ? `separar até ${formatScheduleDay(k.dueDate)}` : 'sem data'} · {k.items.length} {k.items.length === 1 ? 'item' : 'itens'}
                      </span>
                    </div>
                    <span className={`tp-badge tp-badge--status ${pending ? (k.isLate ? 'tp-badge--pending' : k.isDueToday ? 'tp-badge--warning' : '') : k.status === 'CANCELLED' ? '' : 'tp-badge--success'}`}>
                      {pending && k.isLate ? 'Kit atrasado' : pending && k.isDueToday ? 'Separar hoje' : KIT_STATUS_LABELS[k.status]}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </CollapsibleCard>
      </div>

      <PageReading page="preventive" subject="a preventiva" />

      <CreateScheduleDrawer
        open={panel.kind === 'create'}
        row={panel.kind === 'create' ? panel.row : undefined}
        onClose={() => setPanel({ kind: 'closed' })}
        onCreated={(id) => {
          invalidate();
          setPanel({ kind: 'detail', id });
        }}
      />
      {panel.kind === 'detail' && (
        <ScheduleDrawer
          key={`${panel.id}:${panel.start ?? 'view'}`}
          today={today}
          id={panel.id}
          start={panel.start}
          onClose={() => setPanel({ kind: 'closed' })}
          onChanged={invalidate}
        />
      )}
    </>
  );
}

const NO_STOP = 'Sem parada';
const ODOMETER_LATE = 'Odômetro atrasado';
const ODOMETER_OK = 'Odômetro em dia';
const WINDOW_ALERT_LABELS: Record<KmTimelineRow['alert'], string> = {
  overdue: 'Vencida',
  'due-soon': 'Próximo ao prazo',
  ok: 'Dentro do prazo',
  unknown: 'Sem janela',
};

/** Faixas do "Chega em": o planejador filtra pelo prazo, não por uma data exata. */
const ARRIVAL_LABELS = ['Já chegou', 'Até 7 dias', '8 a 15 dias', '16 a 30 dias', 'Mais de 30 dias', 'Sem previsão'] as const;
/** O km do carro já está no gatilho da janela ou depois dele (vencida, na tolerância ou parada com o km passado). */
const arrived = (r: KmTimelineRow) => r.kmToWindow !== null && r.kmToWindow < 0;
function arrivalLabel(r: KmTimelineRow): string {
  if (arrived(r)) return ARRIVAL_LABELS[0];
  const days = r.daysToWindow;
  if (days === null) return ARRIVAL_LABELS[5];
  if (days <= 7) return ARRIVAL_LABELS[1];
  if (days <= 15) return ARRIVAL_LABELS[2];
  if (days <= 30) return ARRIVAL_LABELS[3];
  return ARRIVAL_LABELS[4];
}

const gateText = (ok: boolean) => (ok ? 'Pronto' : 'Pendente');
/** Como o kit e a equipe eram escritos antes: o filtro salvo na conta com esse texto segue valendo. */
const GATE_RENAMED = { ok: 'Pronto', pendente: 'Pendente' };
/** A parada "Planejada" passou a se chamar "Programada": o filtro salvo com o nome antigo segue valendo. */
const STATUS_RENAMED = { Planejada: 'Programada' };

function Gate({ ok }: { ok: boolean }) {
  return <span className={`tp-gate${ok ? ' tp-gate--open' : ''}`} style={{ fontSize: 'var(--tp-text-sm)' }}>{gateText(ok)}</span>;
}
