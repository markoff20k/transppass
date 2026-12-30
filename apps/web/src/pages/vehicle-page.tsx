import { garageLabel } from '@/brand/brand';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, Droplets, Plus } from 'lucide-react';
import {
  EVENT_STATUS_LABELS,
  KM_SOURCE_LABELS,
  VEHICLE_CLASS_LABELS,
  vehicleStatusHint,
  vehicleStatusLabel,
  VEHICLE_TECHNOLOGY_LABELS,
  type EventStatus,
  type VehicleOverview,
  type MaintenanceRecordRow,
  type WidgetPeriod,
} from '@app/shared';
import { api, ApiError } from '@/lib/api-client';
import { formatDate, formatDateTime, formatNumber } from '@/lib/format';
import { OfficeStatusBadge } from '@/components/garage/office-status';
import { useOfficeStatus, useVehicleOfficeStatus } from '@/components/garage/use-office-status';
import { PageReading } from '@/features/ia/page-reading';
import { useUiPref, useUiState } from '@/features/auth/use-ui-pref';
import { WidgetPeriodPicker, resolveWidgetPeriod } from '@/components/dashboard/widgets';
import { eventStatusTone } from '@/components/events/event-status-tone';
import { useAuth } from '@/features/auth/use-auth';
import { NewWorkOrderDrawer } from '@/components/work-orders/new-work-order-drawer';
import { RequestCleaningDrawer } from '@/components/cleaning/request-cleaning-drawer';
import { CAN_REQUEST_CLEANING } from '@/components/cleaning/can-request-cleaning';
import { usePageHeader } from '@/components/shell/page-header.context';
import { BusRender } from '@/components/bus/bus-render';
import { CarCode } from '@/components/ui/car-code';
import { familyOf } from '@/components/fleet/fleet-legend.utils';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { VehicleScanTab } from '@/components/fleet/vehicle-scan';
import { preventiveGap, estimatedKmText, skippedWindowText } from '@/lib/preventive-situation';
import { availabilityHoursPerCar, availabilityTargetPct, availabilityTargetRate, formatHoursPerDay, formatTargetPct } from '@/components/dashboard/availability-goal';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { InfoTip } from '@/components/ui/info-tip';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { chipLabel } from '@/components/fleet/fleet-card.utils';

type RecordSortKey = 'openedAt' | 'externalOs' | 'kind' | 'partsCost' | 'mechanicReg';
type LineSortKey = 'line' | 'days' | 'kmInLine' | 'kmIdle' | 'trips';
type EventSortKey = 'reportedAt' | 'failureCode' | 'status';
type WoSortKey = 'code' | 'type' | 'openedAt' | 'releasedAt' | 'status';

type VehicleTab = 'geral' | 'raio-x';

const woTypeLabel = (type: string) => (type === 'PREVENTIVE' ? 'preventiva' : type === 'CORRECTIVE' ? 'corretiva' : type.toLowerCase());

/**
 * A página do carro: o veículo como produto. Render grande com a ficha ao
 * lado, o que a manutenção precisa saber hoje (próxima preventiva, vida dos
 * componentes, OS aberta), o km dos últimos 30 dias e o histórico recente. A aba Raio-x (aberta
 * também pelo cartão Carros críticos, com ?aba=raio-x&de=&ate=) compara o carro com o grupo e a
 * frota e lista os alertas para decidir a ação.
 */
