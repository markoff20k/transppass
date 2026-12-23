import { z } from 'zod';
import { AFTER_LAST_DAY_NOTE, internalNote, lotTextInput, shortDay, techJsonSchema, techUpperInput, updatedThrough } from './common';
import { Prisma } from '@prisma/client';
import {
  CONSUMPTION_FLAG_LABELS,
  CONSUMPTION_MIN_DAYS,
  CONSUMPTION_UNITS,
  ConsumptionFlag,
  FUEL_APP_SOURCE,
  type ConsumptionDayPoint,
  type ConsumptionFleet,
  type ConsumptionVehicleDetail,
  type ConsumptionVehicleRow,
  type FuelRecordList,
  type FuelRecordRow,
  type FuelShiftList,
  type MaintenanceCost,
  type MaintenanceCostQuery,
  type MaintenanceCostSideKey,
} from '@app/shared';
import type { PrismaService } from '../../prisma/prisma.service';
import type { BoardService } from '../../metrics/board.service';
import { holidayName } from '../../metrics/calendar';
import { addDays, isoDay } from '../../consumption/consumption.calc';
import { costSideSql } from '../../dashboard/maintenance-cost-sql';
import { costClassLabel, costPointLabel } from '../../dashboard/maintenance-cost';
import { fleetFacets, resolveFleetGroup } from '../../dashboard/fleet-group';
import { CCO_DEFECT_VMRS, CCO_GROUPS } from '../../integration/transppass-rules';
import type { IaToolDef } from '../ia-tools.service';
import { carRefInput, carRefJsonSchema, resolveVehicleRef } from './car-ref';

/**
 * Abastecimento, consumo, custo de peças e viagens da ia.Transppass. Só leitura.
 *
 * Nenhuma conta mora aqui quando a tela já tem a sua:
 *  - abastecimentos_app: FuelService.records() e shifts() (Consumo › Abastecimentos do aplicativo
 *    e Turnos da bomba), com os mesmos totais e as mesmas marcas de valor digitado da tela;
 *  - consumo_por_dia: ConsumptionService.fleet(), vehicle() e group() (a tela Consumo), mais a
 *    fonte gravada em cada registro do dia (Aplicativo x planilha);
 *  - custo_pecas: MaintenanceCostService.build() (o cartão Custo de manutenção). O detalhe por
 *    grupo, material e carro repete em SQL a base do cartão (peça com ficha, carro da ficha de
 *    aplicação FROTA, dia de São Paulo, o lado por `costSideSql`) e confere a soma com o cartão;
 *  - viagens e viagens_perdidas: a planilha de viagens por linha (a conta dos cartões Viagens
 *    perdidas e Viagens cumpridas do Dashboard e do quadro dos Indicadores), o dia aberto do quadro
 *    (BoardService.day) e as viagens perdidas apuradas pelo CCO nas ocorrências (a conta da Daily).
 *
 * Toda saída diz o período usado, até que dia há dado da fonte, o recorte e "mostrando N de M"
 * em lista cortada. Carro entra por prefixo do CCO, número ou placa e sai pelo prefixo do CCO.
 */

/** Só o que as ferramentas usam de cada serviço (o de verdade ou o dos testes). */
export interface FuelAndTripsDeps {
  prisma: PrismaService;
  fuel: { records(q: { from: string; to: string }): Promise<FuelRecordList>; shifts(q: { from: string; to: string }): Promise<FuelShiftList> };
  consumption: {
    fleet(q: { energy: Energy; from: string; to: string; months: number }): Promise<ConsumptionFleet>;
    vehicle(id: string, q: { from: string; to: string }): Promise<ConsumptionVehicleDetail>;
    group(energy: Energy, from: string, to: string, vehicleIds: readonly string[]): Promise<{ km: number; amount: number; ratio: number | null; vehicles: number; high: number } | null>;
  };
  maintenanceCost: { build(q: MaintenanceCostQuery, now?: Date): Promise<MaintenanceCost> };
  /** O dia aberto do quadro dos Indicadores; sem ele, `viagens` de um dia sai sem as quebras do dia. */
  board?: Pick<BoardService, 'day'>;
  /** Relógio injetável para os testes. */
  now?: () => Date;
}

type Energy = 'DIESEL' | 'EBUS';
type Out = Record<string, unknown>;

const DAY_MS = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD');
/** Acima disto a saída encolhe as listas e diz quais: o chat corta em 14.000 caracteres. */
export const MAX_OUT_CHARS = 11_000;
/** Até quantos dias a série vai dia a dia; acima disso, mês a mês. */
export const DAILY_MAX_DAYS = 62;
export const SEM_DADOS = 'Sem dados para este período';
const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

// --- Datas e números -------------------------------------------------------------------------

const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const fmtShort = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const fmtRange = (from: string, to: string) => (from === to ? fmtDay(from) : `${fmtDay(from)} a ${fmtDay(to)}`);
const fmtMonth = (key: string) => `${MONTHS[Number(key.slice(5, 7)) - 1]}/${key.slice(2, 4)}`;
const weekdayOf = (iso: string) => WEEKDAYS[new Date(`${iso}T00:00:00Z`).getUTCDay()]!;
const utcDay = (iso: string) => new Date(`${iso}T00:00:00Z`);
const utcIso = (d: Date) => d.toISOString().slice(0, 10);
/** Início do dia civil no fuso do servidor (São Paulo), como as telas contam fichas e abastecimentos. */
const localStart = (iso: string) => new Date(`${iso}T00:00:00`);
const spanDays = (from: string, to: string) => Math.round((utcDay(to).getTime() - utcDay(from).getTime()) / DAY_MS) + 1;
const fmtTime = (d: Date) => `${fmtShort(isoDay(d))} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const round = (v: number, d = 1) => Math.round(v * 10 ** d) / 10 ** d;
const roundOrNull = (v: number | null | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? null : round(v, d));
const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
const alnum = (s: string) => fold(s).replace(/[^A-Z0-9]/g, '');
export const reais = (v: number) => `R$ ${v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const reaisPerKm = (v: number | null) => (v === null ? null : `R$ ${v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 3 })}/km`);
const pct = (part: number, total: number) => (total > 0 ? `${round((part / total) * 100, 1).toLocaleString('pt-BR')}%` : null);
/** Variação em relação ao período anterior, pronta: "+12,3%" (nula sem base). */
const delta = (cur: number, prev: number) => (prev > 0 ? `${cur >= prev ? '+' : '−'}${Math.abs(round(((cur - prev) / prev) * 100, 1)).toLocaleString('pt-BR')}%` : null);

/** O cumprimento de viagens: a mesma conta dos cartões Viagens cumpridas e Viagens perdidas. */
export function tripsDonePct(planned: number, lost: number): number | null {
  return planned > 0 ? round(((planned - lost) / planned) * 100, 1) : null;
}

/** Lista com o corte à vista: o total e "mostrando N de M". */
export interface Shown<T> {
  total: number;
  mostrando: string;
  itens: T[];
}
export function shown<T>(list: readonly T[], max: number): Shown<T> {
  const itens = list.slice(0, Math.max(1, max));
  return { total: list.length, mostrando: itens.length < list.length ? `mostrando ${itens.length} de ${list.length}` : `todos os ${list.length}`, itens };
}
const isShown = (v: unknown): v is Shown<unknown> => !!v && typeof v === 'object' && Array.isArray((v as Shown<unknown>).itens) && typeof (v as Shown<unknown>).total === 'number';

/**
 * Mantém a saída abaixo do teto: encolhe pela metade a maior lista até caber, atualiza o
 * "mostrando N de M" dela e diz em `listasEncurtadas` o que encolheu. Nunca corta em silêncio.
 */
export function fitOutput<T extends Out>(out: T, maxChars = MAX_OUT_CHARS): T {
  const lists: { path: string; list: Shown<unknown> }[] = [];
  const walk = (v: unknown, path: string) => {
    if (!v || typeof v !== 'object') return;
    if (isShown(v)) {
      lists.push({ path, list: v });
      return;
    }
    if (Array.isArray(v)) return;
    for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
  };
  walk(out, '');
  const cut = new Set<string>();
  for (let i = 0; i < 40 && JSON.stringify(out).length > maxChars; i += 1) {
    const big = lists.filter((l) => l.list.itens.length > 3).sort((a, b) => JSON.stringify(b.list.itens).length - JSON.stringify(a.list.itens).length)[0];
    if (!big) break;
    big.list.itens = big.list.itens.slice(0, Math.max(3, Math.floor(big.list.itens.length / 2)));
    big.list.mostrando = `mostrando ${big.list.itens.length} de ${big.list.total}`;
    cut.add(big.path);
  }
  if (cut.size) (out as Out).listasEncurtadas = `Saída encurtada para caber: ${[...cut].join(', ')}. Peça um período menor ou um recorte para ver o resto.`;
  return out;
}

// --- Carros ----------------------------------------------------------------------------------

type CarRow = { id: string; code: string; ccoPrefix: string | null };
const carName = (v: { code: string; ccoPrefix?: string | null }) => v.ccoPrefix ?? v.code;
const carNotFound = (ref: string) => ({ encontrado: false, erro: `Carro "${ref}" não encontrado no cadastro (ou a referência serve a mais de um). Informe o prefixo do CCO (ex.: 81759), o número do carro (759) ou a placa.` });

/** O prefixo do CCO de cada carro citado na saída. */
async function carNames(prisma: PrismaService, ids: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const rows: CarRow[] = await prisma.vehicle.findMany({ where: { id: { in: unique } }, select: { id: true, code: true, ccoPrefix: true } });
  return new Map(rows.map((v) => [v.id, carName(v)]));
}

function clipToToday(deps: FuelAndTripsDeps, de: string, ate: string): { from: string; to: string; today: string } | { erro: string } {
  if (ate < de) return { erro: 'A data final vem antes da inicial' };
  const today = isoDay((deps.now ?? (() => new Date()))());
  if (de > today) return { erro: `O período começa depois de hoje (${fmtDay(today)})` };
  return { from: de, to: ate > today ? today : ate, today };
}

// =============================================================================================
// 1. abastecimentos_app
// =============================================================================================

export const FUEL_LIST_DEFAULT = 20;
export const FUEL_LIST_MAX = 60;
type FuelInput = { de: string; ate: string; carro?: string; abastecedor?: string; soDigitados?: boolean; limite?: number };

const TYPED_LABELS: { key: keyof FuelRecordRow['corrected']; ocr: 'ocrVehicle' | 'ocrOdometer' | 'ocrLiters' | 'ocrPumpStart'; label: string }[] = [
  { key: 'vehicle', ocr: 'ocrVehicle', label: 'número do carro' },
  { key: 'odometer', ocr: 'ocrOdometer', label: 'hodômetro' },
  { key: 'pumpStart', ocr: 'ocrPumpStart', label: 'leitura do início da bomba' },
  { key: 'liters', ocr: 'ocrLiters', label: 'leitura do fim da bomba' },
];
const anyTyped = (r: FuelRecordRow) => r.corrected.vehicle || r.corrected.odometer || r.corrected.liters || r.corrected.pumpStart;

async function fuelApp(deps: FuelAndTripsDeps, i: FuelInput): Promise<Out> {
  const { prisma } = deps;
  const win = clipToToday(deps, i.de, i.ate);
  if ('erro' in win) return win;
  const vehicle = i.carro ? await resolveVehicleRef(prisma, i.carro) : null;
  if (i.carro && !vehicle) return carNotFound(i.carro);

  const [list, shifts, span] = await Promise.all([
    deps.fuel.records({ from: win.from, to: win.to }),
    deps.fuel.shifts({ from: win.from, to: win.to }),
    prisma.fuelRecord.aggregate({ _min: { recordedAt: true }, _max: { recordedAt: true }, _count: { _all: true } }),
  ]);
  const cobertura = span._count._all
    ? { fonte: 'Aplicativo de abastecimento (tela Consumo › Abastecimentos do aplicativo)', primeiroRegistro: fmtDay(isoDay(span._min.recordedAt!)), ultimoRegistro: fmtDay(isoDay(span._max.recordedAt!)), registrosNoTotal: span._count._all }
    : { fonte: 'Aplicativo de abastecimento (tela Consumo › Abastecimentos do aplicativo)', aviso: 'O aplicativo ainda não tem nenhum abastecimento registrado. Para o consumo lançado fora do aplicativo, use consumo_por_dia.' };
  const who = i.abastecedor ? fold(i.abastecedor.trim()) : null;
  const recorte = {
    periodo: fmtRange(win.from, win.to),
    ...(win.to !== i.ate ? { periodoPedido: fmtRange(i.de, i.ate) } : {}),
    ...(vehicle ? { carro: carName(vehicle) } : {}),
    ...(i.abastecedor ? { abastecedor: i.abastecedor.trim() } : {}),
    ...(i.soDigitados ? { soDigitados: true } : {}),
  };

  const filtered = list.records.filter((r) => (!vehicle || r.vehicleId === vehicle.id) && (!who || fold(r.user).includes(who)));
  const rows = i.soDigitados ? filtered.filter(anyTyped) : filtered;
  if (!rows.length) {
    return {
      ...recorte,
      semDados: SEM_DADOS,
      ...(filtered.length ? { aviso: `Há ${filtered.length} abastecimentos no recorte e nenhum com valor digitado no lugar da leitura da foto.` } : {}),
      ...(list.records.length && (vehicle || who) ? { noPeriodoSemORecorte: { registros: list.totals.records, litros: list.totals.liters, carros: list.totals.vehicles } } : {}),
      cobertura,
    };
  }

  const names = await carNames(prisma, rows.map((r) => r.vehicleId));
  const liters = (rs: FuelRecordRow[]) => round(rs.reduce((s, r) => s + r.liters, 0), 2);
  // Sem recorte, os totais são os da tela, como o serviço os devolve.
  const whole = !vehicle && !who && !i.soDigitados;
  const totais = whole ? { registros: list.totals.records, litros: list.totals.liters, carros: list.totals.vehicles } : { registros: rows.length, litros: liters(rows), carros: new Set(rows.map((r) => r.vehicleId)).size };

  const group = <K extends string>(keyOf: (r: FuelRecordRow) => K) => {
    const m = new Map<K, FuelRecordRow[]>();
    for (const r of rows) m.set(keyOf(r), [...(m.get(keyOf(r)) ?? []), r]);
    return [...m.entries()];
  };
  const porDia = group((r) => isoDay(new Date(r.recordedAt)))
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([d, rs]) => ({ dia: fmtDay(d), registros: rs.length, litros: liters(rs), carros: new Set(rs.map((r) => r.vehicleId)).size, comValorDigitado: rs.filter(anyTyped).length }));
  const porCarro = group((r) => r.vehicleId)
    .map(([id, rs]) => ({ carro: names.get(id) ?? rs[0]!.vehicleCode, registros: rs.length, litros: liters(rs), comValorDigitado: rs.filter(anyTyped).length }))
    .sort((a, b) => b.litros - a.litros || a.carro.localeCompare(b.carro));
  const porPessoa = group((r) => r.user)
    .map(([pessoa, rs]) => ({ pessoa, registros: rs.length, litros: liters(rs), carros: new Set(rs.map((r) => r.vehicleId)).size, comValorDigitado: rs.filter(anyTyped).length }))
    .sort((a, b) => b.registros - a.registros || a.pessoa.localeCompare(b.pessoa));

  const limit = Math.min(FUEL_LIST_MAX, i.limite ?? FUEL_LIST_DEFAULT);
  const page = rows.slice(0, limit);
  // O que a foto leu, só dos registros listados que tiveram valor digitado.
  const typedIds = page.filter(anyTyped).map((r) => r.id);
  const ocrRows: { id: string; ocrVehicle: string | null; ocrOdometer: string | null; ocrLiters: string | null; ocrPumpStart: string | null }[] = typedIds.length
    ? await prisma.fuelRecord.findMany({ where: { id: { in: typedIds } }, select: { id: true, ocrVehicle: true, ocrOdometer: true, ocrLiters: true, ocrPumpStart: true } })
    : [];
  const ocr = new Map(ocrRows.map((o) => [o.id, o]));
  const typedOf = (r: FuelRecordRow) =>
    TYPED_LABELS.filter((t) => r.corrected[t.key]).map((t) => {
      const read = ocr.get(r.id)?.[t.ocr];
      return `${t.label} (${read ? `a foto leu ${read}` : 'a foto não foi lida'})`;
    });
  const registros = page.map((r) => {
    const typed = typedOf(r);
    return {
      quando: fmtTime(new Date(r.recordedAt)),
      carro: names.get(r.vehicleId) ?? r.vehicleCode,
      pessoa: r.user,
      litros: r.liters,
      hodometroKm: r.odometerKm,
      bombaInicio: r.pumpStart,
      bombaFim: r.pumpEnd,
      ...(r.pumpStart === null || r.pumpEnd === null ? { obs: 'registro só com os litros (sem as duas leituras da bomba)' } : {}),
      ...(typed.length ? { digitadoNoLugarDaFoto: typed } : {}),
    };
  });

  const turnos = shifts.totals.shifts
    ? {
        turnos: shifts.totals.shifts,
        abertos: shifts.totals.open,
        comDivergencia: shifts.totals.divergent,
        litrosDosCarros: shifts.totals.liters,
        divergentes: shown(
          shifts.shifts.filter((s) => s.status === 'DIVERGENT').map((s) => ({ bomba: s.pump, abertoPor: s.openedBy, abertura: fmtTime(new Date(s.openedAt)), litrosDaBomba: s.pumpLiters, somaDosCarros: s.recordsLiters, divergenciaPct: roundOrNull(s.divergencePct, 2) })),
          10,
        ),
      }
    : 'Sem turno de bomba no período. Desde a versão 1.2.0 do aplicativo não há turno: cada abastecimento traz a leitura da bomba no início e no fim.';

  return fitOutput({
    ...recorte,
    cobertura,
    totais,
    valoresDigitados: {
      registrosComAlgumValorDigitado: rows.filter(anyTyped).length,
      numeroDoCarro: rows.filter((r) => r.corrected.vehicle).length,
      hodometro: rows.filter((r) => r.corrected.odometer).length,
      leituraDoInicioDaBomba: rows.filter((r) => r.corrected.pumpStart).length,
      leituraDoFimDaBomba: rows.filter((r) => r.corrected.liters).length,
      regra: 'Valor digitado = a pessoa digitou no lugar da leitura da foto (a foto leu outro valor, ou não foi lida). É a mesma marca da tela.',
    },
    porDia: shown(porDia, 31),
    porCarro: shown(porCarro, 15),
    porPessoa: shown(porPessoa, 15),
    registros: { ...shown(registros, limit), total: rows.length, mostrando: page.length < rows.length ? `mostrando ${page.length} de ${rows.length} (do mais recente para o mais antigo)` : `todos os ${rows.length}` },
    turnosDaBomba: turnos,
    nota: `O abastecimento do aplicativo é a fonte oficial do consumo do dia do carro: o dia passa a ter a fonte "${FUEL_APP_SOURCE}" e a planilha deixa de sobrescrevê-lo. Para o rendimento (km/l) e a fonte de cada dia, use consumo_por_dia.`,
  });
}

