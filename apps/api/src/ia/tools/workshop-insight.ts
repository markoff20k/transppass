import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import {
  DAY_PLAN_MAX_CARS,
  DAY_PLAN_SLOTS,
  DOWNTIME_CAUSE_LABELS,
  MAINTENANCE_BREAKDOWN_KINDS,
  OFFICE_STATUS_LABELS,
  REPEAT_RECENT_DAYS,
  REPEAT_RETURN_MIN_CASES,
  REPEAT_WINDOW_DAYS,
  RISK_HORIZON_DAYS,
  RISK_LIST_SIZE,
  formatDuration,
  type AvailabilityDaysQuery,
  type BreakdownRisk,
  type DashboardDowntime,
  type DashboardWidget,
  type DayPlan,
  type DowntimeCause,
  type RepeatChain,
  type RepeatChainDetail,
  type RepeatFailures,
  type VehicleRepeats,
  type WidgetQuery,
} from '@app/shared';
import type { PrismaService } from '../../prisma/prisma.service';
import { STOPS_VEHICLE } from '../../common/manual-work-order';
import { MIN_KM_14D } from '../../garage/advice/breakdown-risk';
import { CLOSED_AFTER_DAYS } from '../../garage/advice/repeat-failures';
import type { IaToolDef } from '../ia-tools.service';
import { resolveVehicleRef } from './car-ref';
import { clampedInt, internalNote, spDay } from './common';

/**
 * Apoio à oficina e histórico, para a ia.Transppass. Cinco ferramentas, nenhuma conta própria:
 *
 *  - plano_de_hoje        → WorkshopAdviceService.plan()        (GET /garage/advice/plan, topo da Garagem)
 *  - falhas_reincidentes  → WorkshopAdviceService.repeats() e vehicleRepeats()
 *                           (GET /garage/advice/repeats[/:carro]: Garagem, painel de liberação e OS)
 *  - carros_em_risco      → WorkshopAdviceService.risk()        (GET /garage/advice/risk: cartão do Dashboard)
 *  - tempo_parado         → DashboardService.downtime()         (GET /dashboard/downtime: cartão "Tempo parado por causa")
 *                           e WidgetsService.build({ kind: 'downtime' }) (cartão "Tempo parado por OS", medido ou estimado)
 *  - fichas_manutencao    → maintenance_records com serviços e peças: a mesma regra de filtro da tela
 *                           Histórico de fichas (MaintenanceHistoryService.whereOf, que é privada; a
 *                           regra é replicada em recordWhere e o teste prova que os dois filtros são
 *                           iguais), mais os filtros que a tela não tem (serviço, peça, mecânico, linha,
 *                           texto no que foi feito).
 *
 * UMA definição de reincidência (REPEAT_RULE): a mesma família de defeito constatado voltando no
 * mesmo carro em até 30 dias. É a da lista "Falhas reincidentes" e a das "falhas voltando" dos
 * Carros em risco. A saída diz isso por extenso, para o modelo não misturar com outra conta.
 *
 * Aqui só se busca o prefixo do CCO de cada carro (a tela mostra 81759, os serviços devolvem 759)
 * e a cobertura de cada fonte (até que dia há ficha, desde quando o relógio de parada mede).
 */

// --- Dependências ---------------------------------------------------------------------------

type VehicleRef = { id: string; code: string; ccoPrefix: string | null; plate: string | null };

export interface WorkshopInsightDeps {
  prisma: PrismaService;
  /** WorkshopAdviceService: as três leituras de apoio à oficina, como as telas as recebem. */
  advice: {
    plan(): Promise<DayPlan>;
    repeats(): Promise<RepeatFailures>;
    vehicleRepeats(vehicleId: string): Promise<VehicleRepeats>;
    risk(): Promise<BreakdownRisk>;
  };
  /** DashboardService: o cartão "Tempo parado por causa". */
  dashboard: { downtime(q: AvailabilityDaysQuery): Promise<DashboardDowntime> };
  /** WidgetsService: o cartão "Tempo parado por OS" (medido ou estimado). */
  widgets: { build(q: WidgetQuery): Promise<DashboardWidget> };
  /** Acha o carro pelo prefixo do CCO, número interno ou placa. Padrão: resolveVehicleRef (car-ref.ts). */
  resolveVehicle?: (ref: string) => Promise<VehicleRef | null>;
  /** Relógio injetável para os testes. */
  now?: () => Date;
}

// --- Limites (sempre à vista na saída) -------------------------------------------------------

export const NO_DATA = 'Sem dados para este período';
/** Teto da saída de cada ferramenta: o chat corta em 14.000 caracteres. */
export const MAX_OUT_CHARS = 11_000;
export const CHAINS_DEFAULT = 15;
export const CHAINS_MAX = 40;
export const RECORDS_DEFAULT = 10;
export const RECORDS_MAX = 30;
/** Serviços e peças listados por ficha; a ficha diz quantos tem ao todo. */
export const RECORD_LINES = 8;
export const RECORD_TOP_CARS = 10;
/** Sem período e sem carro, as fichas dos últimos tantos dias até a última ficha carregada. */
export const RECORDS_DEFAULT_DAYS = 30;
export const DOWNTIME_CARS_DEFAULT = 10;
export const DOWNTIME_CARS_MAX = 40;
/** A partir de tantos dias entre a última ficha de quebra e o dia da conta, a saída avisa. */
export const GAP_WARN_DAYS = 3;

export const PLAN_TOOL_NAME = 'plano_de_hoje';
/** A chave com que o WorkshopAdviceService guarda o plano do dia (aiReading.kind). */
export const PLAN_STORED_KIND = 'garage-plan';
export const REPEATS_TOOL_NAME = 'falhas_reincidentes';
export const RISK_TOOL_NAME = 'carros_em_risco';
export const RECORDS_TOOL_NAME = 'fichas_manutencao';
export const DOWNTIME_TOOL_NAME = 'tempo_parado';

/** A definição única de reincidência, a da tela Falhas reincidentes. */
export const REPEAT_RULE = `Falha reincidente = a mesma família de defeito constatado voltando no mesmo carro em até ${REPEAT_WINDOW_DAYS} dias (fichas de quebra: recolhida anormal, socorro e troca). Fichas da mesma família a menos de 48 h uma da outra são a mesma vez. A cadeia aparece enquanto a última vez tem até ${REPEAT_RECENT_DAYS} dias; com ${CLOSED_AFTER_DAYS} dias sem nova volta ela se encerra e a última ficha é a que resolveu. Os dias são contados do último dia completo com ficha de quebra ("contaValeAte"), não do dia de hoje. Só carros da frota.`;
export const RISK_RULE = `Pontos do carro = 3 × quebras nos últimos 30 dias + quebras nos últimos 90 dias + 2 × falhas voltando nos últimos 60 dias (a mesma definição de Falhas reincidentes), todos contados até o último dia completo com ficha de quebra ("contaValeAte"). Quebra = ficha de recolhida anormal, socorro ou troca, a régua do MKBF. Entram só os carros rodando (pelo menos ${MIN_KM_14D} km nos 14 dias anteriores). A lista traz os ${RISK_LIST_SIZE} carros com mais pontos e aponta quem tem mais chance de quebrar nos próximos ${RISK_HORIZON_DAYS} dias. É diferente de "Carros críticos", que é o ranking do que já aconteceu no período.`;
export const PLAN_RULE = `Plano de hoje = até ${DAY_PLAN_MAX_CARS} carros parados na oficina que dá para liberar hoje, em ordem, cada um com a meta de horário (${Object.values(DAY_PLAN_SLOTS)
  .map((s) => s.label.toLowerCase())
  .join(', ')}). Carro em Bacalhau fica fora do plano. Horas que voltam = horas de operação que o carro recupera hoje se sair na meta; os pontos são essas horas ÷ horas exigidas da frota no dia. O plano é montado na primeira leitura do dia e fica o mesmo até alguém usar "Refazer o plano" na Garagem; os status são os de agora.`;
export const DOWNTIME_CAUSE_RULE =
  'Tempo parado por causa = tempo que cada trecho do relógio de parada das OS ficou DENTRO do período, por etapa (Fila, Material, Execução, Inspeção, Limpeza, Aguardando liberação). Entra o trecho que começou antes do período e o que ainda está aberto (conta até agora), inclusive de OS ainda não liberada. OS avulsa (aberta à mão, que só sinaliza) e OS ligada não contam. É medido pelo sistema: só existe a partir das OS abertas no sistema, o histórico importado não tem.';
