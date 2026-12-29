import { HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import {
  BOARD_INDICATORS,
  criticalityLabel,
  metricsQuerySchema,
  queueQuerySchema,
  EVENT_STATUS_LABELS,
  USER_ROLE_LABELS,
  VEHICLE_CLASS_LABELS,
  VEHICLE_STATUS_LABELS,
  WORK_ORDER_STATUS_LABELS,
  WORK_ORDER_TYPE_LABELS,
  workOrderQuerySchema,
  type FleetFacetVehicle,
  type BoardIndicator,
  type FleetGroupFilter,
  type VehicleClass,
  type WidgetQuery,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { MetricsService } from '../metrics/metrics.service';
import { BoardService } from '../metrics/board.service';
import { ConsumptionService } from '../consumption/consumption.service';
import { QueueService } from '../queue/queue.service';
import { WorkOrdersService } from '../work-orders/work-orders.service';
import { EventsService } from '../events/events.service';
import { VehiclesService } from '../vehicles/vehicles.service';
import { PendingService } from '../pending/pending.service';
import { PreventiveBurndownService } from '../dashboard/preventive-burndown.service';
import { WidgetsService } from '../dashboard/widgets.service';
import { MaintenanceCostService } from '../dashboard/maintenance-cost.service';
import { AvailabilityService } from '../metrics/availability.service';
import { FoundDefectsService } from '../dashboard/found-defects.service';
import { ImpactService } from '../dashboard/impact.service';
import { MaterialsService } from '../materials/materials.service';
import { CriticalCarsService } from '../dashboard/critical-cars.service';
import { DashboardService } from '../dashboard/dashboard.service';
import { GarageFlowService } from '../dashboard/garage-flow.service';
import { TrafficService } from '../dashboard/traffic.service';
import { RainService } from '../dashboard/rain.service';
import { fleetFacets } from '../dashboard/fleet-group';
import { GarageService } from '../garage/garage.service';
import { iaName } from '../common/brand';
import { WorkshopAdviceService } from '../garage/advice/workshop-advice.service';
import { TechniciansService } from '../technicians/technicians.module';
import { DailyChecksService } from '../daily-checks/daily-checks.module';
import { AuditsService } from '../audits/audits.module';
import { ComponentsService } from '../components/components.module';
import { QualityService } from '../quality/quality.module';
import { FuelService } from '../fuel/fuel.service';
import { RecommendedActionsService } from './actions/recommended-actions.service';
import { RECOMMENDED_ACTION_KIND_LABELS, formatReaisShort as reaisShort } from '@app/shared';
import { buildVehicleScanTools } from './tools/vehicle-scan';
import { buildStockTools } from './tools/stock';
import { buildDiagnosisTools } from './tools/diagnosis';
import { buildStreetContextTools } from './tools/street-context';
import { buildEventsInsightTools } from './tools/events-insight';
import { buildFleetNowTools } from './tools/fleet-now';
import { buildFieldRescueTools } from './tools/field-rescue';
import { buildPreventiveInsightTools, preventiveCarOut } from './tools/preventive-insight';
import { buildWorkshopInsightTools } from './tools/workshop-insight';
import { buildDataCoverageTools } from './tools/data-coverage';
import { buildFuelAndTripsTools } from './tools/fuel-and-trips';
import { buildPeopleQualityTools } from './tools/people-quality';
import { buildIndicatorTools, indicatorOut } from './tools/indicator';
import { buildWhatIfTools } from './tools/what-if';
import { WhatIfService } from '../simulations/what-if.service';
import { carNotFound, carRefInput, carRefJsonSchema, formatCar, lookupVehicleRef } from './tools/car-ref';
import { AFTER_LAST_DAY_NOTE, fichaCoverage, fmtDateTimeSP, IaToolReply, internalNote, isoInstantToSP, issueText, looksLikeUtcInstant, lotInput, lateFichasPhrase, lotJsonSchema, MKBF_TARGETS_TEXT, noDataAfter, updatedThrough } from './tools/common';
import { STAGE_LABEL } from './tools/fleet-now';
import { plainBoardInsights } from './board-reading';

/**
 * As ferramentas do agente: só leitura, cada uma um recorte compacto dos
 * mesmos serviços que alimentam as telas. O modelo nunca toca no banco
 * direto; recebe JSON pequeno (teto de tamanho) e o nome da ferramenta dentro
 * do resultado. Toda entrada passa por zod antes de rodar.
 *
 * Regra da casa: UMA ferramenta por pergunta. Onde uma consulta nova passou a
 * dar o número da tela, a antiga saiu (frota_resumo, mkbf, consumo_frota,
 * consumo_carro, preventivas, aderencia_preventivas, custo_manutencao) ou
 * passou a delegar (quadro_mes, carro, raio_x_carro, fila). Toda ferramenta
 * que recebe carro resolve por car-ref.ts e cita o carro pelo prefixo do CCO.
 */

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD');
const month = z.string().regex(/^\d{4}-\d{2}$/, 'AAAA-MM');
const MAX_CHARS = 14_000;
/** Tempo máximo de uma consulta: passou disso, o modelo recebe um erro orientado em vez de esperar. */
export const TOOL_TIMEOUT_MS = 30_000;
/** Período máximo de qualquer consulta com "de" e "ate" (24 meses e folga). */
export const TOOL_MAX_PERIOD_DAYS = 800;
/** Acima disso a consulta vai para o log do servidor, com o tempo: é como se acha a lenta sem esperar ela estourar. */
export const TOOL_SLOW_MS = 10_000;
/** O que o modelo faz depois de uma consulta que falhou: não repete igual e não narra a falha. */
const AFTER_FAILURE = 'NÃO repita esta consulta com os mesmos argumentos: o resultado será o mesmo. Só refaça se mudar o período ou o recorte; senão, responda com o que as outras consultas já trouxeram e diga em uma frase simples o que ficou de fora, sem falar em consulta, erro nem tempo.';
export const TOOL_FAILED = `A consulta falhou por um erro interno. Não é falta de dado. ${AFTER_FAILURE}`;
export const TOOL_TIMED_OUT = `Tempo esgotado: a consulta passou de ${TOOL_TIMEOUT_MS / 1000} segundos e foi interrompida. Não é falta de dado. ${AFTER_FAILURE}`;

export interface IaToolDef {
  name: string;
  description: string;
  schema: z.ZodTypeAny;
  inputSchema: Anthropic.Tool['input_schema'];
  label: (input: Record<string, unknown>) => string;
  run: (input: Record<string, unknown>) => Promise<unknown>;
}

const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const brDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const range = (from: string, to: string) => (from === to ? fmtDay(from) : `${fmtDay(from)} a ${fmtDay(to)}`);
const round = (v: number | null | undefined, d = 1) => (v === null || v === undefined ? null : Math.round(v * 10 ** d) / 10 ** d);
const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** "mostrando N de M" quando a lista foi cortada; "M de M" quando veio inteira. */
const showing = (n: number, total: number) => (n < total ? `mostrando ${n} de ${total}` : `${total} de ${total}`);
/** Data e hora no horário de São Paulo ("22/12/2026 22:38"); nulo segue nulo. */
const when = (d: Date | string | null | undefined) => (d ? fmtDateTimeSP(d) : null);

/**
 * O que cada ferramenta NÃO cobre, e qual cobre. Fica aqui, e não no arquivo de cada uma, porque é
 * o registro que conhece as vizinhas. Entra no fim da descrição que o modelo lê: com dezenas de
 * ferramentas, é esta linha que evita a consulta errada e a resposta "não há dado".
 */
export const NOT_COVERED: Record<string, string> = {
  frota_agora: 'a ordem e a criticidade da fila (fila); períodos passados (serie_diaria, indicador); a Disponibilidade operacional por horas (indicador); o detalhe de uma OS (os_lista).',
  raio_x_carro: 'o histórico completo de fichas (fichas_manutencao); a lista Falhas reincidentes da Garagem (falhas_reincidentes); o detalhe das janelas de preventiva (preventiva_carro); se o carro está entre os Carros em risco (carros_em_risco).',
  carros_criticos: 'a chance de quebrar nos próximos dias (carros_em_risco); as falhas reincidentes pela definição da Garagem (falhas_reincidentes); custo de um grupo ou da frota (custo_pecas).',
  eventos: 'o MKBF e o número oficial de quebras do cartão, que termina no último dia com km e fichas de quebra (mkbf_cartao, indicador); socorros com desfecho e tempos (socorros); fichas de manutenção com serviços e peças (fichas_manutencao); chuva e trânsito do dia (contexto_da_rua).',
  pendencias_do_carro: 'as pendências do sininho por time (pendencias_abertas); as OS abertas do carro (os_lista); a situação da preventiva do carro (preventiva_carro).',
  socorros: 'quebras que não viraram socorro (eventos); viagens perdidas (viagens_perdidas); a lista de materiais aplicados em cada atendimento (só a contagem vem aqui).',
  plano_de_hoje: 'planos de dias anteriores e a ordem da fila (fila); carros que não estão parados na oficina; o plano de preventivas (preventivas_na_tolerancia).',
  falhas_reincidentes: 'o ranking de quem mais pesou num período (carros_criticos); a chance de quebrar (carros_em_risco); cadeias de veículo de apoio.',
  carros_em_risco: 'o que já aconteceu num período (carros_criticos); o porquê em detalhe de um carro (raio_x_carro, falhas_reincidentes com carro).',
  fichas_manutencao: 'as OS abertas no próprio sistema (os_lista); totais em reais pela base do cartão (custo_pecas); o que conta como quebra no MKBF de um período (mkbf_cartao); recorte por lote, classe ou modelo (só por carro).',
  tempo_parado: 'o tempo parado por grupo de carros e a série dia a dia; as horas indisponíveis da Disponibilidade por carro (impacto_disponibilidade); quanto tempo cada carro está parado AGORA (frota_agora).',
  diagnostico_falha: 'quantas vezes a falha ocorreu num período, por linha ou por dia (eventos); as cadeias de falha reincidente (falhas_reincidentes); reprovação da peça no laboratório (laboratorio_pecas).',
  defeitos_constatados: 'o ranking do cartão Maiores falhas e as quebras por linha ou por dia (eventos); o que foi feito em cada ficha (fichas_manutencao).',
  impacto_disponibilidade: 'o número do cartão e a meta (indicador com tipo disponibilidade); o dia a dia (serie_diaria); os carros de um dia por situação (dia_da_operacao); o impacto por carro no MKBF (não há consulta: é o diálogo do cartão MKBF).',
  cobertura_dos_dados: 'até que dia há chuva e trânsito (contexto_da_rua, campo "cobertura").',
  serie_diaria: 'o que aconteceu dentro de um dia (dia_da_operacao); viagens por linha (viagens); litros e carros do consumo (consumo_por_dia); chuva e trânsito (contexto_da_rua).',
  dia_da_operacao: 'vários dias de uma vez (serie_diaria); a linha ao longo de um período (viagens); chuva e trânsito do dia (contexto_da_rua).',
  mkbf_cartao: 'quais falhas, linhas e carros fizeram as quebras (eventos); o impacto de cada carro no MKBF (não há consulta: é o diálogo do cartão); as janelas móveis de 30 dias corridos (quadro_daily).',
  preventivas_na_tolerancia: 'meses passados e a aderência (preventivas_aderencia); o histórico de um carro (preventiva_carro); a agenda das paradas com kit e equipe (tela Preventiva, sem consulta aqui).',
  preventivas_aderencia: 'a faixa de hoje de cada carro e o que está Vencido agora (preventivas_na_tolerancia); um carro só (preventiva_carro); a aderência das paradas programadas, que é outra conta (indicadores_oficina).',
  preventiva_carro: 'a frota inteira (preventivas_na_tolerancia, preventivas_aderencia); as tarefas, os materiais e os kits de cada pacote (Cadastros › Planos, sem consulta aqui).',
  abastecimentos_app: 'o rendimento em km/l ou kWh/km (consumo_por_dia); o consumo lançado fora do aplicativo; o preço do combustível (não é guardado no sistema).',
  consumo_por_dia: 'os registros da bomba um a um (abastecimentos_app); recorte por classe ou modelo como filtro (eles vêm só no bloco de grupos comparáveis); valor em reais do combustível (não é guardado no sistema).',
  custo_pecas: 'saldo de estoque e risco de faltar (almoxarifado, consumo_pecas); o custo de mão de obra em reais (não é calculado); preço de combustível (não é guardado).',
  viagens: 'a abertura das perdas por defeito, grupo do CCO e carro (viagens_perdidas); a causa externa do dia (contexto_da_rua); o total de viagens realizadas por um carro num período (o sistema guarda a operação por carro, linha e dia, mas não há consulta direta por carro: com "linha" vêm os carros que rodaram nela, e a ficha do carro traz as linhas em que ele rodou).',
  viagens_perdidas: 'viagens realizadas e o cumprimento por linha e por dia (viagens); colisão, vandalismo e falta de frota, que ficam sem registro.',
  almoxarifado: 'o consumo num período e o risco de faltar por cobertura (consumo_pecas); valores em reais (custo_pecas); o saldo de um material que não está no ponto de pedido nem em pedido aberto (Cadastros › Materiais, sem consulta aqui); pedido de compra e prazo padrão de entrega de cada fornecedor (não são guardados no sistema; o prazo de chegada de cada peça aguardada vem aqui, em pedidos).',
  equipe_tecnica: 'o custo de mão de obra em reais (não é calculado); o mecânico das fichas do histórico (fichas_manutencao com mecanico); o retrabalho por mecânico (retrabalho); motoristas.',
  checklist_diario: 'a inspeção de serviço da oficina (retrabalho); as auditorias de área (auditorias); o checklist da Limpeza (tela Limpeza, sem consulta aqui).',
  auditorias: 'o checklist diário dos carros (checklist_diario); a trilha de quem fez o quê no sistema (Cadastros › Usuários, sem consulta aqui).',
  componentes: 'peças comuns do almoxarifado (almoxarifado, consumo_pecas); a preventiva por km do carro (preventiva_carro); reprovação de peça no laboratório (laboratorio_pecas).',
  laboratorio_pecas: 'saldo e consumo das peças (almoxarifado, consumo_pecas); custo (custo_pecas); pedido de compra e prazo padrão de entrega do fornecedor (não são guardados no sistema; o prazo de chegada de cada peça aguardada está em almoxarifado).',
  pendencias_abertas: 'a estatística de tempo de resposta num período (tempo_de_resposta); as pendências de serviço do carro para a próxima parada (pendencias_do_carro); pendências já resolvidas.',
  quadro_daily: 'o mês ou um período escolhido (mkbf_cartao, indicador, serie_diaria, quadro_mes); o detalhe de cada número (a ferramenta do assunto).',
  retrabalho: 'as falhas que voltam depois de o carro rodar (falhas_reincidentes); a produção total de cada mecânico (equipe_tecnica com foco producao); as fichas do sistema anterior.',
  contexto_da_rua: 'greve, paralisação, obra, bloqueio de via e manifestação, que não são guardados no sistema; colisão e vandalismo, que não vêm na carga; a previsão do tempo (só o que já foi medido).',
};

/** Os status de OS com os nomes que a tela usa (chave de entrada sem acento). */
export const OS_STATUS = {
  aguarda_atuacao: 'AWAITING_ENTRY',
  aberta: 'OPEN',
  em_execucao: 'IN_PROGRESS',
  aguardando_peca: 'WAITING_PART',
  concluida: 'TECH_CLOSED',
  em_inspecao: 'IN_INSPECTION',
  em_limpeza: 'IN_CLEANING',
  liberada: 'RELEASED',
  cancelada: 'CANCELLED',
} as const;
type OsStatusKey = keyof typeof OS_STATUS;
const OS_STATUS_KEYS = Object.keys(OS_STATUS) as [OsStatusKey, ...OsStatusKey[]];
export const OS_TYPES = { corretiva: 'CORRECTIVE', preventiva: 'PREVENTIVE', limpeza: 'CLEANING' } as const;
type OsTypeKey = keyof typeof OS_TYPES;
const OS_TYPE_KEYS = Object.keys(OS_TYPES) as [OsTypeKey, ...OsTypeKey[]];
/** Teto das listas de OS e da fila; o total vem sempre. */
export const OS_LIST_DEFAULT = 20;
export const OS_LIST_MAX = 50;
export const QUEUE_LISTED = 30;

// --- ranking_grupos: um indicador do Dashboard grupo a grupo da frota ---
export const RANKING_INDICATORS = ['disponibilidade', 'mkbf', 'quebras'] as const;
export const RANKING_DIMENSIONS = ['modelo', 'classe', 'lote', 'tecnologia'] as const;
type RankingIndicator = (typeof RANKING_INDICATORS)[number];
type RankingDimension = (typeof RANKING_DIMENSIONS)[number];
const RANKING_KIND = { disponibilidade: 'availability', mkbf: 'mkbf', quebras: 'breakdowns' } as const;
const RANKING_TITLE: Record<RankingIndicator, string> = { disponibilidade: 'Disponibilidade', mkbf: 'MKBF', quebras: 'Quebras' };
/** Teto de grupos na resposta e grupo pequeno demais para conclusão forte. */
export const RANKING_MAX_GROUPS = 25;
export const RANKING_SMALL_GROUP = 5;
type DashboardWidgetLike = { used: { from: string; to: string } };
/** A meta de MKBF do grupo no ranking: a da tecnologia dele; grupo com diesel e elétrico não tem meta única. */
const mkbfGroupTarget = (w: { value: number | null; mkbfTarget?: number | null }) =>
  w.mkbfTarget != null ? { metaKm: w.mkbfTarget, ...(w.value !== null ? { atingiuAMeta: w.value >= w.mkbfTarget } : {}) } : { metaKm: null };
const READING_KIND: Record<string, string> = { day: 'dia', fleet: 'frota', trips: 'viagens', consumption: 'consumo', data: 'dados' };
const READING_TONE: Record<string, string> = { info: 'informativo', good: 'bom', warn: 'atenção', bad: 'ruim' };
const MONTHS_PT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

/** "nov/2026" quando o intervalo é um mês inteiro; senão "01/11 a 15/11". */
function periodLabel(from: string, to: string): string {
  const [y, m] = from.split('-').map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (from.endsWith('-01') && to === `${from.slice(0, 8)}${String(lastDay).padStart(2, '0')}`) return `${MONTHS_PT[m - 1]}/${y}`;
  return range(from, to);
}

/** O valor do carro na dimensão (o mesmo texto do cadastro que o filtro de frota usa) e o nome legível. */
function groupOf(v: FleetFacetVehicle, por: RankingDimension): { key: string; label: string; filter: FleetGroupFilter } | null {
  switch (por) {
    case 'lote':
      return v.lot ? { key: v.lot, label: v.lot, filter: { lots: [v.lot] } } : null;
    case 'tecnologia':
      return { key: v.technology, label: v.technology === 'EBUS' ? 'Elétrico' : 'Diesel', filter: { technologies: [v.technology] } };
    case 'classe':
      return v.vehicleClass ? { key: v.vehicleClass, label: VEHICLE_CLASS_LABELS[v.vehicleClass as VehicleClass] ?? v.vehicleClass, filter: { classes: [v.vehicleClass] } } : null;
    case 'modelo': {
      if (!v.manufacturer && !v.model) return null;
      const manufacturer = v.manufacturer ?? '';
      const model = v.model ?? '';
      return { key: `${manufacturer}::${model}`, label: [manufacturer, model].filter(Boolean).join(' '), filter: { makeModels: [{ manufacturer, model }] } };
    }
  }
}

/** Mapa de concorrência curta: os grupos rodam a mesma conta do cartão, alguns por vez. */
async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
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

@Injectable()
export class IaToolsService {
  readonly tools: IaToolDef[];
  private readonly logger = new Logger(IaToolsService.name);
  private flowService: GarageFlowService | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
    private readonly board: BoardService,
    private readonly consumption: ConsumptionService,
    private readonly queue: QueueService,
    private readonly workOrders: WorkOrdersService,
    private readonly events: EventsService,
    private readonly vehicles: VehiclesService,
    private readonly pending: PendingService,
    private readonly burndown: PreventiveBurndownService,
    private readonly widgets: WidgetsService,
    private readonly maintenanceCost?: MaintenanceCostService,
    private readonly availability?: AvailabilityService,
    private readonly foundDefects?: FoundDefectsService,
    private readonly impact?: ImpactService,
    private readonly materials?: MaterialsService,
    private readonly criticalCars?: CriticalCarsService,
    private readonly actions?: RecommendedActionsService,
    private readonly traffic?: TrafficService,
    private readonly rain?: RainService,
    private readonly garage?: GarageService,
    private readonly dashboard?: DashboardService,
    private readonly workshopAdvice?: WorkshopAdviceService,
    private readonly technicians?: TechniciansService,
    private readonly dailyChecks?: DailyChecksService,
    private readonly audits?: AuditsService,
    private readonly components?: ComponentsService,
    private readonly quality?: QualityService,
    // O FuelModule importa o módulo da IA (a leitura das fotos usa o provedor): para não fechar um
    // ciclo de módulos, o serviço de abastecimento é buscado na hora da consulta.
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {
    // Referência que serve a mais de um carro não é "carro não encontrado": a consulta para e diz os candidatos.
    const findVehicle = async (ref: string) => {
      const found = await lookupVehicleRef(this.prisma, ref);
      if (found.status === 'found') return found.vehicle;
      if (found.status === 'ambiguous') throw new IaToolReply(carNotFound(found));
      return null;
    };
    const fuel = {
      records: (q: { from: string; to: string }) => this.fuelService().records(q),
      shifts: (q: { from: string; to: string }) => this.fuelService().shifts(q),
    };
    this.tools = [
      // --- Agora: frota, garagem, fila, OS -------------------------------------------------
      // A frota neste instante: anel, fluxo da garagem e planilha da Garagem (substitui frota_resumo).
      ...buildFleetNowTools({ prisma: this.prisma, garage: this.garage as GarageService, garageFlow: { build: (now?: Date) => this.flow().build(now) } }),
      this.tool({
        name: 'fila',
        description:
          'A ORDEM da Fila da garagem agora: quem espera a oficina, na ordem de atendimento, com posição, criticidade (Segurança, Fast-track, Preventiva, Socorro/PAM, Normal, OS avulsa), falha, OS, há quanto tempo espera e a previsão; e quem está em atendimento. A contagem é a do cartão Fila da garagem do Dashboard e da etapa Fila da garagem do fluxo (a mesma de frota_agora): carro da fila travado por peça conta no Bacalhau e vem listado à parte. QUANDO USAR: "quem é o próximo da fila", "qual a posição do carro X", "por que esse carro está na frente", "quem está na valeta". O QUE NÃO COBRE: quantos carros há em cada etapa e o tempo de cada um (frota_agora); mudanças de posição já feitas na fila (tela Fila da garagem, sem consulta aqui).',
        schema: z.object({}),
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        label: () => 'Ordem da Fila da garagem',
        run: () => this.queueNow(),
      }),
      this.tool({
        name: 'os_lista',
        description:
          'Ordens de serviço abertas NO SISTEMA (a tela OS): é a fonte de "quantas OS estão abertas agora" (sem parâmetros). Com filtro de status, tipo, período, carro, lote e só atrasadas. Devolve o total do recorte e a lista ("mostrando N de M") com carro pelo prefixo do CCO, tipo, status e etapa, abertura, previsão de saída, atraso, serviços feitos e se é OS ligada (limpeza do encerramento, preventiva encaixada). Por padrão traz as abertas que seguram carro na garagem. A OS de evento ou de preventiva prende o carro; a OS avulsa nunca conta o carro como parado, em etapa nenhuma. As sinalizadas ficam no status aguarda_atuacao: carro disponível, sem relógio, sem fila e sem atraso. Com "de" e "ate" vale a OS que esteve aberta em algum momento do período. QUANDO USAR: "quantas OS abertas temos", "quais OS estão atrasadas", "OS do carro X", "quantas preventivas liberamos em novembro", "quais OS aguardam atuação", "OS de limpeza abertas". O QUE NÃO COBRE: o histórico da oficina do sistema anterior (fichas_manutencao); os serviços e mecânicos de cada OS (equipe_tecnica com foco producao, retrabalho); os cartões do Dashboard, que são outra conta: o cartão OS abertas soma as ABERTURAS de cada dia do período, com as fichas do histórico, e não diz quantas estão abertas agora; o cartão OS liberadas não conta as OS de limpeza (indicador). Sem tipo, a lista de liberadas inclui as de limpeza e diz quantas são.',
        schema: z
          .object({
            soAbertas: z.boolean().optional(),
            soAtrasadas: z.boolean().optional(),
            status: z.enum(OS_STATUS_KEYS).optional(),
            tipo: z.enum(OS_TYPE_KEYS).optional(),
            de: day.optional(),
            ate: day.optional(),
            carro: carRefInput.optional(),
            lote: lotInput.optional(),
            codigo: z.string().trim().min(2).max(40).optional(),
            limite: z.number().int().min(1).max(OS_LIST_MAX).optional(),
          })
          .refine((x) => !x.de || !x.ate || x.de <= x.ate, { message: 'de deve ser antes de ate', path: ['ate'] }),
        inputSchema: {
          type: 'object',
          properties: {
            soAbertas: { type: 'boolean', description: 'Só as que seguram carro na garagem. Padrão: true quando não há status, período nem código; com eles, false.' },
            soAtrasadas: { type: 'boolean', description: 'Só as com a previsão de saída vencida' },
            status: { type: 'string', enum: [...OS_STATUS_KEYS], description: 'aguarda_atuacao = sinalizada, carro disponível; liberada e cancelada pedem período' },
            tipo: { type: 'string', enum: [...OS_TYPE_KEYS], description: 'corretiva, preventiva (inclui a encaixada numa corretiva) ou limpeza' },
            de: { type: 'string', description: 'Início do período, AAAA-MM-DD' },
            ate: { type: 'string', description: 'Fim do período, AAAA-MM-DD (inclusive)' },
            carro: carRefJsonSchema,
            lote: lotJsonSchema,
            codigo: { type: 'string', description: 'Código da OS ou parte dele (ex.: OS-2026-000123)' },
            limite: { type: 'integer', description: `Quantas OS listar (padrão ${OS_LIST_DEFAULT}, até ${OS_LIST_MAX}). O total vem sempre.` },
          },
          additionalProperties: false,
        },
        label: (i) =>
          `${i.codigo ? `OS "${String(i.codigo)}"` : i.soAtrasadas ? 'OS atrasadas' : i.status ? `OS ${WORK_ORDER_STATUS_LABELS[OS_STATUS[i.status as OsStatusKey]] ?? String(i.status)}` : i.de || i.ate ? 'OS do período' : 'OS abertas'}${i.tipo ? ` · ${String(i.tipo)}` : ''}${i.carro ? ` · carro ${String(i.carro)}` : ''}${typeof i.de === 'string' && typeof i.ate === 'string' && ISO_DAY.test(i.de) && ISO_DAY.test(i.ate) ? ` · ${range(i.de, i.ate)}` : ''}`,
        run: (i) => this.workOrderList(i),
      }),
      // --- Um carro -----------------------------------------------------------------------
      this.tool({
        name: 'carro',
        description:
          'A ficha de UM carro (a página do carro): cadastro, estado agora, km projetado e de quando é a última leitura, motorista do dia, último checklist, OS que segura o carro, OS que aguarda atuação, os últimos 30 dias (km, quebras, OS, disponibilidade e o MKBF pela conta do cartão), a situação da preventiva pela conta do cartão, os eventos e as OS mais recentes, as fichas de manutenção mais recentes e as linhas em que rodou. QUANDO USAR: "me fala do carro X", "qual o km do carro X", "em que linhas o carro X roda", "o carro X está parado?". O QUE NÃO COBRE: análise contra o grupo e a frota, custo e reincidência (raio_x_carro); o detalhe da preventiva (preventiva_carro); o histórico completo de fichas (fichas_manutencao com carro); onde o carro está no fluxo agora com tempo de etapa (frota_agora com carro).',
        schema: z.object({ carro: carRefInput }),
        inputSchema: { type: 'object', properties: { carro: carRefJsonSchema }, required: ['carro'], additionalProperties: false },
        label: (i) => `Carro ${String(i.carro ?? '')}`,
        run: (i) => this.vehicle(String(i.carro)),
      }),
      // Raio-x e carros críticos: a preventiva do raio-x vem da conta do cartão (preventiva_carro).
      ...this.withCardPreventive(
        buildVehicleScanTools({
          prisma: this.prisma,
          vehicles: this.vehicles,
          metrics: this.metrics,
          maintenanceCost: this.maintenanceCost as MaintenanceCostService,
          findVehicle,
          availability: this.availability,
          criticalCars: this.criticalCars,
        }),
      ),
      // --- Quebras, eventos, socorros, reincidência, risco, fichas, tempo parado ------------
      ...buildEventsInsightTools({ prisma: this.prisma, events: this.events, dashboard: this.dashboard as DashboardService, widgets: this.widgets }),
      ...buildFieldRescueTools({ prisma: this.prisma, widgets: this.widgets }),
      ...buildWorkshopInsightTools({ prisma: this.prisma, advice: this.workshopAdvice as WorkshopAdviceService, dashboard: this.dashboard as DashboardService, widgets: this.widgets }),
      ...buildDiagnosisTools({
        prisma: this.prisma,
        foundDefects: this.foundDefects as FoundDefectsService,
        impact: this.impact as ImpactService,
        findVehicle,
      }),
      // --- Indicadores ---------------------------------------------------------------------
      ...buildIndicatorTools({ prisma: this.prisma, widgets: this.widgets }),
      ...buildDataCoverageTools({
        prisma: this.prisma,
        widgets: this.widgets,
        dashboard: this.dashboard as DashboardService,
        metrics: this.metrics,
        board: this.board,
        availability: this.availability as AvailabilityService,
      }),
      this.tool({
        name: 'quadro_mes',
        description:
          'O quadro do mês da tela Indicadores: cumprimento de frota (tabelas cobertas ÷ programadas) e de viagens, viagens perdidas, as metas da tela com o responsável, o mês anterior, o dia a dia do mês (frota, quebras, km, viagens, feriado), as linhas que mais perderam viagens, o consumo do mês, os últimos meses e a leitura do mês. O MKBF, o km e as quebras do mês vêm da conta do cartão (mkbf_cartao), terminando no último dia com km: é o número do Dashboard. QUANDO USAR: "como foi o mês X", "cumprimento de frota do mês", "bateu as metas do mês", "resumo de novembro". O QUE NÃO COBRE: intervalo que não é um mês (serie_diaria, mkbf_cartao, viagens); o que aconteceu num dia (dia_da_operacao); os números das janelas móveis de 30 dias, 7 dias e ontem (quadro_daily); chuva e trânsito (contexto_da_rua).',
        schema: z.object({ mes: month }),
        inputSchema: { type: 'object', properties: { mes: { type: 'string', description: 'Mês no formato AAAA-MM' } }, required: ['mes'], additionalProperties: false },
        label: (i) => `Quadro de ${String(i.mes ?? '')}`,
        run: (i) => this.monthBoard(String(i.mes)),
      }),
      this.tool({
        name: 'ranking_grupos',
        description:
          'Um indicador do Dashboard grupo a grupo da frota, do melhor para o pior: disponibilidade operacional (% + horas/dia por carro + meta do grupo), MKBF (km ÷ quebras) ou quebras (total e por carro), por modelo (fabricante + modelo), classe, lote (E8, AR9) ou tecnologia (Diesel, Elétrico). Mesma conta e mesmo recorte do filtro de frota dos cartões. QUANDO USAR: "qual modelo/classe/lote/tecnologia tem a melhor/pior disponibilidade, MKBF ou mais quebras". O QUE NÃO COBRE: custo por grupo (custo_pecas com compararPor); consumo por grupo (consumo_por_dia). Grupo com poucos carros vem marcado (poucosCarros): não tire conclusão forte dele.',
        schema: z.object({ indicador: z.enum(RANKING_INDICATORS), por: z.enum(RANKING_DIMENSIONS), de: day, ate: day }).refine((x) => x.de <= x.ate, { message: 'de deve ser antes de ate', path: ['ate'] }),
        inputSchema: {
          type: 'object',
          properties: {
            indicador: { type: 'string', enum: [...RANKING_INDICATORS], description: 'disponibilidade, mkbf ou quebras' },
            por: { type: 'string', enum: [...RANKING_DIMENSIONS], description: 'modelo, classe, lote ou tecnologia' },
            de: { type: 'string', description: 'AAAA-MM-DD' },
            ate: { type: 'string', description: 'AAAA-MM-DD' },
          },
          required: ['indicador', 'por', 'de', 'ate'],
          additionalProperties: false,
        },
        label: (i) =>
          `${RANKING_TITLE[i.indicador as RankingIndicator] ?? 'Indicador'} por ${String(i.por ?? 'grupo')}${typeof i.de === 'string' && typeof i.ate === 'string' && ISO_DAY.test(i.de) && ISO_DAY.test(i.ate) ? ` · ${periodLabel(i.de, i.ate)}` : ''}`,
        run: (i) => this.groupRanking(i.indicador as RankingIndicator, i.por as RankingDimension, String(i.de), String(i.ate)),
      }),
      this.tool({
        name: 'indicadores_oficina',
        description:
          'Três medidas do processo da oficina num intervalo, que só existem aqui: o prazo da triagem com mediana e p90 (do registro da falha à decisão), a aderência das PARADAS preventivas programadas (paradas que começaram dentro da tolerância ÷ paradas que venciam no período) e a adoção do processo (OS liberadas com inspeção e limpeza feitas; código do registro igual ao da constatação). São medidas pelo próprio sistema: antes de a oficina usar o fluxo vêm sem dado. QUANDO USAR: "qual o p90 da triagem", "as paradas programadas começaram no prazo?", "a oficina está seguindo o processo?". O QUE NÃO COBRE: tempo parado (tempo_parado); socorros e resolvidos na rua (socorros); retrabalho (retrabalho); OS liberadas (indicador ou os_lista); a aderência do plano por km, que é outra conta (preventivas_aderencia).',
        schema: z.object({ de: day, ate: day }).refine((x) => x.de <= x.ate, { message: 'de deve ser antes de ate', path: ['ate'] }),
        inputSchema: { type: 'object', properties: { de: { type: 'string', description: 'AAAA-MM-DD' }, ate: { type: 'string', description: 'AAAA-MM-DD' } }, required: ['de', 'ate'], additionalProperties: false },
        label: (i) => `Processo da oficina de ${range(String(i.de), String(i.ate))}`,
        run: (i) => this.workshop(String(i.de), String(i.ate)),
      }),
      this.tool({
        name: 'tempo_de_resposta',
        description:
          'Estatística do tempo de resposta das equipes às pendências do sininho num intervalo: por time e por tipo de espera (carro esperando liberação, ficha sem triagem, material a separar e outras), quantas abriram e fecharam, mediana e média do tempo de espera em minutos, parcela resolvida dentro do prazo, escaladas, e quantas estão abertas e atrasadas agora. QUANDO USAR: "qual time demora mais para responder", "quanto tempo a triagem leva", "quantas pendências escalaram em novembro". O QUE NÃO COBRE: a lista das pendências abertas agora, com carro e prazo (pendencias_abertas).',
        schema: z.object({ de: day, ate: day }).refine((x) => x.de <= x.ate, { message: 'de deve ser antes de ate', path: ['ate'] }),
        inputSchema: { type: 'object', properties: { de: { type: 'string', description: 'AAAA-MM-DD' }, ate: { type: 'string', description: 'AAAA-MM-DD' } }, required: ['de', 'ate'], additionalProperties: false },
        label: (i) => `Tempo de resposta das equipes de ${range(String(i.de), String(i.ate))}`,
        run: (i) => this.responseTimes(String(i.de), String(i.ate)),
      }),
      // --- Preventiva, custo, estoque ------------------------------------------------------
      ...buildPreventiveInsightTools({ prisma: this.prisma, burndown: this.burndown }),
      this.tool({
        name: 'acoes_recomendadas',
        description:
          'As ações recomendadas da tela Preventiva (cartão "Ações recomendadas"): o que o PCM deveria fazer agora para subir o MKBF e baixar o custo da corretiva, cada uma com o motivo em números, os carros, o ganho estimado (MKBF da frota e custo de peças de corretiva por mês, pelos últimos 90 dias) e o botão que dispara o fluxo; mais o ganho somado se fizer todas e as feitas ou dispensadas na semana. A análise roda a cada 2 h. QUANDO USAR: "o que eu faço agora?", "o que aumenta o MKBF?", "que ação reduz a corretiva?", "o que a IA recomenda?". O QUE NÃO COBRE: o que cada confirmação criou depois (OS, parada) nem as decididas há mais de 7 dias. A ação se confirma na tela Preventiva: você não executa nada.',
        schema: z.object({}),
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        label: () => 'Ações recomendadas',
        run: () => this.recommendedActions(),
      }),
      // Simulador "e se": o motor mora no mesmo módulo e é buscado na hora da consulta.
      ...buildWhatIfTools({ whatIf: { simulate: (r) => this.whatIfService().simulate(r) }, findVehicle }),
      ...buildFuelAndTripsTools({ prisma: this.prisma, fuel, consumption: this.consumption, maintenanceCost: this.maintenanceCost as MaintenanceCostService, board: this.board }),
      ...buildStockTools({ prisma: this.prisma, materials: this.materials as MaterialsService, findVehicle, garageFlow: { build: (now?: Date) => this.flow().build(now) } }),
      // --- Pessoas e qualidade -------------------------------------------------------------
      ...buildPeopleQualityTools({
        prisma: this.prisma,
        technicians: this.technicians as TechniciansService,
        garage: this.garage as GarageService,
        dailyChecks: this.dailyChecks as DailyChecksService,
        audits: this.audits as AuditsService,
        components: this.components as ComponentsService,
        quality: this.quality as QualityService,
        pending: this.pending,
        metrics: this.metrics,
      }),
      // --- A rua: chuva, trânsito e calendário por dia, com a operação do dia ao lado do normal.
      // A chuva lê pelo mesmo caminho do cartão (a fonte completa os dias que faltam); sem o trânsito
      // ou sem a chuva injetados, a ferramenta segue com o que há e diz o que ficou de fora.
      ...buildStreetContextTools({ prisma: this.prisma, traffic: this.traffic, rain: this.rain, board: this.board, availability: this.availability }),
    ];
  }

  /** A etapa do fluxo da garagem de cada carro que está nele agora, pelo id e pelo prefixo do CCO. */
  private async stagesNow(): Promise<{ byId: Map<string, string>; byLabel: Map<string, string> }> {
    const byId = new Map<string, string>();
    const byLabel = new Map<string, string>();
    try {
      const flow = await this.flow().build();
      for (const key of Object.keys(flow.stages) as (keyof typeof flow.stages)[]) for (const c of flow.stages[key].cars) byId.set(c.vehicleId, STAGE_LABEL[key]);
      const labels = await this.carLabels([...byId.keys()]);
      for (const [id, stage] of byId) byLabel.set(labels.get(id) ?? id, stage);
    } catch {
      // Sem o fluxo, as saídas seguem com o estado do cadastro.
    }
    return { byId, byLabel };
  }

  /** O serviço de abastecimento, buscado na primeira consulta (ver o construtor). */
  private fuelService(): FuelService {
    const svc = this.moduleRef?.get(FuelService, { strict: false });
    if (!svc) throw new Error('Abastecimentos do aplicativo indisponíveis nesta instalação');
    return svc;
  }

  /** O simulador "e se", buscado na primeira consulta (como o abastecimento). */
  private whatIfService(): WhatIfService {
    const svc = this.moduleRef?.get(WhatIfService, { strict: false });
    if (!svc) throw new Error('Simulação indisponível nesta instalação');
    return svc;
  }

  /** O fluxo da garagem do Dashboard: a mesma classe do cartão, que só depende do Prisma. */
  private flow(): GarageFlowService {
    this.flowService ??= new GarageFlowService(this.prisma);
    return this.flowService;
  }

  /** As definições no formato da API (nome, descrição e schema JSON). */
  get definitions(): Anthropic.Tool[] {
    return this.tools.map((t) => ({ name: t.name, description: describe(t), input_schema: t.inputSchema }));
  }

  find(name: string): IaToolDef | undefined {
    return this.tools.find((t) => t.name === name);
  }

  /** Roda uma ferramenta validando a entrada; devolve JSON compacto com o nome dentro. */
  async execute(name: string, rawInput: unknown): Promise<{ ok: boolean; content: string; label: string }> {
    const tool = this.find(name);
    if (!tool) return { ok: false, content: JSON.stringify({ tool: name, error: 'Ferramenta desconhecida' }), label: name };
    rawInput = normalizeKeys(tool, rawInput);
    const parsed = tool.schema.safeParse(rawInput ?? {});
    const input = (parsed.success ? parsed.data : {}) as Record<string, unknown>;
    const label = tool.label({ ...((rawInput as Record<string, unknown>) ?? {}), ...input });
    if (!parsed.success) {
      return { ok: false, content: JSON.stringify({ tool: name, error: 'Entrada inválida: corrija os campos abaixo e consulte de novo. Não é falta de dado.', issues: parsed.error.issues.map(issueText) }), label };
    }
    // Teto de período comum: consulta de muitos anos demora e não cabe na resposta.
    if (typeof input.de === 'string' && typeof input.ate === 'string' && ISO_DAY.test(input.de) && ISO_DAY.test(input.ate)) {
      const span = Math.round((Date.parse(`${input.ate}T00:00:00Z`) - Date.parse(`${input.de}T00:00:00Z`)) / 86_400_000) + 1;
      if (span > TOOL_MAX_PERIOD_DAYS) {
        return { ok: false, content: JSON.stringify({ tool: name, error: `Período de ${span} dias: cada consulta vai até ${TOOL_MAX_PERIOD_DAYS} dias. Divida o período em partes e consulte cada uma. Não é falta de dado.` }), label };
      }
    }
    let timer: NodeJS.Timeout | undefined;
    const startedAt = Date.now();
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          this.logger.warn(`Ferramenta ${name} passou de ${TOOL_TIMEOUT_MS / 1000} s e foi interrompida: ${JSON.stringify(input).slice(0, 300)}`);
          reject(new IaToolReply({ erro: TOOL_TIMED_OUT, tempoEsgotado: true }));
        }, TOOL_TIMEOUT_MS);
      });
      const result = await Promise.race([tool.run(input), timeout]);
      const took = Date.now() - startedAt;
      if (took >= TOOL_SLOW_MS) this.logger.warn(`Ferramenta ${name} levou ${Math.round(took / 1000)} s: ${JSON.stringify(input).slice(0, 300)}`);
      return { ok: true, content: compact({ tool: name, ...(result as object) }), label };
    } catch (err) {
      // Resposta de negócio lançada pela própria consulta (ex.: referência de carro ambígua).
      if (err instanceof IaToolReply) return { ok: false, content: compact({ tool: name, ...err.reply }), label };
      // Erro de negócio previsto (HttpException ou Error simples da ferramenta): a mensagem é para a pessoa.
      const message = err instanceof Error ? err.message : String(err);
      const business = (err instanceof HttpException || (err instanceof Error && err.constructor === Error)) && message.length <= 240 && !/prisma|invocation|\bcolumn\b|\bselect\b|[\\/][\w.-]+\.(ts|js)\b|\n/i.test(message);
      if (business) return { ok: false, content: JSON.stringify({ tool: name, error: message }), label };
      // O resto (banco, código) fica no log do servidor: caminho de arquivo e nome de tabela nunca vão ao modelo.
      this.logger.error(`Ferramenta ${name} falhou: ${message}`, err instanceof Error ? err.stack : undefined);
      return { ok: false, content: JSON.stringify({ tool: name, error: TOOL_FAILED }), label };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private tool(def: IaToolDef): IaToolDef {
    return def;
  }

  // --- As consultas ---------------------------------------------------------

  private async responseTimes(from: string, to: string) {
    const r = await this.pending.responseTimes(new Date(`${from}T00:00:00-03:00`), new Date(new Date(`${to}T00:00:00-03:00`).getTime() + 86_400_000));
    const pick = ({ label, opened, resolved, medianMinutes, avgMinutes, withinSla, escalated, openNow, overdueNow }: (typeof r.teams)[number]) => ({
      nome: label,
      abertasNoPeriodo: opened,
      resolvidasNoPeriodo: resolved,
      medianaMinutos: medianMinutes,
      mediaMinutos: avgMinutes,
      resolvidasNoPrazoPct: withinSla === null ? null : round(withinSla * 100),
      escaladasNoPeriodo: escalated,
      abertasAgora: openNow,
      atrasadasAgora: overdueNow,
    });
    const first = await (async () => this.prisma.pending.aggregate({ _min: { openedAt: true } }))().then((a) => a?._min?.openedAt ?? null, () => null);
    const medidoDesde = first ? fmtDateTimeSP(first).slice(0, 10) : null;
    const periodo = `${brDay(from)} a ${brDay(to)}`;
    const regra = 'Medido pelo próprio sistema, a partir das pendências do sininho. "abertasAgora" e "atrasadasAgora" são a situação de agora e não dependem do período.';
    // Período inteiro antes da primeira pendência (ou sem nenhuma): sem dado, não "zero pendências".
    if (!first || localDay(first) > to) {
      return { periodo, medidoDesde, semDados: first ? `Sem dados para este período. As pendências são registradas no sistema desde ${medidoDesde}.` : 'Sem dados para este período: ainda não há pendência registrada no sistema.', notaInterna: internalNote('antes do primeiro registro não há número: não trate como zero pendência.'), regra };
    }
    return {
      periodo,
      medidoDesde,
      ...(localDay(first) > from ? { aviso: internalNote(`o período pedido começa antes de ${medidoDesde}, quando o sistema passou a registrar as pendências: os dias anteriores não têm número, não trate como zero. Ao usuário, se precisar: "Pendências registradas desde ${medidoDesde}."`) } : {}),
      regra,
      total: pick(r.total),
      porTime: r.teams.map(pick),
      porTipoDeEspera: { mostrando: showing(Math.min(20, r.kinds.length), r.kinds.length), itens: r.kinds.slice(0, 20).map((k) => ({ ...pick(k), time: USER_ROLE_LABELS[k.team] ?? k.team })) },
    };
  }

  /** As ações recomendadas como a tela Preventiva mostra: os mesmos números, para a IA só redigir. */
  private async recommendedActions() {
    if (!this.actions) throw new Error('Ações recomendadas indisponíveis');
    const d = await this.actions.list();
    if (d.status === 'never') return { aviso: 'A primeira análise das ações ainda não rodou; ela roda a cada 2 horas ou pelo botão Atualizar do cartão Ações recomendadas, na tela Preventiva.' };
    const km = (n: number) => `${n.toLocaleString('pt-BR')} km`;
    const br = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
    return {
      onde: 'tela Preventiva, cartão Ações recomendadas (cada ação tem um botão que abre a confirmação)',
      analiseDe: when(d.generatedAt),
      proximaAnalise: when(d.nextAt),
      baseDaConta: d.baseline ? { periodo: `${br(d.baseline.from)} a ${br(d.baseline.to)}`, mkbfDaFrota: d.baseline.mkbf === null ? null : km(d.baseline.mkbf), quebras: d.baseline.breakdowns, corretivaPorMes: reaisShort(d.baseline.correctiveMonth) } : null,
      seFizerTodas: d.summary
        ? { acoes: d.summary.actions, quebrasEvitaveis: d.summary.breakdowns, mkbfDaFrota: d.summary.mkbfAfter === null ? null : `+${km(d.summary.mkbfGain)} (para ${km(d.summary.mkbfAfter)})`, corretivaPorMes: `−${reaisShort(d.summary.costMonth)}` }
        : null,
      acoes: d.items.map((a) => ({
        tipo: RECOMMENDED_ACTION_KIND_LABELS[a.kind],
        titulo: a.title,
        motivo: a.reason,
        botao: a.button,
        ganho: a.gain.mkbfGain > 0 || a.gain.costMonth > 0 ? { mkbfDaFrota: `+${km(a.gain.mkbfGain)}`, corretivaPorMes: `−${reaisShort(a.gain.costMonth)}`, quebrasEvitaveis90d: a.gain.breakdowns } : { observacao: a.gain.note },
        carros: a.vehicles.slice(0, 12).map((v) => ({ carro: v.ccoPrefix ?? v.code, porque: v.note, ...(v.blocked ? { ficaDeFora: v.blocked } : {}) })),
        ...(a.vehicles.length > 12 ? { maisCarros: a.vehicles.length - 12 } : {}),
      })),
      ...(d.items.length ? {} : { semAcao: 'Nenhuma ação pendente agora pelos dados dos últimos 90 dias.' }),
      decididasNaSemana: d.recent.map((a) => ({ titulo: a.title, situacao: a.status === 'DONE' ? 'feita' : 'dispensada', por: a.decidedByName, ...(a.dismissReason ? { motivo: a.dismissReason } : {}) })),
      regra: 'Ganho estimado pelo que aconteceu nos últimos 90 dias: inspeções pelas quebras que voltaram no mesmo sistema; preventivas pelo quanto os carros quebram e gastam acima da média da frota no mesmo km; peça antecipada não promete quebra, evita atrasar as preventivas.',
    };
  }

  /** Prefixo do CCO de cada carro (id → "81759"), para as saídas de serviços que só trazem o número interno. */
  private async carLabels(ids: readonly string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return new Map();
    const rows = await this.prisma.vehicle.findMany({ where: { id: { in: unique } }, select: { id: true, code: true, ccoPrefix: true } });
    return new Map((rows ?? []).map((v) => [v.id, formatCar(v)]));
  }

  /** O mesmo, quando o serviço só devolve o número interno (lista de OS). */
  private async carLabelsByCode(codes: readonly string[]): Promise<Map<string, string>> {
    const unique = [...new Set(codes.filter(Boolean))];
    if (!unique.length) return new Map();
    const rows = await this.prisma.vehicle.findMany({ where: { code: { in: unique } }, select: { code: true, ccoPrefix: true } });
    return new Map((rows ?? []).map((v) => [v.code, formatCar(v)]));
  }

  /**
   * A preventiva de um carro pela conta do cartão (preventiva_carro), resumida para as ferramentas
   * que falam do carro inteiro: "próxima preventiva em X km" não vê a janela que ficou sem serviço.
   */
  private async preventiveOf(carro: string): Promise<Record<string, unknown>> {
    try {
      const p = (await preventiveCarOut({ prisma: this.prisma, burndown: this.burndown }, { carro })) as Record<string, unknown>;
      if (p.encontrado !== true) return { aviso: 'Situação da preventiva indisponível nesta consulta; use preventiva_carro.' };
      return {
        situacao: p.situacao,
        emDia: p.emDia,
        resumo: p.resumo,
        ...(p.janelaAtual ? { janelaAtual: p.janelaAtual } : {}),
        ...(p.ultimaPreventivaExecutada ? { ultimaPreventivaExecutada: p.ultimaPreventivaExecutada } : {}),
        paradaProgramada: p.paradaProgramada,
        fonte: 'Mesma conta do cartão das preventivas e da lista Preventivas na tolerância; o detalhe (janelas, serviços, próximos gatilhos) está em preventiva_carro.',
      };
    } catch {
      return { aviso: 'Situação da preventiva indisponível nesta consulta; use preventiva_carro.' };
    }
  }

  /** raio_x_carro com a preventiva da conta do cartão no lugar do "próximo gatilho" (que nunca dá vencida). */
  private withCardPreventive(tools: IaToolDef[]): IaToolDef[] {
    return tools.map((t) =>
      t.name === 'carros_criticos'
        ? {
            ...t,
            run: async (i) => {
              const out = (await t.run(i)) as Record<string, unknown>;
              if (!Array.isArray(out.carros)) return out;
              const stages = (await this.stagesNow()).byLabel;
              // Carro que está no fluxo da garagem leva a etapa (Bacalhau, Oficina...), não o rótulo do cadastro.
              return { ...out, carros: (out.carros as Record<string, unknown>[]).map((c) => (typeof c.carro === 'string' && stages.has(c.carro) ? { ...c, situacaoAgora: stages.get(c.carro) } : c)) };
            },
          }
        : t.name !== 'raio_x_carro'
        ? t
        : {
            ...t,
            run: async (i) => {
              // A etapa do fluxo e a preventiva da conta do cartão não dependem do raio-x: saem junto com
              // ele, não uma depois da outra (as três esperas somadas pesavam no teto de tempo da consulta).
              // O estado do carro é a etapa do fluxo da garagem (a de frota_agora), não o rótulo do cadastro.
              const stageOfCar = lookupVehicleRef(this.prisma, String(i.carro)).then(
                async (found) => (found.status === 'found' ? ((await this.stagesNow()).byId.get(found.vehicle.id) ?? null) : null),
                () => null,
              );
              const [out, stage, preventiva] = await Promise.all([t.run(i) as Promise<Record<string, unknown>>, stageOfCar, this.preventiveOf(String(i.carro))]);
              if (out.encontrado !== true) return out;
              if (stage && out.situacaoAgora && typeof out.situacaoAgora === 'object') out.situacaoAgora = { ...(out.situacaoAgora as object), estado: stage, estadoNota: 'etapa do fluxo da garagem agora (a mesma de frota_agora)' };
              // Os alertas de preventiva do raio-x saem da conta antiga: valem os da conta do cartão.
              const alertas = (Array.isArray(out.alertas) ? (out.alertas as string[]) : []).filter((a) => !/^Preventiva .*(vencida há|vence em) /.test(a));
              if (preventiva.emDia === false && typeof preventiva.resumo === 'string') alertas.push(preventiva.resumo);
              return { ...out, preventiva, alertas };
            },
          },
    );
  }

  private async vehicle(ref: string) {
    const found = await lookupVehicleRef(this.prisma, ref);
    if (found.status !== 'found') return carNotFound(found);
    const v = found.vehicle;
    const carro = formatCar(v);
    const today = localDay(new Date());
    const from30 = localDay(new Date(Date.now() - 29 * 86_400_000));
    const [o, preventiva, mkbf, stages] = await Promise.all([
      this.vehicles.overview(v.id),
      this.preventiveOf(ref),
      // O MKBF de 30 dias pela conta do cartão (termina no último dia com km e fichas), não o da ficha do carro.
      indicatorOut({ prisma: this.prisma, widgets: this.widgets }, { tipo: 'mkbf', de: from30, ate: today, carro: ref }).catch(() => null) as Promise<Record<string, unknown> | null>,
      this.stagesNow(),
    ]);
    const stage = stages.byId.get(v.id) ?? null;
    const events = o.recentEvents ?? [];
    const orders = o.recentWorkOrders ?? [];
    const records = o.records ?? [];
    const lines = o.lines30 ?? [];
    const l = o.last30;
    return {
      encontrado: true,
      carro,
      placa: o.vehicle.plate,
      situacaoAgora: stage
        ? { etapaDoFluxo: stage, nota: 'A etapa do fluxo da garagem em que o carro está agora (a mesma de frota_agora, que dá o tempo na etapa e o status na Garagem).' }
        : { etapaDoFluxo: null, estado: VEHICLE_STATUS_LABELS[o.vehicle.status] ?? o.vehicle.status },
      cadastro: {
        tecnologia: o.vehicle.technology === 'EBUS' ? 'Elétrico' : 'Diesel',
        classe: o.vehicle.vehicleClass ? (VEHICLE_CLASS_LABELS[o.vehicle.vehicleClass as VehicleClass] ?? o.vehicle.vehicleClass) : null,
        modelo: [o.vehicle.manufacturer, o.vehicle.model].filter(Boolean).join(' ') || null,
        lote: o.vehicle.lot,
        garagem: o.garageName,
      },
      km: {
        projetado: o.projectedKm,
        mediaPorDia: o.avgDailyKm,
        diasDesdeAUltimaLeitura: o.daysSinceLastReading,
        ...(o.isKmDegraded ? { aviso: 'Leitura de km atrasada: o km é projetado pela média diária, não lido.' } : {}),
      },
      motoristaHoje: o.driverToday,
      ultimoChecklist: o.lastDailyCheck ? { em: when(o.lastDailyCheck.at), resultado: o.lastDailyCheck.result === 'OK' ? 'Aprovado' : 'Reprovado', detalheEm: 'checklist_diario com carro' } : null,
      osQueSeguraOCarro: o.openWorkOrder ? { codigo: o.openWorkOrder.code, etapa: o.openWorkOrder.stage?.label ?? null, abertaEm: when(o.openWorkOrder.openedAt), ...(o.openWorkOrder.bacalhau ? { bacalhau: true } : {}) } : null,
      osAguardandoAtuacao: (o.awaitingEntryWorkOrders ?? []).map((w) => ({ codigo: w.code, abertaEm: when(w.openedAt), motivo: w.reason })),
      ultimos30Dias: l
        ? {
            periodo: `${brDay(from30)} a ${brDay(today)} (30 dias de calendário até hoje)`,
            kmRodados: l.kmTraveled,
            quebras: l.returns,
            os: l.workOrders,
            horasIndisponiveis: l.downtimeHours,
            disponibilidadePct: l.availability === null || l.availability === undefined ? null : round(l.availability * 100),
            ...(l.availabilityTarget != null ? { metaDisponibilidadePct: round(l.availabilityTarget * 100) } : {}),
            fichasDeManutencao: o.recordsLast30,
          }
        : null,
      mkbf30DiasPelaContaDoCartao: mkbf ? { valor: mkbf.valor ?? null, ...(mkbf.meta ? { meta: mkbf.meta, situacaoDaMeta: mkbf.situacaoDaMeta ?? null, metaNota: 'A meta é a da tecnologia do carro.' } : {}), conta: mkbf.conta ?? null, periodo: mkbf.periodo, ...(mkbf.semDados ? { semDados: mkbf.semDados } : {}), ...(mkbf.nota ? { nota: mkbf.nota } : {}), ...(mkbf.fichasAtrasadas ? { fichasAtrasadas: mkbf.fichasAtrasadas } : {}), ...(mkbf.fichasDeQuebraAte ? { fichasDeQuebraAte: mkbf.fichasDeQuebraAte } : {}) } : { aviso: 'Indisponível nesta consulta; use indicador com tipo mkbf e o carro.' },
      preventiva,
      eventosRecentes: {
        mostrando: `os ${Math.min(8, events.length)} mais recentes (todos, com filtro e total: eventos com carro)`,
        itens: events.slice(0, 8).map((e) => ({ codigo: e.code, em: when(e.reportedAt), falha: e.description, estado: EVENT_STATUS_LABELS[e.status as keyof typeof EVENT_STATUS_LABELS] ?? e.status, quebra: e.isUnscheduledReturn })),
      },
      osRecentes: {
        mostrando: `as ${Math.min(6, orders.length)} mais recentes (todas: os_lista com carro)`,
        itens: orders.slice(0, 6).map((w) => ({ codigo: w.code, tipo: WORK_ORDER_TYPE_LABELS[w.type as keyof typeof WORK_ORDER_TYPE_LABELS] ?? w.type, status: WORK_ORDER_STATUS_LABELS[w.status as keyof typeof WORK_ORDER_STATUS_LABELS] ?? w.status, abertaEm: when(w.openedAt), liberadaEm: when(w.releasedAt) })),
      },
      fichasRecentes: {
        mostrando: `as ${Math.min(8, records.length)} mais recentes; o histórico inteiro, com total, período e filtros, está em fichas_manutencao com carro`,
        itens: records.slice(0, 8).map((r) => ({ data: when(r.openedAt), tipo: r.kindLabel ?? r.kind, alegado: r.allegedText, constatado: r.foundText, feito: r.actions, preventiva: r.isPreventive, pecas: reaisShort(r.partsCost) })),
      },
      linhasNos30Dias: { mostrando: showing(Math.min(6, lines.length), lines.length), itens: lines.slice(0, 6).map((x) => ({ linha: x.line, dias: x.days, kmEmLinha: x.kmInLine })) },
      custoDePecas: 'Use custo_pecas com o carro: é a base única de custo (Preventiva, Pneus e Corretiva).',
    };
  }

  /**
   * quadro_mes: o quadro da tela Indicadores. O MKBF, o km e as quebras do mês saem de mkbf_cartao
   * (a conta do cartão, que termina no último dia com km e fichas). O quadro usa hoje o mesmo corte
   * (BoardService.monthCore + mkbfThrough) e dá o mesmo MKBF; a fonte única segue sendo mkbf_cartao.
   */
  private async monthBoard(key: string) {
    const today = localDay(new Date());
    if (`${key}-01` > today) return { mes: key, semDados: `Sem dados para este período: ${key.slice(5, 7)}/${key.slice(0, 4)} ainda não começou (hoje é ${brDay(today)}).` };
    const b = await this.board.board(key);
    const days = (b.days ?? []).filter((d) => !d.empty);
    if (!days.length) return { mes: b.month, periodo: `${brDay(b.from)} a ${brDay(b.to)}`, semDados: `Sem dados para este período.${b.lastDataDate ? ` ${updatedThrough(b.lastDataDate)}` : ''}`, notaInterna: AFTER_LAST_DAY_NOTE };
    // As chaves do quadro com nome e unidade: "FAILURES: 20" não diz o que é.
    const totalsOut = (t: Record<string, unknown> | null | undefined) => {
      const fleet = t?.fleet as { covered: number; programmed: number | null; estimated: boolean; vehicles: number; scheduled: number; pct: number | null } | undefined;
      const trips = t?.trips as { planned: number; lost: number; pct: number | null } | undefined;
      return {
        frota: fleet
          ? { tabelasCobertas: fleet.covered, tabelasProgramadas: fleet.programmed, ...(fleet.estimated ? { programadoEstimado: 'o programado é estimado pelos dias comparáveis' } : {}), carrosQueOperaram: fleet.vehicles, carrosEscaladosNaPlanilha: fleet.scheduled, cumprimentoDeFrotaPct: fleet.pct }
          : null,
        viagens: trips && trips.planned > 0 ? { programadas: trips.planned, perdidas: trips.lost, cumpridasPct: trips.pct } : { semDados: 'Sem dados de viagens para este período' },
      };
    };
    const consumoOut = (c: { ratio: number | null; previousRatio: number | null; vehicles: number; high: number; watch: number; from: string; to: string } | null, unit: string) =>
      c ? { valor: c.ratio === null ? null : `${round(c.ratio, 2)} ${unit}`, mesAnterior: c.previousRatio === null ? null : `${round(c.previousRatio, 2)} ${unit}`, carrosComLeitura: c.vehicles, carrosComConsumoAcimaDoGrupo: c.high, carrosEmAtencao: c.watch, periodo: `${brDay(c.from)} a ${brDay(c.to)}` } : null;
    const ate = b.to > today ? today : b.to;
    const card = (b.from <= ate ? await this.runTool('mkbf_cartao', { de: b.from, ate }).catch(() => null) : null) as Record<string, unknown> | null;
    const { mkbf: _mkbf, failures: _failures, km: _km, ...totals } = (b.totals ?? {}) as unknown as Record<string, unknown>;
    const previous = b.previous ? (({ mkbf: _m, failures: _f, km: _k, ...rest }) => rest)(b.previous as unknown as Record<string, unknown>) : b.previous;
    return {
      mes: b.month,
      periodo: `${brDay(b.from)} a ${brDay(b.to)}`,
      dadosDoQuadroAte: b.lastDataDate ? brDay(b.lastDataDate) : null,
      diasComDado: days.length,
      ...(b.mkbfThrough?.day && days.some((d) => d.mkbfPending) ? { quebrasEMkbfAte: brDay(b.mkbfThrough.day), diasContadosNasQuebras: days.filter((d) => !d.mkbfPending).length } : {}),
      mkbfKmEQuebrasPelaContaDoCartao: card
        ? (({ serie: _serie, ...rest }) => rest)(card)
        : { aviso: 'Indisponível nesta consulta: use mkbf_cartao com o primeiro e o último dia do mês.' },
      cumprimentoEViagens: totalsOut(totals),
      mesAnterior: { mes: b.previousMonth, cumprimentoEViagens: totalsOut(previous as Record<string, unknown> | null), nota: 'O MKBF do mês anterior vem em mkbfKmEQuebrasPelaContaDoCartao.periodoAnterior ou em mkbf_cartao com abrir = mes.' },
      metas: Object.entries(b.targets ?? {}).map(([k, t]) => {
        const info = BOARD_INDICATORS[k as BoardIndicator];
        return {
          indicador: k === 'FAILURES' ? 'Quebras por dia' : (info?.label ?? k),
          meta: t.target === null ? 'sem meta definida' : `${t.target.toLocaleString('pt-BR')} ${info?.unit === 'un' ? 'quebras por dia, no máximo' : (info?.unit ?? '')}`.trim(),
          melhorQuando: info?.better === 'lower' ? 'menor' : 'maior',
          comparadaCom: info?.daily ? 'a leitura de cada dia do quadro' : 'a leitura do mês',
          responsavel: t.responsible,
        };
      }),
      metasNota: `Metas da tela Indicadores, editáveis pela gestão. A meta do MKBF que o cartão do Dashboard mostra é por tecnologia (${MKBF_TARGETS_TEXT}), sem meta única para a frota: o MKBF de cada tecnologia contra a meta dela vem em mkbfKmEQuebrasPelaContaDoCartao.mkbfPorTecnologia.`,
      dias: {
        colunas: ['dia', 'cumprimentoDeFrotaPct', 'tabelasCobertas', 'tabelasProgramadas', 'quebras', 'km', 'viagensPerdidas', 'feriado'],
        linhas: days.map((d) => [d.date, d.fleet?.pct ?? null, d.fleet?.covered ?? null, d.fleet?.programmed ?? null, d.mkbfPending ? null : (d.failures ?? null), d.km ?? null, d.trips?.lost ?? null, d.holiday ?? null]),
        nota: `${days.length} de ${days.length} dias com dado. O programado da frota é estimado quando a tabela do dia não está lançada.${
          b.mkbfThrough?.day && days.some((d) => d.mkbfPending)
            ? ` ${internalNote(`as quebras contam até ${brDay(b.mkbfThrough.day)}, o último dia com km e fichas de quebra (${days.filter((d) => !d.mkbfPending).length} dias): nos dias seguintes a coluna quebras vem null, que não é zero quebra; a média de quebras por dia usa só os dias contados. Ao usuário, só: "Quebras e MKBF atualizados até ${brDay(b.mkbfThrough.day).slice(0, 5)}."`)}`
            : ''
        }`,
        ...(b.mkbfThrough?.day && days.some((d) => d.mkbfPending) ? { quebrasEMkbfAte: brDay(b.mkbfThrough.day) } : {}),
      },
      linhasQueMaisPerderamViagens: {
        mostrando: `as ${Math.min(8, (b.worstLines ?? []).length)} linhas com mais viagens perdidas no mês; não é a lista de todas as linhas (todas, com total: viagens)`,
        itens: (b.worstLines ?? []).slice(0, 8).map((l) => ({ linha: l.line, programadas: l.planned, perdidas: l.lost, cumpridasPct: l.pct })),
      },
      consumoDoMes: { diesel: consumoOut(b.consumption?.diesel ?? null, 'km/l'), eletrico: consumoOut(b.consumption?.ebus ?? null, 'kWh/km') },
      ultimosMeses: {
        mostrando: `os ${Math.min(6, (b.history ?? []).length)} meses mais recentes de ${(b.history ?? []).length} que o quadro traz`,
        itens: (b.history ?? []).slice(-6).map((h) =>
          // Mês sem cumprimento de frota nem de viagens não teve remessa: as quebras dele não são zero.
          h.fleetPct === null && h.tripsPct === null && h.failures === 0 ? { mes: h.month, semDados: 'Sem dados para este período' } : { mes: h.month, cumprimentoDeFrotaPct: h.fleetPct, quebras: h.failures, viagensCumpridasPct: h.tripsPct },
        ),
        nota: 'O MKBF de cada mês vem de mkbf_cartao com abrir = mes.',
      },
      leituraDoMes: {
        fonte: b.readingSource === 'ia' ? `redigida pela ${iaName()} a partir das regras` : 'regras do sistema',
        // As leituras de quebras e de MKBF dividem pelas quebras de dias diferentes dos do km: ficam de fora, valem os campos do cartão.
        itens: plainBoardInsights((b.insights ?? []).filter((i) => i.kind !== 'failures' && i.kind !== 'mkbf'), b).map((i) => ({ tipo: READING_KIND[i.kind] ?? i.kind, tom: READING_TONE[i.tone] ?? i.tone, dia: i.date ? brDay(i.date) : null, titulo: i.title, texto: i.text })),
        nota: 'A leitura é texto de apoio, não fonte de número: cite os números dos campos acima. As leituras de quebras e de MKBF do quadro não vêm aqui; para elas vale mkbfKmEQuebrasPelaContaDoCartao.',
      },
    };
  }

  /** As três medidas do processo que só existem aqui; o resto mudou para a ferramenta que dá o número da tela. */
  private async workshop(de: string, ate: string) {
    const q = metricsQuerySchema.parse({ from: `${de}T00:00:00`, to: `${ate}T23:59:59.999` });
    const r = await this.metrics.r1(q);
    const mins = (s: number | null) => (s === null ? null : Math.round((s / 60) * 10) / 10);
    return {
      periodo: `${brDay(de)} a ${brDay(ate)}`,
      slaDeTriagem: r.triageSla.count
        ? { triagens: r.triageSla.count, medianaMinutos: mins(r.triageSla.medianSeconds), p90Minutos: mins(r.triageSla.p90Seconds), regra: 'Do registro da falha à decisão da triagem. Medido pelo próprio sistema.' }
        : { semDados: 'Sem dados para este período: nenhuma triagem decidida no sistema neste intervalo.', notaInterna: internalNote('sem triagem decidida não há tempo a medir: não trate como zero minuto.') },
      aderenciaDasParadasProgramadas: {
        venciamNoPeriodo: r.adherence.preventive.due,
        comecaramNaTolerancia: r.adherence.preventive.onTime,
        taxaPct: r.adherence.preventive.rate === null ? null : round(r.adherence.preventive.rate * 100),
        regra: 'Paradas preventivas PROGRAMADAS no sistema que começaram dentro da tolerância ÷ as que venciam no período. Não é a aderência do plano por km (preventivas_aderencia).',
        ...(r.adherence.preventive.due === 0 ? { semDados: 'Sem dados para este período: nenhuma parada programada vencia neste intervalo.' } : {}),
      },
      adocaoDoProcesso: {
        osLiberadas: r.adherence.adoption.released,
        comInspecaoELimpeza: r.adherence.adoption.complete,
        taxaPct: r.adherence.adoption.rate === null ? null : round(r.adherence.adoption.rate * 100),
        codigoDoRegistroXConstatacao: {
          comparadas: r.codeAlignment.compared,
          mesmoSistema: r.codeAlignment.systemMatch,
          mesmoCodigoInteiro: r.codeAlignment.fullMatch,
          mesmoSistemaPct: r.codeAlignment.systemRate === null ? null : round(r.codeAlignment.systemRate * 100),
          mesmoCodigoInteiroPct: r.codeAlignment.fullRate === null ? null : round(r.codeAlignment.fullRate * 100),
          ...(r.codeAlignment.compared === 0 ? { semDados: 'Sem dados para este período: nenhuma OS com código no registro e na constatação para comparar.' } : {}),
        },
      },
      emOutrasFerramentas: {
        tempoParado: 'tempo_parado (por causa e por OS, medido ou estimado: a conta dos cartões)',
        socorrosEResolvidosNaRua: 'socorros (aqui só entrariam os despachados no sistema; o cartão soma o histórico)',
        retrabalho: 'retrabalho (total do indicador e o detalhe)',
        osLiberadas: 'indicador com tipo os_liberadas, ou os_lista com status liberada e período',
      },
    };
  }

  /**
   * fila: a ordem de atendimento (QueueService) com a contagem do fluxo do Dashboard. O carro da
   * fila travado por peça conta no Bacalhau, como no cartão Fila da garagem e em frota_agora.
   */
  private async queueNow() {
    const [rows, flow] = await Promise.all([this.queue.list(queueQuerySchema.parse({})), this.flow().build()]);
    const cars = await this.carLabels(rows.map((r) => r.vehicleId));
    const inQueue = new Set(flow.stages.queue.cars.map((c) => c.vehicleId));
    const inPart = new Set(flow.stages.part.cars.map((c) => c.vehicleId));
    const pick = (r: (typeof rows)[number]) => ({
      posicao: r.position,
      carro: cars.get(r.vehicleId) ?? r.vehicleCode,
      criticidade: criticalityLabel(r.criticality),
      ...(r.isFastTrack ? { fastTrack: true } : {}),
      ...(r.isSafety ? { seguranca: true } : {}),
      falha: r.failureDescription,
      os: r.workOrderCode,
      tipoDaOs: r.workOrderType ? WORK_ORDER_TYPE_LABELS[r.workOrderType] : null,
      ...(r.isManual ? { osAbertaAMao: true } : {}),
      entrouEm: when(r.enteredAt),
      ...(r.startedAt ? { atendimentoDesde: when(r.startedAt) } : {}),
      ...(r.isManual ? {} : { esperaHoras: r.waitingHours }),
      previsao: when(r.estimatedCompletionAt),
    });
    // Quem já está em atendimento não tem posição nem espera: leva a etapa do fluxo em que está.
    const stageOf = new Map<string, string>();
    for (const key of Object.keys(flow.stages) as (keyof typeof flow.stages)[]) for (const c of flow.stages[key].cars) stageOf.set(c.vehicleId, STAGE_LABEL[key]);
    const pickServing = (r: (typeof rows)[number]) => {
      const { posicao: _p, esperaHoras: _e, ...rest } = pick(r) as ReturnType<typeof pick> & { esperaHoras?: unknown };
      return { ...rest, etapaDoFluxo: stageOf.get(r.vehicleId) ?? null };
    };
    const waiting = rows.filter((r) => r.status === 'WAITING');
    const official = waiting.filter((r) => inQueue.has(r.vehicleId));
    const blocked = waiting.filter((r) => inPart.has(r.vehicleId));
    const others = waiting.filter((r) => !inQueue.has(r.vehicleId) && !inPart.has(r.vehicleId));
    const inService = rows.filter((r) => r.status === 'IN_SERVICE');
    return {
      agora: new Date(flow.generatedAt).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', ''),
      esperandoValeta: flow.stages.queue.count,
      comPrevisaoVencida: flow.stages.queue.late,
      emManutencaoNaOficina: flow.stages.shop.count,
      contagem: 'Os mesmos números do cartão Fila da garagem, da etapa Fila da garagem do fluxo do Dashboard e de frota_agora: só a frota, e carro travado por peça conta no Bacalhau.',
      ordemDaFila: { mostrando: showing(Math.min(QUEUE_LISTED, official.length), official.length), itens: official.slice(0, QUEUE_LISTED).map(pick) },
      ...(blocked.length ? { naFilaMasContamNoBacalhau: { total: blocked.length, mostrando: showing(Math.min(QUEUE_LISTED, blocked.length), blocked.length), itens: blocked.slice(0, QUEUE_LISTED).map(pick) } } : {}),
      ...(others.length
        ? {
            outrasEntradasNaFila: {
              total: others.length,
              nota: 'Entradas que a fila guarda e o cartão não conta como carro esperando: OS avulsa (o carro não está parado) e veículo de apoio.',
              mostrando: showing(Math.min(QUEUE_LISTED, others.length), others.length),
              itens: others.slice(0, QUEUE_LISTED).map(pick),
            },
          }
        : {}),
      emAtendimento: {
        total: inService.length,
        nota: `Entradas da fila já chamadas para atendimento. Não é o mesmo número de "emManutencaoNaOficina" (${flow.stages.shop.count}, só a etapa Oficina do fluxo): aqui entram também os carros que já estão no Bacalhau, na Inspeção, na Limpeza e na Liberação, a OS avulsa e o veículo de apoio. Cada item traz a etapa do fluxo. Para "quantos carros na oficina" e "em cada etapa", o número é o do fluxo (frota_agora).`,
        mostrando: showing(Math.min(QUEUE_LISTED, inService.length), inService.length),
        itens: inService.slice(0, QUEUE_LISTED).map(pickServing),
      },
    };
  }

  private async workOrderList(i: Record<string, unknown>) {
    let vehicleId: string | undefined;
    let carro: string | undefined;
    if (typeof i.carro === 'string') {
      const found = await lookupVehicleRef(this.prisma, i.carro);
      if (found.status !== 'found') return carNotFound(found);
      vehicleId = found.vehicle.id;
      carro = formatCar(found.vehicle);
    }
    const status = typeof i.status === 'string' ? OS_STATUS[i.status as OsStatusKey] : undefined;
    const hasPeriod = Boolean(i.de || i.ate);
    // Sem status, período nem código, a pergunta é "o que está aberto"; com eles, o filtro pedido manda.
    const onlyOpen = typeof i.soAbertas === 'boolean' ? i.soAbertas : !status && !hasPeriod && !i.codigo;
    const limit = typeof i.limite === 'number' ? i.limite : OS_LIST_DEFAULT;
    const q = workOrderQuerySchema.parse({
      page: 1,
      perPage: limit,
      onlyOpen,
      onlyOverdue: i.soAtrasadas === true,
      ...(status ? { status } : {}),
      ...(typeof i.tipo === 'string' ? { type: OS_TYPES[i.tipo as OsTypeKey] } : {}),
      ...(vehicleId ? { vehicleId } : {}),
      ...(typeof i.lote === 'string' ? { lots: i.lote } : {}),
      ...(typeof i.de === 'string' ? { from: i.de } : {}),
      ...(typeof i.ate === 'string' ? { to: i.ate } : {}),
      ...(typeof i.codigo === 'string' ? { search: i.codigo } : {}),
    });
    // Uma OS por carro: a OS ligada (limpeza do encerramento, preventiva encaixada) sai junto com a origem.
    // Busca por código e por tipo limpeza enxergam também a OS ligada: negar uma OS que existe é o pior erro.
    const withLinked = typeof i.codigo === 'string' || i.tipo === 'limpeza';
    const page = await this.workOrders.list(q, { rootsOnly: !withLinked });
    // O cartão OS liberadas do Dashboard não conta as OS de limpeza: a lista conta, e diz quantas são.
    const cleaningReleased = status === 'RELEASED' && !i.tipo && page.meta.total > 0 ? await this.workOrders.list({ ...q, page: 1, perPage: 1, type: OS_TYPES.limpeza } as typeof q, { rootsOnly: !withLinked }).then((p) => p.meta.total, () => null) : null;
    const labels = await this.carLabelsByCode(page.data.map((w) => w.vehicleCode));
    return {
      recorte: {
        ...(carro ? { carro } : {}),
        ...(status ? { status: WORK_ORDER_STATUS_LABELS[status] } : onlyOpen ? { status: 'abertas que seguram carro na garagem (sem as que aguardam atuação)' } : {}),
        ...(i.tipo ? { tipo: String(i.tipo) } : {}),
        ...(i.lote ? { lote: String(i.lote) } : {}),
        ...(i.soAtrasadas ? { soAtrasadas: true } : {}),
        ...(hasPeriod ? { periodo: `${typeof i.de === 'string' ? brDay(i.de) : 'início'} a ${typeof i.ate === 'string' ? brDay(i.ate) : 'hoje'} (OS que esteve aberta em algum momento dele)` } : { periodo: 'sem período: situação de agora' }),
        ...(i.codigo ? { codigo: String(i.codigo) } : {}),
      },
      fonte: withLinked
        ? 'As OS abertas no próprio sistema (tela OS), incluindo as OS ligadas (limpeza do encerramento, preventiva encaixada), marcadas com "ligadaA". O histórico da oficina do sistema anterior está em fichas_manutencao.'
        : 'As OS abertas no próprio sistema (tela OS), uma por carro: a OS ligada sai junto com a de origem (para vê-la, busque pelo código ou por tipo limpeza). O histórico da oficina do sistema anterior está em fichas_manutencao.',
      total: page.meta.total,
      ...(cleaningReleased !== null
        ? { liberadasPorTipo: { deLimpeza: cleaningReleased, semLimpeza: page.meta.total - cleaningReleased, nota: 'O cartão OS liberadas do Dashboard (indicador com tipo os_liberadas) não conta as OS de limpeza: o número dele é o "semLimpeza".' } }
        : {}),
      ...(onlyOpen && !status && !hasPeriod && !carro && !i.tipo && !i.lote && !i.soAtrasadas
        ? { oQueEEsteTotal: 'OS do sistema abertas AGORA que seguram carro na garagem (uma por carro, sem as que aguardam atuação). É a resposta de "quantas OS abertas temos". A Garagem (frota_agora) conta fichas, incluindo as já liberadas no dia; o quadro de 30 dias (quadro_daily) conta as OS por status. O cartão OS abertas do Dashboard soma aberturas por período e não responde a isso.' }
        : {}),
      mostrando: showing(page.data.length, page.meta.total),
      ...(page.meta.total === 0 ? { semRegistro: i.codigo ? 'Nenhuma OS do sistema com este código, nem entre as ligadas. Confira o código; a ficha do sistema anterior se busca em fichas_manutencao.' : hasPeriod ? 'Nenhuma OS do sistema neste recorte e período. As OS do sistema só existem desde que a oficina passou a usar o fluxo; antes disso o histórico está em fichas_manutencao.' : 'Nenhuma OS do sistema neste recorte agora.' } : {}),
      ordens: page.data.map((w) => ({
        codigo: w.code,
        carro: labels.get(w.vehicleCode) ?? w.vehicleCode,
        tipo: `${WORK_ORDER_TYPE_LABELS[w.type] ?? w.type}${w.withPreventive ? ' com preventiva encaixada' : ''}`,
        status: WORK_ORDER_STATUS_LABELS[w.status] ?? w.status,
        etapa: w.stage?.label ?? null,
        motivo: w.reason,
        abertaEm: when(w.openedAt),
        previsaoDeSaida: when(w.estimatedCompletionAt),
        ...(w.isOverdue ? { atrasada: true } : {}),
        ...(w.isManual ? { abertaAMao: 'não conta o carro como parado' } : { minutosParada: w.downtimeMinutes }),
        servicos: `${w.tasksDone} de ${w.taskCount} feitos`,
        ...(w.origin ? { ligadaA: w.origin.code } : {}),
      })),
    };
  }

  /** Roda outra ferramenta registrada (a que dá o número da tela), validando a entrada dela. */
  private async runTool(name: string, input: Record<string, unknown>): Promise<unknown> {
    const tool = this.find(name);
    if (!tool) throw new Error(`Ferramenta ${name} indisponível`);
    return tool.run(tool.schema.parse(input) as Record<string, unknown>);
  }

  /**
   * ranking_grupos: o cartão do Dashboard (/dashboard/widget) com o filtro de frota de cada grupo,
   * um grupo por vez. A conta e o período usado são os do cartão; km e quebras do MKBF vêm da mesma
   * consulta que o cartão faz, no período que ele usou.
   */
  private async groupRanking(indicador: RankingIndicator, por: RankingDimension, de: string, ate: string) {
    const facets = await fleetFacets(this.prisma);
    const groups = new Map<string, { label: string; filter: FleetGroupFilter; ids: string[] }>();
    let withoutValue = 0;
    for (const v of facets) {
      const g = groupOf(v, por);
      if (!g) {
        withoutValue += 1;
        continue;
      }
      const cur = groups.get(g.key) ?? { label: g.label, filter: g.filter, ids: [] };
      cur.ids.push(v.id);
      groups.set(g.key, cur);
    }
    // Teto de tamanho: os maiores grupos primeiro; os de fora são citados no total.
    const all = [...groups.values()].sort((a, b) => b.ids.length - a.ids.length || a.label.localeCompare(b.label, 'pt-BR'));
    const picked = all.slice(0, RANKING_MAX_GROUPS);
    const kind = RANKING_KIND[indicador];
    const rows = await mapLimited(picked, 4, async (g) => {
      const w = await this.widgets.build({ kind, from: de, to: ate, ...g.filter } as WidgetQuery);
      const carros = w.scope?.vehicles ?? g.ids.length;
      const base = { grupo: g.label, carros, ...(carros < RANKING_SMALL_GROUP ? { poucosCarros: true as const } : {}) };
      if (indicador === 'disponibilidade') {
        return { w, base, sortValue: w.value, out: { ...base, disponibilidadePct: round(w.value), horasDiaPorCarro: w.hoursPerCar ?? null, metaPct: w.target ?? null, metaHorasDiaPorCarro: w.targetHoursPerCar ?? null } };
      }
      // A mesma consulta do cartão (metrics.mkbf), no período que ele usou: km e quebras do número.
      const [y1, m1, d1] = w.used.from.split('-').map(Number) as [number, number, number];
      const [y2, m2, d2] = w.used.to.split('-').map(Number) as [number, number, number];
      const r = w.value === null && indicador === 'quebras' ? null : await this.metrics.mkbf(new Date(y1, m1 - 1, d1), new Date(y2, m2 - 1, d2, 23, 59, 59, 999), g.ids);
      if (indicador === 'mkbf') {
        // Sem quebra no período o cartão fica sem número: o grupo vai para o fim, mas marcado, para a IA não ler como pior.
        const semQuebra = w.value === null && !!r && r.kmTraveled > 0 && r.unscheduledReturns === 0;
        return { w, base, sortValue: w.value, out: { ...base, mkbfKm: w.value === null ? null : Math.round(w.value), ...mkbfGroupTarget(w), km: r ? Math.round(r.kmTraveled) : null, quebras: r?.unscheduledReturns ?? null, ...(semQuebra ? { semQuebra: true as const } : {}) } };
      }
      const perCar = w.value === null || carros === 0 ? null : round(w.value / carros, 2);
      // Menos quebra por carro é melhor: o sinal invertido põe o melhor em cima na mesma ordenação.
      return { w, base, sortValue: perCar === null ? null : -perCar, out: { ...base, quebras: w.value, quebrasPorCarro: perCar, km: r ? Math.round(r.kmTraveled) : null } };
    });
    rows.sort((a, b) => (a.sortValue === null ? 1 : 0) - (b.sortValue === null ? 1 : 0) || (b.sortValue ?? 0) - (a.sortValue ?? 0) || b.base.carros - a.base.carros);
    const first = rows[0]?.w;
    // Km que chegou e ficha de quebra que não: o MKBF e as quebras de todos os grupos ficam otimistas nesses dias.
    const fichas = indicador === 'disponibilidade' ? null : (await fichaCoverage(this.prisma)).fichas;
    const lateFichas = !!fichas && !!first && fichas < first.used.to && first.used.to >= de;
    const small = rows.filter((r) => r.base.carros < RANKING_SMALL_GROUP).map((r) => r.base.grupo);
    // Grupo cujo cartão usou outro período leva o próprio período.
    const grupos = rows.map((r) => (first && (r.w.used.from !== first.used.from || r.w.used.to !== first.used.to) ? { ...r.out, periodoUsado: `${brDay(r.w.used.from)} a ${brDay(r.w.used.to)}` } : r.out));
    // O cartão recuou para uma janela sem nenhum dia do período pedido: o ranking dela não responde pelo pedido.
    if (first && first.used.to < de) {
      return {
        indicador,
        por,
        periodo: { pedido: `${brDay(de)} a ${brDay(ate)}` },
        semDados: noDataAfter(first.used.to),
        dadosAte: brDay(first.used.to),
        notaInterna: AFTER_LAST_DAY_NOTE,
        oCartaoMostra: {
          nota: internalNote('sem número no período pedido, o cartão recua para o último período com dado, do mesmo tamanho. Este ranking não é do período pedido: só cite se disser de que dias ele é.'),
          periodo: `${brDay(first.used.from)} a ${brDay(first.used.to)}`,
          ordem: indicador === 'quebras' ? 'menos quebras por carro primeiro' : 'maior valor primeiro (melhor → pior)',
          grupos,
        },
      };
    }
    const shortened = !!first && first.fellBack && first.used.to < ate;
    return {
      indicador,
      por,
      ordem: indicador === 'quebras' ? 'menos quebras por carro primeiro' : 'maior valor primeiro (melhor → pior)',
      periodo: { pedido: `${brDay(de)} a ${brDay(ate)}`, usado: first ? `${brDay(first.used.from)} a ${brDay(first.used.to)}` : `${brDay(de)} a ${brDay(ate)}`, encurtado: first?.fellBack ?? false },
      ...(fichas ? { fichasDeQuebraAte: brDay(fichas) } : {}),
      ...(lateFichas
        ? {
            fichasAtrasadas: internalNote(`as fichas de quebra vão até ${brDay(fichas as string)} e o período usado vai até ${brDay((first as DashboardWidgetLike).used.to)}. Nos dias depois da última ficha há km e nenhuma ficha: as quebras de todos os grupos podem estar a menor e o MKBF a maior. A ordem entre os grupos vale; não afirme melhora pelos valores. Ao usuário, só a frase de "fraseParaOUsuario".`),
            fraseParaOUsuario: lateFichasPhrase((first as DashboardWidgetLike).used.to, fichas as string, indicador === 'mkbf' ? 'mkbf' : 'quebras'),
          }
        : shortened
          ? { dadosAte: brDay((first as DashboardWidgetLike).used.to), fraseParaOUsuario: updatedThrough((first as DashboardWidgetLike).used.to) }
          : {}),
      ...(first?.notes?.length ? { avisosDeRegistro: first.notes } : {}),
      frota: facets.length,
      grupos,
      ...(all.length > picked.length ? { gruposForaDaLista: all.length - picked.length } : {}),
      ...(withoutValue ? { carrosSemCadastroNaDimensao: withoutValue } : {}),
      ...(small.length ? { nota: `Grupos com menos de ${RANKING_SMALL_GROUP} carros (${small.join(', ')}): número instável, não tire conclusão forte deles.` } : {}),
      ...(indicador === 'disponibilidade' ? { metaNota: 'A meta de cada grupo (metaPct e metaHorasDiaPorCarro) segue a tecnologia dos carros dele: compare o grupo com a própria meta, não só a % entre grupos.' } : {}),
      ...(indicador === 'mkbf' ? { metaNota: `A meta do MKBF é da tecnologia do grupo: ${MKBF_TARGETS_TEXT}. Compare cada grupo com a própria meta ("metaKm"); grupo com as duas tecnologias vem com "metaKm" nulo: não tem meta única.` } : {}),
    };
  }
}

