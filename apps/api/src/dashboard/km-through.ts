import { EventStatus, OdometerStatus, type Prisma } from '@prisma/client';
import { byVehicle, type VehicleScope } from '../common/vehicle-scope';
import type { PrismaService } from '../prisma/prisma.service';
import { FLEET_UNIVERSE } from './fleet-group';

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
 * A quebra que entra no MKBF, no cartão Quebras, em Maiores falhas e no quadro do mês: retorno não
 * programado de carro da frota em operação (o mesmo universo do km: guincho e carro de treinamento
 * ficam fora), sem a ficha ou o evento cancelado. Uma definição só, para os quatro contarem as
 * mesmas quebras no mesmo período.
 */
export const BREAKDOWN_WHERE = {
  isUnscheduledReturn: true,
  status: { not: EventStatus.CANCELLED },
  vehicle: FLEET_UNIVERSE,
} satisfies Prisma.FailureEventWhereInput;

/** As fichas de quebra que chegam por remessa (A, S e T): a fonte que pode atrasar em relação ao km. */
const IMPORTED_BREAKDOWN_WHERE = { ...BREAKDOWN_WHERE, isImported: true } satisfies Prisma.FailureEventWhereInput;

/**
 * O último dia com km rodado da frota antes de `before` (dia civil, exclusivo); com escopo, dos
 * carros dele. É o dia em que vale o cartão Km; MKBF, Quebras e Maiores falhas ainda conferem as
 * fichas de quebra (`mkbfThrough`).
 */
export function lastKmDay(prisma: Pick<PrismaService, 'odometerReading'>, before: string, scope?: VehicleScope): Promise<string | null> {
  // Com escopo, a resposta é do recorte: lê sempre.
  if (scope !== undefined) return readLastKmDay(prisma, before, scope);
  // Frota inteira: a mesma pergunta chega várias vezes no mesmo pedido (período, corte do MKBF, custo
  // do carro, do grupo e da frota no raio-x) e cada uma varre as leituras de km. Uma leitura só por
  // alguns segundos; quem chega junto divide a mesma.
  const now = Date.now();
  let byDay = lastKmCache.get(prisma);
  if (!byDay) lastKmCache.set(prisma, (byDay = new Map()));
  for (const [k, e] of byDay) if (now - e.at >= LAST_KM_TTL_MS) byDay.delete(k);
  const hit = byDay.get(before);
  if (hit) return hit.value;
  const value = readLastKmDay(prisma, before);
  const entry = { at: now, value };
  byDay.set(before, entry);
  // Falha de banco não fica guardada: a próxima chamada tenta de novo.
  value.catch(() => {
    if (byDay.get(before) === entry) byDay.delete(before);
  });
  return value;
}

const LAST_KM_TTL_MS = 15_000;
const lastKmCache = new WeakMap<object, Map<string, { at: number; value: Promise<string | null> }>>();

/**
 * A leitura de km que conta como km rodado da frota: a mesma das somas do MKBF e do quadro do mês
 * (leitura não rejeitada, com km rodado, de carro da frota). Uma definição só para "km até": o dia
 * de uma leitura rejeitada não soma km em conta nenhuma e não pode dizer que o km chegou.
 */
export const KM_READING_WHERE = {
  status: { not: OdometerStatus.REJECTED },
  deltaKm: { gt: 0 },
  vehicle: { application: 'FROTA' },
} satisfies Prisma.OdometerReadingWhereInput;

async function readLastKmDay(prisma: Pick<PrismaService, 'odometerReading'>, before: string, scope?: VehicleScope): Promise<string | null> {
  const r = await prisma.odometerReading.findFirst({
    where: {
      readAt: { lt: new Date(`${before}T00:00:00`) },
      ...KM_READING_WHERE,
      ...byVehicle(scope),
    },
    orderBy: { readAt: 'desc' },
    select: { readAt: true },
  });
  return r ? isoDay(r.readAt) : null;
}

/**
 * Menos que esta parte do volume normal do mesmo dia da semana: as fichas do dia ainda não chegaram
 * inteiras. 30%, e não metade: dia de movimento fraco (feriado, domingo) chega a 35 a 50% do normal
 * e é dia completo. Na base real (03/2025 a 12/2026), 30% erra em 11 de 649 dias; 50% errava em 45.
 */
