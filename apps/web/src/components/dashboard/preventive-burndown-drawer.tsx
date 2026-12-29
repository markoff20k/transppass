import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ChevronRight } from 'lucide-react';
import {
  PREVENTIVE_BURNDOWN_STATUSES,
  PREVENTIVE_UPCOMING_DAYS,
  SCHEDULE_STATUS_LABELS,
  UserRole,
  VEHICLE_STATUS_HINTS,
  VEHICLE_STATUS_LABELS,
  type PreventiveBurndown,
  type PreventiveBurndownItem,
  type PreventiveBurndownStatus,
  SCHEDULE_TZ,
} from '@app/shared';
import { formatNumber } from '@/lib/format';
import { preventiveBurndownTone } from '@/lib/tones';
import { useTableFilters } from '@/lib/table-filters';
import { usePager } from '@/lib/pager';
import { describeFilters, type ReportSpec, type ReportTone } from '@/lib/report/report';
import { useI18n } from '@/i18n/i18n.context';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { navItemsFor } from '@/components/shell/nav';
import { familyOf } from '@/components/fleet/fleet-legend.utils';
import { OfficeStatusBadge } from '@/components/garage/office-status';
import { useVehicleOfficeStatus } from '@/components/garage/use-office-status';
import { CreateScheduleDrawer } from '@/components/scheduling/create-schedule-drawer';
import { Drawer } from '@/components/ui/drawer';
import { ExportButtons } from '@/components/ui/export-buttons';
import { Pager } from '@/components/ui/pager';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { CarCode, lotName, useCarLabel } from '@/components/ui/car-code';
import { groupLabel } from '@/lib/fleet-group';
import { fmtDay, formatValue } from './widgets';

/** Em que lista o painel de carros abre: todas as do mês, as dos próximos dias ou as herdadas. */
export type PreventiveBurndownDrawerView = 'all' | 'upcoming' | 'carried';

/** As três listas do painel: as janelas do próprio mês (com os chips de status), as dos próximos dias e as herdadas. */
type ListView = 'month' | 'upcoming' | 'carried';
type StatusChip = PreventiveBurndownStatus | 'ALL';

/** Ordens da lista; a salva antes desta versão ('due', 'car', 'trigger', 'status') continua valendo. */
const SORTS = ['priority', 'due', 'car', 'trigger', 'past', 'status'] as const;
type SortKey = (typeof SORTS)[number];

/** Ordem da coluna de status: o que pede ação primeiro. */
const STATUS_ORDER: Record<PreventiveBurndownStatus, number> = { overdue: 0, late: 1, pending: 2, done: 3 };
const REPORT_TONE: Record<PreventiveBurndownStatus, ReportTone> = { done: 'success', late: 'warning', overdue: 'pending', pending: 'neutral' };

/** Colunas da tabela: o colSpan das linhas vazias sai daqui. */
const COLUMNS = 8;

const fullDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** A janela já tem serviço (mesmo o que veio depois do mês fechado): nada a programar. */
const served = (r: PreventiveBurndownItem) => r.executedAt !== null;

/**
 * Prioridade: (0) atrasada que ainda dá para executar, (1) a vencer,
 * (2) atrasada com a janela perdida, (3) já feita, mesmo a que só teve
 * serviço depois do mês fechado (segue atrasada no mês, mas não pede ação).
 */
function priorityGroup(r: PreventiveBurndownItem): number {
  if (served(r)) return 3;
  if (r.status === 'overdue') return r.superseded ? 2 : 0;
  return r.status === 'pending' ? 1 : 3;
}

/** Quem mais passou do limite primeiro; sem km conhecido (ou já com serviço) fica no fim. */
function byPastLimit(a: PreventiveBurndownItem, z: PreventiveBurndownItem): number {
  if (a.kmPastLimit === null || z.kmPastLimit === null) return a.kmPastLimit === z.kmPastLimit ? 0 : a.kmPastLimit === null ? 1 : -1;
  return z.kmPastLimit - a.kmPastLimit;
}

const rowKey = (r: PreventiveBurndownItem) => `${r.vehicleId}-${r.packageId}-${r.triggerKm}`;

