import { cloneElement, isValidElement, useEffect, useState, type ReactElement, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Tv } from 'lucide-react';
import {
  ReasonCodeList,
  UserRole,
  criticalityLabel,
  type QueueChangeRow,
  type VehicleClass,
  type QueueEntryRow,
  type ReasonCode,
  type ReorderQueueInput,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDateTime } from '@/lib/format';
import { toast } from '@/lib/toast';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { BrandLoader } from '@/components/brand/brand-loader';
import { SortableList } from '@/components/ui/sortable-cards';
import { useAuth } from '@/features/auth/use-auth';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { FailureFlags } from '@/components/ui/failure-flags';
import { BusRender } from '@/components/bus/bus-render';
import { PreventiveJoinSection } from '@/components/queue/preventive-join';
import { ServiceBoard } from '@/components/queue/service-board';
import { SituationPlate, situationOf } from '@/components/queue/situation';
import { PageReading } from '@/features/ia/page-reading';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Forecast, GarageKpis, KindBadge, OldestOpen, RecurrenceBadge, TaskLines, carInfo, kindOf, queueAge, recurrenceText, shortFailure, stageOwner, useGarageBoard } from '@/components/queue/garage-board';
import { useNow } from '@/features/alerts/alert-time';
import { useUiState } from '@/features/auth/use-ui-pref';
import { GarageSheet, type SheetMode } from '@/components/queue/garage-sheet';

