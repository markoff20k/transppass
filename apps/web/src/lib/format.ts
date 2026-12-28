/** Formatacao no padrao brasileiro, exigida na secao 8 do PRD. */

import { SCHEDULE_TZ, scheduleDay } from '@app/shared';

const TZ = SCHEDULE_TZ;

const yearOf = (d: Date) => d.toLocaleDateString('pt-BR', { timeZone: TZ, year: 'numeric' });

/**
 * Dia, mês e hora; o ano aparece sempre que não é o ano corrente. O histórico vai de 2024 em
 * diante: "31/12, 01:22" sem o ano não diz de quando é o registro.
 */
export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('pt-BR', {
    timeZone: TZ,
    day: '2-digit',
    month: '2-digit',
    ...(yearOf(d) === yearOf(new Date()) ? {} : { year: 'numeric' as const }),
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('pt-BR', { timeZone: TZ });
}

/**
 * O dia de uma parada programada (plannedDate, projectedDate, véspera do kit, reprogramações) em
 * DD/MM/AAAA, no calendário de São Paulo: "só a data" (meia-noite UTC) é a própria data, e uma
 * parada às 22h continua no seu dia.
 */
export function formatScheduleDay(value: string): string {
  const [y, m, d] = scheduleDay(value).split('-');
  return `${d}/${m}/${y}`;
}

/**
 * Tempo escrito de um jeito só no sistema: "40 min" abaixo de uma hora, "3h20" até 99h59 e, de
 * 100 horas em diante, horas inteiras ("184 h", "17.866 h"): nesse tamanho o minuto não informa.
 */
export function formatMinutes(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h >= 100) return `${Math.round(total / 60).toLocaleString('pt-BR')} h`;
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}` : `${m} min`;
}

/** Segundos em "12min" ou "2h05", para SLA e tempo de espera. */
export function formatDuration(seconds: number): string {
  return formatMinutes(Math.round(seconds / 60));
}

/** Data de hoje no fuso local, no formato do <input type="date"> (AAAA-MM-DD). */
export function todayLocalIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Valor de um campo datetime-local na hora local (o navegador não aceita ISO com fuso). */
export function toLocalInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatNumber(value: number): string {
  return value.toLocaleString('pt-BR');
}

/** "há 2 minutos", "há cerca de 1 hora", "ontem", "há 3 dias" — para trilhas e históricos. */
export function formatRelative(iso: string, now: Date = new Date()): string {
  const diff = Math.max(0, now.getTime() - new Date(iso).getTime());
  const min = Math.round(diff / 60_000);
  if (min < 1) return 'agora';
  if (min < 60) return `há ${min} ${min === 1 ? 'minuto' : 'minutos'}`;
  const h = Math.round(min / 60);
  if (h < 24) return h === 1 ? 'há cerca de 1 hora' : `há ${h} horas`;
  const d = Math.round(h / 24);
  if (d === 1) return 'ontem';
  if (d < 30) return `há ${d} dias`;
  const m = Math.round(d / 30);
  if (m < 12) return `há ${m} ${m === 1 ? 'mês' : 'meses'}`;
  const y = Math.round(m / 12);
  return `há ${y} ${y === 1 ? 'ano' : 'anos'}`;
}

/** "janeiro de 2026" — para "membro desde". */
export function formatMonthYear(iso: string): string {
  return new Date(iso).toLocaleDateString('pt-BR', { timeZone: TZ, month: 'long', year: 'numeric' });
}