/**
 * Os campos da entrada com o nome que a ferramenta declara: "soAtrasadas" e "so_atrasadas" são o
 * mesmo campo. Com dezenas de ferramentas o modelo mistura as duas grafias, e cada erro de entrada
 * gasta uma rodada.
 */
function normalizeKeys(tool: IaToolDef, raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const props = Object.keys((tool.inputSchema.properties ?? {}) as object);
  if (!props.length) return raw;
  const canon = (k: string) => k.replace(/_/g, '').toLowerCase();
  const byCanon = new Map(props.map((p) => [canon(p), p]));
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).map(([k, v]) => [props.includes(k) ? k : (byCanon.get(canon(k)) ?? k), v]));
}

/** A descrição que o modelo lê: a da ferramenta mais o que ela não cobre (NOT_COVERED), quando ela mesma não diz. */
function describe(t: IaToolDef): string {
  const note = NOT_COVERED[t.name];
  return !note || t.description.includes('O QUE NÃO COBRE') ? t.description : `${t.description} O QUE NÃO COBRE: ${note}`;
}

/** Lista com menos itens que isto nunca é cortada pelo teto (etapas, fontes de cobertura, critérios). */
export const COMPACT_MIN_LIST = 8;

/**
 * JSON com teto de tamanho. As ferramentas já se limitam e dizem "mostrando N de M"; se alguma
 * saída ainda passar do teto, só as LISTAS DE REGISTROS (itens que são objeto ou linha de tabela)
 * com mais de COMPACT_MIN_LIST itens encolhem, a maior primeiro, e a saída diz quais foram cortadas
 * e de quanto para quanto. Lista de valores simples (colunas, células de uma linha, notas, carros
 * em texto) e lista curta de estrutura fixa nunca são cortadas: ali cada item é dado, não registro.
 * Série por dia ou por mês mantém o FIM (os pontos mais recentes); ranking mantém o começo. O campo
 * "mostrando" ao lado da lista cortada é reescrito. Nunca corta o JSON no meio.
 */
