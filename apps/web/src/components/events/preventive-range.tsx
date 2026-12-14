import { useMemo, useState } from 'react';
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
  WORK_ORDER_STATUS_LABELS,
  WORK_ORDER_TYPE_LABELS,
  type PreventiveRange,
  type PreventiveRangeBand,
  type PreventiveRangeItem,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { gapText } from '@/lib/preventive-range';
import { preventiveRangeTone } from '@/lib/tones';
import { useTableFilters } from '@/lib/table-filters';
import { usePager } from '@/lib/pager';
import { describeFilters, type ReportSpec, type ReportTone } from '@/lib/report/report';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { navItemsFor } from '@/components/shell/nav';
import { familyOf } from '@/components/fleet/fleet-legend.utils';
import { BrandLoader } from '@/components/brand/brand-loader';
import { ExportButtons } from '@/components/ui/export-buttons';
import { Pager } from '@/components/ui/pager';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { JoinPreventiveButton, mostUrgentJoin, useJoinPreventive } from '@/components/scheduling/join-preventive';
import { StepsTip } from '@/components/scheduling/steps-tip';
import { CreateScheduleDrawer } from '@/components/scheduling/create-schedule-drawer';

type RangeSort = 'car' | 'package' | 'band' | 'km' | 'gap' | 'state';
type Show = 'all' | 'seize' | 'week';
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

/** "Esta semana": as vencidas e as no limite cuja tolerância acaba até domingo (sem leitura recente, não dá para tirar da conta). */
const inWeek = (r: PreventiveRangeItem, end: string) => r.band === 'overdue' || (r.band === 'limit' && (r.limitDay === null || r.limitDay <= end));

const limitText = (r: PreventiveRangeItem) =>
  `limite ${formatNumber(r.upperKm)} km${r.limitDay ? ` · por volta de ${dayMonth(r.limitDay)}` : ''}`;

const stateText = (r: PreventiveRangeItem) => (r.vehicleStatus ? VEHICLE_STATUS_LABELS[r.vehicleStatus] : null);
/** Parada preventiva em aberto do carro, com o estado dela: "Parada planejada". */
const stopText = (r: PreventiveRangeItem) => (r.schedule ? `Parada ${SCHEDULE_STATUS_LABELS[r.schedule.status].toLowerCase()}` : null);
const orderText = (r: PreventiveRangeItem) =>
  r.workOrder ? `${r.workOrder.code} · ${WORK_ORDER_TYPE_LABELS[r.workOrder.type]} · ${WORK_ORDER_STATUS_LABELS[r.workOrder.status]}` : null;
const eventText = (r: PreventiveRangeItem) => (r.event ? `${r.event.code} · ${EVENT_STATUS_LABELS[r.event.status]}` : null);
const openText = (r: PreventiveRangeItem) => [orderText(r), eventText(r), stopText(r)].filter(Boolean).join(' / ');

/**
 * Preventivas na tolerância: quem já entrou na tolerância do plano (a de baixo
 * até o limite) e quem passou dele. A conta vem pronta da API, pela tolerância
 * cadastrada em cada pacote; aqui a lista mostra o que está aberto para o carro
 * e põe primeiro quem já está parado ou com OS/evento aberto. Em Eventos, para
 * o CCO, é só leitura. Na Preventiva, ADMIN e PCM agem na linha: "Encaixar preventiva"
 * leva a preventiva para a OS que já segura o carro; "Programar" abre a parada
 * já preenchida.
 */
