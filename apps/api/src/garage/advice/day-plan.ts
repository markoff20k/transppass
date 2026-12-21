import {
  DAY_PLAN_MAX_CARS,
  DAY_PLAN_SLOTS,
  type DayPlanItem,
  type DayPlanSlot,
  type GarageSheetRow,
  type WorkOrderStageKey,
} from '@app/shared';

/**
 * Plano do dia da oficina, sem banco: dos carros parados na oficina agora, os que dá para devolver
 * à rua hoje, em ordem, com a meta de horário (até as 10h, até as 15h, até o fim do dia).
 *
 * Quem entra (a oficina não tem tempo estimado por serviço; a meta vem de quanto falta):
 *  - falta só inspeção, encerramento, limpeza ou a liberação: até as 10h;
 *  - serviço andando com até 2 tarefas abertas, ou ficha por iniciar com 1 tarefa: até as 15h;
 *  - serviço andando com até 5 tarefas abertas, ou por iniciar com até 3: até o fim do dia;
 *  - carro em Bacalhau, com peça pedida e ainda sem saldo, ou com mais trabalho fica fora.
 * Meta que já passou (o plano montado à tarde) vai para a próxima. OS que aguarda atuação (o carro
 * está na rua) e limpeza avulsa não entram: o carro não está parado.
 *
 * Horas que voltam: da meta até a meia-noite, na proporção das horas exigidas do carro no dia
 * (24 h menos abastecimento, limpeza e a reserva de preventiva). Em pontos da disponibilidade do
 * dia: essas horas ÷ as horas exigidas da frota × 100.
 */

/** Etapas em que o serviço da oficina acabou: falta inspeção, encerramento, limpeza ou liberar. */
const ALMOST: ReadonlySet<WorkOrderStageKey> = new Set(['AWAITING_TECH_CLOSE', 'AWAITING_INSPECTION', 'CLEANING_DAMAGE', 'AWAITING_CLEANING', 'IN_CLEANING', 'READY_TO_RELEASE']);
const NEXT_TEXT: Partial<Record<WorkOrderStageKey, string>> = {
  AWAITING_TECH_CLOSE: 'Falta encerrar o serviço',
  AWAITING_INSPECTION: 'Falta a inspeção',
  CLEANING_DAMAGE: 'Falta decidir a avaria da limpeza',
  AWAITING_CLEANING: 'Falta a limpeza',
  IN_CLEANING: 'Na limpeza',
  READY_TO_RELEASE: 'Falta liberar',
};
const OPEN_TASK = new Set(['PENDING', 'IN_PROGRESS', 'BLOCKED_BY_MATERIAL', 'REJECTED']);
const SLOT_ORDER: DayPlanSlot[] = ['MORNING', 'AFTERNOON', 'EVENING'];

/** A ficha que segura o carro na oficina (corretiva ou preventiva, sem a que aguarda atuação). */
export const isParked = (r: GarageSheetRow) => !r.historical && r.status !== 'ENCERRADA' && r.status !== 'OPERACAO' && r.typeLetter !== 'L';

export interface PlanCandidate {
  row: GarageSheetRow;
  slot: DayPlanSlot;
  next: string;
  partNote: string | null;
  /** Para ordenar dentro da meta: menos trabalho primeiro. */
  open: number;
}

/** Uma ficha parada cabe no plano? Devolve a meta e o texto do que falta, ou nulo. */
export function candidateOf(r: GarageSheetRow): PlanCandidate | null {
  if (!isParked(r) || r.status === 'BACALHAU') return null;
  const withdraw = r.toWithdraw ?? 0;
  // Peça pedida que ainda não tem saldo: não dá para prometer a saída hoje.
  if (r.openPartRequests > withdraw) return null;
  const tasks = r.tasks.filter((t) => t.status !== 'CANCELLED');
  const open = tasks.filter((t) => OPEN_TASK.has(t.status)).length;
  const partNote = withdraw ? `${withdraw === 1 ? '1 peça' : `${withdraw} peças`} a retirar no Almoxarifado` : null;
  if (ALMOST.has(r.stageKey)) return { row: r, slot: 'MORNING', next: NEXT_TEXT[r.stageKey] ?? 'Falta liberar', partNote, open };
  const started = tasks.some((t) => t.status !== 'PENDING');
  const left = tasks.length ? `${open === 1 ? 'Falta 1 tarefa' : `Faltam ${open} de ${tasks.length} tarefas`}` : 'Sem tarefa lançada';
  if (started) {
    if (open <= 2) return { row: r, slot: 'AFTERNOON', next: left, partNote, open };
    if (open <= 5) return { row: r, slot: 'EVENING', next: left, partNote, open };
    return null;
  }
  // Por iniciar: o serviço ainda nem começou (ou voltou da inspeção para retrabalho).
  const what = r.stageKey === 'REWORK' ? 'Refazer o serviço' : 'Iniciar o serviço';
  const toStart = open === 1 ? `${what} (1 tarefa)` : `${what} (${open} tarefas)`;
  if (open === 1) return { row: r, slot: 'AFTERNOON', next: toStart, partNote, open };
  if (open >= 1 && open <= 3) return { row: r, slot: 'EVENING', next: toStart, partNote, open };
  return null;
}

