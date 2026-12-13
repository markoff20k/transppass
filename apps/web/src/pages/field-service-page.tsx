import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, LifeBuoy, MapPin, Plus, Radio, Route, Timer, Trash2 } from 'lucide-react';
import {
  DEFAULT_FIELD_REPAIR_MINUTES,
  FAST_TRACK_ENABLED,
  EventStatus,
  FIELD_OUTCOME_LABELS,
  FIELD_OUTCOMES_RETURNING_TO_LINE,
  FieldOutcome,
  FieldStep,
  type FailureCatalogItem,
  type FailureEventSummary,
  type MaterialOption,
  type Paginated,
  FieldServiceKind,
  FIELD_SERVICE_KIND_HINTS,
  PAM_LIMIT_MINUTES,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDateTime, formatMinutes } from '@/lib/format';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { SearchSelect } from '@/components/ui/search-select';
import { FailureCodePicker } from '@/components/failure-code/failure-code-picker';
import { toCodeFields, type FailureCodeValue } from '@/components/failure-code/failure-code.utils';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CarCode, useCarInfo, useCarLabel } from '@/components/ui/car-code';

/**
 * RF-04 — tela do socorro.
 *
 * Mobile-first por exigência da seção 8 do PRD: telefone no bolso, luva na
 * mão, carro parado na rua. Cada atendimento é um cartão com a linha do
 * tempo do socorro (despacho → chegada → reparo → fim) e UM botão grande
 * para o próximo passo. O desfecho abre um painel lateral com os cinco
 * resultados como cartões de escolha; falha de segurança não volta à linha
 * (RF-05), e o painel já mostra isso desabilitando as opções.
 */