export const DOWNTIME_WO_RULE =
  'Tempo parado por OS = média da quebra à liberação. Dois métodos, um só por período: MEDIDO nas OS liberadas pelo sistema com o carro parado; sem nenhuma no período, ESTIMADO pela operação e pelas fichas = horas paradas da disponibilidade ÷ quebras (recolhida anormal, socorro e troca). Medido e estimado nunca se comparam.';

// --- Datas e texto ---------------------------------------------------------------------------

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const isRealDay = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD').refine(isRealDay, 'Dia inexistente');

// Dia civil no fuso do servidor: a mesma leitura da tela Histórico de fichas e dos cartões.
const startOfDay = (iso: string) => new Date(`${iso}T00:00:00`);
const endOfDay = (iso: string) => new Date(`${iso}T23:59:59.999`);
const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDaysIso = (iso: string, n: number) => {
  const d = startOfDay(iso);
  d.setDate(d.getDate() + n);
  return isoDay(d);
};
const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const fmtDayOrNull = (iso: string | null | undefined) => (iso ? fmtDay(iso.slice(0, 10)) : null);
const fmtRange = (from: string, to: string) => (from === to ? fmtDay(from) : `${fmtDay(from)} a ${fmtDay(to)}`);
const fmtStamp = (d: Date | string) => {
  const x = new Date(d);
  return `${fmtDay(isoDay(x))} ${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}`;
};
const fmtHour = (d: Date | string) => fmtStamp(d).slice(11);
const short = (text: string | null | undefined, max = 90) => {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};
const plain = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const hours = (minutes: number) => round1(minutes / 60);
/** "mostrando 10 de 37"; lista inteira: "37 de 37". */
export const showing = (n: number, total: number) => (n < total ? `mostrando ${n} de ${total}` : `${total} de ${total}`);

/** O carro como a tela mostra: prefixo do CCO; carro sem prefixo (apoio), o próprio número. */
const carOf = (v: { code: string; ccoPrefix?: string | null }) => v.ccoPrefix ?? v.code;

/** Prefixo do CCO de cada carro da lista (os serviços das telas devolvem o número interno). */
async function carLabels(prisma: PrismaService, vehicles: readonly { vehicleId: string; code: string }[]): Promise<(vehicleId: string) => string> {
  const ids = [...new Set(vehicles.map((v) => v.vehicleId))];
  const rows = ids.length ? await prisma.vehicle.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, ccoPrefix: true } }) : [];
  const byId = new Map(rows.map((r) => [r.id, carOf(r)]));
  const fallback = new Map(vehicles.map((v) => [v.vehicleId, v.code]));
  return (id) => byId.get(id) ?? fallback.get(id) ?? '';
}

const findCar = (deps: WorkshopInsightDeps, ref: string) => (deps.resolveVehicle ? deps.resolveVehicle(ref) : resolveVehicleRef(deps.prisma, ref));
const carNotFound = (ref: string) => ({
  encontrado: false,
  erro: `Carro "${ref}" não encontrado no cadastro (ou a referência serve a mais de um carro). Informe o prefixo do CCO (ex.: 81759), o número do carro (759) ou a placa.`,
});

/**
 * Faz a saída caber no teto tirando itens do fim da lista, e a lista passa a dizer quantos ficaram
 * de quantos. Nada some calado.
 */
export function fitList<T extends Record<string, unknown>>(out: T, holder: Record<string, unknown>, key: string, total: number, note: (n: number) => string, budget = MAX_OUT_CHARS): T {
  const list = holder[key];
  if (!Array.isArray(list)) return out;
  let cut = false;
  while (list.length > 1 && JSON.stringify(out).length > budget) {
    list.pop();
    cut = true;
  }
  if (cut) {
    holder.mostrando = note(list.length);
    (out as Record<string, unknown>).avisoDeTamanho = `A lista foi encurtada para a resposta caber (${showing(list.length, total)}). Para ver o resto, peça a próxima página ou aperte os filtros.`;
  }
  return out;
}

// =============================================================================================
// 1. Plano de hoje
// =============================================================================================

export const planSchema = z.object({});

export async function planOut(deps: WorkshopInsightDeps) {
  // O chat só LÊ o plano guardado. Montar o plano grava no banco e pede a frase ao provedor: isso é
  // da tela da Garagem, não de uma consulta. Sem plano guardado hoje, a resposta diz isso.
  const today = spDay(deps.now?.() ?? new Date());
  const stored = await (async () => deps.prisma.aiReading.findUnique({ where: { kind_key: { kind: PLAN_STORED_KIND, key: today } }, select: { kind: true } }))().catch(() => null);
  if (!stored) {
    return {
      plano: 'Plano de hoje',
      dia: fmtDay(today),
      aindaNaoMontado: 'O plano de hoje ainda não foi montado: ele é montado na primeira vez que alguém abre a tela Garagem / Fila no dia. Não quer dizer que não há carro para liberar.',
      enquantoIsso: 'Os carros parados agora, por etapa e por status da Garagem, estão em frota_agora; a ordem de atendimento está em fila.',
    };
  }
  const p = await deps.advice.plan();
  const car = await carLabels(deps.prisma, [...p.items.map((i) => ({ vehicleId: i.vehicleId, code: i.vehicleCode })), ...p.riskCars.map((r) => ({ vehicleId: r.vehicleId, code: r.vehicleCode }))]);
  return {
    plano: 'Plano de hoje',
    fonte: 'O mesmo plano do topo da Garagem.',
    dia: fmtDay(p.day),
    montadoEm: fmtStamp(p.builtAt),
    statusLidosEm: fmtStamp(p.generatedAt),
    frase: p.headline,
    complemento: p.subline,
    fraseRedigidaPor: p.written ? 'ia.Transppass (os números são do sistema)' : 'sistema',
    carrosNoPlano: p.total,
    liberadosHoje: p.released,
    faltamLiberar: p.total - p.released,
    horasQueVoltamComOPlanoCumprido: p.hoursBack,
    pontosNaDisponibilidadeDoDia: p.pointsBack,
    paradosNaOficinaAgora: p.parked,
    emBacalhauForaDoPlano: p.bacalhau,
    ...(p.total === 0 ? { aviso: 'Nenhum carro entrou no plano de hoje: não há carro parado na oficina que dê para liberar hoje (ou todos estão em Bacalhau).' } : {}),
    carros: p.items.map((i, n) => ({
      ordem: n + 1,
      carro: car(i.vehicleId),
      os: i.workOrderCode,
      falha: i.failure,
      oQueFalta: i.next,
      peca: i.partNote,
      meta: DAY_PLAN_SLOTS[i.slot].label,
      statusNaGaragem: OFFICE_STATUS_LABELS[i.status],
      liberadoAs: i.releasedAt ? fmtHour(i.releasedAt) : null,
      horasQueVoltam: i.hoursBack,
      ...(i.atRisk ? { carroEmRisco: 'está entre os Carros em risco: inspecionar antes de soltar' } : {}),
    })),
    inspecionarAntesDeSoltar: {
      oQueE: 'Carros da lista Carros em risco que estão na oficina agora.',
      total: p.riskCars.length,
      carros: p.riskCars.map((r) => ({ carro: car(r.vehicleId), motivo: r.reason, onde: r.where })),
    },
    acertoDoRisco: p.riskHitPer20 === null ? null : `de cada ${RISK_LIST_SIZE} carros apontados em risco, ${p.riskHitPer20.toLocaleString('pt-BR')} quebraram em até ${RISK_HORIZON_DAYS} dias (medido no histórico)`,
    regra: PLAN_RULE,
  };
}

// =============================================================================================
// 2. Falhas reincidentes
// =============================================================================================

export const repeatsSchema = z.object({
  carro: z.string().trim().min(1).max(24).optional(),
  falha: z.string().trim().min(2).max(40).optional(),
  limite: clampedInt(CHAINS_MAX).optional(),
  pagina: z.number().int().min(1).max(500).optional(),
});
type RepeatsInput = z.infer<typeof repeatsSchema>;

