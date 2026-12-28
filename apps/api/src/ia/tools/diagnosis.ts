import { iaName } from '../../common/brand';
import { MaterialRequestStatus, Prisma } from '@prisma/client';
import { z } from 'zod';
import { AFTER_LAST_DAY_NOTE, internalNote, lotInput, lotJsonSchema, techJsonSchema, techUpperInput, updatedThrough } from './common';
import {
  VMRS_SUBSYSTEMS,
  VMRS_SYSTEMS,
  AVAILABILITY_RULES,
  describeFailureCode,
  failureModeByCode,
  resolveFailureFlags,
  subsystemByCode,
  systemByCode,
  type AvailabilityImpact,
  type AvailabilityImpactCar,
  type AvailabilityImpactGroup,
  type FailureCodeRule,
  type FoundDefects,
  type FoundDefectsQuery,
} from '@app/shared';
import type { PrismaService } from '../../prisma/prisma.service';
import type { FoundDefectsService } from '../../dashboard/found-defects.service';
import type { ImpactService } from '../../dashboard/impact.service';
import { classifyFoundDefect, computeFoundDefects, type FoundDefectRow } from '../../dashboard/found-defects';
import { brtDay, brtStart, dayNum, dayOf } from '../../dashboard/preventive-burndown';
import { FLEET_UNIVERSE } from '../../dashboard/fleet-group';
import { defectsFacts } from '../ia-indicators.service';
import { kitHeldQty, kitHoldsByMaterial } from '../../materials/kit-separation';
import type { IaToolDef } from '../ia-tools.service';

/**
 * Ferramentas de diagnóstico da ia.Transppass: o ponto de partida para a ação corretiva de uma
 * falha (catálogo, histórico, peças, reincidência), os defeitos constatados do período (o número
 * do cartão do Dashboard) e os carros que mais tiraram da disponibilidade (o "Impacto por carro").
 * Só leitura. A IA propõe; quem constata o defeito e decide a ação é a oficina.
 */