// =============================================================================================
// 2. consumo_por_dia
// =============================================================================================

export const CONSUMO_ORDENS = ['piores', 'melhores', 'mais_consumo'] as const;
type ConsumoOrdem = (typeof CONSUMO_ORDENS)[number];
type ConsumoInput = { de: string; ate: string; energia?: Energy; carro?: string; lote?: string; ordem?: ConsumoOrdem; limite?: number };
const COMPARABLE: ReadonlySet<string> = new Set([ConsumptionFlag.OK, ConsumptionFlag.WATCH, ConsumptionFlag.HIGH]);
const sourceLabel = (s: string | null) => (s === FUEL_APP_SOURCE ? 'Aplicativo' : s ? 'Planilha' : 'Sem origem registrada');
export const CONSUMO_LEGENDA = {
  'No padrão': 'desvio abaixo de 7% em relação à mediana do grupo de carros comparáveis',
  'Atenção': 'gasta de 7% a 15% a mais que o grupo',
  'Acima do grupo': 'gasta 15% ou mais que o grupo',
  'Poucos dias': `menos de ${CONSUMPTION_MIN_DAYS} dias com registro no período: fora da comparação e do ranking`,
  'Sem registro': 'rodou no período e não tem nenhum registro de consumo',
};

type SourceRow = { date: Date; source: string | null; _count: { _all: number }; _sum: { amount: unknown } };

/** A fonte de cada dia, pelos registros gravados: "Aplicativo", "Planilha" ou os dois com a contagem. */
export function sourcesByDay(rows: readonly SourceRow[]): { byDay: Map<string, string>; summary: { origem: string; carroDias: number; consumo: number; dias: number; de: string; ate: string }[] } {
  const perDay = new Map<string, Map<string, number>>();
  const sum = new Map<string, { carroDias: number; consumo: number; days: Set<string> }>();
  for (const r of rows) {
    const d = utcIso(r.date);
    const label = sourceLabel(r.source);
    const m = perDay.get(d) ?? new Map<string, number>();
    m.set(label, (m.get(label) ?? 0) + r._count._all);
    perDay.set(d, m);
    const s = sum.get(label) ?? { carroDias: 0, consumo: 0, days: new Set<string>() };
    s.carroDias += r._count._all;
    s.consumo += Number(r._sum.amount ?? 0);
    s.days.add(d);
    sum.set(label, s);
  }
  const byDay = new Map<string, string>();
  for (const [d, m] of perDay) {
    const parts = [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    byDay.set(d, parts.length === 1 ? parts[0]![0] : parts.map(([label, n]) => `${label} (${n} ${n === 1 ? 'carro' : 'carros'})`).join(' + '));
  }
  const summary = [...sum.entries()]
    .map(([fonte, s]) => {
      const days = [...s.days].sort();
      return { origem: fonte, carroDias: s.carroDias, consumo: round(s.consumo, 1), dias: days.length, de: fmtDay(days[0]!), ate: fmtDay(days[days.length - 1]!) };
    })
    .sort((a, b) => b.carroDias - a.carroDias);
  return { byDay, summary };
}

/** A série do período: dia a dia até DAILY_MAX_DAYS; acima disso, mês a mês (soma de km ÷ soma de consumo). */
function consumptionSeries(energy: Energy, daily: readonly ConsumptionDayPoint[], byDay: Map<string, string>, fleetWide: boolean) {
  const days = daily.filter((d) => d.km > 0 || d.amount > 0);
  if (!days.length) return { serie: null, extremos: null };
  const ratioOf = (km: number, amount: number) => (energy === 'DIESEL' ? (amount > 0 ? km / amount : null) : km > 0 ? amount / km : null);
  const valid = days.filter((d) => d.ratio !== null && d.km > 0 && d.amount > 0);
  const worse = (a: ConsumptionDayPoint, b: ConsumptionDayPoint) => (energy === 'DIESEL' ? a.ratio! - b.ratio! : b.ratio! - a.ratio!);
  const ranked = [...valid].sort(worse);
  const point = (d: ConsumptionDayPoint) => ({ dia: fmtDay(d.date), rendimento: roundOrNull(d.ratio, 3), km: Math.round(d.km), consumo: round(d.amount, 1), ...(fleetWide ? { carros: d.vehicles } : {}) });
  const extremos = ranked.length ? { piorDia: point(ranked[0]!), melhorDia: point(ranked[ranked.length - 1]!) } : null;
  if (spanDays(daily[0]!.date, daily[daily.length - 1]!.date) <= DAILY_MAX_DAYS) {
    return {
      extremos,
      serie: {
        granularidade: 'dia',
        ...shown(
          days.map((d) => ({ dia: `${fmtShort(d.date)} ${weekdayOf(d.date)}`, km: Math.round(d.km), consumo: round(d.amount, 1), rendimento: roundOrNull(d.ratio, 3), ...(fleetWide ? { carros: d.vehicles } : {}), origem: byDay.get(d.date) ?? (d.amount > 0 ? 'Sem origem registrada' : 'sem registro de consumo') })),
          DAILY_MAX_DAYS,
        ),
      },
    };
  }
  const months = new Map<string, { km: number; amount: number; dias: number; fontes: Set<string> }>();
  for (const d of days) {
    const k = d.date.slice(0, 7);
    const m = months.get(k) ?? { km: 0, amount: 0, dias: 0, fontes: new Set<string>() };
    m.km += d.km;
    m.amount += d.amount;
    m.dias += 1;
    const f = byDay.get(d.date);
    if (f) for (const part of f.split(' + ')) m.fontes.add(part.replace(/ \(.*\)$/, ''));
    months.set(k, m);
  }
  return {
    extremos,
    serie: {
      granularidade: `mês (período acima de ${DAILY_MAX_DAYS} dias; peça um período menor para ver dia a dia)`,
      ...shown(
        [...months.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, m]) => ({ mes: fmtMonth(k), km: Math.round(m.km), consumo: round(m.amount, 1), rendimento: roundOrNull(ratioOf(m.km, m.amount), 3), diasComDado: m.dias, origem: [...m.fontes].sort().join(' + ') || 'Sem origem registrada' })),
        24,
      ),
    },
  };
}

const serviceError = (e: unknown): Out => ({ erro: e instanceof Error && e.message ? e.message : 'Não foi possível calcular este período' });

