import { brandPayload, currentBrand, iaName } from '../common/brand';
import { Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { formatDuration, garageFlowReading, garageFlowRunningPct, IA_DAY_READING_TTL_MINUTES, type BoardInsight, type GarageFlow, type IaReading, type IaReadingKind, type IaUsage } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { BoardService } from '../metrics/board.service';
import { DashboardService } from '../dashboard/dashboard.service';
import { PreventiveBurndownService } from '../dashboard/preventive-burndown.service';
import { GarageFlowService } from '../dashboard/garage-flow.service';
import { STOPS_VEHICLE, ROOT_WORK_ORDER } from '../common/manual-work-order';
import { RUNNING_TARGET_PCT, STAGE_LABEL, ringSituation } from './tools/fleet-now';
import { IA_PROVIDER, describeProviderError, type IaProvider } from './ia-provider';
import { burndownDayFacts, type PreventiveDayFacts } from './preventive-facts';
import { COVERAGE_RULE_SHORT } from './coverage-guard';
import { plainBoardInsights } from './board-reading';
import { STREET_RULE_SHORT } from './street-guard';

const insightSchema = z.object({
  kind: z.enum(['day', 'fleet', 'failures', 'mkbf', 'trips', 'consumption', 'data']),
  tone: z.enum(['info', 'good', 'warn', 'bad']),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
  title: z.string().trim().min(3).max(160),
  text: z.string().trim().min(3).max(600),
});
const readingSchema = z.object({
  summary: z.string().trim().min(10).max(900),
  insights: z.array(insightSchema).min(1).max(8),
});
/** A frase do dia: só o parágrafo, curto o bastante para caber numa linha do Dashboard. */
const DAY_SUMMARY_MAX = 360;
const dayReadingSchema = z.object({ summary: z.string().trim().min(10).max(DAY_SUMMARY_MAX) });
/**
 * Teto de tokens da frase do dia. O raciocínio do modelo (sempre ligado) gasta deste mesmo teto
 * antes do texto: com 600, a resposta vinha cortada no meio do JSON ou só com raciocínio, vazia.
 * O texto em si é curto; o teto é folga para o raciocínio, não convite para escrever mais.
 */
const DAY_MAX_TOKENS = 4000;
const DAY_RETRY_MAX_TOKENS = 8000;

/**
 * Fase 2: a leitura do mês redigida pela ia.Transppass.
 *
 * O quadro do mês continua sendo calculado pelas regras do sistema; o que o
 * modelo faz é ler esses números (e a leitura de regras) e escrever a
 * narrativa: um parágrafo de abertura e até oito itens, no mesmo formato que
 * a tela já mostra. Fica gravada por mês; sem leitura gravada (ou sem
 * provedor), a tela mostra a leitura de regras. Roda toda noite para o mês
 * corrente e pode ser pedida na hora pela API.
 */
@Injectable()
export class IaReadingsService {
  private readonly log = new Logger('ia.Transppass');
  private readonly hour: number;
  private running = false;
  /** A frase do dia em redação: quem pedir enquanto isso espera a mesma, em vez de disparar outra. */
  private dayInFlight: Promise<IaReading> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly board: BoardService,
    private readonly config: ConfigService,
    @Inject(IA_PROVIDER) private readonly provider: IaProvider | null,
    private readonly dashboard: DashboardService,
    private readonly burndown: PreventiveBurndownService,
  ) {
    this.hour = Number(this.config.get('IA_READING_HOUR') ?? 3);
  }

  async get(kind: IaReadingKind, key: string): Promise<IaReading> {
    const r = await this.prisma.aiReading.findUnique({ where: { kind_key: { kind, key } } });
    if (!r) throw new NotFoundException(kind === 'day' ? 'Sem leitura redigida para este dia' : 'Sem leitura redigida para este mês');
    return toReading(r);
  }

  async remove(kind: IaReadingKind, key: string): Promise<void> {
    await this.prisma.aiReading.deleteMany({ where: { kind, key } });
  }

  /**
   * A frase que abre o Dashboard: a de hoje, se foi redigida há menos de uma
   * hora; senão redige agora (uma redação por vez) e grava. Sem provedor, vale
   * a última gravada; sem nenhuma, 404 e a tela segue sem a frase.
   */
  async today(): Promise<IaReading> {
    const now = new Date();
    const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const existing = await this.prisma.aiReading.findUnique({ where: { kind_key: { kind: 'day', key } } });
    const fresh = existing && now.getTime() - existing.generatedAt.getTime() < IA_DAY_READING_TTL_MINUTES * 60_000;
    if (fresh || !this.provider) {
      if (existing) return toReading(existing);
      throw new NotFoundException('Sem leitura do dia');
    }
    if (!this.dayInFlight) {
      this.dayInFlight = this.generate('day', key).finally(() => {
        this.dayInFlight = null;
      });
    }
    try {
      // Redigida a pedido de outra pessoa, talvez de outra marca: o nome é o de quem lê.
      return brandPayload(await this.dayInFlight);
    } catch (err) {
      // Falhou agora, mas havia uma de mais cedo: melhor a de uma hora atrás do que nenhuma.
      if (existing) return toReading(existing);
      throw err;
    }
  }

  /** Redige (ou redige de novo) a leitura de um mês, ou a frase de um dia, e grava. */
  async generate(kind: IaReadingKind, key: string): Promise<IaReading> {
    if (!this.provider) throw new ServiceUnavailableException(`A ${iaName()} está desligada nesta instalação. Avise o administrador do sistema.`);
    if (kind === 'day') return this.generateDay(key);
    if (kind !== 'month') throw new NotFoundException('Tipo de leitura desconhecido');
    const b = await this.board.board(key);
    const days = b.days.filter((d) => !d.empty);
    const data = {
      month: b.month,
      from: b.from,
      to: b.to,
      lastDataDate: b.lastDataDate,
      daysWithData: days.length,
      // Quebras e MKBF contam só até o último dia com km e fichas de quebra: a média por dia usa estes dias.
      failuresThrough: b.mkbfThrough?.day ?? null,
      daysCountedInFailures: days.filter((d) => !d.mkbfPending).length,
      totals: b.totals,
      previousMonth: b.previousMonth,
      previous: b.previous,
      worstFleetDays: [...days].filter((d) => d.fleet.pct !== null).sort((a, c) => (a.fleet.pct as number) - (c.fleet.pct as number)).slice(0, 3).map((d) => ({ date: d.date, weekday: d.weekday, holiday: d.holiday, pct: d.fleet.pct, covered: d.fleet.covered, programmed: d.fleet.programmed, note: d.fleet.note })),
      worstFailureDays: [...days].filter((d) => !d.mkbfPending).sort((a, c) => c.failures - a.failures).slice(0, 3).map((d) => ({ date: d.date, weekday: d.weekday, failures: d.failures, km: d.km })),
      holidays: days.filter((d) => d.holiday).map((d) => ({ date: d.date, holiday: d.holiday, tripsPlanned: d.trips.planned, tripsPct: d.trips.pct, fleetPct: d.fleet.pct })),
      worstLines: b.worstLines.slice(0, 5),
      consumption: b.consumption,
      history: b.history.slice(-6),
      // A leitura de regras: a verdade apurada pelo sistema, que o modelo reescreve sem alterar número.
      insights: plainBoardInsights(await this.rulesInsights(b), b),
    };
    const system = `Você é a ${iaName()}, agente de PCM ${currentBrand().iaCompany}. Você redige a leitura mensal dos indicadores para a equipe de manutenção e a gestão, em português do Brasil, a partir dos números que recebe. Nunca invente número, data, carro ou linha: use só o que está nos dados. Números no padrão brasileiro (1.366.513 km; 3,2%; 1,70 km/l), datas como 18/11. Tom de analista experiente, direto, sem floreio. Nunca cite o nome do sistema de origem dos dados (ERP, JB), e não descreva de onde nem como os dados entram no sistema. ${COVERAGE_RULE_SHORT} O sistema registra a chuva (medida na região da garagem) e a lentidão do trânsito da CET por dia, mas esta leitura não recebe esses dados: não atribua nenhum número a chuva ou a trânsito e nunca escreva que o sistema não registra chuva ou trânsito; para o que aconteceu na rua num dia, a consulta é feita no chat.`;
    const prompt = `Escreva a leitura do mês ${b.month} a partir dos dados abaixo (JSON). Responda SOMENTE com um JSON válido, sem comentários nem cercas de código, neste formato:
{"summary": "parágrafo de abertura, 2 a 3 frases, o mês em uma leitura: o que foi bem, o que preocupa, o que explica", "insights": [{"kind": "day|fleet|failures|mkbf|trips|consumption|data", "tone": "info|good|warn|bad", "date": "AAAA-MM-DD ou null", "title": "até 90 caracteres, com o número principal", "text": "1 a 3 frases com o porquê e a comparação"}]}

Regras:
- De 4 a 8 itens, do mais importante para o menos. Um item por assunto: MKBF, quebras, frota, viagens, consumo, dias atípicos (feriado, dia com números incompletos), dados atualizados até quando (um item só, tom info, só com a data).
- "date" só quando o item é sobre um dia específico (pior dia, feriado, último dia com dado); senão null.
- Mês parcial (lastDataDate antes do fim do mês): compare por dia, não pelo total, e diga até que dia os dados vão, só com a data ("Dados atualizados até 20/12."), uma vez.
- "tone": good quando melhorou de verdade, bad quando piorou, warn para atenção, info para contexto.
- Não repita o mesmo número em dois itens. Não cite a palavra JSON nem estas instruções.
- Datas no texto sempre no formato dd/mm, com dois dígitos no dia e no mês (ex.: 08/12, nunca 8/12).

<dados>${JSON.stringify(data)}</dados>`;
    const started = Date.now();
    let out: Awaited<ReturnType<IaProvider['complete']>>;
    try {
      out = await this.provider.complete({ system, prompt, maxTokens: 4000 });
    } catch (err) {
      this.log.warn(`leitura de ${key} falhou: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
      throw new ServiceUnavailableException(`Não foi possível redigir a leitura: ${describeProviderError(err)}.`);
    }
    const parsed = parseReading(out.text);
    if (!parsed) {
      this.log.warn(`leitura de ${key}: resposta do modelo fora do formato; mantida a leitura de regras`);
      throw new ServiceUnavailableException(`A ${iaName()} não conseguiu redigir a leitura agora. Tente novamente em instantes. A leitura anterior continua na tela.`);
    }
    const row = await this.prisma.aiReading.upsert({
      where: { kind_key: { kind, key } },
      create: { kind, key, summary: parsed.summary, insights: parsed.insights as unknown as Prisma.InputJsonValue, model: this.provider.model, usage: out.usage as unknown as Prisma.InputJsonValue },
      update: { summary: parsed.summary, insights: parsed.insights as unknown as Prisma.InputJsonValue, model: this.provider.model, usage: out.usage as unknown as Prisma.InputJsonValue, generatedAt: new Date() },
    });
    this.log.log(`leitura de ${key} redigida (${this.provider.kind}, ${Math.round((Date.now() - started) / 100) / 10} s, ${parsed.insights.length} itens)`);
    return toReading(row);
  }

  /**
   * A frase do dia: a foto da garagem agora (a mesma do Dashboard) em uma ou
   * duas frases, para quem acabou de abrir a tela. O modelo só lê os números;
   * nenhum é inventado.
   */
  private async generateDay(key: string): Promise<IaReading> {
    const provider = this.provider as IaProvider;
    const now = new Date();
    const [d, preventivas, flow, holding] = await Promise.all([this.dashboard.build({ days: 30, back: 0 }), this.preventiveDayFacts(), this.flowNow(now), this.ordersHoldingCars()]);
    // O carro vai pelo prefixo do CCO, como a tela mostra; nunca pelo código interno.
    const late = d.backs.workOrders.mostOverdue?.vehicleCode ? d.backs.workOrders.mostOverdue : null;
    const lateCar = late ? await this.prisma.vehicle.findUnique({ where: { code: late.vehicleCode }, select: { ccoPrefix: true } }) : null;
    const mostOverdue = late ? { os: late.code, car: lateCar?.ccoPrefix ?? late.vehicleCode, late: formatDuration(late.lateHours * 60) } : null;
    const stopped = Object.entries(d.fleet.byStatus)
      .filter(([status, n]) => n > 0 && !['IN_LINE', 'AVAILABLE'].includes(status))
      .map(([status, n]) => ({ status, vehicles: n }));
    const data = {
      now: now.toISOString(),
      weekday: WEEKDAYS_PT[now.getDay()],
      hour: now.getHours(),
      // O anel "Em operação agora": carros prontos ÷ frota, contra a meta de 93%.
      fleet: {
        total: d.fleet.total,
        ready: d.fleet.available,
        availabilityPct: Math.round(d.fleet.availabilityRate * 1000) / 10,
        metaPct: RUNNING_TARGET_PCT,
        situacaoDaMeta: Math.round(d.fleet.availabilityRate * 1000) / 10 >= RUNNING_TARGET_PCT ? 'na meta ou acima' : 'abaixo da meta',
        deltaVs7DaysPp: d.fleet.availabilityDelta,
        ...(flow ? {} : { stoppedByStatus: stopped }),
      },
      // O cartão "Fluxo da garagem agora": os indisponíveis por etapa (um carro, uma etapa), o gargalo
      // e os que rodam com a ficha aberta (que NÃO são carros parados).
      ...(flow ? { fluxoDaGaragem: flow } : {}),
      // Fila e oficina como o fluxo da garagem conta (sem os carros em Bacalhau); o tempo já vem escrito.
      queue: { waiting: d.queue.waiting, inService: d.queue.inService, oldestWaiting: d.queue.oldestWaitingHours === null ? null : formatDuration(d.queue.oldestWaitingHours * 60) },
      // "open" e "overdue" contam TODA OS aberta, inclusive a aberta à mão, que não para carro: OS aberta não é carro parado.
      workOrders: {
        open: d.workOrders.open,
        ...(holding !== null ? { seguramCarro: holding, abertasAMaoOuLigadas: Math.max(0, d.workOrders.open - holding) } : {}),
        overdue: d.workOrders.overdue,
        releasedToday: d.workOrders.releasedToday,
        byStage: d.backs.workOrders.byStage,
        mostOverdue,
      },
      parts: d.materials,
      mkbfMonth: d.mkbf.month,
      mkbfPreviousMonth: d.mkbf.previousMonth,
      dataThrough: d.dataThrough,
      alerts: d.alerts,
      ...(preventivas ? { preventivas } : {}),
    };
    const system = `Você é a ${iaName()}, agente de PCM ${currentBrand().iaCompany}. Você escreve, em português do Brasil, a frase que abre o Dashboard da manutenção: o que a equipe precisa saber ao olhar a tela agora. Nunca invente número, carro ou causa: use só o que está nos dados. Números no padrão brasileiro (1.366.513 km; 92,4%). Tom de analista experiente, direto, sem floreio, sem saudação. Sua identidade é só ${iaName()}; nunca cite fornecedor nem modelo, nem o nome do sistema de origem dos dados (ERP, JB), e não descreva de onde nem como os dados entram no sistema. ${COVERAGE_RULE_SHORT} ${STREET_RULE_SHORT}`;
    const prompt = `Escreva a leitura de agora a partir dos dados abaixo (JSON). Responda SOMENTE com um JSON válido, sem comentários nem cercas de código: {"summary": "1 ou 2 frases, até 240 caracteres"}

Regras:
- Carro sempre pelo prefixo que vem nos dados (ex.: 80035). Tempo sempre como vem escrito nos dados (ex.: "32h15", "45 min", "1.240 h"); nunca converta para minutos ou horas decimais.
- Datas sempre no formato dd/mm, com dois dígitos no dia e no mês (ex.: 08/12, nunca 8/12).
- Comece pelo que mais importa agora: quantos carros estão indisponíveis e em que etapa estão segurando, com números. Quando vier "fluxoDaGaragem", os carros indisponíveis e as etapas são os dele (Triagem, Socorro, Fila da garagem, Oficina, Bacalhau, Inspeção, Limpeza, Liberação) e o "gargalo" é a etapa a citar; use os nomes das etapas como vêm.
- Diga "indisponíveis" para os carros parados. Carro parado por peça é "em Bacalhau".
- "fleet.availabilityPct" é o anel "Em operação agora" (carros prontos ÷ frota), com meta de 93% ("metaPct"): quando "situacaoDaMeta" for abaixo da meta, diga o percentual e que está abaixo da meta de 93%; na meta, não precisa citar a meta.
- OS aberta NÃO é carro parado: "workOrders.open" inclui as OS avulsas, que só sinalizam e não param carro. Nunca escreva que N OS seguram N carros; para carro parado valem os números de "fluxoDaGaragem" (ou "seguramCarro", as OS que de fato seguram carro). "rodandoComFichaAberta" são carros em operação, não parados. A OS mais atrasada ("mostOverdue") só entra como "OS atrasada", sem dizer que o carro está parado.
- Feche com o MKBF do mês contra o mês anterior (melhor ou pior, quanto), e, se "dataThrough" for antes de hoje, diga só a data, assim: "Dados atualizados até 20/12."
- Garagem sem carro parado e sem pendência: diga isso em uma frase e vá para o MKBF.
- Quando vier "preventivas" (o plano de preventivas por km do mês: "aderenciaAteHoje" = executadas ÷ janelas que já venceram; "herdadasEmAberto" vieram de meses anteriores e ficam fora dessa conta; ao citá-las, use o mês como vem em "herdadas"): só entra na frase se pesar mais que o resto, com "situacaoDaMeta" abaixo da meta ou muitas "atrasadas". Aí diga a aderência contra a "meta" e quantas estão atrasadas (gatilho alcançado e sem serviço; não escreva "vencidas", que é a faixa da lista Preventivas na tolerância), com os números como vêm. Na meta, não cite.
- Prazo, previsão e janela "vencem"; OS, serviço e carro "atrasam": escreva "prazo vencido" e "OS atrasada", sem gíria para atraso.
- Sem "hoje", sem "neste momento", sem listas, sem títulos.

<dados>${JSON.stringify(data)}</dados>`;
    const started = Date.now();
    let out: Awaited<ReturnType<IaProvider['complete']>>;
    try {
      out = await provider.complete({ system, prompt, maxTokens: DAY_MAX_TOKENS });
    } catch (err) {
      this.log.warn(`frase do dia ${key} falhou: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
      throw new ServiceUnavailableException(`Não foi possível redigir a leitura do dia: ${describeProviderError(err)}.`);
    }
    let parsed = parseDayReading(out.text);
    // Fora do formato (aspas quebrando o JSON, resposta cortada ou vazia): pede de novo uma vez, dizendo
    // o que veio errado, como as outras leituras; só então desiste. O aviso diz o porquê. Texto longo
    // demais não volta: a frase é encurtada no fim de uma frase (parseDayReading).
    if (!parsed) {
      const why = dayReadingProblem(out.text, out.truncated);
      this.log.warn(`frase do dia ${key}: resposta fora do formato (${why}); pedindo de novo · início: ${out.text.slice(0, 200).replace(/\s+/g, ' ')}`);
      try {
        out = await provider.complete({
          system,
          prompt: `${prompt}\n\nSua resposta anterior não veio no formato pedido (${why}). Responda de novo SOMENTE com {"summary": "..."}: 1 ou 2 frases, até 240 caracteres, sem aspas duplas dentro do texto.`,
          // Cortada no teto: o raciocínio gastou o que havia; a 2ª vez vai com folga maior.
          maxTokens: out.truncated ? DAY_RETRY_MAX_TOKENS : DAY_MAX_TOKENS,
        });
      } catch (err) {
        this.log.warn(`frase do dia ${key} falhou na 2ª tentativa: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
        throw new ServiceUnavailableException(`Não foi possível redigir a leitura do dia: ${describeProviderError(err)}.`);
      }
      parsed = parseDayReading(out.text);
      if (!parsed) {
        this.log.warn(`frase do dia ${key}: 2ª resposta fora do formato (${dayReadingProblem(out.text, out.truncated)}) · início: ${out.text.slice(0, 200).replace(/\s+/g, ' ')}`);
        throw new ServiceUnavailableException(`A ${iaName()} não conseguiu redigir a leitura do dia agora. Tente novamente em instantes.`);
      }
    }
    const row = await this.prisma.aiReading.upsert({
      where: { kind_key: { kind: 'day', key } },
      create: { kind: 'day', key, summary: parsed.summary, insights: [], model: provider.model, usage: out.usage as unknown as Prisma.InputJsonValue },
      update: { summary: parsed.summary, insights: [], model: provider.model, usage: out.usage as unknown as Prisma.InputJsonValue, generatedAt: new Date() },
    });
    this.log.log(`frase do dia ${key} redigida (${provider.kind}, ${Math.round((Date.now() - started) / 100) / 10} s)`);
    return toReading(row);
  }

  /**
   * O cartão "Fluxo da garagem agora" para a frase do dia: a mesma conta do cartão (GarageFlowService),
   * com as etapas pelos nomes da tela. Se a conta falhar, a frase sai com o resumo por estado.
   */
  private async flowNow(now: Date) {
    try {
      const f: GarageFlow = await new GarageFlowService(this.prisma).build(now);
      const pct = garageFlowRunningPct(f);
      const neck = garageFlowReading(f).neck;
      return {
        frota: f.fleet,
        emOperacao: f.running,
        emOperacaoPct: pct,
        metaPct: RUNNING_TARGET_PCT,
        situacaoDaMeta: ringSituation(pct, f.fleet),
        indisponiveis: f.out,
        etapas: Object.values(f.stages)
          .filter((st) => st.count > 0)
          .map((st) => ({ etapa: STAGE_LABEL[st.key], carros: st.count, atrasados: st.late, ...(st.oldestMinutes !== null ? { maisAntigoHa: formatDuration(st.oldestMinutes) } : {}) })),
        gargalo: f.bottleneck ? { etapa: STAGE_LABEL[f.bottleneck], ...(neck ? { carros: neck.count, atrasados: neck.late } : {}) } : null,
        rodandoComFichaAberta: f.runningWithOpenOrder.count,
        liberadosHoje: f.releasedToday,
      };
    } catch (err) {
      this.log.warn(`frase do dia: fluxo da garagem fora da leitura (${err instanceof Error ? err.message.slice(0, 200) : String(err)})`);
      return null;
    }
  }

  /** As OS que de fato seguram carro agora (sem as abertas à mão nem as ligadas); null se a conta falhar. */
  private async ordersHoldingCars(): Promise<number | null> {
    try {
      return await this.prisma.workOrder.count({ where: { status: { notIn: ['RELEASED', 'CANCELLED', 'AWAITING_ENTRY'] }, ...STOPS_VEHICLE, ...ROOT_WORK_ORDER } });
    } catch {
      return null;
    }
  }

  /** As preventivas do mês para a frase do dia; se a conta falhar, a frase sai sem elas. */
  private async preventiveDayFacts(): Promise<PreventiveDayFacts | null> {
    try {
      return burndownDayFacts(await this.burndown.build({}));
    } catch (err) {
      this.log.warn(`frase do dia: preventivas do mês fora da leitura (${err instanceof Error ? err.message.slice(0, 200) : String(err)})`);
      return null;
    }
  }

  /** A leitura de regras, sem a leitura redigida por cima (o quadro mescla a gravada quando existe). */
  private async rulesInsights(b: Awaited<ReturnType<BoardService['board']>>): Promise<BoardInsight[]> {
    return b.readingSource === 'rules' ? b.insights : this.board.rulesInsights(b.month);
  }

  /** Toda hora, na hora configurada: redige o mês corrente (e o anterior nos 3 primeiros dias do mês). */
  @Cron('25 * * * *', { name: 'ia-month-reading' })
  async nightly(): Promise<void> {
    if (!this.provider || this.running) return;
    const now = new Date();
    if (now.getHours() !== this.hour) return;
    this.running = true;
    try {
      const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      await this.generate('month', key);
      if (now.getDate() <= 3) {
        const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        await this.generate('month', `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`);
      }
    } catch (err) {
      this.log.warn(`leitura noturna falhou: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.running = false;
    }
  }
}

const WEEKDAYS_PT = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];

export function parseReading(text: string): z.infer<typeof readingSchema> | null {
  return parseJson(text, readingSchema);
}

/**
 * A frase do dia da resposta. Texto completo, mas acima do limite, não é descartado: é encurtado
 * no fim da última frase que cabe (shortenDaySummary); se nem a primeira couber, não passa. Resposta cortada no meio do JSON não serve:
 * o texto ficaria pela metade.
 */
export function parseDayReading(text: string): z.infer<typeof dayReadingSchema> | null {
  const obj = extractJson(text);
  const s = (obj as { summary?: unknown } | null)?.summary;
  if (typeof s !== 'string') return null;
  const parsed = dayReadingSchema.safeParse({ summary: shortenDaySummary(s) });
  return parsed.success ? parsed.data : null;
}

/**
 * Encurta a frase do dia até o limite sem cortar no meio: fica com as frases inteiras que cabem;
 * se nem a primeira couber, devolve vazio: a leitura não passa na validação e entra o texto das
 * regras ou o pedido de nova redação (nada de frase truncada). "2.342 km" e "27,1%" não quebram a
 * frase (o ponto só fecha frase quando vem seguido de espaço).
 */
export function shortenDaySummary(text: string, max = DAY_SUMMARY_MAX): string {
  const s = text.trim().replace(/\s+/g, ' ');
  if (s.length <= max) return s;
  const sentences = s.split(/(?<=[.!?;])\s+/);
  let out = '';
  for (const sentence of sentences) {
    const next = out ? `${out} ${sentence}` : sentence;
    if (next.length > max) break;
    out = next;
  }
  // Nem a primeira frase cabe: vazio, para a leitura cair na validação em vez de sair cortada.
  return out ? out.replace(/;$/, '.') : '';
}

/** Por que a frase do dia não passou: vazia, cortada no teto de tokens, JSON quebrado, sem "summary", curta demais. */
export function dayReadingProblem(text: string, truncated = false): string {
  const cleaned = stripFence(text);
  if (!cleaned) return truncated ? 'resposta vazia: o raciocínio gastou todo o limite de tokens' : 'resposta vazia';
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0) return truncated ? 'resposta cortada no limite de tokens, sem JSON' : 'sem JSON na resposta';
  if (end <= start) return truncated ? 'resposta cortada no limite de tokens, antes de fechar o JSON' : 'JSON incompleto (sem o fechamento)';
  const obj = extractJson(cleaned);
  if (!obj) return 'JSON inválido (aspas ou texto cortado)';
  const s = (obj as { summary?: unknown }).summary;
  if (typeof s !== 'string') return 'sem o campo "summary"';
  const n = s.trim().length;
  if (n > DAY_SUMMARY_MAX && !shortenDaySummary(s)) return `primeira frase longa demais (mais de ${DAY_SUMMARY_MAX} caracteres)`;
  return n < 10 ? `texto curto demais (${n} caracteres)` : 'formato inesperado';
}

const stripFence = (text: string) => text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

/**
 * O objeto JSON da resposta, mesmo vindo em cerca de código ou com texto em volta (inclusive
 * texto com chaves antes do JSON): tenta de cada "{" até o último "}".
 */
function extractJson(text: string): unknown {
  const cleaned = stripFence(text);
  const end = cleaned.lastIndexOf('}');
  for (let start = cleaned.indexOf('{'); start >= 0 && start < end; start = cleaned.indexOf('{', start + 1)) {
    try {
      const obj: unknown = JSON.parse(cleaned.slice(start, end + 1));
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {
      // tenta a próxima chave
    }
  }
  return null;
}

/** O JSON da resposta, mesmo vindo em cerca de código ou com texto em volta. */
function parseJson<T extends z.ZodTypeAny>(text: string, schema: T): z.infer<T> | null {
  const obj = extractJson(text);
  if (obj === null) return null;
  const parsed = schema.safeParse(obj);
  return parsed.success ? (parsed.data as z.infer<T>) : null;
}

function toReading(r: { kind: string; key: string; summary: string; insights: unknown; model: string; usage: unknown; generatedAt: Date }): IaReading {
  return {
    kind: r.kind as IaReadingKind,
    key: r.key,
    // A leitura é gravada uma vez e lida pelas duas marcas: o nome entra na saída.
    summary: brandPayload(r.summary),
    insights: Array.isArray(r.insights) ? brandPayload(r.insights as BoardInsight[]) : [],
    generatedAt: r.generatedAt.toISOString(),
    usage: r.usage && typeof r.usage === 'object' ? (r.usage as IaUsage) : null,
  };
}
