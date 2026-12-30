import { useEffect, useState } from 'react';

/** A partir desta altura a faixa coberta no pé da janela é o teclado do aparelho, não a barra do navegador. */
const KEYBOARD_MIN_PX = 120;

function isEditable(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
  if (el.tagName !== 'INPUT') return false;
  return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color'].includes((el as HTMLInputElement).type);
}

/**
 * Teclado virtual aberto? No celular o teclado cobre o pé da janela sem mudar a altura dela; a
 * diferença aparece em `visualViewport`. Enquanto o teclado está aberto o rodapé sai da tela, e a
 * altura coberta fica em `--m-kb` no <html>, para as folhas terminarem acima do teclado.
 */
export function useKeyboardInset(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return undefined;
    const root = document.documentElement;
    const sync = () => {
      // Com a página ampliada por pinça a janela visível também encolhe: aí não é teclado.
      const covered = vv.scale > 1.01 ? 0 : Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      const keyboard = covered > KEYBOARD_MIN_PX && isEditable(document.activeElement);
      root.style.setProperty('--m-kb', keyboard ? `${Math.round(covered)}px` : '0px');
      setOpen(keyboard);
    };
    sync();
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    document.addEventListener('focusin', sync);
    document.addEventListener('focusout', sync);
    return () => {
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
      document.removeEventListener('focusin', sync);
      document.removeEventListener('focusout', sync);
      root.style.removeProperty('--m-kb');
    };
  }, []);
  return open;
}
