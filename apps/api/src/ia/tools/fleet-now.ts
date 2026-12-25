import { z } from 'zod';
import {
  AVAILABILITY_TARGET_PCT,
  GARAGE_FLOW_STAGES,
  OFFICE_STATUS_LABELS,
  VEHICLE_STATUS_LABELS,
  VehicleStatus,
  garageFlowReading,
  garageFlowRunningPct,
  garageFlowStagedCars,
  type GarageFlow,
  type GarageFlowCar,
  type GarageFlowStageKey,
  type GarageSheet,
  type GarageSheetRow,
  type OfficeStatus,
} from '@app/shared';
import type { PrismaService } from '../../prisma/prisma.service';
import { FLEET_UNIVERSE } from '../../dashboard/fleet-group';
import { flowDuration } from '../../dashboard/garage-flow';
import { GarageFlowService } from '../../dashboard/garage-flow.service';
import type { IaToolDef } from '../ia-tools.service';
import { resolveVehicleRef } from './car-ref';

/**
 * Ferramenta "frota_agora" da ia.Transppass: a frota neste instante, com os MESMOS números do
 * anel "Em operação agora" e do cartão "Fluxo da garagem agora" do Dashboard e da planilha da
 * Garagem.
 *
 * Nenhuma conta mora aqui:
 *  - frota, em operação, indisponíveis, etapas (com a lista de carros, o atraso e o tempo de cada
 *    um), gargalo, Bacalhau, fila da valeta e liberados hoje vêm de GarageFlowService.build()
 *    (GET /dashboard/flow), que usa fleetNow + bacalhauVehicles, a base do anel;
 *  - o gargalo e os carros fora de operação são lidos pelas funções da tela
 *    (garageFlowReading, garageFlowOutOfFlow, garageFlowRunningPct, de @app/shared);
 *  - o placar Pendente / Serviço / Operação / Aguardando / Bacalhau / Encerrada e os atrasos por
 *    status vêm de GarageService.sheet() (GET /garage/sheet), a planilha da Garagem.
 * Aqui só se busca o prefixo do CCO de cada carro, o motivo da parada (a regra da lista "A frota
 * agora" do Dashboard) e os veículos de apoio, que ficam fora do anel e vão à parte.
 *
 * Substitui frota_resumo (outro universo: contava guincho e carro de treinamento; outro Bacalhau:
 * só o status do carro; lista cortada em 60 sem aviso; percentual chamado de "disponibilidade")
 * e o resumo de `fila` (não tirava o carro em Bacalhau da espera da valeta).
 */

/** Meta do anel "Em operação agora": a mesma da tela, a meta única do sistema em @app/shared (93%). */
export const RUNNING_TARGET_PCT = AVAILABILITY_TARGET_PCT;
/** Carros por lista sem pedido de etapa ou de status; com um deles, a lista pedida vai até LIST_MAX. */
export const LIST_DEFAULT = 6;
export const LIST_FOCUS_DEFAULT = 40;
export const LIST_MAX = 60;
/** Acima disto a saída encolhe as listas (e diz que encolheu): o chat corta em 14.000 caracteres. */
export const MAX_OUT_CHARS = 11_000;

type SheetReader = { sheet(range?: { from: string; to: string }): Promise<GarageSheet> };
type FlowReader = { build(now?: Date): Promise<GarageFlow> };
type VehicleRef = { id: string; code: string; ccoPrefix: string | null; plate: string | null };

export interface FleetNowDeps {
  prisma: PrismaService;
  /** A planilha da Garagem (GarageService). */
  garage: SheetReader;
  /** O fluxo do Dashboard. Sem ele, o próprio GarageFlowService é criado aqui (só precisa do Prisma). */
  garageFlow?: FlowReader;
  /** Acha o carro pelo prefixo do CCO, número interno ou placa. Padrão: resolveVehicleRef (car-ref.ts). */
  resolveVehicle?: (ref: string) => Promise<VehicleRef | null>;
  /** Relógio injetável para os testes. */
  now?: () => Date;
}

// --- Nomes da tela ------------------------------------------------------------------

