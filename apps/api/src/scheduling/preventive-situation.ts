import { PREVENTIVE_HISTORY_MONTHS, type PreventiveBurndownItem, type PreventiveCarSituation, type PreventiveCarState, type PreventiveRangeBand } from '@app/shared';
import {
  computePreventiveBurndown,
  monthBounds,
  preventiveRangeWindows,
  shiftMonth,
  windowsBetween,
  type BurndownMemo,
  type BurndownPackage,
  type BurndownService,
  type BurndownVehicle,
  type KmWindow,
  type RangeWindow,
} from '../dashboard/preventive-burndown';

/**
 * A situação da preventiva de UM carro, sem banco e sem conta própria: junta o cartão das
 * preventivas (computePreventiveBurndown: janela de km × serviço) com a lista Preventivas na
 * tolerância (preventiveRangeWindows: a janela a que o km de hoje pertence).
 *
 * É a conta única de toda tela que diz "a preventiva deste carro": a linha do tempo da
 * Preventiva, a lista de Veículos, a página do carro, o raio-x e a consulta da ia.Transppass.
 * Antes, essas telas olhavam só o menor gatilho ACIMA do km atual, sem conferir se a janela
 * anterior teve serviço: o carro vencido aparecia como "faltam X km" para a janela seguinte.
 *
 * Nenhuma regra nova: "Vencida" é a faixa `overdue` da lista (passou do limite de cima da
 * tolerância sem serviço casado, antes de entrar na faixa da janela seguinte); "pulou a janela"
 * é a janela atrasada que o cartão marca como perdida (`superseded`) e que nenhuma janela
 * posterior com serviço cobriu.
 */

/** O que a conta precisa da linha da lista Preventivas na tolerância (PreventiveRangeItem e RangeWindow servem). */
export type RangeLike = Pick<RangeWindow, 'packageId' | 'packageName' | 'triggerKm' | 'upperKm' | 'kmNow' | 'kmStale' | 'kmToTrigger' | 'kmToLimit' | 'band'>;

/** Meses de janelas que a conta olha para achar a janela pulada: os mesmos da evolução do cartão. */
export const SITUATION_MONTHS = PREVENTIVE_HISTORY_MONTHS;

/** Por que a conta não situa o carro. */
export type UnknownReason = 'no-plan' | 'no-reading' | 'reached-at-first-reading';

export interface SituationCore<R extends RangeLike = RangeLike> {
  state: PreventiveCarState;
  unknownReason: UnknownReason | null;
  /** Última leitura de km até hoje (a maior do dia mais recente). */
  last: { day: string; km: number } | null;
  /** A janela atual do carro ainda sem serviço: a linha da lista, ou a mesma conta pura sobre a carga. */
  cur: R | RangeWindow | null;
  band: PreventiveRangeBand | null;
  /** A linha pela função pura (sem OS, evento e encaixe da tela). */
  inRange: RangeWindow | null;
  /** A janela a que o km do carro pertence, com ou sem serviço. */
  kmWindow: RangeWindow | null;
  /** As janelas do período, por gatilho. */
  items: PreventiveBurndownItem[];
  upcoming: PreventiveBurndownItem[];
  lastDone: PreventiveBurndownItem | null;
  /** Janelas perdidas no período (atrasadas com o carro já na faixa da seguinte). */
  lost: PreventiveBurndownItem[];
  /** As perdidas que nenhuma janela posterior com serviço cobriu: o carro segue devendo. */
  lostOpen: PreventiveBurndownItem[];
  /** Atrasadas que ainda dá para executar. */
  lateOpen: PreventiveBurndownItem[];
  /** Serviços do período que não casaram com janela nenhuma (feitos com o km fora da tolerância). */
  loose: BurndownService[];
  /** Fora de toda faixa: a janela cujo gatilho já vinha alcançado na primeira leitura carregada. */
  reachedFirst: KmWindow | null;
  /** Fora de toda faixa: a próxima janela à frente do km. */
  nextAhead: KmWindow | null;
}

