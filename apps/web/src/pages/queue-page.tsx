import { cloneElement, isValidElement, useState, type ReactElement, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  ReasonCodeList,
  UserRole,
  VEHICLE_TECHNOLOGY_LABELS,
  WORK_ORDER_TYPE_LABELS,
  criticalityLabel,
  type QueueChangeRow,
  type VehicleClass,
  type QueueEntryRow,
  type ReasonCode,
  type ReorderQueueInput,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDateTime } from '@/lib/format';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { SortableList } from '@/components/ui/sortable-cards';
import { useAuth } from '@/features/auth/use-auth';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { BusRender } from '@/components/bus/bus-render';
import { PreventiveJoinSection } from '@/components/queue/preventive-join';
import { PageReading } from '@/features/ia/page-reading';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { InfoTip } from '@/components/ui/info-tip';

const CRITICALITY_LABELS = ['Segurança', 'Fast-track', 'Preventiva', 'Socorro/PAM', 'Normal', 'OS manual', 'Adiada'] as const;

/** O tipo da OS: vai em cima, no selo da criticidade (que diz a prioridade na fila). */
const kindOf = (r: QueueEntryRow) => (r.workOrderType ? WORK_ORDER_TYPE_LABELS[r.workOrderType] : 'Sem OS');

/** Um selo só, em duas linhas: "CORRETIVA" em cima e a prioridade embaixo, na cor da prioridade. */
function KindBadge({ row }: { row: QueueEntryRow }) {
  const label = criticalityLabel(row.criticality);
  return (
    <span className={`tp-badge tp-badge--stacked ${criticalityTone(label)}`} title={`${kindOf(row)} · prioridade ${label}`}>
      <small>{kindOf(row)}</small>
      <span>{label}</span>
    </span>
  );
}
const GRIP_LABEL = 'Arrastar para mudar a posição';

/**
 * Modelo do chassi e tecnologia: com o prefixo, é como a garagem reconhece o carro (a placa não).
 * O lote fica de fora porque o prefixo já o mostra (80 = AR9, 81 = E8).
 */
const carInfo = (r: QueueEntryRow) => [r.vehicleModel, VEHICLE_TECHNOLOGY_LABELS[r.vehicleTechnology]].filter(Boolean).join(' · ');

/**
 * O número do cartão do topo abre, no hover (ou no toque), a lista do que ele conta:
 * cada carro com a OS e o dado ao lado. Vazio, diz que não há nenhum.
 */
function KpiList({ value, title, rows, side, empty }: {
  value: string;
  title: string;
  rows: QueueEntryRow[];
  side: (r: QueueEntryRow) => string;
  empty: string;
}) {
  const carLabel = useCarLabel();
  return (
    <InfoTip label={`Ver a lista: ${title}`} align="start" wide trigger={value} className="kpi-list">
      <b>{title}</b>
      {rows.length === 0 ? (
        <span>{empty}</span>
      ) : (
        <ol className="steps-tip__list">
          {rows.map((r) => (
            <li key={r.id}>
              <span>
                {carLabel(r.vehicleCode)} · {r.workOrderCode ?? '—'}
                <small>{r.failureDescription ?? 'sem falha registrada'}</small>
              </span>
              <span>{side(r)}</span>
            </li>
          ))}
        </ol>
      )}
    </InfoTip>
  );
}

/** Cor do selo de criticidade: só as faixas que furam a fila ganham cor forte. */
function criticalityTone(label: string): string {
  if (label === 'Segurança') return 'tp-badge--danger';
  if (label === 'Fast-track') return 'tp-badge--brand';
  if (label === 'Preventiva') return 'tp-badge--info';
  if (label === 'Socorro/PAM') return 'tp-badge--warning';
  return '';
}

