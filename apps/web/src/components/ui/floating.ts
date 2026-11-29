import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';

/**
 * Posição de uma lista que abre a partir de um campo, presa ao campo mas
 * desenhada por cima de tudo (portal no body): dentro de um painel ou diálogo
 * baixo ela não fica cortada pela área que rola. Abre para baixo e, sem espaço
 * embaixo, para cima; acompanha a rolagem e o redimensionamento.
 */
export function useFloating(anchor: RefObject<HTMLElement | null>, open: boolean, maxHeight: number, gap = 4): CSSProperties {
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden' });
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const el = anchor.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const margin = 8;
      const below = window.innerHeight - r.bottom - gap - margin;
      const above = r.top - gap - margin;
      const up = below < Math.min(maxHeight, 220) && above > below;
      const room = Math.max(140, up ? above : below);
      setStyle({
        left: r.left,
        width: r.width,
        maxHeight: Math.min(maxHeight, room),
        ...(up ? { bottom: window.innerHeight - r.top + gap } : { top: r.bottom + gap }),
      });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [anchor, open, maxHeight, gap]);
  return style;
}
