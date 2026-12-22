import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { PREVENTIVE_RANGE_BAND_LABELS, type PreventiveRangeBand } from '@app/shared';
import { preventiveRangeTone } from '@/lib/tones';
import { BAND_DOT, BAND_HELP, BAND_HELP_ACTION, BANDS_BY_URGENCY } from '@/lib/preventive-range';
import { ActionTip, InfoTip } from '@/components/ui/info-tip';

type Align = 'start' | 'center' | 'end';

const dot = (band: PreventiveRangeBand) => <i className="fx-dot" style={{ '--sit-bg': BAND_DOT[band] } as CSSProperties} aria-hidden />;

/** O conteúdo da dica de uma situação: o ponto na cor do selo, o nome e a regra. */
function BandHelp({ band, note }: { band: PreventiveRangeBand; note?: ReactNode }) {
  return (
    <>
      <span className="tp-tip__title">
        {dot(band)}
        {PREVENTIVE_RANGE_BAND_LABELS[band]}
      </span>
      <span className="tp-tip__body">{BAND_HELP[band]}</span>
      {note && <span className="tp-tip__meta">{note}</span>}
    </>
  );
}

/**
 * A dica de uma situação em volta de um controle que já existe (o filtro da situação):
 * abre no hover e no foco dele, sem mudar o controle.
 */
export function RangeBandTip({ band, align = 'start', note, children }: {
  band: PreventiveRangeBand;
  align?: Align;
  /** Linha a mais, depois da regra (o que o clique no filtro faz). */
  note?: ReactNode;
  children: ReactElement<{ 'aria-describedby'?: string }>;
}) {
  return (
    <ActionTip align={align} className="band-tip" tip={<BandHelp band={band} note={note} />}>
      {children}
    </ActionTip>
  );
}

/**
 * Selo da situação da preventiva na tolerância, com a dica do que ela quer dizer.
 * Continua selo: mesma aparência, sem clique; a dica abre no hover e no foco por teclado.
 */
export function RangeBandBadge({ band, align = 'start' }: { band: PreventiveRangeBand; align?: Align }) {
  return (
    <RangeBandTip band={band} align={align}>
      {/* tabIndex: o foco por teclado abre a dica do selo. */}
      <span className={`tp-badge tp-badge--status ${preventiveRangeTone(band)}`} tabIndex={0}>
        {PREVENTIVE_RANGE_BAND_LABELS[band]}
      </span>
    </RangeBandTip>
  );
}

/** O "i" com a legenda completa: uma linha por situação e o que fazer. */
export function RangeBandLegend({ align = 'start' }: { align?: Align }) {
  return (
    <InfoTip label="O que é cada situação da preventiva" align={align} className="band-legend">
      <span className="tp-tip__title">Situação da preventiva</span>
      <span className="tp-tip__meta">Da mais urgente para a menos urgente.</span>
      {BANDS_BY_URGENCY.map((band) => (
        <span key={band} className="band-legend__row">
          {dot(band)}
          <span>
            <b>{PREVENTIVE_RANGE_BAND_LABELS[band]}</b>
            {BAND_HELP[band]}
          </span>
        </span>
      ))}
      <span className="band-legend__foot">{BAND_HELP_ACTION}</span>
    </InfoTip>
  );
}
