import { z, type ZodIssue } from 'zod';
import type { PrismaService } from '../../prisma/prisma.service';
import { isoDay } from '../../consumption/consumption.calc';

/**
 * O que todas as ferramentas da ia.Transppass têm em comum: a forma de escrever data e hora, os
 * recortes de frota com um vocabulário só, o teto das listas e a cobertura das fichas de quebra.
 * Fica num arquivo próprio para a mesma pergunta nunca ter duas grafias nem duas datas de corte.
 */

// ---------------------------------------------------------------------------
// Data e hora: sempre no horário de São Paulo, nunca em UTC
// ---------------------------------------------------------------------------

const SP_OFFSET_MS = 3 * 3_600_000;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** "22/12/2026 14:05", no horário de São Paulo. */
export function fmtDateTimeSP(d: Date | string): string {
  const sp = new Date(new Date(d).getTime() - SP_OFFSET_MS).toISOString();
  return `${sp.slice(8, 10)}/${sp.slice(5, 7)}/${sp.slice(0, 4)} ${sp.slice(11, 16)}`;
}

/** O dia civil de São Paulo de um instante, "AAAA-MM-DD". */
export function spDay(d: Date | string): string {
  return new Date(new Date(d).getTime() - SP_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Um instante em texto ISO UTC ("2026-12-15T01:07:44.196Z") escrito no horário de São Paulo.
 * Meia-noite UTC exata é coluna de data civil (sem hora): vira só o dia, sem recuar três horas.
 */
export function isoInstantToSP(s: string): string {
  if (!ISO_INSTANT.test(s)) return s;
  if (/T00:00:00(\.0+)?Z$/.test(s)) return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
  return fmtDateTimeSP(s);
}

export const looksLikeUtcInstant = (s: string) => ISO_INSTANT.test(s);

// ---------------------------------------------------------------------------
// Recortes de frota: uma grafia só na entrada, com as variantes aceitas
// ---------------------------------------------------------------------------

const TECH_ALIASES: Record<string, 'DIESEL' | 'EBUS'> = {
  diesel: 'DIESEL',
  eletrico: 'EBUS',
  eletricos: 'EBUS',
  eletrica: 'EBUS',
  ebus: 'EBUS',
  'e-bus': 'EBUS',
};
const plain = (v: string) =>
  v
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

function techOf(v: unknown): unknown {
  return typeof v === 'string' ? (TECH_ALIASES[plain(v)] ?? v) : v;
}

/** Tecnologia para as consultas que filtram por DIESEL/EBUS: aceita diesel, eletrico, elétrico, EBUS. */
export const techUpperInput = z.preprocess(techOf, z.enum(['DIESEL', 'EBUS']));
/** Tecnologia para as consultas que filtram por diesel/eletrico: aceita as mesmas variantes. */
export const techLowerInput = z.preprocess((v) => {
  const t = techOf(v);
  return t === 'DIESEL' ? 'diesel' : t === 'EBUS' ? 'eletrico' : t;
}, z.enum(['diesel', 'eletrico']));
/** O que o modelo lê: uma grafia só em todas as ferramentas. */
export const techJsonSchema = { type: 'string', enum: ['diesel', 'eletrico'], description: 'Só diesel ou só elétricos' } as const;

/** Lote como a tela mostra: E8 (carros 81) e AR9 (carros 80). Aceita 81 e 80 como sinônimo. */
function lotOf(v: unknown): unknown {
  if (typeof v === 'number') return lotOf(String(v));
  if (typeof v !== 'string') return v;
  const t = v.trim().toUpperCase();
  return t === '81' ? 'E8' : t === '80' ? 'AR9' : t;
}
export const lotInput = z.preprocess(lotOf, z.enum(['E8', 'AR9']));
/** Lote em texto livre (cadastros com outros lotes), com 81 e 80 traduzidos. */
export const lotTextInput = z.preprocess(lotOf, z.string().trim().min(1).max(12));
export const lotJsonSchema = { type: 'string', enum: ['E8', 'AR9'], description: 'Só os carros do lote: E8 (carros 81) ou AR9 (carros 80)' } as const;

// ---------------------------------------------------------------------------
// Teto de lista: pedido acima do máximo devolve o máximo, não erro
// ---------------------------------------------------------------------------

/** Inteiro de 1 até `max`; acima do máximo vale o máximo (a saída diz "mostrando N de M"). */
export const clampedInt = (max: number) =>
  z
    .number()
    .int()
    .min(1)
    .transform((n) => Math.min(n, max));

// ---------------------------------------------------------------------------
// Mensagens de validação em português
// ---------------------------------------------------------------------------

/** O erro de entrada como o modelo deve ler: em português e com os valores aceitos. */
export function issueText(x: ZodIssue): string {
  const where = x.path.length ? `${x.path.join('.')}: ` : '';
  switch (x.code) {
    case 'invalid_enum_value':
      return `${where}valor "${String(x.received)}" não é aceito; use um destes: ${x.options.join(', ')}`;
    case 'invalid_type':
      return x.received === 'undefined' ? `${where}campo obrigatório` : `${where}tipo inválido (esperado ${x.expected}, veio ${x.received})`;
    case 'unrecognized_keys':
      return `${where}campo(s) que esta consulta não aceita: ${x.keys.join(', ')}`;
    case 'too_small':
      return `${where}abaixo do mínimo (${String(x.minimum)})`;
    case 'too_big':
      return `${where}acima do máximo (${String(x.maximum)})`;
    case 'invalid_string':
      return `${where}formato inválido${x.message && !/^Invalid/.test(x.message) ? ` (${x.message})` : ''}`;
    default:
      return `${where}${/^(Invalid|Expected|Required)/.test(x.message) ? 'valor inválido' : x.message}`;
  }
}

// ---------------------------------------------------------------------------
// Cobertura das fichas de quebra
// ---------------------------------------------------------------------------

export interface FichaCoverage {
  /** Último dia com ficha de quebra IMPORTADA (A, S ou T). */
  fichas: string | null;
  /** Último dia com evento registrado no próprio sistema. */
  sistema: string | null;
}

/**
 * Até que dia há ficha de quebra importada (A, S ou T) e até que dia há evento registrado no
 * próprio sistema. São duas fontes: um evento registrado no sistema depois da remessa não quer
 * dizer que as fichas daquele dia chegaram. A "linha Dados recebidos" do Dashboard usa o último
 * evento de quebra de qualquer origem; o aviso de fichas atrasadas precisa da data da ficha.
 */
export async function fichaCoverage(prisma: PrismaService): Promise<FichaCoverage> {
  const last = async (where: Record<string, unknown>) => {
    try {
      const r = await prisma.failureEvent.findFirst({ where, orderBy: { reportedAt: 'desc' }, select: { reportedAt: true } });
      return r?.reportedAt ? isoDay(r.reportedAt) : null;
    } catch {
      return null;
    }
  };
  const [fichas, sistema] = await Promise.all([last({ fichaKind: { not: null } }), last({ isImported: false })]);
  return { fichas, sistema };
}

export const FICHA_COVERAGE_NOTE =
  'São duas fontes: as fichas de quebra (A, S e T) chegam por remessa; os eventos registrados no próprio sistema entram na hora. Dia com evento do sistema e depois da última ficha ainda está sem as fichas.';

// ---------------------------------------------------------------------------
// Resposta de negócio que interrompe a consulta
// ---------------------------------------------------------------------------

/**
 * Uma resposta pronta lançada de dentro da consulta (ex.: a referência de carro serve a mais de
 * um carro). A camada de ferramentas devolve o conteúdo ao modelo como está; não é erro interno.
 */
export class IaToolReply extends Error {
  constructor(readonly reply: Record<string, unknown>) {
    super(typeof reply.erro === 'string' ? reply.erro : 'Resposta da consulta');
    this.name = 'IaToolReply';
  }
}
