import type { OfficeStatusOf } from './use-office-status';

/**
 * O selo do status da oficina, nas cores da Garagem (Pendente cinza, Serviço azul, Aguardando e
 * Bacalhau âmbar, Operação, Encerrada verde). A OS cancelada, que a Garagem não mostra, fica cinza.
 */
export function OfficeStatusBadge({ of, className, title }: { of: OfficeStatusOf; fallback?: unknown; className?: string; title?: string }) {
  return (
    <span className={`wa-status${className ? ` ${className}` : ''}`} data-s={of.status ?? undefined} title={title}>
      {of.label}
    </span>
  );
}
