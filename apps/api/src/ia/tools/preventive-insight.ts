import { z } from 'zod';
import { clampedInt, lotTextInput, techLowerInput } from './common';
import {
  PREVENTIVE_MAX_RANGE_MONTHS,
  PREVENTIVE_RANGE_BAND_LABELS,
  PREVENTIVE_UPCOMING_DAYS,
  SCHEDULE_STATUS_LABELS,
  VEHICLE_CLASS_LABELS,
  VEHICLE_TECHNOLOGY_LABELS,
  preventiveAdherenceTone,
  type FleetGroupFilter,
  type FleetMakeModel,
  type PreventiveBurndown,
  type PreventiveBurndownItem,
  type PreventiveBurndownQuery,
  type PreventiveBurndownStatus,
  type PreventiveRange,
  type PreventiveRangeBand,
  type PreventiveRangeItem,
  type ScheduleStatus,
  type VehicleClass,
} from '@app/shared';
import type { PrismaService } from '../../prisma/prisma.service';
import { fleetFacets, resolveFleetGroup } from '../../dashboard/fleet-group';
import {
  HISTORY_DAYS,
  MATCH_MARGIN_DAYS,
  TOLERANCE_FRESH_DAYS,
  brtDay,
  brtStart,
  computePreventiveBurndown,
  dayNum,
  dayOf,
  monthBounds,
  monthsBetween,
  preventiveRangeWindows,
  rangeStart,
  shiftMonth,
  windowsBetween,
  type BurndownPackage,
  type BurndownService,
  type BurndownVehicle,
  type RangeWindow,
} from '../../dashboard/preventive-burndown';
import type { IaToolDef } from '../ia-tools.service';
import { fleetText } from '../preventive-facts';
import { CAR_REF_DESCRIPTION, carNotFound, resolveVehicleRef } from './car-ref';

/**
 * Ferramentas de preventiva da ia.Transppass. Três consultas, nenhuma conta própria:
 *
 *  - preventivas_na_tolerancia: a lista "Preventivas na tolerância" (telas de Eventos e de
 *    Preventiva), linha a linha, de PreventiveBurndownService.range() (GET
 *    /dashboard/preventive-range): a faixa de cada carro (Próximo ao prazo, Dentro do prazo,
 *    Próximo do limite, Vencida), os contadores, quem dá para encaixar agora e as encaixadas em
 *    andamento;
 *  - preventivas_aderencia: o cartão "Preventivas planejadas x executadas" do Dashboard e a
 *    gaveta "Ver carros", de PreventiveBurndownService.build() (GET
 *    /dashboard/preventive-burndown), com período de vários meses e o recorte da frota
 *    (lote, tecnologia, classe, modelo) resolvido pela mesma função dos indicadores;
 *  - preventiva_carro: a situação da preventiva de UM carro pelo mesmo motor (as funções puras
 *    de dashboard/preventive-burndown.ts sobre a carga de PreventiveBurndownService.load()).
 *
 * UMA definição de "Vencida", a da tela Preventivas na tolerância: o km do carro passou do
 * limite de cima da tolerância do pacote sem serviço casado, e o carro ainda não entrou na faixa
 * da janela seguinte. "Atrasada" é a palavra do cartão do Dashboard: o gatilho já foi alcançado
 * sem serviço (pode ainda estar dentro da tolerância). As duas nunca se misturam aqui.
 *
 * Corrige o erro do raio-x e da ficha do carro ("próxima preventiva em X km" para carro que
 * pulou a preventiva): ali a conta olha só o menor gatilho ACIMA do km atual (nextTrigger), sem
 * conferir se a janela anterior teve serviço. Aqui a janela atual do carro, a que ficou sem
 * serviço e a que foi perdida vêm do casamento janela × serviço do cartão.
 */

/** Itens por lista sem pedido; teto do pedido. */
export const LIST_DEFAULT = 25;
export const LIST_MAX = 80;
/** Meses de janelas do carro em preventiva_carro. */
export const CAR_MONTHS_DEFAULT = 6;
export const CAR_MONTHS_MAX = 12;
/** A partir de quantos dias sem ficha de preventiva nova a saída avisa que o executado pode estar incompleto. */
export const FICHA_GAP_DAYS = 3;
/** Acima disto a saída encolhe as listas (e diz que encolheu): o chat corta em 14.000 caracteres. */
export const MAX_OUT_CHARS = 11_000;

type VehicleRef = { id: string; code: string; ccoPrefix: string | null; plate: string | null };

/** O que as ferramentas usam do PreventiveBurndownService (o de verdade ou o de mentira dos testes). */
export interface BurndownReader {
  build(query: PreventiveBurndownQuery, now?: Date): Promise<PreventiveBurndown>;
  range(now?: Date): Promise<PreventiveRange>;
  load(month: string, now?: Date, monthsBack?: number): Promise<{ vehicles: BurndownVehicle[]; services: BurndownService[] }>;
}

export interface PreventiveInsightDeps {
  prisma: PrismaService;
  /** PreventiveBurndownService: o mesmo do cartão do Dashboard e da lista Preventivas na tolerância. */
  burndown: BurndownReader;
  /** Acha o carro pelo prefixo do CCO, número interno ou placa. Padrão: resolveVehicleRef (car-ref.ts). */
  resolveVehicle?: (ref: string) => Promise<VehicleRef | null>;
  /** Relógio injetável para os testes. */
  now?: () => Date;
}

// --- Texto --------------------------------------------------------------------------

const MONTHS_PT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
/** "2026-12-21" → "21/12/2026". */
export const fmtDay = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;
/** "2026-12" → "dez/2026". */
export const fmtMonth = (month: string) => `${MONTHS_PT[Number(month.slice(5, 7)) - 1] ?? month}/${month.slice(0, 4)}`;
const carOf = (v: { vehicleCode: string; ccoPrefix: string | null }) => v.ccoPrefix ?? v.vehicleCode;
const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
/** 322500 → "322.500". */
export const fmtKm = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const hours = (minutes: number) => `~${Math.round((minutes / 60) * 10) / 10} h`.replace('.', ',');

/** A lista cortada diz o total: "mostrando 25 de 74". */
export function shown<T>(all: readonly T[], limit: number, from = 1): { total: number; mostrando: string; itens: T[]; proximos?: string } {
  const start = Math.min(Math.max(1, from), Math.max(1, all.length)) - 1;
  const itens = all.slice(start, start + limit);
  const end = start + itens.length;
  return {
    total: all.length,
    mostrando: itens.length === all.length ? `todos (${all.length})` : start > 0 ? `mostrando ${itens.length} de ${all.length} (do ${start + 1}º ao ${end}º)` : `mostrando ${itens.length} de ${all.length}`,
    itens,
    ...(end < all.length ? { proximos: `para ver os seguintes, repita a consulta com aPartirDe = ${end + 1}` } : {}),
  };
}

/** Os nomes das faixas na tela (PREVENTIVE_RANGE_BAND_LABELS) e a chave de entrada de cada uma. */
export const FAIXAS = ['proximo_ao_prazo', 'dentro_do_prazo', 'proximo_do_limite', 'vencida'] as const;
export type Faixa = (typeof FAIXAS)[number];
const BAND_OF: Record<Faixa, PreventiveRangeBand> = { proximo_ao_prazo: 'opportunity', dentro_do_prazo: 'due', proximo_do_limite: 'limit', vencida: 'overdue' };
const bandLabel = (b: PreventiveRangeBand) => PREVENTIVE_RANGE_BAND_LABELS[b];

