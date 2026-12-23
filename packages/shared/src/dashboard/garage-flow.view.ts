import { GARAGE_FLOW_STAGES, type GarageFlow, type GarageFlowCar, type GarageFlowStage, type GarageFlowStageKey } from './garage-flow.schemas.js';

/**
 * Leitura do fluxo da garagem para a tela (cartão "Fluxo da garagem agora" do Dashboard): o que
 * a tela deriva do contrato, sem banco e sem texto. Funções puras, testadas em
 * apps/api/src/dashboard/garage-flow-view.spec.ts. Os textos ficam no dicionário da tela.
 */

/** Família de cor da etapa: a mesma da legenda do cartão e das outras telas. */
export type GarageFlowTone = 'waiting' | 'working' | 'stopped' | 'ready';
export const GARAGE_FLOW_TONE: Record<GarageFlowStageKey, GarageFlowTone> = {
  triage: 'waiting',
  field: 'working',
  queue: 'waiting',
  shop: 'working',
  inspection: 'working',
  cleaning: 'working',
  release: 'ready',
  part: 'stopped',
};

/**
 * Etapas em que o carro espera alguém: o relógio delas é o tempo de espera (o atraso é só a cor).
 * Nas outras (serviço), o relógio é o atraso pela previsão de saída. É a mesma divisão da API
 * (garage-flow.ts, SERVICE_STAGES): número da peça, frase e lista falam do mesmo relógio.
 */
export const GARAGE_FLOW_WAITING: ReadonlySet<GarageFlowStageKey> = new Set(['triage', 'field', 'queue', 'part']);

// --- Resposta da API: conferida num ponto só ------------------------------------------

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const count = (v: unknown): number => Math.max(0, Math.round(num(v) ?? 0));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function normalizeCar(raw: unknown, index: number): GarageFlowCar | null {
  if (!isRecord(raw)) return null;
  const code = text(raw.vehicleCode);
  if (!code) return null;
  const late = raw.late === true;
  const lateMinutes = num(raw.lateMinutes);
  return {
    vehicleId: text(raw.vehicleId) ?? `${code}#${index}`,
    vehicleCode: code,
    workOrderId: text(raw.workOrderId),
    workOrderCode: text(raw.workOrderCode),
    minutes: count(raw.minutes),
    late,
    lateMinutes: late && lateMinutes !== null ? Math.max(0, lateMinutes) : null,
    note: text(raw.note) ?? '',
  };
}
const normalizeCars = (raw: unknown): GarageFlowCar[] => (Array.isArray(raw) ? raw.flatMap((c, i) => normalizeCar(c, i) ?? []) : []);

function normalizeStage(key: GarageFlowStageKey, raw: unknown): GarageFlowStage {
  const r = isRecord(raw) ? raw : {};
  const cars = normalizeCars(r.cars);
  const max = (values: number[]) => (values.length ? Math.max(...values) : null);
  // A contagem nunca fica abaixo da lista que veio; atrasados nunca passam da contagem.
  const total = Math.max(count(r.count), cars.length);
  return {
    key,
    count: total,
    late: Math.min(total, num(r.late) !== null ? count(r.late) : cars.filter((c) => c.late).length),
    oldestMinutes: total === 0 ? null : (num(r.oldestMinutes) ?? max(cars.map((c) => c.minutes))),
    maxLateMinutes: num(r.maxLateMinutes) ?? max(cars.flatMap((c) => (c.lateMinutes !== null ? [c.lateMinutes] : []))),
    cars,
  };
}

/**
 * A resposta de GET /dashboard/flow, conferida antes de a tela usar. Campo faltando ou torto vira
 * o valor neutro (etapa vazia, zero, sem gargalo) em vez de derrubar a tela; resposta que não é um
 * fluxo (sem `stages` ou sem a frota) devolve nulo, e o cartão mostra o erro com "Tentar de novo".
 * Gargalo só vale se for uma etapa conhecida e com carro.
 */
export function normalizeGarageFlow(raw: unknown): GarageFlow | null {
  if (!isRecord(raw) || !isRecord(raw.stages) || num(raw.fleet) === null) return null;
  const rawStages = raw.stages;
  const stages = Object.fromEntries(GARAGE_FLOW_STAGES.map((key) => [key, normalizeStage(key, rawStages[key])])) as Record<GarageFlowStageKey, GarageFlowStage>;
  const fleet = count(raw.fleet);
  const running = Math.min(fleet, count(raw.running));
  const open = isRecord(raw.runningWithOpenOrder) ? raw.runningWithOpenOrder : {};
  const openCars = normalizeCars(open.cars);
  const openCount = Math.max(count(open.count), openCars.length);
  const neck = GARAGE_FLOW_STAGES.find((key) => key === raw.bottleneck) ?? null;
  return {
    generatedAt: text(raw.generatedAt) ?? '',
    fleet,
    running,
    out: num(raw.out) !== null ? Math.min(fleet, count(raw.out)) : fleet - running,
    runningWithOpenOrder: { count: openCount, deferred: num(open.deferred) !== null ? Math.min(openCount, count(open.deferred)) : null, cars: openCars },
    releasedToday: count(raw.releasedToday),
    stages,
    bottleneck: neck && stages[neck].count > 0 ? neck : null,
  };
}

