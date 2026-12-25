import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import {
  DEFAULT_REPLACEMENT_WINDOW_MINUTES,
  DEMAND_STATUS_LABELS,
  ReplacementDemandStatus,
  VEHICLE_TECHNOLOGY_LABELS,
  type CreateDemandInput,
  type DemandRow,
  type ExpectedReturnRow,
  type OperatorCandidate,
  type Paginated,
  type ReserveCandidate,
  type Vehicle,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDateTime, formatMinutes } from '@/lib/format';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { SearchSelect } from '@/components/ui/search-select';
import { VehiclePicker } from '@/components/ui/vehicle-picker';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { OfficeStatusBadge } from '@/components/garage/office-status';
import { useOfficeStatus } from '@/components/garage/use-office-status';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';

type DemandSort = 'line' | 'vehicle' | 'window' | 'status' | 'reserve' | 'titularReturn';
type ReturnSort = 'vehicle' | 'workOrder' | 'status' | 'estimate' | 'minutes';

type Panel = { kind: 'closed' } | { kind: 'create'; originVehicleId?: string } | { kind: 'demand'; id: string };

/**
 * E6 — Plantão (RF-29 a RF-31).
 *
 * Quem cobre a rua precisa de três coisas: a janela em contagem, um operador
 * habilitado na tecnologia do carro, e a previsão de retorno do titular —
 * que chega sozinha da OS, sem telefone (RN-16).
 */