/** Os nomes da gaveta do cartão (dicionário da tela, burndown.status). */
export const STATUS_LABEL: Record<PreventiveBurndownStatus, string> = { done: 'Executada no prazo', late: 'Executada com atraso', overdue: 'Atrasada', pending: 'A vencer' };
const SOURCE_LABEL = { ficha: 'ficha de preventiva', os: 'OS do sistema' } as const;
const SITUACAO_META = { good: 'na meta', warn: 'perto da meta', danger: 'abaixo da meta' } as const;
/** Carro rodando (a mesma lista do serviço): fora destes estados ele está indisponível. */
const RUNNING = new Set<string>(['AVAILABLE', 'IN_LINE']);
const OPEN_SCHEDULE: ScheduleStatus[] = ['PLANNED', 'CONFIRMED', 'IN_EXECUTION'];
const scheduleLabel = (s: ScheduleStatus | null | undefined) => (s ? `parada ${SCHEDULE_STATUS_LABELS[s].toLowerCase()}` : 'sem parada programada');

export const VOCABULARIO =
  'Vencida = o km do carro passou do limite de cima da tolerância do pacote sem serviço (selo da lista Preventivas na tolerância). Atrasada = o gatilho de km já foi alcançado e o serviço ainda não veio; pode estar dentro da tolerância (cartão do Dashboard). Herdada = venceu antes do período e chegou a ele sem serviço; fica fora da aderência. Janela perdida = ficou sem serviço e o carro já entrou na faixa da janela seguinte: não tem mais como ser executada.';

// --- Recorte da frota ---------------------------------------------------------------

export const TECNOLOGIAS = ['diesel', 'eletrico'] as const;
const TECH_OF = { diesel: 'DIESEL', eletrico: 'EBUS' } as const;
const LOT_BY_PREFIX: Record<string, string> = { '80': 'AR9', '81': 'E8' };

const recorteShape = {
  lote: lotTextInput.optional(),
  tecnologia: techLowerInput.optional(),
  classe: z.string().trim().min(2).max(40).optional(),
  modelo: z.string().trim().min(2).max(60).optional(),
};
const recorteJson = {
  lote: { type: 'string', description: 'Lote de operação: E8 ou AR9 (aceita também 81 e 80, o começo do prefixo do CCO).' },
  tecnologia: { type: 'string', enum: [...TECNOLOGIAS], description: 'Tecnologia do carro: diesel ou eletrico.' },
  classe: { type: 'string', description: 'Classe do carro como a tela escreve: "Padron 13M", "Básico 12M", "Articulado 18M", "ePadron 15M"... "Padron" pega as duas classes Padron.' },
  modelo: { type: 'string', description: 'Modelo do cadastro, ou parte dele: "O500", "18.280", "e-Bus"...' },
} as const;
export type RecorteInput = { lote?: string; tecnologia?: (typeof TECNOLOGIAS)[number]; classe?: string; modelo?: string };

export type Recorte =
  | { ok: true; group: FleetGroupFilter | null; ids: ReadonlySet<string> | null; texto: string; carros: number | null }
  | { ok: false; erro: string; opcoes: string[] };

/**
 * O recorte escrito ("padron 13m", "o500", "E8") vira os valores do cadastro, e a lista de carros
 * sai de resolveFleetGroup: a mesma função dos cartões com recorte. Valor que não existe no
 * cadastro devolve erro com as opções, nunca um total zero.
 */
export async function resolveRecorte(prisma: PrismaService, i: RecorteInput): Promise<Recorte> {
  if (!i.lote && !i.tecnologia && !i.classe && !i.modelo) return { ok: true, group: null, ids: null, texto: 'frota inteira', carros: null };
  const group: FleetGroupFilter = {};
  if (i.tecnologia) group.technologies = [TECH_OF[i.tecnologia]];
  if (i.lote || i.classe || i.modelo) {
    const facets = await fleetFacets(prisma);
    if (i.lote) {
      const want = norm(LOT_BY_PREFIX[i.lote] ?? i.lote);
      const lots = [...new Set(facets.map((f) => f.lot).filter((l): l is string => !!l))];
      const hit = lots.filter((l) => norm(l) === want);
      if (!hit.length) return { ok: false, erro: `Lote "${i.lote}" não existe no cadastro da frota.`, opcoes: lots.sort() };
      group.lots = hit;
    }
    if (i.classe) {
      const want = norm(i.classe);
      const classes = [...new Set(facets.map((f) => f.vehicleClass).filter((c): c is string => !!c))];
      const names = (c: string) => [norm(c), norm(VEHICLE_CLASS_LABELS[c as VehicleClass] ?? c)];
      const exact = classes.filter((c) => names(c).includes(want));
      const hit = exact.length ? exact : classes.filter((c) => names(c).some((n) => n.startsWith(want)));
      if (!hit.length) return { ok: false, erro: `Classe "${i.classe}" não existe no cadastro da frota.`, opcoes: classes.map((c) => VEHICLE_CLASS_LABELS[c as VehicleClass] ?? c).sort() };
      group.classes = hit;
    }
    if (i.modelo) {
      const want = norm(i.modelo);
      const pairs = new Map<string, FleetMakeModel>();
      for (const f of facets) pairs.set(`${f.manufacturer ?? ''}::${f.model ?? ''}`, { manufacturer: f.manufacturer ?? '', model: f.model ?? '' });
      const hit = [...pairs.values()].filter((p) => p.model && (norm(p.model).includes(want) || norm(`${p.manufacturer}${p.model}`).includes(want)));
      if (!hit.length) {
        return { ok: false, erro: `Modelo "${i.modelo}" não existe no cadastro da frota.`, opcoes: [...pairs.values()].filter((p) => p.model).map((p) => [p.manufacturer, p.model].filter(Boolean).join(' ')).sort() };
      }
      group.makeModels = hit;
    }
  }
  const resolved = await resolveFleetGroup(prisma, group);
  const ids = new Set(resolved?.ids ?? []);
  return { ok: true, group, ids, texto: fleetText(group) ?? 'frota inteira', carros: ids.size };
}

// --- Até onde há dado ---------------------------------------------------------------

/** Até que dia há km lido da frota e ficha de preventiva: a conta do km depois disso é projeção pela média diária. */
export async function coverage(prisma: PrismaService, now: Date): Promise<{ kmLidoAte: string | null; ultimaFichaDePreventivaEm: string | null; avisoDasFichas?: string; nota: string }> {
  const until = brtStart(dayOf(dayNum(brtDay(now)) + 1));
  const [km, ficha] = await Promise.all([
    prisma.odometerReading.aggregate({ _max: { readAt: true }, where: { status: 'VALID', readAt: { lt: until }, vehicle: { isActive: true, application: 'FROTA' } } }),
    prisma.maintenanceRecord.aggregate({ _max: { openedAt: true }, where: { kind: 'PV', openedAt: { lt: until } } }),
  ]);
  const kmDay = km._max.readAt ? brtDay(km._max.readAt) : null;
  const fichaDay = ficha._max.openedAt ? brtDay(ficha._max.openedAt) : null;
  const gap = fichaDay ? dayNum(brtDay(now)) - dayNum(fichaDay) : null;
  return {
    kmLidoAte: kmDay ? fmtDay(kmDay) : null,
    ultimaFichaDePreventivaEm: fichaDay ? fmtDay(fichaDay) : null,
    ...(gap !== null && gap >= FICHA_GAP_DAYS
      ? { avisoDasFichas: `A última ficha de preventiva carregada é de ${fmtDay(fichaDay!)}, ${gap} dias antes de hoje: preventiva feita depois disso só conta como executada se foi por OS do sistema. Executadas, atrasadas, vencidas e aderência do mês em curso refletem isso.` }
      : {}),
    nota: 'Depois do último km lido, o km de cada carro é projetado pela média diária dele (carro sem leitura há mais de 30 dias não é projetado). Serviço feito depois da última ficha carregada ainda não aparece como executado.',
  };
}

// --- 1. Preventivas na tolerância ---------------------------------------------------

