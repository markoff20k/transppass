import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Pencil } from 'lucide-react';
import {
  EVENT_ORIGIN_LABELS,
  EVENT_STATUS_LABELS,
  EventStatus,
  FIELD_OUTCOME_LABELS,
  FIELD_SERVICE_KIND_LABELS,
  POSITION_LABELS,
  TRIAGE_DESTINATION_LABELS,
  TriageDestination,
  materialRequestLabel,
  subsystemByCode,
  systemByCode,
  type FailureEventSummary,
  type MaterialRequestRow,
  type WorkOrderDetail,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDuration, formatMinutes, formatNumber } from '@/lib/format';
import { materialRequestTone } from '@/lib/tones';
import { OfficeStatusBadge } from '@/components/garage/office-status';
import { useOfficeStatus } from '@/components/garage/use-office-status';
import { Modal } from '@/components/ui/modal';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CarCode, useCarInfo } from '@/components/ui/car-code';
import { eventStatusTone } from './event-status-tone';

// No diálogo a data leva o ano: um evento pode ser aberto meses depois, por link.
const fullDateTime = (iso: string) =>
  new Date(iso).toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
const at = (iso: string | null | undefined) => (iso ? fullDateTime(iso) : '—');
// Link com id torto (400) ou de evento que não existe (404): não adianta tentar de novo.
const isMissing = (err: unknown) => err instanceof ApiError && (err.body.statusCode === 404 || err.body.statusCode === 400);
const secondsBetween = (from: string, to: string) => Math.max(0, (new Date(to).getTime() - new Date(from).getTime()) / 1000);

/**
 * O evento inteiro, só para ler: carro, falha, relato, triagem, rua e OS num lugar.
 * Abre pela tabela ou por link (?evento=<id>); a linha da tabela entra como
 * prévia enquanto a API devolve o evento fresco.
 */
export function EventViewModal({
  eventId,
  seed,
  onClose,
  onEdit,
  canEdit,
}: {
  eventId: string | null;
  seed?: FailureEventSummary;
  onClose: () => void;
  onEdit: (event: FailureEventSummary) => void;
  canEdit: (event: FailureEventSummary) => boolean;
}) {
  const detail = useQuery({
    queryKey: ['events', 'detail', eventId],
    queryFn: () => api.get<FailureEventSummary>(`/events/${eventId}`),
    enabled: Boolean(eventId),
    placeholderData: seed,
    retry: (n, err) => !isMissing(err) && n < 2,
  });
  const event = detail.data ?? null;

  const workOrder = useQuery({
    queryKey: ['work-order', event?.workOrderId],
    queryFn: () => api.get<WorkOrderDetail>(`/work-orders/${event?.workOrderId}`),
    enabled: Boolean(event?.workOrderId),
  });

  const notFound = isMissing(detail.error);
  // O evento com OS na planilha da Garagem diz o status da Garagem, o mesmo da lista e de toda tela.
  const titleOffice = useOfficeStatus();
  const inOffice = event?.workOrderId ? titleOffice(event.workOrderId, '') : null;

  return (
    <Modal
      open={Boolean(eventId)}
      onClose={onClose}
      width={760}
      className="evview"
      title={
        event ? (
          <span className="evview__title">
            <span>{event.code}</span>
            {inOffice?.fromSheet ? (
              <OfficeStatusBadge of={inOffice} title={event.workOrderCode ?? undefined} />
            ) : (
              <span className={`tp-badge tp-badge--status ${eventStatusTone(event.status)}`}>
                {EVENT_STATUS_LABELS[event.status]}
              </span>
            )}
            {event.flags.isSafety && <span className="tp-badge tp-badge--danger">Segurança</span>}
          </span>
        ) : (
          'Evento'
        )
      }
      description={
        event ? (
          <>
            <CarCode code={event.vehicleCode} /> · {EVENT_ORIGIN_LABELS[event.origin]} · registrado em {fullDateTime(event.reportedAt)}
          </>
        ) : undefined
      }
      footer={
        <>
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Fechar
          </button>
          {event && canEdit(event) && (
            <button type="button" className="tp-btn tp-btn--secondary" onClick={() => onEdit(event)}>
              <Pencil size={15} aria-hidden /> Editar
            </button>
          )}
        </>
      }
    >
      {event ? (
        <EventBody event={event} workOrder={workOrder.data ?? null} workOrderLoading={workOrder.isPending && Boolean(event.workOrderId)} />
      ) : detail.isError ? (
        <div className="tp-alert tp-alert--danger" role="alert">
          {notFound
            ? 'Evento não encontrado. Ele pode ter sido removido ou o link está incompleto.'
            : 'Não foi possível abrir o evento agora. Tente de novo em instantes.'}
        </div>
      ) : (
        <BrandLoader size={44} label="Carregando evento" />
      )}
    </Modal>
  );
}

