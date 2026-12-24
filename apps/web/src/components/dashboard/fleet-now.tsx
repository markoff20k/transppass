import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Package, Repeat2, Search, ShieldAlert, Undo2, Wrench } from 'lucide-react';
import {
  GARAGE_FLOW_STAGES,
  formatDuration,
  type GarageFlowStageKey,
  type DashboardVehicle,
  type FleetPanelRow,
  type QueueEntryRow,
  type VehicleStatus,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { usePager } from '@/lib/pager';
import { Pager } from '@/components/ui/pager';
import { BusRender } from '@/components/bus/bus-render';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { LiveBadge } from '@/components/ui/live-badge';
import { useUiState } from '@/features/auth/use-ui-pref';
import { overviewQuery } from '@/components/fleet/fleet-card.utils';
import { useFlip } from '@/components/fleet/use-flip';
import { ActiveFilters } from '@/components/ui/active-filters';
import { officeStatusHint } from '@/components/garage/office-status-hint';
import { ActionTip } from '@/components/ui/info-tip';
import { useI18n } from '@/i18n/i18n.context';
import { useGarageFlow } from './garage-flow/use-garage-flow';
import { useOfficeStatus, type OfficeStatusOf } from '@/components/garage/use-office-status';
import { situationOf, type SituationFamily } from '@/components/queue/situation';

/**
 * "A frota agora": o cartão-resumo da frota em operação e um mini cartão por carro fora dela.
 *
 * Resumo: quantos estão em operação, quem sai da manutenção hoje, a próxima saída, as
 * previsões vencidas e as preventivas próximas (com o caminho para encaixar).
 * Frente do carro: figura, prefixo, modelo · tecnologia, um selo de situação (o mesmo da
 * Garagem / Fila), há quanto tempo está fora, o problema e a previsão de volta.
 * Verso: a OS, a etapa, com quem está, o que falta e os números de 30 dias.
 * Só o essencial em cada cartão: o resto fica na dica (title) e na ficha do carro.
 */

const HOUR = 3_600_000;
/** Janela da preventiva próxima: a mesma do sininho (±500 km). */
const PREV_KM = 500;

const OUT: ReadonlySet<VehicleStatus> = new Set<VehicleStatus>([
  'AWAITING_TRIAGE',
  'FIELD_SERVICE',
  'AWAITING_MAINTENANCE',
  'IN_MAINTENANCE',
  'AWAITING_PART',
  'IN_INSPECTION',
  'IN_CLEANING',
  'OUT_OF_SERVICE',
] as VehicleStatus[]);

/** Carro fora da Garagem (sem entrada na fila): situação, família, etapa por extenso, com quem, o que falta. */
const STATUS_SIT: Partial<Record<VehicleStatus, [string, SituationFamily, string, string, string]>> = {
  AWAITING_TRIAGE: ['Triagem', 'wait', 'Aguardando triagem', 'Manutenção', 'triar a falha'],
  FIELD_SERVICE: ['Socorro', 'stuck', 'Socorro em campo', 'Socorro', 'trazer o carro à garagem'],
  AWAITING_MAINTENANCE: ['Fila da garagem', 'wait', 'Na fila da valeta', 'Mecânico', 'iniciar o atendimento'],
  IN_MAINTENANCE: ['Em execução', 'run', 'Em manutenção', 'Mecânico', 'concluir o serviço'],
  AWAITING_PART: ['Bacalhau', 'stuck', 'Esperando peça', 'Almoxarifado', 'entregar a peça'],
  IN_INSPECTION: ['A inspecionar', 'run', 'Aguardando inspeção', 'Inspetor', 'inspecionar o serviço'],
  IN_CLEANING: ['Em limpeza', 'run', 'Em limpeza', 'Limpeza', 'terminar a limpeza'],
  OUT_OF_SERVICE: ['Parado', 'wait', 'Fora de serviço', 'Manutenção', 'definir o destino'],
};
const FAM_ORDER: Record<SituationFamily, number> = { rework: 0, stuck: 1, ready: 2, wait: 3, run: 4 };

/**
 * Uma régua só no Dashboard: a ETAPA do carro no "Fluxo da garagem agora" (Triagem, Socorro, Fila,
 * Oficina, Bacalhau, Inspeção, Limpeza, Liberação). Os botões de filtro, o selo de cada carro e o
 * diagrama usam os mesmos nomes e fecham nos mesmos números, porque a etapa vem da mesma consulta
 * do fluxo (GET /dashboard/flow). O status da ficha na Garagem (Pendente, Serviço, Aguardando...)
 * fica na dica do selo, como detalhe. Carro indisponível sem etapa é "Fora de operação".
 */
type FlowKey = GarageFlowStageKey | 'none';
/** A cor de cada etapa, a mesma da legenda do fluxo: esperando, em serviço, parado por peça, pronto. */
const FLOW_TONE: Record<FlowKey, 'waiting' | 'working' | 'stopped' | 'running'> = {
  triage: 'waiting', field: 'waiting', queue: 'waiting', shop: 'working', part: 'stopped', inspection: 'working', cleaning: 'working', release: 'running', none: 'waiting',
};
const NONE_LABEL = 'Fora de operação';
const NONE_HELP = 'Carro indisponível sem ficha em andamento: não está em nenhuma etapa do fluxo.';

interface Row {
  v: DashboardVehicle;
  q: QueueEntryRow | undefined;
  sit: string;
  fam: SituationFamily;
  stage: string;
  detail: string | null;
  owner: string;
  tech: string | null;
  action: string;
  bacalhau: number;
  /** Travado por peça: o selo é Bacalhau e o "N em Bacalhau" não se repete nos avisos. */
  blocked: boolean;
  eta: number | null;
  /** A etapa no fluxo da garagem; 'none' = indisponível sem etapa. */
  flow: FlowKey;
  late: boolean;
  hours: number;
  safety: boolean;
  repeat: boolean;
  full: string;
  sym: string;
  sys: string;
  os: string | null;
  /** O estado da Garagem do carro com OS (Pendente, Serviço, Aguardando, Bacalhau): o selo diz o mesmo de toda tela. */
  office: OfficeStatusOf | null;
}

/** Tempo no formato do sistema ("45 min", "21h47"); de 24 h em diante, em dias. */
function dur(h: number): string {
  const m = Math.max(0, h * 60);
  if (m >= 1440) {
    const d = Math.floor(m / 1440);
    return d === 1 ? '1 dia' : `${d} dias`;
  }
  return m < 1 ? 'menos de 1 min' : formatDuration(m);
}
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const dayOf = (ms: number) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
function when(ms: number, now: number): string {
  const diff = Math.round((dayOf(ms) - dayOf(now)) / 86_400_000);
  if (diff === 0) return `hoje ${hhmm(ms)}`;
  if (diff === 1) return `amanhã ${hhmm(ms)}`;
  if (diff === -1) return `ontem ${hhmm(ms)}`;
  const d = new Date(ms);
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')} ${hhmm(ms)}`;
}
const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** A contagem de serviços sem o "N em Bacalhau", que sai à parte na linha de apoio da frente. */
function splitBacalhau(detail: string | null | undefined): { text: string | null; n: number } {
  if (!detail) return { text: null, n: 0 };
  let n = 0;
  const text = detail.replace(/\s*·\s*(\d+) em Bacalhau/i, (_, k: string) => {
    n = Number(k);
    return '';
  });
  return { text: text || null, n };
}

/**
 * Carro travado por peça (Bacalhau), pela mesma regra do fluxo da garagem: a marca do carro
 * quando a API a manda; sem ela, a etapa da OS na Garagem / Fila. Vale também para o carro
 * ainda na fila da valeta: ele sai de "Na fila" e conta em Travados, como no fluxo.
 */
function blockedByPart(v: DashboardVehicle & { blockedByPart?: boolean | null }, q: QueueEntryRow | undefined): boolean {
  return v.blockedByPart ?? q?.stage?.key === 'BACALHAU';
}

type OfficeOf = ReturnType<typeof useOfficeStatus>;

function rowsOf(vehicles: DashboardVehicle[], queue: QueueEntryRow[], now: number, office: OfficeOf): Row[] {
  const byCode = new Map(queue.filter((q) => q.status !== 'DONE').map((q) => [q.vehicleCode, q]));
  // Posição na fila contada só entre os carros que de fato aguardam valeta: o travado por peça
  // (Bacalhau) e a OS avulsa ficam fora, pela mesma regra dos Avisos.
  const waiting = vehicles
    .filter((v) => OUT.has(v.status))
    .map((v) => ({ v, q: byCode.get(v.code) }))
    .filter((x): x is { v: DashboardVehicle; q: QueueEntryRow } => x.q?.status === 'WAITING' && !blockedByPart(x.v, x.q))
    .sort((a, b) => a.q.position - b.q.position || new Date(a.q.enteredAt).getTime() - new Date(b.q.enteredAt).getTime());
  const rank = new Map(waiting.map((x, i) => [x.v.code, i + 1]));
  const rows: Row[] = [];
  for (const v of vehicles) {
    if (!OUT.has(v.status)) continue;
    const q = byCode.get(v.code);
    const blocked = blockedByPart(v, q);
    let sit: string, fam: SituationFamily, stage: string, owner: string, action: string;
    let detail: string | null = null;
    let bacalhau = 0;
    if (blocked && q?.stage?.key !== 'BACALHAU') {
      [sit, fam, stage, owner, action] = STATUS_SIT.AWAITING_PART!;
      if (q?.stage) ({ text: detail, n: bacalhau } = splitBacalhau(q.stage.detail));
    } else if (q && q.status === 'WAITING' && !blocked) {
      [sit, fam, stage, owner, action] = ['Fila da garagem', 'wait', 'Na fila da valeta', 'Mecânico', 'iniciar o atendimento'];
      detail = `${rank.get(v.code) ?? q.position}º da fila`;
    } else if (q?.stage) {
      const s = situationOf(q.stage);
      sit = s.label;
      fam = s.family;
      stage = q.stage.label;
      owner = q.stage.owner ?? 'Manutenção';
      action = q.stage.action ?? '';
      ({ text: detail, n: bacalhau } = splitBacalhau(q.stage.detail));
    } else {
      [sit, fam, stage, owner, action] = STATUS_SIT[v.status] ?? ['Parado', 'wait', 'Fora de serviço', 'Manutenção', 'definir o destino'];
    }
    // Carro com OS: o selo com o nome da Garagem, a mesma conta da planilha.
    const off = q?.workOrderId ? office(q.workOrderId, '', q.stage?.key) : null;
    const tech = q?.tasks.find((t) => t.status === 'IN_PROGRESS' && t.technicianName)?.technicianName ?? null;
    const since = q?.enteredAt ? new Date(q.enteredAt).getTime() : now - (v.hoursInState ?? 0) * HOUR;
    // O prazo é o da OS (a mesma régua dos Avisos e de "OS com prazo vencido"); sem OS, a conta da fila.
    const due = q?.workOrderDueAt ?? q?.estimatedCompletionAt;
    const eta = due ? new Date(due).getTime() : null;
    const full = q?.failureDescription ?? v.reason ?? '';
    const reason = full.replace(/\s*—\s*subsistema não identificado/i, '').trim();
    const [sym = '', ...rest] = reason.split(' · ');
    rows.push({
      v, q, sit: off?.status ? off.label : sit, fam, stage, detail, owner, tech, action, bacalhau, blocked, eta, flow: 'none', office: off?.status ? off : null,
      late: eta !== null && eta < now,
      hours: (now - since) / HOUR,
      safety: !!q?.isSafety,
      repeat: !!q?.repeatsSameSystem,
      full, sym, sys: rest.join(' · '),
      os: q?.workOrderCode ?? null,
    });
  }
  return rows.sort(
    (a, b) =>
      Number(b.safety) - Number(a.safety) ||
      Number(b.late) - Number(a.late) ||
      FAM_ORDER[a.fam] - FAM_ORDER[b.fam] ||
      b.hours - a.hours,
  );
}

/** O relógio do cartão: anda a cada minuto e a cada atualização da fila. */
function useNow(tick: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => setNow(Date.now()), [tick]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/**
 * A figura é recortada no próprio carro (lataria, rodas e o elevador quando há): sombra e
 * chão não roubam tamanho, e o articulado aparece inteiro no mesmo espaço do padron.
 */
function useCropBuses(root: React.RefObject<HTMLElement | null>, dep: unknown) {
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    el.querySelectorAll<SVGSVGElement>('.fx-bus svg').forEach((svg) => {
      try {
        const own = svg.getScreenCTM();
        if (!own) return;
        const inv = own.inverse();
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        svg.querySelectorAll<SVGGraphicsElement>('.busr__paint, .busr__wheel, .busr__bellows, .busr__lift rect').forEach((part) => {
          const b = part.getBBox();
          const ctm = part.getScreenCTM();
          if (!b.width || !ctm) return;
          const m = inv.multiply(ctm);
          for (const [x, y] of [[b.x, b.y], [b.x + b.width, b.y + b.height]] as const) {
            const p = new DOMPoint(x, y).matrixTransform(m);
            x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
          }
        });
        if (!Number.isFinite(x0)) return;
        svg.setAttribute('viewBox', `${x0 - 2} ${y0 - 6} ${x1 - x0 + 8} ${y1 - y0 + 9}`);
        svg.setAttribute('preserveAspectRatio', 'xMinYMax meet');
        svg.removeAttribute('width');
        svg.removeAttribute('height');
      } catch {
        /* sem layout (aba escondida): fica a figura inteira */
      }
    });
  }, [root, dep]);
}

