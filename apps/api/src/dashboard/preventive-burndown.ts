import type {
  PreventiveBurndown,
  PreventiveBurndownItem,
  PreventiveBurndownPoint,
  PreventiveBurndownStatus,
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
 */

const DAY_MS = 86_400_000;
/** Brasília não tem horário de verão desde 2019. */
const BRT_OFFSET_MS = 3 * 3_600_000;
/** Sem leitura há mais de 30 dias antes do mês, o carro não está rodando: não projeta. */
const STALE_DAYS = 30;

export interface BurndownPackage {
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
  /** "AAAA-MM". */
  month: string;
  /** Hoje, dia de Brasília. */
  today: string;
  vehicles: BurndownVehicle[];
  services: BurndownService[];
}

export interface KmWindow {
  triggerKm: number;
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

export function computePreventiveBurndown(input: BurndownInput): PreventiveBurndown {
  const { from, to } = monthBounds(input.month);
  const monthStart = dayNum(from);
  const monthEnd = dayNum(to);
  const todayN = dayNum(input.today);
  const closed = todayN > monthEnd;
  const asOfN = Math.min(todayN, monthEnd);

  const servicesBy = new Map<string, BurndownService[]>();
  for (const s of input.services) {
    if (dayNum(s.day) > asOfN) continue;
    const list = servicesBy.get(s.vehicleId) ?? [];
    list.push(s);
    servicesBy.set(s.vehicleId, list);
  }

  const items: (PreventiveBurndownItem & { burnDay: number | null })[] = [];
  for (const v of input.vehicles) {
    if (!v.packages.length || !v.readings.length) continue;
    const firstDay = v.readings.reduce((m, r) => (r.day < m ? r.day : m), v.readings[0]!.day);
    const curveStart = dayNum(firstDay);
    const curve = kmCurve(v.readings, v.avgDailyKm, firstDay, to, dayOf(monthStart - STALE_DAYS));
    const known = curve.filter((k): k is number => k !== null);
    if (!known.length) continue;
    const maxInterval = Math.max(...v.packages.map((p) => p.intervalKm));
    const windows = windowsBetween(v.packages, Math.min(...known) - maxInterval, Math.max(...known) + maxInterval);

    const kmAt = (n: number) => {
      const i = n - curveStart;
      return i >= 0 && i < curve.length ? curve[i]! : null;
    };
    // Serviço de manhã: vale o km do fim do dia anterior; sem ele, o do próprio dia.
    const services = (servicesBy.get(v.id) ?? [])
      .map((s) => {
        const d = dayNum(s.day);
        return { day: d, km: kmAt(d - 1) ?? kmAt(d), source: s.source };
      })
      .filter((s): s is { day: number; km: number; source: 'ficha' | 'os' } => s.km !== null);
    const matches = matchWindows(windows, services);

    windows.forEach((w, wi) => {
      // A primeira leitura já alcançou o gatilho: a janela venceu antes do histórico carregado.
      const ci = curve.findIndex((k) => k !== null && k >= w.triggerKm);
      if (ci <= 0) return;
      const due = curveStart + ci;
      if (due < monthStart || due > monthEnd) return;
      const m = matches.get(wi);
      const status: PreventiveBurndownStatus = m
        ? m.late
          ? 'late'
          : 'done'
        : closed || due < todayN
          ? 'overdue'
          : 'pending';
      items.push({
        vehicleId: v.id,
        vehicleCode: v.code,
        ccoPrefix: v.ccoPrefix,
        packageName: w.packageName,
        triggerKm: w.triggerKm,
        dueDate: dayOf(due),
        status,
        executedAt: m ? dayOf(m.serviceDay) : null,
        executedKm: m ? m.km : null,
        source: m ? m.source : null,
        burnDay: m ? Math.max(m.serviceDay, monthStart) : null,
      });
    });
  }

  items.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.vehicleCode.localeCompare(b.vehicleCode, 'pt-BR', { numeric: true }));
  const planned = items.length;
  const days = monthEnd - monthStart + 1;
  const series: PreventiveBurndownPoint[] = [];
  let executedCum = 0;
  for (let i = 0; i < days; i += 1) {
    const n = monthStart + i;
    const executedDay = items.filter((it) => it.burnDay === n).length;
    executedCum += executedDay;
    series.push({
      day: dayOf(n),
      idealRemaining: Math.round(((planned * (days - i - 1)) / days) * 10) / 10,
      remaining: n > asOfN ? null : planned - executedCum,
      dueCumulative: items.filter((it) => dayNum(it.dueDate) <= n).length,
      executedDay,
    });
  }

  const count = (s: PreventiveBurndownStatus) => items.filter((it) => it.status === s).length;
  const executedOnTime = count('done');
  const executedLate = count('late');
  const executed = executedOnTime + executedLate;
  return {
    month: input.month,
    from,
    to,
    asOf: dayOf(asOfN),
    kpis: {
      planned,
      executed,
      executedOnTime,
      executedLate,
      overdue: count('overdue'),
      pending: count('pending'),
      adherence: pct(executed, planned),
      onTimeRate: pct(executedOnTime, planned),
    },
    series,
    items: items.map(({ burnDay: _b, ...it }) => it),
  };
}
