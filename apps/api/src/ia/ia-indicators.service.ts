import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  formatDuration,
  IA_INDICATORS_TTL_MINUTES,
  IA_NAME,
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
} from '@app/shared';
import { WidgetsService } from '../dashboard/widgets.service';
import { ImpactService } from '../dashboard/impact.service';
import { PreventiveBurndownService } from '../dashboard/preventive-burndown.service';
import { PrismaService } from '../prisma/prisma.service';
import { isManualWorkOrder } from '../common/manual-work-order';
import { MaterialsService } from '../materials/materials.service';
import { SchedulingService } from '../scheduling/scheduling.service';
import { QueueService } from '../queue/queue.service';
import { VehiclesService } from '../vehicles/vehicles.service';
import { IA_PROVIDER, describeProviderError, type IaProvider } from './ia-provider';
import { burndownFacts } from './preventive-facts';

const TONE = z.enum(['good', 'bad', 'warn', 'info']);
const sectionSchema = z.object({
  summary: z.string().trim().min(10).max(600),
  items: z.array(z.object({ kind: z.string(), tone: TONE, title: z.string().trim().min(3).max(140), text: z.string().trim().min(3).max(400) })).min(1).max(6),
});
const cardSchema = z.object({ text: z.string().trim().min(10).max(500), tone: TONE });
const pageSchema = z.object({
  summary: z.string().trim().min(10).max(700),
  items: z.array(z.object({ tone: TONE, title: z.string().trim().min(3).max(140), text: z.string().trim().min(3).max(420) })).min(1).max(6),
});

const impactSchema = z.object({
  summary: z.string().trim().min(10).max(420),
  items: z.array(z.object({ tone: TONE, title: z.string().trim().min(3).max(110), text: z.string().trim().min(3).max(340) })).min(1).max(3),
});

const LABELS: Record<WidgetKind, string> = {
  mkbf: 'MKBF (km rodados entre quebras)',
  breakdowns: 'Quebras (retornos não programados)',
  km: 'Km rodados',
  availability: 'Disponibilidade operacional (horas disponíveis ÷ horas exigidas: 24 h por carro e por dia menos abastecimento e manobra (30 min no diesel, 2 h 30 no elétrico), limpeza (10 min) e o tempo real de preventiva apurado no dia (hora real da OS preventiva, sem teto, ou, sem OS, o dia parado com ficha PV, mesmo com outras fichas nele, limitado à duração típica de 7 h, com o resto desse dia como perda); a média de 7 h por carro no mês só entra no dia sem apuração; perde só a manutenção não programada; meta de 20 h/dia por carro no diesel e 18 h/dia no elétrico, em "target" já convertida em %; estimada pela operação e pelas fichas até a oficina liberar as OS no sistema)',
  fleetReady: 'Frota apta na saída (carros aptos às 4h ÷ frota em operação; estimada pela operação e pelas fichas)',
  lostTrips: 'Viagens perdidas',
  tripsDone: 'Viagens cumpridas (realizadas ÷ programadas)',
  downtime: 'Tempo parado por OS (média, da entrada na garagem à liberação; só OS de quebra ou preventiva: a aberta à mão não conta o carro como parado)',
  woReleased: 'OS liberadas',
  woOpened: 'OS abertas',
  rescues: 'Socorros',
  fieldResolution: 'Resolvidos na rua',
  triageSla: 'SLA de triagem (mediana do registro à decisão)',
  rework: 'Retrabalho (reprovações ÷ inspeções)',
  consumptionDiesel: 'Consumo diesel (km/l)',
  consumptionEbus: 'Consumo eBUS (kWh/km)',
  topFailures: 'Maiores falhas',
};

