import { createHash } from 'node:crypto';
import {
  RECOMMENDATIONS_MAX_OPEN,
  type RecommendedActionGain,
  type RecommendedActionKind,
  type RecommendedActionPart,
  type RecommendedActionVehicle,
  type RecommendedAction,
} from '@app/shared';

/**
 * Ações recomendadas, sem banco: dos números da frota nos últimos 90 dias saem os candidatos,
 * o ganho de cada um e a ordem. A IA só reescreve título e motivo depois (e pode reordenar);
 * os números e o que a confirmação dispara vêm daqui.
 *
 * Ganho (potencial, pelo que aconteceu no período da conta):
 *  - Inspeção dirigida e em grupo: as voltas do sistema (quebra do mesmo sistema até 30 dias depois
 *    da anterior) são as quebras evitáveis; o custo evitável é a parte do custo de peças de
 *    corretiva daquele sistema que coube às voltas.
 *  - Preventiva (encaixar, antecipar, peça): o excesso do carro sobre a frota — quebras acima do
 *    que a frota teria no mesmo km, e custo corretivo acima do custo por km da frota.
 * MKBF da frota com as quebras evitadas = km ÷ (quebras − evitadas). Custo por mês = custo do
 * período × 30 ÷ dias do período. O resumo soma as ações sem contar o mesmo carro além do que ele
 * quebrou e gastou.
 */

/** Sistemas que não viram inspeção: rotina de garagem e diversos não apontam para uma peça. */
const NOT_INSPECTABLE = new Set(['routine', 'misc']);

/**
 * O sistema como o título fala: curto, sem os dois-pontos da classificação, e com o artigo
 * ("Inspecionar a transmissão de 12 carros"; "41 quebras de transmissão").
 */
export const SYSTEM_NAMES: Record<string, { noun: string; the: string }> = {
  lighting: { noun: 'iluminação', the: 'a iluminação' },
  electrical: { noun: 'parte elétrica', the: 'a parte elétrica' },
  charging: { noun: 'partida e carga', the: 'a partida e a carga' },
  doors: { noun: 'portas', the: 'as portas' },
  accessibility: { noun: 'acessibilidade', the: 'a acessibilidade' },
  onboard: { noun: 'embarcados', the: 'os embarcados' },
  glass: { noun: 'vidros e limpadores', the: 'os vidros e limpadores' },
  body: { noun: 'carroceria', the: 'a carroceria' },
  cabin: { noun: 'salão de passageiros', the: 'o salão de passageiros' },
  engine: { noun: 'motor', the: 'o motor' },
  cooling: { noun: 'arrefecimento', the: 'o arrefecimento' },
  fuel: { noun: 'combustível e Arla', the: 'o combustível e o Arla' },
  fluids: { noun: 'óleos e filtros', the: 'os óleos e filtros' },
  brakes: { noun: 'freios', the: 'os freios' },
  air: { noun: 'ar comprimido', the: 'o ar comprimido' },
  suspension: { noun: 'suspensão', the: 'a suspensão' },
  steering: { noun: 'direção', the: 'a direção' },
  transmission: { noun: 'transmissão', the: 'a transmissão' },
  wheels: { noun: 'rodas e cubos', the: 'as rodas e cubos' },
  hvac: { noun: 'ar-condicionado', the: 'o ar-condicionado' },
  tires: { noun: 'pneus', the: 'os pneus' },
};
const systemOf = (f: { family: string; label: string }) => SYSTEM_NAMES[f.family] ?? { noun: lowerFirst(f.label), the: lowerFirst(f.label) };
function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}
/** Voltas mínimas para a inspeção dirigida de um carro. */
export const INSPECT_MIN_RETURNS = 2;
/** Inspeção em grupo: carros do mesmo modelo com o sistema quebrando, e voltas somadas. */
export const CAMPAIGN_MIN_CARS = 3;
export const CAMPAIGN_MIN_RETURNS = 2;
/** O sistema quebra no modelo pelo menos tantas vezes mais que na frota, no mesmo km: defeito concentrado. */
export const CAMPAIGN_MIN_RATIO = 1.5;
/** Inspeções em grupo numa análise, no máximo (as de mais ganho). */
export const CAMPAIGN_MAX = 3;
/** Preventiva antecipada: carro com pelo menos tantas quebras e a janela a até tantos km. */
export const ADVANCE_MIN_BREAKDOWNS = 3;
export const ADVANCE_MAX_KM = 3000;
export const ADVANCE_MAX_CARS = 5;
/** Inspeção em grupo: no máximo tantos carros numa ação. */
export const CAMPAIGN_MAX_CARS = 12;
/** Peça antecipada não mexe em quebra: entra no meio da ordem, sem dominar a régua. */
const PARTS_SCORE = 0.6;
/** O carro está na oficina agora: o encaixe sobe um pouco na ordem (a chance passa quando ele sair). */
const URGENT_BONUS = 0.3;
/** Entre as ações mostradas, no máximo tantas do mesmo tipo: a lista mostra caminhos diferentes. */
const MAX_PER_KIND = 2;
/** Peça antecipada: no máximo tantos carros listados no painel. */
const PARTS_MAX_CARS = 30;