/**
 * Quantos carros rodam com a ficha DEFERIDA pela Triagem: é o número do canal "deferido". Nulo
 * quando a resposta não diz a origem da ficha (API anterior): aí o canal fica sem número, porque
 * `count` soma também os carros marcados em Operação na Garagem, que nunca passaram pela Triagem.
 */
export function garageFlowDeferred(flow: GarageFlow): number | null {
  return flow.runningWithOpenOrder.deferred;
}

/** Os canais do desenho, na ordem em que são traçados. */
export const GARAGE_FLOW_CHANNELS = [
  'failure', // anel → Triagem: falha registrada
  'field', // Triagem → Socorro
  'recall', // Triagem → Fila: recolher
  'deferred', // Triagem → anel: deferido, segue rodando
  'towed', // Socorro → Fila: rebocado
  'solved', // Socorro → Volta a rodar: resolveu na rua
  'bay', // Fila → Oficina: entra na valeta
  'noPart', // Fila → Bacalhau: sem peça
  'partIn', // Bacalhau → Oficina: peça chegou
  'toInspection', // Oficina → Inspeção
  'toCleaning', // Oficina → Limpeza
  'fromInspection', // Inspeção → Liberação
  'fromCleaning', // Limpeza → Liberação
  'released', // Liberação → Volta a rodar
] as const;
export type GarageFlowChannel = (typeof GARAGE_FLOW_CHANNELS)[number];

/**
 * Onde há fluido de luz: o canal acende quando HÁ CARRO NA ETAPA A QUE ELE LEVA, pelo caminho
 * principal de chegada dela. O contrato diz onde cada carro está agora, não por onde ele veio;
 * por isso os caminhos alternativos (rebocado, resolveu na rua, peça chegou) nunca acendem: não
 * há dado que diga que um carro passou por eles.
 *
 *  - falha registrada: há evento na Triagem;
 *  - socorro: há atendimento na rua;
 *  - recolher: há carro na Fila;
 *  - deferido: há carro rodando com a ficha deferida pela Triagem (sem a origem da ficha na
 *    resposta, vale haver carro rodando com a ficha aberta);
 *  - entra na valeta: há carro na Oficina;
 *  - sem peça: há carro em Bacalhau;
 *  - Oficina → Inspeção / Limpeza: há carro na Inspeção / na Limpeza;
 *  - Inspeção e Limpeza → Liberação: há carro pronto para liberar (as duas terminaram);
 *  - liberado: houve liberação hoje.
 */
export function litGarageFlowChannels(flow: GarageFlow): Set<GarageFlowChannel> {
  const has = (key: GarageFlowStageKey) => (flow.stages[key]?.count ?? 0) > 0;
  const lit = new Set<GarageFlowChannel>();
  if (has('triage')) lit.add('failure');
  if (has('field')) lit.add('field');
  if (has('queue')) lit.add('recall');
  if ((garageFlowDeferred(flow) ?? flow.runningWithOpenOrder.count) > 0) lit.add('deferred');
  if (has('shop')) lit.add('bay');
  if (has('part')) lit.add('noPart');
  if (has('inspection')) lit.add('toInspection');
  if (has('cleaning')) lit.add('toCleaning');
  if (has('release')) {
    lit.add('fromInspection');
    lit.add('fromCleaning');
  }
  if (flow.releasedToday > 0) lit.add('released');
  return lit;
}

/** Carros nas etapas (a soma dos números das peças). */
export function garageFlowStagedCars(flow: GarageFlow): number {
  return GARAGE_FLOW_STAGES.reduce((sum, key) => sum + (flow.stages[key]?.count ?? 0), 0);
}

/**
 * Fora da rua e fora das etapas: o carro "fora de operação" (administrativo, sem OS andando).
 * `out` = etapas + estes; a tela diz quantos são para o fluxo fechar com o anel.
 */
export function garageFlowOutOfFlow(flow: GarageFlow): number {
  return Math.max(0, flow.out - garageFlowStagedCars(flow));
}

/** % da frota em operação agora, com uma casa; 0 sem frota. */
export function garageFlowRunningPct(flow: Pick<GarageFlow, 'fleet' | 'running'>): number {
  return flow.fleet > 0 ? Math.round((flow.running / flow.fleet) * 1000) / 10 : 0;
}

