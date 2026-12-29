import { z } from 'zod';
import { MKBF_TARGET_KM_BY_TECHNOLOGY, MKBF_TECHNOLOGIES, MKBF_TECHNOLOGY_LABELS, mkbfTargetOfScope, type DashboardDataThrough, type DashboardWidget, type FleetFacetVehicle, type FleetGroupFilter, type MkbfTechnology, type WidgetQuery } from '@app/shared';
import type { PrismaService } from '../../prisma/prisma.service';
import type { WidgetsService } from '../../dashboard/widgets.service';
import type { DashboardService } from '../../dashboard/dashboard.service';
import type { MetricsService } from '../../metrics/metrics.service';
import type { BoardService } from '../../metrics/board.service';
import { summarizeAvailability, type AvailabilityDay, type AvailabilityService } from '../../metrics/availability.service';
import { holidayName } from '../../metrics/calendar';
import { fleetFacets, resolveFleetGroup } from '../../dashboard/fleet-group';
import { mkbfThrough } from '../../dashboard/km-through';
import { addDays, daysBetween, isoDay } from '../../consumption/consumption.calc';
import type { VehicleScope } from '../../common/vehicle-scope';
import type { IaToolDef } from '../ia-tools.service';
import { carNotFound, carRefInput, carRefJsonSchema, formatCar, formatCars, lookupVehicleRef, type VehicleRef } from './car-ref';
import { AFTER_LAST_DAY_NOTE, EMPTY_POINT_NOTE, fichaCoverage, internalNote, lateFichasPhrase, lotTextInput, MKBF_NO_SINGLE_TARGET, MKBF_TARGETS_TEXT, noDataAfter, techJsonSchema, techLowerInput, updatedThrough, updatedThroughBoth } from './common';

/**
 * Cobertura e série diária da ia.Transppass: até que dia chegou cada fonte, a operação dia a dia
 * e o MKBF com a conta dos cartões.
 *
 * Regra de todas as ferramentas daqui: o número sai do mesmo serviço que desenha o cartão
 * (WidgetsService.build, MetricsService.mkbf, AvailabilityService, BoardService.day,
 * DashboardService.dataThroughAll). O período termina no último dia com dado da fonte, a saída
 * diz qual período foi de fato usado e até que dia há dado, e dia sem remessa nunca vira zero.
 * Só leitura.
 */

export interface DataCoverageDeps {
  prisma: PrismaService;
  /** O cartão do Dashboard: valor, período usado, avisos e série. */
  widgets: Pick<WidgetsService, 'build'>;
  /** A linha "Dados recebidos" do Dashboard. */
  dashboard: Pick<DashboardService, 'dataThroughAll'>;
  /** A consulta que o cartão MKBF faz (km e quebras do número). */
  metrics: Pick<MetricsService, 'mkbf'>;
  /** O dia aberto do quadro dos Indicadores. */
  board: Pick<BoardService, 'day'>;
  /** A disponibilidade dia a dia e os carros de um dia. */
  availability: Pick<AvailabilityService, 'days' | 'cars' | 'bounds'>;
  /** Relógio injetável para os testes. */
  now?: () => Date;
}

/** Teto do tamanho da saída em JSON: abaixo do corte da camada de ferramentas (14.000), que corta lista sem dizer qual. */
export const MAX_OUT_CHARS = 12_000;
/** Até aqui a série é por dia (a mesma regra do gráfico do cartão); acima, por mês. */
export const DAILY_MAX_DAYS = 92;
/** Período máximo de uma consulta de série. */
export const SERIES_MAX_DAYS = 366;
/** Teto de meses do MKBF aberto por mês. */
export const MKBF_MAX_MONTHS = 24;
/** Teto de grupos do MKBF aberto por grupo. */
export const MKBF_MAX_GROUPS = 15;
/** Grupo pequeno demais para conclusão forte. */
export const SMALL_GROUP = 5;
/** Tetos das listas do dia aberto. */
export const DAY_MAX_FAILURES = 30;
export const DAY_MAX_LINES = 15;
export const DAY_MAX_RETAINED = 30;
export const DAY_MAX_PARTIAL = 20;
export const DAY_MAX_CARS_INLINE = 30;
/** Quantas remessas recentes a cobertura lista. */
export const COVERAGE_MAX_BATCHES = 6;

export const NO_DATA = 'Sem dados para este período';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD');
const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'] as const;
const TECH = { diesel: 'DIESEL', eletrico: 'EBUS' } as const;
const TECH_LABEL: Record<string, string> = { DIESEL: 'Diesel', EBUS: 'Elétrico' };
export const MKBF_DIMENSIONS = ['lote', 'tecnologia', 'classe', 'modelo'] as const;
export const MKBF_VIEWS = ['periodo', 'mes', 'grupo'] as const;
type MkbfDimension = (typeof MKBF_DIMENSIONS)[number];