export function FleetNow({ vehicles, grip }: { vehicles: DashboardVehicle[]; grip?: ReactNode }) {
  // 'all', 'late' (atrasados) ou o nome de um selo. Chave nova: a antiga guardava os estados da OS.
  const [filter, setFilter] = useUiState<string>('dashboard.fleetStatus', 'all');
  const [search, setSearch] = useUiState<string>('dashboard.fleetSearch', '');
  const carLabel = useCarLabel();
  const root = useRef<HTMLDivElement>(null);

  // A mesma consulta da Garagem / Fila: o cache é compartilhado.
  const queueQuery = useQuery({ queryKey: ['queue'], queryFn: () => api.get<QueueEntryRow[]>('/queue'), refetchInterval: 20_000 });
  // As preventivas próximas saem do painel da frota (o mesmo do /frota sem filtro).
  const panelQuery = useQuery({
    queryKey: ['fleet-panel', ''],
    queryFn: () => api.get<{ rows: FleetPanelRow[] }>('/vehicles/panel'),
    refetchInterval: 60_000,
  });

  const now = useNow(queueQuery.dataUpdatedAt);
  const office = useOfficeStatus();
  const { t } = useI18n();
  // A etapa de cada carro vem da consulta do fluxo: o cartão de baixo nunca conta diferente do diagrama.
  const flowQuery = useGarageFlow();
  const stageOfCode = useMemo(() => {
    const m = new Map<string, GarageFlowStageKey>();
    for (const k of GARAGE_FLOW_STAGES) for (const c of flowQuery.data?.stages[k]?.cars ?? []) m.set(c.vehicleCode, k);
    return m;
  }, [flowQuery.data]);
  const rows = useMemo(
    () => rowsOf(vehicles, queueQuery.data ?? [], now, office).map((r) => ({ ...r, flow: (stageOfCode.get(r.v.code) ?? 'none') as FlowKey })),
    [vehicles, queueQuery.data, now, office, stageOfCode],
  );

  const q = search.trim().toLowerCase();
  const visible = rows.filter(
    (r) =>
      (filter === 'all' || (filter === 'late' ? r.late : r.flow === filter)) &&
      (!q || r.v.code.toLowerCase().includes(q) || carLabel(r.v.code).includes(q) || (r.os ?? '').toLowerCase().includes(q)),
  );
  const pager = usePager('dashboard.fleetNow', visible.length, `${filter}|${q}`);
  const page = pager.slice(visible);
  useCropBuses(root, page);

  const count = (k: string) => (k === 'all' ? rows.length : k === 'late' ? rows.filter((r) => r.late).length : rows.filter((r) => r.flow === k).length);
  // Os botões são as oito etapas do fluxo, sempre à vista (a vazia fica apagada); "Fora de operação" só aparece se houver.
  const chips: FlowKey[] = [...GARAGE_FLOW_STAGES, ...(rows.some((r) => r.flow === 'none') || filter === 'none' ? (['none'] as const) : [])];
  const flowLabel = (k: FlowKey) => (k === 'none' ? NONE_LABEL : t.dash.stages[k]);
  const flowHelp = (k: FlowKey) => (k === 'none' ? NONE_HELP : t.dash.stageHelp[k]);
  const safety = rows.filter((r) => r.safety).length;
  const hint = rows.length
    ? `${rows.length} ${rows.length === 1 ? 'carro' : 'carros'} fora da operação${safety ? ` · ${safety} com falha de segurança` : ''}`
    : 'toda a frota está em operação';

  const seg = (k: string, label: string, tip?: string) => {
    const c = count(k);
    return (
      <button
        key={k}
        type="button"
        className={`tp-segmented__item fx-seg${filter === k ? ' is-active' : ''}${c === 0 ? ' is-zero' : ''}`}
        aria-pressed={filter === k}
        title={tip}
        onClick={() => setFilter(filter === k && k !== 'all' ? 'all' : k)}
      >
        {k === 'late' && <i className="fx-dot fx-dot--late" aria-hidden />}
        {k !== 'all' && k !== 'late' && <i className="fx-dot" data-flow={FLOW_TONE[k as FlowKey]} aria-hidden />}
        <span>{label}</span>
        <b>{c}</b>
      </button>
    );
  };

  return (
    <CollapsibleCard
      id="dash.fleet"
      grip={grip}
      className="tp-card dash-glass dash-fleet fx-root"
      headClassName="tp-card__head fx-headbar"
      label="A frota agora"
      head={
        <>
          <div className="fx-title">
            <h3>
              A frota agora <LiveBadge />
            </h3>
            <span className="chart__hint">{hint}</span>
          </div>
          {/* Duas fileiras fixas em qualquer largura: as etapas em cima; atrasados, busca e "Ver todos" embaixo. */}
          <span className="fx-tools">
            <span className="tp-segmented fx-legend" role="group" aria-label="Filtrar pela situação">
              {seg('all', 'Todos')}
              {chips.map((k) => seg(k, flowLabel(k), flowHelp(k)))}
            </span>
            <span className="fx-toolrow">
              <span className="tp-segmented fx-legend fx-legend--late" role="group" aria-label="Filtrar pelos atrasados">
                {seg('late', 'Atrasados', 'Previsão de volta vencida')}
              </span>
              {/* Busca e situação ficam salvas na conta: ligadas, o cartão diz quantos mostra e limpa num clique. */}
              {(q || filter !== 'all') && (
                <ActiveFilters
                  on
                  shown={visible.length}
                  total={rows.length}
                  unit={rows.length === 1 ? 'carro' : 'carros'}
                  onClear={() => {
                    setSearch('');
                    setFilter('all');
                  }}
                  className="tp-muted tp-filter-tools"
                />
              )}
              <label className="tp-search fx-search">
                <Search size={13} aria-hidden />
                <input
                  type="search"
                  className="tp-input"
                  placeholder="Nº do carro ou OS"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  aria-label="Buscar pelo número do carro ou da OS"
                />
              </label>
              <Link to="/frota" className="tp-btn tp-btn--ghost fx-all">
                Ver todos
              </Link>
            </span>
          </span>
        </>
      }
    >
      <div ref={root}>
        <div className="fx-grid-cards">
          <Summary vehicles={vehicles} rows={rows} panel={panelQuery.data?.rows} now={now} />
          {page.map((r) => (
            <CarCard key={r.v.id} row={r} now={now} />
          ))}
          {visible.length === 0 && (
            <EmptyState
              className="fx-none"
              title={q ? `Nenhum carro fora da operação com "${search.trim()}"` : rows.length ? 'Nenhum carro nesta situação agora' : 'Toda a frota está em operação'}
              hint={q ? 'Confira o número ou limpe a busca.' : rows.length ? 'Escolha outra etapa ou volte para Todos.' : undefined}
            />
          )}
        </div>
        <div className="fx-pager">
          <Pager pager={pager} label={visible.length === 1 ? 'carro' : 'carros'} />
        </div>
      </div>
    </CollapsibleCard>
  );
}

