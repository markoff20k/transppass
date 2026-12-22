import { brand } from '@/brand/brand';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Search } from 'lucide-react';
import {
  createVehicleSchema,
  FLEET_ROLE_LABELS,
  KM_SOURCE_LABELS,
  KmSource,
  VEHICLE_CLASS_LABELS,
  vehicleStatusHint,
  vehicleStatusLabel,
  VEHICLE_TECHNOLOGY_LABELS,
  VehicleTechnology,
  type CreateVehicleInput,
  type Paginated,
  type Vehicle,
  type ChassisModelRow,
} from '@app/shared';
import { VEHICLE_STATE_FAMILY } from '@app/design-kit';
import { ApiError, api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { BrandLoader } from '@/components/brand/brand-loader';
import { SearchSelect } from '@/components/ui/search-select';
import { OfficeStatusBadge } from '@/components/garage/office-status';
import { useVehicleOfficeStatus } from '@/components/garage/use-office-status';
import { CarCode } from '@/components/ui/car-code';
import { FleetGroupFilter } from '@/components/ui/fleet-group-filter';
import { useFleetGroupState, useFleetGroupTest } from '@/lib/fleet-group';
import { Pager } from '@/components/ui/pager';
import { ActiveFilters } from '@/components/ui/active-filters';
import { usePager } from '@/lib/pager';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { useUiState } from '@/features/auth/use-ui-pref';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';

type SortKey = 'code' | 'plate' | 'class' | 'lot' | 'model' | 'technology' | 'kmSource' | 'offset' | 'currentKm' | 'status';

type Mode = { kind: 'closed' } | { kind: 'create' } | { kind: 'edit'; vehicle: Vehicle };

/** RF-35 — cadastro da frota. Criar e editar abrem o painel lateral. */
export function VehiclesPage() {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<Mode>({ kind: 'closed' });
  const [search, setSearch] = useUiState<string>('cad-frota.search', '');
  // O recorte da frota (lote, tecnologia, classe, fabricante · modelo) no lugar dos botões e da lista de lote.
  const [group, setGroup] = useFleetGroupState('cad-frota');
  const inGroup = useFleetGroupTest(group);
  const [sort, toggleSort] = useSortState<SortKey>('cad-frota.sort', { key: 'code', dir: 'desc' }, { offset: 'desc', currentKm: 'desc' });

  usePageHeader({
    eyebrow: 'Cadastros',
    title: 'Frota',
    description: 'Prefixo, classe, lote, tecnologia e fonte de km por carro.',
    actions: (
      <button
        type="button"
        className="tp-btn tp-btn--primary tp-btn--sm"
        onClick={() => setMode({ kind: 'create' })}
      >
        <Plus size={14} /> Novo carro
      </button>
    ),
  });

  const { data, isPending } = useQuery({
    queryKey: ['vehicles', 'all'],
    queryFn: () => api.get<Paginated<Vehicle>>('/vehicles?perPage=500&onlyActive=false'),
  });

  const all = data?.data ?? [];
  // Carro na oficina: o selo da Garagem (Pendente, Serviço, Aguardando, Bacalhau) no lugar do estado do carro.
  const vehicleOffice = useVehicleOfficeStatus();
  const lots = [...new Set(all.map((v) => v.lot).filter((l): l is string => Boolean(l)))].sort();
  const q = search.trim().toLowerCase();
  const rows = all
    .filter((v) => (q ? `${v.code} ${v.ccoPrefix ?? ''} ${v.plate} ${v.model ?? ''}`.toLowerCase().includes(q) : true))
    // O recorte é o mesmo dos indicadores: só carros da frota (desativados inclusive), pelo número.
    .filter((v) => (inGroup ? inGroup(v.code) : true));
  const active = all.filter((v) => v.isActive);
  const diesel = active.filter((v) => v.technology === VehicleTechnology.DIESEL).length;
  const ebus = active.filter((v) => v.technology === VehicleTechnology.EBUS).length;
  const telemetry = active.filter((v) => v.kmSource === KmSource.TELEMETRY).length;

  const sorted = useSortedRows(rows, sort, {
    code: (v) => v.ccoPrefix ?? v.code,
    // A coluna da placa saiu da lista: ordem salva por placa passa a valer como a do prefixo.
    plate: (v) => v.ccoPrefix ?? v.code,
    class: (v) => (v.vehicleClass ? VEHICLE_CLASS_LABELS[v.vehicleClass] : null),
    lot: (v) => v.lot,
    model: (v) => v.model,
    technology: (v) => VEHICLE_TECHNOLOGY_LABELS[v.technology],
    kmSource: (v) => KM_SOURCE_LABELS[v.kmSource],
    offset: (v) => v.odometerOffset,
    currentKm: (v) => v.currentKm,
    status: (v) => vehicleOffice(v.id, v.status)?.label ?? vehicleStatusLabel(v),
  });

  const pager = usePager('veiculos', rows.length, `${search}|${JSON.stringify(group)}|${sort.key}:${sort.dir}`);
  return (
    <>
      <KpiRow label="Indicadores do cadastro da frota" loading={isPending}>
        <Kpi
          name="Carros ativos"
          value={active.length}
          reading={
            all.length - active.length > 0
              ? `${all.length - active.length} ${all.length - active.length === 1 ? 'desativado' : 'desativados'} fora do painel`
              : `${active.filter((v) => v.fleetRole === 'RESERVA').length} reservas · ${lots.length} ${lots.length === 1 ? 'lote' : 'lotes'}`
          }
        />
        <Kpi name="Diesel" value={diesel} reading="km lançado à mão" readingExtra=", todo dia" />
        <Kpi name="eBUS" value={ebus} reading="km por telemetria" />
        <Kpi
          name="Com telemetria"
          value={telemetry}
          unit={`de ${active.length.toLocaleString('pt-BR')}`}
          tone={telemetry === active.length && active.length > 0 ? 'good' : 'neutral'}
          gauge={{ value: telemetry, total: active.length }}
          reading={active.length - telemetry > 0 ? `${(active.length - telemetry).toLocaleString('pt-BR')} por lançamento manual` : 'toda a frota ativa'}
          readingExtra={active.length - telemetry > 0 ? ' diário' : undefined}
        />
      </KpiRow>

      <section className="tp-card">
        <div className="tp-card__head">
          <div>
            <h3>Frota cadastrada</h3>
            <span className="chart__hint">
              prefixo, classe, lote e a fonte de km — clique na linha para editar o cadastro
            </span>
          </div>
          <ActiveFilters
            on={Boolean(q || group)}
            shown={rows.length}
            total={all.length}
            unit={rows.length === 1 ? 'carro' : 'carros'}
            onClear={() => {
              setSearch('');
              setGroup(null);
            }}
          />
        </div>
        <div className="tp-toolbar">
          <label className="tp-search">
            <Search size={15} aria-hidden />
            <input
              type="search"
              className="tp-input"
              placeholder="Prefixo, placa ou modelo"
              aria-label="Buscar carro"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          {/* Classe, lote, tecnologia e modelo ficam só no recorte (sem lista própria repetindo o filtro). */}
          <FleetGroupFilter value={group} onChange={setGroup} />
        </div>
        {isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tbl-fleet">
              <thead>
                <tr>
                  <SortTh col="code" sort={sort} onSort={toggleSort}>Prefixo</SortTh>
                  <SortTh col="class" sort={sort} onSort={toggleSort}>Classe</SortTh>
                  <SortTh col="lot" sort={sort} onSort={toggleSort}>Lote</SortTh>
                  <SortTh col="model" sort={sort} onSort={toggleSort}>Modelo</SortTh>
                  <SortTh col="technology" sort={sort} onSort={toggleSort}>Tecnologia</SortTh>
                  <SortTh col="kmSource" sort={sort} onSort={toggleSort}>Fonte de km</SortTh>
                  <SortTh col="offset" sort={sort} onSort={toggleSort} className="is-num">Offset</SortTh>
                  <SortTh col="currentKm" sort={sort} onSort={toggleSort} className="is-num">Km atual</SortTh>
                  <SortTh col="status" sort={sort} onSort={toggleSort}>Estado</SortTh>
                  <th className="is-action" aria-label="Ações" />
                </tr>
              </thead>
              <tbody>
                {pager.slice(sorted).map((v) => {
                  const family = VEHICLE_STATE_FAMILY[v.status] ?? 'waiting';
                  const inOffice = vehicleOffice(v.id, v.status);
                  return (
                    <tr
                      key={v.id}
                      className={`is-clickable${v.isActive ? '' : ' is-inactive'}${mode.kind === 'edit' && mode.vehicle.id === v.id ? ' is-selected' : ''}`}
                      onClick={() => setMode({ kind: 'edit', vehicle: v })}
                      tabIndex={0}
                      onKeyDown={(e) => e.key === 'Enter' && setMode({ kind: 'edit', vehicle: v })}
                    >
                      <td className="is-strong"><CarCode code={v.code} prefix={v.ccoPrefix} /></td>
                      <td>
                        {v.vehicleClass ? VEHICLE_CLASS_LABELS[v.vehicleClass] : '—'}
                        {v.fleetRole === 'RESERVA' && (
                          <span className="tp-badge tp-badge--status" style={{ marginLeft: 6 }}>
                            Reserva
                          </span>
                        )}
                      </td>
                      <td className="tp-muted">{v.lot ?? '—'}</td>
                      <td className="tp-muted">
                        {v.model ?? '—'}
                        {v.modelYear ? ` · ${v.modelYear}` : ''}
                      </td>
                      <td>{VEHICLE_TECHNOLOGY_LABELS[v.technology]}</td>
                      <td>{KM_SOURCE_LABELS[v.kmSource]}</td>
                      <td className="is-num">{formatNumber(v.odometerOffset)}</td>
                      <td className="is-num">{formatNumber(v.currentKm)}</td>
                      <td>
                        {inOffice ? (
                          <OfficeStatusBadge of={inOffice} title={inOffice.workOrderCode} />
                        ) : (
                          <span className={`tp-state tp-state--${family}`} title={vehicleStatusHint(v)}>
                            {vehicleStatusLabel(v)}
                          </span>
                        )}
                      </td>
                      <td className="is-action">
                        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm">
                          <Pencil size={14} aria-hidden /> Editar
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <Pager pager={pager} label="carros" />
          </div>
        )}
      </section>

      <VehicleDrawer
        mode={mode}
        onClose={() => setMode({ kind: 'closed' })}
        onSaved={() => {
          setMode({ kind: 'closed' });
          void queryClient.invalidateQueries({ queryKey: ['vehicles'] });
          void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
          void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
        }}
      />
    </>
  );
}

function VehicleDrawer({
  mode,
  onClose,
  onSaved,
}: {
  mode: Mode;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const editing = mode.kind === 'edit' ? mode.vehicle : null;

  const {
    register,
    setValue,
    watch,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<CreateVehicleInput>({
    resolver: zodResolver(createVehicleSchema),
    defaultValues: {
      technology: VehicleTechnology.DIESEL,
      kmSource: KmSource.MANUAL,
      odometerOffset: 0,
    },
  });
  const [chassisCode, setChassisCode] = useState('');
  const chassisModels = useQuery({
    queryKey: ['vehicles', 'chassis-models'],
    queryFn: () => api.get<ChassisModelRow[]>('/vehicles/chassis-models'),
    staleTime: 300_000,
  });
  const chassisOptions = (chassisModels.data ?? []).map((c) => ({
    id: c.code,
    label: c.code,
    hint: `${c.description} · ${c.rawClass}`,
  }));
  const pickChassis = (code: string) => {
    setChassisCode(code);
    const c = chassisModels.data?.find((x) => x.code === code);
    if (!c) return;
    setValue('manufacturer', c.manufacturer, { shouldDirty: true });
    setValue('model', c.model, { shouldDirty: true });
    setValue('vehicleClass', c.vehicleClass, { shouldDirty: true });
    setValue('technology', c.isElectric ? VehicleTechnology.EBUS : VehicleTechnology.DIESEL, {
      shouldDirty: true,
    });
  };

  useEffect(() => {
    if (mode.kind === 'edit') {
      reset({
        code: mode.vehicle.code,
        plate: mode.vehicle.plate,
        technology: mode.vehicle.technology,
        kmSource: mode.vehicle.kmSource,
        odometerOffset: mode.vehicle.odometerOffset,
        manufacturer: mode.vehicle.manufacturer ?? undefined,
        model: mode.vehicle.model ?? undefined,
        modelYear: mode.vehicle.modelYear ?? undefined,
        vehicleClass: mode.vehicle.vehicleClass ?? undefined,
        lot: mode.vehicle.lot ?? undefined,
        fleetRole: mode.vehicle.fleetRole ?? undefined,
      });
    } else if (mode.kind === 'create') {
      reset({ technology: VehicleTechnology.DIESEL, kmSource: KmSource.MANUAL, odometerOffset: 0 });
    }
    setError(null);
  }, [mode, reset]);

  const save = useMutation({
    meta: { success: 'Carro salvo' },
    mutationFn: (input: CreateVehicleInput) =>
      editing
        ? api.patch<Vehicle>(`/vehicles/${editing.id}`, input)
        : api.post<Vehicle>('/vehicles', input),
    onSuccess: onSaved,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao salvar o carro'),
  });

  const deactivate = useMutation({
    meta: { success: 'Cadastro do carro atualizado' },
    mutationFn: () =>
      api.patch<Vehicle>(`/vehicles/${editing?.id}`, { isActive: !editing?.isActive }),
    onSuccess: onSaved,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao alterar o carro'),
  });

  const req = useRequired([
    { id: 'vf-code', label: 'Prefixo', ok: Boolean((watch('code') ?? '').trim()) },
    { id: 'vf-plate', label: 'Placa', ok: Boolean((watch('plate') ?? '').trim()) },
  ]);

  if (mode.kind === 'closed') return null;

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={editing ? 'Editar carro' : 'Novo carro'}
      title={editing ? `${editing.ccoPrefix ?? editing.code} · ${editing.plate}` : 'Cadastrar carro'}
      description="Classe e lote vêm da Escala de Carros; tecnologia, fonte de km e offset são definidos aqui."
      footer={
        <>
          <MissingHint req={req} />
          {editing && (
            <button
              type="button"
              className="tp-btn tp-btn--ghost"
              style={{ marginRight: 'auto' }}
              disabled={deactivate.isPending}
              onClick={() => deactivate.mutate()}
            >
              {editing.isActive ? 'Desativar' : 'Reativar'}
            </button>
          )}
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="submit"
            form="vehicle-form"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || isSubmitting || save.isPending}
          >
            {save.isPending ? 'Salvando…' : editing ? 'Salvar alterações' : 'Cadastrar'}
          </button>
        </>
      }
    >
      <form
        id="vehicle-form"
        className="tp-stack"
        onSubmit={handleSubmit((v) => save.mutate(v))}
        noValidate
      >
        <div className="tp-facts" style={{ display: 'grid' }}>
          <div className="tp-field is-full">
            <label className="tp-label" htmlFor="vf-chassis">
              Modelo do chassi <span className="tp-label__hint">{`tabela da ${brand.name}`}</span>
            </label>
            <SearchSelect
              id="vf-chassis"
              value={chassisCode}
              onChange={pickChassis}
              placeholder="Código do chassi (ex.: MBO500U-AC) — preenche fabricante, modelo, classe e tecnologia"
              options={chassisOptions}
            />
          </div>
          <div className="tp-field" {...req.mark('vf-code')}>
            <label className="tp-label" htmlFor="vf-code">
              Prefixo <span className="tp-label__required">obrigatório</span>
            </label>
            <input
              id="vf-code"
              className="tp-input"
              aria-invalid={errors.code ? 'true' : undefined}
              {...register('code')}
            />
            {errors.code && <span className="tp-error">{errors.code.message}</span>}
          </div>
          <div className="tp-field" {...req.mark('vf-plate')}>
            <label className="tp-label" htmlFor="vf-plate">
              Placa <span className="tp-label__required">obrigatório</span>
            </label>
            <input
              id="vf-plate"
              className="tp-input"
              placeholder="ABC1D23"
              aria-invalid={errors.plate ? 'true' : undefined}
              {...register('plate')}
            />
            {errors.plate && <span className="tp-error">{errors.plate.message}</span>}
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="vf-class">
              Classe
            </label>
            <select id="vf-class" className="tp-select" {...register('vehicleClass')}>
              <option value="">—</option>
              {Object.entries(VEHICLE_CLASS_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="vf-role">
              Papel na escala
            </label>
            <select id="vf-role" className="tp-select" {...register('fleetRole')}>
              <option value="">—</option>
              {Object.entries(FLEET_ROLE_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="vf-lot">
              Lote
            </label>
            <input
              id="vf-lot"
              className="tp-input"
              placeholder="E8"
              maxLength={8}
              {...register('lot')}
            />
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="vf-tech">
              Tecnologia
            </label>
            <select id="vf-tech" className="tp-select" {...register('technology')}>
              {Object.entries(VEHICLE_TECHNOLOGY_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="vf-src">
              Fonte de km
            </label>
            <select id="vf-src" className="tp-select" {...register('kmSource')}>
              {Object.entries(KM_SOURCE_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div className="tp-field is-full">
            <label className="tp-label" htmlFor="vf-offset">
              Offset de hodômetro (km)
            </label>
            <input
              id="vf-offset"
              className="tp-input tp-input--num"
              type="number"
              {...register('odometerOffset')}
            />
            <span className="tp-help">
              Diferença entre o hodômetro físico e a quilometragem real acumulada. Use ao trocar o
              hodômetro, para não quebrar a série histórica. Toda mudança fica na auditoria.
            </span>
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="vf-mfr">
              Fabricante
            </label>
            <input id="vf-mfr" className="tp-input" {...register('manufacturer')} />
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="vf-model">
              Modelo
            </label>
            <input id="vf-model" className="tp-input" {...register('model')} />
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="vf-year">
              Ano
            </label>
            <input
              id="vf-year"
              className="tp-input tp-input--num"
              type="number"
              {...register('modelYear')}
            />
            {errors.modelYear && <span className="tp-error">{errors.modelYear.message}</span>}
          </div>
        </div>
        {error && <div className="tp-alert tp-alert--danger">{error}</div>}
      </form>
    </Drawer>
  );
}
