/**
 * Disponibilidade estimada pela operação.
 *
 * A hora em que o carro voltou a ficar pronto só existe quando a oficina libera a OS pelo sistema.
 * Para o período em que isso não aconteceu, o que existe e é confiável é a operação (os dias em
 * que cada carro rodou e os km que fez) e as fichas de manutenção, com dia e hora. Este modelo
 * reconstrói a indisponibilidade a partir das duas, no dia inteiro (0h às 24h):
 *
 *  - Carro que ficou sem rodar e tem ficha de manutenção no trecho (ou quebrou no último dia em que
 *    rodou) esteve retido: perde o dia inteiro de cada dia parado. Ficha PV no último dia em que
 *    rodou também retém: todos os dias parados até voltar a rodar são perda (fim de semana também).
 *    O dia parado que tem ficha de preventiva (PV) é preventiva (`planned`), mesmo com outras
 *    fichas no mesmo dia: o AvailabilityService tira desse dia a duração típica de uma preventiva
 *    (7 h, AVAILABILITY_RULES.estimatedPreventiveDayMin) da base do carro, e o resto do dia segue
 *    perda. Os outros dias do trecho seguem perda, e a ficha PV num dia em que o carro rodou não
 *    desconta nada.
 *  - Carro que quebrou e rodou no mesmo dia perde a parte do dia que deixou de rodar frente ao seu
 *    dia típico: no mínimo 1 h, no máximo o que restava do dia depois da ficha.
 *  - Carro parado sem nenhuma ficha é reserva: não conta como indisponível, mas fica listado.
 *  - Carro há mais de 30 dias sem rodar e sem ficha saiu da frota em operação (imobilizado).
 *
 * Função pura: recebe as linhas, devolve o retrato de cada dia. Quem consulta o banco e junta as
 * OS do sistema é o AvailabilityService.
 */

const DAY_MS = 86_400_000;

/** O dia inteiro, em minutos. */
export const DAY_MIN = 1440;

/** Fichas de quebra: recolhida anormal, socorro e troca. */
const BREAKDOWN_KINDS = new Set(['A', 'S', 'T']);
/** Ficha de preventiva: serviço programado (a duração típica sai da base do carro, não é perda). */
const PLANNED_KIND = 'PV';
/** Sem rodar e sem ficha por mais que isto: o carro saiu da frota em operação. */
const IMMOBILIZED_AFTER_DAYS = 30;
/** Dia útil de operação cheia: rodou ao menos esta parte da mediana dos dias úteis vizinhos. */
const FULL_DAY_SHARE = 0.9;
const FULL_DAY_SPAN = 21;
/** Dias rodados que um carro precisa ter para o km típico ser o dele, e não o da frota. */
const TYPICAL_MIN_SAMPLES = 8;
/** Toda quebra com o carro rodando custa ao menos isto do dia. */
const MIN_LOSS_MIN = 60;

export interface RunRow {
  vehicleId: string;
  /** Dia civil, em dias desde 1970 (ver dayNumber). */
  day: number;
  km: number;
}

export interface FichaRow {
  vehicleId: string;
  day: number;
  /** Minuto do dia em que a ficha foi aberta. */
  minute: number;
  kind: string;
}

export interface PartialLoss {
  /** Minuto do dia em que a ficha de quebra foi aberta. */
  fichaMinute: number;
  /** Início e duração da parada no dia, em minutos a partir de 0h. */
  start: number;
  minutes: number;
}

export interface DayEstimate {
  day: number;
  /** Dia útil de operação cheia (nem fim de semana, nem feriado ou operação reduzida). */
  full: boolean;
  /** Carros da frota em operação no dia. */
  fleet: number;
  /** Retidos o dia inteiro: carro -> último dia em que rodou. */
  retained: Map<string, number>;
  /** Dos retidos, os parados em preventiva (ficha PV neste dia parado, mesmo com outras fichas): 7 h programadas, o resto perda. */
  planned: Set<string>;
  /** Quebraram e rodaram no dia. */
  partial: Map<string, PartialLoss>;
  /** Parados sem ficha em dia de operação cheia (reserva): carro -> último dia em que rodou. */
  idle: Map<string, number>;
  /** Fora da frota em operação: carro -> último dia com atividade (rodou ou teve ficha). */
  immobilized: Map<string, number>;
}

export interface AvailabilityModel {
  firstDay: number;
  lastDay: number;
  /** Um retrato por dia, de firstDay a lastDay. */
  days: DayEstimate[];
  /** Primeiro dia em que cada carro rodou: é quando ele entra na frota. */
  firstRun: Map<string, number>;
}

export function dayNumber(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
}