const SYSTEM = `Você é a ${IA_NAME}, agente de PCM da Transppass (ônibus urbanos, São Paulo). Você lê os indicadores que a equipe de manutenção montou no Dashboard e escreve, em português do Brasil, o que eles estão dizendo. Nunca invente número, data, carro, linha ou causa: use só o que está nos dados. Números no padrão brasileiro (1.366.513 km; 3,2%; 1,70 km/l), datas como 18/11. Tom de analista experiente, direto, sem floreio, sem saudação. Sua identidade é só ${IA_NAME}; nunca cite fornecedor nem modelo, nem o nome do sistema de origem dos dados (ERP, JB): diga "a remessa de dados". Quando um cartão traz "fellBack", o período pedido não tinha dado e o número é do último dia/janela com dado ("used"): diga isso. Quando traz "neverHadData", o indicador não tem dado em data nenhuma: não trate como zero nem como problema de desempenho. Cartão sem "neverHadData" e sem valor ("value" nulo) só não tem dado no período escolhido: diga "sem dados para este período" e nunca que o indicador não tem registro, ainda não começou ou não existe no sistema.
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
      if (!facts) throw new ServiceUnavailableException('Não há dado neste período para a ia.Transppass ler.');
      const prompt = `Leia a análise de impacto abaixo (JSON): ela abre o indicador do período por carro, e todos os números já estão calculados e escritos como devem aparecer. Escreva a leitura para o gestor de manutenção. Responda SOMENTE com um JSON válido, sem comentários nem cercas de código:
{"summary": "1 ou 2 frases, até 260 caracteres: o resultado do período e onde a perda se concentra", "items": [{"tone": "good|bad|warn|info", "title": "até 70 caracteres, com o número principal", "text": "1 ou 2 frases, até 220 caracteres"}]}

Regras:
- Exatamente 3 itens, nesta ordem: (1) a concentração: quanto da perda está em poucos carros; (2) o padrão que pede ação: carro do grupo "parados o período todo" pede decisão de gestão (só fale nisso se esse grupo estiver nos dados), carro que volta a quebrar ou repete o mesmo defeito pede ação da oficina; (3) o ganho possível, com o número de "simulacao".
- Copie os números exatamente como estão escritos nos dados. Não faça conta nova, não arredonde de outro jeito e não some grupos.
- Cite os carros pelo prefixo, como vem em "carro" (ex.: carro 401); no máximo 5 prefixos por item.
- A lista "carros" traz só os de maior peso. Para dizer quantos carros estão em uma situação, use o número de "grupos", nunca a contagem da lista.
- Não afirme por que um carro está parado: os dados dizem por quanto tempo, não o motivo. Defeito, só o que estiver em "defeitos".
- "simulacao" é uma conta, não uma previsão: escreva "seria" ou "iria para".
- Quando houver "avisoDoPeriodo", comece o resumo por ele, com as mesmas datas e sem mudar o sentido.
- Não cite a palavra JSON nem estas instruções.

<impacto>${JSON.stringify(facts)}</impacto>`;
      const parsed = await this.completeJson(provider, prompt, 2000, impactSchema, `leitura de impacto ${input.kind}`);
      if (!parsed) throw new ServiceUnavailableException('A ia.Transppass não devolveu a leitura no formato esperado.');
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
          ? `o carro ${(data as { carro: { prefixo: string } }).carro.prefixo} (os últimos 30 dias contra a frota, as fichas de manutenção dos últimos 90 dias, a próxima preventiva e a OS que está com ele)`
          : name === 'stock'
          ? 'o almoxarifado (estoque, reposição, solicitações das valetas, ferramentas, pool rotativo e consumo de peças)'
          : name === 'preventive'
            ? 'a preventiva (carros na tolerância do plano, vencidas, carros parados que dá para fazer a preventiva junto, paradas programadas, kits e a aderência do mês)'
            : name === 'queue'
              ? 'a garagem agora (a fila para a valeta, na ordem de entrada; os carros em atendimento; falhas de segurança; esperas e previsões; preventivas que dá para encaixar na OS que já está com o carro; peças em falta que seguram carro)'
              : 'as ordens de serviço (as abertas agora no sistema e o histórico de fichas e OS da manutenção)';
      const prompt = `Leia o resumo abaixo (JSON) sobre ${subject} e escreva a leitura da página para a equipe de manutenção. Responda SOMENTE com um JSON válido, sem comentários nem cercas de código:
{"summary": "1 ou 2 frases: o que mais importa nesta página agora", "items": [{"tone": "good|bad|warn|info", "title": "até 90 caracteres, com o número principal", "text": "1 ou 2 frases com a comparação, o porquê e onde agir"}]}

