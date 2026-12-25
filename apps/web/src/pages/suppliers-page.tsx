import { Fragment, useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus } from 'lucide-react';
import { createSupplierSchema, type CreateSupplierInput, type SupplierRow } from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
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
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';

type SupplierSort = 'name' | 'claimSlaDays' | 'materials' | 'rejections90d' | 'claimsOpen';
type Mode = { kind: 'closed' } | { kind: 'create' } | { kind: 'edit'; supplier: SupplierRow };

/**
 * Kaizen — gestão de fornecedores (roadmap, médio prazo): quem fornece cada
 * peça, com que SLA de resposta à garantia, e quantas reprovações o
 * laboratório registrou nos últimos 90 dias.
 */
export function SuppliersPage() {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<Mode>({ kind: 'closed' });
  usePageHeader({
    eyebrow: 'Cadastros',
    title: 'Fornecedores',
    description: 'Quem fornece as peças e o prazo de resposta à garantia. A reincidência vem do laboratório de inspeção.',
    actions: (
      <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={() => setMode({ kind: 'create' })}>
        <Plus size={14} /> Novo fornecedor
      </button>
    ),
  });
  const { data, isPending, isError, isFetching, refetch } = useQuery({ queryKey: ['suppliers'], queryFn: () => api.get<SupplierRow[]>('/suppliers') });
  const rows = data ?? [];
  const active = rows.filter((s) => s.isActive);
  const withRejections = active.filter((s) => s.rejections90d > 0).length;
  const claimsOpen = active.reduce((sum, s) => sum + s.claimsOpen, 0);
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ['suppliers'] });

  const [sort, toggleSort] = useSortState<SupplierSort>('fornecedores.sort', { key: 'name', dir: 'desc' }, { claimSlaDays: 'desc', materials: 'desc', rejections90d: 'desc', claimsOpen: 'desc' });
  // Filtros por coluna, salvos na conta: os números do topo contam todos os fornecedores, a tabela só o que passa.
  const filters = useTableFilters('fornecedores', rows, [
    { key: 'name', kind: 'text', label: 'fornecedor', get: (s) => `${s.name} ${s.cnpj ?? ''}`, placeholder: 'Nome, CNPJ' },
    { key: 'contact', kind: 'text', label: 'contato', get: (s) => s.contact },
    { key: 'claimSlaDays', kind: 'number', label: 'prazo de resposta da garantia em dias', get: (s) => s.claimSlaDays },
    { key: 'materials', kind: 'number', label: 'materiais', get: (s) => s.materials },
    { key: 'rejections90d', kind: 'number', label: 'reprovações em 90 dias', get: (s) => s.rejections90d, placeholder: '>0' },
    { key: 'claimsOpen', kind: 'number', label: 'reclamações abertas', get: (s) => s.claimsOpen, placeholder: '>0' },
    { key: 'actions', kind: 'none' },
  ]);
  // Os indicadores do topo ligam e desligam o filtro ">0" da coluna correspondente.
  const rejectionsOn = filters.values.rejections90d === '>0';
  const claimsOn = filters.values.claimsOpen === '>0';
  const toggleFilter = (key: 'rejections90d' | 'claimsOpen') => (filters.values[key] === '>0' ? filters.set(key, '') : filters.only(key, '>0'));
  const linkedMaterials = active.reduce((sum, s) => sum + s.materials, 0);
  const sorted = useSortedRows(filters.rows, sort, {
    name: (s) => s.name,
    claimSlaDays: (s) => s.claimSlaDays,
    materials: (s) => s.materials,
    rejections90d: (s) => s.rejections90d,
    claimsOpen: (s) => s.claimsOpen,
  });
  const pager = usePager('fornecedores', filters.rows.length, `${filters.resetKey}|${sort.key}:${sort.dir}`);
  return (
    <>
      <KpiRow label="Indicadores dos fornecedores" loading={isPending}>
        <Kpi name="Fornecedores ativos" value={isError ? null : active.length} reading={isError ? 'com materiais vinculados' : `${linkedMaterials.toLocaleString('pt-BR')} ${linkedMaterials === 1 ? 'material vinculado' : 'materiais vinculados'}`} />
        <Kpi
          name="Com peça reprovada"
          value={isError ? null : withRejections}
          tone={isError ? 'neutral' : withRejections ? 'warn' : 'good'}
          reading="em 90 dias, no laboratório"
          readingExtra=" de inspeção"
          action={withRejections > 0 || rejectionsOn ? { label: 'Ver os fornecedores', short: 'Ver', onClick: () => toggleFilter('rejections90d') } : undefined}
          selected={withRejections > 0 || rejectionsOn ? rejectionsOn : undefined}
        />
        <Kpi
          name="Reclamações de garantia"
          value={isError ? null : claimsOpen}
          tone={isError ? 'neutral' : claimsOpen ? 'warn' : 'good'}
          reading="abertas, aguardando resposta"
          readingExtra=" do fornecedor"
          action={claimsOpen > 0 || claimsOn ? { label: 'Ver os fornecedores', short: 'Ver', onClick: () => toggleFilter('claimsOpen') } : undefined}
          selected={claimsOpen > 0 || claimsOn ? claimsOn : undefined}
        />
      </KpiRow>
      <CollapsibleCard
        id="fornecedores.lista"
        className="tp-card"
        label="Fornecedores"
        head={
          <>
            <div><h3>Fornecedores</h3><span className="chart__hint">clique na linha para editar</span></div>
            <FilterTools filters={filters}>{data ? `${rows.length.toLocaleString('pt-BR')} ${rows.length === 1 ? 'fornecedor' : 'fornecedores'}` : null}</FilterTools>
          </>
        }
      >
        {isError ? (
          <QueryError onRetry={() => void refetch()} busy={isFetching} />
        ) : isPending ? <BrandLoader size={40} label="Carregando" /> : rows.length === 0 ? (
          <EmptyState
            title="Nenhum fornecedor cadastrado"
            hint="Cadastre quem fornece as peças para acompanhar o prazo de resposta da garantia."
            action={<button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setMode({ kind: 'create' })}><Plus size={14} aria-hidden /> Novo fornecedor</button>}
          />
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters">
              {/* Títulos curtos: as seis colunas cabem no notebook sem rolar de lado. O Contato pede a largura do próprio texto e só quebra, depois do @, quando a tela aperta. */}
              <thead>
                <tr>
                  <SortTh col="name" sort={sort} onSort={toggleSort}>Fornecedor</SortTh>
                  <th>Contato</th>
                  <SortTh col="claimSlaDays" sort={sort} onSort={toggleSort} className="is-num">Prazo de resposta (dias)</SortTh>
                  <SortTh col="materials" sort={sort} onSort={toggleSort} className="is-num">Materiais</SortTh>
                  <SortTh col="rejections90d" sort={sort} onSort={toggleSort} className="is-num">Reprov. 90 d</SortTh>
                  <SortTh col="claimsOpen" sort={sort} onSort={toggleSort} className="is-num">Reclamações</SortTh>
                  <th className="is-action" aria-label="Ações" />
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={7}>Nenhum fornecedor com esses filtros.</FilterEmpty>
                {pager.slice(sorted).map((s) => (
                  <tr key={s.id} className={`is-clickable${s.isActive ? '' : ' is-inactive'}`} tabIndex={0} onClick={() => setMode({ kind: 'edit', supplier: s })} onKeyDown={(e) => e.key === 'Enter' && setMode({ kind: 'edit', supplier: s })}>
                    <td className="is-strong">{s.name}{s.cnpj && <span className="mat-sub">{s.cnpj}</span>}</td>
                    <td className="tp-muted" style={{ whiteSpace: 'normal', overflowWrap: 'break-word', minWidth: 180 }}>{s.contact ? breakAtSign(s.contact) : '—'}</td>
                    <td className="is-num">{s.claimSlaDays ?? '—'}</td>
                    <td className="is-num">{s.materials}</td>
                    <td className={`is-num${s.rejections90d ? ' tp-error' : ''}`}>{s.rejections90d}</td>
                    <td className="is-num">{s.claimsOpen}</td>
                    <td className="is-action"><button type="button" className="tp-btn tp-btn--ghost tp-btn--sm"><Pencil size={14} aria-hidden /> Editar</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={pager} label="fornecedores" />
          </div>
        )}
      </CollapsibleCard>
      <SupplierDrawer mode={mode} onClose={() => setMode({ kind: 'closed' })} onDone={() => { setMode({ kind: 'closed' }); invalidate(); }} />
    </>
  );
}

/** E-mail longo quebra depois do @, nunca no meio da palavra. */
function breakAtSign(text: string) {
  const parts = text.split('@');
  return parts.map((part, i) => (i < parts.length - 1 ? <Fragment key={i}>{part}@<wbr /></Fragment> : part));
}

const EMPTY = { name: '', cnpj: '', contact: '', claimSlaDays: '' };

function SupplierDrawer({ mode, onClose, onDone }: { mode: Mode; onClose: () => void; onDone: () => void }) {
  const editing = mode.kind === 'edit' ? mode.supplier : null;
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setError(null);
    setForm(editing ? { name: editing.name, cnpj: editing.cnpj ?? '', contact: editing.contact ?? '', claimSlaDays: editing.claimSlaDays === null ? '' : String(editing.claimSlaDays) } : EMPTY);
  }, [editing, mode.kind]);
  const save = useMutation({
    meta: { success: 'Fornecedor salvo' },
    mutationFn: (input: CreateSupplierInput) => (editing ? api.patch(`/suppliers/${editing.id}`, input) : api.post('/suppliers', input)),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível salvar'),
  });
  const toggle = useMutation({
    meta: { success: 'Fornecedor atualizado' },
    mutationFn: () => api.patch(`/suppliers/${editing?.id}`, { isActive: !editing?.isActive }),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível salvar'),
  });
  const req = useRequired([{ id: 'sup-name', label: 'Nome', ok: form.name.trim().length >= 2 }]);
  const submit = () => {
    const parsed = createSupplierSchema.safeParse({ ...form, cnpj: form.cnpj || undefined, contact: form.contact || undefined, claimSlaDays: form.claimSlaDays === '' ? undefined : form.claimSlaDays });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Dados inválidos');
    setError(null);
    save.mutate(parsed.data);
  };
  return (
    <Drawer open={mode.kind !== 'closed'} onClose={onClose} eyebrow={editing ? 'Fornecedor' : 'Novo fornecedor'} title={editing ? editing.name : 'Cadastrar fornecedor'}
      description="O prazo de resposta é o tempo acordado para o fornecedor responder a uma reclamação de garantia."
      footer={<>
        {editing && <button type="button" className={`tp-btn ${editing.isActive ? 'tp-btn--ghost is-danger' : 'tp-btn--secondary'}`} disabled={toggle.isPending} onClick={() => toggle.mutate()}>{editing.isActive ? 'Desativar' : 'Reativar'}</button>}
        <MissingHint req={req} />
        <span style={{ flex: 1 }} />
        <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
        <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || save.isPending} onClick={submit}>{editing ? 'Salvar' : 'Cadastrar'}</button>
      </>}>
      <div className="tp-stack">
        <label className="tp-field" {...req.mark('sup-name')}><span className="tp-label">Nome <span className="tp-label__required">obrigatório</span></span><input id="sup-name" className="tp-input" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} /></label>
        <div className="tp-grid-2">
          <label className="tp-field"><span className="tp-label">CNPJ</span><input className="tp-input tp-mono" value={form.cnpj} onChange={(e) => setForm((f) => ({ ...f, cnpj: e.target.value }))} placeholder="00.000.000/0000-00" /></label>
          <label className="tp-field"><span className="tp-label">Prazo de resposta da garantia (dias)</span><input className="tp-input tp-input--num" type="number" min={0} value={form.claimSlaDays} onChange={(e) => setForm((f) => ({ ...f, claimSlaDays: e.target.value }))} /></label>
        </div>
        <label className="tp-field"><span className="tp-label">Contato</span><input className="tp-input" value={form.contact} onChange={(e) => setForm((f) => ({ ...f, contact: e.target.value }))} placeholder="nome, telefone ou e-mail" /></label>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}