export interface EngineCar {
  vehicleId: string;
  code: string;
  ccoPrefix: string | null;
  /** "modelo · tecnologia". */
  model: string | null;
  /** Chave e nome do grupo da inspeção em grupo (modelo do carro). */
  groupKey: string | null;
  groupLabel: string | null;
  breakdowns: number;
  km: number;
  correctiveCost: number;
  /** OS aberta do carro (qualquer etapa): a inspeção não abre outra em cima dela. */
  openWorkOrder: { id: string; code: string } | null;
}

export interface EngineFamily {
  vehicleId: string;
  family: string;
  label: string;
  /** Voltas do sistema no período. */
  returns: number;
  /** Quebras do sistema envolvidas (as voltas e as que elas repetem). */
  episodes: number;
  /** Custo de peças de corretiva nas fichas de quebra do sistema, no período. */
  cost: number;
  /** O defeito que mais se repete, quando há. */
  topItem: string | null;
}

export interface EngineRangeItem {
  vehicleId: string;
  packageId: string;
  packageName: string;
  triggerKm: number;
  kmToTrigger: number;
  seizeInto: { id: string; code: string } | null;
  /** A preventiva já está encaixada e correndo. */
  inProgress: boolean;
  tasks: number;
  minutes: number;
}

export interface EngineTimelineRow {
  vehicleId: string;
  packageId: string | null;
  packageName: string | null;
  windowKm: number | null;
  kmToWindow: number | null;
  /** Vencida pela conta do cartão (passou do limite da tolerância sem serviço). Sem o campo, vale o km: gatilho já passado. */
  overdue?: boolean;
  scheduleId: string | null;
  /** Minutos de execução do pacote que vence (soma das tarefas, a mesma conta do encaixe). Sem o campo ou zerado: duração desconhecida. */
  minutes?: number | null;
}

/** Onde o carro está em relação à janela: vencida só com o limite da tolerância passado; depois do gatilho e antes dele, na tolerância. */
function windowText(t: EngineTimelineRow, overdue: string, inTolerance: string, ahead: string): string {
  const km = t.kmToWindow ?? 0;
  if (t.overdue ?? km <= 0) return overdue;
  return km <= 0 ? inTolerance : `${ahead} ${int(km)} km`;
}

export interface EngineParts {
  /** Preventivas dos próximos 7 dias (programadas ou pela linha do tempo). */
  preventives: { vehicleId: string; packageName: string; day: string }[];
  parts: RecommendedActionPart[];
}

export interface EngineInput {
  /** O período da conta e a frota nele. */
  baseline: { from: string; to: string; km: number; breakdowns: number; correctiveCost: number };
  cars: EngineCar[];
  families: EngineFamily[];
  range: EngineRangeItem[];
  timeline: EngineTimelineRow[];
  parts: EngineParts;
  /** Dia de hoje (AAAA-MM-DD) e o dia sugerido para a parada antecipada. */
  today: string;
  plannedDate: string;
  /** Chaves feitas ou dispensadas há pouco: ficam fora antes da ordem, sem ocupar lugar. */
  exclude?: string[];
}

/** O que a ação pode evitar em cada carro (a base do ganho e do resumo). */
export interface CarShare {
  vehicleId: string;
  breakdowns: number;
  cost: number;
  /** O que o carro quebrou e gastou no período: o teto dele somando todas as ações. */
  capBreakdowns: number;
  capCost: number;
}

