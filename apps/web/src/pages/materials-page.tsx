import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import {
  createMaterialSchema,
  materialGroupLabel,
  type CreateMaterialInput,
  type MaterialRow,
  type SupplierRow,
} from '@app/shared';
import { formatNumber } from '@/lib/format';
import { ApiError, api } from '@/lib/api-client';
import { useUiState } from '@/features/auth/use-ui-pref';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';

type MaterialSort = 'code' | 'description' | 'group' | 'location' | 'stockQty' | 'avgCost' | 'kitCount' | 'state';
type Mode = { kind: 'closed' } | { kind: 'create' } | { kind: 'edit'; material: MaterialRow };

/**
 * Cadastro de materiais: usados nos kits, nos pedidos da oficina e no
 * socorro. Itens de pool rotativo (alternador, válvula APU, cuíca) são
 * serializados: cada unidade tem número de série e vida própria (RF-26).
 */
export function MaterialsPage() {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<Mode>({ kind: 'closed' });
  const [onlyPreventive, setOnlyPreventive] = useUiState<boolean>(
    'cad-materiais.onlyPreventive',
    false,
  );

  usePageHeader({
    eyebrow: 'Cadastros',
    title: 'Materiais',
    description:
      'O inventário do Almoxarifado: classe, referência, prateleira, saldo e custo médio.',
    actions: (
      <button
        type="button"
        className="tp-btn tp-btn--primary tp-btn--sm"
        onClick={() => setMode({ kind: 'create' })}
      >
        <Plus size={14} /> Novo material
      </button>
    ),
  });

  const { data, isPending, isError, isFetching, refetch } = useQuery({
    queryKey: ['plans', 'materials'],
    queryFn: () => api.get<MaterialRow[]>('/plans/materials'),
  });
  // Vindo da Agenda de reposição ("Abrir cadastro"): o material já abre em edição, para acertar o ponto de pedido e o lote.
  const [params, setParams] = useSearchParams();
  const wanted = params.get('material');
  useEffect(() => {
    if (!wanted || !data) return;
    const material = data.find((m) => m.code === wanted);
    if (material) setMode({ kind: 'edit', material });
    setParams((p) => { p.delete('material'); return p; }, { replace: true });
  }, [wanted, data, setParams]);
  // "Só lista preventiva" é o recorte do indicador do topo; os filtros por coluna valem sobre ele.
  const listed = (data ?? []).filter((m) => !onlyPreventive || m.isPreventive);
  const filters = useTableFilters('cad-materiais', listed, [
    { key: 'code', kind: 'text', label: 'código', get: (m) => m.code },
    { key: 'description', kind: 'text', label: 'descrição ou referência', get: (m) => `${m.description} ${m.manufacturerRef ?? ''}`, placeholder: 'Descrição' },
    { key: 'group', kind: 'select', label: 'grupo', get: (m) => materialGroupLabel(m.classCode) },
    { key: 'location', kind: 'text', label: 'local', get: (m) => m.location, placeholder: 'Local' },
    { key: 'stockQty', kind: 'number', label: 'saldo', get: (m) => m.stockQty, placeholder: '<10' },
    { key: 'avgCost', kind: 'number', label: 'custo médio', get: (m) => m.avgCost },
    { key: 'kitCount', kind: 'number', label: 'kits', get: (m) => m.kitCount, placeholder: '>0' },
    { key: 'state', kind: 'select', label: 'situação', get: (m) => (m.isActive ? 'Ativo' : 'Desativado'), options: ['Ativo', 'Desativado'], all: 'Todas' },
  ]);
  const rows = filters.rows;
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['plans'] });
    void queryClient.invalidateQueries({ queryKey: ['materials'] });
  };

  const all = data ?? [];
  const activeAll = all.filter((m) => m.isActive);
  const inactiveCount = all.length - activeAll.length;
  const serialized = activeAll.filter((m) => m.isSerialized).length;
  const inKits = activeAll.filter((m) => m.kitCount > 0).length;
  const preventive = activeAll.filter((m) => m.isPreventive).length;
  const noStock = activeAll.filter((m) => m.stockQty <= 0).length;
  const stockValue = activeAll.reduce((sum, m) => sum + (m.avgCost ?? 0) * m.stockQty, 0);
  const brl = (v: number) =>
    v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 });

  const [sort, toggleSort] = useSortState<MaterialSort>(
    'cad-materiais.sort',
    { key: 'code', dir: 'desc' },
    { stockQty: 'desc', avgCost: 'desc', kitCount: 'desc' },
  );
  const sorted = useSortedRows(rows, sort, {
    code: (m) => m.code,
    description: (m) => m.description,
    group: (m) => materialGroupLabel(m.classCode),
    location: (m) => m.location,
    stockQty: (m) => m.stockQty,
    avgCost: (m) => m.avgCost,
    kitCount: (m) => m.kitCount,
    state: (m) => (m.isActive ? 'Ativo' : 'Desativado'),
  });
  const pager = usePager('materiais', rows.length, `${filters.resetKey}|${onlyPreventive}|${sort.key}:${sort.dir}`);
  return (
    <>
      <KpiRow label="Indicadores dos materiais" loading={isPending}>
        <Kpi
          name="Materiais ativos"
          value={isError ? null : activeAll.length}
          reading={isError ? 'itens do cadastro' : inactiveCount > 0 ? `${inactiveCount} ${inactiveCount === 1 ? 'desativado' : 'desativados'}` : 'nenhum desativado'}
        />
        <Kpi name="Valor em estoque" value={isError ? null : brl(stockValue)} reading="saldo × custo médio de cada material" />
        <Kpi
          name="Lista preventiva"
          value={isError ? null : preventive}
          reading={isError ? 'itens de kit ou com série' : `${inKits} em kits · ${serialized} com série`}
          action={{ label: 'Ver a lista preventiva', short: 'Ver', onClick: () => setOnlyPreventive(!onlyPreventive) }}
          selected={onlyPreventive}
        />
        <Kpi name="Sem saldo" value={isError ? null : noStock} tone={isError ? 'neutral' : noStock > 0 ? 'warn' : 'good'} reading="materiais com saldo zero" />
      </KpiRow>

      <CollapsibleCard
        id="cad-materiais.lista"
        className="tp-card"
        label="Materiais cadastrados"
        head={
          <>
            <div>
              <h3>Materiais cadastrados</h3>
              <span className="chart__hint">
                Usados nos kits, nos pedidos da oficina e no socorro. Clique na linha para editar.
              </span>
            </div>
            <FilterTools filters={filters}>
              {data ? `${formatNumber(listed.length)} ${listed.length === 1 ? 'material' : 'materiais'}` : null}
            </FilterTools>
            <label className="tp-check tp-check--inline" style={{ minHeight: 32 }}>
              <input
                type="checkbox"
                checked={onlyPreventive}
                onChange={(e) => setOnlyPreventive(e.target.checked)}
              />
              só lista preventiva
            </label>
          </>
        }
      >
        {isError ? (
          <QueryError onRetry={() => void refetch()} busy={isFetching} />
        ) : isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : all.length === 0 ? (
          <EmptyState
            title="Nenhum material cadastrado"
            hint="Cadastre o primeiro item para montar kits e atender às solicitações da valeta."
            action={
              <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setMode({ kind: 'create' })}>
                <Plus size={14} aria-hidden /> Novo material
              </button>
            }
          />
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters mat-table">
              <thead>
                <tr>
                  <SortTh col="code" sort={sort} onSort={toggleSort}>Código</SortTh>
                  <SortTh col="description" sort={sort} onSort={toggleSort}>Descrição</SortTh>
                  <SortTh col="group" sort={sort} onSort={toggleSort}>Grupo</SortTh>
                  <SortTh col="location" sort={sort} onSort={toggleSort}>Local</SortTh>
                  <SortTh col="stockQty" sort={sort} onSort={toggleSort} className="is-num">Saldo</SortTh>
                  <SortTh col="avgCost" sort={sort} onSort={toggleSort} className="is-num">Custo médio</SortTh>
                  <SortTh col="kitCount" sort={sort} onSort={toggleSort} className="is-num">Em kits</SortTh>
                  <SortTh col="state" sort={sort} onSort={toggleSort}>Situação</SortTh>
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={8}>
                  {onlyPreventive && !filters.active ? 'Nenhum material na lista preventiva.' : 'Nenhum material com esses filtros.'}
                </FilterEmpty>
                {listed.length === 0 && !filters.active && (
                  <tr>
                    <td colSpan={8} className="tp-table__empty-row">Nenhum material na lista preventiva.</td>
                  </tr>
                )}
                {pager.slice(sorted).map((m) => (
                  <tr
                    key={m.id}
                    className={`is-clickable${m.isActive ? '' : ' is-inactive'}`}
                    tabIndex={0}
                    onClick={() => setMode({ kind: 'edit', material: m })}
                    onKeyDown={(e) => e.key === 'Enter' && setMode({ kind: 'edit', material: m })}
                  >
                    <td className="is-strong tp-mono mat-code">
                      {m.code}
                      {/* Curva ABC e atributos do item (não são situação): marcas pequenas junto do código, nunca selo. */}
                      {(m.abcClass || m.isPreventive || m.isSerialized) && (
                        <span className="mat-marks">
                          {m.abcClass && (
                            <span
                              className={`mat-abc mat-abc--${m.abcClass.toLowerCase()}`}
                              title={`Curva ABC: ${m.abcClass}`}
                            >
                              {m.abcClass}
                            </span>
                          )}
                          {m.isPreventive && <span className="mat-mark">Preventiva</span>}
                          {m.isSerialized && <span className="mat-mark">Por série</span>}
                        </span>
                      )}
                    </td>
                    <td>
                      <span className="mat-desc">{m.description}</span>
                      <span className="mat-sub">{m.manufacturerRef ?? 'sem referência'}</span>
                    </td>
                    <td className="tp-muted">
                      {materialGroupLabel(m.classCode)}
                      {m.supplierName && (
                        <span className="mat-sub">
                          {m.supplierName}
                          {m.warrantyMonths ? ` · garantia ${m.warrantyMonths} m` : ''}
                          {m.warrantyKm ? ` / ${formatNumber(m.warrantyKm)} km` : ''}
                        </span>
                      )}
                    </td>
                    <td className="tp-muted tp-mono">{m.location ?? '—'}</td>
                    <td className={`is-num${m.stockQty <= 0 ? ' tp-warning-text' : ''}`}>
                      {formatNumber(m.stockQty)} <small className="tp-muted">{m.unit}</small>
                      {m.reorderPoint !== null && m.stockQty <= m.reorderPoint && (
                        <span className="mat-sub tp-warning-text" style={{ justifyContent: 'flex-end' }} title={`Saldo no ponto de pedido (${formatNumber(m.reorderPoint)} ${m.unit})`}>Repor</span>
                      )}
                    </td>
                    <td className="is-num tp-muted">
                      {m.avgCost === null
                        ? '—'
                        : m.avgCost.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
                    </td>
                    <td className="is-num">{m.kitCount}</td>
                    <td>
                      <span
                        className={`tp-badge tp-badge--status ${m.isActive ? 'tp-badge--success' : ''}`}
                      >
                        {m.isActive ? 'Ativo' : 'Desativado'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={pager} label="materiais" />
          </div>
        )}
      </CollapsibleCard>

      <MaterialDrawer
        mode={mode}
        onClose={() => setMode({ kind: 'closed' })}
        onDone={() => {
          setMode({ kind: 'closed' });
          invalidate();
        }}
      />
    </>
  );
}

const EMPTY_MATERIAL = {
  code: '',
  description: '',
  unit: 'un',
  isSerialized: false,
  classCode: '',
  manufacturerRef: '',
  location: '',
  stockQty: '',
  isPreventive: false,
  supplierId: '',
  warrantyMonths: '',
  warrantyKm: '',
  reorderPoint: '',
  reorderQty: '',
};

function MaterialDrawer({
  mode,
  onClose,
  onDone,
}: {
  mode: Mode;
  onClose: () => void;
  onDone: () => void;
}) {
  const editing = mode.kind === 'edit' ? mode.material : null;
  const [form, setForm] = useState(EMPTY_MATERIAL);
  const [error, setError] = useState<string | null>(null);
  const suppliers = useQuery({
    queryKey: ['suppliers'],
    queryFn: () => api.get<SupplierRow[]>('/suppliers'),
    enabled: mode.kind !== 'closed',
  });

  useEffect(() => {
    setError(null);
    setForm(
      editing
        ? {
            code: editing.code,
            description: editing.description,
            unit: editing.unit,
            isSerialized: editing.isSerialized,
            classCode: editing.classCode ?? '',
            manufacturerRef: editing.manufacturerRef ?? '',
            location: editing.location ?? '',
            stockQty: String(editing.stockQty),
            isPreventive: editing.isPreventive,
            supplierId: editing.supplierId ?? '',
            warrantyMonths: editing.warrantyMonths === null ? '' : String(editing.warrantyMonths),
            warrantyKm: editing.warrantyKm === null ? '' : String(editing.warrantyKm),
            reorderPoint: editing.reorderPoint === null ? '' : String(editing.reorderPoint),
            reorderQty: editing.reorderQty === null ? '' : String(editing.reorderQty),
          }
        : EMPTY_MATERIAL,
    );
  }, [editing, mode.kind]);

  const save = useMutation({
    meta: { success: 'Material salvo' },
    mutationFn: (input: CreateMaterialInput) =>
      editing
        ? api.patch(`/plans/materials/${editing.id}`, input)
        : api.post('/plans/materials', input),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível salvar'),
  });
  const toggle = useMutation({
    meta: { success: 'Material atualizado' },
    mutationFn: () =>
      api.patch(`/plans/materials/${editing?.id}`, { isActive: !editing?.isActive }),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível salvar'),
  });

  const req = useRequired([
    { id: 'mat-code', label: 'Código', ok: Boolean(form.code.trim()) },
    { id: 'mat-unit', label: 'Unidade', ok: Boolean(form.unit.trim()) },
    { id: 'mat-description', label: 'Descrição', ok: form.description.trim().length >= 3 },
  ]);
  const submit = () => {
    const parsed = createMaterialSchema.safeParse({
      ...form,
      classCode: form.classCode || undefined,
      manufacturerRef: form.manufacturerRef || undefined,
      location: form.location || undefined,
      stockQty: form.stockQty === '' ? undefined : form.stockQty,
      supplierId: form.supplierId || undefined,
      warrantyMonths: form.warrantyMonths === '' ? undefined : form.warrantyMonths,
      warrantyKm: form.warrantyKm === '' ? undefined : form.warrantyKm,
      reorderPoint: form.reorderPoint === '' ? undefined : form.reorderPoint,
      reorderQty: form.reorderQty === '' ? undefined : form.reorderQty,
    });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Confira os campos e tente novamente.');
    setError(null);
    save.mutate(parsed.data);
  };

  return (
    <Drawer
      open={mode.kind !== 'closed'}
      onClose={onClose}
      eyebrow={editing ? `Material · ${editing.code}` : 'Novo material'}
      title={editing ? editing.description : 'Novo material'}
      description={
        editing && editing.kitCount > 0
          ? `Está em ${editing.kitCount} ${editing.kitCount === 1 ? 'kit vigente' : 'kits vigentes'}.`
          : 'Código, referência, prateleira e saldo do item no Almoxarifado.'
      }
      footer={
        <>
          {editing && (
            <button
              type="button"
              className={`tp-btn ${editing.isActive ? 'tp-btn--ghost is-danger' : 'tp-btn--secondary'}`}
              disabled={toggle.isPending}
              onClick={() => toggle.mutate()}
            >
              {editing.isActive ? 'Desativar' : 'Reativar'}
            </button>
          )}
          <MissingHint req={req} />
          <span style={{ flex: 1 }} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || save.isPending}
            onClick={submit}
          >
            {editing ? 'Salvar' : 'Criar material'}
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <div className="tp-grid-2">
          <label className="tp-field" {...req.mark('mat-code')}>
            <span className="tp-label">
              Código <span className="tp-label__required">obrigatório</span>
            </span>
            <input
              id="mat-code"
              className="tp-input"
              value={form.code}
              onChange={(e) => setForm((f) => ({ ...f, code: e.target.value.toUpperCase() }))}
              placeholder="FIL-OL-01"
            />
          </label>
          <label className="tp-field" {...req.mark('mat-unit')}>
            <span className="tp-label">
              Unidade <span className="tp-label__required">obrigatório</span>
            </span>
            <input
              id="mat-unit"
              className="tp-input"
              value={form.unit}
              onChange={(e) => setForm((f) => ({ ...f, unit: e.target.value }))}
              placeholder="un, L, kg"
              maxLength={8}
            />
          </label>
        </div>
        <label className="tp-field" {...req.mark('mat-description')}>
          <span className="tp-label">
            Descrição <span className="tp-label__required">obrigatório</span>
          </span>
          <input
            id="mat-description"
            className="tp-input"
            value={form.description}
            onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
            placeholder="Filtro de óleo"
          />
        </label>
        <div className="tp-grid-2">
          <label className="tp-field">
            <span className="tp-label">Referência do fabricante</span>
            <input
              className="tp-input"
              value={form.manufacturerRef}
              onChange={(e) => setForm((f) => ({ ...f, manufacturerRef: e.target.value }))}
              placeholder="0001801709"
            />
          </label>
          <label className="tp-field">
            <span className="tp-label">Classe contábil</span>
            <input
              className="tp-input tp-mono"
              value={form.classCode}
              onChange={(e) => setForm((f) => ({ ...f, classCode: e.target.value }))}
              placeholder="010102"
              maxLength={8}
            />
            <span className="tp-help">{materialGroupLabel(form.classCode || null)}</span>
          </label>
        </div>
        <div className="tp-grid-2">
          <label className="tp-field">
            <span className="tp-label">Prateleira / caixa</span>
            <input
              className="tp-input tp-mono"
              value={form.location}
              onChange={(e) => setForm((f) => ({ ...f, location: e.target.value.toUpperCase() }))}
              placeholder="I02 A01"
              maxLength={24}
            />
          </label>
          <label className="tp-field">
            <span className="tp-label">Saldo</span>
            <input
              className="tp-input"
              type="number"
              min={0}
              step="any"
              value={form.stockQty}
              onChange={(e) => setForm((f) => ({ ...f, stockQty: e.target.value }))}
            />
          </label>
        </div>
        <div className="tp-grid-2">
          <label className="tp-field">
            <span className="tp-label">Fornecedor</span>
            <select
              className="tp-select"
              value={form.supplierId}
              onChange={(e) => setForm((f) => ({ ...f, supplierId: e.target.value }))}
            >
              <option value="">—</option>
              {(suppliers.data ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <div className="tp-grid-2">
            <label className="tp-field">
              <span className="tp-label">Garantia (meses)</span>
              <input
                className="tp-input tp-input--num"
                type="number"
                min={0}
                value={form.warrantyMonths}
                onChange={(e) => setForm((f) => ({ ...f, warrantyMonths: e.target.value }))}
              />
            </label>
            <label className="tp-field">
              <span className="tp-label">Garantia (km)</span>
              <input
                className="tp-input tp-input--num"
                type="number"
                min={0}
                value={form.warrantyKm}
                onChange={(e) => setForm((f) => ({ ...f, warrantyKm: e.target.value }))}
              />
            </label>
          </div>
          <div className="tp-grid-2">
            <label className="tp-field">
              <span className="tp-label">Ponto de pedido</span>
              <input
                className="tp-input tp-input--num"
                type="number"
                min={0}
                value={form.reorderPoint}
                onChange={(e) => setForm((f) => ({ ...f, reorderPoint: e.target.value }))}
              />
            </label>
            <label className="tp-field">
              <span className="tp-label">Lote de reposição</span>
              <input
                className="tp-input tp-input--num"
                type="number"
                min={0}
                value={form.reorderQty}
                onChange={(e) => setForm((f) => ({ ...f, reorderQty: e.target.value }))}
              />
            </label>
            <span className="tp-help" style={{ gridColumn: '1 / -1' }}>Kanban: no ponto de pedido a tabela marca o item com Repor.</span>
          </div>
        </div>
        <label className="tp-check">
          <input
            type="checkbox"
            checked={form.isPreventive}
            onChange={(e) => setForm((f) => ({ ...f, isPreventive: e.target.checked }))}
          />
          Item da lista de componentes substituídos na preventiva
        </label>
        <label className="tp-check">
          <input
            type="checkbox"
            checked={form.isSerialized}
            onChange={(e) => setForm((f) => ({ ...f, isSerialized: e.target.checked }))}
          />
          Controlado por número de série (pool rotativo)
        </label>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}
