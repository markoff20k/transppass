import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  KIT_STATUS_LABELS,
  KitSeparationStatus,
  ReasonCodeList,
  SCHEDULE_STATUS_LABELS,
  ScheduleStatus,
  VEHICLE_TECHNOLOGY_LABELS,
  scheduleDay,
  scheduleStartInstant,
  scheduleStartTime,
  type ReasonCode,
  type ScheduleDetail,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDateTime, formatNumber, formatScheduleDay } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { Drawer } from '@/components/ui/drawer';
import { BrandLoader } from '@/components/brand/brand-loader';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { MISSED_STOP, missedStop, scheduleBadge } from './stops';
import './schedule-drawer.css';

const SCOPE_RENAMED = { pacote: 'Pacote', backlog: 'Pendência', Backlog: 'Pendência' };

/** Reprogramar troca o dia e mantém a hora de início (Brasília) que a parada já tinha; sem data, 8h. */
function keptStartTime(plannedDate: string | null | undefined): string {
  if (!plannedDate) return '08:00';
  // Só a data (meia-noite UTC): a parada não tinha hora gravada, vale 8h.
  return scheduleStartTime(plannedDate) ?? '08:00';
}

/**
 * Detalhe da parada preventiva: situação, travas da saída da escala, escopo e as ações de quem
 * programa (reprogramar, cancelar, reservar equipe, confirmar, dar entrada). Em janela larga, a
 * parada fica à esquerda e o escopo à direita, sem rolagem interna; com escopo longo só a tabela rola.
 * `start="reschedule"` abre direto em Reprogramar (o próximo passo da parada que não aconteceu).
 */