/** A última leitura de km do carro até hoje (a maior do dia mais recente), como a lista da tolerância escolhe. */
export function lastReading(v: BurndownVehicle, today: string): { day: string; km: number } | null {
  let last: { day: string; km: number } | null = null;
  for (const r of v.readings) {
    if (r.day > today) continue;
    if (!last || r.day > last.day || (r.day === last.day && r.km > last.km)) last = r;
  }
  return last;
}

/**
 * A próxima janela do plano com o gatilho acima do km. Pelas janelas do cartão (windowsBetween),
 * e não por nextTrigger: com o km abaixo do primeiro gatilho do pacote, nextTrigger pula esse gatilho.
 */
export function nextWindowAfter(packages: BurndownPackage[], km: number): KmWindow | null {
  const byKm = packages.filter((p) => p.intervalKm > 0);
  if (!byKm.length) return null;
  const reach = Math.max(...byKm.map((p) => p.intervalKm + Math.max(0, p.offsetKm)));
  return windowsBetween(byKm, km + 1, km + reach)[0] ?? null;
}

/**
 * A situação do carro, função pura (recebe a carga do cartão). `row` é a linha do carro na lista
 * Preventivas na tolerância, quando quem chama já a tem; `pre` é a conta da frota inteira já
 * feita (lista de Veículos e linha do tempo: uma conta para todos os carros, não uma por carro).
 */
export function situationCore<R extends RangeLike = RangeLike>(input: {
  today: string;
  months: number;
  vehicle: BurndownVehicle;
  services: BurndownService[];
  row?: R | null;
  pre?: { items: PreventiveBurndownItem[]; upcoming: PreventiveBurndownItem[]; inRange: RangeWindow | null; kmWindow: RangeWindow | null };
}): SituationCore<R> {
  const { today, vehicle: v, services, pre } = input;
  const month = today.slice(0, 7);
  const first = shiftMonth(month, -(input.months - 1));
  const last = lastReading(v, today);
  const b = pre ?? computePreventiveBurndown({ month, fromMonth: first, today, vehicles: [v], services });
  const inRange: RangeWindow | null = pre ? pre.inRange : (preventiveRangeWindows({ today, vehicles: [v], services })[0] ?? null);
  // A mesma conta sem serviço nenhum: a janela a que o km do carro pertence. Se ela existe e o
  // carro não está na lista, é porque um serviço casou com ela.
  const kmWindow: RangeWindow | null = pre ? pre.kmWindow : (preventiveRangeWindows({ today, vehicles: [v], services: [] })[0] ?? null);
  const items = [...b.items].sort((a, c) => a.triggerKm - c.triggerKm);
  const done = items.filter((x) => x.executedAt);
  const lastDone = done.length ? done.reduce((a, c) => (c.executedAt! > a.executedAt! ? c : a)) : null;
  // Janela perdida que nenhuma janela posterior com serviço cobriu: o carro segue devendo aquela preventiva.
  const lost = items.filter((x) => x.status === 'overdue' && x.superseded);
  const band = input.row?.band ?? inRange?.band ?? null;
  const cur = input.row ?? inRange;
  // A janela do km atual com serviço casado (o carro não está na lista da tolerância) também cobre as anteriores.
  const servedKm = !cur && kmWindow ? kmWindow.triggerKm : null;
  const lostOpen = lost.filter((x) => !items.some((y) => y.triggerKm > x.triggerKm && y.executedAt) && !(servedKm !== null && servedKm > x.triggerKm));
  const lateOpen = items.filter((x) => x.status === 'overdue' && !x.superseded);
  // Serviço depois da última janela executada que não casou com janela nenhuma: foi feito com o km
  // fora da tolerância (cedo demais para a seguinte, tarde demais para a anterior). Só se afirma
  // com a janela atual sem serviço (carro na lista da tolerância): aí ele não pode ter casado com ela.
  const matchedDays = new Set(done.map((x) => x.executedAt!));
  // Só os serviços do período: antes dele, o serviço pode ter casado com uma janela que não entra na lista.
  const periodFrom = monthBounds(first).from;
  const loose = cur
    ? [...new Map(services.filter((x) => x.day <= today && x.day >= periodFrom && x.day > (lastDone?.executedAt ?? '') && !matchedDays.has(x.day)).map((x) => [x.day, x])).values()].sort((a, c) => a.day.localeCompare(c.day))
    : [];

  let state: PreventiveCarState;
  let unknownReason: UnknownReason | null = null;
  let reachedFirst: KmWindow | null = null;
  let nextAhead: KmWindow | null = null;
  if (!v.packages.length) {
    state = 'unknown';
    unknownReason = 'no-plan';
  } else if (!last) {
    state = 'unknown';
    unknownReason = 'no-reading';
  } else if (cur && band === 'overdue') {
    state = 'overdue';
  } else if (lostOpen.length) {
    state = 'skipped';
  } else if (cur && band) {
    state = 'in-range';
  } else if (kmWindow) {
    state = 'served';
  } else {
    // Fora de toda faixa pela conta da tela: ou o km ainda não chegou à tolerância de baixo da
    // primeira janela, ou o gatilho já vinha alcançado na primeira leitura carregada (a tela cala).
    const maxInterval = Math.max(...v.packages.map((p) => p.intervalKm));
    const around = windowsBetween(v.packages, last.km - maxInterval, last.km + maxInterval);
    const idx = around.findIndex((w, wi) => last.km >= w.lowerKm && last.km < (around[wi + 1]?.lowerKm ?? Number.POSITIVE_INFINITY));
    const w = idx >= 0 ? around[idx]! : null;
    if (w && last.km >= w.triggerKm) {
      state = 'unknown';
      unknownReason = 'reached-at-first-reading';
      reachedFirst = w;
    } else {
      state = 'before';
      nextAhead = around.find((x) => x.lowerKm > last.km) ?? null;
    }
  }

  return { state, unknownReason, last, cur, band: cur ? band : null, inRange, kmWindow, items, upcoming: b.upcoming, lastDone, lost, lostOpen, lateOpen, loose, reachedFirst, nextAhead };
}