const SCOPE_TEXT: Record<string, (label: string) => string> = {
  MODEL: (l) => `carros iguais${l ? ` (${l})` : ''}`,
  CHASSIS_FAMILY: (l) => `mesma família de chassi${l ? ` (${l})` : ''}`,
  TECHNOLOGY: (l) => `carros ${l || 'da mesma tecnologia'}`,
  FLEET: () => 'a frota toda',
};

function chainOut(c: RepeatChain, car: (id: string) => string) {
  return {
    carro: car(c.vehicleId),
    modelo: c.model,
    falha: c.family,
    vezes: c.times,
    emDias: c.spanDays,
    datas: c.days.map(fmtDay),
    socorrosNaRua: c.rescues,
    osAbertaAgora: c.openWorkOrder?.code ?? null,
  };
}

function chainDetailOut(c: RepeatChainDetail, car: (id: string) => string) {
  return {
    ...chainOut(c, car),
    oQueJaFoiFeito: c.episodes.map((e) => ({
      data: fmtDay(e.day),
      ficha: e.kind,
      constatado: e.found,
      feito: short(e.actions, 160),
      pecas: e.parts.slice(0, RECORD_LINES).map((p) => short(p, 50)),
      ...(e.parts.length > RECORD_LINES ? { pecasMostrando: showing(RECORD_LINES, e.parts.length) } : {}),
      taxaDeVoltaDesseServico: e.returnRate
        ? `em carros iguais, a falha voltou em até ${REPEAT_WINDOW_DAYS} dias em ${e.returnRate.returned} de ${e.returnRate.of} vezes que esse serviço foi feito`
        : `sem base (menos de ${REPEAT_RETURN_MIN_CASES} casos desse serviço em carros iguais)`,
    })),
    ondeACausaCostumaEstar: c.causes
      ? {
          base: (SCOPE_TEXT[c.causes.scope] ?? SCOPE_TEXT.FLEET!)(c.causes.scopeLabel),
          confianca: c.causes.confidence === 'FIRM' ? 'firme (3 casos ou mais e 15% das vezes)' : 'indício (2 casos)',
          vezesQueAFalhaParouDeVoltarNaBase: c.causes.of,
          itens: c.causes.items.map((i) => ({ item: i.label, casos: i.cases })),
          comoLer: 'O item constatado na ficha que encerrou a mesma falha em outros carros.',
        }
      : 'Sem base: essa falha ainda não se encerrou em outro carro da frota.',
    pecaDoConsertoQueEncerrou: c.fix
      ? { peca: c.fix.part, casos: `${c.fix.cases} de ${c.fix.of} cadeias encerradas em carros iguais`, jaAplicadaNesteCarro: c.fixAlreadyTried }
      : 'Sem casos suficientes em carros iguais.',
  };
}

/**
 * Cobertura do apoio à oficina. As duas contas (falhas reincidentes e carros em risco) valem até o
 * último dia COMPLETO com ficha de quebra (`dataThrough`, o "hoje" da conta): as janelas terminam
 * nele, não no dia de hoje nem no último dia com km. Quando esse dia fica dias antes de hoje, o que
 * aconteceu depois ainda não entrou, e a saída avisa. Sem `dataThrough` (detalhe de um carro), vale
 * a última ficha de quebra carregada.
 */
async function adviceCoverage(deps: WorkshopInsightDeps, r: { generatedAt: string; dataThrough: string | null }, today: string) {
  const last = await deps.prisma.maintenanceRecord.aggregate({ where: { kind: { in: [...MAINTENANCE_BREAKDOWN_KINDS] } }, _max: { openedAt: true } });
  const lastBreak = last._max.openedAt ? isoDay(last._max.openedAt) : null;
  const through = r.dataThrough ?? lastBreak;
  const gap = through && through < today ? Math.round((startOfDay(today).getTime() - startOfDay(through).getTime()) / 86_400_000) : 0;
  return {
    ultimaFichaDeQuebraCarregada: fmtDayOrNull(lastBreak),
    contaValeAte: fmtDayOrNull(r.dataThrough),
    lidoEm: fmtStamp(r.generatedAt),
    ...(through && gap >= GAP_WARN_DAYS
      ? {
          fichasDeQuebraAte: fmtDay(through),
          fraseParaOUsuario: `Fichas de quebra atualizadas até ${shortDay(through)}.`,
          aviso: internalNote(`a conta vale até ${fmtDay(through)}, o último dia completo com ficha de quebra, ${gap} dias antes de hoje: quebras e voltas depois desse dia ainda não entraram. Não afirme queda nem que a falha parou de voltar. Ao usuário, só a frase de "fraseParaOUsuario".`),
        }
      : {}),
  };
}

export async function repeatsOut(deps: WorkshopInsightDeps, i: RepeatsInput) {
  const now = (deps.now ?? (() => new Date()))();
  if (i.carro) {
    const v = await findCar(deps, i.carro);
    if (!v) return carNotFound(i.carro);
    const [r, coverage] = await Promise.all([deps.advice.vehicleRepeats(v.id), adviceCoverage(deps, { generatedAt: now.toISOString(), dataThrough: null }, isoDay(now))]);
    const car = () => carOf(v);
    return {
      titulo: 'Falhas reincidentes',
      carro: carOf(v),
      regra: REPEAT_RULE,
      cobertura: { ultimaFichaDeQuebraCarregada: coverage.ultimaFichaDeQuebraCarregada, lidoEm: coverage.lidoEm, ...(coverage.aviso ? { fichasDeQuebraAte: coverage.fichasDeQuebraAte, fraseParaOUsuario: coverage.fraseParaOUsuario, aviso: coverage.aviso } : {}) },
      total: r.chains.length,
      ...(r.chains.length === 0
        ? { resultado: `O carro ${carOf(v)} não tem falha reincidente aberta: nenhuma família de defeito voltou em até ${REPEAT_WINDOW_DAYS} dias com a última vez nos últimos ${REPEAT_RECENT_DAYS} dias (ou o carro não é da frota). Isso não quer dizer que ele não quebrou: para as quebras e fichas dele use ${RECORDS_TOOL_NAME}.` }
        : {}),
      cadeias: r.chains.map((c) => chainDetailOut(c, car)),
    };
  }
  const r = await deps.advice.repeats();
  const [car, coverage] = await Promise.all([carLabels(deps.prisma, r.chains.map((c) => ({ vehicleId: c.vehicleId, code: c.vehicleCode }))), adviceCoverage(deps, r, isoDay(now))]);
  const wanted = i.falha ? plain(i.falha) : null;
  const chains = wanted ? r.chains.filter((c) => plain(c.family).includes(wanted)) : r.chains;
  const limit = i.limite ?? CHAINS_DEFAULT;
  const pages = Math.max(1, Math.ceil(chains.length / limit));
  const page = Math.min(i.pagina ?? 1, pages);
  const slice = chains.slice((page - 1) * limit, page * limit);
  const families = new Map<string, number>();
  for (const c of r.chains) families.set(c.family, (families.get(c.family) ?? 0) + 1);
  const lista = { mostrando: `${showing(slice.length, chains.length)}${pages > 1 ? ` (página ${page} de ${pages})` : ''}`, ordem: 'mais vezes primeiro, depois a volta mais recente', cadeias: slice.map((c) => chainOut(c, car)) };
  const out = {
    titulo: 'Falhas reincidentes',
    fonte: 'A mesma lista da Garagem (cadeias abertas agora).',
    regra: REPEAT_RULE,
    cobertura: coverage,
    cadeiasAbertas: r.chains.length,
    carrosComFalhaReincidente: new Set(r.chains.map((c) => c.vehicleId)).size,
    comOSAbertaAgora: r.chains.filter((c) => c.openWorkOrder).length,
    porFalha: [...families.entries()].map(([falha, cadeias]) => ({ falha, cadeias })).sort((a, b) => b.cadeias - a.cadeias || a.falha.localeCompare(b.falha, 'pt-BR')),
    ...(wanted ? { recorte: `falha contendo "${i.falha}"`, cadeiasNoRecorte: chains.length } : {}),
    ...(r.chains.length === 0 ? { resultado: `Nenhuma falha reincidente aberta agora na frota (nenhuma falha voltou em até ${REPEAT_WINDOW_DAYS} dias com a última vez nos últimos ${REPEAT_RECENT_DAYS} dias).` } : {}),
    resumoDosUltimos6Meses: {
      periodo: fmtRange(r.summary.from, r.summary.to),
      quebrasComDefeitoConstatado: r.summary.breakdowns,
      voltas: r.summary.returns,
      voltasQueForamSocorroNaRua: r.summary.rescueReturns,
      comoLer: `Volta = a mesma família de defeito no mesmo carro até ${REPEAT_WINDOW_DAYS} dias depois da vez anterior.`,
    },
    lista,
    paraUmCarro: `Passe "carro" para ver, vez a vez, o que já foi feito, onde a causa costuma estar e a taxa de volta de cada serviço.`,
  };
  return fitList(out, lista, 'cadeias', chains.length, (n) => `${showing(n, chains.length)} (página ${page}, encurtada)`);
}