export const rangeSchema = z.object({
  faixa: z.enum(FAIXAS).optional(),
  ...recorteShape,
  soEncaixaveis: z.boolean().optional(),
  limite: clampedInt(LIST_MAX).optional(),
  aPartirDe: z.number().int().min(1).optional(),
});
type RangeInput = z.infer<typeof rangeSchema>;

/** Uma linha da lista Preventivas na tolerância, com os nomes da tela. */
export function rangeItemOut(it: PreventiveRangeItem, slim = false) {
  // Lista longa: só o que identifica o carro e a situação; o detalhe de um carro está em preventiva_carro.
  if (slim) {
    return {
      carro: carOf(it),
      pacote: it.packageName,
      faixa: bandLabel(it.band),
      kmDoCarroHoje: it.kmNow,
      limiteDaToleranciaKm: it.upperKm,
      ...(it.kmToLimit >= 0 ? { faltamParaOLimiteKm: it.kmToLimit } : { passouDoLimiteKm: -it.kmToLimit }),
      parada: scheduleLabel(it.schedule?.status),
      ...(it.workOrder ? { osAberta: it.workOrder.code } : {}),
      ...(it.seize ? { carroParadoOuComFalhaAgora: true } : {}),
    };
  }
  return {
    carro: carOf(it),
    modelo: [it.vehicleModel, VEHICLE_TECHNOLOGY_LABELS[it.technology] ?? it.technology].filter(Boolean).join(' · '),
    pacote: it.packageName,
    faixa: bandLabel(it.band),
    kmDoCarroHoje: it.kmNow,
    ultimaLeituraDeKmEm: fmtDay(it.kmDay),
    ...(it.kmStale ? { semLeituraRecente: `sem leitura de km nos últimos ${TOLERANCE_FRESH_DAYS} dias: vale o último km lido, sem estimar` } : {}),
    gatilhoKm: it.triggerKm,
    limiteDaToleranciaKm: it.upperKm,
    ...(it.kmToTrigger >= 0 ? { faltamParaOGatilhoKm: it.kmToTrigger } : { passouDoGatilhoKm: -it.kmToTrigger }),
    ...(it.kmToLimit >= 0 ? { faltamParaOLimiteKm: it.kmToLimit } : { passouDoLimiteKm: -it.kmToLimit }),
    ...(it.limitDay ? { limiteEstimadoEm: fmtDay(it.limitDay) } : {}),
    parada: scheduleLabel(it.schedule?.status),
    ...(it.workOrder ? { osAberta: it.workOrder.code } : {}),
    ...(it.event ? { eventoAberto: it.event.code } : {}),
    ...(it.vehicleStatus && !RUNNING.has(it.vehicleStatus) ? { carroIndisponivelAgora: true } : {}),
    ...(it.seize ? { carroParadoOuComFalhaAgora: true } : {}),
    ...(it.seizeInto ? { podeEncaixarNaOs: it.seizeInto.code } : {}),
    tamanho: `${it.scope.tasks} tarefas · ${hours(it.scope.minutes)}`,
    ...(it.progress
      ? {
          encaixadaEmAndamento: {
            os: it.progress.workOrderCode,
            concluidas: `${it.progress.done} de ${it.progress.total}`,
            emAndamento: it.progress.running,
            ...(it.progress.pending.length ? { falta: shown(it.progress.pending.map((p) => `${p.description}${p.running ? ' (em andamento)' : ''}`), 6) } : {}),
          },
        }
      : {}),
  };
}

function rangeSummary(range: PreventiveRange, cov: Awaited<ReturnType<typeof coverage>>, recorte: Extract<Recorte, { ok: true }>, i: RangeInput, limit: number, slim = false) {
  const inGroup = recorte.ids ? range.items.filter((it) => recorte.ids!.has(it.vehicleId)) : range.items;
  const count = (list: PreventiveRangeItem[]) => ({
    carrosNaTolerancia: list.length,
    'Próximo ao prazo': list.filter((x) => x.band === 'opportunity').length,
    'Dentro do prazo': list.filter((x) => x.band === 'due').length,
    'Próximo do limite': list.filter((x) => x.band === 'limit').length,
    Vencida: list.filter((x) => x.band === 'overdue').length,
    carroParadoOuComFalhaAgora: list.filter((x) => x.seize).length,
    podemEncaixarNumaOsAberta: list.filter((x) => x.seizeInto).length,
    semLeituraDeKmRecente: list.filter((x) => x.kmStale).length,
    semParadaProgramada: list.filter((x) => !x.schedule).length,
  });
  let list = inGroup;
  if (i.faixa) list = list.filter((x) => x.band === BAND_OF[i.faixa!]);
  if (i.soEncaixaveis) list = list.filter((x) => x.seize);
  const running = inGroup.filter((x) => x.progress);
  const filtros = [i.faixa ? `faixa ${bandLabel(BAND_OF[i.faixa])}` : null, i.soEncaixaveis ? 'só carro parado ou com falha em aberto agora' : null].filter(Boolean);
  return {
    tela: 'Preventivas na tolerância (lista das telas de Eventos e de Preventiva)',
    contaDeHoje: fmtDay(range.asOf),
    cobertura: cov,
    recorte: recorte.ids ? { frota: recorte.texto, carrosNoRecorte: recorte.carros } : 'frota inteira',
    contadores: count(inGroup),
    ...(recorte.ids ? { contadoresDaFrotaInteira: count(range.items) } : {}),
    lista: {
      ...(filtros.length ? { filtro: filtros.join(' · ') } : {}),
      ordem: 'quem está parado ou com falha em aberto primeiro; depois, do mais além (ou mais perto) do limite da tolerância para o mais longe',
      ...shown(list.map((x) => rangeItemOut(x, slim)), limit, i.aPartirDe),
      ...(slim ? { itensResumidos: 'Lista longa: cada item vem resumido. O detalhe de um carro (gatilho, tamanho, encaixe) está em preventiva_carro, ou repita com limite menor.' } : {}),
    },
    ...(running.length ? { encaixadasEmAndamento: running.length } : {}),
    regra: `Entra na lista o carro cujo km já está na tolerância de baixo de uma janela do plano e ainda não tem serviço casado com ela. Próximo ao prazo = mais de ${range.pointKm} km antes do gatilho; Dentro do prazo = até ${range.pointKm} km antes ou depois do gatilho; Próximo do limite = passou disso e segue na tolerância; Vencida = passou do limite de cima da tolerância sem serviço. O km de hoje, com leitura nos últimos ${TOLERANCE_FRESH_DAYS} dias, é o km projetado pela média diária do carro desde a última leitura; sem ela, o último km lido. Carro fora da lista: ou a janela atual já tem serviço, ou ele ainda não entrou na tolerância (use preventiva_carro para saber qual).`,
  };
}

export async function preventiveRangeOut(deps: PreventiveInsightDeps, i: RangeInput) {
  const now = deps.now?.() ?? new Date();
  const recorte = await resolveRecorte(deps.prisma, i);
  if (!recorte.ok) return { encontrado: false, erro: recorte.erro, opcoes: recorte.opcoes };
  const [range, cov] = await Promise.all([deps.burndown.range(now), coverage(deps.prisma, now)]);
  const asked = i.limite ?? LIST_DEFAULT;
  return fit(asked, (limit, slim) => rangeSummary(range, cov, recorte, i, limit, slim));
}

