import { Pause, Zap } from 'lucide-react';
import { FAST_TRACK_ENABLED } from '@app/shared';

/** Texto da linha de fast-track, com a inicial maiúscula. */
export const FAST_TRACK_LABEL = FAST_TRACK_ENABLED ? 'Fast-track' : 'Fast-track pausado';

type Flags = { isSafety: boolean; isFastTrack: boolean; isDeferrable: boolean };

/** A situação de uma falha ou regra numa palavra: Segurança vence, senão diz se defere. */
export const situationLabel = (f: Flags) =>
  f.isSafety ? 'Segurança' : f.isDeferrable ? 'Pode esperar' : 'Não pode esperar';

/** O que a coluna Situação mostra, para o filtro procurar no mesmo texto. */
export const situationText = (f: Flags) =>
  [situationLabel(f), f.isFastTrack && FAST_TRACK_LABEL].filter(Boolean).join(' ');

/**
 * Um selo só por linha (Segurança em vermelho; Pode esperar e Não pode esperar em
 * cinza) e o fast-track numa linha pequena de apoio, abaixo do selo.
 */
export function FailureSituation(f: Flags) {
  return (
    <span className="fail-situation">
      <span className={`tp-badge${f.isSafety ? ' tp-badge--danger' : ''}`}>{situationLabel(f)}</span>
      {f.isFastTrack && (
        <span
          className="fail-situation__sub"
          title={FAST_TRACK_ENABLED ? undefined : 'Fast-track pausado: a marcação fica guardada e volta a valer quando o fast-track for religado'}
        >
          {FAST_TRACK_ENABLED ? <Zap size={12} aria-hidden /> : <Pause size={12} aria-hidden />}
          {FAST_TRACK_LABEL}
        </span>
      )}
    </span>
  );
}
