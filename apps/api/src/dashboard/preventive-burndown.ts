import {
  PREVENTIVE_ADHERENCE_DEFAULT_GOAL,
  PREVENTIVE_HISTORY_MONTHS,
  PREVENTIVE_MAX_RANGE_MONTHS,
  PREVENTIVE_RANGE_POINT_KM,
  PREVENTIVE_UPCOMING_DAYS,
  type FleetGroupFilter,
  type PreventiveBurndown,
  type PreventiveBurndownItem,
  type PreventiveBurndownLot,
  type PreventiveBurndownMonth,
  type PreventiveBurndownPoint,
  type PreventiveBurndownSlice,
  type PreventiveBurndownStatus,
  type PreventiveRangeBand,
  type ScheduleStatus,
  type VehicleStatus,
} from '@app/shared';

/**
 * Preventivas planejadas x executadas, sem banco: recebe os carros (pacotes do
 * plano, km diário e média de projeção) e os serviços preventivos, e devolve o
 * burndown do mês. Fica separada do serviço para ser testável.
 *
 * Planejada = janela de km (offset + n×intervalo) que o carro alcança no mês.
 * Gatilhos de pacotes diferentes no mesmo km são uma janela só, com o nome do
 * pacote maior (a revisão A inclui a inspeção I), como na linha do tempo da
 * Preventiva. Executada = serviço com o km dentro da tolerância do pacote (no
 * prazo) ou depois dela, mas antes da tolerância de baixo da janela seguinte
 * (com atraso). Cada janela casa com um serviço só, e cada serviço com uma janela.
 *
 * Herdada = janela que venceu antes do mês e chegou a ele sem serviço, enquanto
 * o carro não entra na faixa da janela seguinte. Fica fora das planejadas e da
 * aderência do mês: é saldo, abatido quando o serviço acontece.
 */

const DAY_MS = 86_400_000;
/** Brasília não tem horário de verão desde 2019. */
const BRT_OFFSET_MS = 3 * 3_600_000;
/** Sem leitura há mais de 30 dias antes do mês, o carro não está rodando: não projeta. */
const STALE_DAYS = 30;
/**
 * Histórico de km antes do mês: dá a janela anterior para o casamento, a
 * antecipada e as herdadas. Cada mês enxerga só deste ponto em diante, para dar
 * o mesmo número como mês do cartão ou como um dos meses da evolução.
 */
export const HISTORY_DAYS = 120;
/**
 * Folga de leitura antes do histórico, só para o casamento: a preventiva feita
 * adiantada um pouco antes do corte fecha a janela que vence logo depois dele
 * (sem a folga, ela voltaria como vencida herdada).
 */
export const MATCH_MARGIN_DAYS = 45;
/** Faltando isto (ou menos) para o limite da tolerância, o carro entra no aviso do sininho. */
export const TOLERANCE_NEAR_KM = 500;
/** Passado o limite por mais do que isto, o aviso sai do sininho: a janela segue na lista de vencidas do cartão. */
export const TOLERANCE_PAST_KM = 500;
/** O sininho só avisa com km lido há poucos dias: km projetado de longe não é fato. */
export const TOLERANCE_FRESH_DAYS = 7;

export interface BurndownPackage {
  id: string;
  name: string;
  intervalKm: number;
  offsetKm: number;
  toleranceKm: number;
  toleranceBelowKm: number | null;
}

export interface BurndownVehicle {
  id: string;
  code: string;
  ccoPrefix: string | null;
  /** Lote de operação do cadastro ("E8", "AR9"): o recorte "por lote" do cartão. */
  lot?: string | null;
  /** Situação do carro agora; só acompanha a linha. */
  status?: VehicleStatus | null;
  /** Parada preventiva em aberto do carro, se houver. */
  schedule?: { id: string; status: ScheduleStatus } | null;
  /** Só pacotes por km (intervalKm > 0). */
  packages: BurndownPackage[];
  /** Km ao fim de cada dia de Brasília (OdometerReading.adjustedKm). */
  readings: { day: string; km: number }[];
  avgDailyKm: number | null;
}

export interface BurndownService {
  vehicleId: string;
  /** Dia de Brasília do serviço. */
  day: string;
  source: 'ficha' | 'os';
}

export interface BurndownInput {
  /** "AAAA-MM": o último mês do período. */
  month: string;
  /** Primeiro mês do período, quando o cartão pede mais de um mês. */
  fromMonth?: string | null;
  /** Hoje, dia de Brasília. */
  today: string;
  vehicles: BurndownVehicle[];
  services: BurndownService[];
  /** Recorte: só os carros do lote (começo do prefixo do CCO). Antigo: o cartão manda o recorte da frota. */
  lot?: PreventiveBurndownLot | null;
  /** O recorte da frota como foi pedido; só volta em `filter` (quem filtra é `vehicleIds`). */
  group?: FleetGroupFilter | null;
  /** Recorte da frota já resolvido: só os carros desta lista (vazia = nenhum carro). */
  vehicleIds?: ReadonlySet<string> | null;
  /** Recorte: só as janelas deste pacote. */
  package?: string | null;
  /** Meta de aderência, em %. */
  goal?: number;
  /** Memória dos meses da evolução, uma por carga de dados (ver pastRows). */
  memo?: BurndownMemo;
}

