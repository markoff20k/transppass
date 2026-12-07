import type { CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  PREVENTIVE_RANGE_BAND_LABELS,
  UserRole,
  VEHICLE_TECHNOLOGY_LABELS,
  type PreventiveRange,
  type PreventiveRangeItem,
  type QueueEntryRow,
  type VehicleClass,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { preventiveRangeTone } from '@/lib/tones';
import { BAND_RANK, gapText } from '@/lib/preventive-range';
import { useAuth } from '@/features/auth/use-auth';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { BusRender } from '@/components/bus/bus-render';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { useJoinPreventive } from '@/components/scheduling/join-preventive';
import { StepsTip } from '@/components/scheduling/steps-tip';

const TITLE = 'Preventivas para encaixar';

/** Posição na régua da tolerância (0 a 100), presa nas pontas: a vencida fica no fim, marcada como além do limite. */
const at = (km: number, r: PreventiveRangeItem) => Math.min(100, Math.max(0, ((km - r.lowerKm) / Math.max(1, r.upperKm - r.lowerKm)) * 100));

/**
 * Garagem / Fila: os carros que estão na oficina (OS de evento em atuação) e
 * cuja preventiva já entrou na tolerância. É a hora de fazer a preventiva junto,
 * com o carro já parado: o cartão diz onde o carro está, quanto falta ou passou
 * da tolerância, o que entraria na OS e quanto soma à previsão. A lista completa
 * da tolerância fica na tela de Preventiva.
 */
export function PreventiveJoinSection({ place }: { place: 'fila' | 'preventiva' }) {
  const { user } = useAuth();
  const carLabel = useCarLabel();
  // A fila diz onde o carro está (valeta, posição); é a mesma consulta da Garagem, dividida no cache.
  const queueQuery = useQuery({ queryKey: ['queue'], queryFn: () => api.get<QueueEntryRow[]>('/queue'), refetchInterval: 20_000 });
  const queue = queueQuery.data ?? [];
  // A API só deixa ADMIN e PCM executarem junto (POST /scheduling/seize); os outros perfis veem a oportunidade.
  const canAct = user?.role === UserRole.ADMIN || user?.role === UserRole.PCM;
  const { ask, modal } = useJoinPreventive();
  const range = useQuery({
    queryKey: ['dashboard', 'preventive-range'],
    queryFn: () => api.get<PreventiveRange>('/dashboard/preventive-range'),
    refetchInterval: 60_000,
  });

  const byOrder = new Map(queue.filter((q) => q.workOrderId).map((q) => [q.workOrderId!, q]));
  // Onde o carro está pesa depois da situação: o que já está na valeta decide primeiro, depois a ordem de espera.
  const where = (r: PreventiveRangeItem) => {
    const q = r.seizeInto ? byOrder.get(r.seizeInto.id) : undefined;
    return q ? (q.status === 'IN_SERVICE' ? 0 : q.position) : 999;
  };
  const items = (range.data?.items ?? [])
    .filter((r) => r.seizeInto)
    .sort((a, b) => BAND_RANK[a.band] - BAND_RANK[b.band] || where(a) - where(b) || a.kmToLimit - b.kmToLimit);

  return (
    <CollapsibleCard
      id={place === 'fila' ? 'fila.preventiva' : 'preventiva.junto'}
      className="tp-card"
      headClassName="tp-card__head"
      label={TITLE}
      head={
        <div>
          <h3>{TITLE}</h3>
          <span className="chart__hint">carros na oficina com a preventiva na tolerância</span>
        </div>
      }
    >
      {range.isPending ? (
        <BrandLoader size={44} label="Carregando" />
      ) : range.isError ? (
        <div className="tp-table__empty">Não deu para carregar agora. A seção tenta de novo sozinha em instantes.</div>
      ) : items.length === 0 ? (
        <div className="tp-table__empty">Nenhum carro na oficina com preventiva na tolerância.</div>
      ) : (
        <div className="queue-cards">
          {items.map((r) => {
            const q = byOrder.get(r.seizeInto!.id);
            const info = [r.vehicleModel, VEHICLE_TECHNOLOGY_LABELS[r.technology]].filter(Boolean).join(' · ');
            const order = <Link to={`/os/${r.seizeInto!.id}`}>{r.seizeInto!.code}</Link>;
            const over = r.band === 'overdue';
            return (
              <article key={r.vehicleId} className="tp-card queue-card pjoin">
                {/* O carro como no Quadro de OS: a figura do ônibus pela classe, tecnologia e estado. */}
                <header className="pjoin__vehicle">
                  <span className="wob-card__render">
                    <BusRender
                      vehicleClass={r.vehicleClass as VehicleClass | null}
                      technology={r.technology}
                      status={r.vehicleStatus ?? undefined}
                      code={r.vehicleCode}
                      prefix={r.ccoPrefix}
                      width={96}
                      title={`Carro ${r.ccoPrefix ?? carLabel(r.vehicleCode)}`}
                    />
                  </span>
                  <div className="queue-card__car">
                    <strong><CarCode code={r.vehicleCode} prefix={r.ccoPrefix} /></strong>
                    {info && <span className="tp-muted">{info}</span>}
                  </div>
                  <span className={`tp-badge tp-badge--status ${preventiveRangeTone(r.band)}`}>{PREVENTIVE_RANGE_BAND_LABELS[r.band]}</span>
                </header>

                <p className="pjoin__where">
                  {q?.status === 'IN_SERVICE' ? <>Em atendimento · {order}</> : q ? <>Aguardando valeta · {q.position}º · {order}</> : <>{order} em aberto</>}
                </p>

                <div className="pjoin__pkg">
                  <strong>{r.packageName}</strong>
                  <span className="tp-muted">aos {formatNumber(r.triggerKm)} km</span>
                </div>

                {/* Régua da tolerância: do começo ao limite, com o km da preventiva marcado e o carro como ponto. */}
                <div
                  className={`pjoin__ruler is-${r.band}`}
                  style={{ '--pj-car': `${at(r.kmNow, r)}%`, '--pj-due': `${at(r.triggerKm, r)}%` } as CSSProperties}
                  role="img"
                  aria-label={`Tolerância de ${formatNumber(r.lowerKm)} a ${formatNumber(r.upperKm)} km; carro com ${formatNumber(r.kmNow)} km`}
                >
                  <i className="pjoin__fill" />
                  <i className="pjoin__due" />
                  <i className="pjoin__car" />
                </div>
                <div className="pjoin__scale">
                  <span>{formatNumber(r.lowerKm)}</span>
                  <span className={over ? 'pjoin__gap is-over' : 'pjoin__gap'}>{gapText(r)}</span>
                  <span>limite {formatNumber(r.upperKm)}</span>
                </div>

                <p className="pjoin__cost">
                  <StepsTip packageId={r.packageId} scheduleId={r.schedule?.id} tasks={r.scope.tasks} minutes={r.scope.minutes} suffix=" a mais na previsão" />
                </p>

                {canAct && (
                  <footer className="queue-card__actions">
                    <button type="button" className="tp-btn tp-btn--attention tp-btn--sm" onClick={() => ask(r)}>
                      Encaixar preventiva
                    </button>
                  </footer>
                )}
              </article>
            );
          })}
        </div>
      )}
      {modal}
    </CollapsibleCard>
  );
}
