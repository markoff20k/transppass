import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Cog, Plus } from 'lucide-react';
import {
  COMPONENT_CHANGE_REASONS,
  COMPONENT_KINDS,
  COMPONENT_KIND_KEYS,
  COMPONENT_NEAR_LIFE_PCT,
  installComponentSchema,
  type ComponentKind,
  type ComponentRow,
  type ComponentsSummary,
  type InstallComponentInput,
  type Paginated,
  type Vehicle,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDate, formatNumber } from '@/lib/format';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { VehiclePicker } from '@/components/ui/vehicle-picker';
import { InfoTip } from '@/components/ui/info-tip';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { useUiState } from '@/features/auth/use-ui-pref';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';

type SortKey = 'vehicle' | 'component' | 'life' | 'remaining' | 'installed' | 'previous';

const STATUS_LABEL = { OVER: 'acima da vida', NEAR: 'perto do fim', OK: 'dentro da vida' } as const;

/**
 * Kaizen — vida de componentes por km: compressor, turbina, bicos, cubos,
 * motor de partida, alternador e baterias de tração. A troca reinicia o
 * relógio; a vida real nas trocas, contra a esperada, orienta a preventiva.
 */
export function ComponentsPage() {
  const queryClient = useQueryClient();
  const [onlyAttention, setOnlyAttention] = useUiState<boolean>('componentes.onlyAttention', true);
  const [panel, setPanel] = useState<{ vehicleId?: string; kind?: ComponentKind } | null>(null);
  const [sort, toggleSort] = useSortState<SortKey>('componentes.sort', { key: 'installed', dir: 'desc' }, {
    life: 'desc',
    remaining: 'desc',
    installed: 'desc',
    previous: 'desc',
  });
  usePageHeader({
    eyebrow: 'Execução',
    title: 'Vida de componentes',
    description:
      'Compressor, turbina, bicos, cubos, motor de partida, alternador e baterias: quanto cada um já rodou contra a vida esperada.',
    actions: (
      <button
        type="button"
        className="tp-btn tp-btn--primary tp-btn--sm"
        onClick={() => setPanel({})}
      >
        <Plus size={14} /> Registrar troca
      </button>
    ),
  });
  const summary = useQuery({
    queryKey: ['components', 'summary'],
    queryFn: () => api.get<ComponentsSummary>('/components/summary'),
  });
  const list = useQuery({
    queryKey: ['components', 'list'],
    queryFn: () => api.get<ComponentRow[]>('/components'),
  });
  const s = summary.data;
  const carLabel = useCarLabel();
  // "Só perto do fim ou acima" é o recorte de entrada da tela; os filtros por coluna valem sobre ele.
  const listed = (list.data ?? []).filter((c) => !onlyAttention || c.status !== 'OK');
  const filters = useTableFilters(
    'componentes',
    listed,
    [
      { key: 'vehicle', kind: 'text', label: 'carro', get: (c) => `${carLabel(c.vehicleCode)} ${c.vehicleCode}`, placeholder: 'Prefixo' },
      { key: 'component', kind: 'text', label: 'tipo ou nº de série', get: (c) => `${c.kindLabel} ${c.serialNumber ?? ''} ${c.technology === 'EBUS' ? 'elétrico' : 'diesel'}`, placeholder: 'Tipo ou série' },
      { key: 'life', kind: 'select', label: 'vida usada', get: (c) => STATUS_LABEL[c.status], options: Object.values(STATUS_LABEL), all: 'Todas' },
      { key: 'remaining', kind: 'number', label: 'km restante', get: (c) => c.remainingKm, placeholder: '<10000' },
      { key: 'installed', kind: 'text', label: 'data da instalação', get: (c) => formatDate(c.installedAt), placeholder: 'dd/mm' },
      { key: 'previous', kind: 'number', label: 'km que o anterior durou', get: (c) => c.previousLifeKm },
      { key: 'actions', kind: 'none' },
    ],
    { car: (c) => c.vehicleCode },
  );
  const rows = filters.rows;
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['components'] });
    void queryClient.invalidateQueries({ queryKey: ['metrics'] });
  };

  const sorted = useSortedRows(rows, sort, {
    vehicle: (c) => carLabel(c.vehicleCode),
    component: (c) => c.kindLabel,
    life: (c) => c.lifePct,
    remaining: (c) => c.remainingKm,
    installed: (c) => c.installedAt,
    previous: (c) => c.previousLifeKm,
  });

  const pager = usePager('componentes', rows.length, `${filters.resetKey}|${onlyAttention}|${sort.key}:${sort.dir}`);
  return (
    <>
      <KpiRow label="Indicadores da vida de componentes" loading={summary.isPending}>
        <Kpi
          name="Componentes rastreados"
          tip={
            <InfoTip label="Como a vida é contada" align="start" className="fleet-tip">
              <b>Vida por km</b>
              <span>
                Cada componente nasce no km do carro na instalação. Vida usada = km atual − km da
                instalação. Acima de {COMPONENT_NEAR_LIFE_PCT}% da vida esperada entra em atenção;
                acima de 100% está rodando além da vida. As vidas esperadas são as do cadastro;
                a Manutenção pode ajustá-las por modelo.
              </span>
            </InfoTip>
          }
          value={s?.tracked}
          reading={s ? `${s.byKind.length} ${s.byKind.length === 1 ? 'tipo' : 'tipos'} na frota ativa` : 'tipos na frota ativa'}
        />
        <Kpi
          name="Acima da vida esperada"
          value={s?.over}
          tone={!s ? 'neutral' : s.over ? 'pending' : 'good'}
          reading="candidatos a troca preventiva"
          readingExtra=" antes da falha"
        />
        <Kpi
          name={`Perto do fim (${COMPONENT_NEAR_LIFE_PCT}%+)`}
          value={s?.near}
          tone={!s ? 'neutral' : s.near ? 'warn' : 'good'}
          reading="programar na próxima parada"
          readingExtra=" do carro"
        />
      </KpiRow>

      <CollapsibleCard
        id="componentes.tipos"
        className="tp-card"
        label="Por componente"
        head={
          <div>
            <h3>Por componente</h3>
            <span className="chart__hint">
              vida real nas trocas × vida esperada — quando a real fica abaixo, a preventiva está
              tarde
            </span>
          </div>
        }
      >
        {summary.isError ? (
          <QueryError onRetry={() => void summary.refetch()} busy={summary.isFetching} />
        ) : summary.isPending ? (
          <BrandLoader size={40} label="Carregando" />
        ) : (s?.byKind ?? []).length === 0 ? (
          <EmptyState title="Nenhum tipo de componente em uso" hint="Os tipos aparecem aqui depois da primeira troca registrada na lista abaixo." />
        ) : (
          <ul className="cmp-kinds">
            {(s?.byKind ?? []).map((k) => {
              const ratio =
                k.avgLifeAtRemovalKm === null ? null : k.avgLifeAtRemovalKm / k.expectedLifeKm;
              return (
                <li key={k.kind} className="cmp-kind">
                  <div className="cmp-kind__head">
                    <b>{k.label}</b>
                    <span className="tp-muted">{k.active} {k.active === 1 ? 'ativo' : 'ativos'}</span>
                  </div>
                  <div className="cmp-kind__row">
                    <span>
                      {k.over ? <b className="tp-pending-text">{k.over} acima</b> : <b>0 acima</b>} ·{' '}
                      {k.near} perto
                    </span>
                    <span>
                      esperada <b>{formatNumber(k.expectedLifeKm)} km</b>
                    </span>
                    <span>
                      real nas trocas{' '}
                      {k.avgLifeAtRemovalKm === null ? (
                        <b>—</b>
                      ) : (
                        <b className={ratio !== null && ratio < 0.9 ? 'tp-error' : undefined}>
                          {formatNumber(k.avgLifeAtRemovalKm)} km
                        </b>
                      )}
                    </span>
                    <span>
                      {k.removals} {k.removals === 1 ? 'troca' : 'trocas'}{k.removals ? `, ${k.failures} por falha` : ''}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </CollapsibleCard>

      <CollapsibleCard
        id="componentes.lista"
        className="tp-card"
        label="Componentes"
        head={
          <>
            <div>
              <h3>Componentes</h3>
              <span className="chart__hint">
                os instalados mais recentemente primeiro; clique no título da coluna para reordenar; clique em "Trocar" quando o componente sair
              </span>
            </div>
            <FilterTools filters={filters}>
              {list.data ? `${formatNumber(listed.length)} ${listed.length === 1 ? 'componente' : 'componentes'}` : null}
            </FilterTools>
            <label className="tp-check tp-check--inline" style={{ minHeight: 32 }}>
              <input
                type="checkbox"
                checked={onlyAttention}
                onChange={(e) => setOnlyAttention(e.target.checked)}
              />{' '}
              só perto do fim ou acima
            </label>
          </>
        }
      >
        {list.isError ? (
          <QueryError onRetry={() => void list.refetch()} busy={list.isFetching} />
        ) : list.isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : listed.length === 0 && !filters.active ? (
          onlyAttention && (list.data ?? []).length > 0 ? (
            <EmptyState
              title="Nenhum componente perto do fim da vida"
              hint="Todos os componentes rastreados estão dentro da vida esperada."
              action={
                <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setOnlyAttention(false)}>
                  Ver todos os componentes
                </button>
              }
            />
          ) : (
            <EmptyState
              title="Nenhum componente rastreado"
              hint="Registre a primeira troca para a vida do componente começar a contar."
              action={
                <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setPanel({})}>
                  <Plus size={14} aria-hidden /> Registrar troca
                </button>
              }
            />
          )
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--compact tp-table--filters cmp-table">
              <thead>
                <tr>
                  <SortTh col="vehicle" sort={sort} onSort={toggleSort}>Carro</SortTh>
                  <SortTh col="component" sort={sort} onSort={toggleSort}>Componente</SortTh>
                  <SortTh col="life" sort={sort} onSort={toggleSort}>Vida usada</SortTh>
                  <SortTh col="remaining" sort={sort} onSort={toggleSort} className="is-num">Restante</SortTh>
                  <SortTh col="installed" sort={sort} onSort={toggleSort}>Instalado</SortTh>
                  <SortTh col="previous" sort={sort} onSort={toggleSort} className="is-num">Anterior durou</SortTh>
                  <th className="is-action" aria-label="Ações" />
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={7}>Nenhum componente com esses filtros.</FilterEmpty>
                {pager.slice(sorted).map((c) => (
                  <tr key={c.id} className={c.status === 'OVER' ? 'is-pending' : undefined}>
                    <td className="is-strong tp-mono"><CarCode code={c.vehicleCode} /></td>
                    <td>
                      <span className="mat-desc">{c.kindLabel}</span>
                      <span className="mat-sub">{c.serialNumber ? `nº ${c.serialNumber}` : 'sem nº de série'}</span>
                      <span className="mat-sub">{c.technology === 'EBUS' ? 'elétrico' : 'diesel'}</span>
                    </td>
                    <td style={{ minWidth: 190 }}>
                      <span className={`cmp-life cmp-life--${c.status.toLowerCase()}`}>
                        <i style={{ width: `${Math.min(100, c.lifePct)}%` }} />
                      </span>
                      <span className="mat-sub">
                        <b className={c.status === 'OVER' ? 'tp-pending-text' : undefined}>{c.lifePct}%</b>
                        <span>{STATUS_LABEL[c.status]}</span>
                      </span>
                      <span className="mat-sub">{formatNumber(c.usedKm)} de {formatNumber(c.expectedLifeKm)} km</span>
                    </td>
                    <td className={`is-num${c.remainingKm < 0 ? ' tp-pending-text' : ''}`}>
                      {formatNumber(c.remainingKm)} km
                      {c.daysToLife !== null && c.remainingKm > 0 && (
                        <span className="mat-sub">~{c.daysToLife} dias</span>
                      )}
                    </td>
                    <td className="tp-muted">
                      {formatDate(c.installedAt)}
                      <span className="mat-sub">{formatNumber(c.installedAtKm)} km</span>
                      <span className="mat-sub">{COMPONENT_CHANGE_REASONS[c.installReason].toLowerCase()}</span>
                    </td>
                    <td className="is-num tp-muted">
                      {c.previousLifeKm === null ? (
                        '—'
                      ) : (
                        <>
                          {formatNumber(c.previousLifeKm)} km
                          <span className="mat-sub">
                            {c.previousLifeKm < c.expectedLifeKm * 0.9
                              ? 'abaixo do esperado'
                              : 'dentro do esperado'}
                          </span>
                        </>
                      )}
                    </td>
                    <td className="is-action">
                      <button
                        type="button"
                        className="tp-btn tp-btn--ghost tp-btn--sm"
                        onClick={() => setPanel({ vehicleId: c.vehicleId, kind: c.kind })}
                      >
                        Trocar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={pager} label="componentes" />
          </div>
        )}
      </CollapsibleCard>

      <InstallDrawer
        target={panel}
        onClose={() => setPanel(null)}
        onDone={() => {
          setPanel(null);
          invalidate();
        }}
      />
    </>
  );
}

function InstallDrawer({
  target,
  onClose,
  onDone,
}: {
  target: { vehicleId?: string; kind?: ComponentKind } | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [vehicleId, setVehicleId] = useState('');
  const [kind, setKind] = useState<ComponentKind>('COMPRESSOR');
  const [serial, setSerial] = useState('');
  const [km, setKm] = useState('');
  const [life, setLife] = useState('');
  const [reason, setReason] = useState<InstallComponentInput['reason']>('FALHA');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [lastKey, setLastKey] = useState<string | null>(null);
  if (target && lastKey !== `${target.vehicleId ?? ''}:${target.kind ?? ''}`) {
    setLastKey(`${target.vehicleId ?? ''}:${target.kind ?? ''}`);
    setVehicleId(target.vehicleId ?? '');
    setKind(target.kind ?? 'COMPRESSOR');
    setSerial('');
    setKm('');
    setLife('');
    setReason('FALHA');
    setNote('');
    setError(null);
  }
  const vehicles = useQuery({
    queryKey: ['vehicles', 'select'],
    queryFn: () => api.get<Paginated<Vehicle>>('/vehicles?perPage=500'),
    enabled: Boolean(target),
  });
  const save = useMutation({
    meta: { success: 'Componente instalado e relógio de vida reiniciado' },
    mutationFn: (input: InstallComponentInput) => api.post('/components', input),
    onSuccess: onDone,
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Não foi possível registrar. Tente novamente.'),
  });
  const req = useRequired([{ id: 'cmp-vehicle', label: 'Carro', ok: Boolean(vehicleId) }]);
  const submit = () => {
    const parsed = installComponentSchema.safeParse({
      vehicleId,
      kind,
      serialNumber: serial || undefined,
      installedAtKm: km || undefined,
      expectedLifeKm: life || undefined,
      reason,
      note: note || undefined,
    });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Confira os campos e tente novamente.');
    setError(null);
    save.mutate(parsed.data);
  };
  return (
    <Drawer
      open={Boolean(target)}
      onClose={onClose}
      eyebrow="Componentes"
      title="Registrar troca"
      description="O componente atual do mesmo tipo é encerrado com a vida que fez; o novo começa a contar do km do carro."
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
            <Cog size={14} /> Registrar
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <div className="tp-field" {...req.mark('cmp-vehicle')}>
          <label className="tp-label" htmlFor="cmp-vehicle">
            Carro <span className="tp-label__required">obrigatório</span>
          </label>
          <VehiclePicker id="cmp-vehicle" value={vehicleId} onChange={setVehicleId} vehicles={vehicles.data?.data ?? []} />
        </div>
        <label className="tp-field">
          <span className="tp-label">Componente</span>
          <select
            className="tp-select"
            value={kind}
            onChange={(e) => setKind(e.target.value as ComponentKind)}
          >
            {COMPONENT_KIND_KEYS.map((k) => (
              <option key={k} value={k}>
                {COMPONENT_KINDS[k].label} · vida {formatNumber(COMPONENT_KINDS[k].lifeKm)} km
              </option>
            ))}
          </select>
        </label>
        <label className="tp-field">
          <span className="tp-label">Por que trocou</span>
          <select
            className="tp-select"
            value={reason}
            onChange={(e) => setReason(e.target.value as InstallComponentInput['reason'])}
          >
            {(Object.keys(COMPONENT_CHANGE_REASONS) as InstallComponentInput['reason'][]).map(
              (r) => (
                <option key={r} value={r}>
                  {COMPONENT_CHANGE_REASONS[r]}
                </option>
              ),
            )}
          </select>
        </label>
        <div className="tp-grid-2">
          <label className="tp-field">
            <span className="tp-label">Nº de série</span>
            <input
              className="tp-input tp-mono"
              value={serial}
              onChange={(e) => setSerial(e.target.value)}
              placeholder="opcional"
            />
          </label>
          <label className="tp-field">
            <span className="tp-label">Km na instalação</span>
            <input
              className="tp-input tp-input--num"
              type="number"
              min={0}
              value={km}
              onChange={(e) => setKm(e.target.value)}
              placeholder="km atual do carro"
            />
          </label>
        </div>
        <label className="tp-field">
          <span className="tp-label">Vida esperada (km)</span>
          <input
            className="tp-input tp-input--num"
            type="number"
            min={0}
            value={life}
            onChange={(e) => setLife(e.target.value)}
            placeholder={`${formatNumber(COMPONENT_KINDS[kind].lifeKm)} (padrão do tipo)`}
          />
        </label>
        <label className="tp-field">
          <span className="tp-label">Observação</span>
          <textarea
            className="tp-textarea"
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}