export interface Candidate {
  key: string;
  kind: RecommendedActionKind;
  title: string;
  reason: string;
  button: string;
  vehicles: RecommendedActionVehicle[];
  steps: string[];
  detail: RecommendedAction['detail'];
  shares: CarShare[];
  /** Ação que vence logo (o carro está na oficina agora): sobe na ordem. */
  urgent: boolean;
  /** Fatos para a IA redigir (só números que a tela também mostra). */
  facts: Record<string, unknown>;
  /** Preventiva antecipada: o pacote e o km de cada carro, para programar a parada. */
  targets?: { vehicleId: string; packageId: string; packageName: string; targetKm: number; workOrderId?: string }[];
  gain: RecommendedActionGain;
  score: number;
}

const int = (n: number) => Math.round(n).toLocaleString('pt-BR');
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
const carName = (c: { ccoPrefix: string | null; code: string }) => c.ccoPrefix ?? c.code;
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** Dias do período, contando os dois extremos. */
export function spanDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

/** MKBF da frota hoje e com `avoided` quebras a menos. */
export function mkbfWith(km: number, breakdowns: number, avoided: number): { now: number | null; after: number | null; gain: number } {
  const now = breakdowns > 0 ? km / breakdowns : null;
  if (now === null) return { now: null, after: null, gain: 0 };
  const left = Math.max(1, breakdowns - Math.max(0, avoided));
  const after = km / left;
  return { now: Math.round(now), after: Math.round(after), gain: Math.max(0, Math.round(after) - Math.round(now)) };
}

/** Excesso do carro sobre a frota no mesmo km: quebras e custo corretivo acima do esperado. */
export function excessOf(car: EngineCar, base: EngineInput['baseline']): CarShare {
  const rate = base.km > 0 ? base.breakdowns / base.km : 0;
  const costRate = base.km > 0 ? base.correctiveCost / base.km : 0;
  return shareOf(car, Math.max(0, car.breakdowns - car.km * rate), Math.max(0, car.correctiveCost - car.km * costRate));
}

/** A parte de um carro numa ação, já com o teto dele. */
export function shareOf(car: EngineCar, breakdowns: number, cost: number): CarShare {
  return {
    vehicleId: car.vehicleId,
    breakdowns: Math.min(breakdowns, car.breakdowns),
    cost: Math.min(cost, car.correctiveCost),
    capBreakdowns: car.breakdowns,
    capCost: car.correctiveCost,
  };
}

/** O ganho de um conjunto de carros, com o limite de cada carro (o que ele quebrou e gastou). */
export function gainOf(shares: CarShare[], base: EngineInput['baseline']): Omit<RecommendedActionGain, 'level' | 'note'> {
  const byCar = new Map<string, CarShare>();
  for (const s of shares) {
    const cur = byCar.get(s.vehicleId) ?? { ...s, breakdowns: 0, cost: 0 };
    cur.breakdowns += s.breakdowns;
    cur.cost += s.cost;
    byCar.set(s.vehicleId, cur);
  }
  let breakdowns = 0;
  let cost = 0;
  for (const s of byCar.values()) {
    breakdowns += Math.min(s.breakdowns, s.capBreakdowns);
    cost += Math.min(s.cost, s.capCost);
  }
  const days = spanDays(base.from, base.to);
  const m = mkbfWith(base.km, base.breakdowns, breakdowns);
  return {
    breakdowns: Math.round(breakdowns * 10) / 10,
    mkbfNow: m.now,
    mkbfAfter: m.after,
    mkbfGain: m.gain,
    costMonth: days > 0 ? Math.round((cost * 30) / days) : 0,
  };
}

function vehicleOf(car: EngineCar, note: string | null): RecommendedActionVehicle {
  return {
    vehicleId: car.vehicleId,
    code: car.code,
    ccoPrefix: car.ccoPrefix,
    model: car.model,
    note,
    blocked: car.openWorkOrder ? `já tem a ${car.openWorkOrder.code} aberta` : null,
  };
}

/** "vence em 420 km", "vence agora", "venceu há 1.200 km". */
function dueText(kmToTrigger: number): string {
  if (kmToTrigger > 0) return `vence em ${int(kmToTrigger)} km`;
  if (kmToTrigger === 0) return 'vence agora';
  return `venceu há ${int(-kmToTrigger)} km`;
}

