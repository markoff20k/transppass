import {
  AVAILABLE_STATUSES,
  GARAGE_FLOW_STAGES,
  VehicleStatus,
  type GarageFlow,
  type GarageFlowCar,
  type GarageFlowStage,
  type GarageFlowStageKey,
  type WorkOrderStageKey,
} from '@app/shared';

/**
 * Fluxo da garagem agora: as contas, sem banco (funções puras, testadas em garage-flow.spec.ts).
 *
 * A base é a mesma do anel do Dashboard (`fleetNow`, usada também por DashboardService.build):
 * a frota em operação, quem roda e o Bacalhau da Garagem / Fila já aplicado ao status do carro.
 * Cada carro fora da rua cai em UMA etapa só.
 *
 * Depois do encerramento técnico, inspeção e limpeza correm em paralelo. O carro com as duas
 * pendentes conta uma vez, na LIMPEZA (é a conta do cartão antigo e a da fila da Limpeza: toda
 * limpeza não concluída). A inspeção fica com o carro já limpo que ainda espera o inspetor, e a
 * liberação com o carro limpo e aprovado.
 *
 * Carro "fora de operação" (OUT_OF_SERVICE) é administrativo, não tem OS andando: fica fora de
 * todas as etapas, mas segue em `out` (frota − rodando), para o fluxo fechar com o anel. Havendo
 * algum, `out` = soma das etapas + esses carros.
 */

export const TRIAGE_SLA_MINUTES = 30;
export const FIELD_LATE_MINUTES = 60;

/**
 * Um relógio só por etapa, para o número da peça, a frase e a lista falarem a mesma coisa:
 *  - etapas de ESPERA (triagem, socorro, fila, Bacalhau): o tempo de espera. O atraso é só a cor
 *    (prazo vencido); a lista vem da espera mais longa para a mais curta;
 *  - etapas de SERVIÇO (oficina, inspeção, limpeza, liberação): o atraso pela previsão de saída.
 *    O carro atrasado diz o tamanho do atraso e vem primeiro, do maior atraso para o menor; depois
 *    os que estão no prazo, pelo tempo na etapa.
 */
const SERVICE_STAGES: ReadonlySet<GarageFlowStageKey> = new Set(['shop', 'inspection', 'cleaning', 'release']);

// --- A frota agora: a base única do anel e do fluxo ----------------------------------

export interface FleetNow {
  total: number;
  available: number;
  byStatus: Record<VehicleStatus, number>;
  /** De que etapa saiu cada carro que o Bacalhau moveu. */
  bacalhauFrom: Partial<Record<VehicleStatus, number>>;
  /** O status de cada carro já com o Bacalhau aplicado. */
  statusOf: Map<string, VehicleStatus>;
}

/**
 * Conta a frota por status com o Bacalhau da Garagem / Fila aplicado: o carro travado por peça
 * (mapa de bacalhau.ts) sai da etapa do status dele e conta em AWAITING_PART. "Rodando" segue o
 * status original do carro, como o anel sempre contou.
 */
export function fleetNow(vehicles: readonly { id: string; status: VehicleStatus }[], stuck: ReadonlyMap<string, VehicleStatus>): FleetNow {
  const byStatus = Object.fromEntries(Object.values(VehicleStatus).map((s) => [s, 0])) as Record<VehicleStatus, number>;
  const bacalhauFrom: Partial<Record<VehicleStatus, number>> = {};
  const statusOf = new Map<string, VehicleStatus>();
  let available = 0;
  for (const v of vehicles) {
    if (AVAILABLE_STATUSES.includes(v.status)) available += 1;
    const from = stuck.get(v.id);
    const status = from ? VehicleStatus.AWAITING_PART : v.status;
    if (from) bacalhauFrom[from] = (bacalhauFrom[from] ?? 0) + 1;
    byStatus[status] += 1;
    statusOf.set(v.id, status);
  }
  return { total: vehicles.length, available, byStatus, bacalhauFrom, statusOf };
}

// --- Entrada: o que o fluxo lê de cada carro -----------------------------------------

export interface FlowEvent {
  reportedAt: Date;
  field: {
    dispatchedAt: Date;
    startedAt: Date | null;
    finishedAt: Date | null;
    estimatedRepairMinutes: number | null;
    estimateSetAt: Date | null;
    outcome: string | null;
  } | null;
}