/** Hora (0–24) de agora no horário de São Paulo. */
export function brtHour(now: Date): number {
  const d = new Date(now.getTime() - 3 * 3_600_000);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}

/** A meta que ainda dá tempo (pelo menos 1 h pela frente); a das 22h fica sempre. */
export function reachableSlot(slot: DayPlanSlot, hourNow: number): DayPlanSlot {
  let i = SLOT_ORDER.indexOf(slot);
  while (i < SLOT_ORDER.length - 1 && DAY_PLAN_SLOTS[SLOT_ORDER[i]!].hour < hourNow + 1) i += 1;
  return SLOT_ORDER[i]!;
}

/** Horas que voltam se o carro sai na meta: da meta à meia-noite, na proporção das horas exigidas do dia. */
export function hoursBackAt(slot: DayPlanSlot, baseMinutes: number): number {
  const hours = Math.max(0, 24 - DAY_PLAN_SLOTS[slot].hour);
  return Math.round(hours * (baseMinutes / 1440) * 10) / 10;
}

export interface BuildInput {
  rows: readonly GarageSheetRow[];
  now: Date;
  /** Minutos exigidos do carro no dia (pela tecnologia). */
  baseMinutesOf: (vehicleId: string) => number;
  /** Carros de maior risco (vehicleId). */
  risky: ReadonlySet<string>;
}

/**
 * Os carros do plano, já com a meta possível a esta hora. Um carro com duas fichas paradas só sai
 * quando as duas saírem: entra pela que falta mais, e só se as duas couberem.
 */
export function buildPlanItems(input: BuildInput): DayPlanItem[] {
  const hour = brtHour(input.now);
  const byCar = new Map<string, GarageSheetRow[]>();
  for (const r of input.rows) if (isParked(r)) byCar.set(r.vehicleId, [...(byCar.get(r.vehicleId) ?? []), r]);
  const picked: PlanCandidate[] = [];
  for (const rows of byCar.values()) {
    const cands = rows.map(candidateOf);
    if (cands.some((c) => !c)) continue;
    // A ficha que mais segura o carro: a meta mais tarde, depois a com mais tarefas abertas.
    const worst = (cands as PlanCandidate[]).sort((a, b) => SLOT_ORDER.indexOf(b.slot) - SLOT_ORDER.indexOf(a.slot) || b.open - a.open)[0]!;
    picked.push(worst);
  }
  picked.sort(
    (a, b) =>
      SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot) ||
      a.open - b.open ||
      (b.row.lateMinutes ?? -1) - (a.row.lateMinutes ?? -1) ||
      a.row.enteredAt.localeCompare(b.row.enteredAt),
  );
  return picked.slice(0, DAY_PLAN_MAX_CARS).map((c) => {
    const slot = reachableSlot(c.slot, hour);
    return {
      workOrderId: c.row.workOrderId,
      workOrderCode: c.row.workOrderCode,
      vehicleId: c.row.vehicleId,
      vehicleCode: c.row.vehicleCode,
      failure: c.row.failure.title,
      next: c.next,
      partNote: c.partNote,
      slot,
      status: c.row.status,
      stageKey: c.row.stageKey,
      releasedAt: null,
      atRisk: input.risky.has(c.row.vehicleId),
      hoursBack: hoursBackAt(slot, input.baseMinutesOf(c.row.vehicleId)),
    };
  });
}

/** "52 h", "1,5 h": horas com uma casa só quando precisa. */
export const fmtHours = (h: number) => `${(Math.round(h * 10) / 10).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} h`;
export const fmtPoints = (p: number) => (Math.round(p * 10) / 10).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** A frase do plano pelo sistema (fica quando a ia.Transppass está desligada ou erra um número). */
export function planHeadline(p: { total: number; released: number; hoursBack: number; pointsBack: number; parked: number; bacalhau: number }): { headline: string; subline: string } {
  const parkedText = `${p.parked === 1 ? 'Há 1 carro parado' : `São ${p.parked} carros parados`} na oficina agora`;
  const bac = p.bacalhau ? `; ${p.bacalhau === 1 ? '1 em Bacalhau' : `${p.bacalhau} em Bacalhau`}, fora do plano` : '';
  if (!p.total) {
    return {
      headline: p.parked ? 'Nenhum carro está perto de sair hoje: todos esperam peça ou têm muito serviço pela frente.' : 'Nenhum carro parado na oficina agora.',
      subline: p.parked ? `${parkedText}${bac}.` : 'A frota inteira está disponível para a operação.',
    };
  }
  if (p.released === p.total) {
    return { headline: `Plano de hoje cumprido: ${p.total === 1 ? 'o carro voltou' : `os ${p.total} carros voltaram`} à rua.`, subline: `${parkedText}${bac}.` };
  }
  const cars = p.total === 1 ? 'este carro' : `estes ${p.total} carros`;
  return {
    headline: `Liberando ${cars} nas metas do plano, voltam ${fmtHours(p.hoursBack)} de operação hoje (+${fmtPoints(p.pointsBack)} ${p.pointsBack >= 2 ? 'pontos' : 'ponto'} na disponibilidade do dia).`,
    subline: `${parkedText}${bac}.`,
  };
}