export type BurndownMemo = Map<string, unknown>;

export interface KmWindow {
  triggerKm: number;
  packageId: string;
  packageName: string;
  lowerKm: number;
  upperKm: number;
}

/** Dia de Brasília ("AAAA-MM-DD") de um instante. */
export function brtDay(d: Date): string {
  return new Date(d.getTime() - BRT_OFFSET_MS).toISOString().slice(0, 10);
}

/** Início do dia de Brasília como instante. */
export function brtStart(day: string): Date {
  return new Date(`${day}T00:00:00-03:00`);
}

export function dayNum(day: string): number {
  return Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
}

export function dayOf(n: number): string {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}

/** Primeiro e último dia do mês "AAAA-MM". */
export function monthBounds(month: string): { from: string; to: string } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return { from: `${month}-01`, to: dayOf(Math.round(Date.UTC(y, m, 0) / DAY_MS)) };
}

/** Meses de `a` até `b` ("AAAA-MM"), sem contar `a`: 0 quando são o mesmo mês. */
export function monthsBetween(a: string, b: string): number {
  const [ya, ma] = a.split('-').map(Number) as [number, number];
  const [yb, mb] = b.split('-').map(Number) as [number, number];
  return (yb - ya) * 12 + (mb - ma);
}

/** Primeiro mês do período pedido: nunca depois do último, nem mais longe que PREVENTIVE_MAX_RANGE_MONTHS. */
export function rangeStart(month: string, fromMonth?: string | null): string {
  if (!fromMonth || fromMonth >= month) return month;
  return monthsBetween(fromMonth, month) >= PREVENTIVE_MAX_RANGE_MONTHS ? shiftMonth(month, -(PREVENTIVE_MAX_RANGE_MONTHS - 1)) : fromMonth;
}

/** O mês "AAAA-MM" deslocado de `delta` meses. */
export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
}

/**
 * Ficha que fecha uma janela do plano: a que tem a inspeção ou a revisão
 * preventiva. As outras fichas PV são trocas por componente (filtro, óleo,
 * correia do AC), cada uma no seu contador, e não fecham janela.
 */
export function isWindowFicha(itemLabels: string[]): boolean {
  return itemLabels.some((l) => /^(INSPECAO|REVISAO PREVENTIVA)\b/i.test(l.trim()));
}

/** Janelas com gatilho entre fromKm e toKm; gatilhos coincidentes viram uma janela com o pacote maior. */
export function windowsBetween(packages: BurndownPackage[], fromKm: number, toKm: number): KmWindow[] {
  const byKm = new Map<number, BurndownPackage>();
  for (const pkg of packages) {
    if (pkg.intervalKm <= 0) continue;
    let n = Math.max(0, Math.ceil((fromKm - pkg.offsetKm) / pkg.intervalKm));
    for (let km = pkg.offsetKm + n * pkg.intervalKm; km <= toKm; n += 1, km = pkg.offsetKm + n * pkg.intervalKm) {
      if (km <= 0) continue;
      const cur = byKm.get(km);
      if (!cur || pkg.intervalKm > cur.intervalKm) byKm.set(km, pkg);
    }
  }
  return [...byKm.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([km, pkg]) => ({
      triggerKm: km,
      packageId: pkg.id,
      packageName: pkg.name,
      lowerKm: km - (pkg.toleranceBelowKm ?? pkg.toleranceKm),
      upperKm: km + pkg.toleranceKm,
    }));
}

/**
 * Km ao fim de cada dia de fromDay a toDay. Entre duas leituras, interpola;
 * depois da última, projeta com a média diária; antes da primeira, nulo.
 */
export function kmCurve(
  readings: { day: string; km: number }[],
  avgDailyKm: number | null,
  fromDay: string,
  toDay: string,
  projectFrom?: string,
): (number | null)[] {
  const start = dayNum(fromDay);
  const len = dayNum(toDay) - start + 1;
  const curve: (number | null)[] = new Array(Math.max(0, len)).fill(null);
  const pts = new Map<number, number>();
  for (const r of readings) {
    const i = dayNum(r.day) - start;
    pts.set(i, Math.max(pts.get(i) ?? 0, r.km));
  }
  const idx = [...pts.keys()].sort((a, b) => a - b);
  if (!idx.length) return curve;
  for (let k = 0; k < idx.length; k += 1) {
    const a = idx[k]!;
    const kmA = pts.get(a)!;
    if (a >= 0 && a < len) curve[a] = kmA;
    const b = idx[k + 1];
    if (b === undefined) break;
    const kmB = pts.get(b)!;
    for (let i = Math.max(a + 1, 0); i < Math.min(b, len); i += 1) curve[i] = Math.round(kmA + ((kmB - kmA) * (i - a)) / (b - a));
  }
  const last = idx[idx.length - 1]!;
  const lastKm = pts.get(last)!;
  const stale = projectFrom !== undefined && last + start < dayNum(projectFrom);
  for (let i = Math.max(last + 1, 0); i < len; i += 1) {
    curve[i] = avgDailyKm && avgDailyKm > 0 && !stale ? Math.round(lastKm + avgDailyKm * (i - last)) : null;
  }
  return curve;
}

