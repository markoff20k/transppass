import type { Prisma } from '@prisma/client';

/**
 * OS aberta à mão ("Nova OS"): sinaliza um serviço que a oficina executa quando
 * o carro estiver na garagem, inclusive no estacionamento. Ela passa pela fila,
 * pelos serviços, pela inspeção e pela liberação como qualquer OS, mas nunca
 * conta o carro como parado: não tem relógio de indisponibilidade nem muda o
 * status do carro, em nenhuma etapa. O que a marca é o signalledAt; a OS de
 * evento e a da preventiva do plano nascem sem ele.
 */
export function isManualWorkOrder(wo: { signalledAt: Date | null; eventId?: string | null }): boolean {
  return wo.signalledAt != null && !wo.eventId;
}

/** Filtro das OS que contam o carro como parado (evento ou preventiva do plano). */
export const STOPS_VEHICLE = { signalledAt: null } satisfies Prisma.WorkOrderWhereInput;

/** Filtro das entradas de fila que contam o carro como parado: sem OS ou com OS que não é à mão. */
export const QUEUE_STOPS_VEHICLE = {
  OR: [{ workOrderId: null }, { workOrder: { is: STOPS_VEHICLE } }],
} satisfies Prisma.QueueEntryWhereInput;
