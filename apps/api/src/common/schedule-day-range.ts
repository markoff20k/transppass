import { SCHEDULE_TZ, scheduleDay, scheduleStartTime } from '@app/shared';

/**
 * Filtros por dia de São Paulo sobre `plannedDate` (e `projectedDate` lido como dia de parada).
 *
 * O campo guarda "só a data" na meia-noite UTC exata (D T00:00Z) ou o instante de Brasília. O dia D de
 * São Paulo vai de D T03:00Z a D+1 T03:00Z, mas o "só data" de D está em D T00:00Z; e entre D T00:00Z
 * e D T03:00Z ficam as paradas das 21h às 23h59 de D-1. Por isso o banco não separa os dois tipos num
 * intervalo só: "antes de D" sai exato com dois intervalos (ver `beforeDay`); um intervalo [De, Até]
 * busca o superconjunto (`daySpan`) e o chamador filtra em memória com `inDays`.
 */

const ymdFormat = new Intl.DateTimeFormat('en-CA', { timeZone: SCHEDULE_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const HOUR_MS = 3_600_000;
/** São Paulo está em UTC-3 o ano todo desde 2019 (sem horário de verão). */
const SP_OFFSET_MS = 3 * HOUR_MS;

/** O dia (YYYY-MM-DD) de São Paulo de um instante qualquer, como "agora" (não use em plannedDate: use scheduleDay). */
export function spDayOf(instant: Date): string {
  return ymdFormat.format(instant);
}

export function addDaysIso(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Meia-noite UTC exata do dia: o valor "só data". */
export function dateOnly(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

/** Meia-noite de São Paulo do dia, como instante. */
export function spDayStart(day: string): Date {
  return new Date(dateOnly(day).getTime() + SP_OFFSET_MS);
}

/**
 * Condições (para juntar num OR) de um campo cujo dia de São Paulo é anterior a `day`: tudo antes de
 * D T00:00Z, mais os instantes entre D T00:00Z e D T03:00Z (21h a 23h59 de D-1), sem o "só data" de D.
 */
export function beforeDay(day: string): { lt: Date; gt?: Date }[] {
  return [{ lt: dateOnly(day) }, { gt: dateOnly(day), lt: spDayStart(day) }];
}

/** Superconjunto dos valores dos dias `from` a `to` (inclusive); filtre o resultado com `inDays`. */
export function daySpan(from: string, to: string): { gte: Date; lt: Date } {
  return { gte: dateOnly(from), lt: spDayStart(addDaysIso(to, 1)) };
}

/** O dia de São Paulo do valor está entre `from` e `to` (inclusive). */
export function inDays(value: Date, from: string, to: string): boolean {
  const d = scheduleDay(value);
  return d >= from && d <= to;
}

/** Chave de ordem "YYYY-MM-DD HH:mm" (só data = 00:00): ordena paradas pelo dia e pela hora de São Paulo. */
export function scheduleSortKey(value: Date): string {
  return `${scheduleDay(value)} ${scheduleStartTime(value) ?? '00:00'}`;
}

/** DD/MM do dia da parada no calendário de São Paulo. */
export function fmtScheduleDay(value: Date): string {
  const [, m, d] = scheduleDay(value).split('-');
  return `${d}/${m}`;
}