interface Match {
  windowIdx: number;
  serviceDay: number;
  km: number;
  late: boolean;
  source: 'ficha' | 'os';
}

/** Casa janelas e serviços um a um: cada serviço cai na faixa de uma janela só (no prazo ou atrasada). */
export function matchWindows(
  windows: KmWindow[],
  services: { day: number; km: number; source: 'ficha' | 'os' }[],
): Map<number, Match> {
  const sorted = [...services].sort((a, b) => a.day - b.day);
  const used = new Set<number>();
  const out = new Map<number, Match>();
  windows.forEach((w, wi) => {
    const nextLower = windows[wi + 1]?.lowerKm ?? Number.POSITIVE_INFINITY;
    let pick = sorted.findIndex((s, si) => !used.has(si) && s.km >= w.lowerKm && s.km <= w.upperKm);
    let late = false;
    if (pick < 0) {
      pick = sorted.findIndex((s, si) => !used.has(si) && s.km > w.upperKm && s.km < nextLower);
      late = pick >= 0;
    }
    if (pick < 0) return;
    used.add(pick);
    const s = sorted[pick]!;
    out.set(wi, { windowIdx: wi, serviceDay: s.day, km: s.km, late, source: s.source });
  });
  return out;
}

const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

/** Uma janela do carro, com o vencimento, o serviço que a fechou e quando a seguinte a alcança. */
interface WindowRec extends KmWindow {
  /** Dia em que o km alcança o gatilho; nulo se ainda não alcançou ou se já vinha alcançado na primeira leitura. */
  due: number | null;
  /** O mesmo dia, sem o corte do histórico (o sininho não esquece a janela na virada do mês). */
  reached: number | null;
  match: Match | null;
  /** Começo da faixa da janela seguinte: daí em diante esta não tem mais como ser executada. */
  nextLowerKm: number;
  /** Dia em que o km entra na faixa da janela seguinte. */
  supersededDay: number | null;
}

interface VehicleView {
  windows: WindowRec[];
  kmNow: number | null;
  /** Primeiro dia com o km em `km` ou além. */
  dayReaching: (km: number) => number | null;
}

/**
 * As janelas de um carro vistas de um mês: as que vencem de
 * `monthStart − HISTORY_DAYS` em diante. Leituras e serviços entram desde um
 * pouco antes (MATCH_MARGIN_DAYS) e até hoje; quem monta o mês decide o que
 * conta (serviço depois do fechamento não executa a janela naquele mês).
 */
function vehicleView(
  v: BurndownVehicle,
  services: BurndownService[],
  monthStart: number,
  monthEnd: number,
  todayN: number,
): VehicleView | null {
  if (!v.packages.length) return null;
  const historyStart = monthStart - HISTORY_DAYS;
  const fromDay = dayOf(historyStart - MATCH_MARGIN_DAYS);
  const today = dayOf(todayN);
  const readings = v.readings.filter((r) => r.day >= fromDay && r.day <= today);
  if (!readings.length) return null;
  let firstDay = readings[0]!.day;
  let lastDay = firstDay;
  let lastKm = readings[0]!.km;
  for (const r of readings) {
    if (r.day < firstDay) firstDay = r.day;
    if (r.day > lastDay || (r.day === lastDay && r.km > lastKm)) {
      lastDay = r.day;
      lastKm = r.km;
    }
  }
  const curveStart = dayNum(firstDay);
  const curveEnd = Math.max(monthEnd, todayN + PREVENTIVE_UPCOMING_DAYS);
  const curve = kmCurve(readings, v.avgDailyKm, firstDay, dayOf(curveEnd), dayOf(monthStart - STALE_DAYS));
  // Depois do mês, só projeta quem tem leitura recente: carro parado não "anda" até hoje.
  const lastN = dayNum(lastDay);
  if (lastN < todayN - STALE_DAYS) {
    for (let i = Math.max(monthEnd, lastN) + 1 - curveStart; i < curve.length; i += 1) curve[i] = null;
  }
  const known = curve.filter((k): k is number => k !== null);
  if (!known.length) return null;
  const maxInterval = Math.max(...v.packages.map((p) => p.intervalKm));
  const windows = windowsBetween(v.packages, Math.min(...known) - maxInterval, Math.max(...known) + maxInterval);

  const kmAt = (n: number) => {
    const i = n - curveStart;
    return i >= 0 && i < curve.length ? curve[i]! : null;
  };
  const dayReaching = (km: number) => {
    const i = curve.findIndex((k) => k !== null && k >= km);
    return i < 0 ? null : curveStart + i;
  };
  // Serviço de manhã: vale o km do fim do dia anterior; sem ele, o do próprio dia.
  const done = services
    .filter((s) => s.day >= fromDay && s.day <= today)
    .map((s) => {
      const d = dayNum(s.day);
      return { day: d, km: kmAt(d - 1) ?? kmAt(d), source: s.source };
    })
    .filter((s): s is { day: number; km: number; source: 'ficha' | 'os' } => s.km !== null);
  const matches = matchWindows(windows, done);

  return {
    // Sem projeção até hoje (carro parado ou sem média diária), vale o último km lido.
    kmNow: kmAt(todayN) ?? lastKm,
    dayReaching,
    windows: windows.map((w, wi) => {
      const due = dayReaching(w.triggerKm);
      const nextLowerKm = windows[wi + 1]?.lowerKm ?? Number.POSITIVE_INFINITY;
      return {
        ...w,
        // A primeira leitura já alcançou o gatilho, ou o vencimento cai na folga: a janela é de antes do histórico.
        due: due === null || due === curveStart || due < historyStart ? null : due,
        reached: due === null || due === curveStart ? null : due,
        match: matches.get(wi) ?? null,
        nextLowerKm,
        supersededDay: Number.isFinite(nextLowerKm) ? dayReaching(nextLowerKm) : null,
      };
    }),
  };
}