async function consumptionByDay(deps: FuelAndTripsDeps, i: ConsumoInput): Promise<Out> {
  const { prisma } = deps;
  const win = clipToToday(deps, i.de, i.ate);
  if ('erro' in win) return win;
  const dateRange = { gte: utcDay(win.from), lte: utcDay(win.to) };
  const lastOf = async (energy: Energy) => {
    const r = await prisma.consumptionReading.findFirst({ where: { energy }, orderBy: { date: 'desc' }, select: { date: true } });
    return r ? utcIso(r.date) : null;
  };

  // --- Um carro ---
  if (i.carro) {
    const vehicle = await resolveVehicleRef(prisma, i.carro);
    if (!vehicle) return carNotFound(i.carro);
    let d: ConsumptionVehicleDetail;
    try {
      d = await deps.consumption.vehicle(vehicle.id, { from: win.from, to: win.to });
    } catch (e) {
      return serviceError(e);
    }
    const energy = d.energy as Energy;
    const units = CONSUMPTION_UNITS[energy];
    const [readings, last] = await Promise.all([prisma.consumptionReading.findMany({ where: { vehicleId: vehicle.id, date: dateRange }, select: { date: true, source: true, amount: true } }), lastOf(energy)]);
    const src = sourcesByDay((readings as { date: Date; source: string | null; amount: unknown }[]).map((r) => ({ date: r.date, source: r.source, _count: { _all: 1 }, _sum: { amount: r.amount } })));
    const base = {
      carro: carName(vehicle),
      periodo: fmtRange(d.from, d.to),
      tecnologia: energy === 'DIESEL' ? 'Diesel' : 'Elétrico',
      unidades: { consumo: units.amount, rendimento: units.ratio },
      cobertura: { consumoDaTecnologiaAte: last ? fmtDay(last) : null, origem: 'tela Consumo, carro aberto' },
    };
    if (d.current.days === 0 && d.current.km === 0) return { ...base, semDados: SEM_DADOS };
    const { serie, extremos } = consumptionSeries(energy, d.daily, src.byDay, false);
    return fitOutput({
      ...base,
      grupoComparavel: d.tech,
      totais: { km: Math.round(d.current.km), consumo: round(d.current.amount, 1), rendimento: roundOrNull(d.current.ratio, 3), diasComRegistro: d.current.days },
      periodoAnterior: { periodo: fmtRange(d.previousFrom, d.previousTo), km: Math.round(d.previous.km), consumo: round(d.previous.amount, 1), rendimento: roundOrNull(d.previous.ratio, 3), diasComRegistro: d.previous.days },
      referenciaDoGrupo: roundOrNull(d.reference, 3),
      desvioPct: d.deviation === null ? null : round(d.deviation * 100, 1),
      situacao: CONSUMPTION_FLAG_LABELS[d.flag],
      ...(d.rank ? { posicaoNoGrupo: `${d.rank.position}º de ${d.rank.of} carros comparáveis (1º = o que menos gasta)` } : { posicaoNoGrupo: 'fora do ranking (poucos dias ou sem registro)' }),
      origens: src.summary,
      diasQueRodouSemRegistroDeConsumo: d.daysKmWithoutFuel,
      ...(d.stalls.length ? { odometroParado: d.stalls.map((s) => ({ de: fmtDay(s.from), ate: fmtDay(s.to), registros: s.days, consumo: round(s.amount, 1), km: Math.round(s.km) })), notaOdometroParado: 'Os dias de odômetro parado ficam fora da conta do rendimento.' } : {}),
      ...(extremos ? extremos : {}),
      ...(serie ? { serie } : {}),
      legendaSituacao: CONSUMO_LEGENDA,
      nota: 'O desvio é quanto a mais de energia por km o carro gasta em relação à mediana do grupo (positivo = gasta mais). Para os abastecimentos do aplicativo um a um, use abastecimentos_app.',
    });
  }

  // --- Frota (ou lote) ---
  const energy: Energy = i.energia ?? 'DIESEL';
  const units = CONSUMPTION_UNITS[energy];
  let f: ConsumptionFleet;
  try {
    f = await deps.consumption.fleet({ energy, from: win.from, to: win.to, months: 12 });
  } catch (e) {
    return serviceError(e);
  }
  const cars: (CarRow & { lot: string | null })[] = await prisma.vehicle.findMany({ where: { technology: energy, application: 'FROTA' }, select: { id: true, code: true, ccoPrefix: true, lot: true } });
  const nameOf = new Map(cars.map((v) => [v.id, carName(v)]));
  let lotIds: Set<string> | null = null;
  let lote: string | null = null;
  if (i.lote) {
    lote = i.lote.trim().toUpperCase();
    const lots = [...new Set(cars.map((v) => v.lot).filter((l): l is string => !!l))].sort();
    if (!lots.includes(lote)) return { erro: `Lote "${i.lote}" não existe nos carros ${energy === 'DIESEL' ? 'a diesel' : 'elétricos'}. Lotes: ${lots.join(', ') || 'nenhum'}.` };
    lotIds = new Set(cars.filter((v) => v.lot === lote).map((v) => v.id));
  }
  const [grouped, last, loteTotals] = await Promise.all([
    prisma.consumptionReading.groupBy({ by: ['date', 'source'], where: { energy, date: dateRange, vehicle: { technology: energy, application: 'FROTA', isActive: true } }, _count: { _all: true }, _sum: { amount: true } }),
    lastOf(energy),
    lotIds ? deps.consumption.group(energy, f.from, f.to, [...lotIds]) : Promise.resolve(null),
  ]);
  const src = sourcesByDay(grouped as unknown as SourceRow[]);
  const base = {
    periodo: fmtRange(f.from, f.to),
    ...(f.to !== i.ate || f.from !== i.de ? { periodoPedido: fmtRange(i.de, i.ate) } : {}),
    tecnologia: energy === 'DIESEL' ? 'Diesel' : 'Elétrico',
    ...(lote ? { lote } : {}),
    unidades: { consumo: units.amount, rendimento: units.ratio },
    cobertura: {
      consumoDaTecnologiaAte: last ? fmtDay(last) : null,
      ultimoDiaComConsumoNoPeriodo: f.quality.lastDate ? fmtDay(f.quality.lastDate) : null,
      ultimoDiaComKmNoPeriodo: f.quality.lastKmDate ? fmtDay(f.quality.lastKmDate) : null,
      origem: 'tela Consumo (os mesmos totais, carros e listas de qualidade)',
    },
  };
  if (f.current.vehicles === 0 && f.current.amount === 0) return { ...base, semDados: SEM_DADOS };

  const rows = f.vehicles.filter((v) => !lotIds || lotIds.has(v.vehicleId));
  const flags: Record<string, number> = {};
  for (const v of rows) flags[CONSUMPTION_FLAG_LABELS[v.flag]] = (flags[CONSUMPTION_FLAG_LABELS[v.flag]] ?? 0) + 1;
  const ordem: ConsumoOrdem = i.ordem ?? 'piores';
  const comparable = rows.filter((v) => COMPARABLE.has(v.flag) && v.deviation !== null);
  const ranked =
    ordem === 'mais_consumo'
      ? rows.filter((v) => v.amount > 0).sort((a, b) => b.amount - a.amount)
      : [...comparable].sort((a, b) => (ordem === 'piores' ? (b.deviation as number) - (a.deviation as number) : (a.deviation as number) - (b.deviation as number)));
  const carRow = (v: ConsumptionVehicleRow) => ({
    carro: nameOf.get(v.vehicleId) ?? v.code,
    grupo: v.tech,
    km: Math.round(v.km),
    consumo: round(v.amount, 1),
    rendimento: roundOrNull(v.ratio, 3),
    referenciaDoGrupo: roundOrNull(v.reference, 3),
    desvioPct: v.deviation === null ? null : round(v.deviation * 100, 1),
    diasComRegistro: v.days,
    situacao: CONSUMPTION_FLAG_LABELS[v.flag],
  });
  const limit = Math.min(40, i.limite ?? 10);
  const { serie, extremos } = consumptionSeries(energy, f.daily, src.byDay, true);
  const qCar = (c: { vehicleId: string; code: string; days: number; dates: string[] }) => ({ carro: nameOf.get(c.vehicleId) ?? c.code, dias: c.days, datas: `${c.dates.slice(0, 6).map(fmtShort).join(', ')}${c.days > Math.min(6, c.dates.length) ? ` (mostrando ${Math.min(6, c.dates.length)} de ${c.days})` : ''}` });
  const inLot = <T extends { vehicleId: string }>(list: readonly T[]) => list.filter((c) => !lotIds || lotIds.has(c.vehicleId));
  const byDays = <T extends { days: number }>(list: T[]) => [...list].sort((a, b) => b.days - a.days);

  return fitOutput({
    ...base,
    totaisDaFrota: { km: Math.round(f.current.km), consumo: round(f.current.amount, 1), rendimento: roundOrNull(f.current.ratio, 3), diasComRegistro: f.current.days, carrosComRegistro: f.current.vehicles, carrosDaTecnologia: f.fleetVehicles },
    periodoAnterior: { periodo: fmtRange(f.previousFrom, f.previousTo), km: Math.round(f.previous.km), consumo: round(f.previous.amount, 1), rendimento: roundOrNull(f.previous.ratio, 3) },
    ...(lote ? { totaisDoLote: loteTotals ? { km: Math.round(loteTotals.km), consumo: round(loteTotals.amount, 1), rendimento: roundOrNull(loteTotals.ratio, 3), carrosComRegistro: loteTotals.vehicles, carrosAcimaDoGrupo: loteTotals.high } : SEM_DADOS } : {}),
    origens: src.summary,
    notaOrigens: `A origem é a gravada em cada registro de consumo (carro e dia) do período. "Aplicativo" é o aplicativo de abastecimento, que vale para o dia do carro quando há registro dele. A contagem por origem inclui todo registro gravado; o rendimento tira os dias sem lançamento e os de odômetro parado.`,
    porGrupoComparavel: f.byTech.map((g) => ({ grupo: g.tech, carros: g.vehicles, rendimento: roundOrNull(g.ratio, 3), referencia: roundOrNull(g.reference, 3), acimaDoGrupo: g.high, atencao: g.watch })),
    situacaoDosCarros: flags,
    legendaSituacao: CONSUMO_LEGENDA,
    carros: {
      ordem: ordem === 'piores' ? 'os que mais gastam acima do grupo (só carros comparáveis)' : ordem === 'melhores' ? 'os que menos gastam em relação ao grupo (só carros comparáveis)' : `os que mais consumiram em ${units.amount} (todos os carros com registro)`,
      ...shown(ranked.map(carRow), limit),
    },
    ...(extremos ? extremos : {}),
    ...(serie ? { [lote ? 'serieDaFrota' : 'serie']: serie } : {}),
    ...(lote ? { notaSerie: 'A série por dia é da frota inteira da tecnologia; o lote tem só os totais e os carros.' } : {}),
    qualidadeDoDado: {
      diasSemLancamento: f.quality.missingDates.length ? `${f.quality.missingDates.slice(0, 31).map(fmtShort).join(', ')}${f.quality.missingDates.length > 31 ? ` (mostrando 31 de ${f.quality.missingDates.length})` : ''}` : 'nenhum',
      carrosQueRodaramSemNenhumRegistro: f.quality.vehiclesWithoutData,
      carroDiasComKmSemConsumo: f.quality.daysKmWithoutFuel,
      carroDiasComConsumoSemKm: f.quality.daysFuelWithoutKm,
      odometroParado: shown(inLot(f.quality.stalledVehicles).map((s) => ({ carro: nameOf.get(s.vehicleId) ?? s.code, de: fmtDay(s.from), ate: fmtDay(s.to) })), 15),
      rodaramSemRegistroDeConsumo: shown(byDays(inLot(f.quality.kmWithoutFuel)).map(qCar), 10),
      consumoSemKm: shown(byDays(inLot(f.quality.fuelWithoutKm)).map(qCar), 10),
    },
  });
}

// =============================================================================================
// 3. custo_pecas
// =============================================================================================

export const CUSTO_LADOS = ['preventiva', 'pneus', 'corretiva'] as const;
type CustoLado = (typeof CUSTO_LADOS)[number];
export const CUSTO_COMPARAR = ['lote', 'tecnologia', 'classe', 'modelo'] as const;
type CustoComparar = (typeof CUSTO_COMPARAR)[number];
type CustoInput = { de: string; ate: string; carro?: string; lote?: string; tecnologia?: Energy; classe?: string; modelo?: string; lado?: CustoLado; grupo?: string; material?: string; compararPor?: CustoComparar };
const SIDE_KEY: Record<CustoLado, MaintenanceCostSideKey> = { preventiva: 'preventive', pneus: 'onCondition', corretiva: 'corrective' };
/** Os nomes dos três lados como o cartão os mostra. */
export const SIDE_LABEL: Record<MaintenanceCostSideKey, string> = { preventive: 'Preventiva', onCondition: 'Pneus', corrective: 'Corretiva' };
export const CUSTO_REGRA =
  'Base do cartão Custo de manutenção: só peças (o custo de mão de obra em reais não é calculado) aplicadas em ficha de manutenção, pelo carro da ficha, só carros da frota (guincho e carro de treinamento ficam fora), no dia de São Paulo. Três lados: Pneus = pneu e recapagem fora de ficha de quebra; Preventiva = as outras peças de ficha preventiva; Corretiva = todo o resto.';