/** "~45 min", "~4h", "~1h30". */
function timeText(minutes: number): string {
  if (minutes <= 0) return 'sem previsão';
  if (minutes < 60) return `~${Math.max(5, Math.round(minutes / 5) * 5)} min`;
  const half = Math.round(minutes / 30) / 2;
  const h = Math.floor(half);
  return half % 1 ? `~${h}h30` : `~${h}h`;
}

/** A duração do pacote em horas, de meia em meia (mínimo 0,5); sem duração conhecida, null (a tela usa 7 h). */
export function packageHours(minutes: number | null | undefined): number | null {
  return minutes && minutes > 0 ? Math.max(0.5, Math.round((minutes / 60) * 2) / 2) : null;
}

/** Chave curta e estável de um conjunto (a ordem não importa). */
export const keyHash = (ids: string[]) => createHash('sha1').update([...ids].sort().join(',')).digest('hex').slice(0, 16);

const dayBr = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

/** Todos os candidatos, já com o ganho, o nível e a ordem; no máximo `RECOMMENDATIONS_MAX_OPEN`. */
export function recommend(input: EngineInput, max = RECOMMENDATIONS_MAX_OPEN): Candidate[] {
  const base = input.baseline;
  const cars = new Map(input.cars.map((c) => [c.vehicleId, c]));
  const out: Omit<Candidate, 'gain' | 'score'>[] = [];

  // 1. Encaixar preventiva: os carros que já estão na oficina com a preventiva na faixa, numa ação só.
  const seizable = input.range
    .filter((r) => r.seizeInto && !r.inProgress && cars.has(r.vehicleId))
    .map((r) => ({ r, car: cars.get(r.vehicleId)!, ex: excessOf(cars.get(r.vehicleId)!, base) }))
    .sort((a, b) => b.ex.breakdowns - a.ex.breakdowns || a.r.kmToTrigger - b.r.kmToTrigger);
  const seized = new Set(seizable.map((x) => x.car.vehicleId));
  if (seizable.length) {
    const n = seizable.length;
    const one = seizable[0]!;
    const minutes = seizable.reduce((s, x) => s + x.r.minutes, 0);
    out.push({
      key: `SEIZE:${keyHash(seizable.map((x) => `${x.car.vehicleId}:${x.r.packageId}`))}`,
      kind: 'SEIZE',
      title: n === 1 ? `Encaixar a preventiva do carro ${carName(one.car)}` : `Encaixar a preventiva de ${n} carros que já estão na oficina`,
      reason:
        n === 1
          ? `Já está na oficina pela ${one.r.seizeInto!.code}, e a preventiva ${one.r.packageName} ${dueText(one.r.kmToTrigger)}.`
          : `Estão parados na oficina e a preventiva de cada um já está na faixa: fazer agora evita uma parada só para ela.`,
      button: n === 1 ? 'Encaixar preventiva' : `Encaixar ${n} preventivas`,
      vehicles: seizable.map((x) => ({
        ...vehicleOf(x.car, `${x.r.seizeInto!.code} · ${x.r.packageName} ${dueText(x.r.kmToTrigger)}`),
        blocked: null,
        // A duração do pacote em meia hora, para o simulador do mês na confirmação.
        hours: packageHours(x.r.minutes),
      })),
      steps: [
        n === 1
          ? `Abre uma OS de preventiva com ${one.r.tasks} ${plural(one.r.tasks, 'tarefa', 'tarefas')}, ligada à ${one.r.seizeInto!.code}.`
          : 'Abre uma OS de preventiva para cada carro marcado, ligada à OS que já segura o carro.',
        n === 1 ? `A previsão do carro ganha ${timeText(one.r.minutes)}; as duas OS saem juntas.` : `Cada previsão ganha o tempo da sua preventiva (${timeText(minutes)} no total); as OS saem juntas.`,
        n === 1 ? 'Nenhuma parada nova: o carro já está na oficina.' : 'Nenhuma parada nova: os carros já estão na oficina.',
      ],
      detail:
        n === 1
          ? { packageId: one.r.packageId, packageName: one.r.packageName, targetKm: one.r.triggerKm, workOrderId: one.r.seizeInto!.id, workOrderCode: one.r.seizeInto!.code }
          : {},
      targets: seizable.map((x) => ({ vehicleId: x.car.vehicleId, packageId: x.r.packageId, packageName: x.r.packageName, targetKm: x.r.triggerKm, workOrderId: x.r.seizeInto!.id })),
      shares: seizable.map((x) => x.ex),
      urgent: true,
      facts: {
        tipo: 'encaixar preventiva',
        carros: seizable.map((x) => ({ carro: carName(x.car), os: x.r.seizeInto!.code, pacote: x.r.packageName, situacao: dueText(x.r.kmToTrigger), quebras90d: x.car.breakdowns })),
      },
    });
  }

  // 2. Inspeção em grupo: o mesmo sistema quebrando em vários carros do mesmo modelo.
  const byGroup = new Map<string, EngineFamily[]>();
  for (const f of input.families) {
    if (NOT_INSPECTABLE.has(f.family) || f.episodes === 0) continue;
    const car = cars.get(f.vehicleId);
    if (!car?.groupKey) continue;
    const k = `${car.groupKey}|${f.family}`;
    byGroup.set(k, [...(byGroup.get(k) ?? []), f]);
  }
  // Quebras de cada sistema na frota inteira e km de cada modelo: a régua da concentração.
  const fleetEpisodes = new Map<string, number>();
  for (const f of input.families) fleetEpisodes.set(f.family, (fleetEpisodes.get(f.family) ?? 0) + f.episodes);
  const groupKm = new Map<string, number>();
  for (const c of input.cars) if (c.groupKey) groupKm.set(c.groupKey, (groupKm.get(c.groupKey) ?? 0) + c.km);
  const campaigns: { k: string; fams: EngineFamily[]; ratio: number }[] = [];
  for (const [k, fams] of byGroup) {
    const returns = fams.reduce((s, f) => s + f.returns, 0);
    if (fams.length < CAMPAIGN_MIN_CARS || returns < CAMPAIGN_MIN_RETURNS) continue;
    const family = fams[0]!.family;
    const km = groupKm.get(k.slice(0, k.lastIndexOf('|'))) ?? 0;
    const episodes = fams.reduce((s, f) => s + f.episodes, 0);
    const fleetRate = base.km > 0 ? (fleetEpisodes.get(family) ?? 0) / base.km : 0;
    const ratio = km > 0 && fleetRate > 0 ? episodes / km / fleetRate : 0;
    if (ratio < CAMPAIGN_MIN_RATIO) continue;
    campaigns.push({ k, fams, ratio });
  }
  campaigns.sort((a, b) => b.fams.reduce((s, f) => s + f.returns, 0) - a.fams.reduce((s, f) => s + f.returns, 0));
  const inCampaign = new Set<string>();
  for (const { k, fams, ratio } of campaigns.slice(0, CAMPAIGN_MAX)) {
    const sorted = [...fams].sort((a, b) => b.returns - a.returns || b.episodes - a.episodes).slice(0, CAMPAIGN_MAX_CARS);
    const free = sorted.filter((f) => !cars.get(f.vehicleId)?.openWorkOrder);
    if (free.length < CAMPAIGN_MIN_CARS) continue;
    const first = cars.get(sorted[0]!.vehicleId)!;
    const label = sorted[0]!.label;
    const sys = systemOf(sorted[0]!);
    const times = Math.round(ratio * 10) / 10;
    const episodes = sorted.reduce((s, f) => s + f.episodes, 0);
    const ret = sorted.reduce((s, f) => s + f.returns, 0);
    for (const f of sorted) inCampaign.add(`${f.vehicleId}|${f.family}`);
    out.push({
      key: `CAMPAIGN:${k}`,
      kind: 'CAMPAIGN',
      title: `Inspecionar ${sys.the} de ${free.length} carros ${first.groupLabel}`,
      reason: `Esse modelo tem ${times.toLocaleString('pt-BR')} ${times < 2 ? 'vez' : 'vezes'} mais quebras de ${sys.noun} que a frota: ${int(episodes)} em 90 dias nesses carros, ${int(ret)} ${plural(ret, 'voltou', 'voltaram')} em menos de 30 dias.`,
      button: `Abrir ${free.length} inspeções`,
      vehicles: sorted.map((f) => vehicleOf(cars.get(f.vehicleId)!, `${f.episodes} ${plural(f.episodes, 'quebra', 'quebras')} de ${sys.noun}${f.returns ? `, ${f.returns} ${plural(f.returns, 'voltou', 'voltaram')}` : ''}`)),
      steps: [
        'Abre uma OS de inspeção para cada carro marcado, em Aguarda atuação.',
        'Os carros continuam rodando. Nenhum conta como parado.',
        'O Líder vê as OS na Garagem e inspeciona quando cada carro recolher.',
      ],
      detail: { system: label, service: `Inspeção dirigida: ${label} (quebras repetidas no modelo)`, group: first.groupLabel ?? undefined },
      // Só os carros que recebem a inspeção (o que já tem OS aberta fica fora da conta).
      shares: free.map((f) => shareOf(cars.get(f.vehicleId)!, f.returns, f.episodes > 0 ? (f.cost * f.returns) / f.episodes : 0)),
      urgent: false,
      facts: { tipo: 'inspeção em grupo', sistema: sys.noun, grupo: first.groupLabel, carros: free.length, quebras90d: episodes, voltas: ret, vezesAcimaDaFrota: times },
    });
  }

  // 3. Inspeção dirigida: o mesmo sistema voltando num carro (fora das inspeções em grupo).
  for (const f of input.families) {
    if (NOT_INSPECTABLE.has(f.family) || f.returns < INSPECT_MIN_RETURNS || inCampaign.has(`${f.vehicleId}|${f.family}`)) continue;
    const car = cars.get(f.vehicleId);
    if (!car || car.openWorkOrder) continue;
    const sys = systemOf(f);
    out.push({
      key: `INSPECT:${car.vehicleId}:${f.family}`,
      kind: 'INSPECT',
      title: `Inspecionar ${sys.the} do carro ${carName(car)}`,
      reason: `${int(f.episodes)} quebras de ${sys.noun} em 90 dias; ${int(f.returns)} ${plural(f.returns, 'voltou', 'voltaram')} em menos de 30 dias${f.topItem ? `, quase sempre por ${lower(f.topItem)}` : ''}.`,
      button: 'Abrir inspeção',
      vehicles: [vehicleOf(car, `${f.episodes} quebras de ${sys.noun}, ${f.returns} ${plural(f.returns, 'voltou', 'voltaram')}`)],
      steps: [
        'Abre uma OS de inspeção para o carro, em Aguarda atuação.',
        'O carro continua rodando e não conta como parado.',
        'O Líder vê a OS na Garagem e faz a inspeção quando o carro recolher.',
      ],
      detail: { system: f.label, service: `Inspeção dirigida: ${f.label} (${f.returns} voltas em 90 dias)` },
      shares: [shareOf(car, f.returns, f.episodes > 0 ? (f.cost * f.returns) / f.episodes : 0)],
      urgent: false,
      facts: { tipo: 'inspeção dirigida', carro: carName(car), sistema: sys.noun, quebras90d: f.episodes, voltas: f.returns, defeitoQueMaisSeRepete: f.topItem },
    });
  }

  // 4. Preventiva antecipada: carros que quebram acima da frota e cuja preventiva está perto.
  const advance = input.timeline
    .map((t) => ({ t, car: cars.get(t.vehicleId) }))
    .filter(
      (x): x is { t: EngineTimelineRow; car: EngineCar } =>
        !!x.car &&
        !seized.has(x.car.vehicleId) &&
        !x.car.openWorkOrder &&
        !x.t.scheduleId &&
        !!x.t.packageId &&
        x.t.windowKm !== null &&
        x.t.kmToWindow !== null &&
        x.t.kmToWindow <= ADVANCE_MAX_KM &&
        x.car.breakdowns >= ADVANCE_MIN_BREAKDOWNS,
    )
    .map((x) => ({ ...x, ex: excessOf(x.car, base) }))
    .filter((x) => x.ex.breakdowns >= 1)
    .sort((a, b) => b.ex.breakdowns - a.ex.breakdowns || b.ex.cost - a.ex.cost)
    .slice(0, ADVANCE_MAX_CARS);
  if (advance.length) {
    const breaks = advance.reduce((s, x) => s + x.car.breakdowns, 0);
    const n = advance.length;
    // Com a conta do cartão, a janela do carro pode já estar vencida ou na tolerância (km depois do
    // gatilho): aí não é "antecipar", e a frase diz quantos estão em cada situação.
    const isOverdue = (t: EngineTimelineRow) => t.overdue ?? (t.kmToWindow ?? 0) <= 0;
    const nOverdue = advance.filter((x) => isOverdue(x.t)).length;
    const nTolerance = advance.filter((x) => !isOverdue(x.t) && (x.t.kmToWindow as number) <= 0).length;
    const aheadKm = advance.filter((x) => !isOverdue(x.t) && (x.t.kmToWindow as number) > 0).map((x) => x.t.kmToWindow as number);
    const allAhead = aheadKm.length === n;
    const where = [
      nOverdue ? `${int(nOverdue)} com a preventiva vencida` : null,
      nTolerance ? `${int(nTolerance)} já na tolerância` : null,
      aheadKm.length ? `${int(aheadKm.length)} com a preventiva em até ${int(Math.max(...aheadKm))} km` : null,
    ].filter((x): x is string => !!x);
    out.push({
      key: `ADVANCE:${keyHash(advance.map((x) => x.car.vehicleId))}`,
      kind: 'ADVANCE',
      title:
        n === 1
          ? `${allAhead ? 'Antecipar a preventiva' : nOverdue ? 'Programar a preventiva vencida' : 'Programar a preventiva'} do carro ${carName(advance[0]!.car)}`
          : `${allAhead ? 'Antecipar' : 'Programar'} a preventiva de ${n} carros que mais quebram`,
      reason:
        n === 1
          ? `Quebrou ${int(breaks)} vezes em 90 dias, acima da frota no mesmo km, e a preventiva ${windowText(advance[0]!.t, 'já venceu', 'já está na tolerância', 'vence em')}.`
          : allAhead
            ? `Somam ${int(breaks)} quebras em 90 dias, acima da frota no mesmo km, e a preventiva de cada um vence em até ${int(Math.max(...aheadKm))} km.`
            : `Somam ${int(breaks)} quebras em 90 dias, acima da frota no mesmo km: ${where.join(', ')}.`,
      button: n === 1 ? 'Programar preventiva' : `Programar ${n} preventivas`,
      vehicles: advance.map((x) => ({
        ...vehicleOf(x.car, `${x.car.breakdowns} quebras · ${x.t.packageName} ${windowText(x.t, 'vencida', 'na tolerância', 'em')}`),
        // A duração do pacote que vence, em meia hora: a liberação prevista de cada carro e o simulador do mês na confirmação.
        hours: packageHours(x.t.minutes),
      })),
      steps: [
        `Programa a parada preventiva de cada carro marcado para ${dayBr(input.plannedDate)} (você pode trocar o dia e a hora).`,
        'O Almoxarifado vê o kit na véspera e a oficina reserva a equipe.',
        'Os carros só saem da escala com kit e equipe confirmados, como toda preventiva.',
      ],
      detail: { plannedDate: input.plannedDate },
      targets: advance.map((x) => ({ vehicleId: x.car.vehicleId, packageId: x.t.packageId!, packageName: x.t.packageName ?? 'Preventiva', targetKm: x.t.windowKm! })),
      shares: advance.map((x) => x.ex),
      urgent: false,
      facts: {
        tipo: allAhead ? 'preventiva antecipada' : 'preventiva de carro que mais quebra (vencida, na tolerância ou próxima)',
        ...(allAhead ? {} : { situacao: { vencidas: nOverdue, naTolerancia: nTolerance, aFrente: aheadKm.length } }),
        carros: advance.map((x) => ({ carro: carName(x.car), quebras90d: x.car.breakdowns, pacote: x.t.packageName, kmAteAPreventiva: x.t.kmToWindow })),
      },
    });
  }

  // 5. Peça antecipada: peças do kit sem saldo para as preventivas da semana.
  if (input.parts.parts.length && input.parts.preventives.length) {
    const p = input.parts.preventives;
    const k = input.parts.parts.length;
    const ids = [...new Set(p.map((x) => x.vehicleId))];
    out.push({
      key: `PARTS:${keyHash(input.parts.parts.map((x) => x.materialId))}`,
      kind: 'PARTS',
      title: `Solicitar ${k} ${plural(k, 'peça', 'peças')} para as preventivas da semana`,
      reason: `${p.length} ${plural(p.length, 'preventiva vence', 'preventivas vencem')} em até 7 dias e ${k} ${plural(k, 'item do kit está', 'itens do kit estão')} sem saldo no Almoxarifado.`,
      button: 'Avisar o Almoxarifado',
      vehicles: ids.slice(0, PARTS_MAX_CARS).flatMap((id) => {
        const car = cars.get(id);
        const prev = p.find((x) => x.vehicleId === id)!;
        return car ? [{ ...vehicleOf(car, `${prev.packageName} · ${dayBr(prev.day)}`), blocked: null }] : [];
      }),
      steps: [
        'Envia ao Almoxarifado a lista das peças que faltam, com as quantidades.',
        'O aviso chega no sininho do time do Almoxarifado.',
        'A compra segue o processo de sempre; nada é comprado sozinho.',
      ],
      detail: { parts: input.parts.parts, preventives: p.length },
      // A peça não evita quebra por si: garante que as preventivas da semana não atrasem.
      shares: [],
      urgent: false,
      facts: { tipo: 'peça antecipada', preventivas7dias: p.length, pecasSemSaldo: input.parts.parts.map((x) => ({ peca: x.description, falta: x.missing, unidade: x.unit })) },
    });
  }

  // Ganho, ordem e nível (sem as decididas há pouco).
  const skip = new Set(input.exclude ?? []);
  const withGain = out.filter((c) => !skip.has(c.key)).map((c) => ({ ...c, g: gainOf(c.shares, base) }));
  const maxB = Math.max(0.0001, ...withGain.map((c) => c.g.breakdowns));
  const maxC = Math.max(0.0001, ...withGain.map((c) => c.g.costMonth));
  const ranked = withGain
    .map((c) => ({ ...c, score: c.kind === 'PARTS' ? PARTS_SCORE : c.g.breakdowns / maxB + c.g.costMonth / maxC + (c.urgent ? URGENT_BONUS : 0) }))
    .filter((c) => c.urgent || c.g.breakdowns > 0 || c.g.costMonth > 0 || c.kind === 'PARTS')
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  const picked: typeof ranked = [];
  const perKind = new Map<RecommendedActionKind, number>();
  for (const c of ranked) {
    if (picked.length >= max) break;
    if ((perKind.get(c.kind) ?? 0) >= MAX_PER_KIND) continue;
    picked.push(c);
    perKind.set(c.kind, (perKind.get(c.kind) ?? 0) + 1);
  }
  // Sobrou lugar (poucos tipos): completa com as de mais ganho que ficaram de fora.
  for (const c of ranked) {
    if (picked.length >= max) break;
    if (!picked.includes(c)) picked.push(c);
  }
  const scored = picked.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  // O nível (a barrinha) mede só o ganho em quebras e custo, entre as ações mostradas.
  const gainScore = (g: { breakdowns: number; costMonth: number }) => g.breakdowns / maxB + g.costMonth / maxC;
  const top = Math.max(0.0001, ...scored.filter((c) => c.kind !== 'PARTS').map((c) => gainScore(c.g)));
  return scored.map(({ g, ...c }) => {
    const v = c.kind === 'PARTS' ? 0 : gainScore(g);
    const level: 1 | 2 | 3 = v >= top * 0.66 ? 3 : v >= top * 0.33 ? 2 : 1;
    const prev = c.detail.preventives ?? 0;
    const note =
      c.kind === 'PARTS'
        ? `Evita atrasar ${prev} ${plural(prev, 'preventiva', 'preventivas')} por falta de peça`
        : g.breakdowns < 0.5 && c.kind === 'SEIZE'
          ? 'Evita parar o carro de novo só para a preventiva'
          : null;
    return { ...c, gain: { ...g, level, note } };
  });
}

/** O resumo "se você fizer as N ações": sem contar o mesmo carro além do que ele quebrou e gastou. */
export function summaryOf(candidates: Pick<Candidate, 'shares'>[], base: EngineInput['baseline']) {
  const g = gainOf(
    candidates.flatMap((c) => c.shares),
    base,
  );
  return { actions: candidates.length, breakdowns: g.breakdowns, mkbfAfter: g.mkbfAfter, mkbfGain: g.mkbfGain, costMonth: g.costMonth };
}