export function compact(value: object, maxChars = MAX_CHARS): string {
  const first = JSON.stringify(value, dateReplacer);
  if (first.length <= maxChars) return first;
  const root = JSON.parse(first) as Record<string, unknown>;
  type Slot = { parent: Record<string, unknown> | unknown[]; key: string | number; path: string; original: number };
  const slots = new Map<string, Slot & { ref: unknown[] }>();
  const isRecord = (x: unknown) => x !== null && typeof x === 'object';
  const collect = (node: unknown, path: string, parent: Slot['parent'] | null, key: string | number) => {
    if (Array.isArray(node)) {
      if (parent && node.length > COMPACT_MIN_LIST && node.every(isRecord)) {
        const id = `${path}#${slots.size}`;
        slots.set(id, { parent, key, path, original: node.length, ref: node });
      }
      // Dentro de cada item pode haver outra lista de registros; as células de uma linha são valores simples e ficam.
      node.forEach((x, i) => collect(x, `${path}[]`, node, i));
    } else if (node && typeof node === 'object') {
      for (const [k, x] of Object.entries(node as Record<string, unknown>)) collect(x, path ? `${path}.${k}` : k, node as Record<string, unknown>, k);
    }
  };
  collect(root, '', null, '');
  const sizeOf = (a: unknown[]) => JSON.stringify(a).length;
  const isSeries = (a: unknown[]) => {
    const keyOf = (x: unknown) => (Array.isArray(x) ? x[0] : x && typeof x === 'object' ? Object.values(x as object)[0] : null);
    const k0 = keyOf(a[0]);
    const k1 = keyOf(a[a.length - 1]);
    return typeof k0 === 'string' && typeof k1 === 'string' && /^\d{4}-\d{2}(-\d{2})?$/.test(k0) && /^\d{4}-\d{2}(-\d{2})?$/.test(k1) && k0 < k1;
  };
  const cuts = new Map<string, { from: number; to: number }>();
  const note = () => ({
    listasCortadasPorTamanho: {
      aviso: 'A resposta passou do tamanho máximo: as listas abaixo estão incompletas. Diga que a lista é parcial ("mostrando N de M") e refaça a consulta com um filtro, um período ou um limite menor. Totais, contadores, colunas e notas fora dessas listas seguem valendo. Série por dia ou por mês ficou com os pontos mais recentes.',
      listas: Object.fromEntries([...cuts].map(([p, c]) => [p, `mostrando ${c.to} de ${c.from}`])),
    },
  });
  let s = first;
  for (let i = 0; i < 400 && s.length > maxChars; i += 1) {
    // A maior lista ainda cortável, pelo tamanho em texto.
    let best: (Slot & { ref: unknown[] }) | null = null;
    let bestSize = 0;
    for (const slot of slots.values()) {
      if (slot.ref.length <= COMPACT_MIN_LIST) continue;
      const size = sizeOf(slot.ref);
      if (size > bestSize) [best, bestSize] = [slot, size];
    }
    if (!best) break;
    const keep = Math.max(COMPACT_MIN_LIST, Math.floor(best.ref.length / 2));
    const removed = isSeries(best.ref) ? best.ref.splice(0, best.ref.length - keep) : best.ref.splice(keep);
    // As listas internas dos itens removidos saem do sorteio.
    if (removed.length) for (const [id, slot] of slots) if (slot !== best && !reachable(root, slot.ref)) slots.delete(id);
    const prev = cuts.get(best.path);
    cuts.set(best.path, { from: best.path.includes('[]') ? Math.max(prev?.from ?? 0, best.original) : best.original, to: keep });
    // O "mostrando" irmão da lista deixa de valer: reescreve com o que ficou.
    if (!Array.isArray(best.parent) && typeof best.parent.mostrando === 'string') {
      const total = /de (\d+)/.exec(best.parent.mostrando)?.[1] ?? String(best.original);
      best.parent.mostrando = `mostrando ${keep} de ${total} (lista encurtada pelo tamanho da resposta)`;
    }
    s = JSON.stringify({ ...root, ...note() });
  }
  if (s.length <= maxChars) return s;
  // Último recurso (texto enorme fora de lista): devolve só o aviso, em JSON válido.
  const tool = (value as { tool?: unknown }).tool;
  return JSON.stringify({ ...(typeof tool === 'string' ? { tool } : {}), erro: 'A resposta desta consulta ficou grande demais para caber. Refaça com um período menor, um filtro ou um limite menor.' });
}

/** A lista ainda está dentro do objeto? (identidade, sem custo relevante para saídas deste tamanho) */
function reachable(node: unknown, target: unknown[]): boolean {
  if (node === target) return true;
  if (Array.isArray(node)) return node.some((x) => reachable(x, target));
  if (node && typeof node === 'object') return Object.values(node as object).some((x) => reachable(x, target));
  return false;
}

/**
 * Toda data e hora sai no horário de São Paulo ("22/12/2026 22:38"), nunca em UTC: o JSON.stringify
 * já transforma Date em texto ISO antes de chamar aqui, por isso a troca é pelo formato do texto.
 */
function dateReplacer(_k: string, v: unknown): unknown {
  return typeof v === 'string' && looksLikeUtcInstant(v) ? isoInstantToSP(v) : v;
}
