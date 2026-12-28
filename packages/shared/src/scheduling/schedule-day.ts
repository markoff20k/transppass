/**
 * Dia e hora de uma parada programada, sempre no fuso de São Paulo.
 *
 * `plannedDate` guarda dois tipos de valor:
 * - só a data (paradas antigas e os campos de data sem hora): meia-noite UTC exata, `2026-12-30T00:00:00.000Z`;
 * - data com hora de início (campo "A partir de"): o instante de Brasília, `2026-12-30T22:00:00-03:00`.
 *
 * Toda tela e toda conta leem o dia por `scheduleDay`, nunca por `toISOString().slice(0, 10)` nem pelo
 * fuso do aparelho. Assim uma parada às 22h de 30/12 continua em 30/12.
 */
export const SCHEDULE_TZ = 'America/Sao_Paulo';

const ymdFormat = new Intl.DateTimeFormat('en-CA', { timeZone: SCHEDULE_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const hmFormat = new Intl.DateTimeFormat('en-GB', { timeZone: SCHEDULE_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/** O valor é só a data (meia-noite UTC exata), sem hora de início. */
export function isDateOnly(value: Date | string): boolean {
  const d = toDate(value);
  return d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
}

/** O dia da parada (YYYY-MM-DD) no calendário de São Paulo. */
export function scheduleDay(value: Date | string): string {
  const d = toDate(value);
  if (isDateOnly(d)) return d.toISOString().slice(0, 10);
  return ymdFormat.format(d);
}

/** A hora de início (HH:mm, Brasília) ou null quando o valor é só a data. */
export function scheduleStartTime(value: Date | string): string | null {
  const d = toDate(value);
  if (isDateOnly(d)) return null;
  return hmFormat.format(d);
}

/**
 * O instante a gravar para uma parada que começa no dia `day` (YYYY-MM-DD) à hora `time` (HH:mm) de
 * Brasília. Às 21h de Brasília o instante cairia na meia-noite UTC exata e seria lido como "só a data"
 * do dia seguinte; por isso esse caso leva 1 segundo a mais (a hora mostrada continua 21:00).
 */
export function scheduleStartInstant(day: string, time: string): string {
  const d = new Date(`${day}T${time}:00-03:00`);
  if (isDateOnly(d)) d.setUTCSeconds(1);
  return d.toISOString();
}