/** Encolhe as listas até a saída caber, e diz que encolheu. */
function fit<T extends object>(asked: number, make: (limit: number, slim: boolean) => T): T & { listasReduzidas?: string } {
  const fits = (o: T) => JSON.stringify(o).length <= MAX_OUT_CHARS;
  const full = make(asked, false);
  if (fits(full)) return full;
  // Não coube com o item completo: primeiro o item resumido, depois o maior limite que cabe.
  let out = make(asked, true);
  if (fits(out)) return out;
  let lo = 1;
  let hi = asked - 1;
  let limit = 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(make(mid, true))) [limit, lo] = [mid, mid + 1];
    else hi = mid - 1;
  }
  out = make(limit, true);
  return { ...out, listasReduzidas: `Para caber na resposta, a lista foi limitada a ${limit} itens (pedido: ${asked}). Os totais seguem completos; para ver os demais, repita com "aPartirDe" (veja "proximos" na lista) ou filtre por faixa, lote, tecnologia, classe ou modelo.` };
}

// --- 2. Aderência: o cartão do Dashboard, com a lista de carros ----------------------

export const LISTAS = ['atrasadas', 'herdadas_em_aberto', 'herdadas', 'executadas', 'a_vencer', 'proximos_7_dias', 'todas'] as const;
export type Lista = (typeof LISTAS)[number];
const LISTA_LABEL: Record<Lista, string> = {
  atrasadas: 'Atrasadas (gatilho alcançado no período, sem serviço)',
  herdadas_em_aberto: 'Herdadas em aberto (venceram antes do período e seguem sem serviço)',
  herdadas: 'Herdadas (venceram antes do período; as feitas e as em aberto)',
  executadas: 'Executadas (no prazo e com atraso)',
  a_vencer: 'A vencer (gatilho ainda não alcançado, dentro do período)',
  proximos_7_dias: `Vencem de hoje a ${PREVENTIVE_UPCOMING_DAYS} dias, sem serviço`,
  todas: 'Todas as janelas do período (e as herdadas)',
};
const MONTH = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'Mês no formato AAAA-MM');

export const adherenceSchema = z.object({
  mes: MONTH.optional(),
  deMes: MONTH.optional(),
  ...recorteShape,
  pacote: z.string().trim().min(1).max(120).optional(),
  lista: z.enum(LISTAS).optional(),
  limite: clampedInt(LIST_MAX).optional(),
  aPartirDe: z.number().int().min(1).optional(),
});
type AdherenceInput = z.infer<typeof adherenceSchema>;

/** Uma janela do cartão, com os nomes da gaveta "Ver carros". */
export function burndownItemOut(it: PreventiveBurndownItem) {
  const open = it.status === 'overdue' || it.status === 'pending';
  return {
    carro: carOf(it),
    pacote: it.packageName,
    gatilhoKm: it.triggerKm,
    limiteDaToleranciaKm: it.limitKm,
    venceEm: fmtDay(it.dueDate),
    situacao: STATUS_LABEL[it.status],
    ...(it.carried ? { herdada: true } : {}),
    ...(it.executedAt ? { executadaEm: fmtDay(it.executedAt), ...(it.executedKm !== null ? { executadaComKm: it.executedKm } : {}), ...(it.source ? { origem: SOURCE_LABEL[it.source] } : {}) } : {}),
    ...(it.executedAfterClose ? { feitaDepoisDoFechamentoDoMes: true } : {}),
    ...(open && it.kmPastLimit !== null ? (it.kmPastLimit > 0 ? { passouDoLimiteKm: Math.round(it.kmPastLimit) } : { faltamParaOLimiteKm: Math.round(-it.kmPastLimit) }) : {}),
    ...(it.superseded ? { janelaPerdida: 'o carro já entrou na faixa da janela seguinte: esta não tem mais como ser executada' } : {}),
    ...(open ? { parada: scheduleLabel(it.scheduleStatus) } : {}),
  };
}

/** A janela resumida para lista longa: carro, pacote, vencimento, situação e quanto passou do limite. */
function slimBurndownItem(o: ReturnType<typeof burndownItemOut>) {
  const { gatilhoKm: _g, janelaPerdida: _j, ...rest } = o as ReturnType<typeof burndownItemOut> & { janelaPerdida?: string };
  return { ...rest, ...(_j ? { janelaPerdida: true } : {}) };
}

const beyondFirst = (a: PreventiveBurndownItem, b: PreventiveBurndownItem) =>
  (b.kmPastLimit ?? Number.NEGATIVE_INFINITY) - (a.kmPastLimit ?? Number.NEGATIVE_INFINITY) || carOf(a).localeCompare(carOf(b), 'pt-BR', { numeric: true });

/** As janelas de uma lista pedida, na ordem em que fazem sentido. */
export function pickList(b: PreventiveBurndown, lista: Lista): PreventiveBurndownItem[] {
  switch (lista) {
    case 'atrasadas':
      return b.items.filter((x) => !x.carried && x.status === 'overdue').sort(beyondFirst);
    case 'herdadas_em_aberto':
      return b.items.filter((x) => x.carried && x.status === 'overdue').sort(beyondFirst);
    case 'herdadas':
      return b.items.filter((x) => x.carried);
    case 'executadas':
      return b.items.filter((x) => !x.carried && (x.status === 'done' || x.status === 'late'));
    case 'a_vencer':
      return b.items.filter((x) => !x.carried && x.status === 'pending');
    case 'proximos_7_dias':
      return b.upcoming;
    default:
      return b.items;
  }
}