function servicesByVehicle(services: BurndownService[]): Map<string, BurndownService[]> {
  const by = new Map<string, BurndownService[]>();
  for (const s of services) {
    const list = by.get(s.vehicleId) ?? [];
    list.push(s);
    by.set(s.vehicleId, list);
  }
  return by;
}

/** `matchLate`: o serviço casado passou da tolerância (vale também para o feito depois do fechamento do mês). */
type Row = PreventiveBurndownItem & { dueN: number; burnDay: number | null; matchLate: boolean };

interface MonthFrame {
  month: string;
  from: string;
  to: string;
  monthStart: number;
  monthEnd: number;
  todayN: number;
  closed: boolean;
  asOfN: number;
}

function frameOf(month: string, today: string, firstMonth = month): MonthFrame {
  const { from } = monthBounds(firstMonth);
  const { to } = monthBounds(month);
  const monthStart = dayNum(from);
  const monthEnd = dayNum(to);
  const todayN = dayNum(today);
  return { month, from, to, monthStart, monthEnd, todayN, closed: todayN > monthEnd, asOfN: Math.min(todayN, monthEnd) };
}

const byDueThenCar = (a: Row, b: Row) => a.dueN - b.dueN || a.vehicleCode.localeCompare(b.vehicleCode, 'pt-BR', { numeric: true }) || a.triggerKm - b.triggerKm;

/** As janelas de um mês, sem recorte: as que vencem nele, as herdadas e as dos próximos dias. */
function monthRows(input: BurndownInput, by: Map<string, BurndownService[]>, f: MonthFrame): { rows: Row[]; upcoming: Row[] } {
  const rows: Row[] = [];
  const upcoming: Row[] = [];
  const current = f.todayN >= f.monthStart && f.todayN <= f.monthEnd;
  for (const v of input.vehicles) {
    const view = vehicleView(v, by.get(v.id) ?? [], f.monthStart, f.monthEnd, f.todayN);
    if (!view) continue;
    for (const w of view.windows) {
      if (w.due === null) continue;
      const m = w.match;
      const executed = !!m && m.serviceDay <= f.asOfN;
      const base: Omit<Row, 'status' | 'carried' | 'burnDay'> = {
        vehicleId: v.id,
        vehicleCode: v.code,
        ccoPrefix: v.ccoPrefix,
        vehicleStatus: v.status ?? null,
        packageId: w.packageId,
        packageName: w.packageName,
        triggerKm: w.triggerKm,
        limitKm: w.upperKm,
        dueDate: dayOf(w.due),
        executedAt: m ? dayOf(m.serviceDay) : null,
        executedKm: m ? m.km : null,
        source: m ? m.source : null,
        executedAfterClose: !!m && !executed,
        // Vencimento projetado e km de agora parado abaixo do gatilho (carro sem leitura recente): o excesso não é conhecido.
        kmPastLimit: m || view.kmNow === null || (w.due <= f.todayN && view.kmNow < w.triggerKm) ? null : view.kmNow - w.upperKm,
        superseded: !m && view.kmNow !== null && view.kmNow >= w.nextLowerKm,
        scheduleId: v.schedule?.id ?? null,
        scheduleStatus: v.schedule?.status ?? null,
        dueN: w.due,
        matchLate: !!m?.late,
      };
      const doneStatus: PreventiveBurndownStatus = m?.late ? 'late' : 'done';
      if (w.due >= f.monthStart && w.due <= f.monthEnd) {
        const status: PreventiveBurndownStatus = executed ? doneStatus : f.closed || w.due < f.todayN ? 'overdue' : 'pending';
        rows.push({ ...base, status, carried: false, burnDay: executed ? Math.max(m!.serviceDay, f.monthStart) : null });
      } else if (w.due < f.monthStart && f.monthStart <= f.todayN) {
        // Herdada: chegou ao mês sem serviço e o carro ainda não estava na faixa da janela seguinte.
        const servedBefore = !!m && m.serviceDay < f.monthStart;
        const lostBefore = w.supersededDay !== null && w.supersededDay < f.monthStart;
        if (!servedBefore && !lostBefore) rows.push({ ...base, status: executed ? doneStatus : 'overdue', carried: true, burnDay: executed ? m!.serviceDay : null });
      }
      if (current && !m && w.due >= f.todayN && w.due <= f.todayN + PREVENTIVE_UPCOMING_DAYS) {
        upcoming.push({ ...base, status: 'pending', carried: false, burnDay: null });
      }
    }
  }
  rows.sort(byDueThenCar);
  upcoming.sort(byDueThenCar);
  return { rows, upcoming };
}