/** Os mesmos dias civis de São Paulo do cartão (`MaintenanceCostService.rangeSql`). */
const costRangeSql = (from: string, to: string) => Prisma.sql`m."appliedAt" >= (${from}::date + interval '3 hours') AND m."appliedAt" < (${to}::date + interval '1 day 3 hours')`;
/** A base do cartão: peça com ficha, carro da ficha, só a frota. */
const COST_BASE = Prisma.sql`FROM maintenance_record_materials m
  JOIN maintenance_records r ON r.id = m."recordId"
  JOIN vehicles v ON v.id = r."vehicleId"
  WHERE v.application = 'FROTA'`;

function costScopeSql(scope: string | string[] | undefined): Prisma.Sql {
  if (scope === undefined) return Prisma.empty;
  if (typeof scope === 'string') return Prisma.sql`AND r."vehicleId" = ${scope}::uuid`;
  if (scope.length === 0) return Prisma.sql`AND FALSE`;
  return Prisma.sql`AND r."vehicleId" IN (${Prisma.join(scope.map((id) => Prisma.sql`${id}::uuid`))})`;
}

type Facet = { id: string; lot: string | null; technology: string; vehicleClass: string | null; manufacturer: string | null; model: string | null };

/** O filtro de grupo do cartão a partir do que a pessoa escreveu (lote, tecnologia, classe, modelo). */
function costGroupFilter(i: CustoInput, facets: readonly Facet[]): { filter: Partial<MaintenanceCostQuery>; recorte: Out } | { erro: string } {
  const filter: Partial<MaintenanceCostQuery> = {};
  const recorte: Out = {};
  if (i.lote) {
    const lots = [...new Set(facets.map((f) => f.lot).filter((l): l is string => !!l))].sort();
    const hit = lots.find((l) => alnum(l) === alnum(i.lote!));
    if (!hit) return { erro: `Lote "${i.lote}" não existe na frota. Lotes: ${lots.join(', ')}.` };
    filter.lots = [hit];
    recorte.lote = hit;
  }
  if (i.tecnologia) {
    filter.technologies = [i.tecnologia];
    recorte.tecnologia = i.tecnologia === 'DIESEL' ? 'Diesel' : 'Elétrico';
  }
  if (i.classe) {
    const classes = [...new Set(facets.map((f) => f.vehicleClass).filter((c): c is string => !!c))].sort();
    const want = alnum(i.classe);
    const hits = classes.filter((c) => alnum(c) === want);
    const loose = hits.length ? hits : classes.filter((c) => alnum(c).includes(want));
    if (!loose.length) return { erro: `Classe "${i.classe}" não existe na frota. Classes: ${classes.join(', ')}.` };
    filter.classes = loose;
    recorte.classe = loose.join(', ');
  }
  if (i.modelo) {
    const want = alnum(i.modelo);
    const pairs = new Map<string, { manufacturer: string; model: string }>();
    for (const f of facets) if (f.model && alnum(f.model).includes(want)) pairs.set(`${f.manufacturer ?? ''}::${f.model}`, { manufacturer: f.manufacturer ?? '', model: f.model });
    if (!pairs.size) return { erro: `Modelo "${i.modelo}" não existe na frota. Modelos: ${[...new Set(facets.map((f) => f.model).filter(Boolean))].sort().join(', ')}.` };
    filter.makeModels = [...pairs.values()];
    recorte.modelo = [...pairs.values()].map((p) => `${p.manufacturer} ${p.model}`.trim()).join(', ');
  }
  return { filter, recorte };
}

function costSides(c: MaintenanceCost) {
  const side = (key: MaintenanceCostSideKey) => {
    const s = c[key];
    const prev = c.previous[key];
    return {
      valor: reais(s.cost),
      parteDoTotal: pct(s.cost, c.total),
      periodoAnterior: reais(prev),
      variacao: delta(s.cost, prev),
      custoPorKm: reaisPerKm(s.perKm),
      // perKm = valor até o último dia com km ÷ km: o valor desse trecho sai da mesma conta.
      ...(c.perKmThrough && c.perKmThrough < c.used.to && s.perKm !== null ? { valorAteOUltimoDiaComKm: reais(round(s.perKm * c.km, 2)) } : {}),
    };
  };
  return { Preventiva: side('preventive'), Pneus: side('onCondition'), Corretiva: side('corrective') };
}