function EventBody({
  event,
  workOrder,
  workOrderLoading,
}: {
  event: FailureEventSummary;
  workOrder: WorkOrderDetail | null;
  workOrderLoading: boolean;
}) {
  const carInfo = useCarInfo();
  // Estado da OS com os nomes da Garagem, o mesmo de toda tela.
  const office = useOfficeStatus();
  // Peças pedidas na triagem: ficam com a falha até a OS abrir e depois passam para ela.
  const parts = useQuery({
    queryKey: ['materials', 'requests', 'event', event.id],
    queryFn: () => api.get<MaterialRequestRow[]>(`/materials/requests?eventId=${event.id}`),
  });
  const subsystem = subsystemByCode(event.subsystemCode);
  const system = subsystem ? systemByCode(subsystem.systemCode) : null;
  const field = event.fieldService;
  const triage = event.triage;
  const waiting = event.status === EventStatus.REGISTERED || event.status === EventStatus.IN_TRIAGE;
  // O destino diz "rua" na triagem; quem atende (PAM ou Socorro) está no atendimento.
  const destination = triage
    ? triage.destination === TriageDestination.FIELD && field
      ? `${TRIAGE_DESTINATION_LABELS.FIELD} · ${FIELD_SERVICE_KIND_LABELS[field.kind]}`
      : TRIAGE_DESTINATION_LABELS[triage.destination]
    : null;

  return (
    <>
      <Section title="Carro e falha">
        <Fact label="Carro">
          <Link to={`/frota/${event.vehicleId}`}>
            <CarCode code={event.vehicleCode} />
          </Link>
          {carInfo(event.vehicleCode) && <span className="tp-muted evview__aside">{carInfo(event.vehicleCode)}</span>}
        </Fact>
        <Fact label="Origem">{EVENT_ORIGIN_LABELS[event.origin]}</Fact>
        <Fact label="Código" full>
          {event.failureCode ? (
            <span className="evview__code">
              <span>{event.failureLabel ?? '—'}</span>
              <code className="tp-code">{event.failureCode}</code>
            </span>
          ) : (
            <span className="tp-muted">sem código</span>
          )}
        </Fact>
        <Fact label="Sistema">{system ? `${system.code} · ${system.name}` : '—'}</Fact>
        <Fact label="Subsistema">{subsystem ? `${subsystem.code} · ${subsystem.name}` : '—'}</Fact>
        {event.position && <Fact label="Posição">{POSITION_LABELS[event.position] ?? event.position}</Fact>}
        {event.catalog && (
          <Fact label="Item do catálogo" full>
            {event.catalog.code} — {event.catalog.description}
            {event.catalog.probableCause && (
              <span className="evview__note">Causa provável: {event.catalog.probableCause}</span>
            )}
          </Fact>
        )}
        <Fact label="Segurança">{event.flags.isSafety ? 'Sim — não volta à linha nem pode ser deferido' : 'Não'}</Fact>
        <Fact label="Pode ser deferido">{event.flags.isDeferrable ? 'Sim' : 'Não'}</Fact>
      </Section>

      <Section title="Relato">
        <Fact label="Observação" full>
          {event.reportedDescription ? (
            <span className="evview__text">{event.reportedDescription}</span>
          ) : (
            <span className="tp-muted">sem observação</span>
          )}
        </Fact>
        <Fact label="Registrado por">
          {/* Nome do dono do RE quando ele está no cadastro; o RE fica ao lado, como foi digitado. */}
          {event.reporterRegistration ? (
            <>
              {event.reporterName ? `${event.reporterName} · ` : ''}RE {event.reporterRegistration}
            </>
          ) : (
            event.reporterName ?? '—'
          )}
          {event.reportedByName && event.reportedByName !== event.reporterName && (
            <span className="tp-muted" style={{ display: 'block', fontSize: 'var(--tp-text-xs)' }}>
              lançado no sistema por {event.reportedByName}
            </span>
          )}
        </Fact>
        <Fact label="Data e hora">{fullDateTime(event.reportedAt)}</Fact>
        <Fact label="Linha">{event.lineCode ?? '—'}</Fact>
        <Fact label="Local">{event.locationDescription ?? '—'}</Fact>
        {event.isUnscheduledReturn && <Fact label="Retorno">Recolhimento fora do programado</Fact>}
      </Section>

      <Section title="Triagem">
        {triage ? (
          <>
            <Fact label="Destino">{destination}</Fact>
            <Fact label="Decidida em">
              {fullDateTime(triage.decidedAt)}
              <span className="evview__note">{formatDuration(triage.slaSeconds)} depois do registro</span>
            </Fact>
            {triage.note && (
              <Fact label="Nota da triagem" full>
                <span className="evview__text">{triage.note}</span>
              </Fact>
            )}
          </>
        ) : (
          <Fact label="Destino" full>
            {waiting ? (
              <>Aguardando triagem há {formatDuration(event.waitingSeconds)}</>
            ) : (
              <span className="tp-muted">sem triagem registrada</span>
            )}
          </Fact>
        )}
      </Section>

      {(parts.data?.length ?? 0) > 0 && (
        <Section title="Peças pedidas na triagem">
          {parts.data!.map((r) => (
            <Fact key={r.id} label={`${formatNumber(r.quantity)} × ${r.materialCode}`} full>
              <span className="evview__part">
                <span>{r.materialDescription}</span>
                <span className={`tp-badge tp-badge--status ${materialRequestTone(r)}`}>{materialRequestLabel(r)}</span>
              </span>
              <span className="evview__note">
                {r.workOrderId
                  ? `passou para a ${r.taskNumber ?? r.workOrderCode}`
                  : r.status === 'CANCELLED'
                    ? 'cancelada: a falha se encerrou sem OS'
                    : r.blocksTask && r.status !== 'SEPARATED'
                      ? 'sem saldo: a OS da falha abre aguardando esta peça'
                      : 'fica com a falha e passa para a OS quando ela abrir'}
              </span>
            </Fact>
          ))}
        </Section>
      )}

      {field && (
        <Section title={`Atendimento na rua · ${FIELD_SERVICE_KIND_LABELS[field.kind]}`}>
          <Fact label="Viatura">{field.supportVehicleCode ?? '—'}</Fact>
          <Fact label="Desfecho">{field.outcome ? FIELD_OUTCOME_LABELS[field.outcome] : 'em andamento'}</Fact>
          <Fact label="Despachado">{at(field.dispatchedAt)}</Fact>
          <Fact label="Chegada">{at(field.arrivedAt)}</Fact>
          <Fact label="Início do reparo">{at(field.startedAt)}</Fact>
          <Fact label="Fim do reparo">
            {at(field.finishedAt)}
            {field.finishedAt && (
              <span className="evview__note">
                {formatDuration(secondsBetween(field.dispatchedAt, field.finishedAt))} desde o despacho
              </span>
            )}
          </Fact>
          <Fact label="Tempo estimado">
            {field.estimatedRepairMinutes
              ? formatMinutes(field.estimatedRepairMinutes)
              : `${formatMinutes(field.suggestedRepairMinutes)} (sugerido)`}
          </Fact>
          <Fact label="Código constatado">
            {field.confirmedFailureCode ? <code className="tp-code">{field.confirmedFailureCode}</code> : '—'}
          </Fact>
          {field.reclassifiedAt && (
            <Fact label="Virou Socorro" full>
              {fullDateTime(field.reclassifiedAt)} — o PAM passou do limite
            </Fact>
          )}
        </Section>
      )}

      <Section title="Ordem de serviço">
        {event.workOrderId ? (
          <>
            <Fact label="OS">
              <Link to={`/os/${event.workOrderId}`} className="tp-ref">{event.workOrderCode}</Link>
            </Fact>
            <Fact label="Estado da OS">
              {workOrder ? (
                <OfficeStatusBadge of={office(workOrder.id, workOrder.status)} />
              ) : workOrderLoading ? (
                <span className="tp-muted">carregando…</span>
              ) : (
                '—'
              )}
            </Fact>
            <Fact label="Aberta em">{at(workOrder?.openedAt ?? event.workOrderOpenedAt)}</Fact>
            <Fact label="Liberada em">{at(workOrder?.releasedAt)}</Fact>
          </>
        ) : (
          <Fact label="OS" full>
            <span className="tp-muted">nenhuma OS aberta a partir deste evento</span>
          </Fact>
        )}
      </Section>

      <Timeline event={event} workOrder={workOrder} />
    </>
  );
}

