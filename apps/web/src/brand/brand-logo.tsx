import { TransppassLogo, TransppassMark } from '@/components/brand/transppass-logo';
import { brand } from './brand';
import { CSC_CHEVRON_AT, CSC_CHEVRON_DOWN, CSC_CHEVRON_UP, CSC_TEAL, CSC_TEAL_LIGHT, CSC_VIEWBOX } from './csc-symbol';

/**
 * O logotipo da marca desta aba. As telas pedem `BrandMark` / `BrandLogo` e não sabem qual é.
 *
 * Grupo CSC: não há vetor oficial (só o WebP de 158 px do site). O símbolo abaixo é uma
 * composição provisória a partir dele: as setas duplas de braços arredondados, o de cima no
 * verde-água do logotipo (#01A497) e o de baixo no verde-água claro (#8CCEC6), e o nome em
 * texto. O nome usa `currentColor`, então serve ao menu escuro e às telas claras. Trocar pelo
 * vetor oficial quando o cliente enviar é mexer só neste arquivo.
 */

interface MarkProps {
  /** Transppass: largura do símbolo. CSC: altura do símbolo (as setas são mais largas que altas). */
  size?: number;
  className?: string;
  title?: string;
}

export function CscMark({ size = 40, className, title = brand.company }: MarkProps) {
  return (
    <svg viewBox={CSC_VIEWBOX} width={(size * 50) / 40} height={size} className={className} role="img" aria-label={title} fill="none" strokeWidth="9" strokeLinecap="round">
      {CSC_CHEVRON_AT.map((at) => (
        <g key={at} transform={at}>
          <path d={CSC_CHEVRON_DOWN} stroke={CSC_TEAL_LIGHT} />
          <path d={CSC_CHEVRON_UP} stroke={CSC_TEAL} />
        </g>
      ))}
    </svg>
  );
}

export function BrandMark(props: MarkProps) {
  return brand.id === 'csc' ? <CscMark {...props} /> : <TransppassMark {...props} />;
}

interface LogoProps {
  /** Altura do conjunto em px. */
  height?: number;
  /** Esconde o nome e deixa só o símbolo — usado na sidebar recolhida. */
  compact?: boolean;
  className?: string;
}

export function BrandLogo({ height = 44, compact = false, className }: LogoProps) {
  if (brand.id !== 'csc') return <TransppassLogo height={height} compact={compact} className={className} />;

  return (
    <span className={`tp-logo tp-logo--csc${compact ? ' tp-logo--compact' : ''}${className ? ` ${className}` : ''}`}>
      <CscMark size={Math.round(height * 0.58)} className="tp-logo__mark" />
      {!compact && (
        <span className="tp-logo__text" style={{ fontSize: `${Math.round(height * 0.42)}px` }}>
          <span className="tp-logo__word">
            <span className="tp-logo__pre">GRUPO</span> CSC
          </span>
          <span className="tp-logo__tag">{brand.tagline}</span>
        </span>
      )}
    </span>
  );
}