const FULL_FICHA_DAY_MIN_SHARE = 0.3;
/** Abaixo deste volume normal por dia não há com o que comparar: o dia vale como está. */
const FULL_FICHA_DAY_MIN_REFERENCE = 10;
/** Até quantos dias para trás se procura o último dia completo. */
export const FICHA_LOOKBACK_DAYS = 14;

/**
 * O último dia COMPLETO de fichas de quebra, dado o último dia com ficha (`last`) e a contagem por
 * dia. A remessa costuma trazer o último dia pela metade (4 fichas num dia que normalmente tem 40):
 * contar esse dia inteiro no km e só um pedaço nas quebras infla o MKBF.
 *
 * Regra: o último dia está completo quando tem pelo menos 30% da mediana do mesmo dia da semana
 * nas quatro semanas anteriores; sem volume para comparar (menos de 10 por dia), vale como está.
 * Só o ÚLTIMO dia é posto em dúvida: a remessa corta o dia em que foi tirada, e os anteriores
 * vieram inteiros. Incompleto, o corte recua para o dia com ficha imediatamente anterior, nunca
 * mais que isso (um dia fraco de verdade não derruba os dias antes dele em cadeia).
 */
export function lastFullFichaDay(counts: ReadonlyMap<string, number>, last: string): string {
  const median = (values: number[]) => {
    const s = [...values].sort((a, b) => a - b);
    return ((s[1] as number) + (s[2] as number)) / 2;
  };
  const reference = median([7, 14, 21, 28].map((back) => counts.get(addDaysIso(last, -back)) ?? 0));
  if (reference < FULL_FICHA_DAY_MIN_REFERENCE || (counts.get(last) ?? 0) >= FULL_FICHA_DAY_MIN_SHARE * reference) return last;
  for (let i = 1; i <= FICHA_LOOKBACK_DAYS; i += 1) {
    const day = addDaysIso(last, -i);
    if ((counts.get(day) ?? 0) > 0) return day;
  }
  return last;
}

type FichaPrisma = Pick<PrismaService, 'failureEvent'>;
const FICHAS_TTL_MS = 60_000;
const fichasCache = new WeakMap<object, { at: number; value: Promise<string | null> }>();

/**
 * Até que dia as fichas de quebra (A, S e T) chegaram, na frota inteira: o último dia completo com
 * ficha IMPORTADA. O evento registrado no próprio sistema entra na hora e não diz nada sobre a
 * remessa: um evento do sistema em 14/12 não quer dizer que as fichas de 14/12 chegaram. É a data
 * da linha "Dados recebidos" e o corte do MKBF. Nulo quando a base não tem ficha importada (aí só
 * o km corta). Guardado por 1 min: muda só com remessa nova.
 */
export function fichasThrough(prisma: FichaPrisma): Promise<string | null> {
  const hit = fichasCache.get(prisma);
  if (hit && Date.now() - hit.at < FICHAS_TTL_MS) return hit.value;
  const value = (async () => {
    const newest = await prisma.failureEvent.findFirst({ where: IMPORTED_BREAKDOWN_WHERE, orderBy: { reportedAt: 'desc' }, select: { reportedAt: true } });
    if (!newest) return null;
    const last = isoDay(newest.reportedAt);
    const rows = await prisma.failureEvent.findMany({
      where: { ...IMPORTED_BREAKDOWN_WHERE, reportedAt: { gte: startOfDay(addDaysIso(last, -(FICHA_LOOKBACK_DAYS + 28))), lt: startOfDay(addDaysIso(last, 1)) } },
      select: { reportedAt: true },
    });
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(isoDay(r.reportedAt), (counts.get(isoDay(r.reportedAt)) ?? 0) + 1);
    return lastFullFichaDay(counts, last);
  })();
  const entry = { at: Date.now(), value };
  fichasCache.set(prisma, entry);
  // Falha de banco não fica guardada: a próxima chamada tenta de novo.
  value.catch(() => {
    if (fichasCache.get(prisma) === entry) fichasCache.delete(prisma);
  });
  return value;
}