async function partsCost(deps: FuelAndTripsDeps, i: CustoInput): Promise<Out> {
  const { prisma } = deps;
  if (i.ate < i.de) return { erro: 'A data final vem antes da inicial' };
  const now = (deps.now ?? (() => new Date()))();
  const vehicle = i.carro ? await resolveVehicleRef(prisma, i.carro) : null;
  if (i.carro && !vehicle) return carNotFound(i.carro);
  const facets: Facet[] = vehicle ? [] : await fleetFacets(prisma);
  const g = vehicle ? { filter: {}, recorte: { carro: carName(vehicle) } as Out } : costGroupFilter(i, facets);
  if ('erro' in g) return g;
  const query = { from: i.de, to: i.ate, ...(vehicle ? { vehicleId: vehicle.id } : g.filter) } as MaintenanceCostQuery;
  const c = await deps.maintenanceCost.build(query, now);
  const { used } = c;
  const group = vehicle ? null : await resolveFleetGroup(prisma, query);
  const scope: string | string[] | undefined = vehicle ? vehicle.id : group?.ids;

  const head = {
    periodoPedido: fmtRange(c.requested.from, c.requested.to),
    periodoUsado: fmtRange(used.from, used.to),
    ...(c.fellBack ? { dadosAte: fmtDay(used.to), fraseParaOUsuario: `Peças aplicadas atualizadas até ${shortDay(used.to)}.` } : {}),
    cobertura: { pecasAplicadasAte: c.dataThrough ? fmtDay(c.dataThrough) : null, kmAte: c.perKmThrough ? fmtDay(c.perKmThrough) : null, origem: 'cartão Custo de manutenção do Dashboard' },
    recorte: { ...g.recorte, ...(c.fleetScope ? { carrosNoRecorte: c.fleetScope.vehicles, carrosDaFrota: c.fleetScope.fleet } : {}), ...(Object.keys(g.recorte).length ? {} : { frota: 'inteira' }) },
    regra: CUSTO_REGRA,
  };
  // O que o cartão não soma, à vista: peça sem ficha e peça de veículo de apoio, no mesmo período.
  const outsideRows = await prisma.$queryRaw<{ kind: string; n: number; cost: number }[]>(Prisma.sql`/* custo:fora */
    SELECT 'semFicha' AS kind, count(*)::int AS n, coalesce(sum(m."totalCost"), 0)::float AS cost
    FROM maintenance_record_materials m WHERE m."recordId" IS NULL AND ${costRangeSql(used.from, used.to)} ${typeof scope === 'string' ? Prisma.sql`AND m."vehicleId" = ${scope}::uuid` : Prisma.empty}
    UNION ALL
    SELECT 'apoio' AS kind, count(*)::int AS n, coalesce(sum(m."totalCost"), 0)::float AS cost
    FROM maintenance_record_materials m JOIN maintenance_records r ON r.id = m."recordId" JOIN vehicles v ON v.id = r."vehicleId"
    WHERE v.application <> 'FROTA' AND ${costRangeSql(used.from, used.to)}`);
  const outside = (kind: string) => outsideRows.find((r) => r.kind === kind) ?? { n: 0, cost: 0 };
  const foraDaBase = {
    pecasSemFicha: { linhas: outside('semFicha').n, valor: reais(Number(outside('semFicha').cost)) },
    ...(vehicle ? {} : { pecasDeVeiculosDeApoio: { linhas: outside('apoio').n, valor: reais(Number(outside('apoio').cost)) } }),
    nota: `Ficam fora do cartão e de todos os totais desta ferramenta${group ? ' (valores da frota inteira, sem o recorte de grupo)' : ''}.`,
  };
  if (c.total === 0 && c.previous.total === 0) return { ...head, semDados: SEM_DADOS, foraDaBase };
  // Período inteiro depois da última peça aplicada: não é R$ 0,00 nem queda de 100%, é período ainda sem dado.
  if (c.dataThrough && c.dataThrough < used.from) {
    return {
      ...head,
      periodoUsado: null,
      semDados: `${SEM_DADOS}. ${updatedThrough(c.dataThrough)}`,
      notaInterna: internalNote(`de ${fmtRange(used.from, used.to)} não há peça aplicada lançada: não trate como R$ 0,00 nem como queda de custo.`),
      ultimoPeriodoComDado: `Para o último trecho com dado, consulte um período que termine em ${fmtDay(c.dataThrough)}.`,
    };
  }

  const serie = {
    granularidade: c.bucket === 'day' ? 'dia' : c.bucket === 'week' ? 'semana (segunda a domingo, recortada no período)' : 'mês',
    ...shown(
      c.series.map((p) => ({ ponto: c.bucket === 'week' ? `${fmtShort(p.from)} a ${fmtShort(p.to)}` : costPointLabel(p.key), Preventiva: reais(p.preventive), Pneus: reais(p.onCondition), Corretiva: reais(p.corrective), total: reais(round(p.preventive + p.onCondition + p.corrective, 2)) })),
      24,
    ),
  };

  // --- Detalhe pela MESMA base do cartão ---
  const lado = i.lado ? SIDE_KEY[i.lado] : null;
  const grupo = i.grupo?.trim();
  const material = i.material?.trim();
  const filters = Prisma.sql`${lado ? Prisma.sql`AND (${costSideSql}) = ${lado}` : Prisma.empty}
    ${grupo ? Prisma.sql`AND upper(coalesce(m."className", '')) LIKE ${`%${grupo.toUpperCase()}%`}` : Prisma.empty}
    ${material ? Prisma.sql`AND (m."materialCode" = ${material} OR m.description ILIKE ${`%${material}%`})` : Prisma.empty}`;
  const where = (from: string, to: string) => Prisma.sql`AND ${costRangeSql(from, to)} ${costScopeSql(scope)} ${filters}`;
  const filtered = !!(lado || grupo || material);
  const [sides, classes, materials, cars, prev, filteredDays] = await Promise.all([
    prisma.$queryRaw<{ side: MaintenanceCostSideKey; cost: number; n: number }[]>(Prisma.sql`/* custo:lados */ SELECT ${costSideSql} AS side, coalesce(sum(m."totalCost"), 0)::float AS cost, count(*)::int AS n ${COST_BASE} ${where(used.from, used.to)} GROUP BY 1`),
    prisma.$queryRaw<{ className: string | null; side: MaintenanceCostSideKey; cost: number }[]>(Prisma.sql`/* custo:grupos */ SELECT upper(trim(coalesce(m."className", ''))) AS "className", ${costSideSql} AS side, coalesce(sum(m."totalCost"), 0)::float AS cost ${COST_BASE} ${where(used.from, used.to)} GROUP BY 1, 2`),
    prisma.$queryRaw<{ code: string | null; description: string; cost: number; qty: number; total: number }[]>(Prisma.sql`/* custo:materiais */ SELECT m."materialCode" AS code, max(m.description) AS description, coalesce(sum(m."totalCost"), 0)::float AS cost, coalesce(sum(m.quantity), 0)::float AS qty, (count(*) OVER())::int AS total ${COST_BASE} ${where(used.from, used.to)} GROUP BY coalesce(m."materialCode", m.description), m."materialCode" ORDER BY cost DESC LIMIT 12`),
    vehicle
      ? Promise.resolve([] as { vehicleId: string; cost: number; total: number }[])
      : prisma.$queryRaw<{ vehicleId: string; cost: number; total: number }[]>(Prisma.sql`/* custo:carros */ SELECT r."vehicleId" AS "vehicleId", coalesce(sum(m."totalCost"), 0)::float AS cost, (count(*) OVER())::int AS total ${COST_BASE} ${where(used.from, used.to)} GROUP BY 1 ORDER BY cost DESC LIMIT 10`),
    filtered
      ? prisma.$queryRaw<{ cost: number }[]>(Prisma.sql`/* custo:anterior */ SELECT coalesce(sum(m."totalCost"), 0)::float AS cost ${COST_BASE} ${where(c.previousRange.from, c.previousRange.to)}`)
      : Promise.resolve([] as { cost: number }[]),
    // A evolução no MESMO filtro: o gráfico do cartão é da frota inteira e não segue lado, grupo nem material.
    filtered
      ? prisma.$queryRaw<{ d: string; cost: number }[]>(Prisma.sql`/* custo:evolucaoDoFiltro */ SELECT to_char(m."appliedAt" - interval '3 hours', 'YYYY-MM-DD') AS d, coalesce(sum(m."totalCost"), 0)::float AS cost ${COST_BASE} ${where(used.from, used.to)} GROUP BY 1`)
      : Promise.resolve([] as { d: string; cost: number }[]),
  ]);
  const filteredSeries = filtered
    ? c.series.map((p) => {
        const inPoint = (d: string) => (c.bucket === 'week' ? d >= p.from && d <= p.to : c.bucket === 'month' ? d.startsWith(p.key.slice(0, 7)) : d === p.key);
        return { ponto: c.bucket === 'week' ? `${fmtShort(p.from)} a ${fmtShort(p.to)}` : costPointLabel(p.key), valor: round(filteredDays.filter((r) => inPoint(r.d)).reduce((s, r) => s + Number(r.cost), 0), 2) };
      })
    : [];
  const filteredPeak = filteredSeries.reduce<{ ponto: string; valor: number } | null>((m, p) => (p.valor > (m?.valor ?? 0) ? p : m), null);
  const detailTotal = round(sides.reduce((s, r) => s + Number(r.cost), 0), 2);
  const names = await carNames(prisma, cars.map((r) => r.vehicleId));

  const byClass = new Map<string, { label: string; cost: number; sides: Partial<Record<MaintenanceCostSideKey, number>> }>();
  for (const r of classes) {
    const key = (r.className ?? '').replace(/\s+/g, ' ');
    const cur = byClass.get(key) ?? { label: costClassLabel(key), cost: 0, sides: {} };
    cur.cost += Number(r.cost);
    cur.sides[r.side] = (cur.sides[r.side] ?? 0) + Number(r.cost);
    byClass.set(key, cur);
  }
  const porGrupoDePeca = [...byClass.values()]
    .filter((x) => x.cost > 0)
    .sort((a, b) => b.cost - a.cost)
    .map((x) => ({ grupo: x.label, valor: reais(round(x.cost, 2)), parte: pct(x.cost, detailTotal), ...Object.fromEntries((Object.keys(SIDE_LABEL) as MaintenanceCostSideKey[]).filter((k) => (x.sides[k] ?? 0) > 0).map((k) => [SIDE_LABEL[k], reais(round(x.sides[k]!, 2))])) }));

  // Conferência: sem filtro de lado, grupo ou material, a soma do detalhe tem de ser o total do cartão.
  const closes = Math.abs(detailTotal - c.total) < 0.01;
  const prevFiltered = filtered ? round(Number(prev[0]?.cost ?? 0), 2) : null;

  const filtro = filtered ? { ...(i.lado ? { lado: SIDE_LABEL[lado!] } : {}), ...(grupo ? { grupoDePeca: grupo } : {}), ...(material ? { material } : {}) } : null;
  const out: Out = {
    ...head,
    ...(filtro
      ? {
          recorte: { ...head.recorte, filtro },
          // Com filtro, a resposta é o total do filtro: o número do cartão inteiro vai à parte, rotulado.
          totalDoFiltro: reais(detailTotal),
          totalDoFiltroNoPeriodoAnterior: { periodo: fmtRange(c.previousRange.from, c.previousRange.to), valor: reais(prevFiltered!), variacao: delta(detailTotal, prevFiltered!) },
          evolucaoDoFiltro: {
            granularidade: c.bucket === 'day' ? 'dia' : c.bucket === 'week' ? 'semana (segunda a domingo, recortada no período)' : 'mês',
            ...shown(filteredSeries.map((p) => ({ ponto: p.ponto, valor: reais(p.valor) })), 24),
            ...(filteredPeak ? { maiorValor: { ponto: filteredPeak.ponto, valor: reais(filteredPeak.valor) } } : {}),
          },
          atencao: 'Os campos "totalDoCartaoSemOFiltro", "ladosDoCartaoSemOFiltro" e "evolucaoDoCartaoSemOFiltro" são do recorte de frota inteiro, SEM o filtro de lado, grupo ou material: não os cite como se fossem do filtro.',
        }
      : {}),
    [filtro ? 'totalDoCartaoSemOFiltro' : 'total']: reais(c.total),
    totalDoPeriodoAnterior: { periodo: fmtRange(c.previousRange.from, c.previousRange.to), valor: reais(c.previous.total), variacao: delta(c.total, c.previous.total), ...(filtro ? { semOFiltro: true } : {}) },
    [filtro ? 'ladosDoCartaoSemOFiltro' : 'lados']: costSides(c),
    parteDaPreventiva: c.preventiveShare === null ? null : `${round(c.preventiveShare * 100, 1).toLocaleString('pt-BR')}%${c.shareDelta === null ? '' : ` (${c.shareDelta >= 0 ? '+' : '−'}${Math.abs(round(c.shareDelta, 1)).toLocaleString('pt-BR')} pontos contra o período anterior)`}`,
    custoPorKm: c.perKmThrough
      ? {
          calculadoAte: fmtDay(c.perKmThrough),
          kmRodados: Math.round(c.km),
          frase: `Custo por km calculado de ${fmtDay(used.from)} até ${fmtDay(c.perKmThrough)}. Não refaça a divisão: use o custo por km de cada lado.`,
          ...(c.perKmThrough < used.to
            ? { notaInterna: internalNote(`as peças de ${fmtDay(addDays(c.perKmThrough, 1))} a ${fmtDay(used.to)} estão no valor total e não no custo por km, que vai até o último dia com km. Não explique isso; se a diferença importar, diga só: "Custo por km até ${shortDay(c.perKmThrough)}."`) }
            : {}),
        }
      : 'Sem km no período: o custo por km não é calculado.',
    ...(c.topCorrective.length ? { ondeACorretivaMaisGasta: c.topCorrective.map((t) => ({ grupo: t.label, valor: reais(t.cost), parteDaCorretiva: `${round(t.share * 100, 1).toLocaleString('pt-BR')}%` })) } : {}),
    [filtro ? 'evolucaoDoCartaoSemOFiltro' : 'evolucao']: serie,
    detalhe: {
      ...(filtered
        ? {
            filtro,
            totalDoFiltro: reais(detailTotal),
            parteDoTotalDoCartao: pct(detailTotal, c.total),
            linhasDePeca: sides.reduce((s, r) => s + Number(r.n), 0),
            periodoAnterior: { periodo: fmtRange(c.previousRange.from, c.previousRange.to), valor: reais(prevFiltered!), variacao: delta(detailTotal, prevFiltered!) },
            ...(detailTotal === 0 ? { semDados: `${SEM_DADOS} neste filtro` } : {}),
          }
        : { conferencia: closes ? 'A soma do detalhe fecha com o total do cartão.' : `ATENÇÃO: a soma do detalhe (${reais(detailTotal)}) não fecha com o total do cartão (${reais(c.total)}). Cite o total do cartão e avise da diferença.` }),
      porGrupoDePeca: shown(porGrupoDePeca, 12),
      materiaisMaisCaros: { ...shown(materials.map((m) => ({ codigo: m.code, material: m.description, valor: reais(Number(m.cost)), quantidade: round(Number(m.qty), 2) })), 12), total: materials[0]?.total ?? 0, mostrando: (materials[0]?.total ?? 0) > materials.length ? `mostrando ${materials.length} de ${materials[0]!.total}` : `todos os ${materials.length}` },
      ...(vehicle ? {} : { carrosQueMaisGastaram: { ...shown(cars.map((r) => ({ carro: names.get(r.vehicleId) ?? '?', valor: reais(Number(r.cost)) })), 10), total: cars[0]?.total ?? 0, mostrando: (cars[0]?.total ?? 0) > cars.length ? `mostrando ${cars.length} de ${cars[0]!.total}` : `todos os ${cars.length}` } }),
    },
    foraDaBase,
  };

  if (i.compararPor && !vehicle) out.comparacao = await costCompare(deps, i.compararPor, { from: i.de, to: i.ate }, facets, now);
  return fitOutput(out);
}

/** O cartão do custo grupo a grupo da frota (lote, tecnologia, classe ou modelo): cada linha é uma chamada do mesmo serviço. */
async function costCompare(deps: FuelAndTripsDeps, by: CustoComparar, range: { from: string; to: string }, facets: readonly Facet[], now: Date) {
  const groups = new Map<string, { label: string; filter: Partial<MaintenanceCostQuery>; cars: number }>();
  for (const f of facets) {
    let key: string | null = null;
    let label = '';
    let filter: Partial<MaintenanceCostQuery> = {};
    if (by === 'lote' && f.lot) [key, label, filter] = [f.lot, f.lot, { lots: [f.lot] }];
    else if (by === 'tecnologia') [key, label, filter] = [f.technology, f.technology === 'DIESEL' ? 'Diesel' : 'Elétrico', { technologies: [f.technology as Energy] }];
    else if (by === 'classe' && f.vehicleClass) [key, label, filter] = [f.vehicleClass, f.vehicleClass, { classes: [f.vehicleClass] }];
    else if (by === 'modelo' && f.model) [key, label, filter] = [`${f.manufacturer ?? ''}::${f.model}`, `${f.manufacturer ?? ''} ${f.model}`.trim(), { makeModels: [{ manufacturer: f.manufacturer ?? '', model: f.model }] }];
    if (!key) continue;
    const cur = groups.get(key) ?? { label, filter, cars: 0 };
    cur.cars += 1;
    groups.set(key, cur);
  }
  // Os grupos com mais carros primeiro; o teto fica à vista.
  const MAX_GROUPS = 12;
  const all = [...groups.values()].sort((a, b) => b.cars - a.cars);
  const rows = await Promise.all(
    all.slice(0, MAX_GROUPS).map(async (g) => {
      const c = await deps.maintenanceCost.build({ ...range, ...g.filter } as MaintenanceCostQuery, now);
      const perKm = c.perKmThrough ? (c.preventive.perKm ?? 0) + (c.onCondition.perKm ?? 0) + (c.corrective.perKm ?? 0) : null;
      return { grupo: g.label, carros: g.cars, total: c.total, linha: { grupo: g.label, carros: g.cars, total: reais(c.total), Preventiva: reais(c.preventive.cost), Pneus: reais(c.onCondition.cost), Corretiva: reais(c.corrective.cost), custoPorKm: reaisPerKm(perKm), custoPorKmCorretiva: reaisPerKm(c.corrective.perKm) } };
    }),
  );
  return {
    por: by,
    ordem: 'do maior custo total para o menor',
    total: all.length,
    mostrando: all.length > rows.length ? `mostrando ${rows.length} de ${all.length} (os grupos com mais carros)` : `todos os ${all.length}`,
    itens: rows.sort((a, b) => b.total - a.total).map((r) => r.linha),
    nota: 'Cada linha é o cartão Custo de manutenção com o filtro do grupo, no mesmo período. Carro sem o campo no cadastro fica fora da comparação.',
  };
}

// =============================================================================================
// 4. viagens e 5. viagens_perdidas
// =============================================================================================

/** Ocorrências do CCO que a carga descarta por não serem manutenção (a mesma lista da integração). */
export const CCO_NOT_LOADED: string[] = Object.entries(CCO_DEFECT_VMRS)
  .filter(([, v]) => v === null)
  .map(([k]) => k);
export const NOT_LOADED_NOTE = `Ficam sem registro as ocorrências do CCO que não são manutenção: ${CCO_NOT_LOADED.join(', ')}. Sobre elas, diga que esse tipo de ocorrência (cite qual) não fica registrado aqui; nunca que não ocorreram nem que tiveram zero viagem perdida. As viagens que elas derrubaram estão dentro do total da planilha de viagens, sem a causa.`;
export const NOME_PLANILHA = 'Viagens perdidas da planilha de viagens (por linha, toda causa)';
export const NOME_CCO = 'Viagens perdidas apuradas pelo CCO (ocorrências de manutenção)';
export const DUAS_CONTAS =
  'O sistema tem DUAS contas de viagens perdidas, e elas não são a mesma medida. (1) Planilha de viagens por linha: viagens programadas que não foram realizadas, por qualquer causa (manutenção, falta de frota, colisão, trânsito, operação); é o número dos cartões Viagens perdidas e Viagens cumpridas do Dashboard e do quadro dos Indicadores. (2) Apuradas pelo CCO: as viagens perdidas anotadas em cada ocorrência de manutenção; é o número do cartão Viagens perdidas da Daily e do cartão do Dashboard quando filtrado por um carro. Diga sempre de qual das duas é o número.';

