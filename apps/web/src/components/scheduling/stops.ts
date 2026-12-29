import {
  KitSeparationStatus,
  SCHEDULE_STATUS_LABELS,
  SCHEDULE_TZ,
  ScheduleStatus,
  scheduleDay,
  scheduleStartTime,
  type KitSeparationRow,
  type ScheduleSummary,
} from '@app/shared';

/**
 * Regras de leitura das paradas preventivas, num lugar só: a tabela "Todas as paradas", a agenda,
 * a visão da semana, a linha do tempo e o painel de detalhe dizem a mesma coisa sobre a mesma parada.
 */

/** Hoje no calendário de São Paulo (AAAA-MM-DD), comparável com `scheduleDay`. */
export const todayInSaoPaulo = () => new Date().toLocaleDateString('sv-SE', { timeZone: SCHEDULE_TZ });

/** Selo da parada em aberto cuja data passou sem o carro entrar na oficina. */
export const MISSED_STOP = 'Não parou';
/** Selo da parada de hoje ou de amanhã que ainda não tem o kit separado. */
export const NO_KIT_STOP = 'Sem kit';

/**
 * A parada tinha dia marcado, o dia (calendário de São Paulo) passou e ela segue em aberto: o carro não parou.
 * Sem data marcada não há o que "não acontecer": só a previsão pelo km passou.
 */
export function missedStop(s: Pick<ScheduleSummary, 'status' | 'plannedDate'>, today: string): boolean {
  return (s.status === ScheduleStatus.PLANNED || s.status === ScheduleStatus.CONFIRMED) && !!s.plannedDate && scheduleDay(s.plannedDate) < today;
}

/** O texto do selo de estado da parada, o mesmo do filtro e da ordem da coluna Situação. */
export const stopStatusLabel = (s: Pick<ScheduleSummary, 'status' | 'plannedDate'>, today: string) => (missedStop(s, today) ? MISSED_STOP : SCHEDULE_STATUS_LABELS[s.status]);

/** "era 26/12": o dia em que a parada devia ter acontecido. */
export function missedDay(s: Pick<ScheduleSummary, 'plannedDate'>): string {
  return `era ${dayMonth(scheduleDay(s.plannedDate!))}`;
}

export const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'] as const;

/** "28/12" a partir de "2026-12-28". */
export const dayMonth = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
/** "seg" a partir de "2026-12-28". */
export const weekdayOf = (day: string) => WEEKDAYS[new Date(`${day}T12:00:00Z`).getUTCDay()]!;
/** "seg 28/12" a partir de "2026-12-28". */
export const weekdayDay = (day: string) => `${weekdayOf(day)} ${dayMonth(day)}`;
/** Soma dias a um dia civil (AAAA-MM-DD). */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** Dias civis de `from` até `to` (positivo quando `to` vem depois). */
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);

/** O dia da parada (marcado ou, sem data marcada, o previsto pelo km) no calendário de São Paulo. */
export const stopDayOf = (s: Pick<ScheduleSummary, 'plannedDate' | 'projectedDate'>) => scheduleDay(s.plannedDate ?? s.projectedDate);
/** A hora de início marcada ("08:00"); nula quando a parada só tem o dia. */
export const stopTimeOf = (s: Pick<ScheduleSummary, 'plannedDate'>) => (s.plannedDate ? scheduleStartTime(s.plannedDate) : null);

/** O dia da parada embaixo do selo: "seg 28/12"; "hoje" no dia; em execução, "desde hoje" ou "desde 22/12". */
export function stopDay(s: ScheduleSummary | undefined, status: ScheduleStatus, today: string): string | null {
  const iso = s ? s.plannedDate ?? s.projectedDate : null;
  if (!iso) return null;
  const day = scheduleDay(iso);
  const dm = dayMonth(day);
  if (status === ScheduleStatus.IN_EXECUTION) return day === today ? 'desde hoje' : `desde ${weekdayOf(day)} ${dm}`;
  return day === today ? `hoje ${dm}` : `${weekdayOf(day)} ${dm}`;
}

export function scheduleBadge(s: ScheduleStatus): string {
  switch (s) {
    case ScheduleStatus.CONFIRMED:
    case ScheduleStatus.DONE:
      return 'tp-badge--success';
    case ScheduleStatus.IN_EXECUTION:
      return 'tp-badge--info';
    // Planejado e reagendado esperam a data: cinza (âmbar é peça; laranja é só botão).
    default:
      return '';
  }
}

/** Situação da parada para quem controla a agenda: uma só por parada, com a cor de estado do sistema. */
export type StopSituation = 'missed' | 'running' | 'nokit' | 'confirmed' | 'planned';

