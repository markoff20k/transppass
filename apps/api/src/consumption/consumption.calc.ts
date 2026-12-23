import {
  CONSUMPTION_MIN_DAYS,
  CONSUMPTION_QUALITY_MAX_DATES,
  CONSUMPTION_STALL_MAX_GAP_DAYS,
  CONSUMPTION_STALL_MAX_KM,
  CONSUMPTION_STALL_MIN_AMOUNT,
  CONSUMPTION_STALL_MIN_RECORDS,
  consumptionDeviation,
  consumptionFlagOf,
  consumptionRatio,
  ConsumptionFlag,
  type ConsumptionDayPoint,
  type ConsumptionMonthPoint,
  type ConsumptionQuality,
  type ConsumptionQualityCar,
  type ConsumptionSourceShare,
  type ConsumptionStall,
  type ConsumptionTechGroup,
  type ConsumptionTotals,
  type ConsumptionVehicleRow,
  type VehicleTechnology,
} from '@app/shared';

/**
 * A conta do consumo, sem banco: recebe carro-dias de km e de consumo e
 * devolve totais, séries e a comparação carro a carro. Fica separada do
 * serviço para ser testável com os JSON reais (tools/dados-reais).
 */

export interface VehicleInfo {
  id: string;
  code: string;
  plate: string;
  model: string | null;
  vehicleClass: string | null;
}

/** Um carro-dia: km rodado (do odômetro) e consumo (da planilha), qualquer um dos dois pode faltar. */
export interface CarDay {
  vehicleId: string;
  date: string;
  km: number;
  amount: number | null;
  tech: string | null;
  /** Origem do registro de consumo do carro-dia (como está gravada); ausente no carro-dia sem consumo. */
  source?: string | null;
}

export const DAY_MS = 86_400_000;

export function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + n);
  return isoDay(d);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((new Date(`${to}T12:00:00`).getTime() - new Date(`${from}T12:00:00`).getTime()) / DAY_MS) + 1;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number | null) => (n === null ? null : Math.round(n * 1000) / 1000);

/** Junta leituras de km e de consumo num mapa carro-dia. */
export function mergeCarDays(
  km: { vehicleId: string; date: string; km: number }[],
  fuel: { vehicleId: string; date: string; amount: number; tech: string | null; source?: string | null }[],
): Map<string, CarDay> {
  const out = new Map<string, CarDay>();
  for (const k of km) {
    if (k.km <= 0) continue;
    const key = `${k.vehicleId}|${k.date}`;
    const cur = out.get(key);
    if (cur) cur.km += k.km;
    else out.set(key, { vehicleId: k.vehicleId, date: k.date, km: k.km, amount: null, tech: null });
  }
  for (const f of fuel) {
    const key = `${f.vehicleId}|${f.date}`;
    const cur = out.get(key);
    if (cur) {
      cur.amount = (cur.amount ?? 0) + f.amount;
      cur.tech = cur.tech ?? f.tech;
      cur.source = cur.source ?? f.source ?? null;
    } else out.set(key, { vehicleId: f.vehicleId, date: f.date, km: 0, amount: f.amount, tech: f.tech, source: f.source ?? null });
  }
  return out;
}

/**
 * De onde vem o consumo do período: os carro-dias com consumo por origem, da que tem mais para a
 * que tem menos (empate: a do dia mais recente). A origem do período é a primeira da lista; antes
 * a tela mostrava a do último registro gravado no banco inteiro, de qualquer período e tecnologia.
 */
export function periodSources(days: Iterable<CarDay>): ConsumptionSourceShare[] {
  const by = new Map<string | null, { carDays: number; dates: Set<string>; last: string }>();
  for (const d of days) {
    if (d.amount === null || d.amount <= 0) continue;
    const key = d.source ?? null;
    const slot = by.get(key) ?? { carDays: 0, dates: new Set<string>(), last: d.date };
    slot.carDays += 1;
    slot.dates.add(d.date);
    if (d.date > slot.last) slot.last = d.date;
    by.set(key, slot);
  }
  return [...by.entries()]
    .map(([source, s]) => ({ source, carDays: s.carDays, days: s.dates.size, lastDate: s.last }))
    .sort((a, b) => b.carDays - a.carDays || (a.lastDate < b.lastDate ? 1 : a.lastDate > b.lastDate ? -1 : 0));
}

