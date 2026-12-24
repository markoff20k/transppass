import type { ReactNode } from 'react';

/**
 * Estado vazio de toda tela: o que não há e, numa linha, o próximo passo.
 * Fica dentro do cartão que receberia o dado (ou numa célula de tabela), sempre
 * centralizado. O ícone é opcional (20 px); a ação, quando existe, é o botão
 * que resolve o vazio ("Novo técnico", "Limpar filtros").
 */
export function EmptyState({
  icon,
  title,
  hint,
  action,
  className,
  role = 'status',
}: {
  /** Ícone de 20 px (lucide), sem cor própria. */
  icon?: ReactNode;
  /** O que não há: "Nenhum técnico cadastrado". */
  title: ReactNode;
  /** Uma linha com o próximo passo. */
  hint?: ReactNode;
  /** Botão (ou botões) que resolve o vazio. */
  action?: ReactNode;
  className?: string;
  role?: 'status' | 'alert' | 'presentation';
}) {
  return (
    <div className={`tp-empty${className ? ` ${className}` : ''}`} role={role === 'presentation' ? undefined : role}>
      {icon != null && (
        <span className="tp-empty__icon" aria-hidden>
          {icon}
        </span>
      )}
      <p className="tp-empty__title">{title}</p>
      {hint != null && <p className="tp-empty__hint">{hint}</p>}
      {action != null && <div className="tp-empty__action">{action}</div>}
    </div>
  );
}
