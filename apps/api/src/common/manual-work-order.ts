import { WorkOrderType, type Prisma } from '@prisma/client';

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

/**
 * Filtro das OS que contam o carro como parado (evento ou preventiva do plano). A OS ligada
 * (limpeza que nasceu no encerramento técnico, preventiva encaixada) fica de fora: quem segura o
 * carro e corre o relógio é a OS de origem dela.
 */
export const STOPS_VEHICLE = { signalledAt: null, originWorkOrderId: null } satisfies Prisma.WorkOrderWhereInput;

/**
 * OS ligada a outra (originWorkOrderId): a de limpeza que nasce no encerramento técnico e a
 * preventiva encaixada numa corretiva. Não tem relógio próprio, não segura o carro e é liberada
 * junto com a origem; nas contagens de OS e nos tempos por OS, conta só a origem.
 */
export function isLinkedWorkOrder(wo: { originWorkOrderId?: string | null }): boolean {
  return wo.originWorkOrderId != null;
}

/** Só as OS que não são ligadas a outra: as contagens e os tempos por OS ficam como eram. */
export const ROOT_WORK_ORDER = { originWorkOrderId: null } satisfies Prisma.WorkOrderWhereInput;

/**
 * Ordem para achar a OS que ocupa a oficina do carro quando há mais de uma: a de
 * evento ou da preventiva primeiro (signalledAt vazio), porque é ela que segura o
 * carro; a aberta à mão só vale quando é a única. Depois, a mais recente.
 */
export const HOLDING_FIRST = [
  { signalledAt: { sort: 'asc', nulls: 'first' } },
  { openedAt: 'desc' },
] satisfies Prisma.WorkOrderOrderByWithRelationInput[];

/** Filtro das entradas de fila que contam o carro como parado: sem OS ou com OS que não é à mão. */
export const QUEUE_STOPS_VEHICLE = {
  OR: [{ workOrderId: null }, { workOrder: { is: STOPS_VEHICLE } }],
} satisfies Prisma.QueueEntryWhereInput;

/**
 * Fora a OS de limpeza ("Solicitar limpeza"): ela segura o carro e conta na disponibilidade,
 * mas não é serviço da oficina, então fica fora das contagens de OS, do tempo de reparo e
 * das pendências da oficina.
 */
export const NOT_CLEANING = { type: { not: WorkOrderType.CLEANING } } satisfies Prisma.WorkOrderWhereInput;