// =============================================================================================
// 3. Carros em risco
// =============================================================================================

export const riskSchema = z.object({
  carro: z.string().trim().min(1).max(24).optional(),
  soNaOficina: z.boolean().optional(),
});
type RiskInput = z.infer<typeof riskSchema>;

export async function riskOut(deps: WorkshopInsightDeps, i: RiskInput) {
  const r = await deps.advice.risk();
  const [car, coverage] = await Promise.all([carLabels(deps.prisma, r.cars.map((c) => ({ vehicleId: c.vehicleId, code: c.vehicleCode }))), adviceCoverage(deps, r, isoDay((deps.now ?? (() => new Date()))()))]);
  const line = (c: BreakdownRisk['cars'][number], pos: number) => ({
    posicao: pos,
    carro: car(c.vehicleId),
    modelo: c.model,
    quebrasEm30Dias: c.breakdowns30,
    quebrasEm90Dias: c.breakdowns90,
    falhasVoltandoEm60Dias: c.returns,
    motivo: c.reason,
    nivel: `${Math.round(c.level * 100)}% do maior risco da lista`,
    naOficinaAgora: c.inGarage ? OFFICE_STATUS_LABELS[c.inGarage.status] : null,
  });
  const base = {
    titulo: 'Carros em risco',
    fonte: 'A mesma lista do cartão Carros em risco do Dashboard e do Plano de hoje.',
    regra: RISK_RULE,
    cobertura: {
      contaValeAte: coverage.contaValeAte,
      ultimaFichaDeQuebraCarregada: coverage.ultimaFichaDeQuebraCarregada,
      ...(coverage.aviso ? { fichasDeQuebraAte: coverage.fichasDeQuebraAte, fraseParaOUsuario: coverage.fraseParaOUsuario, aviso: coverage.aviso } : {}),
      listaValePara: r.dataThrough ? `os ${RISK_HORIZON_DAYS} dias a partir de ${fmtDay(addDaysIso(r.dataThrough, 1))} (o dia seguinte ao último dia completo com ficha de quebra)` : null,
      lidoEm: fmtStamp(r.generatedAt),
    },
    acertoMedidoNoHistorico: r.backtest
      ? {
          periodoTestado: fmtRange(r.backtest.from, r.backtest.to),
          semanas: r.backtest.weeks,
          acerto: `de cada ${RISK_LIST_SIZE} carros apontados, ${r.backtest.hitPer20.toLocaleString('pt-BR')} quebraram em até ${RISK_HORIZON_DAYS} dias`,
          normalDaFrota: `de ${RISK_LIST_SIZE} carros quaisquer, ${r.backtest.basePer20.toLocaleString('pt-BR')} quebraram no mesmo prazo`,
          quebrasDaQuinzenaQueEstavamNaLista: `${r.backtest.capturePct.toLocaleString('pt-BR')}%`,
        }
      : 'Sem histórico suficiente para medir o acerto.',
  };
  if (r.cars.length === 0) {
    return { ...base, total: 0, resultado: `${NO_DATA}: nenhum carro com pontos de risco${r.dataThrough ? ` até ${fmtDay(r.dataThrough)}` : ' (não há ficha de quebra carregada)'}.` };
  }
  if (i.carro) {
    const v = await findCar(deps, i.carro);
    if (!v) return carNotFound(i.carro);
    const pos = r.cars.findIndex((c) => c.vehicleId === v.id);
    return {
      ...base,
      carro: carOf(v),
      naLista: pos >= 0,
      ...(pos >= 0
        ? { situacao: line(r.cars[pos]!, pos + 1) }
        : { resultado: `O carro ${carOf(v)} não está entre os ${r.cars.length} Carros em risco de agora. A lista traz só os ${RISK_LIST_SIZE} com mais pontos; ficar fora dela não quer dizer zero quebras (para as quebras do carro use ${RECORDS_TOOL_NAME} com soQuebras).` }),
    };
  }
  const inGarage = r.cars.filter((c) => c.inGarage);
  const byStatus = new Map<string, number>();
  for (const c of inGarage) byStatus.set(OFFICE_STATUS_LABELS[c.inGarage!.status], (byStatus.get(OFFICE_STATUS_LABELS[c.inGarage!.status]) ?? 0) + 1);
  const listed = r.cars.map((c, n) => ({ c, pos: n + 1 })).filter((x) => !i.soNaOficina || x.c.inGarage);
  return {
    ...base,
    total: r.cars.length,
    naOficinaAgora: { total: inGarage.length, porStatus: [...byStatus.entries()].map(([status, carros]) => ({ status, carros })) },
    rodando: r.cars.length - inGarage.length,
    porModelo: r.byModel.map((m) => ({ modelo: m.model, carros: m.count })),
    ...(i.soNaOficina ? { recorte: 'só os que estão na oficina agora' } : {}),
    mostrando: showing(listed.length, r.cars.length),
    carros: listed.map((x) => line(x.c, x.pos)),
  };
}

// =============================================================================================
// 4. Fichas de manutenção (histórico da oficina)
// =============================================================================================

export const recordsSchema = z
  .object({
    de: day.optional(),
    ate: day.optional(),
    carro: z.string().trim().min(1).max(24).optional(),
    tipo: z.string().trim().min(1).max(2).optional(),
    soQuebras: z.boolean().optional(),
    soPreventivas: z.boolean().optional(),
    texto: z.string().trim().min(2).max(60).optional(),
    servico: z.string().trim().min(2).max(60).optional(),
    peca: z.string().trim().min(2).max(60).optional(),
    mecanico: z.string().trim().min(1).max(16).optional(),
    linha: z.string().trim().min(1).max(16).optional(),
    ordem: z.enum(['recentes', 'antigas']).optional(),
    limite: clampedInt(RECORDS_MAX).optional(),
    pagina: z.number().int().min(1).max(5000).optional(),
    resumido: z.boolean().optional(),
  })
  .refine((x) => !x.de || !x.ate || x.de <= x.ate, { message: 'de deve ser antes de ate', path: ['ate'] });
type RecordsInput = z.infer<typeof recordsSchema>;

export interface RecordFilters {
  from?: string;
  to?: string;
  kind?: string;
  onlyBreakdowns?: boolean;
  onlyPreventive?: boolean;
  vehicleId?: string;
  /** Trecho na OS, ficha, alegado, constatado ou no que foi feito. */
  text?: string;
  /** Serviço ou componente registrado na ficha (nome ou código). */
  service?: string;
  /** Peça aplicada (descrição ou código do material). */
  part?: string;
  /** Matrícula do mecânico: na ficha, no serviço ou na peça. */
  mechanic?: string;
  line?: string;
}

/**
 * O filtro das fichas. Período, tipo, só quebras, só preventivas e carro seguem à risca a regra
 * da tela Histórico de fichas (MaintenanceHistoryService.whereOf): período pelo dia local, nas
 * duas pontas; tipo e "só quebras" combinados por E. O teste compara este filtro com o do serviço.
 * `ignoreKind` reproduz o resumo por tipo da tela, que não aplica o filtro de tipo.
 */