/** A origem do período: a que tem mais carro-dias com consumo; nula sem registro (ou sem origem gravada). */
export function periodSource(days: Iterable<CarDay>): string | null {
  return periodSources(days).find((s) => s.source !== null)?.source ?? null;
}

/**
 * Dias em que a frota rodou e a planilha não tem registro de carro nenhum.
 * É lacuna da planilha (um dia pulado, ou os dias depois da última remessa),
 * não "ninguém abasteceu": o km desses dias precisa sair da conta, senão um
 * dia faltante numa semana derruba o rendimento em mais de 10%.
 */
export function sheetGapDates(days: Iterable<CarDay>): string[] {
  const withKm = new Set<string>();
  const withFuel = new Set<string>();
  for (const d of days) {
    if (d.km > 0) withKm.add(d.date);
    if (d.amount !== null && d.amount > 0) withFuel.add(d.date);
  }
  return [...withKm].filter((d) => !withFuel.has(d)).sort();
}

/** Tira os carro-dias das datas dadas (as lacunas da planilha). */
export function dropDates(days: Iterable<CarDay>, dates: string[]): CarDay[] {
  const gone = new Set(dates);
  return [...days].filter((d) => !gone.has(d.date));
}

/**
 * Odômetro parado, por carro: trechos de CONSUMPTION_STALL_MIN_RECORDS ou
 * mais abastecimentos seguidos (no máximo CONSUMPTION_STALL_MAX_GAP_DAYS de
 * intervalo entre eles) com volume normal e km quase zero. Carro que abastece
 * 150 L não rodou 1 km: é o odômetro que não contou, não o consumo.
 */
export function odometerStalls(energy: VehicleTechnology, days: Iterable<CarDay>): Map<string, ConsumptionStall[]> {
  const minAmount = CONSUMPTION_STALL_MIN_AMOUNT[energy];
  const byVehicle = new Map<string, CarDay[]>();
  for (const d of days) {
    if (d.amount === null || d.amount <= 0) continue;
    const list = byVehicle.get(d.vehicleId) ?? [];
    list.push(d);
    byVehicle.set(d.vehicleId, list);
  }
  const out = new Map<string, ConsumptionStall[]>();
  for (const [vehicleId, list] of byVehicle) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    const stalls: ConsumptionStall[] = [];
    let run: CarDay[] = [];
    const close = () => {
      if (run.length >= CONSUMPTION_STALL_MIN_RECORDS) {
        stalls.push({ from: run[0]!.date, to: run[run.length - 1]!.date, days: run.length, amount: r2(run.reduce((s, d) => s + (d.amount ?? 0), 0)), km: Math.round(run.reduce((s, d) => s + d.km, 0)) });
      }
      run = [];
    };
    for (const d of list) {
      const suspect = (d.amount ?? 0) >= minAmount && d.km < CONSUMPTION_STALL_MAX_KM;
      const continues = run.length > 0 && daysBetween(run[run.length - 1]!.date, d.date) - 1 <= CONSUMPTION_STALL_MAX_GAP_DAYS;
      if (!suspect || !continues) close();
      if (suspect) run.push(d);
    }
    close();
    if (stalls.length > 0) out.set(vehicleId, stalls);
  }
  return out;
}

/** Tira os carro-dias dentro dos trechos de odômetro parado (km e consumo: nenhum dos dois é confiável ali). */
export function dropStalls(days: Iterable<CarDay>, stalls: Map<string, ConsumptionStall[]>): CarDay[] {
  if (stalls.size === 0) return [...days];
  return [...days].filter((d) => !(stalls.get(d.vehicleId) ?? []).some((s) => d.date >= s.from && d.date <= s.to));
}