/** Chave de entrada (sem acento) de cada etapa do fluxo. */
export const ETAPAS = ['triagem', 'socorro', 'fila', 'oficina', 'bacalhau', 'inspecao', 'limpeza', 'liberacao'] as const;
export type Etapa = (typeof ETAPAS)[number];
const STAGE_OF: Record<Etapa, GarageFlowStageKey> = {
  triagem: 'triage',
  socorro: 'field',
  fila: 'queue',
  oficina: 'shop',
  bacalhau: 'part',
  inspecao: 'inspection',
  limpeza: 'cleaning',
  liberacao: 'release',
};
/** Os nomes das etapas no cartão (dicionário da tela, dashboard.stages). */
export const STAGE_LABEL: Record<GarageFlowStageKey, string> = {
  triage: 'Triagem',
  field: 'Socorro',
  queue: 'Fila da garagem',
  shop: 'Oficina',
  part: 'Bacalhau',
  inspection: 'Inspeção',
  cleaning: 'Limpeza',
  release: 'Liberação',
};
/** O que acontece em cada etapa (resumo da ajuda do cartão). */
const STAGE_HELP: Record<GarageFlowStageKey, string> = {
  triage: 'falha apontada, o PCM decide o destino (prazo de 30 min)',
  field: 'carro na rua, equipe de socorro no local',
  queue: 'triado, com OS aberta, aguarda a oficina',
  shop: 'na oficina, OS em andamento',
  part: 'travado por falta de peça',
  inspection: 'serviço encerrado, aguarda o Líder aprovar',
  cleaning: 'serviço encerrado, na limpeza (corre junto com a inspeção)',
  release: 'limpo e aprovado, falta a Manutenção liberar',
};

export const STATUS_GARAGEM = ['pendente', 'servico', 'operacao', 'aguardando', 'bacalhau', 'encerrada'] as const;
export type StatusGaragem = (typeof STATUS_GARAGEM)[number];
const OFFICE_OF: Record<StatusGaragem, OfficeStatus> = {
  pendente: 'PENDENTE',
  servico: 'SERVICO',
  operacao: 'OPERACAO',
  aguardando: 'AGUARDANDO',
  bacalhau: 'BACALHAU',
  encerrada: 'ENCERRADA',
};
const TYPE_LABEL: Record<GarageSheetRow['typeLetter'], string> = { C: 'corretiva', P: 'preventiva', L: 'limpeza' };
const NEXT_STEP: Record<NonNullable<GarageSheetRow['nextStep']>, string> = { START: 'Iniciar serviço', RELEASE: 'Liberar' };

// --- Entrada ------------------------------------------------------------------------

export const fleetNowSchema = z.object({
  carro: z.string().trim().min(2).max(16).optional(),
  etapa: z.enum(ETAPAS).optional(),
  statusGaragem: z.enum(STATUS_GARAGEM).optional(),
  limite: z.number().int().min(1).max(LIST_MAX).optional(),
});

// --- Texto --------------------------------------------------------------------------

const carOf = (v: { code: string; ccoPrefix?: string | null } | null | undefined, fallback = '') => (v ? (v.ccoPrefix ?? v.code) : fallback);
const cut = (s: string | null | undefined, n = 70) => (s ? (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s) : null);
/** "22/12/2026 14:05", no horário de São Paulo. */
export function fmtDateTime(d: Date | string): string {
  const sp = new Date(new Date(d).getTime() - 3 * 3_600_000).toISOString();
  return `${sp.slice(8, 10)}/${sp.slice(5, 7)}/${sp.slice(0, 4)} ${sp.slice(11, 16)}`;
}
/** A lista cortada diz o total: "mostrando 6 de 14". */
export function shown<T>(all: readonly T[], limit: number): { lista: T[]; mostrando: string; foraDaLista?: number } {
  const lista = all.slice(0, limit);
  return {
    lista,
    mostrando: lista.length === all.length ? `todos (${all.length})` : `mostrando ${lista.length} de ${all.length}`,
    ...(lista.length < all.length ? { foraDaLista: all.length - lista.length } : {}),
  };
}

/** A posição do anel contra a meta, com as mesmas faixas de cor da tela (meta e meta − 10). */
export function ringSituation(pct: number, fleet: number): string {
  if (fleet === 0) return 'sem frota cadastrada';
  if (pct >= RUNNING_TARGET_PCT) return 'na meta ou acima';
  return pct >= RUNNING_TARGET_PCT - 10 ? 'abaixo da meta (faixa de atenção)' : 'abaixo da meta (faixa crítica: mais de 10 pontos abaixo)';
}

// --- A consulta ---------------------------------------------------------------------

