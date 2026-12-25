import { brandHref } from '@/brand/brand';
import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CalendarDays,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  ChevronUp,
  Clock,
  Filter as FilterIcon,
  Play,
  PackageCheck,
  Printer,
  ShieldAlert,
  UserPlus,
  X,
} from 'lucide-react';
import {
  OFFICE_STATUS_LABELS,
  TASK_STATUS_LABELS,
  TASK_STATUSES_SETTLED,
  WORK_ORDER_TYPE_LABELS,
  type GarageBoard,
  type GarageSheet as GarageSheetData,
  type GarageSheetCounters,
  type GarageSheetRow,
  type OfficeBox,
  type OfficeStatus,
  type Paginated,
  type QueueEntryRow,
  type Vehicle,
  type WidgetPeriod,
  type WidgetPeriodPreset,
  GARAGE_HISTORY_LIST_MAX_DAYS,
  GARAGE_PERIOD_MAX_DAYS,
} from '@app/shared';
import { api } from '@/lib/api-client';

/** Serviço concluído, em inspeção, aprovado ou cancelado: os mecânicos dele não mudam mais. */
const SETTLED = new Set<string>(TASK_STATUSES_SETTLED);
import { WidgetPeriodPicker, resolveWidgetPeriod } from '@/components/dashboard/widgets';
import { rangeLabel, shiftDays, todayIso } from '@/lib/period';
import { consumptionSpanDays } from '@app/shared';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { toast } from '@/lib/toast';
import { taskStatusTone } from '@/lib/tones';
import { PAGE_SIZES, usePager, type PagerModel } from '@/lib/pager';
import { useTvPages } from '@/lib/tv-pages';
import { useTableFilters, type FilterCol, type TableFilters } from '@/lib/table-filters';
import { useUiState } from '@/features/auth/use-ui-pref';
import { Pager } from '@/components/ui/pager';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { FleetGroupFilter } from '@/components/ui/fleet-group-filter';
import { FilterEmpty } from '@/components/ui/table-filters';
import { BrandLoader } from '@/components/brand/brand-loader';
import { GaragePanels } from '@/components/garage/garage-panels';
import { RepeatChip } from '@/components/garage/workshop-advice';
import { EmptyState } from '@/components/ui/empty-state';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { QueryError } from '@/components/ui/query-error';
import { useRepeatsByVehicle } from '@/components/garage/use-repeats';

/**
 * Garagem no padrão da tela que a oficina já usa: os mesmos status, as mesmas cores e as
 * caixinhas O A B L, que o Líder marca para mudar o status do carro.
 *
 * Planilha (visão padrão da Manutenção): a linha já vem pronta de GET /garage/sheet, com o
 * status da oficina, as caixinhas e o próximo passo. Clicar numa caixinha ou em "Iniciar
 * serviço" só escolhe a ação; o painel (GaragePanels) pede o que falta e o PIN do Líder.
 *
 * Status da oficina:
 *  - PENDENTE: ficha aberta, ninguém começou;
 *  - SERVIÇO: o serviço está andando; a etapa (inspeção, limpeza...) vai no próprio selo;
 *  - OPERAÇÃO (O): ficha aberta, o carro está na rua;
 *  - AGUARDANDO (A): peça pedida, a ficha não está travada;
 *  - BACALHAU (B): carro parado por falta de peça;
 *  - ENCERRADA (L): carro liberado hoje, com a hora da liberação.
 *
 * "Por etapa" agrupa pela fila (GET /queue) e pelo placar (GET /queue/board), mas o status, o
 * mecânico e os contadores são os mesmos da Planilha (GET /garage/sheet): as duas visões nunca
 * dão nomes ou números diferentes para a mesma ficha.
 */
export type SheetMode = 'planilha' | 'etapas';

/** A ação que a planilha pede ao painel: o tipo e a linha da ficha. */
export type GarageAction = {
  kind: 'start' | 'finish-task' | 'mechanics' | 'operation-on' | 'operation-off' | 'part' | 'stop-car' | 'part-info' | 'receive-part' | 'release';
  row: GarageSheetRow;
  /** No 'start', um serviço da lista em vez de todos os pendentes; no 'finish-task', a tarefa a concluir. */
  taskId?: string;
  /** No 'start' sem serviço escolhido: só os da ficha ou só os da preventiva encaixada. */
  scope?: 'own' | 'prev';
};

type Filter = 'all' | OfficeStatus;

const OFFICE: Record<OfficeStatus, { label: string; counter: string; tip: string }> = {
  PENDENTE: {
    label: 'Pendente',
    counter: 'Pendentes',
    tip: 'Ficha aberta, ninguém começou o serviço',
  },
  SERVICO: {
    label: 'Serviço',
    counter: 'Serviços',
    tip: 'Serviço andando: mecânico, inspeção, limpeza até liberar',
  },
  AGUARDANDO: { label: 'Aguardando', counter: 'Aguardando', tip: 'Peça solicitada; a ficha não está travada' },
  OPERACAO: { label: 'Operação', counter: 'Operação', tip: 'Carro na rua com a ficha aberta' },
  BACALHAU: { label: 'Bacalhau', counter: 'Bacalhau', tip: 'Carro parado por falta de peça' },
  ENCERRADA: { label: 'Encerrada', counter: 'Encerradas', tip: 'Carros liberados hoje' },
};
const OPEN: OfficeStatus[] = ['PENDENTE', 'SERVICO', 'AGUARDANDO', 'OPERACAO', 'BACALHAU'];

/** A etapa do sistema que a tela da oficina não tem: vai ao lado do SERVIÇO. */
const STEP: Partial<Record<string, string>> = {
  REWORK: 'retrabalho',
  AWAITING_TECH_CLOSE: 'encerrar',
  AWAITING_INSPECTION: 'inspeção',
  CLEANING_DAMAGE: 'avaria',
  AWAITING_CLEANING: 'limpeza',
  IN_CLEANING: 'em limpeza',
  READY_TO_RELEASE: 'liberar',
};

/** T: o tipo da ficha em uma letra, como na tela da oficina. */
const TYPE_LETTER: Record<string, string> = { CORRECTIVE: 'C', PREVENTIVE: 'P', CLEANING: 'L' };

interface SheetRow {
  key: string;
  status: OfficeStatus;
  /** Etapa do sistema dentro do SERVIÇO ("inspeção", "liberar"); nula fora dele. */
  step: string | null;
  /** Serviços aprovados e carro limpo: a caixinha L libera. */
  canRelease: boolean;
  /** Ainda na fila, esperando a valeta. */
  inQueue: boolean;
  vehicleCode: string;
  workOrderId: string;
  workOrderCode: string;
  typeLetter: string;
  type: string;
  failure: string;
  safety: boolean;
  enteredAt: Date | null;
  startedAt: Date | null;
  eta: Date | null;
  releasedAt: Date | null;
  mechanics: string[];
  queue: QueueEntryRow | null;
}

const MIN = 60_000;
const pad = (n: number) => String(n).padStart(2, '0');
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dayMonth = (d: Date) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
const when = (d: Date, now: Date) =>
  d.toDateString() === now.toDateString() ? hm(d) : `${dayMonth(d)} ${hm(d)}`;
