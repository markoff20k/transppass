import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil } from 'lucide-react';
import {
  FAST_TRACK_ENABLED,
  EVENT_ORIGIN_LABELS,
  ReasonCodeList,
  TRIAGE_DESTINATION_LABELS,
  TriageDestination,
  FieldServiceKind,
  FIELD_SERVICE_KIND_HINTS,
  type FailureEventSummary,
  type Paginated,
  type ReasonCode,
  type TriageInput,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDateTime, formatDuration } from '@/lib/format';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { FailureCodePicker, FlagBadges } from '@/components/failure-code/failure-code-picker';
import { EMPTY_FAILURE_CODE, toCodeFields, type FailureCodeValue } from '@/components/failure-code/failure-code.utils';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { EventFormDrawer } from './events-page';

/**
 * RF-03 — fila de triagem com os três destinos e SLA medido.
 *
 * Clicar num evento abre o painel com a inteligência do catálogo ao lado da
 * decisão (RF-02): o PCM decide vendo causa provável, tempo estimado e taxa
 * de resolução em campo, em vez de decidir de memória.
 */
type TriageSort = 'code' | 'vehicle' | 'failure' | 'origin' | 'reportedAt' | 'waiting';

export function TriagePage() {
  const queryClient = useQueryClient();
  const carLabel = useCarLabel();
  const [selected, setSelected] = useState<FailureEventSummary | null>(null);
  // Correção do registro antes de decidir: o painel da triagem dá lugar ao do evento e volta depois.
  const [editing, setEditing] = useState<FailureEventSummary | null>(null);

  usePageHeader({
    eyebrow: 'Operação',
    title: 'Triagem',
    description: 'Três destinos, SLA medido do registro à decisão. A coluna Esperando mostra há quanto tempo cada um aguarda.',
  });

  const events = useQuery({
    queryKey: ['events', 'pending-triage'],
    queryFn: () => api.get<Paginated<FailureEventSummary>>('/events?pendingTriage=true&perPage=100'),
    refetchInterval: 20_000,
  });

  const rows = events.data?.data ?? [];
  const oldest = rows[0]?.waitingSeconds ?? 0;

  // Filtros por coluna, salvos na conta: os cartões do topo contam a fila inteira, a tabela só o que passa.
  const filters = useTableFilters('triagem', rows, [
    { key: 'code', kind: 'text', label: 'evento', get: (r) => r.code, placeholder: 'Código' },
    { key: 'vehicle', kind: 'text', label: 'carro', get: (r) => `${r.vehicleCode} ${carLabel(r.vehicleCode)} ${r.vehiclePlate}`, placeholder: 'Prefixo, placa' },
    { key: 'failure', kind: 'text', label: 'falha', get: (r) => `${r.catalog?.description ?? r.reportedDescription ?? ''}${r.catalog?.isSafety ? ' segurança' : ''}${r.catalog?.isFastTrack ? ' fast-track' : ''}` },
    { key: 'origin', kind: 'select', label: 'origem', get: (r) => EVENT_ORIGIN_LABELS[r.origin], all: 'Todas' },
    { key: 'reportedAt', kind: 'text', label: 'registro', get: (r) => formatDateTime(r.reportedAt), placeholder: 'dd/mm' },
    { key: 'waiting', kind: 'number', label: 'minutos de espera', get: (r) => Math.round(r.waitingSeconds / 60), placeholder: '>30 min' },
  ], { car: (r) => r.vehicleCode });

  const [sort, toggleSort] = useSortState<TriageSort>('triagem.sort', { key: 'reportedAt', dir: 'desc' }, { reportedAt: 'desc', waiting: 'desc' });
  const sorted = useSortedRows(filters.rows, sort, {
    code: (r) => r.code,
    vehicle: (r) => carLabel(r.vehicleCode),
    failure: (r) => r.catalog?.description ?? r.reportedDescription ?? null,
    origin: (r) => EVENT_ORIGIN_LABELS[r.origin],
    reportedAt: (r) => r.reportedAt,
    waiting: (r) => r.waitingSeconds,
  });
  const pager = usePager('triagem', filters.rows.length, `${filters.resetKey}|${sort.key}:${sort.dir}`);
  return (
    <>
      <div className="tp-kpi-row">
        <div className={`tp-kpi ${rows.length > 0 ? 'tp-kpi--warn' : 'tp-kpi--good'}`}>
          <span className="tp-kpi__label">Aguardando decisão</span>
          <strong className="tp-kpi__value">{rows.length}</strong>
        </div>
        <div className={`tp-kpi ${oldest > 30 * 60 ? 'tp-kpi--pending' : ''}`}>
          <span className="tp-kpi__label">Espera mais longa</span>
          <strong className="tp-kpi__value">{rows.length ? formatDuration(oldest) : '—'}</strong>
        </div>
        <div className={`tp-kpi ${rows.some((r) => r.catalog?.isSafety) ? 'tp-kpi--danger' : ''}`}>
          <span className="tp-kpi__label">Falhas de segurança</span>
          <strong className="tp-kpi__value">{rows.filter((r) => r.catalog?.isSafety).length}</strong>
        </div>
        {/* Ajuste 7: com o fast-track pausado, o cartão sai e a faixa fica com três. */}
        {FAST_TRACK_ENABLED && (
          <div className="tp-kpi">
            <span className="tp-kpi__label">Fast-track</span>
            <strong className="tp-kpi__value">{rows.filter((r) => r.catalog?.isFastTrack).length}</strong>
            <span className="tp-kpi__note">abrem OS sozinhos ao recolher</span>
          </div>
        )}
      </div>

      <section className="tp-card">
        <div className="tp-card__head">
          <h3>Fila de triagem</h3>
          <FilterTools filters={filters}>clique num evento para decidir</FilterTools>
        </div>

        {events.isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : rows.length === 0 ? (
          <div className="tp-table__empty">Nenhum evento aguardando triagem.</div>
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters">
              <thead>
                <tr>
                  <SortTh col="code" sort={sort} onSort={toggleSort}>Evento</SortTh>
                  <SortTh col="vehicle" sort={sort} onSort={toggleSort}>Carro</SortTh>
                  <SortTh col="failure" sort={sort} onSort={toggleSort}>Falha</SortTh>
                  <SortTh col="origin" sort={sort} onSort={toggleSort}>Origem</SortTh>
                  <SortTh col="reportedAt" sort={sort} onSort={toggleSort}>Registrado</SortTh>
                  <SortTh col="waiting" sort={sort} onSort={toggleSort} className="is-num">Esperando</SortTh>
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={6}>Nenhum evento com esses filtros.</FilterEmpty>
                {pager.slice(sorted).map((event) => (
                  <tr
                    key={event.id}
                    className={`is-clickable${event.catalog?.isSafety ? ' is-danger' : ''}${selected?.id === event.id ? ' is-selected' : ''}`}
                    onClick={() => setSelected(event)}
                    tabIndex={0}
                    onKeyDown={(e) => e.key === 'Enter' && setSelected(event)}
                  >
                    <td className="is-strong">{event.code}</td>
                    <td>
                      <CarCode code={event.vehicleCode} />
                      <span className="tp-muted" style={{ marginLeft: 6 }}>{event.vehiclePlate}</span>
                    </td>
                    <td>
                      {event.catalog?.description ?? event.reportedDescription ?? '—'}
                      {event.catalog?.isSafety && <span className="tp-badge tp-badge--danger" style={{ marginLeft: 6 }}>segurança</span>}
                      {event.catalog?.isFastTrack && <span className="tp-badge tp-badge--brand" style={{ marginLeft: 6 }}>fast-track</span>}
                    </td>
                    <td className="tp-muted">{EVENT_ORIGIN_LABELS[event.origin]}</td>
                    <td className="tp-muted">{formatDateTime(event.reportedAt)}</td>
                    <td className={`is-num ${event.waitingSeconds > 30 * 60 ? 'tp-pending-text' : ''}`}>
                      {formatDuration(event.waitingSeconds)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager pager={pager} label="eventos" />
          </div>
        )}
      </section>

      <TriageDrawer
        event={selected}
        onClose={() => setSelected(null)}
        onEdit={() => {
          setEditing(selected);
          setSelected(null);
        }}
        onDone={() => {
          setSelected(null);
          void queryClient.invalidateQueries({ queryKey: ['events'] });
          void queryClient.invalidateQueries({ queryKey: ['queue'] });
          void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
          void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
        }}
      />

      <EventFormDrawer
        open={Boolean(editing)}
        event={editing}
        onClose={() => {
          setSelected(editing);
          setEditing(null);
        }}
        onSaved={(saved) => {
          setEditing(null);
          setSelected(saved);
        }}
      />
    </>
  );
}

type Choice = 'PAM' | 'SOCORRO' | 'RECALL' | 'DEFER';
const CHOICES: { key: Choice; label: string; hint: string }[] = [
  { key: 'PAM', label: 'PAM', hint: FIELD_SERVICE_KIND_HINTS.PAM },
  { key: 'SOCORRO', label: 'Socorro', hint: FIELD_SERVICE_KIND_HINTS.SOCORRO },
  { key: 'RECALL', label: TRIAGE_DESTINATION_LABELS.RECALL, hint: 'O carro vem para a garagem e entra na fila da oficina' },
  { key: 'DEFER', label: TRIAGE_DESTINATION_LABELS.DEFER, hint: 'O carro segue rodando; a falha vira escopo da manutenção noturna' },
];

function TriageDrawer({
  event,
  onClose,
  onEdit,
  onDone,
}: {
  event: FailureEventSummary | null;
  onClose: () => void;
  /** Abre o registro do evento para corrigir código, carro ou texto antes de decidir. */
  onEdit: () => void;
  onDone: () => void;
}) {
  // Item 1 e 17: quatro saídas — PAM, Socorro (atendimento na rua), Oficina e Segue na linha.
  const [choice, setChoice] = useState<Choice>('RECALL');
  const destination: TriageDestination = choice === 'PAM' || choice === 'SOCORRO' ? TriageDestination.FIELD : choice;
  const fieldKind = choice === 'PAM' ? FieldServiceKind.PAM : choice === 'SOCORRO' ? FieldServiceKind.SOCORRO : undefined;
  const [reclassify, setReclassify] = useState(false);
  const [code, setCode] = useState<FailureCodeValue>(EMPTY_FAILURE_CODE);
  const [reasonCodeId, setReasonCodeId] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const reasons = useQuery({
    queryKey: ['reason-codes', ReasonCodeList.EVENT_DEFERRAL],
    queryFn: () => api.get<ReasonCode[]>(`/catalog/reason-codes?list=${ReasonCodeList.EVENT_DEFERRAL}`),
    enabled: destination === TriageDestination.DEFER,
  });

  const mutation = useMutation({
    meta: { success: 'Triagem decidida' },
    mutationFn: (body: TriageInput) => api.post<FailureEventSummary>(`/events/${event?.id}/triage`, body),
    onSuccess: () => {
      setError(null);
      onDone();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao registrar a triagem'),
  });
  // O código só conta ao reclassificar; o motivo, só ao deferir.
  const req = useRequired([
    { id: 'tr-search', label: 'O que aconteceu', ok: !reclassify || Boolean(code.subsystemCode && code.failureModeCode) },
    { id: 'tr-reason', label: 'Motivo do deferimento', ok: destination !== TriageDestination.DEFER || Boolean(reasonCodeId) },
  ]);
  const carLabel = useCarLabel();

  if (!event) return null;

  // RF-05 — o bloqueio é do servidor; a tela só antecipa para não oferecer o
  // que vai ser recusado.
  const deferBlocked = event.flags.isSafety || !event.flags.isDeferrable;

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={`${event.code} · esperando há ${formatDuration(event.waitingSeconds)}`}
      title={`Carro ${carLabel(event.vehicleCode)}`}
      description={event.catalog ? `${event.catalog.code} — ${event.catalog.description}` : (event.reportedDescription ?? 'Falha não classificada')}
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onEdit}>
            <Pencil size={14} aria-hidden /> Editar evento
          </button>
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || mutation.isPending}
            onClick={() => {
              setError(null);
              mutation.mutate({ destination, fieldKind, reasonCodeId: reasonCodeId || undefined, note: note || undefined, ...(reclassify ? toCodeFields(code) : {}) });
            }}
          >
            {mutation.isPending ? 'Registrando…' : 'Confirmar destino'}
          </button>
        </>
      }
    >
      {event.catalog ? (
        <div className="tp-stack">
          <h3>O que o catálogo sabe (RF-02)</h3>
          <dl className="tp-facts">
            <div className="is-full">
              <dt>Causa provável</dt>
              <dd>{event.catalog.probableCause ?? '—'}</dd>
            </div>
            <div>
              <dt>Reparo estimado</dt>
              <dd>{event.catalog.estimatedRepairMinutes ? `${event.catalog.estimatedRepairMinutes} min` : '—'}</dd>
            </div>
            <div>
              <dt>Resolve em campo</dt>
              <dd>
                {event.catalog.fieldResolutionRate === null
                  ? 'sem histórico'
                  : `${(event.catalog.fieldResolutionRate * 100).toFixed(0)}% em ${event.catalog.fieldResolutionSamples}`}
              </dd>
            </div>
            <div className="is-full">
              <dt>Flags</dt>
              <dd className="tp-row">
                {event.catalog.isSafety && <span className="tp-badge tp-badge--danger">segurança</span>}
                {event.catalog.isFastTrack && <span className="tp-badge tp-badge--brand">fast-track</span>}
                {event.catalog.isDeferrable ? <span className="tp-badge">deferível</span> : <span className="tp-badge">não deferível</span>}
              </dd>
            </div>
          </dl>
          {event.catalog.isSafety && (
            <div className="tp-alert tp-alert--danger">
              Falha de segurança: não pode ser deferida nem voltar à linha (RF-05).
            </div>
          )}
        </div>
      ) : (
        <div className="tp-alert tp-alert--info">
          Evento registrado sem falha do catálogo — decida pela descrição do CCO.
        </div>
      )}

      <dl className="tp-facts">
        <div>
          <dt>Origem</dt>
          <dd>{EVENT_ORIGIN_LABELS[event.origin]}</dd>
        </div>
        <div>
          <dt>Registrado</dt>
          <dd>{formatDateTime(event.reportedAt)}</dd>
        </div>
        {event.lineCode && (
          <div>
            <dt>Linha</dt>
            <dd>{event.lineCode}</dd>
          </div>
        )}
        {event.locationDescription && (
          <div>
            <dt>Local</dt>
            <dd>{event.locationDescription}</dd>
          </div>
        )}
        {event.reportedDescription && (
          <div className="is-full">
            <dt>Relato</dt>
            <dd>{event.reportedDescription}</dd>
          </div>
        )}
      </dl>

      <div className="tp-stack">
        <div className="tp-row" style={{ justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0 }}>Código da falha</h3>
          {event.failureCode && <FlagBadges flags={event.flags} />}
        </div>
        {event.failureCode ? (
          <p className="fcode__summary"><code className="fcode__inline">{event.failureCode}</code> {event.failureLabel}</p>
        ) : (
          <p className="tp-muted">Registrado sem código composto.</p>
        )}
        <label className="tp-check">
          <input type="checkbox" checked={reclassify} onChange={(e) => { setReclassify(e.target.checked); if (e.target.checked && event.failureModeCode && event.subsystemCode) setCode({ failureModeCode: event.failureModeCode, subsystemCode: event.subsystemCode, position: event.position ?? '' }); }} />
          Reclassificar na triagem
        </label>
        {reclassify && <FailureCodePicker value={code} onChange={setCode} catalogFlags={event.catalog} idPrefix="tr" missing={req.isMissing('tr-search')} />}
      </div>

      <div className="tp-stack">
        <h3>Saída da triagem</h3>
        {CHOICES.map((c) => {
          const disabled = c.key === 'DEFER' && deferBlocked;
          return (
            <label key={c.key} className="tp-radio-card">
              <input
                type="radio"
                name="destination"
                value={c.key}
                checked={choice === c.key}
                disabled={disabled}
                onChange={() => setChoice(c.key)}
              />
              <span>
                {c.label}
                <span className="tp-help" style={{ display: 'block' }}>
                  {disabled ? 'bloqueado pelo catálogo' : c.hint}
                </span>
              </span>
            </label>
          );
        })}
      </div>

      {destination === TriageDestination.DEFER && (
        <div className="tp-field" {...req.mark('tr-reason')}>
          <label className="tp-label" htmlFor="tr-reason">
            Motivo do deferimento <span className="tp-label__required">obrigatório</span>
          </label>
          <select id="tr-reason" className="tp-select" value={reasonCodeId} onChange={(e) => setReasonCodeId(e.target.value)}>
            <option value="">Selecione…</option>
            {(reasons.data ?? []).map((r) => (
              <option key={r.id} value={r.id}>
                {r.code} — {r.description}
              </option>
            ))}
          </select>
          <span className="tp-help">O evento vira backlog do carro e entra na próxima parada preventiva.</span>
        </div>
      )}

      <div className="tp-field">
        <label className="tp-label" htmlFor="tr-note">Observação</label>
        <input id="tr-note" className="tp-input" value={note} onChange={(e) => setNote(e.target.value)} />
      </div>

      {error && <div className="tp-alert tp-alert--danger">{error}</div>}
    </Drawer>
  );
}