type TripsInput = { de: string; ate: string; linha?: string; limite?: number };
type LostInput = { de: string; ate: string; carro?: string; linha?: string };

/** O último dia com viagem programada até hoje: a mesma regra do "dados até" dos cartões de viagens. */
async function tripsThrough(prisma: PrismaService, today: string): Promise<{ first: string | null; last: string | null }> {
  const [last, first] = await Promise.all([
    prisma.lineTripDay.findFirst({ where: { date: { lt: utcDay(addDays(today, 1)) }, planned: { gt: 0 } }, orderBy: { date: 'desc' }, select: { date: true } }),
    prisma.lineTripDay.findFirst({ where: { planned: { gt: 0 } }, orderBy: { date: 'asc' }, select: { date: true } }),
  ]);
  return { first: first ? utcIso(first.date) : null, last: last ? utcIso(last.date) : null };
}

const lineBase = (code: string) => code.split('-')[0]!;

/**
 * As linhas da planilha de viagens que a referência nomeia. "8050-10" é a linha exata; "8050"
 * pega todas as variações (8050-10, 8050-21). As fichas e o km por linha gravam a linha com ou
 * sem o sufixo, então lá valem a linha exata e a base dela.
 */
async function resolveLine(prisma: PrismaService, ref: string): Promise<{ tripLines: string[]; eventLines: string[] } | { erro: string }> {
  const want = ref.trim().toUpperCase().replace(/\s+/g, '');
  const base = lineBase(want);
  const rows: { line: string }[] = await prisma.lineTripDay.findMany({ where: { OR: [{ line: { equals: want, mode: 'insensitive' } }, { line: { startsWith: `${base}-`, mode: 'insensitive' } }, { line: { equals: base, mode: 'insensitive' } }] }, select: { line: true }, distinct: ['line'] });
  const all = rows.map((r) => r.line).sort();
  const exact = all.filter((l) => l.toUpperCase() === want);
  const tripLines = exact.length ? exact : want.includes('-') ? [] : all;
  if (!tripLines.length) return { erro: `Linha "${ref}" não existe na planilha de viagens.${all.length ? ` Parecidas: ${all.join(', ')}.` : ''} Informe o código como a tela mostra (ex.: 8050-10).` };
  return { tripLines, eventLines: [...new Set([...tripLines, ...tripLines.map(lineBase)])] };
}

type TripSum = { planned: number; monitored: number; lost: number };
const tripTotals = (t: TripSum) => ({ programadas: t.planned, realizadasMonitoradas: t.monitored, perdidas: t.lost, cumprimentoPct: tripsDonePct(t.planned, t.lost) });
const sumOf = (r: { _sum: { planned: number | null; monitored?: number | null; lost: number | null } }): TripSum => ({ planned: r._sum.planned ?? 0, monitored: r._sum.monitored ?? 0, lost: r._sum.lost ?? 0 });

async function trips(deps: FuelAndTripsDeps, i: TripsInput): Promise<Out> {
  const { prisma } = deps;
  const win = clipToToday(deps, i.de, i.ate);
  if ('erro' in win) return win;
  const line = i.linha ? await resolveLine(prisma, i.linha) : null;
  if (line && 'erro' in line) return line;
  const through = await tripsThrough(prisma, win.today);
  const cobertura = { planilhaDeViagensDe: through.first ? fmtDay(through.first) : null, planilhaDeViagensAte: through.last ? fmtDay(through.last) : null, origem: 'planilha de viagens por linha (a conta dos cartões Viagens perdidas e Viagens cumpridas e do quadro dos Indicadores)' };
  const to = through.last && through.last < win.to ? through.last : win.to;
  const recorte = {
    periodoPedido: fmtRange(i.de, i.ate),
    ...(line ? { linha: line.tripLines.join(', ') } : { linhas: 'todas' }),
  };
  if (!through.last) return { ...recorte, semDados: SEM_DADOS, cobertura, notaInterna: internalNote('não há viagem em data nenhuma, então não há data a citar: ao usuário, só "Sem dados para este período". Não trate como zero viagem nem como zero perda.') };
  if (through.last < win.from) return { ...recorte, semDados: SEM_DADOS, cobertura, fraseParaOUsuario: `Sem dados para este período. Viagens atualizadas até ${fmtDay(through.last).slice(0, 5)}.`, notaInterna: AFTER_LAST_DAY_NOTE };

  const where = { date: { gte: utcDay(win.from), lte: utcDay(to) }, ...(line ? { line: { in: line.tripLines } } : {}) };
  const sums = { planned: true, monitored: true, lost: true } as const;
  const [byDate, byLine, byDirection] = await Promise.all([
    prisma.lineTripDay.groupBy({ by: ['date'], where, _sum: sums }),
    prisma.lineTripDay.groupBy({ by: ['line'], where, _sum: sums }),
    line ? prisma.lineTripDay.groupBy({ by: ['line', 'direction'], where, _sum: sums }) : Promise.resolve([]),
  ]);
  const days = (byDate as { date: Date; _sum: TripSum }[]).map((r) => ({ date: utcIso(r.date), ...sumOf(r) })).filter((d) => d.planned > 0).sort((a, b) => a.date.localeCompare(b.date));
  const total = days.reduce<TripSum>((s, d) => ({ planned: s.planned + d.planned, monitored: s.monitored + d.monitored, lost: s.lost + d.lost }), { planned: 0, monitored: 0, lost: 0 });
  const head = {
    ...recorte,
    periodoUsado: fmtRange(win.from, to),
    ...(to < win.to ? { dadosAte: fmtDay(to), fraseParaOUsuario: `Viagens atualizadas até ${fmtDay(to).slice(0, 5)}.`, avisoPeriodo: internalNote('os totais valem até "dadosAte"; depois desse dia não há número de viagens: não trate como zero e não explique o corte.') } : {}),
    cobertura,
    diasComDado: `${days.length} de ${spanDays(win.from, to)} dias do período usado`,
  };
  if (total.planned === 0) return { ...head, semDados: SEM_DADOS };

  const dayRow = (d: (typeof days)[number]) => ({ dia: `${fmtShort(d.date)} ${weekdayOf(d.date)}`, ...(holidayName(d.date) ? { feriado: holidayName(d.date) } : {}), programadas: d.planned, perdidas: d.lost, cumprimentoPct: tripsDonePct(d.planned, d.lost) });
  const worstDays = [...days].sort((a, b) => b.lost - a.lost || a.date.localeCompare(b.date)).slice(0, 5).map((d) => ({ ...dayRow(d), dia: `${fmtDay(d.date)} ${weekdayOf(d.date)}` }));
  let serie: Out;
  if (spanDays(win.from, to) <= DAILY_MAX_DAYS) serie = { granularidade: 'dia', ...shown(days.map(dayRow), DAILY_MAX_DAYS) };
  else {
    const months = new Map<string, TripSum & { dias: number }>();
    for (const d of days) {
      const m = months.get(d.date.slice(0, 7)) ?? { planned: 0, monitored: 0, lost: 0, dias: 0 };
      months.set(d.date.slice(0, 7), { planned: m.planned + d.planned, monitored: m.monitored + d.monitored, lost: m.lost + d.lost, dias: m.dias + 1 });
    }
    serie = { granularidade: `mês (período acima de ${DAILY_MAX_DAYS} dias; peça um período menor para ver dia a dia)`, ...shown([...months.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, m]) => ({ mes: fmtMonth(k), diasComDado: m.dias, programadas: m.planned, perdidas: m.lost, cumprimentoPct: tripsDonePct(m.planned, m.lost) })), 24) };
  }
  const lines = (byLine as { line: string; _sum: TripSum }[])
    .map((r) => ({ linha: r.line, ...sumOf(r) }))
    .filter((l) => l.planned > 0)
    .sort((a, b) => b.lost - a.lost || a.linha.localeCompare(b.linha))
    .map((l) => ({ linha: l.linha, programadas: l.planned, perdidas: l.lost, cumprimentoPct: tripsDonePct(l.planned, l.lost) }));

  const out: Out = {
    ...head,
    totais: tripTotals(total),
    nomeDaMedida: NOME_PLANILHA,
    diasComMaisViagensPerdidas: worstDays,
    porPeriodo: serie,
  };
  const evRange = { gte: localStart(win.from), lt: localStart(addDays(to, 1)) };

  if (!line) {
    out.porLinha = { ordem: 'da linha com mais viagens perdidas para a com menos', ...shown(lines, Math.min(80, i.limite ?? 15)) };
  } else {
    out.porSentido = (byDirection as { line: string; direction: string; _sum: TripSum }[])
      .map((r) => ({ linha: r.line, sentido: r.direction, ...tripTotals(sumOf(r)) }))
      .sort((a, b) => a.linha.localeCompare(b.linha) || a.sentido.localeCompare(b.sentido));
    if (line.tripLines.length > 1) out.porLinha = shown(lines, 20);
    // Carros que rodaram na linha (km por linha) e as quebras anotadas nela.
    const [carDays, events] = await Promise.all([
      prisma.vehicleLineDay.groupBy({ by: ['vehicleId'], where: { line: { in: line.eventLines }, date: { gte: utcDay(win.from), lte: utcDay(to) }, OR: [{ kmInLine: { gt: 0 } }, { trips: { gt: 0 } }] }, _sum: { trips: true, kmInLine: true }, _count: { _all: true } }),
      prisma.failureEvent.findMany({ where: { lineCode: { in: line.eventLines }, reportedAt: evRange }, select: { vehicleId: true, reportedAt: true, isUnscheduledReturn: true, lostTrips: true, ccoDefect: true, fichaKind: true }, orderBy: { reportedAt: 'desc' } }),
    ]);
    const cd = carDays as { vehicleId: string; _sum: { trips: number | null; kmInLine: unknown }; _count: { _all: number } }[];
    const ev = events as { vehicleId: string; reportedAt: Date; isUnscheduledReturn: boolean; lostTrips: number | null; ccoDefect: string | null; fichaKind: string | null }[];
    const names = await carNames(prisma, [...cd.map((c) => c.vehicleId), ...ev.map((e) => e.vehicleId)]);
    out.carrosQueRodaramNaLinha = {
      ordem: 'os que mais rodaram na linha (km em linha)',
      ...shown(cd.sort((a, b) => Number(b._sum.kmInLine ?? 0) - Number(a._sum.kmInLine ?? 0)).map((c) => ({ carro: names.get(c.vehicleId) ?? '?', dias: c._count._all, kmEmLinha: Math.round(Number(c._sum.kmInLine ?? 0)), ...((c._sum.trips ?? 0) > 0 ? { viagens: c._sum.trips } : {}) })), 12),
    };
    const breakdowns = ev.filter((e) => e.isUnscheduledReturn);
    const byDefect = new Map<string, { n: number; lost: number }>();
    for (const e of ev) {
      const k = e.ccoDefect ?? 'Sem defeito informado';
      const cur = byDefect.get(k) ?? { n: 0, lost: 0 };
      byDefect.set(k, { n: cur.n + 1, lost: cur.lost + (e.lostTrips ?? 0) });
    }
    out.ocorrenciasDeManutencaoNaLinha = {
      linhasConsideradas: line.eventLines.join(', '),
      ocorrencias: ev.length,
      quebras: breakdowns.length,
      viagensPerdidasApuradasPeloCCO: ev.reduce((s, e) => s + (e.lostTrips ?? 0), 0),
      porDefeito: shown([...byDefect.entries()].sort((a, b) => b[1].lost - a[1].lost || b[1].n - a[1].n).map(([defeito, v]) => ({ defeito, ocorrencias: v.n, viagensPerdidasCCO: v.lost })), 8),
      ultimasQuebras: shown(breakdowns.map((e) => ({ quando: fmtTime(e.reportedAt), carro: names.get(e.vehicleId) ?? '?', ficha: e.fichaKind, defeito: e.ccoDefect, viagensPerdidasCCO: e.lostTrips ?? 0 })), 8),
      nota: 'As fichas gravam a linha com ou sem o sufixo (8050 ou 8050-10): entram as duas formas.',
    };
  }

  // Um dia só: o dia aberto do quadro dos Indicadores (quebras do dia e frota coberta).
  if (win.from === to && deps.board && !line) {
    const d = await deps.board.day(to).catch(() => null);
    if (d) {
      const names = await carNames(prisma, d.failures.map((f) => f.vehicleId));
      out.diaAberto = {
        origem: 'quadro dos Indicadores, dia aberto',
        ...(d.holiday ? { feriado: d.holiday } : {}),
        frota: { carrosQueRodaram: d.fleet.vehicles, tabelasCobertas: d.fleet.covered, programadoEstimado: d.fleet.programmed, cumprimentoDeFrotaPct: d.fleet.pct, nota: 'O programado de frota é estimado pelo sistema.' },
        quebrasDoDia: shown(d.failures.map((f) => ({ hora: fmtTime(new Date(f.reportedAt)).slice(6), carro: names.get(f.vehicleId) ?? f.vehicleCode, linha: f.line, ficha: f.fichaKind, defeito: f.defect })), 30),
      };
    }
  }

  // A outra conta, no mesmo período, com o nome dela.
  const cco = await prisma.failureEvent.aggregate({ where: { reportedAt: evRange, lostTrips: { gt: 0 }, ...(line ? { lineCode: { in: line.eventLines } } : {}) }, _sum: { lostTrips: true }, _count: { _all: true } });
  out.outraConta = { nome: NOME_CCO, total: cco._sum.lostTrips ?? 0, ocorrenciasComPerda: cco._count._all, nota: 'É outra medida (a da Daily): só as viagens perdidas anotadas pelo CCO em ocorrência de manutenção. Para abrir por defeito, grupo e carro, use viagens_perdidas.' };
  out.naoCarregado = NOT_LOADED_NOTE;
  return fitOutput(out);
}