export function VehiclePage() {
  const { id = '' } = useParams();
  // Estado da OS com os nomes da Garagem (Pendente, Serviço, Bacalhau, Encerrada), o mesmo de toda tela.
  const office = useOfficeStatus();
  // O carro na oficina mostra o selo da Garagem no lugar do estado do carro ("Em manutenção").
  const vehicleOffice = useVehicleOfficeStatus();
  // Aba da ficha: a da URL (o cartão Carros críticos abre direto no Raio-x) ou a salva na conta.
  const [params, setParams] = useSearchParams();
  const [savedTab, setSavedTab] = useUiState<VehicleTab>('carro.aba', 'geral');
  const urlTab = params.get('aba');
  const tab: VehicleTab = urlTab === 'raio-x' || urlTab === 'geral' ? urlTab : savedTab === 'raio-x' ? 'raio-x' : 'geral';
  const pickTab = (next: VehicleTab) => {
    setSavedTab(next);
    if (urlTab !== null) {
      const qs = new URLSearchParams(params);
      qs.set('aba', next);
      setParams(qs, { replace: true });
    }
  };
  const q = useQuery({ queryKey: ['vehicle', 'overview', id], queryFn: () => api.get<VehicleOverview>(`/vehicles/${id}/overview`), enabled: Boolean(id), refetchInterval: 30_000 });
  const o = q.data;
  const v = o?.vehicle;
  // Fichas de manutenção por período (salvo na conta): a lista inteira do intervalo, não só as mais recentes.
  const [recPeriod, setRecPeriod] = useUiPref<WidgetPeriod>('carro.fichas.period', { preset: 'last30' });
  const recRange = resolveWidgetPeriod(recPeriod);
  const recQ = useQuery({
    queryKey: ['vehicle', id, 'records', recRange.from, recRange.to],
    queryFn: () => api.get<MaintenanceRecordRow[]>(`/vehicles/${id}/records?from=${recRange.from}&to=${recRange.to}`),
    enabled: Boolean(id),
  });
  // "Carregando" nestes três cartões é a primeira busca do período (isPending). Na busca de fundo
  // (aviso ao vivo, a cada gravação de qualquer pessoa) o conteúdo fica como está: trocar o vazio pelo
  // loader e o total por "carregando" fazia a página pular 56 px e voltar.
  const periodRecords = recQ.data ?? [];
  // Km e ocorrências também por período (salvos na conta); o padrão segue os 30 dias dos cartões do topo.
  const [kmPeriod, setKmPeriod] = useUiPref<WidgetPeriod>('carro.km.period', { preset: 'last30' });
  const kmRange = resolveWidgetPeriod(kmPeriod);
  const kmQ = useQuery({
    queryKey: ['vehicle', id, 'km', kmRange.from, kmRange.to],
    queryFn: () => api.get<{ bucket: 'day' | 'month'; points: { date: string; km: number }[]; total: number }>(`/vehicles/${id}/km?from=${kmRange.from}&to=${kmRange.to}`),
    enabled: Boolean(id),
  });
  const [evPeriod, setEvPeriod] = useUiPref<WidgetPeriod>('carro.eventos.period', { preset: 'last30' });
  const evRange = resolveWidgetPeriod(evPeriod);
  const evQ = useQuery({
    queryKey: ['vehicle', id, 'events', evRange.from, evRange.to],
    queryFn: () => api.get<VehicleOverview['recentEvents']>(`/vehicles/${id}/events?from=${evRange.from}&to=${evRange.to}`),
    enabled: Boolean(id),
  });
  const periodEvents = evQ.data ?? [];
  // "Nova OS" já com este carro. Vale também com OS em aberto: a OS nova só sinaliza, o carro segue como está.
  const role = useAuth().user?.role;
  const canOpenOs = (role === 'ADMIN' || role === 'PCM' || role === 'MANUTENCAO') && Boolean(v?.isActive);
  // Página guardada em cache antes de o campo existir chega sem ele.
  const awaitingEntry = o?.awaitingEntryWorkOrders ?? [];
  const [creating, setCreating] = useState(false);
  // "Solicitar limpeza" já com este carro: CCO, PCM e Manutenção.
  const canRequestCleaning = CAN_REQUEST_CLEANING.includes(role ?? '') && Boolean(v?.isActive);
  const [requestingCleaning, setRequestingCleaning] = useState(false);
  usePageHeader({
    eyebrow: 'Frota',
    title: v ? `Carro ${v.ccoPrefix ?? v.code}` : 'Carro',
    description: v ? [[v.manufacturer, v.model].filter(Boolean).join(' '), v.plate, v.vehicleClass ? VEHICLE_CLASS_LABELS[v.vehicleClass] : null, v.lot ? `lote ${v.lot}` : null].filter(Boolean).join(' · ') : '',
    actions: (
      <>
        <Link to="/frota" className="tp-btn tp-btn--secondary tp-btn--sm"><ArrowLeft size={14} /> Painel da frota</Link>
        {canRequestCleaning && (
          <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setRequestingCleaning(true)}>
            <Droplets size={14} /> Solicitar limpeza
          </button>
        )}
        {canOpenOs && (
          <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={() => setCreating(true)}>
            <Plus size={14} /> Nova OS
          </button>
        )}
      </>
    ),
  });

  // Ordenação pelo cabeçalho, salva na conta; ordena a lista inteira antes de paginar.
  const [recordSort, toggleRecordSort] = useSortState<RecordSortKey>('carro.fichas.sort', { key: 'openedAt', dir: 'desc' }, { openedAt: 'desc', partsCost: 'desc' });
  const [lineSort, toggleLineSort] = useSortState<LineSortKey>('carro.linhas.sort', { key: 'line', dir: 'desc' }, { days: 'desc', kmInLine: 'desc', kmIdle: 'desc', trips: 'desc' });
  const [eventSort, toggleEventSort] = useSortState<EventSortKey>('carro.eventos.sort', { key: 'reportedAt', dir: 'desc' }, { reportedAt: 'desc' });
  const [woSort, toggleWoSort] = useSortState<WoSortKey>('carro.os.sort', { key: 'openedAt', dir: 'desc' }, { openedAt: 'desc', releasedAt: 'desc' });
  // Filtros por coluna, salvos na conta: filtra a lista inteira antes de ordenar e paginar.
  const recordFilters = useTableFilters('carro-fichas', periodRecords, [
    { key: 'openedAt', kind: 'text', label: 'data', get: (r) => formatDateTime(r.openedAt), placeholder: 'dd/mm' },
    { key: 'externalOs', kind: 'text', label: 'ordem de serviço', get: (r) => r.externalOs, placeholder: 'Nº' },
    { key: 'kind', kind: 'select', label: 'tipo', get: (r) => r.kindLabel ?? r.kind },
    { key: 'alleged', kind: 'text', label: 'alegado', get: (r) => `${r.allegedText ?? ''} ${r.allegedDetail ?? ''}` },
    { key: 'found', kind: 'text', label: 'constatado', get: (r) => `${r.foundText ?? ''} ${r.foundCode ?? ''}` },
    { key: 'actions', kind: 'text', label: 'providência', get: (r) => `${r.actions ?? r.fieldActions ?? ''} ${r.items.map((i) => i.componentLabel).join(' · ')}` },
    { key: 'partsCost', kind: 'number', label: 'custo de peças', get: (r) => (r.materials.length ? Math.round(r.partsCost) : null) },
    { key: 'mechanicReg', kind: 'text', label: 'mecânico', get: (r) => r.mechanicReg, placeholder: 'Matrícula' },
  ]);
  const lineFilters = useTableFilters('carro-linhas', o?.lines30 ?? [], [
    { key: 'line', kind: 'text', label: 'linha', get: (l) => l.line, placeholder: 'Linha' },
    { key: 'days', kind: 'number', label: 'dias', get: (l) => l.days },
    { key: 'kmInLine', kind: 'number', label: 'km em linha', get: (l) => l.kmInLine },
    { key: 'kmIdle', kind: 'number', label: 'km ocioso', get: (l) => l.kmIdle },
    { key: 'trips', kind: 'number', label: 'viagens', get: (l) => l.trips },
  ]);
  /** A ocorrência em manutenção do carro que está na oficina diz o status da Garagem. */
  const eventOffice = (e: { status: string }) => (e.status === 'IN_MAINTENANCE' ? vehicleOffice(id, q.data?.vehicle.status) : null);
  const eventLabel = (e: { status: string }) => eventOffice(e)?.label ?? EVENT_STATUS_LABELS[e.status as EventStatus] ?? e.status;
  const eventFilters = useTableFilters('carro-eventos', periodEvents, [
    { key: 'reportedAt', kind: 'text', label: 'data', get: (e) => formatDateTime(e.reportedAt), placeholder: 'dd/mm' },
    // O código da falha fica embaixo da ocorrência (sem coluna própria): a busca acha pelos dois.
    { key: 'description', kind: 'text', label: 'ocorrência', get: (e) => `${e.description}${e.isUnscheduledReturn ? ' quebra' : ''} ${e.failureCode ?? ''}`, placeholder: 'Ocorrência ou código' },
    { key: 'status', kind: 'select', label: 'situação', get: eventLabel, all: 'Todas' },
  ]);
  const woFilters = useTableFilters('carro-os', o?.recentWorkOrders ?? [], [
    { key: 'code', kind: 'text', label: 'ordem de serviço', get: (w) => w.code, placeholder: 'Código' },
    { key: 'type', kind: 'select', label: 'tipo', get: (w) => woTypeLabel(w.type) },
    { key: 'openedAt', kind: 'text', label: 'abertura', get: (w) => formatDateTime(w.openedAt), placeholder: 'dd/mm' },
    { key: 'releasedAt', kind: 'text', label: 'liberação', get: (w) => (w.releasedAt ? formatDateTime(w.releasedAt) : ''), placeholder: 'dd/mm' },
    { key: 'status', kind: 'select', label: 'situação', get: (w) => office(w.id, w.status).label, all: 'Todas' },
  ]);
  const records = useSortedRows(recordFilters.rows, recordSort, {
    openedAt: (r) => r.openedAt,
    externalOs: (r) => r.externalOs,
    kind: (r) => r.kindLabel ?? r.kind,
    partsCost: (r) => (r.materials.length ? r.partsCost : null),
    mechanicReg: (r) => r.mechanicReg,
  });
  const lines = useSortedRows(lineFilters.rows, lineSort, {
    line: (l) => l.line,
    days: (l) => l.days,
    kmInLine: (l) => l.kmInLine,
    kmIdle: (l) => l.kmIdle,
    trips: (l) => l.trips,
  });
  const events = useSortedRows(eventFilters.rows, eventSort, {
    reportedAt: (e) => e.reportedAt,
    failureCode: (e) => e.failureCode,
    status: eventLabel,
  });
  const workOrders = useSortedRows(woFilters.rows, woSort, {
    code: (w) => w.code,
    type: (w) => woTypeLabel(w.type),
    openedAt: (w) => w.openedAt,
    releasedAt: (w) => w.releasedAt,
    status: (w) => office(w.id, w.status).label,
  });
  const recordsPager = usePager('carro-fichas', recordFilters.rows.length, `${recordFilters.resetKey}|${recordSort.key}:${recordSort.dir}`);
  const linesPager = usePager('carro-linhas', lineFilters.rows.length, `${lineFilters.resetKey}|${lineSort.key}:${lineSort.dir}`);
  const eventsPager = usePager('carro-eventos', eventFilters.rows.length, `${eventFilters.resetKey}|${eventSort.key}:${eventSort.dir}`);
  const woPager = usePager('carro-os', woFilters.rows.length, `${woFilters.resetKey}|${woSort.key}:${woSort.dir}`);
  if (q.isPending) return <BrandLoader size={48} label="Carregando ficha do carro" />;
  if (!o || !v) {
    const notFound = !q.isError || (q.error instanceof ApiError && q.error.body.statusCode === 404);
    return (
      <section className="tp-card">
        {notFound ? (
          <EmptyState title="Carro não encontrado" hint="O endereço não corresponde a um carro do cadastro. Volte ao Painel da frota para escolher o carro." />
        ) : (
          <QueryError message="Não foi possível carregar a ficha do carro." onRetry={() => void q.refetch()} busy={q.isFetching} />
        )}
      </section>
    );
  }
  const fam = familyOf(v.status);
  const inOffice = vehicleOffice(v.id, v.status);
  const s = o.last30;
  // O mesmo número do indicador e do medidor: uma casa, arredondado uma vez só.
  const availPct = s.availability === null ? null : Math.round(s.availability * 1000) / 10;
  const pkg = o.nextPackage;
  // A situação vem da conta do cartão das preventivas: vencida só depois do limite da tolerância, sem serviço.
  const pkgGap = pkg ? preventiveGap(pkg.situation, pkg.kmToWindow) : null;
  const pkgSkipped = skippedWindowText(pkg?.situation);
  const pkgKmNote = estimatedKmText(pkg?.situation);

  return (
    <div className="vpage">
      <section className={`tp-card wo-band vpage__band vpage__band--${fam}`}>
        <div className="wo-band__car">
          <BusRender vehicleClass={v.vehicleClass} technology={v.technology} status={v.status} code={v.code} prefix={v.ccoPrefix} width={150} title={`Carro ${v.ccoPrefix ?? v.code}`} />
          <span className="wo-band__id"><b><CarCode code={v.code} prefix={v.ccoPrefix} /></b><span className="tp-mono">{v.plate}</span></span>
        </div>
        <dl className="wo-band__facts">
          <div className="wo-band__due"><dt>Km atual</dt><dd>{formatNumber(v.currentKm)} km</dd></div>
          <div><dt>Odômetro</dt><dd className={o.isKmDegraded ? 'tp-pending-text' : undefined}>{o.daysSinceLastReading === null ? 'sem leitura' : o.daysSinceLastReading === 0 ? 'lido hoje' : `lido há ${o.daysSinceLastReading} ${o.daysSinceLastReading === 1 ? 'dia' : 'dias'}`}</dd></div>
          <div><dt>Motorista de hoje</dt><dd>{o.driverToday ? `${o.driverToday.name} · ${o.driverToday.registration}` : '—'}</dd></div>
          <div><dt>Checklist diário</dt><dd>{o.lastDailyCheck ? <>{formatDate(o.lastDailyCheck.at)} · <span className={o.lastDailyCheck.result === 'NOK' ? 'tp-error' : undefined}>{o.lastDailyCheck.result === 'OK' ? 'aprovado' : 'reprovado'}</span></> : 'não registrado'}</dd></div>
          <div><dt>Garagem</dt><dd>{o.garageName ? garageLabel(o.garageName) : '—'}{v.lot ? ` · lote ${v.lot}` : ''}{v.fleetRole === 'RESERVA' ? ' · reserva' : ''}{v.application === 'GUINCHO' ? ' · guincho (apoio)' : v.application === 'TREINAMENTO' ? ' · treinamento (apoio)' : ''}</dd></div>
        </dl>
        <div className="wo-band__foot">
          {inOffice ? <OfficeStatusBadge of={inOffice} title={inOffice.workOrderCode} /> : <span className={`fleet-chip fleet-chip--${fam}`} title={`${vehicleStatusLabel(v)}: ${vehicleStatusHint(v)}`}>{chipLabel(v)}</span>}
          <p className="wo-band__reason">
            <span>OS aberta</span>
            {o.openWorkOrder ? (
              <><Link to={`/os/${o.openWorkOrder.id}`} className="tp-ref">{o.openWorkOrder.code}</Link> · {office(o.openWorkOrder.id, o.openWorkOrder.status).label} · desde {formatDate(o.openWorkOrder.openedAt)}</>
            ) : <span className="tp-muted">nenhuma</span>}
          </p>
          {awaitingEntry.length > 0 && (
            <p className="wo-band__reason">
              <span>Aguarda atuação</span>
              {awaitingEntry.map((a, i) => (
                <span key={a.id}>{i > 0 ? ' · ' : ''}<Link to={`/os/${a.id}`} className="tp-ref" title={a.reason ?? undefined}>{a.code}</Link> sinalizada {formatDateTime(a.openedAt)}</span>
              ))}
            </p>
          )}
        </div>
      </section>

      <span className="tp-segmented vpage__tabs" role="tablist" aria-label="Visão da ficha do carro">
        {([['geral', 'Visão geral'], ['raio-x', 'Raio-x']] as const).map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={`tp-segmented__item${tab === k ? ' is-active' : ''}`} onClick={() => pickTab(k)}>
            {label}
          </button>
        ))}
      </span>

      {tab === 'raio-x' ? (
        <VehicleScanTab vehicleId={v.id} />
      ) : (
      <>
      <KpiRow label="Indicadores do carro nos últimos 30 dias">
        <Kpi
          name="Disponibilidade"
          tip={
            <InfoTip label="Como a disponibilidade é contada" align="start" className="fleet-tip">
              <b>Horas exigidas</b>
              <span>24 h por dia menos os descontos (abastecimento e manobra, limpeza e serviços programados). A meta vale sobre essas horas.</span>
            </InfoTip>
          }
          value={availPct === null ? null : availPct.toLocaleString('pt-BR')}
          unit="%"
          tone={availPct === null ? 'neutral' : s.availability! >= availabilityTargetRate(s) ? 'good' : 'warn'}
          gauge={availPct === null ? undefined : { value: availPct, goal: availabilityTargetPct(s) }}
          // O período saiu do nome (não cabia ao lado do anel) e abre a leitura, que nunca some.
          reading={`em 30 dias · meta ${formatTargetPct(availabilityTargetPct(s))}`}
          readingExtra={`${availabilityHoursPerCar(s) !== null ? ` · ≈ ${formatHoursPerDay(availabilityHoursPerCar(s)!)}` : ''}${s.downtimeHours ? ` · ${formatNumber(Math.round(s.downtimeHours))} h indisponível` : ' · nenhuma hora indisponível'}`}
        />
        <Kpi
          name="Km rodados · 30 dias"
          value={formatNumber(s.kmTraveled)}
          unit="km"
          reading={o.avgDailyKm === null ? 'sem média diária' : `${formatNumber(Math.round(o.avgDailyKm))} km por dia`}
          readingExtra={o.avgDailyKm === null ? undefined : ', em média'}
        />
        <Kpi
          name="Quebras"
          value={s.returns}
          tone={s.returns === 0 ? 'good' : s.returns >= 3 ? 'danger' : 'warn'}
          // O dado (fichas e custo de peças) fica na leitura, que nunca some; o período é o complemento.
          reading={
            o.recordsLast30 > 0
              ? `${o.recordsLast30} ${o.recordsLast30 === 1 ? 'ficha' : 'fichas'} · peças R$ ${formatNumber(Math.round(o.partsCostLast30))}`
              : `${s.workOrders} ${s.workOrders === 1 ? 'ordem' : 'ordens'} de serviço`
          }
          readingExtra=" · em 30 dias"
        />
        <Kpi
          name="MKBF · 30 dias"
          value={s.mkbf === null ? null : formatNumber(s.mkbf)}
          unit="km"
          reading={s.mkbf === null ? 'sem quebra' : 'km rodados ÷ quebras'}
        />
      </KpiRow>

      {v && <PageReading page="vehicle" vehicleId={v.id} subject={`o carro ${v.ccoPrefix ?? v.code}`} />}

      <div className="vpage__main">
        <CollapsibleCard
          id="carro.km"
          className="tp-card vpage__kmcard"
          label={kmQ.data?.bucket === 'month' ? 'Km por mês' : 'Km por dia'}
          head={
            <>
              <div><h3>{kmQ.data?.bucket === 'month' ? 'Km por mês' : 'Km por dia'}</h3><span className="chart__hint">odômetro ou telemetria; {kmQ.data?.bucket === 'month' ? 'períodos longos somam por mês' : 'dias sem leitura ficam vazios'}</span></div>
              {/* Período e total juntos no canto direito, como nas Fichas e nas Ocorrências. */}
              <div className="tp-filter-tools">
                <WidgetPeriodPicker value={kmPeriod} onChange={setKmPeriod} />
                <span className="tp-muted">{kmQ.isPending ? 'carregando' : `${formatNumber(kmQ.data?.total ?? 0)} km`}</span>
              </div>
            </>
          }
        >
          {kmQ.data && kmQ.data.total > 0 ? <KmBars data={kmQ.data.points} bucket={kmQ.data.bucket} /> : !kmQ.isPending && <EmptyState title="Sem dados para este período" hint="Escolha outro período para ver o km rodado." />}
        </CollapsibleCard>

        <CollapsibleCard id="carro.manutencao" className="tp-card vpage__maint" label="Manutenção" head={<div><h3>Manutenção</h3><span className="chart__hint">o que vence primeiro neste carro</span></div>}>
          <div className="vpage__gauge">
            <div className="vpage__gauge-head">
              <span title={pkg ? `Preventiva ${pkg.name}` : undefined}>Preventiva {pkg ? pkg.name : ''}</span>
              {pkg && pkgGap ? <b className={pkgGap.over ? 'tp-pending-text' : undefined}>{pkg.kmToWindow >= 0 ? `vence ${pkgGap.short}` : pkgGap.short}</b> : <b className="tp-muted">sem plano</b>}
            </div>
            <span className={`vpage__bar${pkgGap?.over ? ' is-over' : pkg && pkg.progress >= 0.85 ? ' is-near' : ''}`}><i style={{ width: `${Math.round(Math.min(1, pkg?.progress ?? 0) * 100)}%` }} /></span>
            {pkg && (
              <span className="vpage__gauge-note">
                {pkgGap?.over && <><span className="tp-pending-text">Vencida</span> · </>}
                janela em {formatNumber(pkg.windowKm)} km
                {pkg.situation?.limitKm != null && pkg.kmToWindow < 0 ? ` · limite em ${formatNumber(pkg.situation.limitKm)} km` : ''}
                {pkg.daysToWindow !== null && pkg.kmToWindow >= 0 ? ` · ~${pkg.daysToWindow} ${pkg.daysToWindow === 1 ? 'dia' : 'dias'}` : ''} · <Link to="/preventiva">programar</Link>
              </span>
            )}
            {/* O km ao lado é o do cadastro: a situação diz com que km foi calculada. */}
            {pkgKmNote && <span className="vpage__gauge-note">{pkgKmNote}</span>}
            {pkgSkipped && <span className="vpage__gauge-note tp-pending-text">{pkgSkipped}</span>}
          </div>
          {o.components.map((c) => (
            <div key={c.id} className="vpage__gauge">
              <div className="vpage__gauge-head">
                <span>{c.label}</span>
                <b className={c.status === 'OVER' ? 'tp-pending-text' : undefined}>{c.remainingKm < 0 ? `passou ${formatNumber(-c.remainingKm)} km` : `vence em ${formatNumber(c.remainingKm)} km`}</b>
              </div>
              <span className={`vpage__bar${c.status === 'OVER' ? ' is-over' : c.status === 'NEAR' ? ' is-near' : ''}`}><i style={{ width: `${Math.min(100, c.lifePct)}%` }} /></span>
            </div>
          ))}
          {o.components.length === 0 && <p className="tp-muted">Nenhum componente rastreado neste carro.</p>}
        </CollapsibleCard>
      </div>

      <CollapsibleCard id="carro.ficha" className="tp-card vpage__specs" label="Ficha" head={<div><h3>Ficha</h3></div>}>
          <dl className="vpage__specs-list">
            <div><dt>Fabricante e modelo</dt><dd>{[v.manufacturer, v.model].filter(Boolean).join(' ') || '—'}</dd></div>
            <div><dt>Ano</dt><dd>{v.modelYear ?? '—'}</dd></div>
            <div><dt>Classe</dt><dd>{v.vehicleClass ? VEHICLE_CLASS_LABELS[v.vehicleClass] : '—'}</dd></div>
            <div><dt>Tecnologia</dt><dd>{VEHICLE_TECHNOLOGY_LABELS[v.technology]}</dd></div>
            <div><dt>Placa</dt><dd className="tp-mono">{v.plate}{v.ccoPrefix ? <span className="mat-sub">prefixo no CCO {v.ccoPrefix}</span> : null}</dd></div>
            {v.chassisCode && <div><dt>Chassi</dt><dd>{v.chassisCode}{v.vin ? <span className="mat-sub tp-mono">{v.vin}</span> : null}</dd></div>}
            {v.bodyMaker && <div><dt>Carroceria</dt><dd>{v.bodyMaker}{v.bodyYear ? ` · ${v.bodyYear}` : ''}</dd></div>}
            {(v.seats || v.hasAc) && <div><dt>Lotação</dt><dd>{v.seats ? `${v.seats} passageiros` : '—'}{v.hasAc ? <> · <span className="vpage__nobr">ar-condicionado</span></> : ''}</dd></div>}
            {v.acquiredAt && <div><dt>Aquisição</dt><dd>{formatDate(v.acquiredAt)}</dd></div>}
            <div><dt>Fonte de km</dt><dd>{KM_SOURCE_LABELS[v.kmSource]}{v.odometerOffset ? ` · ajuste do odômetro ${formatNumber(v.odometerOffset)} km` : ''}</dd></div>
            <div><dt>Km projetado hoje</dt><dd>{o.projectedKm === null ? '—' : `${formatNumber(o.projectedKm)} km`}</dd></div>
          </dl>
          <div className="vpage__links">
            <Link to={`/consumo/carro/${v.id}`} className="vpage__more">{v.technology === 'EBUS' ? 'Consumo de energia' : 'Consumo de diesel'}</Link>
            <Link to={`/cadastros/frota?search=${v.code}`} className="vpage__more">Editar cadastro</Link>
          </div>
        </CollapsibleCard>

      {o.records.length > 0 && (
        <CollapsibleCard
          id="carro.fichas"
          className="tp-card"
          label="Fichas de manutenção"
          head={
            <>
              <div>
                <h3 className="vpage__h3tip">
                  Fichas de manutenção
                  <InfoTip label="Quais fichas contam no MKBF" align="start" className="fleet-tip">
                    <b>Quebras que contam no MKBF</b>
                    <span>As fichas dos tipos A, S e T são as quebras que entram na conta do MKBF.</span>
                  </InfoTip>
                </h3>
                <span className="chart__hint">as OS do sistema anterior: o alegado, o constatado e a providência</span>
              </div>
              <FilterTools filters={recordFilters}><WidgetPeriodPicker value={recPeriod} onChange={setRecPeriod} /><span className="tp-muted">{recQ.isPending ? 'carregando' : `${periodRecords.length} no período`}</span></FilterTools>
            </>
          }
        >
          {/* Período sem ficha: o mesmo vazio do Km por dia e das Ocorrências, sem a tabela vazia. */}
          {periodRecords.length === 0 ? (recQ.isPending ? <BrandLoader size={32} label="Carregando as fichas" /> : <EmptyState title="Sem dados para este período" hint="Nenhuma ficha de manutenção do carro no período escolhido." />) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--compact tp-table--filters">
              <thead><tr><SortTh col="openedAt" sort={recordSort} onSort={toggleRecordSort}>Quando</SortTh><SortTh col="externalOs" sort={recordSort} onSort={toggleRecordSort}>OS</SortTh><SortTh col="kind" sort={recordSort} onSort={toggleRecordSort}>Tipo</SortTh><th>Alegado</th><th>Constatado</th><th>Providência</th><SortTh col="partsCost" sort={recordSort} onSort={toggleRecordSort}>Peças</SortTh><SortTh col="mechanicReg" sort={recordSort} onSort={toggleRecordSort}>Mecânico</SortTh></tr><FilterRow filters={recordFilters} /></thead>
              <tbody>
                <FilterEmpty filters={recordFilters} colSpan={8}>Nenhuma ficha com esses filtros.</FilterEmpty>
                {recordsPager.slice(records).map((r) => (
                  <tr key={r.id}>
                    <td className="tp-muted is-nowrap">{formatDateTime(r.openedAt)}</td>
                    <td><span className="tp-ref">{r.externalOs}</span></td>
                    <td><span className={`tp-badge tp-badge--status${r.isPreventive ? ' tp-badge--success' : ['A', 'S', 'T'].includes(r.kind) ? ' tp-badge--warning' : ''}`}>{r.kindLabel ?? r.kind}</span>{r.isPreventive && r.kind !== 'PV' && <span className="mat-sub">com item preventivo</span>}</td>
                    <td className="is-wrap"><span className="mat-desc">{r.allegedText ?? '—'}</span>{r.allegedDetail && <span className="mat-sub">{r.allegedDetail}</span>}</td>
                    <td className="is-wrap"><span className="mat-desc">{r.foundText ?? '—'}</span>{r.foundCode && <span className="mat-sub tp-mono">{r.foundCode}</span>}</td>
                    <td className="is-wrap tp-muted">{r.actions ?? r.fieldActions ?? '—'}{r.items.length > 0 && <span className="mat-sub">{r.items.map((i) => i.componentLabel).join(' · ')}</span>}</td>
                    <td className="is-num">{r.materials.length ? <>{formatNumber(Math.round(r.partsCost))} <small className="tp-muted">R$</small><span className="mat-sub">{r.materials.length} {r.materials.length === 1 ? 'item' : 'itens'}</span></> : '—'}</td>
                    <td className="tp-muted tp-mono">{r.mechanicReg ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={recordsPager} label="fichas" />
          </div>
          )}
        </CollapsibleCard>
      )}

      {o.lines30.length > 0 && (
        <CollapsibleCard
          id="carro.linhas"
          className="tp-card"
          label="Linhas em que rodou"
          head={<><div><h3>Linhas em que rodou · 30 dias</h3><span className="chart__hint">km em linha, km ocioso e viagens por linha (dado da Operação)</span></div><FilterTools filters={lineFilters} /></>}
        >
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--compact tp-table--filters">
              <thead><tr><SortTh col="line" sort={lineSort} onSort={toggleLineSort}>Linha</SortTh><SortTh col="days" sort={lineSort} onSort={toggleLineSort} className="is-num">Dias</SortTh><SortTh col="kmInLine" sort={lineSort} onSort={toggleLineSort} className="is-num">Km em linha</SortTh><SortTh col="kmIdle" sort={lineSort} onSort={toggleLineSort} className="is-num">Km ocioso</SortTh><SortTh col="trips" sort={lineSort} onSort={toggleLineSort} className="is-num">Viagens</SortTh></tr><FilterRow filters={lineFilters} /></thead>
              <tbody>
                <FilterEmpty filters={lineFilters} colSpan={5}>Nenhuma linha com esses filtros.</FilterEmpty>
                {linesPager.slice(lines).map((l) => (
                  <tr key={l.line}><td className="is-strong">{l.line}</td><td className="is-num">{l.days}</td><td className="is-num">{formatNumber(l.kmInLine)}</td><td className="is-num tp-muted">{formatNumber(l.kmIdle)}</td><td className="is-num">{formatNumber(l.trips)}</td></tr>
                ))}
              </tbody>
            </table>
            <Pager pager={linesPager} label="linhas" />
          </div>
        </CollapsibleCard>
      )}

      <div className="vpage__row vpage__row--even">
        <CollapsibleCard
          id="carro.ocorrencias"
          className="tp-card"
          label="Ocorrências"
          head={<><div><h3>Ocorrências</h3><span className="chart__hint">o que tirou o carro de linha ou foi reportado</span></div><FilterTools filters={eventFilters}><WidgetPeriodPicker value={evPeriod} onChange={setEvPeriod} /><span className="tp-muted">{evQ.isPending ? 'carregando' : `${periodEvents.length} no período`}</span></FilterTools></>}
        >
          {periodEvents.length === 0 ? (evQ.isPending ? <BrandLoader size={32} label="Carregando as ocorrências" /> : <EmptyState title="Sem dados para este período" hint="Nenhuma ocorrência do carro no período escolhido." />) : (
            <div className="tp-table-wrap">
              <table className="tp-table tp-table--compact tp-table--filters">
                <thead><tr><SortTh col="reportedAt" sort={eventSort} onSort={toggleEventSort}>Quando</SortTh><th>Ocorrência</th><SortTh col="status" sort={eventSort} onSort={toggleEventSort}>Situação</SortTh></tr><FilterRow filters={eventFilters} /></thead>
                <tbody>
                  <FilterEmpty filters={eventFilters} colSpan={3}>Nenhuma ocorrência com esses filtros.</FilterEmpty>
                  {eventsPager.slice(events).map((e) => (
                    <tr key={e.id}>
                      <td className="tp-muted">{formatDateTime(e.reportedAt)}</td>
                      <td className="is-wrap"><span className="mat-desc">{e.description}</span>{(e.failureCode || e.isUnscheduledReturn) && <span className="mat-sub">{[e.failureCode, e.isUnscheduledReturn ? 'quebra' : null].filter(Boolean).join(' · ')}</span>}</td>
                      <td>{eventOffice(e) ? <OfficeStatusBadge of={eventOffice(e)!} /> : <span className={`tp-badge tp-badge--status ${eventStatusTone(e.status as EventStatus)}`}>{EVENT_STATUS_LABELS[e.status as EventStatus] ?? e.status}</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Pager pager={eventsPager} label="ocorrências" />
            </div>
          )}
        </CollapsibleCard>
        <CollapsibleCard
          id="carro.os"
          className="tp-card"
          label="Ordens de serviço"
          head={<><div><h3>Ordens de serviço</h3><span className="chart__hint">as mais recentes deste carro</span></div><FilterTools filters={woFilters} /><Link to="/os" className="vpage__more vpage__more--head">Ver todas as OS <ArrowRight size={14} aria-hidden /></Link></>}
        >
          {o.recentWorkOrders.length === 0 ? <EmptyState title="Nenhuma OS registrada" hint="As OS deste carro aparecem aqui assim que forem abertas." /> : (
            <div className="tp-table-wrap">
              <table className="tp-table tp-table--compact tp-table--filters">
                <thead><tr><SortTh col="code" sort={woSort} onSort={toggleWoSort}>OS</SortTh><SortTh col="type" sort={woSort} onSort={toggleWoSort}>Tipo</SortTh><SortTh col="openedAt" sort={woSort} onSort={toggleWoSort}>Abertura</SortTh><SortTh col="releasedAt" sort={woSort} onSort={toggleWoSort}>Liberação</SortTh><SortTh col="status" sort={woSort} onSort={toggleWoSort}>Situação</SortTh></tr><FilterRow filters={woFilters} /></thead>
                <tbody>
                  <FilterEmpty filters={woFilters} colSpan={5}>Nenhuma OS com esses filtros.</FilterEmpty>
                  {woPager.slice(workOrders).map((w) => (
                    <tr key={w.id}>
                      <td><Link to={`/os/${w.id}`} className="tp-ref">{w.code}</Link></td>
                      <td className="tp-muted">{woTypeLabel(w.type)}</td>
                      <td className="tp-muted">{formatDateTime(w.openedAt)}</td>
                      <td className="tp-muted">{w.releasedAt ? formatDateTime(w.releasedAt) : '—'}</td>
                      <td><OfficeStatusBadge of={office(w.id, w.status)} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Pager pager={woPager} label="OS" />
            </div>
          )}
        </CollapsibleCard>
      </div>
      </>
      )}
      <NewWorkOrderDrawer
        open={creating}
        vehicle={{ id: v.id, code: v.code, plate: v.plate, model: v.model }}
        onClose={() => setCreating(false)}
      />
      <RequestCleaningDrawer
        open={requestingCleaning}
        vehicle={{ id: v.id, code: v.code, plate: v.plate, model: v.model }}
        onClose={() => setRequestingCleaning(false)}
      />
    </div>
  );
}

/** Barras de km por dia, com os dias sem leitura em vazio. */
const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

function KmBars({ data, bucket = 'day' }: { data: { date: string; km: number }[]; bucket?: 'day' | 'month' }) {
  const max = Math.max(1, ...data.map((d) => d.km));
  return (
    <div className="vpage__kmbars" role="img" aria-label={bucket === 'month' ? 'Km por mês no período' : 'Km por dia no período'}>
      {data.map((d) => {
        const day = new Date(`${d.date}T12:00:00`);
        const label = bucket === 'month' ? `${MONTHS[day.getMonth()]}/${String(day.getFullYear()).slice(2)}` : day.toLocaleDateString('pt-BR');
        return (
          <div key={d.date} className={`vpage__kmbar${d.km === 0 ? ' is-empty' : ''}`} title={`${label}: ${formatNumber(d.km)} km`}>
            <i style={{ height: `${Math.max(d.km > 0 ? 4 : 0, Math.round((d.km / max) * 100))}%` }} />
            <span>{bucket === 'month' ? MONTHS[day.getMonth()] : day.getDate()}</span>
          </div>
        );
      })}
    </div>
  );
}
