import { useEffect, useState, type RefObject } from 'react';

/**
 * `true` a partir do momento em que o elemento entra na janela (e fica: não volta a `false`).
 * Serve para desenhar o gráfico só quando o cartão aparece: o gráfico anima ao ser montado, e
 * montado fora da tela a animação acontece sem ninguém ver.
 */
export function useSeen(ref: RefObject<Element | null>, threshold = 0.15): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return;
    }
    // A faixa de baixo da janela (25%) não conta: a parte de baixo do corpo (as últimas barras de uma
    // lista, a legenda da rosca) só anima depois de subir um pouco, já à vista.
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setSeen(true), { threshold, rootMargin: '0px 0px -25% 0px' });
    io.observe(el);
    // No fim da página o elemento pode nunca sair dessa faixa: com a página rolada até o fim, basta estar à vista.
    let visible = false;
    const any = new IntersectionObserver((entries) => {
      visible = entries.some((e) => e.isIntersecting);
      atEnd();
    });
    const atEnd = () => {
      if (visible && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) setSeen(true);
    };
    any.observe(el);
    window.addEventListener('scroll', atEnd, { passive: true });
    return () => {
      io.disconnect();
      any.disconnect();
      window.removeEventListener('scroll', atEnd);
    };
  }, [ref, seen, threshold]);
  return seen;
}
