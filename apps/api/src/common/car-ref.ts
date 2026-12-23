import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { ccoPrefixOf } from '../integration/transppass-rules';

/**
 * Referência de carro: a regra única de como o carro escrito vira o carro do cadastro. Vale
 * para as ferramentas da ia.Transppass (ia/tools/car-ref.ts) e para a busca das listas (OS,
 * histórico de OS, Eventos, Veículos).
 *
 * A tela mostra o carro pelo prefixo do CCO (81759 = lote E8, 80015 = lote AR9), o cadastro
 * guarda o número interno (759, 015) e a placa. Quem pergunta escreve de qualquer jeito:
 * "81759", "8 1759", "759", "0759", "15", "FLP-7356". Aqui os três viram o mesmo carro, e a
 * saída cita sempre o prefixo do CCO (formatCar).
 *
 * Regra: só casa por igualdade. Nada de "contém" nem "termina com": "59" não vira 759, e
 * "759" não casa 1759 nem 7590. Referência que serve a mais de um carro, ou a nenhum,
 * devolve null: a ferramenta responde "carro não encontrado", nunca total zero.
 */

/** O carro como toda ferramenta o recebe depois de resolvido. */
export type VehicleRef = { id: string; code: string; ccoPrefix: string | null; plate: string | null };

/** Linha do cadastro usada para casar: a referência mais o lote (para o prefixo de carro sem ccoPrefix gravado). */
export type VehicleRefRow = VehicleRef & { lot?: string | null };

export type VehicleLookup =
  | { status: 'found'; ref: string; vehicle: VehicleRef }
  | { status: 'ambiguous'; ref: string; candidates: VehicleRef[] }
  | { status: 'not_found'; ref: string };

const SELECT = { id: true, code: true, ccoPrefix: true, plate: true, lot: true } as const;
/** Acima disto a lista é resolvida com o cadastro inteiro (uma consulta, sem um OR gigante). */
const WHOLE_FLEET_FROM = 40;
/** Palavras que vêm junto do número e não fazem parte dele. */
const NOISE = /(^|[^A-Z0-9])(?:CARROS?|PREFIXOS?|VEICULOS?|ONIBUS|PLACAS?|NUMERO|N[º°.])(?=[^A-Z0-9]|$)/g;
const LOT_BY_NAME: Record<string, string> = { E8: 'E8', AR9: 'AR9' };

const upper = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
const alnum = (s: string) => s.replace(/[^A-Z0-9]/g, '');
const stripZeros = (digits: string) => digits.replace(/^0+(?=\d)/, '');
const isDigits = (s: string) => /^\d+$/.test(s);
const toRef = (v: VehicleRefRow): VehicleRef => ({ id: v.id, code: v.code, ccoPrefix: v.ccoPrefix ?? null, plate: v.plate ?? null });

type Parsed = {
  /** Só letras e números, em maiúsculas: "8 1759" → "81759", "flp-7356" → "FLP7356". */
  key: string;
  /** O texto como veio, em maiúsculas (cadastro com hífen no código). */
  raw: string;
  /** Números do carro equivalentes: "0759" → 759, 0759; "15" → 15, 015. */
  codes: string[];
  /** Lote escrito por extenso ("E8 759", "AR9 15"). */
  lot: string | null;
  /** Prefixo do CCO escrito (80 ou 81 + três dígitos), para o carro sem ccoPrefix gravado. */
  derived: string | null;
};

/** Lê a referência escrita. Devolve null quando não sobra nada para procurar. */
export function parseCarRef(ref: string): Parsed | null {
  const raw = upper(String(ref ?? '')).replace(NOISE, '$1 ').trim();
  let key = alnum(raw);
  if (!key) return null;
  let lot: string | null = null;
  const named = /^(E8|AR9)(\d{1,3})$/.exec(key);
  if (named) {
    lot = LOT_BY_NAME[named[1]!]!;
    key = named[2]!;
  }
  const codes = new Set<string>([key]);
  if (isDigits(key)) {
    const bare = stripZeros(key);
    codes.add(bare);
    // O cadastro grava o carro com três dígitos ("15" → "015"), como padCar da integração.
    codes.add(bare.padStart(3, '0'));
  }
  const derived = !lot && /^8[01]\d{3}$/.test(key) ? key : null;
  if (derived) codes.add(derived.slice(2));
  return { key, raw, codes: [...codes], lot, derived };
}

const normPlate = (plate: string | null | undefined) => alnum(upper(plate ?? ''));
const sameNumber = (code: string, key: string) => isDigits(code) && isDigits(key) && stripZeros(code) === stripZeros(key);

