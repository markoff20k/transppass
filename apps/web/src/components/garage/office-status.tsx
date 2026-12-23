import { OFFICE_STATUS_LABELS } from '@app/shared';
import { ActionTip } from '@/components/ui/info-tip';
import { officeStatusHint } from './office-status-hint';
import type { OfficeStatusOf, OfficeTone } from './use-office-status';

/** O conteúdo da dica: o nome do status e o que ele quer dizer. */
export function OfficeStatusHelp({ status, label, note }: { status: OfficeTone; label?: string; note?: string }) {
  const name = status === 'CANCELADA' ? 'Cancelada' : OFFICE_STATUS_LABELS[status];
  return (
    <>
      <span className="tp-tip__title">{label && label !== name ? `${name} · ${label.replace(/^Serv\. /, '')}` : name}</span>
      <span className="tp-tip__body">{officeStatusHint(status, label)}</span>
      {note && <span className="tp-tip__meta">{note}</span>}
    </>
  );
}

/**
 * O selo do status da oficina, nas cores da Garagem (Pendente cinza, Serviço azul, Aguardando e
 * Bacalhau âmbar, Operação, Encerrada verde). A OS cancelada, que a Garagem não mostra, fica cinza.
 * Ao posicionar o cursor, a dica diz o que o status quer dizer; `title` entra como complemento.
 */
export function OfficeStatusBadge({ of, className, title }: { of: OfficeStatusOf; fallback?: unknown; className?: string; title?: string }) {
  const badge = (
    <span className={`wa-status${className ? ` ${className}` : ''}`} data-s={of.status ?? undefined} tabIndex={of.status ? 0 : undefined}>
      {of.label}
    </span>
  );
  if (!of.status) return badge;
  return (
    <ActionTip align="center" className="wa-status-tip" tip={<OfficeStatusHelp status={of.status} label={of.label} note={title} />}>
      {badge}
    </ActionTip>
  );
}