const isDone = (r: Row) => r.status === 'done' || r.status === 'late';

/** Até hoje: as planejadas cujo gatilho já foi alcançado, as feitas e as feitas no prazo entre elas. */
function toDateOf(rows: Row[], f: MonthFrame): { due: number; done: number; onTime: number } {
  const planned = rows.filter((r) => !r.carried);
  const due = f.closed ? planned : planned.filter((r) => r.dueN < f.todayN);
  return { due: due.length, done: due.filter(isDone).length, onTime: due.filter((r) => r.status === 'done').length };
}

function kpisOf(rows: Row[], f: MonthFrame): Omit<PreventiveBurndown['kpis'], 'upcoming'> {
  const planned = rows.filter((r) => !r.carried);
  const carried = rows.filter((r) => r.carried);
  const executedOnTime = planned.filter((r) => r.status === 'done').length;
  const executedLate = planned.filter((r) => r.status === 'late').length;
  const executed = executedOnTime + executedLate;
  // Até hoje: só as janelas cujo gatilho já foi alcançado entram no denominador.
  const due = f.closed ? planned : planned.filter((r) => r.dueN < f.todayN);
  const carriedExecuted = carried.filter(isDone).length;
  return {
    planned: planned.length,
    executed,
    executedOnTime,
    executedLate,
    overdue: planned.filter((r) => r.status === 'overdue').length,
    pending: planned.filter((r) => r.status === 'pending').length,
    adherence: pct(executed, planned.length),
    onTimeRate: pct(executedOnTime, planned.length),
    dueToDate: due.length,
    executedToDate: due.filter(isDone).length,
    adherenceToDate: pct(due.filter(isDone).length, due.length),
    onTimeRateToDate: pct(due.filter((r) => r.status === 'done').length, due.length),
    carried: carried.length,
    carriedExecuted,
    carriedOpen: carried.length - carriedExecuted,
  };
}

function seriesOf(rows: Row[], f: MonthFrame): PreventiveBurndownPoint[] {
  const planned = rows.filter((r) => !r.carried);
  const days = f.monthEnd - f.monthStart + 1;
  const series: PreventiveBurndownPoint[] = [];
  let executedCum = 0;
  for (let i = 0; i < days; i += 1) {
    const n = f.monthStart + i;
    const executedDay = planned.filter((r) => r.burnDay === n).length;
    executedCum += executedDay;
    series.push({
      day: dayOf(n),
      idealRemaining: Math.round(((planned.length * (days - i - 1)) / days) * 10) / 10,
      remaining: n > f.asOfN ? null : planned.length - executedCum,
      dueCumulative: planned.filter((r) => r.dueN <= n).length,
      executedDay,
    });
  }
  return series;
}

function sliceOf(key: string, rows: Row[], f: MonthFrame): PreventiveBurndownSlice {
  const k = kpisOf(rows, f);
  return { key, planned: k.planned, executed: k.executed, overdue: k.overdue, dueToDate: k.dueToDate, executedToDate: k.executedToDate, adherence: k.adherenceToDate };
}

const toItem = ({ dueN: _d, burnDay: _b, matchLate: _l, ...it }: Row): PreventiveBurndownItem => it;

/**
 * Janelas de um mês anterior, para a evolução. Com `memo` (uma por carga de
 * dados), a conta de cada mês é feita uma vez só: trocar o recorte do cartão
 * não refaz os seis meses. Só os números são usados (a parada em aberto, que
 * muda entre um pedido e outro, não entra neles).
 */
