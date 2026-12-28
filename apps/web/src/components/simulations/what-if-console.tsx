import type { ReactNode } from 'react';
import { Clock } from 'lucide-react';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import '@/components/ui/kpi-console.css';
import './what-if-console.css';

/**
 * Console do simulador "e se": o antes × depois de uma decisão em quatro peças
 * em relevo (Disponibilidade do mês, Horas disponíveis, Prontos na saída e
 * MKBF). Puramente visual: os textos saem de `toTiles` (what-if-tiles.ts),
 * que lê a resposta do motor; nada é calculado aqui.
 *
 * O mesmo desenho na janela de confirmação (Ações recomendadas, Programar
 * parada, Encaixar preventiva) e na conversa da ia.Transppass (bloco
 * `simulacao`). `busy` cobre a bandeja com o véu do sistema enquanto a conta
 * refaz (troca de carro, dia ou hora); o corpo anterior fica no lugar.
 *
 *   <WhatIfConsole title="Simulação · 3 carros · 26/12, da 0h às 7h" legend="antes → depois"
 *     tiles={toTiles(resp, { monthName: false })} busy={busy} />
 */

export type WhatIfTone = 'bom' | 'ruim' | 'neutro';

export interface WhatIfTile {
  label: string;
  value: ReactNode;
  /** Complemento do valor em letra pequena ("de 300"). */
  unit?: string;
  /** "antes 91,5% · meta 93%". */
  before?: string;
  /** "igual", "−33,9 h", "+22 a +33 km". */
  delta?: string;
  tone: WhatIfTone;
  /** Sem número ("Sem dados para este período"): o valor vira frase, sem destaque. */
  empty?: boolean;
}

interface Props {
  title?: ReactNode;
  legend?: ReactNode;
  tiles: WhatIfTile[];
  busy?: boolean;
  /** Texto do véu; padrão "Recalculando". */
  busyLabel?: string;
  className?: string;
}

export function WhatIfConsole({ title, legend, tiles, busy = false, busyLabel = 'Recalculando', className }: Props) {
  return (
    <div className={`wic${className ? ` ${className}` : ''}`}>
      {(title || legend) && (
        <div className="wic__head">
          {title && <span className="wic__title">{title}</span>}
          {legend && <span className="wic__legend">{legend}</span>}
        </div>
      )}
      <RefreshVeil active={busy} label={busyLabel} delay={0}>
        <div className="wic__tray">
          {tiles.map((t) => (
            <div key={t.label} className={`wic__tile${t.empty ? ' wic__tile--empty' : ''}`}>
              <span className="wic__label">{t.label}</span>
              <span className="wic__value">
                {t.value}
                {t.unit && <span className="wic__unit">{t.unit}</span>}
              </span>
              {/* Sem "antes" nem diferença, o rodapé fica vazio na mesma altura: o valor não desce abaixo do da peça vizinha. */}
              <div className="wic__foot" aria-hidden={!t.before && !t.delta ? true : undefined}>
                {t.before && <span className="wic__before">{t.before}</span>}
                {t.delta && <span className={`wic__delta wic__delta--${t.tone}`}>{t.delta}</span>}
              </div>
            </div>
          ))}
        </div>
      </RefreshVeil>
    </div>
  );
}

/** Linha de aviso com o relógio: a hora escolhida tira carros da saída das 4h. */
export function WhatIfNote({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p className={`wic-note${className ? ` ${className}` : ''}`}>
      <Clock aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

/** A base da conta em texto pequeno (premissas do sistema e faixa de quebras evitadas). */
export function WhatIfBasis({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={`wic-basis${className ? ` ${className}` : ''}`}>{children}</p>;
}