export function PreventiveRangeList({ onViewEvent, place = 'eventos' }: { onViewEvent?: (id: string) => void; place?: Place }) {
  const { user } = useAuth();
  const carLabel = useCarLabel();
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
  // A ordem da API é a de prioridade: os carros parados primeiro, depois quem está mais perto (ou além) do limite.
  const priority = useMemo(() => new Map(items.map((r, i) => [r.vehicleId, i])), [items]);
  const end = data ? weekEnd(data.asOf) : '';
  const viewRows = useMemo(
    () => (show === 'seize' ? items.filter((r) => r.seize) : show === 'week' ? items.filter((r) => inWeek(r, end)) : items),
    [items, show, end],
  );
  const seizeOption = { key: 'seize' as const, label: STOPPED, title: STOPPED_HINT };
  const allOption = { key: 'all' as const, label: 'Todas' };
  const shows: { key: Show; label: string; title?: string }[] =
    place === 'preventiva'
      ? [{ key: 'week', label: 'Esta semana', title: 'Vencidas e no limite com a tolerância acabando até domingo' }, seizeOption, allOption]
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
      { key: 'state', kind: 'select', label: 'carro agora', get: stateText, all: 'Todos' },
      { key: 'open', kind: 'text', label: 'em aberto', get: openText, placeholder: 'OS, evento, parada' },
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
    state: stateText,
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
    scope: [...(show === 'seize' ? ['só os carros parados'] : show === 'week' ? [`vencidas e no limite até ${dayMonth(end)}`] : []), ...(filters.fleet?.label ? [`recorte: ${filters.fleet.label}`] : []), ...describeFilters(filters)],
    kpis: [
      { label: STOPPED, value: formatNumber(counts?.seize ?? 0), note: 'na tolerância e já parados ou com OS/evento aberto' },
      { label: 'Oportunidade', value: formatNumber(counts?.opportunity ?? 0), note: 'entraram na tolerância, antes do ponto' },
      { label: 'No ponto e no limite', value: formatNumber((counts?.due ?? 0) + (counts?.limit ?? 0)), note: `${formatNumber(counts?.due ?? 0)} no ponto · ${formatNumber(counts?.limit ?? 0)} no limite` },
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
      state: stateText(r),
      open: openText(r),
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
      </div>
      <FilterTools filters={filters} />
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
    ) : query.isError ? (
      <p className="tp-table__empty-row">Não foi possível carregar a lista. Nova tentativa automática em instantes.</p>
    ) : (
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
                  {r.packageName}
                  <span className="pvr__sub">
                    aos {formatNumber(r.triggerKm)} km · <StepsTip packageId={r.packageId} scheduleId={r.schedule?.id} tasks={r.scope.tasks} minutes={r.scope.minutes} />
                  </span>
                </td>
                <td>
                  <span className="pvr__band">
                    <span className={`tp-badge tp-badge--status ${preventiveRangeTone(r.band)}`}>{PREVENTIVE_RANGE_BAND_LABELS[r.band]}</span>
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
                  {r.vehicleStatus ? (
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
                        {WORK_ORDER_TYPE_LABELS[r.workOrder.type]} · {WORK_ORDER_STATUS_LABELS[r.workOrder.status]}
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
                      <span className="pvr__sub">{EVENT_STATUS_LABELS[r.event.status]}</span>
                    </span>
                  )}
                  {r.schedule && (
                    <span className="pvr__open" title="O carro já tem parada preventiva em aberto">
                      {stopText(r)}
                    </span>
                  )}
                  {!r.workOrder && !r.event && !r.schedule && <span className="tp-muted">—</span>}
                </td>
                {canAct && <td className="is-action">{action(r)}</td>}
              </tr>
            ))}
            {viewRows.length === 0 && !filters.active && (
              <tr>
                <td colSpan={columns} className="tp-table__empty-row">
                  {show === 'seize'
                    ? 'Nenhum carro na tolerância está parado agora.'
                    : show === 'week'
                      ? `Nenhuma preventiva vencida ou no limite até domingo, ${dayMonth(end)}.`
                      : 'Nenhum carro na tolerância da preventiva.'}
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
    )}
    </>
  );

  return (
    <>
      {place === 'eventos' && (
        <div className="tp-kpi-row">
          <div className={`tp-kpi ${counts && counts.seize > 0 ? 'tp-kpi--warn' : ''}`}>
            <span className="tp-kpi__label">{STOPPED}</span>
            <strong className="tp-kpi__value">{formatNumber(counts?.seize ?? 0)}</strong>
            <span className="tp-kpi__note">na tolerância e já parados ou com OS/evento aberto</span>
          </div>
          <div className="tp-kpi">
            <span className="tp-kpi__label">Oportunidade</span>
            <strong className="tp-kpi__value">{formatNumber(counts?.opportunity ?? 0)}</strong>
            <span className="tp-kpi__note">entraram na tolerância, antes do ponto</span>
          </div>
          <div className={`tp-kpi ${counts && counts.limit > 0 ? 'tp-kpi--warn' : ''}`}>
            <span className="tp-kpi__label">No ponto e no limite</span>
            <strong className="tp-kpi__value">{formatNumber((counts?.due ?? 0) + (counts?.limit ?? 0))}</strong>
            <span className="tp-kpi__note">
              {formatNumber(counts?.due ?? 0)} no ponto · {formatNumber(counts?.limit ?? 0)} no limite
            </span>
          </div>
          <div className={`tp-kpi ${counts && counts.overdue > 0 ? 'tp-kpi--pending' : 'tp-kpi--good'}`}>
            <span className="tp-kpi__label">Vencidas</span>
            <strong className="tp-kpi__value">{formatNumber(counts?.overdue ?? 0)}</strong>
            <span className="tp-kpi__note">passaram do limite da tolerância</span>
          </div>
        </div>
      )}

      {place === 'preventiva' ? (
        // Na Preventiva a lista divide a tela com a linha do tempo: recolhe pelo canto, com o estado salvo na conta.
        <CollapsibleCard id="preventiva.faixa" className="tp-card" headClassName="tp-card__head" label={TITLE} head={head}>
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
