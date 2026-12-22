/**
 * Logo da Transppass em vetor: cópia fiel de apps/web/src/components/brand/transppass-logo.tsx.
 * O aplicativo fica fora dos workspaces, então o desenho mora aqui também; se o logo do
 * sistema mudar, os dois arquivos e os vetores do Android (res/drawable/ic_splash_mark.xml,
 * ic_launcher_foreground.xml e ic_launcher_monochrome.xml) mudam juntos.
 *
 * Geometria medida no arquivo institucional (500×250): círculo laranja em (118, 72) r≈18;
 * barra do "T" de x=76 a 176; haste x=108–130 até y=215; barriga do "P" que desce até x=194
 * e volta afunilando até (148, 168) sem tocar a haste.
 *
 * O grafite usa `currentColor`, então o mesmo desenho funciona sobre fundo claro e escuro.
 * O laranja é fixo: é a marca.
 */
import type { CSSProperties } from 'react';

export const ORANGE = '#f87509';
/** Corpo do "TP" (grafite). */
export const MARK_PATH =
  'M84 95 H170 C184 95 194 106 194 122 V134 C194 152 184 164 168 167 L152 169 Q144 170 146 162 L150 150 H162 C168 150 170 144 170 136 V128 C170 122 166 120 160 120 H130 V208 Q130 215 123 215 H115 Q108 215 108 208 V120 H84 Q76 120 76 112 V103 Q76 95 84 95 Z';

interface MarkProps {
  /** Largura em px; a altura segue a proporção 130:172. */
  size?: number;
  className?: string;
  title?: string;
}

export function TransppassMark({ size = 40, className, title = 'Transppass' }: MarkProps) {
  return (
    <svg
      viewBox="70 48 130 172"
      width={size}
      height={(size * 172) / 130}
      className={className}
      role="img"
      aria-label={title}
    >
      <circle cx="118" cy="72" r="18.5" fill={ORANGE} />
      <path fill="currentColor" d={MARK_PATH} />
    </svg>
  );
}

interface LogoProps {
  /** Altura do conjunto em px. */
  height?: number;
  /** Esconde o nome e deixa só o símbolo. */
  compact?: boolean;
  className?: string;
}

// As mesmas medidas das classes .tp-logo* do sistema (packages/design-kit/src/css/shell.css),
// aqui no próprio componente: o aplicativo não carrega aquele CSS. A cor do símbolo e do nome
// vem de quem usa (`color`), e a da assinatura pode ser trocada pela classe tp-logo__tag.
const S: Record<'root' | 'mark' | 'text' | 'word' | 'tag', CSSProperties> = {
  root: { display: 'inline-flex', alignItems: 'center', gap: 10, lineHeight: 1, overflow: 'hidden' },
  mark: { flex: 'none' },
  text: { display: 'flex', flexDirection: 'column', gap: 3, whiteSpace: 'nowrap' },
  word: { fontFamily: "'Barlow Condensed', 'Barlow', 'Arial Narrow', system-ui, sans-serif", fontWeight: 700, letterSpacing: '0.1em', lineHeight: 1 },
  tag: { fontFamily: "'Barlow', system-ui, sans-serif", fontSize: '0.48em', fontWeight: 500, letterSpacing: '0.02em' },
};

export function TransppassLogo({ height = 44, compact = false, className }: LogoProps) {
  const markSize = Math.round(height * 0.62);

  return (
    <span className={`tp-logo${compact ? ' tp-logo--compact' : ''}${className ? ` ${className}` : ''}`} style={S.root}>
      <span className="tp-logo__mark" style={S.mark}>
        <TransppassMark size={markSize} />
      </span>
      {!compact && (
        <span className="tp-logo__text" style={{ ...S.text, fontSize: `${Math.round(height * 0.42)}px` }}>
          <span className="tp-logo__word" style={S.word}>TRANSPPASS</span>
          <span className="tp-logo__tag" style={S.tag}>Transporte de Passageiros</span>
        </span>
      )}
    </span>
  );
}