export function recordWhere(f: RecordFilters, opts?: { ignoreKind?: boolean }): Prisma.MaintenanceRecordWhereInput {
  const where: Prisma.MaintenanceRecordWhereInput = {};
  if (f.from || f.to) {
    where.openedAt = {
      ...(f.from ? { gte: startOfDay(f.from) } : {}),
      ...(f.to ? { lte: endOfDay(f.to) } : {}),
    };
  }
  const kind = f.kind && !opts?.ignoreKind ? f.kind.toUpperCase() : undefined;
  if (kind && f.onlyBreakdowns) where.kind = { in: MAINTENANCE_BREAKDOWN_KINDS.filter((k) => k === kind) };
  else if (kind) where.kind = kind;
  else if (f.onlyBreakdowns) where.kind = { in: [...MAINTENANCE_BREAKDOWN_KINDS] };
  if (f.onlyPreventive) where.isPreventive = true;
  if (f.vehicleId) where.vehicleId = f.vehicleId;

  // O que a tela não filtra: sempre no E, sem mexer na regra de cima.
  const and: Prisma.MaintenanceRecordWhereInput[] = [];
  const has = (s: string) => ({ contains: s, mode: 'insensitive' as const });
  const is = (s: string) => ({ equals: s, mode: 'insensitive' as const });
  if (f.text) {
    const c = has(f.text);
    and.push({ OR: [{ externalOs: c }, { ficha: c }, { allegedText: c }, { allegedDetail: c }, { foundText: c }, { actions: c }, { fieldActions: c }] });
  }
  if (f.service) and.push({ items: { some: { OR: [{ componentLabel: has(f.service) }, { componentCode: is(f.service) }] } } });
  if (f.part) and.push({ materials: { some: { OR: [{ description: has(f.part) }, { materialCode: is(f.part) }] } } });
  if (f.mechanic) {
    const m = is(f.mechanic);
    and.push({ OR: [{ mechanicReg: m }, { items: { some: { mechanicReg: m } } }, { materials: { some: { mechanicReg: m } } }] });
  }
  if (f.line) and.push({ line: is(f.line) });
  if (and.length) where.AND = and;
  return where;
}

const recordSelect = {
  id: true,
  externalOs: true,
  ficha: true,
  vehicleId: true,
  openedAt: true,
  kind: true,
  kindLabel: true,
  isPreventive: true,
  allegedText: true,
  allegedDetail: true,
  foundText: true,
  actions: true,
  fieldActions: true,
  driverName: true,
  line: true,
  mechanicReg: true,
  vehicle: { select: { code: true, ccoPrefix: true } },
  items: { select: { componentCode: true, componentLabel: true, kmAtService: true, kmLimit: true, mechanicReg: true, note: true } },
  materials: { select: { materialCode: true, description: true, quantity: true, totalCost: true, mechanicReg: true } },
} satisfies Prisma.MaintenanceRecordSelect;
type RecordRow = Prisma.MaintenanceRecordGetPayload<{ select: typeof recordSelect }>;

const kindText = (kind: string, label: string | null) => (label ? `${kind} · ${label}` : kind);

export function recordOut(r: RecordRow, detailed: boolean) {
  const partsCost = round2(r.materials.reduce((s, m) => s + Number(m.totalCost), 0));
  return {
    os: r.externalOs,
    ficha: r.ficha,
    data: fmtDay(isoDay(r.openedAt)),
    carro: carOf(r.vehicle),
    tipo: kindText(r.kind, r.kindLabel),
    ...(MAINTENANCE_BREAKDOWN_KINDS.includes(r.kind) ? { quebra: true } : {}),
    ...(r.isPreventive ? { preventiva: true } : {}),
    alegado: short([r.allegedText, r.allegedDetail].filter(Boolean).join(': '), 110),
    constatado: short(r.foundText),
    feito: short([r.actions, r.fieldActions].filter(Boolean).join(' · '), 160),
    linha: r.line,
    mecanico: r.mechanicReg,
    custoDasPecas: partsCost,
    servicos: r.items.length,
    pecas: r.materials.length,
    ...(detailed
      ? {
          ...(r.driverName ? { motorista: r.driverName } : {}),
          listaDeServicos: r.items.slice(0, RECORD_LINES).map((i) => ({
            servico: short(i.componentLabel, 60),
            ...(i.componentCode ? { codigo: i.componentCode } : {}),
            ...(i.kmAtService !== null ? { kmDoServico: i.kmAtService } : {}),
            ...(i.kmLimit ? { kmLimite: i.kmLimit } : {}),
            ...(i.mechanicReg ? { mecanico: i.mechanicReg } : {}),
            ...(i.note ? { obs: short(i.note, 60) } : {}),
          })),
          ...(r.items.length > RECORD_LINES ? { servicosMostrando: showing(RECORD_LINES, r.items.length) } : {}),
          listaDePecas: r.materials.slice(0, RECORD_LINES).map((m) => ({
            peca: short(m.description, 60),
            ...(m.materialCode ? { codigo: m.materialCode } : {}),
            quantidade: Number(m.quantity),
            custo: round2(Number(m.totalCost)),
          })),
          ...(r.materials.length > RECORD_LINES ? { pecasMostrando: showing(RECORD_LINES, r.materials.length) } : {}),
        }
      : {}),
  };
}

