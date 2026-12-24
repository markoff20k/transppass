import { useDeferredValue, useEffect, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowDownWideNarrow, Eye, Pencil, Plus } from 'lucide-react';
import {
  EVENT_BACKDATE_MAX_DAYS,
  eventDateFloor,
  FAST_TRACK_ENABLED,
  EVENT_ORIGIN_LABELS,
  EVENT_STATUS_LABELS,
  EventOrigin,
  EventStatus,
  eventEditScope,
  type CreateEventInput,
  type UpdateEventInput,
  type EventOnly,
  type EventsSummary,
  type FailureCatalogItem,
  type FailureEventSummary,
  type Paginated,
  type Vehicle,
  VEHICLE_TECHNOLOGY_LABELS,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatDateTime, toLocalInput } from '@/lib/format';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { VehiclePicker } from '@/components/ui/vehicle-picker';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { FailureCodePicker } from '@/components/failure-code/failure-code-picker';
import {
  EMPTY_FAILURE_CODE,
  toCodeFields,
  type FailureCodeValue,
} from '@/components/failure-code/failure-code.utils';
import { BrandLoader } from '@/components/brand/brand-loader';
import { useAuth } from '@/features/auth/use-auth';
import { Pager } from '@/components/ui/pager';
import { ActiveFilters } from '@/components/ui/active-filters';

/** Nome da coluna na dica de ordem do cartão. */
const EVENT_SORT_LABELS: Record<EventSort, string> = {
  code: 'evento',
  vehicleCode: 'carro',
  failureCode: 'código',
  origin: 'origem',
  status: 'estado',
  reportedAt: 'registro',
};
import { pagerOf, usePagerState } from '@/lib/pager';
import { SortTh, useSortState } from '@/components/ui/sort-th';
import type { EventSort } from '@app/shared';
import { useUiState } from '@/features/auth/use-ui-pref';
import { EventViewModal } from '@/components/events/event-view-modal';
import { PreventiveRangeList } from '@/components/events/preventive-range';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { eventStatusTone } from '@/components/events/event-status-tone';
import { OfficeStatusBadge } from '@/components/garage/office-status';
import { useOfficeStatus } from '@/components/garage/use-office-status';
import { CarCode } from '@/components/ui/car-code';
import { FleetGroupFilter } from '@/components/ui/fleet-group-filter';
import { groupQuery, useFleetGroupState } from '@/lib/fleet-group';
import { FailureFlags } from '@/components/ui/failure-flags';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import type { WidgetPeriod, WidgetPeriodPreset } from '@app/shared';
import { WidgetPeriodPicker, resolveWidgetPeriod } from '@/components/dashboard/widgets';
import { rangeLabel } from '@/lib/period';

/** Atalhos do filtro de data da tabela (o mesmo botão de período do Dashboard). */
const EVENT_DATE_PRESETS: WidgetPeriodPreset[] = ['today', 'yesterday', 'last7', 'last30', 'thisMonth', 'lastMonth'];
/** Três anos: cobre todo o histórico numa consulta. */
const EVENT_DATE_MAX_DAYS = 1100;

/**
 * RF-01/RF-02 — registro do evento pelo CCO.
 *
 * O PRD pede registro "em segundos, com o catálogo ajudando": escolher a falha
 * já traz causa provável, tempo estimado e as flags que vão dirigir a triagem,
 * então o CCO vê a consequência da classificação antes de enviar.
 */