type VehicleInfo = { id: string; code: string; ccoPrefix: string | null; application: string; isActive: boolean; status: VehicleStatus };

async function load(deps: FleetNowDeps) {
  const now = deps.now?.() ?? new Date();
  const flowService: FlowReader = deps.garageFlow ?? new GarageFlowService(deps.prisma);
  const [flow, sheet, vehicles] = await Promise.all([
    flowService.build(now),
    deps.garage.sheet(),
    deps.prisma.vehicle.findMany({ select: { id: true, code: true, ccoPrefix: true, application: true, isActive: true, status: true } }) as Promise<VehicleInfo[]>,
  ]);
  const vehicleOf = new Map(vehicles.map((v) => [v.id, v]));

  // Motivo da parada, pela regra da lista "A frota agora" do Dashboard: a quebra em aberto mais
  // recente (item do catálogo ou o relato); sem ela, a falha da ficha na planilha da Garagem.
  const outIds = GARAGE_FLOW_STAGES.flatMap((k) => flow.stages[k].cars.map((c) => c.vehicleId));
  const events = outIds.length
    ? await deps.prisma.failureEvent.findMany({
        where: { vehicleId: { in: outIds }, status: { notIn: ['CLOSED', 'CANCELLED'] } },
        orderBy: { reportedAt: 'desc' },
        select: { vehicleId: true, reportedDescription: true, catalogItem: { select: { description: true } } },
      })
    : [];
  const reasonOf = new Map<string, string>();
  for (const e of events) {
    const text = e.catalogItem?.description ?? e.reportedDescription;
    if (text && !reasonOf.has(e.vehicleId)) reasonOf.set(e.vehicleId, text);
  }
  const rowOfOrder = new Map(sheet.rows.filter((r) => !r.historical).map((r) => [r.workOrderId, r]));
  return { now, flow, sheet, vehicles, vehicleOf, reasonOf, rowOfOrder };
}
type Loaded = Awaited<ReturnType<typeof load>>;

/** O status da Garagem como a tela escreve: "Serviço (inspeção)". */
const officeLabel = (r: Pick<GarageSheetRow, 'status' | 'stage'>) => `${OFFICE_STATUS_LABELS[r.status]}${r.stage ? ` (${r.stage})` : ''}`;

/** O carro de uma etapa do fluxo: prefixo do CCO, relógio da etapa (o texto da tela) e o que a Garagem diz da ficha. */
function flowCarOut(d: Loaded, c: GarageFlowCar, stage: GarageFlowStageKey | null = null) {
  const row = c.workOrderId ? d.rowOfOrder.get(c.workOrderId) : undefined;
  return {
    carro: carOf(d.vehicleOf.get(c.vehicleId), c.vehicleCode),
    ...(c.workOrderCode ? { os: c.workOrderCode } : {}),
    naEtapaHa: flowDuration(c.minutes),
    ...(c.late ? { atrasado: true } : {}),
    // No Bacalhau o prazo que vence é o da peça (Almoxarifado), não a previsão de saída da OS.
    ...(c.late && c.lateMinutes !== null ? { [stage === 'part' ? 'prazoDaPecaVencidoHa' : 'atraso']: flowDuration(Math.max(1, c.lateMinutes)) } : {}),
    ...(row ? { statusNaGaragem: officeLabel(row) } : {}),
    ...(row?.eta ? { previsaoDeSaida: fmtDateTime(row.eta) } : {}),
    ...(row?.mechanics.length ? { mecanicos: row.mechanics.join(', ') } : {}),
    motivo: cut(d.reasonOf.get(c.vehicleId) ?? row?.failure.title) ?? 'sem motivo registrado',
  };
}

/** A ficha na planilha da Garagem. */
function sheetRowOut(d: Loaded, r: GarageSheetRow) {
  return {
    carro: carOf(d.vehicleOf.get(r.vehicleId), r.vehicleCode),
    os: r.workOrderCode,
    tipo: TYPE_LABEL[r.typeLetter],
    status: officeLabel(r),
    falha: cut(r.failure.title),
    ...(r.isSafety ? { seguranca: true } : {}),
    entrada: fmtDateTime(r.enteredAt),
    ...(r.eta ? { previsaoDeSaida: fmtDateTime(r.eta) } : {}),
    ...(r.lateMinutes !== null ? { atraso: flowDuration(r.lateMinutes) } : {}),
    ...(r.mechanics.length ? { mecanicos: r.mechanics.join(', ') } : {}),
    ...(r.openPartRequests ? { pedidosDePecaAbertos: r.openPartRequests } : {}),
    ...(r.nextStep ? { proximoPasso: NEXT_STEP[r.nextStep] } : {}),
    ...(r.releasedAt ? { liberadaEm: fmtDateTime(r.releasedAt) } : {}),
  };
}