function Summary({ vehicles, rows, panel, now }: { vehicles: DashboardVehicle[]; rows: Row[]; panel: FleetPanelRow[] | undefined; now: number }) {
  const run = vehicles.filter((v) => v.status === 'IN_LINE' || v.status === 'AVAILABLE');
  // Sem "na rua × reserva no pátio": o sistema não sabe quem está rodando agora (o status "Em linha"
  // só muda na simulação), e a divisão mostrava a frota inteira parada no pátio.
  const e8 = run.filter((v) => v.lot === 'E8').length;
  const ar9 = run.filter((v) => v.lot === 'AR9').length;
  const runCodes = new Set(run.map((v) => v.code));
  // Vencida = a da lista Preventivas na tolerância (conta do cartão); passar do gatilho dentro da tolerância conta como próxima.
  const prev = (panel ?? []).filter((p) => runCodes.has(p.code) && p.kmToNextPackage !== null);
  const over = prev.filter((p) => p.preventive?.state === 'overdue').length;
  const soon = prev.filter((p) => p.preventive?.state !== 'overdue' && (p.kmToNextPackage as number) <= PREV_KM).length;
  const ahead = rows.filter((r) => r.eta !== null && !r.late).sort((a, b) => a.eta! - b.eta!);
  const today = ahead.filter((r) => dayOf(r.eta!) === dayOf(now));
  const next = ahead[0];
  const late = rows.filter((r) => r.late).length;

  return (
    <article className="fx-card fx-card--sum" aria-label="Frota em operação">
      <div className="fx-face">
        <div className="fx-head fx-head--sum">
          <span className="fx-bus fx-bus--sum">
            <BusRender vehicleClass="PADRON_13M" status="IN_LINE" width={160} title="Frota em operação" />
          </span>
          <div className="fx-id">
            <span className="fx-car fx-car--sum">
              <b>{formatNumber(run.length)}</b>
              <span>em operação</span>
              <span className="fx-of">de {formatNumber(vehicles.length)}</span>
            </span>
            <span className="fx-model" title="Carros em operação por lote">
              E8 {formatNumber(e8)} · AR9 {formatNumber(ar9)}
            </span>
          </div>
        </div>
        <dl className="fx-sgrid">
          <div>
            <dt title="Carros fora da operação com a previsão de saída da manutenção para hoje">Saem da manutenção hoje</dt>
            <dd>
              <b>{formatNumber(today.length)}</b>
              {today.length > 0 && <span className="fx-muted"> · o último até {hhmm(today[today.length - 1]!.eta!)}</span>}
            </dd>
            <dd className="fx-sgrid__end" />
          </div>
          <div>
            <dt title="O carro fora da operação com a previsão de saída mais próxima">Próxima saída da manutenção</dt>
            <dd>
              {next ? (
                <>
                  <CarCode code={next.v.code} className="fx-snext__car" />
                  <span className="fx-muted"> · {when(next.eta!, now)}</span>
                </>
              ) : (
                <span className="fx-muted">—</span>
              )}
            </dd>
            <dd className="fx-sgrid__end">
              {late > 0 && (
                <span className="fx-late">
                  <i className="fx-dot fx-dot--late" aria-hidden />
                  {late} com prazo vencido
                </span>
              )}
            </dd>
          </div>
          <div title={`Carros em operação com a próxima preventiva em até ${formatNumber(PREV_KM)} km (km estimado pela média diária)`}>
            <dt>Preventiva em até {formatNumber(PREV_KM)} km</dt>
            <dd>
              <b>{panel ? formatNumber(soon) : '—'}</b>
              {over > 0 && (
                <>
                  <span className="fx-muted"> · </span>
                  <span className="fx-pending">{formatNumber(over)} {over === 1 ? 'vencida' : 'vencidas'}</span>
                </>
              )}
            </dd>
            <dd className="fx-sgrid__end">
              {soon + over > 0 && (
                <Link className="fx-link" to="/preventiva">
                  Encaixar preventiva <ArrowRight size={13} aria-hidden />
                </Link>
              )}
            </dd>
          </div>
        </dl>
      </div>
    </article>
  );
}

