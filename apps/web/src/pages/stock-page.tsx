import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  MaterialRequestStatus,
  POOL_STATUS_LABELS,
  PoolComponentStatus,
  ReasonCodeList,
  type MaterialRequestRow,
  type PoolComponentRow,
  type ReasonCode,
  type KanbanRow,
  type ToolRow,
  isAwaitingWithdrawal,
  materialRequestLabel,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDate, formatDateTime, formatNumber } from '@/lib/format';
import { materialRequestTone } from '@/lib/tones';
import { useAuth } from '@/features/auth/use-auth';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { PageReading } from '@/features/ia/page-reading';
import { MissingMaterials, isMissing } from '@/components/stock/missing-materials';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { CarCode, useCarLabel } from '@/components/ui/car-code';

type RequestSort = 'vehicle' | 'workOrder' | 'material' | 'quantity' | 'status' | 'expectedAt' | 'requestedAt';
type KanbanSort = 'code' | 'description' | 'location' | 'stockQty' | 'reorderPoint' | 'reorderQty' | 'supplier' | 'pendingRequests';
type PoolSort = 'serial' | 'component' | 'status' | 'vehicle';
type ToolSort = 'code' | 'description' | 'availableQty' | 'calibrationDueAt' | 'loanedTo';

/**
 * E5 — a tela do Estoque.
 *
 * O PRD pede "fila única de solicitações e pendências com prazo". É isso: uma
 * lista só, mais antiga primeiro, porque é ela que segura carro na valeta.
 * Agir sobre uma solicitação abre o painel lateral — a fila fica no lugar.
 */