export function FieldServicePage() {
  usePageHeader({ eyebrow: 'Operação', title: 'Atendimento na rua', description: 'PAM resolve em até 30 minutos; passou disso, vira Socorro sozinho. Apontamento por toque, desfecho em um botão.' });

  const queryClient = useQueryClient();
  const now = useNow();

  const events = useQuery({
    queryKey: ['events', 'field'],
    queryFn: () =>
      api.get<Paginated<FailureEventSummary>>(
        `/events?status=${EventStatus.FIELD_SERVICE}&perPage=30`,
      ),
    refetchInterval: 15_000,
  });

  const rows = events.data?.data ?? [];
  const awaitingArrival = rows.filter((r) => !r.fieldService?.arrivedAt);
  const repairing = rows.filter((r) => r.fieldService?.startedAt && !r.fieldService.finishedAt);
  const pam = rows.filter((r) => r.fieldService?.kind === FieldServiceKind.PAM).length;
  const socorro = rows.length - pam;
  const oldestMinutes = rows.length
    ? Math.max(...rows.map((r) => minutesSince(r.fieldService?.dispatchedAt ?? r.reportedAt, now)))
    : null;

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['events'] });
    void queryClient.invalidateQueries({ queryKey: ['queue'] });
    void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };

  return (
    <>
      <div className="tp-kpi-row">
        <div className={`tp-kpi ${rows.length > 0 ? 'tp-kpi--info' : ''}`}>
          <span className="tp-kpi__label">Atendimentos em curso</span>
          <strong className="tp-kpi__value">{rows.length}</strong>
          <span className="tp-kpi__note">
            {pam} PAM · {socorro} Socorro
          </span>
        </div>
        <div className={`tp-kpi ${awaitingArrival.length > 0 ? 'tp-kpi--warn' : ''}`}>
          <span className="tp-kpi__label">Aguardando chegada</span>
          <strong className="tp-kpi__value">{awaitingArrival.length}</strong>
          <span className="tp-kpi__note">equipe a caminho</span>
        </div>
        <div className="tp-kpi">
          <span className="tp-kpi__label">Em reparo na rua</span>
          <strong className="tp-kpi__value">{repairing.length}</strong>
        </div>
        <div className={`tp-kpi ${oldestMinutes !== null && oldestMinutes > 60 ? 'tp-kpi--pending' : ''}`}>
          <span className="tp-kpi__label">Despacho mais antigo</span>
          <strong className="tp-kpi__value">{oldestMinutes === null ? '—' : formatMinutes(oldestMinutes)}</strong>
          <span className="tp-kpi__note">desde o acionamento</span>
        </div>
      </div>

      <section className="tp-card">
        <div className="tp-card__head">
          <div>
            <h3>Atendimentos</h3>
            <span className="chart__hint">um cartão por carro na rua — o botão laranja é sempre o próximo passo</span>
          </div>
          <span className="tp-muted">{rows.length} em curso</span>
        </div>

        {events.isPending ? (
          <BrandLoader size={44} label="Carregando" />
        ) : rows.length === 0 ? (
          <div className="field-empty">
            <LifeBuoy size={28} />
            <strong>Nenhum socorro em andamento.</strong>
            <span className="tp-muted">Quando a triagem mandar uma equipe para a rua, o carro aparece aqui.</span>
          </div>
        ) : (
          <div className="field-grid">
            {rows.map((event) => (
              <FieldCard key={event.id} event={event} now={now} onChanged={refresh} />
            ))}
          </div>
        )}
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------

/** Relógio de um minuto para os "há X min" — o socorro é medido em minutos. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  return now;
}

function minutesSince(iso: string, now: number): number {
  return Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
}

function timeOf(iso: string | null | undefined): string | null {
  if (!iso) return null;
  return new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

type Stage = 'dispatched' | 'arrived' | 'started' | 'finished';

function stageOf(event: FailureEventSummary): Stage {
  const f = event.fieldService;
  if (f?.finishedAt) return 'finished';
  if (f?.startedAt) return 'started';
  if (f?.arrivedAt) return 'arrived';
  return 'dispatched';
}

const NEXT_STEP: Record<Stage, { step: FieldStep; label: string } | null> = {
  dispatched: { step: FieldStep.ARRIVED, label: 'Cheguei ao carro' },
  arrived: { step: FieldStep.STARTED, label: 'Comecei o reparo' },
  started: { step: FieldStep.FINISHED, label: 'Terminei o reparo' },
  finished: null,
};

function FieldCard({
  event,
  now,
  onChanged,
}: {
  event: FailureEventSummary;
  now: number;
  onChanged: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [outcomeOpen, setOutcomeOpen] = useState(false);
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [estimateOpen, setEstimateOpen] = useState(false);
  const carInfo = useCarInfo();
  const field = event.fieldService;
  const stage = stageOf(event);
  const next = NEXT_STEP[stage];
  const elapsed = minutesSince(field?.dispatchedAt ?? event.reportedAt, now);

  const step = useMutation({
    meta: { success: 'Etapa do socorro apontada' },
    mutationFn: (s: FieldStep) => api.post(`/events/${event.id}/field/step`, { step: s }),
    onSuccess: () => {
      setError(null);
      onChanged();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha no apontamento'),
  });

  const steps: { key: Stage; label: string; at: string | null }[] = [
    { key: 'dispatched', label: 'Despacho', at: timeOf(field?.dispatchedAt ?? event.reportedAt) },
    { key: 'arrived', label: 'Chegada', at: timeOf(field?.arrivedAt) },
    { key: 'started', label: 'Reparo', at: timeOf(field?.startedAt) },
    { key: 'finished', label: 'Fim', at: timeOf(field?.finishedAt) },
  ];
  const stageIndex = steps.findIndex((s) => s.key === stage);

  return (
    <article className={`field-card field-card--${stage}${event.catalog?.isSafety ? ' field-card--safety' : ''}`}>
      <header className="field-card__head">
        <div className="field-card__id">
          <b><CarCode code={event.vehicleCode} /></b>
          {carInfo(event.vehicleCode) && <span className="tp-muted">{carInfo(event.vehicleCode)}</span>}
        </div>
        <div className="field-card__tags">
          <FieldKindBadge field={field} now={now} />
          {event.catalog?.isSafety && <span className="tp-badge tp-badge--danger">Segurança</span>}
          {event.catalog?.isFastTrack && FAST_TRACK_ENABLED && <span className="tp-badge tp-badge--warning">Fast-track</span>}
          <button
            type="button"
            className={`tp-badge field-card__dispatch${field?.supportVehicleCode ? '' : ' is-empty'}`}
            onClick={() => setDispatchOpen(true)}
            title="Viatura de apoio (despacho)"
          >
            <Radio size={12} /> {field?.supportVehicleCode ?? 'sem viatura'}
          </button>
        </div>
      </header>

      <div className="field-card__failure">
        <h4>{event.catalog?.description ?? event.reportedDescription ?? 'Falha não classificada'}</h4>
        {event.catalog?.probableCause && <p className="tp-muted">Causa provável: {event.catalog.probableCause}</p>}
      </div>

      <ul className="field-card__meta">
        {event.lineCode && (
          <li>
            <Route size={14} /> Linha {event.lineCode}
          </li>
        )}
        <li>
          <MapPin size={14} /> {event.locationDescription ?? 'local não informado'}
        </li>
      </ul>

      <ol className="field-steps" aria-label="Linha do tempo do socorro">
        {steps.map((s, i) => {
          const state = i < stageIndex ? 'done' : i === stageIndex ? 'current' : 'todo';
          return (
            <li key={s.key} className={`field-steps__item is-${state}`}>
              <span className="field-steps__node" aria-hidden>
                {state === 'done' ? <Check size={12} strokeWidth={3} /> : null}
              </span>
              <span className="field-steps__label">{s.label}</span>
              <span className="field-steps__time">{s.at ?? '—'}</span>
            </li>
          );
        })}
      </ol>

      {field && <RepairEstimate field={field} now={now} onEdit={() => setEstimateOpen(true)} />}

      <div className="field-card__clock">
        <span className={`field-card__elapsed${elapsed > 60 ? ' is-late' : ''}`}>
          {stage === 'finished' ? 'Reparo concluído' : `Na rua há ${formatMinutes(elapsed)}`}
        </span>
        <span className="tp-muted">despachado {formatDateTime(field?.dispatchedAt ?? event.reportedAt)}</span>
      </div>

      {error && <p className="tp-error">{error}</p>}

      <div className="field-card__actions">
        {next ? (
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={step.isPending}
            onClick={() => step.mutate(next.step)}
          >
            {next.label}
          </button>
        ) : (
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            onClick={() => setOutcomeOpen(true)}
          >
            Registrar desfecho
          </button>
        )}
        {next && (
          <button type="button" className="tp-btn tp-btn--ghost" onClick={() => setOutcomeOpen(true)}>
            Registrar desfecho
          </button>
        )}
      </div>

      {dispatchOpen && (
        <DispatchDrawer
          event={event}
          onClose={() => setDispatchOpen(false)}
          onDone={() => {
            setDispatchOpen(false);
            onChanged();
          }}
        />
      )}
      {estimateOpen && field && (
        <EstimateDrawer
          event={event}
          field={field}
          onClose={() => setEstimateOpen(false)}
          onDone={() => {
            setEstimateOpen(false);
            onChanged();
          }}
        />
      )}
      {outcomeOpen && (
        <OutcomeDrawer
          event={event}
          onClose={() => setOutcomeOpen(false)}
          onDone={() => {
            setOutcomeOpen(false);
            onChanged();
          }}
        />
      )}
    </article>
  );
}

// ---------------------------------------------------------------------------

const OUTCOME_HINTS: Record<FieldOutcome, string> = {
  RESOLVED_IN_FIELD: 'O carro volta à linha agora, sem passar pela garagem.',
  TOWED: 'Guincho acionado; o carro entra na fila de manutenção.',
  RETURNED_UNDER_OWN_POWER: 'Roda até a garagem por meios próprios e entra na fila.',
  NOT_FOUND: 'A equipe não localizou o carro no ponto informado.',
  CANCELLED: 'O acionamento foi cancelado pelo CCO.',
};

function OutcomeDrawer({
  event,
  onClose,
  onDone,
}: {
  event: FailureEventSummary;
  onClose: () => void;
  onDone: () => void;
}) {
  const carLabel = useCarLabel();
  const [outcome, setOutcome] = useState<FieldOutcome | null>(null);
  const [confirmedCatalogItemId, setConfirmedCatalogItemId] = useState(event.catalogItemId ?? '');
  const [note, setNote] = useState('');
  const [materials, setMaterials] = useState<{ materialId: string; quantity: string; serialNumber: string }[]>([]);
  const [confirmCode, setConfirmCode] = useState<FailureCodeValue>(() => ({ failureModeCode: event.failureModeCode ?? '', subsystemCode: event.subsystemCode ?? '', position: event.position ?? '' }));
  const [error, setError] = useState<string | null>(null);
  const isSafety = Boolean(event.catalog?.isSafety);

  const catalog = useQuery({
    queryKey: ['catalog', 'items', 'select'],
    queryFn: () => api.get<Paginated<FailureCatalogItem>>('/catalog/items?perPage=100'),
  });
  const materialOptions = useQuery({
    queryKey: ['materials', 'catalog'],
    queryFn: () => api.get<MaterialOption[]>('/materials/catalog'),
  });

  const mutation = useMutation({
    meta: { success: 'Desfecho do socorro registrado' },
    mutationFn: (o: FieldOutcome) =>
      api.post(`/events/${event.id}/field/outcome`, {
        outcome: o,
        confirmedCatalogItemId: confirmedCatalogItemId || undefined,
        ...toCodeFields(confirmCode, 'confirmed'),
        note: note || undefined,
        // RF-27 — material embarcado da viatura: baixa por consumo.
        materials: materials
          .filter((m) => m.materialId && Number(m.quantity) > 0)
          .map((m) => ({ materialId: m.materialId, quantity: Number(m.quantity), serialNumber: m.serialNumber || undefined })),
      }),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao registrar o desfecho'),
  });
  const req = useRequired([{ id: 'fo-outcome', label: 'O que aconteceu na rua', ok: Boolean(outcome) }]);
  // O clique no aviso leva à primeira saída que a falha permite.
  const firstOpen = Object.values(FieldOutcome).find((o) => !(isSafety && FIELD_OUTCOMES_RETURNING_TO_LINE.includes(o)));

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={`Socorro · carro ${carLabel(event.vehicleCode)}`}
      title="Registrar desfecho"
      description={event.catalog?.description ?? event.reportedDescription ?? undefined}
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || mutation.isPending}
            onClick={() => {
              if (!outcome) return;
              setError(null);
              mutation.mutate(outcome);
            }}
          >
            {mutation.isPending ? 'Registrando…' : 'Confirmar desfecho'}
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <div className="tp-field" {...req.mark('fo-outcome')}>
          <span className="tp-label">O que aconteceu na rua? <span className="tp-label__required">obrigatório</span></span>
          <div className="field-outcomes">
            {Object.values(FieldOutcome).map((o) => {
              const returnsToLine = FIELD_OUTCOMES_RETURNING_TO_LINE.includes(o);
              const blocked = isSafety && returnsToLine;
              return (
                <label key={o} className="tp-radio-card">
                  <input
                    id={o === firstOpen ? 'fo-outcome' : undefined}
                    type="radio"
                    name="outcome"
                    value={o}
                    checked={outcome === o}
                    disabled={blocked}
                    onChange={() => setOutcome(o)}
                  />
                  <span className="field-outcomes__text">
                    <b>{FIELD_OUTCOME_LABELS[o]}</b>
                    <small>{blocked ? 'Falha de segurança não volta à linha.' : OUTCOME_HINTS[o]}</small>
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="tp-field">
          <span className="tp-label">Constatação <span className="tp-label__hint">o que a equipe viu, no mesmo código do registro</span></span>
          <FailureCodePicker value={confirmCode} onChange={setConfirmCode} required={false} idPrefix="fo" />
          <select
            className="tp-select"
            value={confirmedCatalogItemId}
            onChange={(e) => setConfirmedCatalogItemId(e.target.value)}
          >
            <option value="">Sem atalho do catálogo</option>
            {(catalog.data?.data ?? []).map((item) => (
              <option key={item.id} value={item.id}>
                {item.code} — {item.description}
              </option>
            ))}
          </select>
          <span className="tp-help">A constatação realimenta o catálogo e mede o alinhamento origem × diagnóstico.</span>
        </div>

        <div className="tp-field field-materials">
          <span className="tp-label">Material usado da viatura</span>
          {materials.length === 0 && <span className="tp-help">Nada lançado. O que sair do apoio dá baixa por consumo.</span>}
          {materials.map((m, i) => {
            const opt = materialOptions.data?.find((o) => o.id === m.materialId);
            return (
              <div key={i} className="field-materials__row">
                <SearchSelect value={m.materialId} onChange={(id) => setMaterials((rows) => rows.map((r, j) => (j === i ? { ...r, materialId: id } : r)))} placeholder="Código, descrição ou referência"
                  options={(materialOptions.data ?? []).map((o) => ({ id: o.id, label: o.description, hint: `${o.code}${o.manufacturerRef ? ` · ${o.manufacturerRef}` : ''}` }))} />
                <input className="tp-input" type="number" min={0} step="any" placeholder={opt ? opt.unit : 'qtd'} value={m.quantity} onChange={(e) => setMaterials((rows) => rows.map((r, j) => (j === i ? { ...r, quantity: e.target.value } : r)))} />
                {opt?.isSerialized && (
                  <input className="tp-input" placeholder="nº de série" value={m.serialNumber} onChange={(e) => setMaterials((rows) => rows.map((r, j) => (j === i ? { ...r, serialNumber: e.target.value } : r)))} />
                )}
                <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" aria-label="Remover" onClick={() => setMaterials((rows) => rows.filter((_, j) => j !== i))}>
                  <Trash2 size={14} />
                </button>
              </div>
            );
          })}
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" style={{ justifySelf: 'start' }} onClick={() => setMaterials((rows) => [...rows, { materialId: '', quantity: '1', serialNumber: '' }])}>
            <Plus size={14} /> Lançar material
          </button>
        </div>

        <label className="tp-field">
          <span className="tp-label">Observação</span>
          <textarea
            className="tp-textarea"
            rows={3}
            placeholder="Opcional — o que vale registrar para quem pegar o carro na garagem"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>

        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}

/** RF-04 — despacho: qual viatura de apoio foi com a equipe. */
type FieldInfo = NonNullable<FailureEventSummary['fieldService']>;

const SUGGESTION_SOURCE: Record<FieldInfo['suggestionSource'], string> = {
  catalog: 'tempo de reparo do catálogo para esta falha',
  history: 'mediana real dos atendimentos na rua deste subsistema',
  default: `sem histórico de rua para esta falha: o limite do PAM (${DEFAULT_FIELD_REPAIR_MINUTES} min)`,
};

/**
 * Item 16 — tempo estimado do reparo na rua. Antes da confirmação, mostra a
 * sugestão do sistema; depois, a estimativa do técnico e a previsão de término,
 * contada do início do reparo (ou da hora em que a estimativa foi dada).
 */
function RepairEstimate({ field, now, onEdit }: { field: FieldInfo; now: number; onEdit: () => void }) {
  const done = Boolean(field.finishedAt || field.outcome);
  const minutes = field.estimatedRepairMinutes;
  const base = field.startedAt ?? field.estimateSetAt;
  const end = minutes && base ? new Date(new Date(base).getTime() + minutes * 60_000) : null;
  const late = Boolean(end && !done && now > end.getTime());
  return (
    <div className={`field-estimate${minutes ? '' : ' is-suggested'}${late ? ' is-late' : ''}`}>
      <Timer size={14} aria-hidden />
      <span className="field-estimate__text">
        {minutes ? (
          <>
            Reparo estimado <b>{formatMinutes(minutes)}</b>
            {end && (
              <span className="field-estimate__sub">
                {late ? 'previsto para' : 'término às'} {timeOf(end.toISOString())}
                {late ? ` · ${formatMinutes(minutesSince(end.toISOString(), now))} além` : ''}
              </span>
            )}
          </>
        ) : (
          <>
            Sugestão do sistema <b>{formatMinutes(field.suggestedRepairMinutes)}</b>
            <span className="field-estimate__sub" title={SUGGESTION_SOURCE[field.suggestionSource]}>{field.suggestionSource === 'catalog' ? 'catálogo' : field.suggestionSource === 'history' ? 'histórico' : 'padrão'}</span>
          </>
        )}
      </span>
      {!done && (
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={onEdit}>
          {minutes ? 'Ajustar' : 'Confirmar'}
        </button>
      )}
    </div>
  );
}

const ESTIMATE_PRESETS = [15, 30, 45, 60, 90, 120];

function EstimateDrawer({ event, field, onClose, onDone }: { event: FailureEventSummary; field: FieldInfo; onClose: () => void; onDone: () => void }) {
  const carLabel = useCarLabel();
  const [minutes, setMinutes] = useState(String(field.estimatedRepairMinutes ?? field.suggestedRepairMinutes));
  const [error, setError] = useState<string | null>(null);
  const value = Number(minutes);
  const invalid = !Number.isInteger(value) || value < 5 || value > 720;
  const req = useRequired([{ id: 'fe-minutes', label: 'Minutos', ok: !invalid }]);
  const mutation = useMutation({
    meta: { success: 'Tempo estimado do reparo registrado' },
    mutationFn: () => api.post(`/events/${event.id}/field/estimate`, { minutes: value }),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao registrar a estimativa'),
  });
  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={`Atendimento na rua · carro ${carLabel(event.vehicleCode)}`}
      title="Tempo estimado do reparo"
      description="O sistema sugere; o técnico confirma ou ajusta. A previsão de término conta do início do reparo."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Registrando…' : 'Registrar estimativa'}
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <div className="tp-alert tp-alert--info">
          <span>
            Sugestão do sistema: <b>{formatMinutes(field.suggestedRepairMinutes)}</b> — {SUGGESTION_SOURCE[field.suggestionSource]}.
          </span>
        </div>
        <label className="tp-field" {...req.mark('fe-minutes')}>
          <span className="tp-label">Minutos <span className="tp-label__required">obrigatório</span></span>
          <input
            id="fe-minutes"
            className="tp-input"
            type="number"
            inputMode="numeric"
            min={5}
            max={720}
            step={5}
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
            autoFocus
          />
          {invalid ? <span className="tp-error">Entre 5 minutos e 12 horas, em minutos inteiros.</span> : <span className="tp-help">{formatMinutes(value)}</span>}
        </label>
        <div className="field-estimate__presets" role="group" aria-label="Atalhos de tempo">
          {ESTIMATE_PRESETS.map((m) => (
            <button key={m} type="button" className={`tp-btn tp-btn--ghost tp-btn--sm${value === m ? ' is-active' : ''}`} onClick={() => setMinutes(String(m))}>
              {formatMinutes(m)}
            </button>
          ))}
        </div>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}

function DispatchDrawer({ event, onClose, onDone }: { event: FailureEventSummary; onClose: () => void; onDone: () => void }) {
  const carLabel = useCarLabel();
  const [code, setCode] = useState(event.fieldService?.supportVehicleCode ?? '');
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    meta: { success: 'Equipe despachada' },
    mutationFn: () => api.post(`/events/${event.id}/field/dispatch`, { supportVehicleCode: code.trim() || undefined }),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao registrar o despacho'),
  });
  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={`Socorro · carro ${carLabel(event.vehicleCode)}`}
      title="Despacho da equipe"
      description="Qual viatura de apoio saiu para o carro. Quem registra fica como técnico responsável."
      footer={
        <>
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Registrando…' : 'Registrar despacho'}
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <label className="tp-field">
          <span className="tp-label">Viatura de apoio</span>
          <input className="tp-input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="APOIO-1" maxLength={16} autoFocus />
          <span className="tp-help">O prefixo da viatura, como consta na frota de apoio.</span>
        </label>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}

/**
 * Item 17 — PAM ou Socorro. O PAM mostra quanto falta dos 30 minutos; ao passar,
 * a API o reclassifica e o selo vira Socorro, com a hora da troca no título.
 */
function FieldKindBadge({ field, now }: { field: FailureEventSummary['fieldService']; now: number }) {
  if (!field) return null;
  if (field.kind === FieldServiceKind.PAM) {
    const used = minutesSince(field.dispatchedAt, now);
    const left = Math.max(0, PAM_LIMIT_MINUTES - used);
    return (
      <span className={`tp-badge ${left <= 5 ? 'tp-badge--warning' : 'tp-badge--info'}`} title={FIELD_SERVICE_KIND_HINTS.PAM}>
        PAM · {left} min
      </span>
    );
  }
  return (
    <span
      className="tp-badge tp-badge--warning"
      title={field.reclassifiedAt ? `PAM passou de ${PAM_LIMIT_MINUTES} min e virou Socorro às ${formatDateTime(field.reclassifiedAt).slice(-5)}` : FIELD_SERVICE_KIND_HINTS.SOCORRO}
    >
      Socorro{field.reclassifiedAt ? ' · ex-PAM' : ''}
    </span>
  );
}
