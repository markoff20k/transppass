import { USER_ROLE_LABELS, type CleaningQueueRow, type CleaningStatus, type UserRole } from '@app/shared';
import { useCarInfo, useCarLabel } from '@/components/ui/car-code';
import type { FilterCol } from '@/lib/table-filters';
import { useQueueFilters, type QueueFilters } from '@/lib/queue-filters';

/** O texto da placa de cada situação (o "Limpando" ganha "· 2 de 5" na linha). */
export const CLEANING_PLATE: Record<CleaningStatus, string> = { PENDING: 'Aguardando', IN_PROGRESS: 'Limpando', DONE: 'Pronta' };

/**
 * Busca e filtros da Limpeza, salvos na conta em `limpeza.fila`: os mesmos na fila em linhas, na TV
 * e nos cartões do celular. As colunas seguem a ordem da tabela (carro, pedido, itens, situação, ação).
 */
export function useCleaningFilters(rows: readonly CleaningQueueRow[]): QueueFilters<CleaningQueueRow> {
  const carLabel = useCarLabel();
  const carInfo = useCarInfo();
  const cols: FilterCol<CleaningQueueRow>[] = [
    { key: 'car', kind: 'text', label: 'carro', get: (r) => `${carLabel(r.vehicleCode)} ${r.vehicleCode} ${carInfo(r.vehicleCode)}`, placeholder: 'Prefixo ou modelo' },
    {
      key: 'req',
      kind: 'text',
      label: 'pedido',
      get: (r) =>
        r.request
          ? `Pedido de limpeza ${USER_ROLE_LABELS[r.request.byRole as UserRole] ?? r.request.byRole} ${r.request.reason ?? ''}`
          : `Fim da manutenção ${r.cleaningOrder?.code ?? ''} ${r.workOrderCode}`,
      placeholder: 'Pedido, motivo ou OS',
    },
    { key: 'items', kind: 'none' },
    { key: 'sit', kind: 'select', label: 'situação', get: (r) => CLEANING_PLATE[r.status], options: Object.values(CLEANING_PLATE) },
    { key: 'act', kind: 'none' },
  ];
  return useQueueFilters('limpeza.fila', rows, cols, (r) => r.vehicleCode);
}