/**
 * A API não guarda um histórico de estados do evento; a linha do tempo junta
 * as datas que cada etapa grava (registro, triagem, rua, OS, encerramento).
 */
function Timeline({ event, workOrder }: { event: FailureEventSummary; workOrder: WorkOrderDetail | null }) {
  const field = event.fieldService;
  const kind = field ? FIELD_SERVICE_KIND_LABELS[field.kind] : '';
  const steps: { at: string | null | undefined; label: string }[] = [
    { at: event.reportedAt, label: `Registrado (${EVENT_ORIGIN_LABELS[event.origin]})` },
    { at: event.triage?.decidedAt, label: event.triage ? `Triagem: ${TRIAGE_DESTINATION_LABELS[event.triage.destination]}` : '' },
    { at: field?.dispatchedAt, label: `${kind} despachado` },
    { at: field?.reclassifiedAt, label: 'PAM passou do limite e virou Socorro' },
    { at: field?.arrivedAt, label: `${kind} chegou ao carro` },
    { at: field?.startedAt, label: 'Reparo na rua iniciado' },
    { at: field?.finishedAt, label: field?.outcome ? `Atendimento encerrado: ${FIELD_OUTCOME_LABELS[field.outcome]}` : 'Reparo na rua concluído' },
    { at: workOrder?.openedAt ?? event.workOrderOpenedAt, label: `${event.workOrderCode ?? 'OS'} aberta` },
    { at: workOrder?.techClosedAt, label: 'Serviço da OS concluído' },
    { at: workOrder?.releasedAt, label: 'Carro liberado' },
    { at: event.closedAt, label: 'Evento encerrado' },
  ];
  const items = steps
    .filter((s): s is { at: string; label: string } => Boolean(s.at))
    .sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  // Etapa vencida fica verde; com o evento ainda aberto, a última (a de agora) segue laranja.
  const open = event.status !== EventStatus.CLOSED && event.status !== EventStatus.CANCELLED;

  return (
    <section className="evview__sec">
      <h3 className="evview__h">Linha do tempo</h3>
      <ol className="evview__timeline">
        {items.map((s, i) => (
          <li key={`${s.label}-${s.at}`} className={open && i === items.length - 1 ? 'is-current' : 'is-done'}>
            <span className="evview__dot" aria-hidden />
            <span className="evview__when">{fullDateTime(s.at)}</span>
            <span>{s.label}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="evview__sec">
      <h3 className="evview__h">{title}</h3>
      <dl className="tp-facts">{children}</dl>
    </section>
  );
}

function Fact({ label, full, children }: { label: string; full?: boolean; children: ReactNode }) {
  return (
    <div className={full ? 'is-full' : undefined}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}