function stageOut(d: Loaded, key: GarageFlowStageKey, limit: number) {
  const s = d.flow.stages[key];
  if (s.count === 0) return { etapa: STAGE_LABEL[key], carros: 0 };
  return {
    etapa: STAGE_LABEL[key],
    oQueE: STAGE_HELP[key],
    carros: s.count,
    atrasados: s.late,
    ...(s.oldestMinutes !== null ? { maisAntigoHa: flowDuration(s.oldestMinutes) } : {}),
    ...(s.maxLateMinutes !== null ? { maiorAtraso: flowDuration(Math.max(1, s.maxLateMinutes)) } : {}),
    ...shown(s.cars.map((c) => flowCarOut(d, c, key)), limit),
  };
}

function summary(d: Loaded, i: { etapa?: Etapa; statusGaragem?: StatusGaragem; limite?: number }, limit: number) {
  const { flow, sheet } = d;
  const pct = garageFlowRunningPct(flow);
  const reading = garageFlowReading(flow);
  const neck = reading.neck;
  const focus = i.etapa ? STAGE_OF[i.etapa] : null;
  const office = i.statusGaragem ? OFFICE_OF[i.statusGaragem] : null;
  // Com uma etapa ou um status pedido, só a lista pedida vem carro a carro; o resto vem em números.
  const stageLimit = (key: GarageFlowStageKey) => (focus ? (key === focus ? limit : 0) : office ? 0 : limit);

  const outOfService = d.vehicles.filter((v) => v.isActive && v.application === FLEET_UNIVERSE.application && v.status === VehicleStatus.OUT_OF_SERVICE);
  const support = d.vehicles.filter((v) => v.isActive && v.application !== FLEET_UNIVERSE.application);
  const supportOut = support.filter((v) => v.status !== VehicleStatus.AVAILABLE && v.status !== VehicleStatus.IN_LINE);
  const queue = flow.stages.queue;
  const part = flow.stages.part;
  const c = sheet.counters;
  const live = sheet.rows.filter((r) => !r.historical);
  const officeRows = office ? live.filter((r) => r.status === office) : [];

  return {
    agora: fmtDateTime(flow.generatedAt || d.now),
    cobertura:
      'Estado da frota neste instante (não é um período): os mesmos números do anel "Em operação agora" e do cartão "Fluxo da garagem agora" do Dashboard e da planilha da Garagem. Universo: só a frota (carros ativos de aplicação FROTA); guincho e carro de treinamento ficam fora e vêm em "apoio".',
    ...(focus || office ? { recorte: focus ? `Lista carro a carro só da etapa ${STAGE_LABEL[focus]}` : `Lista ficha a ficha só do status ${OFFICE_STATUS_LABELS[office as OfficeStatus]} da Garagem` } : {}),
    emOperacaoAgora: reading.empty
      ? { aviso: 'Sem dados: nenhum carro ativo de aplicação FROTA no cadastro.' }
      : {
          frota: flow.fleet,
          emOperacao: flow.running,
          pct,
          metaPct: RUNNING_TARGET_PCT,
          situacao: ringSituation(pct, flow.fleet),
          indisponiveis: flow.out,
          nota: 'Carros em linha ou prontos no pátio ÷ frota. NÃO é a Disponibilidade operacional dos Indicadores (aquela mede horas disponíveis ÷ horas exigidas no período); as duas usam a meta de 93%.',
        },
    fluxoDaGaragem: {
      indisponiveis: flow.out,
      nasEtapas: garageFlowStagedCars(flow),
      foraDeOperacao: {
        carros: reading.outOfFlow,
        ...(outOfService.length ? shown(outOfService.map((v) => carOf(v)), Math.max(limit, 10)) : {}),
        nota: 'Carro fora de operação é administrativo, sem OS andando: fica fora das etapas. Indisponíveis = etapas + fora de operação.',
      },
      gargalo: neck
        ? {
            etapa: STAGE_LABEL[neck.key],
            carros: neck.count,
            atrasados: neck.late,
            ...(neck.clock === 'late'
              ? { relogio: 'atraso pela previsão de saída', ...(neck.maxLateMinutes !== null ? { maiorAtraso: flowDuration(Math.max(1, neck.maxLateMinutes)) } : {}) }
              : { relogio: 'tempo de espera', ...(neck.oldestMinutes !== null ? { maisAntigoHa: flowDuration(neck.oldestMinutes) } : {}) }),
            regra: 'A etapa com mais carros atrasados; no empate, a de espera mais longa (escolha do sistema, a mesma do cartão).',
          }
        : null,
      etapas: GARAGE_FLOW_STAGES.map((key) => {
        const lim = stageLimit(key);
        if (lim > 0) return stageOut(d, key, lim);
        const s = flow.stages[key];
        return { etapa: STAGE_LABEL[key], carros: s.count, atrasados: s.late, ...(s.oldestMinutes !== null ? { maisAntigoHa: flowDuration(s.oldestMinutes) } : {}), ...(s.count ? { lista: 'não pedida nesta consulta (peça a etapa para ver os carros)' } : {}) };
      }),
      rodandoComFichaAberta: {
        carros: flow.runningWithOpenOrder.count,
        deferidosNaTriagem: flow.runningWithOpenOrder.deferred,
        ...(flow.runningWithOpenOrder.count && !focus && !office
          ? shown(
              flow.runningWithOpenOrder.cars.map((car) => ({
                carro: carOf(d.vehicleOf.get(car.vehicleId), car.vehicleCode),
                os: car.workOrderCode,
                fichaAbertaHa: flowDuration(car.minutes),
                ...(car.late && car.lateMinutes !== null ? { atraso: flowDuration(car.lateMinutes) } : {}),
              })),
              limit,
            )
          : {}),
        nota: 'Estes carros estão em operação (contam no anel): seguem rodando com a ficha aberta, adiados na Triagem ou marcados em Operação na Garagem. Não são carros parados.',
      },
      liberadosHoje: flow.releasedToday,
      regraDoAtraso:
        'Triagem: mais de 30 min sem decisão. Socorro: mais de 1 h na rua ou além do término estimado. Fila da garagem, Oficina, Inspeção, Limpeza e Liberação: previsão de saída da OS vencida. Bacalhau: prazo da peça vencido.',
    },
    fila: {
      esperandoValeta: queue.count,
      maisAntigo: queue.cars[0] ? { carro: carOf(d.vehicleOf.get(queue.cars[0].vehicleId), queue.cars[0].vehicleCode), esperaHa: flowDuration(queue.cars[0].minutes) } : null,
      comPrevisaoVencida: queue.late,
      emManutencaoNaOficina: flow.stages.shop.count,
      nota: 'O mesmo número do cartão "Fila da garagem" do Dashboard: carro da fila travado por peça sai daqui e conta no Bacalhau.',
    },
    bacalhau: {
      carrosParadosPorPeca: part.count,
      comPrazoDaPecaVencido: part.late,
      ...(part.oldestMinutes !== null ? { maisAntigoHa: flowDuration(part.oldestMinutes) } : {}),
      fichasEmBacalhauNaGaragem: c.bacalhau,
      regra:
        'Regra única da Garagem: carro com status Bacalhau, ou cuja OS aguarda peça ou tem serviço parado por material sem nenhum outro andando. "carrosParadosPorPeca" é o número do fluxo do Dashboard (só a frota, um carro por vez); "fichasEmBacalhauNaGaragem" é o contador da planilha (fichas, inclui OS avulsa e veículo de apoio).',
    },
    garagem: {
      fichasAbertas: c.open,
      pendente: c.pendente,
      servico: c.servico,
      operacao: c.operacao,
      aguardando: c.aguardando,
      bacalhau: c.bacalhau,
      encerradasHoje: c.encerrada,
      atrasadas: { total: c.late.total, pendente: c.late.pendente, servico: c.late.servico, operacao: c.late.operacao, aguardando: c.late.aguardando, bacalhau: c.late.bacalhau },
      ...(office ? { fichas: { status: OFFICE_STATUS_LABELS[office], ...shown(officeRows.map((r) => sheetRowOut(d, r)), limit) } } : {}),
      legenda:
        'Placar da planilha da Garagem, uma ficha (OS de origem) por linha. Pendente = ninguém começou; Serviço = mecânico trabalhando ou inspeção, limpeza, liberar; Aguardando = peça solicitada, ficha não travada; Bacalhau = travada por peça; Operação = carro rodando com a ficha aberta; Encerrada = liberada hoje. Atrasada = previsão de saída vencida. Conta fichas, não carros: inclui OS avulsa (que não para o carro) e veículo de apoio, por isso não fecha com os indisponíveis do anel.',
    },
    liberadasHoje: {
      noFluxoDoDashboard: flow.releasedToday,
      naGaragem: c.encerrada,
      nota: 'Fluxo do Dashboard: OS liberadas hoje que seguravam carro da frota (carros que voltaram a rodar). Garagem: toda ficha de origem liberada hoje, inclusive a OS avulsa e a de limpeza. Para "quantos carros a oficina devolveu hoje" use a do fluxo.',
    },
    apoio: {
      veiculos: support.length,
      indisponiveis: supportOut.length,
      ...(supportOut.length ? shown(supportOut.map((v) => `${carOf(v)} (${v.application.toLowerCase()}, ${VEHICLE_STATUS_LABELS[v.status] ?? v.status})`), 10) : {}),
      nota: 'Guincho, carro de treinamento e demais veículos de apoio ativos: fora do anel, do fluxo e da meta.',
    },
  };
}