/**
 * O que as telas mostram do carro: a janela em questão (a atual sem serviço; com ela cumprida, a
 * próxima), a faixa e a janela pulada. Nulo só para carro sem plano por km. `fallbackKm` é o km
 * do cadastro, para o carro sem leitura na carga.
 */
export function carSituationOf(core: SituationCore, packages: BurndownPackage[], fallbackKm: number): PreventiveCarSituation | null {
  if (!packages.length) return null;
  const intervalOf = (packageId: string) => packages.find((p) => p.id === packageId)?.intervalKm ?? Math.max(...packages.map((p) => p.intervalKm));
  // A janela pulada é sempre anterior à que a tela mostra (a própria janela vencida não é "pulada").
  const skippedBefore = (windowKm: number) => {
    const w = core.lostOpen.filter((x) => x.triggerKm < windowKm).pop();
    return w ? { packageName: w.packageName, triggerKm: w.triggerKm } : null;
  };
  const cur = core.cur;
  if (cur && (core.state === 'overdue' || core.state === 'in-range' || core.state === 'skipped')) {
    return {
      state: core.state,
      band: cur.band,
      packageId: cur.packageId,
      packageName: cur.packageName,
      windowKm: cur.triggerKm,
      intervalKm: intervalOf(cur.packageId),
      kmNow: cur.kmNow,
      kmEstimated: !!core.last && cur.kmNow !== core.last.km,
      lastReadingDay: core.last?.day ?? null,
      kmToWindow: cur.kmToTrigger,
      limitKm: cur.upperKm,
      kmToLimit: cur.kmToLimit,
      skipped: skippedBefore(cur.triggerKm),
    };
  }
  // Janela atual com serviço (ou carro antes da tolerância): a tela mostra a próxima à frente.
  const kmNow = core.kmWindow?.kmNow ?? core.last?.km ?? fallbackKm;
  const served = core.state === 'served' && core.kmWindow ? core.kmWindow.triggerKm : null;
  const next = nextWindowAfter(packages, Math.max(kmNow, served ?? kmNow));
  if (!next) return null;
  return {
    state: core.state,
    band: null,
    packageId: next.packageId,
    packageName: next.packageName,
    windowKm: next.triggerKm,
    intervalKm: intervalOf(next.packageId),
    kmNow,
    kmEstimated: !!core.last && kmNow !== core.last.km,
    lastReadingDay: core.last?.day ?? null,
    kmToWindow: next.triggerKm - kmNow,
    limitKm: null,
    kmToLimit: null,
    skipped: skippedBefore(next.triggerKm),
  };
}