/**
 * Escolhe o carro da referência entre as linhas do cadastro (função pura; é a regra).
 * 1º a escrita exata (prefixo do CCO, número, placa); só sem nenhuma exata vale a escrita
 * equivalente (zeros à esquerda, lote por extenso, prefixo de carro sem ccoPrefix gravado).
 * Mais de um carro no mesmo passo = ambíguo.
 */
export function pickVehicle(ref: string, rows: readonly VehicleRefRow[]): VehicleLookup {
  const p = parseCarRef(ref);
  if (!p) return { status: 'not_found', ref };
  const settle = (hits: VehicleRefRow[]): VehicleLookup | null => {
    const unique = [...new Map(hits.map((v) => [v.id, v])).values()];
    if (unique.length === 1) return { status: 'found', ref, vehicle: toRef(unique[0]!) };
    if (unique.length > 1) return { status: 'ambiguous', ref, candidates: unique.map(toRef) };
    return null;
  };
  if (p.lot) {
    // "E8 759": o número dentro do lote dito.
    return settle(rows.filter((v) => v.lot === p.lot && (upper(v.code) === p.key || sameNumber(v.code, p.key)))) ?? { status: 'not_found', ref };
  }
  const exact = settle(rows.filter((v) => v.ccoPrefix === p.key || upper(v.code) === p.key || upper(v.code) === p.raw || normPlate(v.plate) === p.key));
  if (exact) return exact;
  const equivalent = settle(
    rows.filter(
      (v) =>
        sameNumber(v.code, p.key) ||
        // Carro sem ccoPrefix gravado: vale a regra da carta (81 = E8, 80 = os demais lotes, só carro de três dígitos).
        (p.derived !== null && !v.ccoPrefix && ccoPrefixOf(v.code, v.lot ?? null) === p.derived),
    ),
  );
  return equivalent ?? { status: 'not_found', ref };
}

/** O filtro do cadastro que traz todo carro que a referência pode ser (a escolha é de pickVehicle). */
export function carRefWhere(refs: readonly string[]): Prisma.VehicleWhereInput | null {
  const prefixes = new Set<string>();
  const codes = new Set<string>();
  const plates = new Set<string>();
  for (const ref of refs) {
    const p = parseCarRef(ref);
    if (!p) continue;
    if (!p.lot) {
      prefixes.add(p.key);
      plates.add(p.key);
      // Cadastro com a placa no formato antigo, com hífen ("ABC-1234").
      if (/^[A-Z]{3}[A-Z0-9]{4}$/.test(p.key)) plates.add(`${p.key.slice(0, 3)}-${p.key.slice(3)}`);
      if (p.raw !== p.key && !/\s/.test(p.raw)) codes.add(p.raw);
    }
    for (const c of p.codes) codes.add(c);
  }
  const or: Prisma.VehicleWhereInput[] = [
    ...(prefixes.size ? [{ ccoPrefix: { in: [...prefixes] } }] : []),
    ...[...codes].map((c) => ({ code: { equals: c, mode: 'insensitive' as const } })),
    ...[...plates].map((c) => ({ plate: { equals: c, mode: 'insensitive' as const } })),
  ];
  return or.length ? { OR: or } : null;
}

async function loadRows(prisma: PrismaService, refs: readonly string[]): Promise<VehicleRefRow[]> {
  if (refs.length >= WHOLE_FLEET_FROM) return prisma.vehicle.findMany({ select: SELECT, orderBy: { code: 'asc' } });
  const where = carRefWhere(refs);
  if (!where) return [];
  return prisma.vehicle.findMany({ where, select: SELECT, orderBy: { code: 'asc' } });
}

/** A referência resolvida com o motivo: achou, serve a mais de um carro, ou não existe. */
export async function lookupVehicleRef(prisma: PrismaService, ref: string): Promise<VehicleLookup> {
  const text = String(ref ?? '');
  if (!parseCarRef(text)) return { status: 'not_found', ref: text };
  return pickVehicle(text, await loadRows(prisma, [text]));
}

/**
 * O carro da referência: prefixo do CCO ("81759", "8 1759"), número do carro ("759", "0759")
 * ou placa (com ou sem hífen). Ambíguo ou inexistente devolve null.
 */
export async function resolveVehicleRef(prisma: PrismaService, ref: string): Promise<{ id: string; code: string; ccoPrefix: string | null; plate: string | null } | null> {
  const r = await lookupVehicleRef(prisma, ref);
  return r.status === 'found' ? r.vehicle : null;
}

