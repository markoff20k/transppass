import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Clock,
  Filter as FilterIcon,
  Play,
  Printer,
  ShieldAlert,
  X,
} from 'lucide-react';
import {
  OFFICE_STATUS_LABELS,
  TASK_STATUS_LABELS,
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
} from '@app/shared';
import { api } from '@/lib/api-client';
import { toast } from '@/lib/toast';
import { taskStatusTone } from '@/lib/tones';
import { PAGE_SIZES, usePager, type PagerModel } from '@/lib/pager';
import { useTableFilters, type FilterCol, type TableFilters } from '@/lib/table-filters';
import { useUiState } from '@/features/auth/use-ui-pref';
import { Pager } from '@/components/ui/pager';
import { CarCode, LotSegmented, useCarLabel } from '@/components/ui/car-code';
import { FilterEmpty } from '@/components/ui/table-filters';
import { BrandLoader } from '@/components/brand/brand-loader';
import { GaragePanels } from '@/components/garage/garage-panels';

/**
 * Garagem no padrão da tela que a oficina já usa: os mesmos status, as mesmas cores e as
 * caixinhas O A B L, que o Líder marca para mudar o status do carro.
 *
 * Planilha (visão padrão da Manutenção): a linha já vem pronta de GET /garage/sheet, com o
 * status da oficina, as caixinhas e o próximo passo. Clicar numa caixinha ou em "Iniciar
 * serviço" só escolhe a ação; o painel (GaragePanels) pede o que falta e a senha do Líder.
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
  kind: 'start' | 'operation-on' | 'operation-off' | 'part' | 'stop-car' | 'part-info' | 'release';
  row: GarageSheetRow;
  /** Só no 'start': um serviço da lista, em vez de todos os pendentes. */
  taskId?: string;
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
  AGUARDANDO: { label: 'Aguardando', counter: 'Aguardando', tip: 'Peça pedida; a ficha não está travada' },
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
        ...new Set(q.tasks.map((t) => t.technicianName).filter((n): n is string => Boolean(n))),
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
        label="Total carros"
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
      href={`/os/${row.workOrderId}/ficha`}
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
  { status: 'AGUARDANDO', label: 'Aguardando', count: 'aguardando', late: 'aguardando', box: 'A', tip: 'Peça pedida; a ficha não está travada' },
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

/** "09/12 22:15": a planilha mostra sempre o dia, como a ficha da oficina. */
const dayTime = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  return `${dayMonth(d)} ${hm(d)}`;
};
const hourOf = (iso: string | null) => (iso ? hm(new Date(iso)) : '');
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