/** Carro fora da conta do cartão (apoio, inativo): só o plano à frente do km do cadastro, sem afirmar situação. */
export function planOnlySituation(packages: BurndownPackage[], km: number): PreventiveCarSituation | null {
  const next = nextWindowAfter(packages, km);
  if (!next) return null;
  return {
    state: 'unknown',
    band: null,
    packageId: next.packageId,
    packageName: next.packageName,
    windowKm: next.triggerKm,
    intervalKm: packages.find((p) => p.id === next.packageId)?.intervalKm ?? 0,
    kmNow: km,
    kmEstimated: false,
    lastReadingDay: null,
    kmToWindow: next.triggerKm - km,
    limitKm: null,
    kmToLimit: null,
    skipped: null,
  };
}

/**
 * A situação de cada carro da carga, com UMA conta para a frota: o cartão (as janelas do
 * período) e a lista da tolerância rodam uma vez e são repartidos por carro. O resultado de cada
 * carro é o mesmo de `situationCore` chamado só com ele.
 */
export function fleetSituations(input: { today: string; vehicles: BurndownVehicle[]; services: BurndownService[]; memo?: BurndownMemo; months?: number }): Map<string, PreventiveCarSituation> {
  const { today, vehicles, services } = input;
  const months = input.months ?? SITUATION_MONTHS;
  const month = today.slice(0, 7);
  const b = computePreventiveBurndown({ month, fromMonth: shiftMonth(month, -(months - 1)), today, vehicles, services, memo: input.memo });
  const group = <T extends { vehicleId: string }>(list: T[]) => {
    const by = new Map<string, T[]>();
    for (const x of list) by.set(x.vehicleId, [...(by.get(x.vehicleId) ?? []), x]);
    return by;
  };
  const itemsBy = group(b.items);
  const upcomingBy = group(b.upcoming);
  const servicesBy = group(services);
  const inRangeBy = new Map(preventiveRangeWindows({ today, vehicles, services }).map((w) => [w.vehicleId, w]));
  const kmWindowBy = new Map(preventiveRangeWindows({ today, vehicles, services: [] }).map((w) => [w.vehicleId, w]));
  const out = new Map<string, PreventiveCarSituation>();
  for (const v of vehicles) {
    const core = situationCore({
      today,
      months,
      vehicle: v,
      services: servicesBy.get(v.id) ?? [],
      pre: { items: itemsBy.get(v.id) ?? [], upcoming: upcomingBy.get(v.id) ?? [], inRange: inRangeBy.get(v.id) ?? null, kmWindow: kmWindowBy.get(v.id) ?? null },
    });
    // Sem leitura de km na carga, a conta não situa o carro: quem chama mostra só o plano à frente do km do cadastro.
    if (!core.last) continue;
    const sit = carSituationOf(core, v.packages, core.last.km);
    if (sit) out.set(v.id, sit);
  }
  return out;
}