const GRIP_LABEL = 'Arrastar para mudar a posição';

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
  // A Planilha (a tela da oficina, com as caixinhas O A B L) é a visão padrão de quem lidera a
  // garagem: Manutenção e Administrador. Os outros perfis abrem na fila e podem trocar. A chave
  // é nova de propósito: a escolha salva na fase de teste ('garagem.visao') não vale mais.
  const leads = user?.role === UserRole.MANUTENCAO || user?.role === UserRole.ADMIN;
  const [view, setView] = useUiState<'atual' | SheetMode>('garagem.vista', leads ? 'planilha' : 'atual');

  usePageHeader({
    eyebrow: 'Operação',
    title: 'Garagem',
    description:
      view === 'planilha'
        ? 'As fichas abertas na oficina. Marque a caixinha para mudar o status do carro; toda ação é confirmada com o PIN do Líder.'
        : 'Ordem automática por criticidade. Arraste o cartão para mudar a posição; toda mudança fica no histórico.',
    actions: (
      <>
        <div className="tp-segmented" role="radiogroup" aria-label="Visão da garagem">
          {(
            [
              ['atual', 'Atual'],
              ['planilha', 'Planilha'],
              ['etapas', 'Por etapa'],
            ] as const
          )
            // "Por etapa" segue em teste, só para o Administrador.
            .filter(([key]) => key !== 'etapas' || user?.role === UserRole.ADMIN)
            .map(([key, label]) => (
              <button key={key} type="button" role="radio" aria-checked={view === key} className={`tp-segmented__item${view === key ? ' is-active' : ''}`} onClick={() => setView(key)}>
                {label}
              </button>
            ))}
        </div>
        {/* A tela da TV da oficina: tela cheia, letra grande e tudo numa página só. */}
        <Link to="/fila/tv" className="tp-btn tp-btn--secondary tp-btn--sm">
          <Tv size={14} /> Modo TV
        </Link>
      </>
    ),
  });
  // O relógio da tela: a previsão e o tempo de cada serviço andam sem buscar de novo.
  const now = useNow(30_000);
  const board = useGarageBoard();

  const queue = useQuery({
    queryKey: ['queue'],
    queryFn: () => api.get<QueueEntryRow[]>('/queue'),
    refetchInterval: 20_000,
  });

  const rows = queue.data ?? [];
  const waiting = rows.filter((r) => r.status === 'WAITING').sort((a, b) => a.position - b.position);
  const inService = rows.filter((r) => r.status === 'IN_SERVICE');
  // O painel acompanha a fila: com ele aberto, a situação e os serviços seguem ao vivo.
  const selectedRow = selected ? rows.find((r) => r.id === selected.id) ?? null : null;
  // O carro saiu da fila com o painel aberto (liberado ou cancelado em outro aparelho): o painel
  // fecha e avisa, em vez de seguir mostrando o retrato da hora do clique.
  const selectedGone = selected !== null && queue.data !== undefined && selectedRow === null;
  const goneLabel = selected ? carLabel(selected.vehicleCode) : '';
  useEffect(() => {
    if (!selectedGone) return;
    setSelected(null);
    toast.info(`O carro ${goneLabel} saiu da fila`);
  }, [selectedGone, goneLabel]);

  const serverOrder = waiting.map((r) => r.id);
  const order = preview && serverOrder.includes(preview.id) ? moveTo(serverOrder, preview.id, preview.pos) : serverOrder;
  const byId = new Map(waiting.map((r) => [r.id, r]));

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
          {shortFailure(row.failureDescription)}
        </p>
        {((row.isSafety && label !== 'Segurança') || (row.isFastTrack && label !== 'Fast-track') || row.recentCorrectives > 1) && (
          <div className="queue-card__flags">
            {row.isSafety && label !== 'Segurança' && <span className="tp-badge tp-badge--danger">Segurança</span>}
            {row.isFastTrack && label !== 'Fast-track' && <span className="tp-badge tp-badge--brand">Fast-track</span>}
            <RecurrenceBadge row={row} />
          </div>
        )}
        <dl className="queue-card__facts">
          <div>
            <dt>OS</dt>
            <dd>{row.workOrderId ? <Link to={`/os/${row.workOrderId}`}>{row.workOrderCode}</Link> : '—'}</dd>
          </div>
          <div>
            <dt>Espera</dt>
            <dd>{queueAge(row, now)}</dd>
          </div>
          <div>
            <dt>Previsão de saída</dt>
            <dd><Forecast iso={row.estimatedCompletionAt} now={now} /></dd>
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

  if (view !== 'atual')
    return (
      <div className="gx-body">
        {/* Carro na oficina com a preventiva na tolerância: a hora de encaixar é antes de o serviço acabar. */}
        <PreventiveJoinSection place="fila" hideEmpty />
        <GarageSheet mode={view} />
      </div>
    );

  return (
    <>
      {/* O placar da garagem; o "i" de cada número diz o que entra na conta, e o número abre a lista. */}
      <GarageKpis waiting={order.flatMap((id) => byId.get(id) ?? [])} inService={inService} board={board.data} now={now} />
      <OldestOpen board={board.data} now={now} />

      <PageReading page="queue" subject="a garagem" />

      {/* A decisão de fazer a preventiva junto vem antes de o carro entrar na valeta. */}
      <PreventiveJoinSection place="fila" />

      <CollapsibleCard
        id="fila.valeta"
        className="tp-card"
        headClassName="tp-card__head"
        label="Na fila da garagem"
        head={
          <div>
            <h3>Na fila da garagem</h3>
            <span className="chart__hint">
              {canReorder ? 'a fila anda da esquerda para a direita; arraste o cartão para mudar a posição' : 'a fila anda da esquerda para a direita: o primeiro é o próximo a entrar'}
            </span>
          </div>
        }
      >

        {queue.isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : waiting.length === 0 ? (
          <div className="tp-table__empty">Nenhum carro na fila da garagem.</div>
        ) : (
          <div className="queue-cards queue-cards--lane" role="list" aria-label="Fila da garagem, na ordem de entrada">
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

      <ServiceBoard rows={inService} waitingCount={waiting.length} now={now} loading={queue.isPending} selectedId={selected?.id ?? null} onOpen={open} />

      <QueueDrawer
        // Chave nova a cada abertura: motivo e observação voltam vazios.
        key={selected ? selected.id : 'none'}
        entry={selectedRow}
        now={now}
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
  now,
  canReorder,
  maxPosition,
  onPreview,
  onClose,
  onChanged,
}: {
  entry: QueueEntryRow | null;
  /** O relógio da tela: a previsão do painel anda junto com a da linha. */
  now: number;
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
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível mover o carro na fila. Tente novamente.'),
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
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível iniciar o atendimento. Tente novamente.'),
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
  // O carro saiu da espera em outro aparelho (o atendimento começou): mover na fila não vale mais.
  const leftWaiting = moving && !!entry && entry.status !== 'WAITING';
  useEffect(() => {
    if (!leftWaiting) return;
    setMoving(false);
    onPreview(null);
  }, [leftWaiting, onPreview]);
  const carLabel = useCarLabel();

  if (!entry) return null;

  const canMove = entry.status === 'WAITING' && canReorder;
  const changes = history.data ?? [];

  return (
    <Drawer
      open
      onClose={close}
      eyebrow={entry.status === 'IN_SERVICE' ? 'Em atendimento' : `Posição ${entry.position} · aguardando`}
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
              {mutation.isPending ? 'Movendo' : `Mover para a posição ${toPosition}`}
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
                {start.isPending ? 'Iniciando' : 'Iniciar atendimento'}
              </button>
            )}
          </>
        )
      }
    >
      <dl className="tp-facts yard-facts">
        <div>
          <dt>Carro</dt>
          <dd>{carInfo(entry)}</dd>
        </div>
        <div>
          <dt>Tipo e criticidade</dt>
          <dd>
            {kindOf(entry)} · {criticalityLabel(entry.criticality)}
            <FailureFlags
              safety={entry.isSafety && criticalityLabel(entry.criticality) !== 'Segurança'}
              fastTrack={entry.isFastTrack && criticalityLabel(entry.criticality) !== 'Fast-track'}
            />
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
          <dt>Previsão de saída</dt>
          <dd><Forecast iso={entry.estimatedCompletionAt} now={now} /></dd>
        </div>
        {entry.stage && (
          <div>
            <dt>Status</dt>
            {/* A mesma placa da lista; ao lado, o nome inteiro da etapa e o que falta. */}
            <dd className="yard-fact">
              <SituationPlate stage={entry.stage} />
              <small>
                {[entry.stage.label === situationOf(entry.stage).label ? null : entry.stage.label, entry.stage.detail].filter(Boolean).join(' · ')}
              </small>
            </dd>
          </div>
        )}
        {entry.stage?.owner && (
          <div>
            <dt>Com quem está</dt>
            <dd>{[stageOwner(entry, now).who, stageOwner(entry, now).what].filter(Boolean).join(' · ')}</dd>
          </div>
        )}
        {recurrenceText(entry) && (
          <div>
            <dt>Reincidência</dt>
            <dd>{recurrenceText(entry)}</dd>
          </div>
        )}
      </dl>

      {/* Os serviços abertos, um a um: o que a linha da tabela resume em "Status" e "Com quem está". */}
      {!moving && entry.tasks.length > 0 && (
        <div className="tp-stack">
          <h3>Serviços abertos</h3>
          <TaskLines tasks={entry.tasks} now={now} failure={entry.failureDescription} />
        </div>
      )}

      {moving && (
        <div className="tp-stack">
          <h3>Mover na fila</h3>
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
