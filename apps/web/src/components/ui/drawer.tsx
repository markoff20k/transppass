import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useI18n } from '@/i18n/i18n.context';
import { focusDialog } from './dialog-focus';

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  eyebrow?: string;
  description?: string;
  footer?: ReactNode;
  wide?: boolean;
  /** Classe do painel, para a janela que precisa de largura ou colunas próprias. */
  className?: string;
  children: ReactNode;
}

/**
 * Painel de edição.
 *
 * Editar um registro de tabela abre este painel sobre a tela — a tabela fica
 * onde está e o contexto não se perde. Abre sempre centralizado, como janela:
 * é o padrão do sistema inteiro (07/12/2026), sem a opção de encostar à direita.
 * Fecha no Esc, no véu e no botão; o foco entra no painel e volta ao gatilho.
 */
export function Drawer({ open, onClose, title, eyebrow, description, footer, wide, className, children }: Props) {
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  // O pai costuma passar uma função nova a cada render; o efeito de abertura (foco no
  // primeiro campo) não pode rodar de novo por isso, senão o foco pula enquanto se digita.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const { t } = useI18n();

  useEffect(() => {
    if (!open) return;

    restoreRef.current = document.activeElement as HTMLElement | null;
    document.body.style.overflow = 'hidden';

    // O foco entra no painel sem acender anel; em formulário, no primeiro campo de texto.
    focusDialog(panelRef.current, '.tp-drawer__body');

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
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
    <>
      <div className="tp-drawer-scrim tp-drawer-scrim--center" onClick={onClose} aria-hidden />
      <div
        ref={panelRef}
        className={`tp-drawer tp-drawer--center${wide ? ' tp-drawer--wide' : ''}${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tp-drawer-title"
        tabIndex={-1}
      >
        <header className="tp-drawer__head">
          <div style={{ minWidth: 0 }}>
            {eyebrow && <span className="tp-drawer__eyebrow">{eyebrow}</span>}
            <h2 id="tp-drawer-title" className="tp-drawer__title">
              {title}
            </h2>
            {description && <p className="tp-drawer__desc">{description}</p>}
          </div>
          <div className="tp-drawer__tools">
            <button type="button" className="tp-drawer__close" onClick={onClose} aria-label={t.panel.close} title={t.panel.close}>
              <X size={18} />
            </button>
          </div>
        </header>
        <div className="tp-drawer__body">{children}</div>
        {footer && <footer className="tp-drawer__foot">{footer}</footer>}
      </div>
    </>,
    document.body,
  );
}
