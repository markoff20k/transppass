import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import {
  FAST_TRACK_ENABLED,
  EVENT_ORIGIN_LABELS,
  ReasonCodeList,
  TRIAGE_DESTINATION_LABELS,
  TriageDestination,
  FieldServiceKind,
  FIELD_SERVICE_KIND_HINTS,
  type FailureEventSummary,
  type MaterialOption,
  type TriagePartSuggestions,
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
import { FailureFlags } from '@/components/ui/failure-flags';
import { EventFormDrawer } from './events-page';
import { SearchSelect } from '@/components/ui/search-select';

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
                    <td><span className="tp-ref">{event.code}</span></td>
                    <td>
                      <CarCode code={event.vehicleCode} />
                    </td>
                    <td>
                      {event.catalog?.description ?? event.reportedDescription ?? '—'}
                      <FailureFlags safety={event.catalog?.isSafety} fastTrack={event.catalog?.isFastTrack} />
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
        // Uma falha, um painel: as peças e escolhas de uma triagem nunca passam para a próxima.
        key={selected?.id ?? 'none'}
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
          // Peças pedidas na triagem: saldo livre, fila do Almoxarifado e a ficha da falha.
          void queryClient.invalidateQueries({ queryKey: ['materials'] });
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
  // Peças que o PCM já pede na triagem: nascem presas à falha e passam para a OS quando ela abrir.
  const [parts, setParts] = useState<{ materialId: string; quantity: string }[]>([]);
  const qtyOf = (q: string) => Number(q.replace(',', '.'));
  const catalog = useQuery({ queryKey: ['materials', 'catalog'], queryFn: () => api.get<MaterialOption[]>('/materials/catalog'), enabled: Boolean(event) && parts.length > 0 });
  // Ponto de partida pela falha: as peças mais aplicadas no mesmo defeito e o kit do catálogo.
  const hints = useQuery({
    queryKey: ['materials', 'triage-suggestions', event?.id],
    queryFn: () => api.get<TriagePartSuggestions>(`/garage/events/${event?.id}/part-suggestions`),
    enabled: Boolean(event),
  });
  /** Põe a peça na lista; se já está, soma a quantidade. */
  const addPart = (materialId: string, quantity = 1) =>
    setParts((rows) => {
      const at = rows.findIndex((r) => r.materialId === materialId);
      if (at >= 0) return rows.map((r, j) => (j === at ? { ...r, quantity: String(qtyOf(r.quantity) + quantity) } : r));
      const blank = rows.findIndex((r) => !r.materialId);
      if (blank >= 0) return rows.map((r, j) => (j === blank ? { materialId, quantity: String(quantity) } : r));
      return [...rows, { materialId, quantity: String(quantity) }];
    });

  const reasons = useQuery({
    queryKey: ['reason-codes', ReasonCodeList.EVENT_DEFERRAL],
    queryFn: () => api.get<ReasonCode[]>(`/catalog/reason-codes?list=${ReasonCodeList.EVENT_DEFERRAL}`),
    enabled: destination === TriageDestination.DEFER,
  });

  const mutation = useMutation({
    meta: {
      success: (_d: unknown, body: unknown) => {
        const n = (body as TriageInput | undefined)?.materials?.length ?? 0;
        return n ? `Triagem decidida · ${n === 1 ? '1 peça pedida' : `${n} peças pedidas`} ao Almoxarifado` : 'Triagem decidida';
      },
    },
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
    // Peça é opcional; a linha aberta precisa de material e quantidade, sem repetir a mesma peça.
    ...parts.map((r, i) => ({ id: `tr-mat-${i}`, label: 'Peça', ok: Boolean(r.materialId) && parts.findIndex((o) => o.materialId === r.materialId) === i })),
    ...parts.map((r, i) => ({ id: `tr-qty-${i}`, label: 'Quantidade da peça', ok: qtyOf(r.quantity) > 0 })),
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
              mutation.mutate({
                destination,
                fieldKind,
                reasonCodeId: reasonCodeId || undefined,
                note: note || undefined,
                ...(reclassify ? toCodeFields(code) : {}),
                ...(parts.length ? { materials: parts.map((r) => ({ materialId: r.materialId, quantity: qtyOf(r.quantity) })) } : {}),
              });
            }}
          >
            {mutation.isPending ? 'Registrando…' : 'Confirmar destino'}
          </button>
        </>
      }
    >
      {event.catalog ? (
        <div className="tp-stack">
          <h3>O que o catálogo sabe</h3>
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
              <dt>Regras</dt>
              <dd className="tp-row">
                {event.catalog.isSafety && <span className="tp-badge tp-badge--danger">Segurança</span>}
                {event.catalog.isFastTrack && <span className="tp-badge tp-badge--brand">Fast-track</span>}
                {event.catalog.isDeferrable ? <span className="tp-badge">Deferível</span> : <span className="tp-badge">Não deferível</span>}
              </dd>
            </div>
          </dl>
          {event.catalog.isSafety && (
            <div className="tp-alert tp-alert--danger">
              Falha de segurança: não pode ser deferida nem voltar à linha.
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
        {/* A falha em si, sem título: o que aconteceu e os avisos dela na mesma linha. */}
        <div className="tp-row" style={{ justifyContent: 'space-between' }}>
          {event.failureCode ? (
            <p className="fcode__summary" style={{ margin: 0 }}>{event.failureLabel} <code className="tp-code">{event.failureCode}</code></p>
          ) : (
            <p className="tp-muted" style={{ margin: 0 }}>Registrado sem código composto.</p>
          )}
          {event.failureCode && <FlagBadges flags={event.flags} />}
        </div>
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
          <span className="tp-help">O carro segue rodando e a ficha abre na Garagem em Operação (caixinha O), sem contar o carro como parado. Quando ele recolher, o Líder desmarca a caixinha O e o serviço entra na fila.</span>
        </div>
      )}

      <div className="tp-stack field-materials">
        <h3>Peças para a oficina</h3>
        <span className="tp-help">
          {destination === TriageDestination.FIELD
            ? 'Ficam com a falha. Se o carro vier para a garagem, passam para a OS; resolvido na rua, o pedido é cancelado.'
            : 'O Almoxarifado já começa a separar. As peças entram no serviço da falha na OS que abre agora.'}
        </span>
        {hints.data?.kit && hints.data.kit.items.length > 0 && (
          <div className="tri-kit">
            <span>
              <b>Kit da falha</b> · {hints.data.kit.name} · {hints.data.kit.items.length === 1 ? '1 item' : `${hints.data.kit.items.length} itens`}
            </span>
            <button
              type="button"
              className="tp-btn tp-btn--secondary tp-btn--sm"
              title={hints.data.kit.items.map((i) => `${i.code} ${i.description} × ${i.quantity.toLocaleString('pt-BR')} ${i.unit}`).join('\n')}
              onClick={() => setParts((rows) => {
                // Itens do kit entram uma vez: o que já está na lista fica como o PCM deixou.
                const kept = rows.filter((r) => r.materialId);
                const fresh = hints.data!.kit!.items.filter((i) => !kept.some((r) => r.materialId === i.materialId)).map((i) => ({ materialId: i.materialId, quantity: String(i.quantity) }));
                return [...kept, ...fresh];
              })}
            >
              Pedir o kit
            </button>
          </div>
        )}
        {(hints.data?.suggestions.length ?? 0) > 0 && (
          <div className="tri-sugg">
            <span className="tp-help">Mais usadas nesta falha (histórico da oficina)</span>
            <div className="tri-sugg__list">
              {hints.data!.suggestions.slice(0, 6).map((s) => {
                const added = parts.some((r) => r.materialId === s.materialId);
                return (
                  <button key={s.materialId} type="button" className="tri-sugg__opt" disabled={added} onClick={() => addPart(s.materialId)} title={`${s.code} — ${s.description}`}>
                    <span className="tri-sugg__name">{s.description}</span>
                    <span className="tri-sugg__meta">
                      {added ? 'na lista' : `usada ${s.timesUsed}× · ${s.availableQty > 0 ? `saldo ${s.availableQty.toLocaleString('pt-BR')} ${s.unit}` : 'sem saldo'}`}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {parts.map((r, i) => {
          const picked = catalog.data?.find((o) => o.id === r.materialId) ?? null;
          const qty = qtyOf(r.quantity);
          const free = picked ? (picked.availableQty ?? picked.stockQty) : 0;
          const repeated = Boolean(r.materialId) && parts.findIndex((o) => o.materialId === r.materialId) !== i;
          return (
            <div key={i} className="tp-stack tp-stack--tight">
              <div className="field-materials__row field-materials__row--taskmat">
                <div {...req.mark(`tr-mat-${i}`)}>
                  <SearchSelect
                    id={`tr-mat-${i}`}
                    value={r.materialId}
                    onChange={(id) => setParts((rows) => rows.map((o, j) => (j === i ? { ...o, materialId: id } : o)))}
                    placeholder="Código, descrição ou referência"
                    options={(catalog.data ?? []).map((o) => ({ id: o.id, label: `${o.code} — ${o.description}`, hint: [o.manufacturerRef, `saldo ${o.stockQty.toLocaleString('pt-BR')} ${o.unit}`].filter(Boolean).join(' · '), keywords: o.manufacturerRef ?? undefined }))}
                  />
                </div>
                <div {...req.mark(`tr-qty-${i}`)}>
                  <input
                    id={`tr-qty-${i}`}
                    className="tp-input"
                    inputMode="decimal"
                    aria-label="Quantidade"
                    placeholder={picked ? picked.unit : 'qtd'}
                    value={r.quantity}
                    onChange={(e) => setParts((rows) => rows.map((o, j) => (j === i ? { ...o, quantity: e.target.value } : o)))}
                  />
                </div>
                <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" aria-label="Remover a peça" title="Remover a peça" onClick={() => setParts((rows) => rows.filter((_, j) => j !== i))}>
                  <Trash2 size={14} aria-hidden />
                </button>
              </div>
              {repeated ? (
                <span className="tp-error">Esta peça já está na lista: some as quantidades numa linha só.</span>
              ) : (
                picked && (
                  <span className="tp-help">
                    Saldo livre {free.toLocaleString('pt-BR')} {picked.unit} ·{' '}
                    {qty > 0 && free >= qty ? 'fica separada para a OS' : 'sem saldo suficiente: o serviço da falha aguarda a peça'}
                  </span>
                )
              )}
            </div>
          );
        })}
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" style={{ justifySelf: 'start' }} onClick={() => setParts((rows) => [...rows, { materialId: '', quantity: '1' }])}>
          <Plus size={14} aria-hidden /> Pedir peça
        </button>
      </div>

      <div className="tp-field">
        <label className="tp-label" htmlFor="tr-note">Observação</label>
        <input id="tr-note" className="tp-input" value={note} onChange={(e) => setNote(e.target.value)} />
      </div>

      {error && <div className="tp-alert tp-alert--danger">{error}</div>}
    </Drawer>
  );
}