/** Ordem com um carro levado para `pos` (1-based): é a prévia enquanto o motivo não é confirmado. */
function moveTo(ids: string[], id: string, pos: number): string[] {
  const without = ids.filter((k) => k !== id);
  const idx = Math.min(Math.max(pos, 1), ids.length) - 1;
  return [...without.slice(0, idx), id, ...without.slice(idx)];
}

/** Qual cartão o arrastar mudou de lugar: tirando ele, as duas ordens ficam iguais. */
function movedKey(prev: string[], next: string[]): string | null {
  const i = prev.findIndex((k, n) => k !== next[n]);
  if (i < 0) return null;
  const same = (k: string) => prev.filter((x) => x !== k).join() === next.filter((x) => x !== k).join();
  const up = next[i];
  return up !== undefined && same(up) ? up : (prev[i] ?? null);
}

/**
 * RF-07/08/09 — a fila de manutenção.
 *
 * A ordem padrão vem da criticidade. Quem aguarda valeta aparece em cartões,
 * na ordem da fila: ADMIN e PCM mudam a posição arrastando o cartão por
 * qualquer ponto, e a mudança vale ao soltar, sem confirmação; no painel do
 * carro dá para digitar a posição. Toda mudança fica no histórico da fila com
 * quem moveu. Até a API responder, a nova ordem é prévia: em erro, a lista
 * volta ao que o servidor diz.
 */
