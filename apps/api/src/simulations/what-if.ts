import {
  AVAILABILITY_TARGET_PCT,
  RISK_HORIZON_DAYS,
  availabilityDayMinutes,
  availabilityPlannedReserveMinutes,
  daysInMonthOf,
  type VehicleTechnology,
  type WhatIfResponse,
} from '@app/shared';
import { DAY_MIN, dayNumber, isoOfDay } from '../metrics/availability-model';
import { PULL_OUT_MIN, localDay, localMidnight, merge, subtract, summarizeAvailability, totalOf, type AvailabilityDay, type Interval } from '../metrics/availability.service';
import { MIN_KM_14D, type Backtest } from '../garage/advice/breakdown-risk';
import { mkbfWith } from '../ia/actions/recommend';
import { updatedThrough } from '../ia/tools/common';

/**
 * Simulador "e se", sem banco: antes × depois por diferença.
 *
 * - Passado (até agora): o realizado, a mesma conta do cartão (calcDay → summarizeAvailability).
 *   Igual nos dois cenários; o simulador não mexe nele.
 * - Resto do mês: cada carro da frota com a base do dia (o dia da tecnologia menos a reserva de
 *   7 h/mês) e a perda na taxa média do mês até hoje (sem dia no mês, a dos últimos 28 dias).
 * - Depois = projeção + Δ das ações, carro a carro e dia a dia, em minutos de base (ΔB) e de perda
 *   (ΔL), com as regras do calcDay: a preventiva sai da base e o carro-dia deixa de usar a reserva;
 *   a manutenção não programada é perda; a hora parada pelos dois motivos é preventiva; duas
 *   ações no mesmo carro se unem antes da conta (a mesma hora não conta duas vezes).
 *
 * O erro da projeção é o mesmo nos dois lados: a diferença mostrada só depende das ações.
 *
 * MKBF: o km do mês não muda (a reserva cobre a linha); as quebras do resto do mês seguem a taxa
 * do mês. A preventiva antecipada (ou o carro segurado para preventiva) pode evitar quebras do
 * carro na janela até a data antiga (ou 14 dias, sem preventiva programada): teto = a taxa do carro
 * × o km esperado; piso = só o excesso do carro sobre a frota (a régua das Ações recomendadas).
 * Adiar é a mesma conta com o sinal trocado. Sempre faixa, sempre com a base.
 */

const MIN_MS = 60_000;

/** Como a OS aberta do carro conta: não programada (perda), preventiva (sai da base) ou não conta. */
export type OpenKind = 'UNPLANNED' | 'PLANNED' | 'NONE';

export interface WhatIfCarRisk {
  b90: number;
  km14: number;
  km90: number;
  inTop: boolean;
}

export interface WhatIfCarInput {
  vehicleId: string;
  /** Prefixo do CCO. */
  label: string;
  /** "modelo · tecnologia". */
  model: string | null;
  tech: VehicleTechnology | null;
  /** A OS aberta do carro agora. `why`: por que ela não conta ("é avulsa", "aguarda atuação"). */
  open: { kind: OpenKind; code: string; why?: string; expectedAt: number | null } | null;
  /** Início (ms) da próxima preventiva programada, quando há. */
  nextPreventive: number | null;
  risk: WhatIfCarRisk | null;
}

export type ResolvedAction =
  | { kind: 'HOLD'; vehicleIds: string[]; stop: 'PREVENTIVE' | 'UNPLANNED'; start: number; end: number }
  | { kind: 'MOVE_PREVENTIVE'; vehicleId: string; from: number | null; to: number; minutes: number }
  | { kind: 'RELEASE'; vehicleId: string; at: number; expectedAt: number };

export interface WhatIfMkbfInput {
  /** Km e quebras do mês até `through` (a conta do cartão MKBF). */
  km: number;
  breakdowns: number;
  through: string | null;
  /** Quebras por km da frota rodando, nos 90 dias. */
  fleetRate: number | null;
  backtest: Backtest | null;
}

