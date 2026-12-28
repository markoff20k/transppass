import { z } from 'zod';
import { internalNote, lotInput, lotJsonSchema, shortDay, updatedThrough } from './common';
import { EventOrigin, EventStatus, type Prisma } from '@prisma/client';
import {
  EVENT_ORIGIN_LABELS,
  EVENT_STATUS_LABELS,
  FIELD_OUTCOME_LABELS,
  FIELD_SERVICE_KIND_LABELS,
  TRIAGE_DESTINATION_LABELS,
  describeFailureCode,
  failureModeByCode,
  resolveFailureFlags,
  scheduleDay,
  subsystemByCode,
  type EventsSummary,
  type FailureCodeRule,
  type TopFailures,
  type TopFailuresQuery,
} from '@app/shared';
import type { PrismaService } from '../../prisma/prisma.service';
import { addDays, daysBetween, isoDay } from '../../consumption/consumption.calc';
import { lastKmDay } from '../../dashboard/km-through';
import { breakNotes, type RecordingBreak } from '../../dashboard/recording-breaks';
import { CCO_GROUPS } from '../../integration/transppass-rules';
import type { IaToolDef } from '../ia-tools.service';
import { carNotFound, carRefInput, carRefJsonSchema, formatCar, resolveVehicleRef } from './car-ref';

/**
 * Eventos e quebras para a ia.Transppass: a mesma lista da tela de Eventos, com TODOS os filtros
 * valendo para a lista e para os totais; os recortes dos cartões da tela (segurança em aberto,
 * aguardando triagem, deferidos) com os carros; os rankings (falhas, linhas, fichas, grupos do
 * CCO, carros); a série dia a dia; e as pendências do carro para a próxima parada.
 * Só leitura. O sistema conta; a IA só redige.
 */

type VehicleRef = { id: string; code: string; ccoPrefix: string | null; plate: string | null };