function pastRows(input: BurndownInput, by: Map<string, BurndownService[]>, f: MonthFrame): Row[] {
  const key = `${f.month}|${input.today}`;
  const hit = input.memo?.get(key) as Row[] | undefined;
  if (hit) return hit;
  const { rows } = monthRows(input, by, f);
  input.memo?.set(key, rows);
  return rows;
}

/**
 * Janelas de um período de vários meses: as de cada mês, com a mesma conta do
 * cartão daquele mês (planejadas iguais), e as herdadas do primeiro. A feita
 * depois do fechamento do mês, mas até hoje dentro do período, passa a contar
 * como executada (com atraso se passou da tolerância). A parada em aberto vem
 * do pedido, não da memória dos meses.
 */
function rangeRows(input: BurndownInput, by: Map<string, BurndownService[]>, first: string, f: MonthFrame): { rows: Row[]; upcoming: Row[]; inMonth: Map<string, Row[]> } {
  const schedules = new Map(input.vehicles.map((v) => [v.id, v.schedule ?? null]));
  const settle = (r: Row): Row => {
    const s = schedules.get(r.vehicleId) ?? null;
    const row: Row = { ...r, scheduleId: s?.id ?? null, scheduleStatus: s?.status ?? null };
    if (!r.executedAfterClose || r.executedAt === null || dayNum(r.executedAt) > f.asOfN) return row;
    return { ...row, status: r.matchLate ? 'late' : 'done', executedAfterClose: false, burnDay: dayNum(r.executedAt) };
  };
  const rows: Row[] = [];
  let upcoming: Row[] = [];
  const inMonth = new Map<string, Row[]>();
  for (let back = monthsBetween(first, input.month); back >= 0; back -= 1) {
    const mf = frameOf(shiftMonth(input.month, -back), input.today);
    const current = mf.todayN >= mf.monthStart && mf.todayN <= mf.monthEnd;
    // O mês de hoje é contado na hora (traz as dos próximos dias); os outros vêm da memória.
    const own = current ? monthRows(input, by, mf) : { rows: pastRows(input, by, mf), upcoming: [] };
    if (current) upcoming = own.upcoming;
    inMonth.set(mf.month, own.rows.filter((r) => !r.carried));
    for (const r of own.rows) if (!r.carried || back === monthsBetween(first, input.month)) rows.push(settle(r));
  }
  rows.sort(byDueThenCar);
  return { rows, upcoming, inMonth };
}