/**
 * Totais do período. Só entra o km dos carros que têm algum registro de
 * consumo no período — senão um carro sem planilha inflaria o km/l da frota.
 */
export function totalsOf(energy: VehicleTechnology, days: Iterable<CarDay>): ConsumptionTotals {
  const withFuel = new Set<string>();
  const list = [...days];
  for (const d of list) if (d.amount !== null && d.amount > 0) withFuel.add(d.vehicleId);
  let km = 0;
  let amount = 0;
  const dates = new Set<string>();
  for (const d of list) {
    if (!withFuel.has(d.vehicleId)) continue;
    km += d.km;
    if (d.amount !== null && d.amount > 0) {
      amount += d.amount;
      dates.add(d.date);
    }
  }
  return { km: Math.round(km), amount: r2(amount), ratio: r3(consumptionRatio(energy, km, amount)), days: dates.size, vehicles: withFuel.size };
}

/** Km e consumo do período de um carro que tem registro de consumo nele, sem arredondar. */
export interface FuelledCar {
  km: number;
  amount: number;
}

/**
 * Os totais do período abertos por carro, com a regra de `totalsOf`: só entra o carro que tem
 * algum registro de consumo no período, com todo o km dele e o consumo dos dias com registro.
 * A soma de todos os carros é o total da frota.
 */
export function fuelledCars(days: Iterable<CarDay>): Map<string, FuelledCar> {
  const list = [...days];
  const out = new Map<string, FuelledCar>();
  for (const d of list) if (d.amount !== null && d.amount > 0 && !out.has(d.vehicleId)) out.set(d.vehicleId, { km: 0, amount: 0 });
  for (const d of list) {
    const car = out.get(d.vehicleId);
    if (!car) continue;
    car.km += d.km;
    if (d.amount !== null && d.amount > 0) car.amount += d.amount;
  }
  return out;
}

/** Os totais de um grupo de carros: a soma dos carros dele, com o arredondamento de `totalsOf`. */
export function groupTotals(energy: VehicleTechnology, cars: Map<string, FuelledCar>, vehicleIds: Iterable<string>): { km: number; amount: number; ratio: number | null; vehicles: number } {
  let km = 0;
  let amount = 0;
  let vehicles = 0;
  for (const id of new Set(vehicleIds)) {
    const car = cars.get(id);
    if (!car) continue;
    km += car.km;
    amount += car.amount;
    vehicles += 1;
  }
  return { km: Math.round(km), amount: r2(amount), ratio: r3(consumptionRatio(energy, km, amount)), vehicles };
}

/** Série diária do período, com os dias sem dado em zero (para o eixo não pular). */
export function dailySeries(energy: VehicleTechnology, days: Iterable<CarDay>, from: string, to: string, onlyWithFuel = true): ConsumptionDayPoint[] {
  const list = [...days];
  const withFuel = new Set<string>();
  for (const d of list) if (d.amount !== null && d.amount > 0) withFuel.add(d.vehicleId);
  const byDate = new Map<string, { km: number; amount: number; vehicles: Set<string> }>();
  for (let d = from; d <= to; d = addDays(d, 1)) byDate.set(d, { km: 0, amount: 0, vehicles: new Set() });
  for (const d of list) {
    if (onlyWithFuel && !withFuel.has(d.vehicleId)) continue;
    const slot = byDate.get(d.date);
    if (!slot) continue;
    slot.km += d.km;
    if (d.amount !== null && d.amount > 0) {
      slot.amount += d.amount;
      slot.vehicles.add(d.vehicleId);
    }
  }
  const rows = [...byDate.entries()].map(([date, s]) => ({ date, km: Math.round(s.km), amount: r2(s.amount), vehicles: s.vehicles.size }));
  return rows.map((r, i) => {
    const win = rows.slice(Math.max(0, i - 6), i + 1).filter((w) => w.amount > 0);
    const wk = win.reduce((s, w) => s + w.km, 0);
    const wa = win.reduce((s, w) => s + w.amount, 0);
    return {
      ...r,
      ratio: r3(r.amount > 0 && r.km > 0 ? consumptionRatio(energy, r.km, r.amount) : null),
      rolling7: r3(win.length >= 3 ? consumptionRatio(energy, wk, wa) : null),
    };
  });
}