function Planilha() {
  const carLabel = useCarLabel();
  const [filter, setFilter] = useUiState<SheetFilter>('garagem.planilha.status', 'all');
  const [filtersOpen, setFiltersOpen] = useUiState<boolean>('garagem.planilha.filtrosAbertos', false);
  const [action, setAction] = useState<GarageAction | null>(null);
  // A linha aberta mostra os serviços da ficha (uma por vez).
  const [openRow, setOpenRow] = useState<string | null>(null);

  const sheet = useQuery({
    queryKey: ['garage', 'sheet'],
    queryFn: () => api.get<GarageSheetData>('/garage/sheet'),
    refetchInterval: 20_000,
  });

  // Mais antiga primeiro; as encerradas no fim, a mais recente em cima.
  const all = useMemo(
    () =>
      [...(sheet.data?.rows ?? [])].sort((a, b) => {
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
          : all.filter((r) => r.status === filter),
    [all, filter],
  );

  // Uma coluna por <th>, na ordem da tabela.
  const cols: FilterCol<GarageSheetRow>[] = [
    { key: 'car', kind: 'text', label: 'carro', get: (r) => `${carLabel(r.vehicleCode)} ${r.vehicleCode}`, placeholder: 'Nº' },
    { key: 'in', kind: 'text', label: 'data de entrada', get: (r) => dayTime(r.enteredAt), placeholder: 'dd/mm' },
    { key: 'os', kind: 'text', label: 'ficha', get: (r) => r.workOrderCode, placeholder: 'Nº da OS' },
    { key: 'type', kind: 'select', label: 'tipo', get: (r) => r.typeLetter, options: ['C', 'P', 'L'], all: 'T' },
    { key: 'fail', kind: 'text', label: 'falha', get: (r) => `${r.failure.title} ${r.failure.detail ?? ''}`, placeholder: 'Buscar falha' },
    { key: 'eta', kind: 'select', label: 'previsão de saída', get: (r) => (r.lateMinutes !== null ? LATE_LABEL : null), options: [LATE_LABEL], all: 'Todas' },
    { key: 'start', kind: 'text', label: 'início', get: (r) => hourOf(r.startedAt), placeholder: 'hh' },
    { key: 'mech', kind: 'text', label: 'mecânico', get: (r) => r.mechanics.join(' '), placeholder: 'Apelido' },
    {
      key: 'status',
      kind: 'select',
      label: 'status',
      get: (r) => OFFICE_STATUS_LABELS[r.status],
      options: STATUS_ORDER.map((s) => OFFICE_STATUS_LABELS[s]),
    },
    { key: 'o', kind: 'none' },
    { key: 'a', kind: 'none' },
    { key: 'b', kind: 'none' },
    { key: 'l', kind: 'none' },
    { key: 'lib', kind: 'text', label: 'liberação', get: (r) => dayTime(r.releasedAt), placeholder: 'dd/mm' },
    { key: 'print', kind: 'none' },
  ];
  const filters = useTableFilters('garagem.planilha', byStatus, cols, { car: (r) => r.vehicleCode });
  const pager = usePager('garagem.planilha', filters.rows.length, `${filter}|${filters.resetKey}`);
  const page = pager.slice([...filters.rows]);

  if (sheet.isPending) return <BrandLoader size={44} label="Carregando a garagem" />;
  if (!sheet.data)
    return (
      <section className="tp-card">
        <div className="tp-table__empty">
          <p>Não foi possível carregar a garagem.</p>
          <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => void sheet.refetch()}>
            Tentar de novo
          </button>
        </div>
      </section>
    );

  const counters = sheet.data.counters;
  const pick = (key: SheetFilter) => setFilter(filter === key || key === 'all' ? 'all' : key);
  // Filtro de coluna ligado nunca fica escondido: a linha aparece mesmo com o botão fechado.
  const columnFilters = Object.keys(filters.values).some((k) => k !== '_lote');
  const showFilters = filtersOpen || columnFilters;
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
      <section className="tp-card gs-card">
        <div className="gs-stats" role="group" aria-label="Filtrar pelo status">
          <div className="gs-stat" title="Frota ativa">
            <span className="gs-stat__cap">Total carros</span>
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
          <div className="gs-tools">
            {filters.lot && <LotSegmented value={filters.lot.value} onChange={filters.lot.set} />}
            <button
              type="button"
              className={`tp-btn tp-btn--secondary tp-btn--sm gs-filterbtn${showFilters ? ' is-open' : ''}`}
              aria-expanded={showFilters}
              onClick={() => setFiltersOpen(!showFilters)}
              title={columnFilters ? 'Há filtro ligado: limpe para recolher' : 'Filtrar por coluna'}
            >
              <FilterIcon size={15} aria-hidden />
              <span>Filtros</span>
            </button>
          </div>
        </div>

        <div className={`gs-scroll${page.length >= 17 ? ' is-full' : ''}`}>
          <table className="tp-table gs-table">
            <colgroup>
              <col style={{ width: 96 }} />
              <col style={{ width: 108 }} />
              <col style={{ width: 136 }} />
              <col style={{ width: 40 }} />
              <col />
              <col style={{ width: 172 }} />
              <col style={{ width: 66 }} />
              <col style={{ width: 150 }} />
              <col style={{ width: 164 }} />
              <col style={{ width: 48 }} />
              <col style={{ width: 44 }} />
              <col style={{ width: 44 }} />
              <col style={{ width: 48 }} />
              <col style={{ width: 112 }} />
              <col style={{ width: 58 }} />
            </colgroup>
            <thead>
              <tr>
                <th>Carro</th>
                <th>Data / hora</th>
                <th>Ficha / OS</th>
                <th className="gs-t" title="Tipo: C corretiva, P preventiva, L limpeza">
                  T
                </th>
                <th>Falha</th>
                <th>Prev. saída</th>
                <th>Início</th>
                <th>Mecânico</th>
                <th>Status</th>
                {BOXES.map((b) => (
                  <th key={b.col} className="gs-cb" data-col={b.col} title={b.title}>
                    {b.box}
                  </th>
                ))}
                <th>Liberação</th>
                <th className="gs-print">Ficha</th>
              </tr>
              {showFilters && <SheetFilterRow filters={filters} />}
            </thead>
            <tbody>
              {page.map((r) => (
                <SheetLine
                  key={r.workOrderId}
                  row={r}
                  open={openRow === r.workOrderId}
                  onToggle={() => setOpenRow(openRow === r.workOrderId ? null : r.workOrderId)}
                  onAction={(kind, taskId) => setAction({ kind, row: r, taskId })}
                />
              ))}
              <FilterEmpty filters={filters} colSpan={15}>
                Nenhuma ficha com esses filtros.
              </FilterEmpty>
              {byStatus.length === 0 && (
                <tr>
                  <td colSpan={15} className="gs-empty">
                    {all.length === 0 ? 'Nenhuma ficha aberta na garagem.' : 'Nenhuma ficha nesta situação agora.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <SheetFoot pager={pager} />
      </section>

      <GaragePanels action={action} onClose={() => setAction(null)} />
    </>
  );
}

/** Uma ficha: os dados, o selo, as quatro caixinhas e a impressão. */
function SheetLine({
  row: r,
  open,
  onToggle,
  onAction,
}: {
  row: GarageSheetRow;
  open: boolean;
  onToggle: () => void;
  onAction: (kind: GarageAction['kind'], taskId?: string) => void;
}) {
  const closed = r.status === 'ENCERRADA';
  const detail = r.failure.detail;
  const failTitle = `${r.isSafety ? 'Falha de segurança: ' : ''}${r.failure.title}${detail ? ` · ${detail}` : ''}`;
  // A API diz quando a ficha se inicia daqui: pendente, retrabalho e peça pedida sem ninguém no serviço.
  const start = r.nextStep === 'START';
  // No retrabalho o botão ocupa o lugar do nome: quem estava no serviço vai na dica do botão.
  const lastMechanic = r.suggestedTechnician?.name.trim().split(/\s+/)[0];
  // Serviço pendente se inicia pela lista enquanto a ficha está na garagem e antes do encerramento.
  const pendingTasks = r.tasks.filter((t) => t.status === 'PENDING');
  const canStartTasks = !closed && r.status !== 'OPERACAO' && r.boxes.A.enabled;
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
        if ((e.target as HTMLElement).closest('button, a, input, select')) return;
        onToggle();
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' || e.target !== e.currentTarget) return;
        onToggle();
      }}
    >
      <td className="gs-car">
        <CarCode code={r.vehicleCode} />
      </td>
      <td className="gs-num">{dayTime(r.enteredAt)}</td>
      <td className="gs-num">
        <Link className="gs-os" to={`/os/${r.workOrderId}`}>
          {r.workOrderCode}
        </Link>
      </td>
      <td className="gs-t">
        <span className="gs-type" title={TYPE_NAME[r.typeLetter]}>
          {r.typeLetter}
        </span>
      </td>
      <td className="gs-fail">
        <span title={failTitle}>
          {r.isSafety && <ShieldAlert className="gs-fail__safe" size={14} aria-label="Falha de segurança" />}
          <b>{r.failure.title}</b>
          {detail ? ` · ${detail}` : ''}
        </span>
      </td>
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
      <td className="gs-num">{hourOf(r.startedAt)}</td>
      <td className={`gs-mech${start ? ' gs-hasbtn' : ''}`}>
        {start ? (
          <button
            type="button"
            className="tp-btn tp-btn--ghost tp-btn--sm gs-start"
            title={`Escolher o mecânico e iniciar o serviço${lastMechanic ? ` · último no serviço: ${lastMechanic}` : ''}`}
            onClick={() => onAction('start')}
          >
            <Play size={13} fill="currentColor" aria-hidden />
            <span>Iniciar serviço</span>
          </button>
        ) : r.status === 'OPERACAO' ? (
          <span className="gs-muted">Na rua</span>
        ) : (
          r.mechanics.join(', ')
        )}
      </td>
      <td className="gs-st">
        <span className="gs-status" data-s={r.status} title={r.stage ? `Serviço · ${r.stage}` : undefined}>
          {statusLabel(r)}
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
              disabled={closed}
              aria-disabled={!kind}
              onClick={() => (kind ? onAction(kind) : toast.info(BOX_BLOCKED[b.box]))}
            >
              {/* Caixa de marcar, como na tela da oficina: vazia, ou com o X quando marcada. A letra fica no cabeçalho. */}
              {on && <X size={18} strokeWidth={3.2} aria-hidden />}
            </button>
          </td>
        );
      })}
      <td className="gs-num gs-lib">{dayTime(r.releasedAt)}</td>
      <td className="gs-print">
        <a
          className="gs-icon"
          href={`/os/${r.workOrderId}/ficha`}
          target="_blank"
          rel="noreferrer"
          title="Imprimir a ficha"
          aria-label={`Imprimir a ficha da ${r.workOrderCode}`}
        >
          <Printer size={16} aria-hidden />
        </a>
      </td>
    </tr>
    {open && (
      <tr className="gs-detail">
        <td colSpan={15}>
          <div className="gs-tasks">
            <div className="gs-tasks__head">
              <span className="gs-tasks__k">
                Serviços da ficha <b>{r.tasks.length}</b>
              </span>
              {canStartTasks && pendingTasks.length > 1 && (
                <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => onAction('start')}>
                  <Play size={14} fill="currentColor" aria-hidden />
                  Iniciar pendentes ({pendingTasks.length})
                </button>
              )}
            </div>
            {r.tasks.length === 0 ? (
              <span className="gs-muted">Nenhum serviço registrado nesta ficha ainda.</span>
            ) : (
              <ul className="gs-tasks__list">
                {r.tasks.map((t) => (
                  <li key={t.id} className="gs-task">
                    <span className="gs-task__code">{t.code}</span>
                    <span className="gs-task__text" title={t.description}>
                      {t.description}
                    </span>
                    <span className="gs-task__who">{t.technicianName ?? 'Sem mecânico'}</span>
                    <span className={`tp-badge ${taskStatusTone(t.status)}`}>{t.isRework ? 'Retrabalho' : TASK_STATUS_LABELS[t.status]}</span>
                    <span className="gs-task__act">
                      {canStartTasks && t.status === 'PENDING' && (
                        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => onAction('start', t.id)} title={`Iniciar o serviço ${t.code}`}>
                          <Play size={14} fill="currentColor" aria-hidden />
                          Iniciar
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
  return (
    <tr className="gs-frow">
      {cols.map((col) => {
        if (col.kind === 'none') {
          if (col.key === 'print')
            return (
              <th key={col.key} className="gs-print">
                <button type="button" className="gs-fclear" title="Limpar todos os filtros" onClick={filters.clear}>
                  Limpar
                </button>
              </th>
            );
          return <th key={col.key} className="gs-cb" data-col={col.key} aria-hidden />;
        }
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
  IN_PROGRESS: { label: 'Pedir peça', kind: 'os', primary: false },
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
          <Link to={`/os/${r.workOrderId}`} className="tp-btn tp-btn--secondary tp-btn--sm">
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
                  <span className="gx-k">psaída</span>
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