export function computePreventiveBurndown(input: BurndownInput): PreventiveBurndown {
  const lot = input.lot ?? null;
  const pkg = input.package ?? null;
  const ids = input.vehicleIds ?? null;
  const inFilter = (r: Row) => (!lot || (r.ccoPrefix ?? '').startsWith(lot)) && (!ids || ids.has(r.vehicleId)) && (!pkg || r.packageName === pkg);
  const by = servicesByVehicle(input.services);

  // Período de vários meses: as janelas de cada mês somadas (ver rangeRows); as herdadas são as do primeiro.
  const first = rangeStart(input.month, input.fromMonth);
  const range = first !== input.month;
  const f = frameOf(input.month, input.today, first);
  const ranged = range ? rangeRows(input, by, first, f) : null;
  const all = ranged ?? monthRows(input, by, f);
  const rows = all.rows.filter(inFilter);
  const upcoming = all.upcoming.filter(inFilter);
  let kpis = kpisOf(rows, f);

  const history: PreventiveBurndownMonth[] = [];
  if (ranged) {
    // Os meses do período a partir das mesmas janelas do total: a soma das barras fecha com os números do topo.
    const toDate = { due: 0, done: 0, onTime: 0 };
    for (let back = monthsBetween(first, input.month); back >= 0; back -= 1) {
      const hf = frameOf(shiftMonth(input.month, -back), input.today);
      const k = kpisOf(rows.filter((r) => !r.carried && r.dueN >= hf.monthStart && r.dueN <= hf.monthEnd), hf);
      const ownRows = (ranged.inMonth.get(hf.month) ?? []).filter(inFilter);
      const own = kpisOf(ownRows, hf);
      const t = toDateOf(ownRows, hf);
      toDate.due += t.due;
      toDate.done += t.done;
      toDate.onTime += t.onTime;
      // A aderência do mês é uma só, a do cartão do mês: feitas dentro do mês ÷ vencidas nele. As feitas
      // depois (executed − executedInMonth) fecham a soma do período, mas não mudam a aderência do mês.
      history.push({ month: hf.month, planned: k.planned, executed: k.executed, executedInMonth: own.executed, overdue: k.overdue, overdueInMonth: own.overdue, adherence: own.adherenceToDate, partial: !hf.closed });
    }
    // A aderência do período usa a régua das barras: feitas dentro do mês de cada janela ÷ janelas já
    // vencidas, somadas mês a mês. A feita depois do mês segue em `executed` (a soma do período), mas
    // não puxa a aderência acima de todos os meses.
    kpis = {
      ...kpis,
      dueToDate: toDate.due,
      executedToDate: toDate.done,
      adherenceToDate: pct(toDate.done, toDate.due),
      onTimeRateToDate: pct(toDate.onTime, toDate.due),
    };
  } else {
    for (let back = PREVENTIVE_HISTORY_MONTHS - 1; back >= 0; back -= 1) {
      const hf = back === 0 ? f : frameOf(shiftMonth(input.month, -back), input.today);
      const k = back === 0 ? kpis : kpisOf(pastRows(input, by, hf).filter(inFilter), hf);
      history.push({ month: hf.month, planned: k.planned, executed: k.executed, overdue: k.overdue, adherence: k.adherenceToDate, partial: !hf.closed });
    }
  }

  const lotOf = new Map(input.vehicles.map((v) => [v.id, v.lot ?? null]));
  const lotNames = [...new Set(input.vehicles.map((v) => v.lot).filter((l): l is string => !!l))].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
  const names = [...new Set(all.rows.map((r) => r.packageName))].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
  // Recorte (lote, pacote): no período de vários meses, a aderência segue a mesma régua do topo.
  const slice = (key: string, pred: (r: Row) => boolean): PreventiveBurndownSlice => {
    const s = sliceOf(key, all.rows.filter(pred), f);
    if (!ranged) return s;
    const t = { due: 0, done: 0 };
    for (const [month, monthRowsIn] of ranged.inMonth) {
      const m = toDateOf(monthRowsIn.filter(pred), frameOf(month, input.today));
      t.due += m.due;
      t.done += m.done;
    }
    return { ...s, dueToDate: t.due, executedToDate: t.done, adherence: pct(t.done, t.due) };
  };
  return {
    month: input.month,
    fromMonth: first,
    range,
    from: f.from,
    to: f.to,
    asOf: dayOf(f.asOfN),
    closed: f.closed,
    filter: { lot, package: pkg, group: input.group ?? null },
    goal: input.goal ?? PREVENTIVE_ADHERENCE_DEFAULT_GOAL,
    kpis: { ...kpis, upcoming: upcoming.length },
    // Num período longo o gráfico é mês a mês (history): a série diária não é usada.
    series: range ? [] : seriesOf(rows, f),
    items: rows.map(toItem),
    upcoming: upcoming.map(toItem),
    packages: names,
    breakdown: {
      // Pelo lote do cadastro, o mesmo que o recorte da frota usa: tocar na linha recorta pelo lote dela.
      lots: lotNames.map((l) => slice(l, (r) => lotOf.get(r.vehicleId) === l)),
      packages: names
        .map((n) => slice(n, (r) => r.packageName === n))
        .filter((s) => s.planned > 0)
        .sort((a, b) => b.planned - a.planned || a.key.localeCompare(b.key, 'pt-BR', { numeric: true })),
    },
    history,
  };
}

/** Janela sem serviço com o carro a poucos km do limite da tolerância (ou já além dele). */
export interface NearToleranceWindow {
  vehicleId: string;
  vehicleCode: string;
  ccoPrefix: string | null;
  schedule: { id: string; status: ScheduleStatus } | null;
  packageName: string;
  triggerKm: number;
  limitKm: number;
  kmNow: number;
  /** Km de hoje menos o limite: positivo = já estourou. */
  kmPastLimit: number;
  /** Dia em que o km entrou na faixa de aviso (limite − nearKm). */
  since: string;
}

/**
 * Carros perto de estourar a tolerância de uma preventiva, vistos do mês de
 * hoje (as mesmas janelas do cartão, sem o corte do histórico: a janela antiga
 * sem serviço segue avisando). Sai da lista quando o serviço casa com a
 * janela, quando o carro passa muito do limite (aí é vencida, não aviso) ou
 * quando entra na faixa da janela seguinte. Um aviso por carro (a janela mais
 * estourada) e só com leitura de km recente.
 */
export function nearToleranceWindows(
  input: Pick<BurndownInput, 'today' | 'vehicles' | 'services'>,
  nearKm = TOLERANCE_NEAR_KM,
  freshDays = TOLERANCE_FRESH_DAYS,
  pastKm = TOLERANCE_PAST_KM,
): NearToleranceWindow[] {
  const f = frameOf(input.today.slice(0, 7), input.today);
  const by = servicesByVehicle(input.services);
  const freshFrom = dayOf(f.todayN - freshDays);
  const out: NearToleranceWindow[] = [];
  for (const v of input.vehicles) {
    if (!v.readings.some((r) => r.day >= freshFrom && r.day <= input.today)) continue;
    const view = vehicleView(v, by.get(v.id) ?? [], f.monthStart, f.monthEnd, f.todayN);
    if (!view || view.kmNow === null) continue;
    let worst: NearToleranceWindow | null = null;
    for (const w of view.windows) {
      if (w.match) continue;
      // Gatilho já alcançado na primeira leitura carregada: não dá para saber se o serviço veio antes dela
      // (melhor calar do que abrir um aviso que ninguém consegue resolver).
      if (w.reached === null && view.kmNow >= w.triggerKm) continue;
      if (view.kmNow < w.upperKm - nearKm || view.kmNow > w.upperKm + pastKm || view.kmNow >= w.nextLowerKm) continue;
      if (worst && worst.kmPastLimit >= view.kmNow - w.upperKm) continue;
      worst = {
        vehicleId: v.id,
        vehicleCode: v.code,
        ccoPrefix: v.ccoPrefix,
        schedule: v.schedule ?? null,
        packageName: w.packageName,
        triggerKm: w.triggerKm,
        limitKm: w.upperKm,
        kmNow: view.kmNow,
        kmPastLimit: view.kmNow - w.upperKm,
        since: dayOf(view.dayReaching(w.upperKm - nearKm) ?? f.todayN),
      };
    }
    if (worst) out.push(worst);
  }
  return out.sort((a, b) => b.kmPastLimit - a.kmPastLimit || a.vehicleCode.localeCompare(b.vehicleCode, 'pt-BR', { numeric: true }));
}