export function monthPoint(energy: VehicleTechnology, month: string, days: Iterable<CarDay>): ConsumptionMonthPoint {
  const t = totalsOf(energy, days);
  return { month, km: t.km, amount: t.amount, ratio: t.ratio, vehicles: t.vehicles };
}

/** Por carro: km, consumo, rendimento, dias com dado e dias rodados sem registro. */
export function perVehicle(energy: VehicleTechnology, days: Iterable<CarDay>): Map<string, { km: number; amount: number; days: number; kmNoFuel: number; fuelNoKm: number; tech: string | null; ratio: number | null }> {
  const acc = new Map<string, { km: number; amount: number; days: number; kmNoFuel: number; fuelNoKm: number; tech: string | null; ratio: number | null }>();
  for (const d of days) {
    const cur = acc.get(d.vehicleId) ?? { km: 0, amount: 0, days: 0, kmNoFuel: 0, fuelNoKm: 0, tech: null, ratio: null };
    cur.km += d.km;
    if (d.amount !== null && d.amount > 0) {
      cur.amount += d.amount;
      cur.days += 1;
      cur.tech = cur.tech ?? d.tech;
      if (d.km <= 0) cur.fuelNoKm += 1;
    } else if (d.km > 0) cur.kmNoFuel += 1;
    acc.set(d.vehicleId, cur);
  }
  for (const v of acc.values()) {
    v.km = Math.round(v.km);
    v.amount = r2(v.amount);
    v.ratio = v.days > 0 ? r3(consumptionRatio(energy, v.km, v.amount)) : null;
  }
  return acc;
}

export interface VehicleComparison {
  rows: ConsumptionVehicleRow[];
  byTech: ConsumptionTechGroup[];
  quality: ConsumptionQuality;
}

/**
 * Compara cada carro com o grupo (tecnologia da planilha). A referência do
 * grupo é a mediana do rendimento dos carros com amostra suficiente — um
 * carro com defeito não arrasta a régua dos outros.
 */
