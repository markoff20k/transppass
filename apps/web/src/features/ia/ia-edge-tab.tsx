import { brand } from '@/brand/brand';
import { useEffect, useRef, useState } from 'react';
import { useIa } from './ia.context';
import { IaOrb } from './ia-orb';
import { IaName } from './ia-mark';
import { useReducedMotion } from './use-reduced-motion';

/**
 * Atalho da ia.Transppass: o botão flutuante que muda de forma (21/12/2026, a pedido do cliente,
 * igual ao do vídeo de referência, na cor da marca). A forma e a luz são do IaOrb; aqui ficam o
 * recolhe na rolagem e o clarão da volta:
 *  - quando a tela rola ele se recolhe para a borda (metade à mostra) e, quando a rolagem para,
 *    volta inteiro com um clarão;
 *  - no hover cresce um pouco e mostra o balão "Perguntar à ia.Transppass".
 * O clique abre o painel acoplado; com o painel aberto o botão some. Não aparece com a
 * ia.Transppass desligada, nas telas de TV (fora do shell) nem no celular.
 */
const DOCK_BACK_MS = 650;

export function IaEdgeTab() {
  const { status, open, setOpen } = useIa();
  const [docked, setDocked] = useState(false);
  const [flash, setFlash] = useState(false);
  const still = useReducedMotion();
  const timer = useRef<number | undefined>(undefined);
  const enabled = !open && !!status?.enabled;

  // Rolou qualquer área da tela: recolhe para a borda; parou, volta com o clarão.
  useEffect(() => {
    if (!enabled || still) return;
    let flashTimer: number | undefined;
    const onScroll = () => {
      setDocked(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        setDocked(false);
        setFlash(true);
        window.clearTimeout(flashTimer);
        flashTimer = window.setTimeout(() => setFlash(false), 900);
      }, DOCK_BACK_MS);
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true });
      window.clearTimeout(timer.current);
      window.clearTimeout(flashTimer);
    };
  }, [enabled, still]);

  if (!enabled) return null;
  return (
    <button type="button" className={`ia-edge${docked ? ' is-docked' : ''}${flash ? ' is-back' : ''}`} onClick={() => setOpen(true)} aria-label={`Abrir a ${brand.ia}`}>
      <span className="ia-edge__orb" aria-hidden>
        <IaOrb size={64} />
      </span>
      <span className="ia-edge__tip" aria-hidden>
        <span className="ia-edge__title">
          Perguntar à <IaName />
        </span>
        <span className="ia-edge__sub">Respostas com os dados do sistema</span>
      </span>
    </button>
  );
}