/** Quem rola a lista é o corpo do Drawer, não a tabela. */
const scrollerOf = (el: HTMLElement | null) => el?.closest<HTMLElement>('.tp-drawer__body') ?? null;

/**
 * As preventivas por trás do cartão, em três listas: as janelas de km que
 * vencem no mês (com os chips de status), as que vencem nos próximos dias e
 * as herdadas de meses anteriores. Cada linha diz quanto o carro passou do
 * limite, como ele está agora e se já tem parada; quem programa (admin e PCM)
 * abre daqui o painel de Programar parada já preenchido. Filtros, ordem e
 * página ficam salvos na conta; PDF e Excel levam a lista inteira da visão.
 */
export function PreventiveBurndownDrawer({
  data,
  stale,
  monthLabel,
  initialView = 'all',
  initialStatus,
  onClose,
}: {
  data: PreventiveBurndown;
  stale: boolean;
  monthLabel: string;
  /** Lista em que o painel abre (todas, próximos dias ou herdadas). */
  initialView?: PreventiveBurndownDrawerView;
  /** Abre a lista do mês já nesta situação, só nesta abertura: nada é gravado na conta (o filtro salvo segue como estava). */
  initialStatus?: PreventiveBurndownStatus;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const b = t.dash.widgets.burndown;
  const { user } = useAuth();
  const qc = useQueryClient();
  const carLabel = useCarLabel();
  // Programar parada: só quem a API deixa (POST /scheduling). A tela de Preventiva segue o menu do perfil.
  const canSchedule = user?.role === UserRole.ADMIN || user?.role === UserRole.PCM;
  const canOpenStops = navItemsFor(user?.role).some((i) => i.to === '/preventiva');
  const [savedStatus, setSavedStatus] = useUiState<StatusChip>('dash.burndownCars.status', 'ALL');
  const [openStatus, setOpenStatus] = useState<StatusChip | null>(initialStatus ?? null);
  const statusFilter = openStatus ?? savedStatus;
  const setStatusFilter = openStatus === null ? setSavedStatus : setOpenStatus;
  const [savedSort, setSortBy] = useUiState<SortKey>('dash.burndownCars.sort', 'priority');
  const sortBy: SortKey = SORTS.includes(savedSort) ? savedSort : 'priority';
  // A lista aberta vem do botão do cartão e não fica salva: "Ver carros" abre sempre no mês.
  const [pickedView, setView] = useState<ListView>(initialView === 'all' ? 'month' : initialView);
  // A janela escolhida em "Programar": enquanto o formulário está aberto, este painel sai da tela (o Drawer não empilha).
  const [scheduling, setScheduling] = useState<PreventiveBurndownItem | null>(null);
  // Onde a pessoa estava ao tocar em "Programar" (linha e rolagem), para a volta cair no mesmo lugar.
  const listRef = useRef<HTMLDivElement>(null);
  const backTo = useRef<{ key: string; top: number; created: boolean } | null>(null);
  const openSchedule = (r: PreventiveBurndownItem) => {
    backTo.current = { key: rowKey(r), top: scrollerOf(listRef.current)?.scrollTop ?? 0, created: false };
    setScheduling(r);
  };
  // A rolagem volta antes da pintura, para a lista não piscar no topo.
  useLayoutEffect(() => {
    const body = scrollerOf(listRef.current);
    if (!scheduling && backTo.current && body) body.scrollTop = backTo.current.top;
  }, [scheduling]);
  // O foco vem depois do efeito do Drawer, que ao abrir o leva para o primeiro botão (e rola até ele).
  useEffect(() => {
    const back = backTo.current;
    if (scheduling || !back) return;
    backTo.current = null;
    const body = scrollerOf(listRef.current);
    if (body) body.scrollTop = back.top;
    const row = Array.from(listRef.current?.querySelectorAll<HTMLElement>('tr[data-row]') ?? []).find((el) => el.dataset.row === back.key);
    if (!row) return;
    // Desistiu: o foco volta ao "Programar" da linha (o que está à vista; no celular ele fica embaixo do selo).
    // Programou: o botão dá lugar à parada quando a lista refaz, então o foco fica na linha.
    const button = back.created ? undefined : Array.from(row.querySelectorAll<HTMLElement>('.pbd__act')).find((el) => el.getClientRects().length > 0);
    (button ?? row).focus({ preventScroll: true });
  }, [scheduling]);

  const today = new Date().toLocaleDateString('sv-SE', { timeZone: SCHEDULE_TZ });
  // "Próximos dias" só existe no mês em curso; num mês fechado a lista cai para a do mês.
  const current = data.month === today.slice(0, 7);
  const view: ListView = pickedView === 'upcoming' && !current ? 'month' : pickedView;
  const days = String(PREVENTIVE_UPCOMING_DAYS);

  const label = (s: PreventiveBurndownStatus) => b.status[s];
  const carText = (r: PreventiveBurndownItem) => r.ccoPrefix ?? carLabel(r.vehicleCode);
  // Carro na oficina: o selo da Garagem (Pendente, Serviço, Aguardando, Bacalhau); fora dela, o estado do carro.
  const officeOf = useVehicleOfficeStatus();
  const stateText = (r: PreventiveBurndownItem) => officeOf(r.vehicleId, r.vehicleStatus)?.label ?? (r.vehicleStatus ? VEHICLE_STATUS_LABELS[r.vehicleStatus] : null);
  const pastText = (r: PreventiveBurndownItem) =>
    r.kmPastLimit === null ? null : r.kmPastLimit > 0 ? b.pastOver.replace('{v}', formatNumber(r.kmPastLimit)) : b.pastLeft.replace('{v}', formatNumber(-r.kmPastLimit));
  const limitText = (r: PreventiveBurndownItem) => b.limitHint.replace('{v}', formatNumber(r.limitKm));
  /** A linha embaixo do selo: o serviço que cumpriu a janela, ou por que ela não tem mais ação. */
  const noteOf = (r: PreventiveBurndownItem): { text: string; title?: string } | null => {
    if (r.executedAt && r.executedAfterClose) return { text: b.afterClose.replace('{d}', fmtDay(r.executedAt)), title: b.afterCloseHint };
    if (r.executedAt) {
      const parts = [fmtDay(r.executedAt), r.executedKm !== null ? `${formatNumber(r.executedKm)} km` : '', r.source ? (r.source === 'os' ? b.sourceOs : b.sourceFicha) : ''];
      return { text: parts.filter(Boolean).join(' · ') };
    }
    return r.superseded ? { text: b.lost, title: b.lostHint } : null;
  };
  /** A parada do carro, como na célula: o estado dela ou "Sem parada"; com serviço ou janela perdida, nada. */
  const stopText = (r: PreventiveBurndownItem) => {
    if (served(r)) return null;
    if (r.scheduleId && r.scheduleStatus) return SCHEDULE_STATUS_LABELS[r.scheduleStatus];
    return r.superseded ? null : b.noStop;
  };

  const monthItems = data.items.filter((r) => !r.carried);
  const carriedItems = data.items.filter((r) => r.carried);
  const counts = Object.fromEntries(PREVENTIVE_BURNDOWN_STATUSES.map((s) => [s, 0])) as Record<PreventiveBurndownStatus, number>;
  for (const r of monthItems) counts[r.status] += 1;
  const viewRows =
    view === 'upcoming' ? data.upcoming : view === 'carried' ? carriedItems : monthItems.filter((r) => statusFilter === 'ALL' || r.status === statusFilter);
  const viewText =
    view === 'upcoming' ? b.viewUpcoming.replace('{d}', days) : view === 'carried' ? b.viewCarried : statusFilter === 'ALL' ? b.viewMonth : label(statusFilter);

  // O recorte da frota que o cartão pediu, no texto do botão Frota ("E8 · Diesel").
  const fleetText = groupLabel(
    data.filter.group && {
      ...data.filter.group,
      makeModels: data.filter.group.makeModels?.map((p) => `${p.manufacturer}::${p.model}`),
    },
  );
  const filters = useTableFilters(
    'dash.burndownCars',
    viewRows,
    [
      // O pacote entra na busca do carro: no painel estreito a coluna Pacote some e ele vai para baixo do carro.
      { key: 'car', kind: 'text', label: b.filterCar, get: (r) => `${r.vehicleCode} ${carText(r)} ${r.packageName}`, placeholder: b.filterCarPlaceholder },
      { key: 'package', kind: 'select', label: b.filterPackage, get: (r) => r.packageName, all: b.allPackages },
      { key: 'trigger', kind: 'number', label: b.filterTrigger, get: (r) => r.triggerKm, placeholder: '>100000' },
      { key: 'due', kind: 'date', label: b.filterDue, get: (r) => r.dueDate },
      { key: 'past', kind: 'number', label: b.filterPast, get: (r) => r.kmPastLimit, placeholder: '>0' },
      { key: 'carState', kind: 'select', label: b.filterCarState, get: stateText, all: b.allStatus },
      { key: 'status', kind: 'select', label: b.filterStatus, get: (r) => label(r.status), options: PREVENTIVE_BURNDOWN_STATUSES.map(label), all: b.allStatus },
      { key: 'stop', kind: 'select', label: b.filterStop, get: stopText, all: b.allStatus },
    ],
    // Com o cartão já recortado (lote antigo ou recorte da frota), o filtro de frota da tabela seria um segundo filtro.
    data.filter.lot || fleetText ? {} : { car: (r) => r.vehicleCode },
  );
  const byCar = (a: PreventiveBurndownItem, z: PreventiveBurndownItem) => carText(a).localeCompare(carText(z), 'pt-BR', { numeric: true });
  const byDue = (a: PreventiveBurndownItem, z: PreventiveBurndownItem) => a.dueDate.localeCompare(z.dueDate) || byCar(a, z);
  const rows = [...filters.rows].sort((a, z) => {
    switch (sortBy) {
      case 'car':
        return byCar(a, z) || a.dueDate.localeCompare(z.dueDate);
      case 'trigger':
        return a.triggerKm - z.triggerKm || byCar(a, z);
      case 'past':
        return byPastLimit(a, z) || byDue(a, z);
      case 'status':
        return STATUS_ORDER[a.status] - STATUS_ORDER[z.status] || byDue(a, z);
      case 'due':
        return byDue(a, z);
      default: {
        const group = priorityGroup(a);
        if (group !== priorityGroup(z)) return group - priorityGroup(z);
        if (group === 0) return byPastLimit(a, z) || byDue(a, z);
        // Já feitas: a mais recente primeiro.
        if (group === 3) return (z.executedAt ?? '').localeCompare(a.executedAt ?? '') || byCar(a, z);
        return byDue(a, z);
      }
    }
  });
  const pager = usePager('dash.burndownCars', rows.length, `${filters.resetKey}|${data.month}|${view}|${statusFilter}|${sortBy}`);
  const sortHead = (key: SortKey, text: string) => (
    <button type="button" className={`dtc__sort${sortBy === key ? ' is-active' : ''}`} onClick={() => setSortBy(key)} aria-pressed={sortBy === key}>
      {text} {sortBy === key && (key === 'past' ? <ArrowDown size={12} aria-hidden /> : <ArrowUp size={12} aria-hidden />)}
    </button>
  );
  const chip = (key: string, on: boolean, text: string, count: number, pick: () => void, title?: string) => (
    <button key={key} type="button" role="radio" aria-checked={on} className={`tp-segmented__item${on ? ' is-active' : ''}`} title={title} onClick={pick}>
      {text} <b className="dtc__n">{formatNumber(count)}</b>
    </button>
  );
  const pickStatus = (s: StatusChip) => {
    setView('month');
    setStatusFilter(s);
  };

  const pastCell = (r: PreventiveBurndownItem) => {
    const text = pastText(r);
    if (text === null) return null;
    return <span className={`pbd__past${r.kmPastLimit !== null && r.kmPastLimit > 0 ? ' is-over' : ''}`} title={limitText(r)}>{text}</span>;
  };
  const stateCell = (r: PreventiveBurndownItem) => {
    const office = officeOf(r.vehicleId, r.vehicleStatus);
    if (office) return <OfficeStatusBadge of={office} className="pbd__state" title={office.workOrderCode} />;
    return r.vehicleStatus ? (
      <span className={`tp-state tp-state--${familyOf(r.vehicleStatus)} pbd__state`} title={VEHICLE_STATUS_HINTS[r.vehicleStatus]}>
        {VEHICLE_STATUS_LABELS[r.vehicleStatus]}
      </span>
    ) : null;
  };
  /** A ação da linha: a parada que o carro já tem, o botão de programar ou nada (com serviço ou janela perdida). */
  const actionCell = (r: PreventiveBurndownItem): ReactNode => {
    if (served(r)) return null;
    if (r.scheduleId && r.scheduleStatus) {
      const text = SCHEDULE_STATUS_LABELS[r.scheduleStatus];
      const title = b.stopHint.replace('{v}', text);
      return canOpenStops ? (
        <Link to="/preventiva" className="pbd__stop" title={`${title}. ${b.stopOpen}`}>
          {text}
          <ChevronRight size={13} aria-hidden />
        </Link>
      ) : (
        <span className="pbd__stop" title={title}>{text}</span>
      );
    }
    if (r.superseded) return null;
    return canSchedule ? (
      <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm pbd__act" title={b.scheduleHint} onClick={() => openSchedule(r)}>
        {b.schedule}
      </button>
    ) : (
      <span className="tp-muted">{b.noStop}</span>
    );
  };

  // O relatório leva a lista inteira da visão como está na tela: filtros e ordem, sem cortar pela página.
  const report = (): ReportSpec => {
    const from = filters.values['due.from'];
    const to = filters.values['due.to'];
    return {
      section: t.dash.title,
      title: b.reportTitle.replace('{m}', monthLabel).replace('{v}', viewText),
      description: view === 'carried' ? b.carriedHelp : view === 'upcoming' ? b.upcomingHelp.replace('{d}', days) : b.drawerDescription,
      author: user?.name,
      scope: [
        `${b.scopeView}: ${viewText}`,
        ...(data.filter.lot ? [`${b.scopeLot}: ${lotName(data.filter.lot)}`] : []),
        ...(fleetText ? [`Frota: ${fleetText}`] : []),
        ...(data.filter.package ? [`${b.scopePackage}: ${data.filter.package}`] : []),
        ...(filters.fleet?.label ? [`Frota: ${filters.fleet.label}`] : []),
        ...describeFilters(filters),
        // O período do vencimento fica em duas chaves (de/até), fora do que describeFilters lê.
        ...(from || to ? [`${b.scopeDue}: ${[from && `${b.scopeFrom} ${fullDay(from)}`, to && `${b.scopeTo} ${fullDay(to)}`].filter(Boolean).join(' ')}`] : []),
      ],
      kpis: [
        { label: b.planned, value: formatNumber(data.kpis.planned) },
        { label: b.executed, value: formatNumber(data.kpis.executed), note: b.split.replace('{a}', formatNumber(data.kpis.executedOnTime)).replace('{b}', formatNumber(data.kpis.executedLate)) },
        { label: data.closed ? b.adherenceMonth : b.adherenceToDate, value: data.kpis.adherenceToDate === null ? '—' : (formatValue(data.kpis.adherenceToDate, 'pct') ?? '—'), note: b.goal.replace('{v}', `${data.goal}%`) },
        { label: b.overdue, value: formatNumber(data.kpis.overdue), note: `${b.viewCarried}: ${formatNumber(data.kpis.carried)}` },
      ],
      tableTitle: viewText,
      columns: [
        { key: 'car', label: b.colCar, kind: 'strong', weight: 0.8, xlsxWidth: 10 },
        { key: 'package', label: b.colPackage, weight: 1.8, xlsxWidth: 28 },
        { key: 'trigger', label: b.colTrigger, align: 'right', weight: 0.9, xlsxWidth: 14 },
        { key: 'due', label: b.colDue, weight: 0.9, xlsxWidth: 12 },
        { key: 'past', label: b.colPast, align: 'right', weight: 1.1, xlsxWidth: 18 },
        { key: 'carState', label: b.colCarState, weight: 1.3, xlsxWidth: 20 },
        { key: 'status', label: b.colStatus, kind: 'badge', weight: 1.1, xlsxWidth: 14 },
        { key: 'note', label: b.colExecuted, kind: 'muted', weight: 1.7, xlsxWidth: 30 },
        { key: 'stop', label: b.colStop, weight: 1, xlsxWidth: 14 },
      ],
      rows: rows.map((r) => ({
        car: carText(r),
        package: r.packageName,
        trigger: r.triggerKm,
        due: fullDay(r.dueDate),
        past: pastText(r),
        carState: stateText(r),
        status: { text: label(r.status), tone: REPORT_TONE[r.status] },
        note: noteOf(r)?.text,
        stop: stopText(r),
      })),
      unit: [b.rowOne, b.rows],
      fileName: `preventivas-${data.month}`,
    };
  };

  const cut = [data.filter.lot ? b.cutsLot.replace('{v}', lotName(data.filter.lot)) : '', fleetText, data.filter.package ?? ''].filter(Boolean);
  const emptyText =
    view === 'upcoming' ? b.noneUpcoming.replace('{d}', days) : view === 'carried' ? b.noneCarried : statusFilter === 'ALL' ? b.none : b.noneStatus;

  return (
    <>
      <Drawer
        open={!scheduling}
        wide
        onClose={onClose}
        eyebrow={[t.dash.widgets.kinds.preventiveBurndown.label, monthLabel, ...cut].join(' · ')}
        title={data.range ? b.drawerTitleRange : b.drawerTitle}
        description={data.range ? b.drawerDescriptionRange : b.drawerDescription}
      >
        <RefreshVeil active={stale} delay={0}>
          <div ref={listRef} className="tp-stack">
            <div className="dtc__summary pbd__summary">
              <div>
                <span className="tp-kpi__label">{b.planned}</span>
                <strong>{formatNumber(data.kpis.planned)}</strong>
              </div>
              <div>
                <span className="tp-kpi__label">{b.executed}</span>
                <strong>{formatNumber(data.kpis.executed)}</strong>
              </div>
              <div>
                <span className="tp-kpi__label">{data.closed ? b.adherenceMonth : b.adherenceToDate}</span>
                <strong>{data.kpis.adherenceToDate === null ? '—' : formatValue(data.kpis.adherenceToDate, 'pct')}</strong>
              </div>
              <div>
                <span className="tp-kpi__label">{b.overdue}</span>
                <strong>{formatNumber(data.kpis.overdue)}</strong>
              </div>
            </div>

            {/* Uma lista por vez, no mesmo segmentado dos painéis irmãos: os status valem para as janelas do mês; próximos dias e herdadas são listas à parte. */}
            <div className="dtc__filters pbd__chips">
              <span className="tp-segmented tp-segmented--sm dtc__seg" role="radiogroup" aria-label={b.viewsLabel}>
              {chip('ALL', view === 'month' && statusFilter === 'ALL', b.allStatus, monthItems.length, () => pickStatus('ALL'), b.viewMonthHint)}
              {PREVENTIVE_BURNDOWN_STATUSES.map((s) => chip(s, view === 'month' && statusFilter === s, label(s), counts[s], () => pickStatus(s)))}
              {current && chip('upcoming', view === 'upcoming', b.viewUpcoming.replace('{d}', days), data.upcoming.length, () => setView('upcoming'), b.upcomingHelp.replace('{d}', days))}
              {chip('carried', view === 'carried', b.viewCarried, data.kpis.carried, () => setView('carried'), b.carriedHelp)}
              </span>
            </div>
            {view !== 'month' && <p className="pbd__help tp-muted">{view === 'carried' ? b.carriedHelp : b.upcomingHelp.replace('{d}', days)}</p>}

            <div className="pbd__bar">
              <button
                type="button"
                className={`tp-btn tp-btn--secondary tp-btn--sm pbd__prio${sortBy === 'priority' ? ' is-active' : ''}`}
                aria-pressed={sortBy === 'priority'}
                title={b.sortPriorityHint}
                onClick={() => setSortBy('priority')}
              >
                {b.sortPriority}
              </button>
              <FilterTools filters={filters} />
              <ExportButtons build={report} disabled={rows.length === 0} />
            </div>

            <div className="tp-table-wrap pbd__wrap">
              <table className="tp-table dtc__table tp-table--filters pbd__table">
                <thead>
                  <tr>
                    <th>{sortHead('car', b.colCar)}</th>
                    <th>{b.colPackage}</th>
                    <th className="is-num">{sortHead('trigger', b.colTrigger)}</th>
                    <th>{sortHead('due', b.colDue)}</th>
                    <th className="is-num">{sortHead('past', b.colPast)}</th>
                    <th>{b.colCarState}</th>
                    <th>{sortHead('status', b.colStatus)}</th>
                    <th>{b.colAction}</th>
                  </tr>
                  <FilterRow filters={filters} />
                </thead>
                <tbody>
                  <FilterEmpty filters={filters} colSpan={COLUMNS}>{b.noneFiltered}</FilterEmpty>
                  {pager.slice(rows).map((r) => {
                    const note = noteOf(r);
                    const action = actionCell(r);
                    const past = pastCell(r);
                    const state = stateCell(r);
                    return (
                      <tr key={rowKey(r)} data-row={rowKey(r)} tabIndex={-1}>
                        <td>
                          <Link to={`/frota/${r.vehicleId}`} className="dtc__car">
                            <b><CarCode code={r.vehicleCode} prefix={r.ccoPrefix} /></b>
                          </Link>
                          {/* As colunas que somem por largura do painel reaparecem aqui, embaixo do carro. */}
                          <span className="pbd__in pbd__in--side tp-muted">{r.packageName} · {formatNumber(r.triggerKm)} km</span>
                          {state && <span className="pbd__in pbd__in--modal">{state}</span>}
                          <span className="pbd__in pbd__in--phone tp-muted">
                            {b.dueOn.replace('{d}', fmtDay(r.dueDate))}
                            {past && <> · {past}</>}
                          </span>
                        </td>
                        <td>
                          <span className="pbd__pkg-name">{r.packageName}</span>
                          <span className="pbd__in pbd__in--modal tp-muted">{formatNumber(r.triggerKm)} km</span>
                        </td>
                        <td className="is-num">{formatNumber(r.triggerKm)}</td>
                        <td>
                          {fmtDay(r.dueDate)}
                          {past && <span className="pbd__in pbd__in--side">{past}</span>}
                        </td>
                        <td className="is-num">{past ?? <span className="tp-muted" title={limitText(r)}>—</span>}</td>
                        <td>{state ?? <span className="tp-muted">—</span>}</td>
                        <td>
                          <span className="pbd__status">
                            <span className={`tp-badge ${preventiveBurndownTone(r.status)}`}>{label(r.status)}</span>
                            {note && <span className="pbd__note tp-muted" title={note.title}>{note.text}</span>}
                            {action && <span className="pbd__in pbd__in--phone">{action}</span>}
                          </span>
                        </td>
                        <td>{action ?? <span className="tp-muted">—</span>}</td>
                      </tr>
                    );
                  })}
                  {viewRows.length === 0 && !filters.active && (
                    <tr>
                      <td colSpan={COLUMNS} className="tp-muted">{emptyText}</td>
                    </tr>
                  )}
                </tbody>
              </table>
              <Pager pager={pager} label={b.rows} />
            </div>
          </div>
        </RefreshVeil>
      </Drawer>
      {scheduling && (
        <CreateScheduleDrawer
          open
          seed={{
            vehicleId: scheduling.vehicleId,
            packageId: scheduling.packageId,
            targetKm: scheduling.triggerKm,
            // O vencimento só serve de data da parada se ainda não passou; a atrasada fica sem data para o PCM escolher.
            plannedDate: scheduling.dueDate >= today ? scheduling.dueDate : null,
          }}
          onClose={() => setScheduling(null)}
          onCreated={() => {
            // As mesmas listas que a tela de Preventiva refaz; ['dashboard'] cobre o burndown, que volta com a parada na linha.
            void qc.invalidateQueries({ queryKey: ['scheduling'] });
            void qc.invalidateQueries({ queryKey: ['fleet-panel'] });
            void qc.invalidateQueries({ queryKey: ['dashboard'] });
            if (backTo.current) backTo.current.created = true;
            setScheduling(null);
          }}
        />
      )}
    </>
  );
}