/** Carro dentro da faixa de uma preventiva ainda sem serviço (ou já além dela). */
export interface RangeWindow {
  vehicleId: string;
  vehicleCode: string;
  ccoPrefix: string | null;
  vehicleStatus: VehicleStatus | null;
  schedule: { id: string; status: ScheduleStatus } | null;
  packageId: string;
  packageName: string;
  triggerKm: number;
  lowerKm: number;
  upperKm: number;
  kmNow: number;
  kmDay: string;
  kmStale: boolean;
  kmToTrigger: number;
  kmToLimit: number;
  band: PreventiveRangeBand;
  limitDay: string | null;
}

/**
 * Carros na faixa da preventiva: o km já entrou na tolerância de baixo de uma
 * janela do plano e o serviço ainda não casou com ela. Cada km pertence a uma
 * janela só (da tolerância de baixo dela à da seguinte), então sai uma linha
 * por carro. Passou da tolerância de cima sem serviço: vencida, até o carro
 * entrar na faixa da janela seguinte.
 *
 * Com leitura recente vale o km de hoje (projetado pela média); sem ela, o da
 * última leitura, marcado como `kmStale`: projetar semanas sem dado encheria a
 * lista de vencidas que ninguém consegue conferir.
 */
export function preventiveRangeWindows(
  input: Pick<BurndownInput, 'today' | 'vehicles' | 'services'>,
  pointKm = PREVENTIVE_RANGE_POINT_KM,
  freshDays = TOLERANCE_FRESH_DAYS,
): RangeWindow[] {
  const f = frameOf(input.today.slice(0, 7), input.today);
  const by = servicesByVehicle(input.services);
  const freshFrom = dayOf(f.todayN - freshDays);
  const out: RangeWindow[] = [];
  for (const v of input.vehicles) {
    const view = vehicleView(v, by.get(v.id) ?? [], f.monthStart, f.monthEnd, f.todayN);
    if (!view || view.kmNow === null) continue;
    let last: { day: string; km: number } | null = null;
    for (const r of v.readings) {
      if (r.day > input.today) continue;
      if (!last || r.day > last.day || (r.day === last.day && r.km > last.km)) last = r;
    }
    if (!last) continue;
    const kmStale = last.day < freshFrom;
    const km = kmStale ? last.km : view.kmNow;
    const w = view.windows.find((x) => km >= x.lowerKm && km < x.nextLowerKm);
    if (!w || w.match) continue;
    // Gatilho já alcançado na primeira leitura carregada: não dá para saber se o serviço veio antes dela.
    if (w.reached === null && km >= w.triggerKm) continue;
    const kmToTrigger = w.triggerKm - km;
    const kmToLimit = w.upperKm - km;
    const band: PreventiveRangeBand = kmToLimit < 0 ? 'overdue' : kmToTrigger > pointKm ? 'opportunity' : kmToTrigger >= -pointKm ? 'due' : 'limit';
    const avg = v.avgDailyKm ?? 0;
    out.push({
      vehicleId: v.id,
      vehicleCode: v.code,
      ccoPrefix: v.ccoPrefix,
      vehicleStatus: v.status ?? null,
      schedule: v.schedule ?? null,
      packageId: w.packageId,
      packageName: w.packageName,
      triggerKm: w.triggerKm,
      lowerKm: w.lowerKm,
      upperKm: w.upperKm,
      kmNow: km,
      kmDay: last.day,
      kmStale,
      kmToTrigger,
      kmToLimit,
      band,
      limitDay: !kmStale && kmToLimit >= 0 && avg > 0 ? dayOf(f.todayN + Math.ceil(kmToLimit / avg)) : null,
    });
  }
  return out.sort((a, b) => a.kmToLimit - b.kmToLimit || a.vehicleCode.localeCompare(b.vehicleCode, 'pt-BR', { numeric: true }));
}
