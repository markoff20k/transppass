import { brand } from '@/brand/brand';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookCheck, Package, Plus, Trash2 } from 'lucide-react';
import {
  FAST_TRACK_ENABLED,
  createFailureCatalogItemSchema,
  createReasonCodeSchema,
  REASON_CODE_LIST_LABELS,
  ReasonCodeList,
  createKitSchema,
  type CatalogKitRow,
  type CreateFailureCatalogItemInput,
  type CreateKitInput,
  type CreateReasonCodeInput,
  type FailureCatalogItem,
  type MaterialOption,
  type Paginated,
  type ReasonCode,
  type TransppassCodeRow,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { useUiState } from '@/features/auth/use-ui-pref';
import { formatDateTime } from '@/lib/format';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { FailureCodeRules } from '@/components/failure-code/failure-code-rules';
import { BrandLoader } from '@/components/brand/brand-loader';
import { SearchSelect } from '@/components/ui/search-select';
import { formatNumber } from '@/lib/format';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';

type CatalogSort = 'code' | 'description' | 'composite' | 'repair' | 'fieldRate';
type CodesSort = 'code' | 'description' | 'group';

/** Texto do selo de fast-track, com a inicial maiúscula como todo selo. */
const FAST_TRACK_LABEL = FAST_TRACK_ENABLED ? 'Fast-track' : 'Fast-track pausado';
/** Os selos da falha, como a coluna Regras mostra: é onde o filtro da coluna procura. */
const itemFlags = (i: FailureCatalogItem) =>
  [i.isSafety && 'Segurança', i.isFastTrack && FAST_TRACK_LABEL, i.isDeferrable && 'Deferível'].filter(Boolean).join(' ');

type Panel =
  | { kind: 'closed' }
  | { kind: 'item' }
  | { kind: 'reason'; list: ReasonCodeList }
  | { kind: 'kit'; item: FailureCatalogItem };

/**
 * RF-32/33 — catálogo de falhas e as cinco listas de códigos de motivo.
 *
 * As flags de fast-track e segurança dirigem o processo (RF-05/RF-06), mas
 * quais falhas recebem cada uma é questão aberta do PRD (seção 12). A tela
 * mostra a carga atual para essa conversa acontecer sobre dados.
 */
export function CatalogPage() {
  const queryClient = useQueryClient();
  const [panel, setPanel] = useState<Panel>({ kind: 'closed' });

  usePageHeader({
    eyebrow: 'Cadastros',
    title: 'Catálogo de falhas',
    description: 'Regras que dirigem o processo e as cinco listas de códigos de motivo.',
    actions: (
      <button
        type="button"
        className="tp-btn tp-btn--primary tp-btn--sm"
        onClick={() => setPanel({ kind: 'item' })}
      >
        <Plus size={14} /> Nova falha
      </button>
    ),
  });

  const items = useQuery({
    queryKey: ['catalog', 'items', 'all'],
    // O filtro por coluna roda no navegador: traz todas as páginas (o servidor entrega até 100 por vez),
    // para a busca enxergar o catálogo inteiro e a contagem mostrar o total.
    queryFn: async () => {
      const first = await api.get<Paginated<FailureCatalogItem>>('/catalog/items?perPage=100&page=1&onlyActive=false');
      const rest = await Promise.all(
        Array.from({ length: Math.max(0, first.meta.totalPages - 1) }, (_, i) =>
          api.get<Paginated<FailureCatalogItem>>(`/catalog/items?perPage=100&page=${i + 2}&onlyActive=false`),
        ),
      );
      const data = [first, ...rest].flatMap((p) => p.data);
      return { data, total: Math.max(first.meta.total, data.length) };
    },
  });
  const allItems = items.data?.data ?? [];
  const totalItems = items.data?.total ?? 0;
  // Filtros por coluna, salvos na conta; a versão em rascunho conta o catálogo inteiro.
  const filters = useTableFilters('cad-catalogo', allItems, [
    { key: 'code', kind: 'text', label: 'código', get: (i) => i.code },
    { key: 'description', kind: 'text', label: 'descrição', get: (i) => i.description },
    { key: 'composite', kind: 'text', label: 'código composto', get: (i) => (i.failureModeCode && i.subsystemCode ? `${i.failureModeCode}-${i.subsystemCode}` : i.system) },
    { key: 'flags', kind: 'text', label: 'regras', get: itemFlags },
    { key: 'repair', kind: 'number', label: 'reparo em minutos', get: (i) => i.estimatedRepairMinutes },
    { key: 'fieldRate', kind: 'number', label: 'taxa de campo em %', get: (i) => (i.fieldResolutionRate === null ? null : Math.round(i.fieldResolutionRate * 100)) },
    { key: 'kit', kind: 'none' },
  ]);

  const reasonCodes = useQuery({
    queryKey: ['catalog', 'reason-codes'],
    queryFn: () => api.get<ReasonCode[]>('/catalog/reason-codes?onlyActive=false'),
  });

  const byList = (list: ReasonCodeList) =>
    (reasonCodes.data ?? []).filter((rc) => rc.list === list);
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['catalog'] });
    void queryClient.invalidateQueries({ queryKey: ['plans', 'catalog-kits'] });
  };
  // Kaizen 2 — kit corretivo vigente de cada falha.
  const kits = useQuery({
    queryKey: ['plans', 'catalog-kits'],
    queryFn: () => api.get<CatalogKitRow[]>('/plans/catalog-kits'),
  });
  const kitOf = (itemId: string) =>
    (kits.data ?? []).find((k) => k.catalogItemId === itemId) ?? null;

  const [sort, toggleSort] = useSortState<CatalogSort>(
    'cad-catalogo.sort',
    { key: 'code', dir: 'desc' },
    { repair: 'desc', fieldRate: 'desc' },
  );
  const sortedItems = useSortedRows(filters.rows, sort, {
    code: (i) => i.code,
    description: (i) => i.description,
    composite: (i) =>
      i.failureModeCode && i.subsystemCode ? `${i.failureModeCode}-${i.subsystemCode}` : (i.system ?? null),
    repair: (i) => i.estimatedRepairMinutes ?? null,
    fieldRate: (i) => i.fieldResolutionRate,
  });
  const pager = usePager('catalogo', filters.rows.length, `${filters.resetKey}|${sort.key}:${sort.dir}`);
  return (
    <>
      <CatalogVersions items={allItems} onPublished={invalidate} />
      <CollapsibleCard
        id="cad-catalogo.falhas"
        className="tp-card"
        label="Falhas do catálogo"
        head={
          <>
            <div>
              <h3>Falhas do catálogo</h3>
              <span className="chart__hint">
                atalhos de falhas frequentes — cada um pré-preenche o código composto
              </span>
            </div>
            <FilterTools filters={filters}>
              {items.data ? `${totalItems.toLocaleString('pt-BR')} ${totalItems === 1 ? 'falha' : 'falhas'}` : null}
            </FilterTools>
          </>
        }
      >
        {items.isError ? (
          <QueryError onRetry={() => void items.refetch()} busy={items.isFetching} />
        ) : items.isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : allItems.length === 0 ? (
          <EmptyState
            title="Nenhuma falha no catálogo"
            hint="Cadastre as falhas frequentes: cada uma pré-preenche o código composto na triagem."
            action={
              <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setPanel({ kind: 'item' })}>
                <Plus size={14} aria-hidden /> Nova falha
              </button>
            }
          />
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters catalog-table">
              <thead>
                <tr>
                  <SortTh col="code" sort={sort} onSort={toggleSort}>Código</SortTh>
                  <SortTh col="description" sort={sort} onSort={toggleSort}>Descrição</SortTh>
                  <SortTh col="composite" sort={sort} onSort={toggleSort}>Código composto</SortTh>
                  <th>Regras</th>
                  <SortTh col="repair" sort={sort} onSort={toggleSort} className="is-num">Reparo (min)</SortTh>
                  <SortTh col="fieldRate" sort={sort} onSort={toggleSort} className="is-num">Taxa de campo</SortTh>
                  <th>Kit corretivo</th>
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={7}>Nenhuma falha com esses filtros.</FilterEmpty>
                {pager.slice(sortedItems).map((item) => (
                  <tr key={item.id} className={item.isActive ? undefined : 'is-inactive'}>
                    <td className="is-strong">{item.code}</td>
                    <td>{item.description}</td>
                    <td>
                      {item.failureModeCode && item.subsystemCode ? (
                        <code className="tp-code">
                          {item.failureModeCode}-{item.subsystemCode}
                        </code>
                      ) : (
                        <span className="tp-muted">{item.system ?? '—'}</span>
                      )}
                    </td>
                    <td>
                      <span className="tp-row catalog-table__flags">
                        {item.isSafety && (
                          <span className="tp-badge tp-badge--danger">Segurança</span>
                        )}
                        {item.isFastTrack && (
                          <span
                            className={`tp-badge ${FAST_TRACK_ENABLED ? 'tp-badge--brand' : ''}`}
                            title={FAST_TRACK_ENABLED ? undefined : 'Fast-track pausado: a marcação fica guardada e volta a valer quando o fast-track for religado'}
                          >
                            {FAST_TRACK_LABEL}
                          </span>
                        )}
                        {item.isDeferrable && <span className="tp-badge">Deferível</span>}
                      </span>
                    </td>
                    <td className="is-num">{item.estimatedRepairMinutes ?? '—'}</td>
                    <td className="is-num">
                      {item.fieldResolutionRate === null
                        ? '—'
                        : `${(item.fieldResolutionRate * 100).toFixed(0)}% (${item.fieldResolutionSamples})`}
                    </td>
                    <td>
                      {(() => {
                        const kit = kitOf(item.id);
                        return (
                          <button
                            type="button"
                            className="tp-btn tp-btn--ghost tp-btn--sm"
                            onClick={() => setPanel({ kind: 'kit', item })}
                          >
                            <Package size={13} />{' '}
                            {kit ? `${kit.items.length} ${kit.items.length === 1 ? 'item' : 'itens'} · v${kit.version}` : 'Montar kit'}
                          </button>
                        );
                      })()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={pager} label="falhas" />
          </div>
        )}
      </CollapsibleCard>

      <FailureCodeRules />

      <TransppassCodes />

      <CollapsibleCard
        id="cad-catalogo.motivos"
        className="tp-card"
        label="Códigos de motivo"
        head={
          <div>
            <h3>Códigos de motivo</h3>
            <span className="chart__hint">desativa, nunca exclui — registros antigos seguem legíveis</span>
          </div>
        }
      >
        <div className="tp-stack">
          <div className="tp-alert tp-alert--warning">
            O conteúdo definitivo das cinco listas precisa ser fechado por PCM, Estoque, Manutenção e
            Operação. O que está aqui é a carga inicial.
          </div>
          {reasonCodes.isError ? (
            <QueryError onRetry={() => void reasonCodes.refetch()} busy={reasonCodes.isFetching} />
          ) : reasonCodes.isPending ? (
            <BrandLoader size={40} label="Carregando" />
          ) : (reasonCodes.data ?? []).length === 0 ? (
            <EmptyState
              title="Nenhum código de motivo cadastrado"
              hint="Escolha a lista do primeiro código."
              action={
                <>
                  {Object.values(ReasonCodeList).map((list) => (
                    <button key={list} type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setPanel({ kind: 'reason', list })}>
                      <Plus size={14} aria-hidden /> {REASON_CODE_LIST_LABELS[list]}
                    </button>
                  ))}
                </>
              }
            />
          ) : (
            <div className="catalog-reasons">
              {Object.values(ReasonCodeList).map((list) => (
                <div key={list} className="catalog-reasons__col">
                  <h4>{REASON_CODE_LIST_LABELS[list]}</h4>
                  <ul className="catalog-reasons__list">
                    {byList(list).map((rc) => (
                      <li key={rc.id} className={rc.isActive ? undefined : 'is-inactive'}>
                        <b>{rc.code}</b>
                        <span>
                          {rc.description}
                          {!rc.isActive && ' (inativo)'}
                        </span>
                      </li>
                    ))}
                    {byList(list).length === 0 && <li className="is-empty">Lista vazia</li>}
                  </ul>
                  <button
                    type="button"
                    className="tp-btn tp-btn--ghost tp-btn--sm"
                    onClick={() => setPanel({ kind: 'reason', list })}
                    aria-label={`Novo código em ${REASON_CODE_LIST_LABELS[list]}`}
                  >
                    <Plus size={14} aria-hidden /> Novo código
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </CollapsibleCard>

      <NewItemDrawer
        open={panel.kind === 'item'}
        onClose={() => setPanel({ kind: 'closed' })}
        onDone={() => {
          setPanel({ kind: 'closed' });
          invalidate();
        }}
      />
      <NewReasonDrawer
        list={panel.kind === 'reason' ? panel.list : null}
        onClose={() => setPanel({ kind: 'closed' })}
        onDone={() => {
          setPanel({ kind: 'closed' });
          invalidate();
        }}
      />
      <CorrectiveKitDrawer
        item={panel.kind === 'kit' ? panel.item : null}
        kit={panel.kind === 'kit' ? kitOf(panel.item.id) : null}
        onClose={() => setPanel({ kind: 'closed' })}
        onDone={() => {
          setPanel({ kind: 'closed' });
          invalidate();
        }}
      />
    </>
  );
}

function NewItemDrawer({
  open,
  onClose,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    reset,
    watch,
    formState: { errors },
  } = useForm<CreateFailureCatalogItemInput>({
    resolver: zodResolver(createFailureCatalogItemSchema),
    defaultValues: { isFastTrack: false, isSafety: false, isDeferrable: true },
  });

  const isSafety = watch('isSafety');
  const req = useRequired([
    { id: 'ci-code', label: 'Código', ok: Boolean((watch('code') ?? '').trim()) },
    { id: 'ci-desc', label: 'Descrição', ok: (watch('description') ?? '').trim().length >= 3 },
  ]);

  const mutation = useMutation({
    meta: { success: 'Falha adicionada ao rascunho' },
    mutationFn: (input: CreateFailureCatalogItemInput) =>
      api.post<FailureCatalogItem>('/catalog/items', input),
    onSuccess: () => {
      reset();
      setError(null);
      onDone();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao criar a falha'),
  });

  return (
    <Drawer
      open={open}
      onClose={onClose}
      eyebrow="Catálogo · versão rascunho"
      title="Nova falha"
      description="Entra na versão rascunho. A versão publicada não muda mais."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="submit"
            form="item-form"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || mutation.isPending}
          >
            {mutation.isPending ? 'Salvando' : 'Criar falha'}
          </button>
        </>
      }
    >
      <form
        id="item-form"
        className="tp-stack"
        onSubmit={handleSubmit((v) => mutation.mutate(v))}
        noValidate
      >
        <div className="tp-facts">
          <div className="tp-field" {...req.mark('ci-code')}>
            <label className="tp-label" htmlFor="ci-code">
              Código <span className="tp-label__required">obrigatório</span>
            </label>
            <input
              id="ci-code"
              className="tp-input"
              placeholder="ELE-ALT-02"
              {...register('code')}
            />
            {errors.code && <span className="tp-error">{errors.code.message}</span>}
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="ci-min">
              Reparo estimado (min)
            </label>
            <input
              id="ci-min"
              className="tp-input tp-input--num"
              type="number"
              {...register('estimatedRepairMinutes')}
            />
          </div>
          <div className="tp-field is-full" {...req.mark('ci-desc')}>
            <label className="tp-label" htmlFor="ci-desc">
              Descrição <span className="tp-label__required">obrigatório</span>
            </label>
            <input id="ci-desc" className="tp-input" {...register('description')} />
            {errors.description && <span className="tp-error">{errors.description.message}</span>}
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="ci-sys">
              Sistema
            </label>
            <input id="ci-sys" className="tp-input" {...register('system')} />
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="ci-sub">
              Subsistema
            </label>
            <input id="ci-sub" className="tp-input" {...register('subsystem')} />
          </div>
          <div className="tp-field is-full">
            <label className="tp-label" htmlFor="ci-cause">
              Causa provável
            </label>
            <input id="ci-cause" className="tp-input" {...register('probableCause')} />
          </div>
        </div>

        <div className="tp-stack tp-stack--tight">
          <h3>Regras que dirigem o processo</h3>
          <label className="tp-check">
            <input type="checkbox" {...register('isSafety')} /> Segurança — bloqueia retorno à linha
            e deferimento
          </label>
          <label className="tp-check">
            <input type="checkbox" {...register('isFastTrack')} /> Fast-track — abre OS e prioriza
            sozinho ao recolher
          </label>
          {!FAST_TRACK_ENABLED && <span className="tp-help">Fast-track pausado: a marcação fica guardada e volta a valer quando o fast-track for religado.</span>}
          <label className="tp-check">
            <input type="checkbox" disabled={isSafety} {...register('isDeferrable')} /> Deferível —
            pode esperar a parada programada
          </label>
          {isSafety && <span className="tp-help">Falha de segurança nunca é deferível.</span>}
          {errors.isDeferrable && <span className="tp-error">{errors.isDeferrable.message}</span>}
        </div>

        {error && <div className="tp-alert tp-alert--danger">{error}</div>}
      </form>
    </Drawer>
  );
}

/**
 * Kaizen 2 — o kit corretivo da falha: o que o Estoque separa quando esta
 * falha recolhe um carro. Mudar os itens cria versão nova, como no preventivo.
 */
function CorrectiveKitDrawer({
  item,
  kit,
  onClose,
  onDone,
}: {
  item: FailureCatalogItem | null;
  kit: CatalogKitRow | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [items, setItems] = useState<{ materialId: string; quantity: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const materials = useQuery({
    queryKey: ['materials', 'catalog'],
    queryFn: () => api.get<MaterialOption[]>('/materials/catalog'),
    enabled: Boolean(item),
  });
  const byId = new Map((materials.data ?? []).map((m) => [m.id, m]));
  useEffect(() => {
    setError(null);
    setItems(
      (kit?.items ?? []).map((i) => ({ materialId: i.materialId, quantity: String(i.quantity) })),
    );
  }, [item, kit]);
  const save = useMutation({
    meta: { success: 'Kit corretivo salvo' },
    mutationFn: (input: CreateKitInput) => api.post(`/plans/catalog-items/${item?.id}/kit`, input),
    onSuccess: onDone,
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Não foi possível salvar o kit'),
  });
  const submit = () => {
    if (!item) return;
    const parsed = createKitSchema.safeParse({
      code: kit?.code ?? `KIT-${item.code}`,
      name: kit?.name ?? `Kit corretivo — ${item.description}`,
      items: items.filter((i) => i.materialId),
    });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Dados inválidos');
    if (parsed.data.items.length === 0) return setError('Acrescente ao menos um material');
    setError(null);
    save.mutate(parsed.data);
  };
  const req = useRequired([
    { id: 'kit-materials', label: 'Materiais do kit', ok: items.some((i) => i.materialId) },
  ]);
  const setItem = (i: number, patch: Partial<{ materialId: string; quantity: string }>) =>
    setItems((rows) => rows.map((it, j) => (j === i ? { ...it, ...patch } : it)));
  return (
    <Drawer
      open={Boolean(item)}
      onClose={onClose}
      eyebrow={item ? `${item.code} · ${item.description}` : undefined}
      title={kit ? `Kit corretivo · v${kit.version}` : 'Montar kit corretivo'}
      description="O que o Estoque separa quando esta falha recolhe um carro. Na OS, a sub-OS pede o kit inteiro com um clique."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || save.isPending}
            onClick={submit}
          >
            {kit ? 'Salvar nova versão' : 'Criar kit'}
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <div className="tp-field field-materials" {...req.mark('kit-materials')}>
          <span className="tp-label">
            Materiais do kit <span className="tp-label__required">obrigatório</span>
          </span>
          {items.length === 0 && <span className="tp-help">Nenhum item ainda.</span>}
          {items.map((it, i) => (
            <div key={i} className="field-materials__row field-materials__row--kit">
              <SearchSelect
                id={i === 0 ? 'kit-materials' : undefined}
                value={it.materialId}
                onChange={(id) => setItem(i, { materialId: id })}
                placeholder="Código, descrição ou referência"
                options={(materials.data ?? []).map((m) => ({
                  id: m.id,
                  label: m.description,
                  hint: `${m.code}${m.manufacturerRef ? ` · ${m.manufacturerRef}` : ''} · saldo ${formatNumber(m.stockQty)}`,
                }))}
              />
              <input
                className="tp-input"
                type="number"
                min={0}
                step="any"
                value={it.quantity}
                placeholder={byId.get(it.materialId)?.unit ?? 'qtd'}
                onChange={(e) => setItem(i, { quantity: e.target.value })}
              />
              <button
                type="button"
                className="tp-btn tp-btn--ghost tp-btn--sm"
                aria-label="Remover"
                onClick={() => setItems((rows) => rows.filter((_, j) => j !== i))}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          <button
            id={items.length === 0 ? 'kit-materials' : undefined}
            type="button"
            className="tp-btn tp-btn--ghost tp-btn--sm"
            style={{ justifySelf: 'start' }}
            onClick={() => setItems((rows) => [...rows, { materialId: '', quantity: '1' }])}
          >
            <Plus size={14} /> Adicionar material
          </button>
        </div>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}

function NewReasonDrawer({
  list,
  onClose,
  onDone,
}: {
  list: ReasonCodeList | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    reset,
    watch,
    formState: { errors },
  } = useForm<CreateReasonCodeInput>({ resolver: zodResolver(createReasonCodeSchema) });
  const req = useRequired([
    { id: 'rc-code', label: 'Código', ok: Boolean((watch('code') ?? '').trim()) },
    { id: 'rc-desc', label: 'Descrição', ok: (watch('description') ?? '').trim().length >= 3 },
  ]);

  const mutation = useMutation({
    meta: { success: 'Código de motivo criado' },
    mutationFn: (input: CreateReasonCodeInput) =>
      api.post<ReasonCode>('/catalog/reason-codes', input),
    onSuccess: () => {
      reset();
      setError(null);
      onDone();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao criar o código'),
  });

  if (!list) return null;

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow="Código de motivo"
      title={REASON_CODE_LIST_LABELS[list]}
      description="Códigos são desativados, nunca excluídos."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="submit"
            form="reason-form"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || mutation.isPending}
          >
            {mutation.isPending ? 'Salvando' : 'Criar código'}
          </button>
        </>
      }
    >
      <form
        id="reason-form"
        className="tp-stack"
        onSubmit={handleSubmit((v) => mutation.mutate({ ...v, list }))}
        noValidate
      >
        <input type="hidden" value={list} {...register('list')} />
        <div className="tp-field" {...req.mark('rc-code')}>
          <label className="tp-label" htmlFor="rc-code">
            Código <span className="tp-label__required">obrigatório</span>
          </label>
          <input id="rc-code" className="tp-input" placeholder="SEG" {...register('code')} />
          {errors.code && <span className="tp-error">{errors.code.message}</span>}
        </div>
        <div className="tp-field" {...req.mark('rc-desc')}>
          <label className="tp-label" htmlFor="rc-desc">
            Descrição <span className="tp-label__required">obrigatório</span>
          </label>
          <input id="rc-desc" className="tp-input" {...register('description')} />
          {errors.description && <span className="tp-error">{errors.description.message}</span>}
        </div>
        {error && <div className="tp-alert tp-alert--danger">{error}</div>}
      </form>
    </Drawer>
  );
}

interface CatalogVersion {
  id: string;
  version: number;
  notes: string | null;
  publishedAt: string | null;
  createdAt: string;
}

/**
 * RF-32 — o catálogo é versionado: a constatação de campo nunca reescreve a
 * versão sob a qual um evento passado foi registrado. Itens novos entram no
 * rascunho; publicar é o que os põe em uso.
 */
function CatalogVersions({
  items,
  onPublished,
}: {
  items: FailureCatalogItem[];
  onPublished: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const published = useQuery({
    queryKey: ['catalog', 'versions', 'published'],
    queryFn: () => api.get<CatalogVersion | null>('/catalog/versions/published'),
  });
  const draft = useQuery({
    queryKey: ['catalog', 'versions', 'draft'],
    queryFn: () => api.get<CatalogVersion>('/catalog/versions/draft'),
  });
  const publish = useMutation({
    meta: { success: 'Catálogo publicado — já vale na triagem e nas OS' },
    mutationFn: () => api.post(`/catalog/versions/${draft.data?.id}/publish`),
    onSuccess: () => {
      setError(null);
      onPublished();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível publicar'),
  });
  const draftItems = draft.data ? items.filter((i) => i.versionId === draft.data!.id).length : 0;
  return (
    <section className="catalog-versions">
      <KpiRow label="Versões do catálogo" loading={published.isPending || draft.isPending}>
        <Kpi
          name="Versão em uso"
          value={published.data ? `v${published.data.version}` : null}
          reading={
            published.isError
              ? 'a que vale na triagem e nas OS'
              : published.data?.publishedAt
              ? `publicada em ${formatDateTime(published.data.publishedAt)}`
              : 'nenhuma publicada'
          }
        />
        <Kpi
          name="Rascunho"
          value={draft.data ? `v${draft.data.version}` : null}
          tone={draftItems > 0 ? 'warn' : 'neutral'}
          reading={draft.isError ? 'itens novos a publicar' : `${draftItems} ${draftItems === 1 ? 'item' : 'itens'} a publicar`}
        />
      </KpiRow>
      <div className="catalog-versions__action">
        <p className="tp-muted">
          Itens novos entram no rascunho. Publicar põe a versão em uso para triagem, socorro e OS;
          eventos antigos continuam na versão em que foram registrados.
        </p>
        <button
          type="button"
          className="tp-btn tp-btn--primary tp-btn--sm"
          disabled={!draft.data || draftItems === 0 || publish.isPending}
          onClick={() => publish.mutate()}
        >
          <BookCheck size={14} />{' '}
          {publish.isPending ? 'Publicando' : draft.data ? `Publicar v${draft.data.version}` : 'Publicar'}
        </button>
        {error && <span className="tp-error">{error}</span>}
      </div>
    </section>
  );
}

/** A classificação que a Transppass usa hoje (defeito alegado × defeito constatado), lado a lado com o padrão de codificação. */
function TransppassCodes() {
  const codes = useQuery({
    queryKey: ['catalog', 'transppass-codes'],
    queryFn: () => api.get<TransppassCodeRow[]>('/catalog/transppass-codes'),
    staleTime: 300_000,
  });
  const [kind, setKind] = useUiState<'ALEGADO' | 'CONSTATADO'>(
    'cad-catalogo.codesKind',
    'CONSTATADO',
  );
  const ofKind = (codes.data ?? []).filter((c) => c.kind === kind);
  const codeFilters = useTableFilters('cad-catalogo.codigos', ofKind, [
    { key: 'code', kind: 'text', label: 'código', get: (c) => c.code, placeholder: 'Cód.' },
    { key: 'description', kind: 'text', label: 'descrição', get: (c) => c.description },
    { key: 'group', kind: 'text', label: 'grupo', get: (c) => c.group },
  ]);
  const rows = codeFilters.rows;
  const [codesSort, toggleCodesSort] = useSortState<CodesSort>('cad-catalogo.codesSort', { key: 'code', dir: 'desc' });
  const sortedRows = useSortedRows(rows, codesSort, {
    code: (c) => c.code,
    description: (c) => c.description,
    group: (c) => c.group ?? null,
  });
  const codesPager = usePager('codigos-transppass', rows.length, `${kind}|${codeFilters.resetKey}|${codesSort.key}:${codesSort.dir}`);
  if (!codes.data || codes.data.length === 0) return null;
  const fichas = codes.data.filter((c) => c.kind === 'FICHA');
  return (
    <CollapsibleCard
      id="cad-catalogo.classificacao"
      className="tp-card"
      label={`Classificação da ${brand.name}`}
      head={
        <>
        <div>
          <h3>{`Classificação da ${brand.name}`}</h3>
          <span className="chart__hint">
            os códigos do sistema atual (arquivo "Serviços"): o que o motorista alega e o que a
            oficina constata. O de-para com o padrão Modo × Subsistema é o próximo passo.
          </span>
        </div>
        <FilterTools filters={codeFilters} />
        <div className="tp-segmented" role="radiogroup" aria-label="Tabela">
          <button
            type="button"
            role="radio"
            aria-checked={kind === 'ALEGADO'}
            className={`tp-segmented__item${kind === 'ALEGADO' ? ' is-active' : ''}`}
            onClick={() => setKind('ALEGADO')}
          >
            Defeito alegado · {codes.data.filter((c) => c.kind === 'ALEGADO').length}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={kind === 'CONSTATADO'}
            className={`tp-segmented__item${kind === 'CONSTATADO' ? ' is-active' : ''}`}
            onClick={() => setKind('CONSTATADO')}
          >
            Defeito constatado · {codes.data.filter((c) => c.kind === 'CONSTATADO').length}
          </button>
        </div>
        </>
      }
    >
      <div className="tp-stack">
      <div className="tp-table-wrap">
        <table className="tp-table tp-table--compact tp-table--filters catalog-codes">
          <thead>
            <tr>
              <SortTh col="code" sort={codesSort} onSort={toggleCodesSort}>Código</SortTh>
              <SortTh col="description" sort={codesSort} onSort={toggleCodesSort}>Descrição</SortTh>
              <SortTh col="group" sort={codesSort} onSort={toggleCodesSort}>Grupo</SortTh>
            </tr>
            <FilterRow filters={codeFilters} />
          </thead>
          <tbody>
            <FilterEmpty filters={codeFilters} colSpan={3}>Nenhum código com esses filtros.</FilterEmpty>
            {codesPager.slice(sortedRows).map((c) => (
              <tr key={`${c.kind}-${c.code}`}>
                <td className="tp-mono is-strong">{c.code}</td>
                <td>{c.description}</td>
                <td className="tp-muted">{c.group ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <Pager pager={codesPager} label="códigos" />
      </div>
      {fichas.length > 0 && (
        <p className="tp-muted" style={{ margin: 0, fontSize: 'var(--tp-text-xs)' }}>
          Tipos de ficha: {fichas.map((f) => `${f.code} ${f.description}`).join(' · ')}
        </p>
      )}
      </div>
    </CollapsibleCard>
  );
}