function adherenceSummary(b: PreventiveBurndown, cov: Awaited<ReturnType<typeof coverage>>, recorte: Extract<Recorte, { ok: true }>, i: AdherenceInput, asked: { mes: string; deMes: string | null }, today: string, limit: number, slim = false) {
  const k = b.kpis;
  const planned = b.items.filter((x) => !x.carried);
  const late = planned.filter((x) => x.status === 'overdue');
  const executed = planned.filter((x) => x.status === 'done' || x.status === 'late');
  const tone = preventiveAdherenceTone(k.adherenceToDate, b.goal);
  const lista = i.lista ?? 'atrasadas';
  const list = pickList(b, lista);
  const byPackage = new Map<string, number>();
  for (const x of late) byPackage.set(x.packageName, (byPackage.get(x.packageName) ?? 0) + 1);
  const shortened = !!asked.deMes && asked.deMes < b.fromMonth;
  const future = b.to > today;
  const empty = k.planned === 0 && k.carried === 0;
  return {
    cartao: 'Preventivas planejadas x executadas (Dashboard) e a gaveta "Ver carros"',
    periodo: {
      texto: b.range ? `${fmtMonth(b.fromMonth)} a ${fmtMonth(b.month)}` : fmtMonth(b.month),
      de: fmtDay(b.from),
      ate: fmtDay(b.to),
      contaValeAte: fmtDay(b.asOf),
      fechado: b.closed,
      ...(b.range ? { variosMeses: `${monthsBetween(b.fromMonth, b.month) + 1} meses: os números somam o período e a aderência é a soma mês a mês (feitas dentro do mês de cada janela ÷ janelas já vencidas)` } : {}),
      ...(shortened ? { aviso: `O período pedido começava em ${fmtMonth(asked.deMes!)}; o cartão soma no máximo ${PREVENTIVE_MAX_RANGE_MONTHS} meses, então a conta começa em ${fmtMonth(b.fromMonth)}.` } : {}),
      ...(future && !b.closed ? { projecao: `De ${fmtDay(today)} em diante o vencimento das janelas é projeção pelo km médio de cada carro.` } : {}),
    },
    cobertura: cov,
    recorte: { frota: recorte.ids ? recorte.texto : 'frota inteira', ...(recorte.ids ? { carrosNoRecorte: recorte.carros } : {}), ...(b.filter.package ? { pacote: b.filter.package } : {}) },
    ...(empty
      ? {
          semDados: `Sem dados para este período: nenhuma janela de preventiva por km vence nele${recorte.ids || b.filter.package ? ' neste recorte' : ''}${b.from > today ? ' (o período ainda não começou, e o sistema só projeta o km de carro com leitura recente)' : ''}. Não é aderência zero: não há o que medir. Há km lido até ${cov.kmLidoAte ?? 'data desconhecida'}.`,
        }
      : {}),
    aderencia: {
      ...(b.closed ? { valor: k.adherenceToDate } : { ateHoje: k.adherenceToDate }),
      unidade: '%',
      meta: b.goal,
      situacaoDaMeta: tone ? SITUACAO_META[tone] : null,
      conta: b.closed ? 'executadas ÷ planejadas do período' : 'executadas ÷ janelas que já venceram (gatilho alcançado antes de hoje)',
      ...(b.closed ? {} : { jaVenceram: k.dueToDate, executadasDasQueJaVenceram: k.executedToDate }),
      noPrazoPct: k.onTimeRateToDate,
    },
    numeros: {
      planejadas: k.planned,
      executadas: k.executed,
      executadasNoPrazo: k.executedOnTime,
      executadasComAtraso: k.executedLate,
      atrasadas: k.overdue,
      aVencer: k.pending,
    },
    executadasPorOrigem: { fichaDePreventiva: executed.filter((x) => x.source === 'ficha').length, osDoSistema: executed.filter((x) => x.source === 'os').length },
    atrasadas: {
      total: k.overdue,
      aindaDentroDaTolerancia: late.filter((x) => !x.superseded && x.kmPastLimit !== null && x.kmPastLimit <= 0).length,
      passaramDoLimiteDaTolerancia: late.filter((x) => !x.superseded && x.kmPastLimit !== null && x.kmPastLimit > 0).length,
      janelasPerdidas: late.filter((x) => x.superseded).length,
      semKmAtualConhecido: late.filter((x) => !x.superseded && x.kmPastLimit === null).length,
      semParadaProgramada: late.filter((x) => !x.superseded && !x.scheduleId).length,
      porPacote: [...byPackage.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0], 'pt-BR', { numeric: true })).map(([pacote, janelas]) => ({ pacote, janelas })),
    },
    herdadas: {
      total: k.carried,
      executadasNoPeriodo: k.carriedExecuted,
      emAberto: k.carriedOpen,
      nota: `Venceram antes de ${fmtMonth(b.fromMonth)} e chegaram a ele sem serviço. Ficam fora das planejadas e da aderência.`,
    },
    venceDeHojeA7Dias: b.closed ? null : k.upcoming,
    porMes: b.history.map((h) => ({
      mes: fmtMonth(h.month),
      planejadas: h.planned,
      executadas: h.executed,
      ...(h.executedInMonth !== undefined ? { feitasDentroDoMes: h.executedInMonth } : {}),
      atrasadas: h.overdue,
      aderencia: h.adherence,
      ...(h.partial ? { emCurso: true } : {}),
    })),
    ...(b.range ? {} : { porMesNota: 'Evolução dos últimos 6 meses no mesmo recorte; a linha do mês pedido é a do cartão.' }),
    porLoteNaFrotaInteira: b.breakdown.lots.map((l) => ({ lote: l.key, planejadas: l.planned, executadas: l.executed, atrasadas: l.overdue, aderencia: l.adherence })),
    porPacoteNaFrotaInteira: shown(b.breakdown.packages.map((p) => ({ pacote: p.key, planejadas: p.planned, executadas: p.executed, atrasadas: p.overdue, aderencia: p.adherence })), 8),
    lista: { qual: LISTA_LABEL[lista], ...(lista === 'atrasadas' || lista === 'herdadas_em_aberto' ? { ordem: 'da que mais passou do limite da tolerância para a que menos passou' } : { ordem: 'por data de vencimento' }), ...shown(list.map((x) => (slim ? slimBurndownItem(burndownItemOut(x)) : burndownItemOut(x))), limit, i.aPartirDe) },
    atrasadasNaoSaoAsVencidasDeHoje: 'As "atrasadas" daqui são janelas DESTE período que passaram do limite da tolerância sem serviço. Não fecham com a faixa Vencida da lista Preventivas na tolerância, que é a situação de hoje de cada carro (preventivas_na_tolerancia): para "quantas preventivas vencidas temos", o número é o de lá.',
    vocabulario: VOCABULARIO,
  };
}

export async function preventiveAdherenceOut(deps: PreventiveInsightDeps, i: AdherenceInput) {
  const now = deps.now?.() ?? new Date();
  const today = brtDay(now);
  const recorte = await resolveRecorte(deps.prisma, i);
  if (!recorte.ok) return { encontrado: false, erro: recorte.erro, opcoes: recorte.opcoes };
  const month = i.mes ?? today.slice(0, 7);
  if (i.deMes && i.deMes > month) return { encontrado: false, erro: `O primeiro mês (${i.deMes}) vem depois do último (${month}).`, opcoes: [] };
  const query: PreventiveBurndownQuery = { month, ...(i.deMes && i.deMes < month ? { fromMonth: i.deMes } : {}), ...(i.pacote ? { package: i.pacote } : {}), ...(recorte.group ?? {}) };
  const [b, cov] = await Promise.all([deps.burndown.build(query, now), coverage(deps.prisma, now)]);
  if (i.pacote && !b.packages.includes(i.pacote)) {
    return { encontrado: false, erro: `Pacote "${i.pacote}" não tem janela neste período. Use o nome exato.`, opcoes: b.packages };
  }
  return fit(i.limite ?? LIST_DEFAULT, (limit, slim) => adherenceSummary(b, cov, recorte, i, { mes: month, deMes: i.deMes ?? null }, today, limit, slim));
}

// --- 3. A preventiva de um carro ----------------------------------------------------

export const carSchema = z.object({
  carro: z.string().trim().min(1).max(24),
  meses: clampedInt(CAR_MONTHS_MAX).optional(),
});

export type SituacaoDoCarro = 'VENCIDA' | 'JANELA_ANTERIOR_SEM_SERVICO' | 'NA_TOLERANCIA_SEM_SERVICO' | 'JANELA_ATUAL_COM_SERVICO' | 'ANTES_DA_TOLERANCIA' | 'SEM_DADO';

/** A parada preventiva em aberto do carro, pela mesma escolha do serviço: a em execução, senão a de data mais próxima. */
async function openSchedule(prisma: PrismaService, vehicleId: string): Promise<{ id: string; status: ScheduleStatus; quando: string | null; pacote: string | null } | null> {
  const rows = await prisma.scheduledMaintenance.findMany({
    where: { vehicleId, status: { in: OPEN_SCHEDULE } },
    select: { id: true, status: true, plannedDate: true, projectedDate: true, package: { select: { name: true } } },
  });
  const when = (r: (typeof rows)[number]) => (r.status === 'IN_EXECUTION' ? 0 : (r.plannedDate ?? r.projectedDate).getTime());
  const first = [...rows].sort((a, b) => when(a) - when(b))[0];
  if (!first) return null;
  const date = first.plannedDate ?? first.projectedDate;
  return { id: first.id, status: first.status, quando: date ? brtDay(date) : null, pacote: first.package?.name ?? null };
}

/** A última leitura de km do carro até hoje (a maior do dia mais recente), como a lista da tolerância escolhe. */
function lastReading(v: BurndownVehicle, today: string): { day: string; km: number } | null {
  let last: { day: string; km: number } | null = null;
  for (const r of v.readings) {
    if (r.day > today) continue;
    if (!last || r.day > last.day || (r.day === last.day && r.km > last.km)) last = r;
  }
  return last;
}

/**
 * A situação da preventiva de um carro, pelo motor do cartão. Função pura (recebe a carga), para
 * o teste provar o caso do carro que pulou a preventiva.
 *
 * `row` é a linha do carro na lista Preventivas na tolerância (com OS, evento, encaixe); sem ela
 * vale a mesma função pura sobre a carga (que dá a mesma faixa).
 */