/** A OS que segura o carro, já resumida. */
export interface FlowWorkOrder {
  id: string;
  code: string;
  openedAt: Date;
  /** Previsão de saída: a da OS ou, sem ela, a da fila (a mesma da planilha da Garagem). */
  eta: Date | null;
  techClosedAt: Date | null;
  /** Etapa da OS (work-order-stage.ts). */
  stageKey: WorkOrderStageKey;
  cleaningStatus: 'PENDING' | 'IN_PROGRESS' | 'DONE' | null;
  cleaningFinishedAt: Date | null;
  /** Início do primeiro serviço (inclui os da preventiva encaixada). */
  serviceStartedAt: Date | null;
  /** Pedido de peça aberto mais antigo que trava serviço: quando o carro ficou sem peça. */
  partRequestedAt: Date | null;
  /** O prazo de peça mais antigo ainda não atendido. */
  partExpectedAt: Date | null;
}

export interface FlowVehicle {
  id: string;
  code: string;
  status: VehicleStatus;
  /** A quebra em aberto mais recente. */
  event: FlowEvent | null;
  workOrder: FlowWorkOrder | null;
  /** Entrada na fila da valeta ainda esperando. */
  queueEnteredAt: Date | null;
}

/** Carro rodando com a ficha aberta (OS aguardando atuação). */
export interface FlowOpenOrder {
  vehicleId: string;
  vehicleCode: string;
  workOrderId: string;
  workOrderCode: string;
  /** Desde quando a necessidade está sinalizada. */
  since: Date;
  eta: Date | null;
  /** A ficha nasceu de um deferimento da Triagem (a quebra ficou para depois e o carro seguiu na linha). */
  deferred: boolean;
}

// --- Texto do tempo -----------------------------------------------------------------

const minutesBetween = (from: Date, to: Date) => Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000));

/** "45 min" até 1 h, "176 h" até 72 h, depois "9 dias". */
export function flowDuration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  if (m < 72 * 60) return `${Math.round(m / 60)} h`;
  return `${Math.round(m / 1440)} dias`;
}

/** O tempo na etapa ou, com prazo vencido, o tamanho do atraso. */
export function flowNote(minutes: number, lateByMinutes: number | null): string {
  return lateByMinutes !== null ? `atraso de ${flowDuration(Math.max(1, lateByMinutes))}` : flowDuration(minutes);
}

// --- Etapa de cada carro --------------------------------------------------------------

/**
 * A etapa do carro que já passou pelo encerramento técnico (status em inspeção ou em limpeza),
 * pela etapa da OS que o segura. Limpeza pendente vence a inspeção pendente (ver o topo).
 * Avaria vista na limpeza, com o carro já limpo, espera a decisão da Manutenção: conta na liberação.
 */
export function afterServiceStage(status: VehicleStatus, wo: Pick<FlowWorkOrder, 'stageKey' | 'cleaningStatus'> | null): GarageFlowStageKey {
  // Sem OS por trás (não deveria acontecer), vale o status do carro.
  if (!wo) return status === VehicleStatus.IN_CLEANING ? 'cleaning' : 'inspection';
  if (wo.stageKey === 'READY_TO_RELEASE') return 'release';
  if (wo.stageKey === 'AWAITING_CLEANING' || wo.stageKey === 'IN_CLEANING') return 'cleaning';
  const cleaningPending = wo.cleaningStatus !== 'DONE';
  if (wo.stageKey === 'AWAITING_INSPECTION') return cleaningPending ? 'cleaning' : 'inspection';
  if (wo.stageKey === 'CLEANING_DAMAGE') return cleaningPending ? 'cleaning' : 'release';
  // OS que ainda não chegou ao encerramento, mas o carro já está nesta fase: vale o status do carro.
  return status === VehicleStatus.IN_CLEANING ? 'cleaning' : 'inspection';
}

/** A etapa do fluxo de um carro fora da rua; nulo para quem roda e para o "fora de operação". */
export function flowStageOf(status: VehicleStatus, wo: Pick<FlowWorkOrder, 'stageKey' | 'cleaningStatus'> | null): GarageFlowStageKey | null {
  switch (status) {
    case VehicleStatus.AWAITING_TRIAGE:
      return 'triage';
    case VehicleStatus.FIELD_SERVICE:
      return 'field';
    case VehicleStatus.AWAITING_MAINTENANCE:
      return 'queue';
    case VehicleStatus.IN_MAINTENANCE:
      return 'shop';
    case VehicleStatus.AWAITING_PART:
      return 'part';
    case VehicleStatus.IN_INSPECTION:
    case VehicleStatus.IN_CLEANING:
      return afterServiceStage(status, wo);
    default:
      return null;
  }
}

