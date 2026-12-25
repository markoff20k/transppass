import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Boxes, ChevronDown, ChevronRight, Package, Plus, Trash2, Wrench } from 'lucide-react';
import {
  type TaskMaterialRow,
  type TaskMaterialsResult,
  VEHICLE_TECHNOLOGY_LABELS,
  VehicleTechnology,
  createKitSchema,
  createPackageSchema,
  createPlanSchema,
  createPlanTaskSchema,
  type CreateKitInput,
  type CreatePackageInput,
  type CreatePlanInput,
  type CreatePlanTaskInput,
  type KitItemRow,
  type MaterialOption,
  type PlanKitRow,
  type PlanPackageTree,
  type PlanTaskRow,
  type PlanTree,
  type TaskToolRow,
  type ToolRow,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { useUiState } from '@/features/auth/use-ui-pref';
import { formatDate, formatMinutes, formatNumber } from '@/lib/format';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { SearchSelect } from '@/components/ui/search-select';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { type FilterCol, useTableFilters } from '@/lib/table-filters';

type Panel =
  | { kind: 'closed' }
  | { kind: 'plan' }
  | { kind: 'package'; plan: PlanTree }
  | { kind: 'task'; pkg: PlanPackageTree; task?: PlanTaskRow }
  | { kind: 'kit'; pkg: PlanPackageTree; kit: PlanKitRow | null };

/** O pacote aberto na lista (um por vez). "*" = ainda não escolhido: abre o primeiro; "" = nenhum. */
const FIRST_PACKAGE = '*';

/** O kit do pacote tem o que o Estoque separar? Sem kit ou kit vazio: nada a separar em D-1. */
const hasKit = (pkg: PlanPackageTree) => Boolean(pkg.kit && pkg.kit.items.length > 0);

/** "Plano preventivo — frota diesel" → "frota diesel": o nome curto para a faixa de indicadores. */
const planShort = (plan: PlanTree) => plan.name.split(/\s+[—–-]\s+/).slice(1).join(' — ') || plan.code;

/** "a, b e c". */
const joinList = (items: string[]) =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} e ${items[items.length - 1]}`;

/**
 * RF-34 — o plano preventivo como documento: planos por tecnologia, pacotes
 * (as janelas de km), tarefas por especialidade e o kit de cada pacote. É
 * daqui que a Preventiva monta escopo e kit D-1 — mexer aqui muda o que a
 * próxima parada vai pedir.
 */
export function PlansPage() {
  const queryClient = useQueryClient();
  const [panel, setPanel] = useState<Panel>({ kind: 'closed' });
  const [openPref, setOpen] = useUiState<string>('cad-planos.pacote', FIRST_PACKAGE);

  usePageHeader({
    eyebrow: 'Cadastros',
    title: 'Planos preventivos',
    description: 'Janelas de km, tarefas por especialidade e o kit de cada pacote.',
    actions: (
      <button
        type="button"
        className="tp-btn tp-btn--primary tp-btn--sm"
        onClick={() => setPanel({ kind: 'plan' })}
      >
        <Plus size={14} /> Novo plano
      </button>
    ),
  });

  const plans = useQuery({ queryKey: ['plans'], queryFn: () => api.get<PlanTree[]>('/plans') });
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['plans'] });
    void queryClient.invalidateQueries({ queryKey: ['scheduling'] });
  };
  const close = () => setPanel({ kind: 'closed' });
  const done = () => {
    close();
    invalidate();
  };
  const rows = plans.data ?? [];
  const openId = openPref === FIRST_PACKAGE ? (rows.flatMap((p) => p.packages)[0]?.id ?? '') : openPref;
  // Um pacote aberto por vez: abrir outro fecha o anterior; clicar no aberto fecha.
  const toggle = (id: string) => setOpen(openId === id ? '' : id);

  // Faixa do topo: quantos planos, pacotes e tarefas a Preventiva usa e qual pacote não tem o que separar em D-1.
  const active = rows.filter((p) => p.isActive);
  const activePkgs = active.flatMap((p) => p.packages);
  const kmIntervals = activePkgs.filter((p) => !p.periodDays).map((p) => p.intervalKm);
  const taskCount = activePkgs.reduce((n, p) => n + p.tasks.length, 0);
  const taskMinutes = activePkgs.reduce((n, p) => n + p.estimatedMinutes, 0);
  const noKit = active.flatMap((plan) => plan.packages.filter((p) => !hasKit(p)).map((p) => ({ plan, pkg: p })));
  const noKitPlans = [...new Set(noKit.map((x) => x.plan))];

  return (
    <>
      {/* Carregando, erro e vazio dentro do cartão que receberia os planos. */}
      {(plans.isPending || plans.isError || rows.length === 0) && (
        <section className="tp-card">
          {plans.isError ? (
            <QueryError onRetry={() => void plans.refetch()} busy={plans.isFetching} />
          ) : plans.isPending ? (
            <BrandLoader size={44} label="Carregando planos" />
          ) : (
            <EmptyState
              title="Nenhum plano cadastrado"
              hint="Crie o primeiro para a Preventiva ter o que programar."
              action={
                <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setPanel({ kind: 'plan' })}>
                  <Plus size={14} aria-hidden /> Novo plano
                </button>
              }
            />
          )}
        </section>
      )}

      {rows.length > 0 && (
        <KpiRow label="Indicadores dos planos preventivos">
          <Kpi name="Planos ativos" value={active.length} reading={joinList(active.map(planShort)) || 'nenhum plano ativo'} lead={false} />
          <Kpi
            name="Pacotes"
            value={activePkgs.length}
            reading={
              kmIntervals.length === 0
                ? 'nenhum por km'
                : Math.min(...kmIntervals) === Math.max(...kmIntervals)
                  ? `a cada ${formatNumber(Math.min(...kmIntervals))} km`
                  : `de ${formatNumber(Math.min(...kmIntervals))} a ${formatNumber(Math.max(...kmIntervals))} km`
            }
            lead={false}
          />
          <Kpi name="Tarefas" value={taskCount} reading={`${formatMinutes(taskMinutes)} de trabalho somado`} lead={false} />
          <Kpi
            name={noKit.length === 1 ? 'Pacote sem kit' : 'Pacotes sem kit'}
            value={noKit.length}
            tone="warn"
            reading={
              noKit.length === 0
                ? 'o Almoxarifado tem o que separar na véspera'
                : noKitPlans
                    .map((plan) => `${joinList(noKit.filter((x) => x.plan === plan).map((x) => x.pkg.code))} no plano ${planShort(plan)}`)
                    .join('; ')
            }
            status={noKit.length === 0 ? { label: 'Todos com kit', good: true } : undefined}
          />
        </KpiRow>
      )}

      {rows.map((plan) => (
        <CollapsibleCard
          key={plan.id}
          id={`cad-planos.plano.${plan.id}`}
          className={`tp-card plan${plan.isActive ? '' : ' plan--inactive'}`}
          label={plan.name}
          head={
            <>
              <div className="plan__title">
                <h3>{plan.name}</h3>
                <span className="chart__hint">
                  {plan.code} v{plan.version} · {VEHICLE_TECHNOLOGY_LABELS[plan.technology]}
                  {plan.vehicleModel &&
                    ` · ${plan.manufacturer ? `${plan.manufacturer} ` : ''}${plan.vehicleModel}`}
                  {plan.controlledDocument && ` · ${plan.controlledDocument}`} · vigente desde{' '}
                  {formatDate(plan.effectiveFrom)}
                </span>
              </div>
              <div className="tp-row">
                {!plan.isActive && <span className="tp-badge tp-badge--status">Desativado</span>}
                <button
                  type="button"
                  className="tp-btn tp-btn--ghost tp-btn--sm"
                  onClick={() => setPanel({ kind: 'package', plan })}
                >
                  <Plus size={14} /> Pacote
                </button>
                <PlanToggle plan={plan} onDone={invalidate} />
              </div>
            </>
          }
        >
          {plan.packages.length === 0 && (
            <EmptyState
              title="Sem pacotes"
              hint="Um pacote é uma janela de km com suas tarefas e seu kit."
              action={
                <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setPanel({ kind: 'package', plan })}>
                  <Plus size={14} aria-hidden /> Pacote
                </button>
              }
            />
          )}

          {/* Os pacotes do plano numa lista: intervalo, tarefas, tempo e kit à vista; um aberto por vez. */}
          {plan.packages.length > 0 && (
            <div className="tp-table-wrap plan-list__wrap">
              <table className="tp-table plan-list">
                <colgroup>
                  <col className="plan-list__c-chev" />
                  <col />
                  <col className="plan-list__c-km" />
                  <col className="plan-list__c-num" />
                  <col className="plan-list__c-num" />
                  <col className="plan-list__c-kit" />
                </colgroup>
                <thead>
                  <tr>
                    <th aria-label="Abrir" />
                    <th>Pacote</th>
                    <th>Intervalo</th>
                    <th className="is-num">Tarefas</th>
                    <th className="is-num">Tempo</th>
                    <th>Kit</th>
                  </tr>
                </thead>
                <tbody>
                  {plan.packages.map((pkg) => (
                    <PlanPackage
                      key={pkg.id}
                      pkg={pkg}
                      isOpen={openId === pkg.id}
                      onToggle={() => toggle(pkg.id)}
                      setPanel={setPanel}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CollapsibleCard>
      ))}

      <PlanDrawer open={panel.kind === 'plan'} onClose={close} onDone={done} />
      <PackageDrawer
        plan={panel.kind === 'package' ? panel.plan : null}
        onClose={close}
        onDone={done}
      />
      <TaskDrawer target={panel.kind === 'task' ? panel : null} onClose={close} onDone={done} />
      <KitDrawer target={panel.kind === 'kit' ? panel : null} onClose={close} onDone={done} />
    </>
  );
}

/** O que a coluna Tarefa mostra, com o código junto: é onde o filtro da tarefa procura. */
const taskText = (t: PlanTaskRow) =>
  [
    t.code,
    t.description,
    t.equipmentCondition,
    ...t.tools.map((x) => x.description),
    ...t.materials.map((m) => m.description),
  ]
    .filter(Boolean)
    .join(' ');

/** Tarefas do pacote que pedem o material, como a coluna Tarefas do kit mostra. */
const kitItemTasks = (pkg: PlanPackageTree, materialId: string) =>
  pkg.tasks
    .filter((t) => t.materials.some((m) => m.materialId === materialId))
    .map((t) => t.code)
    .join(', ');

/**
 * Um pacote do plano: a janela de km, as tarefas e o kit. Cada tabela tem os
 * seus filtros por coluna, salvos na conta por pacote. As colunas estreitas
 * (código, minutos, quantidade) ficam sem campo: o código entra na busca da tarefa.
 */
function PlanPackage({
  pkg,
  isOpen,
  onToggle,
  setPanel,
}: {
  pkg: PlanPackageTree;
  isOpen: boolean;
  onToggle: () => void;
  setPanel: (panel: Panel) => void;
}) {
  const items = pkg.kit?.items.length ?? 0;
  return (
    <>
      <tr
        className={`plan-list__row${isOpen ? ' is-open' : ''}`}
        tabIndex={0}
        aria-expanded={isOpen}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
      >
        <td className="plan-list__chev">{isOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</td>
        <td>
          <b className="plan-list__code">{pkg.code}</b> {pkg.name}
        </td>
        <td className="plan-pkg__km">{packageWindow(pkg, false)}</td>
        <td className="is-num">{pkg.tasks.length}</td>
        <td className="is-num">{formatMinutes(pkg.estimatedMinutes)}</td>
        <td>
          {hasKit(pkg) ? (
            <span className="tp-muted">{`${items} ${items === 1 ? 'item' : 'itens'}`}</span>
          ) : (
            <span className="tp-badge tp-badge--status tp-badge--warning">Sem kit</span>
          )}
        </td>
      </tr>
      {isOpen && (
        <tr className="plan-list__detail">
          <td colSpan={6}>
            <PackageDetail pkg={pkg} setPanel={setPanel} />
          </td>
        </tr>
      )}
    </>
  );
}

/** O pacote aberto: as tarefas e o kit, lado a lado. */
function PackageDetail({ pkg, setPanel }: { pkg: PlanPackageTree; setPanel: (panel: Panel) => void }) {
  const taskFilters = useTableFilters(`cad-planos.tarefas.${pkg.id}`, pkg.tasks, [
    { key: 'code', kind: 'none' },
    { key: 'section', kind: 'text', label: 'seção', get: (t) => t.section, placeholder: 'Seção' },
    {
      key: 'task',
      kind: 'text',
      label: 'código, tarefa ou material',
      get: taskText,
      placeholder: 'Código, tarefa ou material',
    },
    {
      key: 'specialty',
      kind: 'select',
      label: 'especialidade',
      get: (t) => t.specialtyName,
      all: 'Todas',
    },
    { key: 'minutes', kind: 'none' },
  ]);
  // A coluna Tarefas só existe no kit calculado pela soma das tarefas.
  const kitTasksCol: FilterCol<KitItemRow>[] = pkg.kitAuto
    ? [
        {
          key: 'tasks',
          kind: 'text',
          label: 'tarefas',
          get: (i) => kitItemTasks(pkg, i.materialId),
          placeholder: 'Cód.',
        },
      ]
    : [];
  const kitFilters = useTableFilters(`cad-planos.kit.${pkg.id}`, pkg.kit?.items ?? [], [
    {
      key: 'material',
      kind: 'text',
      label: 'material',
      get: (i) => `${i.materialCode} ${i.materialDescription}`,
      placeholder: 'Código ou descrição',
    },
    ...kitTasksCol,
    { key: 'quantity', kind: 'none' },
  ]);
  return (
        <div className="plan-pkg__body">
          <div className="plan-pkg__col">
            <div className="plan-pkg__col-head">
              <h4>
                <Wrench size={14} /> Tarefas
              </h4>
              <FilterTools filters={taskFilters} />
              <button
                type="button"
                className="tp-btn tp-btn--ghost tp-btn--sm"
                onClick={() => setPanel({ kind: 'task', pkg })}
              >
                <Plus size={14} /> Tarefa
              </button>
            </div>
            {pkg.tasks.length === 0 ? (
              <p className="tp-muted">Nenhuma tarefa.</p>
            ) : (
              <div className="tp-table-wrap tp-table-wrap--flat">
                <table className="tp-table tp-table--compact tp-table--filters plan-tasks">
                  <thead>
                    <tr>
                      <th>Cód.</th>
                      <th>Seção</th>
                      <th>Tarefa</th>
                      <th>Especialidade</th>
                      <th className="is-num">Min</th>
                    </tr>
                    <FilterRow filters={taskFilters} />
                  </thead>
                  <tbody>
                    <FilterEmpty filters={taskFilters} colSpan={5}>
                      Nenhuma tarefa com esses filtros.
                    </FilterEmpty>
                    {taskFilters.rows.map((t) => (
                      <tr
                        key={t.id}
                        className="is-clickable"
                        tabIndex={0}
                        onClick={() => setPanel({ kind: 'task', pkg, task: t })}
                        onKeyDown={(e) =>
                          e.key === 'Enter' && setPanel({ kind: 'task', pkg, task: t })
                        }
                      >
                        <td className="is-strong">{t.code}</td>
                        <td className="tp-muted">{t.section ?? '—'}</td>
                        <td>
                          {t.description}
                          {t.equipmentCondition && (
                            <span className="plan-task__cond">
                              {t.equipmentCondition}
                            </span>
                          )}
                          {t.tools.length > 0 && (
                            <span className="plan-task__cond">
                              <Wrench size={11} />{' '}
                              {t.tools.map((x) => x.description).join(', ')}
                            </span>
                          )}
                          {t.materials.length > 0 && (
                            <span className="plan-task__cond plan-task__mat">
                              <Boxes size={11} />{' '}
                              {t.materials.map((m) => `${m.description} (${formatQty(m.quantity)} ${m.unit})`).join(', ')}
                            </span>
                          )}
                        </td>
                        <td className="tp-muted plan-task__spec">{t.specialtyName ?? '—'}</td>
                        <td className="is-num">{t.estimatedMinutes ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="plan-pkg__col">
            <div className="plan-pkg__col-head plan-kit__head">
              <h4>
                <Package size={14} /> Kit{' '}
                {pkg.kit ? `· ${pkg.kit.name} v${pkg.kit.version}` : ''}
              </h4>
              {/* Contagem e "Limpar filtros" em linha própria, sempre no lugar: ligar um filtro não quebra o título nem desce a tabela. */}
              {pkg.kit && pkg.kit.items.length > 0 && (
                <FilterTools filters={kitFilters}>
                  {`${pkg.kit.items.length.toLocaleString('pt-BR')} ${pkg.kit.items.length === 1 ? 'item' : 'itens'}`}
                </FilterTools>
              )}
              {pkg.kitAuto ? (
                <span className="plan-kit__auto" title="O kit é recalculado a cada material vinculado ou removido nas tarefas">
                  soma das tarefas
                </span>
              ) : (
                <button
                  type="button"
                  className="tp-btn tp-btn--ghost tp-btn--sm"
                  onClick={() => setPanel({ kind: 'kit', pkg, kit: pkg.kit })}
                >
                  {pkg.kit ? (
                    'Editar kit'
                  ) : (
                    <>
                      <Plus size={14} /> Kit
                    </>
                  )}
                </button>
              )}
            </div>
            {!pkg.kitAuto && pkg.tasks.length > 0 && (
              <p className="tp-help plan-kit__hint">
                Cadastre o material em cada tarefa: o kit passa a ser a soma automática.
              </p>
            )}
            {!pkg.kit || pkg.kit.items.length === 0 ? (
              <p className="tp-muted">
                Sem kit: o Almoxarifado não tem o que separar na véspera.
              </p>
            ) : (
              <div className="tp-table-wrap tp-table-wrap--flat">
                <table className="tp-table tp-table--compact tp-table--filters plan-kit">
                  <thead>
                    <tr>
                      <th>Material</th>
                      {pkg.kitAuto && <th>Tarefas</th>}
                      <th className="is-num">Qtd</th>
                    </tr>
                    <FilterRow filters={kitFilters} />
                  </thead>
                  <tbody>
                    <FilterEmpty filters={kitFilters} colSpan={pkg.kitAuto ? 3 : 2}>
                      Nenhum material com esses filtros.
                    </FilterEmpty>
                    {kitFilters.rows.map((i) => (
                      <tr key={i.materialId}>
                        <td>
                          <b>{i.materialCode}</b>{' '}
                          <span className="tp-muted">{i.materialDescription}</span>
                        </td>
                        {pkg.kitAuto && (
                          <td className="tp-muted plan-kit__tasks">
                            {kitItemTasks(pkg, i.materialId)}
                          </td>
                        )}
                        <td className="is-num">
                          {i.quantity} {i.unit}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
  );
}

// ---------------------------------------------------------------------------

/** Como o pacote dispara: "15.000 km, depois a cada 30.000" com a tolerância de cada lado. */
function packageWindow(
  pkg: {
    intervalKm: number;
    offsetKm: number;
    toleranceKm: number;
    toleranceBelowKm: number | null;
    periodDays: number | null;
  },
  /** Com "a cada" na frente; na coluna Intervalo da lista ele sai. */
  every = true,
) {
  if (pkg.periodDays) return every ? `a cada ${pkg.periodDays} dias` : `${pkg.periodDays} dias`;
  const below = pkg.toleranceBelowKm ?? pkg.toleranceKm;
  const tol =
    below === pkg.toleranceKm
      ? `± ${formatNumber(pkg.toleranceKm)}`
      : `−${formatNumber(below)} / +${formatNumber(pkg.toleranceKm)}`;
  const first =
    pkg.offsetKm > 0 && pkg.offsetKm !== pkg.intervalKm
      ? `${formatNumber(pkg.offsetKm)} km, depois `
      : '';
  return (
    <>
      {first}
      {first || every ? 'a cada ' : ''}
      {formatNumber(pkg.intervalKm)} km <small>{tol}</small>
    </>
  );
}

function PlanToggle({ plan, onDone }: { plan: PlanTree; onDone: () => void }) {
  const mutation = useMutation({
    meta: { success: 'Plano atualizado' },
    mutationFn: () => api.patch(`/plans/${plan.id}`, { isActive: !plan.isActive }),
    onSuccess: onDone,
  });
  return (
    <button
      type="button"
      className={`tp-btn tp-btn--ghost tp-btn--sm${plan.isActive ? ' is-danger' : ''}`}
      disabled={mutation.isPending}
      onClick={() => mutation.mutate()}
    >
      {plan.isActive ? 'Desativar' : 'Reativar'}
    </button>
  );
}

function useFormState<T extends Record<string, unknown>>(initial: T, deps: unknown[]) {
  const [form, setForm] = useState<T>(initial);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setForm(initial), deps);
  const set = <K extends keyof T>(k: K, v: T[K]) => setForm((f) => ({ ...f, [k]: v }));
  return [form, set] as const;
}

function PlanDrawer({
  open,
  onClose,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const [form, set] = useFormState(
    {
      code: '',
      name: '',
      technology: VehicleTechnology.DIESEL as VehicleTechnology,
      controlledDocument: '',
      manufacturer: '',
      vehicleModel: '',
    },
    [open],
  );
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    meta: { success: 'Plano criado' },
    mutationFn: (input: CreatePlanInput) => api.post('/plans', input),
    onSuccess: onDone,
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Não foi possível criar o plano. Tente novamente.'),
  });
  const req = useRequired([
    { id: 'pl-code', label: 'Código', ok: Boolean(form.code.trim()) },
    { id: 'pl-name', label: 'Nome', ok: form.name.trim().length >= 3 },
  ]);
  const submit = () => {
    const parsed = createPlanSchema.safeParse({
      ...form,
      controlledDocument: form.controlledDocument || undefined,
      manufacturer: form.manufacturer || undefined,
      vehicleModel: form.vehicleModel || undefined,
    });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Confira os campos e tente novamente.');
    setError(null);
    mutation.mutate(parsed.data);
  };
  return (
    <Drawer
      open={open}
      onClose={onClose}
      eyebrow="Plano preventivo"
      title="Novo plano"
      description="Um plano por modelo (ou por tecnologia, quando vale para todos) e documento controlado (FR.116)."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || mutation.isPending}
            onClick={submit}
          >
            Criar plano
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <div className="tp-grid-2">
          <label className="tp-field" {...req.mark('pl-code')}>
            <span className="tp-label">
              Código <span className="tp-label__required">obrigatório</span>
            </span>
            <input
              id="pl-code"
              className="tp-input"
              value={form.code}
              onChange={(e) => set('code', e.target.value.toUpperCase())}
              placeholder="PLAN-DIESEL"
            />
          </label>
          <label className="tp-field">
            <span className="tp-label">Tecnologia</span>
            <select
              className="tp-select"
              value={form.technology}
              onChange={(e) => set('technology', e.target.value as VehicleTechnology)}
            >
              {Object.values(VehicleTechnology).map((t) => (
                <option key={t} value={t}>
                  {VEHICLE_TECHNOLOGY_LABELS[t]}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="tp-field" {...req.mark('pl-name')}>
          <span className="tp-label">
            Nome <span className="tp-label__required">obrigatório</span>
          </span>
          <input
            id="pl-name"
            className="tp-input"
            value={form.name}
            onChange={(e) => set('name', e.target.value)}
            placeholder="Plano preventivo — frota diesel"
          />
        </label>
        <div className="tp-grid-2">
          <label className="tp-field">
            <span className="tp-label">Fabricante</span>
            <input
              className="tp-input"
              value={form.manufacturer}
              onChange={(e) => set('manufacturer', e.target.value)}
              placeholder="Mercedes-Benz"
            />
          </label>
          <label className="tp-field">
            <span className="tp-label">Modelo</span>
            <input
              className="tp-input"
              value={form.vehicleModel}
              onChange={(e) => set('vehicleModel', e.target.value)}
              placeholder="O500U/E5 AC"
            />
            <span className="tp-help">
              Igual ao modelo do cadastro do carro. Vazio = vale para toda a tecnologia.
            </span>
          </label>
        </div>
        <label className="tp-field">
          <span className="tp-label">Documento controlado</span>
          <input
            className="tp-input"
            value={form.controlledDocument}
            onChange={(e) => set('controlledDocument', e.target.value)}
            placeholder="IT.MAN-01 Rev.09"
          />
          <span className="tp-help">
            Opcional — o código do procedimento no sistema da qualidade.
          </span>
        </label>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}

function PackageDrawer({
  plan,
  onClose,
  onDone,
}: {
  plan: PlanTree | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [form, set] = useFormState(
    {
      code: '',
      name: '',
      intervalKm: '',
      toleranceKm: '1000',
      toleranceBelowKm: '',
      offsetKm: '0',
      periodDays: '',
    },
    [plan?.id],
  );
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    meta: { success: 'Pacote criado' },
    mutationFn: (input: CreatePackageInput) => api.post(`/plans/${plan?.id}/packages`, input),
    onSuccess: onDone,
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Não foi possível criar o pacote. Tente novamente.'),
  });
  const req = useRequired([
    { id: 'pk-code', label: 'Código', ok: Boolean(form.code.trim()) },
    { id: 'pk-name', label: 'Nome', ok: form.name.trim().length >= 3 },
    { id: 'pk-interval', label: 'Repete a cada (km)', ok: Number(form.intervalKm) > 0 },
  ]);
  const submit = () => {
    const parsed = createPackageSchema.safeParse(form);
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Confira os campos e tente novamente.');
    setError(null);
    mutation.mutate(parsed.data);
  };
  return (
    <Drawer
      open={Boolean(plan)}
      onClose={onClose}
      eyebrow={plan?.name}
      title="Novo pacote"
      description="Um gatilho de km: o primeiro disparo, a repetição e a tolerância para cada lado. Pacotes por tempo usam dias."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || mutation.isPending}
            onClick={submit}
          >
            Criar pacote
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <div className="tp-grid-2">
          <label className="tp-field" {...req.mark('pk-code')}>
            <span className="tp-label">
              Código <span className="tp-label__required">obrigatório</span>
            </span>
            <input
              id="pk-code"
              className="tp-input"
              value={form.code}
              onChange={(e) => set('code', e.target.value.toUpperCase())}
              placeholder="P1"
            />
          </label>
          <label className="tp-field" {...req.mark('pk-name')}>
            <span className="tp-label">
              Nome <span className="tp-label__required">obrigatório</span>
            </span>
            <input
              id="pk-name"
              className="tp-input"
              value={form.name}
              onChange={(e) => set('name', e.target.value)}
              placeholder="Revisão de 7.500 km"
            />
          </label>
        </div>
        <div className="tp-grid-2">
          <label className="tp-field" {...req.mark('pk-interval')}>
            <span className="tp-label">
              Repete a cada (km) <span className="tp-label__required">obrigatório</span>
            </span>
            <input
              id="pk-interval"
              className="tp-input"
              type="number"
              min={1}
              value={form.intervalKm}
              onChange={(e) => set('intervalKm', e.target.value)}
              placeholder="30000"
            />
          </label>
          <label className="tp-field">
            <span className="tp-label">Primeiro gatilho (km)</span>
            <input
              className="tp-input"
              type="number"
              min={0}
              value={form.offsetKm}
              onChange={(e) => set('offsetKm', e.target.value)}
              placeholder="15000"
            />
            <span className="tp-help">Ex.: revisão A em 15.000 e depois a cada 30.000.</span>
          </label>
        </div>
        <div className="tp-grid-2">
          <label className="tp-field">
            <span className="tp-label">Tolerância acima (km)</span>
            <input
              className="tp-input"
              type="number"
              min={0}
              value={form.toleranceKm}
              onChange={(e) => set('toleranceKm', e.target.value)}
            />
          </label>
          <label className="tp-field">
            <span className="tp-label">Tolerância abaixo (km)</span>
            <input
              className="tp-input"
              type="number"
              min={0}
              value={form.toleranceBelowKm}
              onChange={(e) => set('toleranceBelowKm', e.target.value)}
              placeholder="igual à de cima"
            />
          </label>
        </div>
        <label className="tp-field">
          <span className="tp-label">Periodicidade em dias (pacotes por tempo)</span>
          <input
            className="tp-input"
            type="number"
            min={1}
            value={form.periodDays}
            onChange={(e) => set('periodDays', e.target.value)}
            placeholder="7, 30, 90"
          />
        </label>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}

function TaskDrawer({
  target,
  onClose,
  onDone,
}: {
  target: { pkg: PlanPackageTree; task?: PlanTaskRow } | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const task = target?.task;
  const [form, set] = useFormState(
    {
      code: task?.code ?? '',
      description: task?.description ?? '',
      specialtyId: task?.specialtyId ?? '',
      estimatedMinutes: task?.estimatedMinutes ? String(task.estimatedMinutes) : '',
      section: task?.section ?? '',
      equipmentCondition: task?.equipmentCondition ?? '',
    },
    [target?.pkg.id, task?.id],
  );
  const [error, setError] = useState<string | null>(null);
  const specialties = useQuery({
    queryKey: ['catalog', 'specialties'],
    queryFn: () => api.get<{ id: string; name: string }[]>('/catalog/specialties'),
  });
  const save = useMutation({
    meta: { success: 'Tarefa salva' },
    mutationFn: (input: CreatePlanTaskInput) =>
      task
        ? api.patch(`/plans/tasks/${task.id}`, input)
        : api.post(`/plans/packages/${target?.pkg.id}/tasks`, input),
    onSuccess: onDone,
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Não foi possível salvar a tarefa. Tente novamente.'),
  });
  const remove = useMutation({
    meta: { success: 'Tarefa removida' },
    mutationFn: () => api.delete(`/plans/tasks/${task?.id}`),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível excluir. Tente novamente.'),
  });
  const req = useRequired([
    { id: 'tk-code', label: 'Código', ok: Boolean(form.code.trim()) },
    { id: 'tk-description', label: 'Descrição', ok: form.description.trim().length >= 3 },
  ]);
  const submit = () => {
    const parsed = createPlanTaskSchema.safeParse({
      ...form,
      specialtyId: form.specialtyId || undefined,
      estimatedMinutes: form.estimatedMinutes || undefined,
      section: form.section || undefined,
      equipmentCondition: form.equipmentCondition || undefined,
    });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Confira os campos e tente novamente.');
    setError(null);
    save.mutate(parsed.data);
  };
  return (
    <Drawer
      open={Boolean(target)}
      onClose={onClose}
      eyebrow={target ? `${target.pkg.code} · ${target.pkg.name}` : undefined}
      title={task ? `Tarefa ${task.code}` : 'Nova tarefa'}
      description="O que se faz, quem executa e o material e o ferramental que a tarefa pede."
      footer={
        <>
          {task && (
            <button
              type="button"
              className="tp-btn tp-btn--danger"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              <Trash2 size={14} /> Excluir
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
            {task ? 'Salvar' : 'Criar tarefa'}
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <div className="tp-grid-2">
          <label className="tp-field" {...req.mark('tk-code')}>
            <span className="tp-label">
              Código <span className="tp-label__required">obrigatório</span>
            </span>
            <input
              id="tk-code"
              className="tp-input"
              value={form.code}
              onChange={(e) => set('code', e.target.value.toUpperCase())}
              placeholder="T01"
            />
          </label>
          <label className="tp-field">
            <span className="tp-label">Tempo estimado (min)</span>
            <input
              className="tp-input"
              type="number"
              min={1}
              value={form.estimatedMinutes}
              onChange={(e) => set('estimatedMinutes', e.target.value)}
            />
          </label>
        </div>
        <label className="tp-field" {...req.mark('tk-description')}>
          <span className="tp-label">
            Descrição <span className="tp-label__required">obrigatório</span>
          </span>
          <input
            id="tk-description"
            className="tp-input"
            value={form.description}
            onChange={(e) => set('description', e.target.value)}
            placeholder="Troca de óleo e filtro do motor"
          />
        </label>
        <div className="tp-grid-2">
          <label className="tp-field">
            <span className="tp-label">Seção do documento</span>
            <input
              className="tp-input"
              value={form.section}
              onChange={(e) => set('section', e.target.value)}
              placeholder="Motor, Freios e Ar, Elétrica"
            />
          </label>
          <label className="tp-field">
            <span className="tp-label">Só em carros equipados com</span>
            <input
              className="tp-input"
              value={form.equipmentCondition}
              onChange={(e) => set('equipmentCondition', e.target.value)}
              placeholder="elevador, câmbio Voith"
            />
          </label>
        </div>
        <label className="tp-field">
          <span className="tp-label">Especialidade</span>
          <select
            className="tp-select"
            value={form.specialtyId}
            onChange={(e) => set('specialtyId', e.target.value)}
          >
            <option value="">—</option>
            {(specialties.data ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <span className="tp-help">
            Define quem executa a tarefa quando a parada vira OS.
          </span>
        </label>
        {task && <TaskMaterials taskId={task.id} initial={task.materials} />}
        {task && <TaskTools taskId={task.id} initial={task.tools} />}
        {!task && (
          <span className="tp-help">
            Salve a tarefa para listar o material e o ferramental que ela exige.
          </span>
        )}
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}

/** Kaizen 3 — ferramentas da FR.168 que a tarefa exige. Salva na hora, item a item. */
function TaskTools({ taskId, initial }: { taskId: string; initial: TaskToolRow[] }) {
  const queryClient = useQueryClient();
  const [rows, setRows] = useState<TaskToolRow[]>(initial);
  const [toolId, setToolId] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setRows(initial), [initial]);
  const tools = useQuery({
    queryKey: ['materials', 'tools'],
    queryFn: () => api.get<ToolRow[]>('/materials/tools'),
  });
  const refresh = (next: TaskToolRow[]) => {
    setRows(next);
    setToolId('');
    setError(null);
    void queryClient.invalidateQueries({ queryKey: ['plans'] });
  };
  const add = useMutation({
    mutationFn: () =>
      api.post<TaskToolRow[]>(`/plans/tasks/${taskId}/tools`, { toolId, quantity: 1 }),
    onSuccess: refresh,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível vincular. Tente novamente.'),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete<TaskToolRow[]>(`/plans/tasks/${taskId}/tools/${id}`),
    onSuccess: refresh,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível remover. Tente novamente.'),
  });
  return (
    <div className="tp-field">
      <span className="tp-label">
        Ferramental necessário
      </span>
      <span className="tp-help">{rows.length === 0 ? 'FR.168. Nenhuma ferramenta vinculada.' : 'FR.168.'}</span>
      <ul className="task-tools">
        {rows.map((r) => (
          <li key={r.toolId}>
            <Wrench size={12} /> <span>{r.description}</span>{' '}
            <code className="tp-mono">{r.code}</code>
            <button
              type="button"
              className="tp-btn tp-btn--ghost tp-btn--sm"
              aria-label={`Remover ${r.description}`}
              onClick={() => remove.mutate(r.toolId)}
            >
              <Trash2 size={13} />
            </button>
          </li>
        ))}
      </ul>
      <div className="field-materials__row field-materials__row--tool">
        <SearchSelect
          value={toolId}
          onChange={setToolId}
          placeholder="Buscar ferramenta"
          options={(tools.data ?? [])
            .filter((t) => !rows.some((r) => r.toolId === t.id))
            .map((t) => ({ id: t.id, label: t.description, hint: t.code }))}
        />
        <button
          type="button"
          className="tp-btn tp-btn--secondary"
          disabled={!toolId || add.isPending}
          onClick={() => add.mutate()}
        >
          <Plus size={14} /> Vincular
        </button>
      </div>
      {error && <p className="tp-error">{error}</p>}
    </div>
  );
}

/** Quantidade sem zeros à direita: 34 L, 0,5 un. */
function formatQty(q: number): string {
  return q.toLocaleString('pt-BR', { maximumFractionDigits: 3 });
}

/**
 * Item 9 — material necessário para executar a tarefa (opcional: tarefa de
 * verificação não consome peça). Salva na hora; cada mudança recalcula o kit
 * do pacote, que passa a ser a soma do material das tarefas.
 */
function TaskMaterials({ taskId, initial }: { taskId: string; initial: TaskMaterialRow[] }) {
  const queryClient = useQueryClient();
  const [rows, setRows] = useState<TaskMaterialRow[]>(initial);
  const [materialId, setMaterialId] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setRows(initial), [initial]);
  const materials = useQuery({
    queryKey: ['materials', 'catalog'],
    queryFn: () => api.get<MaterialOption[]>('/materials/catalog'),
  });
  const unit = (materials.data ?? []).find((m) => m.id === materialId)?.unit;
  const refresh = (next: TaskMaterialsResult) => {
    setRows(next.materials);
    setMaterialId('');
    setQuantity('1');
    setError(null);
    void queryClient.invalidateQueries({ queryKey: ['plans'] });
  };
  const qty = Number(quantity.replace(',', '.'));
  const add = useMutation({
    meta: { success: 'Material vinculado — kit do pacote recalculado' },
    mutationFn: () => api.post<TaskMaterialsResult>(`/plans/tasks/${taskId}/materials`, { materialId, quantity: qty }),
    onSuccess: refresh,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível vincular. Tente novamente.'),
  });
  const remove = useMutation({
    meta: { success: 'Material removido — kit do pacote recalculado' },
    mutationFn: (id: string) => api.delete<TaskMaterialsResult>(`/plans/tasks/${taskId}/materials/${id}`),
    onSuccess: refresh,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível remover. Tente novamente.'),
  });
  return (
    <div className="tp-field">
      <span className="tp-label">
        Material necessário
      </span>
      <span className="tp-help">
        {rows.length === 0
          ? 'Opcional: soma no kit do pacote. Tarefa de verificação não consome peça.'
          : 'Opcional: soma no kit do pacote.'}
      </span>
      <ul className="task-tools">
        {rows.map((r) => (
          <li key={r.materialId}>
            <Boxes size={12} /> <span>{r.description}</span> <code className="tp-mono">{r.code}</code>
            <b className="task-tools__qty">
              {formatQty(r.quantity)} {r.unit}
            </b>
            <button
              type="button"
              className="tp-btn tp-btn--ghost tp-btn--sm"
              aria-label={`Remover ${r.description}`}
              onClick={() => remove.mutate(r.materialId)}
            >
              <Trash2 size={13} />
            </button>
          </li>
        ))}
      </ul>
      <div className="field-materials__row field-materials__row--taskmat">
        <SearchSelect
          value={materialId}
          onChange={setMaterialId}
          placeholder="Código, descrição ou referência"
          options={(materials.data ?? [])
            .filter((m) => !rows.some((r) => r.materialId === m.id))
            .map((m) => ({
              id: m.id,
              label: m.description,
              hint: `${m.code}${m.manufacturerRef ? ` · ${m.manufacturerRef}` : ''}`,
            }))}
        />
        <input
          className="tp-input"
          type="number"
          min={0}
          step="any"
          value={quantity}
          aria-label="Quantidade"
          placeholder={unit ?? 'qtd'}
          onChange={(e) => setQuantity(e.target.value)}
        />
        <button
          type="button"
          className="tp-btn tp-btn--secondary"
          disabled={!materialId || !(qty > 0) || add.isPending}
          onClick={() => add.mutate()}
        >
          <Plus size={14} /> Vincular
        </button>
      </div>
      {materialId && unit && <span className="tp-help">Quantidade em {unit}.</span>}
      {error && <p className="tp-error">{error}</p>}
    </div>
  );
}

function KitDrawer({
  target,
  onClose,
  onDone,
}: {
  target: { pkg: PlanPackageTree; kit: PlanKitRow | null } | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const kit = target?.kit ?? null;
  const [form, set] = useFormState(
    {
      code: kit?.code ?? (target ? `KIT-${target.pkg.code}` : ''),
      name: kit?.name ?? (target ? `Kit ${target.pkg.name}` : ''),
      items: (kit?.items ?? []).map((i) => ({
        materialId: i.materialId,
        quantity: String(i.quantity),
      })),
    },
    [target?.pkg.id, kit?.id],
  );
  const [error, setError] = useState<string | null>(null);
  const materials = useQuery({
    queryKey: ['materials', 'catalog'],
    queryFn: () => api.get<MaterialOption[]>('/materials/catalog'),
  });
  const byId = useMemo(
    () => new Map((materials.data ?? []).map((m) => [m.id, m])),
    [materials.data],
  );
  const save = useMutation({
    meta: { success: 'Kit salvo' },
    mutationFn: (input: CreateKitInput) =>
      kit
        ? api.patch(`/plans/kits/${kit.id}`, { name: input.name, items: input.items })
        : api.post(`/plans/packages/${target?.pkg.id}/kits`, input),
    onSuccess: onDone,
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Não foi possível salvar o kit. Tente novamente.'),
  });
  const req = useRequired([
    { id: 'kt-code', label: 'Código', ok: Boolean(form.code.trim()) },
    { id: 'kt-name', label: 'Nome', ok: form.name.trim().length >= 3 },
  ]);
  const submit = () => {
    const parsed = createKitSchema.safeParse({
      code: form.code,
      name: form.name,
      items: form.items.filter((i) => i.materialId),
    });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Confira os campos e tente novamente.');
    setError(null);
    save.mutate(parsed.data);
  };
  const setItem = (i: number, patch: Partial<{ materialId: string; quantity: string }>) =>
    set(
      'items',
      form.items.map((it, j) => (j === i ? { ...it, ...patch } : it)),
    );
  return (
    <Drawer
      open={Boolean(target)}
      onClose={onClose}
      eyebrow={target ? `${target.pkg.code} · ${target.pkg.name}` : undefined}
      title={kit ? `Kit ${kit.code} · v${kit.version}` : 'Novo kit'}
      description={
        kit
          ? 'Mudar os itens cria uma versão nova; paradas já programadas seguem com a anterior.'
          : 'O que o Almoxarifado separa na véspera para esta janela.'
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
            disabled={!req.complete || save.isPending}
            onClick={submit}
          >
            {kit ? 'Salvar nova versão' : 'Criar kit'}
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <div className="tp-grid-2">
          <label className="tp-field" {...req.mark('kt-code')}>
            <span className="tp-label">
              Código <span className="tp-label__required">obrigatório</span>
            </span>
            <input
              id="kt-code"
              className="tp-input"
              value={form.code}
              disabled={Boolean(kit)}
              onChange={(e) => set('code', e.target.value.toUpperCase())}
            />
          </label>
          <label className="tp-field" {...req.mark('kt-name')}>
            <span className="tp-label">
              Nome <span className="tp-label__required">obrigatório</span>
            </span>
            <input
              id="kt-name"
              className="tp-input"
              value={form.name}
              onChange={(e) => set('name', e.target.value)}
            />
          </label>
        </div>
        <div className="tp-field field-materials">
          <span className="tp-label">Itens do kit</span>
          {form.items.length === 0 && <span className="tp-help">Nenhum item ainda.</span>}
          {form.items.map((it, i) => (
            <div key={i} className="field-materials__row field-materials__row--kit">
              <SearchSelect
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
                onClick={() =>
                  set(
                    'items',
                    form.items.filter((_, j) => j !== i),
                  )
                }
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="tp-btn tp-btn--ghost tp-btn--sm"
            style={{ justifySelf: 'start' }}
            onClick={() => set('items', [...form.items, { materialId: '', quantity: '1' }])}
          >
            <Plus size={14} /> Adicionar item
          </button>
        </div>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}