export function ScheduleDrawer({ id, today, start = 'view', onClose, onChanged }: { id: string | null; today: string; start?: 'view' | 'reschedule'; onClose: () => void; onChanged: () => void }) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<'view' | 'reschedule' | 'team' | 'cancel'>(start);
  const [toDate, setToDate] = useState('');
  const [reasonCodeId, setReasonCodeId] = useState('');
  const [note, setNote] = useState('');
  // Cancelar o agendamento tem motivo e observação próprios: o que foi escolhido em Reprogramar não vaza para cá.
  const [cancelReasonId, setCancelReasonId] = useState('');
  const [cancelNote, setCancelNote] = useState('');
  const [specialtyId, setSpecialtyId] = useState('');
  const [headcount, setHeadcount] = useState('1');
  const [error, setError] = useState<string | null>(null);
  // Reprogramar e reservar equipe têm menos conteúdo que o detalhe: o corpo guarda a altura que tinha, e o painel não encolhe na troca.
  const bodyRef = useRef<HTMLDivElement>(null);
  const [heldHeight, setHeldHeight] = useState<number | undefined>();
  const enter = (next: 'reschedule' | 'team' | 'cancel') => {
    const box = bodyRef.current?.parentElement;
    if (box) {
      const cs = getComputedStyle(box);
      setHeldHeight(Math.floor(box.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)));
    }
    setMode(next);
  };

  const detail = useQuery({ queryKey: ['scheduling', 'detail', id], queryFn: () => api.get<ScheduleDetail>(`/scheduling/${id}`), enabled: Boolean(id) });
  // Aberto direto em Reprogramar: o campo começa no dia que a parada tinha, como pelo botão do painel.
  const seeded = useRef(false);
  useEffect(() => {
    if (start !== 'reschedule' || seeded.current || !detail.data) return;
    seeded.current = true;
    if (detail.data.plannedDate) setToDate(scheduleDay(detail.data.plannedDate));
  }, [start, detail.data]);
  const reasons = useQuery({ queryKey: ['reason-codes', ReasonCodeList.SCHEDULE_RESCHEDULE], queryFn: () => api.get<ReasonCode[]>(`/catalog/reason-codes?list=${ReasonCodeList.SCHEDULE_RESCHEDULE}`), enabled: mode === 'reschedule' || mode === 'cancel' });
  const specialties = useQuery({ queryKey: ['specialties'], queryFn: () => api.get<{ id: string; name: string }[]>('/catalog/specialties'), enabled: mode === 'team' });

  const call = useMutation({
    meta: { success: 'Parada atualizada' },
    mutationFn: ({ path, body }: { path: string; body?: unknown }) => api.post<ScheduleDetail>(`/scheduling/${id}/${path}`, body),
    onSuccess: () => {
      setMode('view');
      setError(null);
      void detail.refetch();
      onChanged();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível atualizar a parada. Tente novamente.'),
  });

  const close = () => {
    setMode('view');
    setError(null);
    onClose();
  };

  // Cancelado, o painel fecha: a parada sai da lista, o kit sai da fila e o carro volta às Preventivas na tolerância.
  const cancel = useMutation({
    meta: { success: 'Agendamento cancelado' },
    mutationFn: () => api.post<ScheduleDetail>(`/scheduling/${id}/cancel`, { reasonCodeId: cancelReasonId, note: cancelNote.trim() || undefined }),
    onSuccess: () => {
      onChanged();
      void queryClient.invalidateQueries({ queryKey: ['actions'] });
      close();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível cancelar o agendamento. Tente novamente.'),
  });

  const scopeFilters = useTableFilters('preventiva.escopo', detail.data?.scope ?? [], [
    { key: 'item', kind: 'text', label: 'item', get: (s) => s.description, placeholder: 'Descrição' },
    { key: 'kind', kind: 'select', label: 'origem', get: (s) => (s.kind === 'task' ? 'Pacote' : 'Pendência'), all: 'Todas', renamed: SCOPE_RENAMED },
    { key: 'specialty', kind: 'select', label: 'especialidade', get: (s) => s.specialtyName, all: 'Todas' },
    { key: 'minutes', kind: 'number', label: 'minutos', get: (s) => s.estimatedMinutes },
  ]);

  // Um conjunto de obrigatórios por modo: reprogramar e reservar equipe.
  const rescheduleReq = useRequired([
    { id: 'rs-date', label: 'Nova data', ok: Boolean(toDate) },
    { id: 'rs-reason', label: 'Motivo', ok: Boolean(reasonCodeId) },
  ]);
  const teamReq = useRequired([
    { id: 'tm-spec', label: 'Especialidade', ok: Boolean(specialtyId) },
    // Vazio iria como 0 e o servidor recusa: de 1 a 20 pessoas.
    { id: 'tm-n', label: 'Pessoas', ok: Number(headcount) >= 1 && Number(headcount) <= 20 },
  ]);
  const cancelReq = useRequired([{ id: 'cn-reason', label: 'Motivo', ok: Boolean(cancelReasonId) }]);
  const carLabel = useCarLabel();

  if (!id) return null;
  const d = detail.data;
  const role = user?.role;
  const canStock = role === 'ESTOQUE' || role === 'ADMIN';
  const canMaint = role === 'MANUTENCAO' || role === 'ADMIN';
  const canPcm = role === 'PCM' || role === 'ADMIN';
  // Só a parada que ainda não virou OS: com a OS aberta, quem desiste é a OS.
  const canCancel =
    Boolean(d) && canPcm && !d!.workOrderId && (d!.status === ScheduleStatus.PLANNED || d!.status === ScheduleStatus.CONFIRMED || d!.status === ScheduleStatus.RESCHEDULED);
  const plannedTime = d?.plannedDate ? scheduleStartTime(d.plannedDate) : null;
  const kitToCancel = d?.kit?.status === KitSeparationStatus.PENDING || d?.kit?.status === KitSeparationStatus.SEPARATED;
  // A data passou e o carro não entrou: o próximo passo do painel é reprogramar (iniciar a parada segue disponível).
  const missed = Boolean(d) && missedStop(d!, today);
  const canReschedule = Boolean(d) && d!.status !== ScheduleStatus.IN_EXECUTION && d!.status !== ScheduleStatus.DONE && d!.status !== ScheduleStatus.CANCELLED && canPcm;
  const rescheduleButton = (primary: boolean) => (
    <button type="button" className={`tp-btn ${primary ? 'tp-btn--primary' : 'tp-btn--secondary'}`} onClick={() => { setToDate(d?.plannedDate ? scheduleDay(d.plannedDate) : ''); enter('reschedule'); }}>
      Reprogramar
    </button>
  );
  // Pedido para abrir em Reprogramar numa parada que não aceita mais (ou sem permissão): fica o detalhe.
  if (d && mode === 'reschedule' && !canReschedule) setMode('view');
  // Um botão principal por painel: com a parada que não aconteceu, ele é o Reprogramar.
  const mainAction = missed && canReschedule ? 'tp-btn--secondary' : 'tp-btn--primary';

  // Em duas colunas: à esquerda a parada e as travas, à direita o escopo. Com escopo longo, só a tabela dele rola.
  const split = mode !== 'cancel';
  const scopeBlock = d && (
    <div className="pvr-stop__scope">
      <div className="tp-card__head">
        <h3>Escopo: pacote e pendências · {d.scope.length} {d.scope.length === 1 ? 'item' : 'itens'}</h3>
        <FilterTools filters={scopeFilters} />
      </div>
      <div className="tp-table-wrap pvr-stop__scope-table">
        <table className="tp-table tp-table--filters">
          <thead>
            <tr><th>Item</th><th>Origem</th><th>Especialidade</th><th className="is-num">Min</th></tr>
            <FilterRow filters={scopeFilters} />
          </thead>
          <tbody>
            <FilterEmpty filters={scopeFilters} colSpan={4}>Nenhum item com esses filtros.</FilterEmpty>
            {scopeFilters.rows.map((s) => (
              <tr key={s.id}>
                <td className="is-wrap">{s.description}</td>
                <td className={s.kind === 'backlog' ? 'pvr-origin is-backlog' : 'pvr-origin'}>{s.kind === 'task' ? 'Pacote' : 'Pendência'}</td>
                <td className="tp-muted">{s.specialtyName ?? '—'}</td>
                <td className="is-num">{s.estimatedMinutes ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );

  return (
    <Drawer
      open
      onClose={close}
      wide
      className="pvr-drawer"
      eyebrow={d ? `${d.planName} · ${d.packageName}` : 'Parada preventiva'}
      title={d ? `Carro ${carLabel(d.vehicleCode)} · ${formatNumber(d.targetKm)} km` : 'Carregando'}
      description={d ? `${VEHICLE_TECHNOLOGY_LABELS[d.technology]} · km atual ${formatNumber(d.currentKm)}` : undefined}
      footer={
        d && mode === 'view' ? (
          <>
            <button type="button" className="tp-btn tp-btn--ghost pvr-foot__start" onClick={close}>Fechar</button>
            {canCancel && (
              <button type="button" className="tp-btn tp-btn--ghost is-danger" onClick={() => { setCancelReasonId(''); setCancelNote(''); setError(null); enter('cancel'); }}>
                Cancelar agendamento
              </button>
            )}
            {canReschedule && !missed && rescheduleButton(false)}
            {d.status === ScheduleStatus.PLANNED && d.kit && !d.kitReady && canStock && (
              <button type="button" className="tp-btn tp-btn--secondary" disabled={call.isPending} onClick={() => call.mutate({ path: 'kit/separate' })}>Kit separado</button>
            )}
            {d.status === ScheduleStatus.PLANNED && !d.teamReserved && canMaint && (
              <button type="button" className="tp-btn tp-btn--secondary" onClick={() => enter('team')}>Reservar equipe</button>
            )}
            {d.status === ScheduleStatus.PLANNED && canPcm && (
              <button type="button" className={`tp-btn ${mainAction}`} disabled={!d.canLeaveSchedule || call.isPending} title={d.canLeaveSchedule ? undefined : d.blockingReasons.join('; ')} onClick={() => call.mutate({ path: 'confirm' })}>
                Confirmar saída da escala
              </button>
            )}
            {d.status === ScheduleStatus.CONFIRMED && (canPcm || canMaint) && (
              <button type="button" className={`tp-btn ${mainAction}`} disabled={call.isPending} onClick={() => call.mutate({ path: 'start' })}>
                Dar entrada na garagem
              </button>
            )}
            {canReschedule && missed && rescheduleButton(true)}
          </>
        ) : mode === 'reschedule' ? (
          <>
            <MissingHint req={rescheduleReq} />
            <button type="button" className="tp-btn tp-btn--ghost" onClick={() => setMode('view')}>Voltar</button>
            <button type="button" className="tp-btn tp-btn--primary" disabled={!rescheduleReq.complete || call.isPending} onClick={() => call.mutate({ path: 'reschedule', body: { toDate: scheduleStartInstant(toDate, keptStartTime(d?.plannedDate)), reasonCodeId, note: note || undefined } })}>
              Reprogramar
            </button>
          </>
        ) : mode === 'cancel' ? (
          <>
            <MissingHint req={cancelReq} />
            <button type="button" className="tp-btn tp-btn--ghost" disabled={cancel.isPending} onClick={() => { setError(null); setMode('view'); }}>Voltar</button>
            <button type="button" className="tp-btn tp-btn--danger" disabled={!cancelReq.complete || cancel.isPending} onClick={() => cancel.mutate()}>
              {cancel.isPending ? 'Cancelando' : 'Cancelar agendamento'}
            </button>
          </>
        ) : mode === 'team' ? (
          <>
            <MissingHint req={teamReq} />
            <button type="button" className="tp-btn tp-btn--ghost" onClick={() => setMode('view')}>Voltar</button>
            <button type="button" className="tp-btn tp-btn--primary" disabled={!teamReq.complete || call.isPending} onClick={() => call.mutate({ path: 'team', body: { specialtyId, headcount: Number(headcount) } })}>
              Reservar
            </button>
          </>
        ) : null
      }
    >
      {!d ? (
        <BrandLoader size={44} label="Carregando" />
      ) : (
        <div ref={bodyRef} className={`pvr-stop${split ? ' pvr-stop--split' : ''}`} style={mode === 'view' ? undefined : { minHeight: heldHeight }}>
          <div className="pvr-stop__main">
          {missed && mode === 'view' && (
            <div className="tp-alert tp-alert--pending" role="status">
              A parada de {formatScheduleDay(d.plannedDate!).slice(0, 5)} não aconteceu: o carro seguiu rodando.
            </div>
          )}
          <div className="tp-row">
            {missed ? (
              <span className="tp-badge tp-badge--status tp-badge--pending">{MISSED_STOP}</span>
            ) : (
              <span className={`tp-badge tp-badge--status ${scheduleBadge(d.status)}`}>{SCHEDULE_STATUS_LABELS[d.status]}</span>
            )}
            {d.workOrderId && <Link to={`/os/${d.workOrderId}`} className="tp-btn tp-btn--ghost tp-btn--sm">Abrir {d.workOrderCode}</Link>}
          </div>

          {mode === 'cancel' ? (
            <dl className="tp-facts pvr-cancel__facts">
              <div><dt>Carro</dt><dd><CarCode code={d.vehicleCode} /></dd></div>
              <div><dt>Pacote</dt><dd>{d.packageName}</dd></div>
              <div><dt>Dia e hora</dt><dd>{d.plannedDate ? <>{formatScheduleDay(d.plannedDate)}{plannedTime && ` às ${plannedTime}`}</> : <span className="tp-muted">a definir</span>}</dd></div>
              <div><dt>Kit</dt><dd>{d.kit ? KIT_STATUS_LABELS[d.kit.status] : <span className="tp-muted">sem kit no pacote</span>}</dd></div>
            </dl>
          ) : (
          <dl className="tp-facts">
            <div><dt>Data programada</dt><dd>{d.plannedDate ? <>{formatScheduleDay(d.plannedDate)}{plannedTime && ` às ${plannedTime}`}</> : <span className="tp-muted">a definir</span>}</dd></div>
            <div><dt>Chega à janela</dt><dd>prevista {formatScheduleDay(d.projectedDate)}</dd></div>
            <div><dt>Kit</dt><dd>{d.kit ? <>{KIT_STATUS_LABELS[d.kit.status]}{d.kit.dueDate && <span className="tp-muted"> · véspera {formatScheduleDay(d.kit.dueDate)}</span>}</> : <span className="tp-muted">sem kit no pacote</span>}</dd></div>
            <div><dt>Equipe</dt><dd>{d.reservations.length === 0 ? <span className="tp-muted">não reservada</span> : d.reservations.map((r) => `${r.headcount}× ${r.specialtyName}`).join(', ')}</dd></div>
          </dl>
          )}

          {mode === 'view' && (
            <>
              <div className="tp-stack tp-stack--tight">
                <h3>Travas da saída da escala</h3>
                <ul className="tp-gates">
                  <li className={`tp-gate${d.plannedDate ? ' tp-gate--open' : ''}`}>Data definida</li>
                  <li className={`tp-gate${d.kitReady ? ' tp-gate--open' : ''}`}>Kit separado na véspera pelo Almoxarifado</li>
                  <li className={`tp-gate${d.teamReserved ? ' tp-gate--open' : ''}`}>Equipe reservada pela Manutenção</li>
                </ul>
              </div>

              {d.reschedules.length > 0 && (
                <div className="tp-stack tp-stack--tight">
                  <h3>Reprogramações</h3>
                  <ol className="tp-timeline">
                    {d.reschedules.map((r) => (
                      <li key={r.id}>
                        <strong>{r.fromDate ? formatScheduleDay(r.fromDate) : 'sem data'} → {formatScheduleDay(r.toDate)}</strong>
                        <span>{r.reasonCode} — {r.reasonDescription}</span>
                        <span className="tp-timeline__meta">{r.actorName ?? 'usuário'} · {formatDateTime(r.createdAt)}</span>
                        {r.note && <em className="tp-muted">{r.note}</em>}
                      </li>
                    ))}
                  </ol>
                </div>
              )}
            </>
          )}

          {mode === 'reschedule' && (
            <div className="tp-stack">
              <h3>Reprogramar</h3>
              <div className="tp-alert tp-alert--warning">Kit e equipe voltam a pendente: a véspera passa a ser a da nova data. Almoxarifado, Manutenção e Plantão são notificados.</div>
              <div className="tp-field" {...rescheduleReq.mark('rs-date')}>
                <label className="tp-label" htmlFor="rs-date">Nova data <span className="tp-label__required">obrigatório</span></label>
                <input id="rs-date" className="tp-input" type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
              </div>
              <div className="tp-field" {...rescheduleReq.mark('rs-reason')}>
                <label className="tp-label" htmlFor="rs-reason">Motivo <span className="tp-label__required">obrigatório</span></label>
                <select id="rs-reason" className="tp-select" value={reasonCodeId} onChange={(e) => setReasonCodeId(e.target.value)}>
                  <option value="">Selecione</option>
                  {(reasons.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.code} — {r.description}</option>)}
                </select>
              </div>
              <div className="tp-field">
                <label className="tp-label" htmlFor="rs-note">Observação</label>
                <input id="rs-note" className="tp-input" value={note} onChange={(e) => setNote(e.target.value)} />
              </div>
            </div>
          )}

          {mode === 'cancel' && (
            <div className="tp-stack">
              <h3>Cancelar agendamento</h3>
              <div className="pvr-cancel">
                <div className="tp-stack">
                  <div className="tp-field" {...cancelReq.mark('cn-reason')}>
                    <label className="tp-label" htmlFor="cn-reason">Motivo <span className="tp-label__required">obrigatório</span></label>
                    <select id="cn-reason" className="tp-select" value={cancelReasonId} onChange={(e) => setCancelReasonId(e.target.value)}>
                      <option value="">Selecione</option>
                      {(reasons.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.code} — {r.description}</option>)}
                    </select>
                  </div>
                  <div className="tp-field">
                    <label className="tp-label" htmlFor="cn-note">Observação</label>
                    <input id="cn-note" className="tp-input" maxLength={255} value={cancelNote} onChange={(e) => setCancelNote(e.target.value)} />
                  </div>
                </div>
                <div className="tp-alert tp-alert--warning">
                  <strong>O que acontece ao confirmar</strong>
                  <ul>
                    <li>A parada sai da programação.</li>
                    {kitToCancel && <li>O kit desta parada é cancelado no Almoxarifado.</li>}
                    <li>O carro volta a aparecer sem parada em Preventivas na tolerância.</li>
                  </ul>
                </div>
              </div>
            </div>
          )}

          {mode === 'team' && (
            <div className="tp-stack">
              <h3>Reservar equipe</h3>
              <div className="tp-facts">
                <div className="tp-field" {...teamReq.mark('tm-spec')}>
                  <label className="tp-label" htmlFor="tm-spec">Especialidade <span className="tp-label__required">obrigatório</span></label>
                  <select id="tm-spec" className="tp-select" value={specialtyId} onChange={(e) => setSpecialtyId(e.target.value)}>
                    <option value="">Selecione</option>
                    {(specialties.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
                <div className="tp-field" {...teamReq.mark('tm-n')}>
                  <label className="tp-label" htmlFor="tm-n">Pessoas <span className="tp-label__required">obrigatório</span></label>
                  <input id="tm-n" className="tp-input tp-input--num pvr-people" type="number" min={1} max={20} value={headcount} onChange={(e) => setHeadcount(e.target.value)} />
                </div>
              </div>
            </div>
          )}

          {error && <div className="tp-alert tp-alert--danger" role="alert">{error}</div>}
          </div>
          {split && scopeBlock}
        </div>
      )}
    </Drawer>
  );
}