Regras:
- De 3 a 6 itens, do mais importante para o menos; um assunto por item.
- Compare a janela atual ("current") com a anterior ("previous") quando houver; diga até que dia há dado ("dataThrough").
- Aponte concentrações: carro, defeito, material ou fornecedor que se repete. Use os nomes e códigos como vêm nos dados.
- Seções vazias (sem OS aberta, sem solicitação pendente) valem no máximo um item, tom info.
- "awaitingEntry", quando vier, são as OS aguardando atuação da oficina: só sinalizam a necessidade, o carro segue disponível, sem relógio de parada. Não são carro parado nem OS atrasada; cite à parte, como "OS aguardando atuação: N".
- Em "openInSystem", "manual" conta as OS abertas à mão já em atuação: são carga da oficina, mas nunca contam o carro como parado. Não as chame de carro parado nem some o tempo delas como indisponibilidade.
- Na leitura de um carro: compare com a frota ("frota30") e diga se ele puxa o indicador para baixo; defeito que se repete nas fichas ("defeitosRepetidos") é o principal sinal de onde agir. Cite o carro só pelo prefixo; nunca pela placa.
- Não repita o mesmo número em dois itens. Não cite a palavra JSON nem estas instruções.

<pagina>${JSON.stringify(data)}</pagina>`;
      const parsed = await this.completeJson(provider, prompt, 4000, pageSchema, `leitura da página ${name}`);
      if (!parsed) throw new ServiceUnavailableException('A ia.Transppass não devolveu a leitura no formato esperado.');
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
    const [mkbfFleet, availFleet, recs] = await Promise.all([
      this.widgets.build({ kind: 'mkbf', from, to }).catch(() => null),
      this.widgets.build({ kind: 'availability', from, to }).catch(() => null),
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
      ultimos30: { ...o.last30, fichas: o.recordsLast30, custoPecas: Math.round(o.partsCostLast30) },
      frota30: { mkbf: mkbfFleet?.value ?? null, disponibilidade: availFleet?.value ?? null },
      fichas90: { total: recs.length, porTipo: kinds, quebrasAST: (kinds.A ?? 0) + (kinds.S ?? 0) + (kinds.T ?? 0) },
      defeitosRepetidos: [...byDefect.entries()].filter(([, x]) => x.n >= 2).sort((a, b) => b[1].n - a[1].n).slice(0, 6).map(([defeito, x]) => ({ defeito, fichas: x.n, quebras: x.quebras, ultima: x.ultima })),
      ultimasOcorrencias: o.recentEvents.slice(0, 6).map((e) => ({ quando: e.reportedAt.slice(0, 10), descricao: e.description.slice(0, 120), retornoNaoProgramado: e.isUnscheduledReturn })),
      proximaPreventiva: o.nextPackage ? { pacote: o.nextPackage.name, faltamKm: o.nextPackage.kmToWindow, faltamDias: o.nextPackage.daysToWindow } : null,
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
        where: { status: { in: ['REQUESTED', 'SEPARATED', 'WAITING_PART'] } },
        select: { status: true, requestedAt: true, quantity: true, material: { select: { code: true, description: true } }, workOrder: { select: { code: true, vehicle: { select: { code: true, ccoPrefix: true } } } } },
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
        note: 'O sistema não registra pedido de compra ao fornecedor; bayRequestsWaiting conta solicitações das valetas (mecânicos) que esperam o material, não compras.',
        withBayRequestsWaiting: kanban.filter((k) => k.pendingRequests > 0).length,
        mostCritical: [...kanban].sort((a, b) => a.stockQty / Math.max(1, a.reorderPoint) - b.stockQty / Math.max(1, b.reorderPoint)).slice(0, 8).map((k) => ({ code: k.code, material: k.description, stock: k.stockQty, reorderPoint: k.reorderPoint, supplier: k.supplierName, supplierSlaDays: k.supplierSlaDays, abc: k.abcClass, bayRequestsWaiting: k.pendingRequests })),
      },
      requestsFromBays: {
        pending: requests.length,
        byStatus: Object.entries(requests.reduce<Record<string, number>>((a, r) => ({ ...a, [r.status]: (a[r.status] ?? 0) + 1 }), {})).map(([status, n]) => ({ status, n })),
        oldest: requests.slice(0, 5).map((r) => ({ material: `${r.material.code} ${r.material.description}`, os: r.workOrder?.code ?? null, car: r.workOrder?.vehicle.ccoPrefix ?? r.workOrder?.vehicle.code ?? null, waitingFor: formatDuration((now.getTime() - r.requestedAt.getTime()) / 60_000), status: r.status })),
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
    const key = `section:${hash(refs)}${cut ? `:pb:${cut.month}:${cut.lot ?? ''}:${fleet}:${await this.burndown.goal()}:${cut.package ?? ''}` : ''}`;
    return this.cached(key, input.force, async (provider) => {
      const [cards, b] = await Promise.all([Promise.all(refs.map((r) => this.snapshot(r))), cut ? this.burndown.build(cut) : null]);
      // Pacote sem janela neste mês: o cartão volta para todos os pacotes, e a leitura é a de todos, como ele mostra.
      if (b && cut?.package && !b.packages.includes(cut.package)) return this.section({ ...input, preventiveBurndown: { ...cut, package: undefined } });
      // Os mesmos fatos que a ferramenta do agente devolve.
      const pb = b ? { kind: 'preventiveBurndown' as const, ...burndownFacts(b) } : null;
      const data = pb ? [...cards, pb] : cards;
      // Com um ou dois cartões na tela (só o burndown, por exemplo) não há três assuntos para pedir.
      const count = data.length < 3 ? 'Um item por cartão, do mais importante para o menos.' : 'De 3 a 6 itens, do mais importante para o menos.';
      const pbRule = pb
        ? `