export async function recordsOut(deps: WorkshopInsightDeps, i: RecordsInput) {
  const { prisma } = deps;
  let vehicle: VehicleRef | null = null;
  if (i.carro) {
    vehicle = await findCar(deps, i.carro);
    if (!vehicle) return carNotFound(i.carro);
  }
  // Cobertura da fonte: da primeira à última ficha carregada (a frota inteira).
  const span = await prisma.maintenanceRecord.aggregate({ _min: { openedAt: true }, _max: { openedAt: true } });
  const firstDay = span._min.openedAt ? isoDay(span._min.openedAt) : null;
  const lastDay = span._max.openedAt ? isoDay(span._max.openedAt) : null;
  const cobertura = {
    fonte: 'Fichas de manutenção do histórico da oficina (não são as OS abertas no sistema; para essas use a ferramenta de OS).',
    primeiraFicha: fmtDayOrNull(firstDay),
    ultimaFichaCarregada: fmtDayOrNull(lastDay),
  };
  if (!lastDay) return { titulo: 'Fichas de manutenção', cobertura, total: null, resultado: `${NO_DATA}: não há ficha de manutenção carregada.` };

  // Período: o pedido; sem pedido, o histórico inteiro do carro, ou os últimos 30 dias até a última ficha.
  let from = i.de;
  let to = i.ate;
  let periodNote: string;
  if (from || to) {
    periodNote = from && to ? fmtRange(from, to) : from ? `de ${fmtDay(from)} em diante` : `até ${fmtDay(to!)}`;
  } else if (vehicle) {
    periodNote = `histórico inteiro do carro (fichas carregadas de ${fmtDay(firstDay!)} a ${fmtDay(lastDay)})`;
  } else {
    to = lastDay;
    from = addDaysIso(lastDay, -(RECORDS_DEFAULT_DAYS - 1));
    periodNote = `${fmtRange(from, to)} (sem período pedido: os ${RECORDS_DEFAULT_DAYS} dias até a última ficha)`;
  }
  const filters: RecordFilters = {
    from,
    to,
    kind: i.tipo,
    onlyBreakdowns: i.soQuebras,
    onlyPreventive: i.soPreventivas,
    vehicleId: vehicle?.id,
    text: i.texto,
    service: i.servico,
    part: i.peca,
    mechanic: i.mecanico,
    line: i.linha,
  };
  const where = recordWhere(filters);
  const limit = i.limite ?? RECORDS_DEFAULT;
  const dir = i.ordem === 'antigas' ? ('asc' as const) : ('desc' as const);

  const [total, breakdowns, preventive, range, parts, kinds, byCar] = await Promise.all([
    prisma.maintenanceRecord.count({ where }),
    prisma.maintenanceRecord.count({ where: { AND: [where, { kind: { in: [...MAINTENANCE_BREAKDOWN_KINDS] } }] } }),
    prisma.maintenanceRecord.count({ where: { AND: [where, { isPreventive: true }] } }),
    prisma.maintenanceRecord.aggregate({ where, _min: { openedAt: true }, _max: { openedAt: true } }),
    prisma.maintenanceRecordMaterial.aggregate({ where: { record: where }, _sum: { totalCost: true } }),
    prisma.maintenanceRecord.groupBy({ by: ['kind', 'kindLabel'], where: recordWhere(filters, { ignoreKind: true }), _count: { _all: true } }),
    vehicle ? Promise.resolve([]) : prisma.maintenanceRecord.groupBy({ by: ['vehicleId'], where, _count: { _all: true } }),
  ]);
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(i.pagina ?? 1, pages);
  const rows = total
    ? await prisma.maintenanceRecord.findMany({ where, select: recordSelect, orderBy: [{ openedAt: dir }, { externalOs: dir }], skip: (page - 1) * limit, take: limit })
    : [];

  const recorte = [
    vehicle ? `carro ${carOf(vehicle)}` : 'frota inteira (todo veículo com ficha)',
    i.tipo ? `tipo ${i.tipo.toUpperCase()}` : null,
    i.soQuebras ? 'só quebras (recolhida anormal, socorro e troca)' : null,
    i.soPreventivas ? 'só fichas com item preventivo (KM LIM maior que zero)' : null,
    i.texto ? `texto "${i.texto}" na OS, ficha, alegado, constatado ou no que foi feito` : null,
    i.servico ? `serviço "${i.servico}"` : null,
    i.peca ? `peça "${i.peca}"` : null,
    i.mecanico ? `mecânico de matrícula ${i.mecanico} (na ficha, no serviço ou na peça)` : null,
    i.linha ? `linha ${i.linha}` : null,
  ].filter(Boolean);

  const head = {
    titulo: 'Fichas de manutenção',
    cobertura,
    periodo: periodNote,
    recorte,
  };
  if (total === 0) {
    const beyond = !!from && from > lastDay;
    const before = !!to && !!firstDay && to < firstDay;
    return {
      ...head,
      total: beyond || before ? null : 0,
      resultado:
        beyond || before
          ? `${NO_DATA}. Fichas de manutenção de ${fmtDay(firstDay!)} a ${fmtDay(lastDay)}.`
          : `Nenhuma ficha com este recorte no período (há fichas de ${fmtDay(firstDay!)} a ${fmtDay(lastDay)}).`,
    };
  }

  // Carros com mais fichas no recorte (a frota), pelo prefixo do CCO.
  const topCars = [...byCar].sort((a, b) => b._count._all - a._count._all).slice(0, RECORD_TOP_CARS);
  const car = await carLabels(prisma, topCars.map((c) => ({ vehicleId: c.vehicleId, code: '' })));
  const lista = {
    mostrando: `${showing(rows.length, total)}${pages > 1 ? ` (página ${page} de ${pages}, ${limit} por página)` : ''}`,
    ordem: dir === 'desc' ? 'mais recentes primeiro' : 'mais antigas primeiro',
    fichas: rows.map((r) => recordOut(r, !i.resumido)),
  };
  const out = {
    ...head,
    ...(to && to > lastDay ? { dadosAte: fmtDay(lastDay), fraseParaOUsuario: `Fichas de manutenção atualizadas até ${fmtDay(lastDay).slice(0, 5)}.`, avisoDeCobertura: internalNote(`o período pedido vai até ${fmtDay(to)} e as fichas vão até "dadosAte": os dias seguintes não têm número, não trate como dias sem ficha.`) } : {}),
    total,
    quebras: breakdowns,
    quebrasNota: 'Contagem de FICHAS de quebra (A, S e T) deste recorte. Não é o número de quebras do cartão nem do MKBF, que soma os eventos registrados no próprio sistema: para esse número use mkbf_cartao.',
    comItemPreventivo: preventive,
    custoDasPecasDestasFichas: {
      valor: `R$ ${round2(Number(parts._sum.totalCost ?? 0)).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      nota: 'Soma das peças lançadas nas fichas deste recorte (pela data de abertura da ficha). NÃO é o total do cartão Custo de manutenção, que conta toda peça aplicada no período, com ou sem ficha, e separa Preventiva, Pneus e Corretiva: para "quanto gastamos", use custo_pecas.',
    },
    primeiraFichaDoRecorte: range._min.openedAt ? fmtDay(isoDay(range._min.openedAt)) : null,
    ultimaFichaDoRecorte: range._max.openedAt ? fmtDay(isoDay(range._max.openedAt)) : null,
    porTipo: {
      ...(i.tipo ? { obs: 'como na tela, a contagem por tipo não aplica o filtro de tipo' } : {}),
      tipos: kinds.map((k) => ({ tipo: kindText(k.kind, k.kindLabel), fichas: k._count._all })).sort((a, b) => b.fichas - a.fichas),
    },
    ...(vehicle
      ? {}
      : {
          carrosComFicha: byCar.length,
          carrosComMaisFichas: { mostrando: showing(topCars.length, byCar.length), carros: topCars.map((c) => ({ carro: car(c.vehicleId), fichas: c._count._all })) },
        }),
    lista,
    ...(pages > page ? { proximaPagina: `Há mais fichas: peça "pagina": ${page + 1} (de ${pages}) com os mesmos filtros.` } : {}),
  };
  return fitList(out, lista, 'fichas', total, (n) => `${showing(n, total)} (página ${page} de ${pages}, encurtada para caber: use "resumido" ou um "limite" menor)`);
}

// =============================================================================================
// 5. Tempo parado (por causa e por OS)
// =============================================================================================

export const downtimeSchema = z
  .object({
    de: day.optional(),
    ate: day.optional(),
    carro: z.string().trim().min(1).max(24).optional(),
    limite: clampedInt(DOWNTIME_CARS_MAX).optional(),
  })
  .refine((x) => !x.de || !x.ate || x.de <= x.ate, { message: 'de deve ser antes de ate', path: ['ate'] });
type DowntimeInput = z.infer<typeof downtimeSchema>;

const causeLabel = (c: DowntimeCause) => DOWNTIME_CAUSE_LABELS[c] ?? c;
const pct = (share: number) => `${Math.round(share * 100)}%`;
const byCauseOut = (m: Partial<Record<DowntimeCause, number>>) =>
  (Object.entries(m) as [DowntimeCause, number][])
    .filter(([, min]) => hours(min) > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([c, min]) => ({ causa: causeLabel(c), horas: hours(min) }));

/** O método do cartão "Tempo parado por OS", lido do detalhe que o próprio cartão mostra. */
export function downtimeMethod(w: Pick<DashboardWidget, 'value' | 'detail'>): 'medido' | 'estimado' | null {
  if (w.value === null || !w.detail) return null;
  return /^\s*estimado/i.test(w.detail) ? 'estimado' : 'medido';
}

export async function downtimeOut(deps: WorkshopInsightDeps, i: DowntimeInput) {
  const now = (deps.now ?? (() => new Date()))();
  const today = isoDay(now);
  const ate = i.ate ?? today;
  const de = i.de ?? (i.ate ? `${ate.slice(0, 7)}-01` : `${today.slice(0, 7)}-01`);
  let vehicle: VehicleRef | null = null;
  if (i.carro) {
    vehicle = await findCar(deps, i.carro);
    if (!vehicle) return carNotFound(i.carro);
  }
  const start = startOfDay(de);
  const end = endOfDay(ate > today ? today : ate);
  // O mesmo universo do cartão: trechos que cruzam o período, de OS que param o carro.
  const crossing: Prisma.DowntimeSegmentWhereInput = {
    startedAt: { lte: end },
    OR: [{ endedAt: null }, { endedAt: { gte: start } }],
    workOrder: { ...STOPS_VEHICLE, ...(vehicle ? { vehicleId: vehicle.id } : {}) },
  };
  const [d, w, firstSegment, openNow] = await Promise.all([
    deps.dashboard.downtime({ from: de, to: ate }),
    deps.widgets.build({ kind: 'downtime', from: de, to: ate, ...(vehicle ? { vehicleId: vehicle.id } : {}) } as WidgetQuery),
    deps.prisma.downtimeSegment.findFirst({ where: { workOrder: STOPS_VEHICLE }, orderBy: { startedAt: 'asc' }, select: { startedAt: true } }),
    deps.prisma.downtimeSegment.count({ where: { ...crossing, endedAt: null } }),
  ]);
  const since = firstSegment ? isoDay(firstSegment.startedAt) : null;
  const car = await carLabels(deps.prisma, d.cars.map((c) => ({ vehicleId: c.vehicleId, code: c.code })));

  // --- Por causa (cartão "Tempo parado por causa") ---
  const causeHead = {
    cartao: 'Tempo parado por causa',
    metodo: 'MEDIDO pelo relógio de parada das OS do sistema',
    periodo: fmtRange(d.from, d.to),
    ...(d.from !== de || d.to !== ate ? { periodoPedido: fmtRange(de, ate), obs: 'O período não passa de hoje.' } : {}),
    medidoDesde: since ? fmtDay(since) : null,
    unidade: 'horas',
  };
  const noCause = since
    ? `${NO_DATA}: nenhum trecho de parada medido em ${fmtRange(d.from, d.to)}. O tempo parado por causa é medido desde ${fmtDay(since)}. ${internalNote('antes desse dia não há medição por causa: não trate como zero hora parada.')}`
    : `${NO_DATA}: ainda não há OS com tempo parado medido. ${internalNote('não trate como zero hora parada.')}`;
  let porCausa: Record<string, unknown>;
  if (vehicle) {
    const mine = d.cars.find((c) => c.vehicleId === vehicle!.id);
    porCausa = mine
      ? {
          ...causeHead,
          carro: carOf(vehicle),
          horasParadas: hours(mine.minutes),
          os: mine.workOrders,
          causas: byCauseOut(mine.byCause),
          trechosAindaAbertos: openNow,
        }
      : {
          ...causeHead,
          carro: carOf(vehicle),
          horasParadas: null,
          resultado: d.totalDowntimeMinutes > 0 || (since && since <= d.to) ? `O carro ${carOf(vehicle)} não tem trecho de parada medido neste período (a frota tem ${hours(d.totalDowntimeMinutes).toLocaleString('pt-BR')} h medidas).` : noCause,
        };
  } else if (d.totalDowntimeMinutes === 0) {
    porCausa = { ...causeHead, horasParadas: null, resultado: noCause };
  } else {
    const limit = i.limite ?? DOWNTIME_CARS_DEFAULT;
    const vehiclesByCause = new Map(d.perCause.map((p) => [p.cause, p]));
    const shownCars = d.cars.slice(0, limit);
    porCausa = {
      ...causeHead,
      horasParadas: hours(d.totalDowntimeMinutes),
      carrosQuePararam: d.vehicleCount,
      mediaPorCarroHoras: d.avgMinutesPerVehicle === null ? null : hours(d.avgMinutesPerVehicle),
      causas: d.downtimeByCause.map((c) => ({
        causa: causeLabel(c.cause),
        horas: hours(c.minutes),
        parte: pct(c.share),
        carros: vehiclesByCause.get(c.cause)?.vehicles ?? 0,
        mediaPorCarroHoras: hours(vehiclesByCause.get(c.cause)?.avgMinutesPerVehicle ?? 0),
      })),
      trechosAindaAbertos: openNow,
      carrosComMaisTempoParado: {
        mostrando: showing(shownCars.length, d.cars.length),
        carros: shownCars.map((c) => ({ carro: car(c.vehicleId), horas: hours(c.minutes), os: c.workOrders, causas: byCauseOut(c.byCause) })),
      },
    };
  }

  // --- Por OS (cartão "Tempo parado por OS": medido ou estimado) ---
  const method = downtimeMethod(w);
  const fellBack = w.fellBack || w.used.from !== de || w.used.to !== ate;
  const porOS = {
    cartao: 'Tempo parado por OS',
    ...(vehicle ? { carro: carOf(vehicle) } : {}),
    periodoUsado: fmtRange(w.used.from, w.used.to),
    ...(fellBack ? { periodoPedido: fmtRange(de, ate), dadosAte: fmtDay(w.used.to), fraseParaOUsuario: `Tempo parado atualizado até ${shortDay(w.used.to)}.` } : {}),
    ...(w.value === null
      ? {
          tempoMedio: null,
          resultado: `${NO_DATA}${w.neverHadData ? ' (o indicador ainda não tem dado em dia nenhum)' : ''}${w.detail ? `: ${w.detail}` : ''}.`,
        }
      : {
          metodo: method === 'estimado' ? 'ESTIMADO pela operação e pelas fichas (horas paradas da disponibilidade ÷ quebras)' : 'MEDIDO nas OS liberadas pelo sistema com o carro parado',
          tempoMedio: formatDuration(w.value),
          minutos: w.value,
          conta: w.detail,
          periodoAnterior:
            w.previous === null
              ? { tempoMedio: null, obs: 'Sem comparação: período anterior sem dado, com amostra pequena ou medido por outro método.' }
              : { periodo: w.previousRange ? fmtRange(w.previousRange.from, w.previousRange.to) : null, tempoMedio: formatDuration(w.previous), minutos: w.previous },
        }),
    ...(w.systemSince !== undefined ? { medicaoPeloSistemaDesde: fmtDayOrNull(w.systemSince) } : {}),
  };

  return {
    titulo: 'Tempo parado',
    comoLer: 'São dois cartões diferentes: "por causa" soma as horas paradas por etapa (sempre medido); "por OS" é a média por quebra (medido ou estimado: veja o método). Cite sempre qual é qual.',
    porCausa,
    porOS,
    regras: { porCausa: DOWNTIME_CAUSE_RULE, porOS: DOWNTIME_WO_RULE },
  };
}

// =============================================================================================
// Definições
// =============================================================================================

const carField = { type: 'string', description: 'Um carro só: prefixo do CCO que a tela mostra (ex.: 81759), número do carro (759) ou placa.' } as const;
const shortDay = (iso: unknown) => (typeof iso === 'string' && ISO_DAY.test(iso) ? fmtDay(iso).slice(0, 5) : '');
const periodLabel = (i: Record<string, unknown>) => {
  const de = shortDay(i.de);
  const ate = shortDay(i.ate);
  if (de && ate) return de === ate ? ` de ${de}` : ` de ${de} a ${ate}`;
  return de ? ` desde ${de}` : ate ? ` até ${ate}` : '';
};

export function buildWorkshopInsightTools(deps: WorkshopInsightDeps): IaToolDef[] {
  return [
    {
      name: PLAN_TOOL_NAME,
      description:
        'O Plano de hoje da oficina, o mesmo do topo da Garagem: os carros parados que dá para liberar hoje, em ordem, cada um com a OS, a falha, o que falta para liberar, a peça, a meta de horário (até as 10h, até as 15h, até o fim do dia), o status de agora na Garagem (Pendente, Serviço, Aguardando, Bacalhau) e as horas de operação que voltam; quantos já foram liberados; as horas e os pontos de disponibilidade que o plano devolve; quantos carros estão parados na oficina e quantos em Bacalhau (fora do plano); e os Carros em risco que estão na oficina agora, para inspecionar antes de soltar. QUANDO USAR: "qual é o plano de hoje / do dia", "o que a oficina libera hoje", "quais carros saem até as 10h", "quanto o plano devolve de disponibilidade", "como está o cumprimento do plano". O sistema calcula tudo; cite os carros pelo prefixo que vier. Não recebe parâmetros.',
      schema: planSchema,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      label: () => 'Plano de hoje',
      run: () => planOut(deps),
    },
    {
      name: REPEATS_TOOL_NAME,
      description: `Falhas reincidentes, a mesma lista da Garagem: carros em que a mesma família de defeito constatado voltou em até ${REPEAT_WINDOW_DAYS} dias (esta é a ÚNICA definição de reincidência a usar; a "reincidência" de carros críticos e do raio-x é outra conta, por período). Sem "carro": todas as cadeias abertas agora na frota (carro, falha, quantas vezes, em quantos dias, datas, quantas foram socorro na rua, OS aberta agora), a contagem por falha e o resumo dos últimos 6 meses (quebras com defeito constatado, voltas e voltas com socorro), com total e paginação. Com "carro": vez a vez, o que foi constatado, o que foi feito e as peças aplicadas, a taxa de volta de cada serviço em carros iguais, onde a causa costuma estar (o item da ficha que encerrou a mesma falha em outros carros) e a peça do conserto que encerrou. QUANDO USAR: "quais falhas estão voltando", "que carros têm falha reincidente", "o 81759 voltou com a mesma falha: o que já foi feito e onde costuma estar a causa", "que serviço não resolveu". A saída diz até que dia há ficha de quebra carregada.`,
      schema: repeatsSchema,
      inputSchema: {
        type: 'object',
        properties: {
          carro: { ...carField, description: `${carField.description} Devolve o detalhe das cadeias dele.` },
          falha: { type: 'string', description: 'Filtra a lista da frota pela família do defeito (ex.: "motor", "freio", "portas").' },
          limite: { type: 'integer', minimum: 1, maximum: CHAINS_MAX, description: `Cadeias por página (padrão ${CHAINS_DEFAULT}, até ${CHAINS_MAX}; acima disso vem o máximo e as demais em "pagina").` },
          pagina: { type: 'integer', minimum: 1, description: 'Página da lista (padrão 1).' },
        },
        additionalProperties: false,
      },
      label: (i) => `Falhas reincidentes${i.carro ? ` do carro ${String(i.carro)}` : ''}${i.falha ? ` · ${String(i.falha)}` : ''}`,
      run: (i) => repeatsOut(deps, i as RepeatsInput),
    },
    {
      name: RISK_TOOL_NAME,
      description: `Carros em risco, a mesma lista do cartão do Dashboard: os ${RISK_LIST_SIZE} carros com mais chance de quebrar nos próximos ${RISK_HORIZON_DAYS} dias, pelos pontos que o sistema calcula (3 × quebras em 30 dias + quebras em 90 dias + 2 × falhas voltando em 60 dias; só carros rodando). Para cada carro: posição, quebras em 30 e 90 dias, falhas voltando, o motivo em palavras e, se está na oficina agora, o status na Garagem. Traz também quantos estão na oficina e quantos rodando, a lista por modelo e o acerto da conta medido no histórico (de cada 20 apontados, quantos quebraram em 14 dias, contra o normal da frota). QUANDO USAR: "quais carros têm mais risco de quebrar", "quais carros de risco estão na oficina", "o 81759 está em risco?", "a conta de risco acerta?". NÃO é "Carros críticos" (ranking do que já aconteceu no período: quebras, custo, reincidência e tempo parado). A saída diz até que dia há km carregado: a lista vale a partir do dia seguinte.`,
      schema: riskSchema,
      inputSchema: {
        type: 'object',
        properties: {
          carro: { ...carField, description: `${carField.description} Diz se ele está na lista e em que posição.` },
          soNaOficina: { type: 'boolean', description: 'Lista só os carros em risco que estão na oficina agora.' },
        },
        additionalProperties: false,
      },
      label: (i) => (i.carro ? `Risco do carro ${String(i.carro)}` : `Carros em risco${i.soNaOficina ? ' na oficina' : ''}`),
      run: (i) => riskOut(deps, i as RiskInput),
    },
    {
      name: RECORDS_TOOL_NAME,
      description: `Fichas de manutenção do histórico da oficina (na tela, o cartão Fichas de manutenção da página do carro): cada ficha com data, carro, tipo (garagem, recolhida normal, recolhida anormal, socorro, troca, valetamento, preventiva...), defeito alegado e constatado, o que foi feito, linha, mecânico, os serviços (com km do serviço e KM LIM) e as peças aplicadas com custo. Filtra por período, carro, tipo, só quebras, só preventivas, texto (alegado, constatado ou o que foi feito), serviço, peça, matrícula do mecânico e linha. Devolve o total do recorte, quantas são quebras, quantas têm item preventivo, o custo das peças, a contagem por tipo, os carros com mais fichas e a lista paginada ("mostrando N de M"), além de até que dia há ficha carregada. QUANDO USAR: "quantas fichas a oficina abriu em novembro, por tipo", "quando foi a última troca de embreagem do 81759", "o que foi feito na preventiva de outubro do 80412", "quais carros tiveram ficha de freio em novembro", "quantas fichas o mecânico 1234 fez em dezembro", "histórico do carro". Não são as OS abertas no sistema. Sem período: com "carro", o histórico inteiro dele; sem carro, os ${RECORDS_DEFAULT_DAYS} dias até a última ficha carregada. Para contar, o total já vem pronto: nunca conte pela lista, que é só uma página.`,
      schema: recordsSchema,
      inputSchema: {
        type: 'object',
        properties: {
          de: { type: 'string', description: 'Início, AAAA-MM-DD.' },
          ate: { type: 'string', description: 'Fim, AAAA-MM-DD (inclusive).' },
          carro: carField,
          tipo: { type: 'string', description: 'Letra do tipo da ficha, como vem em "porTipo" (ex.: G garagem, R recolhida normal, A recolhida anormal, S socorro, T troca, V valetamento).' },
          soQuebras: { type: 'boolean', description: 'Só as quebras do MKBF: recolhida anormal, socorro e troca.' },
          soPreventivas: { type: 'boolean', description: 'Só fichas com item preventivo (KM LIM maior que zero).' },
          texto: { type: 'string', description: 'Trecho no número da OS ou da ficha, no defeito alegado, no constatado ou no que foi feito (ex.: "embreagem").' },
          servico: { type: 'string', description: 'Trecho do serviço ou componente registrado na ficha (ex.: "lona de freio"), ou o código dele.' },
          peca: { type: 'string', description: 'Trecho da descrição da peça aplicada, ou o código do material.' },
          mecanico: { type: 'string', description: 'Matrícula do mecânico (na ficha, no serviço ou na peça).' },
          linha: { type: 'string', description: 'Linha em que o carro estava.' },
          ordem: { type: 'string', enum: ['recentes', 'antigas'], description: 'Ordem da lista (padrão: recentes).' },
          limite: { type: 'integer', minimum: 1, maximum: RECORDS_MAX, description: `Fichas por página (padrão ${RECORDS_DEFAULT}, até ${RECORDS_MAX}; acima disso vem o máximo e as demais em "pagina").` },
          pagina: { type: 'integer', minimum: 1, description: 'Página da lista (padrão 1).' },
          resumido: { type: 'boolean', description: 'Sem a lista de serviços e peças de cada ficha (cabe mais ficha por página).' },
        },
        additionalProperties: false,
      },
      label: (i) => `Fichas de manutenção${i.carro ? ` do carro ${String(i.carro)}` : ''}${periodLabel(i)}`,
      run: (i) => recordsOut(deps, i as RecordsInput),
    },
    {
      name: DOWNTIME_TOOL_NAME,
      description:
        'Tempo parado, com as mesmas contas dos dois cartões do Dashboard, dizendo qual é medido e qual é estimado. (1) "Tempo parado por causa": horas paradas dentro do período por etapa (Fila, Material, Execução, Inspeção, Limpeza, Aguardando liberação), com a parte de cada uma, quantos carros pararam, a média por carro, os carros com mais tempo parado e quantos trechos seguem abertos; sempre MEDIDO pelo relógio das OS do sistema, inclui a parada que começou antes do período e a de OS ainda aberta. (2) "Tempo parado por OS": a média da quebra à liberação, MEDIDA nas OS liberadas pelo sistema ou, sem nenhuma no período (todo o histórico importado), ESTIMADA pela operação e pelas fichas (horas paradas da disponibilidade ÷ quebras), com o período usado e a comparação com o período anterior. QUANDO USAR: "onde o carro parado mais ficou: fila, peça ou execução", "quanto tempo os carros esperaram peça", "qual o tempo médio de carro parado em novembro", "quais carros ficaram mais tempo parados", "tempo parado do 81759". Sem "de" e "ate" vale o mês corrente até hoje. Quando vier "Sem dados para este período", diga isso e desde quando há medição: nunca zero.',
      schema: downtimeSchema,
      inputSchema: {
        type: 'object',
        properties: {
          de: { type: 'string', description: 'Início, AAAA-MM-DD. Sem ele, o dia 1 do mês de "ate" (ou do mês corrente).' },
          ate: { type: 'string', description: 'Fim, AAAA-MM-DD (inclusive). Sem ele, hoje.' },
          carro: { ...carField, description: `${carField.description} Devolve o tempo parado dele, por causa e por OS.` },
          limite: { type: 'integer', minimum: 1, maximum: DOWNTIME_CARS_MAX, description: `Carros na lista dos que mais ficaram parados (padrão ${DOWNTIME_CARS_DEFAULT}, até ${DOWNTIME_CARS_MAX}).` },
        },
        additionalProperties: false,
      },
      label: (i) => `Tempo parado${i.carro ? ` do carro ${String(i.carro)}` : ''}${periodLabel(i)}`,
      run: (i) => downtimeOut(deps, i as DowntimeInput),
    },
  ];
}
