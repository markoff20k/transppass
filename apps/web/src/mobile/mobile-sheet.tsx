import { useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useI18n } from '@/i18n/i18n.context';
import { registerSheet } from './sheet-store';

interface Props {
  open: boolean;
  onClose: () => void;
  /** Título da folha; é o nome acessível do diálogo. */
  title: ReactNode;
  /** Parte fixa logo abaixo do título (a busca do Menu). */
  top?: ReactNode;
  /** Rodapé fixo da folha (Limpar / Aplicar). */
  footer?: ReactNode;
  /** Nome acessível do botão de fechar; padrão "Fechar". */
  closeLabel?: string;
  /** Arrastar a alça para baixo fecha a folha. Padrão: ligado. */
  dragToClose?: boolean;
  className?: string;
  children: ReactNode;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
/** A folha desce em 280 ms (--tp-duration-slow); só depois sai da tela. */
const EXIT_MS = 280;
/** Arrasto que fecha: 96 px para baixo. */
const DRAG_CLOSE_PX = 96;

let locks = 0;
let overflowBefore = '';
/** Trava a rolagem da página e, ao soltar, devolve o valor que estava (um painel aberto por baixo pode ter posto o dele). */
function lockScroll(): () => void {
  if (locks++ === 0) {
    overflowBefore = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  return () => {
    if (--locks === 0) document.body.style.overflow = overflowBefore;
  };
}

const reducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Folha de baixo para cima do casco mobile: sobe do pé da área de conteúdo e encosta na barra do
 * rodapé (que fica reta enquanto ela está aberta). `role="dialog"`, `aria-modal`, título ligado por
 * `aria-labelledby`, foco preso dentro dela, Esc fecha, e ao fechar o foco volta para quem abriu.
 * Fecha também pelo X, pelo véu e, se `dragToClose`, arrastando a alça para baixo.
 *
 * Só é montada no celular e no tablet em pé: quem usa testa `useMobileShell()` antes.
 */
export function MobileSheet({ open, onClose, title, top, footer, closeLabel, dragToClose = true, className, children }: Props) {
  const { t } = useI18n();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(false);

  // Entra e sai com a transição do CSS: monta, mostra no quadro seguinte; ao fechar, espera a descida.
  useEffect(() => {
    if (open) {
      setMounted(true);
      let second = 0;
      const first = requestAnimationFrame(() => {
        second = requestAnimationFrame(() => setShown(true));
      });
      return () => {
        cancelAnimationFrame(first);
        cancelAnimationFrame(second);
      };
    }
    setShown(false);
    const timer = window.setTimeout(() => setMounted(false), reducedMotion() ? 0 : EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open]);

  // Aberta: avisa o rodapé (o botão do Dashboard baixa), trava a rolagem da página e prende o foco.
  useEffect(() => {
    if (!open) return undefined;
    const unregister = registerSheet(() => closeRef.current());
    const unlock = lockScroll();
    restoreRef.current = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      const panel = panelRef.current;
      if (!panel) return;
      // Um diálogo ou painel aberto por cima da folha responde primeiro.
      if (document.querySelector('.tp-modal-layer, .tp-drawer')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
      if (items.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const at = document.activeElement as HTMLElement | null;
      if (!at || !panel.contains(at) || at === panel) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (!e.shiftKey && at === last) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && at === first) {
        e.preventDefault();
        last.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      unlock();
      unregister();
      restoreRef.current?.focus?.({ preventScroll: true });
    };
  }, [open]);

  // O foco entra na folha (no contêiner, sem abrir o teclado do celular) assim que ela existe.
  useEffect(() => {
    if (open && mounted) panelRef.current?.focus({ preventScroll: true });
  }, [open, mounted]);

  // Arrastar a alça: a folha acompanha o dedo; passou do limite, fecha; senão volta.
  const drag = useRef<{ y: number; id: number } | null>(null);
  const onGripDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragToClose || (e.target as HTMLElement).closest('button, a, input')) return;
    drag.current = { y: e.clientY, id: e.pointerId };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onGripMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const panel = panelRef.current;
    if (!d || !panel || d.id !== e.pointerId) return;
    const dy = Math.max(0, e.clientY - d.y);
    panel.style.transition = 'none';
    panel.style.transform = `translateY(${dy}px)`;
  };
  const onGripUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const panel = panelRef.current;
    drag.current = null;
    if (!d || !panel) return;
    const dy = e.clientY - d.y;
    panel.style.transition = '';
    panel.style.transform = '';
    if (dy > DRAG_CLOSE_PX) closeRef.current();
  };

  if (!mounted) return null;

  return createPortal(
    <div className={`m-sheet-layer${shown && open ? ' is-open' : ''}`}>
      <div className="m-sheet-scrim" onClick={onClose} aria-hidden />
      <div ref={panelRef} className={`m-sheet${className ? ` ${className}` : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <div className={`m-sheet__grip${dragToClose ? ' is-drag' : ''}`} onPointerDown={onGripDown} onPointerMove={onGripMove} onPointerUp={onGripUp} onPointerCancel={onGripUp}>
          <i className="m-sheet__grab" aria-hidden />
          <div className="m-sheet__head">
            <h2 id={titleId} className="m-sheet__title">{title}</h2>
            <button type="button" className="m-sheet__x" onClick={onClose} aria-label={closeLabel ?? t.mobile.close}>
              <X size={20} aria-hidden />
            </button>
          </div>
        </div>
        {top != null && <div className="m-sheet__top">{top}</div>}
        <div className="m-sheet__body">{children}</div>
        {footer != null && <div className="m-sheet__foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