/** Um carro só: onde ele está agora, pelo fluxo do Dashboard e pela planilha da Garagem. */
async function oneCar(deps: FleetNowDeps, d: Loaded, ref: string) {
  const found = await (deps.resolveVehicle ?? ((r: string) => resolveVehicleRef(deps.prisma, r)))(ref);
  if (!found) return { encontrado: false, mensagem: `Nenhum carro com prefixo do CCO, número ou placa "${ref}"` };
  const v = d.vehicleOf.get(found.id);
  const carro = found.ccoPrefix ?? found.code;
  const fichas = d.sheet.rows.filter((r) => !r.historical && r.vehicleId === found.id).map((r) => sheetRowOut(d, r));
  const base = { encontrado: true, agora: fmtDateTime(d.flow.generatedAt || d.now), carro, ...(found.plate ? { placa: found.plate } : {}) };
  const garagem = fichas.length ? { fichasNaGaragem: fichas } : { fichasNaGaragem: 'Nenhuma ficha aberta nem liberada hoje na planilha da Garagem' };
  if (!v || !v.isActive) return { ...base, situacao: 'Carro inativo no cadastro: fora da frota em operação, do anel e do fluxo.', ...garagem };
  if (v.application !== FLEET_UNIVERSE.application) {
    return { ...base, situacao: `Veículo de apoio (${v.application.toLowerCase()}): fora do anel "Em operação agora" e do fluxo da garagem.`, statusDoCarro: VEHICLE_STATUS_LABELS[v.status] ?? v.status, ...garagem };
  }
  for (const key of GARAGE_FLOW_STAGES) {
    const c = d.flow.stages[key].cars.find((x) => x.vehicleId === found.id);
    if (!c) continue;
    const { carro: _carro, ...rest } = flowCarOut(d, c, key);
    return { ...base, emOperacao: false, situacao: `Indisponível, na etapa ${STAGE_LABEL[key]} do fluxo da garagem (${STAGE_HELP[key]}).`, etapa: STAGE_LABEL[key], ...rest, ...garagem };
  }
  if (v.status === VehicleStatus.OUT_OF_SERVICE) {
    return { ...base, emOperacao: false, situacao: 'Indisponível: fora de operação (administrativo, sem OS andando; fora das etapas do fluxo).', ...garagem };
  }
  const open = d.flow.runningWithOpenOrder.cars.find((x) => x.vehicleId === found.id);
  return {
    ...base,
    emOperacao: true,
    situacao: `Em operação agora (${VEHICLE_STATUS_LABELS[v.status] ?? v.status}).`,
    ...(open
      ? { rodandoComFichaAberta: { os: open.workOrderCode, fichaAbertaHa: flowDuration(open.minutes), ...(open.late && open.lateMinutes !== null ? { atraso: flowDuration(open.lateMinutes) } : {}), nota: 'O carro não está parado: segue rodando com a ficha aberta.' } }
      : {}),
    ...garagem,
  };
}