export interface WhatIfInput {
  month: string;
  now: number;
  /** Os dias do mês até hoje, pela conta do cartão. */
  realized: AvailabilityDay[];
  /** Os 28 dias antes de hoje: a taxa de perda quando o mês não tem dia com dado. */
  recent: AvailabilityDay[];
  fleet: { vehicleId: string; tech: VehicleTechnology | null }[];
  cars: WhatIfCarInput[];
  actions: ResolvedAction[];
  mkbf: WhatIfMkbfInput | null;
  dataThrough: string | null;
  /** Frases já escritas pelo serviço (cortes, previsão do Plano de hoje). */
  notes?: string[];
}

// --- Formatos ------------------------------------------------------------------------------

const fmt1 = (n: number) => (Math.round(n * 10) / 10).toFixed(1).replace('.', ',').replace(/^-0,0$/, '0,0');
const pct1 = (r: number) => Math.round(r * 1000) / 10;
const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const pad = (n: number) => String(n).padStart(2, '0');
/** "26/12 às 14:30", no horário do servidor (o mesmo da conta da disponibilidade). */
export const fmtWhen = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} às ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fmtHours = (min: number) => `${fmt1(min / 60).replace(/,0$/, '')} h`;
const listOf = (items: string[]) => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} e ${items[items.length - 1]}`);

// --- Um carro num dia ----------------------------------------------------------------------

export interface CarDayResult {
  base: number;
  loss: number;
  notReady: boolean;
}

const clip = (list: Interval[], a: number, b: number): Interval[] =>
  list.map(([x, y]): Interval => [Math.max(x, a), Math.min(y, b)]).filter(([x, y]) => y > x);

/**
 * Um carro num trecho [a, b) de um dia projetado (minutos desde a 0h), pelas regras do calcDay:
 * sem preventiva, a base usa a reserva de 7 h/mês; com preventiva, a hora parada sai da base;
 * a hora parada pelos dois motivos é preventiva; a perda nunca passa da base.
 */
export function carDay(tech: VehicleTechnology | null, dim: number, a: number, b: number, planned: Interval[], unplanned: Interval[]): CarDayResult {
  const share = (b - a) / DAY_MIN;
  const dayOf = availabilityDayMinutes(tech) * share;
  const reserve = availabilityPlannedReserveMinutes(dim) * share;
  const prog = merge(clip(planned, a, b));
  const measured = prog.length > 0;
  const base = Math.max(0, dayOf - (measured ? Math.min(totalOf(prog), dayOf) : reserve));
  const down = merge(clip(unplanned, a, b));
  const loss = Math.min(base, totalOf(subtract(down, prog)));
  const notReady = a <= PULL_OUT_MIN && PULL_OUT_MIN < b && [...prog, ...down].some(([x, y]) => x <= PULL_OUT_MIN && y > PULL_OUT_MIN);
  return { base, loss, notReady };
}

// --- A projeção de referência --------------------------------------------------------------

interface Projection {
  first: number;
  last: number;
  today: number;
  /** Início da parte projetada (ms): agora, quando hoje já tem conta; senão a 0h do primeiro dia projetado. */
  startMs: number;
  endMs: number;
  /** Trecho projetado de cada dia, em minutos desde a 0h. */
  portion: (day: number) => [number, number] | null;
  rate: number | null;
  rateSource: 'month' | 'recent' | null;
  /** Base e perda projetadas de cada dia (a frota inteira, sem as ações). */
  byDay: Map<number, { base: number; loss: number }>;
  base: number;
  loss: number;
}

export function projectMonth(input: Pick<WhatIfInput, 'month' | 'now' | 'realized' | 'recent' | 'fleet'>): Projection {
  const first = dayNumber(`${input.month}-01`);
  const dim = daysInMonthOf(`${input.month}-01`);
  const last = first + dim - 1;
  const today = localDay(new Date(input.now));
  const todayIso = isoOfDay(today);
  const todayRealized = input.realized.some((d) => d.date === todayIso);
  const elapsed = Math.min(DAY_MIN, Math.max(0, Math.floor((input.now - localMidnight(today)) / MIN_MS)));
  const portion = (day: number): [number, number] | null => {
    if (day < first || day > last || day < today) return null;
    if (day === today) return todayRealized ? (elapsed < DAY_MIN ? [elapsed, DAY_MIN] : null) : [0, DAY_MIN];
    return [0, DAY_MIN];
  };
  const startDay = Math.max(first, today);
  const startMs = startDay === today && todayRealized ? input.now : localMidnight(startDay);
  const endMs = localMidnight(last + 1);

  const month = summarizeAvailability(input.realized);
  const recent = summarizeAvailability(input.recent);
  const rateSource = month.baseMinutes > 0 ? 'month' : recent.baseMinutes > 0 ? 'recent' : null;
  const rate = rateSource === 'month' ? month.downMinutes / month.baseMinutes : rateSource === 'recent' ? recent.downMinutes / recent.baseMinutes : null;

  const byDay = new Map<number, { base: number; loss: number }>();
  let base = 0;
  let loss = 0;
  for (let day = startDay; day <= last; day += 1) {
    const p = portion(day);
    if (!p) continue;
    const share = (p[1] - p[0]) / DAY_MIN;
    let b = 0;
    for (const car of input.fleet) b += Math.max(0, availabilityDayMinutes(car.tech) - availabilityPlannedReserveMinutes(dim)) * share;
    const l = b * (rate ?? 0);
    byDay.set(day, { base: b, loss: l });
    base += b;
    loss += l;
  }
  return { first, last, today, startMs, endMs, portion, rate, rateSource, byDay, base, loss };
}

// --- As ações: dois cenários por carro -----------------------------------------------------

interface Scenario {
  planned: Interval[];
  unplanned: Interval[];
}

interface CarPlan {
  ref: Scenario;
  after: Scenario;
  actions: string[];
}

/** Os dois cenários de cada carro tocado, em ms, já recortados à parte projetada do mês. */
export function scenariosOf(input: WhatIfInput, proj: Pick<Projection, 'startMs' | 'endMs'>, notes: string[]): Map<string, CarPlan> {
  const cars = new Map(input.cars.map((c) => [c.vehicleId, c]));
  const out = new Map<string, CarPlan>();
  const planOf = (id: string): CarPlan => {
    let p = out.get(id);
    if (!p) {
      p = { ref: { planned: [], unplanned: [] }, after: { planned: [], unplanned: [] }, actions: [] };
      out.set(id, p);
    }
    return p;
  };
  const endOfToday = localMidnight(localDay(new Date(input.now)) + 1);
  // A parada aberta: até a previsão (ou a previsão dada na liberação) no antes; até a liberação no depois.
  const release = new Map<string, Extract<ResolvedAction, { kind: 'RELEASE' }>>();
  for (const a of input.actions) if (a.kind === 'RELEASE') release.set(a.vehicleId, a);
  const touched = new Set<string>();
  for (const a of input.actions) {
    if (a.kind === 'HOLD') a.vehicleIds.forEach((v) => touched.add(v));
    else touched.add(a.vehicleId);
  }
  for (const id of touched) {
    const car = cars.get(id);
    const plan = planOf(id);
    const open = car?.open;
    if (!open || open.kind === 'NONE') continue;
    const rel = release.get(id);
    const refEnd = rel?.expectedAt ?? open.expectedAt ?? endOfToday;
    if (!rel && open.expectedAt === null) notes.push(`${car.label}: OS ${open.code} sem previsão de liberação; a conta considera o carro parado até o fim de hoje.`);
    const afterEnd = rel ? rel.at : refEnd;
    const list = (s: Scenario) => (open.kind === 'PLANNED' ? s.planned : s.unplanned);
    list(plan.ref).push([input.now, refEnd]);
    list(plan.after).push([input.now, afterEnd]);
  }
  for (const a of input.actions) {
    if (a.kind === 'HOLD') {
      for (const id of a.vehicleIds) {
        const plan = planOf(id);
        (a.stop === 'PREVENTIVE' ? plan.after.planned : plan.after.unplanned).push([a.start, a.end]);
        plan.actions.push(`${a.stop === 'PREVENTIVE' ? 'Segurar para preventiva' : 'Segurar para serviço não programado'} por ${fmtHours((a.end - a.start) / MIN_MS)}, a partir de ${fmtWhen(a.start)}`);
      }
    } else if (a.kind === 'MOVE_PREVENTIVE') {
      const plan = planOf(a.vehicleId);
      if (a.from !== null) {
        // Programada para hoje ou vencida sem ser feita: no cenário de hoje ela ainda acontece, a
        // partir de agora (a 0h do dia já passou e cortaria a parada de referência).
        const refStart = Math.max(a.from, input.now);
        if (a.from < localMidnight(localDay(new Date(input.now)))) {
          const car = cars.get(a.vehicleId);
          notes.push(`${car?.label ?? a.vehicleId}: a preventiva programada para ${ddmm(isoOfDay(localDay(new Date(a.from))))} ainda não foi feita; a conta considera que, sem a mudança, ela começaria agora.`);
        }
        plan.ref.planned.push([refStart, refStart + a.minutes * MIN_MS]);
      }
      plan.after.planned.push([a.to, a.to + a.minutes * MIN_MS]);
      const toIso = isoOfDay(localDay(new Date(a.to)));
      const fromIso = a.from === null ? null : isoOfDay(localDay(new Date(a.from)));
      plan.actions.push(fromIso === null ? `Programar a preventiva para ${ddmm(toIso)}` : toIso === fromIso ? `Manter a preventiva em ${ddmm(toIso)}` : `${toIso < fromIso ? 'Antecipar' : 'Adiar'} a preventiva de ${ddmm(fromIso)} para ${ddmm(toIso)}`);
    } else {
      const car = cars.get(a.vehicleId);
      const plan = planOf(a.vehicleId);
      plan.actions.push(`Liberar ${fmtWhen(a.at)} (previsão: ${fmtWhen(a.expectedAt)})`);
      if (car?.open?.kind === 'NONE') notes.push(`${car.label}: a OS ${car.open.code} ${car.open.why ?? 'não segura o carro'}; o carro já conta como em operação e liberar antes não muda a disponibilidade.`);
    }
  }
  // Tudo recortado à parte projetada; o que passa do fim do mês fica para o mês seguinte.
  let cut = false;
  for (const plan of out.values()) {
    for (const s of [plan.ref, plan.after]) {
      for (const key of ['planned', 'unplanned'] as const) {
        if (s[key].some(([, y]) => y > proj.endMs)) cut = true;
        s[key] = s[key].map(([x, y]): Interval => [Math.max(x, proj.startMs), Math.min(y, proj.endMs)]).filter(([x, y]) => y > x);
      }
    }
  }
  if (cut) notes.push(`Parte da ação passa do fim do mês e fica para o mês seguinte: a conta vai até ${ddmm(isoOfDay(localDay(new Date(proj.endMs - 1))))}.`);
  return out;
}

export interface WhatIfDelta {
  base: number;
  loss: number;
  /** Por dia: ΔB, ΔL e a mudança de carros não aptos na saída. */
  byDay: Map<number, { base: number; loss: number; notReady: number }>;
  /** Por carro: ΔB, ΔL e os minutos parados a mais (negativo: a menos). */
  byCar: Map<string, { base: number; loss: number; minutes: number; notReadyDays: number[] }>;
}

/** Δ das ações: cada carro tocado, dia a dia, depois − antes, pelas regras do calcDay. */
export function deltaOf(input: WhatIfInput, proj: Projection, plans: Map<string, CarPlan>): WhatIfDelta {
  const techOf = new Map(input.fleet.map((c) => [c.vehicleId, c.tech]));
  for (const c of input.cars) if (!techOf.has(c.vehicleId)) techOf.set(c.vehicleId, c.tech);
  const dim = daysInMonthOf(`${input.month}-01`);
  const out: WhatIfDelta = { base: 0, loss: 0, byDay: new Map(), byCar: new Map() };
  for (const [id, plan] of plans) {
    const all = [...plan.ref.planned, ...plan.ref.unplanned, ...plan.after.planned, ...plan.after.unplanned];
    const car = { base: 0, loss: 0, minutes: 0, notReadyDays: [] as number[] };
    out.byCar.set(id, car);
    if (!all.length) continue;
    car.minutes = (totalOf(merge([...plan.after.planned, ...plan.after.unplanned])) - totalOf(merge([...plan.ref.planned, ...plan.ref.unplanned]))) / MIN_MS;
    const from = localDay(new Date(Math.min(...all.map(([x]) => x))));
    const to = localDay(new Date(Math.max(...all.map(([, y]) => y)) - 1));
    for (let day = from; day <= to; day += 1) {
      const p = proj.portion(day);
      if (!p) continue;
      const mid = localMidnight(day);
      const toMin = (list: Interval[]) => list.map(([x, y]): Interval => [(x - mid) / MIN_MS, (y - mid) / MIN_MS]);
      const tech = techOf.get(id) ?? null;
      const ref = carDay(tech, dim, p[0], p[1], toMin(plan.ref.planned), toMin(plan.ref.unplanned));
      const after = carDay(tech, dim, p[0], p[1], toMin(plan.after.planned), toMin(plan.after.unplanned));
      const dB = after.base - ref.base;
      const dL = after.loss - ref.loss;
      const dN = Number(after.notReady) - Number(ref.notReady);
      if (!dB && !dL && !dN) continue;
      const d = out.byDay.get(day) ?? { base: 0, loss: 0, notReady: 0 };
      d.base += dB;
      d.loss += dL;
      d.notReady += dN;
      out.byDay.set(day, d);
      car.base += dB;
      car.loss += dL;
      if (dN > 0) car.notReadyDays.push(day);
      out.base += dB;
      out.loss += dL;
    }
  }
  return out;
}

// --- MKBF ----------------------------------------------------------------------------------

/** MKBF com `x` quebras a menos (negativo: a mais). */
function mkbfAfter(km: number, breakdowns: number, x: number): number {
  if (x >= 0) return mkbfWith(km, breakdowns, x).after ?? Math.round(km / breakdowns);
  return Math.round(km / (breakdowns - x));
}

/** Dias de cada carro na janela em que a preventiva antes (ou depois) muda o risco, com o sinal. */
function riskWindows(input: WhatIfInput, proj: Projection): Map<string, { plus: Set<number>; minus: Set<number> }> {
  const out = new Map<string, { plus: Set<number>; minus: Set<number> }>();
  const lo = Math.max(proj.today, proj.first);
  const add = (id: string, from: number, to: number, sign: 1 | -1) => {
    const w = out.get(id) ?? { plus: new Set<number>(), minus: new Set<number>() };
    for (let d = Math.max(from, lo); d < Math.min(to, proj.last + 1); d += 1) (sign > 0 ? w.plus : w.minus).add(d);
    out.set(id, w);
  };
  const cars = new Map(input.cars.map((c) => [c.vehicleId, c]));
  for (const a of input.actions) {
    if (a.kind === 'HOLD' && a.stop === 'PREVENTIVE') {
      for (const id of a.vehicleIds) {
        const s = localDay(new Date(a.start));
        const next = cars.get(id)?.nextPreventive;
        const nextDay = next == null ? null : localDay(new Date(next));
        add(id, s, nextDay !== null && nextDay > s ? nextDay : s + RISK_HORIZON_DAYS, 1);
      }
    } else if (a.kind === 'MOVE_PREVENTIVE' && a.from !== null) {
      const f = localDay(new Date(a.from));
      const t = localDay(new Date(a.to));
      if (t < f) add(a.vehicleId, t, f, 1);
      else if (t > f) add(a.vehicleId, f, t, -1);
    }
  }
  return out;
}

export interface AvoidedRange {
  low: number;
  high: number;
  /** Carros sem efeito por não rodar (menos de 500 km em 14 dias). */
  idle: string[];
  /** Carros entre os 20 da lista de Carros em risco. */
  top: string[];
}

/** Quebras evitadas (ou a mais), piso e teto, somadas os carros. */
export function avoidedRange(input: WhatIfInput, proj: Projection): AvoidedRange {
  const cars = new Map(input.cars.map((c) => [c.vehicleId, c]));
  const fleetRate = input.mkbf?.fleetRate ?? 0;
  const out: AvoidedRange = { low: 0, high: 0, idle: [], top: [] };
  for (const [id, w] of riskWindows(input, proj)) {
    const car = cars.get(id);
    const risk = car?.risk;
    if (!car || !risk) continue;
    if (risk.inTop) out.top.push(car.label);
    const days = w.plus.size - w.minus.size;
    if (!days) continue;
    if (risk.km14 < MIN_KM_14D) {
      out.idle.push(car.label);
      continue;
    }
    const rate = risk.km90 > 0 ? risk.b90 / risk.km90 : 0;
    const km = (risk.km14 / 14) * days;
    out.high += rate * km;
    out.low += Math.max(0, rate - fleetRate) * km;
  }
  return out;
}

// --- A resposta ----------------------------------------------------------------------------

export function summarizeWhatIf(input: WhatIfInput): WhatIfResponse {
  const notes: string[] = [...(input.notes ?? [])];
  const proj = projectMonth(input);
  const plans = scenariosOf(input, proj, notes);
  const delta = deltaOf(input, proj, plans);
  const month = summarizeAvailability(input.realized);
  const recent = summarizeAvailability(input.recent);
  const has = proj.rate !== null;

  // Disponibilidade do mês: realizado + projeção, antes e depois.
  const B0 = month.baseMinutes + proj.base;
  const L0 = month.downMinutes + proj.loss;
  const before = has && B0 > 0 ? 1 - L0 / B0 : null;
  const after = has && B0 + delta.base > 0 ? 1 - (L0 + delta.loss) / (B0 + delta.base) : null;
  const lastRealized = input.realized.length ? input.realized[input.realized.length - 1]!.date : null;
  const availability: WhatIfResponse['availability'] = {
    month:
      before === null || after === null
        ? null
        : {
            realized: month.operational === null ? null : pct1(month.operational),
            realizedThrough: lastRealized,
            before: pct1(before),
            after: pct1(after),
            delta: r2((after - before) * 100),
            target: AVAILABILITY_TARGET_PCT,
          },
    hours: {
      before: has ? r1((B0 - L0) / 60) : null,
      after: has ? r1((B0 - L0 + delta.base - delta.loss) / 60) : null,
      delta: r1((delta.base - delta.loss) / 60),
    },
    readyAtPullOut: [],
    days: [],
  };
  if (!has) notes.push('Disponibilidade do mês: Sem dados para este período.');
  else notes.push(`Projeção: o resto do mês segue a perda média ${proj.rateSource === 'month' ? 'do mês até hoje' : 'dos últimos 28 dias'} (${fmt1((proj.rate ?? 0) * 100)}% das horas exigidas).`);

  const readyRate = month.ready ?? recent.ready;
  const fleet = input.fleet.length;
  for (const [day, d] of [...delta.byDay].sort((a, b) => a[0] - b[0])) {
    const iso = isoOfDay(day);
    const p = proj.byDay.get(day);
    const real = input.realized.find((x) => x.date === iso);
    const b = (p?.base ?? 0) + (real?.baseMinutes ?? 0);
    const l = (p?.loss ?? 0) + (real?.downMinutes ?? 0);
    availability.days.push({
      day: iso,
      before: has && b > 0 ? pct1(1 - l / b) : null,
      after: has && b + d.base > 0 ? pct1(1 - (l + d.loss) / (b + d.base)) : null,
    });
    if (d.notReady && fleet > 0) {
      availability.readyAtPullOut.push({
        day: iso,
        fleet,
        carsDelta: -d.notReady,
        before: readyRate === null ? null : pct1(readyRate),
        after: readyRate === null ? null : pct1(readyRate - d.notReady / fleet),
      });
    }
  }
  const holdsPreventive = input.actions.some((a) => (a.kind === 'HOLD' && a.stop === 'PREVENTIVE') || a.kind === 'MOVE_PREVENTIVE');
  if (holdsPreventive) notes.push('Na preventiva a hora parada sai da base: a disponibilidade quase não muda, mas as horas disponíveis da frota caem.');

  // MKBF do mês: o km não muda; as quebras do resto do mês seguem a taxa do mês.
  let mkbf: WhatIfResponse['mkbf'] = null;
  const m = input.mkbf;
  const throughDay = m?.through ? dayNumber(m.through) : null;
  if (m && m.backtest && m.breakdowns > 0 && m.km > 0 && throughDay !== null && throughDay >= proj.first) {
    const covered = Math.min(throughDay, proj.last) - proj.first + 1;
    const scale = (covered + Math.max(0, proj.last - throughDay)) / covered;
    const km = m.km * scale;
    const breakdowns = m.breakdowns * scale;
    const range = avoidedRange(input, proj);
    const a = mkbfAfter(km, breakdowns, range.low);
    const b = mkbfAfter(km, breakdowns, range.high);
    const bt = m.backtest;
    let basis = `Estimativa pelas quebras de cada carro nos últimos 90 dias e pelo km dele, comparadas com a frota. No teste no histórico de ${bt.weeks} semanas, a lista de Carros em risco acertou ${fmt1(bt.hitPer20)} de 20 carros contra ${fmt1(bt.basePer20)} da frota.`;
    if (range.top.length) basis += ` ${listOf(range.top)} ${range.top.length === 1 ? 'está' : 'estão'} entre os 20 Carros em risco.`;
    mkbf = { before: Math.round(m.km / m.breakdowns), afterLow: Math.min(a, b), afterHigh: Math.max(a, b), avoidedLow: r1(range.low), avoidedHigh: r1(range.high), basis };
    notes.push('Premissa do MKBF: a reserva cobre a linha, então o km da frota não muda com o carro segurado; as quebras do resto do mês seguem a taxa do mês.');
    if (range.idle.length) notes.push(`${listOf(range.idle)} ${range.idle.length === 1 ? 'rodou' : 'rodaram'} menos de ${MIN_KM_14D} km em 14 dias: sem efeito no MKBF.`);
  } else {
    notes.push('MKBF do mês: Sem dados para este período.');
  }

  // Por carro.
  const carsById = new Map(input.cars.map((c) => [c.vehicleId, c]));
  const cars: WhatIfResponse['cars'] = [];
  for (const [id, plan] of plans) {
    const c = carsById.get(id);
    const d = delta.byCar.get(id) ?? { base: 0, loss: 0, minutes: 0, notReadyDays: [] };
    const hoursDelta = r1((d.base - d.loss) / 60);
    const parts = [`${hoursDelta > 0 ? '+' : ''}${fmt1(hoursDelta)} h disponíveis no mês`];
    if (d.notReadyDays.length) parts.push(`não fica pronto para a saída das 4h em ${listOf(d.notReadyDays.map((x) => ddmm(isoOfDay(x))))}`);
    cars.push({
      vehicleId: id,
      label: c?.label ?? id,
      model: c?.model ?? null,
      action: plan.actions.join('; '),
      minutes: Math.round(d.minutes),
      hoursDelta,
      effect: parts.join('; '),
      inRiskTop: c?.risk?.inTop ?? false,
    });
  }

  return {
    month: input.month,
    dataThrough: input.dataThrough,
    coverage: input.dataThrough ? updatedThrough(input.dataThrough) : 'Sem dados para este período.',
    availability,
    mkbf,
    cars,
    notes: [...new Set(notes)],
  };
}