export function carSituation(input: {
  today: string;
  months: number;
  vehicle: BurndownVehicle;
  services: BurndownService[];
  row?: PreventiveRangeItem | null;
}) {
  const { today, vehicle: v, services } = input;
  const month = today.slice(0, 7);
  const first = shiftMonth(month, -(input.months - 1));
  const last = lastReading(v, today);
  const b = computePreventiveBurndown({ month, fromMonth: first, today, vehicles: [v], services });
  const inRange: RangeWindow | null = preventiveRangeWindows({ today, vehicles: [v], services })[0] ?? null;
  // A mesma conta sem serviço nenhum: a janela a que o km do carro pertence. Se ela existe e o
  // carro não está na lista, é porque um serviço casou com ela.
  const kmWindow: RangeWindow | null = preventiveRangeWindows({ today, vehicles: [v], services: [] })[0] ?? null;
  const items = [...b.items].sort((a, c) => a.triggerKm - c.triggerKm);
  const done = items.filter((x) => x.executedAt);
  const lastDone = done.length ? done.reduce((a, c) => (c.executedAt! > a.executedAt! ? c : a)) : null;
  // Janela perdida que nenhuma janela posterior com serviço cobriu: o carro segue devendo aquela preventiva.
  const lost = items.filter((x) => x.status === 'overdue' && x.superseded);
  const band = input.row?.band ?? inRange?.band ?? null;
  const cur = input.row ?? inRange;
  // A janela do km atual com serviço casado (o carro não está na lista da tolerância) também cobre as anteriores.
  const servedKm = !cur && kmWindow ? kmWindow.triggerKm : null;
  const lostOpen = lost.filter((x) => !items.some((y) => y.triggerKm > x.triggerKm && y.executedAt) && !(servedKm !== null && servedKm > x.triggerKm));
  const lateOpen = items.filter((x) => x.status === 'overdue' && !x.superseded);
  // Serviço depois da última janela executada que não casou com janela nenhuma: foi feito com o km
  // fora da tolerância (cedo demais para a seguinte, tarde demais para a anterior). Só se afirma
  // com a janela atual sem serviço (carro na lista da tolerância): aí ele não pode ter casado com ela.
  const matchedDays = new Set(done.map((x) => x.executedAt!));
  // Só os serviços do período: antes dele, o serviço pode ter casado com uma janela que não entra na lista.
  const periodFrom = monthBounds(first).from;
  const loose = cur
    ? [...new Map(services.filter((x) => x.day <= today && x.day >= periodFrom && x.day > (lastDone?.executedAt ?? '') && !matchedDays.has(x.day)).map((x) => [x.day, x])).values()].sort((a, c) => a.day.localeCompare(c.day))
    : [];
  const looseText = loose.length ? ` Há serviço de preventiva em ${loose.map((x) => fmtDay(x.day)).join(', ')} que não casou com nenhuma janela (feito com o km fora da tolerância).` : '';

  let situacao: SituacaoDoCarro;
  let emDia: boolean | null;
  let resumo: string;
  if (!v.packages.length) {
    situacao = 'SEM_DADO';
    emDia = null;
    resumo = 'Carro sem plano preventivo por km vigente para o modelo e a tecnologia dele: o sistema não tem janela para conferir.';
  } else if (!last) {
    situacao = 'SEM_DADO';
    emDia = null;
    resumo = 'Sem leitura de km válida do carro no histórico carregado: o sistema não tem como situar o carro nas janelas do plano.';
  } else if (cur && band === 'overdue') {
    situacao = 'VENCIDA';
    emDia = false;
    resumo = `Preventiva ${cur.packageName} VENCIDA: gatilho em ${fmtKm(cur.triggerKm)} km, limite da tolerância em ${fmtKm(cur.upperKm)} km, carro com ${fmtKm(cur.kmNow)} km (${fmtKm(-cur.kmToLimit)} km além do limite), sem serviço casado com a janela.${looseText}`;
  } else if (lostOpen.length) {
    const w = lostOpen[lostOpen.length - 1]!;
    situacao = 'JANELA_ANTERIOR_SEM_SERVICO';
    emDia = false;
    resumo = `O carro pulou a preventiva ${w.packageName} do gatilho ${fmtKm(w.triggerKm)} km (venceu em ${fmtDay(w.dueDate)}): ficou sem serviço e o carro já entrou na faixa da janela seguinte${cur ? ` (${cur.packageName}, gatilho ${fmtKm(cur.triggerKm)} km, faixa ${bandLabel(cur.band)})` : ''}.${looseText}`;
  } else if (cur && band) {
    situacao = 'NA_TOLERANCIA_SEM_SERVICO';
    emDia = true;
    resumo = `Dentro da tolerância da preventiva ${cur.packageName} (gatilho ${fmtKm(cur.triggerKm)} km), faixa ${bandLabel(band)}, ainda sem serviço: ${fmtKm(cur.kmToLimit)} km até o limite (${fmtKm(cur.upperKm)} km).`;
  } else if (kmWindow) {
    const it = items.find((x) => x.triggerKm === kmWindow.triggerKm && x.executedAt);
    situacao = 'JANELA_ATUAL_COM_SERVICO';
    emDia = true;
    resumo = `A janela atual do carro (${kmWindow.packageName}, gatilho ${fmtKm(kmWindow.triggerKm)} km) tem serviço casado${it ? `: feito em ${fmtDay(it.executedAt!)}${it.executedKm !== null ? ` com ${fmtKm(it.executedKm)} km` : ''}${it.status === 'late' ? ', depois do limite da tolerância (com atraso)' : ', dentro da tolerância'}` : ''}.`;
  } else {
    // Fora de toda faixa pela conta da tela: ou o km ainda não chegou à tolerância de baixo da
    // primeira janela, ou o gatilho já vinha alcançado na primeira leitura carregada (a tela cala).
    const maxInterval = Math.max(...v.packages.map((p) => p.intervalKm));
    const around = windowsBetween(v.packages, last.km - maxInterval, last.km + maxInterval);
    const idx = around.findIndex((w, wi) => last.km >= w.lowerKm && last.km < (around[wi + 1]?.lowerKm ?? Number.POSITIVE_INFINITY));
    const w = idx >= 0 ? around[idx]! : null;
    if (w && last.km >= w.triggerKm) {
      situacao = 'SEM_DADO';
      emDia = null;
      resumo = `O gatilho ${fmtKm(w.triggerKm)} km (${w.packageName}) já vinha alcançado na primeira leitura de km carregada: o sistema não consegue afirmar se o serviço foi feito antes dela. A tela também não lista este carro.`;
    } else {
      const next = around.find((x) => x.lowerKm > last.km) ?? null;
      situacao = 'ANTES_DA_TOLERANCIA';
      emDia = lateOpen.length ? null : true;
      resumo = next
        ? `O carro ainda não entrou na tolerância da próxima janela (${next.packageName}, gatilho ${fmtKm(next.triggerKm)} km; a tolerância começa em ${fmtKm(next.lowerKm)} km e o carro tem ${fmtKm(last.km)} km).`
        : 'O carro não está na tolerância de nenhuma janela do plano agora.';
    }
  }

  return {
    situacao,
    emDia,
    vencida: situacao === 'VENCIDA',
    resumo,
    ...(emDia && lost.length ? { ressalva: `No período, ${lost.length} ${lost.length === 1 ? 'janela ficou' : 'janelas ficaram'} sem serviço e não ${lost.length === 1 ? 'pode' : 'podem'} mais ser ${lost.length === 1 ? 'executada' : 'executadas'} (ver "janelas"); a preventiva seguinte foi feita.` } : {}),
    kmDoCarroHoje: cur?.kmNow ?? last?.km ?? null,
    ultimaLeituraDeKmEm: last ? fmtDay(last.day) : null,
    ...(cur?.kmStale ? { semLeituraRecente: `sem leitura de km nos últimos ${TOLERANCE_FRESH_DAYS} dias: vale o último km lido, sem estimar` } : {}),
    janelaAtual: cur ? (input.row ? rangeItemOut(input.row) : rangeWindowOut(cur)) : situacao === 'JANELA_ATUAL_COM_SERVICO' && kmWindow ? { pacote: kmWindow.packageName, gatilhoKm: kmWindow.triggerKm, limiteDaToleranciaKm: kmWindow.upperKm, comServico: true } : null,
    ...(lostOpen.length ? { janelasPuladas: lostOpen.map(windowOut) } : {}),
    ...(loose.length
      ? {
          servicosSemJanela: {
            itens: loose.map((x) => `${fmtDay(x.day)} (${SOURCE_LABEL[x.source]})`),
            nota: 'Serviço registrado que não casou com nenhuma janela do plano: o km do carro no dia estava fora da tolerância (depois do limite de uma janela já fechada ou perdida e antes da tolerância de baixo da seguinte). Pela regra do cartão ele não fecha janela.',
          },
        }
      : {}),
    ultimaPreventivaExecutada: lastDone
      ? { em: fmtDay(lastDone.executedAt!), ...(lastDone.executedKm !== null ? { comKm: lastDone.executedKm } : {}), pacote: lastDone.packageName, gatilhoKm: lastDone.triggerKm, ...(lastDone.source ? { origem: SOURCE_LABEL[lastDone.source] } : {}), noPrazo: lastDone.status === 'done' }
      : null,
    venceDeHojeA7Dias: b.upcoming.map(windowOut),
    janelas: items.map(windowOut),
    contagem: {
      janelasNoPeriodo: items.filter((x) => !x.carried).length,
      executadasNoPrazo: items.filter((x) => x.status === 'done').length,
      executadasComAtraso: items.filter((x) => x.status === 'late').length,
      atrasadas: lateOpen.length,
      janelasPerdidas: lost.length,
      herdadas: items.filter((x) => x.carried).length,
    },
  };
}

