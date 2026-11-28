import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

interface Props {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  /** O que vem antes do título (a marca de quem assina o diálogo). */
  lead?: ReactNode;
  /** Controles do cabeçalho, entre o título e o X. */
  actions?: ReactNode;
  footer?: ReactNode;
  /** Largura máxima do cartão; padrão 560 px. */
  width?: number;
  className?: string;
  children: ReactNode;
}

/**
 * Caixa de diálogo central para decisões curtas (escolher atalhos, confirmar).
 * Fecha no Esc, no véu e no X; o foco entra no diálogo e volta ao gatilho.
 * Para edição longa de um registro, o Drawer continua sendo o lugar.
 */
export function Modal({ open, onClose, title, description, lead, actions, footer, width = 560, className, children }: Props) {
  const boxRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  // O `onClose` de quem chama muda a cada desenho; guardado aqui, o foco não volta ao começo do diálogo.
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });

  useEffect(() => {
    if (!open) return;
    restoreRef.current = document.activeElement as HTMLElement | null;
    document.body.style.overflow = 'hidden';
    const first = boxRef.current?.querySelector<HTMLElement>('input, select, textarea, button:not(.tp-modal__close)');
    (first ?? boxRef.current?.querySelector<HTMLElement>('.tp-modal__close'))?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Um painel aberto por cima do diálogo (o seletor de período) fecha primeiro.
      if (document.querySelector('.wperiod__pop')) return;
      closeRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
      restoreRef.current?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  return createPortal(
    <div className="tp-modal-layer" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={boxRef} className={`tp-modal${className ? ` ${className}` : ''}`} role="dialog" aria-modal="true" aria-labelledby="tp-modal-title" style={{ maxWidth: width }}>
        <header className="tp-modal__head">
          {lead && <span className="tp-modal__lead">{lead}</span>}
          <div className="tp-modal__titles">
            <h2 id="tp-modal-title" className="tp-modal__title">{title}</h2>
            {description && <p className="tp-modal__desc">{description}</p>}
          </div>
          {actions && <div className="tp-modal__actions">{actions}</div>}
          <button type="button" className="tp-modal__close" onClick={onClose} aria-label="Fechar">
            <X size={18} />
          </button>
        </header>
        <div className="tp-modal__body">{children}</div>
        {footer && <footer className="tp-modal__foot">{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}
