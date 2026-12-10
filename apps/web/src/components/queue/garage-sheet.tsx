import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Clock, Printer, ShieldAlert } from 'lucide-react';
import {
  WORK_ORDER_TYPE_LABELS,
  type GarageBoard,
  type Paginated,
  type QueueEntryRow,
  type Vehicle,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { usePager } from '@/lib/pager';
import { useTableFilters, type FilterCol } from '@/lib/table-filters';
import { Pager } from '@/components/ui/pager';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { BrandLoader } from '@/components/brand/brand-loader';

/**
 * Garagem no padrão da tela que a oficina já usa (monitoramento de recolhe/socorro e OS):
 * os mesmos status, as mesmas cores e as caixinhas O A B L, que o encarregado / líder marca
 * para mudar o status do carro. Em teste (só o Administrador escolhe a visão).
 *
 * Status da oficina:
 *  - OPERAÇÃO (O): ficha aberta, o carro segue rodando;
 *  - AGUARDANDO (A): o carro está na garagem esperando a valeta;
 *  - PENDENTE: na valeta, ninguém começou;
 *  - SERVIÇO: o serviço está andando; a etapa do sistema (inspeção, limpeza...) vai ao lado;
 *  - BACALHAU (B): parado esperando peça;
 *  - ENCERRADA (L): carro liberado hoje, com a hora da liberação.
 *
 * As ações são as do sistema, com as mesmas regras. O que pede formulário (peça, entrada do
 * carro com a previsão de saída) abre a OS. O mecânico não usa o sistema: leva a ficha impressa.
 */
export type SheetMode = 'planilha' | 'etapas';

export type OfficeStatus =
  'OPERACAO' | 'AGUARDANDO' | 'PENDENTE' | 'SERVICO' | 'BACALHAU' | 'ENCERRADA';
type Filter = 'all' | OfficeStatus;

const OFFICE: Record<OfficeStatus, { label: string; counter: string; tip: string }> = {
  PENDENTE: {
    label: 'Pendente',
    counter: 'Pendentes',
    tip: 'Na valeta, ninguém começou o serviço',
  },
  SERVICO: {
    label: 'Serviço',
    counter: 'Serviços',
    tip: 'Serviço andando: mecânico, inspeção, limpeza até liberar',
  },
  AGUARDANDO: { label: 'Aguardando', counter: 'Aguardando', tip: 'Na garagem, esperando a valeta' },
  OPERACAO: { label: 'Operação', counter: 'Operação', tip: 'Ficha aberta, o carro segue rodando' },
  BACALHAU: { label: 'Bacalhau', counter: 'Bacalhau', tip: 'Parado esperando peça' },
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

function statusOf(q: QueueEntryRow): OfficeStatus {
  if (q.status === 'WAITING') return 'AGUARDANDO';
  const key = q.stage?.key;
  if (key === 'BACALHAU') return 'BACALHAU';
  if (key === 'NO_TASKS' || key === 'TO_START') return 'PENDENTE';
  return 'SERVICO';
}

function rowsOf(queue: QueueEntryRow[], board: GarageBoard | undefined): SheetRow[] {
  const blank = {
    safety: false,
    enteredAt: null,
    startedAt: null,
    eta: null,
    releasedAt: null,
    mechanics: [],
    queue: null,
  };
  const fromQueue = queue.map((q): SheetRow => {
    const status = statusOf(q);
    const key = q.stage?.key ?? '';
    return {
      key: q.id,
      status,
      step: status === 'SERVICO' ? (STEP[key] ?? null) : null,
      canRelease: key === 'READY_TO_RELEASE',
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
      mechanics: [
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
  const now = new Date(Math.max(queue.dataUpdatedAt, Date.now() - 60_000));

  const all = useMemo(() => rowsOf(queue.data ?? [], board.data), [queue.data, board.data]);
  // Como na tela da oficina: por carro e, no mesmo carro, pela data da ficha.
  const byCar = useMemo(
    () =>
      [...all].sort(
        (a, b) =>
          a.vehicleCode.localeCompare(b.vehicleCode, 'pt-BR', { numeric: true }) ||
          (a.enteredAt?.getTime() ?? a.releasedAt?.getTime() ?? 0) -
            (b.enteredAt?.getTime() ?? b.releasedAt?.getTime() ?? 0),
      ),
    [all],
  );

  const refresh = () => {
    for (const key of [['queue'], ['work-orders'], ['work-order'], ['dashboard'], ['fleet-panel']])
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

  if (queue.isPending) return <BrandLoader size={44} label="Carregando a garagem" />;

  const count = (s: OfficeStatus) => all.filter((r) => r.status === s).length;
  const open = all.filter((r) => r.status !== 'ENCERRADA').length;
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
        value={fleet.data?.meta.total ?? '—'}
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

  return mode === 'planilha' ? (
    <Planilha
      rows={shown(byCar)}
      now={now}
      counters={Counters}
      busy={busy}
      filterKey={filter}
      actions={{ toValeta, release }}
    />
  ) : (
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

function Planilha({
  rows,
  now,
  counters,
  busy,
  filterKey,
  actions,
}: {
  rows: SheetRow[];
  now: Date;
  counters: ReactNode;
  busy: boolean;
  filterKey: string;
  actions: { toValeta: (r: SheetRow) => void; release: (r: SheetRow) => void };
}) {
  const navigate = useNavigate();
  const cols: FilterCol<SheetRow>[] = [
    { key: 'car', kind: 'text', label: 'carro', get: (r) => r.vehicleCode, placeholder: 'Nº' },
    { key: 'in', kind: 'none' },
    { key: 'os', kind: 'text', label: 'OS', get: (r) => r.workOrderCode },
    { key: 'type', kind: 'none' },
    { key: 'fail', kind: 'text', label: 'falha', get: (r) => r.failure },
    { key: 'eta', kind: 'none' },
    { key: 'start', kind: 'none' },
    { key: 'mech', kind: 'text', label: 'mecânico', get: (r) => r.mechanics.join(' ') },
    { key: 'status', kind: 'select', label: 'status', get: (r) => OFFICE[r.status].label },
    { key: 'o', kind: 'none' },
    { key: 'a', kind: 'none' },
    { key: 'b', kind: 'none' },
    { key: 'l', kind: 'none' },
    { key: 'lib', kind: 'none' },
    { key: 'print', kind: 'none' },
  ];
  const filters = useTableFilters('garagem.planilha', rows, cols, { car: (r) => r.vehicleCode });
  const pager = usePager(
    'garagem.planilha',
    filters.rows.length,
    `${filterKey}|${JSON.stringify(filters.values)}`,
  );
  const page = pager.slice([...filters.rows]);

  /** Caixinha O A B L: a borda na cor do status; marcada, cheia. */
  const Box = ({
    col,
    on,
    title,
    onClick,
  }: {
    col: 'o' | 'a' | 'b' | 'l';
    on: boolean;
    title: string;
    onClick?: () => void;
  }) => (
    <td className="ofc-cb" data-col={col}>
      {onClick ? (
        <button
          type="button"
          className={`ofc-box${on ? ' is-on' : ''}`}
          title={title}
          aria-label={title}
          aria-pressed={on}
          disabled={busy}
          onClick={onClick}
        >
          {on && <Check size={14} strokeWidth={3.4} aria-hidden />}
        </button>
      ) : (
        <span className={`ofc-box is-static${on ? ' is-on' : ''}`} title={title} aria-label={title}>
          {on && <Check size={14} strokeWidth={3.4} aria-hidden />}
        </span>
      )}
    </td>
  );
  const openOs = (r: SheetRow) => () => navigate(`/os/${r.workOrderId}`);

  return (
    <section className="tp-card gx-card">
      {counters}
      <div className="gx-tools">
        <span className="gx-legend">
          <b>O</b> operação · <b>A</b> aguardando · <b>B</b> Bacalhau · <b>L</b> liberação. Marque
          ou desmarque a caixinha para mudar o status do carro.
        </span>
        <FilterTools filters={filters} />
      </div>
      <div className="gx-scroll">
        <table className="tp-table gx-table ofc-table">
          <thead>
            <tr>
              <th>Carro</th>
              <th>Data / hora</th>
              <th>Ficha / OS</th>
              <th title="Tipo: C corretiva, P preventiva, L limpeza">T</th>
              <th>Falha</th>
              <th>Prev. saída</th>
              <th>Início</th>
              <th>Mecânico</th>
              <th>Status</th>
              <th className="ofc-cb" data-col="o" title="Operação">
                O
              </th>
              <th className="ofc-cb" data-col="a" title="Aguardando">
                A
              </th>
              <th className="ofc-cb" data-col="b" title="Bacalhau">
                B
              </th>
              <th className="ofc-cb" data-col="l" title="Liberação">
                L
              </th>
              <th>Liberação</th>
              <th className="gx-print">Ficha</th>
            </tr>
            <FilterRow filters={filters} />
          </thead>
          <tbody>
            {page.map((r) => {
              const inService = r.status === 'PENDENTE' || r.status === 'SERVICO';
              return (
                <tr key={r.key} data-ofc={r.status}>
                  <td className="gx-car">
                    <CarCode code={r.vehicleCode} />
                  </td>
                  <td className="gx-num">
                    {r.enteredAt ? when(r.enteredAt, now) : <span className="gx-muted">—</span>}
                  </td>
                  <td>
                    <Link className="ofc-os" to={`/os/${r.workOrderId}`}>
                      {r.workOrderCode}
                    </Link>
                  </td>
                  <td className="ofc-t" title={r.type}>
                    {r.typeLetter}
                  </td>
                  <td className="gx-fail">
                    <Failure row={r} />
                  </td>
                  <td className="gx-num">
                    <Eta row={r} now={now} />
                  </td>
                  <td className="gx-num">
                    {r.startedAt ? hm(r.startedAt) : <span className="gx-muted">—</span>}
                  </td>
                  <td className="gx-mech">
                    {r.mechanics.length ? (
                      r.mechanics.join(', ')
                    ) : (
                      <span className="gx-muted">—</span>
                    )}
                  </td>
                  <td>
                    <Status row={r} />
                  </td>
                  <Box
                    col="o"
                    on={r.status === 'OPERACAO'}
                    title={
                      r.status === 'OPERACAO'
                        ? 'Desmarque quando o carro chegar: abre a OS para a entrada'
                        : 'Operação'
                    }
                    onClick={r.status === 'OPERACAO' ? openOs(r) : undefined}
                  />
                  <Box
                    col="a"
                    on={r.status === 'AGUARDANDO'}
                    title={
                      r.status === 'AGUARDANDO' ? 'Desmarque para colocar na valeta' : 'Aguardando'
                    }
                    onClick={r.status === 'AGUARDANDO' ? () => actions.toValeta(r) : undefined}
                  />
                  <Box
                    col="b"
                    on={r.status === 'BACALHAU'}
                    title={
                      r.status === 'BACALHAU'
                        ? 'Bacalhau: a peça chega pela OS'
                        : inService && (r.queue?.tasks.length ?? 0) > 0
                          ? 'Marque para pedir a peça: abre a OS'
                          : 'Bacalhau'
                    }
                    onClick={
                      r.status === 'BACALHAU' || (inService && (r.queue?.tasks.length ?? 0) > 0)
                        ? openOs(r)
                        : undefined
                    }
                  />
                  <Box
                    col="l"
                    on={r.status === 'ENCERRADA'}
                    title={
                      r.status === 'ENCERRADA'
                        ? 'Liberado'
                        : r.canRelease
                          ? 'Marque para liberar o carro'
                          : 'Libera quando os serviços forem aprovados e o carro estiver limpo'
                    }
                    onClick={r.canRelease ? () => actions.release(r) : undefined}
                  />
                  <td className="gx-num">
                    {r.releasedAt ? when(r.releasedAt, now) : <span className="gx-muted">—</span>}
                  </td>
                  <td className="gx-print">
                    <PrintLink row={r} />
                  </td>
                </tr>
              );
            })}
            <FilterEmpty filters={filters} colSpan={15}>
              Nenhum carro com esses filtros.
            </FilterEmpty>
            {rows.length === 0 && (
              <tr>
                <td colSpan={15} className="gx-empty">
                  Nenhum carro aqui.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager pager={pager} label="fichas" />
    </section>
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
  const aguardando = rows
    .filter((r) => r.status === 'AGUARDANDO')
    .sort((a, b) => (a.queue?.position ?? 0) - (b.queue?.position ?? 0));
  const naValeta = rows.filter(
    (r) =>
      (r.status === 'PENDENTE' || r.status === 'SERVICO' || r.status === 'BACALHAU') &&
      !r.canRelease,
  );
  const liberar = rows.filter((r) => r.canRelease);
  const operacao = rows.filter((r) => r.status === 'OPERACAO');

  return (
    <>
      {counters}
      <Block
        title="Aguardando"
        hint="Na ordem da fila. Ao colocar na valeta, imprima a ficha para o mecânico."
        rows={aguardando}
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
        hint="Pendentes, em serviço e Bacalhau, com o próximo passo de cada um."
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
        hint="Ficha aberta, o carro segue rodando; a OS espera a oficina chamar."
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
