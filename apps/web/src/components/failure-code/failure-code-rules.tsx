import { Fragment, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import {
  FAST_TRACK_ENABLED,
  FAILURE_MODES,
  POSITION_OPTIONS,
  VMRS_SUBSYSTEMS,
  VMRS_SYSTEMS,
  createFailureCodeRuleSchema,
  failureModeByCode,
  subsystemByCode,
  systemByCode,
  type CreateFailureCodeRuleInput,
  type FailureCodeRule,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { useFailureRules } from './failure-code.utils';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';

type RuleSort = 'appliesTo' | 'code';

const POSITION_TYPE_LABELS = { NONE: 'nenhuma', AXLE: 'só eixo', SIDE: 'só lado', AXLE_SIDE: 'eixo × lado' } as const;

/** Texto do selo de fast-track, com a inicial maiúscula como todo selo. */
const FAST_TRACK_LABEL = FAST_TRACK_ENABLED ? 'Fast-track' : 'Fast-track pausado';

const ruleCode = (r: FailureCodeRule) => [r.failureModeCode ?? '**', r.subsystemCode ?? '***-***'].join('-');
/** Os selos da regra, como a coluna Flags mostra. */
const ruleFlags = (r: FailureCodeRule) =>
  [r.isSafety && 'segurança', r.isFastTrack && FAST_TRACK_LABEL, r.isDeferrable ? 'deferível' : 'não deferível'].filter(Boolean).join(' ');

/**
 * O que o PCM administra no padrão de codificação: as regras de criticidade
 * (fast-track, segurança, deferível) por Modo, Subsistema ou combinação. As
 * tabelas de referência ficam ao lado, só para consulta — são padrão técnico.
 */
export function FailureCodeRules() {
  const queryClient = useQueryClient();
  const rules = useFailureRules();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = useMutation({
    mutationFn: (r: FailureCodeRule) => api.patch(`/catalog/failure-rules/${r.id}`, { isActive: !r.isActive }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['catalog', 'failure-rules'] }),
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível salvar'),
  });

  const describe = (r: FailureCodeRule) => {
    const mode = failureModeByCode(r.failureModeCode);
    const sub = subsystemByCode(r.subsystemCode);
    if (mode && sub) return `${mode.name} em ${sub.name}`;
    if (sub) return `${sub.name} — qualquer modo`;
    if (mode) return `${mode.name} — qualquer subsistema`;
    return '—';
  };

  const [sort, toggleSort] = useSortState<RuleSort>('regras-criticidade.sort', { key: 'code', dir: 'desc' });
  // Filtros por coluna, salvos na conta; as três tabelas de referência ao lado têm os seus.
  const filters = useTableFilters('regras-criticidade', rules.data ?? [], [
    { key: 'appliesTo', kind: 'text', label: 'modo ou subsistema', get: (r) => describe(r) },
    { key: 'code', kind: 'text', label: 'código', get: ruleCode },
    { key: 'flags', kind: 'text', label: 'flags', get: ruleFlags },
    { key: 'note', kind: 'text', label: 'observação', get: (r) => r.note },
    { key: 'actions', kind: 'none' },
  ]);
  const modeFilters = useTableFilters('regras-criticidade.modos', FAILURE_MODES, [
    { key: 'code', kind: 'text', label: 'código', get: (m) => m.code, placeholder: 'Cód.' },
    { key: 'mode', kind: 'text', label: 'modo de falha', get: (m) => `${m.name} ${m.description}` },
  ]);
  // O nome do sistema entra na busca do subsistema: "freio" traz o grupo inteiro.
  const vmrsFilters = useTableFilters('regras-criticidade.vmrs', VMRS_SUBSYSTEMS, [
    { key: 'code', kind: 'text', label: 'código', get: (s) => s.code, placeholder: 'Cód.' },
    { key: 'name', kind: 'text', label: 'sistema ou subsistema', get: (s) => `${s.name}${s.isGeneric ? ' (genérico)' : ''} ${systemByCode(s.systemCode)?.name ?? ''}`, placeholder: 'Sistema ou subsistema' },
    { key: 'position', kind: 'select', label: 'posição', get: (s) => POSITION_TYPE_LABELS[s.positionType], options: Object.values(POSITION_TYPE_LABELS), all: 'Todas' },
  ]);
  const positionFilters = useTableFilters('regras-criticidade.posicoes', POSITION_OPTIONS.AXLE_SIDE, [
    { key: 'code', kind: 'text', label: 'código', get: (p) => p.code, placeholder: 'Cód.' },
    { key: 'name', kind: 'text', label: 'posição', get: (p) => p.name },
  ]);

  const sortedRules = useSortedRows(filters.rows, sort, {
    appliesTo: (r) => describe(r),
    code: ruleCode,
  });
  const pager = usePager('regras-criticidade', filters.rows.length, `${filters.resetKey}|${sort.key}:${sort.dir}`);
  // As tabelas de consulta também paginam de 20 em 20.
  const modePager = usePager('regras-criticidade.modos', modeFilters.rows.length, modeFilters.resetKey);
  const vmrsPager = usePager('regras-criticidade.vmrs', vmrsFilters.rows.length, vmrsFilters.resetKey);
  const positionPager = usePager('regras-criticidade.posicoes', positionFilters.rows.length, positionFilters.resetKey);
  const vmrsPage = vmrsPager.slice([...vmrsFilters.rows]);
  return (
    <CollapsibleCard
      id="cad-catalogo.padrao"
      className="tp-card fcode-rules"
      label="Padrão de codificação de falhas"
      head={
        <>
          <div>
            <h3>Padrão de codificação de falhas</h3>
            <span className="chart__hint">Modo × Sistema/Subsistema (VMRS) × Posição — 32 modos, 13 sistemas, 52 subsistemas. As regras de criticidade são do PCM.</span>
          </div>
          <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={() => setOpen(true)}>
            <Plus size={14} /> Nova regra
          </button>
        </>
      }
    >
      <div className="fcode-rules__grid">
        <div className="tp-stack">
          <div className="tp-card__head">
            <div>
              <h4 style={{ margin: 0 }}>Regras de criticidade</h4>
              <span className="chart__hint">mais específica vence: Modo×Subsistema › Subsistema › Modo</span>
            </div>
            <FilterTools filters={filters} />
          </div>
          <div className="tp-alert tp-alert--warning">Carga inicial proposta: o padrão define a codificação, não a criticidade. A criticidade de cada código deve ser validada pela Manutenção e pelo PCM.</div>
          {rules.isError ? (
            <QueryError onRetry={() => void rules.refetch()} busy={rules.isFetching} />
          ) : !rules.isPending && (rules.data ?? []).length === 0 ? (
            <EmptyState
              title="Nenhuma regra cadastrada"
              hint="Sem regra, tudo resolve pelo item do catálogo ou pelo padrão (deferível)."
              action={<button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setOpen(true)}><Plus size={14} aria-hidden /> Nova regra</button>}
            />
          ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--compact tp-table--filters">
              <thead>
                <tr>
                  <SortTh col="appliesTo" sort={sort} onSort={toggleSort}>Aplica-se a</SortTh>
                  <SortTh col="code" sort={sort} onSort={toggleSort}>Código</SortTh>
                  <th>Regras</th>
                  <th>Observação</th>
                  <th />
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={5}>Nenhuma regra com esses filtros.</FilterEmpty>
                {pager.slice(sortedRules).map((r) => (
                  <tr key={r.id} className={r.isActive ? undefined : 'is-inactive'}>
                    <td>{describe(r)}</td>
                    <td><code className="tp-code">{ruleCode(r)}</code></td>
                    <td>
                      <span className="tp-row fcode-rules__flags">
                        {r.isSafety && <span className="tp-badge tp-badge--danger">Segurança</span>}
                        {r.isFastTrack && <span className={`tp-badge ${FAST_TRACK_ENABLED ? 'tp-badge--brand' : ''}`} title={FAST_TRACK_ENABLED ? undefined : 'Fast-track pausado: a marcação fica guardada e volta a valer quando o fast-track for religado'}>{FAST_TRACK_LABEL}</span>}
                        {r.isDeferrable ? <span className="tp-badge">Deferível</span> : <span className="tp-badge">Não deferível</span>}
                      </span>
                    </td>
                    <td className="tp-muted">{r.note ?? '—'}</td>
                    <td className="is-num">
                      <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" disabled={toggle.isPending} onClick={() => toggle.mutate(r)}>{r.isActive ? 'Desativar' : 'Reativar'}</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={pager} label="regras" />
          </div>
          )}
          {error && <p className="tp-error">{error}</p>}
        </div>

        <div className="fcode-ref">
          <details className="tp-disclosure">
            <summary>Modos de falha ({FAILURE_MODES.length}) {modeFilters.active && <FilterTools filters={modeFilters} />}</summary>
            <div className="tp-table-wrap tp-table-wrap--flat"><table className="tp-table tp-table--compact tp-table--filters">
              <thead>
                <tr><th>Código</th><th>Modo de falha</th></tr>
                <FilterRow filters={modeFilters} />
              </thead>
              <tbody>
                <FilterEmpty filters={modeFilters} colSpan={2}>Nenhum modo com esses filtros.</FilterEmpty>
                {modePager.slice([...modeFilters.rows]).map((m) => (
                  <tr key={m.code}><td className="is-strong">{m.code}</td><td>{m.name}<span className="tp-help" style={{ display: 'block' }}>{m.description}</span></td></tr>
                ))}
              </tbody>
            </table><Pager pager={modePager} label="modos" /></div>
          </details>
          <details className="tp-disclosure">
            <summary>Sistemas e subsistemas VMRS ({VMRS_SYSTEMS.length} / {VMRS_SUBSYSTEMS.length}) {vmrsFilters.active && <FilterTools filters={vmrsFilters} />}</summary>
            <div className="tp-table-wrap tp-table-wrap--flat"><table className="tp-table tp-table--compact tp-table--filters">
              <thead>
                <tr><th>Código</th><th>Subsistema</th><th>Posição</th></tr>
                <FilterRow filters={vmrsFilters} />
              </thead>
              <tbody>
                <FilterEmpty filters={vmrsFilters} colSpan={3}>Nenhum subsistema com esses filtros.</FilterEmpty>
                {/* Com filtro ligado, o sistema sem subsistema na lista sai junto. */}
                {VMRS_SYSTEMS.filter((sys) => vmrsPage.some((s) => s.systemCode === sys.code)).map((sys) => (
                  <Fragment key={sys.code}>
                    <tr><td className="is-strong" colSpan={3}>{sys.code} — {sys.name}</td></tr>
                    {vmrsPage.filter((s) => s.systemCode === sys.code).map((s) => (
                      <tr key={s.code}><td className="tp-muted">{s.code}</td><td>{s.name}{s.isGeneric ? ' (genérico)' : ''}</td><td className="tp-muted">{POSITION_TYPE_LABELS[s.positionType]}</td></tr>
                    ))}
                  </Fragment>
                ))}
              </tbody>
            </table><Pager pager={vmrsPager} label="subsistemas" /></div>
          </details>
          <details className="tp-disclosure">
            <summary>Posições {positionFilters.active && <FilterTools filters={positionFilters} />}</summary>
            <div className="tp-table-wrap tp-table-wrap--flat"><table className="tp-table tp-table--compact tp-table--filters">
              <thead>
                <tr><th>Código</th><th>Posição</th></tr>
                <FilterRow filters={positionFilters} />
              </thead>
              <tbody>
                <FilterEmpty filters={positionFilters} colSpan={2}>Nenhuma posição com esses filtros.</FilterEmpty>
                {positionPager.slice([...positionFilters.rows]).map((p) => <tr key={p.code}><td className="is-strong">{p.code}</td><td>{p.name}</td></tr>)}
              </tbody>
            </table><Pager pager={positionPager} label="posições" /></div>
          </details>
        </div>
      </div>

      <RuleDrawer open={open} onClose={() => setOpen(false)} onDone={() => { setOpen(false); void queryClient.invalidateQueries({ queryKey: ['catalog', 'failure-rules'] }); }} />
    </CollapsibleCard>
  );
}

function RuleDrawer({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [form, setForm] = useState({ failureModeCode: '', systemCode: '', subsystemCode: '', isFastTrack: false, isSafety: false, isDeferrable: true, note: '' });
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: (input: CreateFailureCodeRuleInput) => api.post('/catalog/failure-rules', input),
    onSuccess: () => { setForm({ failureModeCode: '', systemCode: '', subsystemCode: '', isFastTrack: false, isSafety: false, isDeferrable: true, note: '' }); setError(null); onDone(); },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível criar a regra'),
  });
  const submit = () => {
    const parsed = createFailureCodeRuleSchema.safeParse({
      failureModeCode: form.failureModeCode || undefined,
      subsystemCode: form.subsystemCode || undefined,
      isFastTrack: form.isFastTrack,
      isSafety: form.isSafety,
      isDeferrable: form.isSafety ? false : form.isDeferrable,
      note: form.note || undefined,
    });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Dados inválidos');
    setError(null);
    mutation.mutate(parsed.data);
  };
  const subsystems = VMRS_SUBSYSTEMS.filter((s) => s.systemCode === form.systemCode);
  // Basta um dos dois: modo de falha ou subsistema. Só esses dois campos ficam marcados, com a mesma borda, até um ser
  // escolhido. O Sistema é só o recorte da lista de subsistemas: sem ele a lista vem inteira, agrupada por sistema.
  const req = useRequired([
    { id: 'fr-mode', label: 'Modo de falha ou subsistema', ok: Boolean(form.failureModeCode || form.subsystemCode) },
  ]);
  return (
    <Drawer open={open} onClose={onClose} eyebrow="Padrão de codificação" title="Nova regra de criticidade" description="Vale para um modo, um subsistema ou a combinação. A mais específica vence."
      footer={<><MissingHint req={req} /><button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button><button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || mutation.isPending} onClick={submit}>Criar regra</button></>}>
      <div className="tp-stack">
        <label className="tp-field" {...req.mark('fr-mode')}><span className="tp-label">Modo de falha <span className="tp-label__hint">um dos dois</span></span>
          <select id="fr-mode" className="tp-select" value={form.failureModeCode} onChange={(e) => setForm((f) => ({ ...f, failureModeCode: e.target.value }))}>
            <option value="">Qualquer modo</option>
            {FAILURE_MODES.map((m) => <option key={m.code} value={m.code}>{m.code} — {m.name}</option>)}
          </select>
        </label>
        <div className="tp-grid-2">
          <label className="tp-field"><span className="tp-label">Sistema</span>
            <select className="tp-select" value={form.systemCode} onChange={(e) => setForm((f) => ({ ...f, systemCode: e.target.value, subsystemCode: '' }))}>
              <option value="">Qualquer sistema</option>
              {VMRS_SYSTEMS.map((s) => <option key={s.code} value={s.code}>{s.code} — {s.name}</option>)}
            </select>
          </label>
          <label className="tp-field" {...req.mark('fr-mode')}><span className="tp-label">Subsistema <span className="tp-label__hint">um dos dois</span></span>
            <select
              className="tp-select"
              value={form.subsystemCode}
              onChange={(e) => {
                const code = e.target.value;
                const system = VMRS_SUBSYSTEMS.find((s) => s.code === code)?.systemCode;
                setForm((f) => ({ ...f, subsystemCode: code, systemCode: system ?? f.systemCode }));
              }}
            >
              <option value="">Qualquer subsistema</option>
              {form.systemCode
                ? subsystems.map((s) => <option key={s.code} value={s.code}>{s.code} — {s.name}</option>)
                : VMRS_SYSTEMS.map((sys) => (
                    <optgroup key={sys.code} label={`${sys.code} — ${sys.name}`}>
                      {VMRS_SUBSYSTEMS.filter((s) => s.systemCode === sys.code).map((s) => <option key={s.code} value={s.code}>{s.code} — {s.name}</option>)}
                    </optgroup>
                  ))}
            </select>
          </label>
        </div>
        <div className="tp-stack tp-stack--tight">
          <label className="tp-check"><input type="checkbox" checked={form.isSafety} onChange={(e) => setForm((f) => ({ ...f, isSafety: e.target.checked, isDeferrable: e.target.checked ? false : f.isDeferrable }))} /> Falha de segurança — não volta à linha nem pode ser deferida</label>
          <label className="tp-check"><input type="checkbox" checked={form.isFastTrack} onChange={(e) => setForm((f) => ({ ...f, isFastTrack: e.target.checked }))} /> Fast-track — ao recolher, OS e priorização nascem sozinhas</label>
          {!FAST_TRACK_ENABLED && <span className="tp-help">Fast-track pausado: a marcação fica guardada e volta a valer quando o fast-track for religado.</span>}
          <label className="tp-check"><input type="checkbox" checked={form.isDeferrable} disabled={form.isSafety} onChange={(e) => setForm((f) => ({ ...f, isDeferrable: e.target.checked }))} /> Deferível: pode seguir na linha, com a manutenção à noite</label>
        </div>
        <label className="tp-field"><span className="tp-label">Observação</span><input className="tp-input" value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} maxLength={255} /></label>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}