/**
 * O selo do carro: a etapa do fluxo, na cor da legenda do diagrama. A dica diz o que a etapa quer
 * dizer e, como detalhe, o status da ficha na Garagem.
 */
function FlowBadge({ row: r }: { row: Row }) {
  const { t } = useI18n();
  const label = r.flow === 'none' ? NONE_LABEL : t.dash.stages[r.flow];
  const help = r.flow === 'none' ? NONE_HELP : t.dash.stageHelp[r.flow];
  const garage = r.office?.status ? `Ficha na Garagem: ${r.office.label}. ${officeStatusHint(r.office.status, r.office.label) ?? ''}` : null;
  return (
    <ActionTip
      align="start"
      className="fx-flowtip"
      tip={
        <>
          <span className="tp-tip__title">
            <i className="fx-dot" data-flow={FLOW_TONE[r.flow]} aria-hidden />
            {label}
          </span>
          <span className="tp-tip__body">{help}</span>
          {garage && <span className="tp-tip__meta">{garage}</span>}
          {r.detail && <span className="tp-tip__meta">{r.detail}</span>}
        </>
      }
    >
      <span className="tp-badge fx-badge fx-flowbadge" data-flow={FLOW_TONE[r.flow]} tabIndex={0}>
        {label}
      </span>
    </ActionTip>
  );
}