/**
 * O próximo gatilho do pacote acima do km, pelas janelas do cartão (windowsBetween). Não usa
 * nextTrigger de scheduling.service: com o km abaixo do primeiro gatilho do pacote ele pula o
 * primeiro gatilho (devolve primeiro + intervalo).
 */
export function nextTriggerOf(p: BurndownPackage, km: number): number {
  return windowsBetween([p], km + 1, km + p.intervalKm + p.offsetKm)[0]!.triggerKm;
}

/** Uma janela do cartão sem o carro (no modo de um carro só ele já vem no topo). */
function windowOut(it: PreventiveBurndownItem) {
  const { carro: _carro, ...rest } = burndownItemOut(it);
  return rest;
}

/** A janela do carro quando só a função pura a conhece (sem OS, evento e encaixe da tela). */
function rangeWindowOut(w: RangeWindow) {
  return {
    carro: w.ccoPrefix ?? w.vehicleCode,
    pacote: w.packageName,
    faixa: bandLabel(w.band),
    kmDoCarroHoje: w.kmNow,
    ultimaLeituraDeKmEm: fmtDay(w.kmDay),
    gatilhoKm: w.triggerKm,
    limiteDaToleranciaKm: w.upperKm,
    ...(w.kmToTrigger >= 0 ? { faltamParaOGatilhoKm: w.kmToTrigger } : { passouDoGatilhoKm: -w.kmToTrigger }),
    ...(w.kmToLimit >= 0 ? { faltamParaOLimiteKm: w.kmToLimit } : { passouDoLimiteKm: -w.kmToLimit }),
    ...(w.limitDay ? { limiteEstimadoEm: fmtDay(w.limitDay) } : {}),
    parada: scheduleLabel(w.schedule?.status),
  };
}

export async function preventiveCarOut(deps: PreventiveInsightDeps, i: { carro: string; meses?: number }) {
  const now = deps.now?.() ?? new Date();
  const today = brtDay(now);
  const month = today.slice(0, 7);
  const months = i.meses ?? CAR_MONTHS_DEFAULT;
  const found = await (deps.resolveVehicle ?? ((r: string) => resolveVehicleRef(deps.prisma, r)))(i.carro);
  if (!found) return carNotFound(i.carro);
  const carro = found.ccoPrefix ?? found.code;
  const [loaded, range, schedule] = await Promise.all([deps.burndown.load(month, now, months - 1), deps.burndown.range(now), openSchedule(deps.prisma, found.id)]);
  const base = loaded.vehicles.find((x) => x.id === found.id);
  if (!base) {
    return {
      encontrado: true,
      carro,
      situacao: 'SEM_DADO' as SituacaoDoCarro,
      emDia: null,
      resumo: 'Carro fora da frota ativa (inativo no cadastro ou veículo de apoio): não entra no cartão das preventivas nem na lista Preventivas na tolerância.',
    };
  }
  const vehicle: BurndownVehicle = { ...base, schedule: schedule ? { id: schedule.id, status: schedule.status } : null };
  const services = loaded.services.filter((s) => s.vehicleId === found.id);
  const row = range.items.find((x) => x.vehicleId === found.id) ?? null;
  const out = carSituation({ today, months, vehicle, services, row });
  const first = shiftMonth(month, -(months - 1));
  const since = dayOf(dayNum(monthBounds(first).from) - HISTORY_DAYS - MATCH_MARGIN_DAYS);
  const servicesOut = [...new Map(services.filter((s) => s.day >= since && s.day <= today).map((s) => [`${s.day}|${s.source}`, s])).values()].sort((a, b) => b.day.localeCompare(a.day));
  const kmRef = out.kmDoCarroHoje;
  return {
    encontrado: true,
    carro,
    ...(found.plate ? { placa: found.plate } : {}),
    contaDeHoje: fmtDay(today),
    periodoDasJanelas: `${fmtMonth(rangeStart(month, first))} a ${fmtMonth(month)} (${months} ${months === 1 ? 'mês' : 'meses'}); km e serviços lidos desde ${fmtDay(since)}`,
    ...out,
    paradaProgramada: schedule ? { situacao: SCHEDULE_STATUS_LABELS[schedule.status], ...(schedule.pacote ? { pacote: schedule.pacote } : {}), ...(schedule.quando ? { data: fmtDay(schedule.quando) } : {}) } : 'sem parada preventiva programada',
    servicosQueFechamJanela: servicesOut.length
      ? shown(servicesOut.map((s) => `${fmtDay(s.day)} (${SOURCE_LABEL[s.source]})`), 8)
      : `Nenhuma ficha com inspeção ou revisão preventiva nem OS preventiva liberada do carro desde ${fmtDay(since)}`,
    proximoGatilhoDeCadaPacote: kmRef !== null
      ? vehicle.packages
          .map((p) => ({ pacote: p.name, intervaloKm: p.intervalKm, toleranciaKm: p.toleranceKm, proximoGatilhoKm: nextTriggerOf(p, kmRef), faltamKm: nextTriggerOf(p, kmRef) - kmRef }))
          .sort((a, b) => a.proximoGatilhoKm - b.proximoGatilhoKm)
      : [],
    proximoGatilhoNota: 'O próximo gatilho é só o plano à frente do km atual: NÃO diz se a janela anterior foi cumprida. Para "está em dia?" valem "situacao", "emDia" e "resumo".',
    regra: 'Mesma conta do cartão das preventivas e da lista Preventivas na tolerância: cada janela de km do plano casa com um serviço (ficha com inspeção ou revisão preventiva, ou OS preventiva do sistema) feito dentro da tolerância (no prazo) ou depois dela, antes da tolerância de baixo da janela seguinte (com atraso).',
    vocabulario: VOCABULARIO,
  };
}