const dur = (min: number) => {
  if (min < 60) return `${Math.max(1, Math.round(min))} min`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} h ${pad(Math.round(min % 60))}` : `${Math.floor(h / 24)} d ${h % 24} h`;
};

/** Só enquanto a planilha não respondeu: a mesma regra dela, lida da fila. */
function statusOf(q: QueueEntryRow): OfficeStatus {
  const key = q.stage?.key;
  if (key === 'BACALHAU') return 'BACALHAU';
  if (q.status === 'WAITING' || key === 'NO_TASKS' || key === 'TO_START') return 'PENDENTE';
  return 'SERVICO';
}

function rowsOf(
  queue: QueueEntryRow[],
  board: GarageBoard | undefined,
  sheet: Map<string, GarageSheetRow>,
): SheetRow[] {
  const blank = {
    inQueue: false,
    safety: false,
    enteredAt: null,
    startedAt: null,
    eta: null,
    releasedAt: null,
    mechanics: [],
    queue: null,
  };
  const fromQueue = queue.map((q): SheetRow => {
    const line = q.workOrderId ? sheet.get(q.workOrderId) : undefined;
    const status = line?.status ?? statusOf(q);
    const key = q.stage?.key ?? '';
    return {
      key: q.id,
      status,
      step: status === 'SERVICO' ? (line ? line.stage : (STEP[key] ?? null)) : null,
      canRelease: key === 'READY_TO_RELEASE',
      inQueue: q.status === 'WAITING',
      vehicleCode: q.vehicleCode,
      workOrderId: q.workOrderId ?? '',
      workOrderCode: q.workOrderCode ?? '—',
      typeLetter: (q.workOrderType && TYPE_LETTER[q.workOrderType]) || '—',
      type: q.workOrderType ? WORK_ORDER_TYPE_LABELS[q.workOrderType] : '—',
      failure: (q.failureDescription ?? q.stage?.detail ?? '').split(' — ')[0] ?? '',
      safety: q.isSafety,
      enteredAt: new Date(q.enteredAt),
      startedAt: q.startedAt ? new Date(q.startedAt) : null,
      eta: q.estimatedCompletionAt ? new Date(q.estimatedCompletionAt) : null,
      releasedAt: null,
      mechanics: line?.mechanics ?? [
        ...new Set(q.tasks.flatMap((t) => (t.technicianName ? t.technicianName.split(', ') : []))),
      ],
      queue: q,
    };
  });
  // Ficha aberta com o carro rodando: OPERAÇÃO (caixinha O).
  const running = (board?.awaitingEntry ?? []).map((c): SheetRow => ({
    ...blank,
    key: `op:${c.workOrderId}`,
    status: 'OPERACAO',
    step: null,
    canRelease: false,
    vehicleCode: c.vehicleCode,
    workOrderId: c.workOrderId,
    workOrderCode: c.workOrderCode,
    typeLetter: '—',
    type: '—',
    failure: c.reason ?? '',
    enteredAt: new Date(c.at),
  }));
  // Liberadas hoje: ENCERRADA, com L marcado e a hora da liberação.
  const released = (board?.releasedToday ?? []).map((c): SheetRow => ({
    ...blank,
    key: `ok:${c.workOrderId}`,
    status: 'ENCERRADA',
    step: null,
    canRelease: false,
    vehicleCode: c.vehicleCode,
    workOrderId: c.workOrderId,
    workOrderCode: c.workOrderCode,
    typeLetter: '—',
    type: '—',
    failure: c.reason ?? '',
    releasedAt: new Date(c.at),
  }));
  return [...fromQueue, ...running, ...released];
}

export function GarageSheet({ mode }: { mode: SheetMode }) {
  return mode === 'planilha' ? <Planilha /> : <EtapasView />;
}

/** Modo TV: a mesma Planilha, só leitura, sempre a garagem de agora, trocando de página sozinha. */
export function GarageSheetTv() {
  return <Planilha tv />;
}

/**
 * TV: tudo numa página só (pedido do cliente, 08/12/2026). As linhas encolhem para caber; só se nem
 * assim couber a página troca sozinha, sem contador. A conta é pela altura real das linhas: useTvPages.
 */
/** Carro na rua com a ficha aberta: fica no grupo "Na rua com ficha aberta", que tem título próprio. */
const inStreetGroup = (r: GarageSheetRow) => r.status === 'OPERACAO' && !r.historical;

/** Por etapa: a visão em blocos, com os dados da fila e do placar. */
function EtapasView() {
  const queryClient = useQueryClient();
  const carLabel = useCarLabel();
  const [filter, setFilter] = useState<Filter>('all');
  // A mesma consulta da Garagem: as duas telas leem e invalidam a mesma fila.
  const queue = useQuery({
    queryKey: ['queue'],
    queryFn: () => api.get<QueueEntryRow[]>('/queue'),
    refetchInterval: 20_000,
  });
  const board = useQuery({
    queryKey: ['queue', 'board'],
    queryFn: () => api.get<GarageBoard>('/queue/board'),
    refetchInterval: 30_000,
  });
  // TOTAL CARROS: a frota ativa, como na tela da oficina.
  const fleet = useQuery({
    queryKey: ['vehicles', 'total'],
    queryFn: () => api.get<Paginated<Vehicle>>('/vehicles?perPage=1'),
    staleTime: 10 * MIN,
  });
  // A mesma consulta da Planilha: status, mecânico e contadores saem de um lugar só.
  const sheet = useQuery({
    queryKey: ['garage', 'sheet'],
    queryFn: () => api.get<GarageSheetData>('/garage/sheet'),
    refetchInterval: 20_000,
  });
  const now = new Date(Math.max(queue.dataUpdatedAt, Date.now() - 60_000));

  const all = useMemo(
    () => rowsOf(queue.data ?? [], board.data, new Map((sheet.data?.rows ?? []).map((r) => [r.workOrderId, r]))),
    [queue.data, board.data, sheet.data],
  );

  const refresh = () => {
    for (const key of [['garage'], ['queue'], ['work-orders'], ['work-order'], ['dashboard'], ['fleet-panel']])
      void queryClient.invalidateQueries({ queryKey: key });
  };
  const act = useMutation({
    meta: { success: (_d: unknown, v: unknown) => (v as { done: string }).done },
    mutationFn: async (v: { calls: string[]; done: string }) => {
      for (const path of v.calls) await api.post(path);
    },
    onSettled: refresh,
  });
  const busy = act.isPending;
  const run = (calls: string[], done: string) => act.mutate({ calls, done });

  // Ações do encarregado, as mesmas da OS.
  const toValeta = (r: SheetRow) =>
    run([`/work-orders/${r.workOrderId}/start`], `Carro ${carLabel(r.vehicleCode)} na valeta`);
  const start = (r: SheetRow) => {
    const pending = (r.queue?.tasks ?? []).filter((t) => t.status === 'PENDING');
    run(
      pending.map((t) => `/work-orders/tasks/${t.id}/start`),
      `Serviço do carro ${carLabel(r.vehicleCode)} iniciado`,
    );
  };
  const close = (r: SheetRow) =>
    run(
      [`/work-orders/${r.workOrderId}/tech-close`],
      `${r.workOrderCode} encerrada: vai para a inspeção e a limpeza`,
    );
  const release = (r: SheetRow) =>
    run([`/work-orders/${r.workOrderId}/release`], `Carro ${carLabel(r.vehicleCode)} liberado`);

  if (queue.isPending || sheet.isPending) return <BrandLoader size={44} label="Carregando a garagem" />;

  // Os números da faixa são os da Planilha; sem ela, conta o que está na tela.
  const totals = sheet.data?.counters;
  const COUNTER: Record<OfficeStatus, keyof Omit<GarageSheetCounters, 'late'>> = {
    PENDENTE: 'pendente',
    SERVICO: 'servico',
    AGUARDANDO: 'aguardando',
    OPERACAO: 'operacao',
    BACALHAU: 'bacalhau',
    ENCERRADA: 'encerrada',
  };
  const count = (s: OfficeStatus) => (totals ? totals[COUNTER[s]] : all.filter((r) => r.status === s).length);
  const open = totals ? totals.open : all.filter((r) => r.status !== 'ENCERRADA').length;
  const pick = (key: Filter) => setFilter(filter === key || key === 'all' ? 'all' : key);
  const Tile = ({
    k,
    label,
    value,
    tip,
    tone,
  }: {
    k: Filter | null;
    label: string;
    value: number | string;
    tip: string;
    tone: string;
  }) => {
    const active = k !== null && filter === k && k !== 'all';
    const zero = value === 0 ? ' is-zero' : '';
    const body = (
      <>
        <span className="ofc-tile__cap">{label}</span>
        <b className="ofc-tile__n">{value}</b>
      </>
    );
    return k === null ? (
      <div className={`ofc-tile${zero}`} data-ofc={tone} title={tip}>
        {body}
      </div>
    ) : (
      // div com papel de botão: a regra global de <button> achata o conteúdo do contador.
      <div
        role="button"
        tabIndex={0}
        className={`ofc-tile is-button${zero}${active ? ' is-active' : ''}`}
        data-ofc={tone}
        title={tip}
        aria-pressed={active}
        onClick={() => pick(k)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            pick(k);
          }
        }}
      >
        {body}
      </div>
    );
  };
  const Counters = (
    <div className="ofc-tally" role="group" aria-label="Filtrar pelo status">
      <Tile
        k={null}
        tone="total"
        label="Total de carros"
        value={totals?.totalVehicles ?? fleet.data?.meta.total ?? '—'}
        tip="Frota ativa"
      />
      <span className="ofc-tally__gap" aria-hidden />
      <Tile
        k="all"
        tone="fichas"
        label="Fichas abertas"
        value={open}
        tip="Todas as fichas abertas: mostra a lista inteira"
      />
      {OPEN.map((s) => (
        <Tile
          key={s}
          k={s}
          tone={s}
          label={OFFICE[s].counter}
          value={count(s)}
          tip={OFFICE[s].tip}
        />
      ))}
      <span className="ofc-tally__gap" aria-hidden />
      <Tile
        k="ENCERRADA"
        tone="ENCERRADA"
        label="Encerradas"
        value={count('ENCERRADA')}
        tip={OFFICE.ENCERRADA.tip}
      />
    </div>
  );

  const shown = (list: SheetRow[]) =>
    filter === 'all' ? list : list.filter((r) => r.status === filter);

  return (
    <Etapas
      rows={shown(all)}
      now={now}
      counters={Counters}
      busy={busy}
      actions={{ toValeta, start, close, release }}
    />
  );
}

/* ---------- peças comuns ---------- */

/** O status na célula cheia, como na tela da oficina; a etapa do sistema vai ao lado do SERVIÇO. */
function Status({ row }: { row: SheetRow }) {
  return (
    <span className="ofc-status" data-ofc={row.status} title={OFFICE[row.status].tip}>
      {OFFICE[row.status].label}
      {row.step && <small> · {row.step}</small>}
    </span>
  );
}

function Failure({ row, sub }: { row: SheetRow; sub?: boolean }) {
  return (
    <>
      {row.failure || '—'}
      {row.safety && (
        <span className="ofc-safe">
          <ShieldAlert size={13} aria-hidden /> Falha de segurança
        </span>
      )}
      {sub && (
        <span className="gx-sub">
          {row.workOrderCode} · {row.type}
        </span>
      )}
    </>
  );
}

/** Previsão de saída: atrasada em negrito com relógio; no prazo, texto normal. */
function Eta({ row, now }: { row: SheetRow; now: Date }) {
  if (!row.eta || row.status === 'ENCERRADA') return <span className="gx-muted">—</span>;
  return (
    <span className={`ofc-psaida ${row.eta < now ? 'is-late' : 'is-ok'}`}>
      {row.eta < now && <Clock size={14} aria-label="Atrasada" />}
      {when(row.eta, now)}
    </span>
  );
}

function PrintLink({ row, label }: { row: SheetRow; label?: boolean }) {
  return (
    <a
      href={brandHref(`/os/${row.workOrderId}/ficha`)}
      target="_blank"
      rel="noreferrer"
      className={`tp-btn tp-btn--${label ? 'secondary' : 'ghost'} tp-btn--sm${label ? '' : ' gx-icon'}`}
      title="Imprimir a ficha do mecânico"
      aria-label={`Imprimir a ficha da ${row.workOrderCode}`}
    >
      <Printer size={15} aria-hidden />
      {label && ' Ficha'}
    </a>
  );
}

/* ---------- planilha ---------- */

type SheetFilter = 'all' | 'late' | OfficeStatus;

/** Contadores de estado, na ordem da faixa; `box` é a letra da caixinha que o estado marca. */
const STATS: {
  status: OfficeStatus;
  label: string;
  count: keyof Omit<GarageSheetCounters, 'late'>;
  late: keyof GarageSheetCounters['late'] | null;
  box: OfficeBox | null;
  tip: string;
}[] = [
  { status: 'PENDENTE', label: 'Pendentes', count: 'pendente', late: 'pendente', box: null, tip: 'Ficha aberta, ninguém começou o serviço' },
  { status: 'SERVICO', label: 'Serviços', count: 'servico', late: 'servico', box: null, tip: 'Serviço andando: mecânico, inspeção e limpeza até liberar' },
  { status: 'OPERACAO', label: 'Operação', count: 'operacao', late: 'operacao', box: 'O', tip: 'Carro na rua com a ficha aberta' },
  { status: 'AGUARDANDO', label: 'Aguardando', count: 'aguardando', late: 'aguardando', box: 'A', tip: 'Peça solicitada; a ficha não está travada' },
  { status: 'BACALHAU', label: 'Bacalhau', count: 'bacalhau', late: 'bacalhau', box: 'B', tip: 'Carro parado por falta de peça' },
  { status: 'ENCERRADA', label: 'Encerradas', count: 'encerrada', late: null, box: 'L', tip: 'Carros liberados hoje' },
];

/** As quatro caixinhas: a cor é a do estado que a coluna marca. */
const BOXES: { col: 'o' | 'a' | 'b' | 'l'; box: OfficeBox; state: OfficeStatus; title: string }[] = [
  { col: 'o', box: 'O', state: 'OPERACAO', title: 'Operação: carro na rua com a ficha aberta' },
  { col: 'a', box: 'A', state: 'AGUARDANDO', title: 'Aguardando peça' },
  { col: 'b', box: 'B', state: 'BACALHAU', title: 'Bacalhau: carro parado por falta de peça' },
  { col: 'l', box: 'L', state: 'ENCERRADA', title: 'Liberação do carro' },
];

const TYPE_NAME: Record<GarageSheetRow['typeLetter'], string> = {
  C: 'Corretiva',
  P: 'Preventiva',
  L: 'Limpeza',
};
const STATUS_ORDER: OfficeStatus[] = ['PENDENTE', 'SERVICO', 'OPERACAO', 'AGUARDANDO', 'BACALHAU', 'ENCERRADA'];
const LATE_LABEL = 'Atrasadas';
/** Selo das fichas do histórico importado (nunca citar o sistema de origem). */
const HISTORY_LABEL = 'Sistema anterior';
/** Atalhos de data da Planilha: um dia ou uma janela curta, até um trimestre. */
const GARAGE_PRESETS: WidgetPeriodPreset[] = ['today', 'yesterday', 'd2', 'last7', 'last30', 'thisMonth', 'lastMonth'];
const PRESET_NAME: Partial<Record<WidgetPeriodPreset, string>> = {
  today: 'Hoje',
  yesterday: 'Ontem',
  d2: 'Anteontem',
  last7: 'Últimos 7 dias',
  last30: 'Últimos 30 dias',
  thisMonth: 'Este mês',
  lastMonth: 'Mês passado',
};

/** "09/12 22:15": a planilha mostra sempre o dia, como a ficha da oficina; de outro ano, "27/11/25 15:58". */
/**
 * Planilha compacta (notebook, ~13"): abaixo desta largura da tabela, Data/hora do evento e Início
 * viram uma célula de duas linhas, a OS vai para baixo do carro e a Liberação para baixo do status.
 * Assim a planilha cabe sem rolar de lado, com as caixinhas do mesmo tamanho.
 */
const COMPACT_BELOW = 1450;
/** Na TV a planilha completa pede mais largura (colunas e letra maiores). */
const TV_COMPACT_BELOW = 1740;
const CompactCtx = createContext(false);
const useCompact = () => useContext(CompactCtx);

const dayTime = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  const year = d.getFullYear() === new Date().getFullYear() ? '' : `/${String(d.getFullYear()).slice(2)}`;
  return `${dayMonth(d)}${year} ${hm(d)}`;
};
/** Atraso da saída: "+45min", "+2h32" e, além de um dia, "+1d 4h". */
const lateText = (min: number) => {
  if (min < 60) return `+${Math.max(1, Math.round(min))}min`;
  const h = Math.floor(min / 60);
  return h < 24 ? `+${h}h${pad(Math.round(min % 60))}` : `+${Math.floor(h / 24)}d ${h % 24}h`;
};
const statusLabel = (r: GarageSheetRow) => (r.stage ? `Serv. ${r.stage}` : OFFICE_STATUS_LABELS[r.status]);

/** Por que a caixinha não age nesta ficha: a frase que o clique mostra. */
const BOX_BLOCKED: Record<OfficeBox, string> = {
  O: 'O carro só sai para rodar com o serviço parado e antes do encerramento.',
  A: 'Esta ficha não recebe mais pedido de peça.',
  B: 'Esta ficha não recebe mais pedido de peça.',
  L: 'O carro está na rua. Desmarque a caixinha O quando ele voltar.',
};

/** O que o clique numa caixinha pede; nulo quando ela não faz nada naquela ficha. */
function boxAction(box: OfficeBox, row: GarageSheetRow): GarageAction['kind'] | null {
  if (row.status === 'ENCERRADA') return null;
  const { checked, enabled } = row.boxes[box];
  // A e B marcadas só informam as peças pedidas: abrem sempre.
  if (checked && (box === 'A' || box === 'B')) return 'part-info';
  if (!enabled) return null;
  if (box === 'O') return checked ? 'operation-off' : 'operation-on';
  if (box === 'A') return 'part';
  if (box === 'B') return 'stop-car';
  // L marcada antes da liberação (a ficha está na limpeza): o clique mostra o que falta ou libera.
  return 'release';
}

function Planilha({ tv = false }: { tv?: boolean }) {
  const carLabel = useCarLabel();
  // A TV mostra o mesmo recorte da Planilha: período, filtros de coluna, status e E8/AR9 salvos na conta.
  const key = 'garagem.planilha';
  const [filter, setFilter] = useUiState<SheetFilter>(`${key}.status`, 'all');
  const [filtersOpen, setFiltersOpen] = useUiState<boolean>(`${key}.filtrosAbertos`, false);
  const [action, setAction] = useState<GarageAction | null>(null);
  // A linha aberta mostra os serviços da ficha (uma por vez).
  const [openRow, setOpenRow] = useState<string | null>(null);

  // Hoje é a garagem de agora (a mesma consulta da visão por etapa); outra data ou período
  // traz as fichas que estiveram na garagem naqueles dias. Fica salvo na conta, e a TV segue o mesmo.
  const [savedPeriod, savePeriod] = useUiState<WidgetPeriod>('garagem.planilha.periodo', { preset: 'today' });
  // O período escolhido vale só no dia em que foi escolhido: no dia seguinte a tela (e a TV)
  // abre de novo na garagem de agora, e nenhum carro da fila some por um período esquecido.
  const [periodDay, setPeriodDay] = useUiState<string | null>('garagem.planilha.periodoDia', null);
  const period: WidgetPeriod = savedPeriod.preset === 'today' || periodDay === todayIso() ? savedPeriod : { preset: 'today' };
  const setPeriod = (p: WidgetPeriod) => {
    savePeriod(p);
    setPeriodDay(todayIso());
  };
  const range = resolveWidgetPeriod(period);
  const live = range.from === range.to && range.to === todayIso();
  // Num período passado, as fichas abertas agora que ficaram de fora dele (a fila de hoje, por exemplo).
  const now = useQuery({
    queryKey: ['garage', 'sheet'],
    queryFn: () => api.get<GarageSheetData>('/garage/sheet'),
    enabled: !live,
    refetchInterval: 60_000,
  });
  const sheet = useQuery({
    queryKey: live ? ['garage', 'sheet'] : ['garage', 'sheet', range.from, range.to],
    queryFn: () =>
      api.get<GarageSheetData>(live ? '/garage/sheet' : `/garage/sheet?from=${range.from}&to=${range.to}`),
    refetchInterval: live ? 20_000 : 60_000,
    placeholderData: (prev) => prev,
  });

  // Mais antiga primeiro; as encerradas no fim, a mais recente em cima.
  const all = useMemo(
    () =>
      [...(sheet.data?.rows ?? [])].sort((a, b) => {
        // Histórico importado no fim, da abertura mais recente para a mais antiga.
        const hist = Number(!!a.historical) - Number(!!b.historical);
        if (hist) return hist;
        if (a.historical) return b.enteredAt.localeCompare(a.enteredAt);
        // Carro na rua com a ficha aberta (aguarda atuação) desce para o grupo próprio, no fim:
        // a oficina ainda não está tratando o carro.
        const street = Number(a.status === 'OPERACAO') - Number(b.status === 'OPERACAO');
        if (street) return street;
        const closed = Number(a.status === 'ENCERRADA') - Number(b.status === 'ENCERRADA');
        if (closed) return closed;
        if (a.status === 'ENCERRADA') return (b.releasedAt ?? '').localeCompare(a.releasedAt ?? '');
        return a.enteredAt.localeCompare(b.enteredAt);
      }),
    [sheet.data],
  );
  const byStatus = useMemo(
    () =>
      filter === 'all'
        ? all
        : filter === 'late'
          ? all.filter((r) => r.lateMinutes !== null)
          : all.filter((r) => r.status === filter && !r.historical),
    [all, filter],
  );

  // Largura real da tabela: no notebook (ou com a tela estreita) a planilha fica compacta.
  // Medida quando a tabela monta (ela só aparece depois de a planilha carregar).
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    // Vale também na TV estreita (1280 px): as 16 colunas não cabem e o defeito ficava sem largura.
    // Na TV as colunas fixas somam 1432 px (letra maior): abaixo de 1740 px o defeito teria menos de
    // 300 px (em 1600x900 tinha 124 px e a linha passava de 170 px de altura).
    if (!scrollEl) return;
    const measure = () => setCompact(scrollEl.clientWidth < (tv ? TV_COMPACT_BELOW : COMPACT_BELOW));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(scrollEl);
    return () => ro.disconnect();
  }, [scrollEl, tv]);
  // Uma coluna por <th>, na ordem da tabela.
  const cols: FilterCol<GarageSheetRow>[] = [
    { key: 'car', kind: 'text', label: 'carro', get: (r) => `${carLabel(r.vehicleCode)} ${r.vehicleCode}${compact ? ` ${r.workOrderCode}` : ''}`, placeholder: compact ? 'Nº ou OS' : 'Nº' },
    { key: 'in', kind: 'date', label: 'abertura', get: (r) => r.openedAt },
    { key: 'os', kind: 'text', label: 'ficha', get: (r) => r.workOrderCode, placeholder: 'Nº da OS' },
    { key: 'type', kind: 'select', label: 'tipo', get: (r) => r.typeLetter, options: ['C', 'P', 'L'], all: 'T' },
    { key: 'fail', kind: 'text', label: 'defeito alegado', get: (r) => `${r.failure.title} ${r.failure.detail ?? ''}`, placeholder: 'Buscar defeito' },
    { key: 'start', kind: 'date', label: 'início do serviço', get: (r) => r.startedAt },
    { key: 'eta', kind: 'select', label: 'previsão de saída', get: (r) => (r.lateMinutes !== null ? LATE_LABEL : null), options: [LATE_LABEL], all: 'Todas' },
    { key: 'mech', kind: 'text', label: 'mecânico', get: (r) => r.mechanics.join(' '), placeholder: 'Apelido' },
    { key: 'prog', kind: 'none' },
    {
      key: 'status',
      kind: 'select',
      label: 'status',
      get: (r) => (r.historical ? HISTORY_LABEL : OFFICE_STATUS_LABELS[r.status]),
      options: [...STATUS_ORDER.map((s) => OFFICE_STATUS_LABELS[s]), ...(live ? [] : [HISTORY_LABEL])],
      multi: true,
      renamed: { 'Sistema legado': HISTORY_LABEL },
    },
    { key: 'o', kind: 'none' },
    { key: 'a', kind: 'none' },
    { key: 'b', kind: 'none' },
    { key: 'l', kind: 'none' },
    { key: 'lib', kind: 'date', label: 'liberação', get: (r) => r.releasedAt },
    { key: 'print', kind: 'none' },
  ];
  const filters = useTableFilters(key, byStatus, cols, { car: (r) => r.vehicleCode });
  // Data escolhida no filtro da coluna (entrada ou liberação) fora do período da tela: a planilha
  // passa a buscar aquele dia, senão o filtro só acharia as fichas de hoje. Vale também para o filtro salvo na conta.
  // "De" sem "até" vai até hoje; "até" sem "de" é aquele dia. Mais de 93 dias: fica o trecho final.
  const dateKeys = ['in', 'start', 'lib'].map((k) => [filters.values[`${k}.from`] ?? '', filters.values[`${k}.to`] ?? ''] as const);
  const dateSig = dateKeys.map(([f, t]) => `${f}|${t}`).join(',');
  useEffect(() => {
    const spans = dateKeys
      .filter(([f, t]) => f || t)
      .map(([f, t]) => {
        const hi = (t || todayIso()).slice(0, 10);
        return [(f || hi).slice(0, 10), hi] as const;
      });
    if (!spans.length) return;
    const lo = spans.map((s) => s[0]).sort()[0]!;
    const hi = spans.map((s) => s[1]).sort().reverse()[0]!;
    if (lo >= range.from && hi <= range.to) return;
    const from = consumptionSpanDays(lo, hi) > GARAGE_PERIOD_MAX_DAYS ? shiftDays(hi, -(GARAGE_PERIOD_MAX_DAYS - 1)) : lo;
    setPeriod(from === todayIso() && hi === todayIso() ? { preset: 'today' } : { preset: 'custom', from, to: hi });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateSig]);
  const pager = usePager(key, filters.rows.length, `${filter}|${filters.resetKey}`);
  // TV: as páginas saem da altura real de cada linha (o texto quebra), medida na tabela escondida.
  // O título do grupo "Na rua" também ocupa altura, no topo de toda página que começa dentro dele.
  const tvBox = useRef<HTMLDivElement>(null);
  const tvProbe = useRef<HTMLDivElement>(null);
  const tvPages = useTvPages({
    enabled: tv,
    box: tvBox,
    probe: tvProbe,
    count: filters.rows.length,
    inGroup: filters.rows.map(inStreetGroup),
  });
  const page = tv ? tvPages.slice(filters.rows) : pager.slice([...filters.rows]);

  if (sheet.isPending) return <BrandLoader size={44} label="Carregando a garagem" />;
  if (!sheet.data)
    return (
      <section className="tp-card">
        <QueryError message="Não foi possível carregar a garagem." onRetry={() => void sheet.refetch()} busy={sheet.isFetching} />
      </section>
    );

  const counters = sheet.data.counters;
  // TV: os filtros de coluna que vêm da Planilha, por extenso, para quem olha saber que a lista está recortada.
  const tvFilterText = tv
    ? cols
        .flatMap((c) => {
          if (c.kind === 'none') return [];
          if (c.kind === 'date') {
            const f = filters.values[`${c.key}.from`];
            const t = filters.values[`${c.key}.to`];
            if (f && t) return [`${c.label} ${stampLabel(f)} – ${stampLabel(t)}`];
            return f ? [`${c.label} desde ${stampLabel(f)}`] : t ? [`${c.label} até ${stampLabel(t)}`] : [];
          }
          const v = filters.values[c.key];
          return v ? [`${c.label} ${v.split('|').join(', ')}`] : [];
        })
        .concat(filters.fleet?.label ? [`recorte ${filters.fleet.label}`] : [])
        .join(' · ')
    : '';
  // Nome do período na barra: o do atalho ("Ontem", "Últimos 7 dias") ou as datas, nunca "Últimos 6 dias".
  const periodName = PRESET_NAME[period.preset] ?? (range.from === range.to ? `Dia ${rangeLabel(range.from, range.to)}` : rangeLabel(range.from, range.to));
  // Resumo só quando a resposta é do período pedido (na troca, a anterior fica sob o véu).
  const summary = live || sheet.isPlaceholderData ? null : (sheet.data.period ?? null);
  const shownIds = !live && now.data ? new Set(sheet.data.rows.map((r) => r.workOrderId)) : null;
  const outside = shownIds && now.data ? now.data.rows.filter((r) => !r.historical && r.status !== 'ENCERRADA' && !shownIds.has(r.workOrderId)).length : 0;
  const pick = (key: SheetFilter) => setFilter(filter === key || key === 'all' ? 'all' : key);
  // Como nas outras tabelas: o botão abre e fecha a linha; filtro ligado aparece como "N de M · Limpar filtros".
  const columnFilters = Object.keys(filters.values).some((k) => k !== '_lote' && k !== '_recorte');
  const showFilters = filtersOpen;
  const lateWord = (n: number) => `${n} ${n === 1 ? 'atrasada' : 'atrasadas'}`;

  const attentionAll: { key: SheetFilter; n: number; text: string }[] = [
    { key: 'late', n: counters.late.total, text: 'com saída atrasada' },
    { key: 'BACALHAU', n: counters.bacalhau, text: counters.bacalhau === 1 ? 'parado por peça' : 'parados por peça' },
    { key: 'PENDENTE', n: counters.pendente, text: counters.pendente === 1 ? 'pendente de início' : 'pendentes de início' },
    { key: 'OPERACAO', n: counters.operacao, text: 'na rua' },
  ];
  // Só entra o que pede ação: item com zero é ruído (salvo o filtro ligado, para poder desligar).
  const attention = attentionAll.filter((a) => a.n > 0 || filter === a.key);

  return (
    <>
      <SheetCard tv={tv} style={tv ? tvPages.style : undefined}>
        <div className="gs-stats" role="group" aria-label="Filtrar pelo status">
          <div className="gs-stat" title="Frota ativa">
            <span className="gs-stat__cap">Total de carros</span>
            <span className="gs-stat__row">
              <b className="gs-stat__n">{counters.totalVehicles}</b>
            </span>
          </div>
          <button
            type="button"
            className="gs-stat"
            aria-pressed={false}
            title="Todas as fichas: mostra a lista inteira"
            onClick={() => pick('all')}
          >
            <span className="gs-stat__cap">Fichas abertas</span>
            <span className="gs-stat__row">
              <b className="gs-stat__n">{counters.open}</b>
              {counters.late.total > 0 && <span className="gs-stat__x">{lateWord(counters.late.total)}</span>}
            </span>
          </button>
          {STATS.map((s) => {
            const active = filter === s.status;
            const late = s.late ? counters.late[s.late] : 0;
            return (
              <button
                key={s.status}
                type="button"
                className={`gs-stat${active ? ' is-active' : ''}`}
                data-s={s.status}
                aria-pressed={active}
                title={s.tip}
                onClick={() => pick(s.status)}
              >
                <span className="gs-stat__cap">
                  {s.box ? <i className="gs-key">{s.box}</i> : <i className="gs-dot" />}
                  {s.label}
                </span>
                <span className="gs-stat__row">
                  <b className="gs-stat__n">{counters[s.count]}</b>
                  {active ? (
                    <span className="gs-stat__clear">
                      <X size={12} strokeWidth={2.6} aria-hidden />
                      Limpar filtro
                    </span>
                  ) : (
                    late > 0 && <span className="gs-stat__x">{lateWord(late)}</span>
                  )}
                </span>
              </button>
            );
          })}
        </div>

        <div className="gs-bar">
          {!live ? (
            <div className="gs-attn" role="group" aria-label="Resumo do período">
              <span className="gs-attn__k">
                {periodName}
              </span>
              {!summary ? (
                <span className="tp-muted">Carregando</span>
              ) : (
              <>
              {/* Período só com histórico: os zeros do sistema seriam ruído. */}
              {(summary.total > 0 || summary.historical === 0) && (
              <>
              <span className="gs-sum">
                <b>{summary.total}</b> {summary.total === 1 ? 'ficha' : 'fichas'} na garagem
              </span>
              <span className="gs-sum">
                <b>{summary.entered}</b> {summary.entered === 1 ? 'entrou' : 'entraram'}
              </span>
              <span className="gs-sum">
                <b>{summary.released}</b> {summary.released === 1 ? 'liberada' : 'liberadas'}
              </span>
              <span className="gs-sum" title="O status de cada ficha na tabela é o de agora">
                <b>{summary.stillOpen}</b> {summary.stillOpen === 1 ? 'segue aberta' : 'seguem abertas'} hoje
              </span>
              </>
              )}
              {outside > 0 && (
                <span className="gs-sum gs-outside" title="Fichas abertas agora que não entraram na garagem neste período">
                  <b>{outside}</b> {outside === 1 ? 'aberta agora fica' : 'abertas agora ficam'} fora deste período
                </span>
              )}
              {summary.historical > 0 && (
                <span
                  className="gs-sum"
                  title={
                    summary.historicalListed
                      ? 'Fichas do sistema anterior abertas no período: só consulta, no fim da tabela'
                      : `São muitas para listar: escolha até ${GARAGE_HISTORY_LIST_MAX_DAYS} dias para ver ficha a ficha`
                  }
                >
                  <b>{summary.historical.toLocaleString('pt-BR')}</b> {summary.historical === 1 ? 'ficha' : 'fichas'} do sistema anterior
                  {!summary.historicalListed && (
                    <span className="gs-muted"> (lista até {GARAGE_HISTORY_LIST_MAX_DAYS} dias)</span>
                  )}
                </span>
              )}
              {!tv && (
                <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm gs-backnow" onClick={() => { setOpenRow(null); setPeriod({ preset: 'today' }); }}>
                  Ver a garagem de agora
                </button>
              )}
              </>
              )}
            </div>
          ) : (
          <div className="gs-attn" role="group" aria-label="Atenção agora">
            <span className="gs-attn__k">Atenção agora</span>
            {attention.length === 0 && <span className="tp-muted">Nada pedindo atenção.</span>}
            {attention.map((a) => {
              const active = filter === a.key && a.key === 'late';
              return (
                <button
                  key={a.key}
                  type="button"
                  className={`gs-attn__i${active ? ' is-active' : ''}`}
                  data-s={a.key}
                  aria-pressed={filter === a.key}
                  onClick={() => pick(a.key)}
                >
                  <i className="gs-dot" />
                  <span>
                    <b>{a.n}</b> {a.text}
                  </span>
                </button>
              );
            })}
          </div>
          )}
          {!tv && (
          <div className="gs-tools">
            <WidgetPeriodPicker
              value={period}
              label={periodName}
              className="gs-period"
              onChange={(p) => {
                setOpenRow(null);
                setPeriod(p);
              }}
              presetIds={GARAGE_PRESETS}
              maxDays={GARAGE_PERIOD_MAX_DAYS}
              tooLong={`No máximo ${GARAGE_PERIOD_MAX_DAYS} dias (um trimestre) por consulta.`}
              noCompare
              title="Ver a garagem em outra data ou período"
            />
            {filters.fleet && <FleetGroupFilter value={filters.fleet.group} onChange={filters.fleet.set} />}
            {columnFilters && (
              <>
                <span className="tp-muted">
                  {filters.rows.length.toLocaleString('pt-BR')} de {filters.total.toLocaleString('pt-BR')}
                </span>
                <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={filters.clear}>
                  <X size={14} aria-hidden /> Limpar filtros
                </button>
              </>
            )}
            <button
              type="button"
              className={`tp-btn tp-btn--ghost tp-btn--sm gs-filterbtn${showFilters ? ' is-open' : ''}`}
              aria-expanded={showFilters}
              onClick={() => setFiltersOpen(!showFilters)}
              title={showFilters ? 'Esconder a linha de filtros' : 'Filtrar por coluna'}
            >
              <FilterIcon size={15} aria-hidden />
              <span>Filtros</span>
            </button>
          </div>
          )}
        </div>

        <RefreshVeil active={sheet.isPlaceholderData} delay={0}>
        <CompactCtx.Provider value={compact}>
        {/* TV: a mesma tabela com todas as linhas, escondida, só para medir a altura de cada uma. */}
        {tv && (
          <div ref={tvProbe} className="gs-tvprobe" aria-hidden>
            {table(filters.rows)}
          </div>
        )}
        <div
          ref={(el) => {
            tvBox.current = el;
            if (el !== scrollEl) setScrollEl(el);
          }}
          className={`gs-scroll${page.length >= 17 ? ' is-full' : ''}`}
        >
          {table(page)}
        </div>
        </CompactCtx.Provider>
        </RefreshVeil>

        {tv ? (
          <div className="gs-foot gs-foot--tv">
            <span>
              <b>{filters.rows.length}</b> {filters.rows.length === 1 ? 'ficha' : 'fichas'}
              {tvFilterText && <span className="gs-foot__filters"> · filtrado na Planilha: {tvFilterText}</span>}
            </span>
          </div>
        ) : (
          <SheetFoot pager={pager} />
        )}
      </SheetCard>

      {!tv && <GaragePanels action={action} onClose={() => setAction(null)} onSwitch={(kind) => setAction((a) => (a ? { ...a, kind, taskId: undefined, scope: undefined } : a))} />}
    </>
  );

  function table(list: readonly GarageSheetRow[]) {
    return (
          <table className={`tp-table gs-table${compact ? ' is-compact' : ''}`}>
            {compact ? (
              <colgroup>
                <col style={{ width: 112 }} />
                <col style={{ width: 100 }} />
                <col style={{ width: 34 }} />
                <col />
                <col style={{ width: 92 }} />
                <col style={{ width: 100 }} />
                <col style={{ width: 146 }} />
                <col style={{ width: 38 }} />
                <col style={{ width: 38 }} />
                <col style={{ width: 38 }} />
                <col style={{ width: 38 }} />
                <col style={{ width: 44 }} />
              </colgroup>
            ) : (
            <colgroup>
              {/* Compacta para caber sem rolagem a partir de ~1600 px; o Defeito alegado fica com o que sobra. */}
              <col style={{ width: tv ? 96 : 104 }} />
              <col style={{ width: tv ? 176 : 160 }} />
              <col style={{ width: 128 }} />
              <col style={{ width: 40 }} />
              <col />
              <col style={{ width: tv ? 112 : 108 }} />
              <col style={{ width: tv ? 200 : 172 }} />
              <col style={{ width: tv ? 120 : 200 }} />
              <col style={{ width: 112 }} />
              <col style={{ width: 152 }} />
              <col style={{ width: 46 }} />
              <col style={{ width: 42 }} />
              <col style={{ width: 42 }} />
              <col style={{ width: 46 }} />
              <col style={{ width: tv ? 112 : 108 }} />
              <col style={{ width: tv ? 8 : 60 }} />
            </colgroup>
            )}
            <thead>
              <tr>
                <th>{compact ? 'Carro / OS' : 'Carro'}</th>
                <th title={compact ? 'Data / hora do evento e início do serviço' : undefined}>{compact ? 'Evento / início' : 'Data / hora do evento'}</th>
                {!compact && <th>Ficha / OS</th>}
                <th className="gs-t" title="Tipo: C corretiva, P preventiva, L limpeza">
                  T
                </th>
                <th>Defeito alegado</th>
                {!compact && <th title="Início do serviço">Início</th>}
                <th>Prev. saída</th>
                <th>Mecânico</th>
                {!compact && <th title="Serviços da ficha: concluídos (verde), em execução (azul) e a fazer (cinza)">Serviços</th>}
                <th title={compact ? 'Status e, embaixo, os serviços da ficha' : undefined}>{compact ? 'Status / serviços' : 'Status'}</th>
                {BOXES.map((b) => (
                  <th key={b.col} className="gs-cb" data-col={b.col} title={b.title}>
                    {b.box}
                  </th>
                ))}
                {!compact && <th>Liberação</th>}
                <th className="gs-print">{tv ? '' : 'Ficha'}</th>
              </tr>
              {showFilters && !tv && <SheetFilterRow filters={filters} />}
            </thead>
            <tbody>
              {list.map((r, i) => (
                <Fragment key={r.workOrderId}>
                  {/* Os carros na rua com a ficha aberta ficam num grupo próprio, com título. */}
                  {inStreetGroup(r) && (i === 0 || !inStreetGroup(list[i - 1]!)) && (
                    <tr className="gs-group">
                      <td colSpan={compact ? 12 : 16}>
                        Na rua com ficha aberta <span>aguardam atuação da oficina</span>
                      </td>
                    </tr>
                  )}
                  <SheetLine
                    row={r}
                    readOnly={tv}
                    open={!tv && openRow === r.workOrderId}
                    onToggle={() => setOpenRow(openRow === r.workOrderId ? null : r.workOrderId)}
                    onAction={(kind, taskId, scope) => setAction({ kind, row: r, taskId, scope })}
                  />
                </Fragment>
              ))}
              <FilterEmpty filters={filters} colSpan={compact ? 12 : 16}>
                Nenhuma ficha com esses filtros.
              </FilterEmpty>
              {byStatus.length === 0 && (
                <tr>
                  <td colSpan={compact ? 12 : 16} className="gs-empty">
                    {/* Modo TV: desenho aprovado, a frase simples de sempre (sem dica de barra nem contador, que a TV não tem). */}
                    {tv ? (
                      all.length === 0
                        ? live
                          ? 'Nenhuma ficha aberta na garagem.'
                          : 'Sem dados para este período.'
                        : live
                          ? 'Nenhuma ficha nesta situação agora.'
                          : 'Nenhuma ficha nesta situação no período.'
                    ) : all.length === 0 ? (
                      live ? (
                        <EmptyState title="Nenhuma ficha aberta na garagem" hint="A ficha aparece aqui quando a OS do carro é aberta." />
                      ) : (
                        <EmptyState title="Sem dados para este período" hint="Escolha outra data ou período na barra acima." />
                      )
                    ) : (
                      <EmptyState
                        title={live ? 'Nenhuma ficha nesta situação agora' : 'Nenhuma ficha nesta situação no período'}
                        hint="Limpe o filtro no contador para ver todas as fichas."
                      />
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
    );
  }
}

/** Uma ficha: os dados, o selo, as quatro caixinhas e a impressão. */
function SheetLine({
  row: r,
  open,
  onToggle,
  onAction,
  readOnly = false,
}: {
  row: GarageSheetRow;
  /** TV: só mostra. Caixinhas marcadas sem clique, sem "Iniciar serviço", sem abrir a linha. */
  readOnly?: boolean;
  open: boolean;
  onToggle: () => void;
  onAction: (kind: GarageAction['kind'], taskId?: string, scope?: GarageAction['scope']) => void;
}) {
  const compact = useCompact();
  const repeats = useRepeatsByVehicle();
  if (r.historical) return <HistoryLine row={r} open={open} onToggle={onToggle} />;
  const closed = r.status === 'ENCERRADA';
  const detail = r.failure.detail;
  // Avisos da linha (segurança, reincidência, peça a retirar): numa linha própria acima do defeito.
  const chains = !closed && !readOnly ? repeats.get(r.vehicleId) : undefined;
  const toWithdraw = !readOnly && !closed ? (r.toWithdraw ?? 0) : 0;
  const hasFlags = !readOnly && (r.isSafety || !!chains?.length || toWithdraw > 0);
  const failTitle = `${r.isSafety ? 'Falha de segurança: ' : ''}${r.failure.title}${detail ? ` · ${detail}` : ''}`;
  // A API diz quando a ficha se inicia daqui: pendente, retrabalho e peça pedida sem ninguém no serviço.
  const start = !readOnly && r.nextStep === 'START';
  // No retrabalho o botão ocupa o lugar do nome: quem estava no serviço vai na dica do botão.
  const lastMechanic = r.suggestedTechnician?.name.trim().split(/\s+/)[0];
  // Serviço pendente se inicia pela lista enquanto a ficha está na garagem e antes do encerramento.
  const pendingTasks = r.tasks.filter((t) => t.status === 'PENDING');
  const canStartTasks = !closed && r.status !== 'OPERACAO' && r.boxes.A.enabled;
  // Corretiva e preventiva encaixada têm cada uma o seu mecânico: um botão para cada.
  const ownPending = pendingTasks.filter((t) => !t.workOrderCode);
  const prevPending = pendingTasks.filter((t) => !!t.workOrderCode);
  // A linha pede primeiro o serviço da ficha; a preventiva vem depois, no botão dela.
  const startPrev = !readOnly && canStartTasks && prevPending.length > 0 && ownPending.length === 0;
  const startScope: GarageAction['scope'] = ownPending.length > 0 && prevPending.length > 0 ? 'own' : undefined;
  return (
    <>
    <tr
      data-s={r.status}
      className={`gs-line${open ? ' is-open' : ''}`}
      tabIndex={0}
      aria-expanded={open}
      title={open ? 'Fechar os serviços da ficha' : 'Ver os serviços da ficha'}
      // O clique na linha abre os serviços; botões, caixinhas e links seguem com a própria ação.
      onClick={(e) => {
        if (readOnly || (e.target as HTMLElement).closest('button, a, input, select')) return;
        onToggle();
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' || e.target !== e.currentTarget) return;
        onToggle();
      }}
    >
      <td className="gs-car">
        <span className="gs-car__in">
          {!readOnly && <RowToggle open={open} onToggle={onToggle} what="os serviços da ficha" />}
          <span className="gs-car__id">
            <CarCode code={r.vehicleCode} />
            {/* Compacta: a OS embaixo do carro, no lugar da coluna própria. */}
            {compact && (
              <Link className="gs-os gs-car__os" to={`/os/${r.workOrderId}`}>
                {r.workOrderCode}
              </Link>
            )}
          </span>
        </span>
      </td>
      <td className="gs-num">
        {compact ? (
          <span className="gs-two" title={`Evento ${dayTime(r.openedAt)}${r.startedAt ? ` · início ${dayTime(r.startedAt)}` : ''}`}>
            <span>{dayTime(r.openedAt)}</span>
            <span className="gs-two__sub">{r.startedAt ? `início ${dayTime(r.startedAt)}` : 'sem início'}</span>
          </span>
        ) : (
          dayTime(r.openedAt)
        )}
      </td>
      {!compact && (
        <td className="gs-num">
          <Link className="gs-os" to={`/os/${r.workOrderId}`}>
            {r.workOrderCode}
          </Link>
        </td>
      )}
      <td className="gs-t">
        <span className="gs-type" title={TYPE_NAME[r.typeLetter]}>
          {r.typeLetter}
        </span>
      </td>
      <td className="gs-fail">
        {hasFlags && (
          <span className="gs-fail__flags">
            {r.isSafety && <ShieldAlert className="gs-fail__safe" size={14} aria-label="Falha de segurança" />}
            {/* A mesma falha voltando no carro. Na TV a coluna da falha é estreita: lá o selo não entra. */}
            <RepeatChip chains={chains} />
            {/* Peça com saldo esperando o recebimento: o Líder confirma daqui, sem ir à OS. */}
            {toWithdraw > 0 && (
              <button
                type="button"
                className="gs-withdraw"
                onClick={() => onAction('receive-part')}
                title={`${toWithdraw === 1 ? '1 peça a retirar' : `${toWithdraw} peças a retirar`}: o mecânico retirou no Almoxarifado? Confirme o recebimento`}
                aria-label={`${toWithdraw === 1 ? '1 peça a retirar' : `${toWithdraw} peças a retirar`}: confirmar o recebimento`}
              >
                <PackageCheck size={14} aria-hidden />
                {toWithdraw}
              </button>
            )}
          </span>
        )}
        <span title={failTitle}>
          {/* TV (só leitura): o escudo segue na frase, como sempre foi. */}
          {readOnly && r.isSafety && <ShieldAlert className="gs-fail__safe" size={14} aria-label="Falha de segurança" />}
          <b>{r.failure.title}</b>
          {detail ? ` · ${detail}` : ''}
        </span>
      </td>
      {!compact && <td className="gs-num gs-began">{dayTime(r.startedAt)}</td>}
      <td className="gs-num">
        {r.eta && (
          <span className={`gs-eta${r.lateMinutes !== null ? ' is-late' : ''}`}>
            <span className="gs-eta__d">{dayTime(r.eta)}</span>
            {r.lateMinutes !== null && (
              <span className="gs-eta__late" title="Saída atrasada">
                <Clock size={14} strokeWidth={2.2} aria-hidden />
                {lateText(r.lateMinutes)}
              </span>
            )}
          </span>
        )}
      </td>
      <td className={`gs-mech${start || startPrev ? ' gs-hasbtn' : ''}`}>
        {startPrev ? (
          <span className="gs-mech__pv">
            {r.mechanics.length > 0 && <span className="gs-mech__t" title={r.mechanics.join(', ')}>{r.mechanics.join(', ')}</span>}
            <button
              type="button"
              className="tp-btn tp-btn--ghost tp-btn--sm gs-start"
              aria-label="Iniciar preventiva"
              title={`Iniciar preventiva: escolher o mecânico da preventiva encaixada (${prevPending.length === 1 ? '1 serviço' : `${prevPending.length} serviços`}) e iniciar`}
              onClick={() => onAction('start', undefined, 'prev')}
            >
              <Play size={13} fill="currentColor" aria-hidden />
              <span>Preventiva</span>
            </button>
          </span>
        ) : start ? (
          <button
            type="button"
            className="tp-btn tp-btn--ghost tp-btn--sm gs-start"
            title={`Escolher o mecânico e iniciar o serviço${lastMechanic ? ` · último no serviço: ${lastMechanic}` : ''}`}
            onClick={() => onAction('start', undefined, startScope)}
          >
            <Play size={13} fill="currentColor" aria-hidden />
            <span>{compact ? 'Iniciar' : 'Iniciar serviço'}</span>
          </button>
        ) : r.status === 'OPERACAO' ? null : (
          <span className="gs-mech__t" title={r.mechanics.join(', ')}>{r.mechanics.join(', ')}</span>
        )}
      </td>
      {!compact && (
        <td className="gs-prog">
          <TaskProgress tasks={r.tasks} />
        </td>
      )}
      <td className="gs-st">
        {/* gs-st__in só existe para a TV estreita pôr o selo e a barra lado a lado; fora dela não muda nada. */}
        <span className="gs-st__in">
        <span className="gs-status" data-s={r.status} title={r.stage ? `Serviço · ${r.stage}` : undefined}>
          {statusLabel(r)}
        </span>
        {/* Compacta: as tarefas e a liberação embaixo do status, no lugar das colunas próprias. */}
        {compact && (
          <span className="gs-st__prog">
            <TaskProgress tasks={r.tasks} />
          </span>
        )}
        {compact && r.releasedAt && <span className="gs-two__sub gs-st__lib">liberada {dayTime(r.releasedAt)}</span>}
        </span>
      </td>
      {BOXES.map((b) => {
        const on = r.boxes[b.box].checked;
        const kind = boxAction(b.box, r);
        const off = closed && !on;
        const next = !on && b.box === 'L' && r.nextStep === 'RELEASE';
        return (
          <td key={b.col} className="gs-cb" data-col={b.col}>
            <button
              type="button"
              className={`gs-box${on ? ' is-on' : ''}${next ? ' is-next' : ''}${off ? ' is-closed' : ''}`}
              data-s={b.state}
              aria-pressed={on}
              aria-label={`${b.title}${on ? ' (marcada)' : ''}`}
              title={b.title}
              disabled={closed || readOnly}
              aria-disabled={!kind}
              onClick={() => (kind ? onAction(kind) : toast.info(BOX_BLOCKED[b.box]))}
            >
              {/* Caixa de marcar, como na tela da oficina: vazia, ou com o X quando marcada. A letra fica no cabeçalho. */}
              {on && <X size={18} strokeWidth={3.2} aria-hidden />}
            </button>
          </td>
        );
      })}
      {!compact && <td className="gs-num gs-lib">{dayTime(r.releasedAt)}</td>}
      <td className="gs-print">
        {!readOnly && (
        <a
          className="gs-icon"
          href={brandHref(`/os/${r.workOrderId}/ficha`)}
          target="_blank"
          rel="noreferrer"
          title="Imprimir a ficha"
          aria-label={`Imprimir a ficha da ${r.workOrderCode}`}
        >
          <Printer size={16} aria-hidden />
        </a>
        )}
      </td>
    </tr>
    {open && (
      <tr className="gs-detail">
        <td colSpan={compact ? 12 : 16}>
          <div className="gs-tasks">
            <div className="gs-tasks__head">
              <span className="gs-tasks__k">
                Serviços da ficha <b>{r.tasks.length}</b>
              </span>
              {canStartTasks && ownPending.length > 0 && prevPending.length > 0 ? (
                <>
                  <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => onAction('start', undefined, 'own')}>
                    <Play size={14} fill="currentColor" aria-hidden />
                    {ownPending.length === 1 ? 'Iniciar serviço' : `Iniciar serviços (${ownPending.length})`}
                  </button>
                  <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => onAction('start', undefined, 'prev')}>
                    <Play size={14} fill="currentColor" aria-hidden />
                    Iniciar preventiva ({prevPending.length})
                  </button>
                </>
              ) : (
                canStartTasks &&
                pendingTasks.length > 1 && (
                  <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => onAction('start', undefined, prevPending.length > 0 ? 'prev' : undefined)}>
                    <Play size={14} fill="currentColor" aria-hidden />
                    {prevPending.length > 0 ? `Iniciar preventiva (${prevPending.length})` : `Iniciar pendentes (${pendingTasks.length})`}
                  </button>
                )
              )}
              <CollapseButton onClick={onToggle} />
            </div>
            {r.tasks.length === 0 ? (
              <span className="gs-muted">Nenhum serviço registrado nesta ficha ainda.</span>
            ) : (
              <ul className="gs-tasks__list">
                {r.tasks.map((t) => (
                  <li key={t.id} className="gs-task">
                    <span className="gs-task__code">{t.code}</span>
                    <span className="gs-task__text" title={`${t.workOrderCode ? `Preventiva encaixada (${t.workOrderCode}) · ` : ''}${taskText(t.description, r)}`}>
                      {t.workOrderCode && <b className="gs-task__pv">Preventiva · </b>}
                      {taskText(t.description, r)}
                    </span>
                    <span className={`gs-task__who${t.technicianName ? ' is-set' : ''}`}>
                      <span className="gs-task__names" title={t.technicianName ?? undefined}>{t.technicianName ?? 'Sem mecânico'}</span>
                      {/* Mecânicos do serviço: adiciona, tira e substitui, até a conclusão (também em execução). */}
                      {!closed && !readOnly && !SETTLED.has(t.status) && (
                        <button
                          type="button"
                          className="gs-task__mech"
                          onClick={() => onAction('mechanics', t.id)}
                          title={`Mecânicos do serviço ${t.code}`}
                          aria-label={`Mecânicos do serviço ${t.code}`}
                        >
                          <UserPlus size={15} aria-hidden />
                        </button>
                      )}
                    </span>
                    <span className="gs-task__state">
                      <span className={`tp-badge ${taskStatusTone(t.status)}`}>{t.isRework ? 'Retrabalho' : TASK_STATUS_LABELS[t.status]}</span>
                      {t.approvedBy && (
                        <span className="gs-task__by" title={`Aprovado na inspeção por ${t.approvedBy}`}>
                          por <b>{t.approvedBy}</b>
                        </span>
                      )}
                    </span>
                    <span className="gs-task__act">
                      {canStartTasks && t.status === 'PENDING' && (
                        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => onAction('start', t.id)} title={`Iniciar o serviço ${t.code}`}>
                          <Play size={14} fill="currentColor" aria-hidden />
                          Iniciar
                        </button>
                      )}
                      {!closed && !readOnly && t.status === 'IN_PROGRESS' && (
                        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => onAction('finish-task', t.id)} title={`Concluir o serviço ${t.code} (o mecânico avisou que terminou)`}>
                          <Check size={14} strokeWidth={2.6} aria-hidden />
                          Concluir
                        </button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </td>
      </tr>
    )}
    </>
  );
}

/** Linha de filtros da planilha: os mesmos filtros de toda tabela, com o campo na medida de cada coluna. */
function SheetFilterRow({ filters }: { filters: TableFilters<GarageSheetRow> }) {
  const { cols, values, set } = filters;
  const compact = useCompact();
  // Compacta: sem as colunas da OS (o filtro do carro acha a OS), do início e da liberação.
  const shown = compact ? cols.filter((c) => c.key !== 'os' && c.key !== 'start' && c.key !== 'lib' && c.key !== 'prog') : cols;
  return (
    <tr className="gs-frow">
      {shown.map((col) => {
        if (col.kind === 'none') {
          // Limpar fica só no "Limpar filtros" da barra: aqui, embaixo de Ficha, parecia limpar a ficha.
          if (col.key === 'print') return <th key={col.key} className="gs-print" aria-hidden />;
          return <th key={col.key} className="gs-cb" data-col={col.key} aria-hidden />;
        }
        if (col.kind === 'select' && col.multi)
          return (
            <th key={col.key}>
              <MultiCheckFilter
                label={col.label}
                options={[...(col.options ?? filters.optionsOf(col.key))].filter((o) => !o.includes('|'))}
                value={values[col.key] ?? ''}
                onChange={(v) => set(col.key, v)}
              />
            </th>
          );
        if (col.kind === 'select') {
          const type = col.key === 'type';
          return (
            <th key={col.key} className={type ? 'gs-t' : undefined}>
              <select
                className={`tp-select${type ? ' gs-fsel-t' : ''}`}
                value={values[col.key] ?? ''}
                onChange={(e) => set(col.key, e.target.value)}
                aria-label={`Filtrar ${col.label}`}
                title={type ? 'Tipo: todos, C, P ou L' : undefined}
              >
                <option value="">{col.all ?? 'Todos'}</option>
                {filters.optionsOf(col.key).map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            </th>
          );
        }
        if (col.kind === 'date')
          return (
            <th key={col.key}>
              <DateTimeRangeFilter
                label={col.label}
                from={values[`${col.key}.from`] ?? ''}
                to={values[`${col.key}.to`] ?? ''}
                onApply={(f, t) => {
                  set(`${col.key}.from`, f);
                  set(`${col.key}.to`, t);
                }}
              />
            </th>
          );
        if (col.kind !== 'text') return <th key={col.key} aria-hidden />;
        return (
          <th key={col.key} className={col.key === 'start' ? 'gs-tight' : undefined}>
            <input
              type="text"
              className="tp-input"
              value={values[col.key] ?? ''}
              onChange={(e) => set(col.key, e.target.value)}
              placeholder={col.placeholder}
              aria-label={`Filtrar ${col.label}`}
            />
          </th>
        );
      })}
    </tr>
  );
}

/**
 * Texto do serviço da falha gravado no formato antigo ("Não refrigera / não gela · Ar-condicionado —
 * subsistema não identificado"): mostra no formato de hoje, sistema primeiro, igual à linha.
 */
function taskText(description: string, row: GarageSheetRow): string {
  const { title, detail } = row.failure;
  if (!detail) return description;
  const legacy = description.split(' — subsistema não identificado').join('');
  return legacy === `${detail} · ${title}` || description === `${detail} · ${title}` ? `${title} · ${detail}` : description;
}

/**
 * O andamento das tarefas da ficha numa linha: mini barra (concluídas em verde, em execução em
 * azul, a fazer em cinza) e "6/14". Passando o mouse, a conta por extenso. Sem tarefa, um traço.
 */
function TaskProgress({ tasks }: { tasks: GarageSheetRow['tasks'] }) {
  const done = tasks.filter((t) => t.status === 'DONE' || t.status === 'IN_INSPECTION' || t.status === 'APPROVED').length;
  const running = tasks.filter((t) => t.status === 'IN_PROGRESS').length;
  return <ProgressBar done={done} running={running} total={tasks.length} />;
}

/** A mini barra de tarefas (concluídas, em execução, a fazer) com "6/14": usada na Garagem e nos Mecânicos. */
export function ProgressBar({ done, running, total }: { done: number; running: number; total: number }) {
  if (!total) return <span className="gs-muted">—</span>;
  const todo = Math.max(0, total - done - running);
  const pct = (n: number) => `${(n / total) * 100}%`;
  const tip = `${done} ${done === 1 ? 'concluído' : 'concluídos'} · ${running} em execução · ${todo} a fazer`;
  return (
    <span className="gs-prog__in" title={tip} aria-label={`Serviços: ${tip}`}>
      <span className="gs-prog__bar" aria-hidden>
        <i className="is-done" style={{ width: pct(done) }} />
        <i className="is-run" style={{ width: pct(running) }} />
      </span>
      <span className={`gs-prog__n${done === total ? ' is-full' : ''}`}>
        {done}/{total}
      </span>
    </span>
  );
}

/** A seta da linha: mostra que a linha abre e gira quando está aberta. */
export function RowToggle({ open, onToggle, what }: { open: boolean; onToggle: () => void; what: string }) {
  return (
    <button
      type="button"
      className={`gs-rowtoggle${open ? ' is-open' : ''}`}
      aria-expanded={open}
      aria-label={open ? `Recolher ${what}` : `Ver ${what}`}
      title={open ? `Recolher ${what}` : `Ver ${what}`}
      onClick={onToggle}
    >
      <ChevronRight size={16} strokeWidth={2.4} aria-hidden />
    </button>
  );
}

/** "Recolher" no canto da lista aberta, como nas seções do sistema. */
export function CollapseButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm gs-collapse" onClick={onClick}>
      <ChevronUp size={14} aria-hidden />
      Recolher
    </button>
  );
}

/**
 * Ficha do histórico importado: só consulta. Selo "Sistema legado", caixinhas vazias e sem impressão
 * (não há OS no sistema); a linha abre o tipo, o que foi feito e os componentes da ficha.
 */
function HistoryLine({ row: r, open, onToggle }: { row: GarageSheetRow; open: boolean; onToggle: () => void }) {
  const compact = useCompact();
  const h = r.historical!;
  const detail = r.failure.detail;
  const kind = h.kindLabel ? ` · ${h.kindLabel}` : '';
  return (
    <>
      <tr
        data-s="HISTORICO"
        className={`gs-line gs-line--hist${open ? ' is-open' : ''}`}
        tabIndex={0}
        aria-expanded={open}
        title={open ? 'Fechar a ficha' : 'Ver o que foi feito nesta ficha'}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.target === e.currentTarget) onToggle();
        }}
      >
        <td className="gs-car">
          <span className="gs-car__in">
            <RowToggle open={open} onToggle={onToggle} what="o que foi feito na ficha" />
            <span className="gs-car__id">
              <CarCode code={r.vehicleCode} />
              {compact && <span className="gs-car__os gs-hist-os">{r.workOrderCode}</span>}
            </span>
          </span>
        </td>
        <td className="gs-num">{dayTime(r.openedAt)}</td>
        {!compact && (
          <td className="gs-num gs-hist-os" title={`Ficha ${r.workOrderCode}${kind}`}>
            {r.workOrderCode}
          </td>
        )}
        <td className="gs-t">
          <span className="gs-type" title={TYPE_NAME[r.typeLetter]}>
            {r.typeLetter}
          </span>
        </td>
        <td className="gs-fail">
          <span title={`${r.failure.title}${detail ? ` · ${detail}` : ''}`}>
            <b>{r.failure.title}</b>
            {detail ? ` · ${detail}` : ''}
          </span>
        </td>
        {!compact && <td className="gs-num" />}
        <td className="gs-num" />
        <td className="gs-mech"><span className="gs-mech__t">{r.mechanics.join(', ')}</span></td>
        {!compact && <td className="gs-prog" />}
        <td className="gs-st">
          <span className="gs-status" data-s="HISTORICO" title="Esta ficha veio do histórico e não pode ser alterada aqui.">
            {HISTORY_LABEL}
          </span>
        </td>
        {BOXES.map((b) => (
          <td key={b.col} className="gs-cb" data-col={b.col} aria-hidden />
        ))}
        {!compact && <td className="gs-num gs-lib" />}
        <td className="gs-print" />
      </tr>
      {open && (
        <tr className="gs-detail">
          <td colSpan={compact ? 12 : 16}>
            <div className="gs-tasks gs-hist">
              <div className="gs-tasks__head">
                <span className="gs-tasks__k">
                  Ficha {r.workOrderCode}
                  {kind}
                </span>
                <CollapseButton onClick={onToggle} />
              </div>
              <dl className="gs-hist__list">
                <dt>O que foi feito</dt>
                <dd>{h.actions || '—'}</dd>
                <dt>Componentes</dt>
                <dd>{h.items.length ? h.items.join(' · ') : '—'}</dd>
                <dt>Mecânico</dt>
                <dd>
                  {r.mechanics.join(', ') || '—'}
                  {h.mechanicReg && !r.mechanics[0]?.startsWith('mat.') ? ` · matrícula ${h.mechanicReg}` : ''}
                </dd>
              </dl>
              <span className="gs-muted">
                Ficha do sistema anterior: não há registro da entrada na valeta, do início do serviço nem da liberação.
              </span>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

/**
 * Filtro de lista com caixas de marcar: vários valores ao mesmo tempo (ex.: Encerrada e Aguardando).
 * Guarda "A|B" no filtro salvo; nenhum marcado = todos.
 */
function MultiCheckFilter({ label, options, value, onChange }: { label: string; options: string[]; value: string; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const picked = new Set(value ? value.split('|') : []);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const n = e.target as Node;
      if (!pop.current?.contains(n) && !trigger.current?.contains(n)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const onScroll = (e: Event) => !pop.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);
  const show = () => {
    const r = trigger.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 6, left: Math.max(16, Math.min(r.left, window.innerWidth - 256)) });
    setOpen(true);
  };
  const toggle = (o: string) => {
    const next = new Set(picked);
    if (next.has(o)) next.delete(o);
    else next.add(o);
    // Na ordem da lista, para o filtro salvo não mudar só pela ordem dos cliques.
    onChange(options.filter((x) => next.has(x)).join('|'));
  };
  const summary = picked.size === 0 ? 'Todos' : picked.size === 1 ? [...picked][0]! : `${picked.size} selecionados`;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`gs-frange${picked.size ? ' is-set' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Filtrar ${label}`}
        title={picked.size ? `${label}: ${[...picked].join(', ')}` : `Filtrar por ${label} (pode marcar vários)`}
        onClick={() => (open ? setOpen(false) : show())}
      >
        <span>{summary}</span>
        <ChevronDown size={14} aria-hidden />
      </button>
      {open &&
        pos &&
        createPortal(
          <div ref={pop} className="gs-frange__pop gs-multi__pop" role="dialog" aria-label={`Filtrar ${label}`} style={pos}>
            <span className="gs-frange__title">{label}</span>
            <div className="gs-multi__list">
              {options.map((o) => (
                <label key={o} className="gs-multi__opt">
                  <input type="checkbox" checked={picked.has(o)} onChange={() => toggle(o)} />
                  <span>{o}</span>
                </label>
              ))}
            </div>
            <div className="gs-frange__foot">
              <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" disabled={!picked.size} onClick={() => onChange('')}>
                Limpar
              </button>
              <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={() => setOpen(false)}>
                Pronto
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

/** "29/11/2026 08:00" a partir de "2026-11-29T08:00" (ou "29/11/2026" sem hora). */
const stampLabel = (s: string) => {
  const [d, t] = s.split('T');
  const [y, m, dd] = (d ?? '').split('-');
  return `${dd}/${m}/${y}${t ? ` ${t}` : ''}`;
};

/**
 * Filtro de data e hora de uma coluna: "de" e "até", cada um com data (dia, mês e ano) e hora
 * opcional. Sem hora vale o dia inteiro. O painel vai para o <body>: a tabela rola de lado e
 * cortaria um painel preso à célula.
 */
function DateTimeRangeFilter({
  label,
  from,
  to,
  onApply,
}: {
  label: string;
  from: string;
  to: string;
  onApply: (from: string, to: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const split = (s: string) => ({ d: s.slice(0, 10), t: s.length > 10 ? s.slice(11, 16) : '' });
  const [fd, setFd] = useState(split(from));
  const [td, setTd] = useState(split(to));
  const today = todayIso();

  const show = () => {
    setFd(split(from));
    setTd(split(to));
    const r = trigger.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 6, left: Math.max(16, Math.min(r.left, window.innerWidth - 336)) });
    setOpen(true);
  };
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const n = e.target as Node;
      if (!pop.current?.contains(n) && !trigger.current?.contains(n)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const onScroll = (e: Event) => !pop.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  const join = (x: { d: string; t: string }) => (x.d ? (x.t ? `${x.d}T${x.t}` : x.d) : '');
  const nf = join(fd);
  const nt = join(td);
  // Compara pelo minuto: "até" sem hora vale até o fim do dia.
  const order = nf && nt && (nf.length > 10 ? nf : `${nf}T00:00`) > (nt.length > 10 ? nt : `${nt}T23:59`);
  const error = order ? 'O início precisa vir antes do fim.' : null;
  const summary = from && to ? `${stampLabel(from)} – ${stampLabel(to)}` : from ? `desde ${stampLabel(from)}` : to ? `até ${stampLabel(to)}` : '';

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`gs-frange${summary ? ' is-set' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Filtrar ${label}`}
        title={summary ? `${label}: ${summary}` : `Filtrar pela ${label}: de / até, com data e hora`}
        onClick={() => (open ? setOpen(false) : show())}
      >
        <span>{summary || 'de / até'}</span>
        <CalendarDays size={13} aria-hidden />
      </button>
      {open &&
        pos &&
        createPortal(
          <div ref={pop} className="gs-frange__pop" role="dialog" aria-label={`Período da ${label}`} style={pos}>
            <span className="gs-frange__title">{label}</span>
            {(
              [
                ['De', fd, setFd],
                ['Até', td, setTd],
              ] as const
            ).map(([cap, v, setV]) => (
              <div key={cap} className="gs-frange__row">
                <span>{cap}</span>
                <input
                  type="date"
                  className="tp-input"
                  value={v.d}
                  max={today}
                  onChange={(e) => setV({ ...v, d: e.target.value })}
                  aria-label={`${cap}: data`}
                />
                <input
                  type="time"
                  className="tp-input"
                  value={v.t}
                  disabled={!v.d}
                  onChange={(e) => setV({ ...v, t: e.target.value })}
                  aria-label={`${cap}: hora (opcional)`}
                />
              </div>
            ))}
            <span className="gs-frange__hint">Hora em branco vale o dia inteiro.</span>
            {error && (
              <span className="gs-frange__error" role="alert">
                {error}
              </span>
            )}
            <div className="gs-frange__foot">
              <button
                type="button"
                className="tp-btn tp-btn--ghost tp-btn--sm"
                onClick={() => {
                  onApply('', '');
                  setOpen(false);
                }}
              >
                Limpar
              </button>
              <button
                type="button"
                className="tp-btn tp-btn--primary tp-btn--sm"
                disabled={!!error || (!nf && !nt)}
                onClick={() => {
                  onApply(nf, nt);
                  setOpen(false);
                }}
              >
                Aplicar
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

/**
 * O cartão da Planilha: título, dica e o botão de recolher no canto, como os outros cartões da
 * Garagem (Plano de hoje, Preventivas para encaixar). Recolhido, some inteiro; o estado fica na conta.
 * No Modo TV não há título nem recolher: a tela inteira é a planilha.
 */
function SheetCard({ tv, style, children }: { tv: boolean; style?: CSSProperties; children: ReactNode }) {
  if (tv)
    return (
      <section className="tp-card gs-card gs-card--tv" style={style}>
        {children}
      </section>
    );
  return (
    <CollapsibleCard
      id="garagem.planilha"
      className="tp-card gs-card gs-card--head"
      headClassName="tp-card__head gs-head"
      label="Fichas na garagem"
      head={
        <div>
          <h3>Fichas na garagem</h3>
          <span className="chart__hint">uma linha por ficha aberta; as caixinhas O, A, B e L registram cada passo</span>
        </div>
      }
    >
      {children}
    </CollapsibleCard>
  );
}

/** Rodapé: a paginação de toda tabela, com a legenda do T ao lado da contagem. */
function SheetFoot({ pager }: { pager: PagerModel }) {
  const { page, pages, total, from, to, pageSize, setPage, setPageSize } = pager;
  const nf = (n: number) => n.toLocaleString('pt-BR');
  return (
    <div className="gs-foot">
      <div className="tp-pager" role="navigation" aria-label="Paginação">
        <span className="tp-pager__range">
          <span className="gs-count">
            {total === 0 ? (
              <>
                <b>0</b> fichas
              </>
            ) : (
              <>
                <b>
                  {nf(from)}–{nf(to)}
                </b>{' '}
                de <b>{nf(total)}</b> {total === 1 ? 'ficha' : 'fichas'}
              </>
            )}
          </span>
          <span className="gs-tkey">
            <b>T:</b>&nbsp; <b>C</b> corretiva · <b>P</b> preventiva · <b>L</b> limpeza
          </span>
        </span>
        <label className="tp-pager__size">
          por página
          <select
            className="tp-select"
            value={pageSize}
            onChange={(e) => setPageSize(Number(e.target.value))}
            aria-label="Linhas por página"
          >
            {PAGE_SIZES.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <div className="tp-pager__nav">
          <button type="button" className="tp-pager__btn" disabled={page <= 1} onClick={() => setPage(1)} aria-label="Primeira página">
            <ChevronsLeft size={15} />
          </button>
          <button type="button" className="tp-pager__btn" disabled={page <= 1} onClick={() => setPage(page - 1)} aria-label="Página anterior">
            <ChevronLeft size={15} />
          </button>
          <span className="tp-pager__page">
            página <b>{nf(page)}</b> de <b>{nf(pages)}</b>
          </span>
          <button type="button" className="tp-pager__btn" disabled={page >= pages} onClick={() => setPage(page + 1)} aria-label="Próxima página">
            <ChevronRight size={15} />
          </button>
          <button type="button" className="tp-pager__btn" disabled={page >= pages} onClick={() => setPage(pages)} aria-label="Última página">
            <ChevronsRight size={15} />
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------- por etapa ---------- */

const NEXT: Record<string, { label: string; kind: 'start' | 'close' | 'os'; primary: boolean }> = {
  TO_START: { label: 'Iniciar', kind: 'start', primary: true },
  IN_PROGRESS: { label: 'Solicitar peça', kind: 'os', primary: false },
  BACALHAU: { label: 'Peça chegou', kind: 'os', primary: true },
  NO_TASKS: { label: 'Lançar serviço', kind: 'os', primary: true },
  AWAITING_TECH_CLOSE: { label: 'Encerrar serviço', kind: 'close', primary: true },
  CLEANING_DAMAGE: { label: 'Decidir avaria', kind: 'os', primary: true },
};
const WITH: Record<string, string> = {
  AWAITING_INSPECTION: 'com o inspetor',
  AWAITING_CLEANING: 'com a limpeza',
  IN_CLEANING: 'com a limpeza',
  REWORK: 'com o mecânico',
};

function Etapas({
  rows,
  now,
  counters,
  busy,
  actions,
}: {
  rows: SheetRow[];
  now: Date;
  counters: ReactNode;
  busy: boolean;
  actions: {
    toValeta: (r: SheetRow) => void;
    start: (r: SheetRow) => void;
    close: (r: SheetRow) => void;
    release: (r: SheetRow) => void;
  };
}) {
  const next = (r: SheetRow) => {
    const key = r.queue?.stage?.key ?? '';
    const n = NEXT[key];
    if (!n) return <span className="gx-with">{WITH[key] ?? ''}</span>;
    const cls = `tp-btn tp-btn--${n.primary ? 'primary' : 'secondary'} tp-btn--sm gx-next`;
    if (n.kind === 'os')
      return (
        <Link to={`/os/${r.workOrderId}`} className={cls}>
          {n.label}
        </Link>
      );
    return (
      <button
        type="button"
        className={cls}
        disabled={busy}
        onClick={() => (n.kind === 'start' ? actions.start(r) : actions.close(r))}
      >
        {n.label}
      </button>
    );
  };
  // Os blocos seguem o lugar do carro (fila, valeta, liberação, rua); o selo de cada linha é o
  // status da oficina, o mesmo da Planilha.
  const naFila = rows
    .filter((r) => r.inQueue)
    .sort((a, b) => (a.queue?.position ?? 0) - (b.queue?.position ?? 0));
  const naValeta = rows.filter((r) => r.queue && !r.inQueue && !r.canRelease);
  const liberar = rows.filter((r) => r.canRelease && !r.inQueue);
  const operacao = rows.filter((r) => r.status === 'OPERACAO');

  return (
    <>
      {counters}
      <Block
        title="Na fila"
        hint="Na ordem da fila. Ao colocar na valeta, imprima a ficha para o mecânico."
        rows={naFila}
        now={now}
      >
        {(r) => (
          <>
            <PrintLink row={r} label />
            <button
              type="button"
              className="tp-btn tp-btn--primary tp-btn--sm"
              disabled={busy}
              onClick={() => actions.toValeta(r)}
            >
              Colocar na valeta
            </button>
          </>
        )}
      </Block>
      <Block
        title="Na valeta"
        hint="Pendentes, em serviço, aguardando peça e Bacalhau, com o próximo passo de cada um."
        rows={naValeta}
        now={now}
      >
        {(r) => (
          <>
            {next(r)}
            <PrintLink row={r} label />
          </>
        )}
      </Block>
      <Block title="Liberar" hint="Serviços aprovados e carro limpo." rows={liberar} now={now}>
        {(r) => (
          <button
            type="button"
            className="tp-btn tp-btn--primary tp-btn--sm"
            disabled={busy}
            onClick={() => actions.release(r)}
          >
            Liberar carro
          </button>
        )}
      </Block>
      <Block
        title="Operação"
        hint="Carro na rua com a ficha aberta; o serviço se faz quando ele voltar."
        rows={operacao}
        now={now}
      >
        {(r) => (
          <Link to={`/os/${r.workOrderId}`} className="tp-btn tp-btn--ghost tp-btn--sm">
            Chamar para a garagem
          </Link>
        )}
      </Block>
      {rows.length === 0 && (
        <section className="tp-card gx-card">
          <p className="gx-empty">Nenhum carro aqui.</p>
        </section>
      )}
    </>
  );
}

function Block({
  title,
  hint,
  rows,
  now,
  children,
}: {
  title: string;
  hint: string;
  rows: SheetRow[];
  now: Date;
  children: (r: SheetRow) => ReactNode;
}) {
  const pager = usePager(`garagem.etapas.${title}`, rows.length);
  if (!rows.length) return null;
  return (
    <section className="tp-card gx-card gx-block">
      <header className="gx-block__head">
        <h2>
          {title} <span>{rows.length}</span>
        </h2>
        <p>{hint}</p>
      </header>
      <div className="gx-scroll">
        <table className="tp-table gx-table gx-table--b">
          <tbody>
            {pager.slice(rows).map((r) => (
              <tr key={r.key}>
                <td className="gx-car">
                  <CarCode code={r.vehicleCode} />
                </td>
                <td className="gx-fail">
                  <Failure row={r} sub />
                </td>
                <td className="gx-mech">
                  {r.mechanics.length ? (
                    r.mechanics.join(', ')
                  ) : (
                    <span className="gx-muted">sem mecânico</span>
                  )}
                </td>
                <td className="gx-num">
                  <span className="gx-k">parado há</span>
                  {r.status === 'OPERACAO' || !r.enteredAt ? (
                    <span className="gx-muted">rodando</span>
                  ) : (
                    dur((now.getTime() - r.enteredAt.getTime()) / MIN)
                  )}
                </td>
                <td className="gx-num">
                  <span className="gx-k">prev. saída</span>
                  <Eta row={r} now={now} />
                </td>
                <td>
                  <Status row={r} />
                </td>
                <td className="gx-act">
                  <span className="gx-act__in">{children(r)}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager pager={pager} label="carros" />
    </section>
  );
}
