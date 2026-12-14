import { WorkOrderStatus } from '@prisma/client';
import { NOT_CLEANING, ROOT_WORK_ORDER } from '../common/manual-work-order';
import type { PrismaService } from '../prisma/prisma.service';
import { FLEET_UNIVERSE } from './fleet-group';

/** Menos que esta parte do volume normal do mesmo dia da semana: o dia ainda não chegou inteiro. */
const FULL_DAY_MIN_SHARE = 0.5;
/** Abaixo deste volume normal por dia não há remessa para comparar: o dia vale como está. */
const FULL_DAY_MIN_REFERENCE = 10;
/** Até quantos dias para trás se procura o último dia completo. */
export const FULL_DAY_LOOKBACK = 14;

/** Dia civil local de uma data, "AAAA-MM-DD". */
function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function addDaysIso(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return isoDay(new Date(y, m - 1, d + n));
}
function startOfDay(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}

/**
 * O último dia completo das OS abertas antes de `before`. As OS abertas somam as do sistema com as
 * fichas e OS do histórico, que chega por remessa: nos dias seguintes à remessa só há as do sistema
 * (e o último dia dela costuma vir pela metade), e o gráfico mostrava uma queda que não existiu.
 *
 * Regra: um dia está completo quando tem pelo menos metade da mediana do mesmo dia da semana nas
 * quatro semanas anteriores (sem volume para comparar, menos de 10 por dia, vale como está).
 * Devolve o dia completo mais recente quando há dia incompleto depois dele que não seja só o dia
 * de hoje, ainda em andamento; devolve nulo quando não há o que cortar.
 */
export function lastFullOpenedDay(counts: ReadonlyMap<string, number>, before: string, today: string): string | null {
  const median = (values: number[]) => {
    const s = [...values].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
  };
  const newest = addDaysIso(before, -1);
  for (let i = 0; i < FULL_DAY_LOOKBACK; i += 1) {
    const day = addDaysIso(newest, -i);
    const reference = median([7, 14, 21, 28].map((back) => counts.get(addDaysIso(day, -back)) ?? 0));
    const full = reference < FULL_DAY_MIN_REFERENCE || (counts.get(day) ?? 0) >= FULL_DAY_MIN_SHARE * reference;
    if (!full) continue;
    // Nada incompleto depois dele, ou só o dia de hoje (que ainda vai encher): não há o que cortar.
    if (i === 0 || (i === 1 && newest === today)) return null;
    return day;
  }
  return null;
}

/**
 * Contagem por dia das OS abertas (sistema e histórico importado, só da frota) nas semanas antes de
 * `before` (dia civil, exclusivo): a base de `lastFullOpenedDay`.
 */
export async function openedCountsByDay(
  prisma: Pick<PrismaService, 'workOrder' | 'maintenanceRecord'>,
  before: string,
): Promise<Map<string, number>> {
  const gte = startOfDay(addDaysIso(before, -(FULL_DAY_LOOKBACK + 29)));
  const lt = startOfDay(before);
  const ofFleet = { vehicle: FLEET_UNIVERSE };
  const [system, imported] = await Promise.all([
    prisma.workOrder.findMany({ where: { openedAt: { gte, lt }, status: { notIn: [WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] }, ...NOT_CLEANING, ...ROOT_WORK_ORDER, ...ofFleet }, select: { openedAt: true } }),
    prisma.maintenanceRecord.findMany({ where: { openedAt: { gte, lt }, ...ofFleet }, select: { openedAt: true } }),
  ]);
  const counts = new Map<string, number>();
  for (const r of [...system, ...imported]) counts.set(isoDay(r.openedAt), (counts.get(isoDay(r.openedAt)) ?? 0) + 1);
  return counts;
}

/**
 * Até que dia vão as OS do histórico importado: o último dia completo (a mesma regra do cartão OS
 * abertas) quando a remessa chegou pela metade no fim; senão, o dia da OS mais recente.
 */
export async function recordsThrough(
  prisma: Pick<PrismaService, 'workOrder' | 'maintenanceRecord'>,
  now: Date = new Date(),
): Promise<string | null> {
  const today = isoDay(now);
  const before = addDaysIso(today, 1);
  const [latest, counts] = await Promise.all([
    prisma.maintenanceRecord.aggregate({ where: { vehicle: FLEET_UNIVERSE }, _max: { openedAt: true } }),
    openedCountsByDay(prisma, before),
  ]);
  const raw = latest._max.openedAt ? isoDay(latest._max.openedAt) : null;
  if (!raw) return null;
  const full = lastFullOpenedDay(counts, before, today);
  return full && full < raw ? full : raw;
}