/** A consulta inteira. A saída encolhe as listas até caber, e diz que encolheu. */
export async function fleetNowOut(deps: FleetNowDeps, i: { carro?: string; etapa?: Etapa; statusGaragem?: StatusGaragem; limite?: number }) {
  const d = await load(deps);
  if (i.carro) return oneCar(deps, d, i.carro);
  const asked = i.limite ?? (i.etapa || i.statusGaragem ? LIST_FOCUS_DEFAULT : LIST_DEFAULT);
  let limit = asked;
  let out = summary(d, i, limit);
  while (JSON.stringify(out).length > MAX_OUT_CHARS && limit > 1) {
    limit = Math.max(1, Math.floor(limit / 2));
    out = summary(d, i, limit);
  }
  return limit < asked
    ? { ...out, listasReduzidas: `Para caber na resposta, cada lista foi limitada a ${limit} itens (pedido: ${asked}). Os totais de cada etapa seguem completos; peça uma etapa ou um status por vez para ver mais carros.` }
    : out;
}

// --- Declaração ---------------------------------------------------------------------

export const FLEET_NOW_TOOL_NAME = 'frota_agora';

export function buildFleetNowTools(deps: FleetNowDeps): IaToolDef[] {
  return [
    {
      name: FLEET_NOW_TOOL_NAME,
      description:
        'A frota NESTE INSTANTE, com os mesmos números do anel "Em operação agora" e do cartão "Fluxo da garagem agora" do Dashboard e da planilha da Garagem. Traz: frota, carros em operação, percentual e a meta de 93%; os indisponíveis por etapa (Triagem, Socorro, Fila da garagem, Oficina, Bacalhau, Inspeção, Limpeza, Liberação) com a lista de carros pelo prefixo do CCO, há quanto tempo cada um está na etapa, o atraso e o motivo; o gargalo escolhido pelo sistema; os carros com status Fora de operação (inativos, também indisponíveis); os que rodam com a ficha aberta (adiados); a Fila da garagem com o mais antigo; o Bacalhau pela regra da Garagem; os liberados hoje; o placar da Garagem (Pendente, Serviço, Operação, Aguardando, Bacalhau, Encerrada, com os atrasados de cada um); e os veículos de apoio à parte. Só a frota conta (guincho e carro de treinamento ficam fora). O percentual é "em operação agora" (carros prontos ÷ frota), NÃO a Disponibilidade operacional por horas: para essa use indicador com tipo disponibilidade (o número do cartão) e impacto_disponibilidade (os carros que mais tiraram). QUANDO USAR: "como está a frota/garagem agora", "quantos carros em operação / indisponíveis", "qual o gargalo", "quantos em Bacalhau", "quem está na fila e há quanto tempo", "quantas fichas Pendentes / Aguardando na Garagem", "onde está o carro X agora". Cada lista vem com "mostrando N de M"; para ver todos os carros de uma etapa passe "etapa"; para as fichas de um status da Garagem passe "statusGaragem"; para um carro só passe "carro".',
      schema: fleetNowSchema,
      inputSchema: {
        type: 'object',
        properties: {
          carro: { type: 'string', description: 'Um carro só: prefixo do CCO (ex.: 81759), número interno (759) ou placa. Devolve onde ele está agora.' },
          etapa: { type: 'string', enum: [...ETAPAS], description: 'Lista todos os carros desta etapa do fluxo (as outras vêm só em números).' },
          statusGaragem: { type: 'string', enum: [...STATUS_GARAGEM], description: 'Lista as fichas da planilha da Garagem neste status (encerrada = liberadas hoje).' },
          limite: { type: 'integer', minimum: 1, maximum: LIST_MAX, description: `Máximo de itens por lista (padrão ${LIST_DEFAULT}; com etapa ou statusGaragem, ${LIST_FOCUS_DEFAULT}).` },
        },
        additionalProperties: false,
      },
      label: (i) =>
        i.carro
          ? `Carro ${String(i.carro)} agora`
          : `Frota agora${typeof i.etapa === 'string' && i.etapa in STAGE_OF ? ` · ${STAGE_LABEL[STAGE_OF[i.etapa as Etapa]]}` : ''}${typeof i.statusGaragem === 'string' && i.statusGaragem in OFFICE_OF ? ` · Garagem: ${OFFICE_STATUS_LABELS[OFFICE_OF[i.statusGaragem as StatusGaragem]]}` : ''}`,
      run: (i) => fleetNowOut(deps, i as { carro?: string; etapa?: Etapa; statusGaragem?: StatusGaragem; limite?: number }),
    },
  ];
}