/**
 * Esquece o último dia com km e o último dia de fichas guardados. Quem guarda uma conta que depende
 * deles (custo, carros críticos) chama isto quando chega dado novo: senão a conta refeita na hora do
 * aviso sairia com o corte antigo e ficaria guardada assim.
 */
export function forgetThrough(prisma: object): void {
  lastKmCache.delete(prisma);
  fichasCache.delete(prisma);
}

/**
 * Até que dia vale o cartão Socorros, dadas as duas fontes: o último despacho registrado no sistema
 * e o último socorro recebido por remessa (ficha de socorro ou chamado SOS). O despacho do sistema
 * entra na hora e não diz que a remessa chegou: havendo socorro importado, vale o dia dele, e os
 * dias depois da remessa não contam zero socorro importado. Base sem socorro importado: o sistema.
 *
 * `from` é o começo do período pedido no cartão. Período pedido inteiro depois da remessa, com
 * despacho do sistema dentro dele, mostra o que há (os despachos do sistema), como o cartão OS
 * abertas: o socorro registrado na semana não some até a próxima remessa. Sem `from` (a linha
 * "Dados recebidos"), vale sempre o dia da remessa.
 */
export function rescuesThroughOf(system: string | null, imported: string | null, from?: string): string | null {
  if (!imported) return system;
  if (from && system && imported < from && system >= from) return system;
  return imported;
}

/**
 * Até que dia há consumo, com diesel e elétrico em remessas separadas: o último dia em que as
 * tecnologias com leitura têm dado (o menor entre elas). Tecnologia sem leitura nenhuma não conta.
 */
export function consumptionThroughOf(diesel: string | null, ebus: string | null): string | null {
  return [diesel, ebus].filter((d): d is string => !!d).sort()[0] ?? null;
}

/** Até que dia vale a conta do MKBF e das Quebras, e qual fonte decidiu. */
export interface MkbfThrough {
  /** O último dia com as DUAS fontes: o menor entre `km` e `fichas`. Nulo sem km nenhum. */
  day: string | null;
  /** O último dia com km da frota antes do fim pedido. */
  km: string | null;
  /** O último dia completo de fichas de quebra recebidas (frota inteira, qualquer período). */
  fichas: string | null;
  /** Quem decidiu o dia: as fichas, quando pararam antes do km; senão o km. */
  by: 'km' | 'fichas' | null;
}

/** O menor entre o último dia com km e o último dia com fichas: a regra pura de `mkbfThrough`. */
export function mkbfThroughOf(km: string | null, fichas: string | null): MkbfThrough {
  if (!km) return { day: null, km, fichas, by: null };
  if (fichas && fichas < km) return { day: fichas, km, fichas, by: 'fichas' };
  return { day: km, km, fichas, by: 'km' };
}

/**
 * O último dia, antes de `before` (dia civil, exclusivo), com as duas fontes do MKBF: o km rodado
 * e as fichas de quebra. Cada uma chega numa remessa: quebra de dia sem km derruba o número, e km
 * de dia sem ficha conta zero quebra e infla o número. Dia sem as duas não entra nem no km nem nas
 * quebras. É o dia da remessa da frota, também no recorte: recorte e frota terminam no mesmo dia.
 *
 * MKBF, Quebras, Maiores falhas, o "MKBF do mês" e o quadro do mês usam todos este corte.
 */
export async function mkbfThrough(prisma: Pick<PrismaService, 'odometerReading' | 'failureEvent'>, before: string): Promise<MkbfThrough> {
  const [km, fichas] = await Promise.all([lastKmDay(prisma, before), fichasThrough(prisma)]);
  return mkbfThroughOf(km, fichas);
}

/**
 * Fim da conta do MKBF: o fim pedido ou, quando as remessas pararam antes dele, o fim do último
 * dia com km e fichas (`through`, "AAAA-MM-DD"). Sem corte nenhum, vale o fim pedido.
 */
export function mkbfEnd(to: Date, through: string | null): Date {
  if (!through) return to;
  const [y, m, d] = through.split('-').map(Number) as [number, number, number];
  const end = new Date(y, m - 1, d, 23, 59, 59, 999);
  return end < to ? end : to;
}