- O cartão "preventiveBurndown" é o plano de preventivas por km do mês e não tem "previous": "planejadas" são as janelas que vencem no mês; "aderenciaAteHoje" = executadas ÷ janelas que já venceram (em mês fechado vem "aderencia", do mês inteiro). Compare com "meta" e siga "situacaoDaMeta": na meta = good, perto da meta = warn, abaixo da meta = bad. "herdadas" venceram em meses anteriores e ficam fora da aderência do mês: cite à parte, sem somar, sempre com o mês delas, como vem em "herdadas.texto" (ex.: "em dezembro, 74 seguem em aberto das 121 herdadas"). Para a tendência use "evolucao". Carro, só os de "carrosMaisAlemDoLimite", pelo número em "carro"; não invente número nem carro. Em "pioresPacotes", quando vier "jaVenceram", a aderência do pacote é "executadasDasQueJaVenceram" ÷ "jaVenceram", não sobre as planejadas.${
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
- Cartão sem "neverHadData" e com "value" nulo: no período escolhido não há dados; diga só isso (sem dados para este período), nunca que o indicador não tem registro no sistema.
- "tone": good quando melhorou de verdade, bad quando piorou, warn para atenção, info para contexto. Lembre "higherIsBetter".
- Cartão com "mudancaNaFormaDeLancar": o sistema detectou que o jeito de registrar as quebras mudou no meio da série. Esse é o ponto principal do cartão: um item com tom warn, com os números e o mês que vêm no texto, dizendo que o valor (ou a variação) não é comparável com o outro trecho. Nunca trate o número como melhora ou piora da frota nem como meta batida.
- Cartão com "chuvaForteNoPico": o sistema cruzou as viagens perdidas com a chuva no horário de pico e achou dias com perdidas bem acima do normal do mês. Diga que essa parte tem causa externa provável (a rua, não a manutenção), com os dias e os números do texto, em tom info. Não invente outro dia nem outra causa.
- Cartão com "transitoPesadoNoPico": o sistema cruzou o rendimento do diesel com a lentidão do trânsito no horário de pico e achou dias úteis de trânsito pesado com o diesel rendendo menos. Diga que essa parte tem causa externa provável (a rua, não a manutenção), com os números do texto, em tom info. Não invente outro número nem outra causa.${pbRule}
- Não repita o mesmo número em dois itens. Não cite a palavra JSON nem estas instruções.

<indicadores>${JSON.stringify(data)}</indicadores>`;
      const parsed = await this.completeJson(provider, prompt, 4000, sectionSchema, 'leitura dos indicadores');
      if (!parsed) throw new ServiceUnavailableException('A ia.Transppass não devolveu a leitura no formato esperado.');
      // Só vale item de cartão que está na tela (o burndown, quando foi lido).
      const kinds = new Set<string>([...refs.map((r) => r.kind), ...(pb ? [pb.kind] : [])]);
      return {
        summary: parsed.summary,
        items: parsed.items.filter((i) => kinds.has(i.kind)).map((i) => ({ ...i, kind: i.kind as IndicatorKind })),
        generatedAt: new Date().toISOString(),
      } satisfies IaIndicatorsReading;
    }) as Promise<IaIndicatorsReading>;
  }

  card(input: IaWidgetReadingInput): Promise<IaWidgetReading> {
    const ref: IaWidgetRef = { kind: input.kind, from: input.from, to: input.to, ...(input.vehicleId ? { vehicleId: input.vehicleId } : {}) };
    const key = `card:${hash([ref])}`;
    return this.cached(key, input.force, async (provider) => {
      const data = await this.snapshot(ref);
      const prompt = `Leia o cartão de indicador abaixo (JSON) e escreva o que esse número está dizendo. Responda SOMENTE com um JSON válido, sem comentários nem cercas de código: {"text": "2 ou 3 frases, até 320 caracteres: o número, a comparação com o período anterior, o que a série mostra (pico, queda, dia atípico) e, se houver, onde olhar", "tone": "good|bad|warn|info"}

Se o cartão trouxer "mudancaNaFormaDeLancar", comece por isso (tom warn): a forma de lançar as quebras mudou e o número não é comparável com o outro trecho; use os números e o mês do texto; nunca trate como melhora ou piora da frota.
Se trouxer "chuvaForteNoPico", diga que parte das perdidas tem causa externa provável (chuva forte no horário de pico, a rua e não a manutenção), com os dias e números do texto.
Se trouxer "transitoPesadoNoPico", diga que parte da queda no rendimento do diesel tem causa externa provável (trânsito pesado no horário de pico, a rua e não a manutenção), com os números do texto.

<cartao>${JSON.stringify(data)}</cartao>`;
      const parsed = await this.completeJson(provider, prompt, 1500, cardSchema, `leitura do cartão ${ref.kind}`);
      if (!parsed) throw new ServiceUnavailableException('A ia.Transppass não devolveu a leitura no formato esperado.');
      return { text: parsed.text, tone: parsed.tone, generatedAt: new Date().toISOString() } satisfies IaWidgetReading;
    }) as Promise<IaWidgetReading>;
  }

  /** O cartão como a tela o vê, enxuto para o prompt. */
  private async snapshot(ref: IaWidgetRef) {
    const w: DashboardWidget = await this.widgets.build({ kind: ref.kind, from: ref.from, to: ref.to, ...(ref.vehicleId ? { vehicleId: ref.vehicleId } : {}) });
    const points = (w.series?.points ?? []).filter((p) => p.value !== null);
    // O carro vai pelo prefixo do CCO. Indicador de tempo vai já escrito no formato do sistema ("184h24"),
    // com a variação pronta: o valor cru em minutos virava "11.064 min por OS" na leitura.
    const car = ref.vehicleId ? await this.prisma.vehicle.findUnique({ where: { id: ref.vehicleId }, select: { code: true, ccoPrefix: true } }) : null;
    const time = w.unit === 'minutes';
    const shown = (n: number | null) => (n === null ? null : time ? formatDuration(n) : n);
    const changePct = time && w.value !== null && w.previous !== null && w.previous !== 0 ? Math.round(((w.value - w.previous) / w.previous) * 1000) / 10 : undefined;
    return {
      kind: w.kind,
      indicator: LABELS[w.kind],
      unit: time ? 'tempo (já escrito: use como está)' : w.unit,
      requested: { from: w.from, to: w.to },
      used: w.used,
      fellBack: w.fellBack,
      neverHadData: w.neverHadData ?? false,
      // Fato pronto do sistema (detecção na API): o período toca uma mudança na forma de lançar.
      ...(w.notes?.length ? { mudancaNaFormaDeLancar: w.notes } : {}),
      // Fato pronto do sistema: dias de chuva forte no pico com perdidas bem acima do normal do mês.
      ...(w.weatherNotes?.length ? { chuvaForteNoPico: w.weatherNotes } : {}),
      ...(w.trafficNotes?.length ? { transitoPesadoNoPico: w.trafficNotes } : {}),
      scope: w.vehicleCode ? `carro ${car?.ccoPrefix ?? w.vehicleCode}` : 'frota',
      value: shown(w.value),
      previous: shown(w.previous),
      ...(changePct !== undefined ? { changePct } : {}),
      higherIsBetter: w.higherIsBetter,
      // Meta e horas por carro da disponibilidade: o número que a leitura compara.
      ...(w.target != null ? { meta: w.target } : {}),
      ...(w.hoursPerCar != null ? { horasPorCarroDia: w.hoursPerCar, metaHorasPorCarroDia: w.targetHoursPerCar ?? null } : {}),
      detail: w.detail,
      series: w.series ? { bucket: w.series.bucket, points: points.slice(-40).map((p) => [p.key, time ? formatDuration(p.value as number) : Math.round((p.value as number) * 100) / 100]) } : null,
    };
  }

  private async cached<T>(key: string, force: boolean, make: (provider: IaProvider) => Promise<T>): Promise<T> {
    if (!this.provider) throw new ServiceUnavailableException('A ia.Transppass está desligada nesta instalação. Avise o administrador do sistema.');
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
      const out = await provider.complete({ system: SYSTEM, prompt, maxTokens });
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
      ? `o período pedido vai até ${br(a.requested.to)}, mas só há dado até ${br(a.used.to)}`
      : `não há dado em ${span(a.requested)}; a análise é de ${span(a.used)}, o período mais recente com dado`;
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
      ? { meta: `${dec(a.target * 100, 1)}%${a.targetHoursPerCar !== null ? ` (${dec(a.targetHoursPerCar, 1)} h/dia por carro: 20 h no diesel, 18 h no elétrico)` : ''}` }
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

/** Mesma combinação de cartões, mesma chave: a ordem dos cartões na tela não muda a leitura. */
function dedupe(refs: IaWidgetRef[]): IaWidgetRef[] {
  const seen = new Map<string, IaWidgetRef>();
  for (const r of refs) seen.set(`${r.kind}|${r.from}|${r.to}|${r.vehicleId ?? ''}`, r);
  return [...seen.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, r]) => r);
}

function hash(refs: IaWidgetRef[]): string {
  const h = createHash('sha1');
  for (const r of refs) h.update(`${r.kind}|${r.from}|${r.to}|${r.vehicleId ?? ''};`);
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