async function lostTrips(deps: FuelAndTripsDeps, i: LostInput): Promise<Out> {
  const { prisma } = deps;
  const win = clipToToday(deps, i.de, i.ate);
  if ('erro' in win) return win;
  const now = (deps.now ?? (() => new Date()))();
  const vehicle = i.carro ? await resolveVehicleRef(prisma, i.carro) : null;
  if (i.carro && !vehicle) return carNotFound(i.carro);
  const line = i.linha ? await resolveLine(prisma, i.linha) : null;
  if (line && 'erro' in line) return line;

  const evWhere = { ...(vehicle ? { vehicleId: vehicle.id } : {}), ...(line ? { lineCode: { in: line.eventLines } } : {}) };
  const [through, lastEvent] = await Promise.all([
    tripsThrough(prisma, win.today),
    // Até que dia há ocorrência do CCO carregada (a fonte das viagens perdidas apuradas), no mesmo recorte.
    prisma.failureEvent.findFirst({ where: { ...evWhere, ccoGroup: { not: null }, reportedAt: { lt: localStart(addDays(win.today, 1)) } }, orderBy: { reportedAt: 'desc' }, select: { reportedAt: true } }),
  ]);
  const eventsThrough = lastEvent ? isoDay(lastEvent.reportedAt) : null;
  const sheetTo = through.last && through.last < win.to ? through.last : win.to;
  const evRange = { gte: localStart(win.from), lt: localStart(addDays(win.to, 1)) };

  const [sheet, events] = await Promise.all([
    vehicle || !through.last || through.last < win.from
      ? Promise.resolve(null)
      : prisma.lineTripDay.aggregate({ where: { date: { gte: utcDay(win.from), lte: utcDay(sheetTo) }, ...(line ? { line: { in: line.tripLines } } : {}) }, _sum: { planned: true, monitored: true, lost: true } }),
    prisma.failureEvent.findMany({ where: { ...evWhere, reportedAt: evRange, lostTrips: { gt: 0 } }, select: { vehicleId: true, reportedAt: true, lostTrips: true, ccoDefect: true, ccoGroup: true, lineCode: true, isUnscheduledReturn: true } }),
  ]);
  const ev = events as { vehicleId: string; reportedAt: Date; lostTrips: number; ccoDefect: string | null; ccoGroup: string | null; lineCode: string | null; isUnscheduledReturn: boolean }[];
  const ccoTotal = ev.reduce((s, e) => s + e.lostTrips, 0);
  const sheetSum = sheet ? sumOf(sheet as { _sum: TripSum }) : null;

  const planilha = vehicle
    ? { nome: NOME_PLANILHA, valor: null, aviso: 'Esta conta é por linha: não existe por carro. Para um carro vale só a conta do CCO.' }
    : !sheetSum || sheetSum.planned === 0
      ? { nome: NOME_PLANILHA, semDados: SEM_DADOS, dadosAte: through.last ? fmtDay(through.last) : null }
      : {
          nome: NOME_PLANILHA,
          total: sheetSum.lost,
          programadas: sheetSum.planned,
          perdidasPct: pct(sheetSum.lost, sheetSum.planned),
          cumprimentoPct: tripsDonePct(sheetSum.planned, sheetSum.lost),
          periodoUsado: fmtRange(win.from, sheetTo),
          dadosAte: fmtDay(through.last!),
          ...(sheetTo < win.to ? { dadosAte: fmtDay(sheetTo), fraseParaOUsuario: `Viagens atualizadas até ${fmtDay(sheetTo).slice(0, 5)}.`, avisoPeriodo: internalNote('este total vale até "dadosAte" e cobre menos dias que o pedido; não explique o corte.') } : {}),
          ondeAparece: 'cartões Viagens perdidas e Viagens cumpridas do Dashboard (frota) e quadro dos Indicadores',
        };

  const tally = <K extends string>(keyOf: (e: (typeof ev)[number]) => K) => {
    const m = new Map<K, { n: number; lost: number }>();
    for (const e of ev) {
      const cur = m.get(keyOf(e)) ?? { n: 0, lost: 0 };
      m.set(keyOf(e), { n: cur.n + 1, lost: cur.lost + e.lostTrips });
    }
    return [...m.entries()].sort((a, b) => b[1].lost - a[1].lost || String(a[0]).localeCompare(String(b[0])));
  };
  const names = await carNames(prisma, ev.map((e) => e.vehicleId));
  const daysSpan = spanDays(win.from, win.to);
  const cco: Out = {
    nome: NOME_CCO,
    total: ccoTotal,
    ocorrenciasComPerda: ev.length,
    periodoUsado: fmtRange(win.from, win.to),
    dadosAte: eventsThrough ? fmtDay(eventsThrough) : null,
    ...(eventsThrough && eventsThrough < win.to ? { fraseParaOUsuario: `Ocorrências do CCO atualizadas até ${fmtDay(eventsThrough).slice(0, 5)}.`, avisoPeriodo: internalNote(`a última ocorrência do CCO${vehicle ? ' deste carro' : line ? ' desta linha' : ''} é de ${fmtDay(eventsThrough)}; depois desse dia não há número: não trate como zero perda.`) } : {}),
    ondeAparece: 'cartão Viagens perdidas da Daily e cartão Viagens perdidas do Dashboard quando filtrado por um carro',
  };
  if (!ev.length) cco.semDados = eventsThrough && eventsThrough >= win.from ? 'Nenhuma ocorrência de manutenção com viagem perdida anotada pelo CCO no período.' : SEM_DADOS;
  else {
    const quebra = ev.filter((e) => e.isUnscheduledReturn);
    cco.deQuebras = { viagens: quebra.reduce((s, e) => s + e.lostTrips, 0), ocorrencias: quebra.length, nota: 'ocorrências que contam como quebra no MKBF' };
    cco.deOcorrenciasSemQuebra = { viagens: ccoTotal - (cco.deQuebras as { viagens: number }).viagens, ocorrencias: ev.length - quebra.length };
    cco.porDefeitoDoCCO = shown(tally((e) => e.ccoDefect ?? 'Sem defeito informado').map(([defeito, v]) => ({ defeito, viagens: v.lost, ocorrencias: v.n, parte: pct(v.lost, ccoTotal) })), 12);
    cco.porGrupoDoCCO = tally((e) => e.ccoGroup ?? '-').map(([grupo, v]) => ({ grupo, ...(CCO_GROUPS[grupo] ? { nome: CCO_GROUPS[grupo]!.label } : {}), viagens: v.lost, ocorrencias: v.n }));
    if (!line || line.eventLines.length > 1) cco.porLinha = shown(tally((e) => e.lineCode ?? 'Sem linha informada').map(([linha, v]) => ({ linha, viagens: v.lost, ocorrencias: v.n })), 12);
    if (!vehicle) cco.porCarro = shown(tally((e) => e.vehicleId).map(([id, v]) => ({ carro: names.get(id) ?? '?', viagens: v.lost, ocorrencias: v.n })), 10);
    const byDay = tally((e) => isoDay(e.reportedAt));
    cco.diasComMaisPerda = byDay.slice(0, 5).map(([d, v]) => ({ dia: `${fmtDay(d)} ${weekdayOf(d)}`, viagens: v.lost, ocorrencias: v.n }));
    if (daysSpan <= DAILY_MAX_DAYS) cco.porDia = shown([...byDay].sort((a, b) => a[0].localeCompare(b[0])).map(([d, v]) => ({ dia: `${fmtShort(d)} ${weekdayOf(d)}`, viagens: v.lost, ocorrencias: v.n })), DAILY_MAX_DAYS);
  }

  const out: Out = {
    periodoPedido: fmtRange(i.de, i.ate),
    recorte: { ...(vehicle ? { carro: carName(vehicle) } : {}), ...(line ? { linha: line.tripLines.join(', '), linhasNasOcorrencias: line.eventLines.join(', ') } : {}), ...(!vehicle && !line ? { frota: 'inteira' } : {}) },
    duasContas: DUAS_CONTAS,
    contaDaPlanilhaDeViagens: planilha,
    contaDoCCO: cco,
  };
  // A parcela sem ocorrência ligada só existe quando as duas contas cobrem os mesmos dias.
  if (sheetSum && sheetSum.planned > 0 && sheetTo === win.to && eventsThrough !== null && eventsThrough >= win.to) {
    const rest = sheetSum.lost - ccoTotal;
    out.semOcorrenciaDeManutencaoLigada =
      rest >= 0
        ? { viagens: rest, parteDaPlanilha: pct(rest, sheetSum.lost), nota: 'Total da planilha menos o apurado pelo CCO. São viagens perdidas sem ocorrência de manutenção ligada: a causa não está no sistema (pode ser falta de frota, colisão, trânsito, operação). É uma diferença entre duas medidas, não uma apuração.' }
        : { aviso: 'O apurado pelo CCO é maior que o total da planilha de viagens neste período: as duas medidas não se subtraem aqui.' };
  } else if (!vehicle) {
    out.semOcorrenciaDeManutencaoLigada = { aviso: 'Não calculado: as duas contas não cobrem os mesmos dias neste período (veja "dadosAte" de cada uma).' };
  }
  // O cartão da Daily, com as mesmas janelas dele.
  if (!vehicle && !line) {
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const sum = (where: Prisma.FailureEventWhereInput) => prisma.failureEvent.aggregate({ where, _sum: { lostTrips: true } }).then((r: { _sum: { lostTrips: number | null } }) => r._sum.lostTrips ?? 0);
    const [y, d7, d30] = await Promise.all([
      sum({ reportedAt: { gte: new Date(startToday.getTime() - DAY_MS), lt: startToday } }),
      sum({ reportedAt: { gte: new Date(now.getTime() - 7 * DAY_MS) } }),
      sum({ reportedAt: { gte: new Date(now.getTime() - 30 * DAY_MS) } }),
    ]);
    const yesterday = addDays(win.today, -1);
    out.cartaoDaDaily =
      d30 > 0
        ? {
            ontem: y,
            ultimos7Dias: d7,
            ultimos30Dias: d30,
            medida: NOME_CCO,
            ocorrenciasDoCCOAte: eventsThrough ? fmtDay(eventsThrough) : null,
            ...(eventsThrough && eventsThrough < yesterday ? { fraseParaOUsuario: `Ocorrências do CCO atualizadas até ${fmtDay(eventsThrough).slice(0, 5)}.`, aviso: internalNote('o cartão mostra "ontem" (e os dias depois de "ocorrenciasDoCCOAte") sem perda por falta de dado, não porque não houve perda: não afirme que não houve viagem perdida nesses dias.') } : {}),
            nota: 'As mesmas janelas do cartão Viagens perdidas da Daily (ontem, 7 e 30 dias corridos até agora).',
          }
        : { aviso: 'Sem viagem perdida apurada pelo CCO nos últimos 30 dias: nesse caso a Daily mostra no lugar uma estimativa pelas janelas de reposição vencidas, que esta ferramenta não calcula.' };
  }
  out.naoCarregado = NOT_LOADED_NOTE;
  return fitOutput(out);
}

// =============================================================================================
// Declaração
// =============================================================================================

const labelRange = (i: Record<string, unknown>) => {
  const de = String(i.de ?? '');
  const ate = String(i.ate ?? '');
  return ISO_DAY.test(de) && ISO_DAY.test(ate) ? ` de ${de === ate ? fmtShort(de) : `${fmtShort(de)} a ${fmtShort(ate)}`}` : '';
};
const periodProps = { de: { type: 'string', description: 'Início, AAAA-MM-DD' }, ate: { type: 'string', description: 'Fim, AAAA-MM-DD (inclusive)' } } as const;
const energySchema = techUpperInput;

