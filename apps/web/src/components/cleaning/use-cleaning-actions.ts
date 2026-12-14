import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { CleaningQueue, CleaningQueueRow } from '@app/shared';
import { api } from '@/lib/api-client';
import { useCarLabel } from '@/components/ui/car-code';

export const CLEANING_QUERY_KEY = ['work-orders', 'cleanings'] as const;

/**
 * As ações da limpeza de um carro, iguais no cartão (celular) e na linha da fila (TV):
 * marcar item do checklist (o primeiro já inicia a limpeza) e concluir; quem pode liberar
 * e já tem a inspeção aprovada conclui e devolve o carro no mesmo toque.
 */
export function useCleaningActions(row: CleaningQueueRow, canRelease: boolean, onChanged: () => void) {
  const queryClient = useQueryClient();
  const car = useCarLabel()(row.vehicleCode);
  const total = row.checklist.length;
  const checked = row.checklist.filter((c) => c.isChecked).length;
  const allChecked = total > 0 && checked === total;
  const isDone = row.status === 'DONE';
  const releaseHere = canRelease && row.inspectionDone && row.pendingDamages === 0;
  // A OS aberta à mão não tirou o carro da linha: o fim dela é concluir a OS, não liberar o carro.
  const manual = row.isManual;

  const toggle = useMutation({
    mutationFn: ({ id, isChecked }: { id: string; isChecked: boolean }) => api.patch(`/work-orders/cleaning/checklist/${id}`, { isChecked }),
    // O item vira na hora; se o servidor recusar, a lista volta como estava.
    onMutate: async ({ id, isChecked }) => {
      await queryClient.cancelQueries({ queryKey: CLEANING_QUERY_KEY });
      const previous = queryClient.getQueryData<CleaningQueue>(CLEANING_QUERY_KEY);
      queryClient.setQueryData<CleaningQueue>(CLEANING_QUERY_KEY, (q) =>
        q
          ? {
              ...q,
              items: q.items.map((it) =>
                it.workOrderId === row.workOrderId
                  ? { ...it, status: it.status === 'PENDING' && isChecked ? 'IN_PROGRESS' : it.status, checklist: it.checklist.map((c) => (c.id === id ? { ...c, isChecked } : c)) }
                  : it,
              ),
            }
          : q,
      );
      return { previous };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) queryClient.setQueryData(CLEANING_QUERY_KEY, ctx.previous);
    },
    onSettled: onChanged,
  });

  const finish = useMutation({
    meta: {
      success: (_d: unknown, release: unknown) =>
        release
          ? manual
            ? `Carro ${car} limpo e ${row.workOrderCode} concluída`
            : `Carro ${car} limpo e liberado para a linha`
          : `Limpeza do carro ${car} concluída`,
    },
    mutationFn: async (release: boolean) => {
      if (!isDone) await api.post(`/work-orders/${row.workOrderId}/cleaning/finish`);
      if (release) await api.post(`/work-orders/${row.workOrderId}/release`);
    },
    onSettled: onChanged,
  });

  return { car, total, checked, allChecked, isDone, releaseHere, manual, toggle, finish };
}
