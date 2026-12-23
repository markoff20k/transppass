import { Injectable } from '@nestjs/common';
import type Anthropic from '@anthropic-ai/sdk';
import { VehicleStatus, VehicleTechnology } from '@prisma/client';
import { z } from 'zod';
import {
  consumptionQuerySchema,
  eventQuerySchema,
  metricsQuerySchema,
  PREVENTIVE_BURNDOWN_LOTS,
  preventiveBurndownQuerySchema,
  queueQuerySchema,
  VEHICLE_CLASS_LABELS,
  workOrderQuerySchema,
  type DashboardWidget,
  type FleetFacetVehicle,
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
import { SchedulingService } from '../scheduling/scheduling.service';
import { IN_SHOP_STATUSES } from '../common/vehicle-status';
import { STOPS_VEHICLE } from '../common/manual-work-order';
import { PendingService } from '../pending/pending.service';
import { PreventiveBurndownService } from '../dashboard/preventive-burndown.service';
import { WidgetsService } from '../dashboard/widgets.service';
import { MaintenanceCostService } from '../dashboard/maintenance-cost.service';
import { costFacts } from './ia-indicators.service';
import { AvailabilityService } from '../metrics/availability.service';
import { FoundDefectsService } from '../dashboard/found-defects.service';
import { ImpactService } from '../dashboard/impact.service';
import { MaterialsService } from '../materials/materials.service';
import { CriticalCarsService } from '../dashboard/critical-cars.service';
import { buildVehicleScanTools } from './tools/vehicle-scan';
import { buildStockTools } from './tools/stock';
import { buildDiagnosisTools } from './tools/diagnosis';
import { buildStreetContextTools } from './tools/street-context';
import { TrafficService } from '../dashboard/traffic.service';
import { RainService } from '../dashboard/rain.service';
import { fleetFacets } from '../dashboard/fleet-group';
import { burndownFacts } from './preventive-facts';
import { RecommendedActionsService } from './actions/recommended-actions.service';
import { RECOMMENDED_ACTION_KIND_LABELS, formatReaisShort as reaisShort } from '@app/shared';

/**
 * As ferramentas do agente: só leitura, cada uma um recorte compacto dos
 * mesmos serviços que alimentam as telas. O modelo nunca toca no banco
 * direto; recebe JSON pequeno (teto de tamanho) e o nome da ferramenta dentro
 * do resultado. Toda entrada passa por zod antes de rodar.
 */

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD');
const month = z.string().regex(/^\d{4}-\d{2}$/, 'AAAA-MM');
// O recorte do burndown vale pelas mesmas regras do cartão do Dashboard.
const burndownQuery = preventiveBurndownQuerySchema.shape;
const MAX_CHARS = 14_000;

export interface IaToolDef {
  name: string;
  description: string;
  schema: z.ZodTypeAny;
  inputSchema: Anthropic.Tool['input_schema'];
  label: (input: Record<string, unknown>) => string;
  run: (input: Record<string, unknown>) => Promise<unknown>;
}

const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const range = (from: string, to: string) => (from === to ? fmtDay(from) : `${fmtDay(from)} a ${fmtDay(to)}`);
const round = (v: number | null | undefined, d = 1) => (v === null || v === undefined ? null : Math.round(v * 10 ** d) / 10 ** d);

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

  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
    private readonly board: BoardService,
    private readonly consumption: ConsumptionService,
    private readonly queue: QueueService,
    private readonly workOrders: WorkOrdersService,
    private readonly events: EventsService,
    private readonly vehicles: VehiclesService,
    private readonly scheduling: SchedulingService,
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
  ) {
    this.tools = [
      this.tool({
        name: 'frota_resumo',
        description:
          'A frota agora: quantos carros em cada estado (em linha, disponível no pátio, aguardando triagem, socorro em campo, aguardando manutenção/fila, em execução, bacalhau (aguardando peça), inspeção, limpeza, fora de operação), disponibilidade e os carros parados com o motivo. Use para "como está a frota/garagem agora".',
        schema: z.object({}),
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        label: () => 'A frota agora',
        run: () => this.fleetNow(),
      }),
      this.tool({
        name: 'carro',
        description:
          'Tudo de um carro pelo prefixo (número) ou placa: estado atual, km projetado, OS aberta (em atuação na oficina; a aberta à mão não conta o carro como parado), OS aguardando atuação (sinalizadas, com o carro disponível), últimos 30 dias (km, quebras, OS, MKBF), próxima preventiva, eventos e OS recentes, fichas de manutenção reais e as linhas em que rodou.',
        schema: z.object({ code: z.string().trim().min(2).max(12).describe('Prefixo (ex.: 085) ou placa') }),
        inputSchema: { type: 'object', properties: { code: { type: 'string', description: 'Prefixo (ex.: 085) ou placa' } }, required: ['code'], additionalProperties: false },
        label: (i) => `Carro ${String(i.code ?? '')}`,
        run: (i) => this.vehicle(String(i.code)),
      }),
      this.tool({
        name: 'quadro_mes',
        description:
          'O quadro do mês dos Indicadores: MKBF, km, quebras, cumprimento de frota e de viagens, viagens perdidas, carros em operação, o mês anterior para comparar, os piores dias, as linhas que mais perderam viagens, consumo diesel/elétrico do mês e a leitura de regras do sistema. Use para perguntas sobre um mês (MKBF do mês, pior dia, tendência).',
        schema: z.object({ month: month.describe('Mês AAAA-MM') }),
        inputSchema: { type: 'object', properties: { month: { type: 'string', description: 'Mês no formato AAAA-MM' } }, required: ['month'], additionalProperties: false },
        label: (i) => `Quadro de ${String(i.month ?? '')}`,
        run: (i) => this.monthBoard(String(i.month)),
      }),
      this.tool({
        name: 'mkbf',
        description: 'MKBF (km rodados ÷ retornos não programados) de um intervalo de datas qualquer, para toda a frota. Para um mês fechado prefira quadro_mes.',
        schema: z.object({ from: day, to: day }),
        inputSchema: { type: 'object', properties: { from: { type: 'string', description: 'AAAA-MM-DD' }, to: { type: 'string', description: 'AAAA-MM-DD' } }, required: ['from', 'to'], additionalProperties: false },
        label: (i) => `MKBF de ${range(String(i.from), String(i.to))}`,
        run: (i) => this.mkbf(String(i.from), String(i.to)),
      }),
      this.tool({
        name: 'indicadores_oficina',
        description:
          'Indicadores da oficina num intervalo: tempo parado por causa (fila, execução, material, inspeção, limpeza), SLA de triagem (mediana e p90), resolução em campo, retrabalho interno, OS liberadas, aderência à preventiva e adoção do processo.',
        schema: z.object({ from: day, to: day }),
        inputSchema: { type: 'object', properties: { from: { type: 'string', description: 'AAAA-MM-DD' }, to: { type: 'string', description: 'AAAA-MM-DD' } }, required: ['from', 'to'], additionalProperties: false },
        label: (i) => `Oficina de ${range(String(i.from), String(i.to))}`,
        run: (i) => this.workshop(String(i.from), String(i.to)),
      }),
      this.tool({
        name: 'consumo_frota',
        description:
          'Consumo da frota num período: km/l (diesel) ou kWh/km (elétricos), km e litros/kWh, comparação com o período anterior, rendimento por grupo (tecnologia), os carros que mais fogem do padrão e a qualidade do dado (dias sem registro).',
        schema: z.object({ energy: z.enum(['DIESEL', 'EBUS']).default('DIESEL'), from: day, to: day }),
        inputSchema: { type: 'object', properties: { energy: { type: 'string', enum: ['DIESEL', 'EBUS'], description: 'DIESEL ou EBUS (elétricos)' }, from: { type: 'string', description: 'AAAA-MM-DD' }, to: { type: 'string', description: 'AAAA-MM-DD' } }, required: ['from', 'to'], additionalProperties: false },
        label: (i) => `Consumo ${i.energy === 'EBUS' ? 'elétrico' : 'diesel'} de ${range(String(i.from), String(i.to))}`,
        run: (i) => this.fleetConsumption(i.energy === 'EBUS' ? VehicleTechnology.EBUS : VehicleTechnology.DIESEL, String(i.from), String(i.to)),
      }),
      this.tool({
        name: 'consumo_carro',
        description: 'Consumo de um carro (prefixo) num período: rendimento, desvio contra o grupo, posição no ranking e o mês a mês.',
        schema: z.object({ code: z.string().trim().min(2).max(12), from: day, to: day }),
        inputSchema: { type: 'object', properties: { code: { type: 'string', description: 'Prefixo ou placa' }, from: { type: 'string' }, to: { type: 'string' } }, required: ['code', 'from', 'to'], additionalProperties: false },
        label: (i) => `Consumo do carro ${String(i.code)} de ${range(String(i.from), String(i.to))}`,
        run: (i) => this.vehicleConsumption(String(i.code), String(i.from), String(i.to)),
      }),
      this.tool({
        name: 'fila',
        description: 'A fila de manutenção agora: quem espera valeta (posição, criticidade, há quanto tempo, falha) e quem está em atendimento.',
        schema: z.object({}),
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        label: () => 'Fila de manutenção',
        run: () => this.queueNow(),
      }),
      this.tool({
        name: 'os_lista',
        description:
          'Ordens de serviço: por padrão as abertas, em atuação na oficina. A de evento ou de preventiva prende o carro na garagem; a aberta à mão (isManual) nunca conta o carro como parado, em etapa nenhuma, e não tem relógio de parada. As sinalizadas ficam à parte, no status AWAITING_ENTRY ("Aguarda atuação"): o carro segue disponível até a oficina iniciar a atuação, sem relógio de parada, sem fila e sem atraso; para vê-las, peça status AWAITING_ENTRY. Pode filtrar só atrasadas, por carro, por status ou por texto (código da OS, prefixo, placa).',
        schema: z.object({
          onlyOpen: z.boolean().default(true),
          onlyOverdue: z.boolean().default(false),
          status: z.enum(['AWAITING_ENTRY', 'OPEN', 'IN_PROGRESS', 'WAITING_PART', 'TECH_CLOSED', 'IN_INSPECTION', 'IN_CLEANING', 'RELEASED', 'CANCELLED']).optional(),
          search: z.string().trim().max(40).optional(),
        }),
        inputSchema: {
          type: 'object',
          properties: {
            onlyOpen: { type: 'boolean', description: 'Só as que prendem o carro na garagem (padrão true); não inclui as que aguardam atuação. Com status informado, vale o status' },
            onlyOverdue: { type: 'boolean', description: 'Só as atrasadas' },
            status: { type: 'string', description: 'AWAITING_ENTRY = aguardando atuação (carro disponível)', enum: ['AWAITING_ENTRY', 'OPEN', 'IN_PROGRESS', 'WAITING_PART', 'TECH_CLOSED', 'IN_INSPECTION', 'IN_CLEANING', 'RELEASED', 'CANCELLED'] },
            search: { type: 'string', description: 'Código da OS, prefixo ou placa' },
          },
          additionalProperties: false,
        },
        label: (i) => (i.search ? `OS "${String(i.search)}"` : i.onlyOverdue ? 'OS atrasadas' : i.status ? `OS ${String(i.status)}` : 'OS abertas'),
        run: (i) => this.workOrderList(i),
      }),
      this.tool({
        name: 'eventos',
        description:
          'Quebras e ocorrências (fichas/eventos) num intervalo: total, por status, as mais recentes, e os carros e falhas que mais aparecem. Pode filtrar por carro (prefixo/placa) e por texto da falha.',
        schema: z.object({ from: day, to: day, vehicle: z.string().trim().max(40).optional(), failure: z.string().trim().max(60).optional(), status: z.enum(['REGISTERED', 'IN_TRIAGE', 'FIELD_SERVICE', 'RECALLED', 'DEFERRED', 'IN_MAINTENANCE', 'CLOSED', 'CANCELLED']).optional() }),
        inputSchema: {
          type: 'object',
          properties: {
            from: { type: 'string', description: 'AAAA-MM-DD' },
            to: { type: 'string', description: 'AAAA-MM-DD' },
            vehicle: { type: 'string', description: 'Prefixo ou placa' },
            failure: { type: 'string', description: 'Texto da falha (ex.: alternador, porta)' },
            status: { type: 'string', enum: ['REGISTERED', 'IN_TRIAGE', 'FIELD_SERVICE', 'RECALLED', 'DEFERRED', 'IN_MAINTENANCE', 'CLOSED', 'CANCELLED'] },
          },
          required: ['from', 'to'],
          additionalProperties: false,
        },
        label: (i) => `Quebras de ${range(String(i.from), String(i.to))}${i.vehicle ? ` do carro ${String(i.vehicle)}` : ''}${i.failure ? ` (${String(i.failure)})` : ''}`,
        run: (i) => this.eventList(i),
      }),
      this.tool({
        name: 'aderencia_preventivas',
        description:
          'Aderência das preventivas do mês pelo plano de km (o cartão "Preventivas: planejadas x executadas" do Dashboard): janelas de km do plano que vencem no mês (planejadas), executadas, vencidas sem serviço, a vencer, aderência até hoje (executadas ÷ janelas que já venceram; em mês fechado, a do mês inteiro) contra a meta, herdadas de meses anteriores (fora da aderência do mês), o que vence nos próximos 7 dias, aderência por lote, os pacotes com pior aderência, os carros mais além do limite da tolerância e a evolução dos últimos meses. Pode recortar por lote (80 ou 81) ou por pacote; com recorte, "lotes" e "pioresPacotes" seguem sendo do mês inteiro. Use para "como está a aderência das preventivas?" e "planejadas x executadas". Não é a aderência de indicadores_oficina: aquela mede as paradas preventivas agendadas que entraram na garagem na data, num intervalo; esta é o plano por km, janelas que vencem no mês x executadas. Para as próximas janelas carro a carro use preventivas.',
        schema: z.object({ mes: burndownQuery.month, lote: burndownQuery.lot, pacote: burndownQuery.package }),
        inputSchema: {
          type: 'object',
          properties: {
            mes: { type: 'string', description: 'Mês no formato AAAA-MM; sem ele, o mês corrente' },
            lote: { type: 'string', enum: [...PREVENTIVE_BURNDOWN_LOTS], description: 'Só os carros do lote: 80 (AR9) ou 81 (E8)' },
            pacote: { type: 'string', description: 'Só as janelas deste pacote, com o nome como vem em "pioresPacotes"' },
          },
          additionalProperties: false,
        },
        label: (i) => `Aderência das preventivas ${i.mes ? `de ${String(i.mes)}` : 'do mês'}${i.lote ? `, lote ${i.lote === '80' ? 'AR9' : i.lote === '81' ? 'E8' : String(i.lote)}` : ''}${i.pacote ? `, ${String(i.pacote)}` : ''}`,
        run: (i) => this.preventiveAdherence(i),
      }),
      this.tool({
        name: 'preventivas',
        description: 'Preventivas: os carros mais perto (ou já além) da janela do plano, com km atual, km que faltam e dias estimados.',
        schema: z.object({ limit: z.number().int().min(1).max(50).default(20) }),
        inputSchema: { type: 'object', properties: { limit: { type: 'integer', description: 'Quantos carros (padrão 20)' } }, additionalProperties: false },
        label: () => 'Preventivas próximas',
        run: (i) => this.preventives(Number(i.limit ?? 20)),
      }),
      this.tool({
        name: 'tempo_de_resposta',
        description:
          'Pendências e tempo de resposta das equipes num intervalo: por time e por tipo de espera (carro esperando liberação, ficha sem triagem, material a separar…), quantas abriram e fecharam, mediana e média do tempo de espera em minutos, parcela resolvida dentro do prazo, escaladas, e quantas estão abertas e atrasadas agora.',
        schema: z.object({ from: day, to: day }),
        inputSchema: { type: 'object', properties: { from: { type: 'string', description: 'AAAA-MM-DD' }, to: { type: 'string', description: 'AAAA-MM-DD' } }, required: ['from', 'to'], additionalProperties: false },
        label: (i) => `Tempo de resposta das equipes de ${range(String(i.from), String(i.to))}`,
        run: (i) => this.responseTimes(String(i.from), String(i.to)),
      }),
      this.tool({
        name: 'custo_manutencao',
        description:
          'Custo de manutenção em PEÇAS (o cartão "Custo de manutenção" do Dashboard): quanto se gastou em peças aplicadas nas fichas, em três lados: pneus (pneu e recapagem trocados pelo estado, fora de ficha de quebra A, S ou T), preventiva (as outras peças de ficha com item de KM LIM > 0) e corretiva (as outras peças de todas as outras fichas), num intervalo, a fatia da preventiva no custo, a variação contra o período anterior de mesmo tamanho, o custo por km rodado de cada lado e os grupos de peça em que a corretiva mais gasta. Mão de obra não entra (não há esse dado). Pode recortar por um carro, por lote (E8, AR9) ou por tecnologia (Diesel, Elétrico). Use para "quanto gastamos em material/peças na preventiva (ou corretiva)", "custo de manutenção", "preventiva x corretiva em reais", "custo por km". Em mês fechado use o primeiro e o último dia do mês.',
        schema: z
          .object({ de: day, ate: day, carro: z.string().trim().min(1).max(16).optional(), lote: z.enum(['E8', 'AR9']).optional(), tecnologia: z.enum(['DIESEL', 'EBUS']).optional() })
          .refine((x) => x.de <= x.ate, { message: 'de deve ser antes de ate', path: ['ate'] }),
        inputSchema: {
          type: 'object',
          properties: {
            de: { type: 'string', description: 'AAAA-MM-DD' },
            ate: { type: 'string', description: 'AAAA-MM-DD' },
            carro: { type: 'string', description: 'Prefixo ou código do carro (ex.: 81759 ou 759); sem ele, a frota ou o recorte' },
            lote: { type: 'string', enum: ['E8', 'AR9'], description: 'Só os carros do lote' },
            tecnologia: { type: 'string', enum: ['DIESEL', 'EBUS'], description: 'Só diesel ou só elétricos' },
          },
          required: ['de', 'ate'],
          additionalProperties: false,
        },
        label: (i) =>
          `Custo de manutenção (peças)${typeof i.de === 'string' && typeof i.ate === 'string' && ISO_DAY.test(i.de) && ISO_DAY.test(i.ate) ? ` · ${periodLabel(i.de, i.ate)}` : ''}${i.carro ? ` · carro ${String(i.carro)}` : i.lote ? ` · ${String(i.lote)}` : i.tecnologia ? ` · ${i.tecnologia === 'EBUS' ? 'elétricos' : 'diesel'}` : ''}`,
        run: (i) => this.maintenanceCostOf(i),
      }),
      this.tool({
        name: 'ranking_grupos',
        description:
          'Um indicador do Dashboard grupo a grupo da frota, do melhor para o pior: disponibilidade operacional (% + horas/dia por carro + meta do grupo), MKBF (km ÷ quebras) ou quebras (total e por carro), por modelo (fabricante + modelo), classe, lote (E8, AR9) ou tecnologia (Diesel, Elétrico). Mesma conta e mesmo recorte do filtro de frota dos cartões. Use para "qual modelo/classe/lote/tecnologia tem a melhor/pior disponibilidade, MKBF ou mais quebras". Grupo com poucos carros vem marcado (poucosCarros): não tire conclusão forte dele.',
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
        name: 'acoes_recomendadas',
        description:
          'As ações recomendadas da tela Preventiva (cartão "Ações recomendadas"): o que o PCM deveria fazer agora para subir o MKBF e baixar o custo da corretiva, cada uma com o motivo em números, os carros, o ganho estimado (MKBF da frota e custo de peças de corretiva por mês, pelos últimos 90 dias) e o botão que dispara o fluxo; mais o ganho somado se fizer todas e as feitas ou dispensadas na semana. A análise roda a cada 2 h. Use para "o que eu faço agora?", "o que aumenta o MKBF?", "que ação reduz a corretiva?", "o que a IA recomenda?". A ação se confirma na tela Preventiva: você não executa nada.',
        schema: z.object({}),
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        label: () => 'Ações recomendadas',
        run: () => this.recommendedActions(),
      }),
      // Varredura do carro e carros críticos; estoque e consumo de peças; diagnóstico, defeitos e impacto.
      ...buildVehicleScanTools({
        prisma: this.prisma,
        vehicles: this.vehicles,
        metrics: this.metrics,
        maintenanceCost: this.maintenanceCost as MaintenanceCostService,
        findVehicle: (c) => this.findVehicle(c),
        availability: this.availability,
        criticalCars: this.criticalCars,
      }),
      ...buildStockTools({ prisma: this.prisma, materials: this.materials as MaterialsService, findVehicle: (c) => this.findVehicle(c) }),
      ...buildDiagnosisTools({
        prisma: this.prisma,
        foundDefects: this.foundDefects as FoundDefectsService,
        impact: this.impact as ImpactService,
        findVehicle: (c) => this.findVehicle(c),
      }),
      // A rua: chuva, trânsito e calendário por dia, com a operação do dia ao lado do normal.
      // A chuva lê pelo mesmo caminho do cartão (a fonte completa os dias que faltam); sem o trânsito
      // ou sem a chuva injetados, a ferramenta segue com o que há e diz o que ficou de fora.
      ...buildStreetContextTools({ prisma: this.prisma, traffic: this.traffic, rain: this.rain, board: this.board, availability: this.availability }),
    ];
  }

  /** As definições no formato da API (nome, descrição e schema JSON). */
  get definitions(): Anthropic.Tool[] {
    return this.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
  }

  find(name: string): IaToolDef | undefined {
    return this.tools.find((t) => t.name === name);
  }

  /** Roda uma ferramenta validando a entrada; devolve JSON compacto com o nome dentro. */
  async execute(name: string, rawInput: unknown): Promise<{ ok: boolean; content: string; label: string }> {
    const tool = this.find(name);
    if (!tool) return { ok: false, content: JSON.stringify({ tool: name, error: 'Ferramenta desconhecida' }), label: name };
    const parsed = tool.schema.safeParse(rawInput ?? {});
    const input = (parsed.success ? parsed.data : {}) as Record<string, unknown>;
    const label = tool.label({ ...((rawInput as Record<string, unknown>) ?? {}), ...input });
    if (!parsed.success) {
      return { ok: false, content: JSON.stringify({ tool: name, error: 'Entrada inválida', issues: parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`) }), label };
    }
    try {
      const result = await tool.run(input);
      return { ok: true, content: compact({ tool: name, ...(result as object) }), label };
    } catch (err) {
      return { ok: false, content: JSON.stringify({ tool: name, error: err instanceof Error ? err.message : String(err) }), label };
    }
  }

  private tool(def: IaToolDef): IaToolDef {
    return def;
  }

  // --- As consultas ---------------------------------------------------------

  private async responseTimes(from: string, to: string) {
    const r = await this.pending.responseTimes(new Date(`${from}T00:00:00-03:00`), new Date(new Date(`${to}T00:00:00-03:00`).getTime() + 86_400_000));
    const pick = ({ label, opened, resolved, medianMinutes, avgMinutes, withinSla, escalated, openNow, overdueNow }: (typeof r.teams)[number]) => ({
      label,
      opened,
      resolved,
      medianMinutes,
      avgMinutes,
      withinSlaPct: withinSla === null ? null : round(withinSla * 100),
      escalated,
      openNow,
      overdueNow,
    });
    return { from, to, total: pick(r.total), teams: r.teams.map(pick), kinds: r.kinds.slice(0, 20).map((k) => ({ ...pick(k), team: k.team })) };
  }

  private async fleetNow() {
    const rows = await this.prisma.vehicle.findMany({
      where: { isActive: true },
      select: {
        code: true,
        status: true,
        technology: true,
        failureEvents: { where: { status: { notIn: ['CLOSED', 'CANCELLED'] } }, orderBy: { reportedAt: 'desc' }, take: 1, select: { reportedAt: true, reportedDescription: true, catalogItem: { select: { description: true } } } },
        // A OS que segura o carro: a que só aguarda entrada e a aberta à mão não explicam carro parado.
        workOrders: { where: { status: { notIn: ['RELEASED', 'CANCELLED', 'AWAITING_ENTRY'] }, ...STOPS_VEHICLE }, orderBy: { openedAt: 'desc' }, take: 1, select: { code: true, status: true, openedAt: true } },
      },
    });
    const byStatus: Record<string, number> = {};
    for (const v of rows) byStatus[v.status] = (byStatus[v.status] ?? 0) + 1;
    const available = rows.filter((v) => v.status === VehicleStatus.AVAILABLE || v.status === VehicleStatus.IN_LINE).length;
    const stopped = rows
      .filter((v) => v.status !== VehicleStatus.AVAILABLE && v.status !== VehicleStatus.IN_LINE)
      .map((v) => ({
        code: v.code,
        status: v.status,
        technology: v.technology,
        reason: v.failureEvents[0]?.catalogItem?.description ?? v.failureEvents[0]?.reportedDescription ?? (v.workOrders[0] ? `OS ${v.workOrders[0].code}` : null),
        since: (v.workOrders[0]?.openedAt ?? v.failureEvents[0]?.reportedAt ?? null)?.toISOString() ?? null,
        workOrder: v.workOrders[0] ? { code: v.workOrders[0].code, status: v.workOrders[0].status } : null,
      }))
      .slice(0, 60);
    return {
      total: rows.length,
      available,
      availabilityPct: rows.length ? round((available / rows.length) * 100) : null,
      inShop: rows.filter((v) => (IN_SHOP_STATUSES as string[]).includes(v.status)).length,
      byStatus,
      stopped,
      legend: 'IN_LINE = rodando; AVAILABLE = disponível no pátio; AWAITING_TRIAGE = aguardando triagem; FIELD_SERVICE = socorro na rua; AWAITING_MAINTENANCE = na fila; IN_MAINTENANCE = em execução; AWAITING_PART = bacalhau (carro parado aguardando peça); IN_INSPECTION = inspeção; IN_CLEANING = limpeza; OUT_OF_SERVICE = fora de operação',
    };
  }

  /** O mesmo número do cartão Custo de manutenção, no recorte pedido. */
  /** As ações recomendadas como a tela Preventiva mostra: os mesmos números, para a IA só redigir. */
  private async recommendedActions() {
    if (!this.actions) throw new Error('Ações recomendadas indisponíveis');
    const d = await this.actions.list();
    if (d.status === 'never') return { aviso: 'A primeira análise das ações ainda não rodou; ela roda a cada 2 horas ou pelo botão Atualizar do cartão Ações recomendadas, na tela Preventiva.' };
    const km = (n: number) => `${n.toLocaleString('pt-BR')} km`;
    const br = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
    return {
      onde: 'tela Preventiva, cartão Ações recomendadas (cada ação tem um botão que abre a confirmação)',
      analiseDe: d.generatedAt,
      proximaAnalise: d.nextAt,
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

  private async maintenanceCostOf(i: Record<string, unknown>) {
    if (!this.maintenanceCost) throw new Error('Custo de manutenção indisponível');
    let vehicleId: string | undefined;
    if (typeof i.carro === 'string') {
      const v = await this.findVehicle(i.carro);
      if (!v) return { erro: `Carro ${i.carro} não encontrado na frota` };
      vehicleId = v.id;
    }
    const group: FleetGroupFilter = {
      ...(typeof i.lote === 'string' ? { lots: [i.lote] } : {}),
      ...(i.tecnologia === 'DIESEL' || i.tecnologia === 'EBUS' ? { technologies: [i.tecnologia] } : {}),
    };
    const hasGroup = !vehicleId && Object.keys(group).length > 0;
    const d = await this.maintenanceCost.build({ from: String(i.de), to: String(i.ate), ...(vehicleId ? { vehicleId } : {}), ...(hasGroup ? group : {}) });
    return costFacts(d, hasGroup ? group : null);
  }

  private async findVehicle(code: string) {
    const c = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    return this.prisma.vehicle.findFirst({
      where: { OR: [{ ccoPrefix: c }, { code: { equals: c, mode: 'insensitive' } }, { plate: { equals: c, mode: 'insensitive' } }, { code: { endsWith: c } }] },
      orderBy: { code: 'asc' },
      select: { id: true, code: true, plate: true, ccoPrefix: true },
    });
  }

  private async vehicle(code: string) {
    const v = await this.findVehicle(code);
    if (!v) return { found: false, message: `Nenhum carro com prefixo ou placa "${code}"` };
    const o = await this.vehicles.overview(v.id);
    return {
      found: true,
      vehicle: { code: o.vehicle.code, plate: o.vehicle.plate, status: o.vehicle.status, technology: o.vehicle.technology, vehicleClass: o.vehicle.vehicleClass, model: o.vehicle.model, manufacturer: o.vehicle.manufacturer, lot: o.vehicle.lot, garage: o.garageName },
      projectedKm: o.projectedKm,
      avgDailyKm: o.avgDailyKm,
      isKmDegraded: o.isKmDegraded,
      daysSinceLastReading: o.daysSinceLastReading,
      driverToday: o.driverToday,
      lastDailyCheck: o.lastDailyCheck,
      nextPackage: o.nextPackage,
      openWorkOrder: o.openWorkOrder,
      awaitingEntryWorkOrders: o.awaitingEntryWorkOrders,
      last30: o.last30,
      recentEvents: o.recentEvents.slice(0, 8),
      recentWorkOrders: o.recentWorkOrders.slice(0, 6),
      records: o.records.slice(0, 8),
      recordsLast30: o.recordsLast30,
      partsCostLast30: o.partsCostLast30,
      lines30: o.lines30.slice(0, 6),
    };
  }

  private async monthBoard(key: string) {
    const b = await this.board.board(key);
    const days = b.days.filter((d) => !d.empty);
    const worstFleet = [...days].filter((d) => d.fleet.pct !== null).sort((a, c) => (a.fleet.pct as number) - (c.fleet.pct as number)).slice(0, 3);
    const worstFailures = [...days].sort((a, c) => c.failures - a.failures).slice(0, 3);
    return {
      month: b.month,
      from: b.from,
      to: b.to,
      lastDataDate: b.lastDataDate,
      daysWithData: days.length,
      totals: b.totals,
      previousMonth: b.previousMonth,
      previous: b.previous,
      worstFleetDays: worstFleet.map((d) => ({ date: d.date, pct: d.fleet.pct, covered: d.fleet.covered, programmed: d.fleet.programmed, holiday: d.holiday })),
      worstFailureDays: worstFailures.map((d) => ({ date: d.date, failures: d.failures, km: d.km })),
      worstLines: b.worstLines.slice(0, 5),
      consumption: b.consumption,
      history: b.history.slice(-6),
      targets: Object.fromEntries(Object.entries(b.targets).map(([k, t]) => [k, { target: t.target, responsible: t.responsible }])),
      readingSource: b.readingSource,
      insights: b.insights.map((i) => ({ kind: i.kind, tone: i.tone, date: i.date, title: i.title, text: i.text })),
    };
  }

  private async mkbf(from: string, to: string) {
    const r = await this.metrics.mkbf(new Date(`${from}T00:00:00`), new Date(`${to}T23:59:59.999`));
    return { from, to, kmTraveled: r.kmTraveled, unscheduledReturns: r.unscheduledReturns, mkbf: r.mkbf };
  }

  private async workshop(from: string, to: string) {
    const q = metricsQuerySchema.parse({ from: `${from}T00:00:00`, to: `${to}T23:59:59.999` });
    const r = await this.metrics.r1(q);
    return {
      from,
      to,
      downtimeByCause: r.downtimeByCause,
      totalDowntimeMinutes: r.totalDowntimeMinutes,
      averageDowntimeMinutes: r.averageDowntimeMinutes,
      triageSla: r.triageSla,
      fieldResolution: r.fieldResolution,
      internalRework: r.internalRework,
      workOrdersReleased: r.workOrdersReleased,
      adherence: r.adherence,
      codeAlignment: r.codeAlignment,
    };
  }

  private async fleetConsumption(energy: VehicleTechnology, from: string, to: string) {
    const q = consumptionQuerySchema.parse({ energy, from, to, months: 12 });
    const f = await this.consumption.fleet(q);
    const worst = [...f.vehicles]
      .filter((v) => v.deviation !== null)
      .sort((a, b) => (b.deviation as number) - (a.deviation as number))
      .slice(0, 10)
      .map((v) => ({ code: v.code, tech: v.tech, ratio: v.ratio, reference: v.reference, deviation: v.deviation, flag: v.flag, km: v.km, days: v.days }));
    return {
      energy,
      from: f.from,
      to: f.to,
      unit: energy === VehicleTechnology.DIESEL ? 'km/l (maior é melhor)' : 'kWh/km (menor é melhor)',
      current: f.current,
      previous: { ...f.previous, from: f.previousFrom, to: f.previousTo },
      fleetVehicles: f.fleetVehicles,
      byTech: f.byTech,
      flags: { high: f.vehicles.filter((v) => v.flag === 'HIGH').length, watch: f.vehicles.filter((v) => v.flag === 'WATCH').length, noData: f.vehicles.filter((v) => v.flag === 'NO_DATA').length },
      worstVehicles: worst,
      monthly: f.monthly.slice(-6),
      quality: { vehiclesWithoutData: f.quality.vehiclesWithoutData, daysKmWithoutFuel: f.quality.daysKmWithoutFuel, daysFuelWithoutKm: f.quality.daysFuelWithoutKm, lastDate: f.quality.lastDate, lastKmDate: f.quality.lastKmDate, missingDates: f.quality.missingDates.slice(0, 10), stalledVehicles: f.quality.stalledVehicles.length },
      source: f.source,
    };
  }

  private async vehicleConsumption(code: string, from: string, to: string) {
    const v = await this.findVehicle(code);
    if (!v) return { found: false, message: `Nenhum carro com prefixo ou placa "${code}"` };
    const d = await this.consumption.vehicle(v.id, { from, to });
    return { found: true, ...d, daily: undefined, monthly: d.monthly.slice(-6) };
  }

  private async queueNow() {
    const rows = await this.queue.list(queueQuerySchema.parse({}));
    const waiting = rows.filter((r) => r.status === 'WAITING');
    const inService = rows.filter((r) => r.status === 'IN_SERVICE');
    const pick = (r: (typeof rows)[number]) => ({ position: r.position, vehicle: r.vehicleCode, plate: r.vehiclePlate, criticality: r.criticality, isFastTrack: r.isFastTrack, isSafety: r.isSafety, failure: r.failureDescription, workOrder: r.workOrderCode, enteredAt: r.enteredAt, startedAt: r.startedAt, waitingHours: r.waitingHours, estimatedCompletionAt: r.estimatedCompletionAt });
    return { waiting: waiting.length, inService: inService.length, queue: waiting.slice(0, 30).map(pick), service: inService.slice(0, 30).map(pick) };
  }

  private async workOrderList(i: Record<string, unknown>) {
    const q = workOrderQuerySchema.parse({ page: 1, perPage: 25, onlyOpen: i.onlyOpen ?? true, onlyOverdue: i.onlyOverdue ?? false, status: i.status, search: i.search });
    // Uma OS por carro: a OS ligada (limpeza do encerramento, preventiva encaixada) sai junto com a origem.
    const page = await this.workOrders.list(q, { rootsOnly: true });
    return { total: page.meta.total, shown: page.data.length, workOrders: page.data };
  }

  private async eventList(i: Record<string, unknown>) {
    const from = String(i.from);
    const to = String(i.to);
    const q = eventQuerySchema.parse({ page: 1, perPage: 20, from: `${from}T00:00:00`, to: `${to}T23:59:59.999`, vehicle: i.vehicle, failure: i.failure, status: i.status });
    const [page, summary] = await Promise.all([this.events.list(q), this.events.summary()]);
    // Contagem por status e os carros/falhas que mais aparecem, sem paginar tudo: consulta direta.
    const where = {
      reportedAt: { gte: new Date(`${from}T00:00:00`), lte: new Date(`${to}T23:59:59.999`) },
      ...(i.status ? { status: i.status as never } : {}),
      ...(i.vehicle ? { vehicle: { OR: [{ code: { contains: String(i.vehicle), mode: 'insensitive' as const } }, { plate: { contains: String(i.vehicle), mode: 'insensitive' as const } }] } } : {}),
    };
    const [byStatus, byVehicle, total] = await Promise.all([
      this.prisma.failureEvent.groupBy({ by: ['status'], where, _count: { _all: true } }),
      this.prisma.failureEvent.groupBy({ by: ['vehicleId'], where, _count: { _all: true }, orderBy: { _count: { vehicleId: 'desc' } }, take: 5 }),
      this.prisma.failureEvent.count({ where }),
    ]);
    const codes = await this.prisma.vehicle.findMany({ where: { id: { in: byVehicle.map((b) => b.vehicleId) } }, select: { id: true, code: true } });
    const codeOf = new Map(codes.map((c) => [c.id, c.code]));
    return {
      from,
      to,
      total,
      unscheduledReturns: await this.prisma.failureEvent.count({ where: { ...where, isUnscheduledReturn: true } }),
      byStatus: Object.fromEntries(byStatus.map((b) => [b.status, b._count._all])),
      topVehicles: byVehicle.map((b) => ({ code: codeOf.get(b.vehicleId) ?? b.vehicleId, count: b._count._all })),
      now: summary,
      recent: page.data.slice(0, 15).map((e) => ({ code: e.code, vehicle: e.vehicleCode, reportedAt: e.reportedAt, status: e.status, origin: e.origin, description: e.failureLabel ?? e.catalog?.description ?? e.reportedDescription ?? null, line: e.lineCode ?? null, isUnscheduledReturn: e.isUnscheduledReturn })),
    };
  }

  private async preventiveAdherence(i: Record<string, unknown>) {
    const b = await this.burndown.build({
      ...(i.mes ? { month: String(i.mes) } : {}),
      ...(i.lote ? { lot: i.lote as (typeof PREVENTIVE_BURNDOWN_LOTS)[number] } : {}),
      ...(i.pacote ? { package: String(i.pacote) } : {}),
    });
    const facts = burndownFacts(b);
    // Pacote que não existe no mês devolve tudo zerado: melhor dizer quais existem do que parecer "sem preventiva".
    return i.pacote && !b.packages.includes(String(i.pacote)) ? { ...facts, aviso: 'Pacote sem janela neste mês', pacotesDoMes: b.packages } : facts;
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
        return { w, base, sortValue: w.value, out: { ...base, mkbfKm: w.value === null ? null : Math.round(w.value), km: r ? Math.round(r.kmTraveled) : null, quebras: r?.unscheduledReturns ?? null, ...(semQuebra ? { semQuebra: true as const } : {}) } };
      }
      const perCar = w.value === null || carros === 0 ? null : round(w.value / carros, 2);
      // Menos quebra por carro é melhor: o sinal invertido põe o melhor em cima na mesma ordenação.
      return { w, base, sortValue: perCar === null ? null : -perCar, out: { ...base, quebras: w.value, quebrasPorCarro: perCar, km: r ? Math.round(r.kmTraveled) : null } };
    });
    rows.sort((a, b) => (a.sortValue === null ? 1 : 0) - (b.sortValue === null ? 1 : 0) || (b.sortValue ?? 0) - (a.sortValue ?? 0) || b.base.carros - a.base.carros);
    const first = rows[0]?.w;
    const small = rows.filter((r) => r.base.carros < RANKING_SMALL_GROUP).map((r) => r.base.grupo);
    return {
      indicador,
      por,
      ordem: indicador === 'quebras' ? 'menos quebras por carro primeiro' : 'maior valor primeiro (melhor → pior)',
      periodo: { pedido: { de, ate }, usado: first ? { de: first.used.from, ate: first.used.to } : { de, ate }, encurtado: first?.fellBack ?? false },
      frota: facets.length,
      // Grupo cujo cartão usou outro período (remessa dele chegou em outro dia) leva o próprio período.
      grupos: rows.map((r) => (first && (r.w.used.from !== first.used.from || r.w.used.to !== first.used.to) ? { ...r.out, periodoUsado: { de: r.w.used.from, ate: r.w.used.to } } : r.out)),
      ...(all.length > picked.length ? { gruposForaDaLista: all.length - picked.length } : {}),
      ...(withoutValue ? { carrosSemCadastroNaDimensao: withoutValue } : {}),
      ...(small.length ? { nota: `Grupos com menos de ${RANKING_SMALL_GROUP} carros (${small.join(', ')}): número instável, não tire conclusão forte deles.` } : {}),
      ...(indicador === 'disponibilidade' ? { metaNota: 'A meta de cada grupo (metaPct e metaHorasDiaPorCarro) segue a tecnologia dos carros dele: compare o grupo com a própria meta, não só a % entre grupos.' } : {}),
    };
  }

  private async preventives(limit: number) {
    const rows = await this.scheduling.timeline();
    const sorted = rows
      .filter((r) => r.kmToWindow !== null)
      .sort((a, b) => (a.kmToWindow as number) - (b.kmToWindow as number))
      .slice(0, limit)
      .map((r) => ({ vehicle: r.vehicleCode, technology: r.technology, currentKm: r.currentKm, nextPackage: r.nextPackageName, nextWindowKm: r.nextWindowKm, kmToWindow: r.kmToWindow, daysToWindow: r.daysToWindow, isKmDegraded: r.isKmDegraded }));
    return { total: rows.length, overdue: rows.filter((r) => (r.kmToWindow ?? 1) < 0).length, next: sorted };
  }
}

/** JSON com teto de tamanho: além dele, corta listas até caber e avisa. */
function compact(value: object): string {
  let s = JSON.stringify(value, dateReplacer);
  if (s.length <= MAX_CHARS) return s;
  const shrink = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.slice(0, Math.max(3, Math.floor(v.length / 2))).map(shrink);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, shrink(x)]));
    return v;
  };
  let cur: unknown = value;
  for (let i = 0; i < 6 && s.length > MAX_CHARS; i += 1) {
    cur = shrink(cur);
    s = JSON.stringify({ ...(cur as object), truncated: true }, dateReplacer);
  }
  return s.length > MAX_CHARS ? `${s.slice(0, MAX_CHARS)}…` : s;
}

function dateReplacer(_k: string, v: unknown): unknown {
  return v instanceof Date ? v.toISOString() : v;
}