function CarCard({ row: r, now }: { row: Row; now: number }) {
  const f = useFlip(r.v.id);
  const carLabel = useCarLabel();
  const model = [r.v.model, r.v.technology === 'EBUS' ? 'Elétrico' : 'Diesel'].filter(Boolean).join(' · ');
  const flags = r.safety || r.repeat || (r.bacalhau > 0 && !r.blocked);

  return (
    <article className={`fx-card ${f.stageClass}`} onKeyDown={f.onKeyDown}>
      <div className="flip__inner" onTransitionEnd={f.onTransitionEnd}>
        <div className="flip__face fx-face fx-front" aria-hidden={f.flipped} inert={f.flipped}>
          <Link to={`/frota/${r.v.id}`} className="flip__link" aria-label={`Abrir o carro ${carLabel(r.v.code)}`} />
          <div className="fx-head">
            <span className="fx-bus">
              <BusRender vehicleClass={r.v.vehicleClass} technology={r.v.technology} status={r.v.status} code={r.v.code} width={160} />
            </span>
            <div className="fx-id">
              <CarCode code={r.v.code} className="fx-car" />
              <span className="fx-model" title={model}>{model}</span>
            </div>
          </div>
          <button
            ref={f.flipBtn}
            type="button"
            className="tp-btn tp-btn--ghost fx-flip"
            aria-label={`Ver a manutenção do carro ${carLabel(r.v.code)}`}
            aria-expanded={f.flipped}
            title="Ver a manutenção"
            onPointerEnter={f.prefetch}
            onFocus={f.prefetch}
            onClick={() => f.turn(true)}
          >
            <Wrench aria-hidden />
          </button>
          <div className="fx-state">
            <FlowBadge row={r} />
            <span className="fx-since" title={`Fora da operação há ${dur(r.hours)}`}>
              fora há <b>{dur(r.hours)}</b>
            </span>
          </div>
          <div className={`fx-reason${flags ? ' has-flags' : ''}`}>
            <p className="fx-sym" title={r.full}>
              {r.sym || 'Motivo não informado'}
              {r.sys && <span className="fx-sys"> · {r.sys}</span>}
            </p>
            {flags && (
              <div className="fx-flags">
                {r.safety && (
                  <span className="fx-flag fx-flag--danger"><ShieldAlert aria-hidden />Falha de segurança</span>
                )}
                {r.bacalhau > 0 && !r.blocked && (
                  <span className="fx-flag fx-flag--warn" title={`${r.bacalhau} ${r.bacalhau === 1 ? 'serviço parado' : 'serviços parados'} esperando peça`}>
                    <Package aria-hidden />{r.bacalhau} em Bacalhau
                  </span>
                )}
                {r.repeat && (
                  <span className="fx-flag fx-flag--warn" title="A falha repete o mesmo sistema de uma corretiva recente">
                    <Repeat2 aria-hidden />Reincidência
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="fx-foot">
            {r.eta === null ? (
              <span className="fx-muted">Sem previsão de volta</span>
            ) : r.late ? (
              <>
                <span className="fx-late" title={`A previsão era ${when(r.eta, now)}`}>
                  <i className="fx-dot fx-dot--late" aria-hidden />Atrasada
                </span>
                <span className="fx-foot__val">há {dur((now - r.eta) / HOUR)}</span>
              </>
            ) : (
              <>
                <span className="fx-foot__lab">Volta</span>
                <span className="fx-foot__val" title={`Em ${dur((r.eta - now) / HOUR)}`}>{when(r.eta, now)}</span>
              </>
            )}
          </div>
        </div>
        <div className="flip__face flip__face--back fx-face fx-back" aria-hidden={!f.flipped} inert={!f.flipped}>
          <CarBack row={r} enabled={f.flipped} onClose={() => f.turn(false)} closeRef={f.closeBtn} />
        </div>
      </div>
    </article>
  );
}

function CarBack({
  row: r,
  enabled,
  onClose,
  closeRef,
}: {
  row: Row;
  enabled: boolean;
  onClose: () => void;
  closeRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const ov = useQuery({ ...overviewQuery(r.v.id), enabled });
  const l = ov.data?.last30;
  const os = r.os ?? ov.data?.openWorkOrder?.code ?? null;
  // Os números de 30 dias contam também a parada e a OS de agora: carro fora há 11 dias nunca mostra "0 h".
  const down = Math.max(l?.downtimeHours ?? 0, Math.min(r.hours, 720));
  const downDays = Math.floor(down / 24);
  const osCount = Math.max(l?.workOrders ?? 0, os ? 1 : 0);
  const who = r.tech ? `${r.tech} · ${r.owner}` : r.owner;
  const det = r.detail ?? (r.q?.stage?.key === 'NO_TASKS' ? 'nenhum serviço lançado' : '');
  const num = (v: number | null | undefined) => (l ? formatNumber(v ?? 0) : '…');

  return (
    <>
      <div className="fx-head fx-head--back">
        <div className="fx-id">
          <CarCode code={r.v.code} className="fx-car" />
          <span className={`fx-os${os ? '' : ' fx-os--none'}`}>{os ?? 'sem OS aberta'}</span>
        </div>
      </div>
      <button ref={closeRef} type="button" className="tp-btn tp-btn--ghost fx-flip" aria-label="Voltar para a frente do cartão" title="Voltar" onClick={onClose}>
        <Undo2 aria-hidden />
      </button>
      <div className="fx-stage">
        <FlowBadge row={r} />
        {det && <span className="fx-stage__det" title={`${r.stage} · ${det}`}>{det}</span>}
      </div>
      <dl className="fx-todo">
        <div>
          <dt>Com</dt>
          <dd className="fx-ell" title={who}>{who}</dd>
        </div>
        {r.action && (
          <div>
            <dt>Falta</dt>
            <dd className="fx-ell fx-todo__next" title={cap(r.action)}>{cap(r.action)}</dd>
          </div>
        )}
      </dl>
      <div className="fx-stats">
        <div title={l?.mkbf == null ? 'Sem quebra nos últimos 30 dias' : 'Km entre quebras nos últimos 30 dias'}>
          <span>MKBF</span>
          <b>{!l ? '…' : l.mkbf == null ? '—' : <>{formatNumber(l.mkbf)}<small> km</small></>}</b>
        </div>
        <div title="Voltas à oficina pelo mesmo sistema em 30 dias">
          <span>Retornos</span>
          <b>{num(l?.returns)}</b>
        </div>
        <div title="OS abertas nos últimos 30 dias, a atual incluída">
          <span>OS</span>
          <b>{l ? formatNumber(osCount) : '…'}</b>
        </div>
        <div title="Tempo fora da operação nos últimos 30 dias, a parada atual incluída">
          <span>Parado</span>
          <b>
            {down >= 24 ? (
              <>
                {downDays}
                <small> {downDays === 1 ? 'dia' : 'dias'}</small>
              </>
            ) : (
              dur(down)
            )}
          </b>
        </div>
      </div>
      <div className="fx-backfoot">
        <span className="fx-muted">Últimos 30 dias</span>
        <Link className="fx-link" to={`/frota/${r.v.id}`}>
          Ficha do carro <ArrowRight size={13} aria-hidden />
        </Link>
      </div>
    </>
  );
}