export function buildFuelAndTripsTools(deps: FuelAndTripsDeps): IaToolDef[] {
  return [
    {
      name: 'abastecimentos_app',
      description:
        'Abastecimentos registrados pelo APLICATIVO de abastecimento na bomba (tela Consumo › Abastecimentos do aplicativo): num período, o total de registros, litros e carros (os números da tela), por dia, por carro e por pessoa que abasteceu, e a lista dos registros com hora, carro, pessoa, litros, hodômetro e a leitura da bomba no início e no fim. Mostra o que foi DIGITADO no lugar da leitura da foto (número do carro, hodômetro, leitura do início, leitura do fim) e o que a foto tinha lido. Traz também os turnos da bomba com divergência, quando existem (aplicativo antigo). Filtros: carro, abastecedor (parte do nome) e soDigitados. A saída diz até que dia há registro do aplicativo e "mostrando N de M". QUANDO USAR: "quantos abastecimentos ontem e quantos litros", "quem abasteceu o 81759 e com que hodômetro", "quantos tiveram valor digitado em vez da foto", "teve divergência na bomba". Sem registro no período responde "Sem dados para este período": antes do aplicativo o consumo vinha só da planilha (use consumo_por_dia).',
      schema: z.object({ de: day, ate: day, carro: carRefInput.optional(), abastecedor: z.string().trim().min(2).max(60).optional(), soDigitados: z.boolean().optional(), limite: z.number().int().min(1).max(FUEL_LIST_MAX).optional() }),
      inputSchema: {
        type: 'object',
        properties: {
          ...periodProps,
          carro: carRefJsonSchema,
          abastecedor: { type: 'string', description: 'Parte do nome de quem abasteceu' },
          soDigitados: { type: 'boolean', description: 'true = só os registros com algum valor digitado no lugar da leitura da foto' },
          limite: { type: 'integer', description: `Quantos registros listar (padrão ${FUEL_LIST_DEFAULT}, até ${FUEL_LIST_MAX}); os totais valem para todos` },
        },
        required: ['de', 'ate'],
        additionalProperties: false,
      },
      label: (i) => `Abastecimentos do aplicativo${i.carro ? ` do carro ${String(i.carro)}` : ''}${labelRange(i)}`,
      run: (i) => fuelApp(deps, i as unknown as FuelInput),
    },
    {
      name: 'consumo_por_dia',
      description:
        'Consumo de diesel (km/l) ou de energia (kWh/km) com a série POR DIA e a ORIGEM de cada dia: "Aplicativo" (aplicativo de abastecimento) ou "Planilha" (lançamento de consumo, o nome que a tela mostra), e quantos carros de cada origem quando o dia tem as duas. São os números da tela Consumo: totais do período e do período anterior, por grupo de carros comparáveis, pior e melhor dia, carros ordenados (piores = mais gastam acima do grupo, melhores, mais_consumo) e as listas de qualidade do dado (dias sem lançamento, odômetro parado, carros que rodaram sem registro, consumo sem km). No ranking de piores e melhores só entram carros comparáveis: quem tem poucos dias de registro fica fora, como na tela. Com "carro" devolve o dia a dia daquele carro com a origem de cada dia, a posição no grupo e os trechos de odômetro parado. Com "lote" (E8, AR9) devolve os totais e os carros do lote. Período acima de 62 dias sai mês a mês; máximo de 400 dias. A saída diz até que dia o consumo está atualizado e "mostrando N de M". QUANDO USAR: "em que dia a frota rendeu pior", "o consumo de dezembro veio do aplicativo ou da planilha", "quanto o 81759 abasteceu no dia 15", "quais carros estão com odômetro parado", "os 10 mais econômicos", "km/l do lote E8".',
      schema: z.object({ de: day, ate: day, energia: energySchema.optional(), carro: carRefInput.optional(), lote: lotTextInput.optional(), ordem: z.enum(CONSUMO_ORDENS).optional(), limite: z.number().int().min(1).max(40).optional() }),
      inputSchema: {
        type: 'object',
        properties: {
          ...periodProps,
          energia: { type: 'string', enum: ['diesel', 'eletrico'], description: 'diesel (padrão) ou eletrico. Com "carro", vale a tecnologia do carro.' },
          carro: carRefJsonSchema,
          lote: { type: 'string', description: 'Lote da frota: E8 ou AR9' },
          ordem: { type: 'string', enum: [...CONSUMO_ORDENS], description: 'Ordem da lista de carros: piores (padrão), melhores ou mais_consumo' },
          limite: { type: 'integer', description: 'Quantos carros listar (padrão 10, até 40)' },
        },
        required: ['de', 'ate'],
        additionalProperties: false,
      },
      label: (i) => `Consumo por dia${i.carro ? ` do carro ${String(i.carro)}` : i.energia === 'EBUS' ? ' dos elétricos' : ' do diesel'}${i.lote ? ` (lote ${String(i.lote)})` : ''}${labelRange(i)}`,
      run: (i) => consumptionByDay(deps, i as unknown as ConsumoInput),
    },
    {
      name: 'custo_pecas',
      description:
        'Custo e consumo de PEÇAS com UMA base só, a do cartão Custo de manutenção do Dashboard: total do período e os três lados com os nomes da tela (Preventiva, Pneus, Corretiva), a parte de cada um, os valores do período anterior e a variação em reais, o custo por km de cada lado com o dia até onde ele foi calculado (o último dia com km), a evolução por dia, semana ou mês, onde a corretiva mais gasta e, pela mesma base, os grupos de peça, os materiais mais caros (com a quantidade) e os carros que mais gastaram. Recortes: carro, lote, tecnologia, classe, modelo; filtros do detalhe: lado (preventiva, pneus, corretiva), grupo de peça (ex.: FREIO) e material (código ou parte do nome). Com "compararPor" (lote, tecnologia, classe, modelo) devolve o custo e o custo por km grupo a grupo. Diz à parte quanto ficou FORA da base (peças sem ficha e peças de veículos de apoio) e até que dia há peça aplicada. Só peças: o custo de mão de obra em reais não é calculado (as horas e os mecânicos de cada serviço estão em equipe_tecnica com foco producao). QUANDO USAR: QUALQUER total em reais de peça ou de manutenção: "quanto gastamos em peças em novembro", "quanto o 81759 gastou", "a corretiva subiu contra o mês passado", "em que semana a corretiva subiu", "qual modelo tem o maior custo por km", "quanto gastamos de lona de freio". Para o saldo do almoxarifado e o risco de faltar, use almoxarifado e consumo_pecas.',
      schema: z.object({
        de: day,
        ate: day,
        carro: carRefInput.optional(),
        lote: lotTextInput.optional(),
        tecnologia: energySchema.optional(),
        classe: z.string().trim().min(2).max(40).optional(),
        modelo: z.string().trim().min(2).max(60).optional(),
        lado: z.enum(CUSTO_LADOS).optional(),
        grupo: z.string().trim().min(2).max(60).optional(),
        material: z.string().trim().min(2).max(80).optional(),
        compararPor: z.enum(CUSTO_COMPARAR).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          ...periodProps,
          carro: carRefJsonSchema,
          lote: { type: 'string', description: 'Lote da frota: E8 ou AR9' },
          tecnologia: techJsonSchema,
          classe: { type: 'string', description: 'Classe do carro, como no cadastro ou por extenso (ex.: PADRON_15M ou "Padron 15 m")' },
          modelo: { type: 'string', description: 'Modelo do carro; parte do nome serve' },
          lado: { type: 'string', enum: [...CUSTO_LADOS], description: 'Filtra o detalhe por um lado: preventiva, pneus ou corretiva' },
          grupo: { type: 'string', description: 'Grupo de peça (ex.: FREIO, SUSPENSAO, FUNILARIA); parte do nome serve' },
          material: { type: 'string', description: 'Código do material ou parte da descrição (ex.: LONA DE FREIO)' },
          compararPor: { type: 'string', enum: [...CUSTO_COMPARAR], description: 'Acrescenta o custo grupo a grupo da frota: lote, tecnologia, classe ou modelo' },
        },
        required: ['de', 'ate'],
        additionalProperties: false,
      },
      label: (i) => `Custo de peças${i.material ? ` (${String(i.material)})` : i.grupo ? ` (${String(i.grupo)})` : ''}${i.carro ? ` do carro ${String(i.carro)}` : ''}${labelRange(i)}`,
      run: (i) => partsCost(deps, i as unknown as CustoInput),
    },
    {
      name: 'viagens',
      description:
        'Viagens programadas, realizadas e perdidas da planilha de viagens por linha, em QUALQUER intervalo de datas: total e cumprimento (os números dos cartões Viagens perdidas e Viagens cumpridas do Dashboard e do quadro dos Indicadores), a série dia a dia com dia da semana e feriado (mês a mês acima de 62 dias), os dias com mais viagens perdidas e TODAS as linhas ordenadas pelas perdidas (com "mostrando N de M"; "limite" até 80). Com "linha" (ex.: 8050-10; "8050" pega as variações) devolve a linha por dia e por sentido, os carros que rodaram nela e as ocorrências de manutenção anotadas nela. Com um dia só (de = ate) devolve também o dia aberto do quadro: as quebras do dia com carro, linha, tipo de ficha e defeito. A saída diz até que dia a planilha de viagens chegou e encurta o período quando ela parou antes. Traz também, com o nome próprio, o total da OUTRA conta (viagens perdidas apuradas pelo CCO) e o aviso do que fica sem registro (colisão, vandalismo, falta de frota). QUANDO USAR: "em que dias perdemos mais viagens", "como foi a linha 8050-10 na semana passada", "o que aconteceu no dia 15/12", "quais linhas perdem mais viagem". Para abrir as perdas por defeito, grupo do CCO e carro, use viagens_perdidas.',
      schema: z.object({ de: day, ate: day, linha: z.string().trim().min(2).max(16).optional(), limite: z.number().int().min(1).max(80).optional() }),
      inputSchema: {
        type: 'object',
        properties: {
          ...periodProps,
          linha: { type: 'string', description: 'Código da linha como a tela mostra (ex.: 8050-10); sem o sufixo (8050) pega todas as variações' },
          limite: { type: 'integer', description: 'Quantas linhas listar (padrão 15, até 80)' },
        },
        required: ['de', 'ate'],
        additionalProperties: false,
      },
      label: (i) => `Viagens${i.linha ? ` da linha ${String(i.linha)}` : ' por linha e por dia'}${labelRange(i)}`,
      run: (i) => trips(deps, i as unknown as TripsInput),
    },
    {
      name: 'viagens_perdidas',
      description:
        'As DUAS contas de viagens perdidas do sistema, lado a lado e cada uma com o nome certo: (1) "Viagens perdidas da planilha de viagens": programadas não realizadas por linha, por QUALQUER causa (cartões Viagens perdidas e Viagens cumpridas do Dashboard, quadro dos Indicadores); (2) "Viagens perdidas apuradas pelo CCO": as anotadas em cada ocorrência de manutenção (cartão da Daily e cartão do Dashboard filtrado por um carro). Abre a conta do CCO por defeito, por grupo do CCO (SOS, RAM, TRO, PAM, FRO, SUB), por linha, por carro e por dia, separa o que veio de quebra, e dá a diferença entre as duas como "sem ocorrência de manutenção ligada" quando as duas cobrem os mesmos dias. Traz o cartão da Daily (ontem, 7 e 30 dias) e até que dia cada conta está atualizada. AVISA o que fica sem registro: colisão, vandalismo, falta de frota, atraso por falta de frota e carro lacrado ou suspenso; sobre eles a resposta é "colisão, vandalismo e falta de frota não ficam registrados aqui", nunca "não ocorreu". Filtros: carro (só a conta do CCO existe por carro) e linha. QUANDO USAR: "por que perdemos tantas viagens ontem", "das viagens perdidas de dezembro, quantas foram por quebra e por qual defeito", "teve colisão ou falta de frota pesando", "quantas viagens o 81759 derrubou".',
      schema: z.object({ de: day, ate: day, carro: carRefInput.optional(), linha: z.string().trim().min(2).max(16).optional() }),
      inputSchema: {
        type: 'object',
        properties: { ...periodProps, carro: carRefJsonSchema, linha: { type: 'string', description: 'Código da linha (ex.: 8050-10); sem o sufixo pega as variações' } },
        required: ['de', 'ate'],
        additionalProperties: false,
      },
      label: (i) => `Viagens perdidas${i.carro ? ` do carro ${String(i.carro)}` : i.linha ? ` da linha ${String(i.linha)}` : ''}${labelRange(i)}`,
      run: (i) => lostTrips(deps, i as unknown as LostInput),
    },
  ];
}