/** Término previsto do socorro: a estimativa do técnico contada do início do reparo (ou da hora da estimativa). */
function fieldEstimateEnd(field: NonNullable<FlowEvent['field']>): Date | null {
  const base = field.startedAt ?? field.estimateSetAt;
  return field.estimatedRepairMinutes && base ? new Date(base.getTime() + field.estimatedRepairMinutes * 60_000) : null;
}

/** Atraso pela previsão de saída da OS (a "saída atrasada" da planilha da Garagem), em minutos. */
function etaLate(wo: FlowWorkOrder | null, now: Date): number | null {
  return wo?.eta && wo.eta < now ? Math.max(1, minutesBetween(wo.eta, now)) : null;
}

/** O carro na etapa: há quanto tempo, se passou do limite dela e o texto do tempo. */
export function flowCar(v: FlowVehicle, stage: GarageFlowStageKey, now: Date): GarageFlowCar {
  const wo = v.workOrder;
  const fallback = wo?.openedAt ?? v.event?.reportedAt ?? now;
  let since: Date;
  let late = false;
  /** Tamanho do atraso quando há um prazo com data (previsão da OS, prazo da peça). */
  let lateBy: number | null = null;
  switch (stage) {
    case 'triage': {
      // SLA de decisão da Triagem: 30 min desde o registro.
      since = v.event?.reportedAt ?? fallback;
      late = minutesBetween(since, now) > TRIAGE_SLA_MINUTES;
      break;
    }
    case 'field': {
      // A regra da fila do Socorro: mais de uma hora na rua ou além do término estimado,
      // enquanto o reparo não acabou.
      const field = v.event?.field ?? null;
      since = field?.dispatchedAt ?? v.event?.reportedAt ?? fallback;
      const done = Boolean(field?.finishedAt || field?.outcome);
      const end = field ? fieldEstimateEnd(field) : null;
      late = !done && (minutesBetween(since, now) > FIELD_LATE_MINUTES || Boolean(end && now > end));
      break;
    }
    case 'queue': {
      // O mesmo relógio do cartão Na fila: entrada na fila; sem ela, a OS ou a quebra.
      since = v.queueEnteredAt ?? wo?.openedAt ?? v.event?.reportedAt ?? now;
      lateBy = etaLate(wo, now);
      late = lateBy !== null;
      break;
    }
    case 'shop': {
      since = wo?.serviceStartedAt ?? fallback;
      lateBy = etaLate(wo, now);
      late = lateBy !== null;
      break;
    }
    case 'part': {
      // Do pedido da peça que travou o carro; atrasado com o prazo da peça vencido (Almoxarifado).
      since = wo?.partRequestedAt ?? fallback;
      lateBy = wo?.partExpectedAt && wo.partExpectedAt < now ? Math.max(1, minutesBetween(wo.partExpectedAt, now)) : null;
      late = lateBy !== null;
      break;
    }
    case 'release': {
      // Pronto desde o fim da limpeza (a inspeção já tinha aprovado, ou aprovou depois).
      since = wo?.cleaningFinishedAt ?? wo?.techClosedAt ?? fallback;
      lateBy = etaLate(wo, now);
      late = lateBy !== null;
      break;
    }
    default: {
      // Inspeção e limpeza: do encerramento técnico.
      since = wo?.techClosedAt ?? fallback;
      lateBy = etaLate(wo, now);
      late = lateBy !== null;
    }
  }
  const minutes = minutesBetween(since, now);
  return {
    vehicleId: v.id,
    vehicleCode: v.code,
    workOrderId: wo?.id ?? null,
    workOrderCode: wo?.code ?? null,
    minutes,
    late,
    lateMinutes: lateBy,
    // Na espera o texto é sempre o tempo de espera; no serviço, o atrasado diz o tamanho do atraso.
    note: flowNote(minutes, SERVICE_STAGES.has(stage) ? lateBy : null),
  };
}

/** A ordem da lista de cada etapa (ver SERVICE_STAGES). Empate: pelo código do carro. */
export function flowCarOrder(stage: GarageFlowStageKey): (a: GarageFlowCar, b: GarageFlowCar) => number {
  const byCode = (a: GarageFlowCar, b: GarageFlowCar) => a.vehicleCode.localeCompare(b.vehicleCode, 'pt-BR', { numeric: true });
  if (!SERVICE_STAGES.has(stage)) return (a, b) => b.minutes - a.minutes || byCode(a, b);
  return (a, b) => Number(b.late) - Number(a.late) || (a.late ? (b.lateMinutes ?? 0) - (a.lateMinutes ?? 0) : 0) || b.minutes - a.minutes || byCode(a, b);
}

// --- Gargalo --------------------------------------------------------------------------

