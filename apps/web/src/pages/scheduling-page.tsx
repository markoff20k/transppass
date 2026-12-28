import { useRef, useState, type RefObject } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import {
  KIT_STATUS_LABELS,
  KitSeparationStatus,
  ReasonCodeList,
  SCHEDULE_STATUS_LABELS,
  SCHEDULE_TZ,
  ScheduleStatus,
  VEHICLE_TECHNOLOGY_LABELS,
  scheduleDay,
  scheduleStartInstant,
  scheduleStartTime,
  type KitSeparationRow,
  type KmTimelineRow,
  type ReasonCode,
  type ScheduleDetail,
  type ScheduleSummary,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDate, formatDateTime, formatNumber, formatScheduleDay } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { MissingHint } from '@/components/ui/missing-hint';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { useRequired } from '@/lib/required';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { CreateScheduleDrawer } from '@/components/scheduling/create-schedule-drawer';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { InfoTip } from '@/components/ui/info-tip';
import { useUiPref } from '@/features/auth/use-ui-pref';
import { PreventiveRangeList } from '@/components/events/preventive-range';
import { RangeBandBadge } from '@/components/scheduling/range-band-tip';
import { skippedWindowText } from '@/lib/preventive-situation';
import { PageReading } from '@/features/ia/page-reading';
import { PreventiveJoinSection } from '@/components/queue/preventive-join';
import { RecommendedActionsCard } from '@/components/scheduling/recommended-actions';
import { PackageName } from '@/components/scheduling/package-name';

type TimelineSortKey = 'vehicle' | 'technology' | 'currentKm' | 'projectedKm' | 'window' | 'kmToWindow' | 'windowDate' | 'backlog' | 'schedule';
type StopSortKey = 'vehicle' | 'package' | 'date' | 'kit' | 'team' | 'status';

type Panel =
  | { kind: 'closed' }
  | { kind: 'create'; row?: KmTimelineRow }
  | { kind: 'detail'; id: string };

/**
 * E3 — Preventiva por quilometragem projetada (RF-10 a RF-13, RF-25).
 *
 * A linha do tempo mostra cada carro em relação à próxima janela do plano;
 * clicar abre a parada (escopo = pacote + backlog). O carro só sai da escala
 * com kit e equipe confirmados — as duas travas ficam visíveis no painel.
 */