export interface GarageFlowDistribution {
  running: number;
  /** Triagem e fila da garagem. */
  waiting: number;
  /** Socorro, oficina, inspeção e limpeza: há gente atuando no carro. */
  working: number;
  /** Bacalhau: carro bloqueado por peça. */
  stopped: number;
  /** Liberação: pronto, falta só liberar. */
  ready: number;
  /** Fora de operação (administrativo, fora das etapas). */
  out: number;
}

/** A barra do rodapé: a frota inteira nas mesmas famílias e cores das etapas do diagrama. A soma é a frota. */
export function garageFlowDistribution(flow: GarageFlow): GarageFlowDistribution {
  const n = (key: GarageFlowStageKey) => flow.stages[key]?.count ?? 0;
  return {
    running: flow.running,
    waiting: n('triage') + n('queue'),
    working: n('field') + n('shop') + n('inspection') + n('cleaning'),
    stopped: n('part'),
    ready: n('release'),
    out: garageFlowOutOfFlow(flow),
  };
}

/** A linha de situação da peça. */
export type GarageFlowStageLine =
  | { kind: 'default' } // o que acontece na etapa
  | { kind: 'oldest'; minutes: number; single: boolean } // espera mais longa (etapa de espera com atraso)
  | { kind: 'late'; count: number }; // quantos atrasaram

/**
 * Sem atraso, a peça diz o que acontece nela. Com atraso (roxo), só o dado que É atraso: nas etapas
 * de espera, a espera mais longa quando o carro que mais espera é um dos atrasados; se o mais
 * antigo está no prazo (o atrasado é outro), quantos atrasaram. Nas de serviço, quantos atrasaram.
 */
export function garageFlowStageLine(stage: Pick<GarageFlowStage, 'key' | 'count' | 'late' | 'oldestMinutes'> & Partial<Pick<GarageFlowStage, 'cars'>>): GarageFlowStageLine {
  if (stage.count === 0 || stage.late === 0) return { kind: 'default' };
  if (GARAGE_FLOW_WAITING.has(stage.key) && stage.oldestMinutes !== null) {
    const cars = stage.cars ?? [];
    const oldest = cars.reduce<GarageFlowCar | null>((best, car) => (!best || car.minutes > best.minutes ? car : best), null);
    // Sem a lista (só os números), vale a regra da etapa: todos atrasados = o mais antigo atrasou.
    if (oldest ? oldest.late : stage.late === stage.count) return { kind: 'oldest', minutes: stage.oldestMinutes, single: stage.count === 1 };
  }
  return { kind: 'late', count: stage.late };
}

export interface GarageFlowReading {
  /** Carros fora da rua (frota − rodando). */
  out: number;
  /** Deles, quantos estão fora de operação, sem etapa. */
  outOfFlow: number;
  /**
   * O gargalo que a API escolheu, com os números da etapa; nulo sem carro em etapa. `clock` diz de
   * que relógio a frase fala, o mesmo da lista da etapa: 'wait' = a espera mais longa
   * (`oldestMinutes`); 'late' = os atrasados e o maior atraso (`maxLateMinutes`, nulo se a resposta
   * não trouxer o tamanho).
   */
  neck: { key: GarageFlowStageKey; count: number; late: number; oldestMinutes: number | null; maxLateMinutes: number | null; clock: 'wait' | 'late' } | null;
  /** Sem frota na resposta: não há o que ler. */
  empty: boolean;
}

/** Os números da frase de leitura do cartão. O sistema calcula; a tela só escreve. */
export function garageFlowReading(flow: GarageFlow): GarageFlowReading {
  const key = flow.bottleneck;
  const stage = key ? flow.stages[key] : null;
  return {
    out: flow.out,
    outOfFlow: garageFlowOutOfFlow(flow),
    neck:
      key && stage && stage.count > 0
        ? {
            key,
            count: stage.count,
            late: stage.late,
            oldestMinutes: stage.oldestMinutes,
            maxLateMinutes: stage.maxLateMinutes,
            clock: !GARAGE_FLOW_WAITING.has(key) && stage.late > 0 ? 'late' : 'wait',
          }
        : null,
    empty: flow.fleet === 0,
  };
}

/** O tempo na mesma régua do texto de cada carro (API, flowDuration): minutos até 1 h, horas até 72 h, depois dias. */
export function garageFlowDuration(minutes: number): { unit: 'min' | 'h' | 'd'; n: number } {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return { unit: 'min', n: m };
  if (m < 72 * 60) return { unit: 'h', n: Math.round(m / 60) };
  return { unit: 'd', n: Math.round(m / 1440) };
}