/**
 * A etapa que mais segura carro: entre as que têm carro, a de mais atrasados; no empate, a da
 * espera mais longa; ainda empatadas, a primeira na ordem do fluxo. Nulo sem carro em etapa.
 */
export function bottleneckOf(stages: Record<GarageFlowStageKey, Pick<GarageFlowStage, 'count' | 'late' | 'oldestMinutes'>>): GarageFlowStageKey | null {
  let best: GarageFlowStageKey | null = null;
  for (const key of GARAGE_FLOW_STAGES) {
    const s = stages[key];
    if (s.count === 0) continue;
    if (!best) {
      best = key;
      continue;
    }
    const b = stages[best];
    if (s.late > b.late || (s.late === b.late && (s.oldestMinutes ?? 0) > (b.oldestMinutes ?? 0))) best = key;
  }
  return best;
}

// --- O fluxo inteiro ------------------------------------------------------------------

export interface GarageFlowInput {
  now: Date;
  /** A frota em operação (o mesmo universo do anel). */
  vehicles: readonly FlowVehicle[];
  /** Carros em Bacalhau que o status ainda mostra em outra etapa (bacalhau.ts). */
  stuck: ReadonlyMap<string, VehicleStatus>;
  /** OS aguardando atuação de carros que estão rodando (deferidas na Triagem ou marcadas em Operação na Garagem). */
  openOrders: readonly FlowOpenOrder[];
  releasedToday: number;
}

export function computeGarageFlow(input: GarageFlowInput): GarageFlow {
  const { now } = input;
  const fleet = fleetNow(input.vehicles, input.stuck);
  const byStage = Object.fromEntries(GARAGE_FLOW_STAGES.map((k) => [k, [] as GarageFlowCar[]])) as Record<GarageFlowStageKey, GarageFlowCar[]>;
  for (const v of input.vehicles) {
    // Quem roda nunca entra em etapa: `out` é frota − rodando e as etapas fecham com ele.
    if (AVAILABLE_STATUSES.includes(v.status)) continue;
    const stage = flowStageOf(fleet.statusOf.get(v.id) ?? v.status, v.workOrder);
    if (stage) byStage[stage].push(flowCar(v, stage, now));
  }
  const byAge = flowCarOrder('queue');
  const max = (values: number[]) => (values.length ? Math.max(...values) : null);
  const stages = Object.fromEntries(
    GARAGE_FLOW_STAGES.map((key) => {
      // A lista vai inteira: nenhuma lista esconde itens (a tela rola por dentro do quadro).
      const cars = byStage[key].sort(flowCarOrder(key));
      const stage: GarageFlowStage = {
        key,
        count: cars.length,
        late: cars.filter((c) => c.late).length,
        oldestMinutes: max(cars.map((c) => c.minutes)),
        maxLateMinutes: max(cars.flatMap((c) => (c.late && c.lateMinutes !== null ? [c.lateMinutes] : []))),
        cars,
      };
      return [key, stage];
    }),
  ) as Record<GarageFlowStageKey, GarageFlowStage>;

  // Rodando com a ficha aberta: um carro conta uma vez, pela ficha mais antiga; só quem roda.
  const running = new Set(input.vehicles.filter((v) => AVAILABLE_STATUSES.includes(v.status)).map((v) => v.id));
  const open = new Map<string, GarageFlowCar>();
  const deferred = new Set<string>();
  for (const o of [...input.openOrders].sort((a, b) => a.since.getTime() - b.since.getTime())) {
    if (!running.has(o.vehicleId)) continue;
    if (o.deferred) deferred.add(o.vehicleId);
    if (open.has(o.vehicleId)) continue;
    const minutes = minutesBetween(o.since, now);
    const lateBy = o.eta && o.eta < now ? Math.max(1, minutesBetween(o.eta, now)) : null;
    open.set(o.vehicleId, {
      vehicleId: o.vehicleId,
      vehicleCode: o.vehicleCode,
      workOrderId: o.workOrderId,
      workOrderCode: o.workOrderCode,
      minutes,
      late: lateBy !== null,
      lateMinutes: lateBy,
      note: flowNote(minutes, lateBy),
    });
  }
  const openCars = [...open.values()].sort(byAge);

  return {
    generatedAt: now.toISOString(),
    fleet: fleet.total,
    running: fleet.available,
    out: fleet.total - fleet.available,
    runningWithOpenOrder: { count: openCars.length, deferred: deferred.size, cars: openCars },
    releasedToday: input.releasedToday,
    stages,
    bottleneck: bottleneckOf(stages),
  };
}