export function isoOfDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function weekday(day: number): number {
  return new Date(day * DAY_MS).getUTCDay();
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/** O último dia de `sorted` que não passa de `day`; nulo quando não há. */
function lastAtOrBefore(sorted: number[], day: number): number | null {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((sorted[mid] as number) <= day) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? (sorted[lo - 1] as number) : null;
}

export interface ModelOptions {
  /**
   * Minutos que o carro deveria render no dia (a base): a quebra com o carro rodando perde esta
   * parte na proporção do km que deixou de fazer. Sem ela, o dia inteiro.
   */
  dayMinutes?: (vehicleId: string, day: number) => number;
}

export function buildAvailabilityModel(runs: RunRow[], fichas: FichaRow[], options: ModelOptions = {}): AvailabilityModel | null {
  const dayMinutes = options.dayMinutes ?? (() => DAY_MIN);
  // Dias rodados (km > 0) de cada carro.
  const ran = new Map<string, Map<number, number>>();
  let firstDay = Infinity;
  let lastDay = -Infinity;
  for (const r of runs) {
    if (!(r.km > 0)) continue;
    let kmByDay = ran.get(r.vehicleId);
    if (!kmByDay) ran.set(r.vehicleId, (kmByDay = new Map()));
    kmByDay.set(r.day, (kmByDay.get(r.day) ?? 0) + r.km);
    if (r.day < firstDay) firstDay = r.day;
    if (r.day > lastDay) lastDay = r.day;
  }
  if (ran.size === 0) return null;
  const size = lastDay - firstDay + 1;

  // Fichas de cada carro: os dias com ficha e, nos dias de quebra, o minuto da primeira.
  const fichaSet = new Map<string, Set<number>>();
  // Dias com ficha de preventiva: o dia parado com uma delas é preventiva, com ou sem outras fichas.
  const plannedSet = new Map<string, Set<number>>();
  const breakdownAt = new Map<string, Map<number, number>>();
  for (const f of fichas) {
    if (!ran.has(f.vehicleId)) continue;
    let set = fichaSet.get(f.vehicleId);
    if (!set) fichaSet.set(f.vehicleId, (set = new Set()));
    set.add(f.day);
    if (f.kind.trim().toUpperCase() === PLANNED_KIND) {
      let pv = plannedSet.get(f.vehicleId);
      if (!pv) plannedSet.set(f.vehicleId, (pv = new Set()));
      pv.add(f.day);
    }
    if (!BREAKDOWN_KINDS.has(f.kind.trim())) continue;
    let broke = breakdownAt.get(f.vehicleId);
    if (!broke) breakdownAt.set(f.vehicleId, (broke = new Map()));
    broke.set(f.day, Math.min(broke.get(f.day) ?? Infinity, f.minute));
  }

  // Dia de operação cheia sai do próprio dado: feriado e operação reduzida aparecem como dia útil
  // em que rodou bem menos carro que nos dias úteis vizinhos.
  const running = new Array<number>(size).fill(0);
  for (const kmByDay of ran.values()) for (const d of kmByDay.keys()) running[d - firstDay] = (running[d - firstDay] as number) + 1;
  const isWeekend = (day: number) => weekday(day) === 0 || weekday(day) === 6;
  const full: boolean[] = [];
  for (let i = 0; i < size; i += 1) {
    if (isWeekend(firstDay + i)) {
      full.push(false);
      continue;
    }
    const near: number[] = [];
    for (let j = Math.max(0, i - FULL_DAY_SPAN); j <= Math.min(size - 1, i + FULL_DAY_SPAN); j += 1) {
      if ((running[j] as number) > 0 && !isWeekend(firstDay + j)) near.push(running[j] as number);
    }
    full.push(near.length === 0 || (running[i] as number) >= FULL_DAY_SHARE * median(near));
  }
  // Tipo do dia para o km típico: 0 operação cheia, 1 sábado, 2 domingo ou operação reduzida.
  const dayType = (day: number): 0 | 1 | 2 => (full[day - firstDay] ? 0 : weekday(day) === 6 ? 1 : 2);

  // Km típico por carro e tipo de dia: mediana dos dias rodados sem quebra.
  const typical = new Map<string, (number | null)[]>();
  const all: number[][] = [[], [], []];
  for (const [v, kmByDay] of ran) {
    const own: number[][] = [[], [], []];
    const broke = breakdownAt.get(v);
    for (const [day, km] of kmByDay) {
      if (broke?.has(day)) continue;
      (own[dayType(day)] as number[]).push(km);
      (all[dayType(day)] as number[]).push(km);
    }
    typical.set(v, own.map((l) => (l.length >= TYPICAL_MIN_SAMPLES ? median(l) : null)));
  }
  const fleetTypical = all.map((l) => (l.length ? median(l) : null));
  const typicalKm = (v: string, day: number) => typical.get(v)?.[dayType(day)] ?? fleetTypical[dayType(day)] ?? null;

  const days: DayEstimate[] = [];
  for (let i = 0; i < size; i += 1) {
    days.push({ day: firstDay + i, full: full[i] as boolean, fleet: 0, retained: new Map(), planned: new Set(), partial: new Map(), idle: new Map(), immobilized: new Map() });
  }
  const at = (day: number) => days[day - firstDay] as DayEstimate;
  const firstRun = new Map<string, number>();

  for (const [v, kmByDay] of ran) {
    const ds = [...kmByDay.keys()].sort((a, b) => a - b);
    const first = ds[0] as number;
    firstRun.set(v, first);
    // O carro entra na frota no primeiro dia em que rodou e fica até o fim do dado.
    for (let d = first; d <= lastDay; d += 1) at(d).fleet += 1;
    const fichaDays = [...(fichaSet.get(v) ?? [])].sort((a, b) => a - b);
    const broke = breakdownAt.get(v);
    const pvDays = plannedSet.get(v);

    // Trechos sem rodar: entre dois dias rodados, ou do último dia rodado até o fim do dado.
    for (let i = 0; i < ds.length; i += 1) {
      const p = ds[i] as number;
      const next = i + 1 < ds.length ? (ds[i + 1] as number) : null;
      if (next !== null ? next - p <= 1 : p >= lastDay) continue;
      const start = p + 1;
      const end = next !== null ? next - 1 : lastDay;
      let firstFull: number | null = null;
      let lastFull: number | null = null;
      let firstFicha: number | null = null;
      let lastFicha: number | null = null;
      for (let x = start; x <= end; x += 1) {
        const est = at(x);
        // Mais de 30 dias sem rodar e sem ficha: fora da frota até voltar a rodar ou ganhar ficha.
        const activity = Math.max(p, lastAtOrBefore(fichaDays, x) ?? p);
        if (x - activity > IMMOBILIZED_AFTER_DAYS) {
          est.immobilized.set(v, activity);
          est.fleet -= 1;
        }
        if (est.full) {
          firstFull ??= x;
          lastFull = x;
        }
        if (fichaDays.length && lastAtOrBefore(fichaDays, x) === x) {
          firstFicha ??= x;
          lastFicha = x;
        }
      }
      const brokeBefore = broke?.has(p) ?? false;
      // Preventiva no último dia rodado: o carro entrou na preventiva e ficou parado até voltar a
      // rodar. Ele deveria estar em operação nesses dias (24 h, todos os dias): todos são perda,
      // também sábado, domingo e feriado. O dia em que rodou não é perda.
      const pvBefore = pvDays?.has(p) ?? false;
      // Sem ficha e sem quebra ou preventiva antes: reserva nos dias cheios. Trecho só de fim de
      // semana ou feriado sem ficha: o carro não era esperado na rua.
      if (firstFicha === null && !brokeBefore && !pvBefore) {
        for (let x = start; x <= end; x += 1) if (at(x).full && !at(x).immobilized.has(v)) at(x).idle.set(v, p);
        continue;
      }
      // O carro deve estar disponível todos os dias (útil, sábado, domingo e feriado): com ficha ou
      // quebra na véspera, o trecho conta mesmo quando cai só no fim de semana. Conta do primeiro
      // sinal (quebra na véspera, ficha ou dia cheio perdido) ao último.
      const from = brokeBefore || pvBefore ? start : Math.min(firstFull ?? Infinity, firstFicha ?? Infinity);
      const to = next === null || pvBefore ? end : Math.max(lastFull ?? -Infinity, lastFicha ?? -Infinity, brokeBefore ? start : -Infinity);
      // Preventiva: só o dia parado que tem a ficha PV, com ou sem outras fichas (G, R, D, V,
      // quebra) no mesmo dia. Os outros dias do trecho seguem perda; PV em dia rodado não desconta.
      for (let x = from; x <= to; x += 1) {
        if (at(x).immobilized.has(v)) continue;
        at(x).retained.set(v, p);
        if (pvDays?.has(x)) at(x).planned.add(v);
      }
    }

    // Quebrou e rodou no mesmo dia: perde a parte do dia que deixou de rodar frente ao dia típico.
    for (const [day, minute] of broke ?? []) {
      const km = kmByDay.get(day);
      if (km === undefined) continue;
      const typ = typicalKm(v, day);
      const ratio = typ && typ > 0 ? Math.min(km / typ, 2) : 1;
      // O dia vai da 0h às 24h: a parada começa na ficha e cabe no que restava do dia.
      const start = Math.min(Math.max(minute, 0), DAY_MIN);
      const left = DAY_MIN - start;
      const minutes = Math.max(Math.min(MIN_LOSS_MIN, left), Math.min((1 - ratio) * dayMinutes(v, day), left));
      at(day).partial.set(v, { fichaMinute: minute, start, minutes });
    }
  }

  return { firstDay, lastDay, days, firstRun };
}