export function compareVehicles(
  energy: VehicleTechnology,
  vehicles: VehicleInfo[],
  days: Iterable<CarDay>,
  fallbackTech: (v: VehicleInfo) => string,
  stalls: Map<string, ConsumptionStall[]> = new Map(),
): VehicleComparison {
  const list = [...days];
  const per = perVehicle(energy, list);
  const infoById = new Map(vehicles.map((v) => [v.id, v]));

  type Draft = Omit<ConsumptionVehicleRow, 'reference' | 'deviation' | 'flag'>;
  const drafts: Draft[] = [];
  for (const v of vehicles) {
    const p = per.get(v.id);
    const stall = stalls.get(v.id)?.[0] ?? null;
    // Carro cujo período inteiro foi odômetro parado continua na lista (com a etiqueta), sem número.
    if (!p || (p.km <= 0 && p.days === 0)) {
      if (stall) drafts.push({ vehicleId: v.id, code: v.code, plate: v.plate, model: v.model, vehicleClass: v.vehicleClass, tech: fallbackTech(v), km: 0, amount: 0, ratio: null, days: 0, daysKmWithoutFuel: 0, stall });
      continue;
    }
    drafts.push({ vehicleId: v.id, code: v.code, plate: v.plate, model: v.model, vehicleClass: v.vehicleClass, tech: p.tech ?? fallbackTech(v), km: p.km, amount: p.amount, ratio: p.ratio, days: p.days, daysKmWithoutFuel: p.kmNoFuel, stall });
  }

  const groups = new Map<string, Draft[]>();
  for (const d of drafts) {
    const g = groups.get(d.tech) ?? [];
    g.push(d);
    groups.set(d.tech, g);
  }

  const rows: ConsumptionVehicleRow[] = [];
  const byTech: ConsumptionTechGroup[] = [];
  for (const [tech, members] of groups) {
    const sample = members.filter((m) => m.days >= CONSUMPTION_MIN_DAYS && m.ratio !== null).map((m) => m.ratio as number);
    const reference = r3(median(sample));
    let high = 0;
    let watch = 0;
    let km = 0;
    let amount = 0;
    let withData = 0;
    for (const m of members) {
      const deviation = r3(consumptionDeviation(energy, m.ratio, reference));
      const flag = consumptionFlagOf(deviation, m.days, m.km > 0);
      if (flag === ConsumptionFlag.HIGH) high += 1;
      if (flag === ConsumptionFlag.WATCH) watch += 1;
      if (m.days > 0) {
        km += m.km;
        amount += m.amount;
        withData += 1;
      }
      rows.push({ ...m, reference, deviation, flag });
    }
    byTech.push({ tech, vehicles: withData, km: Math.round(km), amount: r2(amount), ratio: r3(consumptionRatio(energy, km, amount)), reference, high, watch });
  }

  // Grupos do maior para o menor (em carros); carros do pior para o melhor rendimento.
  // Quem tem poucos dias não entra na comparação e fica depois dos comparáveis; sem dado por último.
  byTech.sort((a, b) => b.vehicles - a.vehicles || a.tech.localeCompare(b.tech));
  const tier = (r: ConsumptionVehicleRow) => (r.flag === ConsumptionFlag.NO_DATA ? 2 : r.flag === ConsumptionFlag.FEW_DAYS ? 1 : 0);
  rows.sort((a, b) => {
    const da = a.deviation ?? -Infinity;
    const db = b.deviation ?? -Infinity;
    return tier(a) - tier(b) || db - da || a.code.localeCompare(b.code);
  });

  let lastDate: string | null = null;
  let lastKmDate: string | null = null;
  let daysKmWithoutFuel = 0;
  let daysFuelWithoutKm = 0;
  const kmNoFuelByCar = new Map<string, string[]>();
  const fuelNoKmByCar = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, d: CarDay) => map.set(d.vehicleId, [...(map.get(d.vehicleId) ?? []), d.date]);
  for (const d of list) {
    if (d.amount !== null && d.amount > 0) {
      if (!lastDate || d.date > lastDate) lastDate = d.date;
      if (d.km <= 0) {
        daysFuelWithoutKm += 1;
        add(fuelNoKmByCar, d);
      }
    } else if (d.km > 0) {
      daysKmWithoutFuel += 1;
      add(kmNoFuelByCar, d);
    }
    if (d.km > 0 && (!lastKmDate || d.date > lastKmDate)) lastKmDate = d.date;
  }
  // Lista por carro, do que mais dias tem para o que menos; as datas mais recentes primeiro, com teto.
  const qualityCars = (map: Map<string, string[]>): ConsumptionQualityCar[] =>
    [...map.entries()]
      .filter(([id]) => infoById.has(id))
      .map(([id, dates]) => ({ vehicleId: id, code: infoById.get(id)!.code, plate: infoById.get(id)!.plate, days: dates.length, dates: [...dates].sort().reverse().slice(0, CONSUMPTION_QUALITY_MAX_DATES) }))
      .sort((a, b) => b.days - a.days || a.code.localeCompare(b.code));
  const vehiclesWithoutData = rows.filter((r) => r.flag === ConsumptionFlag.NO_DATA && infoById.has(r.vehicleId)).length;
  const stalledVehicles = [...stalls.entries()]
    .filter(([id, s]) => infoById.has(id) && s.length > 0)
    .map(([id, s]) => ({ vehicleId: id, code: infoById.get(id)!.code, from: s[0]!.from, to: s[s.length - 1]!.to }))
    .sort((a, b) => a.code.localeCompare(b.code));

  return { rows, byTech, quality: { vehiclesWithoutData, daysKmWithoutFuel, daysFuelWithoutKm, lastDate, lastKmDate, missingDates: [], stalledVehicles, kmWithoutFuel: qualityCars(kmNoFuelByCar), fuelWithoutKm: qualityCars(fuelNoKmByCar) } };
}