// --- Declaração ---------------------------------------------------------------------

export const PREVENTIVE_RANGE_TOOL_NAME = 'preventivas_na_tolerancia';
export const PREVENTIVE_ADHERENCE_TOOL_NAME = 'preventivas_aderencia';
export const PREVENTIVE_CAR_TOOL_NAME = 'preventiva_carro';

export function buildPreventiveInsightTools(deps: PreventiveInsightDeps): IaToolDef[] {
  return [
    {
      name: PREVENTIVE_RANGE_TOOL_NAME,
      description:
        'A lista "Preventivas na tolerância" de HOJE, com os mesmos números das telas de Eventos e de Preventiva: cada carro que já entrou na tolerância de uma janela de km do plano e ainda não tem serviço, com a faixa (Próximo ao prazo, Dentro do prazo, Próximo do limite, Vencida), o pacote, o km do carro e de quando é a leitura, quanto falta para o gatilho e para o limite da tolerância (ou quanto passou), o dia estimado do limite, a parada programada, a OS e o evento abertos, se o carro está parado agora e em qual OS dá para encaixar a preventiva, o tamanho do serviço e o andamento da preventiva encaixada. Traz os contadores por faixa e a lista com "mostrando N de M". É a ÚNICA fonte de "preventiva vencida": Vencida = passou do limite de cima da tolerância sem serviço. QUANDO USAR: "quantas preventivas vencidas hoje", "quais carros estão próximos do limite", "quantos em cada faixa", "que carros parados dá para encaixar a preventiva", "até que dia o carro pode rodar". Filtre por faixa, lote, tecnologia, classe ou modelo. Para um carro só use preventiva_carro; para a aderência do mês ou do período use preventivas_aderencia.',
      schema: rangeSchema,
      inputSchema: {
        type: 'object',
        properties: {
          faixa: { type: 'string', enum: [...FAIXAS], description: 'Lista só os carros desta faixa (os contadores seguem completos).' },
          ...recorteJson,
          soEncaixaveis: { type: 'boolean', description: 'Só os carros parados ou com falha em aberto agora (a hora de fazer a preventiva junto).' },
          limite: { type: 'integer', minimum: 1, maximum: LIST_MAX, description: `Máximo de carros na lista (padrão ${LIST_DEFAULT}, até ${LIST_MAX}; lista longa vem com os itens resumidos).` },
          aPartirDe: { type: 'integer', minimum: 1, description: 'Posição do primeiro item da lista (padrão 1). Use o valor que a consulta anterior devolveu em "proximos" para ver os seguintes.' },
        },
        additionalProperties: false,
      },
      label: (i) => `Preventivas na tolerância${typeof i.faixa === 'string' && i.faixa in BAND_OF ? ` · ${bandLabel(BAND_OF[i.faixa as Faixa])}` : ''}`,
      run: (i) => preventiveRangeOut(deps, i as RangeInput),
    },
    {
      name: PREVENTIVE_ADHERENCE_TOOL_NAME,
      description:
        'O cartão "Preventivas planejadas x executadas" do Dashboard e a gaveta "Ver carros", com os mesmos números: aderência contra a meta, planejadas, executadas (no prazo e com atraso, por origem: ficha ou OS do sistema), atrasadas (quantas ainda dentro da tolerância, quantas passaram do limite, quantas são janelas perdidas, quantas sem parada programada, por pacote), a vencer, herdadas (total, feitas, em aberto), o que vence nos próximos 7 dias, a evolução mês a mês, e a LISTA DE CARROS de uma dessas situações com "mostrando N de M" (carro, pacote, gatilho, vencimento, data e km do serviço, quanto passou do limite, parada programada). Aceita um mês ("mes") ou um período de vários meses ("deMes" a "mes", até 24: trimestre, semestre, ano) e o recorte da frota por lote, tecnologia, classe e modelo, além do pacote. No período de vários meses a aderência é a do cartão (soma mês a mês), nunca a média das porcentagens. Aqui a palavra é "atrasada" (gatilho alcançado sem serviço); "vencida" é só a faixa da lista Preventivas na tolerância. QUANDO USAR: "qual a aderência de dezembro / do trimestre / dos elétricos", "quais são as herdadas em aberto", "lista das atrasadas", "o que vence nos próximos 7 dias", "quantas executadas vieram de OS do sistema".',
      schema: adherenceSchema,
      inputSchema: {
        type: 'object',
        properties: {
          mes: { type: 'string', description: 'Mês "AAAA-MM" (o último do período). Sem ele, o mês corrente.' },
          deMes: { type: 'string', description: 'Primeiro mês do período "AAAA-MM", para somar vários meses (até 24).' },
          ...recorteJson,
          pacote: { type: 'string', description: 'Só as janelas deste pacote (nome exato, como vem em porPacoteNaFrotaInteira).' },
          lista: { type: 'string', enum: [...LISTAS], description: 'Qual lista de carros trazer (padrão: atrasadas).' },
          limite: { type: 'integer', minimum: 1, maximum: LIST_MAX, description: `Máximo de janelas na lista (padrão ${LIST_DEFAULT}, até ${LIST_MAX}).` },
          aPartirDe: { type: 'integer', minimum: 1, description: 'Posição do primeiro item da lista (padrão 1). Use o valor que a consulta anterior devolveu em "proximos" para ver os seguintes.' },
        },
        additionalProperties: false,
      },
      label: (i) => {
        const mes = typeof i.mes === 'string' && /^\d{4}-\d{2}$/.test(i.mes) ? fmtMonth(i.mes) : 'mês corrente';
        const de = typeof i.deMes === 'string' && /^\d{4}-\d{2}$/.test(i.deMes) ? `${fmtMonth(i.deMes)} a ` : '';
        return `Aderência das preventivas · ${de}${mes}`;
      },
      run: (i) => preventiveAdherenceOut(deps, i as AdherenceInput),
    },
    {
      name: PREVENTIVE_CAR_TOOL_NAME,
      description:
        'A preventiva de UM carro pela mesma conta do cartão das preventivas e da lista Preventivas na tolerância. Responde "o carro está com a preventiva em dia?": "situacao" (VENCIDA, JANELA_ANTERIOR_SEM_SERVICO = pulou a preventiva, NA_TOLERANCIA_SEM_SERVICO, JANELA_ATUAL_COM_SERVICO, ANTES_DA_TOLERANCIA, SEM_DADO), "emDia" (true, false ou null quando o sistema não tem como afirmar) e a frase pronta em "resumo". Traz a janela atual com a faixa (Próximo ao prazo, Dentro do prazo, Próximo do limite, Vencida), quanto falta ou passou do gatilho e do limite, as janelas puladas, a última preventiva executada (data, km, pacote, origem), todas as janelas do carro nos últimos meses com a situação de cada uma, os serviços que fecham janela, a parada programada e o próximo gatilho de cada pacote do plano. QUANDO USAR: SEMPRE, para dizer se a preventiva de um carro está em dia, vencida ou atrasada: "próxima preventiva em X km" de outras ferramentas olha só o gatilho à frente e não vê a janela que ficou sem serviço.',
      schema: carSchema,
      inputSchema: {
        type: 'object',
        properties: {
          carro: { type: 'string', description: CAR_REF_DESCRIPTION },
          meses: { type: 'integer', minimum: 1, maximum: CAR_MONTHS_MAX, description: `Quantos meses de janelas trazer, contando o mês corrente (padrão ${CAR_MONTHS_DEFAULT}).` },
        },
        required: ['carro'],
        additionalProperties: false,
      },
      label: (i) => `Preventiva do carro ${String(i.carro ?? '')}`.trim(),
      run: (i) => preventiveCarOut(deps, i as { carro: string; meses?: number }),
    },
  ];
}
