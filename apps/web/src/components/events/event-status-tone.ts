import { EventStatus } from '@app/shared';

/** Tom do selo de estado do evento: o mesmo na tabela e no diálogo. */
export function eventStatusTone(status: EventStatus): string {
  switch (status) {
    case EventStatus.CLOSED:
      return 'tp-badge--success';
    case EventStatus.IN_MAINTENANCE:
    case EventStatus.FIELD_SERVICE:
    case EventStatus.RECALLED:
      return 'tp-badge--info';
    case EventStatus.REGISTERED:
    case EventStatus.IN_TRIAGE:
      return 'tp-badge--warning';
    default:
      return '';
  }
}
