import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PreventiveRangeItem, SeizeScheduleResult } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { BAND_RANK, joinTimeText } from '@/lib/preventive-range';
import { CarCode } from '@/components/ui/car-code';
import { Modal } from '@/components/ui/modal';
import { ActionTip } from '@/components/ui/info-tip';
import { ScheduleWhatIf, stopHours } from '@/components/scheduling/schedule-what-if';

/** "Revisão P1 · 10.000 km" vira "Revisão P1 (10.000 km)": o intervalo do pacote não se confunde com o km da janela, que vem depois. */
const packageText = (name: string) => name.replace(/^(.*?)\s*[·-]\s*(\d[\d.]* km)$/, '$1 ($2)');

/** Listas que mudam quando a preventiva entra numa OS: a da tolerância, a fila, a preventiva, as OS e o painel da frota. */
const TOUCHED = [['dashboard'], ['queue'], ['scheduling'], ['work-orders'], ['fleet-panel']];

/**
 * "Encaixar preventiva": a confirmação e a chamada (POST /scheduling/seize), iguais
 * em todo lugar que oferece a ação (Garagem / Fila e Preventiva). `ask` abre a
 * confirmação para a linha; `modal` vai no fim da tela que usa.
 */
export function useJoinPreventive({ garage = false }: { garage?: boolean } = {}) {
  const qc = useQueryClient();
  const [joining, setJoining] = useState<PreventiveRangeItem | null>(null);
  const join = useMutation({
    meta: { success: (d: unknown) => `Preventiva aberta: ${(d as SeizeScheduleResult).workOrderCode}, ligada à ${(d as SeizeScheduleResult).originWorkOrderCode}` },
    mutationFn: (r: PreventiveRangeItem) =>
      api.post<SeizeScheduleResult>('/scheduling/seize', { vehicleId: r.vehicleId, workOrderId: r.seizeInto?.id, packageId: r.packageId, targetKm: r.triggerKm }),
    onSuccess: () => {
      for (const key of TOUCHED) void qc.invalidateQueries({ queryKey: key });
      setJoining(null);
    },
  });

  const target = joining?.seizeInto;
  // Na Garagem, o mesmo molde dos painéis das caixinhas (R26): letra P, faixa do carro e botões de toque.
  const touch = garage ? ' tp-btn--touch' : '';
  const modal =
    joining && target ? (
      <Modal
        open
        width={680}
        onClose={() => !join.isPending && setJoining(null)}
        className={garage ? 'gp-modal' : undefined}
        lead={garage ? <span className="gp-tile" data-box="P" aria-hidden>P</span> : undefined}
        title="Encaixar preventiva"
        description={
          garage ? (
            target.code
          ) : (
            <>
              Carro <CarCode code={joining.vehicleCode} prefix={joining.ccoPrefix} /> · {packageText(joining.packageName)}, aos {formatNumber(joining.triggerKm)} km
            </>
          )
        }
        footer={
          <>
            <button type="button" className={`tp-btn tp-btn--ghost${touch}${garage ? ' gp-foot__cancel' : ''}`} disabled={join.isPending} onClick={() => setJoining(null)}>
              Cancelar
            </button>
            <button type="button" className={`tp-btn tp-btn--primary${touch}${garage ? ' gp-foot__main' : ''}`} disabled={join.isPending} onClick={() => join.mutate(joining)}>
              {join.isPending ? 'Encaixando' : 'Encaixar preventiva'}
            </button>
          </>
        }
      >
        {garage && (
          <div className="gp-car">
            <CarCode code={joining.vehicleCode} prefix={joining.ccoPrefix} />
            <div className="gp-car__txt">
              <p className="gp-car__k">Preventiva a encaixar</p>
              <p className="gp-car__v">
                {packageText(joining.packageName)}
                <small> · aos {formatNumber(joining.triggerKm)} km</small>
              </p>
            </div>
          </div>
        )}
        {/* O carro já está parado na oficina: a preventiva começa agora, pelo tempo que ela soma à previsão. */}
        <ScheduleWhatIf
          request={{ actions: [{ kind: 'HOLD', vehicleIds: [joining.vehicleId], stop: 'PREVENTIVE', durationHours: stopHours(joining.scope.minutes) }] }}
          cars={1}
        />
        <ul className="pvr__join">
          <li>
            {`Abre uma OS de preventiva com ${joining.scope.tasks} ${joining.scope.tasks === 1 ? 'tarefa' : 'tarefas'}, ligada à ${target.code}, sem abrir outra parada; a previsão do carro ganha ${joinTimeText(joining.scope.minutes)}.`}
          </li>
          <li>As duas OS saem juntas: a preventiva conta como feita quando a {target.code} for liberada.</li>
          {joining.schedule && <li>A parada já programada para o carro é a que entra.</li>}
        </ul>
      </Modal>
    ) : null;

  return { ask: setJoining, modal };
}

/**
 * O botão "Encaixar preventiva", com a dica no hover: o que entra, em qual OS, quanto a
 * previsão cresce e que o clique só abre a confirmação. O mesmo na Garagem / Fila e na Preventiva.
 */
/**
 * O carro mais urgente entre os que dá para encaixar agora (pior faixa da tolerância, depois o
 * menor km até o limite). Só o botão dele fica amarelo: amarelo em toda linha deixa de chamar
 * atenção (revisão de 13/12/2026); os outros são ghost, como toda ação de linha.
 */
export function mostUrgentJoin(items: readonly PreventiveRangeItem[]): string | null {
  let best: PreventiveRangeItem | null = null;
  for (const r of items) {
    if (!r.seizeInto || r.progress) continue;
    if (!best || BAND_RANK[r.band] - BAND_RANK[best.band] < 0 || (r.band === best.band && r.kmToLimit < best.kmToLimit)) best = r;
  }
  return best?.vehicleId ?? null;
}

export function JoinPreventiveButton({ r, onClick, urgent = false }: { r: PreventiveRangeItem; onClick: () => void; urgent?: boolean }) {
  const target = r.seizeInto;
  if (!target) return null;
  return (
    <ActionTip
      tip={
        <>
          <b>Encaixar preventiva</b>
          <span>
            {`Abre uma OS de preventiva (${r.packageName}, ${r.scope.tasks} ${r.scope.tasks === 1 ? 'tarefa' : 'tarefas'}) ligada à ${target.code}, que já está com o carro. O carro não para outra vez, e a previsão ganha ${joinTimeText(r.scope.minutes)}.`}
          </span>
          <span className="tp-muted">O clique abre a confirmação; nada muda antes dela.</span>
        </>
      }
    >
      <button type="button" className={`tp-btn ${urgent ? 'tp-btn--attention' : 'tp-btn--ghost'} tp-btn--sm`} onClick={onClick} aria-label="Encaixar preventiva">
        {/* Em tabela estreita o rótulo encurta para "Encaixar" (a dica e o leitor de tela seguem com o nome inteiro). */}
        <span>Encaixar<span className="jp-long"> preventiva</span></span>
      </button>
    </ActionTip>
  );
}
