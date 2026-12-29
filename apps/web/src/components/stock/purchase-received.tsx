import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { OpenPurchaseRef, PurchaseResult } from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { Modal } from '@/components/ui/modal';

/** A compra que está chegando: o material, o saldo de agora e a compra em aberto. */
export interface PurchaseArrival {
  purchaseId: string;
  code: string;
  description: string;
  /** Sem a unidade (a fila não a traz), a quantidade sai só com o número. */
  unit?: string | null;
  stockQty: number;
  quantity: number;
  /** Previsão de chegada: o dia (AAAA-MM-DD). */
  expectedDay: string;
}

/** A chegada da compra a partir de uma linha da fila (pedido ou item de kit) que tem compra a caminho. */
export const purchaseArrivalOf = (
  material: { materialCode: string; materialDescription: string; stockQty: number; unit?: string | null },
  purchase: OpenPurchaseRef,
): PurchaseArrival => ({
  purchaseId: purchase.id,
  code: material.materialCode,
  description: material.materialDescription,
  unit: material.unit ?? null,
  stockQty: material.stockQty,
  quantity: purchase.quantity,
  expectedDay: purchase.expectedAt,
});

/** O toast do recebimento: o saldo e, quando houve, quantos pedidos deixaram de aguardar. */
export function purchaseReceivedToast(result: PurchaseResult | undefined): string {
  const n = result?.releasedRequests ?? 0;
  if (n <= 0) return 'Compra recebida: saldo atualizado';
  return n === 1 ? 'Compra recebida: 1 pedido já pode ser separado' : `Compra recebida: ${formatNumber(n)} pedidos já podem ser separados`;
}

const dm = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

/**
 * "Compra chegou": a confirmação do recebimento de uma compra, a mesma na Agenda de reposição, na
 * fila do Almoxarifado, nos itens do kit e em "Pedidos aguardando peça". O saldo sobe uma vez, pela
 * compra, e os pedidos que aguardavam a peça deixam de aguardar sem nova entrada de saldo.
 */
export function PurchaseReceivedModal({ arrival, onClose, onDone }: { arrival: PurchaseArrival; onClose: () => void; onDone?: () => void }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const receive = useMutation({
    meta: { success: (d: unknown) => purchaseReceivedToast(d as PurchaseResult | undefined) },
    mutationFn: () => api.post<PurchaseResult>(`/materials/purchases/${arrival.purchaseId}/receive`),
    onSuccess: () => {
      onDone?.();
      onClose();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível concluir. Tente novamente.'),
    onSettled: () => {
      for (const key of [['materials'], ['work-order'], ['work-orders'], ['queue'], ['pending'], ['plans'], ['scheduling']]) void queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const qty = (n: number) => (arrival.unit ? `${formatNumber(n)} ${arrival.unit}` : formatNumber(n));
  return (
    <Modal
      open
      onClose={() => !receive.isPending && onClose()}
      title="Compra chegou"
      description={`${arrival.code} — ${arrival.description} · compra de ${qty(arrival.quantity)}, prevista para\u00a0${dm(arrival.expectedDay)}`}
      footer={
        <>
          <button type="button" className="tp-btn tp-btn--ghost" disabled={receive.isPending} onClick={onClose}>
            Cancelar
          </button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={receive.isPending} onClick={() => receive.mutate()}>
            {receive.isPending ? 'Registrando' : 'Registrar a chegada'}
          </button>
        </>
      }
    >
      <ul className="pvr__join">
        <li>
          O saldo sobe {qty(arrival.quantity)}, uma vez só: de {qty(arrival.stockQty)} para {qty(Math.round((arrival.stockQty + arrival.quantity) * 1000) / 1000)}.
        </li>
        <li>Os pedidos que aguardam esta peça ficam prontos para separar, do mais antigo para o mais novo, até onde o saldo cobrir.</li>
        <li>A compra sai da Agenda de reposição. O material continua nela só se o novo saldo ainda não cobrir quem precisa.</li>
        <li>PCM e Manutenção são avisados.</li>
      </ul>
      {error && (
        <p className="tp-alert tp-alert--danger" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}