const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const fmtShort = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const fmtRange = (from: string, to: string) => (from === to ? fmtDay(from) : `${fmtDay(from)} a ${fmtDay(to)}`);
const weekday = (iso: string) => WEEKDAYS[new Date(`${iso}T12:00:00`).getDay()]!;
const round = (v: number | null | undefined, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const int = (v: number | null | undefined) => (v === null || v === undefined ? null : Math.round(v));
/** O começo e o fim do dia civil, como o cartão monta (WidgetsService: startOfDay / endOfDay). */
const startOf = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d);
};
const endOf = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, 23, 59, 59, 999);
};
const utcDay = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const localDay = (d: Date | null | undefined) => (d ? isoDay(d) : null);
const monthEnd = (month: string) => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
};
const nextMonth = (month: string) => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};
const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(Math.round(minute % 60)).padStart(2, '0')}`;
const variation = (cur: number | null, prev: number | null) => (cur === null || prev === null || prev === 0 ? null : round(((cur - prev) / prev) * 100, 1));
/** "mostrando N de M", só quando a lista foi cortada. */
export const shown = (n: number, total: number) => (n < total ? { mostrando: `${n} de ${total}` } : {});

/** Mapa de concorrência curta: cada item roda a conta do cartão, alguns por vez. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ---------------------------------------------------------------------------
// recorte: carro (prefixo do CCO, número ou placa), lote e tecnologia
// ---------------------------------------------------------------------------

type ScopeInput = { carro?: string; lote?: string; tecnologia?: keyof typeof TECH };
type Scope = {
  /** O filtro como o cartão recebe. */
  query: { vehicleId?: string } & FleetGroupFilter;
  /** Os carros do recorte para as consultas diretas (indefinido = frota inteira). */
  ids: VehicleScope | undefined;
  vehicle: VehicleRef | null;
  label: string;
};

async function resolveScope(deps: DataCoverageDeps, i: ScopeInput): Promise<Scope | { erro: ReturnType<typeof carNotFound> | { erro: string } }> {
  if (i.carro) {
    const r = await lookupVehicleRef(deps.prisma, i.carro);
    if (r.status !== 'found') return { erro: carNotFound(r) };
    return { query: { vehicleId: r.vehicle.id }, ids: r.vehicle.id, vehicle: r.vehicle, label: `carro ${formatCar(r.vehicle)}` };
  }
  const filter: FleetGroupFilter = {
    ...(i.lote ? { lots: [i.lote.toUpperCase()] } : {}),
    ...(i.tecnologia ? { technologies: [TECH[i.tecnologia]] } : {}),
  };
  const group = await resolveFleetGroup(deps.prisma, filter);
  if (!group) return { query: {}, ids: undefined, vehicle: null, label: 'frota inteira' };
  const name = [i.lote ? `lote ${i.lote.toUpperCase()}` : null, i.tecnologia ? TECH_LABEL[TECH[i.tecnologia]]!.toLowerCase() : null].filter(Boolean).join(', ');
  if (group.ids.length === 0) return { erro: { erro: `Nenhum carro da frota no recorte pedido (${name}). Confira o lote (ex.: E8, AR9) e a tecnologia.` } };
  return { query: filter, ids: group.ids, vehicle: null, label: `${name} (${group.scope.vehicles} de ${group.scope.fleet} carros da frota)` };
}

/** As duas metas do MKBF, em km, com o nome que as ferramentas usam para a tecnologia. */
const MKBF_TARGETS_KM = { diesel: MKBF_TARGET_KM_BY_TECHNOLOGY.DIESEL, eletrico: MKBF_TARGET_KM_BY_TECHNOLOGY.EBUS } as const;

/**
 * Os carros do recorte por tecnologia e a meta de MKBF dele: a da tecnologia quando o recorte tem
 * uma só (inclusive um carro); nula quando tem as duas (não existe meta única da frota). O universo
 * é a frota dos indicadores, o mesmo do cartão.
 */
async function scopeMkbfTarget(deps: DataCoverageDeps, scope: Scope): Promise<{ target: number | null; ids: Record<MkbfTechnology, string[]> }> {
  const inScope = scope.ids === undefined ? null : new Set(typeof scope.ids === 'string' ? [scope.ids] : scope.ids);
  const cars = (await fleetFacets(deps.prisma)).filter((v) => !inScope || inScope.has(v.id));
  const ids: Record<MkbfTechnology, string[]> = { DIESEL: [], EBUS: [] };
  for (const c of cars) ids[c.technology as MkbfTechnology]?.push(c.id);
  return { target: mkbfTargetOfScope(cars.map((c) => c.technology)), ids };
}

/** A meta do cartão MKBF na saída da ferramenta: a do recorte ou, com as duas tecnologias, as duas metas e o aviso de que não há meta única. */
function mkbfTargetHead(w: Pick<DashboardWidget, 'mkbfTarget' | 'mkbfByTechnology'>) {
  if (w.mkbfTarget != null) return { metaKm: w.mkbfTarget };
  return { metaKm: null, semMetaUnica: MKBF_NO_SINGLE_TARGET, metasPorTecnologiaKm: MKBF_TARGETS_KM };
}

/** O MKBF de cada tecnologia do cartão (recorte com as duas), em números: a mesma abertura que o cartão mostra. */
function mkbfByTechnologyOut(w: Pick<DashboardWidget, 'mkbfByTechnology'>) {
  if (!w.mkbfByTechnology?.length) return {};
  return {
    mkbfPorTecnologia: w.mkbfByTechnology.map((t) => ({
      tecnologia: MKBF_TECHNOLOGY_LABELS[t.technology],
      carros: t.vehicles,
      km: int(t.kmTraveled),
      quebras: t.breakdowns,
      mkbfKm: t.mkbf,
      metaKm: t.target,
      ...(t.onTarget !== null ? { atingiuAMeta: t.onTarget } : {}),
      ...(mkbfNote(t.kmTraveled, t.breakdowns) ? { nota: mkbfNote(t.kmTraveled, t.breakdowns) } : {}),
    })),
  };
}

const scopeProps = {
  carro: carRefJsonSchema,
  lote: { type: 'string', description: 'Lote da frota (ex.: E8, AR9). Sem carro, lote nem tecnologia, vale a frota inteira.' },
  tecnologia: techJsonSchema,
} as const;
const scopeShape = {
  carro: carRefInput.optional(),
  lote: lotTextInput.optional(),
  tecnologia: techLowerInput.optional(),
};

// ---------------------------------------------------------------------------
// cobertura_dos_dados
// ---------------------------------------------------------------------------

/** As fontes da linha "Dados recebidos" do Dashboard, na ordem e com os nomes da tela. */
const THROUGH_LINE: { key: keyof DashboardDataThrough; name: string }[] = [
  { key: 'km', name: 'km' },
  { key: 'trips', name: 'viagens' },
  { key: 'records', name: 'OS do histórico' },
  { key: 'rescues', name: 'socorros' },
  { key: 'failures', name: 'fichas de quebra' },
  { key: 'consumptionDiesel', name: 'diesel' },
  { key: 'consumptionEbus', name: 'recarga dos elétricos' },
];

/** A linha "Dados recebidos" como a seção Indicadores do Dashboard escreve: fontes do mesmo dia juntas, do dia mais antigo ao mais novo. */
export function throughLine(through: DashboardDataThrough): string | null {
  const byDay = new Map<string, string[]>();
  for (const { key, name } of THROUGH_LINE) {
    const d = through[key] ?? null;
    if (d) byDay.set(d, [...(byDay.get(d) ?? []), name]);
  }
  const parts = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([d, list]) => `${list.join(', ')} até ${fmtShort(d)}`);
  return parts.length ? `Dados recebidos: ${parts.join(' · ')}` : null;
}

async function coverage(deps: DataCoverageDeps) {
  const { prisma } = deps;
  const today = isoDay(deps.now?.() ?? new Date());
  const quiet = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);
  const fichaCov = await fichaCoverage(prisma);
  const [through, bounds, kmFirst, failuresFirst, tripsFirst, dieselFirst, ebusFirst, cco, lineDays, ficha, app, batches, batchCount] = await Promise.all([
    deps.dashboard.dataThroughAll(),
    quiet(deps.availability.bounds()),
    quiet(prisma.odometerReading.aggregate({ where: { status: { not: 'REJECTED' }, deltaKm: { gt: 0 }, vehicle: { application: 'FROTA' } }, _min: { readAt: true } })),
    quiet(prisma.failureEvent.aggregate({ where: { fichaKind: { not: null } }, _min: { reportedAt: true } })),
    quiet(prisma.lineTripDay.aggregate({ where: { planned: { gt: 0 } }, _min: { date: true } })),
    quiet(prisma.consumptionReading.aggregate({ where: { energy: 'DIESEL' }, _min: { date: true } })),
    quiet(prisma.consumptionReading.aggregate({ where: { energy: 'EBUS' }, _min: { date: true } })),
    quiet(prisma.failureEvent.aggregate({ where: { ccoGroup: { not: null } }, _min: { reportedAt: true }, _max: { reportedAt: true } })),
    quiet(prisma.vehicleLineDay.aggregate({ _min: { date: true }, _max: { date: true } })),
    quiet(prisma.maintenanceRecord.aggregate({ _max: { openedAt: true } })),
    quiet(prisma.fuelRecord.aggregate({ _min: { recordedAt: true }, _max: { recordedAt: true }, _count: { _all: true } })),
    quiet(prisma.integrationBatch.findMany({ orderBy: { receivedAt: 'desc' }, take: COVERAGE_MAX_BATCHES, select: { endpoint: true, receivedAt: true, finishedAt: true, received: true, accepted: true, rejected: true } })),
    quiet(prisma.integrationBatch.count()),
  ]);

  const source = (fonte: string, ate: string | null | undefined, desde: string | null | undefined, valePara: string) => {
    if (!ate) return { dado: fonte, dadosAte: null, diasDesdeAUltimaAtualizacao: null, situacao: 'Sem dados no sistema', valePara };
    const atras = daysBetween(ate, today) - 1;
    return { dado: fonte, ...(desde ? { dadosDesde: fmtDay(desde) } : {}), dadosAte: fmtDay(ate), diasDesdeAUltimaAtualizacao: Math.max(0, atras), valePara };
  };
  const fontes = [
    source('km rodado (odômetro da frota)', through.km, localDay(kmFirst?._min.readAt), 'MKBF, Km rodados, Quebras e Maiores falhas: os quatro cartões terminam neste dia'),
    source('fichas de quebra (A, S e T)', fichaCov.fichas ?? through.failures, localDay(failuresFirst?._min.reportedAt), 'cartões Quebras, MKBF e Maiores falhas'),
    source('eventos registrados no próprio sistema', fichaCov.sistema, null, 'contam como quebra desde o registro, enquanto a triagem não adiar nem cancelar'),
    source('OS do histórico (fichas de manutenção), último dia completo', through.records, null, 'cartão OS abertas'),
    source('eventos do CCO (ocorrências com grupo do CCO)', localDay(cco?._max.reportedAt), localDay(cco?._min.reportedAt), 'viagens perdidas por ocorrência, grupo e defeito do CCO'),
    source('viagens programadas e perdidas por linha', through.trips, utcDay(tripsFirst?._min.date), 'cartões Viagens perdidas e Viagens cumpridas'),
    source('socorros (despacho do sistema, ficha S ou chamado SOS)', through.rescues, null, 'cartão Socorros'),
    source('consumo de diesel (abastecimento)', through.consumptionDiesel, utcDay(dieselFirst?._min.date), 'cartão Consumo diesel (km/l)'),
    source('consumo elétrico (recarga)', through.consumptionEbus, utcDay(ebusFirst?._min.date), 'cartão Consumo elétrico (kWh/km)'),
    source('operação (carro, linha e dia)', utcDay(lineDays?._max.date), utcDay(lineDays?._min.date), 'cumprimento de frota e base da disponibilidade'),
    source('disponibilidade (operação mais OS do sistema)', through.availability, bounds?.first, 'cartões Disponibilidade operacional e Frota apta na saída'),
  ];
  const fichaMaisRecente = localDay(ficha?._max.openedAt);
  const appCount = app?._count._all ?? 0;
  const pending = fontes.filter((f) => f.dadosAte && (f.diasDesdeAUltimaAtualizacao ?? 0) > 1).map((f) => `${f.dado.split(' (')[0]}: até ${f.dadosAte}`);
  // O dia que vale para os cartões de quebra e MKBF: o menor entre o km e as fichas de quebra.
  const cardsThrough = through.km && through.failures ? (through.km < through.failures ? through.km : through.failures) : (through.km ?? through.failures ?? null);

  return {
    hoje: fmtDay(today),
    ...(cardsThrough
      ? {
          dadosAte: fmtDay(cardsThrough),
          fraseParaOUsuario: updatedThrough(cardsThrough),
          ...(through.km && through.failures && through.km !== through.failures ? { fraseSeADiferencaImportar: updatedThroughBoth('Km', through.km, 'fichas de quebra', through.failures) } : {}),
        }
      : {}),
    linhaDoDashboard: throughLine(through) ?? 'Sem dados no sistema',
    ...(fichaCov.fichas && through.failures && through.failures < fichaCov.fichas
      ? { linhaDoDashboardNota: internalNote(`na linha do Dashboard, "fichas de quebra até ${fmtShort(through.failures)}" é o último dia completo de fichas de quebra, e é até ele que os cartões MKBF, Quebras e Maiores falhas contam. A ficha mais recente é de ${fmtDay(fichaCov.fichas)}, um dia ainda incompleto. Ao usuário: "Fichas de quebra atualizadas até ${fmtShort(through.failures)}."`) }
      : {}),
    dados: fontes,
    ...(fichaMaisRecente ? { fichaDeManutencaoMaisRecente: fmtDay(fichaMaisRecente) } : {}),
    abastecimentosPeloAplicativo:
      appCount > 0
        ? { registros: appCount, de: fmtDay(localDay(app?._min.recordedAt) as string), ate: fmtDay(localDay(app?._max.recordedAt) as string) }
        : 'Sem registros do aplicativo de abastecimento',
    atrasadas: pending.length ? pending : 'Tudo atualizado até ontem ou hoje',
    atualizacoesAutomaticas:
      batches && batches.length
        ? {
            total: batchCount ?? batches.length,
            ...shown(batches.length, batchCount ?? batches.length),
            ultimas: batches.map((b) => ({
              tipo: BATCH_LABELS[b.endpoint] ?? 'outros dados',
              em: `${fmtDay(isoDay(b.receivedAt))} ${hhmm(b.receivedAt.getHours() * 60 + b.receivedAt.getMinutes())}`,
              linhas: b.received,
              aceitas: b.accepted,
              recusadas: b.rejected,
              ...(b.finishedAt ? {} : { situacao: 'em processamento ou interrompida' }),
            })),
          }
        : 'Nenhuma atualização automática registrada.',
    regra:
      internalNote('cada dado vai até um dia diferente, e todo indicador vale até o último dia do dado dele. Dia depois desse não tem número: não trate como zero nem afirme que nada aconteceu. O estado da garagem (fila, OS, carros) é de agora. Ao usuário diga só a data, em uma frase ("fraseParaOUsuario"); se ele perguntou de um dado específico, a data desse dado (ex.: "Viagens atualizadas até 20/12."). "linhaDoDashboard", a lista "dados", "atrasadas" e "atualizacoesAutomaticas" só entram na resposta quando a pessoa perguntou até quando há dado, e mesmo assim em linguagem simples, dado por dado, com a data.'),
  };
}

/** O que cada atualização automática traz, em palavras da tela (a IA nunca vê o nome técnico da rota). */
const BATCH_LABELS: Record<string, string> = {
  cadastros: 'cadastro da frota',
  rodagem: 'km, operação por linha e consumo',
  manutencao: 'fichas',
  operacao: 'viagens e ocorrências do CCO',
};

// ---------------------------------------------------------------------------
// serie_diaria
// ---------------------------------------------------------------------------

export const SERIES_METRICS = ['quebras', 'viagens', 'disponibilidade', 'consumo'] as const;
type SeriesMetric = (typeof SERIES_METRICS)[number];
type SeriesInput = ScopeInput & { de: string; ate: string; metricas?: SeriesMetric[] };
type Bucket = 'day' | 'month';

/** A linha "Dados recebidos" com a data das fichas IMPORTADAS em `failures` e, à parte, a do último evento registrado no sistema. */
type Through = DashboardDataThrough & { sistema?: string | null; fichasCompletas?: string | null };
const withFichas =
  (deps: DataCoverageDeps) =>
  async (t: DashboardDataThrough): Promise<Through> => {
    const c = await fichaCoverage(deps.prisma);
    const failures = c.fichas ?? t.failures;
    // A remessa costuma trazer o último dia pela metade: o último dia COMPLETO de fichas de quebra é o
    // da linha do Dashboard (`t.failures`, o corte dos cartões); sem ele, o das OS do histórico.
    const complete = t.failures && failures && t.failures <= failures ? t.failures : failures;
    const fichasCompletas = complete && t.records && t.records < complete ? t.records : complete;
    return { ...t, failures, sistema: c.sistema, fichasCompletas };
  };

/** A fonte do cartão cobre o período pedido? O cartão recua a janela inteira quando não há dado nenhum nela. */
const movedBack = (w: DashboardWidget, de: string) => w.used.to < de;

function coverageOf(fonte: string, w: DashboardWidget, de: string, through: string | null | undefined) {
  if (w.scopeUnsupported) return { dado: fonte, indisponivelNoRecorte: 'só existe para a frota inteira (o dado vem por linha, não por carro)' };
  const ate = through ?? (w.fellBack ? w.used.to : null);
  if (movedBack(w, de)) return { dado: fonte, semDados: NO_DATA, dadosAte: fmtDay(w.used.to) };
  if (w.value === null && !w.series?.points.some((p) => p.value !== null)) return { dado: fonte, semDados: w.detail ?? NO_DATA, ...(ate ? { dadosAte: fmtDay(ate) } : {}) };
  return { dado: fonte, usado: fmtRange(w.used.from, w.used.to), encurtado: w.fellBack, ...(ate ? { dadosAte: fmtDay(ate) } : {}) };
}

/** Os pontos da série do cartão que caem no período pedido, pela chave (dia ou mês). */
function pointsIn(w: DashboardWidget | null, bucket: Bucket, de: string, ate: string): Map<string, { value: number | null; aux?: Record<string, number> }> {
  const out = new Map<string, { value: number | null; aux?: Record<string, number> }>();
  const series = w?.series;
  // Período de um dia: o cartão desenha os 7 dias até ele (ou as horas do dia); esses pontos não são do período.
  if (!w || !series || series.bucket !== bucket || movedBack(w, de) || de === ate) return out;
  const [lo, hi] = bucket === 'day' ? [de, ate] : [de.slice(0, 7), ate.slice(0, 7)];
  for (const p of series.points) if (p.key >= lo && p.key <= hi) out.set(p.key, p);
  return out;
}

function keysOf(bucket: Bucket, de: string, ate: string): string[] {
  const keys: string[] = [];
  if (bucket === 'day') for (let d = de; d <= ate; d = addDays(d, 1)) keys.push(d);
  else for (let m = de.slice(0, 7); m <= ate.slice(0, 7); m = nextMonth(m)) keys.push(m);
  return keys;
}

async function dailySeries(deps: DataCoverageDeps, i: SeriesInput) {
  const today = isoDay(deps.now?.() ?? new Date());
  if (i.de > i.ate) return { erro: 'Período inválido: "de" é depois de "ate".' };
  const span = daysBetween(i.de, i.ate);
  if (span > SERIES_MAX_DAYS) return { erro: `Período de ${span} dias: a série vai até ${SERIES_MAX_DAYS} dias por consulta. Divida o período.` };
  const scope = await resolveScope(deps, i);
  if ('erro' in scope) return scope.erro;
  const bucket: Bucket = span <= DAILY_MAX_DAYS ? 'day' : 'month';
  const want = new Set<SeriesMetric>(i.metricas?.length ? i.metricas : SERIES_METRICS);
  const q = (kind: WidgetQuery['kind'], metric: SeriesMetric) => (want.has(metric) ? deps.widgets.build({ kind, from: i.de, to: i.ate, ...scope.query } as WidgetQuery) : Promise.resolve(null));
  const [breakdowns, trips, avail, diesel, ebus, through, operation] = await Promise.all([
    q('breakdowns', 'quebras'),
    q('lostTrips', 'viagens'),
    q('availability', 'disponibilidade'),
    q('consumptionDiesel', 'consumo'),
    q('consumptionEbus', 'consumo'),
    deps.dashboard.dataThroughAll().then(withFichas(deps)),
    // Até que dia veio a planilha da operação: depois dela a disponibilidade sai só das OS do sistema.
    want.has('disponibilidade') ? deps.prisma.vehicleLineDay.aggregate({ _max: { date: true } }).catch(() => null) : null,
  ]);

  // Km e quebras: a consulta do cartão (metrics.mkbf), no período que o cartão usou.
  const kmOk = !!breakdowns && !movedBack(breakdowns, i.de);
  const mk = breakdowns && kmOk ? await deps.metrics.mkbf(startOf(breakdowns.used.from), endOf(breakdowns.used.to), scope.ids) : null;
  const kmHasData = !!breakdowns && !!mk && (mk.kmTraveled > 0 || mk.unscheduledReturns > 0) && breakdowns.value !== null;
  // A meta do MKBF é a da tecnologia do recorte; nula no recorte com diesel e elétrico.
  const mkbfTarget = kmHasData ? (await scopeMkbfTarget(deps, scope)).target : null;
  // Fichas de quebra que já chegaram em dias ainda sem km: ficam fora de Quebras e MKBF, e a saída diz quantas.
  const afterKm = breakdowns && kmOk && breakdowns.used.to < i.ate ? await deps.metrics.mkbf(startOf(addDays(breakdowns.used.to, 1)), endOf(i.ate), scope.ids) : null;
  // O contrário: km que chegou e ficha que não. Dia com km e depois da última ficha recebida não é "zero quebra".
  const noFichaFrom = breakdowns && kmHasData && through.failures && through.failures < breakdowns.used.to ? addDays(through.failures < i.de ? addDays(i.de, -1) : through.failures, 1) : null;

  // Disponibilidade: os mesmos dias que o cartão soma (AvailabilityService.days), no período que ele usou.
  const availOk = !!avail && !movedBack(avail, i.de) && avail.value !== null;
  const days: AvailabilityDay[] = avail && availOk ? await deps.availability.days(avail.used.from, avail.used.to, scope.ids) : [];
  const availByKey = new Map<string, AvailabilityDay[]>();
  for (const d of days) {
    const k = bucket === 'day' ? d.date : d.date.slice(0, 7);
    availByKey.set(k, [...(availByKey.get(k) ?? []), d]);
  }
  const availTotal = days.length ? summarizeAvailability(days) : null;
  const pct = (rate: number | null) => (rate === null ? null : Math.round(rate * 1000) / 10);

  const kmPts = pointsIn(breakdowns, bucket, i.de, i.ate);
  const tripPts = pointsIn(trips, bucket, i.de, i.ate);
  const dieselPts = pointsIn(diesel, bucket, i.de, i.ate);
  const ebusPts = pointsIn(ebus, bucket, i.de, i.ate);
  const withDiesel = dieselPts.size > 0;
  const withEbus = ebusPts.size > 0;
  const fleetTrips = !scope.ids;
  const tripCols = !trips ? [] : fleetTrips ? ['viagensProgramadas', 'viagensPerdidas'] : scope.vehicle ? ['viagensPerdidasPelasFichas'] : [];
  const retainedCol = bucket === 'day' ? 'carrosRetidosNaSaida' : 'carrosRetidosNaSaidaMediaPorDia';

  const oneDay = span === 1;
  const keys = oneDay ? [] : keysOf(bucket, i.de, i.ate);
  const colunas = [
    ...(bucket === 'day' ? ['dia', 'diaDaSemana'] : ['mes']),
    ...(breakdowns ? ['quebras', 'km'] : []),
    ...tripCols,
    ...(avail ? ['disponibilidadePct', 'frotaAptaNaSaidaPct', retainedCol] : []),
    ...(withDiesel ? ['dieselKmPorLitro'] : []),
    ...(withEbus ? ['eletricoKwhPorKm'] : []),
  ];
  const rows = keys.map((k) => {
    const km = kmPts.get(k);
    const hasKm = !!km && km.value !== null && !!km.aux;
    const noFicha = bucket === 'day' && !!noFichaFrom && k >= noFichaFrom;
    const t = tripPts.get(k);
    const a = availByKey.get(k);
    const s = a ? summarizeAvailability(a) : null;
    return [
      ...(bucket === 'day' ? [k, weekday(k)] : [k]),
      ...(breakdowns ? [hasKm && !noFicha ? (km!.aux!.failures ?? null) : null, hasKm ? (km!.aux!.km ?? null) : null] : []),
      ...(tripCols.length === 2 ? [t?.aux?.planned ?? null, t && t.value !== null ? (t.aux?.lost ?? t.value) : null] : tripCols.length === 1 ? [t?.value ?? null] : []),
      ...(avail ? [s ? pct(s.operational) : null, s ? pct(s.ready) : null, s ? (bucket === 'day' ? s.notReady : round(s.notReady / Math.max(1, s.days), 1)) : null] : []),
      ...(withDiesel ? [round(dieselPts.get(k)?.value, 2)] : []),
      ...(withEbus ? [round(ebusPts.get(k)?.value, 2)] : []),
    ];
  });

  // Destaques calculados no período inteiro: a IA cita o dia, não deduz.
  const extreme = (name: string, pick: 'max' | 'min') => {
    const c = colunas.indexOf(name);
    if (c < 0) return null;
    let best: (string | number | null)[] | null = null;
    for (const r of rows) {
      const v = r[c];
      if (typeof v !== 'number') continue;
      if (!best || (pick === 'max' ? v > (best[c] as number) : v < (best[c] as number))) best = r;
    }
    // Máximo zero não é destaque ("dia com mais quebras: 0").
    return best && !(pick === 'max' && best[c] === 0) ? { [bucket === 'day' ? 'dia' : 'mes']: best[0], valor: best[c] } : null;
  };
  const destaques = Object.fromEntries(
    (
      [
        ['maisQuebras', extreme('quebras', 'max')],
        ['menosKm', extreme('km', 'min')],
        ['maisViagensPerdidas', extreme('viagensPerdidas', 'max')],
        ['piorDisponibilidade', extreme('disponibilidadePct', 'min')],
        ['maisCarrosRetidosNaSaida', extreme(retainedCol, 'max')],
      ] as const
    ).filter(([, v]) => v !== null),
  );

  const planned = [...tripPts.values()].reduce((s, p) => s + (p.aux?.planned ?? 0), 0);
  const tripsOk = !!trips && !trips.scopeUnsupported && !movedBack(trips, i.de) && trips.value !== null;
  const seriesFailures = [...kmPts.values()].reduce((s, p) => s + (p.value !== null ? (p.aux?.failures ?? 0) : 0), 0);
  const holidays = bucket === 'day' ? keysOf('day', i.de, i.ate).flatMap((d) => (holidayName(d) ? [`${fmtShort(d)} ${holidayName(d)}`] : [])) : [];
  // Consumo em outro passo do gráfico (o cartão vai por mês acima de 31 dias): lista à parte, nunca coluna vazia.
  const monthly = (w: DashboardWidget | null) =>
    w?.series && w.series.bucket === 'month' && bucket === 'day' && !movedBack(w, i.de) ? w.series.points.filter((p) => p.value !== null).map((p) => ({ mes: p.key, valor: round(p.value, 2) })) : [];
  const dieselMonthly = monthly(diesel);
  const ebusMonthly = monthly(ebus);
  const operationThrough = utcDay(operation?._max.date);

  const notes: string[] = [];
  if (i.ate >= today) notes.push(`O período inclui hoje (${fmtDay(today)}): o dia em andamento é parcial.`);
  if (breakdowns && breakdowns.fellBackBy === 'fichas' && breakdowns.used.to < i.ate) {
    notes.push(
      internalNote(`os cartões Quebras e MKBF contam até ${fmtDay(breakdowns.used.to)}. De ${fmtRange(addDays(breakdowns.used.to, 1), i.ate)} não há número de quebra: não trate como zero${afterKm && afterKm.unscheduledReturns > 0 ? ` e não some ${afterKm.unscheduledReturns === 1 ? 'o registro avulso' : `os ${afterKm.unscheduledReturns} registros avulsos`} desses dias` : ''}. Ao usuário, só a frase de "fraseParaOUsuario".`),
    );
  } else if (breakdowns && afterKm && afterKm.unscheduledReturns > 0) {
    notes.push(
      internalNote(`há ${afterKm.unscheduledReturns} ${afterKm.unscheduledReturns === 1 ? 'ficha' : 'fichas'} de quebra em ${fmtRange(addDays(breakdowns.used.to, 1), i.ate)}, dias ainda sem km: não entram em Quebras nem no MKBF (como nos cartões). Não some ao número e não cite essa contagem. Ao usuário, só a frase de "fraseParaOUsuario".`),
    );
  }
  if (breakdowns && noFichaFrom) {
    notes.push(
      internalNote(`as fichas de quebra vão até ${fmtDay(through.failures as string)}. De ${fmtRange(noFichaFrom, breakdowns.used.to)} há km e nenhuma ficha de quebra (no máximo eventos registrados no próprio sistema)${bucket === 'day' && !oneDay ? ', por isso "quebras" vem null nesses dias' : ''}: não é período sem quebra. Quebras pode estar a menor e o MKBF a maior: não afirme melhora nem que a frota rodou sem quebrar. Ao usuário, só: "${lateFichasPhrase(breakdowns.used.to, through.failures as string)}"`),
    );
  }
  if (kmHasData && rows.length && seriesFailures !== mk!.unscheduledReturns) {
    notes.push(internalNote(`as linhas somam ${seriesFailures} ${seriesFailures === 1 ? 'quebra' : 'quebras'} e o cartão Quebras mostra ${mk!.unscheduledReturns}: o gráfico do cartão não desenha as fichas de carro fora da frota (guincho, treinamento) nem as de dia sem km. Vale o número do cartão; não some as linhas e não explique a diferença.`));
  }
  if (avail && availOk && operationThrough && operationThrough < avail.used.to && operationThrough >= addDays(i.de, -1)) {
    notes.push(
      internalNote(`a operação por carro, linha e dia vai até ${fmtDay(operationThrough)}. De ${fmtRange(addDays(operationThrough, 1), avail.used.to)} a disponibilidade e a frota apta na saída saem só das OS do sistema, sem a estimativa pela operação: não compare esses dias com os anteriores.`),
    );
  }
  if (oneDay) notes.push('Período de um dia: os totais são o próprio dia. Para abrir o dia (quebras uma a uma, linhas com viagem perdida, carros retidos na saída), use dia_da_operacao.');
  if (bucket === 'month') notes.push(`Período acima de ${DAILY_MAX_DAYS} dias: a série vai por mês, como o gráfico do cartão. Para o dia a dia, peça até ${DAILY_MAX_DAYS} dias.`);
  if (trips && fleetTrips) notes.push('Viagens perdidas aqui = programadas menos monitoradas, por linha (toda causa, não só manutenção).');
  if (trips && scope.vehicle) notes.push('Num carro só, as viagens perdidas são as apuradas nas fichas dele; programadas e cumpridas só existem para a frota.');
  if (want.size < SERIES_METRICS.length) notes.push(`Só as métricas pedidas (${[...want].join(', ')}); as outras não foram consultadas.`);

  return {
    recorte: scope.label,
    periodoPedido: fmtRange(i.de, i.ate),
    passo: oneDay ? 'um dia (sem série)' : bucket === 'day' ? 'por dia' : 'por mês',
    ...(breakdowns && kmHasData && breakdowns.used.to < i.ate && breakdowns.used.to < today ? { dadosAte: fmtDay(breakdowns.used.to), fraseParaOUsuario: updatedThrough(breakdowns.used.to) } : {}),
    cobertura: [
      ...(breakdowns
        ? [
            kmHasData
              ? { dado: 'km e quebras', usado: fmtRange(breakdowns.used.from, breakdowns.used.to), encurtado: breakdowns.fellBack, ...(through.km ? { dadosAte: fmtDay(through.km) } : {}), ...(through.failures ? { fichasDeQuebraAte: fmtDay(through.failures) } : {}), ...(through.sistema ? { eventosRegistradosNoSistemaAte: fmtDay(through.sistema) } : {}) }
              : { dado: 'km e quebras', semDados: NO_DATA, ...(through.km ? { dadosAte: fmtDay(through.km) } : {}) },
          ]
        : []),
      ...(trips ? [coverageOf('viagens', trips, i.de, scope.ids ? null : through.trips)] : []),
      ...(avail ? [coverageOf('disponibilidade e frota apta na saída', avail, i.de, through.availability)] : []),
      ...(diesel ? [coverageOf('consumo de diesel', diesel, i.de, through.consumptionDiesel)] : []),
      ...(ebus ? [coverageOf('consumo elétrico', ebus, i.de, through.consumptionEbus)] : []),
    ],
    totais: {
      nota: internalNote('cada total vale no período "usado" dele (campo "cobertura"); são os números dos cartões do Dashboard.'),
      ...(!breakdowns
        ? {}
        : kmHasData
          ? {
              km: int(mk!.kmTraveled),
              quebras: mk!.unscheduledReturns,
              mkbfKm: mk!.mkbf,
              // A meta é da tecnologia do recorte; com diesel e elétrico juntos não há meta única.
              metaMkbfKm: mkbfTarget,
              ...(mkbfTarget === null ? { metaMkbfNota: `${MKBF_NO_SINGLE_TARGET} O MKBF de cada tecnologia contra a meta dela vem em mkbf_cartao.` } : {}),
              ...(mk!.unscheduledReturns === 0 ? { mkbfNota: 'Sem quebra no período: não há divisão a fazer' } : {}),
            }
          : { km: null, quebras: null, mkbfKm: null }),
      ...(trips && tripsOk ? (fleetTrips ? { ...(planned ? { viagensProgramadas: planned } : {}), viagensPerdidas: trips.value, contaDasViagens: trips.detail } : { viagensPerdidasPelasFichas: trips.value }) : {}),
      ...(avail && availTotal
        ? {
            disponibilidadePct: round(avail.value, 1),
            metaDisponibilidadePct: avail.target ?? null,
            horasDisponiveisPorCarroPorDia: avail.hoursPerCar ?? null,
            frotaAptaNaSaidaPct: pct(availTotal.ready),
            carrosRetidosNaSaidaMediaPorDia: round(availTotal.notReady / Math.max(1, availTotal.days), 1),
            horasDeParada: int(availTotal.downMinutes / 60),
            horasExigidas: int(availTotal.baseMinutes / 60),
            horasDePreventivaApuradas: int(availTotal.plannedMinutes / 60),
            horasDePreventivaPelaMediaDe7hMes: int(availTotal.reserveMinutes / 60),
            diasComDado: availTotal.days,
          }
        : {}),
      ...(diesel && diesel.value !== null && !movedBack(diesel, i.de) ? { dieselKmPorLitro: round(diesel.value, 2), contaDoDiesel: diesel.detail } : {}),
      ...(ebus && ebus.value !== null && !movedBack(ebus, i.de) ? { eletricoKwhPorKm: round(ebus.value, 2), contaDoEletrico: ebus.detail } : {}),
    },
    ...(rows.length ? { colunas, linhas: rows, legenda: `Cada linha segue a ordem de "colunas". ${EMPTY_POINT_NOTE}` } : {}),
    ...(Object.keys(destaques).length ? { destaques } : {}),
    ...(holidays.length ? { feriados: holidays } : {}),
    ...(dieselMonthly.length ? { dieselKmPorLitroPorMes: dieselMonthly } : {}),
    ...(ebusMonthly.length ? { eletricoKwhPorKmPorMes: ebusMonthly } : {}),
    ...(breakdowns?.notes?.length ? { avisosDeRegistro: breakdowns.notes } : {}),
    ...(trips?.weatherNotes?.length ? { avisosDeChuva: trips.weatherNotes } : {}),
    ...(diesel?.trafficNotes?.length ? { avisosDeTransito: diesel.trafficNotes } : {}),
    notas: notes,
  };
}

// ---------------------------------------------------------------------------
// dia_da_operacao
// ---------------------------------------------------------------------------

const FLEET_NOTE: Record<string, string> = {
  'no-reference': 'dia de tabela especial: sem dia comparável para estimar o programado',
  'incomplete-sheet': 'lançamento da operação incompleto neste dia',
};

async function dayDetail(deps: DataCoverageDeps, date: string) {
  const today = isoDay(deps.now?.() ?? new Date());
  if (date > today) return { erro: `${fmtDay(date)} ainda não aconteceu (hoje é ${fmtDay(today)}).` };
  const [detail, cars, mk, through] = await Promise.all([
    deps.board.day(date),
    deps.availability.cars(date).catch(() => null),
    deps.metrics.mkbf(startOf(date), endOf(date)),
    deps.dashboard.dataThroughAll().then(withFichas(deps)),
  ]);
  const ids = [...new Set([...detail.failures.map((f) => f.vehicleId), ...(cars?.cars ?? []).map((c) => c.vehicleId)])];
  const vehicles = ids.length ? await deps.prisma.vehicle.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, ccoPrefix: true } }) : [];
  const byId = new Map(vehicles.map((v) => [v.id, v]));
  const car = (id: string, code?: string) => {
    const v = byId.get(id);
    return v ? formatCar(v) : (code ?? '?');
  };
  // Dia antes da primeira carga: sem km e sem ficha não é "rodou zero" nem "zero quebra".
  const emptyDay = mk.kmTraveled === 0 && detail.failures.length === 0;
  const [kmFirst, fichaFirst] = emptyDay
    ? await Promise.all([
        (async () => deps.prisma.odometerReading.aggregate({ where: { status: { not: 'REJECTED' }, deltaKm: { gt: 0 }, vehicle: { application: 'FROTA' } }, _min: { readAt: true } }))().then((r) => localDay(r?._min?.readAt), () => null),
        (async () => deps.prisma.failureEvent.aggregate({ where: { isUnscheduledReturn: true }, _min: { reportedAt: true } }))().then((r) => localDay(r?._min?.reportedAt), () => null),
      ])
    : [null, null];
  const beforeKm = emptyDay && !!kmFirst && date < kmFirst;
  const beforeFichas = emptyDay && !!fichaFirst && date < fichaFirst;
  const kmKnown = !!through.km && date <= through.km && !beforeKm;
  const tripsKnown = !!through.trips && date <= through.trips;
  // Dia depois da última ficha recebida e sem ficha nenhuma: a remessa de fichas ainda não chegou.
  const noFichas = detail.failures.length === 0 && (!through.failures || date > through.failures);
  const lostLines = detail.trips.filter((t) => t.lost > 0);
  const ofKind = (kind: string) => (cars?.cars ?? []).filter((c) => c.kind === kind);
  const retained = ofKind('RETAINED');
  const partial = ofKind('PARTIAL');
  const planned = ofKind('PLANNED');
  const idle = ofKind('IDLE');
  const immobilized = ofKind('IMMOBILIZED');
  const refs = (list: { vehicleId: string }[]) => list.map((c) => byId.get(c.vehicleId) ?? { code: '?', ccoPrefix: null });
  const pct = (rate: number | null) => (rate === null ? null : Math.round(rate * 1000) / 10);
  const outside = mk.unscheduledReturns - detail.failures.length;
  const fleet = detail.fleet;

  return {
    dia: fmtDay(date),
    diaDaSemana: weekday(date),
    ...(detail.holiday ? { feriado: detail.holiday } : {}),
    ...(date === today ? { parcial: 'Dia em andamento: os números ainda mudam.' } : {}),
    km: kmKnown
      ? { rodados: int(mk.kmTraveled) }
      : { semDados: beforeKm ? `Sem dados de km para este dia: o km da frota começa em ${fmtDay(kmFirst as string)}.` : through.km ? `Sem dados para este período. Km atualizado até ${fmtDay(through.km)}.` : 'Sem dados para este período.', notaInterna: AFTER_LAST_DAY_NOTE },
    quebras: beforeFichas
      ? { semDados: `Sem dados para este período. Os registros de quebra começam em ${fmtDay(fichaFirst as string)}.`, notaInterna: internalNote('dia anterior ao primeiro registro: não trate como zero quebra.') }
      : noFichas
      ? { semDados: through.failures ? `Sem dados para este período. Fichas de quebra atualizadas até ${fmtDay(through.failures)}.` : 'Sem dados para este período.', notaInterna: AFTER_LAST_DAY_NOTE }
      : {
      total: detail.failures.length,
      ...(through.failures && date > through.failures ? { soDoSistema: internalNote(`as fichas de quebra vão até ${fmtDay(through.failures)}: neste dia só há o que foi registrado no próprio sistema, e o total pode estar a menor. Ao usuário: "Fichas de quebra atualizadas até ${fmtDay(through.failures)}."`) } : {}),
      ...(kmKnown ? {} : { nota: internalNote(`dia ainda sem km: estas fichas existem, mas não entram em Quebras nem no MKBF dos cartões. Não explique isso${through.km ? `; se precisar, diga só "Km atualizado até ${fmtDay(through.km)}."` : ''}`) }),
      ...(outside > 0 ? { foraDaFrota: `${outside} ${outside === 1 ? 'ficha' : 'fichas'} de quebra de carro fora da frota (guincho, treinamento) contam no cartão Quebras e não nesta lista.` } : {}),
      ...shown(Math.min(detail.failures.length, DAY_MAX_FAILURES), detail.failures.length),
      colunas: ['hora', 'carro', 'linha', 'tipoDeFicha', 'defeito', 'falha'],
      lista: detail.failures.slice(0, DAY_MAX_FAILURES).map((f) => {
        const at = new Date(f.reportedAt);
        return [hhmm(at.getHours() * 60 + at.getMinutes()), car(f.vehicleId, f.vehicleCode), f.line, f.fichaKind, f.defect ? f.defect.slice(0, 48) : null, f.code];
      }),
      },
    viagens: tripsKnown && detail.tripsTotal.planned > 0
      ? {
          programadas: detail.tripsTotal.planned,
          perdidas: detail.tripsTotal.lost,
          cumpridasPct: detail.tripsTotal.pct,
          linhasComPerda: lostLines.length,
          linhasNoDia: detail.trips.length,
          ...shown(Math.min(lostLines.length, DAY_MAX_LINES), lostLines.length),
          piores: lostLines.slice(0, DAY_MAX_LINES).map((t) => ({ linha: t.line, programadas: t.planned, perdidas: t.lost, cumpridasPct: t.pct })),
          nota: 'Perdidas = programadas menos monitoradas (toda causa, não só manutenção).',
        }
      : { semDados: `Sem dados de viagens para este dia: as viagens vão até ${through.trips ? fmtDay(through.trips) : 'nenhum dia'}.` },
    cumprimentoDeFrota:
      fleet.pct === null && fleet.covered === 0
        ? { semDados: 'Sem dados da operação (carro, linha e dia) para este dia.' }
        : {
            tabelasCobertas: fleet.covered,
            tabelasProgramadas: fleet.programmed,
            pct: fleet.pct,
            carrosQueOperaram: fleet.vehicles,
            ...(fleet.estimated ? { nota: 'O programado é ESTIMADO pelos dias comparáveis.' } : {}),
            ...(fleet.note ? { aviso: FLEET_NOTE[fleet.note] ?? fleet.note } : {}),
          },
    disponibilidade: cars
      ? {
          operacionalPct: pct(cars.operational),
          metaPct: pct(cars.target),
          frotaAptaNaSaidaPct: pct(cars.ready),
          frotaEmOperacao: cars.fleet,
          horasDePreventivaApuradas: round(cars.plannedMinutes / 60, 1),
          metodo: cars.estimated ? 'estimada pela operação e pelas fichas' : 'medida pelas OS do sistema',
          naoAptosNaSaida: {
            total: cars.ready === null ? null : Math.round((1 - cars.ready) * cars.fleet),
            abertura: `${retained.length} ${retained.length === 1 ? 'retido' : 'retidos'} por ficha ou OS; os demais são carros em preventiva (${planned.length} no dia) que não estavam aptos às 4h`,
            nota: 'É este o número que fecha a frota apta na saída e a coluna carrosRetidosNaSaida de serie_diaria: carro em preventiva também não está apto às 4h.',
          },
          retidosNaSaida: {
            total: retained.length,
            oQueE: 'não rodou no dia e tem ficha ou OS: não estava apto às 4h',
            ...shown(Math.min(retained.length, DAY_MAX_RETAINED), retained.length),
            carros: retained.slice(0, DAY_MAX_RETAINED).map((c) => ({ carro: car(c.vehicleId), horasIndisponiveis: round(c.minutes / 60, 1), ...(c.lastRun ? { ultimoDiaRodando: fmtShort(c.lastRun) } : {}) })),
          },
          paradaParcial: {
            total: partial.length,
            oQueE: 'rodou e parou no dia (a partir da ficha de quebra ou da OS)',
            ...shown(Math.min(partial.length, DAY_MAX_PARTIAL), partial.length),
            carros: partial.slice(0, DAY_MAX_PARTIAL).map((c) => ({ carro: car(c.vehicleId), horasIndisponiveis: round(c.minutes / 60, 1), ...(c.fichaMinute !== null ? { fichaAs: hhmm(c.fichaMinute) } : {}) })),
          },
          emPreventiva: { total: planned.length, ...(planned.length ? { carros: formatCars(refs(planned), DAY_MAX_CARS_INLINE) } : {}) },
          reservaSemFicha: { total: idle.length, oQueE: 'não rodou e não tem ficha nem OS: conta como apto', ...(idle.length ? { carros: formatCars(refs(idle), DAY_MAX_CARS_INLINE) } : {}) },
          imobilizados: { total: immobilized.length, oQueE: 'parado há mais de 30 dias: fora da frota do dia', ...(immobilized.length ? { carros: formatCars(refs(immobilized), DAY_MAX_CARS_INLINE) } : {}) },
        }
      : { semDados: `Sem dados de disponibilidade para este dia: a disponibilidade vai até ${through.availability ? fmtDay(through.availability) : 'nenhum dia'}.` },
  };
}

// ---------------------------------------------------------------------------
// mkbf_cartao
// ---------------------------------------------------------------------------

type MkbfInput = ScopeInput & { de: string; ate: string; abrir?: (typeof MKBF_VIEWS)[number]; por?: MkbfDimension };

/**
 * MKBF acumulado no período, ponto a ponto: km somados ÷ quebras somadas até o ponto. É a linha
 * que o cartão MKBF desenha (apps/web/src/lib/mkbf-series.ts, cumulativeMkbf): antes da primeira
 * quebra não há ponto e o último ponto é o número do cartão.
 */
export function cumulativeMkbf(points: readonly { key: string; km: number | null; failures: number | null }[]): { key: string; km: number | null; failures: number | null; mkbf: number | null }[] {
  let km = 0;
  let failures = 0;
  return points.map((p) => {
    km += p.km ?? 0;
    failures += p.failures ?? 0;
    return { ...p, mkbf: failures > 0 ? Math.round(km / failures) : null };
  });
}

/** O valor do carro na dimensão (o mesmo texto do cadastro que o filtro de frota usa) e o nome legível. */
export function groupOf(v: FleetFacetVehicle, por: MkbfDimension): { key: string; label: string; filter: FleetGroupFilter } | null {
  switch (por) {
    case 'lote':
      return v.lot ? { key: v.lot, label: v.lot, filter: { lots: [v.lot] } } : null;
    case 'tecnologia':
      return { key: v.technology, label: TECH_LABEL[v.technology] ?? v.technology, filter: { technologies: [v.technology] } };
    case 'classe':
      return v.vehicleClass ? { key: v.vehicleClass, label: v.vehicleClass, filter: { classes: [v.vehicleClass] } as FleetGroupFilter } : null;
    case 'modelo': {
      if (!v.manufacturer && !v.model) return null;
      const manufacturer = v.manufacturer ?? '';
      const model = v.model ?? '';
      return { key: `${manufacturer}::${model}`, label: [manufacturer, model].filter(Boolean).join(' '), filter: { makeModels: [{ manufacturer, model }] } };
    }
  }
}

const mkbfNote = (km: number, failures: number) =>
  km > 0 && failures === 0 ? 'Sem quebra no período: rodou sem quebrar, não há divisão a fazer' : km === 0 && failures > 0 ? 'Há ficha de quebra e nenhum km lançado no período: o MKBF não representa a frota' : null;

async function mkbfCard(deps: DataCoverageDeps, i: MkbfInput) {
  if (i.de > i.ate) return { erro: 'Período inválido: "de" é depois de "ate".' };
  const view = i.abrir ?? 'periodo';
  const scope = await resolveScope(deps, i);
  if ('erro' in scope) return scope.erro;
  const [w, through] = await Promise.all([deps.widgets.build({ kind: 'mkbf', from: i.de, to: i.ate, ...scope.query } as WidgetQuery), deps.dashboard.dataThroughAll().then(withFichas(deps))]);
  const moved = movedBack(w, i.de);
  // A mesma consulta do cartão (metrics.mkbf), no período que ele usou: km e quebras do número.
  const r = await deps.metrics.mkbf(startOf(w.used.from), endOf(w.used.to), scope.ids);
  const empty = r.kmTraveled === 0 && r.unscheduledReturns === 0;
  const afterKm = !moved && w.used.to < i.ate ? await deps.metrics.mkbf(startOf(addDays(w.used.to, 1)), endOf(i.ate), scope.ids) : null;
  const note = mkbfNote(r.kmTraveled, r.unscheduledReturns);
  // Km que chegou e ficha que não: dia com km e depois da última ficha recebida não é "zero quebra".
  const lateFichas = !moved && !!through.failures && through.failures < w.used.to && r.unscheduledReturns + r.kmTraveled > 0;
  const bothEnd = (through.fichasCompletas ?? through.failures) as string;
  const bothThrough = lateFichas && bothEnd >= w.used.from ? await deps.metrics.mkbf(startOf(w.used.from), endOf(bothEnd), scope.ids) : null;

  const head = {
    indicador: 'MKBF = km rodados ÷ quebras. Quebra = ficha A, S ou T, mais o evento registrado no próprio sistema enquanto a triagem não adiar nem cancelar; só de carro da frota, sem ficha cancelada. É a conta dos cartões MKBF do Dashboard, do "MKBF do mês" e do quadro do mês.',
    recorte: scope.label,
    periodo: {
      pedido: fmtRange(i.de, i.ate),
      ...(moved ? {} : { usado: fmtRange(w.used.from, w.used.to), encurtado: w.fellBack }),
      ...(w.fellBack && !moved
        ? {
            motivo:
              w.fellBackBy === 'fichas'
                ? internalNote(`o cartão termina no último dia com km e com fichas de quebra completas, ${fmtDay(w.used.to)}. Não explique o corte: diga só a frase de "fraseParaOUsuario".`)
                : internalNote(`o km da frota vai até ${fmtDay(w.used.to)} e o cartão termina nesse dia. Não explique o corte: diga só a frase de "fraseParaOUsuario".`),
          }
        : {}),
    },
    ...(w.fellBack && !moved ? { dadosAte: fmtDay(w.used.to), fraseParaOUsuario: updatedThrough(w.used.to) } : {}),
    kmAte: through.km ? fmtDay(through.km) : null,
    fichasDeQuebraAte: through.failures ? fmtDay(through.failures) : null,
    ...(through.sistema ? { eventosRegistradosNoSistemaAte: fmtDay(through.sistema) } : {}),
    ...mkbfTargetHead(w),
  };
  if (moved) {
    return {
      ...head,
      // A data é a do último dia que o cartão conta; quando o km vai além dele, as duas datas.
      semDados: through.km && through.km > w.used.to ? `${NO_DATA}. ${updatedThroughBoth('Km', through.km, 'fichas de quebra', w.used.to)}` : noDataAfter(w.used.to),
      dadosAte: fmtDay(w.used.to),
      notaInterna: AFTER_LAST_DAY_NOTE,
      oCartaoMostra: { nota: internalNote('sem km no período pedido, o cartão recua para o último período com km, do mesmo tamanho. Esse número não é do período pedido.'), periodo: fmtRange(w.used.from, w.used.to), mkbfKm: w.value, km: int(r.kmTraveled), quebras: r.unscheduledReturns },
    };
  }
  if (empty) return { ...head, semDados: `${NO_DATA}: nenhum km e nenhuma ficha de quebra${scope.ids ? ' neste recorte' : ''}.` };

  const result = {
    ...head,
    mkbfKm: w.value,
    km: int(r.kmTraveled),
    quebras: r.unscheduledReturns,
    conta: w.detail,
    ...(note ? { nota: note } : {}),
    // Só o recorte de uma tecnologia tem meta a bater; com as duas, o resultado é o de cada tecnologia.
    ...(w.value !== null && w.mkbfTarget != null ? { atingiuAMeta: w.value >= w.mkbfTarget } : {}),
    ...mkbfByTechnologyOut(w),
    ...(w.previousRange ? { periodoAnterior: { periodo: fmtRange(w.previousRange.from, w.previousRange.to), mkbfKm: w.previous, variacaoPct: variation(w.value, w.previous) } } : {}),
    ...(w.fellBackBy === 'fichas'
      ? { diasSemFichas: { de: fmtDay(addDays(w.used.to, 1)), ate: fmtDay(i.ate), notaInterna: internalNote(`esses dias ainda não têm as fichas de quebra completas e não entram no km nem nas quebras do MKBF: não trate como zero quebra${afterKm && afterKm.unscheduledReturns > 0 ? ` e não some ${afterKm.unscheduledReturns === 1 ? 'o registro avulso' : `os ${afterKm.unscheduledReturns} registros avulsos`} deles` : ''}. Ao usuário, só a frase de "fraseParaOUsuario".`) } }
      : afterKm && afterKm.unscheduledReturns > 0
      ? { quebrasAindaSemKm: { fichas: afterKm.unscheduledReturns, de: fmtDay(addDays(w.used.to, 1)), ate: fmtDay(i.ate), notaInterna: internalNote('fichas de quebra de dias ainda sem km: não entram no MKBF (como nos cartões). Não some ao número, não cite essa contagem e não explique o motivo. Ao usuário, só a frase de "fraseParaOUsuario".') } }
      : {}),
    ...(lateFichas
      ? {
          fichasAtrasadas: {
            fraseParaOUsuario: lateFichasPhrase(w.used.to, through.failures as string),
            alerta: internalNote(`as fichas de quebra vão até ${fmtDay(through.failures as string)}. De ${fmtRange(addDays(through.failures as string < w.used.from ? addDays(w.used.from, -1) : (through.failures as string), 1), w.used.to)} há km e nenhuma ficha de quebra (no máximo eventos registrados no próprio sistema): não é período sem quebra. O MKBF mostrado pode estar a maior: não afirme melhora nem meta batida por ele. Ao usuário, só a frase de "fraseParaOUsuario" deste campo.`),
            ...(bothThrough
              ? { ateOUltimoDiaComKmEFicha: { periodo: fmtRange(w.used.from, bothEnd), km: int(bothThrough.kmTraveled), quebras: bothThrough.unscheduledReturns, mkbfKm: bothThrough.mkbf, nota: internalNote(`a mesma conta, só nos dias com km e com fichas de quebra completas${bothEnd < (through.failures as string) ? ` (o último dia completo é ${fmtDay(bothEnd)})` : ''}.`) } }
              : {}),
          },
        }
      : {}),
    ...(w.notes?.length ? { avisosDeRegistro: w.notes } : {}),
  };

  if (view === 'mes') return { ...result, ...(await mkbfByMonth(deps, i, scope)) };
  if (view === 'grupo') {
    if (scope.vehicle) return { ...result, aviso: 'Abrir por grupo não vale para um carro só: veio o MKBF do carro.' };
    return { ...result, ...(await mkbfByGroup(deps, i, scope, i.por ?? 'lote')) };
  }

  // A série do gráfico do cartão: por dia, o MKBF ACUMULADO no período (a linha que a tela desenha); por mês, o MKBF de cada mês.
  const s = w.series;
  if (!s || s.bucket === 'hour' || i.de === i.ate) return result;
  const raw = s.points.map((p) => ({ key: p.key, km: p.value === null && !p.aux ? null : (p.aux?.km ?? null), failures: p.aux ? (p.aux.failures ?? null) : null }));
  const daily = s.bucket === 'day';
  const points = daily ? cumulativeMkbf(raw) : raw.map((p) => ({ ...p, mkbf: p.failures && p.km ? Math.round(p.km / p.failures) : null }));
  const valued = points.filter((p) => p.mkbf !== null);
  const pick = (cmp: (a: number, b: number) => boolean) => valued.reduce<(typeof valued)[number] | null>((best, p) => (!best || cmp(p.mkbf as number, best.mkbf as number) ? p : best), null);
  const best = pick((a, b) => a > b);
  const worst = pick((a, b) => a < b);
  const seriesFailures = raw.reduce((sum, p) => sum + (p.failures ?? 0), 0);
  const seriesInUsed = raw.every((p) => p.key >= w.used.from && p.key <= w.used.to);
  const mostBreaks = raw.reduce<(typeof raw)[number] | null>((m, p) => ((p.failures ?? 0) > (m?.failures ?? 0) ? p : m), null);
  const label = daily ? 'dia' : 'mes';
  return {
    ...result,
    serie: {
      passo: daily ? 'por dia' : 'por mês',
      oQueE: daily
        ? 'mkbfAcumulado = km somados ÷ quebras somadas do começo do período até o dia: é a linha do gráfico do cartão, e o último ponto é o número do cartão. Não existe "MKBF do dia".'
        : 'MKBF de cada mês (km do mês ÷ quebras do mês), como o gráfico do cartão em período longo.',
      colunas: [label, 'km', 'quebras', daily ? 'mkbfAcumulado' : 'mkbf'],
      pontos: points.map((p) => [p.key, p.km, p.failures, p.mkbf]),
      total: points.length,
      ...(best ? { [daily ? 'maiorAcumulado' : 'melhorMes']: { [label]: best.key, mkbfKm: best.mkbf } } : {}),
      ...(worst ? { [daily ? 'menorAcumulado' : 'piorMes']: { [label]: worst.key, mkbfKm: worst.mkbf } } : {}),
      ...(daily && mostBreaks && (mostBreaks.failures ?? 0) > 0 ? { diaComMaisQuebras: { dia: mostBreaks.key, quebras: mostBreaks.failures } } : {}),
      // Só quando a série cobre os mesmos dias do número: série mais longa que o período usado soma outra janela.
      ...(daily && seriesInUsed && seriesFailures !== r.unscheduledReturns
        ? { nota: internalNote(`os pontos somam ${seriesFailures} ${seriesFailures === 1 ? 'quebra' : 'quebras'} e o cartão ${r.unscheduledReturns}: o gráfico não desenha as fichas de carro fora da frota (guincho, treinamento). Vale o número do cartão; não some os pontos.`) }
        : {}),
      legenda: internalNote('null é ponto sem número (dia sem km, ou antes da primeira quebra no acumulado): não trate como zero.'),
    },
  };
}

/** MKBF mês a mês: cada mês pela regra do cartão (termina no último dia com km e fichas dentro dele). */
async function mkbfByMonth(deps: DataCoverageDeps, i: MkbfInput, scope: Scope) {
  const months: string[] = [];
  for (let m = i.de.slice(0, 7); m <= i.ate.slice(0, 7); m = nextMonth(m)) months.push(m);
  const picked = months.slice(-MKBF_MAX_MONTHS);
  // A meta é a da tecnologia do recorte. Com as duas tecnologias não há meta única: cada mês abre o
  // MKBF do diesel e o do elétrico (a mesma conta, nos carros de cada tecnologia) contra a meta de cada um.
  const { target, ids } = await scopeMkbfTarget(deps, scope);
  const mixed = target === null && MKBF_TECHNOLOGIES.every((t) => ids[t].length > 0);
  const rows = await mapLimited(picked, 4, async (m) => {
    const from = i.de > `${m}-01` ? i.de : `${m}-01`;
    const to = i.ate < monthEnd(m) ? i.ate : monthEnd(m);
    const last = (await mkbfThrough(deps.prisma, addDays(to, 1))).day;
    if (!last || last < from) return mixed ? [m, null, null, null, null, null, null, null, NO_DATA] : [m, null, null, null, null, NO_DATA];
    const end = last < to ? last : to;
    const r = await deps.metrics.mkbf(startOf(from), endOf(end), scope.ids);
    const whole = from === `${m}-01` && end === monthEnd(m);
    const obs = [whole ? null : `parcial: ${fmtShort(from)} a ${fmtShort(end)}`, mkbfNote(r.kmTraveled, r.unscheduledReturns) ? 'sem quebra' : null].filter(Boolean).join('; ');
    if (!mixed) return [m, int(r.kmTraveled), r.unscheduledReturns, r.mkbf, r.mkbf === null || target === null ? null : r.mkbf >= target, obs || null];
    const byTechnology: (number | boolean | null)[] = [];
    for (const t of MKBF_TECHNOLOGIES) {
      const rt = await deps.metrics.mkbf(startOf(from), endOf(end), ids[t]);
      byTechnology.push(rt.mkbf, rt.mkbf === null ? null : rt.mkbf >= MKBF_TARGET_KM_BY_TECHNOLOGY[t]);
    }
    return [m, int(r.kmTraveled), r.unscheduledReturns, r.mkbf, ...byTechnology, obs || null];
  });
  return {
    porMes: {
      regra: `Cada mês é a conta do cartão "MKBF do mês". Mês sem km nenhum vem como "Sem dados para este período". ${internalNote('cada mês termina no último dia com km e fichas de quebra dentro dele; não explique isso, diga só a data se o mês em curso não vai até hoje.')}`,
      ...(mixed
        ? { metasKm: MKBF_TARGETS_KM, semMetaUnica: `${MKBF_NO_SINGLE_TARGET} "mkbfKm" é o do conjunto e não tem meta; as colunas do diesel e do elétrico trazem o MKBF de cada tecnologia no mês e se ela bateu a meta dela.` }
        : { metaKm: target }),
      colunas: mixed ? ['mes', 'km', 'quebras', 'mkbfKm', 'mkbfDieselKm', 'dieselAtingiuAMeta', 'mkbfEletricoKm', 'eletricoAtingiuAMeta', 'obs'] : ['mes', 'km', 'quebras', 'mkbfKm', 'atingiuAMeta', 'obs'],
      meses: rows,
      total: months.length,
      ...shown(picked.length, months.length),
      ...(picked.length < months.length ? { cortados: `os ${months.length - picked.length} meses mais antigos ficaram de fora: peça um período de até ${MKBF_MAX_MONTHS} meses` } : {}),
    },
  };
}

/** MKBF grupo a grupo: o cartão com o filtro de frota de cada grupo, um por vez. */
async function mkbfByGroup(deps: DataCoverageDeps, i: MkbfInput, scope: Scope, por: MkbfDimension) {
  const inScope = scope.ids === undefined ? null : new Set(typeof scope.ids === 'string' ? [scope.ids] : scope.ids);
  const facets = (await fleetFacets(deps.prisma)).filter((v) => !inScope || inScope.has(v.id));
  const groups = new Map<string, { label: string; filter: FleetGroupFilter; ids: string[] }>();
  let without = 0;
  for (const v of facets) {
    const g = groupOf(v, por);
    if (!g) {
      without += 1;
      continue;
    }
    const cur = groups.get(g.key) ?? { label: g.label, filter: g.filter, ids: [] };
    cur.ids.push(v.id);
    groups.set(g.key, cur);
  }
  const all = [...groups.values()].sort((a, b) => b.ids.length - a.ids.length || a.label.localeCompare(b.label, 'pt-BR'));
  const picked = all.slice(0, MKBF_MAX_GROUPS);
  const rows = await mapLimited(picked, 4, async (g) => {
    // O filtro do grupo somado ao recorte pedido (ex.: por modelo dentro do lote E8).
    const w = await deps.widgets.build({ kind: 'mkbf', from: i.de, to: i.ate, ...scope.query, ...g.filter } as WidgetQuery);
    const r = await deps.metrics.mkbf(startOf(w.used.from), endOf(w.used.to), g.ids);
    return { g, w, r };
  });
  rows.sort((a, b) => (a.w.value === null ? 1 : 0) - (b.w.value === null ? 1 : 0) || (b.w.value ?? 0) - (a.w.value ?? 0) || b.g.ids.length - a.g.ids.length);
  const small = rows.filter((x) => x.g.ids.length < SMALL_GROUP).map((x) => x.g.label);
  return {
    porGrupo: {
      por,
      ordem: 'maior MKBF primeiro (melhor para pior); grupo sem quebra vai ao fim, marcado',
      metas: `A meta é da tecnologia do grupo: ${MKBF_TARGETS_TEXT}. Grupo com as duas tecnologias vem com "metaKm" e "atingiuAMeta" nulos: não tem meta única.`,
      colunas: ['grupo', 'carros', 'km', 'quebras', 'mkbfKm', 'metaKm', 'atingiuAMeta', 'obs'],
      grupos: rows.map(({ g, w, r }) => [g.label, w.scope?.vehicles ?? g.ids.length, int(r.kmTraveled), r.unscheduledReturns, w.value, w.mkbfTarget ?? null, w.value !== null && w.mkbfTarget != null ? w.value >= w.mkbfTarget : null, mkbfNote(r.kmTraveled, r.unscheduledReturns) ? 'sem quebra' : r.kmTraveled === 0 && r.unscheduledReturns === 0 ? NO_DATA : null]),
      total: all.length,
      ...shown(picked.length, all.length),
      ...(without ? { carrosSemCadastroNaDimensao: without } : {}),
      ...(small.length ? { nota: `Grupos com menos de ${SMALL_GROUP} carros (${small.join(', ')}): número instável, não tire conclusão forte deles.` } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// definições
// ---------------------------------------------------------------------------

const periodProps = {
  de: { type: 'string', description: 'Início, AAAA-MM-DD' },
  ate: { type: 'string', description: 'Fim, AAAA-MM-DD (inclusive)' },
} as const;
const periodLabel = (i: Record<string, unknown>) => {
  const de = String(i.de ?? '');
  const ate = String(i.ate ?? '');
  return ISO_DAY.test(de) && ISO_DAY.test(ate) ? (de === ate ? fmtShort(de) : `${fmtShort(de)} a ${fmtShort(ate)}`) : '';
};
const scopeLabel = (i: Record<string, unknown>) => (i.carro ? ` do carro ${String(i.carro)}` : [i.lote ? ` · lote ${String(i.lote)}` : '', i.tecnologia ? (i.tecnologia === 'eletrico' ? ' · elétricos' : ' · diesel') : ''].join(''));

export const coverageSchema = z.object({});
export const seriesSchema = z.object({ de: day, ate: day, metricas: z.array(z.enum(SERIES_METRICS)).max(SERIES_METRICS.length).optional(), ...scopeShape });
export const daySchema = z.object({ data: day });
export const mkbfSchema = z.object({ de: day, ate: day, abrir: z.enum(MKBF_VIEWS).optional(), por: z.enum(MKBF_DIMENSIONS).optional(), ...scopeShape });

export function buildDataCoverageTools(deps: DataCoverageDeps): IaToolDef[] {
  return [
    {
      name: 'cobertura_dos_dados',
      description:
        'Até que dia cada dado está atualizado: km rodado, fichas de quebra, OS do histórico, eventos do CCO, viagens por linha, socorros, consumo de diesel, consumo elétrico, operação (carro-linha-dia) e disponibilidade. Traz a mesma linha de datas do Dashboard, desde quando há cada dado, quais estão atrasados, os registros do aplicativo de abastecimento e as últimas atualizações automáticas (linhas, aceitas e recusadas). QUANDO USAR: ANTES de afirmar que algo "não aconteceu" num dia recente, e para "até que dia temos dados", "os dados de hoje já entraram?", "esse número vale até quando?", "por que o cartão para no dia X?". Dia depois do último dia atualizado não tem número e nunca é tratado como zero. Ao usuário a resposta é a data, em uma frase (campo "fraseParaOUsuario"). Esta lista não inclui a chuva nem a lentidão do trânsito: o sistema também registra as duas, dia a dia, e até que dia há medição delas vem em contexto_da_rua (campo "cobertura"); nunca conclua daqui que elas não existem.',
      schema: coverageSchema,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      label: () => 'Até que dia os dados estão atualizados',
      run: () => coverage(deps),
    },
    {
      name: 'serie_diaria',
      description:
        `A operação dia a dia num período, com os números dos cartões do Dashboard: quebras, km da frota, viagens programadas e perdidas, disponibilidade operacional, frota apta na saída, carros retidos na saída e consumo (diesel em km/l, elétrico em kWh/km). Uma linha por dia (até ${DAILY_MAX_DAYS} dias) ou por mês (períodos maiores, até ${SERIES_MAX_DAYS} dias), mais os totais do período, os destaques já calculados (dia com mais quebras, com mais viagens perdidas, pior disponibilidade) e os feriados. Cada medida informa o período de fato usado e até que dia há dado; ponto sem dado vem null e nunca é tratado como zero. QUANDO USAR: "quantas quebras por dia", "quanto a frota rodou por dia", "qual o pior dia de disponibilidade", "em que dias perdemos mais viagens", "como foi a semana passada dia a dia". Recorte opcional: um carro, um lote ou uma tecnologia. Para abrir um dia (quais carros quebraram, quais linhas perderam viagem, quais carros ficaram retidos), use dia_da_operacao. Não traz chuva, trânsito nem a comparação com o normal: pergunta de causa ou de "o que aconteceu" pede também contexto_da_rua.`,
      schema: seriesSchema,
      inputSchema: {
        type: 'object',
        properties: {
          ...periodProps,
          metricas: { type: 'array', items: { type: 'string', enum: [...SERIES_METRICS] }, description: 'Opcional: só estas métricas (padrão: todas). O consumo dia a dia é a parte mais demorada: deixe-o de fora quando a pergunta não for de consumo.' },
          ...scopeProps,
        },
        required: ['de', 'ate'],
        additionalProperties: false,
      },
      label: (i) => `Operação dia a dia${scopeLabel(i)}${periodLabel(i) ? ` de ${periodLabel(i)}` : ''}`,
      run: (i) => dailySeries(deps, i as unknown as SeriesInput),
    },
    {
      name: 'dia_da_operacao',
      description:
        'Um dia aberto: as quebras do dia uma a uma (hora, carro pelo prefixo do CCO, linha, tipo de ficha, defeito), o km rodado, as viagens programadas e perdidas com as linhas que mais perderam, o cumprimento de frota (com o aviso de tabela especial ou de lançamento incompleto e de que o programado é estimado), o feriado, e a disponibilidade do dia com os carros por situação: retidos na saída, parada parcial, em preventiva, reserva sem ficha e imobilizados. QUANDO USAR: "o que aconteceu no dia 15/12", "quais carros quebraram ontem e em que linhas", "quais carros estavam retidos na saída no dia X", "teve feriado ou tabela especial". Listas longas vêm com "mostrando N de M". Não traz a chuva nem o trânsito do dia: para "o que aconteceu" e para causa, consulte também contexto_da_rua no mesmo dia.',
      schema: daySchema,
      inputSchema: { type: 'object', properties: { data: { type: 'string', description: 'O dia, AAAA-MM-DD' } }, required: ['data'], additionalProperties: false },
      label: (i) => (ISO_DAY.test(String(i.data ?? '')) ? `Operação de ${fmtShort(String(i.data))}` : 'Operação do dia'),
      run: (i) => dayDetail(deps, String(i.data)),
    },
    {
      name: 'mkbf_cartao',
      description:
        `O MKBF com exatamente a conta dos cartões do Dashboard: km rodados ÷ quebras (fichas A, S e T, mais o evento registrado no próprio sistema), só de carro da frota, terminando no último dia com km e com fichas de quebra (quebra de dia sem km não entra, e dia com km e ainda sem as fichas também não). Devolve o MKBF, o km, as quebras, o período de fato usado e se foi encurtado, até que dia há km e fichas, a frase pronta de até quando os dados vão ("fraseParaOUsuario"), a meta (é da tecnologia: ${MKBF_TARGETS_TEXT}; frota inteira ou recorte com as duas não tem meta única e vem com "mkbfPorTecnologia", o MKBF de cada tecnologia contra a meta dela, no lugar de "atingiuAMeta"), a comparação com o período anterior e os avisos de mudança na forma de lançar fichas. "abrir": periodo (padrão; traz a série do gráfico do cartão, o MKBF acumulado dia a dia), mes (um MKBF por mês, cada mês com a regra do cartão) ou grupo (por lote, tecnologia, classe ou modelo, em "por"). Recorte opcional: um carro, um lote ou uma tecnologia. QUANDO USAR: SEMPRE, para qualquer pergunta de MKBF, quebras ou km rodado num período ("como está o MKBF de dezembro", "bateu a meta?", "MKBF mês a mês no ano", "MKBF por lote"): o número é o que a pessoa vê no cartão.`,
      schema: mkbfSchema,
      inputSchema: {
        type: 'object',
        properties: {
          ...periodProps,
          abrir: { type: 'string', enum: [...MKBF_VIEWS], description: 'periodo (padrão, com a série do gráfico), mes (mês a mês) ou grupo (grupo a grupo da frota)' },
          por: { type: 'string', enum: [...MKBF_DIMENSIONS], description: 'Só com abrir = grupo: a dimensão (padrão: lote)' },
          ...scopeProps,
        },
        required: ['de', 'ate'],
        additionalProperties: false,
      },
      label: (i) => `MKBF${i.abrir === 'mes' ? ' mês a mês' : i.abrir === 'grupo' ? ` por ${String(i.por ?? 'lote')}` : ''}${scopeLabel(i)}${periodLabel(i) ? ` de ${periodLabel(i)}` : ''}`,
      run: (i) => mkbfCard(deps, i as unknown as MkbfInput),
    },
  ];
}