export function QueuePage() {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const carLabel = useCarLabel();
  // A API só aceita reordenar de ADMIN e PCM; os outros perfis veem a fila sem alça nem botão.
  const canReorder = user?.role === UserRole.ADMIN || user?.role === UserRole.PCM;
  const [selected, setSelected] = useState<QueueEntryRow | null>(null);
  const [preview, setPreview] = useState<{ id: string; pos: number } | null>(null);

  usePageHeader({
    eyebrow: 'Operação',
    title: 'Fila de manutenção',
    description: 'Ordem automática por criticidade. Arraste o cartão para mudar a posição; toda mudança fica no histórico.',
  });

  const queue = useQuery({
    queryKey: ['queue'],
    queryFn: () => api.get<QueueEntryRow[]>('/queue'),
    refetchInterval: 20_000,
  });

  const rows = queue.data ?? [];
  const waiting = rows.filter((r) => r.status === 'WAITING').sort((a, b) => a.position - b.position);
  const inService = rows.filter((r) => r.status === 'IN_SERVICE');

  const serverOrder = waiting.map((r) => r.id);
  const order = preview && serverOrder.includes(preview.id) ? moveTo(serverOrder, preview.id, preview.pos) : serverOrder;
  const byId = new Map(waiting.map((r) => [r.id, r]));

  // Filtros por coluna, salvos na conta: valem para a tabela de quem já está na valeta.
  const filters = useTableFilters('fila', inService, [
    { key: 'vehicle', kind: 'text', label: 'carro', get: (r) => `${r.vehicleCode} ${carLabel(r.vehicleCode)} ${carInfo(r)}`, placeholder: 'Prefixo, modelo' },
    { key: 'failure', kind: 'text', label: 'falha', get: (r) => `${r.failureDescription ?? ''}${r.isSafety ? ' segurança' : ''}${r.isFastTrack ? ' fast-track' : ''}` },
    { key: 'criticality', kind: 'select', label: 'criticidade', get: (r) => criticalityLabel(r.criticality), options: CRITICALITY_LABELS },
    { key: 'workOrder', kind: 'text', label: 'ordem de serviço', get: (r) => (r.workOrderId ? r.workOrderCode : ''), placeholder: 'Código' },
    { key: 'waiting', kind: 'number', label: 'espera em horas', get: (r) => r.waitingHours, placeholder: 'horas' },
    { key: 'eta', kind: 'text', label: 'previsão', get: (r) => (r.estimatedCompletionAt ? formatDateTime(r.estimatedCompletionAt) : ''), placeholder: 'dd/mm' },
  ], { car: (r) => r.vehicleCode });
  const pager = usePager('fila', filters.rows.length, filters.resetKey);

  // Enquanto o arrasto salva, a prévia segura a nova ordem: abrir ou fechar o painel não a desfaz.
  const open = (row: QueueEntryRow) => {
    setSelected(row);
    if (!reorder.isPending) setPreview(null);
  };
  const close = () => {
    setSelected(null);
    if (!reorder.isPending) setPreview(null);
  };

  // Soltar o cartão já muda a posição: a prévia segura a nova ordem até a fila recarregada chegar.
  const reorder = useMutation({
    meta: { success: 'Posição alterada na fila' },
    mutationFn: (body: ReorderQueueInput) => api.post<QueueEntryRow[]>('/queue/reorder', body),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['queue'] }).finally(() => setPreview(null)),
  });
  const onDrop = (next: string[]) => {
    const id = movedKey(serverOrder, next);
    if (!id || !byId.has(id) || reorder.isPending) return;
    const pos = next.indexOf(id) + 1;
    setPreview({ id, pos });
    reorder.mutate({ queueEntryId: id, toPosition: pos });
  };

  const card = (row: QueueEntryRow, index: number) => (grip: ReactNode) => {
    // O cartão inteiro arrasta; a alça fica como sinal visual de que dá para mover.
    const label = criticalityLabel(row.criticality);
    // A alça vem pronta do SortableList; aqui só ganha o nome que fala de posição.
    const namedGrip = isValidElement(grip)
      ? cloneElement(grip as ReactElement<{ title?: string; 'aria-label'?: string }>, { title: GRIP_LABEL, 'aria-label': GRIP_LABEL })
      : grip;
    return (
      <article className={`tp-card queue-card${selected?.id === row.id ? ' is-selected' : ''}`}>
        <header className="queue-card__head">
          {canReorder && namedGrip}
          <span className="queue-card__pos" aria-hidden>{index + 1}º</span>
          <span className="queue-card__order">{index === 0 ? 'Próximo a entrar' : `${index} ${index === 1 ? 'carro' : 'carros'} na frente`}</span>
          <KindBadge row={row} />
        </header>
        {/* O carro como no Quadro de OS: a figura do ônibus pela classe, tecnologia e estado. */}
        <div className="queue-card__vehicle">
          <span className="wob-card__render">
            <BusRender
              vehicleClass={row.vehicleClass as VehicleClass | null}
              technology={row.vehicleTechnology}
              status={row.vehicleStatus}
              code={row.vehicleCode}
              width={96}
              title={`Carro ${carLabel(row.vehicleCode)}`}
            />
          </span>
          <div className="queue-card__car">
            <strong><CarCode code={row.vehicleCode} /></strong>
            <span className="tp-muted">{carInfo(row)}</span>
          </div>
        </div>
        <p className="queue-card__failure">
          {row.failureDescription ?? '—'}
        </p>
        {((row.isSafety && label !== 'Segurança') || (row.isFastTrack && label !== 'Fast-track')) && (
          <div className="queue-card__flags">
            {row.isSafety && label !== 'Segurança' && <span className="tp-badge tp-badge--danger">segurança</span>}
            {row.isFastTrack && label !== 'Fast-track' && <span className="tp-badge tp-badge--brand">fast-track</span>}
          </div>
        )}
        <dl className="queue-card__facts">
          <div>
            <dt>OS</dt>
            <dd>{row.workOrderId ? <Link to={`/os/${row.workOrderId}`}>{row.workOrderCode}</Link> : '—'}</dd>
          </div>
          <div>
            <dt>Espera</dt>
            <dd>{row.waitingHours}h</dd>
          </div>
          <div>
            <dt>Previsão</dt>
            <dd>{row.estimatedCompletionAt ? formatDateTime(row.estimatedCompletionAt) : '—'}</dd>
          </div>
        </dl>
        <footer className="queue-card__actions">
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => open(row)}>
            Histórico
          </button>
        </footer>
      </article>
    );
  };

  return (
    <>
      {/* Números fixos da fila; o "i" de cada um diz exatamente o que entra na conta. */}
      <div className="tp-kpi-row">
        <div className="tp-kpi">
          <span className="tp-kpi__label">
            Aguardando valeta
            <InfoTip label="O que é Aguardando valeta" align="start" className="fleet-tip">
              <b>Aguardando valeta</b>
              <span>Carros na fila que ainda não entraram em atendimento. Estão nos cartões logo abaixo, na ordem em que vão para a valeta: pela criticidade da falha ou como o ADMIN e o PCM arrastaram.</span>
            </InfoTip>
          </span>
          <strong className="tp-kpi__value">
            <KpiList value={String(waiting.length)} title="Aguardando valeta, na ordem da fila" rows={order.flatMap((id) => byId.get(id) ?? [])} side={(r) => `${r.waitingHours}h`} empty="Nenhum carro aguardando valeta." />
          </strong>
        </div>
        <div className="tp-kpi tp-kpi--brand">
          <span className="tp-kpi__label">
            Em atendimento
            <InfoTip label="O que é Em atendimento" align="start" className="fleet-tip">
              <b>Em atendimento</b>
              <span>Carros que já saíram da espera e estão com a OS em atuação na oficina. A lista é a da seção Em atendimento, mais abaixo.</span>
            </InfoTip>
          </span>
          <strong className="tp-kpi__value">
            <KpiList value={String(inService.length)} title="Em atendimento" rows={inService} side={(r) => `${r.waitingHours}h`} empty="Nenhum carro em atendimento." />
          </strong>
        </div>
        <div className={`tp-kpi ${waiting.some((r) => r.isSafety) ? 'tp-kpi--danger' : ''}`}>
          <span className="tp-kpi__label">
            Falhas de segurança
            <InfoTip label="O que é Falhas de segurança" align="start" className="fleet-tip">
              <b>Falhas de segurança</b>
              <span>Quantos carros aguardando valeta têm falha de segurança, marcada no evento ou no catálogo de falhas. Eles entram na fila à frente dos carros de criticidade menor. Os que já estão em atendimento não entram nesta conta. O cartão fica vermelho quando há pelo menos um.</span>
            </InfoTip>
          </span>
          <strong className="tp-kpi__value">
            <KpiList value={String(waiting.filter((r) => r.isSafety).length)} title="Falhas de segurança aguardando valeta" rows={waiting.filter((r) => r.isSafety)} side={(r) => `${r.position}º na fila`} empty="Nenhum carro com falha de segurança aguardando valeta." />
          </strong>
        </div>
        <div className="tp-kpi">
          <span className="tp-kpi__label">
            Espera mais longa
            <InfoTip label="O que é Espera mais longa" align="start" className="fleet-tip">
              <b>Espera mais longa</b>
              <span>Há quantas horas o carro que espera há mais tempo entrou na fila. Só conta quem ainda aguarda valeta; sem carro aguardando, aparece um traço.</span>
            </InfoTip>
          </span>
          <strong className="tp-kpi__value">
            {waiting.length ? (
              <KpiList value={`${Math.max(...waiting.map((r) => r.waitingHours))}h`} title="Esperas mais longas na fila" rows={[...waiting].sort((a, b) => b.waitingHours - a.waitingHours).slice(0, 5)} side={(r) => `${r.waitingHours}h`} empty="" />
            ) : (
              '—'
            )}
          </strong>
        </div>
      </div>

      <PageReading page="queue" subject="a garagem" />

      {/* A decisão de fazer a preventiva junto vem antes de o carro entrar na valeta. */}
      <PreventiveJoinSection place="fila" />

      <CollapsibleCard
        id="fila.valeta"
        className="tp-card"
        headClassName="tp-card__head"
        label="Aguardando valeta"
        head={
          <div>
            <h3>Aguardando valeta</h3>
            <span className="chart__hint">
              {canReorder ? 'a fila anda da esquerda para a direita; arraste o cartão para mudar a posição' : 'a fila anda da esquerda para a direita: o primeiro é o próximo a entrar'}
            </span>
          </div>
        }
      >

        {queue.isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : waiting.length === 0 ? (
          <div className="tp-table__empty">Nenhum carro aguardando valeta.</div>
        ) : (
          <div className="queue-cards queue-cards--lane" role="list" aria-label="Fila para a valeta, na ordem de entrada">
            <SortableList
              grid
              // Um arrasto por vez: enquanto o anterior salva, os cartões ficam parados.
              anywhere={canReorder && !reorder.isPending}
              order={order}
              onReorder={onDrop}
              items={order.flatMap((id, i) => {
                const row = byId.get(id);
                return row ? [{ key: id, render: card(row, i) }] : [];
              })}
            />
          </div>
        )}
      </CollapsibleCard>

      <CollapsibleCard
        id="fila.atendimento"
        className="tp-card"
        headClassName="tp-card__head"
        label="Em atendimento"
        head={
          <>
            <div>
              <h3>Em atendimento</h3>
              <span className="chart__hint">clique num carro para ver o histórico</span>
            </div>
            <FilterTools filters={filters} />
          </>
        }
      >

        {queue.isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : inService.length === 0 ? (
          <div className="tp-table__empty">Nenhum carro em atendimento.</div>
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters">
              <thead>
                <tr>
                  <th>Carro</th>
                  <th>Falha</th>
                  <th>Tipo e criticidade</th>
                  <th>OS</th>
                  <th className="is-num">Espera</th>
                  <th>Previsão</th>
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={6}>Nenhum carro com esses filtros.</FilterEmpty>
                {pager.slice([...filters.rows]).map((row) => (
                  <tr
                    key={row.id}
                    className={`is-clickable${row.isSafety ? ' is-danger' : ''}${selected?.id === row.id ? ' is-selected' : ''}`}
                    onClick={() => open(row)}
                    tabIndex={0}
                    onKeyDown={(e) => e.key === 'Enter' && open(row)}
                  >
                    <td className="is-strong">
                      <CarCode code={row.vehicleCode} />
                      <span className="pvr__sub">{carInfo(row)}</span>
                    </td>
                    <td>
                      {row.failureDescription ?? '—'}
                      {/* Como no cartão: a marca só aparece quando a criticidade ao lado não diz a mesma coisa. */}
                      {row.isSafety && criticalityLabel(row.criticality) !== 'Segurança' && <span className="tp-badge tp-badge--danger" style={{ marginLeft: 6 }}>segurança</span>}
                      {row.isFastTrack && criticalityLabel(row.criticality) !== 'Fast-track' && <span className="tp-badge tp-badge--brand" style={{ marginLeft: 6 }}>fast-track</span>}
                    </td>
                    <td>
                      <KindBadge row={row} />
                    </td>
                    <td className="tp-muted">
                      {row.workOrderId ? (
                        <Link to={`/os/${row.workOrderId}`} onClick={(e) => e.stopPropagation()}>
                          {row.workOrderCode}
                        </Link>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="is-num">{row.waitingHours}h</td>
                    <td className="tp-muted">
                      {row.estimatedCompletionAt ? formatDateTime(row.estimatedCompletionAt) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={pager} label="carros" />
          </div>
        )}
      </CollapsibleCard>

      <QueueDrawer
        // Chave nova a cada abertura: motivo e observação voltam vazios.
        key={selected ? selected.id : 'none'}
        entry={selected}
        canReorder={canReorder}
        maxPosition={waiting.length}
        onPreview={(pos) => setPreview(selected && pos !== null ? { id: selected.id, pos } : null)}
        onClose={close}
        onChanged={() => {
          setSelected(null);
          // A prévia segura a nova ordem até a fila recarregada chegar, sem piscar a antiga.
          void queryClient.invalidateQueries({ queryKey: ['queue'] }).finally(() => setPreview(null));
        }}
      />
    </>
  );
}

function QueueDrawer({
  entry,
  canReorder,
  maxPosition,
  onPreview,
  onClose,
  onChanged,
}: {
  entry: QueueEntryRow | null;
  canReorder: boolean;
  maxPosition: number;
  onPreview: (pos: number | null) => void;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [moving, setMoving] = useState(false);
  const [toPosition, setToPosition] = useState(entry?.position ?? 1);
  const [reasonCodeId, setReasonCodeId] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const history = useQuery({
    queryKey: ['queue', entry?.id, 'history'],
    queryFn: () => api.get<QueueChangeRow[]>(`/queue/${entry?.id}/history`),
    enabled: Boolean(entry),
  });

  const reasons = useQuery({
    queryKey: ['reason-codes', ReasonCodeList.QUEUE_PRIORITY],
    queryFn: () => api.get<ReasonCode[]>(`/catalog/reason-codes?list=${ReasonCodeList.QUEUE_PRIORITY}`),
    enabled: moving,
  });

  const mutation = useMutation({
    meta: { success: 'Fila reordenada — motivo registrado' },
    mutationFn: (body: ReorderQueueInput) => api.post<QueueEntryRow[]>('/queue/reorder', body),
    onSuccess: () => {
      setMoving(false);
      setError(null);
      onChanged();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao mover'),
  });

  // Iniciar atendimento tira o carro da fila: é a OS que entra em execução; as sub-OS vêm depois.
  const start = useMutation({
    meta: { success: 'Atendimento iniciado — o carro saiu da fila' },
    mutationFn: () => api.post<unknown>(`/work-orders/${entry?.workOrderId}/start`),
    onSuccess: () => {
      setError(null);
      onChanged();
      onClose();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao iniciar o atendimento'),
  });

  const close = () => {
    setMoving(false);
    setError(null);
    onClose();
  };
  const cancelMove = () => {
    setMoving(false);
    onPreview(null);
  };
  const carLabel = useCarLabel();

  if (!entry) return null;

  const canMove = entry.status === 'WAITING' && canReorder;
  const changes = history.data ?? [];

  return (
    <Drawer
      open
      onClose={close}
      eyebrow={`Posição ${entry.position} · ${entry.status === 'IN_SERVICE' ? 'em atendimento' : 'aguardando'}`}
      title={`Carro ${carLabel(entry.vehicleCode)}`}
      description={entry.failureDescription ?? undefined}
      footer={
        moving ? (
          <>
            <button type="button" className="tp-btn tp-btn--ghost" onClick={cancelMove}>
              Cancelar
            </button>
            <button
              type="button"
              className="tp-btn tp-btn--primary"
              disabled={mutation.isPending}
              onClick={() => {
                setError(null);
                mutation.mutate({ queueEntryId: entry.id, toPosition, reasonCodeId: reasonCodeId || undefined, note: note || undefined });
              }}
            >
              {mutation.isPending ? 'Movendo…' : `Mover para a posição ${toPosition}`}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="tp-btn tp-btn--ghost" onClick={close}>
              Fechar
            </button>
            {canMove && (
              <button
                type="button"
                className="tp-btn tp-btn--secondary"
                onClick={() => {
                  setToPosition(entry.position);
                  setMoving(true);
                  onPreview(entry.position);
                }}
              >
                Mover na fila
              </button>
            )}
            {entry.status === 'WAITING' && entry.workOrderId && (
              <button type="button" className="tp-btn tp-btn--primary" disabled={start.isPending} onClick={() => start.mutate()}>
                {start.isPending ? 'Iniciando…' : 'Iniciar atendimento'}
              </button>
            )}
          </>
        )
      }
    >
      <dl className="tp-facts">
        <div>
          <dt>Carro</dt>
          <dd>{carInfo(entry)}</dd>
        </div>
        <div>
          <dt>Tipo e criticidade</dt>
          <dd>
            {kindOf(entry)} · {criticalityLabel(entry.criticality)}
            {entry.isSafety && criticalityLabel(entry.criticality) !== 'Segurança' && <span className="tp-badge tp-badge--danger" style={{ marginLeft: 6 }}>segurança</span>}
            {entry.isFastTrack && criticalityLabel(entry.criticality) !== 'Fast-track' && <span className="tp-badge tp-badge--brand" style={{ marginLeft: 6 }}>fast-track</span>}
          </dd>
        </div>
        <div>
          <dt>Evento</dt>
          <dd>{entry.eventCode ?? '—'}</dd>
        </div>
        <div>
          <dt>OS</dt>
          <dd>{entry.workOrderId ? <Link to={`/os/${entry.workOrderId}`}>{entry.workOrderCode}</Link> : '—'}</dd>
        </div>
        <div>
          <dt>Na fila desde</dt>
          <dd>{formatDateTime(entry.enteredAt)}</dd>
        </div>
        <div>
          <dt>Previsão</dt>
          <dd>{entry.estimatedCompletionAt ? formatDateTime(entry.estimatedCompletionAt) : '—'}</dd>
        </div>
      </dl>

      {moving && (
        <div className="tp-stack">
          <h3>Mover na fila (RF-08)</h3>
          <p className="tp-muted">
            Todos os carros atrás terão a previsão recalculada e os interessados serão notificados.
          </p>
          <div className="tp-field">
            <label className="tp-label" htmlFor="mv-pos">Nova posição</label>
            <input
              id="mv-pos"
              className="tp-input tp-input--num"
              type="number"
              min={1}
              max={maxPosition}
              value={toPosition}
              onChange={(e) => {
                // Acima do último lugar vira o último: o botão nunca promete posição que não existe.
                const pos = Math.min(Number(e.target.value), Math.max(maxPosition, 1));
                setToPosition(pos);
                // A fila atrás do painel acompanha o número digitado, ainda só como prévia.
                if (pos >= 1) onPreview(pos);
              }}
            />
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="mv-reason">Motivo</label>
            <select id="mv-reason" className="tp-select" value={reasonCodeId} onChange={(e) => setReasonCodeId(e.target.value)}>
              <option value="">Sem motivo</option>
              {(reasons.data ?? []).filter((r) => r.code !== 'SISTEMA' && r.code !== 'TELA').map((r) => (
                <option key={r.id} value={r.id}>
                  {r.code} — {r.description}
                </option>
              ))}
            </select>
            <span className="tp-help">Opcional: fica no histórico junto com a mudança.</span>
          </div>
          <div className="tp-field">
            <label className="tp-label" htmlFor="mv-note">Observação</label>
            <input id="mv-note" className="tp-input" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          {error && <div className="tp-alert tp-alert--danger">{error}</div>}
        </div>
      )}

      {!moving && (
        <div className="tp-stack">
          <h3>Histórico de posição</h3>
          {history.isPending ? (
            <BrandLoader size={44} label="Carregando" />
          ) : changes.length === 0 ? (
            <p className="tp-muted">Nenhuma mudança de posição registrada.</p>
          ) : (
            <ol className="tp-timeline">
              {changes.map((c) => (
                <li key={c.id}>
                  <strong>
                    {c.fromPosition === null ? `Entrou na posição ${c.toPosition}` : `${c.fromPosition} → ${c.toPosition}`}
                  </strong>
                  <span>
                    {c.reasonCode} — {c.reasonDescription}
                  </span>
                  <span className="tp-timeline__meta">
                    {c.isSystemGenerated ? 'pelo sistema' : (c.actorName ?? 'usuário')} · {formatDateTime(c.createdAt)}
                  </span>
                  {c.note && <em className="tp-muted">{c.note}</em>}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </Drawer>
  );
}