export function OperationsPage() {
  const queryClient = useQueryClient();
  const carLabel = useCarLabel();
  const [panel, setPanel] = useState<Panel>({ kind: 'closed' });
  const [, tick] = useState(0);

  // A janela conta em tela: um re-render por segundo basta.
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  usePageHeader({
    eyebrow: 'Operação',
    title: 'Plantão',
    description: 'Janela em contagem, reserva habilitada na tecnologia do carro, previsão de retorno ao vivo.',
    actions: (
      <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={() => setPanel({ kind: 'create' })}>
        <Plus size={14} /> Demanda de reposição
      </button>
    ),
  });

  const demands = useQuery({ queryKey: ['operations', 'demands'], queryFn: () => api.get<DemandRow[]>('/operations/demands?active=true'), refetchInterval: 15_000 });
  const returns = useQuery({ queryKey: ['operations', 'returns'], queryFn: () => api.get<ExpectedReturnRow[]>('/operations/returns'), refetchInterval: 30_000 });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['operations'] });
    void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };

  // Estado com os nomes da Garagem (Pendente, Serviço, Aguardando, Bacalhau): a mesma palavra nas duas telas.
  const office = useOfficeStatus();
  const rows = demands.data ?? [];
  const open = rows.filter((d) => d.status === ReplacementDemandStatus.OPEN);
  const onStreet = rows.filter((d) => d.assignment && !d.assignment.returnedAt);
  const missed = rows.filter((d) => d.status === ReplacementDemandStatus.MISSED).length;

  // Filtros por coluna, salvos na conta: os números do topo contam tudo, cada tabela só o que passa.
  const filters = useTableFilters('operacao-demandas', rows, [
    { key: 'line', kind: 'text', label: 'linha', get: (d) => d.lineCode, placeholder: 'Linha' },
    { key: 'vehicle', kind: 'text', label: 'carro titular', get: (d) => `${d.originVehicleCode ?? ''} ${carLabel(d.originVehicleCode)} ${d.originReason ?? ''}`, placeholder: 'Prefixo, motivo' },
    { key: 'window', kind: 'select', label: 'janela', get: windowLabel, options: WINDOW_LABELS, all: 'Todas' },
    { key: 'status', kind: 'select', label: 'estado', get: (d) => DEMAND_STATUS_LABELS[d.status] },
    { key: 'reserve', kind: 'text', label: 'reserva', get: (d) => (d.assignment ? `${d.assignment.vehicleCode} ${carLabel(d.assignment.vehicleCode)} ${d.assignment.operatorName}${d.assignment.returnedAt ? ' recolhida' : ''}` : ''), placeholder: 'Carro, operador' },
    { key: 'titularReturn', kind: 'text', label: 'retorno do titular', get: (d) => (d.titularReturn ? `${formatDateTime(d.titularReturn.estimatedCompletionAt)} ${office(d.titularReturn.workOrderId, d.titularReturn.status).label}` : ''), placeholder: 'dd/mm, estado' },
  ], { car: (d) => d.originVehicleCode });
  const returnFilters = useTableFilters('operacao-retornos', returns.data ?? [], [
    { key: 'vehicle', kind: 'text', label: 'carro', get: (r) => `${r.vehicleCode} ${carLabel(r.vehicleCode)} ${r.vehiclePlate}`, placeholder: 'Prefixo, placa' },
    { key: 'workOrder', kind: 'text', label: 'OS', get: (r) => r.workOrderCode, placeholder: 'OS' },
    { key: 'status', kind: 'select', label: 'estado', get: (r) => office(r.workOrderId, r.status).label },
    { key: 'estimate', kind: 'text', label: 'previsão', get: (r) => formatDateTime(r.estimatedCompletionAt), placeholder: 'dd/mm' },
    { key: 'minutes', kind: 'number', label: 'minutos até o retorno', get: (r) => r.minutesToReturn, placeholder: '<60 min' },
    { key: 'cover', kind: 'select', label: 'cobertura', get: (r) => (r.coveredByDemandId ? COVERED : UNCOVERED), options: [COVERED, UNCOVERED], all: 'Todas', renamed: COVER_RENAMED },
  ], { car: (r) => r.vehicleCode });

  const [sort, toggleSort] = useSortState<DemandSort>('operacao-demandas.sort', { key: 'window', dir: 'desc' }, { window: 'desc', titularReturn: 'desc' });
  const sortedRows = useSortedRows(filters.rows, sort, {
    line: (d) => d.lineCode,
    vehicle: (d) => (d.originVehicleCode ? carLabel(d.originVehicleCode) : null),
    window: (d) => d.windowEndsAt,
    status: (d) => DEMAND_STATUS_LABELS[d.status],
    reserve: (d) => (d.assignment ? carLabel(d.assignment.vehicleCode) : null),
    titularReturn: (d) => d.titularReturn?.estimatedCompletionAt ?? null,
  });
  const [returnsSort, toggleReturnsSort] = useSortState<ReturnSort>('operacao-retornos.sort', { key: 'workOrder', dir: 'desc' }, { workOrder: 'desc', estimate: 'desc', minutes: 'desc' });
  const sortedReturns = useSortedRows(returnFilters.rows, returnsSort, {
    vehicle: (r) => carLabel(r.vehicleCode),
    workOrder: (r) => r.workOrderCode,
    status: (r) => office(r.workOrderId, r.status).label,
    estimate: (r) => r.estimatedCompletionAt,
    minutes: (r) => r.minutesToReturn,
  });
  const pager = usePager('operacao-demandas', filters.rows.length, `${filters.resetKey}|${sort.key}:${sort.dir}`);
  const returnsPager = usePager('operacao-retornos', returnFilters.rows.length, `${returnFilters.resetKey}|${returnsSort.key}:${returnsSort.dir}`);
  // Os números do topo levam à tabela de demandas: a peça liga o filtro da coluna Estado (salvo na conta); de novo, limpa.
  const statusFilter = filters.values.status ?? '';
  const byStatus = (s: ReplacementDemandStatus, n: number) => {
    const on = statusFilter === DEMAND_STATUS_LABELS[s];
    if (n === 0 && !on) return {};
    return {
      action: { label: n === 1 ? 'Ver a demanda' : `Ver as ${n.toLocaleString('pt-BR')} demandas`, short: 'Ver', onClick: () => (on ? filters.set('status', '') : filters.only('status', DEMAND_STATUS_LABELS[s])) },
      selected: on,
    };
  };
  return (
    <>
      <KpiRow label="Indicadores do plantão" loading={demands.isPending}>
        <Kpi
          name="Linhas descobertas"
          value={open.length}
          tone="warn"
          reading="demandas abertas"
          readingExtra=" com janela correndo"
          status={open.length === 0 && !byStatus(ReplacementDemandStatus.OPEN, 0).selected ? { label: 'Nenhuma descoberta', good: true } : undefined}
          {...byStatus(ReplacementDemandStatus.OPEN, open.length)}
        />
        <Kpi name="Reservas na rua" value={onStreet.length} reading="ainda não recolhidas" />
        <Kpi
          name="Janelas vencidas"
          value={missed}
          tone="pending"
          reading="sem reserva no prazo"
          status={missed === 0 && !byStatus(ReplacementDemandStatus.MISSED, 0).selected ? { label: 'Nenhuma vencida', good: true } : undefined}
          {...byStatus(ReplacementDemandStatus.MISSED, missed)}
        />
        <Kpi name="Retornos previstos" value={(returns.data ?? []).length} reading="carros com OS aberta" />
      </KpiRow>

      <CollapsibleCard
        id="plantao.demandas"
        className="tp-card wo-ccard"
        label="Demandas de reposição"
        head={
          <>
            <h3>Demandas de reposição</h3>
            <FilterTools filters={filters}>clique para designar reserva ou recolher</FilterTools>
          </>
        }
      >
        {demands.isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : demands.isError && !demands.data ? (
          <QueryError onRetry={() => void demands.refetch()} busy={demands.isFetching} />
        ) : rows.length === 0 ? (
          <EmptyState title="Nenhuma demanda ativa" hint="A rua está coberta. Uma linha descoberta entra aqui pelo botão Demanda de reposição." />
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters">
              <thead>
                <tr>
                  <SortTh col="line" sort={sort} onSort={toggleSort}>Linha</SortTh>
                  <SortTh col="vehicle" sort={sort} onSort={toggleSort}>Carro titular</SortTh>
                  <SortTh col="window" sort={sort} onSort={toggleSort}>Janela</SortTh>
                  <SortTh col="status" sort={sort} onSort={toggleSort}>Estado</SortTh>
                  <SortTh col="reserve" sort={sort} onSort={toggleSort}>Reserva</SortTh>
                  <SortTh col="titularReturn" sort={sort} onSort={toggleSort}>Retorno do titular</SortTh>
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={6}>Nenhuma demanda com esses filtros.</FilterEmpty>
                {pager.slice(sortedRows).map((d) => {
                  const left = Math.round((new Date(d.windowEndsAt).getTime() - Date.now()) / 1000);
                  const isOpen = d.status === ReplacementDemandStatus.OPEN;
                  return (
                    <tr key={d.id} className="is-clickable" onClick={() => setPanel({ kind: 'demand', id: d.id })} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && setPanel({ kind: 'demand', id: d.id })}>
                      <td className="is-strong">{d.lineCode}</td>
                      <td>
                        {d.originVehicleCode ? <CarCode code={d.originVehicleCode} /> : <span className="tp-muted">—</span>}
                        {d.originReason && <span className="tp-muted" style={{ marginLeft: 6 }}>{d.originReason}</span>}
                      </td>
                      <td>
                        {isOpen ? <Countdown seconds={left} /> : <span className="tp-muted">{formatDateTime(d.windowEndsAt)}</span>}
                      </td>
                      <td><span className={`tp-badge tp-badge--status ${demandBadge(d.status)}`}>{DEMAND_STATUS_LABELS[d.status]}</span></td>
                      <td>
                        {d.assignment ? (
                          <>
                            <CarCode code={d.assignment.vehicleCode} /> <span className="tp-muted">· {d.assignment.operatorName}</span>
                            {d.assignment.returnedAt && <span className="tp-badge" style={{ marginLeft: 6 }}>Recolhida</span>}
                          </>
                        ) : (
                          <span className="tp-muted">—</span>
                        )}
                      </td>
                      <td>
                        {d.titularReturn ? (
                          <span className={d.titularReturn.isOverdue ? 'tp-pending-text' : undefined}>
                            {formatDateTime(d.titularReturn.estimatedCompletionAt)}
                            <span className="tp-muted"> · {office(d.titularReturn.workOrderId, d.titularReturn.status).label}</span>
                          </span>
                        ) : (
                          <span className="tp-muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <Pager pager={pager} label="demandas" />
          </div>
        )}
      </CollapsibleCard>

      <CollapsibleCard
        id="plantao.retornos"
        className="tp-card wo-ccard"
        label="Retornos previstos ao vivo"
        head={
          <>
            <h3>Retornos previstos ao vivo</h3>
            <FilterTools filters={returnFilters}>previsão da OS, atualizada a cada mudança de fila ou de estimativa</FilterTools>
          </>
        }
      >
        {returns.isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : returns.isError && !returns.data ? (
          <QueryError onRetry={() => void returns.refetch()} busy={returns.isFetching} />
        ) : (returns.data ?? []).length === 0 ? (
          <EmptyState title="Nenhum carro com OS aberta" hint="Quando uma OS prender um carro, a previsão de retorno aparece aqui." />
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters">
              <thead>
                <tr>
                  <SortTh col="vehicle" sort={returnsSort} onSort={toggleReturnsSort}>Carro</SortTh>
                  <SortTh col="workOrder" sort={returnsSort} onSort={toggleReturnsSort}>OS</SortTh>
                  <SortTh col="status" sort={returnsSort} onSort={toggleReturnsSort}>Estado</SortTh>
                  <SortTh col="estimate" sort={returnsSort} onSort={toggleReturnsSort}>Previsão</SortTh>
                  <SortTh col="minutes" sort={returnsSort} onSort={toggleReturnsSort} className="is-num">Em</SortTh>
                  <th>Cobertura</th>
                </tr>
                <FilterRow filters={returnFilters} />
              </thead>
              <tbody>
                <FilterEmpty filters={returnFilters} colSpan={6}>Nenhum retorno com esses filtros.</FilterEmpty>
                {returnsPager.slice(sortedReturns).map((r) => (
                  <tr key={r.workOrderId} className={r.isOverdue ? 'is-pending' : undefined}>
                    <td className="is-strong"><CarCode code={r.vehicleCode} /></td>
                    <td><Link to={`/os/${r.workOrderId}`} className="tp-ref">{r.workOrderCode}</Link></td>
                    {/* O status da Garagem (Serviço, Pendente, Aguardando...), com as mesmas cores da planilha. */}
                    <td><OfficeStatusBadge of={office(r.workOrderId, r.status)} fallback={r.status} /></td>
                    <td className={r.isOverdue ? 'tp-pending-text' : undefined}>{formatDateTime(r.estimatedCompletionAt)}</td>
                    <td className={`is-num ${r.isOverdue ? 'tp-pending-text' : ''}`}>{r.minutesToReturn < 0 ? `−${formatMinutes(-r.minutesToReturn)}` : formatMinutes(r.minutesToReturn)}</td>
                    <td>
                      {r.coveredByDemandId ? (
                        <span className="tp-badge tp-badge--status tp-badge--success">{COVERED}</span>
                      ) : (
                        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setPanel({ kind: 'create', originVehicleId: r.vehicleId })}>
                          <Plus size={14} aria-hidden /> Solicitar reposição
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={returnsPager} label="retornos" />
          </div>
        )}
      </CollapsibleCard>

      <CreateDemandDrawer
        open={panel.kind === 'create'}
        originVehicleId={panel.kind === 'create' ? panel.originVehicleId : undefined}
        onClose={() => setPanel({ kind: 'closed' })}
        onCreated={(id) => {
          invalidate();
          setPanel({ kind: 'demand', id });
        }}
      />
      <DemandDrawer id={panel.kind === 'demand' ? panel.id : null} onClose={() => setPanel({ kind: 'closed' })} onChanged={invalidate} />
    </>
  );
}

const COVERED = 'Reserva na rua';
const UNCOVERED = 'Sem reserva';
/** Como a cobertura era escrita antes: o filtro que ficou salvo na conta com esse texto segue valendo. */
const COVER_RENAMED = { 'reserva na rua': COVERED, 'sem reserva': UNCOVERED };

/** Faixas da janela, com os mesmos cortes das cores da linha: o Plantão filtra pelo aperto, não pelo relógio. */
const WINDOW_LABELS = ['Vencida', 'Menos de 10 min', 'Mais de 10 min', 'Contagem encerrada'] as const;
function windowLabel(d: DemandRow): string {
  if (d.status !== ReplacementDemandStatus.OPEN) return WINDOW_LABELS[3];
  const left = Math.round((new Date(d.windowEndsAt).getTime() - Date.now()) / 1000);
  if (left < 0) return WINDOW_LABELS[0];
  return left < 10 * 60 ? WINDOW_LABELS[1] : WINDOW_LABELS[2];
}

function demandBadge(s: ReplacementDemandStatus): string {
  switch (s) {
    // Aberta espera alguém cobrir a linha: cinza (âmbar é peça).
    case ReplacementDemandStatus.OPEN:
      return '';
    case ReplacementDemandStatus.ASSIGNED:
      return 'tp-badge--info';
    case ReplacementDemandStatus.MET:
      return 'tp-badge--success';
    // Janela vencida pede ação (cobrir a linha), não é crítico: roxo.
    case ReplacementDemandStatus.MISSED:
      return 'tp-badge--pending';
    default:
      return '';
  }
}

/** Janela em contagem: mm:ss, roxo quando venceu. */
function Countdown({ seconds }: { seconds: number }) {
  const abs = Math.abs(seconds);
  const mm = String(Math.floor(abs / 60)).padStart(2, '0');
  const ss = String(abs % 60).padStart(2, '0');
  return (
    <span className={`countdown${seconds < 0 ? ' countdown--over' : seconds < 10 * 60 ? ' countdown--warn' : ''}`}>
      {seconds < 0 ? '−' : ''}
      {mm}:{ss}
    </span>
  );
}

function CreateDemandDrawer({ open, originVehicleId, onClose, onCreated }: { open: boolean; originVehicleId?: string; onClose: () => void; onCreated: (id: string) => void }) {
  const [lineCode, setLineCode] = useState('');
  const [vehicleId, setVehicleId] = useState(originVehicleId ?? '');
  const [windowMinutes, setWindowMinutes] = useState(String(DEFAULT_REPLACEMENT_WINDOW_MINUTES));
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) setVehicleId(originVehicleId ?? '');
  }, [open, originVehicleId]);

  const vehicles = useQuery({ queryKey: ['vehicles', 'select'], queryFn: () => api.get<Paginated<Vehicle>>('/vehicles?perPage=500'), enabled: open });

  const mutation = useMutation({
    meta: { success: 'Demanda de reposição aberta — janela contando' },
    mutationFn: (body: CreateDemandInput) => api.post<DemandRow>('/operations/demands', body),
    onSuccess: (d) => {
      setLineCode('');
      setNote('');
      setError(null);
      onCreated(d.id);
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível abrir a demanda. Tente novamente.'),
  });
  const req = useRequired([{ id: 'dm-line', label: 'Linha', ok: Boolean(lineCode.trim()) }]);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      eyebrow="Nova demanda"
      title="Solicitar reposição"
      description="A janela começa a contar agora. Atendida ou vencida, fica registrada."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || mutation.isPending} onClick={() => mutation.mutate({ lineCode: lineCode.trim(), originVehicleId: vehicleId || undefined, windowMinutes: Number(windowMinutes), note: note || undefined })}>
            {mutation.isPending ? 'Abrindo' : 'Abrir demanda'}
          </button>
        </>
      }
    >
      <div className="tp-facts">
        <div className="tp-field" {...req.mark('dm-line')}>
          <label className="tp-label" htmlFor="dm-line">Linha <span className="tp-label__required">obrigatório</span></label>
          <input id="dm-line" className="tp-input" placeholder="8012" value={lineCode} onChange={(e) => setLineCode(e.target.value)} />
        </div>
        <div className="tp-field">
          <label className="tp-label" htmlFor="dm-win">Janela (min)</label>
          <input id="dm-win" className="tp-input tp-input--num" type="number" min={5} max={240} value={windowMinutes} onChange={(e) => setWindowMinutes(e.target.value)} />
        </div>
        <div className="tp-field is-full">
          <label className="tp-label" htmlFor="dm-vehicle">Carro que saiu da linha</label>
          <VehiclePicker id="dm-vehicle" placeholder="Prefixo, placa ou modelo (opcional)" value={vehicleId} onChange={setVehicleId} vehicles={vehicles.data?.data ?? []} />
          <span className="tp-help">Com o carro informado, a previsão de retorno do titular aparece ao vivo da OS.</span>
        </div>
        <div className="tp-field is-full">
          <label className="tp-label" htmlFor="dm-note">Observação</label>
          <input id="dm-note" className="tp-input" value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
      </div>
      {error && <div className="tp-alert tp-alert--danger">{error}</div>}
    </Drawer>
  );
}

function DemandDrawer({ id, onClose, onChanged }: { id: string | null; onClose: () => void; onChanged: () => void }) {
  const office = useOfficeStatus();
  const [vehicleId, setVehicleId] = useState('');
  const [operatorId, setOperatorId] = useState('');
  const [error, setError] = useState<string | null>(null);

  const demand = useQuery({ queryKey: ['operations', 'demand', id], queryFn: () => api.get<DemandRow>(`/operations/demands/${id}`), enabled: Boolean(id), refetchInterval: 15_000 });
  const reserves = useQuery({ queryKey: ['operations', 'reserves'], queryFn: () => api.get<ReserveCandidate[]>('/operations/reserves'), enabled: Boolean(id) });
  const operators = useQuery({ queryKey: ['operations', 'operators', vehicleId], queryFn: () => api.get<OperatorCandidate[]>(`/operations/operators/for-vehicle/${vehicleId}`), enabled: Boolean(vehicleId) });

  const call = useMutation({
    meta: { success: 'Demanda atualizada' },
    mutationFn: ({ path, body }: { path: string; body?: unknown }) => api.post<DemandRow>(`/operations/demands/${id}/${path}`, body),
    onSuccess: () => {
      setError(null);
      setVehicleId('');
      setOperatorId('');
      void demand.refetch();
      onChanged();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível atualizar a demanda. Tente novamente.'),
  });

  const close = () => {
    setError(null);
    setVehicleId('');
    setOperatorId('');
    onClose();
  };

  const req = useRequired([
    { id: 'as-vehicle', label: 'Carro reserva', ok: Boolean(vehicleId) },
    { id: 'as-op', label: 'Operador', ok: Boolean(operatorId) },
  ]);
  const carLabel = useCarLabel();

  if (!id) return null;
  const d = demand.data;
  const reserve = (reserves.data ?? []).find((r) => r.vehicleId === vehicleId);
  const isOpen = d?.status === ReplacementDemandStatus.OPEN;
  const onStreet = Boolean(d?.assignment && !d.assignment.returnedAt);

  return (
    <Drawer
      open
      onClose={close}
      eyebrow={d ? DEMAND_STATUS_LABELS[d.status] : 'Demanda'}
      title={d ? `Linha ${d.lineCode}` : 'Carregando'}
      description={d?.originVehicleCode ? `Titular ${carLabel(d.originVehicleCode)}${d.originReason ? ` · ${d.originReason}` : ''}` : undefined}
      footer={
        d ? (
          <>
            {isOpen && <MissingHint req={req} />}
            <button type="button" className="tp-btn tp-btn--ghost" onClick={close}>Fechar</button>
            {isOpen && (
              <button type="button" className="tp-btn tp-btn--secondary" disabled={call.isPending} onClick={() => call.mutate({ path: 'cancel' })}>Cancelar demanda</button>
            )}
            {isOpen && (
              <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || call.isPending} onClick={() => call.mutate({ path: 'assign', body: { vehicleId, operatorId } })}>
                Designar reserva
              </button>
            )}
            {onStreet && (
              <button type="button" className="tp-btn tp-btn--primary" disabled={call.isPending} onClick={() => call.mutate({ path: 'return' })}>
                Titular voltou — recolher reserva
              </button>
            )}
          </>
        ) : null
      }
    >
      {!d ? (
        <BrandLoader size={44} label="Carregando" />
      ) : (
        <>
          <dl className="tp-facts">
            <div><dt>Aberta em</dt><dd>{formatDateTime(d.requestedAt)}</dd></div>
            <div><dt>Janela até</dt><dd>{formatDateTime(d.windowEndsAt)}</dd></div>
            {isOpen && (
              <div className="is-full"><dt>Tempo restante</dt><dd style={{ fontSize: 'var(--tp-text-2xl)', fontFamily: 'var(--tp-font-display)', fontWeight: 700 }}><Countdown seconds={Math.round((new Date(d.windowEndsAt).getTime() - Date.now()) / 1000)} /></dd></div>
            )}
            {d.titularReturn && (
              <div className="is-full">
                <dt>Retorno do titular (ao vivo da OS)</dt>
                <dd className={d.titularReturn.isOverdue ? 'tp-pending-text' : undefined}>
                  {formatDateTime(d.titularReturn.estimatedCompletionAt)} · <Link to={`/os/${d.titularReturn.workOrderId}`}>{d.titularReturn.workOrderCode}</Link> · {office(d.titularReturn.workOrderId, d.titularReturn.status).label}
                  {d.titularReturn.isOverdue && ' · previsão vencida'}
                </dd>
              </div>
            )}
            {d.assignment && (
              <div className="is-full">
                <dt>Reserva</dt>
                <dd>
                  <CarCode code={d.assignment.vehicleCode} /> com {d.assignment.operatorName} · desde {formatDateTime(d.assignment.assignedAt)}
                  {d.assignment.returnedAt && ` · recolhida ${formatDateTime(d.assignment.returnedAt)}`}
                </dd>
              </div>
            )}
          </dl>

          {isOpen && (
            <div className="tp-stack">
              <h3>Designar reserva</h3>
              <div className="tp-field" {...req.mark('as-vehicle')}>
                <label className="tp-label" htmlFor="as-vehicle">Carro reserva disponível <span className="tp-label__required">obrigatório</span></label>
                <VehiclePicker
                  id="as-vehicle"
                  placeholder="Prefixo ou placa"
                  value={vehicleId}
                  onChange={(next) => { setVehicleId(next); setOperatorId(''); }}
                  vehicles={(reserves.data ?? []).map((r) => ({ id: r.vehicleId, code: r.vehicleCode, plate: r.vehiclePlate, model: VEHICLE_TECHNOLOGY_LABELS[r.technology] }))}
                />
              </div>
              <div className="tp-field" {...req.mark('as-op')}>
                <label className="tp-label" htmlFor="as-op">Operador habilitado{reserve ? ` em ${VEHICLE_TECHNOLOGY_LABELS[reserve.technology]}` : ''} <span className="tp-label__required">obrigatório</span></label>
                <SearchSelect id="as-op" value={operatorId} onChange={setOperatorId} disabled={!vehicleId} placeholder={vehicleId ? 'Nome ou matrícula' : 'Escolha o carro primeiro'}
                  options={(operators.data ?? []).map((o) => ({ id: o.operatorId, label: o.name, hint: `${o.registration}${o.cnhCategory ? ` · CNH ${o.cnhCategory}` : ''}` }))} />
                <span className="tp-help">{operators.data ? `${operators.data.length} ${operators.data.length === 1 ? 'motorista habilitado' : 'motoristas habilitados'}` : 'Só motoristas'} na tecnologia e na classe do carro escolhido (categoria da CNH). A matriz é consumida do RH, não administrada aqui.</span>
              </div>
            </div>
          )}

          {error && <div className="tp-alert tp-alert--danger">{error}</div>}
        </>
      )}
    </Drawer>
  );
}