export function EventsPage() {
  const [open, setOpen] = useState(false);
  // Evento aberto para correção no mesmo painel do registro.
  const [editing, setEditing] = useState<FailureEventSummary | null>(null);
  const { user } = useAuth();
  const canEdit = (event: FailureEventSummary) => {
    if (event.isImported) return false;
    const scope = eventEditScope(event, user?.role);
    return scope.text || scope.code || scope.reportedAt || scope.vehicle;
  };
  // Filtros por coluna, todos salvos na conta; o texto vai à API depois de uma pausa na digitação.
  // A mesma tela mostra os eventos ou as preventivas na tolerância (com os carros parados primeiro).
  const [view, setView] = useUiState<'events' | 'range'>('eventos.view', 'events');
  const [status, setStatus] = useUiState<EventStatus | ''>('eventos.status', '');
  const [code, setCode] = useUiState<string>('eventos.code', '');
  const [vehicle, setVehicle] = useUiState<string>('eventos.vehicle', '');
  const [failureCode, setFailureCode] = useUiState<string>('eventos.failureCode', '');
  const [failure, setFailure] = useUiState<string>('eventos.failure', '');
  const [origin, setOrigin] = useUiState<EventOrigin | ''>('eventos.origin', '');
  const [from, setFrom] = useUiState<string>('eventos.from', '');
  const [to, setTo] = useUiState<string>('eventos.to', '');
  const [wo, setWo] = useUiState<'' | 'with' | 'without'>('eventos.wo', '');
  // Recorte ligado pelos cartões do topo (aguardando triagem, segurança em aberto); a API usa a conta do cartão.
  const [only, setOnly] = useUiState<EventOnly | ''>('eventos.only', '');
  // Recorte da frota (lote, tecnologia, classe, fabricante · modelo), o mesmo painel dos cartões do
  // Dashboard; a API filtra antes de paginar.
  const [group, setGroup] = useFleetGroupState('eventos');
  const groupQs = groupQuery(group);

  // Vindo do "Top 10 falhas" do Dashboard: ?falha= ou ?codigo= com ?de=&ate= viram os filtros
  // da tabela (salvos na conta como os outros) e saem da URL; os demais filtros são limpos.
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    const falha = searchParams.get('falha');
    const codigo = searchParams.get('codigo');
    if (!falha && !codigo) return;
    setStatus('');
    setOnly('');
    setCode('');
    setVehicle('');
    setOrigin('');
    setWo('');
    setGroup(null);
    setFailure(falha ?? '');
    setFailureCode(codigo ?? '');
    setFrom(searchParams.get('de') ?? '');
    setTo(searchParams.get('ate') ?? '');
    setSearchParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // Evento aberto em diálogo, só para ler: o id fica na URL (?evento=) para o link reabrir o mesmo evento.
  const viewingId = searchParams.get('evento');
  const viewEvent = (id: string | null) =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id) next.set('evento', id);
        else next.delete('evento');
        return next;
      },
      { replace: true },
    );
  const codeQ = useDeferredValue(code.trim());
  const vehicleQ = useDeferredValue(vehicle.trim());
  // O evento com OS na planilha da Garagem diz o status da Garagem ("Pendente", "Serviço", "Bacalhau"),
  // o mesmo dos Últimos eventos do Dashboard; sem OS (ou OS antiga), fica a situação do evento.
  const office = useOfficeStatus();
  const officeOf = (workOrderId: string | null) => {
    const o = workOrderId ? office(workOrderId, '') : null;
    return o?.fromSheet ? o : null;
  };
  const failureCodeQ = useDeferredValue(failureCode.trim());
  const failureQ = useDeferredValue(failure.trim());
  const filterKey = [status, only, codeQ, vehicleQ, failureCodeQ, failureQ, origin, from, to, wo, groupQs].join(
    '|',
  );
  const anyFilter = filterKey.replace(/\|/g, '') !== '';
  const clearFilters = () => {
    setStatus('');
    setOnly('');
    setCode('');
    setVehicle('');
    setFailureCode('');
    setFailure('');
    setOrigin('');
    setFrom('');
    setTo('');
    setWo('');
    setGroup(null);
  };
  const qs = new URLSearchParams();
  if (only) qs.set('only', only);
  else if (status) qs.set('status', status);
  if (codeQ) qs.set('code', codeQ);
  // O servidor entende o prefixo do CCO digitado ("81759" é só o 759 do lote E8): a busca vai como foi escrita.
  if (vehicleQ) qs.set('vehicle', vehicleQ);
  if (failureCodeQ) qs.set('failureCode', failureCodeQ);
  if (failureQ) qs.set('failure', failureQ);
  if (origin) qs.set('origin', origin);
  if (from) qs.set('from', `${from}T00:00:00`);
  if (to) qs.set('to', `${to}T23:59:59.999`);
  if (wo) qs.set('workOrder', wo);
  // O recorte já vem pronto para a URL ("&lots=E8&technologies=DIESEL"); sem recorte, vazio.
  const filterQs = qs.toString() + (qs.toString() ? groupQs : groupQs.slice(1));

  usePageHeader({
    eyebrow: 'Operação',
    title: 'Eventos',
    description:
      view === 'range'
        ? 'Carros que já entraram na tolerância da preventiva; os parados vêm primeiro, para a preventiva ser feita junto.'
        : 'Registro de falhas com o catálogo ajudando — data e hora preenchidas e ajustáveis.',
    actions: (
      <>
        <div className="tp-segmented ev-view" role="radiogroup" aria-label="O que a tela mostra">
          <button
            type="button"
            role="radio"
            aria-checked={view === 'events'}
            className={`tp-segmented__item${view === 'events' ? ' is-active' : ''}`}
            onClick={() => setView('events')}
          >
            Eventos
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={view === 'range'}
            className={`tp-segmented__item${view === 'range' ? ' is-active' : ''}`}
            onClick={() => setView('range')}
          >
            Preventivas na tolerância
          </button>
        </div>
        <button
          type="button"
          className="tp-btn tp-btn--primary tp-btn--sm"
          onClick={() => setOpen(true)}
        >
          <Plus size={14} /> Registrar evento
        </button>
      </>
    ),
  });

  // A tabela vem paginada da API (são milhares de eventos); os números do topo contam a base inteira.
  // Ordenação pelo cabeçalho, salva na conta; o servidor ordena antes de paginar.
  const [sort, toggleSort, resetSort] = useSortState<EventSort>('eventos.sort', { key: 'reportedAt', dir: 'desc' }, { reportedAt: 'desc' });
  // A ordem também fica salva na conta: a dica do cartão diz a ordem de agora, nunca a padrão.
  const defaultSort = sort.key === 'reportedAt' && sort.dir === 'desc';
  const sortHint = defaultSort
    ? 'o mais recente primeiro'
    : sort.key === 'reportedAt'
      ? 'o mais antigo primeiro'
      : `ordenado por ${EVENT_SORT_LABELS[sort.key] ?? 'coluna'} (${sort.dir === 'asc' ? 'crescente' : 'decrescente'})`;
  const sortQs = `sort=${sort.key}&dir=${sort.dir}`;
  const paging = usePagerState('events', `${filterKey}|${sortQs}`);
  const events = useQuery({
    queryKey: ['events', 'list', paging.page, paging.pageSize, filterKey, sort.key, sort.dir],
    queryFn: () =>
      api.get<Paginated<FailureEventSummary>>(
        `/events?page=${paging.page}&perPage=${paging.pageSize}&${sortQs}${filterQs ? `&${filterQs}` : ''}`,
      ),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });
  const summary = useQuery({
    queryKey: ['events', 'summary'],
    queryFn: () => api.get<EventsSummary>('/events/summary'),
    refetchInterval: 30_000,
  });

  const rows = events.data?.data ?? [];
  const pager = pagerOf(paging, events.data?.meta.total ?? 0);
  const {
    registeredToday = 0,
    awaitingTriage = 0,
    safetyOpen = 0,
    deferred = 0,
  } = summary.data ?? {};
  // Os números do topo levam à tabela pelos filtros que ela já tem (salvos na conta): o dia de hoje
  // no campo de datas e o estado "Deferido". Clicar de novo limpa só o filtro que a peça ligou.
  const todayIso = toLocalInput(new Date()).slice(0, 10);
  const onlyToday = from === todayIso && to === todayIso;
  const toggleToday = () => {
    setFrom(onlyToday ? '' : todayIso);
    setTo(onlyToday ? '' : todayIso);
  };
  const onlyDeferred = status === EventStatus.DEFERRED && !only;
  // Os cartões de triagem e de segurança ligam um recorte próprio; ele e o filtro Estado não convivem.
  const toggleOnly = (key: EventOnly) => {
    setStatus('');
    setOnly(only === key ? '' : key);
  };
  const pickStatus = (next: EventStatus | '') => {
    setOnly('');
    setStatus(next);
  };
  // Data do registro: um campo só, que abre o painel de período. Sem data escolhida, a tabela traz todas:
  // o painel abre com "Todas as datas" marcada (o dia de hoje só situa o calendário) e é por ela que o filtro sai.
  // Um lado só também vale (o que os dois campos antigos e o endereço com `de` ou `ate` permitem): o campo
  // e o painel dizem "Desde" ou "Até", que é o que a consulta pede, e nunca um dia só.
  const dated = Boolean(from || to);
  const openEnded = Boolean(from) !== Boolean(to);
  const openLabel = (f: string, tt: string) => (f ? `Desde ${rangeLabel(f, f)}` : `Até ${rangeLabel(tt, tt)}`);
  const dateLabel = !dated ? 'Todas as datas' : openEnded ? openLabel(from, to) : undefined;
  const datePeriod: WidgetPeriod = dated ? { preset: 'custom', from: from || to, to: to || from } : { preset: 'today' };
  const pickDates = (p: WidgetPeriod) => {
    const r = resolveWidgetPeriod(p);
    setFrom(r.from);
    setTo(r.to);
  };

  return (
    <>
      {view === 'range' ? (
        <PreventiveRangeList onViewEvent={viewEvent} />
      ) : (
        <>
          <KpiRow label="Indicadores dos eventos" loading={summary.isPending}>
            <Kpi
              name="Registrados hoje"
              value={summary.data ? registeredToday : null}
              reading="pelo CCO, socorro e oficina"
              action={registeredToday > 0 || onlyToday ? { label: 'Ver os eventos de hoje', short: 'Ver', onClick: toggleToday } : undefined}
              selected={registeredToday > 0 || onlyToday ? onlyToday : undefined}
            />
            <Kpi
              name="Aguardando triagem"
              value={summary.data ? awaitingTriage : null}
              reading="SLA de decisão correndo"
              status={summary.data && awaitingTriage === 0 && only !== 'awaitingTriage' ? { label: 'Nenhum aguardando', good: true } : undefined}
              action={awaitingTriage > 0 || only === 'awaitingTriage' ? { label: 'Ver os que aguardam', short: 'Ver', onClick: () => toggleOnly('awaitingTriage') } : undefined}
              selected={awaitingTriage > 0 || only === 'awaitingTriage' ? only === 'awaitingTriage' : undefined}
            />
            <Kpi
              name="Segurança em aberto"
              value={summary.data ? safetyOpen : null}
              tone="danger"
              reading="não voltam à linha"
              readingExtra=" nem podem ser deferidos"
              status={summary.data && safetyOpen === 0 && only !== 'safetyOpen' ? { label: 'Nenhum em aberto', good: true } : undefined}
              action={safetyOpen > 0 || only === 'safetyOpen' ? { label: 'Ver as falhas de segurança', short: 'Ver', onClick: () => toggleOnly('safetyOpen') } : undefined}
              selected={safetyOpen > 0 || only === 'safetyOpen' ? only === 'safetyOpen' : undefined}
            />
            <Kpi
              name="Deferidos"
              value={summary.data ? deferred : null}
              reading="seguem rodando"
              readingExtra=", com a ficha aberta na Garagem"
              action={deferred > 0 || onlyDeferred ? { label: 'Ver os deferidos', short: 'Ver', onClick: () => pickStatus(onlyDeferred ? '' : EventStatus.DEFERRED) } : undefined}
              selected={deferred > 0 || onlyDeferred ? onlyDeferred : undefined}
            />
          </KpiRow>

          <CollapsibleCard
            id="eventos.lista"
            className="tp-card wo-ccard"
            label="Eventos"
            head={
              <>
              <div>
                <h3>Eventos</h3>
                <span className="chart__hint">
                  {sortHint}
                </span>
              </div>
              {/* tp-filter-tools: no celular o filtro da frota, o "Limpar filtros" e a contagem quebram linha. */}
              <div className="tp-card__tools tp-filter-tools">
                <FleetGroupFilter value={group} onChange={setGroup} />
                {!defaultSort && (
                  <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={resetSort}>
                    <ArrowDownWideNarrow size={14} aria-hidden /> Mais recentes primeiro
                  </button>
                )}
                <ActiveFilters
                  on={anyFilter}
                  shown={pager.total}
                  unit={pager.total === 1 ? 'evento' : 'eventos'}
                  onClear={clearFilters}
                  className="tp-muted tp-filter-tools"
                />
              </div>
              </>
            }
          >
            {events.isPending ? (
              <BrandLoader size={44} label="Carregando" />
            ) : events.isError && !events.data ? (
              <QueryError onRetry={() => void events.refetch()} busy={events.isFetching} />
            ) : (
              <div className="tp-table-wrap">
                <table className="tp-table tp-table--filters tp-table--pin-action tbl-events">
                  <thead>
                    <tr>
                      <SortTh col="code" sort={sort} onSort={toggleSort}>Evento</SortTh>
                      <SortTh col="vehicleCode" sort={sort} onSort={toggleSort}>Carro</SortTh>
                      <th>Falha</th>
                      <SortTh col="failureCode" sort={sort} onSort={toggleSort}>Código</SortTh>
                      <SortTh col="origin" sort={sort} onSort={toggleSort}>Origem</SortTh>
                      <SortTh col="status" sort={sort} onSort={toggleSort}>Estado</SortTh>
                      <SortTh col="reportedAt" sort={sort} onSort={toggleSort}>Registrado</SortTh>
                      <th>OS</th>
                      <th className="is-action" aria-label="Ações" />
                    </tr>
                    {/* Filtros por coluna: um controle embaixo de cada título, salvos na conta. */}
                    <tr className="tp-table__filters">
                      <th>
                        <input
                          type="text"
                          className="tp-input"
                          value={code}
                          onChange={(e) => setCode(e.target.value)}
                          placeholder="EV-…"
                          aria-label="Filtrar por evento"
                        />
                      </th>
                      <th>
                        <input
                          type="text"
                          className="tp-input"
                          value={vehicle}
                          onChange={(e) => setVehicle(e.target.value)}
                          placeholder="Carro"
                          aria-label="Filtrar por carro"
                        />
                      </th>
                      <th>
                        <input
                          type="text"
                          className="tp-input"
                          value={failure}
                          onChange={(e) => setFailure(e.target.value)}
                          placeholder="Descrição"
                          aria-label="Filtrar por falha"
                        />
                      </th>
                      <th>
                        <input
                          type="text"
                          className="tp-input"
                          value={failureCode}
                          onChange={(e) => setFailureCode(e.target.value)}
                          placeholder="NR-031…"
                          aria-label="Filtrar por código"
                        />
                      </th>
                      <th>
                        <select
                          className="tp-select"
                          value={origin}
                          onChange={(e) => setOrigin(e.target.value as EventOrigin | '')}
                          aria-label="Filtrar por origem"
                        >
                          <option value="">Todas</option>
                          {Object.entries(EVENT_ORIGIN_LABELS).map(([value, label]) => (
                            <option key={value} value={value}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </th>
                      <th>
                        <select
                          className="tp-select"
                          value={status}
                          onChange={(e) => pickStatus(e.target.value as EventStatus | '')}
                          aria-label="Filtrar por estado"
                        >
                          <option value="">Todos</option>
                          {Object.entries(EVENT_STATUS_LABELS).map(([value, label]) => (
                            <option key={value} value={value}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </th>
                      <th>
                        <span className="ev-dates">
                          <WidgetPeriodPicker
                            value={datePeriod}
                            onChange={pickDates}
                            label={dateLabel}
                            title={!dated ? 'Filtrar pela data do registro' : dateLabel}
                            presetIds={EVENT_DATE_PRESETS}
                            maxDays={EVENT_DATE_MAX_DAYS}
                            tooLong="No máximo três anos por consulta."
                            noCompare
                            panelTitle="Data do registro"
                            allOption={{
                              label: 'Todas as datas',
                              hint: 'sem filtro de data',
                              active: !dated,
                              onChoose: () => {
                                setFrom('');
                                setTo('');
                              },
                            }}
                            openEnded={{
                              from,
                              to,
                              label: openLabel,
                              onChoose: (f, tt) => {
                                setFrom(f);
                                setTo(tt);
                              },
                            }}
                          />
                        </span>
                      </th>
                      <th>
                        <select
                          className="tp-select"
                          value={wo}
                          onChange={(e) => setWo(e.target.value as '' | 'with' | 'without')}
                          aria-label="Filtrar por OS"
                        >
                          <option value="">Todas</option>
                          <option value="with">Com OS</option>
                          <option value="without">Sem OS</option>
                        </select>
                      </th>
                      <th className="is-action" />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.length === 0 && (
                      <tr>
                        <td colSpan={9}>
                          {anyFilter ? (
                            <EmptyState title="Nenhum evento com esses filtros" hint="Limpe os filtros para ver todos os eventos." />
                          ) : (
                            <EmptyState title="Nenhum evento registrado" hint="Registre o primeiro pelo botão Registrar evento, no alto da tela." />
                          )}
                        </td>
                      </tr>
                    )}
                    {rows.map((event) => (
                      <tr key={event.id}>
                        <td className="is-strong">
                          <button
                            type="button"
                            className="ev-codelink tp-ref"
                            onClick={() => viewEvent(event.id)}
                            title="Ver evento"
                          >
                            {event.code}
                          </button>
                        </td>
                        <td className="ev-car">
                          {/* Prefixo do CCO numa linha (o lote já vem nele) e modelo · tecnologia na segunda, no máximo. */}
                          <CarCode code={event.vehicleCode} />
                          {(() => {
                            // O separador vai preso ao termo seguinte: a linha quebra antes do "·", nunca depois dele.
                            const parts = [event.vehicleModel, VEHICLE_TECHNOLOGY_LABELS[event.vehicleTechnology]].filter(Boolean);
                            return (
                              <span className="ev-car__sub">
                                {parts.flatMap((part, i) => [i > 0 ? ' ' : null, <span key={part} className="ev-car__part">{i > 0 ? `· ${part}` : part}</span>])}
                              </span>
                            );
                          })()}
                        </td>
                        <td className="is-wrap">
                          {event.failureLabel ??
                            event.catalog?.description ??
                            event.reportedDescription ??
                            '—'}
                          <FailureFlags safety={event.flags.isSafety} />
                        </td>
                        <td>
                          {event.failureCode ? (
                            <code className="tp-code">{event.failureCode}</code>
                          ) : (
                            <span className="tp-muted">—</span>
                          )}
                        </td>
                        <td className="tp-muted">{EVENT_ORIGIN_LABELS[event.origin]}</td>
                        <td>
                          {officeOf(event.workOrderId) ? (
                            <OfficeStatusBadge of={officeOf(event.workOrderId)!} title={event.workOrderCode ?? undefined} />
                          ) : (
                            <span className={`tp-badge tp-badge--status ${eventStatusTone(event.status)}`}>
                              {EVENT_STATUS_LABELS[event.status]}
                            </span>
                          )}
                        </td>
                        <td className="tp-muted">
                          {formatDateTime(event.reportedAt)}
                          {event.reporterRegistration && <span className="ev-re">RE {event.reporterRegistration}</span>}
                        </td>
                        <td>
                          {event.workOrderId ? (
                            <Link to={`/os/${event.workOrderId}`} className="tp-ref">{event.workOrderCode}</Link>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="is-action">
                          <span className="ev-actions">
                            <button
                              type="button"
                              className="tp-btn tp-btn--ghost tp-btn--sm"
                              onClick={() => viewEvent(event.id)}
                              aria-label="Ver evento"
                              title="Ver evento"
                            >
                              <Eye size={15} aria-hidden />
                            </button>
                            {canEdit(event) && (
                              <button
                                type="button"
                                className="tp-btn tp-btn--ghost tp-btn--sm"
                                onClick={() => setEditing(event)}
                                aria-label={`Editar o evento ${event.code}`}
                                title="Editar evento"
                              >
                                <Pencil size={15} aria-hidden />
                              </button>
                            )}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <Pager pager={pager} label="eventos" />
              </div>
            )}
          </CollapsibleCard>
        </>
      )}

      <EventViewModal
        eventId={viewingId}
        seed={rows.find((r) => r.id === viewingId)}
        onClose={() => viewEvent(null)}
        canEdit={canEdit}
        onEdit={(event) => {
          // O painel de edição não abre por cima do diálogo: um Esc fecharia os dois.
          viewEvent(null);
          setEditing(event);
        }}
      />

      <EventFormDrawer
        open={open || Boolean(editing)}
        event={editing}
        onClose={() => {
          setOpen(false);
          setEditing(null);
        }}
        onSaved={() => {
          setOpen(false);
          setEditing(null);
        }}
      />
    </>
  );
}

/**
 * Registro e correção do evento no mesmo painel. Com `event`, abre preenchido
 * com o que foi gravado e envia só o que mudou; o que o estado do evento já não
 * deixa mudar (eventEditScope, a mesma regra da API) fica apagado com o motivo.
 */
export function EventFormDrawer({
  open,
  event,
  onClose,
  onSaved,
}: {
  open: boolean;
  event?: FailureEventSummary | null;
  onClose: () => void;
  onSaved: (saved: FailureEventSummary) => void;
}) {
  const queryClient = useQueryClient();
  const [vehicleId, setVehicleId] = useState('');
  const [catalogItemId, setCatalogItemId] = useState('');
  const [code, setCode] = useState<FailureCodeValue>(EMPTY_FAILURE_CODE);
  const [description, setDescription] = useState('');
  const [lineCode, setLineCode] = useState('');
  const [location, setLocation] = useState('');
  const [origin, setOrigin] = useState<EventOrigin>(EventOrigin.CCO);
  // Item 12: RE de quem registra, preenchido com a matrícula do cadastro.
  const { user } = useAuth();
  const [registration, setRegistration] = useState(user?.registration ?? '');
  // Item 13: data e hora do evento, preenchidas com o agora a cada abertura e editáveis.
  const [occurredAt, setOccurredAt] = useState(() => toLocalInput(new Date()));
  // Na correção, o formulário parte do evento; de volta ao registro, parte do zero.
  const seededFrom = useRef<string | null>(null);
  useEffect(() => {
    if (!open) return;
    if (event) {
      seededFrom.current = event.id;
      setVehicleId(event.vehicleId);
      setCatalogItemId(event.catalogItemId ?? '');
      setCode({
        failureModeCode: event.failureModeCode ?? '',
        subsystemCode: event.subsystemCode ?? '',
        position: event.position ?? '',
      });
      setDescription(event.reportedDescription ?? '');
      setLineCode(event.lineCode ?? '');
      setLocation(event.locationDescription ?? '');
      setOrigin(event.origin);
      setRegistration(event.reporterRegistration ?? '');
      setOccurredAt(toLocalInput(new Date(event.reportedAt)));
      return;
    }
    if (seededFrom.current) {
      seededFrom.current = null;
      setVehicleId('');
      setCatalogItemId('');
      setCode(EMPTY_FAILURE_CODE);
      setDescription('');
      setLineCode('');
      setLocation('');
      setOrigin(EventOrigin.CCO);
      setRegistration('');
    }
    setOccurredAt(toLocalInput(new Date()));
    setRegistration((r) => r || user?.registration || '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, event?.id, user?.registration]);

  const scope = event ? eventEditScope(event, user?.role) : null;
  const originalAt = event ? toLocalInput(new Date(event.reportedAt)) : null;
  const occurredChanged = !event || occurredAt !== originalAt;
  const occurred = occurredAt ? new Date(occurredAt) : null;
  // A janela conta de agora, como no registro (o evento mais antigo fica onde está), e na
  // correção não passa do que já aconteceu (triagem, rua, OS) — a mesma regra da API.
  const floor = eventDateFloor(event?.reportedAt);
  const ceilings: [string | null | undefined, string][] = event
    ? [
        [event.triage?.decidedAt, 'Não pode ficar depois da triagem'],
        [event.fieldService?.dispatchedAt, 'Não pode ficar depois do atendimento na rua'],
        [event.workOrderOpenedAt, 'Não pode ficar depois da abertura da OS'],
        [event.closedAt, 'Não pode ficar depois do encerramento'],
      ]
    : [];
  const lateBy = occurred ? ceilings.find(([at]) => at && occurred.getTime() > new Date(at).getTime()) : undefined;
  const occurredError = !occurred || Number.isNaN(occurred.getTime())
    ? 'Informe a data e a hora'
    : !occurredChanged
      ? null
      : occurred.getTime() > Date.now() + 5 * 60_000
        ? 'A data e a hora não podem estar no futuro'
        : occurred.getTime() < floor
          ? `Pode voltar no máximo ${EVENT_BACKDATE_MAX_DAYS} dias`
          : lateBy
            ? lateBy[1]
            : null;

  const vehicles = useQuery({
    queryKey: ['vehicles', 'select'],
    queryFn: () => api.get<Paginated<Vehicle>>('/vehicles?perPage=500'),
    enabled: open,
  });

  const catalog = useQuery({
    queryKey: ['catalog', 'items', 'select'],
    queryFn: () => api.get<Paginated<FailureCatalogItem>>('/catalog/items?perPage=100'),
    enabled: open,
  });

  const selected = (catalog.data?.data ?? []).find((i) => i.id === catalogItemId);
  // Na correção, o que está travado não cobra preenchimento (evento antigo sem RE ou sem código).
  const req = useRequired([
    { id: 'ev-re', label: 'RE do colaborador', ok: Boolean(registration.trim()) || Boolean(event && !event.reporterRegistration) },
    { id: 'ev-when', label: 'Data e hora', ok: !occurredError },
    { id: 'ev-vehicle', label: 'Carro', ok: Boolean(vehicleId) },
    { id: 'ev-search', label: 'O que aconteceu', ok: Boolean(code.subsystemCode && code.failureModeCode) || Boolean(scope && !scope.code) },
  ]);

  // Só o que mudou vai para a API; texto vazio limpa o campo.
  const diff: UpdateEventInput = {};
  if (event) {
    const text = (value: string, stored: string | null) => (value.trim() !== (stored ?? '') ? value.trim() || null : undefined);
    if (vehicleId !== event.vehicleId) diff.vehicleId = vehicleId;
    if ((catalogItemId || null) !== event.catalogItemId) diff.catalogItemId = catalogItemId || null;
    if (code.failureModeCode && code.failureModeCode !== (event.failureModeCode ?? '')) diff.failureModeCode = code.failureModeCode;
    if (code.subsystemCode && code.subsystemCode !== (event.subsystemCode ?? '')) diff.subsystemCode = code.subsystemCode;
    if (code.position !== (event.position ?? '')) diff.position = code.position || null;
    // Com outro atalho, o código vai inteiro: sem ele, a API tomaria o código do atalho,
    // e não o que está na tela (o atalho trocado e o código posto de volta à mão).
    if ('catalogItemId' in diff && code.failureModeCode && code.subsystemCode) {
      diff.failureModeCode = code.failureModeCode;
      diff.subsystemCode = code.subsystemCode;
      diff.position = code.position || null;
    }
    const desc = text(description, event.reportedDescription);
    if (desc !== undefined) diff.reportedDescription = desc;
    const line = text(lineCode, event.lineCode);
    if (line !== undefined) diff.lineCode = line;
    const loc = text(location, event.locationDescription);
    if (loc !== undefined) diff.locationDescription = loc;
    if (origin !== event.origin) diff.origin = origin;
    if (registration.trim() && registration.trim() !== (event.reporterRegistration ?? '')) diff.reporterRegistration = registration.trim();
    if (occurredChanged && occurred) diff.reportedAt = occurred;
  }
  const dirty = !event || Object.keys(diff).length > 0;

  // O atalho pré-preenche o código composto; a pessoa pode ajustar depois.
  const pickShortcut = (id: string) => {
    setCatalogItemId(id);
    const item = (catalog.data?.data ?? []).find((i) => i.id === id);
    if (item?.failureModeCode && item.subsystemCode)
      setCode({
        failureModeCode: item.failureModeCode,
        subsystemCode: item.subsystemCode,
        position: '',
      });
  };

  const mutation = useMutation({
    meta: {
      success: (d: unknown) => {
        const saved = (d as { code?: string } | undefined)?.code ?? '';
        return event ? `Evento ${saved} atualizado` : `Evento ${saved} registrado — segue para a triagem`;
      },
    },
    mutationFn: (body: CreateEventInput | UpdateEventInput) =>
      event
        ? api.patch<FailureEventSummary>(`/events/${event.id}`, body)
        : api.post<FailureEventSummary>('/events', body),
    onSuccess: (saved) => {
      if (!event) {
        setVehicleId('');
        setCatalogItemId('');
        setCode(EMPTY_FAILURE_CODE);
        setDescription('');
        setLineCode('');
        setLocation('');
        setOccurredAt(toLocalInput(new Date()));
      }
      void queryClient.invalidateQueries({ queryKey: ['events'] });
      void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      // A correção pode mexer na criticidade da fila e no texto do S01 da OS.
      if (event) {
        void queryClient.invalidateQueries({ queryKey: ['queue'] });
        void queryClient.invalidateQueries({ queryKey: ['work-orders'] });
        void queryClient.invalidateQueries({ queryKey: ['work-order'] });
      }
      onSaved(saved);
    },
  });

  const lockHint = (group: 'text' | 'code' | 'reportedAt' | 'vehicle') =>
    scope && !scope[group] ? <span className="tp-help">{scope.reasons[group]}</span> : null;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      eyebrow={event ? event.code : 'Novo evento'}
      title={event ? 'Editar evento' : 'Registrar evento'}
      description={
        event
          ? 'Corrija o que foi registrado. A fila e o serviço da OS acompanham a mudança do código.'
          : 'Data e hora vêm preenchidas e podem ser ajustadas. A falha do catálogo dirige a triagem.'
      }
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || !dirty || mutation.isPending}
            onClick={() => {
              if (event) {
                mutation.mutate(diff);
                return;
              }
              mutation.mutate({
                vehicleId,
                catalogItemId: catalogItemId || undefined,
                ...toCodeFields(code),
                reportedDescription: description || undefined,
                origin,
                lineCode: lineCode || undefined,
                locationDescription: location || undefined,
                reporterRegistration: registration.trim(),
                reportedAt: occurred ?? undefined,
              });
            }}
          >
            {event
              ? mutation.isPending ? 'Salvando…' : 'Salvar alterações'
              : mutation.isPending ? 'Registrando…' : 'Registrar evento'}
          </button>
        </>
      }
    >
      <div className="tp-facts">
        <div className="tp-field" {...req.mark('ev-re')}>
          <label className="tp-label" htmlFor="ev-re">
            RE do colaborador <span className="tp-label__required">obrigatório</span>
          </label>
          <input
            id="ev-re"
            className="tp-input"
            value={registration}
            onChange={(e) => setRegistration(e.target.value)}
            maxLength={32}
            inputMode="numeric"
            autoComplete="off"
            disabled={scope ? !scope.text : false}
          />
          {lockHint('text') ?? <span className="tp-help">Registro de quem está registrando o evento.</span>}
        </div>
        <div className="tp-field" {...req.mark('ev-when')}>
          <label className="tp-label" htmlFor="ev-when">
            Data e hora do evento <span className="tp-label__required">obrigatório</span>
          </label>
          <input
            id="ev-when"
            type="datetime-local"
            className="tp-input"
            value={occurredAt}
            max={toLocalInput(new Date())}
            onChange={(e) => setOccurredAt(e.target.value)}
            disabled={scope ? !scope.reportedAt : false}
          />
          {occurredError ? (
            <span className="tp-error">{occurredError}</span>
          ) : (
            lockHint('reportedAt') ?? (
              <span className="tp-help">{event ? 'A data informada no registro.' : 'Preenchida com a hora do registro.'}</span>
            )
          )}
        </div>
      </div>

      <div className="tp-field" {...req.mark('ev-vehicle')}>
        <label className="tp-label" htmlFor="ev-vehicle">
          Carro <span className="tp-label__required">obrigatório</span>
        </label>
        <VehiclePicker
          id="ev-vehicle"
          value={vehicleId}
          onChange={setVehicleId}
          vehicles={vehicles.data?.data ?? []}
          disabled={scope ? !scope.vehicle : false}
        />
        {lockHint('vehicle')}
      </div>

      {/* Código e atalho do catálogo travam juntos: um fieldset desabilita todos os controles de dentro. */}
      <fieldset className="ev-lock" disabled={scope ? !scope.code : false}>
        <FailureCodePicker
          value={code}
          onChange={setCode}
          catalogFlags={selected ?? null}
          idPrefix="ev"
          missing={req.isMissing('ev-search')}
        />
        {lockHint('code')}

        <div className="tp-field">
          <label className="tp-label" htmlFor="ev-cat">
            Item do catálogo <span className="tp-label__hint">opcional — traz causa provável e tempo de reparo</span>
          </label>
          <select
            id="ev-cat"
            className="tp-select"
            value={catalogItemId}
            onChange={(e) => pickShortcut(e.target.value)}
          >
            <option value="">Nenhum</option>
            {(catalog.data?.data ?? []).map((item) => (
              <option key={item.id} value={item.id}>
                {item.code} — {item.description}
              </option>
            ))}
          </select>
        </div>
      </fieldset>

      {selected && (
        <div className="tp-stack">
          <h3>O que o catálogo sabe</h3>
          <dl className="tp-facts">
            <div className="is-full">
              <dt>Causa provável</dt>
              <dd>{selected.probableCause ?? '—'}</dd>
            </div>
            <div>
              <dt>Reparo estimado</dt>
              <dd>
                {selected.estimatedRepairMinutes ? `${selected.estimatedRepairMinutes} min` : '—'}
              </dd>
            </div>
            <div>
              <dt>Resolve em campo</dt>
              <dd>
                {selected.fieldResolutionRate === null
                  ? 'sem histórico'
                  : `${(selected.fieldResolutionRate * 100).toFixed(0)}% em ${selected.fieldResolutionSamples}`}
              </dd>
            </div>
          </dl>
          {selected.isSafety && (
            <div className="tp-alert tp-alert--danger">
              Falha de segurança: bloqueia retorno à linha e deferimento.
            </div>
          )}
          {selected.isFastTrack && FAST_TRACK_ENABLED && (
            <div className="tp-alert tp-alert--info">
              Fast-track: ao recolher, a OS e a priorização são geradas pelo sistema.
            </div>
          )}
        </div>
      )}

      <fieldset className="ev-lock" disabled={scope ? !scope.text : false}>
        <div className="tp-field">
          <label className="tp-label" htmlFor="ev-desc">
            Observação <span className="tp-label__hint">texto livre, não entra no código</span>
          </label>
          <textarea
            id="ev-desc"
            className="tp-textarea"
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        <div className="tp-facts">
          <div className="tp-field">
            <label className="tp-label" htmlFor="ev-line">
              Linha
            </label>
            <input
              id="ev-line"
              className="tp-input"
              value={lineCode}
              onChange={(e) => setLineCode(e.target.value)}
            />
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="ev-origin">
              Origem
            </label>
            <select
              id="ev-origin"
              className="tp-select"
              value={origin}
              onChange={(e) => setOrigin(e.target.value as EventOrigin)}
            >
              {Object.entries(EVENT_ORIGIN_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div className="tp-field is-full">
            <label className="tp-label" htmlFor="ev-loc">
              Local
            </label>
            <input
              id="ev-loc"
              className="tp-input"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
            />
          </div>
        </div>
        {lockHint('text')}
      </fieldset>
    </Drawer>
  );
}
