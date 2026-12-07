import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  EVENT_STATUS_LABELS,
  PREVENTIVE_RANGE_BANDS,
  PREVENTIVE_RANGE_BAND_LABELS,
  SCHEDULE_STATUS_LABELS,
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

type RangeSort = 'car' | 'package' | 'band' | 'km' | 'gap' | 'state';
type Show = 'all' | 'seize';

const NONE: PreventiveRangeItem[] = [];
const COLUMNS = 7;
const REPORT_TONE: Record<PreventiveRangeBand, ReportTone> = { opportunity: 'neutral', due: 'neutral', limit: 'warning', overdue: 'danger' };
const SEIZE = 'Aproveitar';

const dayMonth = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

/** Quanto falta para o km da preventiva, ou quanto passou; vencida conta a partir do limite da tolerância. */
function gapText(r: PreventiveRangeItem): string {
  if (r.band === 'overdue') return `${formatNumber(-r.kmToLimit)} km além do limite`;
  if (r.kmToTrigger > 0) return `faltam ${formatNumber(r.kmToTrigger)} km`;
  if (r.kmToTrigger === 0) return 'no km da preventiva';
  return `passou ${formatNumber(-r.kmToTrigger)} km`;
}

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
 * Carros na faixa da preventiva, para o CCO: quem já entrou na tolerância do
 * plano (a de baixo até o limite) e quem passou dele. A conta vem pronta da
 * API, pela tolerância cadastrada em cada pacote; aqui a lista mostra o que
 * está aberto para o carro e destaca quem já está parado ou com OS/evento
 * aberto: é a parada que dá para aproveitar. Só leitura.
 */
