import { formatHours } from '@/components/dashboard/downtime-cars';

type DayLoss = { state: string; minutes: number; baseMinutes: number };

/** O carro ficou indisponível o dia inteiro: perdeu todas as horas exigidas dele naquele dia. */
export const wholeDay = (r: DayLoss) => r.state === 'RETAINED' && r.baseMinutes > 0 && r.minutes >= r.baseMinutes;

/**
 * A perda do carro no dia: "Dia inteiro" quando não rodou, senão as horas paradas. Nunca "1 dia":
 * ao lado de "4 dias parado" (a sequência) parecia contradição; aqui conta só o dia aberto.
 */
export const formatDayLoss = (r: DayLoss) => (wholeDay(r) ? 'Dia inteiro' : formatHours(r.minutes));