export interface StopView {
  stop: ScheduleSummary;
  /** Dia de São Paulo da parada. */
  day: string;
  /** Hora de início marcada, se houver. */
  time: string | null;
  situation: StopSituation;
  /** Texto do selo (até ~15 letras). */
  label: string;
  /** Classe de cor do selo (.tp-badge). */
  badge: string;
  kit: { label: string; tone: 'ok' | 'miss' | 'wait' };
  team: { label: string; tone: 'ok' | 'miss' };
}

const BADGE: Record<StopSituation, string> = {
  missed: 'tp-badge--pending',
  running: 'tp-badge--info',
  nokit: 'tp-badge--warning',
  confirmed: 'tp-badge--success',
  planned: '',
};

/**
 * Como a agenda lê uma parada. "Sem kit" só vale quando a véspera já chegou (parada de hoje ou de
 * amanhã) e o kit não está separado: antes disso o kit ainda está no prazo do Almoxarifado.
 */
export function viewStop(s: ScheduleSummary, today: string, kit?: KitSeparationRow): StopView {
  const day = stopDayOf(s);
  const missed = missedStop(s, today);
  const running = s.status === ScheduleStatus.IN_EXECUTION;
  const eve = !!s.plannedDate && day <= addDays(today, 1);
  const situation: StopSituation = missed ? 'missed' : running ? 'running' : !s.kitReady && eve ? 'nokit' : s.status === ScheduleStatus.CONFIRMED ? 'confirmed' : 'planned';
  const label = situation === 'missed' ? MISSED_STOP : situation === 'nokit' ? NO_KIT_STOP : SCHEDULE_STATUS_LABELS[s.status];
  const delivered = kit?.status === KitSeparationStatus.CONFIRMED;
  return {
    stop: s,
    day,
    time: stopTimeOf(s),
    situation,
    label,
    badge: BADGE[situation],
    kit: s.kitReady || delivered ? { label: delivered ? 'Kit entregue' : 'Kit pronto', tone: 'ok' } : eve || missed ? { label: 'Sem kit', tone: 'miss' } : { label: 'Kit a separar', tone: 'wait' },
    team: s.teamReserved ? { label: 'Com equipe', tone: 'ok' } : { label: 'Sem equipe', tone: 'miss' },
  };
}

/** Ordem dentro de um grupo: pelo dia e depois pela hora de início. */
export const byStopTime = (a: StopView, b: StopView) => `${a.day} ${a.time ?? ''}`.localeCompare(`${b.day} ${b.time ?? ''}`);

export interface StopGroups {
  missed: StopView[];
  /** As de hoje e as que estão em execução (mesmo iniciadas em outro dia). */
  today: StopView[];
  tomorrow: StopView[];
  /** Depois de amanhã até o sexto dia a contar de hoje, por dia. */
  week: { day: string; stops: StopView[] }[];
  /** Depois do sexto dia. */
  later: StopView[];
  /** Sem dia marcado e com a previsão pelo km já passada: falta definir a data. */
  undated: StopView[];
  /** Último dia que a agenda mostra (hoje + 6). */
  horizon: string;
  total: number;
}

/** Quantos dias a agenda e a visão da semana cobrem, a contar de hoje. */
export const AGENDA_DAYS = 7;

export function groupStops(list: ScheduleSummary[], today: string, kits: KitSeparationRow[] = []): StopGroups {
  const kitOf = new Map(kits.map((k) => [k.scheduleId, k]));
  const tomorrow = addDays(today, 1);
  const horizon = addDays(today, AGENDA_DAYS - 1);
  const out: StopGroups = { missed: [], today: [], tomorrow: [], week: [], later: [], undated: [], horizon, total: list.length };
  const byDay = new Map<string, StopView[]>();
  for (const s of list) {
    const v = viewStop(s, today, kitOf.get(s.id));
    if (v.situation === 'missed') out.missed.push(v);
    else if (v.situation === 'running' || v.day === today) out.today.push(v);
    else if (v.day < today) out.undated.push(v);
    else if (v.day === tomorrow) out.tomorrow.push(v);
    else if (v.day <= horizon) byDay.set(v.day, [...(byDay.get(v.day) ?? []), v]);
    else out.later.push(v);
  }
  for (const g of [out.missed, out.today, out.tomorrow, out.later, out.undated]) g.sort(byStopTime);
  out.week = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, stops]) => ({ day, stops: stops.sort(byStopTime) }));
  return out;
}

/** "1 parada" / "3 paradas". */
export const stopsText = (n: number) => `${n.toLocaleString('pt-BR')} ${n === 1 ? 'parada' : 'paradas'}`;