export interface EventsInsightDeps {
  prisma: PrismaService;
  /** Os cartões do topo da tela de Eventos (EventsService.summary). */
  events: { summary: () => Promise<EventsSummary> };
  /** O cartão "Maiores falhas" do Dashboard (DashboardService.topFailures). */
  dashboard: { topFailures: (q: TopFailuresQuery) => Promise<TopFailures> };
  /** As viradas no jeito de lançar fichas (WidgetsService.recordingBreaks); sem ela, sem o aviso. */
  widgets?: { recordingBreaks: () => Promise<RecordingBreak[]> };
  /** Acha o carro pelo prefixo do CCO, número ou placa; por padrão, resolveVehicleRef. */
  resolveVehicle?: (ref: string) => Promise<VehicleRef | null>;
  /** Relógio injetável para os testes. */
  now?: () => Date;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD');
const MONTHS_PT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

/** Sem datas, o período é este (dias até hoje). */
export const DEFAULT_PERIOD_DAYS = 30;
/** Período maior que isto não é atendido de uma vez. */
export const MAX_PERIOD_DAYS = 366;
/** Até aqui a série vem dia a dia; acima, mês a mês. */
export const DAILY_SERIES_MAX_DAYS = 62;
export const LIST_DEFAULT = 10;
export const LIST_MAX = 40;
/** Tamanho dos rankings. */
export const TOP = 10;
/** Teto da saída em caracteres: abaixo do teto do serviço, que corta listas sem dizer quanto. */
export const OUTPUT_BUDGET = 12_000;

export const QUEBRA_RULE =
  'Quebra = retorno não programado: (a) ficha de manutenção A (recolhida anormal), S (socorro) ou T (troca de carro); (b) evento registrado no próprio sistema, desde o registro, enquanto a triagem não adiar (o carro segue rodando) nem cancelar. Ocorrência do CCO sem ficha fica registrada como evento e NÃO conta como quebra nem entra no MKBF.';

export const ESTADOS = {
  registrado: EventStatus.REGISTERED,
  em_triagem: EventStatus.IN_TRIAGE,
  socorro_em_campo: EventStatus.FIELD_SERVICE,
  recolhido: EventStatus.RECALLED,
  deferido: EventStatus.DEFERRED,
  em_manutencao: EventStatus.IN_MAINTENANCE,
  encerrado: EventStatus.CLOSED,
  cancelado: EventStatus.CANCELLED,
} as const;
export const ORIGENS = {
  cco: EventOrigin.CCO,
  operador: EventOrigin.OPERATOR,
  garagem: EventOrigin.GARAGE,
  inspecao: EventOrigin.INSPECTION,
  limpeza: EventOrigin.CLEANING,
} as const;
export const FICHAS = ['A', 'S', 'T', 'sem_ficha'] as const;
export const GRUPOS_CCO = ['FRO', 'SOS', 'RAM', 'PAM', 'TRO', 'SUB'] as const;
export const RECORTES = ['seguranca_em_aberto', 'aguardando_triagem', 'deferidos'] as const;
export const SECOES = ['lista', 'falhas', 'linhas', 'fichas', 'carros', 'dias', 'horas', 'motoristas'] as const;
const DEFAULT_SECOES: Secao[] = ['lista', 'falhas', 'linhas', 'fichas', 'carros', 'dias'];
type Secao = (typeof SECOES)[number];
type Recorte = (typeof RECORTES)[number];

const FICHA_LABEL: Record<string, string> = { A: 'A (recolhida anormal)', S: 'S (socorro)', T: 'T (troca de carro)' };
const SEM_FICHA = 'sem ficha (ocorrência do CCO ou registro no sistema)';
const RECORTE_LABEL: Record<Recorte, string> = {
  seguranca_em_aberto: 'Segurança em aberto',
  aguardando_triagem: 'Aguardando triagem',
  deferidos: 'Adiados',
};
/** "Aguardando triagem": registrado ou em triagem, a conta do cartão (EventsService). */
export const AWAITING_TRIAGE: EventStatus[] = [EventStatus.REGISTERED, EventStatus.IN_TRIAGE];
/** "Em aberto" para a falha de segurança: tudo menos encerrado e cancelado (EventsService.openSafetyIds). */
export const NOT_OPEN: EventStatus[] = [EventStatus.CLOSED, EventStatus.CANCELLED];

export const BACKLOG_ORIGENS = {
  deferido_na_triagem: 'DEFERRED_EVENT',
  inspecao: 'INSPECTION',
  limpeza: 'CLEANING',
  socorro: 'FIELD_SERVICE',
  manual: 'MANUAL',
} as const;
const BACKLOG_LABEL: Record<string, string> = {
  DEFERRED_EVENT: 'adiado na triagem',
  INSPECTION: 'apontado na inspeção',
  CLEANING: 'avaria da limpeza',
  FIELD_SERVICE: 'constatado no socorro',
  MANUAL: 'manual',
};
/** Parada preventiva ainda aberta (a mesma lista do Planejamento). */
const OPEN_SCHEDULE = ['PLANNED', 'CONFIRMED', 'IN_EXECUTION'];

const br = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const brShort = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const period = (from: string, to: string) => (from === to ? br(from) : `${br(from)} a ${br(to)}`);
const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const stamp = (d: Date) => `${br(isoDay(d))} ${hhmm(d)}`;
const pctText = (part: number, total: number) => (total > 0 ? `${(Math.round((part / total) * 1000) / 10).toLocaleString('pt-BR')}%` : null);
const monthLabel = (ym: string) => `${MONTHS_PT[Number(ym.slice(5, 7)) - 1]}/${ym.slice(0, 4)}`;
const shown = (n: number, total: number) => (n < total ? `mostrando ${n} de ${total}` : `${total} de ${total}`);

/** Uma lista da saída que pode ser encurtada para caber, sempre dizendo quanto ficou. */
type Cuttable = { holder: Record<string, unknown>; key: string; total: number; min: number; label?: (n: number, total: number) => string };

/**
 * Faz a saída caber no teto encurtando a maior lista de cada vez. Toda lista encurtada passa a
 * dizer "mostrando N de M" e a saída ganha o aviso: nada some calado.
 */
export function fitOutput<T extends Record<string, unknown>>(out: T, lists: Cuttable[], budget = OUTPUT_BUDGET): T {
  const size = () => JSON.stringify(out).length;
  let cut = false;
  for (let guard = 0; guard < 200 && size() > budget; guard += 1) {
    const next = lists
      .map((l) => ({ l, items: l.holder[l.key] as unknown[] }))
      .filter((x) => Array.isArray(x.items) && x.items.length > x.l.min)
      .sort((a, b) => JSON.stringify(b.items).length - JSON.stringify(a.items).length)[0];
    if (!next) break;
    const keep = Math.max(next.l.min, Math.floor(next.items.length * 0.7));
    next.l.holder[next.l.key] = next.items.slice(0, keep);
    next.l.holder.mostrando = (next.l.label ?? shown)(keep, next.l.total);
    cut = true;
  }
  if (cut) (out as Record<string, unknown>).avisoDeTamanho = 'Listas encurtadas para a resposta caber: cada uma diz "mostrando N de M". Para ver mais itens de uma parte, peça só ela em "secoes" (ex.: secoes ["lista"] com o limite desejado) ou aperte os filtros.';
  return out;
}

/** "40 min", "5 h", "3 dias". */
export function waitText(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} dias`;
}

/** Rótulo curto da ocorrência importada, igual ao da tela (EventsService.realEventLabel). */
export function realEventLabel(text: string): string {
  const parts = text.split(' · ');
  const found = parts.find((p) => p.startsWith('constatado: '));
  const first = parts[0]?.startsWith('CCO: ') ? parts[0].slice(5) : parts[0];
  return [first, found ? `→ ${found.slice('constatado: '.length)}` : null].filter(Boolean).join(' ').slice(0, 90);
}

// ---------------------------------------------------------------------------
// O filtro: um só, para a lista e para todos os totais
// ---------------------------------------------------------------------------

export interface EventFilters {
  de?: string;
  ate?: string;
  vehicleId?: string;
  falha?: string;
  codigoFalha?: string;
  estado?: keyof typeof ESTADOS;
  origem?: keyof typeof ORIGENS;
  linha?: string;
  ficha?: (typeof FICHAS)[number];
  grupoCco?: (typeof GRUPOS_CCO)[number];
  lote?: '80' | '81';
  soQuebras?: boolean;
}

/** Os limites do dia no relógio do servidor, como a tela de Eventos e o Dashboard. */
export const dayStart = (iso: string) => new Date(`${iso}T00:00:00`);
export const dayEnd = (iso: string) => new Date(`${iso}T23:59:59.999`);

/**
 * O `where` dos eventos. A falha procura no catálogo, no texto do registro e no defeito do CCO,
 * e o lote é o começo do prefixo do CCO: as duas regras são as da tela de Eventos
 * (EventsService.list). O carro entra sempre pelo id já resolvido, nunca por "contém".
 */
export function buildEventWhere(f: EventFilters): Prisma.FailureEventWhereInput {
  const contains = (value: string): Prisma.StringFilter => ({ contains: value, mode: 'insensitive' });
  const and: Prisma.FailureEventWhereInput[] = [];
  if (f.lote) and.push({ vehicle: { ccoPrefix: { startsWith: f.lote } } });
  if (f.falha) and.push({ OR: [{ catalogItem: { description: contains(f.falha) } }, { reportedDescription: contains(f.falha) }, { ccoDefect: contains(f.falha) }] });
  return {
    ...(f.estado ? { status: ESTADOS[f.estado] } : {}),
    ...(f.vehicleId ? { vehicleId: f.vehicleId } : {}),
    ...(f.origem ? { origin: ORIGENS[f.origem] } : {}),
    ...(f.codigoFalha ? { failureCode: contains(f.codigoFalha) } : {}),
    ...(f.linha ? { lineCode: { equals: f.linha, mode: 'insensitive' } } : {}),
    ...(f.ficha ? { fichaKind: f.ficha === 'sem_ficha' ? null : f.ficha } : {}),
    ...(f.grupoCco ? { ccoGroup: f.grupoCco } : {}),
    ...(f.soQuebras ? { isUnscheduledReturn: true } : {}),
    ...(f.de || f.ate ? { reportedAt: { ...(f.de ? { gte: dayStart(f.de) } : {}), ...(f.ate ? { lte: dayEnd(f.ate) } : {}) } } : {}),
    ...(and.length ? { AND: and } : {}),
  };
}

/** O recorte aplicado, por escrito, para a IA dizer de que fala. */
function filtersText(f: EventFilters, vehicle: VehicleRef | null): Record<string, string> {
  return {
    ...(vehicle ? { carro: formatCar(vehicle) } : {}),
    ...(f.falha ? { falha: `texto contém "${f.falha}" (catálogo, descrição do registro ou defeito do CCO)` } : {}),
    ...(f.codigoFalha ? { codigoDaFalha: f.codigoFalha } : {}),
    ...(f.estado ? { estado: EVENT_STATUS_LABELS[ESTADOS[f.estado]] } : {}),
    ...(f.origem ? { origem: EVENT_ORIGIN_LABELS[ORIGENS[f.origem]] } : {}),
    ...(f.linha ? { linha: f.linha } : {}),
    ...(f.ficha ? { ficha: f.ficha === 'sem_ficha' ? SEM_FICHA : FICHA_LABEL[f.ficha]! } : {}),
    ...(f.grupoCco ? { grupoDoCco: `${f.grupoCco} (${CCO_GROUPS[f.grupoCco]?.label ?? f.grupoCco})` } : {}),
    ...(f.lote ? { lote: f.lote === '81' ? 'E8 (carros 81)' : 'AR9 (carros 80)' } : {}),
    ...(f.soQuebras ? { soQuebras: 'só o que conta como quebra' } : {}),
  };
}

// ---------------------------------------------------------------------------
// Cobertura: até que dia há dado de cada fonte
// ---------------------------------------------------------------------------

export interface Coverage {
  fichas: string | null;
  cco: string | null;
  sistema: string | null;
  km: string | null;
}

async function coverage(prisma: PrismaService, today: string): Promise<Coverage> {
  const last = async (where: Prisma.FailureEventWhereInput) => {
    const r = await prisma.failureEvent.findFirst({ where, orderBy: { reportedAt: 'desc' }, select: { reportedAt: true } });
    return r ? isoDay(r.reportedAt) : null;
  };
  const [fichas, cco, sistema, km] = await Promise.all([
    last({ fichaKind: { not: null } }),
    last({ ccoGroup: { not: null } }),
    last({ isImported: false }),
    lastKmDay(prisma, addDays(today, 1)),
  ]);
  return { fichas, cco, sistema, km };
}

function coverageOut(c: Coverage) {
  const d = (v: string | null) => (v ? br(v) : 'sem dado');
  return {
    fichasDeQuebraAte: d(c.fichas),
    ocorrenciasDoCcoAte: d(c.cco),
    eventosRegistradosNoSistemaAte: d(c.sistema),
    kmAte: d(c.km),
  };
}

// ---------------------------------------------------------------------------
// Item da lista
// ---------------------------------------------------------------------------

const ITEM_INCLUDE = {
  vehicle: { select: { code: true, ccoPrefix: true } },
  catalogItem: { select: { description: true, isFastTrack: true, isSafety: true, isDeferrable: true } },
  triage: { select: { destination: true, decidedAt: true, slaSeconds: true, note: true, reasonCode: { select: { description: true } } } },
  fieldService: { select: { kind: true, outcome: true, dispatchedAt: true, finishedAt: true } },
  workOrder: { select: { code: true } },
} satisfies Prisma.FailureEventInclude;
type ItemRow = Prisma.FailureEventGetPayload<{ include: typeof ITEM_INCLUDE }>;

/** O texto da falha como a tela mostra (rótulo da importada, senão o código composto, senão o catálogo). */
function failureText(e: Pick<ItemRow, 'isImported' | 'reportedDescription' | 'failureModeCode' | 'subsystemCode' | 'position' | 'catalogItem'>): string | null {
  const label = e.isImported && e.reportedDescription ? realEventLabel(e.reportedDescription) : describeFailureCode(e.failureModeCode, e.subsystemCode, e.position);
  return label ?? e.catalogItem?.description ?? e.reportedDescription ?? null;
}

function itemOf(e: ItemRow, rules: FailureCodeRule[], now: Date, opts: { wait: boolean }) {
  const flags = resolveFailureFlags(rules, e, e.catalogItem);
  const decided = e.triage?.decidedAt ?? null;
  return {
    evento: e.code,
    carro: formatCar(e.vehicle),
    registradoEm: stamp(e.reportedAt),
    estado: EVENT_STATUS_LABELS[e.status],
    origem: EVENT_ORIGIN_LABELS[e.origin],
    falha: failureText(e),
    ...(e.failureCode ? { codigoDaFalha: e.failureCode } : {}),
    contaComoQuebra: e.isUnscheduledReturn,
    ...(e.fichaKind ? { ficha: FICHA_LABEL[e.fichaKind] ?? e.fichaKind } : {}),
    ...(e.ccoGroup ? { grupoDoCco: e.ccoGroup } : {}),
    ...(e.lineCode ? { linha: e.lineCode } : {}),
    ...(e.locationDescription ? { local: e.locationDescription } : {}),
    ...(flags.isSafety ? { seguranca: true } : {}),
    ...(flags.isFastTrack ? { fastTrack: true } : {}),
    ...(opts.wait ? { esperaHa: waitText(now.getTime() - (e.status === EventStatus.DEFERRED && decided ? decided : e.reportedAt).getTime()) } : {}),
    ...(e.triage
      ? {
          triagem: {
            destino: TRIAGE_DESTINATION_LABELS[e.triage.destination],
            ...(e.triage.reasonCode ? { motivo: e.triage.reasonCode.description } : {}),
            ...(e.triage.note ? { observacao: e.triage.note } : {}),
            decididaEm: stamp(e.triage.decidedAt),
            tempoAteADecisao: waitText(e.triage.slaSeconds * 1000),
          },
        }
      : AWAITING_TRIAGE.includes(e.status)
        ? { triagem: 'ainda sem decisão' }
        : {}),
    ...(e.fieldService
      ? { atendimentoNaRua: `${FIELD_SERVICE_KIND_LABELS[e.fieldService.kind]}${e.fieldService.outcome ? `: ${FIELD_OUTCOME_LABELS[e.fieldService.outcome]}` : e.fieldService.finishedAt ? '' : ' em andamento'}` }
      : {}),
    ...(e.workOrder ? { os: e.workOrder.code } : {}),
  };
}

// ---------------------------------------------------------------------------
// Ranking de falhas: a regra do cartão "Maiores falhas"
// ---------------------------------------------------------------------------

export type RankRow = {
  vehicleId: string;
  status: EventStatus;
  isUnscheduledReturn: boolean;
  ccoDefect: string | null;
  failureModeCode: string | null;
  subsystemCode: string | null;
  catalogItem: { description: string } | null;
};

/** A chave do ranking, a mesma de DashboardService.topFailures: defeito do CCO (ou catálogo), ou modo × subsistema. */
export function failureKey(r: Pick<RankRow, 'ccoDefect' | 'failureModeCode' | 'subsystemCode' | 'catalogItem'>, by: 'cco' | 'code'): { key: string; label: string; detail: string | null } | null {
  if (by === 'code') {
    if (!r.failureModeCode || !r.subsystemCode) return null;
    const code = `${r.failureModeCode}-${r.subsystemCode}`;
    const sub = subsystemByCode(r.subsystemCode)?.name ?? code;
    const generic = / — subsistema não identificado$/i.test(sub);
    const mode = failureModeByCode(r.failureModeCode)?.name ?? null;
    return { key: code, label: generic ? sub.replace(/ — subsistema não identificado$/i, '') : sub, detail: [mode, generic ? 'subsistema não identificado' : null].filter(Boolean).join(' · ') || null };
  }
  const name = (r.ccoDefect ?? r.catalogItem?.description ?? '').trim();
  return name ? { key: name, label: name, detail: null } : null;
}

/**
 * O ranking pela regra do cartão: só quebra (retorno não programado) não cancelada; sem defeito
 * ou sem código fica fora e é contada à parte; ordem por quantidade e, no empate, pelo nome.
 */
export function rankFailures(rows: readonly RankRow[], by: 'cco' | 'code') {
  const groups = new Map<string, { label: string; detail: string | null; count: number; vehicles: Set<string> }>();
  let total = 0;
  let unclassified = 0;
  for (const r of rows) {
    if (!r.isUnscheduledReturn || r.status === EventStatus.CANCELLED) continue;
    total += 1;
    const k = failureKey(r, by);
    if (!k) {
      unclassified += 1;
      continue;
    }
    const g = groups.get(k.key) ?? { label: k.label, detail: k.detail, count: 0, vehicles: new Set<string>() };
    g.count += 1;
    g.vehicles.add(r.vehicleId);
    groups.set(k.key, g);
  }
  const items = [...groups.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[1].label.localeCompare(b[1].label))
    .map(([key, g]) => ({ key, label: g.label, detail: g.detail, count: g.count, share: total ? g.count / total : 0, vehicles: g.vehicles.size }));
  return { items, total, unclassified };
}

type RankItem = { key: string; label: string; detail: string | null; count: number; share: number; vehicles: number; previous?: number };
const rankOut = (items: readonly RankItem[], by: 'cco' | 'code') =>
  items.map((i) => ({
    ...(by === 'code' ? { familia: i.label, codigo: i.key, ...(i.detail ? { modo: i.detail } : {}) } : { defeito: i.label }),
    quebras: i.count,
    participacao: pctText(i.share, 1),
    carros: i.vehicles,
    ...(i.previous !== undefined ? { noPeriodoAnterior: i.previous } : {}),
  }));

// ---------------------------------------------------------------------------
// eventos
// ---------------------------------------------------------------------------

type EventosInput = EventFilters & { carro?: string; recorte?: Recorte; secoes?: Secao[]; limite?: number; ordem?: 'recentes' | 'antigos' };

const AGG_SELECT = {
  vehicleId: true,
  reportedAt: true,
  status: true,
  origin: true,
  lineCode: true,
  fichaKind: true,
  ccoGroup: true,
  ccoDefect: true,
  failureModeCode: true,
  subsystemCode: true,
  isUnscheduledReturn: true,
  operatorId: true,
  catalogItem: { select: { description: true } },
} satisfies Prisma.FailureEventSelect;
type AggRow = Prisma.FailureEventGetPayload<{ select: typeof AGG_SELECT }>;

type Tally = { eventos: number; quebras: number };
function tally<K extends string>(rows: readonly AggRow[], keyOf: (r: AggRow) => K | null): Map<K, Tally & { carros: Set<string> }> {
  const m = new Map<K, Tally & { carros: Set<string> }>();
  for (const r of rows) {
    const k = keyOf(r);
    if (k === null) continue;
    const t = m.get(k) ?? { eventos: 0, quebras: 0, carros: new Set<string>() };
    t.eventos += 1;
    if (r.isUnscheduledReturn) t.quebras += 1;
    t.carros.add(r.vehicleId);
    m.set(k, t);
  }
  return m;
}
/** Do que mais teve quebra para o que menos teve; no empate, por eventos e depois pelo nome. */
const byWeight = <K extends string>(m: Map<K, Tally & { carros: Set<string> }>) => [...m.entries()].sort((a, b) => b[1].quebras - a[1].quebras || b[1].eventos - a[1].eventos || a[0].localeCompare(b[0]));

const summaryOut = (s: EventsSummary) => ({
  nota: 'Os quatro cartões do topo da tela de Eventos, agora, da frota inteira: não seguem o período nem os filtros desta consulta.',
  registradosHoje: s.registeredToday,
  aguardandoTriagem: s.awaitingTriage,
  segurancaEmAberto: s.safetyOpen,
  deferidos: s.deferred,
});

async function eventsInsight(deps: EventsInsightDeps, input: EventosInput) {
  const { prisma } = deps;
  const now = deps.now?.() ?? new Date();
  const today = isoDay(now);

  let vehicle: VehicleRef | null = null;
  if (input.carro) {
    vehicle = await (deps.resolveVehicle ? deps.resolveVehicle(input.carro) : resolveVehicleRef(prisma, input.carro));
    if (!vehicle) return carNotFound(input.carro);
  }
  if (input.de && input.ate && input.ate < input.de) return { erro: 'A data final vem antes da inicial' };
  const limite = Math.min(LIST_MAX, Math.max(1, input.limite ?? LIST_DEFAULT));
  const rules = (await prisma.failureCodeRule.findMany({ where: { isActive: true } })) as unknown as FailureCodeRule[];

  if (input.recorte) return cardCut(deps, input, input.recorte, vehicle, rules, now, limite);

  // Período de fato usado: o pedido; sem datas, os últimos 30 dias até hoje.
  const ate = input.ate ?? today;
  const de = input.de ?? addDays(ate, -(DEFAULT_PERIOD_DAYS - 1));
  if (ate < de) return { erro: 'A data final vem antes da inicial' };
  const days = daysBetween(de, ate);
  if (days > MAX_PERIOD_DAYS) return { erro: `Período de ${days} dias: peça até ${MAX_PERIOD_DAYS} dias por consulta (um ano) e some os resultados.` };

  const filters: EventFilters = { ...input, de, ate, vehicleId: vehicle?.id };
  const where = buildEventWhere(filters);
  const secoes = new Set<Secao>(input.secoes?.length ? input.secoes : DEFAULT_SECOES);
  const recorte = filtersText(filters, vehicle);
  const hasFilter = Object.keys(recorte).length > 0;

  const [rows, cov, summary] = await Promise.all([
    prisma.failureEvent.findMany({ where, select: AGG_SELECT }) as Promise<AggRow[]>,
    coverage(prisma, today),
    deps.events.summary(),
  ]);

  const head = {
    periodo: period(de, ate),
    ...(input.de && input.ate ? {} : { periodoAssumido: input.de ? `Sem data final no pedido: usado até hoje, ${br(ate)}.` : `Sem data inicial no pedido: usados os ${DEFAULT_PERIOD_DAYS} dias até ${br(ate)}.` }),
    recorte: hasFilter ? recorte : 'frota inteira, sem filtro',
    cobertura: coverageOut(cov),
  };

  const lastData = [cov.fichas, cov.cco, cov.sistema].filter((d): d is string => Boolean(d)).sort().pop() ?? null;
  if (rows.length === 0) {
    return {
      ...head,
      semDados: lastData && de > lastData ? `Sem dados para este período. Eventos atualizados até ${shortDay(lastData)}.` : 'Sem dados para este período',
      nota: lastData && de > lastData ? internalNote(`o último evento registrado é de ${br(lastData)} e o período pedido começa depois: não trate como zero quebra.`) : internalNote('nenhum evento com este recorte no período. Confira o campo "cobertura" antes de afirmar que não houve quebra.'),
      cartoesDaTelaDeEventosAgora: summaryOut(summary),
    };
  }

  const quebras = rows.filter((r) => r.isUnscheduledReturn);
  const avisos: string[] = [];
  if (cov.fichas && ate > cov.fichas && de <= cov.fichas) {
    avisos.push(`Fichas de quebra atualizadas até ${br(cov.fichas)}. ${internalNote(`de ${br(addDays(cov.fichas, 1))} em diante só há o que foi registrado no próprio sistema: não trate dia sem ficha como dia sem quebra. Ao usuário, só a data.`)}`);
  } else if (cov.fichas && de > cov.fichas) {
    avisos.push(`Fichas de quebra atualizadas até ${br(cov.fichas)}. ${internalNote('neste período só há o que foi registrado no próprio sistema: não trate como total de quebras. Ao usuário, só a data.')}`);
  }
  // Os cartões Quebras, MKBF e Maiores falhas param no último dia com as duas fontes (km e fichas
  // de quebra); aqui entra o período inteiro.
  const byFichas = !!cov.km && !!cov.fichas && cov.fichas < cov.km;
  const both = byFichas ? cov.fichas : cov.km;
  const kmCut = both && both < ate ? both : null;
  const quebrasAteKm = kmCut ? quebras.filter((r) => isoDay(r.reportedAt) <= kmCut).length : null;
  if (kmCut) {
    avisos.push(
      byFichas
        ? internalNote(`as fichas de quebra vão até ${br(kmCut)} e o km da frota até ${br(cov.km as string)}. Os cartões Quebras, MKBF e Maiores falhas do Dashboard contam só até ${br(kmCut)} (ou um dia antes, se esse dia ainda estiver incompleto); esta consulta conta o período inteiro pedido. Para comparar com o cartão use "quebrasAteOUltimoDiaComKm". Ao usuário, se a diferença importar: "Os cartões do Dashboard vão até ${br(kmCut).slice(0, 5)}."`)
        : internalNote(`o km da frota vai até ${br(kmCut)}. Os cartões Quebras, MKBF e Maiores falhas do Dashboard contam só até esse dia; esta consulta conta o período inteiro pedido. Para comparar com o cartão use "quebrasAteOUltimoDiaComKm". Ao usuário, se a diferença importar: "Os cartões do Dashboard vão até ${br(kmCut).slice(0, 5)}."`),
    );
  }

  // Quebra de carro fora da frota (guincho, treinamento): fica fora do cartão Quebras, do MKBF e do quadro do mês.
  const vehicles = await prisma.vehicle.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.vehicleId))] } }, select: { id: true, code: true, ccoPrefix: true, application: true } });
  const carById = new Map(vehicles.map((v) => [v.id, v]));
  const carName = (id: string) => {
    const v = carById.get(id);
    return v ? formatCar(v) : '?';
  };
  const offFleet = quebras.filter((r) => {
    const v = carById.get(r.vehicleId);
    return v ? v.application !== 'FROTA' : false;
  }).length;

  const lists: Cuttable[] = [];
  const prevFrom = addDays(de, -days);
  const registro = deps.widgets ? breakNotes(await deps.widgets.recordingBreaks().catch(() => []), 'quebras', { from: de, to: ate }, prevFrom) : [];

  const out: Record<string, unknown> = {
    ...head,
    ...(avisos.length ? { avisos } : {}),
    ...(registro.length ? { avisosDeRegistro: registro } : {}),
    regra: QUEBRA_RULE,
    totais: {
      eventos: rows.length,
      quebras: quebras.length,
      eventosQueNaoSaoQuebra: rows.length - quebras.length,
      ...(quebrasAteKm !== null ? { quebrasAteOUltimoDiaComKm: quebrasAteKm } : {}),
      ...(offFleet > 0 ? { quebrasDeCarroForaDaFrota: `${offFleet} (guincho ou treinamento: ficam fora do cartão Quebras, do MKBF e do quadro do mês)` } : {}),
      carrosComEvento: new Set(rows.map((r) => r.vehicleId)).size,
      carrosComQuebra: new Set(quebras.map((r) => r.vehicleId)).size,
    },
    porEstado: Object.fromEntries([...tally(rows, (r) => EVENT_STATUS_LABELS[r.status]).entries()].sort((a, b) => b[1].eventos - a[1].eventos).map(([k, t]) => [k, t.eventos])),
    porOrigem: Object.fromEntries(byWeight(tally(rows, (r) => EVENT_ORIGIN_LABELS[r.origin])).map(([k, t]) => [k, { eventos: t.eventos, quebras: t.quebras }])),
  };

  if (secoes.has('fichas')) {
    out.porTipoDeFicha = Object.fromEntries(byWeight(tally(rows, (r) => (r.fichaKind ? (FICHA_LABEL[r.fichaKind] ?? r.fichaKind) : SEM_FICHA))).map(([k, t]) => [k, { eventos: t.eventos, quebras: t.quebras }]));
    const grupos = byWeight(tally(rows, (r) => r.ccoGroup ?? 'sem grupo do CCO'));
    out.porGrupoDoCco = grupos.map(([k, t]) => ({ grupo: k, ...(CCO_GROUPS[k] ? { nome: CCO_GROUPS[k]!.label } : {}), eventos: t.eventos, quebras: t.quebras }));
    out.socorrosNota = 'A contagem de fichas S e a do grupo SOS daqui NÃO são o número de socorros: o cartão Socorros soma os despachados no sistema, as fichas S e os chamados SOS sem ficha, sem repetir. Para "quantos socorros", use socorros.';
  }

  if (secoes.has('falhas')) {
    const sec = await failuresSection(deps, { de, ate, vehicle, rows, onlyPeriodAndCar: !Object.keys(filtersText({ ...filters, vehicleId: undefined }, null)).length });
    out.falhasQueMaisDerrubaramCarro = sec.out;
    lists.push(...sec.lists);
    // Tudo o que foi registrado (quebra ou não), pelo defeito: o que o CCO mais apontou.
    if (rows.length > quebras.length) {
      const all = byWeight(tally(rows, (r) => failureKey(r, 'cco')?.key ?? null)).sort((a, b) => b[1].eventos - a[1].eventos || a[0].localeCompare(b[0]));
      const holder = {
        nota: 'Todos os eventos do recorte pelo defeito apontado, contem ou não como quebra.',
        mostrando: shown(Math.min(TOP, all.length), all.length),
        itens: all.slice(0, TOP).map(([k, t]) => ({ defeito: k, eventos: t.eventos, quebras: t.quebras, carros: t.carros.size })),
      };
      out.defeitosMaisRegistrados = holder;
      lists.push({ holder, key: 'itens', total: all.length, min: 5 });
    }
  }

  if (secoes.has('linhas')) {
    const lines = byWeight(tally(rows, (r) => r.lineCode?.trim() || null));
    const noLine = rows.filter((r) => !r.lineCode?.trim());
    const holder = {
      ordem: 'da linha com mais quebras para a com menos',
      mostrando: shown(Math.min(TOP, lines.length), lines.length),
      ...(noLine.length ? { semLinhaInformada: { eventos: noLine.length, quebras: noLine.filter((r) => r.isUnscheduledReturn).length } } : {}),
      itens: lines.slice(0, TOP).map(([k, t]) => ({ linha: k, eventos: t.eventos, quebras: t.quebras, carros: t.carros.size })),
    };
    out.porLinha = holder;
    lists.push({ holder, key: 'itens', total: lines.length, min: 5 });
  }

  if (secoes.has('carros') && !vehicle) {
    const cars = byWeight(tally(rows, (r) => r.vehicleId));
    const holder = {
      ordem: 'do carro com mais quebras para o com menos',
      mostrando: shown(Math.min(TOP, cars.length), cars.length),
      itens: cars.slice(0, TOP).map(([id, t]) => ({ carro: carName(id), eventos: t.eventos, quebras: t.quebras })),
    };
    out.carrosQueMaisAparecem = holder;
    lists.push({ holder, key: 'itens', total: cars.length, min: 5 });
  }

  if (secoes.has('dias')) out.serie = seriesOut(rows, de, ate, lastData && lastData < ate ? lastData : ate, cov.fichas);

  if (secoes.has('horas')) {
    const bands = Array.from({ length: 8 }, () => ({ eventos: 0, quebras: 0 }));
    for (const r of rows) {
      const b = bands[Math.floor(r.reportedAt.getHours() / 3)]!;
      b.eventos += 1;
      if (r.isUnscheduledReturn) b.quebras += 1;
    }
    out.porFaixaDeHora = bands.map((b, i) => ({ faixa: `${String(i * 3).padStart(2, '0')}h a ${String(i * 3 + 3).padStart(2, '0')}h`, ...b }));
  }

  if (secoes.has('motoristas')) {
    const ops = byWeight(tally(rows, (r) => r.operatorId));
    const without = rows.filter((r) => !r.operatorId).length;
    const names = ops.length ? await prisma.operator.findMany({ where: { id: { in: ops.slice(0, TOP).map(([id]) => id) } }, select: { id: true, name: true, registration: true } }) : [];
    const nameOf = new Map(names.map((o) => [o.id, `${o.name} (RE ${o.registration})`]));
    const holder = {
      nota: 'Quem dirigia o carro no evento, como veio no registro. É contagem, não atribui causa: quem roda mais aparece mais.',
      mostrando: shown(Math.min(TOP, ops.length), ops.length),
      ...(without ? { eventosSemMotoristaInformado: without } : {}),
      itens: ops.slice(0, TOP).map(([id, t]) => ({ motorista: nameOf.get(id) ?? '?', eventos: t.eventos, quebras: t.quebras })),
    };
    out.porMotorista = holder;
    lists.push({ holder, key: 'itens', total: ops.length, min: 5 });
  }

  if (secoes.has('lista')) {
    const list = (await prisma.failureEvent.findMany({ where, include: ITEM_INCLUDE, orderBy: [{ reportedAt: input.ordem === 'antigos' ? 'asc' : 'desc' }, { code: 'asc' }], take: limite })) as ItemRow[];
    const holder = {
      ordem: input.ordem === 'antigos' ? 'do mais antigo para o mais novo' : 'do mais recente para o mais antigo',
      mostrando: shown(list.length, rows.length),
      itens: list.map((e) => itemOf(e, rules, now, { wait: false })),
    };
    out.lista = holder;
    lists.push({ holder, key: 'itens', total: rows.length, min: 3 });
  }

  out.cartoesDaTelaDeEventosAgora = summaryOut(summary);
  return fitOutput(out, lists);
}

/** O ranking de falhas: sem outro filtro, o próprio cartão do Dashboard; com filtro, a mesma regra no recorte. */
async function failuresSection(
  deps: EventsInsightDeps,
  a: { de: string; ate: string; vehicle: VehicleRef | null; rows: readonly AggRow[]; onlyPeriodAndCar: boolean },
): Promise<{ out: Record<string, unknown>; lists: Cuttable[] }> {
  const ofCard = (n: number, total: number) => `mostrando ${n} das ${total} maiores do cartão`;
  if (a.onlyPeriodAndCar) {
    const q = { from: a.de, to: a.ate, ...(a.vehicle ? { vehicleId: a.vehicle.id } : {}) };
    const [cco, code] = await Promise.all([deps.dashboard.topFailures({ ...q, by: 'cco' }), deps.dashboard.topFailures({ ...q, by: 'code' })]);
    const moved = cco.used.from !== a.de || cco.used.to !== a.ate;
    const porDefeito = { quebrasSemDefeitoApontado: cco.unclassified, itens: rankOut(cco.items, 'cco') };
    const porFamilia = { nota: 'Família = sistema ou subsistema do código da falha, com o modo de falha.', quebrasSemCodigo: code.unclassified, itens: rankOut(code.items, 'code') };
    const out = {
      fonte: 'cartão Maiores falhas do Dashboard (mesmos números)',
      periodo: period(cco.used.from, cco.used.to),
      ...(moved
        ? {
            periodoPedido: period(a.de, a.ate),
            fraseParaOUsuario: `Os cartões do Dashboard vão até ${shortDay(cco.used.to)}.`,
            aviso: internalNote('este ranking é o do cartão, no período que ele usou; os totais do resto desta consulta são do período pedido inteiro. Não some um ao outro. Ao usuário, se a diferença importar, só a frase de "fraseParaOUsuario".'),
          }
        : {}),
      quebrasNoPeriodoDoRanking: cco.total,
      ...(cco.total === 0 ? { semDados: 'Sem dados para este período' } : {}),
      comparadoCom: period(cco.previousRange.from, cco.previousRange.to),
      limite: `o cartão lista as ${TOP} maiores de cada visão`,
      porDefeito,
      porFamilia,
    };
    return {
      out,
      lists: [
        { holder: porFamilia, key: 'itens', total: code.items.length, min: 5, label: ofCard },
        { holder: porDefeito, key: 'itens', total: cco.items.length, min: 5, label: ofCard },
      ],
    };
  }
  const cco = rankFailures(a.rows, 'cco');
  const code = rankFailures(a.rows, 'code');
  const porDefeito = { mostrando: shown(Math.min(TOP, cco.items.length), cco.items.length), quebrasSemDefeitoApontado: cco.unclassified, itens: rankOut(cco.items.slice(0, TOP), 'cco') };
  const porFamilia = {
    nota: 'Família = sistema ou subsistema do código da falha, com o modo de falha.',
    mostrando: shown(Math.min(TOP, code.items.length), code.items.length),
    quebrasSemCodigo: code.unclassified,
    itens: rankOut(code.items.slice(0, TOP), 'code'),
  };
  const out = {
    fonte: 'regra do cartão Maiores falhas (só quebra, não cancelada) aplicada a este recorte; o cartão do Dashboard não tem estes filtros',
    periodo: period(a.de, a.ate),
    quebrasNoPeriodoDoRanking: cco.total,
    ...(cco.total === 0 ? { semDados: 'Nenhuma quebra neste recorte' } : {}),
    porDefeito,
    porFamilia,
  };
  return {
    out,
    lists: [
      { holder: porFamilia, key: 'itens', total: code.items.length, min: 5 },
      { holder: porDefeito, key: 'itens', total: cco.items.length, min: 5 },
    ],
  };
}

/** Dia a dia até 62 dias; acima, mês a mês. A série para no último dia com dado, nunca inventa zero depois dele. */
export function seriesOut(rows: readonly { reportedAt: Date; isUnscheduledReturn: boolean }[], de: string, ate: string, through: string, fichasAte: string | null) {
  const days = daysBetween(de, ate);
  const end = through < ate ? through : ate;
  const cut = end < ate ? { semDadoDepoisDe: br(end), fraseParaOUsuario: updatedThrough(end), notaInterna: internalNote(`de ${br(addDays(end, 1))} a ${br(ate)} não há evento registrado: não trate como zero.`) } : {};
  if (days <= DAILY_SERIES_MAX_DAYS) {
    const counts = new Map<string, Tally>();
    for (const r of rows) {
      const d = isoDay(r.reportedAt);
      const t = counts.get(d) ?? { eventos: 0, quebras: 0 };
      t.eventos += 1;
      if (r.isUnscheduledReturn) t.quebras += 1;
      counts.set(d, t);
    }
    const points: { dia: string; eventos: number; quebras: number; semFicha?: true }[] = [];
    for (let d = de; d <= end; d = addDays(d, 1)) {
      const t = counts.get(d) ?? { eventos: 0, quebras: 0 };
      points.push({ dia: brShort(d), ...t, ...(fichasAte && d > fichasAte ? { semFicha: true as const } : {}) });
    }
    const worst = [...points].sort((a, b) => b.quebras - a.quebras || b.eventos - a.eventos)[0];
    return {
      por: 'dia',
      ...cut,
      ...(points.some((p) => p.semFicha) ? { nota: internalNote('"semFicha" marca o dia depois da última ficha de quebra: a contagem dele é só do que foi registrado no sistema e pode estar a menor.') } : {}),
      ...(worst && worst.eventos > 0 ? { diaComMaisQuebras: `${worst.dia} (${worst.quebras} quebras, ${worst.eventos} eventos)` } : {}),
      pontos: points,
    };
  }
  const counts = new Map<string, Tally>();
  for (const r of rows) {
    const m = isoDay(r.reportedAt).slice(0, 7);
    const t = counts.get(m) ?? { eventos: 0, quebras: 0 };
    t.eventos += 1;
    if (r.isUnscheduledReturn) t.quebras += 1;
    counts.set(m, t);
  }
  const points: { mes: string; eventos: number; quebras: number; parcial?: string }[] = [];
  for (let m = de.slice(0, 7); m <= end.slice(0, 7); m = addDays(`${m}-28`, 7).slice(0, 7)) {
    const t = counts.get(m) ?? { eventos: 0, quebras: 0 };
    const first = m === de.slice(0, 7) && !de.endsWith('-01') ? de : null;
    const lastDay = m === end.slice(0, 7) && addDays(end, 1).slice(0, 7) === m ? end : null;
    points.push({ mes: monthLabel(m), ...t, ...(first || lastDay ? { parcial: `só ${first ? `a partir de ${brShort(first)}` : ''}${first && lastDay ? ' e ' : ''}${lastDay ? `até ${brShort(lastDay)}` : ''}` } : {}) });
  }
  return { por: 'mês', nota: `Período de ${days} dias: a série vem mês a mês. Para dia a dia, peça até ${DAILY_SERIES_MAX_DAYS} dias.`, ...cut, pontos: points };
}

/** Os recortes dos cartões da tela de Eventos, com os carros: é o estado de agora, do mais antigo para o mais novo. */
async function cardCut(deps: EventsInsightDeps, input: EventosInput, recorte: Recorte, vehicle: VehicleRef | null, rules: FailureCodeRule[], now: Date, limite: number) {
  const { prisma } = deps;
  // O recorte vence o filtro de estado, como na tela; o período só entra se foi pedido.
  const filters: EventFilters = { ...input, estado: undefined, vehicleId: vehicle?.id };
  const base = buildEventWhere(filters);
  const cut: Prisma.FailureEventWhereInput =
    recorte === 'aguardando_triagem' ? { status: { in: AWAITING_TRIAGE } } : recorte === 'deferidos' ? { status: EventStatus.DEFERRED } : { status: { notIn: NOT_OPEN } };
  const where: Prisma.FailureEventWhereInput = { AND: [base, cut] };
  const [found, summary] = await Promise.all([
    prisma.failureEvent.findMany({ where, include: ITEM_INCLUDE, orderBy: [{ reportedAt: 'asc' }, { code: 'asc' }] }) as Promise<ItemRow[]>,
    deps.events.summary(),
  ]);
  // Falha de segurança: a regra do selo da tela (regra por código > catálogo > padrão), evento a evento.
  const all = recorte === 'seguranca_em_aberto' ? found.filter((e) => resolveFailureFlags(rules, e, e.catalogItem).isSafety) : found;
  const recorteTxt = filtersText(filters, vehicle);
  const hasFilter = Object.keys(recorteTxt).length > 0 || Boolean(input.de || input.ate);
  const card = recorte === 'aguardando_triagem' ? summary.awaitingTriage : recorte === 'deferidos' ? summary.deferred : summary.safetyOpen;
  const cars = [...new Map(all.map((e) => [e.vehicleId, formatCar(e.vehicle)])).values()];

  const carros = { total: cars.length, mostrando: shown(Math.min(cars.length, 30), cars.length), lista: cars.slice(0, 30) };
  const out: Record<string, unknown> = {
    recorteDoCartao: RECORTE_LABEL[recorte],
    situacao: `agora (${stamp(now)})`,
    definicao:
      recorte === 'aguardando_triagem'
        ? 'Eventos registrados ou em triagem, ainda sem decisão. A espera conta do registro.'
        : recorte === 'deferidos'
          ? 'Eventos que a triagem adiou: o carro segue rodando e a falha fica para depois. Deixam de contar como quebra. A espera conta da decisão.'
          : 'Eventos ainda não encerrados nem cancelados cuja falha é de segurança (regra por código da falha, depois o catálogo). A espera conta do registro.',
    ...(input.de && input.ate ? { periodoDoRegistro: period(input.de, input.ate) } : input.de ? { periodoDoRegistro: `a partir de ${br(input.de)}` } : input.ate ? { periodoDoRegistro: `até ${br(input.ate)}` } : {}),
    filtros: Object.keys(recorteTxt).length ? recorteTxt : 'nenhum (frota inteira)',
    ...(input.estado ? { aviso: 'O filtro de estado não vale junto com o recorte do cartão (o recorte vence, como na tela).' } : {}),
    numeroDoCartaoNaTela: card,
    ...(hasFilter ? { notaDoCartao: 'O cartão da tela é da frota inteira; o total abaixo segue os filtros desta consulta.' } : {}),
    total: all.length,
    carros,
    ordem: 'do que espera há mais tempo para o mais novo',
    mostrando: shown(Math.min(limite, all.length), all.length),
    itens: all.slice(0, limite).map((e) => itemOf(e, rules, now, { wait: true })),
  };
  if (all.length === 0) out.nota = `Nenhum evento em "${RECORTE_LABEL[recorte]}" agora${hasFilter ? ' com estes filtros' : ''}.`;

  if (recorte === 'deferidos' && all.length) {
    // O que ficou anotado no carro para a próxima parada, vindo de deferimento.
    const open = await prisma.vehicleBacklogItem.findMany({
      where: { vehicleId: { in: [...new Set(all.map((e) => e.vehicleId))] }, resolvedAt: null, source: 'DEFERRED_EVENT' },
      orderBy: { createdAt: 'asc' },
      select: { description: true, createdAt: true, vehicle: { select: { code: true, ccoPrefix: true } } },
    });
    out.pendenciasDeDeferimentoNosCarros = open.length
      ? { mostrando: shown(Math.min(open.length, 20), open.length), itens: open.slice(0, 20).map((b) => ({ carro: formatCar(b.vehicle), pendencia: b.description, desde: br(isoDay(b.createdAt)) })) }
      : 'Nenhuma pendência de falha adiada anotada nesses carros: o que há é o próprio evento adiado.';
  }
  return fitOutput(out, [{ holder: out, key: 'itens', total: all.length, min: 3 }]);
}

// ---------------------------------------------------------------------------
// pendencias_do_carro
// ---------------------------------------------------------------------------

type PendenciasInput = { carro?: string; origem?: keyof typeof BACKLOG_ORIGENS; limite?: number };

const BACKLOG_SELECT = {
  id: true,
  vehicleId: true,
  description: true,
  source: true,
  createdAt: true,
  vehicle: { select: { code: true, ccoPrefix: true } },
  catalogItem: { select: { code: true } },
  scopeItems: { select: { scheduledMaintenance: { select: { status: true, plannedDate: true, projectedDate: true } } } },
} satisfies Prisma.VehicleBacklogItemSelect;
type BacklogRow = Prisma.VehicleBacklogItemGetPayload<{ select: typeof BACKLOG_SELECT }>;

/** Pendência em aberto: sem data de resolução, da mais antiga para a mais nova (a lista do Planejamento, SchedulingService.backlog). */
export function backlogWhere(f: { vehicleId?: string; origem?: keyof typeof BACKLOG_ORIGENS }): Prisma.VehicleBacklogItemWhereInput {
  return { resolvedAt: null, ...(f.vehicleId ? { vehicleId: f.vehicleId } : {}), ...(f.origem ? { source: BACKLOG_ORIGENS[f.origem] } : {}) };
}

async function vehicleBacklog(deps: EventsInsightDeps, input: PendenciasInput) {
  const { prisma } = deps;
  const now = deps.now?.() ?? new Date();
  let vehicle: VehicleRef | null = null;
  if (input.carro) {
    vehicle = await (deps.resolveVehicle ? deps.resolveVehicle(input.carro) : resolveVehicleRef(prisma, input.carro));
    if (!vehicle) return carNotFound(input.carro);
  }
  const limite = Math.min(LIST_MAX, Math.max(1, input.limite ?? (vehicle ? LIST_MAX : 20)));
  const where = backlogWhere({ vehicleId: vehicle?.id, origem: input.origem });
  const deferredWhere: Prisma.FailureEventWhereInput = { status: EventStatus.DEFERRED, ...(vehicle ? { vehicleId: vehicle.id } : {}) };
  const since = new Date(now.getTime() - 30 * 86_400_000);
  const [items, resolved, deferred, rules] = await Promise.all([
    prisma.vehicleBacklogItem.findMany({ where, select: BACKLOG_SELECT, orderBy: { createdAt: 'asc' } }) as Promise<BacklogRow[]>,
    prisma.vehicleBacklogItem.count({ where: { ...where, resolvedAt: { gte: since } } }),
    prisma.failureEvent.findMany({ where: deferredWhere, include: ITEM_INCLUDE, orderBy: [{ reportedAt: 'asc' }, { code: 'asc' }] }) as Promise<ItemRow[]>,
    prisma.failureCodeRule.findMany({ where: { isActive: true } }) as unknown as Promise<FailureCodeRule[]>,
  ]);

  const itemOut = (b: BacklogRow) => {
    const stop = b.scopeItems.map((s) => s.scheduledMaintenance).find((s) => OPEN_SCHEDULE.includes(s.status));
    return {
      ...(vehicle ? {} : { carro: formatCar(b.vehicle) }),
      pendencia: b.description,
      origem: BACKLOG_LABEL[b.source] ?? b.source,
      desde: br(isoDay(b.createdAt)),
      abertaHa: waitText(now.getTime() - b.createdAt.getTime()),
      ...(b.catalogItem ? { falhaDoCatalogo: b.catalogItem.code } : {}),
      ...(stop ? { jaNoEscopoDaParadaDe: br(scheduleDay(stop.plannedDate ?? stop.projectedDate)) } : { foraDeEscopo: 'ainda não entrou no escopo de nenhuma parada preventiva aberta' }),
    };
  };
  const bySource = new Map<string, number>();
  for (const b of items) bySource.set(b.source, (bySource.get(b.source) ?? 0) + 1);
  const byCar = new Map<string, { carro: string; n: number; oldest: Date }>();
  for (const b of items) {
    const c = byCar.get(b.vehicleId) ?? { carro: formatCar(b.vehicle), n: 0, oldest: b.createdAt };
    c.n += 1;
    byCar.set(b.vehicleId, c);
  }

  const itens = { ordem: 'da mais antiga para a mais nova', mostrando: shown(Math.min(limite, items.length), items.length), lista: items.slice(0, limite).map(itemOut) };
  const deferidas = {
    nota: 'Eventos adiados na triagem (o cartão Adiados da tela de Eventos): o carro segue rodando com a falha registrada. Adiar nem sempre gera item de pendência; por isso vêm aqui à parte.',
    total: deferred.length,
    mostrando: shown(Math.min(deferred.length, 15), deferred.length),
    itens: deferred.slice(0, 15).map((e) => itemOf(e, rules, now, { wait: true })),
  };
  const out = {
    situacao: `agora (${stamp(now)})`,
    recorte: { ...(vehicle ? { carro: formatCar(vehicle) } : { carros: 'frota inteira' }), ...(input.origem ? { origem: BACKLOG_LABEL[BACKLOG_ORIGENS[input.origem]] } : {}) },
    definicao:
      'Pendência do carro = item em aberto que entra no escopo da próxima parada preventiva: falha adiada na triagem, apontamento de inspeção, avaria da limpeza, constatação do socorro ou serviço deixado para a próxima parada (manual). Nasce do uso do sistema; não vem das fichas do sistema anterior.',
    pendenciasEmAberto: items.length,
    ...(items.length === 0 ? { nota: `Nenhuma pendência em aberto ${vehicle ? `no carro ${formatCar(vehicle)}` : 'na frota'}${input.origem ? ' com esta origem' : ''}.` } : {}),
    porOrigem: Object.fromEntries([...bySource.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => [BACKLOG_LABEL[k] ?? k, n])),
    resolvidasNosUltimos30Dias: resolved,
    ...(vehicle
      ? {}
      : {
          carrosComPendencia: {
            total: byCar.size,
            mostrando: shown(Math.min(byCar.size, 20), byCar.size),
            itens: [...byCar.values()].sort((a, b) => b.n - a.n || a.oldest.getTime() - b.oldest.getTime()).slice(0, 20).map((c) => ({ carro: c.carro, pendencias: c.n, maisAntigaDesde: br(isoDay(c.oldest)) })),
          },
        }),
    itens,
    falhasDeferidasNaTriagem: deferidas,
  };
  return fitOutput(out, [
    { holder: itens, key: 'lista', total: items.length, min: 5 },
    { holder: deferidas, key: 'itens', total: deferred.length, min: 3 },
  ]);
}

// ---------------------------------------------------------------------------
// definições
// ---------------------------------------------------------------------------

const keysOf = <T extends Record<string, unknown>>(o: T) => Object.keys(o) as [keyof T & string, ...(keyof T & string)[]];

export const EVENTOS_TOOL_NAME = 'eventos';
export const PENDENCIAS_TOOL_NAME = 'pendencias_do_carro';

export const EVENTOS_DESCRIPTION =
  'Eventos e quebras (a tela de Eventos). Num período: total de eventos e de quebras separados, por estado, origem, tipo de ficha (A recolhida anormal, S socorro, T troca) e grupo do CCO (FRO, SOS, RAM, PAM, TRO, SUB); as falhas que mais causaram quebra, por defeito e por família (os números do cartão Maiores falhas); as linhas e os carros com mais quebras; a série dia a dia; e a lista dos eventos (estado, falha, linha, local, triagem, OS). TODOS os filtros valem para a lista E para os totais: carro, falha (texto), codigoFalha, estado, origem, linha, ficha, grupoCco, lote, soQuebras. Com "recorte" devolve o cartão da tela com a lista de carros, do que espera há mais tempo para o mais novo: seguranca_em_aberto, aguardando_triagem ou deferidos (os eventos adiados na triagem; ao usuário diga "adiados"), com tempo de espera, destino e motivo da triagem; o recorte é a situação de agora e não precisa de datas. Sem datas e sem recorte usa os últimos 30 dias. A saída diz o período usado, até que dia há ficha, ocorrência do CCO e km ("cobertura"), o recorte aplicado e "mostrando N de M" em toda lista cortada. Quebra é o que conta no MKBF (ficha A/S/T ou evento do sistema não adiado); ocorrência do CCO sem ficha é evento e não é quebra. Carro não encontrado devolve erro, nunca zero. QUANDO USAR: "quantas quebras de X", "quebras do carro Y", "qual linha quebra mais", "quais falhas mais aparecem", "quantas quebras por tipo de ficha", "em que dia houve mais quebra", "quais carros com falha de segurança em aberto", "o que espera triagem há mais tempo", "quais falhas foram adiadas e por quê".';

export const PENDENCIAS_DESCRIPTION =
  'Pendências do carro para a próxima parada preventiva (a lista que o Planejamento usa para montar o escopo): itens em aberto por origem (origem deferido_na_triagem = adiado na triagem, apontado na inspeção, avaria da limpeza, constatado no socorro, manual), desde quando, se já entraram no escopo de uma parada aberta, e as falhas adiadas na triagem com o carro rodando. Com "carro", as pendências dele; sem carro, a frota: total, por origem, carros com mais pendências e as mais antigas (com "mostrando N de M"). É a situação de agora. QUANDO USAR: "o que está pendente no 81759", "o que fazer no carro na próxima preventiva", "quais carros rodam com falha adiada", "quantas pendências de limpeza em aberto".';

export function buildEventsInsightTools(deps: EventsInsightDeps): IaToolDef[] {
  return [
    {
      name: EVENTOS_TOOL_NAME,
      description: EVENTOS_DESCRIPTION,
      schema: z.object({
        de: day.optional(),
        ate: day.optional(),
        carro: carRefInput.optional(),
        falha: z.string().trim().min(2).max(80).optional(),
        codigoFalha: z.string().trim().min(2).max(20).optional(),
        estado: z.enum(keysOf(ESTADOS)).optional(),
        origem: z.enum(keysOf(ORIGENS)).optional(),
        linha: z.string().trim().min(1).max(16).optional(),
        ficha: z.enum(FICHAS).optional(),
        grupoCco: z.enum(GRUPOS_CCO).optional(),
        lote: lotInput.transform((l) => (l === 'E8' ? ('81' as const) : ('80' as const))).optional(),
        soQuebras: z.boolean().optional(),
        recorte: z.enum(RECORTES).optional(),
        secoes: z.array(z.enum(SECOES)).max(SECOES.length).optional(),
        ordem: z.enum(['recentes', 'antigos']).optional(),
        limite: z.number().int().min(1).max(LIST_MAX).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          de: { type: 'string', description: 'Início, AAAA-MM-DD. Sem datas e sem recorte: os últimos 30 dias.' },
          ate: { type: 'string', description: `Fim, AAAA-MM-DD (inclusive). Até ${MAX_PERIOD_DAYS} dias por consulta.` },
          carro: carRefJsonSchema,
          falha: { type: 'string', description: 'Texto da falha (ex.: alternador, porta, ar condicionado): procura no catálogo, na descrição do registro e no defeito do CCO' },
          codigoFalha: { type: 'string', description: 'Código composto da falha ou parte dele (ex.: IN-030-000, 174-010)' },
          estado: { type: 'string', enum: keysOf(ESTADOS), description: 'Estado do evento. Não vale junto com "recorte".' },
          origem: { type: 'string', enum: keysOf(ORIGENS), description: 'Quem registrou: CCO, operador (motorista), garagem, inspeção ou limpeza' },
          linha: { type: 'string', description: 'Código da linha, exato (ex.: 6030-10)' },
          ficha: { type: 'string', enum: [...FICHAS], description: 'Tipo de ficha: A recolhida anormal, S socorro, T troca de carro; sem_ficha = ocorrência do CCO ou registro no sistema' },
          grupoCco: { type: 'string', enum: [...GRUPOS_CCO], description: 'Grupo do CCO: FRO falha com retorno operacional, SOS aguardando socorro, RAM recolhida anormal, PAM ponto de atendimento, TRO troca, SUB substituição' },
          lote: lotJsonSchema,
          soQuebras: { type: 'boolean', description: 'true = só o que conta como quebra (entra no MKBF)' },
          recorte: { type: 'string', enum: [...RECORTES], description: 'Cartão da tela de Eventos, com a lista de carros: situação de agora, do que espera há mais tempo para o mais novo' },
          secoes: {
            type: 'array',
            items: { type: 'string', enum: [...SECOES] },
            description: 'Partes a trazer. Padrão: lista, falhas, linhas, fichas, carros, dias. Sob pedido: horas (faixas de 3 h) e motoristas. Os totais vêm sempre.',
          },
          ordem: { type: 'string', enum: ['recentes', 'antigos'], description: 'Ordem da lista: recentes (padrão) ou antigos' },
          limite: { type: 'integer', description: `Itens da lista (padrão ${LIST_DEFAULT}, máximo ${LIST_MAX}). O total vem sempre.` },
        },
        additionalProperties: false,
      },
      label: (i) => {
        const p = i.de && i.ate ? ` de ${String(i.de) === String(i.ate) ? brShort(String(i.de)) : `${brShort(String(i.de))} a ${brShort(String(i.ate))}`}` : '';
        if (i.recorte) return `${RECORTE_LABEL[i.recorte as Recorte] ?? 'Eventos'} agora${i.carro ? ` do carro ${String(i.carro)}` : ''}`;
        return `${i.soQuebras ? 'Quebras' : 'Eventos e quebras'}${p}${i.carro ? ` do carro ${String(i.carro)}` : ''}${i.falha ? ` (${String(i.falha)})` : ''}${i.linha ? ` na linha ${String(i.linha)}` : ''}`;
      },
      run: (i) => eventsInsight(deps, i as unknown as EventosInput),
    },
    {
      name: PENDENCIAS_TOOL_NAME,
      description: PENDENCIAS_DESCRIPTION,
      schema: z.object({ carro: carRefInput.optional(), origem: z.enum(keysOf(BACKLOG_ORIGENS)).optional(), limite: z.number().int().min(1).max(LIST_MAX).optional() }),
      inputSchema: {
        type: 'object',
        properties: {
          carro: carRefJsonSchema,
          origem: { type: 'string', enum: keysOf(BACKLOG_ORIGENS), description: 'De onde veio a pendência' },
          limite: { type: 'integer', description: `Itens da lista (máximo ${LIST_MAX}). O total vem sempre.` },
        },
        additionalProperties: false,
      },
      label: (i) => (i.carro ? `Pendências do carro ${String(i.carro)}` : 'Pendências dos carros para a próxima parada'),
      run: (i) => vehicleBacklog(deps, i as unknown as PendenciasInput),
    },
  ];
}
