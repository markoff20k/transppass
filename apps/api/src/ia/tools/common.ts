import { z, type ZodIssue } from 'zod';
import { MKBF_TARGET_KM_BY_TECHNOLOGY, MKBF_TECHNOLOGY_LABELS, type DashboardWidget } from '@app/shared';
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
      return `${where}${x.keys.length === 1 ? 'campo que esta consulta não aceita' : 'campos que esta consulta não aceita'}: ${x.keys.join(', ')}`;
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

// ---------------------------------------------------------------------------
// Cobertura dita ao usuário: uma frase curta, só com a data
// ---------------------------------------------------------------------------

/**
 * Como a ia.Transppass fala de até quando há dado (regra de 23/12/2026, pedido do cliente): UMA
 * frase curta, só com a data ("Dados atualizados até 20/12."). A consulta continua devolvendo as
 * datas e os períodos em campos estruturados, para o modelo usar o corte certo; a explicação de
 * como o dado entra no sistema não vai mais em frase pronta. O que existe só para impedir erro do
 * modelo (dia sem dado não é zero) sai marcado como nota interna.
 */
export const INTERNAL_NOTE = 'Nota interna (não repita ao usuário): ';
/** Instrução que o modelo lê e não repete: nunca vira frase da resposta. */
export const internalNote = (text: string) => `${INTERNAL_NOTE}${text}`;

/** "20/12" de um dia "AAAA-MM-DD" ou "DD/MM/AAAA". */
export const shortDay = (day: string) => (/^\d{4}-\d{2}-\d{2}/.test(day) ? `${day.slice(8, 10)}/${day.slice(5, 7)}` : day.slice(0, 5));

/** A frase padrão, a única que vai ao usuário: "Dados atualizados até 20/12." */
export const updatedThrough = (day: string) => `Dados atualizados até ${shortDay(day)}.`;
/** Quando duas origens param em dias diferentes e isso importa: "Km e viagens atualizados até 20/12; fichas de quebra até 23/12." */
export const updatedThroughBoth = (what: string, day: string, otherWhat: string, otherDay: string) => `${what} atualizados até ${shortDay(day)}; ${otherWhat} até ${shortDay(otherDay)}.`;
/** Período pedido depois do último dia atualizado. */
export const noDataAfter = (day: string) => `Sem dados para este período. ${updatedThrough(day)}`;

/**
 * A única ressalva que acompanha a data: o km vai além das fichas de quebra, o MKBF mostrado tende a
 * estar a maior, e quem lê precisa saber disso sem ouvir como o dado entra.
 */
export const MKBF_MAY_DROP = 'O MKBF pode cair quando as quebras desses dias entrarem.';

export const BREAKS_MAY_RISE = 'As quebras podem subir quando as desses dias entrarem.';

/** Km à frente das fichas de quebra: as duas datas e a ressalva do número, sem explicar a mecânica. */
export const lateFichasPhrase = (kmDay: string, fichasDay: string, about: 'mkbf' | 'quebras' = 'mkbf') => `${updatedThroughBoth('Km', kmDay, 'fichas de quebra', fichasDay)} ${about === 'mkbf' ? MKBF_MAY_DROP : BREAKS_MAY_RISE}`;

/** A nota interna de sempre: o que fica depois do último dia atualizado não é zero. */
export const AFTER_LAST_DAY_NOTE = internalNote('depois do último dia atualizado não há número: não trate como zero e não afirme que nada aconteceu. Ao usuário diga só a data, em uma frase.');
/** Ponto vazio em série ou tabela. */
export const EMPTY_POINT_NOTE = internalNote('null é ponto sem número: não trate como zero.');

// ---------------------------------------------------------------------------
// Meta do MKBF: uma por tecnologia, nenhuma para a frota inteira
// ---------------------------------------------------------------------------

const kmText = (n: number) => `${Math.round(n).toLocaleString('pt-BR')} km`;

/** As duas metas, escritas: "5.000 km no diesel e 10.000 km no elétrico". */
export const MKBF_TARGETS_TEXT = `${kmText(MKBF_TARGET_KM_BY_TECHNOLOGY.DIESEL)} no diesel e ${kmText(MKBF_TARGET_KM_BY_TECHNOLOGY.EBUS)} no elétrico`;

/** Sem meta única no MKBF: a regra que acompanha o resultado por tecnologia. */
export const MKBF_NO_SINGLE_TARGET = `O MKBF não tem meta única para a frota: a meta é de ${MKBF_TARGETS_TEXT}. Compare cada tecnologia com a meta dela e não diga que o número do conjunto (frota inteira ou recorte com as duas tecnologias) está na meta ou abaixo dela.`;

/**
 * O MKBF de cada tecnologia do cartão (escopo com diesel e elétrico), como o cartão o abre: o
 * número, o km, as quebras, a meta da tecnologia e a situação. Nulo quando o cartão tem uma
 * tecnologia só (a meta dele vai em `mkbfTarget`) ou não trouxe a abertura.
 */
export function mkbfByTechnologyFacts(w: Pick<DashboardWidget, 'mkbfByTechnology'>) {
  if (!w.mkbfByTechnology?.length) return null;
  return {
    regra: MKBF_NO_SINGLE_TARGET,
    tecnologias: w.mkbfByTechnology.map((t) => ({
      tecnologia: MKBF_TECHNOLOGY_LABELS[t.technology],
      carros: t.vehicles,
      mkbf: t.mkbf === null ? (t.kmTraveled > 0 && t.breakdowns === 0 ? `sem quebra no período (${kmText(t.kmTraveled)} rodados)` : 'sem dados para este período') : kmText(t.mkbf),
      km: kmText(t.kmTraveled),
      quebras: t.breakdowns,
      meta: kmText(t.target),
      situacaoDaMeta: t.onTarget === null ? null : t.onTarget ? 'na meta' : 'abaixo da meta',
    })),
  };
}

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
