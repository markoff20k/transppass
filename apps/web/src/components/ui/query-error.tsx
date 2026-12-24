import type { ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { useI18n } from '@/i18n/i18n.context';
import { EmptyState } from './empty-state';

/**
 * Erro de carga de toda tela: "Não foi possível carregar." e o botão "Tentar
 * de novo", dentro do cartão que receberia o dado. Nunca aparece como vazio nem
 * como carregando. `onRetry` é o `refetch` da consulta; sem ele (a tela tenta
 * sozinha), fica só a frase.
 */
export function QueryError({
  message,
  hint,
  onRetry,
  busy = false,
  className,
}: {
  /** Frase própria da tela ("Não foi possível carregar a fila."). */
  message?: ReactNode;
  /** Uma linha de apoio, quando há o que dizer além de tentar de novo. */
  hint?: ReactNode;
  onRetry?: () => void;
  /** Nova tentativa em andamento: o botão fica apagado. */
  busy?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <EmptyState
      role="alert"
      className={`tp-empty--error${className ? ` ${className}` : ''}`}
      title={message ?? t.states.loadError}
      hint={hint}
      action={
        onRetry ? (
          <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={onRetry} disabled={busy}>
            <RefreshCw size={14} aria-hidden /> {t.states.retry}
          </button>
        ) : undefined
      }
    />
  );
}