export function SchedulingPage() {
  const queryClient = useQueryClient();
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

  const timeline = useQuery({ queryKey: ['scheduling', 'timeline'], queryFn: () => api.get<KmTimelineRow[]>('/scheduling/timeline'), refetchInterval: 60_000 });
  const schedules = useQuery({ queryKey: ['scheduling', 'list'], queryFn: () => api.get<ScheduleSummary[]>('/scheduling?upcoming=true'), refetchInterval: 60_000 });
  const kits = useQuery({ queryKey: ['scheduling', 'kits'], queryFn: () => api.get<KitSeparationRow[]>('/scheduling/kits'), refetchInterval: 60_000 });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['scheduling'] });
    void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };

  const rows = timeline.data ?? [];
  const overdue = rows.filter((r) => r.alert === 'overdue').length;
  const dueSoon = rows.filter((r) => r.alert === 'due-soon').length;
  const scheduled = (schedules.data ?? []).length;
  const kitsLate = (kits.data ?? []).filter((k) => k.isLate || k.isDueToday).length;
  const kitsOverdue = (kits.data ?? []).filter((k) => k.isLate).length;
  // A leitura de cada indicador sai do que a tela já carregou: quantos ainda sem parada, a próxima parada, kits pendentes.
  const overdueNoStop = rows.filter((r) => r.alert === 'overdue' && !r.scheduleStatus).length;
  const dueSoonNoStop = rows.filter((r) => r.alert === 'due-soon' && !r.scheduleStatus).length;
  const onTime = rows.filter((r) => r.alert === 'ok').length;
  const noWindow = rows.filter((r) => r.alert === 'unknown').length;
  // Carro que deixou uma janela sem serviço e já entrou na faixa da seguinte: a linha diz "pulou a janela".
  const skippedWindow = rows.filter((r) => r.preventive?.skipped).length;
  // "Próxima" é a primeira parada de hoje em diante; parada com a data já passada não é próxima.
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: SCHEDULE_TZ });
  // O dia de cada parada no calendário de São Paulo (AAAA-MM-DD), comparável com `today`.
  const nextStop = (schedules.data ?? [])
    .map((s) => s.plannedDate ?? s.projectedDate)
    .filter((d): d is string => !!d)
    .map(scheduleDay)
    .filter((d) => d >= today)
    .sort()[0];
  const stopsNoKit = (schedules.data ?? []).filter((s) => !s.kitReady).length;
  // Parada com data que passou sem o carro entrar: segue em aberto e pede reprogramar ou iniciar.
  const stopsMissed = (schedules.data ?? []).filter((s) => missedStop(s, today)).length;
  // O dia de cada parada, para a coluna Parada da linha do tempo (a linha traz só o id e o estado).
  const stopById = new Map((schedules.data ?? []).map((s) => [s.id, s]));
  // A coluna Parada da linha do tempo diz o mesmo que a lista das paradas: a que não aconteceu aparece como "Não parou".
  const timelineMissed = (r: KmTimelineRow) => {
    const s = r.scheduleId ? stopById.get(r.scheduleId) : undefined;
    return !!s && missedStop(s, today);
  };
  const timelineStopLabel = (r: KmTimelineRow) => (!r.scheduleStatus ? NO_STOP : timelineMissed(r) ? MISSED_STOP : SCHEDULE_STATUS_LABELS[r.scheduleStatus]);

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
    { key: 'schedule', kind: 'select', label: 'parada', get: (r) => timelineStopLabel(r), all: 'Todas' },
  ], { car: (r) => r.vehicleCode });
  const stopFilters = useTableFilters('preventiva.paradas', schedules.data ?? [], [
    { key: 'vehicle', kind: 'text', label: 'carro', get: (s) => `${s.vehicleCode} ${carLabel(s.vehicleCode)}`, placeholder: 'Carro' },
    { key: 'package', kind: 'select', label: 'pacote', get: (s) => s.packageName },
    { key: 'date', kind: 'text', label: 'data', get: (s) => formatScheduleDay(s.plannedDate ?? s.projectedDate), placeholder: 'dd/mm' },
    { key: 'kit', kind: 'select', label: 'kit', get: (s) => gateText(s.kitReady), renamed: GATE_RENAMED },
    { key: 'team', kind: 'select', label: 'equipe', get: (s) => gateText(s.teamReserved), renamed: GATE_RENAMED },
    { key: 'status', kind: 'select', label: 'estado', get: (s) => stopStatusLabel(s, today) },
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

  // Os indicadores do topo levam à lista deles: a peça filtra a linha do tempo pela situação da janela
  // (o mesmo filtro da coluna, salvo na conta; clicar de novo limpa) ou abre o cartão das paradas e dos kits.
  const timelineRef = useRef<HTMLDivElement>(null);
  const stopsRef = useRef<HTMLDivElement>(null);
  const [, setTimelineCollapsed] = useUiPref<boolean>('collapsed.preventiva.linha', false);
  const [, setStopsCollapsed] = useUiPref<boolean>('collapsed.preventiva.paradas', false);
  const [, setKitsCollapsed] = useUiPref<boolean>('collapsed.preventiva.kits', false);
  const reveal = (ref: RefObject<HTMLDivElement | null>, pick: (el: HTMLElement) => Element | null = (el) => el) =>
    requestAnimationFrame(() =>
      (ref.current && pick(ref.current))?.scrollIntoView({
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
  const cars = (n: number) => (n === 1 ? 'o carro' : `os ${n.toLocaleString('pt-BR')} carros`);
  return (
    <>
      <KpiRow label="Indicadores da preventiva" loading={timeline.isPending || schedules.isPending || kits.isPending}>
        <Kpi
          name="Janelas vencidas"
          value={overdue}
          tone="pending"
          reading="passaram do limite da tolerância"
          readingExtra={[overdue > 0 ? ` · ${overdueNoStop} sem parada` : '', skippedWindow > 0 ? ` · ${skippedWindow} ${skippedWindow === 1 ? 'pulou' : 'pularam'} uma janela` : ''].join('') || undefined}
          action={overdue > 0 ? { label: `Ver ${cars(overdue)}`, short: 'Ver', onClick: () => toggleAlert('overdue') } : undefined}
          selected={overdue > 0 ? alertFilter === WINDOW_ALERT_LABELS.overdue : undefined}
          status={overdue === 0 ? { label: 'Nenhuma vencida', good: true } : undefined}
          distribution={[
            { tone: 'pending', value: overdue, label: 'vencidas' },
            { tone: 'warn', value: dueSoon, label: 'próximo ao prazo' },
            { tone: 'good', value: onTime, label: 'dentro do prazo' },
            { tone: 'neutral', value: noWindow, label: 'sem janela' },
          ]}
        />
        <Kpi
          name="Próximo ao prazo"
          value={dueSoon}
          tone="warn"
          reading="até 1.000 km ou na tolerância"
          readingExtra={dueSoon > 0 ? ` · ${dueSoonNoStop} sem parada` : undefined}
          action={dueSoon > 0 ? { label: `Ver ${cars(dueSoon)}`, short: 'Ver', onClick: () => toggleAlert('due-soon') } : undefined}
          selected={dueSoon > 0 ? alertFilter === WINDOW_ALERT_LABELS['due-soon'] : undefined}
          status={dueSoon === 0 ? { label: 'Nenhuma próxima', good: true } : undefined}
        />
        <Kpi
          name="Paradas programadas"
          value={schedules.isSuccess ? scheduled : null}
          reading={
            !schedules.isSuccess
              ? 'não foi possível carregar'
              : nextStop
                ? `próxima em ${formatScheduleDay(nextStop).slice(0, 5)}`
                : scheduled > 0
                  ? 'nenhuma com data futura'
                  : 'nenhuma parada programada'
          }
          readingExtra={[stopsMissed > 0 ? ` · ${stopsMissed} ${stopsMissed === 1 ? 'não parou' : 'não pararam'}` : '', stopsNoKit > 0 ? ` · ${stopsNoKit} sem kit` : ''].join('') || undefined}
          action={
            scheduled > 0
              ? {
                  label: 'Ver as paradas',
                  short: 'Ver',
                  onClick: () => {
                    setStopsCollapsed(false);
                    reveal(stopsRef);
                  },
                }
              : undefined
          }
        />
        <Kpi
          name="Kits a separar"
          value={kits.isSuccess ? kitsLate : null}
          tone="warn"
          reading={kits.isSuccess ? 'peças da preventiva, na véspera da parada' : 'não foi possível carregar'}
          readingExtra={kits.isSuccess && kitsOverdue > 0 ? ` · ${kitsOverdue} ${kitsOverdue === 1 ? 'atrasado' : 'atrasados'}` : undefined}
          tip={
            <InfoTip label="O que é kit a separar" align="end">
              <b>Kits a separar</b>
              <span>O kit é o conjunto de peças que o pacote da preventiva usa. O Almoxarifado separa o kit na véspera da parada, para a oficina começar com tudo na mão.</span>
              <span>O número soma os kits das paradas de amanhã, que vencem hoje, e os que já deviam ter sido separados.</span>
            </InfoTip>
          }
          action={
            kitsLate > 0
              ? {
                  label: 'Ver os kits',
                  short: 'Ver',
                  onClick: () => {
                    setKitsCollapsed(false);
                    // O cartão dos kits é o segundo do bloco: com os dois empilhados, a rolagem vai até ele.
                    reveal(stopsRef, (el) => el.lastElementChild ?? el);
                  },
                }
              : undefined
          }
          status={kits.isSuccess && kitsLate === 0 ? { label: 'Nada a separar', good: true } : undefined}
        />
      </KpiRow>

      {/* O que fazer agora para subir o MKBF e baixar a corretiva: ações da ia.Transppass, com o ganho de cada uma. */}
      <RecommendedActionsCard />

      <PageReading page="preventive" subject="a preventiva" />

      {/* Em destaque: os carros já na oficina, em que a preventiva pode ser feita junto agora. */}
      <PreventiveJoinSection place="preventiva" />

      {/* O que já está na tolerância (ou passou dela) vem antes da projeção: é o que pede ação agora. */}
      <PreventiveRangeList place="preventiva" />

      <div ref={timelineRef} className="kc-anchor">
      <CollapsibleCard
        id="preventiva.linha"
        className="tp-card"
        headClassName="tp-card__head"
        label="Linha do tempo por km projetado"
        head={
          <>
            <div>
              <h3>Linha do tempo por km projetado</h3>
              <span className="chart__hint">clique num carro para programar a parada</span>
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

      <div className="tp-split tp-split--tables kc-anchor" ref={stopsRef}>
        <CollapsibleCard
          id="preventiva.paradas"
          className="tp-card"
          headClassName="tp-card__head"
          label="Paradas programadas"
          head={
            <>
              <div>
                <h3>Paradas programadas</h3>
                <span className="chart__hint">clique numa parada para ver travas e escopo</span>
              </div>
              <FilterTools filters={stopFilters} />
            </>
          }
        >
          {schedules.isPending ? (
            <BrandLoader size={44} label="Carregando" />
          ) : schedules.isError && !schedules.data ? (
            <QueryError message="Não foi possível carregar as paradas." onRetry={() => void schedules.refetch()} busy={schedules.isFetching} />
          ) : (schedules.data ?? []).length === 0 ? (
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
                    <SortTh col="status" sort={stopSort} onSort={toggleStopSort}>Estado</SortTh>
                  </tr>
                  <FilterRow filters={stopFilters} />
                </thead>
                <tbody>
                  <FilterEmpty filters={stopFilters} colSpan={6}>Nenhuma parada com esses filtros.</FilterEmpty>
                  {schedulePager.slice(sortedSchedules).map((s) => (
                    <tr key={s.id} className="is-clickable" onClick={() => setPanel({ kind: 'detail', id: s.id })} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && setPanel({ kind: 'detail', id: s.id })}>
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

        <CollapsibleCard
          id="preventiva.kits"
          className="tp-card kc-anchor"
          headClassName="tp-card__head"
          label="Kits da véspera"
          head={
            <div>
              <h3>Kits da véspera</h3>
              <span className="chart__hint">o que o Almoxarifado separa na véspera</span>
            </div>
          }
        >
          {kits.isPending ? (
            <BrandLoader size={44} label="Carregando" />
          ) : kits.isError && !kits.data ? (
            <QueryError message="Não foi possível carregar os kits." onRetry={() => void kits.refetch()} busy={kits.isFetching} />
          ) : (kits.data ?? []).length === 0 ? (
            <EmptyState title="Nenhum kit pendente" hint="O kit entra aqui na véspera da parada programada." />
          ) : (
            <ul className="pvr-kits">
              {(kits.data ?? []).map((k) => {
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

      <CreateScheduleDrawer
        open={panel.kind === 'create'}
        row={panel.kind === 'create' ? panel.row : undefined}
        onClose={() => setPanel({ kind: 'closed' })}
        onCreated={(id) => {
          invalidate();
          setPanel({ kind: 'detail', id });
        }}
      />
      <ScheduleDrawer
        today={today}
        id={panel.kind === 'detail' ? panel.id : null}
        onClose={() => setPanel({ kind: 'closed' })}
        onChanged={invalidate}
      />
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

/** Selo da parada em aberto cuja data passou sem o carro entrar na oficina. */
const MISSED_STOP = 'Não parou';
/**
 * A parada tinha dia marcado, o dia (calendário de São Paulo) passou e ela segue em aberto: o carro não parou.
 * Sem data marcada não há o que "não acontecer": só a previsão pelo km passou.
 */
function missedStop(s: Pick<ScheduleSummary, 'status' | 'plannedDate'>, today: string): boolean {
  return (s.status === ScheduleStatus.PLANNED || s.status === ScheduleStatus.CONFIRMED) && !!s.plannedDate && scheduleDay(s.plannedDate) < today;
}
/** O texto do selo de estado da parada, o mesmo do filtro e da ordem da coluna. */
const stopStatusLabel = (s: ScheduleSummary, today: string) => (missedStop(s, today) ? MISSED_STOP : SCHEDULE_STATUS_LABELS[s.status]);
/** "era 26/12": o dia em que a parada devia ter acontecido. */
function missedDay(s: Pick<ScheduleSummary, 'plannedDate'>): string {
  return `era ${formatScheduleDay(s.plannedDate!).slice(0, 5)}`;
}

const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
/** O dia da parada embaixo do selo: "seg 28/12"; "hoje" no dia; em execução, "desde hoje" ou "desde 22/12". */
function stopDay(s: ScheduleSummary | undefined, status: ScheduleStatus, today: string): string | null {
  const iso = s ? s.plannedDate ?? s.projectedDate : null;
  if (!iso) return null;
  const day = scheduleDay(iso);
  const [, m, d] = day.split('-');
  const dm = `${d}/${m}`;
  const weekday = WEEKDAYS[new Date(`${day}T12:00:00Z`).getUTCDay()];
  if (status === ScheduleStatus.IN_EXECUTION) return day === today ? 'desde hoje' : `desde ${weekday} ${dm}`;
  return day === today ? `hoje ${dm}` : `${weekday} ${dm}`;
}

function scheduleBadge(s: ScheduleStatus): string {
  switch (s) {
    case ScheduleStatus.CONFIRMED:
    case ScheduleStatus.DONE:
      return 'tp-badge--success';
    case ScheduleStatus.IN_EXECUTION:
      return 'tp-badge--info';
    // Planejado e reagendado esperam a data: cinza (âmbar é peça; laranja é só botão).
    case ScheduleStatus.PLANNED:
    case ScheduleStatus.RESCHEDULED:
      return '';
    default:
      return '';
  }
}

const gateText = (ok: boolean) => (ok ? 'Pronto' : 'Pendente');
/** Como o kit, a equipe e a origem do escopo eram escritos antes: o filtro salvo na conta com esse texto segue valendo. */
const GATE_RENAMED = { ok: 'Pronto', pendente: 'Pendente' };
const SCOPE_RENAMED = { pacote: 'Pacote', backlog: 'Pendência', Backlog: 'Pendência' };

function Gate({ ok }: { ok: boolean }) {
  return <span className={`tp-gate${ok ? ' tp-gate--open' : ''}`} style={{ fontSize: 'var(--tp-text-sm)' }}>{gateText(ok)}</span>;
}

// ---------------------------------------------------------------------------

/** Reprogramar troca o dia e mantém a hora de início (Brasília) que a parada já tinha; sem data, 8h. */
function keptStartTime(plannedDate: string | null | undefined): string {
  if (!plannedDate) return '08:00';
  // Só a data (meia-noite UTC): a parada não tinha hora gravada, vale 8h.
  return scheduleStartTime(plannedDate) ?? '08:00';
}

function ScheduleDrawer({ id, today, onClose, onChanged }: { id: string | null; today: string; onClose: () => void; onChanged: () => void }) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<'view' | 'reschedule' | 'team' | 'cancel'>('view');
  const [toDate, setToDate] = useState('');
  const [reasonCodeId, setReasonCodeId] = useState('');
  const [note, setNote] = useState('');
  // Cancelar o agendamento tem motivo e observação próprios: o que foi escolhido em Reprogramar não vaza para cá.
  const [cancelReasonId, setCancelReasonId] = useState('');
  const [cancelNote, setCancelNote] = useState('');
  const [specialtyId, setSpecialtyId] = useState('');
  const [headcount, setHeadcount] = useState('1');
  const [error, setError] = useState<string | null>(null);
  // Reprogramar e reservar equipe têm menos conteúdo que o detalhe: o corpo guarda a altura que tinha, e o painel não encolhe na troca.
  const bodyRef = useRef<HTMLDivElement>(null);
  const [heldHeight, setHeldHeight] = useState<number | undefined>();
  const enter = (next: 'reschedule' | 'team' | 'cancel') => {
    const box = bodyRef.current?.parentElement;
    if (box) {
      const cs = getComputedStyle(box);
      setHeldHeight(Math.floor(box.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)));
    }
    setMode(next);
  };

  const detail = useQuery({ queryKey: ['scheduling', 'detail', id], queryFn: () => api.get<ScheduleDetail>(`/scheduling/${id}`), enabled: Boolean(id) });
  const reasons = useQuery({ queryKey: ['reason-codes', ReasonCodeList.SCHEDULE_RESCHEDULE], queryFn: () => api.get<ReasonCode[]>(`/catalog/reason-codes?list=${ReasonCodeList.SCHEDULE_RESCHEDULE}`), enabled: mode === 'reschedule' || mode === 'cancel' });
  const specialties = useQuery({ queryKey: ['specialties'], queryFn: () => api.get<{ id: string; name: string }[]>('/catalog/specialties'), enabled: mode === 'team' });

  const call = useMutation({
    meta: { success: 'Parada atualizada' },
    mutationFn: ({ path, body }: { path: string; body?: unknown }) => api.post<ScheduleDetail>(`/scheduling/${id}/${path}`, body),
    onSuccess: () => {
      setMode('view');
      setError(null);
      void detail.refetch();
      onChanged();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível atualizar a parada. Tente novamente.'),
  });

  const close = () => {
    setMode('view');
    setError(null);
    onClose();
  };

  // Cancelado, o painel fecha: a parada sai da lista, o kit sai da fila e o carro volta às Preventivas na tolerância.
  const cancel = useMutation({
    meta: { success: 'Agendamento cancelado' },
    mutationFn: () => api.post<ScheduleDetail>(`/scheduling/${id}/cancel`, { reasonCodeId: cancelReasonId, note: cancelNote.trim() || undefined }),
    onSuccess: () => {
      onChanged();
      void queryClient.invalidateQueries({ queryKey: ['actions'] });
      close();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível cancelar o agendamento. Tente novamente.'),
  });

  const scopeFilters = useTableFilters('preventiva.escopo', detail.data?.scope ?? [], [
    { key: 'item', kind: 'text', label: 'item', get: (s) => s.description, placeholder: 'Descrição' },
    { key: 'kind', kind: 'select', label: 'origem', get: (s) => (s.kind === 'task' ? 'Pacote' : 'Pendência'), all: 'Todas', renamed: SCOPE_RENAMED },
    { key: 'specialty', kind: 'select', label: 'especialidade', get: (s) => s.specialtyName, all: 'Todas' },
    { key: 'minutes', kind: 'number', label: 'minutos', get: (s) => s.estimatedMinutes },
  ]);

  // Um conjunto de obrigatórios por modo: reprogramar e reservar equipe.
  const rescheduleReq = useRequired([
    { id: 'rs-date', label: 'Nova data', ok: Boolean(toDate) },
    { id: 'rs-reason', label: 'Motivo', ok: Boolean(reasonCodeId) },
  ]);
  const teamReq = useRequired([
    { id: 'tm-spec', label: 'Especialidade', ok: Boolean(specialtyId) },
    // Vazio iria como 0 e o servidor recusa: de 1 a 20 pessoas.
    { id: 'tm-n', label: 'Pessoas', ok: Number(headcount) >= 1 && Number(headcount) <= 20 },
  ]);
  const cancelReq = useRequired([{ id: 'cn-reason', label: 'Motivo', ok: Boolean(cancelReasonId) }]);
  const carLabel = useCarLabel();

  if (!id) return null;
  const d = detail.data;
  const role = user?.role;
  const canStock = role === 'ESTOQUE' || role === 'ADMIN';
  const canMaint = role === 'MANUTENCAO' || role === 'ADMIN';
  const canPcm = role === 'PCM' || role === 'ADMIN';
  // Só a parada que ainda não virou OS: com a OS aberta, quem desiste é a OS.
  const canCancel =
    Boolean(d) && canPcm && !d!.workOrderId && (d!.status === ScheduleStatus.PLANNED || d!.status === ScheduleStatus.CONFIRMED || d!.status === ScheduleStatus.RESCHEDULED);
  const plannedTime = d?.plannedDate ? scheduleStartTime(d.plannedDate) : null;
  const kitToCancel = d?.kit?.status === KitSeparationStatus.PENDING || d?.kit?.status === KitSeparationStatus.SEPARATED;
  // A data passou e o carro não entrou: o próximo passo do painel é reprogramar (iniciar a parada segue disponível).
  const missed = Boolean(d) && missedStop(d!, today);
  const canReschedule = Boolean(d) && d!.status !== ScheduleStatus.IN_EXECUTION && d!.status !== ScheduleStatus.DONE && d!.status !== ScheduleStatus.CANCELLED && canPcm;
  const rescheduleButton = (primary: boolean) => (
    <button type="button" className={`tp-btn ${primary ? 'tp-btn--primary' : 'tp-btn--secondary'}`} onClick={() => { setToDate(d?.plannedDate ? scheduleDay(d.plannedDate) : ''); enter('reschedule'); }}>
      Reprogramar
    </button>
  );
  // Um botão principal por painel: com a parada que não aconteceu, ele é o Reprogramar.
  const mainAction = missed && canReschedule ? 'tp-btn--secondary' : 'tp-btn--primary';

  return (
    <Drawer
      open
      onClose={close}
      wide
      eyebrow={d ? `${d.planName} · ${d.packageName}` : 'Parada preventiva'}
      title={d ? `Carro ${carLabel(d.vehicleCode)} · ${formatNumber(d.targetKm)} km` : 'Carregando'}
      description={d ? `${VEHICLE_TECHNOLOGY_LABELS[d.technology]} · km atual ${formatNumber(d.currentKm)}` : undefined}
      footer={
        d && mode === 'view' ? (
          <>
            <button type="button" className="tp-btn tp-btn--ghost pvr-foot__start" onClick={close}>Fechar</button>
            {canCancel && (
              <button type="button" className="tp-btn tp-btn--ghost is-danger" onClick={() => { setCancelReasonId(''); setCancelNote(''); setError(null); enter('cancel'); }}>
                Cancelar agendamento
              </button>
            )}
            {canReschedule && !missed && rescheduleButton(false)}
            {d.status === ScheduleStatus.PLANNED && d.kit && !d.kitReady && canStock && (
              <button type="button" className="tp-btn tp-btn--secondary" disabled={call.isPending} onClick={() => call.mutate({ path: 'kit/separate' })}>Kit separado</button>
            )}
            {d.status === ScheduleStatus.PLANNED && !d.teamReserved && canMaint && (
              <button type="button" className="tp-btn tp-btn--secondary" onClick={() => enter('team')}>Reservar equipe</button>
            )}
            {d.status === ScheduleStatus.PLANNED && canPcm && (
              <button type="button" className={`tp-btn ${mainAction}`} disabled={!d.canLeaveSchedule || call.isPending} title={d.canLeaveSchedule ? undefined : d.blockingReasons.join('; ')} onClick={() => call.mutate({ path: 'confirm' })}>
                Confirmar saída da escala
              </button>
            )}
            {d.status === ScheduleStatus.CONFIRMED && (canPcm || canMaint) && (
              <button type="button" className={`tp-btn ${mainAction}`} disabled={call.isPending} onClick={() => call.mutate({ path: 'start' })}>
                Dar entrada na garagem
              </button>
            )}
            {canReschedule && missed && rescheduleButton(true)}
          </>
        ) : mode === 'reschedule' ? (
          <>
            <MissingHint req={rescheduleReq} />
            <button type="button" className="tp-btn tp-btn--ghost" onClick={() => setMode('view')}>Voltar</button>
            <button type="button" className="tp-btn tp-btn--primary" disabled={!rescheduleReq.complete || call.isPending} onClick={() => call.mutate({ path: 'reschedule', body: { toDate: scheduleStartInstant(toDate, keptStartTime(d?.plannedDate)), reasonCodeId, note: note || undefined } })}>
              Reprogramar
            </button>
          </>
        ) : mode === 'cancel' ? (
          <>
            <MissingHint req={cancelReq} />
            <button type="button" className="tp-btn tp-btn--ghost" disabled={cancel.isPending} onClick={() => { setError(null); setMode('view'); }}>Voltar</button>
            <button type="button" className="tp-btn tp-btn--danger" disabled={!cancelReq.complete || cancel.isPending} onClick={() => cancel.mutate()}>
              {cancel.isPending ? 'Cancelando' : 'Cancelar agendamento'}
            </button>
          </>
        ) : mode === 'team' ? (
          <>
            <MissingHint req={teamReq} />
            <button type="button" className="tp-btn tp-btn--ghost" onClick={() => setMode('view')}>Voltar</button>
            <button type="button" className="tp-btn tp-btn--primary" disabled={!teamReq.complete || call.isPending} onClick={() => call.mutate({ path: 'team', body: { specialtyId, headcount: Number(headcount) } })}>
              Reservar
            </button>
          </>
        ) : null
      }
    >
      {!d ? (
        <BrandLoader size={44} label="Carregando" />
      ) : (
        <div ref={bodyRef} className="pvr-stop" style={mode === 'view' ? undefined : { minHeight: heldHeight }}>
          {missed && mode === 'view' && (
            <div className="tp-alert tp-alert--pending" role="status">
              A parada de {formatScheduleDay(d.plannedDate!).slice(0, 5)} não aconteceu: o carro seguiu rodando.
            </div>
          )}
          <div className="tp-row">
            {missed ? (
              <span className="tp-badge tp-badge--status tp-badge--pending">{MISSED_STOP}</span>
            ) : (
              <span className={`tp-badge tp-badge--status ${scheduleBadge(d.status)}`}>{SCHEDULE_STATUS_LABELS[d.status]}</span>
            )}
            {d.workOrderId && <Link to={`/os/${d.workOrderId}`} className="tp-btn tp-btn--ghost tp-btn--sm">Abrir {d.workOrderCode}</Link>}
          </div>

          {mode === 'cancel' ? (
            <dl className="tp-facts pvr-cancel__facts">
              <div><dt>Carro</dt><dd><CarCode code={d.vehicleCode} /></dd></div>
              <div><dt>Pacote</dt><dd>{d.packageName}</dd></div>
              <div><dt>Dia e hora</dt><dd>{d.plannedDate ? <>{formatScheduleDay(d.plannedDate)}{plannedTime && ` às ${plannedTime}`}</> : <span className="tp-muted">a definir</span>}</dd></div>
              <div><dt>Kit</dt><dd>{d.kit ? KIT_STATUS_LABELS[d.kit.status] : <span className="tp-muted">sem kit no pacote</span>}</dd></div>
            </dl>
          ) : (
          <dl className="tp-facts">
            <div><dt>Data programada</dt><dd>{d.plannedDate ? formatScheduleDay(d.plannedDate) : <span className="tp-muted">a definir</span>}</dd></div>
            <div><dt>Chega à janela</dt><dd>prevista {formatScheduleDay(d.projectedDate)}</dd></div>
            <div><dt>Kit</dt><dd>{d.kit ? <>{KIT_STATUS_LABELS[d.kit.status]}{d.kit.dueDate && <span className="tp-muted"> · véspera {formatScheduleDay(d.kit.dueDate)}</span>}</> : <span className="tp-muted">sem kit no pacote</span>}</dd></div>
            <div><dt>Equipe</dt><dd>{d.reservations.length === 0 ? <span className="tp-muted">não reservada</span> : d.reservations.map((r) => `${r.headcount}× ${r.specialtyName}`).join(', ')}</dd></div>
          </dl>
          )}

          {mode === 'view' && (
            <>
              <div className="tp-stack tp-stack--tight">
                <h3>Travas da saída da escala</h3>
                <ul className="tp-gates">
                  <li className={`tp-gate${d.plannedDate ? ' tp-gate--open' : ''}`}>Data definida</li>
                  <li className={`tp-gate${d.kitReady ? ' tp-gate--open' : ''}`}>Kit separado na véspera pelo Almoxarifado</li>
                  <li className={`tp-gate${d.teamReserved ? ' tp-gate--open' : ''}`}>Equipe reservada pela Manutenção</li>
                </ul>
              </div>

              <div className="tp-stack tp-stack--tight">
                <div className="tp-card__head">
                  <h3>Escopo: pacote e pendências · {d.scope.length} {d.scope.length === 1 ? 'item' : 'itens'}</h3>
                  <FilterTools filters={scopeFilters} />
                </div>
                <div className="tp-table-wrap">
                  <table className="tp-table tp-table--filters">
                    <thead>
                      <tr><th>Item</th><th>Origem</th><th>Especialidade</th><th className="is-num">Min</th></tr>
                      <FilterRow filters={scopeFilters} />
                    </thead>
                    <tbody>
                      <FilterEmpty filters={scopeFilters} colSpan={4}>Nenhum item com esses filtros.</FilterEmpty>
                      {scopeFilters.rows.map((s) => (
                        <tr key={s.id}>
                          <td className="is-wrap">{s.description}</td>
                          <td className={s.kind === 'backlog' ? 'pvr-origin is-backlog' : 'pvr-origin'}>{s.kind === 'task' ? 'Pacote' : 'Pendência'}</td>
                          <td className="tp-muted">{s.specialtyName ?? '—'}</td>
                          <td className="is-num">{s.estimatedMinutes ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {d.reschedules.length > 0 && (
                <div className="tp-stack tp-stack--tight">
                  <h3>Reprogramações</h3>
                  <ol className="tp-timeline">
                    {d.reschedules.map((r) => (
                      <li key={r.id}>
                        <strong>{r.fromDate ? formatScheduleDay(r.fromDate) : 'sem data'} → {formatScheduleDay(r.toDate)}</strong>
                        <span>{r.reasonCode} — {r.reasonDescription}</span>
                        <span className="tp-timeline__meta">{r.actorName ?? 'usuário'} · {formatDateTime(r.createdAt)}</span>
                        {r.note && <em className="tp-muted">{r.note}</em>}
                      </li>
                    ))}
                  </ol>
                </div>
              )}
            </>
          )}

          {mode === 'reschedule' && (
            <div className="tp-stack">
              <h3>Reprogramar</h3>
              <div className="tp-alert tp-alert--warning">Kit e equipe voltam a pendente: a véspera passa a ser a da nova data. Almoxarifado, Manutenção e Plantão são notificados.</div>
              <div className="tp-field" {...rescheduleReq.mark('rs-date')}>
                <label className="tp-label" htmlFor="rs-date">Nova data <span className="tp-label__required">obrigatório</span></label>
                <input id="rs-date" className="tp-input" type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
              </div>
              <div className="tp-field" {...rescheduleReq.mark('rs-reason')}>
                <label className="tp-label" htmlFor="rs-reason">Motivo <span className="tp-label__required">obrigatório</span></label>
                <select id="rs-reason" className="tp-select" value={reasonCodeId} onChange={(e) => setReasonCodeId(e.target.value)}>
                  <option value="">Selecione</option>
                  {(reasons.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.code} — {r.description}</option>)}
                </select>
              </div>
              <div className="tp-field">
                <label className="tp-label" htmlFor="rs-note">Observação</label>
                <input id="rs-note" className="tp-input" value={note} onChange={(e) => setNote(e.target.value)} />
              </div>
            </div>
          )}

          {mode === 'cancel' && (
            <div className="tp-stack">
              <h3>Cancelar agendamento</h3>
              <div className="pvr-cancel">
                <div className="tp-stack">
                  <div className="tp-field" {...cancelReq.mark('cn-reason')}>
                    <label className="tp-label" htmlFor="cn-reason">Motivo <span className="tp-label__required">obrigatório</span></label>
                    <select id="cn-reason" className="tp-select" value={cancelReasonId} onChange={(e) => setCancelReasonId(e.target.value)}>
                      <option value="">Selecione</option>
                      {(reasons.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.code} — {r.description}</option>)}
                    </select>
                  </div>
                  <div className="tp-field">
                    <label className="tp-label" htmlFor="cn-note">Observação</label>
                    <input id="cn-note" className="tp-input" maxLength={255} value={cancelNote} onChange={(e) => setCancelNote(e.target.value)} />
                  </div>
                </div>
                <div className="tp-alert tp-alert--warning">
                  <strong>O que acontece ao confirmar</strong>
                  <ul>
                    <li>A parada sai da programação.</li>
                    {kitToCancel && <li>O kit desta parada é cancelado no Almoxarifado.</li>}
                    <li>O carro volta a aparecer sem parada em Preventivas na tolerância.</li>
                  </ul>
                </div>
              </div>
            </div>
          )}

          {mode === 'team' && (
            <div className="tp-stack">
              <h3>Reservar equipe</h3>
              <div className="tp-facts">
                <div className="tp-field" {...teamReq.mark('tm-spec')}>
                  <label className="tp-label" htmlFor="tm-spec">Especialidade <span className="tp-label__required">obrigatório</span></label>
                  <select id="tm-spec" className="tp-select" value={specialtyId} onChange={(e) => setSpecialtyId(e.target.value)}>
                    <option value="">Selecione</option>
                    {(specialties.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
                <div className="tp-field" {...teamReq.mark('tm-n')}>
                  <label className="tp-label" htmlFor="tm-n">Pessoas <span className="tp-label__required">obrigatório</span></label>
                  <input id="tm-n" className="tp-input tp-input--num pvr-people" type="number" min={1} max={20} value={headcount} onChange={(e) => setHeadcount(e.target.value)} />
                </div>
              </div>
            </div>
          )}

          {error && <div className="tp-alert tp-alert--danger" role="alert">{error}</div>}
        </div>
      )}
    </Drawer>
  );
}
