import { currentBrand, iaName } from '../common/brand';
import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  formatDuration,
  IA_INDICATORS_TTL_MINUTES,
  type AvailabilityImpact,
  type DashboardWidget,
  type IaImpactInput,
  type IaImpactReading,
  type IaIndicatorsInput,
  type IaIndicatorsReading,
  type IaWidgetReading,
  type IaWidgetReadingInput,
  type IaWidgetRef,
  type IaPageReading,
  type IaPageReadingName,
  type IndicatorKind,
  type MkbfImpact,
  percentShares,
  criticalityLabel,
  type WidgetKind,
  COMPARE_PAIR_SIDES,
  COMPARE_WIDGET_KINDS,
  MKBF_TECHNOLOGY_LABELS,
  mkbfTargetOfTechnology,
  WIDGET_KINDS_WITHOUT_GROUP,
  type ComparePairKey,
  type FleetGroupFilter,
  type FoundDefects,
  type MaintenanceCost,
  type IaMaintenanceCostReadingInput,
  type IaCriticalCarsReadingInput,
  formatReaisPerKm,
  formatSharePct,
  formatReaisShort,
  type IaBurndownReadingInput,
  type IaFoundDefectsReadingInput,
  type PreventiveBurndown,
} from '@app/shared';
import { WidgetsService } from '../dashboard/widgets.service';
import { ImpactService } from '../dashboard/impact.service';
import { PreventiveBurndownService } from '../dashboard/preventive-burndown.service';
import { FoundDefectsService } from '../dashboard/found-defects.service';
import { MaintenanceCostService } from '../dashboard/maintenance-cost.service';
import { CriticalCarsService } from '../dashboard/critical-cars.service';
import { criticalOut } from './tools/vehicle-scan';
import { cumulativeMkbf } from './tools/data-coverage';
import { fichaCoverage, internalNote, lateFichasPhrase, mkbfByTechnologyFacts } from './tools/common';
import { COVERAGE_RULE_SHORT } from './coverage-guard';
import { preventiveCarOut } from './tools/preventive-insight';
import { PrismaService } from '../prisma/prisma.service';
import { isManualWorkOrder } from '../common/manual-work-order';
import { MaterialsService } from '../materials/materials.service';
import { SchedulingService } from '../scheduling/scheduling.service';
import { QueueService } from '../queue/queue.service';
import { VehiclesService } from '../vehicles/vehicles.service';
import { IA_PROVIDER, describeProviderError, type IaProvider } from './ia-provider';
import { burndownFacts, fleetText } from './preventive-facts';

const TONE = z.enum(['good', 'bad', 'warn', 'info']);
const sectionSchema = z.object({
  summary: z.string().trim().min(10).max(600),
  items: z.array(z.object({ kind: z.string(), tone: TONE, title: z.string().trim().min(3).max(140), text: z.string().trim().min(3).max(400) })).min(1).max(6),
});
const cardSchema = z.object({ text: z.string().trim().min(10).max(800), tone: TONE });
const pageSchema = z.object({
  summary: z.string().trim().min(10).max(700),
  items: z.array(z.object({ tone: TONE, title: z.string().trim().min(3).max(140), text: z.string().trim().min(3).max(420) })).min(1).max(6),
});

const impactSchema = z.object({
  summary: z.string().trim().min(10).max(420),
  items: z.array(z.object({ tone: TONE, title: z.string().trim().min(3).max(110), text: z.string().trim().min(3).max(340) })).min(1).max(3),
});

const LABELS: Record<WidgetKind, string> = {
  mkbf: 'MKBF (km entre quebras)',
  breakdowns: 'Quebras',
  km: 'Km rodados',
  availability: 'Disponibilidade operacional (horas disponíveis ÷ horas exigidas: 24 h por carro e por dia menos abastecimento e manobra (30 min no diesel, 2 h 30 no elétrico), limpeza (10 min) e o tempo real de preventiva apurado no dia (hora real da OS preventiva, sem teto, ou, sem OS, o dia parado com ficha de preventiva, mesmo com outras fichas nele, limitado à duração típica de 7 h, com o resto desse dia como perda); a média de 7 h por carro no mês só entra no dia sem apuração; perde só a manutenção não programada; meta de 93% das horas exigidas, igual no diesel e no elétrico, em "target"; estimada pela operação e pelas fichas até a oficina liberar as OS no sistema)',
  fleetReady: 'Frota apta na saída (carros aptos às 4h ÷ frota em operação; estimada pela operação e pelas fichas)',
  lostTrips: 'Viagens perdidas',
  tripsDone: 'Viagens cumpridas (realizadas ÷ programadas)',
  downtime: 'Tempo parado por OS (média da quebra à liberação; MEDIDO nas OS liberadas pelo sistema ou, sem nenhuma no período, ESTIMADO pela operação e pelas fichas: o campo "metodo" diz qual; a OS avulsa não conta o carro como parado)',
  woReleased: 'OS liberadas',
  woOpened: 'OS abertas no período',
  rescues: 'Socorros',
  fieldResolution: 'Resolvidos na rua',
  triageSla: 'Prazo da triagem (mediana do registro à decisão)',
  rework: 'Retrabalho (reprovações ÷ inspeções)',
  consumptionDiesel: 'Consumo diesel (km/l)',
  consumptionEbus: 'Consumo dos elétricos (kWh/km)',
  topFailures: 'Maiores falhas',
};

/**
 * A rua nas leituras: o sistema mede chuva e trânsito por dia e cruza com dois cartões. A leitura
 * nunca nega esse registro nem atribui número à rua sem o cruzamento ter marcado o dia.
 */
export const STREET_RULE = `O sistema registra, dia a dia, a chuva (medida na região da garagem) e a lentidão do trânsito medida pela CET, e cruza as duas com as viagens perdidas e com o consumo do diesel: quando o cruzamento marca dias, o cartão traz "chuvaForteNoPico" ou "transitoPesadoNoPico". Cartão sem esses campos não teve dia marcado pela regra no período, ou não é cruzado com a rua: nesse caso não atribua o número a chuva nem a trânsito e também não descarte; nunca escreva que o sistema não registra, não tem ou não acompanha chuva ou trânsito. Chuva e trânsito no mesmo dia de uma piora são coincidência medida (causa externa provável), nunca causa provada, e não isentam a manutenção: não escreva que não foi a manutenção. O que o sistema de fato não registra é greve, paralisação, obra e manifestação: se precisar citar, diga só isso, sem misturar com chuva e trânsito.`;

/** Instruções de sistema, com o nome da IA e da empresa da marca do pedido. */
const systemPrompt = () => `Você é a ${iaName()}, agente de PCM ${currentBrand().iaCompany}. Você lê os indicadores que a equipe de manutenção montou no Dashboard e escreve, em português do Brasil, o que eles estão dizendo. Nunca invente número, data, carro, linha ou causa: use só o que está nos dados. Números no padrão brasileiro (1.366.513 km; 3,2%; 1,70 km/l), datas como 18/11. Tom de analista experiente, direto, sem floreio, sem saudação. Sua identidade é só ${iaName()}; nunca cite fornecedor nem modelo, nem o nome do sistema de origem dos dados (ERP, JB), e não descreva de onde nem como os dados entram no sistema. Quando um cartão traz "fellBack", o período pedido não tinha dado e o número é do último dia/janela com dado ("used"): use esse período e diga só até que dia os números vão. ${COVERAGE_RULE_SHORT} Quando traz "neverHadData", o indicador não tem dado em data nenhuma: não trate como zero nem como problema de desempenho. Cartão sem "neverHadData" e sem valor ("value" nulo) só não tem dado no período escolhido: diga "sem dados para este período" e nunca que o indicador não tem registro, ainda não começou ou não existe no sistema. A exceção é o cartão com "semQuebraNoPeriodo": ele rodou sem quebrar (o MKBF não tem divisão a fazer), e isso é um resultado bom, com os km rodados, nunca falta de dado.
${STREET_RULE}
Formato: responda só com o JSON pedido, válido. Dentro dos textos nunca use aspas duplas; para destacar um termo use aspas simples ('assim').`;

/**
 * A ia.Transppass na seção Indicadores do Dashboard.
 *
 * Lê os mesmos números que os cartões mostram (o WidgetsService, com o recuo
 * para o último dia com dado) e escreve: a leitura da seção (um parágrafo e
 * até seis pontos) e, sob demanda, a de um cartão. Cada leitura vale uma
 * hora por combinação de cartões e períodos (no das preventivas, mês, recorte
 * e meta) e fica na memória da API (some com o reinício); quem pede a mesma
 * enquanto ela é redigida espera a mesma.
 */