export interface DiagnosisDeps {
  prisma: PrismaService;
  foundDefects: FoundDefectsService;
  impact: ImpactService;
  findVehicle: (code: string) => Promise<{ id: string; code: string; plate: string | null } | null>;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD');
const MONTHS_PT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
/** Lote de operação → começo do prefixo do CCO (81 = E8, 80 = AR9), a regra do cartão. */
const LOT_PREFIX = { E8: '81', AR9: '80' } as const;
/** Meta da disponibilidade operacional definida pelo cliente (fração das horas exigidas). */
export const AVAILABILITY_TARGET = AVAILABILITY_RULES.targetRate;
/** Abaixo disso o recorte do histórico é pequeno demais e a busca sobe um nível (sistema). */
const MIN_EVENTS = 10;
/** Peças sugeridas, como na Garagem. */
const MAX_PARTS = 6;
const PART_REQUESTED: MaterialRequestStatus[] = [MaterialRequestStatus.REQUESTED, MaterialRequestStatus.SEPARATED];
const natureza = () =>
  `Ponto de partida tirado do histórico da frota, não é diagnóstico: quem constata o defeito é a oficina na inspeção. A ${iaName()} só sugere; nenhuma ação, pedido de peça ou OS é feito por ela.`;

const round = (v: number, d = 1) => Math.round(v * 10 ** d) / 10 ** d;
const pct = (part: number, total: number, d = 1) => (total > 0 ? round((part / total) * 100, d) : 0);
/** Número no texto, com vírgula decimal. */
const num = (v: number) => String(v).replace('.', ',');
const br = (iso: string) => iso.split('-').reverse().join('/');
const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const carOf = (v: { ccoPrefix?: string | null; code: string }) => v.ccoPrefix ?? v.code;

/** "nov/2026" quando o intervalo é um mês inteiro; senão "01/11 a 15/11". */
export function periodLabel(from: string, to: string): string {
  const [y, m] = from.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (from.endsWith('-01') && to === `${from.slice(0, 8)}${String(last).padStart(2, '0')}`) return `${MONTHS_PT[m - 1]}/${y}`;
  return from === to ? fmtDay(from) : `${fmtDay(from)} a ${fmtDay(to)}`;
}

// ---------------------------------------------------------------------------
// Reconhecer a falha: código composto (Modo-Sistema-Subsistema), código do catálogo,
// código da queixa da ficha (4 dígitos), subsistema ou texto livre.
// ---------------------------------------------------------------------------

/** Minúsculas, sem acento, só letras/números separados por um espaço. */
export function norm(text: string | null | undefined): string {
  return (text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Frase do léxico: "~" no fim casa como começo de palavra (radical); sem ele, palavra inteira. */
function phraseHit(text: string, phrase: string): boolean {
  const stem = phrase.endsWith('~');
  const p = (stem ? phrase.slice(0, -1) : phrase).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^| )${p}${stem ? '' : '( |$)'}`).test(text);
}

/** Como o motorista/CCO descreve cada modo de falha (o mais específico primeiro). */
const MODE_WORDS: [string, string[]][] = [
  ['NR', ['nao refriger~', 'nao gela', 'nao esfria', 'refriger~', 'esfria~', 'gela', 'gelando', 'calor no salao']],
  ['SP', ['sem partida', 'nao liga', 'nao pega', 'nao da partida', 'nao parte']],
  ['PF', ['sem forca', 'perda de forca', 'perdendo forca', 'perda de potencia', 'potencia reduzida', 'fraco', 'cortando aceleracao', 'nao acelera']],
  ['SA', ['superaquec~', 'super aquec~', 'aquecendo', 'fervendo', 'esquentando', 'temperatura alta']],
  ['DM', ['desligou', 'desligando', 'morreu', 'morrendo', 'apagou', 'apagando']],
  ['VZ', ['vazamento', 'vazando', 'vaza', 'infiltra~']],
  ['AF', ['nao fecha', 'nao abre', 'abrindo sozinh~', 'fechando sozinh~']],
  ['NT', ['neutra', 'neutro']],
  ['NC', ['nao carrega', 'nao pressuriza', 'descarreg~']],
  ['NE', ['nao engata', 'patina~', 'tranco']],
  ['SF', ['sem freio', 'freio baixo', 'nao segura', 'nao freia']],
  ['LA', ['luz acesa', 'luz no painel', 'acendeu', 'aceso', 'acesa']],
  ['FI', ['falhando', 'intermitente', 'engasg~']],
  ['BA', ['barulho', 'batendo', 'ronco', 'roncando', 'ruido']],
  ['VB', ['vibra~', 'trepida~']],
  ['AR', ['arriad~', 'arriando', 'nao nivela']],
  ['QC', ['queimad~', 'em curto', 'curto circuito']],
  ['FU', ['furad~', 'estour~']],
  ['QB', ['quebr~']],
  ['SO', ['solto', 'solta', 'soltou', 'soltando']],
  ['TR', ['travad~', 'travando', 'emperr~']],
  ['FE', ['codigo de falha', 'codigo ativo', 'falha eletronica']],
  ['NB', ['nivel baixo', 'baixo nivel']],
  ['DU', ['duro', 'durinh~', 'pesad~']],
  ['FA', ['faltando', 'ausente']],
  ['AP', ['apagad~', 'sem indicacao']],
  ['IN', ['inoperante', 'nao funciona', 'com defeito', 'parou de funcionar', 'nao esta funcionando']],
];

/** Onde está a falha: palavras que apontam um subsistema VMRS. */
const SUBSYSTEM_WORDS: [string, string[]][] = [
  ['030-001', ['motor de partida', 'alternador', 'bateria', 'arranque']],
  ['030-002', ['farol', 'farois', 'lanterna', 'lampada~', 'iluminacao', 'luz de freio', 'pisca']],
  ['030-007', ['letreiro', 'itinerario']],
  ['031-001', ['compressor do ar~', 'compressor do a c']],
  ['011-003', ['arrefecimento', 'radiador', 'bomba d agua', 'bomba de agua', 'agua do motor']],
  ['011-005', ['correia~']],
  ['013-002', ['injecao', 'bico injetor', 'injetor~']],
  ['014-001', ['arla']],
  ['019-001', ['cambio']],
  ['019-003', ['embreagem']],
  ['021-004', ['cuica', 'ar dos freios']],
  ['022-004', ['bolsa de ar', 'bolsao', 'bolsoes']],
  ['022-002', ['amortecedor~']],
  ['023-001', ['direcao hidraulica']],
  ['025-001', ['pneu~', 'roda', 'rodas']],
  ['174-010', ['porta~']],
  ['174-016', ['catraca']],
  ['174-007', ['vidro~', 'janela~']],
  ['174-012', ['limpador~', 'para brisa']],
  ['174-005', ['banco~', 'balaustre~']],
  ['032-001', ['tacografo', 'velocimetro']],
];

/** Palavras que apontam só o sistema. */
const SYSTEM_WORDS: [string, string[]][] = [
  ['031', ['ar condicionado', 'ar cond', 'a c', 'ac', 'climatiza~', 'ar refrigerado']],
  ['011', ['motor']],
  ['013', ['combustivel', 'diesel', 'tanque']],
  ['014', ['emissoes', 'scr', 'pos tratamento']],
  ['019', ['transmissao', 'marcha~']],
  ['021', ['freio~']],
  ['022', ['suspensao', 'mola~']],
  ['023', ['direcao', 'eixo~']],
  ['025', ['rodagem']],
  ['030', ['eletrica', 'eletrico', 'fusive~', 'rele', 'reles', 'chicote', 'sensor~']],
  ['034', ['ecu', 'modulo~', 'eletronica']],
  ['174', ['carroceria', 'funilaria', 'salao']],
];

export interface FailureSignature {
  mode: string | null;
  subsystem: string | null;
  system: string | null;
  catalogCode: string | null;
  allegedCode: string | null;
  text: string | null;
  /** Como a falha foi reconhecida. */
  via: string;
}

/** O que o texto livre diz: modo de falha, subsistema e sistema (a frase mais longa vence). */
export function readFailureText(text: string): { mode: string | null; subsystem: string | null; system: string | null } {
  const t = norm(text);
  const mode = MODE_WORDS.find(([, words]) => words.some((w) => phraseHit(t, w)))?.[0] ?? null;
  let best: { kind: 'sub' | 'sys'; code: string; len: number } | null = null;
  const consider = (kind: 'sub' | 'sys', list: [string, string[]][]) => {
    for (const [code, words] of list) {
      for (const w of words) if (phraseHit(t, w) && (!best || w.length > best.len)) best = { kind, code, len: w.length };
    }
  };
  consider('sub', SUBSYSTEM_WORDS);
  consider('sys', SYSTEM_WORDS);
  // O nome do subsistema/sistema como está no padrão também vale ("Porta pneumática").
  for (const s of VMRS_SUBSYSTEMS) if (!s.isGeneric && phraseHit(t, norm(s.name)) && (!best || s.name.length > best.len)) best = { kind: 'sub', code: s.code, len: s.name.length };
  for (const s of VMRS_SYSTEMS) if (phraseHit(t, norm(s.name)) && (!best || s.name.length > best.len)) best = { kind: 'sys', code: s.code, len: s.name.length };
  const hit = best as { kind: 'sub' | 'sys'; code: string; len: number } | null;
  if (!hit) return { mode, subsystem: null, system: null };
  return hit.kind === 'sub' ? { mode, subsystem: hit.code, system: hit.code.slice(0, 3) } : { mode, subsystem: null, system: hit.code };
}

const COMPOSED = /^([A-Z]{2})-(\d{3})-(\d{3})(?:-[A-Z0-9]{2})?$/;
const MODE_SYSTEM = /^([A-Z]{2})-(\d{3})$/;

/** Junta as entradas numa assinatura: código vence subsistema, que vence o texto. */
export function parseSignature(i: { falha?: string; codigo?: string; subsistema?: string }): FailureSignature {
  const sig: FailureSignature = { mode: null, subsystem: null, system: null, catalogCode: null, allegedCode: null, text: i.falha?.trim() || null, via: 'texto' };
  const code = i.codigo?.trim().toUpperCase();
  if (code) {
    const c = COMPOSED.exec(code);
    const ms = MODE_SYSTEM.exec(code);
    if (c) Object.assign(sig, { mode: c[1], subsystem: `${c[2]}-${c[3]}`, system: c[2], via: 'código da falha' });
    else if (ms) Object.assign(sig, { mode: ms[1], system: ms[2], via: 'código da falha' });
    else if (/^\d{4}$/.test(code)) Object.assign(sig, { allegedCode: code, via: 'código da queixa da ficha' });
    else Object.assign(sig, { catalogCode: code, via: 'código do catálogo' });
  }
  const sub = i.subsistema?.trim();
  if (sub) {
    if (/^\d{3}-\d{3}$/.test(sub)) {
      sig.subsystem ??= sub;
      sig.system ??= sub.slice(0, 3);
    } else if (/^\d{3}$/.test(sub)) sig.system ??= sub;
    else {
      const r = readFailureText(sub);
      sig.subsystem ??= r.subsystem;
      sig.system ??= r.system;
    }
    if (!code) sig.via = 'subsistema';
  }
  if (sig.text) {
    const r = readFailureText(sig.text);
    sig.mode ??= r.mode;
    if (!sig.subsystem && !sig.system) {
      sig.subsystem = r.subsystem;
      sig.system = r.system;
    }
  }
  return sig;
}

/** Palavras de busca do texto (para o catálogo e a busca no histórico). */
const STOPWORDS = new Set(['nao', 'com', 'sem', 'para', 'esta', 'carro', 'onibus', 'veiculo', 'falha', 'defeito', 'muito', 'pouco', 'segue', 'operacao']);
export function searchTokens(text: string | null): string[] {
  return [...new Set(norm(text).split(' ').filter((w) => w.length >= 4 && !STOPWORDS.has(w)))].slice(0, 5);
}

export interface CatalogCandidate {
  id: string;
  code: string;
  description: string;
  system: string | null;
  subsystem: string | null;
  failureModeCode: string | null;
  subsystemCode: string | null;
  probableCause: string | null;
}

/**
 * O item do catálogo que casa com a falha. Código do catálogo casa direto; senão pontua modo,
 * subsistema, sistema e palavras do texto, e só aceita com sistema + modo (ou subsistema), ou
 * palavras de sobra: casar "sem força" com "superaquecimento" só por ser motor seria enganoso.
 */
export function matchCatalog<T extends CatalogCandidate>(items: readonly T[], sig: FailureSignature): { item: T; how: string } | null {
  if (sig.catalogCode) {
    const item = items.find((i) => i.code.toUpperCase() === sig.catalogCode);
    return item ? { item, how: 'código do catálogo' } : null;
  }
  const tokens = searchTokens(sig.text);
  let best: { item: T; score: number; how: string[] } | null = null;
  for (const item of items) {
    const how: string[] = [];
    let score = 0;
    if (sig.mode && item.failureModeCode === sig.mode) {
      score += 30;
      how.push('modo de falha');
    }
    if (sig.subsystem && item.subsystemCode === sig.subsystem) {
      score += 40;
      how.push('subsistema');
    }
    if (sig.system && item.subsystemCode?.slice(0, 3) === sig.system) {
      score += 25;
      how.push('sistema');
    }
    const hay = norm([item.description, item.probableCause, item.system, item.subsystem].filter(Boolean).join(' '));
    const words = tokens.filter((w) => phraseHit(hay, `${w.slice(0, 6)}~`)).length;
    if (words) {
      score += 10 * words;
      how.push(`${words} palavra${words > 1 ? 's' : ''} do texto`);
    }
    if (score >= 50 && (!best || score > best.score)) best = { item, score, how };
  }
  return best ? { item: best.item, how: best.how.join(' + ') } : null;
}

/** Os recortes do histórico, do mais específico ao mais largo. */
export function eventLevels(sig: FailureSignature): { key: string; label: string; where: Prisma.Sql }[] {
  const out: { key: string; label: string; where: Prisma.Sql }[] = [];
  const { mode, subsystem: sub, system: sys } = sig;
  if (mode && sub) out.push({ key: 'falha', label: `mesma falha codificada (${mode}-${sub})`, where: Prisma.sql`e."failureCode" LIKE ${`${mode}-${sub}%`}` });
  if (mode && sys) out.push({ key: 'falhaNoSistema', label: `mesmo modo de falha no sistema (${mode}-${sys})`, where: Prisma.sql`e."failureCode" LIKE ${`${mode}-${sys}-%`}` });
  if (sub) out.push({ key: 'subsistema', label: `mesmo subsistema (${sub})`, where: Prisma.sql`e."subsystemCode" = ${sub}` });
  if (sys) out.push({ key: 'sistema', label: `mesmo sistema (${sys} ${systemByCode(sys)?.name ?? ''})`.replace(' )', ')'), where: Prisma.sql`e."subsystemCode" LIKE ${`${sys}-%`}` });
  return out;
}

const UNACCENT = (col: Prisma.Sql) => Prisma.sql`translate(lower(${col}), 'áàâãäéèêëíìîïóòôõöúùûüç', 'aaaaaeeeeiiiiooooouuuuc')`;
function tokensWhere(col: Prisma.Sql, tokens: string[]): Prisma.Sql {
  return Prisma.join(
    tokens.map((t) => Prisma.sql`${UNACCENT(col)} LIKE ${`%${t}%`}`),
    ' AND ',
  );
}

function monthsAgo(now: Date, months: number): Date {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
}

const GROUP_REASON: Record<AvailabilityImpactGroup, string> = {
  ALL: 'parado o período todo (retido na saída todos os dias)',
  RETAINED: 'retido na saída em parte dos dias',
  PARTIAL: 'saiu todos os dias; perdeu horas por quebra em operação',
};

// ---------------------------------------------------------------------------

export function buildDiagnosisTools(deps: DiagnosisDeps): IaToolDef[] {
  const { prisma, foundDefects, impact, findVehicle } = deps;

  // --- 1. diagnostico_falha -------------------------------------------------
  const diagnosisSchema = z
    .object({
      falha: z.string().trim().min(3).max(160).optional(),
      codigo: z.string().trim().min(2).max(24).optional(),
      subsistema: z.string().trim().min(3).max(60).optional(),
      carro: z.string().trim().min(1).max(16).optional(),
      meses: z.number().int().min(3).max(36).default(24),
    })
    .refine((x) => x.falha || x.codigo || x.subsistema, { message: 'Informe a falha (texto), o código ou o subsistema' });

  async function diagnose(raw: Record<string, unknown>, now = new Date()) {
    const i = diagnosisSchema.parse(raw);
    const sig = parseSignature(i);
    const from = monthsAgo(now, i.meses);
    const avisos: string[] = [];

    // Catálogo: itens ativos com o kit corretivo vigente.
    const items = await prisma.failureCatalogItem.findMany({
      where: { isActive: true },
      select: {
        id: true,
        code: true,
        description: true,
        system: true,
        subsystem: true,
        failureModeCode: true,
        subsystemCode: true,
        probableCause: true,
        estimatedRepairMinutes: true,
        fieldResolutionRate: true,
        fieldResolutionSamples: true,
        isSafety: true,
        isFastTrack: true,
        isDeferrable: true,
        correctiveKits: {
          where: { isActive: true },
          orderBy: { version: 'desc' },
          take: 1,
          select: { code: true, name: true, items: { select: { materialId: true, quantity: true, material: { select: { code: true, description: true, unit: true, stockQty: true, isActive: true } } } } },
        },
      },
    });
    if (sig.catalogCode) {
      const item = items.find((c) => c.code.toUpperCase() === sig.catalogCode);
      if (item) {
        sig.mode ??= item.failureModeCode;
        sig.subsystem ??= item.subsystemCode;
        sig.system ??= item.subsystemCode?.slice(0, 3) ?? null;
        sig.text ??= item.description;
      } else avisos.push(`Código ${sig.catalogCode} não está no catálogo de falhas`);
    }

    // Código da queixa da ficha (4 dígitos): a falha codificada que mais aparece com ela.
    if (sig.allegedCode && !sig.mode && !sig.system) {
      const rows = await prisma.$queryRaw<{ code: string; n: number }[]>`/* diag:alleged-signature */
        SELECT e."failureCode" AS code, COUNT(*)::int AS n
        FROM failure_events e JOIN maintenance_records r ON r."externalOs" = e."externalOs"
        WHERE r."allegedCode" = ${sig.allegedCode} AND e."failureCode" IS NOT NULL
        GROUP BY 1 ORDER BY 2 DESC LIMIT 1`;
      const c = rows[0] && COMPOSED.exec(rows[0].code);
      if (c) Object.assign(sig, { mode: c[1], subsystem: `${c[2]}-${c[3]}`, system: c[2] });
    }

    // Texto que o léxico não reconheceu: a falha codificada que mais aparece com essas palavras no CCO.
    const tokens = searchTokens(sig.text);
    if (!sig.mode && !sig.system && tokens.length) {
      const col = Prisma.sql`COALESCE(e."reportedDescription", '') || ' ' || COALESCE(e."ccoDefect", '')`;
      const rows = await prisma.$queryRaw<{ code: string; n: number }[]>`/* diag:text-signature */
        SELECT e."failureCode" AS code, COUNT(*)::int AS n FROM failure_events e
        WHERE e."failureCode" IS NOT NULL AND e."reportedAt" >= ${from} AND ${tokensWhere(col, tokens)}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 1`;
      const c = rows[0] && COMPOSED.exec(rows[0].code);
      if (c) Object.assign(sig, { mode: c[1], subsystem: `${c[2]}-${c[3]}`, system: c[2], via: 'texto (pela falha mais registrada com essas palavras)' });
    }

    const levels = eventLevels(sig);
    if (!levels.length && !sig.allegedCode) {
      return {
        aviso: 'Não reconheci a falha. Peça ao usuário o sistema (motor, ar-condicionado, portas, freios, elétrica e outros) e o sintoma (não liga, sem força, não refrigera, vazamento e outros), ou o código da falha (ex.: PF-011-000).',
        ...(avisos.length ? { avisos } : {}),
      };
    }

    // Recorte do histórico: o mais específico com amostra suficiente.
    let level = levels[0];
    for (const l of levels) {
      const [c] = await prisma.$queryRaw<{ n: number }[]>`/* diag:count */
        SELECT COUNT(*)::int AS n FROM failure_events e WHERE ${l.where} AND e."reportedAt" >= ${from} AND NOT e."isSimulated"`;
      level = l;
      if ((c?.n ?? 0) >= MIN_EVENTS) break;
    }
    const lvlIdx = level ? levels.indexOf(level) : -1;
    const where = level?.where ?? Prisma.sql`FALSE`;
    const today = brtDay(now);
    const cutoff = dayOf(dayNum(today) - 30);

    const catalog = matchCatalog(items, sig);
    const rules = catalog || sig.mode || sig.subsystem ? await prisma.failureCodeRule.findMany({ where: { isActive: true } }) : [];

    const [stats, topCars, linkedAlleged] = await Promise.all([
      prisma.$queryRaw<{ carroDias: number; ocorrencias: number; carros: number; perdidas: number; quebras: number; base: number; reincidiu: number }[]>`/* diag:stats */
        WITH d AS (
          SELECT e."vehicleId", (e."reportedAt" - interval '3 hours')::date AS dia, COUNT(*)::int AS n,
                 SUM(e."lostTrips")::int AS perdidas, BOOL_OR(e."isUnscheduledReturn") AS quebra
          FROM failure_events e WHERE ${where} AND e."reportedAt" >= ${from} AND NOT e."isSimulated"
          GROUP BY 1, 2
        ), s AS (SELECT d.*, LEAD(dia) OVER (PARTITION BY "vehicleId" ORDER BY dia) AS prox FROM d)
        SELECT COUNT(*)::int AS "carroDias", COALESCE(SUM(n), 0)::int AS ocorrencias, COUNT(DISTINCT "vehicleId")::int AS carros,
               COALESCE(SUM(perdidas), 0)::int AS perdidas, (COUNT(*) FILTER (WHERE quebra))::int AS quebras,
               (COUNT(*) FILTER (WHERE dia <= ${cutoff}::date))::int AS base,
               (COUNT(*) FILTER (WHERE dia <= ${cutoff}::date AND prox IS NOT NULL AND prox - dia <= 30))::int AS reincidiu
        FROM s`,
      prisma.$queryRaw<{ id: string; dias: number; ultima: Date }[]>`/* diag:cars */
        SELECT e."vehicleId" AS id, COUNT(DISTINCT (e."reportedAt" - interval '3 hours')::date)::int AS dias, MAX(e."reportedAt") AS ultima
        FROM failure_events e WHERE ${where} AND e."reportedAt" >= ${from} AND NOT e."isSimulated"
        GROUP BY 1 ORDER BY 2 DESC, 3 DESC LIMIT 5`,
      // As queixas das fichas ligadas a essa falha (o código da queixa muda pouco: sem janela).
      prisma.$queryRaw<{ code: string; text: string | null; n: number }[]>`/* diag:alleged */
        SELECT r."allegedCode" AS code, MAX(r."allegedText") AS text, COUNT(DISTINCT r.id)::int AS n
        FROM failure_events e JOIN maintenance_records r ON r."externalOs" = e."externalOs"
        WHERE ${where} AND r."allegedCode" IS NOT NULL
        GROUP BY 1 ORDER BY 3 DESC LIMIT 6`,
    ]);

    // Queixas que respondem por pelo menos 15% das fichas ligadas (até 3); sem ligação, a do código ou do texto.
    const linkedTotal = linkedAlleged.reduce((s, r) => s + r.n, 0);
    let alleged = linkedAlleged.filter((r) => r.n >= 3 && r.n / linkedTotal >= 0.15).slice(0, 3);
    if (sig.allegedCode && !alleged.some((a) => a.code === sig.allegedCode)) alleged = [{ code: sig.allegedCode, text: null, n: 0 }, ...alleged].slice(0, 3);
    if (!alleged.length && tokens.length) {
      alleged = await prisma.$queryRaw<{ code: string; text: string | null; n: number }[]>`/* diag:alleged-text */
        SELECT r."allegedCode" AS code, MAX(r."allegedText") AS text, COUNT(*)::int AS n FROM maintenance_records r
        WHERE r."allegedCode" IS NOT NULL AND ${tokensWhere(Prisma.sql`r."allegedText"`, tokens)}
        GROUP BY 1 ORDER BY 3 DESC LIMIT 3`;
    }
    const allegedCodes = alleged.map((a) => a.code);

    // Defeito constatado nas fichas com essas queixas, pela mesma classificação do cartão.
    const found = allegedCodes.length
      ? await prisma.$queryRaw<{ code: string | null; text: string | null; n: number }[]>`/* diag:found */
          SELECT r."foundCode" AS code, r."foundText" AS text, COUNT(*)::int AS n FROM maintenance_records r
          WHERE r."allegedCode" IN (${Prisma.join(allegedCodes)}) AND r."openedAt" >= ${from}
          GROUP BY 1, 2`
      : [];
    const defects = new Map<string, number>();
    const notDefect = new Map<string, number>();
    let unclassified = 0;
    for (const f of found) {
      if (!f.code?.trim()) {
        unclassified += f.n;
        continue;
      }
      const c = classifyFoundDefect(f.code, f.text);
      const m = c.notDefect ? notDefect : defects;
      m.set(c.label, (m.get(c.label) ?? 0) + f.n);
    }
    const defectTotal = [...defects.values()].reduce((s, n) => s + n, 0);
    const notDefectTotal = [...notDefect.values()].reduce((s, n) => s + n, 0);
    const topDefects = [...defects.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR')).slice(0, 8);

    // Peças mais aplicadas: a consulta da Garagem (partSuggestions), no recorte da falha e, sem histórico, nos mais largos.
    let parts: { id: string; fichas: number }[] = [];
    let partsBase = 0;
    let partsLevel = level;
    for (const l of lvlIdx >= 0 ? levels.slice(lvlIdx) : []) {
      parts = await prisma.$queryRaw<{ id: string; fichas: number }[]>`/* diag:parts */
        SELECT m.id, COUNT(DISTINCT r.id)::int AS fichas
        FROM failure_events e
        JOIN maintenance_records r ON r."externalOs" = e."externalOs"
        JOIN maintenance_record_materials rm ON rm."recordId" = r.id
        JOIN materials m ON m.id = rm."materialId" AND m."isActive"
        WHERE ${l.where}
          AND (m."classCode" IS NULL OR (m."classCode" NOT LIKE '0302%' AND m."classCode" NOT LIKE '10%'))
        GROUP BY m.id
        ORDER BY fichas DESC, SUM(rm.quantity) DESC
        LIMIT ${MAX_PARTS}`;
      if (parts.length) {
        partsLevel = l;
        const [b] = await prisma.$queryRaw<{ n: number }[]>`/* diag:parts-base */
          SELECT COUNT(DISTINCT r.id)::int AS n FROM failure_events e JOIN maintenance_records r ON r."externalOs" = e."externalOs" WHERE ${l.where}`;
        partsBase = b?.n ?? 0;
        break;
      }
    }
    const kit = catalog?.item.correctiveKits[0] ?? null;
    const stockIds = [...new Set([...parts.map((p) => p.id), ...(kit?.items.map((k) => k.materialId) ?? [])])];
    const [materials, held, kitHolds] = stockIds.length
      ? await Promise.all([
          prisma.material.findMany({ where: { id: { in: stockIds } }, select: { id: true, code: true, description: true, unit: true, stockQty: true, reorderPoint: true, isActive: true } }),
          prisma.materialRequest.groupBy({ by: ['materialId'], where: { materialId: { in: stockIds }, status: { in: PART_REQUESTED } }, _sum: { quantity: true } }),
          // O kit de preventiva já separado e ainda não entregue também segura o saldo.
          kitHoldsByMaterial(prisma, stockIds),
        ])
      : [[], [], new Map<string, never[]>()];
    const matById = new Map(materials.map((m) => [m.id, m]));
    const heldBy = new Map(stockIds.map((id) => [id, kitHeldQty(kitHolds.get(id))]));
    for (const h of held) heldBy.set(h.materialId, (heldBy.get(h.materialId) ?? 0) + Number(h._sum?.quantity ?? 0));
    const free = (id: string, stock: number) => round(Math.max(0, stock - (heldBy.get(id) ?? 0)), 2);

    const pecas = parts.flatMap((p) => {
      const m = matById.get(p.id);
      if (!m) return [];
      const stock = Number(m.stockQty);
      const livre = free(m.id, stock);
      return [
        {
          codigo: m.code,
          peca: m.description,
          fichas: p.fichas,
          pctDasFichas: pct(p.fichas, partsBase),
          saldo: round(stock, 2),
          saldoLivre: livre,
          unidade: m.unit,
          ...(m.reorderPoint !== null && stock <= m.reorderPoint ? { abaixoDoPontoDePedido: true } : {}),
        },
      ];
    });

    // Carros que mais repetem e, se veio, o carro pedido.
    const carIds = topCars.map((c) => c.id);
    const carRows = carIds.length ? await prisma.vehicle.findMany({ where: { id: { in: carIds } }, select: { id: true, code: true, ccoPrefix: true, model: true } }) : [];
    const carById = new Map(carRows.map((v) => [v.id, v]));

    let carro: Record<string, unknown> | undefined;
    let carRepeats = 0;
    let carLabel: string | null = null;
    if (i.carro) {
      const v = await findVehicle(i.carro);
      if (!v) carro = { erro: `Carro ${i.carro} não encontrado na frota` };
      else {
        const full = await prisma.vehicle.findUnique({ where: { id: v.id }, select: { code: true, ccoPrefix: true, model: true, technology: true } });
        carLabel = carOf(full ?? v);
        const ninety = new Date(now.getTime() - 90 * 86_400_000);
        const [events, counts, records] = await Promise.all([
          prisma.$queryRaw<{ em: Date; codigo: string | null; falha: string | null; os: string | null; quebra: boolean; constatado: string | null; acoes: string | null; pecas: string | null }[]>`/* diag:car */
            SELECT e."reportedAt" AS em, e."failureCode" AS codigo, COALESCE(e."reportedDescription", e."ccoDefect") AS falha, e."externalOs" AS os,
                   e."isUnscheduledReturn" AS quebra, r."foundText" AS constatado, r."actions" AS acoes,
                   (SELECT string_agg(DISTINCT rm.description, '; ') FROM maintenance_record_materials rm WHERE rm."recordId" = r.id) AS pecas
            FROM failure_events e LEFT JOIN maintenance_records r ON r."externalOs" = e."externalOs"
            WHERE e."vehicleId" = ${v.id}::uuid AND ${where} AND NOT e."isSimulated"
            ORDER BY e."reportedAt" DESC LIMIT 8`,
          prisma.$queryRaw<{ janela: number; noventa: number }[]>`/* diag:car-count */
            SELECT COUNT(DISTINCT (e."reportedAt" - interval '3 hours')::date) FILTER (WHERE e."reportedAt" >= ${from})::int AS janela,
                   COUNT(DISTINCT (e."reportedAt" - interval '3 hours')::date) FILTER (WHERE e."reportedAt" >= ${ninety})::int AS noventa
            FROM failure_events e WHERE e."vehicleId" = ${v.id}::uuid AND ${where} AND NOT e."isSimulated"`,
          allegedCodes.length
            ? prisma.$queryRaw<{ em: Date; tipo: string; queixa: string | null; constatado: string | null; acoes: string | null; pecas: string | null }[]>`/* diag:car-records */
                SELECT r."openedAt" AS em, r.kind AS tipo, r."allegedText" AS queixa, r."foundText" AS constatado, r."actions" AS acoes,
                       (SELECT string_agg(DISTINCT rm.description, '; ') FROM maintenance_record_materials rm WHERE rm."recordId" = r.id) AS pecas
                FROM maintenance_records r
                WHERE r."vehicleId" = ${v.id}::uuid AND r."allegedCode" IN (${Prisma.join(allegedCodes)})
                ORDER BY r."openedAt" DESC LIMIT 6`
            : Promise.resolve([]),
        ]);
        const c = counts[0] ?? { janela: 0, noventa: 0 };
        carRepeats = c.noventa;
        const daysBetween = events.map((e, k) => {
          const next = events[k + 1];
          return next ? Math.round((e.em.getTime() - next.em.getTime()) / 86_400_000) : null;
        });
        carro = {
          carro: carLabel,
          ...(full?.model ? { modelo: full.model } : {}),
          ocorrenciasNaJanela: c.janela,
          ocorrenciasUltimos90Dias: c.noventa,
          ...(c.janela === 0 ? { aviso: 'O carro não tem essa falha registrada na janela' } : {}),
          ultimasOcorrencias: events.map((e, k) => ({
            data: br(brtDay(e.em)),
            ...(e.codigo ? { codigo: e.codigo } : {}),
            ...(e.falha ? { falha: e.falha.slice(0, 90) } : {}),
            ...(e.quebra ? { quebra: true } : {}),
            ...(e.os ? { os: e.os } : {}),
            ...(e.constatado ? { constatado: e.constatado } : {}),
            ...(e.acoes ? { acoes: e.acoes.slice(0, 120) } : {}),
            ...(e.pecas ? { pecas: e.pecas.slice(0, 160) } : {}),
            ...(daysBetween[k] !== null ? { diasDesdeAnterior: daysBetween[k] } : {}),
          })),
          ...(records.length
            ? {
                fichasComEssaQueixa: records.map((r) => ({
                  data: br(brtDay(r.em)),
                  tipo: r.tipo,
                  ...(r.constatado ? { constatado: r.constatado } : {}),
                  ...(r.acoes ? { acoes: r.acoes.slice(0, 120) } : {}),
                  ...(r.pecas ? { pecas: r.pecas.slice(0, 160) } : {}),
                })),
              }
            : {}),
        };
      }
    }

    // Catálogo e criticidade.
    const flags = resolveFailureFlags(rules as unknown as FailureCodeRule[], { failureModeCode: sig.mode, subsystemCode: sig.subsystem }, catalog?.item ?? null);
    const kitItems = (kit?.items ?? [])
      .filter((k) => k.material.isActive)
      .map((k) => {
        const stock = Number(k.material.stockQty);
        const livre = free(k.materialId, stock);
        const qtd = Number(k.quantity);
        return { codigo: k.material.code, peca: k.material.description, quantidade: round(qtd, 2), unidade: k.material.unit, saldoLivre: livre, ...(livre < qtd ? { semSaldoSuficiente: true } : {}) };
      });
    const catalogo = catalog
      ? {
          item: catalog.item.code,
          descricao: catalog.item.description,
          casouPor: catalog.how,
          ...(catalog.item.probableCause ? { causaProvavel: catalog.item.probableCause } : {}),
          ...(catalog.item.estimatedRepairMinutes ? { tempoEstimadoDeReparo: `${round(catalog.item.estimatedRepairMinutes / 60, 1)} h` } : {}),
          resolucaoEmCampo:
            catalog.item.fieldResolutionRate !== null && catalog.item.fieldResolutionSamples > 0
              ? `${round(Number(catalog.item.fieldResolutionRate) * 100, 0)}% (${catalog.item.fieldResolutionSamples} socorros)`
              : 'sem amostra de socorro ainda',
          kitCorretivo: kit ? { codigo: kit.code, nome: kit.name, itens: kitItems } : null,
        }
      : null;

    const stat = stats[0] ?? { carroDias: 0, ocorrencias: 0, carros: 0, perdidas: 0, quebras: 0, base: 0, reincidiu: 0 };
    const recurrence = pct(stat.reincidiu, stat.base);
    const mode = failureModeByCode(sig.mode);
    const subsystem = subsystemByCode(sig.subsystem);
    const system = systemByCode(sig.system);
    const code = sig.mode && sig.subsystem ? `${sig.mode}-${sig.subsystem}` : sig.mode && sig.system ? `${sig.mode}-${sig.system}` : null;

    // O ponto de partida.
    const itens: string[] = [];
    if (flags.isSafety) itens.push('Falha marcada como de segurança: tem prioridade na fila e o carro não deve ser liberado sem a correção.');
    if (catalogo?.causaProvavel) itens.push(`Causa provável no catálogo: ${catalogo.causaProvavel}.`);
    for (const [label, n] of topDefects.slice(0, 2)) itens.push(`Verificar primeiro: ${label} (${pct(n, defectTotal, 0)}% dos defeitos constatados com essa queixa).`);
    if (kit) {
      const missing = kitItems.filter((k) => k.semSaldoSuficiente).map((k) => k.peca);
      itens.push(`Kit corretivo do catálogo (${kit.code}): ${missing.length ? `sem saldo livre suficiente de ${missing.join(', ')}` : 'todos os itens com saldo livre'}.`);
    }
    const top3 = pecas.slice(0, 3);
    if (top3.length)
      itens.push(
        `Peças que mais saíram nessa falha: ${top3.map((p) => `${p.peca} (${num(p.pctDasFichas)}% das fichas; saldo livre ${num(p.saldoLivre)} ${p.unidade})`).join('; ')}.`,
      );
    const noStock = pecas.filter((p) => p.saldoLivre <= 0).map((p) => p.peca);
    if (noStock.length) itens.push(`Sem saldo livre no almoxarifado: ${noStock.join(', ')}. Avisar o almoxarifado antes de parar o carro.`);
    if (stat.base >= 10 && recurrence >= 30) itens.push(`Reincidência alta (${num(recurrence)}% voltam em até 30 dias): conferir se a causa raiz foi tratada, não só o sintoma.`);
    if (carLabel && carRepeats >= 2) itens.push(`O carro ${carLabel} teve essa falha em ${carRepeats} dias nos últimos 90: tratar como reincidência e revisar o que foi feito na última intervenção.`);
    if (notDefectTotal > 0 && notDefectTotal / (notDefectTotal + defectTotal) >= 0.2)
      itens.push(`${pct(notDefectTotal, notDefectTotal + defectTotal, 0)}% das fichas com essa queixa não confirmaram defeito: confirmar o sintoma com o motorista antes de trocar peça.`);

    return {
      falha: {
        descricao: describeFailureCode(sig.mode, sig.subsystem) ?? ([system?.name, subsystem && !subsystem.isGeneric ? subsystem.name : null, mode?.name].filter(Boolean).join(' · ') || sig.text),
        ...(code ? { codigo: code } : {}),
        ...(sig.text ? { textoInformado: sig.text } : {}),
        reconhecidaPor: sig.via,
        ...(flags.isSafety ? { seguranca: true } : {}),
        ...(flags.isFastTrack ? { fastTrack: true } : {}),
      },
      ...(avisos.length ? { avisos } : {}),
      historicoDaFrota: level
        ? {
            recorte: level.label,
            janela: `últimos ${i.meses} meses (desde ${br(brtDay(from))})`,
            ocorrencias: stat.ocorrencias,
            carroDias: stat.carroDias,
            carros: stat.carros,
            quebras: stat.quebras,
            viagensPerdidas: stat.perdidas,
            repeticaoDaQueixaEm30Dias:
              stat.base > 0
                ? { naoEAListaFalhasReincidentes: 'Medida própria deste diagnóstico: a mesma queixa de novo no mesmo carro. A definição de "falha reincidente" e a lista da Garagem são só as de falhas_reincidentes.', pct: recurrence, dias: stat.base, voltaram: stat.reincidiu, regra: 'carro-dia com a mesma falha de novo no mesmo carro em até 30 dias (os últimos 30 dias não entram)' }
                : 'sem base para medir',
            carrosQueMaisRepetem: topCars.map((c) => {
              const v = carById.get(c.id);
              return { carro: v ? carOf(v) : '?', ...(v?.model ? { modelo: v.model } : {}), dias: c.dias, ultima: br(brtDay(c.ultima)) };
            }),
          }
        : null,
      catalogo: catalogo ?? { aviso: 'Nenhum item do catálogo de falhas casa com essa falha: sem causa provável, tempo de reparo nem kit corretivo cadastrados.' },
      constatadoQuandoAlegada: allegedCodes.length
        ? {
            queixas: alleged.map((a) => [a.code, a.text].filter(Boolean).join(' ')),
            fichasComDefeito: defectTotal,
            defeitos: topDefects.map(([label, n]) => ({ defeito: label, fichas: n, pct: pct(n, defectTotal) })),
            ...(notDefectTotal ? { naoConfirmaramDefeito: { fichas: notDefectTotal, motivos: [...notDefect.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([l, n]) => `${l} (${n})`) } } : {}),
            ...(unclassified ? { semCodigoDeDefeito: unclassified } : {}),
          }
        : { aviso: 'Sem ficha de manutenção ligada a essa queixa para ver o defeito constatado' },
      pecasMaisAplicadas: pecas.length
        ? { base: `${partsLevel?.label ?? ''}: ${partsBase} fichas com peça aplicada (todo o histórico)`, pecas }
        : { aviso: 'Sem peça aplicada no histórico dessa falha' },
      ...(carro ? { carro } : {}),
      sugestoes: { natureza: natureza(), itens },
    };
  }

  // --- 2. defeitos_constatados ----------------------------------------------
  const defectsSchema = z
    .object({
      de: day,
      ate: day,
      carro: z.string().trim().min(1).max(16).optional(),
      lote: lotInput.optional(),
      soQuebras: z.boolean().default(false),
    })
    .refine((x) => x.de <= x.ate, { message: 'de deve ser antes de ate', path: ['ate'] });

  /** Os defeitos mais frequentes (item a item), além das famílias que o cartão já lê. */
  const topItems = (d: FoundDefects, n = 10) =>
    d.families
      .flatMap((f) => f.items.map((it) => ({ defeito: it.label, familia: f.label, fichas: it.count, carros: it.vehicles, antes: it.previous })))
      .sort((a, b) => b.fichas - a.fichas || a.defeito.localeCompare(b.defeito, 'pt-BR'))
      .slice(0, n);

  async function defects(raw: Record<string, unknown>) {
    const i = defectsSchema.parse(raw);
    const q: FoundDefectsQuery = { from: i.de, to: i.ate, scope: i.soQuebras ? 'breakdowns' : 'all', ...(i.lote ? { lot: LOT_PREFIX[i.lote] } : {}) };
    const fleet = await foundDefects.build(q);
    // O cartão recuou para outra janela, sem nenhum dia em comum com o período pedido: o número dela não responde pelo pedido.
    if (fleet.used.to < i.de) {
      return {
        periodoPedido: `${br(i.de)} a ${br(i.ate)}`,
        semDados: `Sem dados para este período. Defeitos constatados atualizados até ${br(fleet.used.to).slice(0, 5)}.`,
        notaInterna: internalNote('o cartão Defeitos constatados conta até o último dia com as fichas já classificadas (com o código do defeito); depois dele não há número: não afirme que não houve defeito. Para as fichas do período, com o texto do defeito, use fichas_manutencao.'),
        oCartaoMostra: { nota: 'Sem ficha classificada no período pedido, o cartão Defeitos constatados recua para a última janela com dado. Para ver esses números, consulte de novo com esse período; eles NÃO são do período pedido.', periodo: `${br(fleet.used.from)} a ${br(fleet.used.to)}`, fichasComDefeito: fleet.total },
      };
    }
    const fichaNote = { fichasNota: 'Contagem de FICHAS com defeito constatado. Não é o número de quebras do cartão nem do MKBF (mkbf_cartao): uma quebra pode não ter defeito constatado, e o cartão soma os eventos registrados no próprio sistema.' };
    if (!i.carro) {
      const facts = defectsFacts(fleet, null);
      return {
        ...facts,
        ...fichaNote,
        maioresFamilias: fleet.families.slice(0, 8).map((f, k) => (k < 4 ? facts.maioresFamilias[k] : { familia: f.label, fichas: f.count, parteDoTotal: `${num(round(f.share * 100, 1))}%`, carros: f.vehicles, antes: f.previous })),
        defeitosMaisFrequentes: topItems(fleet),
      };
    }
    const v = await findVehicle(i.carro);
    if (!v) return { erro: `Carro ${i.carro} não encontrado na frota` };
    // O carro nas mesmas janelas do cartão da frota (período usado e anterior), pela mesma conta.
    const kinds: Prisma.MaintenanceRecordWhereInput = { kind: i.soQuebras ? { in: ['A', 'S', 'T'] } : { notIn: ['PV', 'OF'] }, vehicleId: v.id, vehicle: FLEET_UNIVERSE };
    const load = async (a: string, b: string): Promise<FoundDefectRow[]> => {
      const rows = await prisma.maintenanceRecord.groupBy({
        by: ['vehicleId', 'foundCode', 'foundText'],
        where: { ...kinds, openedAt: { gte: brtStart(a), lt: brtStart(dayOf(dayNum(b) + 1)) } },
        _count: { _all: true },
      });
      return rows.map((r) => ({ vehicleId: r.vehicleId, foundCode: r.foundCode, foundText: r.foundText, count: r._count._all }));
    };
    const [current, previous, full] = await Promise.all([
      load(fleet.used.from, fleet.used.to),
      load(fleet.previousRange.from, fleet.previousRange.to),
      prisma.vehicle.findUnique({ where: { id: v.id }, select: { code: true, ccoPrefix: true, model: true } }),
    ]);
    const car = computeFoundDefects({
      current,
      previous,
      vehicles: new Map([[v.id, { code: full?.code ?? v.code, ccoPrefix: full?.ccoPrefix ?? null }]]),
      scope: q.scope,
      lot: null,
      previousRange: fleet.previousRange,
      requested: fleet.requested,
      used: fleet.used,
      fellBack: fleet.fellBack,
    });
    const facts = defectsFacts(car, null) as Record<string, unknown> & { maioresFamilias: Record<string, unknown>[] };
    const strip = (f: Record<string, unknown>) => {
      const { carrosQueMaisRepetem: _drop, carros: _c, ...rest } = f;
      return rest;
    };
    const { carrosComDefeito: _cars, fichasPorCarro: _perCar, ...carFacts } = facts;
    const change = (cur: number, prev: number) => (prev === 0 ? (cur > 0 ? 'novo' : 'estável') : `${cur >= prev ? '+' : '−'}${num(round((Math.abs(cur - prev) / prev) * 100, 0))}%`);
    return {
      carro: carOf(full ?? v),
      ...(full?.model ? { modelo: full.model } : {}),
      ...carFacts,
      ...fichaNote,
      indicador: 'Defeitos constatados nas fichas do carro, agrupados por família de defeito semelhante',
      maioresFamilias: car.families.slice(0, 8).map((f) => ({ familia: f.label, fichas: f.count, parteDoTotal: `${num(round(f.share * 100, 1))}%`, antes: f.previous, variacao: change(f.count, f.previous) })),
      queMaisCresceram: (facts.queMaisCresceram as Record<string, unknown>[]).map(strip),
      familiasNovas: (facts.familiasNovas as Record<string, unknown>[]).map(strip),
      defeitosMaisFrequentes: topItems(car).map(({ carros: _c, ...rest }) => rest),
      frotaNoMesmoPeriodo: { fichasComDefeito: fleet.total, carrosComDefeito: fleet.vehicles, fichasPorCarro: fleet.vehicles ? round(fleet.total / fleet.vehicles, 1) : null },
    };
  }

  // --- 3. impacto_disponibilidade -------------------------------------------
  const impactSchema = z
    .object({
      de: day,
      ate: day,
      lote: lotInput.optional(),
      tecnologia: techUpperInput.optional(),
      limite: z
        .number()
        .int()
        .min(1)
        .transform((n) => Math.min(n, 30))
        .default(10),
    })
    .refine((x) => x.de <= x.ate, { message: 'de deve ser antes de ate', path: ['ate'] });

  async function availabilityImpact(raw: Record<string, unknown>) {
    const i = impactSchema.parse(raw);
    const d: AvailabilityImpact = await impact.availability({ from: i.de, to: i.ate });
    if (d.days === 0 || d.operational === null) return { periodo: `${br(i.de)} a ${br(i.ate)}`, semDados: 'Sem dados para este período' };
    if (d.used.to < i.de) {
      return { periodoPedido: `${br(i.de)} a ${br(i.ate)}`, semDados: `Sem dados para este período. ${updatedThrough(d.used.to)}`, notaInterna: AFTER_LAST_DAY_NOTE, oCartaoMostra: { nota: internalNote('o cartão recua para a última janela com dado; esse número NÃO é do período pedido.'), periodo: `${br(d.used.from)} a ${br(d.used.to)}`, disponibilidade: `${num(round(d.operational * 100, 1))}%` } };
    }
    // Até que dia veio a planilha da operação: depois dela o número sai só das OS do sistema.
    const operationThrough = await (async () => prisma.vehicleLineDay.aggregate({ _max: { date: true } }))().then((r) => (r?._max?.date ? r._max.date.toISOString().slice(0, 10) : null), () => null);

    const ids = d.cars.map((c) => c.vehicleId);
    const info = ids.length ? await prisma.vehicle.findMany({ where: { id: { in: ids } }, select: { id: true, lot: true, technology: true, ccoPrefix: true } }) : [];
    const infoBy = new Map(info.map((v) => [v.id, v]));
    const inScope = (c: AvailabilityImpactCar) => {
      const v = infoBy.get(c.vehicleId);
      if (i.tecnologia && v?.technology !== i.tecnologia) return false;
      if (i.lote) {
        const prefix = v?.ccoPrefix ?? c.ccoPrefix ?? '';
        if (v?.lot !== i.lote && !prefix.startsWith(LOT_PREFIX[i.lote])) return false;
      }
      return true;
    };
    const scoped = d.cars.filter(inScope);
    const top = scoped.slice(0, i.limite);

    // O que derrubou cada carro do topo: as falhas do período.
    const [fromDate, toDate] = [brtStart(d.used.from), brtStart(dayOf(dayNum(d.used.to) + 1))];
    const events = top.length
      ? await prisma.failureEvent.findMany({
          where: { vehicleId: { in: top.map((c) => c.vehicleId) }, reportedAt: { gte: fromDate, lt: toDate }, isSimulated: false },
          select: { vehicleId: true, ccoDefect: true, reportedDescription: true, isUnscheduledReturn: true, catalogItem: { select: { description: true } } },
        })
      : [];
    const evBy = new Map<string, { n: number; quebras: number; motivos: Map<string, number> }>();
    for (const e of events) {
      const row = evBy.get(e.vehicleId) ?? { n: 0, quebras: 0, motivos: new Map<string, number>() };
      row.n += 1;
      if (e.isUnscheduledReturn) row.quebras += 1;
      const label = (e.ccoDefect ?? e.catalogItem?.description ?? e.reportedDescription ?? '').trim();
      if (label) row.motivos.set(label, (row.motivos.get(label) ?? 0) + 1);
      evBy.set(e.vehicleId, row);
    }

    const target = d.target ?? AVAILABILITY_TARGET;
    const hours = (min: number) => round(min / 60, 1);
    const topMinutes = top.reduce((s, c) => s + c.minutes, 0);
    const scopedMinutes = scoped.reduce((s, c) => s + c.minutes, 0);
    const recorte = [i.lote ? `lote ${i.lote}` : null, i.tecnologia ? (i.tecnologia === 'EBUS' ? 'elétricos' : 'diesel') : null].filter(Boolean).join(' · ');
    return {
      indicador: 'Disponibilidade operacional (horas disponíveis ÷ horas exigidas), aberta por carro: o mesmo "Impacto por carro" do cartão',
      periodo: `${br(d.used.from)} a ${br(d.used.to)}`,
      ...(d.fellBack ? { avisoDoPeriodo: `Pedido ${br(d.requested.from)} a ${br(d.requested.to)}; há dado até ${br(d.used.to)}` } : {}),
      ...(operationThrough ? { operacaoRecebidaAte: br(operationThrough) } : {}),
      ...(operationThrough && operationThrough < d.used.to
        ? { semOperacaoRecebida: internalNote(`a operação por carro, linha e dia vai até ${br(operationThrough)}. Depois desse dia, até ${br(d.used.to)}, a disponibilidade sai só das OS do sistema e repete a última situação conhecida de cada carro: é projeção, não medição. "Parado o período todo" nesses dias quer dizer "sem operação lançada e com OS ou ficha em aberto". Ao usuário: "Operação atualizada até ${br(operationThrough).slice(0, 5)}; os dias seguintes são projeção."`) }
        : {}),
      dias: d.days,
      frotaMedia: round(d.fleet, 0),
      disponibilidade: `${num(round(d.operational * 100, 1))}%`,
      meta: `${num(round(target * 100, 1))}% das horas exigidas`,
      distanciaDaMeta: `${num(round((d.operational - target) * 100, 1)).replace('-', '−')} pp`,
      ...(d.hoursPerCar !== null ? { horasPorCarroDia: round(d.hoursPerCar, 1) } : {}),
      ...(d.targetHoursPerCar !== null ? { metaHorasPorCarroDia: round(d.targetHoursPerCar, 1) } : {}),
      horasExigidas: hours(d.baseMinutes),
      horasPerdidas: hours(d.downMinutes),
      porMotivo: d.groups.map((g) => ({ motivo: GROUP_REASON[g.group], carros: g.cars, horasPerdidas: hours(g.minutes), pontosPercentuais: round((g.minutes / (d.baseMinutes || 1)) * 100, 2) })),
      ...(recorte
        ? {
            recorte,
            carrosNoRecorte: scoped.length,
            horasPerdidasNoRecorte: hours(scopedMinutes),
            pontosDoRecorte: round((scopedMinutes / (d.baseMinutes || 1)) * 100, 2),
            avisoDoRecorte: 'Os pontos percentuais são da disponibilidade da frota inteira (o cartão não abre por lote/tecnologia)',
          }
        : {}),
      totalDeCarrosComPerda: scoped.length,
      mostrando: scoped.length > top.length ? `mostrando ${top.length} de ${scoped.length} (os que mais tiraram)` : `${scoped.length} de ${scoped.length}`,
      carros: top.map((c) => {
        const ev = evBy.get(c.vehicleId);
        return {
          carro: carOf(c),
          ...(c.model ? { modelo: c.model } : {}),
          motivo: GROUP_REASON[c.group],
          horasPerdidas: hours(c.minutes),
          diasDeCarroPerdidos: round(c.minutes / 1440, 1),
          pontosPercentuais: round(c.share * 100, 2),
          ...(c.retainedDays ? { diasRetido: c.retainedDays } : {}),
          ...(c.partialDays ? { diasComQuebraEmOperacao: c.partialDays } : {}),
          ...(c.lastRun ? { rodouPelaUltimaVezEm: br(c.lastRun) } : {}),
          ...(ev
            ? {
                falhasNoPeriodo: ev.n,
                quebras: ev.quebras,
                principaisFalhas: [...ev.motivos.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([l, n]) => `${l} (${n})`),
              }
            : {}),
        };
      }),
      seEssesCarrosEstivessemDisponiveis: d.baseMinutes > 0 ? `${num(round((1 - (d.downMinutes - topMinutes) / d.baseMinutes) * 100, 1))}%` : null,
      leitura: 'pontosPercentuais = quanto o carro tirou da disponibilidade da frota no período; diasDeCarroPerdidos = horas perdidas ÷ 24. Para cada carro do topo, a ação começa pelo motivo: parado o período todo pede destravar a OS/peça; quebra em operação pede atacar a falha que repete (use diagnostico_falha).',
    };
  }

  return [
    {
      name: 'diagnostico_falha',
      description:
        'Ponto de partida para a ação corretiva de uma falha: o item do catálogo de falhas que casa (causa provável, tempo estimado de reparo, resolução na rua, se é de segurança, kit corretivo com saldo livre), o histórico da frota com essa falha (ocorrências, carros, quebras, viagens perdidas, reincidência em 30 dias, carros que mais repetem), os defeitos que a oficina mais constatou quando essa queixa foi feita, as peças mais aplicadas nessa falha (com saldo livre no almoxarifado) e, com o carro, o histórico dele com essa falha (datas, constatado, ações e peças). Entrada: o texto da falha ("ar-condicionado não refrigera", "motor sem força"), OU o código composto (ex.: PF-011-000, NR-031), OU o código do catálogo (ex.: AC-CLI-01), OU o código da queixa da ficha (4 dígitos), OU o subsistema (031-002 ou o nome). QUANDO USAR: "o que fazer com a falha X", "o que costuma ser", "que peça separar", "por que o carro Y volta com Z", "esse defeito reincide?". As sugestões são ponto de partida, não diagnóstico: diga isso ao usuário.',
      schema: diagnosisSchema,
      inputSchema: {
        type: 'object',
        properties: {
          falha: { type: 'string', description: 'Texto da falha como o motorista/CCO descreveu (ex.: "ar-condicionado não refrigera")' },
          codigo: { type: 'string', description: 'Código composto (PF-011-000, NR-031), código do catálogo (AC-CLI-01) ou código da queixa da ficha (4 dígitos)' },
          subsistema: { type: 'string', description: 'Subsistema (031-002), sistema (031) ou o nome (ex.: portas, freios)' },
          carro: { type: 'string', description: 'Prefixo do carro (ex.: 81759 ou 759) para trazer o histórico dele com essa falha' },
          meses: { type: 'integer', description: 'Janela do histórico em meses (3 a 36; padrão 24)' },
        },
        additionalProperties: false,
      },
      label: (i) => `Diagnóstico · ${String(i.codigo ?? i.falha ?? i.subsistema ?? '').slice(0, 40)}${i.carro ? ` · carro ${String(i.carro)}` : ''}`,
      run: (i) => diagnose(i),
    },
    {
      name: 'defeitos_constatados',
      description:
        'Os defeitos constatados nas fichas de manutenção num período (o número do cartão "Defeitos constatados" do Dashboard): total de fichas com defeito e variação contra o período anterior de mesmo tamanho, as famílias de defeito (fatia, carros distintos, variação, carros que mais repetem), as que mais cresceram e as novas, os defeitos item a item mais frequentes, as fichas que não confirmaram defeito e as sem código. Pode recortar por um carro (as fichas dele nas mesmas janelas, com a frota ao lado), por lote (E8, AR9) e só as quebras (fichas A, S e T). QUANDO USAR: "o que mais quebrou/apareceu na oficina", "quais defeitos cresceram", "que defeito o carro X mais teve". Em mês fechado use o primeiro e o último dia.',
      schema: defectsSchema,
      inputSchema: {
        type: 'object',
        properties: {
          de: { type: 'string', description: 'AAAA-MM-DD' },
          ate: { type: 'string', description: 'AAAA-MM-DD' },
          carro: { type: 'string', description: 'Prefixo do carro (opcional)' },
          lote: lotJsonSchema,
          soQuebras: { type: 'boolean', description: 'Só as quebras (fichas A, S e T); padrão: todas as fichas com defeito' },
        },
        required: ['de', 'ate'],
        additionalProperties: false,
      },
      label: (i) =>
        `Defeitos constatados${typeof i.de === 'string' && typeof i.ate === 'string' && ISO_DAY.test(i.de) && ISO_DAY.test(i.ate) ? ` · ${periodLabel(i.de, i.ate)}` : ''}${i.carro ? ` · carro ${String(i.carro)}` : i.lote ? ` · ${String(i.lote)}` : ''}${i.soQuebras ? ' · quebras' : ''}`,
      run: (i) => defects(i),
    },
    {
      name: 'impacto_disponibilidade',
      description:
        'Quais carros mais pesaram na disponibilidade operacional num período (o mesmo "Impacto por carro" do cartão Disponibilidade): a disponibilidade e a meta (93% das horas exigidas), as horas perdidas por motivo (parado o período todo, retido em parte dos dias, quebra em operação) e, carro a carro, as horas e dias de carro perdidos, os pontos percentuais que cada um tirou, os dias retido, o último dia em que rodou e as falhas registradas no período. Pode recortar por lote (E8, AR9) ou tecnologia (DIESEL, EBUS); os pontos continuam sendo da frota inteira. QUANDO USAR: "quem está puxando a disponibilidade para baixo", "por que não batemos a meta", "quais carros atacar primeiro".',
      schema: impactSchema,
      inputSchema: {
        type: 'object',
        properties: {
          de: { type: 'string', description: 'AAAA-MM-DD' },
          ate: { type: 'string', description: 'AAAA-MM-DD' },
          lote: lotJsonSchema,
          tecnologia: techJsonSchema,
          limite: { type: 'integer', description: 'Quantos carros listar (1 a 30; padrão 10)' },
        },
        required: ['de', 'ate'],
        additionalProperties: false,
      },
      label: (i) =>
        `Impacto na disponibilidade${typeof i.de === 'string' && typeof i.ate === 'string' && ISO_DAY.test(i.de) && ISO_DAY.test(i.ate) ? ` · ${periodLabel(i.de, i.ate)}` : ''}${i.lote ? ` · ${String(i.lote)}` : ''}${i.tecnologia ? ` · ${i.tecnologia === 'EBUS' ? 'elétricos' : 'diesel'}` : ''}`,
      run: (i) => availabilityImpact(i),
    },
  ];
}