export function StockPage() {
  const queryClient = useQueryClient();
  const carLabel = useCarLabel();
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<MaterialRequestRow | null>(null);

  const escalate = useMutation({
    meta: { success: (d: unknown) => `${(d as { escalated?: number } | undefined)?.escalated ?? 0} pendência(s) escalada(s)` },
    mutationFn: () => api.post<{ escalated: number }>('/materials/escalate-overdue'),
    onSuccess: (r) => {
      setNotice(
        r.escalated > 0
          ? `${r.escalated} pendência(s) com prazo vencido escalonada(s).`
          : 'Nenhuma pendência com prazo vencido.',
      );
      invalidate();
    },
  });

  usePageHeader({
    eyebrow: 'Execução',
    title: 'Almoxarifado',
    description: 'Fila única de solicitações, pool rotativo e ferramentas.',
    actions: (
      <button
        type="button"
        className="tp-btn tp-btn--secondary tp-btn--sm"
        disabled={escalate.isPending}
        onClick={() => escalate.mutate()}
      >
        Escalonar prazos vencidos
      </button>
    ),
  });

  const requests = useQuery({
    queryKey: ['materials', 'pending'],
    queryFn: () => api.get<MaterialRequestRow[]>('/materials/requests?onlyPending=true'),
    refetchInterval: 20_000,
  });

  const [tool, setTool] = useState<ToolRow | null>(null);
  const [component, setComponent] = useState<PoolComponentRow | null>(null);

  const pool = useQuery({
    queryKey: ['materials', 'pool'],
    queryFn: () => api.get<PoolComponentRow[]>('/materials/pool'),
  });

  const tools = useQuery({
    queryKey: ['materials', 'tools'],
    queryFn: () => api.get<ToolRow[]>('/materials/tools'),
  });

  const kanban = useQuery({
    queryKey: ['materials', 'kanban'],
    queryFn: () => api.get<KanbanRow[]>('/materials/kanban'),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['materials'] });
    void queryClient.invalidateQueries({ queryKey: ['work-order'] });
  };

  const rows = useMemo(() => requests.data ?? [], [requests.data]);
  const kanbanRows = useMemo(() => kanban.data ?? [], [kanban.data]);
  const poolRows = useMemo(() => pool.data ?? [], [pool.data]);
  const toolRows = useMemo(() => tools.data ?? [], [tools.data]);

  // Filtros por coluna, salvos na conta: as contagens do topo de cada cartão seguem a lista inteira, a tabela só o que passa.
  const filters = useTableFilters('estoque-pedidos', rows, [
    { key: 'vehicle', kind: 'text', label: 'carro', get: (r) => (r.vehicleCode ? `${r.vehicleCode} ${carLabel(r.vehicleCode)}` : null), placeholder: 'Prefixo' },
    { key: 'workOrder', kind: 'text', label: 'ordem de serviço', get: (r) => r.taskNumber ?? r.workOrderCode, placeholder: 'Código' },
    { key: 'material', kind: 'text', label: 'material', get: (r) => `${r.materialCode} — ${r.materialDescription}${r.isSerialized ? ' série' : ''}` },
    { key: 'quantity', kind: 'number', label: 'quantidade', get: (r) => r.quantity },
    { key: 'status', kind: 'select', label: 'estado', get: (r) => materialRequestLabel(r) },
    { key: 'waiting', kind: 'text', label: 'pendência', get: (r) => (r.partWaiting ? `${r.partWaiting.reasonDescription} · prazo ${formatDate(r.partWaiting.expectedAt)}${r.partWaiting.isOverdue ? ' vencido' : ''}` : ''), placeholder: 'Motivo, prazo' },
    { key: 'requestedAt', kind: 'text', label: 'data da solicitação', get: (r) => formatDateTime(r.requestedAt), placeholder: 'dd/mm' },
  ], { car: (r) => r.vehicleCode });
  const kanbanFilters = useTableFilters('estoque-kanban', kanbanRows, [
    { key: 'code', kind: 'text', label: 'código', get: (k) => k.code, placeholder: 'Código' },
    { key: 'description', kind: 'text', label: 'material', get: (k) => `${k.description} ${k.abcClass ? `ABC ${k.abcClass}` : 'sem classe ABC'}${k.isPreventive ? ' · preventiva' : ''}` },
    { key: 'location', kind: 'text', label: 'local', get: (k) => k.location, placeholder: 'Local' },
    { key: 'stockQty', kind: 'number', label: 'saldo', get: (k) => k.stockQty },
    { key: 'reorderPoint', kind: 'number', label: 'ponto de pedido', get: (k) => k.reorderPoint },
    { key: 'reorderQty', kind: 'number', label: 'quantidade a repor', get: (k) => k.reorderQty },
    { key: 'supplier', kind: 'text', label: 'fornecedor', get: (k) => `${k.supplierName ?? ''}${k.supplierSlaDays ? ` SLA ${k.supplierSlaDays} dias` : ''}`, placeholder: 'Nome' },
    { key: 'pendingRequests', kind: 'number', label: 'pedidos abertos', get: (k) => k.pendingRequests, placeholder: '>0' },
  ]);
  const poolFilters = useTableFilters('estoque-pool', poolRows, [
    { key: 'serial', kind: 'text', label: 'série', get: (c) => c.serialNumber, placeholder: 'Nº de série' },
    { key: 'component', kind: 'select', label: 'componente', get: (c) => c.materialDescription },
    { key: 'status', kind: 'select', label: 'estado', get: (c) => POOL_STATUS_LABELS[c.status], options: Object.values(POOL_STATUS_LABELS) },
    { key: 'vehicle', kind: 'text', label: 'carro', get: (c) => (c.currentVehicleCode ? `${c.currentVehicleCode} ${carLabel(c.currentVehicleCode)}` : null), placeholder: 'Prefixo' },
    { key: 'actions', kind: 'none' },
  ], { car: (c) => c.currentVehicleCode });
  const toolFilters = useTableFilters('estoque-ferramentas', toolRows, [
    { key: 'code', kind: 'text', label: 'código', get: (t) => t.code, placeholder: 'Código' },
    { key: 'description', kind: 'text', label: 'ferramenta', get: (t) => t.description },
    { key: 'availableQty', kind: 'number', label: 'quantidade disponível', get: (t) => t.availableQty },
    { key: 'calibration', kind: 'text', label: 'calibração', get: (t) => `${t.calibrationDueAt ? formatDate(t.calibrationDueAt) : ''}${t.isCalibrationExpired ? ' vencida' : ''}`, placeholder: 'dd/mm' },
    { key: 'loanedTo', kind: 'text', label: 'com quem está', get: (t) => t.loanedToName ?? 'disponível', placeholder: 'Nome' },
    { key: 'actions', kind: 'none' },
  ]);

  const [sort, toggleSort] = useSortState<RequestSort>('estoque.solicitacoes.sort', { key: 'requestedAt', dir: 'desc' }, { quantity: 'desc', expectedAt: 'desc', requestedAt: 'desc' });
  const sortedRows = useSortedRows(filters.rows, sort, {
    vehicle: (r) => (r.vehicleCode ? carLabel(r.vehicleCode) : null),
    workOrder: (r) => r.taskNumber ?? r.workOrderCode,
    material: (r) => r.materialCode,
    quantity: (r) => r.quantity,
    status: (r) => materialRequestLabel(r),
    expectedAt: (r) => r.partWaiting?.expectedAt,
    requestedAt: (r) => r.requestedAt,
  });
  const [kanbanSort, toggleKanbanSort] = useSortState<KanbanSort>('estoque.saldos.sort', { key: 'code', dir: 'desc' }, { stockQty: 'desc', reorderPoint: 'desc', reorderQty: 'desc', pendingRequests: 'desc' });
  const sortedKanban = useSortedRows(kanbanFilters.rows, kanbanSort, {
    code: (k) => k.code,
    description: (k) => k.description,
    location: (k) => k.location,
    stockQty: (k) => k.stockQty,
    reorderPoint: (k) => k.reorderPoint,
    reorderQty: (k) => k.reorderQty,
    supplier: (k) => k.supplierName,
    pendingRequests: (k) => k.pendingRequests,
  });
  const [poolSort, togglePoolSort] = useSortState<PoolSort>('estoque.series.sort', { key: 'serial', dir: 'desc' });
  const sortedPool = useSortedRows(poolFilters.rows, poolSort, {
    serial: (c) => c.serialNumber,
    component: (c) => c.materialDescription,
    status: (c) => POOL_STATUS_LABELS[c.status],
    vehicle: (c) => (c.currentVehicleCode ? carLabel(c.currentVehicleCode) : null),
  });
  const [toolSort, toggleToolSort] = useSortState<ToolSort>('estoque.ferramentas.sort', { key: 'code', dir: 'desc' }, { availableQty: 'desc', calibrationDueAt: 'desc' });
  const sortedTools = useSortedRows(toolFilters.rows, toolSort, {
    code: (t) => t.code,
    description: (t) => t.description,
    availableQty: (t) => t.availableQty,
    calibrationDueAt: (t) => t.calibrationDueAt,
    loanedTo: (t) => t.loanedToName ?? 'disponível',
  });

  const pager = usePager('estoque-pedidos', filters.rows.length, `${filters.resetKey}|${sort.key}:${sort.dir}`);
  const kanbanPager = usePager('estoque-kanban', kanbanFilters.rows.length, `${kanbanFilters.resetKey}|${kanbanSort.key}:${kanbanSort.dir}`);
  const poolPager = usePager('estoque-pool', poolFilters.rows.length, `${poolFilters.resetKey}|${poolSort.key}:${poolSort.dir}`);
  const toolsPager = usePager('estoque-ferramentas', toolFilters.rows.length, `${toolFilters.resetKey}|${toolSort.key}:${toolSort.dir}`);
  return (
    <>
      {notice && <div className="tp-alert tp-alert--info">{notice}</div>}

      {/* O que falta e segura carro vem primeiro; a chegada solta a OS. */}
      <MissingMaterials rows={rows} onOpen={setSelected} loading={requests.isPending} />

      <PageReading page="stock" subject="o estoque" />

      <section className="tp-card">
        <div className="tp-card__head">
          <h3>Fila de solicitações</h3>
          <FilterTools filters={filters}>{rows.length} pendente(s) · mais antiga primeiro</FilterTools>
        </div>

        {requests.isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : rows.length === 0 ? (
          <div className="tp-table__empty">Nenhuma solicitação pendente.</div>
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters">
              <thead>
                <tr>
                  <SortTh col="vehicle" sort={sort} onSort={toggleSort}>Carro</SortTh>
                  <SortTh col="workOrder" sort={sort} onSort={toggleSort}>OS</SortTh>
                  <SortTh col="material" sort={sort} onSort={toggleSort}>Material</SortTh>
                  <SortTh col="quantity" sort={sort} onSort={toggleSort} className="is-num">Qtd</SortTh>
                  <SortTh col="status" sort={sort} onSort={toggleSort}>Estado</SortTh>
                  <SortTh col="expectedAt" sort={sort} onSort={toggleSort}>Pendência</SortTh>
                  <SortTh col="requestedAt" sort={sort} onSort={toggleSort}>Solicitado</SortTh>
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={7}>Nenhuma solicitação com esses filtros.</FilterEmpty>
                {pager.slice(sortedRows).map((row) => (
                  <tr
                    key={row.id}
                    className={`is-clickable${row.partWaiting?.isOverdue ? ' is-pending' : ''}${selected?.id === row.id ? ' is-selected' : ''}`}
                    onClick={() => setSelected(row)}
                    tabIndex={0}
                    onKeyDown={(e) => e.key === 'Enter' && setSelected(row)}
                  >
                    <td className="is-strong">{row.vehicleCode ? <CarCode code={row.vehicleCode} /> : '—'}</td>
                    {/* A sub-OS que pediu, com o número da OS: "OS-2026-000006/01". */}
                    <td>{row.taskNumber ?? row.workOrderCode ? <span className="tp-ref">{row.taskNumber ?? row.workOrderCode}</span> : '—'}</td>
                    <td>
                      {row.materialCode} — {row.materialDescription}
                      {row.isSerialized && <span className="tp-badge" style={{ marginLeft: 6 }}>série</span>}
                      {/* Saldo de agora: o almoxarife confere antes de separar ou entregar. */}
                      <span className={`mat-sub${row.stockQty < row.quantity ? ' tp-warning-text' : ''}`}>saldo {formatNumber(row.stockQty)}</span>
                    </td>
                    <td className="is-num">{row.quantity}</td>
                    <td>
                      <span className={`tp-badge tp-badge--status ${materialRequestTone(row)}`}>
                        {materialRequestLabel(row)}
                      </span>
                    </td>
                    <td className="tp-muted">
                      {row.partWaiting ? (
                        <>
                          {row.partWaiting.reasonDescription} · prazo {formatDate(row.partWaiting.expectedAt)}
                          {row.partWaiting.isOverdue && (
                            <span className="tp-badge tp-badge--pending" style={{ marginLeft: 6 }}>vencido</span>
                          )}
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="tp-muted">{formatDateTime(row.requestedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={pager} label="pedidos" />
          </div>
        )}
      </section>

      <section className="tp-card stock-kanban">
        <div className="tp-card__head">
          <div><h3>Kanban — repor</h3><span className="chart__hint">materiais no ponto de pedido ou abaixo; o ponto e o lote ficam no cadastro do material</span></div>
          <FilterTools filters={kanbanFilters}><span className={(kanban.data?.length ?? 0) > 0 ? 'tp-warning-text' : undefined}>{kanban.data?.length ?? 0} item(ns)</span></FilterTools>
        </div>
        {kanban.isPending ? (
          <BrandLoader size={40} label="Carregando" />
        ) : (kanban.data ?? []).length === 0 ? (
          <div className="tp-table__empty">Nenhum material abaixo do ponto de pedido.</div>
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--compact tp-table--filters">
              <thead>
                <tr>
                  <SortTh col="code" sort={kanbanSort} onSort={toggleKanbanSort}>Código</SortTh>
                  <SortTh col="description" sort={kanbanSort} onSort={toggleKanbanSort}>Material</SortTh>
                  <SortTh col="location" sort={kanbanSort} onSort={toggleKanbanSort}>Local</SortTh>
                  <SortTh col="stockQty" sort={kanbanSort} onSort={toggleKanbanSort} className="is-num">Saldo</SortTh>
                  <SortTh col="reorderPoint" sort={kanbanSort} onSort={toggleKanbanSort} className="is-num">Ponto</SortTh>
                  <SortTh col="reorderQty" sort={kanbanSort} onSort={toggleKanbanSort} className="is-num">Repor</SortTh>
                  <SortTh col="supplier" sort={kanbanSort} onSort={toggleKanbanSort}>Fornecedor</SortTh>
                  <SortTh col="pendingRequests" sort={kanbanSort} onSort={toggleKanbanSort} className="is-num">Pedidos abertos</SortTh>
                </tr>
                <FilterRow filters={kanbanFilters} />
              </thead>
              <tbody>
                <FilterEmpty filters={kanbanFilters} colSpan={8}>Nenhum material com esses filtros.</FilterEmpty>
                {kanbanPager.slice(sortedKanban).map((k) => (
                  <tr key={k.id} className={k.stockQty <= 0 ? 'is-pending' : undefined}>
                    <td className="is-strong tp-mono">{k.code}</td>
                    <td style={{ whiteSpace: 'normal', minWidth: 220 }}>
                      <span className="mat-desc">{k.description}</span>
                      <span className="mat-sub">{k.abcClass ? `ABC ${k.abcClass}` : 'sem classe ABC'}{k.isPreventive ? ' · preventiva' : ''}</span>
                    </td>
                    <td className="tp-muted tp-mono">{k.location ?? '—'}</td>
                    <td className={`is-num${k.stockQty <= 0 ? ' tp-warning-text' : ''}`}>{formatNumber(k.stockQty)} <small className="tp-muted">{k.unit}</small></td>
                    <td className="is-num tp-muted">{formatNumber(k.reorderPoint)}</td>
                    <td className="is-num is-strong">{k.reorderQty === null ? '—' : formatNumber(k.reorderQty)}</td>
                    <td className="tp-muted">{k.supplierName ?? '—'}{k.supplierSlaDays ? <span className="mat-sub">SLA {k.supplierSlaDays} dias</span> : null}</td>
                    <td className={`is-num${k.pendingRequests ? ' tp-warning-text' : ' tp-muted'}`}>{k.pendingRequests}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={kanbanPager} label="itens" />
          </div>
        )}
      </section>

      <div className="tp-split tp-split--tables">
        <section className="tp-card stock-pool">
          <div className="tp-card__head">
            <h3>Pool rotativo</h3>
            <FilterTools filters={poolFilters}>clique para movimentar</FilterTools>
          </div>
          <p className="tp-muted">
            Componentes controlados por número de série — alternadores, válvulas APU e cuícas, os
            campeões do ranking IIO.
          </p>
          {/* Cada cartão carrega por conta própria: o resto da tela aparece enquanto este busca. */}
          {pool.isPending ? (
            <BrandLoader size={40} label="Carregando" />
          ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters">
              <thead>
                <tr>
                  <SortTh col="serial" sort={poolSort} onSort={togglePoolSort}>Série</SortTh>
                  <SortTh col="component" sort={poolSort} onSort={togglePoolSort}>Componente</SortTh>
                  <SortTh col="status" sort={poolSort} onSort={togglePoolSort}>Estado</SortTh>
                  <SortTh col="vehicle" sort={poolSort} onSort={togglePoolSort}>Carro</SortTh>
                  <th />
                </tr>
                <FilterRow filters={poolFilters} />
              </thead>
              <tbody>
                <FilterEmpty filters={poolFilters} colSpan={5}>Nenhum componente com esses filtros.</FilterEmpty>
                {poolPager.slice(sortedPool).map((c) => (
                  <tr key={c.id} className="is-clickable" tabIndex={0} onClick={() => setComponent(c)} onKeyDown={(e) => e.key === 'Enter' && setComponent(c)}>
                    <td className="is-strong">{c.serialNumber}</td>
                    <td>{c.materialDescription}</td>
                    <td>
                      <span className={`tp-badge tp-badge--status ${poolBadge(c.status)}`}>{POOL_STATUS_LABELS[c.status]}</span>
                    </td>
                    <td className="tp-muted">{c.currentVehicleCode ? <CarCode code={c.currentVehicleCode} /> : '—'}</td>
                    <td className="is-num">
                      <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={(e) => { e.stopPropagation(); setComponent(c); }}>
                        Movimentar
                      </button>
                    </td>
                  </tr>
                ))}
                {(pool.data ?? []).length === 0 && (
                  <tr>
                    <td colSpan={5} className="tp-table__empty">Nenhum componente no pool.</td>
                  </tr>
                )}
              </tbody>
            </table>
            <Pager pager={poolPager} label="componentes" />
          </div>
          )}
        </section>

        <section className="tp-card stock-tools">
          <div className="tp-card__head">
            <div><h3>Ferramentas</h3><span className="chart__hint">FR.168 — disponível × necessária; calibração vencida bloqueia o empréstimo</span></div>
            <FilterTools filters={toolFilters} />
          </div>
          {tools.isPending ? (
            <BrandLoader size={40} label="Carregando" />
          ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters">
              <thead>
                <tr>
                  <SortTh col="code" sort={toolSort} onSort={toggleToolSort}>Código</SortTh>
                  <SortTh col="description" sort={toolSort} onSort={toggleToolSort}>Ferramenta</SortTh>
                  <SortTh col="availableQty" sort={toolSort} onSort={toggleToolSort} className="is-num"><span title="Disponível / necessária (FR.168)">Qtd</span></SortTh>
                  <SortTh col="calibrationDueAt" sort={toolSort} onSort={toggleToolSort}>Calibração</SortTh>
                  <SortTh col="loanedTo" sort={toolSort} onSort={toggleToolSort}>Com quem</SortTh>
                  <th />
                </tr>
                <FilterRow filters={toolFilters} />
              </thead>
              <tbody>
                <FilterEmpty filters={toolFilters} colSpan={6}>Nenhuma ferramenta com esses filtros.</FilterEmpty>
                {toolsPager.slice(sortedTools).map((t) => (
                  <tr key={t.id} className={t.isCalibrationExpired ? 'is-pending' : undefined}>
                    <td className="is-strong">{t.code}</td>
                    <td>{t.description}</td>
                    <td className={`is-num${t.availableQty < t.requiredQty ? ' tp-warning-text' : ''}`}>{t.availableQty} / {t.requiredQty}</td>
                    <td className="tp-muted">
                      {t.calibrationDueAt ? formatDate(t.calibrationDueAt) : '—'}
                      {t.isCalibrationExpired && (
                        <span className="tp-badge tp-badge--pending td-badge-below">vencida</span>
                      )}
                    </td>
                    <td className="tp-muted">{t.loanedToName ?? 'disponível'}</td>
                    <td className="is-num">
                      <button
                        type="button"
                        className="tp-btn tp-btn--ghost tp-btn--sm"
                        disabled={!t.loanedToName && t.isCalibrationExpired}
                        title={!t.loanedToName && t.isCalibrationExpired ? 'Calibração vencida — não pode sair da ferramentaria' : undefined}
                        onClick={() => setTool(t)}
                      >
                        {t.loanedToName ? 'Devolver' : 'Emprestar'}
                      </button>
                    </td>
                  </tr>
                ))}
                {(tools.data ?? []).length === 0 && (
                  <tr>
                    <td colSpan={6} className="tp-table__empty">Nenhuma ferramenta cadastrada.</td>
                  </tr>
                )}
              </tbody>
            </table>
            <Pager pager={toolsPager} label="ferramentas" />
          </div>
          )}
        </section>
      </div>

      <RequestDrawer
        request={selected}
        onClose={() => setSelected(null)}
        onChanged={() => {
          setSelected(null);
          invalidate();
        }}
      />
      <ToolDrawer tool={tool} onClose={() => setTool(null)} onChanged={() => { setTool(null); invalidate(); }} />
      <PoolDrawer component={component} onClose={() => setComponent(null)} onChanged={() => { setComponent(null); invalidate(); }} />
    </>
  );
}

function poolBadge(status: PoolComponentStatus): string {
  switch (status) {
    case PoolComponentStatus.IN_STOCK: return 'tp-badge--success';
    case PoolComponentStatus.IN_USE: return 'tp-badge--info';
    case PoolComponentStatus.IN_WORKSHOP: return 'tp-badge--warning';
    default: return '';
  }
}

/** RF-28 — empréstimo e devolução; a calibração vencida é bloqueio do servidor, antecipado aqui. */
function ToolDrawer({ tool, onClose, onChanged }: { tool: ToolRow | null; onClose: () => void; onChanged: () => void }) {
  const { user } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    meta: { success: 'Movimentação da ferramenta registrada' },
    mutationFn: () => (tool?.loanedToName ? api.post(`/materials/tools/${tool.id}/return`) : api.post('/materials/tools/loan', { toolId: tool?.id })),
    onSuccess: () => { setError(null); onChanged(); },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha na operação'),
  });
  if (!tool) return null;
  const returning = Boolean(tool.loanedToName);
  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={`Ferramenta · ${tool.code}`}
      title={returning ? 'Devolver à ferramentaria' : 'Emprestar ferramenta'}
      description={tool.description}
      footer={
        <>
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={mutation.isPending || (!returning && tool.isCalibrationExpired)} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Registrando…' : returning ? 'Confirmar devolução' : 'Confirmar empréstimo'}
          </button>
        </>
      }
    >
      <dl className="tp-facts">
        <div>
          <dt>Calibração</dt>
          <dd>{tool.calibrationDueAt ? formatDate(tool.calibrationDueAt) : '—'}{tool.isCalibrationExpired && <span className="tp-badge tp-badge--pending" style={{ marginLeft: 6 }}>vencida</span>}</dd>
        </div>
        <div>
          <dt>{returning ? 'Com quem' : 'Sai com'}</dt>
          <dd>{returning ? `${tool.loanedToName} · desde ${tool.loanedAt ? formatDateTime(tool.loanedAt) : '—'}` : (user?.name ?? '—')}</dd>
        </div>
      </dl>
      {!returning && tool.isCalibrationExpired && (
        <div className="tp-alert tp-alert--pending">Calibração vencida: a ferramenta não pode sair da ferramentaria até ser recalibrada.</div>
      )}
      {error && <p className="tp-error">{error}</p>}
    </Drawer>
  );
}

const POOL_MOVES: { to: PoolComponentStatus; label: string; hint: string }[] = [
  { to: PoolComponentStatus.IN_STOCK, label: 'Voltou ao saldo', hint: 'Recuperado ou retirado de um carro, pronto para aplicar.' },
  { to: PoolComponentStatus.IN_USE, label: 'Aplicado no carro', hint: 'Instalado numa sub-OS — informe a sub-OS quando houver.' },
  { to: PoolComponentStatus.IN_WORKSHOP, label: 'Enviado à Oficina', hint: 'Em recuperação; sai do saldo até voltar.' },
  { to: PoolComponentStatus.SCRAPPED, label: 'Sucateado', hint: 'Sem recuperação. Movimento definitivo.' },
];

/** RF-26 — pool rotativo por número de série: cada mudança de estado é um movimento registrado. */
function PoolDrawer({ component, onClose, onChanged }: { component: PoolComponentRow | null; onClose: () => void; onChanged: () => void }) {
  const [toStatus, setToStatus] = useState<PoolComponentStatus | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    meta: { success: 'Componente movimentado no pool' },
    mutationFn: () => api.post(`/materials/pool/${component?.id}/move`, { toStatus, note: note || undefined }),
    onSuccess: () => { setError(null); setToStatus(null); setNote(''); onChanged(); },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao movimentar'),
  });
  const req = useRequired([{ id: 'pool-move', label: 'Para onde vai', ok: Boolean(toStatus) }]);
  const carLabel = useCarLabel();
  if (!component) return null;
  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={`Pool rotativo · ${component.materialCode}`}
      title={component.serialNumber}
      description={`${component.materialDescription} · hoje: ${POOL_STATUS_LABELS[component.status]}${component.currentVehicleCode ? ` no ${carLabel(component.currentVehicleCode)}` : ''}`}
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Registrando…' : 'Registrar movimento'}
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <div className="tp-field" {...req.mark('pool-move')}>
          <span className="tp-label">Para onde vai <span className="tp-label__required">obrigatório</span></span>
          <div className="tp-stack tp-stack--tight">
            {POOL_MOVES.filter((m) => m.to !== component.status).map((m, i) => (
              <label key={m.to} className="tp-radio-card">
                <input type="radio" id={i === 0 ? 'pool-move' : undefined} name="pool-move" value={m.to} checked={toStatus === m.to} onChange={() => setToStatus(m.to)} />
                <span className="field-outcomes__text"><b>{m.label}</b><small>{m.hint}</small></span>
              </label>
            ))}
          </div>
        </div>
        <label className="tp-field">
          <span className="tp-label">Observação</span>
          <input className="tp-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Opcional — carro, OS ou motivo" maxLength={255} />
        </label>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------

function RequestDrawer({
  request,
  onClose,
  onChanged,
}: {
  request: MaterialRequestRow | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [mode, setMode] = useState<'view' | 'deliver' | 'wait'>('view');
  const [receivedByName, setReceivedByName] = useState('');
  const [serialNumber, setSerialNumber] = useState('');
  const [reasonCodeId, setReasonCodeId] = useState('');
  const [expectedAt, setExpectedAt] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Pedido com saldo: quem pediu confirma o recebimento na OS; aqui o almoxarifado só acompanha.
  const withdrawal = request ? isAwaitingWithdrawal(request) : false;
  // Peça seriada sem série informada: o servidor recusa a entrega sem ela.
  const needsSerial = Boolean(request?.isSerialized && !request.serialNumber);

  const reasons = useQuery({
    queryKey: ['reason-codes', ReasonCodeList.PART_WAITING],
    queryFn: () => api.get<ReasonCode[]>(`/catalog/reason-codes?list=${ReasonCodeList.PART_WAITING}`),
    enabled: mode === 'wait',
  });

  const call = useMutation({
    meta: {
      success: (_d: unknown, v: unknown) => {
        const path = (v as { path?: string } | undefined)?.path;
        if (path === 'deliver') return 'Material entregue na valeta';
        if (path === 'separate') return 'Material separado';
        if (path === 'arrived') return 'Chegada registrada: entregue na valeta para liberar o serviço';
        if (path === 'wait-for-part') return 'Pedido aguardando peça: o serviço fica parado';
        return 'Solicitação atualizada';
      },
    },
    mutationFn: ({ path, body }: { path: string; body?: unknown }) =>
      api.post(`/materials/requests/${request?.id}/${path}`, body),
    onSuccess: () => {
      setMode('view');
      setError(null);
      onChanged();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha na operação'),
  });

  const close = () => {
    setMode('view');
    setError(null);
    onClose();
  };

  // Um conjunto de obrigatórios por modo: entrega e aguardando peça.
  const deliverReq = useRequired([
    { id: 'dl-name', label: 'Quem recebeu', ok: receivedByName.trim().length >= 2 },
    ...(needsSerial ? [{ id: 'dl-serial', label: 'Número de série', ok: serialNumber.trim().length > 0 }] : []),
  ]);
  const waitReq = useRequired([
    { id: 'wt-reason', label: 'Motivo', ok: Boolean(reasonCodeId) },
    { id: 'wt-date', label: 'Prazo previsto', ok: Boolean(expectedAt) },
  ]);
  const carLabel = useCarLabel();

  if (!request) return null;

  // A peça em falta entra pelo "Material chegou" (dá entrada no saldo); separar é para o que já tem saldo livre.
  const missing = isMissing(request);
  const canSeparate =
    !withdrawal &&
    !missing &&
    (request.status === MaterialRequestStatus.REQUESTED ||
      request.status === MaterialRequestStatus.WAITING_PART);
  const canDeliver = !withdrawal && request.status === MaterialRequestStatus.SEPARATED;
  const canWait = request.status !== MaterialRequestStatus.WAITING_PART;

  return (
    <Drawer
      open
      onClose={close}
      eyebrow={withdrawal ? 'Material a retirar' : 'Solicitação de material'}
      title={`${request.materialCode} — ${request.materialDescription}`}
      description={`Carro ${request.vehicleCode ? carLabel(request.vehicleCode) : '—'} · ${request.taskNumber ?? request.workOrderCode ?? 'sem OS'}${request.taskDescription ? ` · ${request.taskDescription}` : ''}`}
      footer={
        mode === 'view' ? (
          <>
            <button type="button" className="tp-btn tp-btn--ghost" onClick={close}>
              Fechar
            </button>
            {canWait && (
              <button type="button" className="tp-btn tp-btn--secondary" onClick={() => setMode('wait')}>
                Aguardando peça
              </button>
            )}
            {canSeparate && (
              <button
                type="button"
                className="tp-btn"
                disabled={call.isPending}
                onClick={() => call.mutate({ path: 'separate', body: {} })}
              >
                Separar
              </button>
            )}
            {missing && (
              <button type="button" className="tp-btn tp-btn--primary" disabled={call.isPending} onClick={() => call.mutate({ path: 'arrived' })}>
                Material chegou
              </button>
            )}
            {canDeliver && (
              <button type="button" className="tp-btn tp-btn--primary" onClick={() => setMode('deliver')}>
                Entregar na valeta
              </button>
            )}
          </>
        ) : mode === 'deliver' ? (
          <>
            <MissingHint req={deliverReq} />
            <button type="button" className="tp-btn tp-btn--ghost" onClick={() => setMode('view')}>
              Voltar
            </button>
            <button
              type="button"
              className="tp-btn tp-btn--primary"
              disabled={!deliverReq.complete || call.isPending}
              onClick={() =>
                call.mutate({
                  path: 'deliver',
                  body: { receivedByName, serialNumber: serialNumber || undefined },
                })
              }
            >
              Confirmar entrega
            </button>
          </>
        ) : (
          <>
            <MissingHint req={waitReq} />
            <button type="button" className="tp-btn tp-btn--ghost" onClick={() => setMode('view')}>
              Voltar
            </button>
            <button
              type="button"
              className="tp-btn tp-btn--primary"
              disabled={!waitReq.complete || call.isPending}
              onClick={() =>
                call.mutate({
                  path: 'wait-for-part',
                  body: { reasonCodeId, expectedAt: new Date(`${expectedAt}T12:00:00`).toISOString() },
                })
              }
            >
              Confirmar
            </button>
          </>
        )
      }
    >
      <dl className="tp-facts">
        <div>
          <dt>Estado</dt>
          <dd>
            <span className={`tp-badge tp-badge--status ${materialRequestTone(request)}`}>{materialRequestLabel(request)}</span>
          </dd>
        </div>
        <div>
          <dt>Quantidade</dt>
          <dd>{request.quantity}</dd>
        </div>
        <div>
          <dt>Saldo</dt>
          <dd className={request.stockQty < request.quantity ? 'tp-warning-text' : undefined}>{formatNumber(request.stockQty)}</dd>
        </div>
        <div>
          <dt>Solicitado</dt>
          <dd>{formatDateTime(request.requestedAt)}</dd>
        </div>
        <div>
          <dt>Separado</dt>
          <dd>{request.separatedAt ? formatDateTime(request.separatedAt) : '—'}</dd>
        </div>
        {request.isSerialized && (
          <div>
            <dt>Número de série</dt>
            <dd>{request.serialNumber ?? 'a informar na entrega'}</dd>
          </div>
        )}
        {request.partWaiting && (
          <div className="is-full">
            <dt>Aguardando peça</dt>
            <dd>
              {request.partWaiting.reasonDescription} · prazo {formatDate(request.partWaiting.expectedAt)}
              {request.partWaiting.isOverdue && (
                <span className="tp-badge tp-badge--pending" style={{ marginLeft: 6 }}>vencido</span>
              )}
            </dd>
          </div>
        )}
      </dl>

      {withdrawal && mode === 'view' && (
        <div className="tp-alert tp-alert--info">
          Aguardando quem pediu confirmar o recebimento na OS. O saldo baixa nessa confirmação.{' '}
          {request.workOrderId && (
            <Link to={`/os/${request.workOrderId}`}>Abrir {request.taskNumber ?? request.workOrderCode ?? 'a OS'}</Link>
          )}
        </div>
      )}

      {mode === 'deliver' && (
        <div className="tp-stack">
          <h3>Entrega na valeta</h3>
          <div className="tp-field" {...deliverReq.mark('dl-name')}>
            <label className="tp-label" htmlFor="dl-name">
              Quem recebeu <span className="tp-label__required">obrigatório</span>
            </label>
            <input
              id="dl-name"
              className="tp-input"
              value={receivedByName}
              onChange={(e) => setReceivedByName(e.target.value)}
            />
            <span className="tp-help">Fica registrado com a entrega.</span>
          </div>
          {request.isSerialized && (
            <div className="tp-field" {...deliverReq.mark('dl-serial')}>
              <label className="tp-label" htmlFor="dl-serial">
                Número de série entregue
                {needsSerial && <> <span className="tp-label__required">obrigatório</span></>}
              </label>
              <input
                id="dl-serial"
                className="tp-input"
                value={serialNumber}
                onChange={(e) => setSerialNumber(e.target.value)}
                placeholder={request.serialNumber ?? ''}
              />
            </div>
          )}
        </div>
      )}

      {mode === 'wait' && (
        <div className="tp-stack">
          <h3>Aguardando peça</h3>
          <div className="tp-field" {...waitReq.mark('wt-reason')}>
            <label className="tp-label" htmlFor="wt-reason">
              Motivo <span className="tp-label__required">obrigatório</span>
            </label>
            <select id="wt-reason" className="tp-select" value={reasonCodeId} onChange={(e) => setReasonCodeId(e.target.value)}>
              <option value="">Selecione…</option>
              {(reasons.data ?? []).map((r) => (
                <option key={r.id} value={r.id}>
                  {r.code} — {r.description}
                </option>
              ))}
            </select>
          </div>
          <div className="tp-field" {...waitReq.mark('wt-date')}>
            <label className="tp-label" htmlFor="wt-date">
              Prazo previsto <span className="tp-label__required">obrigatório</span>
            </label>
            <input id="wt-date" className="tp-input" type="date" value={expectedAt} onChange={(e) => setExpectedAt(e.target.value)} />
            <span className="tp-help">Vencido o prazo, o PCM e o Estoque são escalonados automaticamente.</span>
          </div>
        </div>
      )}

      {error && <div className="tp-alert tp-alert--danger">{error}</div>}
    </Drawer>
  );
}