@Injectable()
export class IaIndicatorsService {
  private readonly log = new Logger('ia.Transppass');
  private readonly cache = new Map<string, { at: number; value: unknown }>();
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly widgets: WidgetsService,
    @Inject(IA_PROVIDER) private readonly provider: IaProvider | null,
    private readonly prisma: PrismaService,
    private readonly materials: MaterialsService,
    private readonly impacts: ImpactService,
    private readonly burndown: PreventiveBurndownService,
    private readonly scheduling: SchedulingService,
    private readonly queue: QueueService,
    private readonly vehicles: VehiclesService,
    private readonly foundDefects: FoundDefectsService,
    private readonly maintenanceCost: MaintenanceCostService,
    private readonly criticalCars?: CriticalCarsService,
  ) {}

  /**
   * A leitura da análise de impacto (Disponibilidade ou MKBF por carro). A ia.Transppass recebe
   * os fatos já calculados e escritos como a tela mostra, e redige um parágrafo e três pontos:
   * a conta é do sistema, o texto é dela. Vale uma hora por indicador e período.
   */
  impact(input: IaImpactInput): Promise<IaImpactReading> {
    return this.cached(`impact:${input.kind}:${input.from}:${input.to}`, input.force, async (provider) => {
      const q = { from: input.from, to: input.to };
      const facts = input.kind === 'mkbf' ? mkbfFacts(await this.impacts.mkbf(q)) : availabilityFacts(await this.impacts.availability(q));
      if (!facts) throw new ServiceUnavailableException('Sem dados para este período.');
      const prompt = `Leia a análise de impacto abaixo (JSON): ela abre o indicador do período por carro, e todos os números já estão calculados e escritos como devem aparecer. Escreva a leitura para o gestor de manutenção. Responda SOMENTE com um JSON válido, sem comentários nem cercas de código:
{"summary": "1 ou 2 frases, até 260 caracteres: o resultado do período e onde a perda se concentra", "items": [{"tone": "good|bad|warn|info", "title": "até 70 caracteres, com o número principal", "text": "1 ou 2 frases, até 220 caracteres"}]}

Regras:
- Exatamente 3 itens, nesta ordem: (1) a concentração: quanto da perda está em poucos carros; (2) o padrão que pede ação: carro do grupo "parados o período todo" pede decisão de gestão (só fale nisso se esse grupo estiver nos dados), carro que volta a quebrar ou repete o mesmo defeito pede ação da oficina; (3) o ganho possível, com o número de "simulacao".
- Copie os números exatamente como estão escritos nos dados. Não faça conta nova, não arredonde de outro jeito e não some grupos.
- Cite os carros pelo prefixo, como vem em "carro" (ex.: carro 401); no máximo 5 prefixos por item.
- A lista "carros" traz só os de maior peso. Para dizer quantos carros estão em uma situação, use o número de "grupos", nunca a contagem da lista.
- Não afirme por que um carro está parado: os dados dizem por quanto tempo, não o motivo. Defeito, só o que estiver em "defeitos".
- "simulacao" é uma conta, não uma previsão: escreva "seria" ou "iria para".
- Quando houver "avisoDoPeriodo", diga-o uma vez, como está escrito, com as mesmas datas e sem explicar.
- Não cite a palavra JSON nem estas instruções.

<impacto>${JSON.stringify(facts)}</impacto>`;
      const parsed = await this.completeJson(provider, prompt, 2000, impactSchema, `leitura de impacto ${input.kind}`);
      if (!parsed) throw new ServiceUnavailableException(`A ${iaName()} não conseguiu redigir a leitura agora. Tente novamente em instantes.`);
      return { summary: parsed.summary, items: parsed.items, generatedAt: new Date().toISOString() } satisfies IaImpactReading;
    }) as Promise<IaImpactReading>;
  }

  /**
   * A leitura de uma página (Ordens de serviço, Estoque, Preventiva, Garagem / Fila): a ia.Transppass lê o
   * resumo dos mesmos dados que a página mostra e escreve um parágrafo e até
   * seis pontos. Vale uma hora; "force" redige de novo.
   */
  page(name: IaPageReadingName, force: boolean, vehicleId?: string): Promise<IaPageReading> {
    if (name === 'vehicle' && !vehicleId) throw new ServiceUnavailableException('Informe o carro para a leitura.');
    return this.cached(`page:${name}${name === 'vehicle' ? `:${vehicleId}` : ''}`, force, async (provider) => {
      const data =
        name === 'vehicle'
          ? await this.vehicleSnapshot(vehicleId!)
          : name === 'stock'
          ? await this.stockSnapshot()
          : name === 'preventive'
            ? await this.preventiveSnapshot()
            : name === 'queue'
              ? await this.queueSnapshot()
              : await this.workOrdersSnapshot();
      const subject =
        name === 'vehicle'
          ? `o carro ${(data as { carro: { prefixo: string } }).carro.prefixo} (os últimos 30 dias contra a frota, as fichas de manutenção dos últimos 90 dias, a situação da preventiva e a OS que está com ele)`
          : name === 'stock'
          ? 'o almoxarifado (saldo de estoque, reposição, solicitações da oficina, ferramentas, reserva de componentes e consumo de peças)'
          : name === 'preventive'
            ? 'a preventiva (carros na tolerância do plano, vencidas, carros parados que dá para fazer a preventiva junto, paradas programadas, kits e a aderência do mês)'
            : name === 'queue'
              ? 'a garagem agora (a Fila da garagem, na ordem de entrada; os carros em atendimento; falhas de segurança; esperas e previsões; preventivas que dá para encaixar na OS que já está com o carro; peças em falta que seguram carro)'
              : 'as ordens de serviço (as abertas agora no sistema e o histórico de fichas e OS da manutenção)';
      const prompt = `Leia o resumo abaixo (JSON) sobre ${subject} e escreva a leitura da página para a equipe de manutenção. Responda SOMENTE com um JSON válido, sem comentários nem cercas de código:
{"summary": "1 ou 2 frases: o que mais importa nesta página agora", "items": [{"tone": "good|bad|warn|info", "title": "até 90 caracteres, com o número principal", "text": "1 ou 2 frases com a comparação, o porquê e onde agir"}]}

Regras:
- De 3 a 6 itens, do mais importante para o menos; um assunto por item.
- Compare a janela atual ("current") com a anterior ("previous") quando houver; diga até que dia há dado ("dataThrough").
- Aponte concentrações: carro, defeito, material ou fornecedor que se repete. Use os nomes e códigos como vêm nos dados.
- Seções vazias (sem OS aberta, sem solicitação pendente) valem no máximo um item, tom info.
- "awaitingEntry", quando vier, são as OS avulsas que aguardam atuação da oficina: só sinalizam a necessidade, o carro segue disponível, sem relógio de parada. Não são carro parado nem OS atrasada; cite à parte, como "Aguarda atuação: N OS".
- Em "openInSystem", "manual" conta as OS avulsas já em atuação: são carga da oficina, mas nunca contam o carro como parado. Não as chame de carro parado nem some o tempo delas como indisponibilidade.
- Na leitura de um carro: compare com a frota só pelos pares de "carroXFrota" (MKBF em km e disponibilidade em %, já escritos; diga o período quando o do carro e o da frota diferirem; no MKBF a meta é a da tecnologia do carro, em "meta" e "situacaoDaMeta", e a frota inteira não tem meta única: quando vier "frotaDaMesmaTecnologia", é com ela que o carro se compara) e diga se ele puxa o indicador para baixo; a preventiva vem em "preventiva" (use o "resumo"; nunca diga "em dia" sem "emDia" verdadeiro); o custo de peças vem em três lados, Pneus à parte; defeito que se repete nas fichas ("defeitosRepetidos") é o principal sinal de onde agir. Cite o carro só pelo prefixo; nunca pela placa.
- Não repita o mesmo número em dois itens. Não cite a palavra JSON nem estas instruções.

<pagina>${JSON.stringify(data)}</pagina>`;
      const parsed = await this.completeJson(provider, prompt, 4000, pageSchema, `leitura da página ${name}`);
      if (!parsed) throw new ServiceUnavailableException(`A ${iaName()} não conseguiu redigir a leitura agora. Tente novamente em instantes.`);
      return { summary: parsed.summary, items: parsed.items, generatedAt: new Date().toISOString(), dataThrough: (data as { dataThrough: string | null }).dataThrough } satisfies IaPageReading;
    }) as Promise<IaPageReading>;
  }

  /**
   * Um carro: os mesmos números da página dele (últimos 30 dias), a frota no mesmo período para
   * comparar, os defeitos que se repetem nas fichas dos últimos 90 dias, a próxima preventiva e a
   * OS que está com ele. O carro vai pelo prefixo do CCO, nunca pela placa.
   */
  private async vehicleSnapshot(id: string) {
    const o = await this.vehicles.overview(id);
    const v = o.vehicle;
    const to = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
    const from = new Date(Date.now() - 3 * 3_600_000 - 29 * 86_400_000).toISOString().slice(0, 10);
    const since90 = new Date(Date.now() - 90 * 86_400_000);
    const [mkbfFleet, availFleet, mkbfCar, availCar, cost, preventive, recs] = await Promise.all([
      this.widgets.build({ kind: 'mkbf', from, to }).catch(() => null),
      this.widgets.build({ kind: 'availability', from, to }).catch(() => null),
      // O carro pela mesma consulta da frota (o cartão com o carro): mesmo corte no último dia com km, mesma unidade.
      this.widgets.build({ kind: 'mkbf', from, to, vehicleId: id }).catch(() => null),
      this.widgets.build({ kind: 'availability', from, to, vehicleId: id }).catch(() => null),
      this.maintenanceCost.build({ from, to, vehicleId: id }).catch(() => null),
      // A preventiva pela conta do cartão: "próxima em X km" não vê a janela que ficou sem serviço.
      (preventiveCarOut({ prisma: this.prisma, burndown: this.burndown }, { carro: v.ccoPrefix ?? v.code }) as Promise<Record<string, unknown>>).catch(() => null),
      this.prisma.maintenanceRecord.findMany({ where: { vehicleId: id, openedAt: { gte: since90 } }, select: { kind: true, foundText: true, allegedText: true, openedAt: true } }),
    ]);
    const byDefect = new Map<string, { n: number; quebras: number; ultima: string }>();
    for (const r of recs) {
      const k = (r.foundText || r.allegedText || '').trim();
      if (!k) continue;
      const cur = byDefect.get(k) ?? { n: 0, quebras: 0, ultima: '' };
      cur.n += 1;
      if (['A', 'S', 'T'].includes(r.kind)) cur.quebras += 1;
      const d = r.openedAt.toISOString().slice(0, 10);
      if (d > cur.ultima) cur.ultima = d;
      byDefect.set(k, cur);
    }
    const kinds = recs.reduce<Record<string, number>>((a, r) => ({ ...a, [r.kind]: (a[r.kind] ?? 0) + 1 }), {});
    const lastKm = o.kmByDay.filter((d) => d.km > 0).map((d) => d.date).sort().pop() ?? null;
    return {
      dataThrough: lastKm,
      carro: { prefixo: v.ccoPrefix ?? v.code, modelo: [v.manufacturer, v.model].filter(Boolean).join(' ') || null, tecnologia: v.technology, kmAtual: v.currentKm, mediaKmDia: o.avgDailyKm, situacao: v.status },
      ultimos30: { kmRodados: o.last30.kmTraveled, quebras: o.last30.returns, os: o.last30.workOrders, horasIndisponiveis: o.last30.downtimeHours, fichas: o.recordsLast30 },
      // Carro e frota pela mesma consulta, já escritos em km e em %, cada um com o período de fato usado.
      carroXFrota: {
        mkbf: {
          carro: mkbfCar ? (mkbfCar.value === null ? (mkbfCar.detail ?? 'sem dados para este período') : `${int(mkbfCar.value)} km`) : null,
          frota: mkbfFleet?.value != null ? `${int(mkbfFleet.value)} km` : null,
          // A meta é a da tecnologia do carro; a frota inteira não tem meta única.
          ...mkbfCarTargetFacts(mkbfCar, mkbfFleet, v.technology),
          periodoDoCarro: mkbfCar?.used ?? null,
          periodoDaFrota: mkbfFleet?.used ?? null,
        },
        disponibilidade: {
          carro: availCar?.value != null ? pctShort(availCar.value) : null,
          frota: availFleet?.value != null ? pctShort(availFleet.value) : null,
          meta: availCar?.target != null ? pctShort(availCar.target) : null,
          periodoDoCarro: availCar?.used ?? null,
          periodoDaFrota: availFleet?.used ?? null,
        },
        regra: 'Mesma conta dos cartões para os dois lados. Se os períodos usados diferirem, diga os dois; não compare com outro número do carro.',
      },
      custoPecas30: cost ? { preventiva: formatReaisShort(cost.preventive.cost), pneus: formatReaisShort(cost.onCondition.cost), corretiva: formatReaisShort(cost.corrective.cost), total: formatReaisShort(cost.total), regra: 'Só peças, nos três lados do cartão Custo de manutenção; Pneus sempre à parte.' } : null,
      fichas90: { total: recs.length, porTipo: kinds, quebrasAST: (kinds.A ?? 0) + (kinds.S ?? 0) + (kinds.T ?? 0) },
      defeitosRepetidos: [...byDefect.entries()].filter(([, x]) => x.n >= 2).sort((a, b) => b[1].n - a[1].n).slice(0, 6).map(([defeito, x]) => ({ defeito, fichas: x.n, quebras: x.quebras, ultima: x.ultima })),
      ultimasOcorrencias: o.recentEvents.slice(0, 6).map((e) => ({ quando: e.reportedAt.slice(0, 10), descricao: e.description.slice(0, 120), retornoNaoProgramado: e.isUnscheduledReturn })),
      preventiva:
        preventive && preventive.encontrado === true
          ? { situacao: preventive.situacao, emDia: preventive.emDia, resumo: preventive.resumo, regra: 'Conta do cartão das preventivas e da lista Preventivas na tolerância. Use "resumo"; não diga "em dia" se "emDia" não for true.' }
          : null,
      osComOCarro: o.openWorkOrder ? { codigo: o.openWorkOrder.code, etapa: o.openWorkOrder.stage.label, desde: o.openWorkOrder.openedAt.slice(0, 10), bacalhau: o.openWorkOrder.bacalhau ?? false } : null,
      osAguardandoAtuacao: o.awaitingEntryWorkOrders.length,
      linhas30: o.lines30.slice(0, 5).map((l) => ({ linha: l.line, dias: l.days })),
    };
  }

  /**
   * Garagem / Fila: a fila para a valeta na ordem de entrada, os carros em
   * atendimento, as esperas, as preventivas que dá para encaixar e as peças em
   * falta que seguram carro. Os carros vão pelo prefixo do CCO.
   */
  private async queueSnapshot() {
    const now = new Date();
    const [rows, range, waitingParts] = await Promise.all([
      this.queue.list({ includeFinished: false }),
      this.burndown.range(now),
      this.prisma.materialRequest.findMany({
        where: { status: 'WAITING_PART', blocksTask: true, workOrder: { status: { notIn: ['RELEASED', 'CANCELLED'] } } },
        select: {
          material: { select: { code: true, description: true } },
          partWaiting: { select: { expectedAt: true } },
          workOrder: { select: { code: true, vehicle: { select: { code: true, ccoPrefix: true } } } },
        },
      }),
    ]);
    const prefixes = new Map(
      (await this.prisma.vehicle.findMany({ where: { id: { in: rows.map((r) => r.vehicleId) } }, select: { id: true, ccoPrefix: true } })).map((v) => [v.id, v.ccoPrefix]),
    );
    const car = (r: { vehicleId: string; vehicleCode: string }) => prefixes.get(r.vehicleId) ?? r.vehicleCode;
    const line = (r: (typeof rows)[number]) => ({
      car: car(r),
      workOrder: r.workOrderCode,
      type: r.workOrderType === 'PREVENTIVE' ? 'Preventiva' : r.workOrderType === 'CORRECTIVE' ? 'Corretiva' : r.workOrderType === 'CLEANING' ? 'Limpeza' : null,
      criticality: criticalityLabel(r.criticality),
      safety: r.isSafety,
      failure: r.failureDescription,
      waiting: formatDuration(r.waitingHours * 60),
      forecast: r.estimatedCompletionAt,
    });
    const waiting = rows.filter((r) => r.status === 'WAITING').sort((a, b) => a.position - b.position);
    const inService = rows.filter((r) => r.status === 'IN_SERVICE');
    const hours = waiting.map((r) => r.waitingHours);
    return {
      dataThrough: range.asOf,
      queueForPit: { count: waiting.length, inOrder: waiting.map((r) => ({ position: r.position, ...line(r) })) },
      inService: { count: inService.length, cars: inService.map(line) },
      safetyWaiting: waiting.filter((r) => r.isSafety).length,
      safetyInService: inService.filter((r) => r.isSafety).length,
      waitTime: { longest: hours.length ? formatDuration(Math.max(...hours) * 60) : null, average: hours.length ? formatDuration((hours.reduce((t, h) => t + h, 0) / hours.length) * 60) : null },
      preventivesToFit: range.items
        .filter((it) => it.seizeInto)
        .map((it) => ({ car: it.ccoPrefix ?? it.vehicleCode, package: it.packageName, band: it.band, workOrder: it.seizeInto!.code, steps: it.scope.tasks, minutes: it.scope.minutes })),
      partsMissing: waitingParts.map((p) => ({
        car: p.workOrder?.vehicle.ccoPrefix ?? p.workOrder?.vehicle.code ?? null,
        workOrder: p.workOrder?.code ?? null,
        material: `${p.material.code} — ${p.material.description}`,
        expected: p.partWaiting?.expectedAt ?? null,
        overdue: !!p.partWaiting && p.partWaiting.expectedAt < now,
      })),
    };
  }

  /**
   * Preventiva: a tolerância de hoje (com as vencidas e os carros parados que dá
   * para fazer junto), a linha do tempo, as paradas programadas, os kits e o
   * burndown do mês. Os carros vão pelo prefixo do CCO, como a garagem fala.
   */
  private async preventiveSnapshot() {
    const now = new Date();
    const [range, timeline, stops, kits, month] = await Promise.all([
      this.burndown.range(now),
      this.scheduling.timeline(now),
      this.scheduling.list({ upcoming: true }),
      this.scheduling.kits(now),
      this.burndown.build({}, now),
    ]);
    const car = (it: { ccoPrefix: string | null; vehicleCode: string }) => it.ccoPrefix ?? it.vehicleCode;
    const overdue = range.items.filter((it) => it.band === 'overdue').sort((a, b) => a.kmToLimit - b.kmToLimit);
    const byPackage = new Map<string, number>();
    for (const it of overdue) byPackage.set(it.packageName, (byPackage.get(it.packageName) ?? 0) + 1);
    const count = <T extends string>(list: T[]) => list.reduce<Record<string, number>>((acc, k) => ({ ...acc, [k]: (acc[k] ?? 0) + 1 }), {});
    return {
      dataThrough: range.asOf,
      tolerance: {
        counts: range.counts,
        worstOverdue: overdue.slice(0, 8).map((it) => ({ car: car(it), package: it.packageName, kmBeyondLimit: -it.kmToLimit, stopScheduled: it.schedule?.status ?? null })),
        overdueByPackage: [...byPackage.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([pkg, n]) => ({ package: pkg, cars: n })),
        joinNow: range.items
          .filter((it) => it.seizeInto)
          .map((it) => ({ car: car(it), package: it.packageName, band: it.band, workOrder: it.seizeInto!.code, steps: it.scope.tasks, minutes: it.scope.minutes })),
        staleKm: range.counts.stale,
      },
      timeline: {
        cars: timeline.length,
        windowOverdue: timeline.filter((r) => r.alert === 'overdue').length,
        dueWithin1000km: timeline.filter((r) => r.alert === 'due-soon').length,
        arrivingIn7Days: timeline.filter((r) => r.daysToWindow !== null && r.daysToWindow >= 0 && r.daysToWindow <= 7).length,
        degradedOdometer: timeline.filter((r) => r.isKmDegraded).length,
      },
      stops: {
        byStatus: count(stops.map((s) => s.status)),
        // Em execução o carro já saiu da escala ("Encaixar preventiva" incluso): kit e equipe não travam mais.
        withoutKit: stops.filter((s) => s.status !== 'IN_EXECUTION' && !s.kitReady).length,
        withoutTeam: stops.filter((s) => s.status !== 'IN_EXECUTION' && !s.teamReserved).length,
      },
      kits: { pending: kits.filter((k) => k.status === 'PENDING').length, late: kits.filter((k) => k.isLate).length, dueToday: kits.filter((k) => k.isDueToday).length },
      month: {
        month: month.month,
        planned: month.kpis.planned,
        executed: month.kpis.executed,
        executedLate: month.kpis.executedLate,
        overdue: month.kpis.overdue,
        adherenceToDate: month.kpis.adherenceToDate,
        carried: month.kpis.carried,
      },
    };
  }

  /** Ordens de serviço: as abertas agora e o histórico (fichas importadas + OS do sistema) em janelas de 30 dias. */
  private async workOrdersSnapshot() {
    const now = new Date();
    const rows = await this.prisma.workOrder.findMany({
      // OS ligada (limpeza/preventiva encaixada) segue a de origem: fora da contagem.
      where: { status: { notIn: ['RELEASED', 'CANCELLED'] }, type: { not: 'CLEANING' }, originWorkOrderId: null },
      select: { code: true, status: true, openedAt: true, estimatedCompletionAt: true, type: true, signalledAt: true, eventId: true, vehicle: { select: { code: true, ccoPrefix: true } } },
      orderBy: { openedAt: 'asc' },
    });
    // A OS que aguarda entrada só sinaliza: vai em linha própria, fora das abertas, das atrasadas e das mais antigas.
    const open = rows.filter((o) => o.status !== 'AWAITING_ENTRY');
    const awaiting = rows.filter((o) => o.status === 'AWAITING_ENTRY');
    const last = await this.prisma.maintenanceRecord.findFirst({ orderBy: { openedAt: 'desc' }, select: { openedAt: true } });
    const end = last?.openedAt ?? now;
    const curFrom = new Date(end.getTime() - 30 * DAY);
    const prevFrom = new Date(curFrom.getTime() - 30 * DAY);
    const window = async (from: Date, to: Date) => {
      const where = { openedAt: { gt: from, lte: to } };
      const [total, byKind, alleged, found, cars, preventive, parts] = await Promise.all([
        this.prisma.maintenanceRecord.count({ where }),
        this.prisma.maintenanceRecord.groupBy({ by: ['kind', 'kindLabel'], where, _count: { _all: true } }),
        this.prisma.maintenanceRecord.groupBy({ by: ['allegedText'], where: { ...where, kind: { in: ['A', 'S', 'T'] }, allegedText: { not: null } }, _count: { _all: true }, orderBy: { _count: { allegedText: 'desc' } }, take: 6 }),
        this.prisma.maintenanceRecord.groupBy({ by: ['foundText'], where: { ...where, foundText: { not: null } }, _count: { _all: true }, orderBy: { _count: { foundText: 'desc' } }, take: 6 }),
        this.prisma.maintenanceRecord.groupBy({ by: ['vehicleId'], where: { ...where, kind: { in: ['A', 'S', 'T'] } }, _count: { _all: true }, orderBy: { _count: { vehicleId: 'desc' } }, take: 5 }),
        this.prisma.maintenanceRecord.count({ where: { ...where, isPreventive: true } }),
        this.prisma.maintenanceRecordMaterial.aggregate({ where: { appliedAt: { gt: from, lte: to } }, _sum: { totalCost: true } }),
      ]);
      const codes = new Map((await this.prisma.vehicle.findMany({ where: { id: { in: cars.map((c) => c.vehicleId) } }, select: { id: true, code: true, ccoPrefix: true } })).map((v) => [v.id, v.ccoPrefix ?? v.code]));
      return {
        from: iso(from),
        to: iso(to),
        records: total,
        breakdownsAST: byKind.filter((k) => ['A', 'S', 'T'].includes(k.kind)).reduce((a, k) => a + k._count._all, 0),
        preventive,
        byKind: byKind.map((k) => ({ kind: k.kind, label: k.kindLabel, n: k._count._all })).sort((a, b) => b.n - a.n).slice(0, 8),
        topAllegedInBreakdowns: alleged.map((a) => ({ defect: a.allegedText, n: a._count._all })),
        topFound: found.map((f) => ({ found: f.foundText, n: f._count._all })),
        carsWithMostBreakdowns: cars.map((c) => ({ car: codes.get(c.vehicleId) ?? '?', breakdowns: c._count._all })),
        partsCostBRL: Math.round(Number(parts._sum.totalCost ?? 0)),
      };
    };
    const [current, previous] = await Promise.all([window(curFrom, end), window(prevFrom, curFrom)]);
    return {
      now: now.toISOString(),
      dataThrough: last ? iso(last.openedAt) : null,
      openInSystem: {
        total: open.length,
        byStatus: Object.entries(open.reduce<Record<string, number>>((a, o) => ({ ...a, [o.status]: (a[o.status] ?? 0) + 1 }), {})).map(([status, n]) => ({ status, n })),
        overdue: open.filter((o) => o.estimatedCompletionAt && o.estimatedCompletionAt < now).length,
        manual: open.filter((o) => isManualWorkOrder(o)).length,
        oldest: open.slice(0, 5).map((o) => ({ os: o.code, car: o.vehicle.ccoPrefix ?? o.vehicle.code, status: o.status, manual: isManualWorkOrder(o), openFor: formatDuration((now.getTime() - o.openedAt.getTime()) / 60_000) })),
      },
      awaitingEntry: {
        total: awaiting.length,
        oldest: awaiting.slice(0, 5).map((o) => ({ os: o.code, car: o.vehicle.ccoPrefix ?? o.vehicle.code, daysWaiting: Math.floor((now.getTime() - o.openedAt.getTime()) / DAY) })),
      },
      history: { current, previous },
    };
  }

  /** Estoque: reposição, solicitações, ferramentas, pool e o consumo de peças em janelas de 30 dias. */
  private async stockSnapshot() {
    const now = new Date();
    const [kanban, tools, pool, requests] = await Promise.all([
      this.materials.listKanban(),
      this.materials.listTools(),
      this.materials.listPool(),
      this.prisma.materialRequest.findMany({
        // O pedido de peça do kit da preventiva (sem OS e sem falha) fica de fora, como na fila do Almoxarifado: não é pedido "sem carro".
        where: { status: { in: ['REQUESTED', 'SEPARATED', 'WAITING_PART'] }, NOT: { workOrderId: null, eventId: null } },
        select: { status: true, requestedAt: true, quantity: true, material: { select: { code: true, description: true } }, workOrder: { select: { code: true, vehicle: { select: { code: true, ccoPrefix: true } } } }, event: { select: { code: true, vehicle: { select: { code: true, ccoPrefix: true } } } } },
        orderBy: { requestedAt: 'asc' },
      }),
    ]);
    const last = await this.prisma.maintenanceRecordMaterial.findFirst({ orderBy: { appliedAt: 'desc' }, select: { appliedAt: true } });
    const end = last?.appliedAt ?? now;
    const curFrom = new Date(end.getTime() - 30 * DAY);
    const prevFrom = new Date(curFrom.getTime() - 30 * DAY);
    const window = async (from: Date, to: Date) => {
      const where = { appliedAt: { gt: from, lte: to } };
      const [sum, mats, classes, cars] = await Promise.all([
        this.prisma.maintenanceRecordMaterial.aggregate({ where, _sum: { totalCost: true }, _count: { _all: true } }),
        this.prisma.maintenanceRecordMaterial.groupBy({ by: ['materialCode', 'description'], where, _sum: { totalCost: true, quantity: true }, orderBy: { _sum: { totalCost: 'desc' } }, take: 8 }),
        this.prisma.maintenanceRecordMaterial.groupBy({ by: ['className'], where, _sum: { totalCost: true }, orderBy: { _sum: { totalCost: 'desc' } }, take: 5 }),
        this.prisma.maintenanceRecordMaterial.groupBy({ by: ['vehicleId'], where: { ...where, vehicleId: { not: null } }, _sum: { totalCost: true }, orderBy: { _sum: { totalCost: 'desc' } }, take: 5 }),
      ]);
      const codes = new Map((await this.prisma.vehicle.findMany({ where: { id: { in: cars.map((c) => c.vehicleId as string) } }, select: { id: true, code: true, ccoPrefix: true } })).map((v) => [v.id, v.ccoPrefix ?? v.code]));
      return {
        from: iso(from),
        to: iso(to),
        partsApplied: sum._count._all,
        costBRL: Math.round(Number(sum._sum.totalCost ?? 0)),
        topMaterialsByCost: mats.map((m) => ({ code: m.materialCode, material: m.description, qty: Math.round(Number(m._sum.quantity ?? 0)), costBRL: Math.round(Number(m._sum.totalCost ?? 0)) })),
        topClassesByCost: classes.map((k) => ({ class: k.className, costBRL: Math.round(Number(k._sum.totalCost ?? 0)) })),
        carsWithMostPartsCost: cars.map((k) => ({ car: codes.get(k.vehicleId as string) ?? '?', costBRL: Math.round(Number(k._sum.totalCost ?? 0)) })),
      };
    };
    const [current, previous] = await Promise.all([window(curFrom, end), window(prevFrom, curFrom)]);
    const soon = new Date(now.getTime() + 30 * DAY);
    return {
      now: now.toISOString(),
      dataThrough: last ? iso(last.appliedAt) : null,
      reorder: {
        itemsAtOrBelowPoint: kanban.length,
        outOfStock: kanban.filter((k) => k.stockQty <= 0).length,
        note: 'O sistema não registra pedido de compra ao fornecedor; bayRequestsWaiting conta solicitações da oficina e da triagem (PCM) que esperam o material, não compras.',
        withBayRequestsWaiting: kanban.filter((k) => k.pendingRequests > 0).length,
        mostCritical: [...kanban].sort((a, b) => a.stockQty / Math.max(1, a.reorderPoint) - b.stockQty / Math.max(1, b.reorderPoint)).slice(0, 8).map((k) => ({ code: k.code, material: k.description, stock: k.stockQty, reorderPoint: k.reorderPoint, supplier: k.supplierName, supplierSlaDays: k.supplierSlaDays, abc: k.abcClass, bayRequestsWaiting: k.pendingRequests })),
      },
      requestsFromBays: {
        pending: requests.length,
        byStatus: Object.entries(requests.reduce<Record<string, number>>((a, r) => ({ ...a, [r.status]: (a[r.status] ?? 0) + 1 }), {})).map(([status, n]) => ({ status, n })),
        // Pedido da triagem sem OS: carro ainda na rua (não conta como parado), referência é a falha.
        oldest: requests.slice(0, 5).map((r) => {
          const vehicle = r.workOrder?.vehicle ?? r.event?.vehicle;
          return { material: `${r.material.code} ${r.material.description}`, os: r.workOrder?.code ?? null, failure: !r.workOrder ? (r.event?.code ?? null) : null, car: vehicle?.ccoPrefix ?? vehicle?.code ?? null, waitingFor: formatDuration((now.getTime() - r.requestedAt.getTime()) / 60_000), status: r.status };
        }),
      },
      tools: {
        total: tools.length,
        calibrationExpired: tools.filter((t) => t.isCalibrationExpired).length,
        calibrationDueIn30Days: tools.filter((t) => !t.isCalibrationExpired && t.calibrationDueAt && new Date(t.calibrationDueAt) < soon).length,
        insufficient: tools.filter((t) => t.availableQty < t.requiredQty).map((t) => ({ code: t.code, tool: t.description, available: t.availableQty, required: t.requiredQty })).slice(0, 5),
      },
      rotatingPool: Object.entries(pool.reduce<Record<string, number>>((a, p) => ({ ...a, [p.status]: (a[p.status] ?? 0) + 1 }), {})).map(([status, n]) => ({ status, n })),
      partsConsumption: { current, previous },
    };
  }

  async section(input: IaIndicatorsInput): Promise<IaIndicatorsReading> {
    const refs = dedupe(input.widgets);
    // O burndown das preventivas tem endpoint próprio: entra pelo mês e pelo recorte (lote, pacote) que o cartão
    // mostra, e a leitura muda com eles e com a meta, que decide a situação. O pacote é texto livre: fecha a chave.
    const cut = input.preventiveBurndown ?? null;
    // O recorte da frota entra na chave já validado (listas), na forma em que o cartão o pediu.
    const fleet = cut ? createHash('sha1').update(JSON.stringify([cut.lots, cut.technologies, cut.classes, cut.makeModels])).digest('hex').slice(0, 12) : '';
    const key = `section:${hash(refs)}${cut ? `:pb:${cut.fromMonth ?? ''}:${cut.month}:${cut.lot ?? ''}:${fleet}:${await this.burndown.goal()}:${cut.package ?? ''}` : ''}`;
    return this.cached(key, input.force, async (provider) => {
      // Cada cartão como a leitura dele o lê: a frota, o recorte, o carro ou os dois lados do Comparar.
      const [cards, b] = await Promise.all([Promise.all(refs.map((r) => this.sectionCard(r))), cut ? this.burndown.build(cut) : null]);
      // Pacote sem janela neste mês: o cartão volta para todos os pacotes, e a leitura é a de todos, como ele mostra.
      if (b && cut?.package && !b.packages.includes(cut.package)) return this.section({ ...input, preventiveBurndown: { ...cut, package: undefined } });
      // Os mesmos fatos que a ferramenta do agente devolve.
      const pb = b ? { kind: 'preventiveBurndown' as const, ...burndownFacts(b), ...(b.range ? { periodoDeVariosMeses: `${monthShort(b.fromMonth)} a ${monthShort(b.month)}` } : {}) } : null;
      const data = pb ? [...cards, pb] : cards;
      // Com um ou dois cartões na tela (só o burndown, por exemplo) não há três assuntos para pedir.
      const count = data.length < 3 ? 'Um item por cartão, do mais importante para o menos.' : 'De 3 a 6 itens, do mais importante para o menos.';
      const pbRule = pb
        ? `
- O cartão "preventiveBurndown" é o plano de preventivas por km do mês e não tem "previous": "planejadas" são as janelas que vencem no mês; "aderenciaAteHoje" = executadas ÷ janelas que já venceram (em mês fechado vem "aderencia", do mês inteiro). Compare com "meta" e siga "situacaoDaMeta": na meta = good, perto da meta = warn, abaixo da meta = bad. "atrasadas" são as janelas com o gatilho alcançado e sem serviço, como o cartão mostra: escreva 'atrasadas', nunca 'vencidas' ('Vencida' é só a faixa da lista Preventivas na tolerância; as janelas que já venceram no mês vêm em "jaVenceram"). "herdadas" venceram antes do período e ficam fora da aderência: cite à parte, sem somar, como vem em "herdadas.texto" (ex.: "em dezembro, 74 seguem em aberto das 121 herdadas"; no período de vários meses o texto já diz o período). Com "periodoDeVariosMeses", os números somam os meses do período: diga o período como vem nele. Para a tendência use "evolucao". Carro, só os de "carrosMaisAlemDoLimite", pelo número em "carro"; não invente número nem carro. Em "pioresPacotes", quando vier "jaVenceram", a aderência do pacote é "executadasDasQueJaVenceram" ÷ "jaVenceram", não sobre as planejadas.${
            pb.recorte
              ? `
- O cartão "preventiveBurndown" está com recorte na tela ("recorte": o lote, a parte da frota em "frota" e/ou o pacote escolhidos): os números dele valem só para esse recorte. Diga no título do item de que parte da frota e/ou pacote eles são, com o que vem em "recorte", e não os apresente como da frota toda. "lotes" e "pioresPacotes" seguem sendo do mês inteiro, de todos os lotes e pacotes.`
              : ''
          }`
        : '';
      const prompt = `Leia os cartões de indicadores abaixo (JSON, um por cartão, cada um com o seu período) e escreva a leitura da seção. Responda SOMENTE com um JSON válido, sem comentários nem cercas de código:
{"summary": "1 ou 2 frases: o quadro geral, o que mais importa", "items": [{"kind": "o kind do cartão", "tone": "good|bad|warn|info", "title": "até 90 caracteres, com o número principal", "text": "1 ou 2 frases com a comparação e o porquê"}]}

Regras:
- ${count} Um item por cartão relevante; pule cartões sem nada a dizer.
- Use a variação contra o período anterior ("previous") e a série para apontar picos, quedas e o dia atípico.
- Cartões com "neverHadData" (sem dado em data nenhuma): no máximo um item, tom info, juntando todos, dizendo que começam a contar quando o sistema for usado (OS liberada, triagem, inspeção).
- Cartão sem "neverHadData" e com "value" nulo: no período escolhido não há dados; diga só isso (sem dados para este período), nunca que o indicador não tem registro no sistema. Exceção: com "semQuebraNoPeriodo", rodou sem quebrar (diga os km rodados, tom good).
- Cartão com "fichasAtrasadas": não diga que melhorou nem que rodou sem quebrar, e o tom não é good; ao leitor, só a frase de "fraseParaOUsuario" (até que dia vão o km e as fichas de quebra, e que o número ainda pode mudar), sem explicar mais nada.
- "scope" diz de quem é o número (frota inteira, recorte da frota ou carro pelo prefixo): diga no título do item quando não for a frota inteira; nunca apresente o número de um recorte ou de um carro como o da frota. Quando vier "noCartao", copie os números como estão escritos nele.
- Cartão com "modo" está no modo Comparar: leia os dois lados ("lados"), começando por "comparacaoNoCartao", com os números exatamente como estão escritos; diga o recorte quando vier "recorteNosDoisLados". Cartão com "fixo" não compara (o recorte fixa um lado): no máximo um item info, ou pule.
- "tone": good quando melhorou de verdade, bad quando piorou, warn para atenção, info para contexto. Lembre "higherIsBetter". Cartão com "situacaoDaMeta" abaixo da meta nunca é good: melhorando é warn, sem melhora é bad.
- Cartão com "metaPorTecnologia" (MKBF de frota ou recorte com diesel e elétrico): não existe meta única para o número do cartão. Diga o MKBF do diesel e o do elétrico, cada um contra a meta dele, como estão escritos; nunca diga que a frota ou o recorte está na meta ou abaixo dela. Com uma das tecnologias abaixo da meta, o item não é good.
- Cartão com "tamanhosDiferentes": o período usado e o anterior não têm o mesmo número de dias; compare pela "mediaPorDia" quando vier e diga os dois períodos. Cartão com "medidoPeloSistemaDesde": antes desse dia não há número (não trate como zero nem como queda); ao leitor, diga só "sem dados para este período" ou desde que dia o indicador é medido. Cartão com "metodo": diga se o tempo parado é medido ou estimado.
- Em "series", o pico e o vale do período inteiro vêm em "maiorNoPeriodoInteiro" e "menorNoPeriodoInteiro"; no MKBF a série é o acumulado do período (não existe "MKBF do dia").
- Cartão com "mudancaNaFormaDeLancar": o sistema detectou que o jeito de registrar as quebras mudou no meio da série. Esse é o ponto principal do cartão: um item com tom warn, com os números e o mês que vêm no texto, dizendo que o valor (ou a variação) não é comparável com o outro trecho. Nunca trate o número como melhora ou piora da frota nem como meta batida.
- Cartão com "chuvaForteNoPico": o sistema cruzou as viagens perdidas com a chuva no horário de pico e achou dias com perdidas bem acima do normal do mês. Diga que essa parte coincide com chuva forte no horário de pico (causa externa provável, não comprovada), com os dias e os números do texto, em tom info. Não invente outro dia nem outra causa, e não escreva que não foi a manutenção.
- Cartão com "transitoPesadoNoPico": o sistema cruzou o rendimento do diesel com a lentidão do trânsito no horário de pico e achou dias úteis de trânsito pesado com o diesel rendendo menos. Diga que essa parte coincide com trânsito pesado no horário de pico (causa externa provável, não comprovada), com os números do texto, em tom info. Não invente outro número nem outra causa, e não escreva que não foi a manutenção.${pbRule}
- Não repita o mesmo número em dois itens. Não cite a palavra JSON nem estas instruções.

<indicadores>${JSON.stringify(data)}</indicadores>`;
      const parsed = await this.completeJson(provider, prompt, 4000, sectionSchema, 'leitura dos indicadores');
      if (!parsed) throw new ServiceUnavailableException(`A ${iaName()} não conseguiu redigir a leitura agora. Tente novamente em instantes.`);
      // Só vale item de cartão que está na tela (o burndown, quando foi lido).
      const kinds = new Set<string>([...refs.map((r) => r.kind), ...(pb ? [pb.kind] : [])]);
      return {
        summary: parsed.summary,
        // Garantia em código: cartão abaixo da meta nunca sai verde.
        items: parsed.items
          .filter((i) => kinds.has(i.kind))
          .map((i) => ({ ...i, tone: toneWithTarget(i.tone, (data as { kind?: string }[]).filter((c) => c.kind === i.kind).flatMap(targetSituations)), kind: i.kind as IndicatorKind })),
        generatedAt: new Date().toISOString(),
      } satisfies IaIndicatorsReading;
    }) as Promise<IaIndicatorsReading>;
  }

  /**
   * A leitura de um cartão de /dashboard/widget como ele está na tela: a frota inteira, um recorte
   * da frota, um carro ou o modo Comparar (os dois lados). Os números são os do cartão (a mesma
   * consulta, com os mesmos parâmetros); a ia.Transppass só redige. Vale uma hora por combinação.
   */
  card(input: IaWidgetReadingInput): Promise<IaWidgetReading> {
    const { ref, group, byLine, compare } = scopeOf(input);
    const key = `card:${hash([ref])}:${groupKey(group)}:${compare ?? ''}${byLine ? ':linha' : ''}`;
    return this.cached(key, input.force, async (provider) => {
      if (compare) return this.compareCard(provider, ref, group, compare);
      const data = {
        ...(await this.snapshot(ref, group)),
        ...(byLine ? { avisoDoEscopo: BY_LINE_NOTICE } : {}),
      };
      const prompt = `Leia o cartão de indicador abaixo (JSON) e escreva o que esse número está dizendo. Responda SOMENTE com um JSON válido, sem comentários nem cercas de código: {"text": "2 ou 3 frases, até 360 caracteres: de quem é o número, o número, a comparação com o período anterior, a meta quando houver, o que a série mostra (pico, queda, dia atípico) e, se houver, onde olhar", "tone": "good|bad|warn|info"}

"scope" diz de quem é o número: a frota inteira, um recorte da frota (com o nome e quantos carros ele tem) ou um carro (pelo prefixo). Diga isso na primeira frase, como vem em "scope"; nunca apresente o número de um recorte ou de um carro como o da frota. Carro, só pelo prefixo; nunca pela placa.
"noCartao" traz o número, o anterior, a variação, a meta e, na disponibilidade, as horas por carro por dia escritos como o cartão mostra: copie esses textos exatamente (mesmas casas, mesmo sinal, mesma unidade); não reescreva o número de outro jeito. Na disponibilidade, cite as horas por carro por dia e a meta delas ("horasPorCarroDia", "metaHorasPorCarroDia").
Se trouxer "semQuebraNoPeriodo", o carro (ou o recorte) rodou sem quebrar: diga que rodou os km de "semQuebraNoPeriodo.kmRodados" sem quebra no período, em tom good. Isso é um resultado, não falta de dado: nunca diga 'sem dados para este período' nesse caso.
Se trouxer "fichasAtrasadas", parte do período ainda não tem as fichas de quebra: não afirme que melhorou nem que rodou sem quebrar, e não use tom good; ao leitor, só a frase de "fraseParaOUsuario", sem explicar.
Se trouxer "meta", diga se o número está na meta ou abaixo dela, como vem em "situacaoDaMeta".
Se trouxer "metaPorTecnologia" (MKBF de frota ou recorte com diesel e elétrico), não existe meta única para o número do cartão: diga o MKBF do diesel e o do elétrico, cada um contra a meta dele ("mkbf", "meta" e "situacaoDaMeta" de cada tecnologia, como estão escritos), e nunca diga que a frota ou o recorte está na meta ou abaixo dela. Nesse caso o tom é good só com as duas tecnologias na meta e sem piora; com uma abaixo da meta, warn ou bad.
"tone": com meta, good SÓ na meta e sem piora contra o período anterior; abaixo da meta nunca é good: bad abaixo da meta e sem melhora, warn abaixo da meta e melhorando (ou na meta e piorando); sem meta, good ou bad pela variação (lembre "higherIsBetter"); info sem comparação.
Se trouxer "tamanhosDiferentes", o período usado e o anterior não têm o mesmo número de dias: diga os dois períodos e compare pela "mediaPorDia" quando ela vier; não trate a diferença de totais como melhora ou piora.
Se trouxer "medidoPeloSistemaDesde", o indicador é medido pelo próprio sistema desde esse dia: período (ou período anterior) antes dele não tem número: não trate como zero nem como queda, e ao leitor diga só "sem dados para este período" ou desde que dia o indicador é medido.
Se trouxer "metodo" (tempo parado), diga se o número é medido ou estimado, como vem escrito.
"series" traz os pontos do gráfico do cartão: use "maiorNoPeriodoInteiro" e "menorNoPeriodoInteiro" para o pico e o vale (valem para o período todo, mesmo com "pontos" mostrando só parte). No MKBF a série é o acumulado do período: não existe "MKBF do dia".
Se trouxer "avisoDoEscopo", diga que o número é o da frota inteira e por quê.
Se trouxer "mudancaNaFormaDeLancar", comece por isso (tom warn): a forma de lançar as quebras mudou e o número não é comparável com o outro trecho; use os números e o mês do texto; nunca trate como melhora ou piora da frota.
Se trouxer "chuvaForteNoPico", diga que parte das perdidas coincide com chuva forte no horário de pico (causa externa provável, não comprovada), com os dias e números do texto; não escreva que não foi a manutenção.
Se trouxer "transitoPesadoNoPico", diga que parte da queda no rendimento do diesel coincide com trânsito pesado no horário de pico (causa externa provável, não comprovada), com os números do texto; não escreva que não foi a manutenção.

<cartao>${JSON.stringify(data)}</cartao>`;
      const parsed = await this.completeJson(provider, prompt, 1500, cardSchema, `leitura do cartão ${ref.kind}`);
      if (!parsed) throw new ServiceUnavailableException(`A ${iaName()} não conseguiu redigir a leitura agora. Tente novamente em instantes.`);
      // Garantia em código: número abaixo da meta nunca sai com tom verde, redija o modelo o que redigir.
      return { text: parsed.text, tone: (data as { fichasAtrasadas?: unknown }).fichasAtrasadas && parsed.tone === 'good' ? 'warn' : toneWithTarget(parsed.tone, targetSituations(data)), generatedAt: new Date().toISOString() } satisfies IaWidgetReading;
    }) as Promise<IaWidgetReading>;
  }

  /** O modo Comparar: os dois lados, com os mesmos números dos blocos do cartão e a mesma frase de comparação. */
  private async compareCard(provider: IaProvider, ref: IaWidgetRef, group: FleetGroupFilter | null, pair: ComparePairKey): Promise<IaWidgetReading> {
    const facts = await this.compareFacts(ref, group, pair);
    // O recorte já fixa um dos lados: o cartão não compara, e a leitura diz o mesmo, sem pedir redação.
    if ('fixo' in facts) {
      return { text: `O recorte do cartão já fixa ${facts.fixo}: não há dois lados para comparar. Escolha o outro par no Comparar ou tire esse filtro do recorte.`, tone: 'info', generatedAt: new Date().toISOString() };
    }
    const prompt = `Leia o cartão abaixo (JSON). Ele está no modo Comparar: o mesmo indicador em dois lados da frota, lado a lado. Escreva a leitura dos DOIS lados. Responda SOMENTE com um JSON válido, sem comentários nem cercas de código: {"text": "3 ou 4 frases, até 480 caracteres", "tone": "good|bad|warn|info"}

Regras:
- Comece pela comparação de "comparacaoNoCartao" (quem ficou melhor e por quanto), com os mesmos números e as mesmas palavras de diferença; "melhor" diz qual lado está melhor neste indicador.
- Depois, cada lado: o valor (como está em "valor"), a variação contra o período anterior ("variacao") e, quando houver, a meta ("meta") e a situação ("situacaoDaMeta"). No MKBF a meta é da tecnologia (5.000 km no diesel, 10.000 km no elétrico): cada lado se compara com a meta dele, que pode ser diferente da do outro; lado sem "meta" tem diesel e elétrico juntos e não tem meta única: não diga que ele está na meta nem abaixo dela.
- Copie os números exatamente como estão escritos nos dados. Não faça conta nova.
- Quando vier "recorteNosDoisLados", diga que os dois lados são desse recorte da frota.
- Lado com "semDados": diga só 'sem dados para este período' para ele; não trate como zero nem explique o motivo.
- Lado com "semQuebraNoPeriodo": rodou sem quebrar; diga os km rodados ("kmRodados"), sem quebra no período. É resultado bom, não falta de dado.
- Lado com "avisoDoPeriodo": diga-o como está escrito, uma vez.
- Quando vier "nota", respeite: nas quebras a comparação é por carro.
- "tone": good com os dois lados na meta; bad com os dois abaixo e sem melhora; warn com só um na meta, ou com os dois abaixo mas os dois melhorando; sem meta, good ou bad pela variação do lado pior, info sem variação.

<comparacao>${JSON.stringify(facts)}</comparacao>`;
    const parsed = await this.completeJson(provider, prompt, 1500, cardSchema, `leitura do cartão ${ref.kind} (Comparar)`);
    if (!parsed) throw new ServiceUnavailableException(`A ${iaName()} não conseguiu redigir a leitura agora. Tente novamente em instantes.`);
    return { text: parsed.text, tone: parsed.tone, generatedAt: new Date().toISOString() };
  }

  /**
   * Os dois lados do Comparar, pela mesma regra do cartão: cada lado é a consulta do cartão com o
   * recorte do lado (o recorte do cartão, com a dimensão do par trocada pelo lado). Quando o
   * recorte já fixa a dimensão do par num lado só, não há comparação (`fixo`).
   */
  private async compareFacts(ref: IaWidgetRef, group: FleetGroupFilter | null, pair: ComparePairKey) {
    const { dim, sides } = COMPARE_PAIR_SIDES[pair];
    const cur = (group?.[dim] ?? []) as string[];
    if (cur.length > 0 && !sides.every((s) => cur.includes(s.value))) {
      return { fixo: `${dim === 'technologies' ? 'a tecnologia' : 'o lote'} (${cur.map((v) => fleetText({ [dim]: [v] }) ?? v).join(', ')})` };
    }
    const rest = groupOf({ ...(group ?? {}), [dim]: undefined });
    const [wa, wb] = await Promise.all(
      sides.map((s) => this.widgets.build({ kind: ref.kind, from: ref.from, to: ref.to, ...(rest ?? {}), [dim]: [s.value] } as Parameters<WidgetsService['build']>[0])),
    );
    const a = { ...sides[0], word: sideWord(pair, sides[0].label) };
    const b = { ...sides[1], word: sideWord(pair, sides[1].label) };
    return {
      indicador: LABELS[ref.kind],
      modo: `Comparar: ${a.label} × ${b.label}`,
      ...(rest ? { recorteNosDoisLados: fleetText(rest) } : {}),
      comparacaoNoCartao: compareSentence(ref.kind, a, b, wa as WidgetLike, wb as WidgetLike),
      melhor: betterSide(ref.kind, a.label, b.label, wa as WidgetLike, wb as WidgetLike),
      ...(ref.kind === 'breakdowns' ? { nota: 'Nas quebras a comparação é por carro (quebras do lado ÷ carros do lado): os dois lados têm frotas de tamanhos diferentes.' } : {}),
      lados: [compareSide(ref.kind, a.label, wa as WidgetLike), compareSide(ref.kind, b.label, wb as WidgetLike)],
    };
  }

  /**
   * A leitura do cartão das preventivas (planejadas × executadas) como ele está na tela: o período
   * (um mês ou vários), o pacote e o recorte da frota. Os números são os da mesma consulta do
   * cartão; a chave leva a meta, que decide a situação. Pacote sem janela no período: o cartão
   * volta para todos os pacotes, e a leitura também.
   */
  async burndownCard(input: IaBurndownReadingInput): Promise<IaWidgetReading> {
    const { force, ...asked } = input;
    const group = groupOf(asked);
    const goal = await this.burndown.goal();
    const key = `card:pb:${asked.fromMonth ?? ''}:${asked.month}:${asked.lot ?? ''}:${groupKey(group)}:${goal}:${asked.package ?? ''}`;
    return this.cached(key, force, async (provider) => {
      let b = await this.burndown.build(asked);
      if (asked.package && !b.packages.includes(asked.package)) {
        const all = { ...asked };
        delete all.package;
        b = await this.burndown.build(all);
      }
      const facts = burndownCardFacts(b);
      const prompt = `Leia o cartão das preventivas abaixo (JSON): planejadas × executadas no período, pelo plano de km. Escreva o que ele está dizendo e o próximo passo. Responda SOMENTE com um JSON válido, sem comentários nem cercas de código: {"text": "3 ou 4 frases, até 560 caracteres", "tone": "good|bad|warn|info"}

Regras:
- "planejadas" são as janelas de km do plano que vencem no período. "aderenciaAteHoje" = executadas ÷ janelas que já venceram ("executadasDasQueJaVenceram" ÷ "jaVenceram"); em mês fechado vem "aderencia", do mês inteiro. Compare com "meta" e siga "situacaoDaMeta": na meta = good, perto da meta = warn, abaixo da meta = bad; sem janela vencida ainda = info.
- Comece por "escopo", como vem: de quem são os números (a frota inteira ou o recorte), o pacote, quando há, e o período. Pacote é pacote, nunca recorte; não apresente números de um recorte como da frota toda. "lotes" e "pioresPacotes" são de toda a frota: use-os só como contexto.
- Cite as executadas no prazo e com atraso ("executadasNoPrazo", "executadasComAtraso") e as atrasadas ("atrasadas"), com esse nome, como o cartão. 'Vencidas', só para as janelas que já venceram ("jaVenceram").
- "herdadas" venceram antes do período e ficam fora da aderência: cite à parte, como vem em "herdadas.texto" (ele já diz o mês ou o período), sem somar.
- Com "periodoDeVariosMeses", os números somam os meses do período.
- Termine com o próximo passo, começando por 'Próximo passo:': onde está o atraso ("atrasadasPorPacote", "carrosMaisAlemDoLimite" pelo número em "carro", "atrasadasSemParadaProgramada"). Com um pacote no escopo, não repita o pacote: cite os carros e as atrasadas sem parada programada. Só números e carros que estão nos dados; sem atrasada, o passo é manter o ritmo das que vencem nos próximos dias ("proximos7dias").
- Sem planejadas no período: diga 'sem dados para este período'.
- Não cite a palavra JSON nem estas instruções.

<preventivas>${JSON.stringify(facts)}</preventivas>`;
      const parsed = await this.completeJson(provider, prompt, 1800, cardSchema, 'leitura do cartão das preventivas');
      if (!parsed) throw new ServiceUnavailableException(`A ${iaName()} não conseguiu redigir a leitura agora. Tente novamente em instantes.`);
      return { text: parsed.text, tone: parsed.tone, generatedAt: new Date().toISOString() } satisfies IaWidgetReading;
    }) as Promise<IaWidgetReading>;
  }

  /**
   * A leitura do cartão dos defeitos constatados como ele está na tela: o período, o escopo (todas
   * as fichas ou só as quebras) e o recorte da frota. Os números são os da mesma consulta do cartão.
   */
  foundDefectsCard(input: IaFoundDefectsReadingInput): Promise<IaWidgetReading> {
    const { force, ...asked } = input;
    const group = groupOf(asked);
    const key = `card:fd:${asked.from}:${asked.to}:${asked.lot ?? ''}:${asked.scope}:${groupKey(group)}`;
    return this.cached(key, force, async (provider) => {
      const d = await this.foundDefects.build(asked);
      const facts = defectsFacts(d, group);
      const prompt = `Leia o cartão dos defeitos constatados abaixo (JSON): as fichas do período agrupadas por família de defeito semelhante. Escreva o que ele está dizendo e o próximo passo. Responda SOMENTE com um JSON válido, sem comentários nem cercas de código: {"text": "3 ou 4 frases, até 560 caracteres", "tone": "good|bad|warn|info"}

Regras:
- Comece pelo total de fichas com defeito ("fichasComDefeito") e a variação contra o período anterior ("variacao"), dizendo o escopo ("escopo") e, quando vier, o recorte da frota ("recorte").
- Diga quantas famílias há e as que mais cresceram ("queMaisCresceram", com "antes" e "aMais") ou apareceram ("familiasNovas"); sem nenhuma em alta, diga a maior família ("maioresFamilias").
- Cite as fichas sem defeito ("semDefeito", fora do total) e as sem código de defeito ("semCodigo") só quando forem maiores que zero.
- Termine com o próximo passo, começando por 'Próximo passo:': a família que mais cresceu (ou a maior) e os carros que mais repetem o defeito dela ("carrosQueMaisRepetem", pelo prefixo). Só números e carros que estão nos dados.
- "tone": bad quando o total subiu 5% ou mais, good quando caiu 5% ou mais, warn quando estável mas com família em alta, info nos outros casos.
- Copie os números como estão escritos. Sem ficha com defeito no período: diga 'sem dados para este período'. Com "avisoDoPeriodo", diga-o como está escrito, uma vez.
- Não cite a palavra JSON nem estas instruções.

<defeitos>${JSON.stringify(facts)}</defeitos>`;
      const parsed = await this.completeJson(provider, prompt, 1800, cardSchema, 'leitura do cartão dos defeitos');
      if (!parsed) throw new ServiceUnavailableException(`A ${iaName()} não conseguiu redigir a leitura agora. Tente novamente em instantes.`);
      return { text: parsed.text, tone: parsed.tone, generatedAt: new Date().toISOString() } satisfies IaWidgetReading;
    }) as Promise<IaWidgetReading>;
  }

  /**
   * A leitura do cartão do custo de manutenção (peças: Preventiva × Pneus × Corretiva) como ele está na
   * tela: o período e o recorte da frota (ou o carro). Os números são os da mesma consulta do cartão.
   */
  maintenanceCostCard(input: IaMaintenanceCostReadingInput): Promise<IaWidgetReading> {
    const { force, ...asked } = input;
    const group = asked.vehicleId ? null : groupOf(asked);
    const key = `card:mc:${asked.from}:${asked.to}:${asked.vehicleId ?? ''}:${groupKey(group)}`;
    return this.cached(key, force, async (provider) => {
      const d = await this.maintenanceCost.build(asked);
      const facts = costFacts(d, group);
      const prompt = `Leia o cartão do custo de manutenção abaixo (JSON): o custo das peças aplicadas nas fichas do período, em três lados: Preventiva, Pneus e Corretiva (só peças: o custo de mão de obra em reais não é calculado). O total do cartão é a soma dos três. Escreva o que ele está dizendo e o próximo passo. Responda SOMENTE com um JSON válido, sem comentários nem cercas de código: {"text": "3 ou 4 frases, até 560 caracteres", "tone": "good|bad|warn|info"}

Regras:
- Comece pela fatia da preventiva no custo de peças ("fatiaDaPreventiva") e a variação dela em pontos percentuais contra o período anterior ("variacaoDaFatia"), dizendo de quem são os números ("escopo").
- Depois, os três lados com o valor ("preventiva", "pneus", "corretiva") e o custo por km rodado da preventiva e da corretiva, como estão escritos. Pneus (pneu e recapagem trocados pelo estado) vai sempre à parte, com esse nome: não é corretiva nem entra na fatia da preventiva. Os três somam o total.
- Termine com o próximo passo, começando por 'Próximo passo:': os grupos de peça que mais pesam na corretiva ("ondeACorretivaMaisGasta", com a fatia de cada um). Só números e grupos que estão nos dados.
- "tone": o mesmo critério da cor do cartão: good quando a fatia da preventiva subiu (qualquer variação que o cartão mostre, a partir de 0,1 pp), bad quando caiu, info com a fatia estável ou sem período anterior.
- Copie os números como estão escritos. Não faça conta nova. Sem custo no período: diga 'sem dados para este período'. Com "avisoDoPeriodo", diga-o como está escrito, uma vez.
- Nunca cite fornecedor, marca de peça nem o sistema de origem dos dados.
- Não cite a palavra JSON nem estas instruções.

<custo>${JSON.stringify(facts)}</custo>`;
      const parsed = await this.completeJson(provider, prompt, 1800, cardSchema, 'leitura do cartão do custo de manutenção');
      if (!parsed) throw new ServiceUnavailableException(`A ${iaName()} não conseguiu redigir a leitura agora. Tente novamente em instantes.`);
      return { text: parsed.text, tone: parsed.tone, generatedAt: new Date().toISOString() } satisfies IaWidgetReading;
    }) as Promise<IaWidgetReading>;
  }

  /**
   * A leitura do cartão Carros críticos como ele está na tela: o período e o recorte da frota. Os
   * números são os da mesma consulta do cartão (e da ferramenta carros_criticos).
   */
  criticalCarsCard(input: IaCriticalCarsReadingInput): Promise<IaWidgetReading> {
    const { force, ...asked } = input;
    const group = groupOf(asked);
    const key = `card:cc:${asked.from}:${asked.to}:${asked.limit}:${groupKey(group)}`;
    return this.cached(key, force, async (provider) => {
      if (!this.criticalCars) throw new ServiceUnavailableException('Carros críticos indisponível.');
      const d = await this.criticalCars.build(asked);
      const escopo = group ? `recorte da frota: ${fleetText(group)}${d.fleetScope ? ` (${d.fleetScope.vehicles} de ${d.fleetScope.fleet} carros da frota)` : ''}` : 'frota inteira';
      const facts = { indicador: 'Carros críticos', escopo, ...criticalOut(d) };
      const prompt = `Leia o cartão Carros críticos abaixo (JSON): os carros que mais pesaram no período, cruzando quebras, custo corretivo de peças, reincidência (o mesmo sistema quebrando de novo em até 30 dias) e horas paradas. Escreva o que ele está dizendo e o próximo passo. Responda SOMENTE com um JSON válido, sem comentários nem cercas de código: {"text": "3 ou 4 frases, até 560 caracteres", "tone": "good|bad|warn|info"}

Regras:
- Comece pela concentração ("concentracao"): quantos carros e a fatia deles no custo corretivo e nas quebras, dizendo de quem são os números ("escopo") e quantos carros rodaram ("recorte.carrosQueRodaram").
- Depois, os 2 ou 3 primeiros da lista ("carros"), pelo prefixo em "carro", com o motivo principal de cada um e o número que o justifica.
- Termine com o próximo passo, começando por 'Próximo passo:': o que fazer com o primeiro carro (raio-x, investigar a causa raiz do sistema que volta, cobrar a peça, encaixar a preventiva). Só números e carros que estão nos dados.
- "tone": warn quando os carros da lista concentram 20% ou mais do custo corretivo ou das quebras; info nos outros casos.
- Copie os números como estão escritos. Não faça conta nova. Sem carros na lista: diga 'sem dados para este período'.
- Nunca cite fornecedor, marca de peça nem o sistema de origem dos dados.
- Não cite a palavra JSON nem estas instruções.

<criticos>${JSON.stringify(facts)}</criticos>`;
      const parsed = await this.completeJson(provider, prompt, 1800, cardSchema, 'leitura do cartão Carros críticos');
      if (!parsed) throw new ServiceUnavailableException(`A ${iaName()} não conseguiu redigir a leitura agora. Tente novamente em instantes.`);
      return { text: parsed.text, tone: parsed.tone, generatedAt: new Date().toISOString() } satisfies IaWidgetReading;
    }) as Promise<IaWidgetReading>;
  }

  /** Um cartão na leitura da seção, lido como a leitura do próprio cartão o lê (frota, recorte, carro ou Comparar). */
  private async sectionCard(r: SectionRef) {
    const { ref, group, byLine, compare } = scopeOf(r);
    if (compare) return { kind: ref.kind, ...(await this.compareFacts(ref, group, compare)) };
    return { ...(await this.snapshot(ref, group)), ...(byLine ? { avisoDoEscopo: BY_LINE_NOTICE } : {}) };
  }

  /** O cartão como a tela o vê, enxuto para o prompt; `group` é o recorte da frota, quando há. */
  private async snapshot(ref: IaWidgetRef, group: FleetGroupFilter | null = null) {
    const w: DashboardWidget = await this.widgets.build({ kind: ref.kind, from: ref.from, to: ref.to, ...(ref.vehicleId ? { vehicleId: ref.vehicleId } : (group ?? {})) });
    const points = (w.series?.points ?? []).filter((p) => p.value !== null);
    // O carro vai pelo prefixo do CCO. Indicador de tempo vai já escrito no formato do sistema ("184h24"),
    // com a variação pronta: o valor cru em minutos virava "11.064 min por OS" na leitura.
    const car = ref.vehicleId ? await this.prisma.vehicle.findUnique({ where: { id: ref.vehicleId }, select: { code: true, ccoPrefix: true } }) : null;
    const time = w.unit === 'minutes';
    const shown = (n: number | null) => (n === null ? null : time ? formatDuration(n) : n);
    const changePct = time && w.value !== null && w.previous !== null && w.previous !== 0 ? Math.round(((w.value - w.previous) / w.previous) * 1000) / 10 : undefined;
    // A meta que o cartão mostra: a do MKBF é a da tecnologia do escopo (diesel 5.000, elétrico 10.000) e
    // não existe no escopo com as duas; a da disponibilidade vem da API, ponderada pelo escopo.
    const target = w.kind === 'mkbf' ? (w.value !== null ? (w.mkbfTarget ?? null) : null) : (w.target ?? null);
    const byTechnology = w.kind === 'mkbf' ? mkbfByTechnologyFacts(w) : null;
    const scope = w.vehicleCode
      ? `carro ${car?.ccoPrefix ?? w.vehicleCode}`
      : group
        ? `recorte da frota: ${fleetText(group)}${w.scope ? ` (${w.scope.vehicles} de ${w.scope.fleet} carros da frota)` : ''}`
        : 'frota inteira';
    // Rodou sem quebrar: o MKBF fica sem divisão (valor nulo), mas o cartão mostra os km rodados. É
    // resultado, não falta de dado. Os km vêm do detalhe que o próprio WidgetsService escreve.
    // Km que chegou e ficha de quebra que não: nesses dias "zero quebra" é remessa atrasada, não resultado.
    const usesFichas = w.kind === 'mkbf' || w.kind === 'breakdowns' || w.kind === 'topFailures';
    const fichas = usesFichas ? (await fichaCoverage(this.prisma)).fichas : null;
    const lateFichas = !!fichas && fichas < w.used.to && w.used.to >= w.from;
    const kmRun = lateFichas ? null : noBreakKm(w.kind, w);
    const delta = w.value !== null && w.previous !== null && w.previous !== 0 ? ((w.value - w.previous) / Math.abs(w.previous)) * 100 : null;
    const sizes = periodSizes(w);
    return {
      kind: w.kind,
      indicator: LABELS[w.kind],
      unit: time ? 'tempo (já escrito: use como está)' : w.unit,
      requested: { from: w.from, to: w.to },
      used: w.used,
      fellBack: w.fellBack,
      neverHadData: w.neverHadData ?? false,
      // Indicador medido pelo próprio sistema: antes do primeiro registro não há o que mostrar (não é zero).
      ...(w.systemSince !== undefined ? { medidoPeloSistemaDesde: w.systemSince ?? 'ainda sem nenhum registro' } : {}),
      // O tempo parado tem dois métodos; o cartão diz qual no detalhe.
      ...(w.kind === 'downtime' && w.value !== null ? { metodo: /^ESTIMADO/i.test(w.detail ?? '') ? 'ESTIMADO pela operação e pelas fichas' : 'MEDIDO nas OS liberadas pelo sistema' } : {}),
      ...(w.previousRange ? { periodoAnterior: w.previousRange } : {}),
      // Período usado e período anterior de tamanhos diferentes: total não se compara com total.
      ...(sizes ? { tamanhosDiferentes: sizes } : {}),
      // Fato pronto do sistema (detecção na API): o período toca uma mudança na forma de lançar.
      ...(w.notes?.length ? { mudancaNaFormaDeLancar: w.notes } : {}),
      // Fato pronto do sistema: dias de chuva forte no pico com perdidas bem acima do normal do mês.
      ...(w.weatherNotes?.length ? { chuvaForteNoPico: w.weatherNotes } : {}),
      ...(w.trafficNotes?.length ? { transitoPesadoNoPico: w.trafficNotes } : {}),
      scope,
      value: shown(w.value),
      previous: shown(w.previous),
      ...(changePct !== undefined ? { changePct } : {}),
      higherIsBetter: w.higherIsBetter,
      // Meta e horas por carro da disponibilidade: o número que a leitura compara.
      ...(target !== null ? { meta: target, situacaoDaMeta: w.value === null ? null : w.value >= target ? 'na meta' : 'abaixo da meta' } : {}),
      // MKBF de escopo com diesel e elétrico: sem meta única, o resultado de cada tecnologia contra a meta dela.
      ...(byTechnology ? { metaPorTecnologia: byTechnology } : {}),
      ...(w.hoursPerCar != null ? { horasPorCarroDia: w.hoursPerCar, metaHorasPorCarroDia: w.targetHoursPerCar ?? null } : {}),
      ...(kmRun ? { semQuebraNoPeriodo: { kmRodados: `${kmRun} km` } } : {}),
      ...(lateFichas
        ? {
            fichasAtrasadas: internalNote(`as fichas de quebra vão até ${fichas!.split('-').reverse().join('/')} e o período usado vai até ${w.used.to.split('-').reverse().join('/')}. Nos dias depois da última ficha há km e nenhuma ficha: não trate como dias sem quebra, não diga que melhorou. Quebras pode estar a menor e o MKBF a maior. Ao leitor, só a frase de "fraseParaOUsuario".`),
            fraseParaOUsuario: lateFichasPhrase(w.used.to, fichas!, w.kind === 'mkbf' ? 'mkbf' : 'quebras'),
          }
        : {}),
      // Os números escritos como o cartão mostra (formatValue e formatDelta da tela): a leitura copia estes.
      ...(w.value !== null
        ? {
            noCartao: {
              valor: valueText(w.unit, w.value),
              anterior: w.previous === null ? null : valueText(w.unit, w.previous),
              variacao: delta === null ? 'sem período anterior para comparar' : Math.abs(delta) < 0.05 ? '0,0% (estável)' : fmtDelta(delta),
              ...(target !== null ? { meta: w.kind === 'mkbf' ? `${int(target)} km` : pctShort(target) } : {}),
              ...(w.hoursPerCar != null
                ? { horasPorCarroDia: `≈ ${dec(w.hoursPerCar, 1)} h/dia por carro`, ...(w.targetHoursPerCar != null ? { metaHorasPorCarroDia: targetHoursText(w.targetHoursPerCar) } : {}) }
                : {}),
            },
          }
        : {}),
      detail: w.detail,
      series: seriesFacts(w, points, time),
    };
  }

  private async cached<T>(baseKey: string, force: boolean, make: (provider: IaProvider) => Promise<T>): Promise<T> {
    // O texto cita a marca do pedido: cada marca guarda a sua leitura.
    const key = `${currentBrand().id}|${baseKey}`;
    if (!this.provider) throw new ServiceUnavailableException(`A ${iaName()} está desligada nesta instalação. Avise o administrador do sistema.`);
    const hit = this.cache.get(key);
    if (!force && hit && Date.now() - hit.at < IA_INDICATORS_TTL_MINUTES * 60_000) return hit.value as T;
    const running = this.inFlight.get(key);
    if (running) return running as Promise<T>;
    const provider = this.provider;
    const job = make(provider)
      .then((value) => {
        this.cache.set(key, { at: Date.now(), value });
        if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value as string);
        return value;
      })
      .catch((err) => {
        // Falhou agora, mas há uma leitura anterior: melhor a de antes do que nenhuma.
        if (hit) return hit.value as T;
        throw err;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, job);
    return job;
  }

  /**
   * Pede a leitura e valida o JSON. Fora do formato (JSON quebrado por aspas, campo a mais), pede de novo
   * uma vez, dizendo o que estava errado; só então desiste.
   */
  private async completeJson<T extends z.ZodTypeAny>(provider: IaProvider, prompt: string, maxTokens: number, schema: T, what: string): Promise<z.infer<T> | null> {
    const first = await this.complete(provider, prompt, maxTokens, what);
    const r = parseJson(first, schema);
    if (r.ok) return r.data;
    this.log.warn(`${what}: resposta fora do formato (${r.reason}); pedindo de novo`);
    const retry = `${prompt}

Sua resposta anterior não era um JSON válido (${r.reason}). Responda de novo SOMENTE com o JSON no formato pedido, sem aspas duplas dentro dos textos.`;
    return this.parse(await this.complete(provider, retry, maxTokens, `${what} (2ª tentativa)`), schema, what);
  }

  /** O JSON da resposta; fora do formato, registra o porquê (campo e trecho) para dar para corrigir. */
  private parse<T extends z.ZodTypeAny>(text: string, schema: T, what: string): z.infer<T> | null {
    const r = parseJson(text, schema);
    if (r.ok) return r.data;
    this.log.warn(`${what}: resposta fora do formato (${r.reason}); início: ${text.slice(0, 300).replace(/\s+/g, ' ')}`);
    return null;
  }

  private async complete(provider: IaProvider, prompt: string, maxTokens: number, what: string): Promise<string> {
    const started = Date.now();
    try {
      const out = await provider.complete({ system: systemPrompt(), prompt, maxTokens });
      this.log.log(`${what} redigida (${provider.kind}, ${Math.round((Date.now() - started) / 100) / 10} s)`);
      return out.text;
    } catch (err) {
      this.log.warn(`${what} falhou: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
      throw new ServiceUnavailableException(`Não foi possível redigir a leitura: ${describeProviderError(err)}.`);
    }
  }
}

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);

const int = (n: number) => Math.round(n).toLocaleString('pt-BR');
const dec = (n: number, digits: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const br = (isoDay: string) => isoDay.split('-').reverse().join('/');
const shareOf = (part: number, total: number) => (total > 0 ? `${int((part / total) * 100)}%` : '0%');

function periodOf(a: { requested: { from: string; to: string }; used: { from: string; to: string }; fellBack: boolean }, days?: number) {
  const span = (w: { from: string; to: string }) => (w.from === w.to ? br(w.from) : `${br(w.from)} a ${br(w.to)}`);
  // O mesmo aviso da tela: o período pedido termina depois do último dado, ou não tem dado nenhum.
  const notice = !a.fellBack
    ? null
    : a.used.from === a.requested.from
      ? `dados atualizados até ${br(a.used.to).slice(0, 5)}`
      : `sem dados para este período (${span(a.requested)}); os números são de ${span(a.used)}`;
  return {
    periodo: days && a.used.from !== a.used.to ? `${span(a.used)} (${days} dias com dado)` : span(a.used),
    ...(notice ? { avisoDoPeriodo: notice } : {}),
  };
}

/** A disponibilidade por carro, escrita como a tela mostra. Nulo sem dado. */
function availabilityFacts(a: AvailabilityImpact) {
  if (a.operational === null || a.baseMinutes <= 0) return null;
  const hours = (min: number) => formatDuration(min);
  const points = (min: number) => `${dec((min / a.baseMinutes) * 100, 2)} p.p.`;
  const groups = a.groups.filter((g) => g.cars > 0);
  const parts = percentShares(groups.map((g) => g.minutes));
  const groupName = { ALL: `parados o período todo (retidos na saída nos ${a.days} dias)`, RETAINED: a.days > 1 ? 'retidos na saída em parte dos dias' : 'retidos na saída', PARTIAL: 'saíram e perderam horas por quebra em operação' };
  return {
    indicador: 'Disponibilidade operacional da frota (horas disponíveis ÷ horas exigidas: 24 h por carro e por dia menos abastecimento e manobra, limpeza e a preventiva apurada no dia)',
    ...periodOf(a, a.days),
    resultado: `${dec(a.operational * 100, 1)}%`,
    ...(a.hoursPerCar !== null ? { horasPorCarroDia: `${dec(a.hoursPerCar, 1)} h` } : {}),
    ...(a.target !== null
      ? { meta: `${dec(a.target * 100, 1)}%${a.targetHoursPerCar !== null ? ` (${dec(a.targetHoursPerCar, 1)} h/dia por carro: 93% das horas exigidas)` : ''}` }
      : {}),
    perda: `${dec(100 - Math.round(a.operational * 1000) / 10, 1)} p.p. (${hours(a.downMinutes)} indisponíveis em ${hours(a.baseMinutes)} exigidas)`,
    ...(a.plannedMinutes > 0 ? { preventivaApurada: `${hours(a.plannedMinutes)} de preventiva apuradas, tiradas das horas exigidas (não são perda)` } : {}),
    ...(a.reserveMinutes > 0 ? { preventivaPelaMedia: `${hours(a.reserveMinutes)} tiradas das horas exigidas pela média de 7 h por carro no mês, nos dias sem apuração da preventiva` } : {}),
    frotaMediaEmOperacao: Math.round(a.fleet),
    carrosComHoraPerdida: a.cars.length,
    grupos: groups.map((g, i) => ({ grupo: groupName[g.group], carros: g.cars, horas: hours(g.minutes), parteDaPerda: `${parts[i]}%` })),
    maioresPesos: { carros: a.top.cars, horas: hours(a.top.minutes), parteDaPerda: shareOf(a.top.minutes, a.downMinutes) },
    simulacao: a.top.simulated === null ? null : `com os ${a.top.cars} carros de maior peso disponíveis, a disponibilidade do período seria ${dec(a.top.simulated * 100, 1)}%`,
    carros: a.cars.slice(0, a.top.cars).map((c) => ({
      carro: c.ccoPrefix ?? c.code,
      modelo: c.model,
      horas: hours(c.minutes),
      perda: points(c.minutes),
      situacao: [
        c.group === 'ALL' ? `retido na saída nos ${a.days} dias do período` : c.retainedDays > 0 ? (a.days === 1 ? 'retido na saída o dia inteiro' : `retido na saída em ${c.retainedDays} de ${a.days} dias`) : null,
        c.partialDays > 0 ? `quebra em operação em ${c.partialDays} ${c.partialDays === 1 ? 'dia' : 'dias'}` : null,
        c.group === 'ALL' && c.lastRun ? `último dia em operação: ${br(c.lastRun)}` : null,
      ].filter(Boolean).join('; '),
    })),
  };
}

/** O MKBF por carro, escrito como a tela mostra. Nulo sem quebra no período. */
function mkbfFacts(m: MkbfImpact) {
  if (m.mkbf === null) return null;
  const km = (n: number) => `${int(n)} km`;
  const groupName = { R3: '3 ou mais quebras no período', R2: '2 quebras no período', R1: '1 quebra no período' };
  const groups = m.groups.filter((g) => g.cars > 0);
  const parts = percentShares(groups.map((g) => g.breakdowns));
  return {
    indicador: 'MKBF da frota (km rodados ÷ quebras em operação)',
    ...periodOf(m),
    resultado: km(m.mkbf),
    conta: `${km(m.km)} ÷ ${int(m.breakdowns)} quebras`,
    carrosQueRodaram: m.running,
    carrosComQuebra: m.cars.length,
    grupos: groups.map((g, i) => ({ grupo: groupName[g.group], carros: g.cars, quebras: g.breakdowns, parteDasQuebras: `${parts[i]}%` })),
    maioresPesos: { carros: m.top.cars, quebras: m.top.breakdowns, parteDasQuebras: shareOf(m.top.breakdowns, m.breakdowns), km: km(m.top.km), parteDoKm: shareOf(m.top.km, m.km) },
    simulacao: m.top.simulated === null ? null : `sem os ${m.top.cars} carros de maior peso na conta, o MKBF da frota seria ${km(m.top.simulated)} (${int(m.top.simulated - m.mkbf)} km a mais)`,
    carros: m.cars.slice(0, m.top.cars).map((c) => ({
      carro: c.ccoPrefix ?? c.code,
      modelo: c.model,
      quebras: c.breakdowns,
      km: c.km > 0 ? km(c.km) : 'sem km registrado no período',
      mkbfDoCarro: c.mkbf === null ? null : km(c.mkbf),
      tirouDoMkbfDaFrota: c.loss === null ? null : km(c.loss),
      defeitos: c.defects.map((d) => `${d.label} (${d.count} de ${c.breakdowns})`).join(', ') || null,
    })),
  };
}

/** O recorte da frota que veio no pedido (listas já validadas); nulo = a frota inteira. */
function groupOf(q: FleetGroupFilter): FleetGroupFilter | null {
  const g: FleetGroupFilter = {
    ...(q.lots?.length ? { lots: q.lots } : {}),
    ...(q.technologies?.length ? { technologies: q.technologies } : {}),
    ...(q.classes?.length ? { classes: q.classes } : {}),
    ...(q.makeModels?.length ? { makeModels: q.makeModels } : {}),
  };
  return Object.keys(g).length ? g : null;
}

/** Um cartão como a leitura da seção o recebe: o período, o escopo e, quando há, o recorte e o par do Comparar. */
type SectionRef = IaIndicatorsInput['widgets'][number];

const BY_LINE_NOTICE = 'O indicador é medido por linha, não por carro: o número é o da frota inteira, mesmo com o recorte escolhido no cartão.';

/**
 * O que o cartão mede, pela mesma regra dele: um carro vence o recorte e o Comparar; indicador
 * medido por linha volta para a frota inteira (e avisa); o Comparar só nos cartões que têm o modo.
 */
function scopeOf(input: IaWidgetRef & FleetGroupFilter & { compare?: ComparePairKey }) {
  const ref: IaWidgetRef = { kind: input.kind, from: input.from, to: input.to, ...(input.vehicleId ? { vehicleId: input.vehicleId } : {}) };
  const asked = input.vehicleId ? null : groupOf(input);
  const byLine = !!asked && WIDGET_KINDS_WITHOUT_GROUP.includes(input.kind);
  const group = byLine ? null : asked;
  const compare = !input.vehicleId && input.compare && COMPARE_WIDGET_KINDS.includes(input.kind) ? input.compare : null;
  return { ref, group, byLine, compare };
}

/** O número na unidade do cartão, como a tela escreve (formatValue): "3.890 km", "92,4%", "2,31 km/l". */
function valueText(unit: DashboardWidget['unit'], v: number): string {
  switch (unit) {
    case 'km':
      return `${int(v)} km`;
    case 'count':
      return int(v);
    case 'pct':
      return `${dec(v, 1)}%`;
    case 'minutes':
      return formatDuration(Math.round(v));
    case 'kml':
      return `${dec(v, 2)} km/l`;
    case 'kwhkm':
      return `${dec(v, 2)} kWh/km`;
  }
}

/**
 * A meta em horas por carro por dia: 93% das horas exigidas de cada tecnologia (o elétrico exige
 * menos horas por causa da recarga); na frota mista vem ponderada pela quantidade de carros.
 */
function targetHoursText(h: number): string {
  return `${h.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} h/dia (93% das horas exigidas)`;
}

/** A meta em %, como o selo do cartão: "86,6%" ou "93%" (uma casa só quando tem). */
const pctShort = (v: number) => `${v.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;

/** O recorte na chave da leitura guardada. */
function groupKey(g: FleetGroupFilter | null): string {
  return g ? createHash('sha1').update(JSON.stringify([g.lots, g.technologies, g.classes, g.makeModels])).digest('hex').slice(0, 12) : '';
}

/** Pontos do gráfico que vão para a leitura; além disso, os mais recentes, com o total à vista. */
export const SERIES_POINTS = 62;

/**
 * A série como o cartão desenha. No MKBF o gráfico é o acumulado do período (km somados ÷ quebras
 * somadas até o dia): o ponto cru "km do dia ÷ quebras do dia" não existe na tela. No tempo parado
 * o gráfico também é acumulado e a série crua não vai. Nas outras, vão os pontos do gráfico, com o
 * maior e o menor do período INTEIRO já apontados e quantos pontos foram mostrados.
 */
export function seriesFacts(w: DashboardWidget, valued: { key: string; value: number | null }[], time: boolean) {
  if (!w.series) return null;
  if (w.kind === 'downtime') return { bucket: w.series.bucket, nota: 'O gráfico deste cartão é a média acumulada no período: não cite ponto de um dia.' };
  if (w.kind === 'mkbf' && w.series.bucket === 'day') {
    const acc = cumulativeMkbf(w.series.points.map((p) => ({ key: p.key, km: p.aux?.km ?? null, failures: p.aux?.failures ?? null }))).filter((p) => p.mkbf !== null);
    const pick = (better: (a: number, b: number) => boolean) => acc.reduce<(typeof acc)[number] | null>((best, p) => (!best || better(p.mkbf as number, best.mkbf as number) ? p : best), null);
    const hi = pick((a, b) => a > b);
    const lo = pick((a, b) => a < b);
    const shown = acc.slice(-SERIES_POINTS);
    return {
      bucket: w.series.bucket,
      oQueE: 'MKBF ACUMULADO no período (km somados ÷ quebras somadas até o dia): é a linha do gráfico do cartão; o último ponto é o número do cartão. Não existe "MKBF do dia".',
      pontos: shown.length < acc.length ? `mostrando os ${shown.length} mais recentes de ${acc.length}` : `${acc.length} de ${acc.length}`,
      ...(hi ? { maiorNoPeriodoInteiro: [hi.key, hi.mkbf] } : {}),
      ...(lo ? { menorNoPeriodoInteiro: [lo.key, lo.mkbf] } : {}),
      points: shown.map((p) => [p.key, p.mkbf]),
    };
  }
  const val = (p: { value: number | null }) => p.value as number;
  const pick = (better: (a: number, b: number) => boolean) => valued.reduce<(typeof valued)[number] | null>((best, p) => (!best || better(val(p), val(best)) ? p : best), null);
  const hi = pick((a, b) => a > b);
  const lo = pick((a, b) => a < b);
  const text = (n: number) => (time ? formatDuration(n) : Math.round(n * 100) / 100);
  const shown = valued.slice(-SERIES_POINTS);
  return {
    bucket: w.series.bucket,
    pontos: shown.length < valued.length ? `mostrando os ${shown.length} mais recentes de ${valued.length}` : `${valued.length} de ${valued.length}`,
    ...(hi ? { maiorNoPeriodoInteiro: [hi.key, text(val(hi))] } : {}),
    ...(lo ? { menorNoPeriodoInteiro: [lo.key, text(val(lo))] } : {}),
    points: shown.map((p) => [p.key, text(val(p))]),
    nota: internalNote('ponto ausente é ponto sem número: não trate como zero.'),
  };
}

const daysIn = (r: { from: string; to: string }) => Math.round((Date.parse(`${r.to}T00:00:00Z`) - Date.parse(`${r.from}T00:00:00Z`)) / 86_400_000) + 1;

/**
 * Período usado e período anterior com tamanhos diferentes: nos indicadores de total (quebras, km,
 * viagens perdidas, OS, socorros) a variação do cartão compara totais de janelas desiguais. A
 * leitura recebe a média por dia dos dois lados e compara por ela.
 */
export function periodSizes(w: DashboardWidget) {
  if (!w.previousRange) return null;
  const now = daysIn(w.used);
  const before = daysIn(w.previousRange);
  if (now === before) return null;
  const total = w.unit === 'count' || (w.unit === 'km' && w.kind === 'km');
  const perDay = (v: number | null, d: number) => (v === null || d <= 0 ? null : Math.round((v / d) * 10) / 10);
  const a = perDay(w.value, now);
  const b = perDay(w.previous, before);
  return {
    diasNoPeriodo: now,
    diasNoPeriodoAnterior: before,
    ...(total && a !== null && b !== null
      ? { mediaPorDia: { atual: a, anterior: b, variacaoPct: b !== 0 ? Math.round(((a - b) / Math.abs(b)) * 1000) / 10 : null }, regra: 'Os períodos têm tamanhos diferentes: compare pela média por dia, não pelo total, e diga isso.' }
      : { regra: 'Os períodos têm tamanhos diferentes: diga os dois períodos ao comparar.' }),
  };
}

/** Abaixo da meta nunca é verde: melhorando vira atenção; o resto do tom fica como veio. */
export function toneWithTarget<T extends string>(tone: T, situacaoDaMeta: unknown): T | 'warn' {
  // Só "na meta" (ou "na meta ou acima") pode ser verde: "perto da meta" e "abaixo da meta" estão abaixo dela.
  const below = (s: unknown) => typeof s === 'string' && !/^na meta/.test(s);
  const any = Array.isArray(situacaoDaMeta) ? situacaoDaMeta.some(below) : below(situacaoDaMeta);
  return tone === 'good' && any ? 'warn' : tone;
}

const MINUS = '−';
/** Variação com sinal, como o cartão escreve: "+3,2%", "−12%", "0,0%". */
function fmtDelta(value: number): string {
  const abs = Math.abs(value);
  const digits = abs < 9.95 ? 1 : 0;
  const text = abs.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (Number(text.replace(/\./g, '').replace(',', '.')) === 0) return '0,0%';
  return `${value > 0 ? '+' : MINUS}${text}%`;
}

type WidgetLike = DashboardWidget;
type CompareSideName = { label: string; word: string };

/** Como o lado entra na frase: "o diesel", "o elétrico", "o E8". */
const sideWord = (pair: ComparePairKey, label: string) => `o ${pair === 'tech' ? label.toLowerCase() : label}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Quebras se comparam por carro (quebras do lado ÷ carros do lado); os outros, pelo número do cartão. */
function perCarOf(v: number | null | undefined, w: WidgetLike): number | null {
  const cars = w.scope?.vehicles;
  return v === null || v === undefined || !cars ? null : v / cars;
}
function compared(kind: WidgetKind, w: WidgetLike): number | null {
  return kind === 'breakdowns' ? perCarOf(w.value, w) : w.value;
}
/** O valor como o bloco mostra: a diferença sai dele, para a conta da frase fechar com o que se lê. */
const shownCompared = (kind: WidgetKind, v: number) => (kind === 'availability' ? Math.round(v * 10) / 10 : kind === 'breakdowns' ? Math.round(v * 100) / 100 : v);
const tied = (kind: WidgetKind, diff: number) => (kind === 'availability' ? Math.abs(diff) < 0.05 : kind === 'mkbf' ? Math.round(Math.abs(diff)) === 0 : Math.abs(diff) < 0.005);

/** O valor do lado escrito como o bloco do cartão mostra. */
function sideValueText(kind: WidgetKind, v: number): string {
  if (kind === 'availability') return `${dec(v, 1)}%`;
  if (kind === 'mkbf') return `${int(v)} km`;
  return `${dec(v, 2)} ${v < 2 ? 'quebra' : 'quebras'} por carro`;
}

/** A mesma frase que o cartão escreve abaixo dos dois blocos: quem ficou acima e por quanto, e como cada um está contra a meta. */
function compareSentence(kind: WidgetKind, a: CompareSideName, b: CompareSideName, wa: WidgetLike, wb: WidgetLike): string {
  const va = compared(kind, wa);
  const vb = compared(kind, wb);
  const none = (side: CompareSideName, w: WidgetLike) => (noBreakKm(kind, w) ? `${side.label}: sem quebra no período (${noBreakKm(kind, w)} km rodados)` : `${side.label}: sem dados para este período`);
  if (va === null && vb === null) return noBreakKm(kind, wa) || noBreakKm(kind, wb) ? `${none(a, wa)}; ${none(b, wb)}.` : 'Sem dados para este período nos dois lados.';
  if (va === null) return `${none(a, wa)}.`;
  if (vb === null) return `${none(b, wb)}.`;
  const diff = shownCompared(kind, vb) - shownCompared(kind, va);
  const [hi, lo, vHi, vLo] = diff >= 0 ? [b, a, vb, va] : [a, b, va, vb];
  const pct = vLo !== 0 ? fmtDelta(((vHi - vLo) / Math.abs(vLo)) * 100) : null;
  const parts: string[] = [];
  if (tied(kind, diff)) {
    parts.push(kind === 'breakdowns' ? `${a.label} e ${b.word.slice(2)} tiveram as mesmas quebras por carro no período` : `${a.label} e ${b.word.slice(2)} empataram no período`);
  } else if (kind === 'availability') {
    const pts = dec(Math.abs(diff), 1);
    parts.push(`${cap(hi.word)} ficou ${pts} ${pts === '1,0' ? 'ponto' : 'pontos'} acima d${lo.word} no período`);
  } else if (kind === 'mkbf') {
    parts.push(`${cap(hi.word)} ficou ${int(Math.abs(diff))} km acima d${lo.word} no período${pct ? ` (${pct})` : ''}`);
  } else {
    const n = Math.abs(diff);
    parts.push(`${cap(hi.word)} teve ${dec(n, 2)} ${n < 2 ? 'quebra' : 'quebras'} por carro a mais que ${lo.word} no período${pct ? ` (${pct})` : ''}`);
  }
  const ta = sideTarget(kind, wa);
  const tb = sideTarget(kind, wb);
  if (ta !== null && tb !== null && wa.value !== null && wb.value !== null) {
    const okA = wa.value >= ta;
    const okB = wb.value >= tb;
    parts.push(okA && okB ? 'os dois acima da meta' : !okA && !okB ? 'os dois abaixo da meta' : `só ${okA ? a.word : b.word} acima da meta`);
  }
  return `${parts.join('; ')}.`;
}

/** MKBF sem quebra: os km rodados ("2.525"), lidos do detalhe que o WidgetsService escreve; nulo nos outros casos. */
function noBreakKm(kind: WidgetKind, w: WidgetLike): string | null {
  return kind === 'mkbf' && w.value === null ? (w.detail?.match(/^Sem quebra no período · ([\d.]+) km rodados/)?.[1] ?? null) : null;
}

/** O lado melhor neste indicador (nas quebras, o de menos quebras por carro); "empate" ou nulo sem dado. */
function betterSide(kind: WidgetKind, a: string, b: string, wa: WidgetLike, wb: WidgetLike): string | null {
  const va = compared(kind, wa);
  const vb = compared(kind, wb);
  if (va === null || vb === null) return null;
  const diff = shownCompared(kind, vb) - shownCompared(kind, va);
  if (tied(kind, diff)) return 'empate';
  return diff > 0 === (kind !== 'breakdowns') ? b : a;
}

/**
 * A meta de MKBF do carro na leitura da ficha dele: a da tecnologia do carro (o cartão do carro a
 * traz; sem ele, vale o cadastro). A frota inteira não tem meta única; quando o cartão da frota
 * abre por tecnologia, vai também o MKBF dos carros da mesma tecnologia, que é o par justo.
 */
export function mkbfCarTargetFacts(car: Pick<DashboardWidget, 'value' | 'mkbfTarget'> | null, fleet: Pick<DashboardWidget, 'mkbfByTechnology'> | null, technology: string | null | undefined) {
  const target = car?.mkbfTarget ?? mkbfTargetOfTechnology(technology);
  const same = fleet?.mkbfByTechnology?.find((t) => t.technology === technology);
  return {
    ...(target !== null ? { meta: `${int(target)} km`, ...(car?.value != null ? { situacaoDaMeta: car.value >= target ? 'na meta' : 'abaixo da meta' } : {}) } : {}),
    ...(same && same.mkbf !== null ? { frotaDaMesmaTecnologia: `${int(same.mkbf)} km (${MKBF_TECHNOLOGY_LABELS[same.technology].toLowerCase()}, ${same.vehicles} carros)` } : {}),
  };
}

/** As situações de meta de um cartão: a do número dele ou, no MKBF com as duas tecnologias, a de cada uma. */
function targetSituations(card: unknown): unknown[] {
  const c = card as { situacaoDaMeta?: unknown; metaPorTecnologia?: { tecnologias?: { situacaoDaMeta?: unknown }[] } };
  return [c.situacaoDaMeta, ...(c.metaPorTecnologia?.tecnologias ?? []).map((t) => t.situacaoDaMeta)];
}

/** A meta do lado: a do MKBF é a da tecnologia do lado (lado com diesel e elétrico não tem); a da disponibilidade vem da API para o recorte do lado; quebras não têm. */
function sideTarget(kind: WidgetKind, w: WidgetLike): number | null {
  if (w.value === null) return null;
  if (kind === 'mkbf') return w.mkbfTarget ?? null;
  if (kind === 'availability') return w.target ?? null;
  return null;
}

/** Um lado do Comparar com os números do bloco do cartão, já escritos. */
function compareSide(kind: WidgetKind, label: string, w: WidgetLike) {
  const cars = w.scope?.vehicles ?? null;
  const base = { lado: label, ...(cars !== null ? { carros: cars } : {}), ...periodOf({ requested: { from: w.from, to: w.to }, used: w.used, fellBack: w.fellBack }) };
  const now = compared(kind, w);
  if (now === null) {
    // MKBF sem quebra no lado: rodou sem quebrar, não é falta de dado.
    const kmRun = noBreakKm(kind, w);
    return kmRun ? { ...base, semQuebraNoPeriodo: { kmRodados: `${kmRun} km` } } : { ...base, semDados: true as const };
  }
  const before = kind === 'breakdowns' ? perCarOf(w.previous, w) : w.previous;
  const target = sideTarget(kind, w);
  return {
    ...base,
    valor: sideValueText(kind, now),
    ...(kind === 'breakdowns' ? { quebras: w.value } : {}),
    anterior: before === null ? null : sideValueText(kind, before),
    variacao: before === null || before === 0 ? 'sem período anterior para comparar' : fmtDelta(((now - before) / Math.abs(before)) * 100),
    ...(target !== null && w.value !== null
      ? { meta: kind === 'mkbf' ? `${int(target)} km` : `${target.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`, situacaoDaMeta: w.value >= target ? 'na meta' : 'abaixo da meta' }
      : {}),
    ...(kind === 'availability' && w.hoursPerCar != null
      ? { horasPorCarroDia: `≈ ${dec(w.hoursPerCar, 1)} h/dia por carro`, ...(w.targetHoursPerCar != null ? { metaHorasPorCarroDia: `${w.targetHoursPerCar.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} h/dia` } : {}) }
      : {}),
  };
}

const MONTHS_SHORT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
/** "2026-11" → "nov/2026", como o cartão escreve. */
const monthShort = (key: string) => `${MONTHS_SHORT[Number(key.slice(5, 7)) - 1] ?? key.slice(5, 7)}/${key.slice(0, 4)}`;

/**
 * O cartão das preventivas na leitura do cartão: os fatos do burndown (os mesmos da leitura da
 * seção e do agente) e, para o próximo passo, onde estão as vencidas do período no recorte pedido.
 */
export function burndownCardFacts(b: PreventiveBurndown) {
  // As atrasadas do período (as herdadas vêm à parte, em "herdadas"), no recorte pedido.
  const overdue = b.items.filter((i) => i.status === 'overdue' && !i.carried);
  const byPackage = new Map<string, number>();
  for (const i of overdue) byPackage.set(i.packageName, (byPackage.get(i.packageName) ?? 0) + 1);
  // "atrasadas" já vem com o nome do cartão (gatilho alcançado e sem serviço).
  const facts = burndownFacts(b);
  const periodo = b.range ? `${monthShort(b.fromMonth)} a ${monthShort(b.month)}` : monthShort(b.month);
  // De quem são os números, como o cartão está: a frota (ou o recorte), o pacote e o período, sempre com o mês.
  const who = [facts.recorte?.frota ? `recorte ${facts.recorte.frota}` : null, facts.recorte?.lote ? `lote ${facts.recorte.lote}` : null].filter(Boolean).join(' · ') || 'frota inteira';
  const escopo = [who, facts.recorte?.pacote ? `pacote ${facts.recorte.pacote}` : null, periodo].filter(Boolean).join(' · ');
  return {
    ...facts,
    escopo,
    periodo,
    ...(b.range ? { periodoDeVariosMeses: periodo } : {}),
    // Com um pacote escolhido, o cartão já é só dele: a lista por pacote não diria nada.
    atrasadasPorPacote: b.filter.package
      ? []
      : [...byPackage.entries()]
          .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0], 'pt-BR', { numeric: true }))
          .slice(0, 3)
          .map(([pacote, atrasadas]) => ({ pacote, atrasadas })),
    atrasadasSemParadaProgramada: overdue.filter((i) => !i.scheduleId).length,
    carrosComAtrasada: new Set(overdue.map((i) => i.vehicleId)).size,
  };
}

const LOT_NAME: Record<string, string> = { '80': 'AR9', '81': 'E8' };

/**
 * O cartão dos defeitos constatados em fatos para a ia.Transppass: o total contra o período
 * anterior, as famílias (as maiores, as que mais cresceram, as novas), as fichas fora do total e
 * os carros que mais repetem. Tudo como o cartão mostra; a IA só redige.
 */
export function defectsFacts(d: FoundDefects, group: FleetGroupFilter | null) {
  const pctOf = (share: number) => `${dec(share * 100, 1)}%`;
  const change = (cur: number, prev: number) => (prev === 0 ? (cur > 0 ? 'novo: nenhuma ficha no período anterior' : 'estável') : fmtDelta(((cur - prev) / prev) * 100));
  const car = (v: { ccoPrefix: string | null; code: string; count: number }) => `${v.ccoPrefix ?? v.code} (${v.count} ${v.count === 1 ? 'ficha' : 'fichas'})`;
  const examined = d.total + d.notDefect.count;
  const span = (w: { from: string; to: string }) => (w.from === w.to ? br(w.from) : `${br(w.from)} a ${br(w.to)}`);
  const recorte = [d.lot ? `lote ${LOT_NAME[d.lot] ?? d.lot}` : null, fleetText(group)].filter(Boolean).join(' · ');
  const family = (f: FoundDefects['families'][number]) => ({
    familia: f.label,
    fichas: f.count,
    parteDoTotal: pctOf(f.share),
    carros: f.vehicles,
    antes: f.previous,
    variacao: change(f.count, f.previous),
    ...(f.replaced > 0 ? { trocas: f.replaced } : {}),
    carrosQueMaisRepetem: f.topVehicles.slice(0, 3).map(car),
  });
  const grew = d.families
    .filter((f) => f.previous > 0 && f.count > f.previous && (f.count - f.previous) / f.previous >= 0.05)
    .sort((x, y) => y.count - y.previous - (x.count - x.previous) || y.count - x.count)
    .slice(0, 3);
  const fresh = d.families.filter((f) => f.previous === 0 && f.count > 0).slice(0, 3);
  return {
    indicador: 'Defeitos constatados nas fichas, agrupados por família de defeito semelhante',
    escopo: d.scope === 'breakdowns' ? 'só as quebras (fichas A, S e T)' : 'todas as fichas com defeito constatado',
    ...(recorte ? { recorte, ...(d.fleetScope ? { carrosNoRecorte: `${d.fleetScope.vehicles} de ${d.fleetScope.fleet} carros da frota` } : {}) } : {}),
    ...periodOf({ requested: d.requested, used: d.used, fellBack: d.fellBack }),
    periodoAnterior: span(d.previousRange),
    fichasComDefeito: d.total,
    fichasComDefeitoAntes: d.previousTotal,
    variacao: change(d.total, d.previousTotal),
    carrosComDefeito: d.vehicles,
    ...(d.vehicles > 0 ? { fichasPorCarro: dec(d.total / d.vehicles, 1) } : {}),
    familias: d.families.length,
    maioresFamilias: d.families.slice(0, 4).map(family),
    queMaisCresceram: grew.map((f) => ({ ...family(f), aMais: f.count - f.previous })),
    familiasNovas: fresh.map(family),
    semDefeito: {
      fichas: d.notDefect.count,
      parteDoExaminado: examined > 0 ? pctOf(d.notDefect.count / examined) : '0%',
      motivos: d.notDefect.items.slice(0, 3).map((i) => `${i.label} (${i.count})`),
    },
    semCodigo: d.unclassified,
  };
}

/**
 * O cartão do custo de manutenção em fatos para a ia.Transppass: a fatia da preventiva, os três
 * lados (preventiva, On-Condition, corretiva) com o custo por km, a variação contra o período anterior e os grupos de peça que mais pesam
 * na corretiva. Tudo escrito como o cartão mostra; a IA só redige.
 */
export function costFacts(d: MaintenanceCost, group: FleetGroupFilter | null) {
  const pctOf = formatSharePct;
  const span = (w: { from: string; to: string }) => (w.from === w.to ? br(w.from) : `${br(w.from)} a ${br(w.to)}`);
  const side = (s: MaintenanceCost['preventive']) => ({ valor: formatReaisShort(s.cost), ...(s.perKm !== null ? { porKm: formatReaisPerKm(s.perKm) } : {}) });
  const escopo = d.vehicle
    ? `carro ${d.vehicle.ccoPrefix ?? d.vehicle.code}`
    : group
      ? `recorte da frota: ${fleetText(group)}${d.fleetScope ? ` (${d.fleetScope.vehicles} de ${d.fleetScope.fleet} carros da frota)` : ''}`
      : 'frota inteira';
  if (d.total <= 0) return { indicador: 'Custo de manutenção (peças): preventiva × pneus × corretiva', escopo, ...periodOf(d), semDados: 'sem dados para este período' };
  return {
    indicador: 'Custo de manutenção (peças): preventiva × pneus × corretiva',
    escopo,
    ...periodOf(d),
    periodoAnterior: span(d.previousRange),
    custoTotal: formatReaisShort(d.total),
    fatiaDaPreventiva: d.preventiveShare !== null ? pctOf(d.preventiveShare) : null,
    ...(d.previous.preventiveShare !== null ? { fatiaDaPreventivaAntes: pctOf(d.previous.preventiveShare) } : {}),
    variacaoDaFatia: d.shareDelta !== null ? fmtDelta(d.shareDelta).replace('%', ' pp') : 'sem custo no período anterior',
    preventiva: side(d.preventive),
    pneus: { ...side(d.onCondition), oQueE: 'pneu e recapagem trocados pelo estado, fora de ficha de quebra (pneu que estourou segue corretiva)' },
    corretiva: side(d.corrective),
    ...(d.km > 0 ? { kmRodados: `${int(d.km)} km` } : { kmRodados: 'sem km no período' }),
    ondeACorretivaMaisGasta: d.topCorrective.map((c) => ({ grupo: c.label, valor: formatReaisShort(c.cost), fatiaDaCorretiva: pctOf(c.share) })),
  };
}

/** Mesma combinação de cartões, mesma chave: a ordem dos cartões na tela não muda a leitura. */
function dedupe(refs: SectionRef[]): SectionRef[] {
  const seen = new Map<string, SectionRef>();
  for (const r of refs) seen.set(refKey(r), r);
  return [...seen.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, r]) => r);
}

/** O cartão na chave: período, carro e, como ele mede, o recorte e o par do Comparar. */
function refKey(r: IaWidgetRef & Partial<SectionRef>): string {
  const { group, compare } = scopeOf(r);
  return `${r.kind}|${r.from}|${r.to}|${r.vehicleId ?? ''}|${groupKey(group)}|${compare ?? ''}`;
}

function hash(refs: (IaWidgetRef & Partial<SectionRef>)[]): string {
  const h = createHash('sha1');
  for (const r of refs) h.update(`${refKey(r)};`);
  return h.digest('hex').slice(0, 16);
}

function parseJson<T extends z.ZodTypeAny>(text: string, schema: T): { ok: true; data: z.infer<T> } | { ok: false; reason: string } {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, reason: 'sem objeto JSON' };
  try {
    const parsed = schema.safeParse(JSON.parse(cleaned.slice(start, end + 1)));
    if (parsed.success) return { ok: true, data: parsed.data as z.infer<T> };
    return { ok: false, reason: parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  } catch (err) {
    return { ok: false, reason: `JSON inválido: ${err instanceof Error ? err.message.slice(0, 80) : 'erro'}` };
  }
}