export function PreventiveRangeList({ onViewEvent }: { onViewEvent: (id: string) => void }) {
  const { user } = useAuth();
  const carLabel = useCarLabel();
  const canOpenOrders = navItemsFor(user?.role).some((i) => i.to === '/os');
  const [show, setShow] = useUiState<Show>('eventos.faixa.show', 'all');
  const [sort, toggleSort] = useSortState<RangeSort>('eventos.faixa.sort', { key: 'band', dir: 'asc' }, { km: 'desc' });

  const query = useQuery({
    queryKey: ['dashboard', 'preventive-range'],
    queryFn: () => api.get<PreventiveRange>('/dashboard/preventive-range'),
    refetchInterval: 60_000,
  });
  const data = query.data;
  const items = data?.items ?? NONE;
  // A ordem da API é a de prioridade: quem dá para aproveitar agora primeiro, depois quem está mais perto (ou além) do limite.
  const priority = useMemo(() => new Map(items.map((r, i) => [r.vehicleId, i])), [items]);
  const viewRows = useMemo(() => (show === 'seize' ? items.filter((r) => r.seize) : items), [items, show]);

  const carText = (r: PreventiveRangeItem) => r.ccoPrefix ?? carLabel(r.vehicleCode);
  const filters = useTableFilters(
    'eventos.faixa',
    viewRows,
    [
      { key: 'car', kind: 'text', label: 'carro', get: (r) => `${r.vehicleCode} ${carText(r)}`, placeholder: 'Carro' },
      { key: 'package', kind: 'select', label: 'preventiva', get: (r) => r.packageName, all: 'Todas' },
      { key: 'band', kind: 'select', label: 'situação', get: (r) => PREVENTIVE_RANGE_BAND_LABELS[r.band], options: PREVENTIVE_RANGE_BANDS.map((k) => PREVENTIVE_RANGE_BAND_LABELS[k]), all: 'Todas' },
      { key: 'km', kind: 'number', label: 'km atual', get: (r) => r.kmNow, placeholder: '>100000' },
      { key: 'gap', kind: 'number', label: 'km até a preventiva', get: (r) => r.kmToTrigger, placeholder: '<500' },
      { key: 'state', kind: 'select', label: 'carro agora', get: stateText, all: 'Todos' },
      { key: 'open', kind: 'text', label: 'em aberto', get: openText, placeholder: 'OS, evento, parada' },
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
  const pager = usePager('eventos.faixa', filters.rows.length, `${filters.resetKey}|${show}|${sort.key}:${sort.dir}`);

  const counts = data?.counts;
  const stale = counts?.stale ?? 0;

  // O relatório leva a lista inteira como está na tela: filtros e ordem, sem cortar pela página.
  const report = (): ReportSpec => ({
    section: 'Operação',
    title: 'Carros na faixa da preventiva',
    description: 'Carros que já entraram na tolerância da preventiva por km, e o que está aberto para cada um.',
    author: user?.name,
    scope: [...(show === 'seize' ? ['só os que dá para aproveitar agora'] : []), ...(filters.lot?.value ? [`lote: ${filters.lot.value}`] : []), ...describeFilters(filters)],
    kpis: [
      { label: 'Aproveitar agora', value: formatNumber(counts?.seize ?? 0), note: 'na faixa e já parados ou com OS/evento aberto' },
      { label: 'Oportunidade', value: formatNumber(counts?.opportunity ?? 0), note: 'entraram na faixa, antes do ponto' },
      { label: 'No ponto e no limite', value: formatNumber((counts?.due ?? 0) + (counts?.limit ?? 0)), note: `${formatNumber(counts?.due ?? 0)} no ponto · ${formatNumber(counts?.limit ?? 0)} no limite` },
      { label: 'Vencidas', value: formatNumber(counts?.overdue ?? 0), note: 'passaram do limite da tolerância' },
    ],
    tableTitle: 'Carros',
    columns: [
      { key: 'car', label: 'Carro', kind: 'strong', weight: 0.7, xlsxWidth: 10 },
      { key: 'package', label: 'Preventiva', weight: 1.5, xlsxWidth: 26 },
      { key: 'trigger', label: 'Km da preventiva', align: 'right', weight: 0.9, xlsxWidth: 16 },
      { key: 'band', label: 'Situação', kind: 'badge', weight: 1, xlsxWidth: 14 },
      { key: 'seize', label: 'Aproveitar', weight: 1, xlsxWidth: 12 },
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
    fileName: 'faixa-da-preventiva',
  });

  return (
    <>
      <div className="tp-kpi-row">
        <div className={`tp-kpi ${counts && counts.seize > 0 ? 'tp-kpi--brand' : ''}`}>
          <span className="tp-kpi__label">Aproveitar agora</span>
          <strong className="tp-kpi__value">{formatNumber(counts?.seize ?? 0)}</strong>
          <span className="tp-kpi__note">na faixa e já parados ou com OS/evento aberto</span>
        </div>
        <div className="tp-kpi">
          <span className="tp-kpi__label">Oportunidade</span>
          <strong className="tp-kpi__value">{formatNumber(counts?.opportunity ?? 0)}</strong>
          <span className="tp-kpi__note">entraram na faixa, antes do ponto</span>
        </div>
        <div className={`tp-kpi ${counts && counts.limit > 0 ? 'tp-kpi--warn' : ''}`}>
          <span className="tp-kpi__label">No ponto e no limite</span>
          <strong className="tp-kpi__value">{formatNumber((counts?.due ?? 0) + (counts?.limit ?? 0))}</strong>
          <span className="tp-kpi__note">
            {formatNumber(counts?.due ?? 0)} no ponto · {formatNumber(counts?.limit ?? 0)} no limite
          </span>
        </div>
        <div className={`tp-kpi ${counts && counts.overdue > 0 ? 'tp-kpi--danger' : 'tp-kpi--good'}`}>
          <span className="tp-kpi__label">Vencidas</span>
          <strong className="tp-kpi__value">{formatNumber(counts?.overdue ?? 0)}</strong>
          <span className="tp-kpi__note">passaram do limite da tolerância</span>
        </div>
      </div>

      <section className="tp-card">
        <div className="tp-card__head">
          <div>
            <h3>Carros na faixa da preventiva</h3>
            <span className="chart__hint">
              pela tolerância de cada plano — quem dá para aproveitar agora vem primeiro
            </span>
          </div>
          <FilterTools filters={filters} />
          <span className="tp-segmented pvr__show" role="radiogroup" aria-label="Carros da lista">
            <button type="button" role="radio" aria-checked={show === 'all'} className={`tp-segmented__item${show === 'all' ? ' is-active' : ''}`} onClick={() => setShow('all')}>
              Toda a faixa
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={show === 'seize'}
              className={`tp-segmented__item${show === 'seize' ? ' is-active' : ''}`}
              title="Na faixa e já parados, ou com OS corretiva ou evento aberto, sem preventiva em andamento"
              onClick={() => setShow('seize')}
            >
              Aproveitar agora
            </button>
          </span>
          <ExportButtons build={report} disabled={query.isPending || sorted.length === 0} />
        </div>

        {query.isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : query.isError ? (
          <p className="tp-table__empty-row">Não deu para carregar a lista agora. Ela tenta de novo sozinha em instantes.</p>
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
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={COLUMNS}>Nenhum carro com esses filtros.</FilterEmpty>
                {pager.slice(sorted).map((r) => (
                  <tr key={r.vehicleId} className={r.seize ? 'pvr__row--seize' : undefined}>
                    <td className="is-strong">
                      <Link to={`/frota/${r.vehicleId}`} className="dtc__car">
                        <b><CarCode code={r.vehicleCode} prefix={r.ccoPrefix} /></b>
                      </Link>
                    </td>
                    <td>
                      {r.packageName}
                      <span className="pvr__sub">aos {formatNumber(r.triggerKm)} km</span>
                    </td>
                    <td>
                      <span className="pvr__band">
                        <span className={`tp-badge tp-badge--status ${preventiveRangeTone(r.band)}`}>{PREVENTIVE_RANGE_BAND_LABELS[r.band]}</span>
                        {r.seize && (
                          <span className="tp-badge tp-badge--status tp-badge--brand" title="O carro já está parado ou com OS/evento aberto, e não há preventiva em andamento: dá para aproveitar a parada">
                            {SEIZE}
                          </span>
                        )}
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
                          {canOpenOrders ? <Link to={`/os/${r.workOrder.id}`}>{r.workOrder.code}</Link> : <b>{r.workOrder.code}</b>}
                          <span className="pvr__sub">
                            {WORK_ORDER_TYPE_LABELS[r.workOrder.type]} · {WORK_ORDER_STATUS_LABELS[r.workOrder.status]}
                          </span>
                        </span>
                      )}
                      {r.event && (
                        <span className="pvr__open">
                          <button type="button" className="ev-codelink" title="Ver evento" onClick={() => onViewEvent(r.event!.id)}>
                            {r.event.code}
                          </button>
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
                  </tr>
                ))}
                {viewRows.length === 0 && !filters.active && (
                  <tr>
                    <td colSpan={COLUMNS} className="tp-table__empty-row">
                      {show === 'seize' ? 'Nenhum carro na faixa está parado agora.' : 'Nenhum carro na faixa da preventiva.'}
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
      </section>
    </>
  );
}
