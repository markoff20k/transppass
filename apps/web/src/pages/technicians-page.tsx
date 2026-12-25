import { useEffect, useState, type CSSProperties } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GraduationCap, Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import {
  createTechnicianSchema,
  createTrainingSchema,
  TRAINING_KINDS,
  TECHNICIAN_LEVEL_LABELS,
  VEHICLE_TECHNOLOGY_LABELS,
  VehicleTechnology,
  type CreateTechnicianInput,
  type TechnicianLevel,
  type TechnicianRow,
  type TrainingKind,
  type TrainingRow,
  type CreateTrainingInput,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { BrandLoader } from '@/components/brand/brand-loader';
import { formatDate } from '@/lib/format';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { useUiState } from '@/features/auth/use-ui-pref';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { Kpi, KpiParts, KpiRow } from '@/components/ui/kpi-console';

type TechnicianSort = 'registration' | 'name' | 'specialty' | 'level' | 'inspector' | 'trainings' | 'openTasks';
type Mode = { kind: 'closed' } | { kind: 'create' } | { kind: 'edit'; technician: TechnicianRow };

/**
 * Kaizen 15–17 — técnicos de manutenção e inspetores: especialidade,
 * tecnologias e nível (1, 2, 3). O critério de nível é da Manutenção; aqui
 * se registra e se usa: a sub-OS é atribuída ao técnico e só inspetor inspeciona.
 */
export function TechniciansPage() {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<Mode>({ kind: 'closed' });
  const [showInactive, setShowInactive] = useUiState<boolean>('cad-tecnicos.showInactive', false);

  usePageHeader({
    eyebrow: 'Cadastros',
    title: 'Mecânicos',
    description:
      'Quem executa e quem inspeciona: especialidade, tecnologia e nível de experiência.',
    actions: (
      <button
        type="button"
        className="tp-btn tp-btn--primary tp-btn--sm"
        onClick={() => setMode({ kind: 'create' })}
      >
        <Plus size={14} /> Novo mecânico
      </button>
    ),
  });

  const { data, isPending, isError, isFetching, refetch } = useQuery({
    queryKey: ['technicians', showInactive],
    queryFn: () =>
      api.get<TechnicianRow[]>(`/technicians?onlyActive=${showInactive ? 'false' : 'true'}`),
  });
  const all = data ?? [];
  // Filtros por coluna, salvos na conta: os números do topo contam todos os técnicos, a tabela só o que passa.
  const filters = useTableFilters('cad-tecnicos', all, [
    { key: 'registration', kind: 'text', label: 'matrícula', get: (t) => t.registration },
    { key: 'name', kind: 'text', label: 'nome', get: (t) => t.name },
    { key: 'specialty', kind: 'text', label: 'especialidade ou tecnologia', get: (t) => `${t.specialtyName} ${t.technologies.map((x) => VEHICLE_TECHNOLOGY_LABELS[x]).join(' ')}` },
    { key: 'level', kind: 'text', label: 'nível', get: (t) => `N${t.level}`, placeholder: 'N1' },
    { key: 'inspector', kind: 'select', label: 'inspetor', get: (t) => (t.isInspector ? 'Inspetor' : 'Não inspetor'), options: ['Inspetor', 'Não inspetor'] },
    { key: 'trainings', kind: 'number', label: 'treinamentos', get: (t) => t.trainings },
    { key: 'openTasks', kind: 'number', label: 'serviços abertos', get: (t) => t.openTasks, placeholder: '>0' },
    { key: 'actions', kind: 'none' },
  ]);
  const rows = filters.rows;
  const active = all.filter((t) => t.isActive);
  const byLevel = (l: TechnicianLevel) => active.filter((t) => t.level === l).length;
  const inspectors = active.filter((t) => t.isInspector).length;
  const ebus = active.filter((t) => t.technologies.includes(VehicleTechnology.EBUS)).length;
  const specialties = new Set(active.map((t) => t.specialtyCode)).size;
  const missingHv = active.filter((t) => t.missingHighVoltage).length;
  const expiringText = `${active.filter((t) => t.trainingsExpiring > 0).length} com treinamento a renovar`;
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ['technicians'] });

  const [sort, toggleSort] = useSortState<TechnicianSort>(
    'cad-tecnicos.sort',
    { key: 'registration', dir: 'desc' },
    { level: 'desc', trainings: 'desc', openTasks: 'desc' },
  );
  const sorted = useSortedRows(rows, sort, {
    registration: (t) => t.registration,
    name: (t) => t.name,
    specialty: (t) => t.specialtyName,
    level: (t) => t.level,
    inspector: (t) => (t.isInspector ? 'inspetor' : null),
    trainings: (t) => t.trainings,
    openTasks: (t) => t.openTasks,
  });
  const pager = usePager('tecnicos', rows.length, `${filters.resetKey}|${showInactive}|${sort.key}:${sort.dir}`);
  return (
    <>
      <KpiRow label="Indicadores dos mecânicos" loading={isPending}>
        <Kpi
          name="Mecânicos ativos"
          value={isError ? null : active.length}
          reading={isError ? 'por especialidade' : `${specialties} ${specialties === 1 ? 'especialidade' : 'especialidades'}`}
        />
        <Kpi
          name="Por nível"
          value={isError ? null : active.length}
          // A sigla fica colada ao número de cada nível.
          valueSlot={isError ? undefined : <KpiParts items={([1, 2, 3] as TechnicianLevel[]).map((n) => ({ label: `N${n}`, value: byLevel(n) }))} />}
          reading="critério da Manutenção"
        />
        <Kpi name="Inspetores" value={isError ? null : inspectors} tone={isError ? 'neutral' : inspectors > 0 ? 'good' : 'warn'} reading="quem aprova o serviço" />
        {/* O número é de habilitados: quem está sem alta tensão vai escrito, não pinta o número de crítico. */}
        <Kpi
          name="Habilitados em elétricos"
          value={isError ? null : ebus}
          tone={isError ? 'neutral' : ebus > 0 ? 'good' : 'warn'}
          reading={isError ? 'com treinamento de alta tensão' : expiringText}
          readingExtra=" (vencido ou vence em 30 dias)"
        >
          {missingHv > 0 && (
            <strong style={{ color: 'var(--color-danger-text)', whiteSpace: 'nowrap' }}>{missingHv} sem alta tensão</strong>
          )}
        </Kpi>
      </KpiRow>

      <CollapsibleCard
        id="cad-tecnicos.lista"
        className="tp-card"
        label="Mecânicos cadastrados"
        head={
          <>
            <div>
              <h3>Mecânicos cadastrados</h3>
              <span className="chart__hint">
                clique na linha para editar; o mecânico é desativado, nunca apagado
              </span>
            </div>
            <FilterTools filters={filters}>
              {data ? `${all.length.toLocaleString('pt-BR')} ${all.length === 1 ? 'mecânico' : 'mecânicos'}` : null}
            </FilterTools>
            <label className="tp-check tp-check--inline" style={{ minHeight: 32 }}>
              <input
                type="checkbox"
                checked={showInactive}
                onChange={(e) => setShowInactive(e.target.checked)}
              />{' '}
              mostrar desativados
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
            title="Nenhum mecânico cadastrado"
            hint="A base vem da Manutenção: cadastre quem executa e quem inspeciona."
            action={
              <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setMode({ kind: 'create' })}>
                <Plus size={14} aria-hidden /> Novo mecânico
              </button>
            }
          />
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters">
              {/* O nome guarda a sua parte da largura: é a coluna que identifica a linha. */}
              <colgroup><col /><col style={{ width: '18%' }} /><col /><col /><col /><col /><col /><col /></colgroup>
              <thead>
                <tr>
                  <SortTh col="registration" sort={sort} onSort={toggleSort}>Matrícula</SortTh>
                  <SortTh col="name" sort={sort} onSort={toggleSort}>Nome</SortTh>
                  <SortTh col="specialty" sort={sort} onSort={toggleSort}>Especialidade</SortTh>
                  <SortTh col="level" sort={sort} onSort={toggleSort}>Nível</SortTh>
                  <SortTh col="inspector" sort={sort} onSort={toggleSort}>Inspetor</SortTh>
                  <SortTh col="trainings" sort={sort} onSort={toggleSort} className="is-num">Treinamentos</SortTh>
                  <SortTh col="openTasks" sort={sort} onSort={toggleSort} className="is-num">Serviços abertos</SortTh>
                  <th className="is-action" aria-label="Ações" />
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={8}>Nenhum mecânico com esses filtros.</FilterEmpty>
                {pager.slice(sorted).map((t) => (
                  <tr
                    key={t.id}
                    className={`is-clickable${t.isActive ? '' : ' is-inactive'}`}
                    tabIndex={0}
                    onClick={() => setMode({ kind: 'edit', technician: t })}
                    onKeyDown={(e) => e.key === 'Enter' && setMode({ kind: 'edit', technician: t })}
                  >
                    <td className="tp-mono">{t.registration}</td>
                    <td className="is-strong">
                      {t.name}
                      {!t.isActive && (
                        <span className="tp-badge tp-badge--status td-badge-below">
                          Desativado
                        </span>
                      )}
                    </td>
                    <td>
                      {/* Especialidade e, embaixo, as tecnologias em que o técnico está habilitado. */}
                      {t.specialtyName}
                      {t.technologies.length > 0 && (
                        <span className="mat-sub">
                          {t.technologies.map((x) => VEHICLE_TECHNOLOGY_LABELS[x]).join(' · ')}
                        </span>
                      )}
                    </td>
                    <td>
                      {/* Nível é atributo, não situação: texto, sem selo (13/12/2026). */}
                      <span className="tech-level">N{t.level}</span>
                    </td>
                    <td>
                      {t.isInspector ? (
                        <span className="tech-insp">
                          <ShieldCheck size={14} aria-hidden /> Inspetor
                        </span>
                      ) : (
                        <span className="tp-muted">—</span>
                      )}
                    </td>
                    <td className="is-num">
                      {/* Coluna de número, à direita como o campo de filtro: o selo fica ao lado do número; só o segundo selo desce de linha. */}
                      <span style={{ display: 'inline-flex', flexFlow: 'row-reverse wrap', justifyContent: 'flex-start', alignItems: 'center', gap: '4px 8px' }}>
                        <span className={t.trainings ? '' : 'tp-muted'} style={{ minWidth: 16, fontVariantNumeric: 'tabular-nums' }}>{t.trainings}</span>
                        {t.missingHighVoltage && (
                          <span className="tp-badge tp-badge--status tp-badge--danger">
                            Sem alta tensão
                          </span>
                        )}
                        {t.trainingsExpiring > 0 && (
                          <span className="tp-badge tp-badge--status tp-badge--warning">
                            {t.trainingsExpiring} vencendo
                          </span>
                        )}
                      </span>
                    </td>
                    <td className="is-num">{t.openTasks}</td>
                    <td className="is-action">
                      <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm">
                        <Pencil size={14} aria-hidden /> Editar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={pager} label="mecânicos" />
          </div>
        )}
      </CollapsibleCard>

      <TechnicianDrawer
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

const EMPTY = {
  registration: '',
  name: '',
  specialtyId: '',
  technologies: [VehicleTechnology.DIESEL] as VehicleTechnology[],
  level: '1',
  isInspector: false,
};

function TechnicianDrawer({
  mode,
  onClose,
  onDone,
}: {
  mode: Mode;
  onClose: () => void;
  onDone: () => void;
}) {
  const editing = mode.kind === 'edit' ? mode.technician : null;
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const specialties = useQuery({
    queryKey: ['catalog', 'specialties'],
    queryFn: () => api.get<{ id: string; code: string; name: string }[]>('/catalog/specialties'),
    enabled: mode.kind !== 'closed',
  });

  useEffect(() => {
    setError(null);
    setForm(
      editing
        ? {
            registration: editing.registration,
            name: editing.name,
            specialtyId: editing.specialtyId,
            technologies: editing.technologies,
            level: String(editing.level),
            isInspector: editing.isInspector,
          }
        : EMPTY,
    );
  }, [editing, mode.kind]);

  const save = useMutation({
    meta: { success: 'Mecânico salvo' },
    mutationFn: (input: CreateTechnicianInput) =>
      editing ? api.patch(`/technicians/${editing.id}`, input) : api.post('/technicians', input),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível salvar. Tente novamente.'),
  });
  const toggle = useMutation({
    meta: { success: 'Mecânico atualizado' },
    mutationFn: () => api.patch(`/technicians/${editing?.id}`, { isActive: !editing?.isActive }),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível salvar. Tente novamente.'),
  });

  const req = useRequired([
    { id: 'tec-registration', label: 'Matrícula', ok: Boolean(form.registration.trim()) },
    { id: 'tec-name', label: 'Nome', ok: form.name.trim().length >= 3 },
    { id: 'tec-specialty', label: 'Especialidade', ok: Boolean(form.specialtyId) },
    { id: 'tec-tech', label: 'Tecnologias', ok: form.technologies.length > 0 },
  ]);
  const submit = () => {
    const parsed = createTechnicianSchema.safeParse(form);
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Confira os campos e tente novamente.');
    setError(null);
    save.mutate(parsed.data);
  };
  const toggleTech = (t: VehicleTechnology) =>
    setForm((f) => ({
      ...f,
      technologies: f.technologies.includes(t)
        ? f.technologies.filter((x) => x !== t)
        : [...f.technologies, t],
    }));

  return (
    <Drawer
      open={mode.kind !== 'closed'}
      onClose={onClose}
      eyebrow={editing ? `Mecânico · ${editing.registration}` : 'Novo mecânico'}
      title={editing ? editing.name : 'Cadastrar mecânico'}
      description="Especialidade, tecnologias em que atua e nível de experiência."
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
            {editing ? 'Salvar' : 'Cadastrar'}
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <div className="tp-grid-2">
          <label className="tp-field" {...req.mark('tec-registration')}>
            <span className="tp-label">
              Matrícula <span className="tp-label__required">obrigatório</span>
            </span>
            <input
              id="tec-registration"
              className="tp-input"
              value={form.registration}
              onChange={(e) => setForm((f) => ({ ...f, registration: e.target.value }))}
              placeholder="04521"
            />
          </label>
          <label className="tp-field">
            <span className="tp-label">Nível</span>
            <select
              className="tp-select"
              value={form.level}
              onChange={(e) => setForm((f) => ({ ...f, level: e.target.value }))}
            >
              {([1, 2, 3] as TechnicianLevel[]).map((l) => (
                <option key={l} value={l}>
                  {TECHNICIAN_LEVEL_LABELS[l]}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="tp-field" {...req.mark('tec-name')}>
          <span className="tp-label">
            Nome <span className="tp-label__required">obrigatório</span>
          </span>
          <input
            id="tec-name"
            className="tp-input"
            value={form.name}
            onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
          />
        </label>
        <label className="tp-field" {...req.mark('tec-specialty')}>
          <span className="tp-label">
            Especialidade <span className="tp-label__required">obrigatório</span>
          </span>
          <select
            id="tec-specialty"
            className="tp-select"
            value={form.specialtyId}
            onChange={(e) => setForm((f) => ({ ...f, specialtyId: e.target.value }))}
          >
            <option value="">Selecione</option>
            {(specialties.data ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <div className="tp-field" {...req.mark('tec-tech')}>
          <span className="tp-label">
            Tecnologias em que atua <span className="tp-label__required">obrigatório</span>
          </span>
          <div className="tp-row">
            {Object.values(VehicleTechnology).map((t, i) => (
              <label key={t} className="tp-check tp-check--inline">
                <input
                  id={i === 0 ? 'tec-tech' : undefined}
                  type="checkbox"
                  checked={form.technologies.includes(t)}
                  onChange={() => toggleTech(t)}
                />{' '}
                {VEHICLE_TECHNOLOGY_LABELS[t]}
              </label>
            ))}
          </div>
          <span className="tp-help">Elétricos exigem habilitação em alta tensão.</span>
        </div>
        <label className="tp-check">
          <input
            type="checkbox"
            checked={form.isInspector}
            onChange={(e) => setForm((f) => ({ ...f, isInspector: e.target.checked }))}
          />
          Também é inspetor (aprova ou reprova serviços)
        </label>
        {editing && <Trainings technicianId={editing.id} />}
        {!editing && (
          <span className="tp-help">
            Cadastre o mecânico para registrar a matriz de treinamentos.
          </span>
        )}
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}

/** Nome do tipo de treinamento sem reticências: a lista de normas termina em "e outras". */
const trainingKindLabel = (kind: TrainingKind) => TRAINING_KINDS[kind].replace(/\s*(…|\.\.\.)\)/, ' e outras)');

const TRAINING_LIST: CSSProperties = { margin: 0, padding: 0, listStyle: 'none', display: 'grid', fontSize: 'var(--tp-text-sm)' };
const TRAINING_ROW: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1.5fr) minmax(0, 1.1fr) 168px 32px',
  alignItems: 'center',
  gap: 'var(--tp-space-3)',
  padding: 'var(--tp-space-2) 0',
  borderBottom: 'var(--tp-border-thin) solid var(--color-border-subtle)',
};

/** Kaizen — matriz de treinamentos do técnico: o que fez, quando vence. */
function Trainings({ technicianId }: { technicianId: string }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    kind: 'PLANO_MANUTENCAO',
    title: '',
    completedAt: '',
    validUntil: '',
    hours: '',
  });
  const [error, setError] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ['technicians', 'trainings', technicianId],
    queryFn: () => api.get<TrainingRow[]>(`/technicians/${technicianId}/trainings`),
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['technicians'] });
    setError(null);
  };
  const add = useMutation({
    mutationFn: (input: CreateTrainingInput) =>
      api.post<TrainingRow[]>(`/technicians/${technicianId}/trainings`, input),
    onSuccess: () => {
      refresh();
      setForm({ kind: 'PLANO_MANUTENCAO', title: '', completedAt: '', validUntil: '', hours: '' });
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível registrar o treinamento. Tente novamente.'),
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      api.delete<TrainingRow[]>(`/technicians/${technicianId}/trainings/${id}`),
    onSuccess: refresh,
  });
  const req = useRequired([
    { id: 'tr-title', label: 'Treinamento', ok: form.title.trim().length >= 3 },
    { id: 'tr-done', label: 'Concluído em', ok: Boolean(form.completedAt) },
  ]);
  const submit = () => {
    const parsed = createTrainingSchema.safeParse({
      ...form,
      validUntil: form.validUntil || undefined,
      hours: form.hours || undefined,
    });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Confira os campos e tente novamente.');
    add.mutate(parsed.data);
  };
  return (
    <div className="tp-field">
      <span className="tp-label">
        <GraduationCap size={13} /> Matriz de treinamentos
      </span>
      {/* Quatro colunas alinhadas (treinamento, tipo, datas, remover) em 13 px; o vencido leva o selo de prazo. */}
      <ul style={TRAINING_LIST}>
        {(list.data ?? []).map((t) => (
          <li key={t.id} style={TRAINING_ROW}>
            <span style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{t.title}</span>
            <span className="tp-muted" style={{ overflowWrap: 'anywhere' }}>{trainingKindLabel(t.kind)}</span>
            <span style={{ display: 'grid', gap: 4, justifyItems: 'start' }}>
              <span className="tp-muted" style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                {formatDate(t.completedAt)}
                {t.validUntil ? ` → ${formatDate(t.validUntil)}` : ''}
              </span>
              {t.isExpired && <span className="tp-badge tp-badge--status tp-badge--pending">Vencido</span>}
            </span>
            <button
              type="button"
              className="tp-btn tp-btn--ghost tp-btn--sm"
              style={{ width: 32, padding: 0 }}
              aria-label={`Remover ${t.title}`}
              onClick={() => remove.mutate(t.id)}
            >
              <Trash2 size={14} style={{ flex: 'none' }} aria-hidden />
            </button>
          </li>
        ))}
        {(list.data ?? []).length === 0 && (
          <li className="tp-muted">Nenhum treinamento registrado.</li>
        )}
      </ul>
      <div className="tp-grid-2">
        <label className="tp-field">
          <span className="tp-label">Tipo</span>
          <select
            className="tp-select"
            value={form.kind}
            onChange={(e) => setForm((f) => ({ ...f, kind: e.target.value }))}
          >
            {(Object.keys(TRAINING_KINDS) as TrainingKind[]).map((k) => [k, trainingKindLabel(k)] as const).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="tp-field" {...req.mark('tr-title')}>
          <span className="tp-label">
            Treinamento <span className="tp-label__required">obrigatório</span>
          </span>
          <input
            id="tr-title"
            className="tp-input"
            placeholder="Nome do treinamento"
            value={form.title}
            onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
          />
        </label>
      </div>
      <div className="tp-grid-2">
        <label className="tp-field" {...req.mark('tr-done')}>
          <span className="tp-label">
            Concluído em <span className="tp-label__required">obrigatório</span>
          </span>
          <input
            id="tr-done"
            className="tp-input"
            type="date"
            value={form.completedAt}
            onChange={(e) => setForm((f) => ({ ...f, completedAt: e.target.value }))}
          />
        </label>
        <label className="tp-field">
          <span className="tp-label">Válido até</span>
          <input
            className="tp-input"
            type="date"
            value={form.validUntil}
            onChange={(e) => setForm((f) => ({ ...f, validUntil: e.target.value }))}
          />
        </label>
      </div>
      <div className="tp-row tp-row--end">
        <MissingHint req={req} />
        <button
          type="button"
          className="tp-btn tp-btn--secondary"
          disabled={!req.complete || add.isPending}
          onClick={submit}
        >
          <Plus size={14} /> Registrar treinamento
        </button>
      </div>
      {error && <p className="tp-error">{error}</p>}
    </div>
  );
}