/** Separa uma lista escrita ("81759, 81760 e 80015") nas referências de cada carro. */
export function splitCarRefs(text: string): string[] {
  return String(text ?? '')
    .split(/[,;|/\n]+|\s+[eE]\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export type VehicleRefsResult = {
  /** Carros achados, sem repetição, na ordem em que foram pedidos. */
  found: VehicleRef[];
  /** Referências que não são de nenhum carro, como vieram. */
  notFound: string[];
  /** Referências que servem a mais de um carro, como vieram. */
  ambiguous: string[];
  /** Quantas referências foram lidas (para "N de M" na saída). */
  asked: number;
};

/**
 * Vários carros de uma vez, com uma consulta só. Aceita a lista pronta ou o texto corrido
 * ("81759, 81760 e 80015"; "81759 81760" também). O que não for achado volta em notFound /
 * ambiguous: a ferramenta mostra quais ficaram de fora, nunca os some.
 */
export async function resolveVehicleRefs(prisma: PrismaService, refs: string | readonly string[]): Promise<VehicleRefsResult> {
  const pieces = (typeof refs === 'string' ? [refs] : [...refs]).flatMap((r) => splitCarRefs(String(r ?? '')));
  // "81759 81760": dois carros num pedaço só. "8 1759" e "E8 759" seguem inteiros (pedaço curto demais para ser um carro).
  const tokensOf = (piece: string) => {
    const t = piece.split(/\s+/);
    return t.length > 1 && t.every((x) => alnum(upper(x)).length >= 3) ? t : null;
  };
  const rows = await loadRows(prisma, pieces.flatMap((p) => [p, ...(tokensOf(p) ?? [])]));
  const out: VehicleRefsResult = { found: [], notFound: [], ambiguous: [], asked: 0 };
  const seen = new Set<string>();
  const take = (ref: string, r: VehicleLookup) => {
    out.asked += 1;
    if (r.status === 'found') {
      if (!seen.has(r.vehicle.id)) {
        seen.add(r.vehicle.id);
        out.found.push(r.vehicle);
      }
    } else if (r.status === 'ambiguous') out.ambiguous.push(ref);
    else out.notFound.push(ref);
  };
  for (const piece of pieces) {
    const whole = pickVehicle(piece, rows);
    const tokens = whole.status === 'not_found' ? tokensOf(piece) : null;
    if (tokens) for (const t of tokens) take(t, pickVehicle(t, rows));
    else take(piece, whole);
  }
  return out;
}

/** O carro como a tela mostra: o prefixo do CCO; carro de apoio (sem prefixo), o próprio número. */
export function formatCar(v: { code: string; ccoPrefix?: string | null }): string {
  return v.ccoPrefix ?? v.code;
}

/** Lista de carros em texto, pelo prefixo, com o corte à vista: "81759, 81760 (mostrando 2 de 5)". */
export function formatCars(list: readonly { code: string; ccoPrefix?: string | null }[], max = 20): string {
  const shown = list.slice(0, Math.max(1, max)).map(formatCar);
  return list.length > shown.length ? `${shown.join(', ')} (mostrando ${shown.length} de ${list.length})` : shown.join(', ');
}

/**
 * Prefixo do CCO escrito na busca de uma lista ("81759", "8 1759", "80013"): o prefixo, o
 * número do carro no cadastro e o lote que ele indica (81 = E8, 80 = os demais). Texto que
 * não é um prefixo inteiro devolve null, e a busca segue como texto livre.
 */
export function ccoPrefixSearch(search: string | null | undefined): { prefix: string; code: string; e8: boolean } | null {
  const prefix = parseCarRef(String(search ?? ''))?.derived ?? null;
  return prefix ? { prefix, code: prefix.slice(2), e8: prefix.startsWith('81') } : null;
}

/**
 * Busca de lista por carro: as condições a somar ao OU da busca livre para o carro ser achado
 * pelo prefixo do CCO, que é como a tela o mostra.
 *  - Qualquer texto: o prefixo gravado que contém o texto. É a busca enquanto se digita ("817",
 *    "8175" já trazem o 81759) e vale para prefixo gravado em qualquer formato.
 *  - Prefixo inteiro ("81759", "8 1759"): também por igualdade, como pickVehicle: o carro com esse
 *    prefixo gravado, ou o carro sem prefixo gravado cujo número e lote dão esse prefixo (81759 =
 *    759 do lote E8, 80013 = 013 fora do E8).
 * Texto vazio devolve lista vazia.
 */
export function carSearchWhere(search: string | null | undefined): Prisma.VehicleWhereInput[] {
  const text = String(search ?? '').trim();
  if (!text) return [];
  const typed: Prisma.VehicleWhereInput = { ccoPrefix: { contains: text, mode: 'insensitive' } };
  const p = ccoPrefixSearch(text);
  if (!p) return [typed];
  return [
    typed,
    { ccoPrefix: p.prefix },
    // Sem prefixo gravado vale a regra da carta (ccoPrefixOf): E8 é 81, qualquer outro lote (ou nenhum) é 80.
    { ccoPrefix: null, code: p.code, ...(p.e8 ? { lot: 'E8' } : { OR: [{ lot: null }, { lot: { not: 'E8' } }] }) },
  ];
}
