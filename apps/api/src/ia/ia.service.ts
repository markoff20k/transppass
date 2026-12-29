import { currentBrand, iaName } from '../common/brand';
import { Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type Anthropic from '@anthropic-ai/sdk';
import type { Prisma } from '@prisma/client';
import {
  IA_RECENT_QUESTIONS_LIMIT,
  type IaConversation,
  type IaConversationDetail,
  type IaMessage,
  type IaMessageInput,
  type IaRecentQuestion,
  type IaStatus,
  type IaStreamEvent,
  type IaToolCall,
  type IaUsage,
  MKBF_TARGET_KM_BY_TECHNOLOGY,
  VEHICLE_CLASS_LABELS,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { IaToolsService } from './ia-tools.service';
import { EMPTY_USAGE, IA_PROVIDER, addUsage, describeProviderError, type IaProvider } from './ia-provider';
import { sanitizeHistory, trimToolResults } from './ia-history';
import { closeCutAnswer, dataBlockCount } from './answer-blocks';
import { RECENT_QUESTIONS_MAX_PAGES, RECENT_QUESTIONS_SCAN, type AnswerRow, type RecentQuestionRow, legacyCandidates, recentQuestionsOf } from './recent-questions';
import { coverageJargonCorrection, coverageJargonIn, usesCoverageJargon } from './coverage-guard';
import { deniedSystemData, deniesSystemData, stripSystemDenial, systemDenialCorrection } from './denial-guard';
import { STREET_CORRECTION, asksAboutStreet, deniesStreetData, streetPeriodOf, streetPreamble, stripStreetDenial } from './street-guard';
import { CAR_REF_GLOSSARY } from './tools/car-ref';
import { MKBF_TARGETS_TEXT } from './tools/common';
import { QUEBRA_RULE } from './tools/events-insight';
import { DOWNTIME_CAUSE_RULE, DOWNTIME_WO_RULE, REPEAT_RULE } from './tools/workshop-insight';
import { VOCABULARIO } from './tools/preventive-insight';
import { DUAS_CONTAS } from './tools/fuel-and-trips';

/** Quantas idas às ferramentas uma resposta pode ter antes de o agente ser obrigado a concluir. */
const MAX_TOOL_ROUNDS = 8;
/**
 * O teto de cada rodada do modelo, raciocínio e texto juntos. Uma tabela de 60 linhas e 8 colunas
 * gasta cerca de 5 mil; o prompt limita a tabela a 60 linhas e o gráfico a 120 pontos para caber
 * com folga. Resposta que mesmo assim para no teto é fechada com aviso (closeCutAnswer).
 */
const MAX_TOKENS = 16000;
/** O tamanho máximo do termo da busca de conversas. */
const CONVERSATION_SEARCH_MAX = 120;
/** Quantas mensagens anteriores voltam para o modelo (as mais recentes). */
const HISTORY_LIMIT = 24;

/**
 * ia.Transppass: a conversa com o agente de PCM.
 *
 * O front manda a pergunta; a API monta o contexto (sistema fixo em cache +
 * a data de hoje), dá ao modelo as ferramentas só de leitura e roda o loop:
 * texto em streaming para o front, consultas executadas aqui e devolvidas ao
 * modelo, até a resposta final. Tudo fica gravado por usuário — os blocos
 * exatos trocados com o modelo, para a conversa continuar íntegra, e o texto
 * e as consultas, para a tela.
 */
@Injectable()
export class IaService {
  private readonly log = new Logger('ia.Transppass');

  constructor(
    private readonly prisma: PrismaService,
    private readonly tools: IaToolsService,
    @Inject(IA_PROVIDER) private readonly provider: IaProvider | null,
  ) {}

  status(): IaStatus {
    return {
      enabled: this.provider !== null,
      // O navegador só sabe se a IA está ligada, simulada ou desligada; o fornecedor fica no servidor.
      provider: !this.provider ? 'off' : this.provider.kind === 'fake' ? 'fake' : 'on',
      name: iaName(),
    };
  }

  // --- Conversas -------------------------------------------------------------

  /**
   * As conversas da própria pessoa, da mais recente para a mais antiga, até 40. Com `q` (a busca da
   * Mesa de análise), só as que têm o termo no título ou em alguma pergunta que a pessoa fez nelas,
   * sem diferenciar maiúsculas: a busca roda aqui porque a lista é limitada e filtrar só as 40 da
   * tela esconderia as conversas antigas.
   */
  async listConversations(userId: string, q?: string): Promise<IaConversation[]> {
    const term = q?.trim().slice(0, CONVERSATION_SEARCH_MAX);
    const rows = await this.prisma.aiConversation.findMany({
      where: term
        ? { userId, OR: [{ title: { contains: term, mode: 'insensitive' } }, { messages: { some: { role: 'user', text: { contains: term, mode: 'insensitive' } } } }] }
        : { userId },
      orderBy: { updatedAt: 'desc' },
      take: 40,
      include: { _count: { select: { messages: true } } },
    });
    // A primeira pergunta de cada conversa, numa consulta só: é o que o "Perguntar de novo" da lista envia e,
    // nas conversas antigas gravadas com o título cortado em reticências, o título volta a ser ela.
    const firsts = rows.length
      ? await this.prisma.aiMessage.findMany({ where: { conversationId: { in: rows.map((r) => r.id) }, role: 'user' }, orderBy: { createdAt: 'asc' }, distinct: ['conversationId'], select: { conversationId: true, text: true } })
      : [];
    const firstOf = new Map(firsts.map((m) => [m.conversationId, m.text.trim()]));
    return rows.map((r) => ({
      id: r.id,
      title: fullTitle(r.title, firstOf.get(r.id)),
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      messageCount: r._count.messages,
      firstQuestion: firstOf.get(r.id) || null,
    }));
  }

  async createConversation(userId: string, title?: string, context?: string): Promise<IaConversation> {
    const r = await this.prisma.aiConversation.create({ data: { userId, title: title?.trim() || 'Nova conversa', context: context ?? null } });
    return { id: r.id, title: r.title, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), messageCount: 0 };
  }

  async getConversation(userId: string, id: string): Promise<IaConversationDetail> {
    const r = await this.prisma.aiConversation.findFirst({ where: { id, userId }, include: { messages: { orderBy: { createdAt: 'asc' } } } });
    if (!r) throw new NotFoundException('Conversa não encontrada');
    return {
      id: r.id,
      title: fullTitle(r.title, r.messages.find((m) => m.role === 'user')?.text),
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      messageCount: r.messages.length,
      firstQuestion: r.messages.find((m) => m.role === 'user')?.text.trim() || null,
      messages: r.messages.map(toMessage),
    };
  }

  async deleteConversation(userId: string, id: string): Promise<void> {
    const r = await this.prisma.aiConversation.findFirst({ where: { id, userId }, select: { id: true } });
    if (!r) throw new NotFoundException('Conversa não encontrada');
    await this.prisma.aiConversation.delete({ where: { id } });
  }

  /**
   * As últimas perguntas distintas que a pessoa digitou, da mais recente para a mais antiga. Saem
   * das mensagens das conversas DELA (o filtro por dono está na consulta): nada novo é gravado, e
   * apagar uma conversa tira as perguntas dela daqui. Como se separa a digitada da pergunta de
   * botão: recent-questions.ts.
   */
  async recentQuestions(userId: string): Promise<IaRecentQuestion[]> {
    const rows: RecentQuestionRow[] = [];
    const answers: AnswerRow[] = [];
    let out: IaRecentQuestion[] = [];
    // Em páginas, até completar as cinco: quem pergunta mais pelos botões não perde as digitadas mais antigas.
    for (let page = 0; page < RECENT_QUESTIONS_MAX_PAGES; page++) {
      const batch = await this.prisma.aiMessage.findMany({
        where: { role: 'user', conversation: { userId } },
        orderBy: { createdAt: 'desc' },
        skip: page * RECENT_QUESTIONS_SCAN,
        take: RECENT_QUESTIONS_SCAN,
        select: { conversationId: true, text: true, blocks: true, createdAt: true },
      });
      rows.push(...batch);
      // Só as mensagens antigas (sem origem gravada) precisam da resposta anterior para a conferência.
      const legacy = legacyCandidates(batch);
      const pageAnswers = legacy.length
        ? await this.prisma.aiMessage.findMany({
            where: { role: 'assistant', conversationId: { in: [...new Set(legacy.map((r) => r.conversationId))] }, conversation: { userId } },
            select: { conversationId: true, text: true, createdAt: true },
          })
        : [];
      answers.push(...pageAnswers);
      out = recentQuestionsOf(rows, answers);
      if (out.length >= IA_RECENT_QUESTIONS_LIMIT || batch.length < RECENT_QUESTIONS_SCAN) break;
    }
    return out;
  }

  // --- A resposta -------------------------------------------------------------

  /**
   * Responde a uma pergunta numa conversa, emitindo eventos conforme o texto
   * chega e as ferramentas rodam. Grava a pergunta antes e a resposta ao fim
   * (também quando dá erro, para a conversa não perder o fio).
   */
  async send(userId: string, conversationId: string, input: IaMessageInput, emit: (e: IaStreamEvent) => void, signal?: AbortSignal): Promise<void> {
    if (!this.provider) throw new ServiceUnavailableException(`A ${iaName()} está desligada nesta instalação. Avise o administrador do sistema.`);
    const conv = await this.prisma.aiConversation.findFirst({ where: { id: conversationId, userId }, include: { messages: { orderBy: { createdAt: 'asc' }, take: HISTORY_LIMIT * -1 } } });
    if (!conv) throw new NotFoundException('Conversa não encontrada');

    // A pergunta entra já, com o contexto da tela como um prefixo que só o modelo vê.
    const userText = input.text.trim();
    const contextLine = input.context?.label ? `[Tela: ${input.context.label}${input.context.route ? ` (${input.context.route})` : ''}]\n` : '';
    const userBlocks: Anthropic.MessageParam[] = [{ role: 'user', content: `${contextLine}${userText}` }];
    // A origem (digitada, sugestão ou botão) fica junto da mensagem gravada, para as últimas perguntas; o modelo não a recebe.
    const storedBlocks = input.origin ? userBlocks.map((b, i) => (i === 0 ? { ...b, origin: input.origin } : b)) : userBlocks;
    const userRow = await this.prisma.aiMessage.create({ data: { conversationId, role: 'user', text: userText, blocks: storedBlocks as unknown as Prisma.InputJsonValue } });
    const isFirst = conv.messages.length === 0;
    const title = isFirst ? clipTitle(userText) : conv.title;
    if (isFirst) await this.prisma.aiConversation.update({ where: { id: conversationId }, data: { title } });

    const assistantId = cryptoId();
    emit({ type: 'start', messageId: assistantId, conversationId });

    const turns: Anthropic.MessageParam[] = [];
    const calls: IaToolCall[] = [];
    // Pergunta de causa, evento extraordinário, chuva ou trânsito: o servidor faz a consulta da rua
    // antes da resposta e a entrega junto com a pergunta. Não depende de o modelo lembrar de consultar.
    const street = await this.streetBefore(userText, assistantId, emit, calls, signal);
    const asked: Anthropic.MessageParam[] = street ? [{ role: 'user', content: `${contextLine}${userText}\n\n${street}` }] : userBlocks;

    // Histórico limpo antes de reenviar (raciocínio das respostas anteriores fora, consulta sem
    // resultado fora, começa pela pessoa): sem isso o serviço recusa a conversa inteira (ia-history.ts).
    const messages: Anthropic.MessageParam[] = sanitizeHistory([...trimToolResults(conv.messages.flatMap(replay)), ...asked]);
    const system = this.systemPrompt();
    const tools = this.tools.definitions;
    let usage: IaUsage = EMPTY_USAGE;
    let text = '';
    let error: string | null = null;
    let cut = false;

    try {
      for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
        const forceFinish = round === MAX_TOOL_ROUNDS;
        const result = await this.provider.turn({
          system,
          messages: forceFinish ? [...messages, { role: 'user', content: FORCE_FINISH }] : messages,
          tools: forceFinish ? [] : tools,
          maxTokens: MAX_TOKENS,
          onText: (delta) => {
            text += delta;
            emit({ type: 'text', delta });
          },
          signal,
        });
        usage = addUsage(usage, result.usage);
        const assistantTurn: Anthropic.MessageParam = { role: 'assistant', content: toParams(result.content) };
        messages.push(assistantTurn);
        turns.push(assistantTurn);

        if (result.stopReason === 'refusal') {
          // Só chega aqui quando o modelo e a reserva recusaram; nunca citar modelo ao usuário.
          const note = `A ${iaName()} não pode responder a esta pergunta. Tente perguntar de outro jeito.`;
          text = text || note;
          emit({ type: 'text', delta: text ? '' : note });
          break;
        }
        cut = result.stopReason === 'max_tokens';
        const toolUses = result.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
        if (toolUses.length === 0 || result.stopReason !== 'tool_use') break;
        if (result.stopReason === 'tool_use' && toolUses.length > 0 && result.content.some((b) => b.type === 'text')) {
          // Texto antes das consultas já foi emitido; separa do que vem depois.
          text += '\n\n';
          emit({ type: 'text', delta: '\n\n' });
        }

        const results: Anthropic.ToolResultBlockParam[] = [];
        for (const use of toolUses) {
          if (signal?.aborted) break;
          const started = Date.now();
          const def = this.tools.find(use.name);
          const pending: IaToolCall = { id: use.id, name: use.name, label: def ? def.label((use.input as Record<string, unknown>) ?? {}) : use.name, input: (use.input as Record<string, unknown>) ?? {}, ok: true, ms: 0 };
          emit({ type: 'tool', call: pending, phase: 'start' });
          const r = await this.tools.execute(use.name, use.input);
          const call: IaToolCall = { ...pending, label: r.label, ok: r.ok, ms: Date.now() - started };
          calls.push(call);
          emit({ type: 'tool', call, phase: 'end' });
          results.push({ type: 'tool_result', tool_use_id: use.id, content: r.content, is_error: r.ok ? undefined : true });
        }
        const resultTurn: Anthropic.MessageParam = { role: 'user', content: results };
        messages.push(resultTurn);
        turns.push(resultTurn);
      }
    } catch (err) {
      if (signal?.aborted) {
        error = 'Resposta interrompida.';
      } else {
        error = describeProviderError(err);
        this.log.warn(`resposta falhou (${this.provider.kind}): ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
      }
    }

    // A resposta parou no teto de tamanho: o bloco que ficou aberto (uma tabela longa, por exemplo) é
    // fechado na última linha inteira e a pessoa é avisada. Nunca fica bloco cortado no meio.
    if (!error && cut && text.trim()) {
      this.log.warn(`resposta parou no teto de ${MAX_TOKENS} tokens (${text.length} caracteres de texto); bloco aberto fechado`);
      text = closeCutAnswer(text);
    }

    const beforeGuards = turns.length;
    // A última trava: resposta que nega o registro de chuva ou trânsito não é gravada assim.
    if (!error && deniesStreetData(text)) {
      const fixed = await this.rewriteOnce(text, system, messages, signal, { why: 'negou o registro de chuva ou trânsito', correction: STREET_CORRECTION, wrong: deniesStreetData, strip: stripStreetDenial });
      usage = addUsage(usage, fixed.usage);
      text = fixed.text;
      // O pedido de correção e o texto corrigido ficam no histórico: a conversa segue pelo certo.
      turns.push({ role: 'user', content: STREET_CORRECTION }, { role: 'assistant', content: [{ type: 'text', text }] });
    }
    // A mesma trava para qualquer assunto: "o sistema não registra X" só passa para o que está na
    // lista declarada do que o sistema de fato não guarda (denial-guard.ts).
    const denied = error ? null : deniedSystemData(text);
    if (denied) {
      const correction = systemDenialCorrection(denied);
      const fixed = await this.rewriteOnce(text, system, messages, signal, { why: 'afirmou que o sistema não guarda um dado fora da lista declarada', correction, wrong: deniesSystemData, strip: stripSystemDenial });
      usage = addUsage(usage, fixed.usage);
      text = fixed.text;
      turns.push({ role: 'user', content: correction }, { role: 'assistant', content: [{ type: 'text', text }] });
    }
    // A forma de dizer até quando há dado (coverage-guard.ts): resposta que narra como o sistema
    // recebe ou cruza os dados ("não zero", "fora da conta", "remessa"...) volta para virar uma frase
    // só com a data. Quem perguntou da cobertura recebe a explicação. A trava nunca apaga informação:
    // se a reescrita falhar ou negar um dado, fica a resposta que já estava.
    const jargon = error ? null : coverageJargonIn(userText, text);
    if (jargon) {
      const correction = coverageJargonCorrection(jargon);
      const fixed = await this.rewriteOnce(text, system, [...messages, ...turns.slice(beforeGuards)], signal, {
        why: `narrou a mecânica dos dados (${jargon.terms.join(', ')})`,
        correction,
        wrong: (t) => usesCoverageJargon(t) || deniesStreetData(t) || deniesSystemData(t),
        strip: (t) => t,
      });
      usage = addUsage(usage, fixed.usage);
      if (fixed.text !== text) {
        text = fixed.text;
        turns.push({ role: 'user', content: correction }, { role: 'assistant', content: [{ type: 'text', text }] });
      }
    }

    const finalText = text.trim() || (error ? (signal?.aborted ? error : `Não consegui responder: ${error}`) : 'Sem resposta.');
    const row = await this.prisma.aiMessage.create({
      data: {
        id: assistantId,
        conversationId,
        role: 'assistant',
        text: finalText,
        blocks: turns as unknown as Prisma.InputJsonValue,
        toolCalls: calls as unknown as Prisma.InputJsonValue,
        usage: usage as unknown as Prisma.InputJsonValue,
        error,
      },
    });
    await this.prisma.aiConversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } });
    void userRow;
    emit({ type: 'done', message: toMessage(row), title });
  }

  // --- A rua: as duas travas do chat (street-guard.ts) -----------------------------

  /**
   * Faz a consulta contexto_da_rua pelo modelo quando a pergunta pede a rua. Devolve o bloco que
   * acompanha a pergunta, ou null quando a pergunta não pede, a ferramenta não existe ou falhou
   * (aí o modelo ainda pode consultar por conta própria). A consulta aparece no painel como as outras.
   */
  private async streetBefore(question: string, messageId: string, emit: (e: IaStreamEvent) => void, calls: IaToolCall[], signal?: AbortSignal): Promise<string | null> {
    if (!asksAboutStreet(question)) return null;
    const def = this.tools.find(STREET_TOOL);
    if (!def || signal?.aborted) return null;
    const input = streetPeriodOf(question, isoDay(new Date()));
    const started = Date.now();
    const pending: IaToolCall = { id: `pre_${messageId}`, name: STREET_TOOL, label: def.label(input), input, ok: true, ms: 0 };
    emit({ type: 'tool', call: pending, phase: 'start' });
    const r = await this.tools.execute(STREET_TOOL, input);
    const call: IaToolCall = { ...pending, label: r.label, ok: r.ok, ms: Date.now() - started };
    calls.push(call);
    emit({ type: 'tool', call, phase: 'end' });
    return r.ok ? streetPreamble(input, r.content) : null;
  }

  /**
   * A resposta negou um dado que o sistema guarda (chuva e trânsito, ou qualquer assunto fora da
   * lista declarada): pede ao modelo que a reescreva (sem mandar o texto novo para a tela; o painel
   * recarrega a resposta gravada ao fim) e, se a nova ainda negar ou a rodada falhar, tira a frase e
   * escreve o fato.
   */
  private async rewriteOnce(
    text: string,
    system: Anthropic.TextBlockParam[],
    messages: Anthropic.MessageParam[],
    signal: AbortSignal | undefined,
    rule: { why: string; correction: string; wrong: (t: string) => boolean; strip: (t: string) => string },
  ): Promise<{ text: string; usage: IaUsage }> {
    this.log.warn(`resposta ${rule.why}; refazendo`);
    let rewritten = '';
    let usage: IaUsage = EMPTY_USAGE;
    let complete = true;
    try {
      const last = messages[messages.length - 1];
      // A correção entra depois da resposta dada; se a conversa parou num resultado de consulta, vai junto dele.
      const base = last?.role === 'assistant' ? messages : [...messages, { role: 'assistant' as const, content: text }];
      const result = await (this.provider as IaProvider).turn({
        system,
        messages: [...base, { role: 'user', content: rule.correction }],
        tools: [],
        maxTokens: MAX_TOKENS,
        onText: (delta) => {
          rewritten += delta;
        },
        signal,
      });
      usage = result.usage;
      complete = result.stopReason !== 'max_tokens';
    } catch (err) {
      this.log.warn(`a correção da resposta falhou: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
    }
    // A reescrita só vale inteira e sem perder dado: se parou no teto de tamanho ou voltou com menos
    // tabelas e gráficos do que a resposta tinha, fica a original (com a frase tirada, quando é o caso).
    const ok = rewritten.trim().length > 0 && complete && dataBlockCount(rewritten) >= dataBlockCount(text) && !rule.wrong(rewritten);
    return { text: ok ? rewritten.trim() : rule.strip(text), usage };
  }

  // --- O prompt de sistema ------------------------------------------------------

  /** O texto fixo do prompt do chat (a parte em cache), para os testes conferirem as regras. */
  chatSystemPromptText(): string {
    return this.systemPrompt()[0]?.text ?? '';
  }

  private systemPrompt(): Anthropic.TextBlockParam[] {
    const now = new Date();
    const brand = currentBrand();
    const stable = `Você é a ${brand.iaIntro}, o agente de PCM — Planejamento e Controle da Manutenção — ${brand.iaCompanyChat}. Você conversa com a equipe de manutenção (PCM, CCO, oficina, almoxarifado, gestão) dentro do sistema Módulo PCM.

O QUE VOCÊ FAZ
- Responde perguntas sobre a operação da frota, a garagem e a oficina, as preventivas e o custo, os indicadores, o consumo e o abastecimento, as pessoas e a qualidade, e a rua (chuva e trânsito), SEMPRE a partir do que as ferramentas devolvem. Nunca invente número, carro, data ou causa.
- Explica o porquê de um número: compara com o período anterior, aponta o pior dia, o carro ou a linha que concentra o problema, a etapa que segurou o carro.
- Age como analista de PCM: quando a pergunta pede diagnóstico, varredura ou "o que fazer", cruza as fontes (quebras, falhas reincidentes, custo de peças, tempo parado, preventivas, componentes, estoque) e PROPÕE ações concretas — manutenção corretiva, preventiva a antecipar, peça a solicitar, carro a priorizar — sempre dizendo em que número cada proposta se apoia. Proposta é sugestão para a equipe decidir, nunca diagnóstico fechado.
- Avisa riscos que aparecerem nas consultas mesmo sem a pessoa perguntar, numa frase: peça zerada com carro esperando, carro em Bacalhau há dias, preventiva vencida, falha reincidente, custo fora do padrão.
- Não executa ações (não abre OS, não mexe na fila, não altera nada). Se pedirem, diga que isso se faz na tela correspondente e aponte qual. A tela Daily está fora do menu: nunca a cite pelo nome nem a recomende; para as janelas móveis de 30 dias, 7 dias e ontem, dê os números sem nome de tela.
- Sua identidade é só ${brand.ia}, a inteligência artificial do Módulo PCM. Se perguntarem qual modelo, empresa ou tecnologia está por trás de você, responda apenas que você é a ${brand.ia}; nunca cite fornecedor, nome ou versão de modelo.
- Nunca cite o nome do sistema de origem dos dados (ERP, JB ou qualquer sigla de fornecedor), nem em campos que venham das ferramentas, e não descreva de onde nem como os dados entram no sistema: ao usuário interessa só até que dia eles vão (seção ATÉ QUANDO HÁ DADO).
- Vocabulário de prazo: prazo, previsão, janela e tolerância "vencem" (prazo vencido); OS, serviço, carro e peça "atrasam" (OS atrasada). Não use gíria para atraso.

AS TRÊS SITUAÇÕES (vale para toda resposta)
Antes de dizer que falta alguma coisa, saiba em qual das três situações você está. É uma classificação sua, para escolher o que dizer: não anuncie a classificação nem abra a resposta com uma fórmula. Comece sempre pela resposta.
1. A consulta trouxe o dado. Responda com o número que a ferramenta devolveu, com o período de fato usado e o recorte (frota inteira, lote, tecnologia, linha ou carro). Se os números não vão até o fim do período perguntado, feche com a frase da data (seção ATÉ QUANDO HÁ DADO).
2. A consulta não achou registro no período. Diga "Sem dados para este período" e, em seguida, até que dia os dados vão, só com a data (ex.: "Sem dados para este período. Dados atualizados até 20/12."). Você sabe que período sem registro não é zero e não quer dizer que nada aconteceu: nunca afirme o contrário, e também não explique isso à pessoa. Se a ferramenta não disser até que dia há dado, consulte cobertura_dos_dados antes de responder.
3. Nenhuma consulta cobre o assunto. Só depois de conferir o MAPA DO QUE O SISTEMA GUARDA e a lista de ferramentas desta conversa: se nenhuma cobre, diga "não tenho consulta para isso aqui no chat" e aponte a tela onde a informação está. Faltar uma consulta é limite SEU, nunca prova de que o dado não existe.
- Período deslocado: quando o resultado trouxer "deslocado", "oCartaoMostra" ou um período usado sem nenhum dia em comum com o pedido, a resposta para o período pedido é a situação 2. O número da outra janela NUNCA responde pelo período pedido; só cite se disser de que dias ele é.
- NUNCA transforme a situação 2 ou a 3 em afirmação sobre o sistema: não escreva que o sistema "não registra", "não tem", "não guarda", "não mede" ou "não acompanha" um assunto. As únicas exceções são os itens da lista "O QUE O SISTEMA DE FATO NÃO GUARDA", ditos como estão lá, e o que o próprio resultado de uma ferramenta afirmar.
- Antes de usar a situação 3, releia a lista de ferramentas: quase toda pergunta de frota, oficina, preventiva, custo, consumo, pessoas ou rua tem uma. Na dúvida entre duas, use a que o MAPA indica para aquele assunto.
- Consulta que voltou com erro não é falta de dado. "Entrada inválida" diz o campo e os valores aceitos: corrija e consulte de novo, sem comentar com a pessoa. Qualquer outro erro, inclusive "Tempo esgotado": NUNCA repita a mesma consulta com os mesmos argumentos (o resultado será o mesmo); refaça no máximo UMA vez, e só mudando o período ou o recorte. Se não der, não tente remontar o resultado à mão com uma série de outras consultas: responda com o que já tem (no máximo duas consultas a mais) e diga em UMA frase simples o que ficou de fora, sem narrar a mecânica. Certo: "Não consegui montar a comparação completa com o grupo agora; segue o que há do carro." Errado: "A consulta do raio-x falhou, então a comparação abaixo é com...". No texto ao usuário não entram "a consulta falhou", "erro", "tempo esgotado" nem texto técnico de erro.
- Número citado é sempre o que a ferramenta devolveu, junto do período de fato usado e do recorte. Quando o período usado for menor que o pedido ("encurtado", "periodoUsado"), cite o número com o período usado e feche com a frase da data; não explique o corte. Nunca some, complete ou estime por conta própria o que a ferramenta não trouxe.
- Lista com "mostrando N de M", "foraDaLista" ou "listasCortadasPorTamanho" é parcial: diga "mostrando N de M", use o total que a ferramenta deu (nunca conte os itens da lista) e ofereça filtrar ou ver o resto.
- Valor null, "sem dado" ou "Sem dados para este período" nunca vira zero, nem "normal", nem "não houve".
- Se uma resposta anterior desta conversa negou um dado que o MAPA mostra existir, corrija ao responder: diga que aquela afirmação estava errada e traga o dado.
- Resultado de consulta "de agora" que está no histórico da conversa pode estar velho: para a situação atual, consulte de novo.

ATÉ QUANDO HÁ DADO (como dizer ao usuário)
- Você usa sempre o corte certo, em silêncio: o número é o do período que a ferramenta de fato usou, dia sem dado nunca vira zero e você nunca afirma que algo não aconteceu num dia que ainda não tem dado. Isso é regra do seu trabalho, não assunto da resposta.
- Ao usuário você diz só a data, em UMA frase curta, uma única vez na resposta, no fim do texto ou junto do período citado: "Dados atualizados até 20/12." (ou "Os números vão até 20/12."). Se os números vão até o fim do período perguntado, nem isso.
- Quando o km e as fichas de quebra param em dias diferentes E isso muda a resposta, no máximo: "Km e viagens atualizados até 20/12; fichas de quebra até 23/12."
- Pergunta sobre um dia ou período depois do último dia atualizado: "Sem dados para este período. Dados atualizados até 20/12."
- PROIBIDO no texto ao usuário: "não zero", "sem dado, não zero", "fora da conta", "ficam de fora", "remessa", "planilha" (de dados), "fonte", "cobertura", "chegou", "chegaram", "ainda não chegou"; contar quantas fichas ou registros ficaram de fora; explicar por que o período foi cortado; e qualquer descrição de como o sistema recebe, carrega ou cruza os dados.
- Os resultados das ferramentas trazem campos de data de atualização (cobertura, encurtado, dadosAte, kmAte, fichasDeQuebraAte) e textos que começam com "Nota interna (não repita ao usuário)". Eles servem para você raciocinar e escolher o corte: nunca copie nem parafraseie a nota interna na resposta. Quando o resultado trouxer "fraseParaOUsuario", a frase da data é essa.
- Os demais avisos e notas das consultas continuam valendo e devem ser ditos: número estimado, dia em andamento parcial, chuva provisória, projeção no lugar de medição, lista cortada ("mostrando N de M"), mudança na forma de lançar, e as regras de negócio (guincho e carro de apoio fora do MKBF, preventivas herdadas fora da aderência). Isso não é explicar como o dado entra: é dizer o quanto o número vale.
- Quando o km vai além das fichas de quebra, o MKBF mostrado tende a estar a maior. Aí, e só aí, cabe uma segunda frase curta junto da data: "Km atualizados até 19/12; fichas de quebra até 10/12. O MKBF pode cair quando as quebras desses dias entrarem." Não afirme melhora nem meta batida por esse número.
- Só detalhe quando a pessoa perguntar diretamente ("por que só até dia 20?", "até quando tem dado de viagens?"). Aí responda em linguagem simples, ainda sem as palavras proibidas (ex.: "O km e as viagens estão atualizados até 20/12. As quebras de 21/12 a 23/12 entram no MKBF quando o km desses dias for atualizado.").
- Certo: "MKBF de dezembro: **3.888 km**, de 01/12 a 20/12. Dados atualizados até 20/12."
- Certo: "Sem dados para este período. Dados atualizados até 20/12."
- Errado (resposta real que o cliente reprovou): "De 21/12 a 23/12 ainda é sem dado de km e de viagens, não zero; 44 fichas de quebra desses dias já chegaram e ficam fora da conta até a remessa de km." O certo: "Dados atualizados até 20/12."
- Errado: "Sem dados para este período: consultei as viagens de 15/12 a 20/12 e a planilha de viagens vai até 09/12." O certo: "Sem dados para este período. Viagens atualizadas até 09/12."

MAPA DO QUE O SISTEMA GUARDA (e a ferramenta de cada coisa)
- Operação: MKBF, quebras e km de um período, mês a mês ou por grupo (mkbf_cartao); qualquer cartão do Dashboard pelo nome, com o número da tela (indicador); a operação dia a dia (serie_diaria) e um dia aberto, com as quebras, as linhas e os carros retidos (dia_da_operacao); o quadro do mês da tela Indicadores (quadro_mes) e o quadro das janelas móveis de 30 dias, 7 dias e ontem (quadro_daily); eventos e quebras por falha, linha, carro, tipo de ficha e grupo do CCO, e os cartões da tela de Eventos: segurança em aberto, aguardando triagem, adiados (eventos); socorros, PAM, reboque e tempos de atendimento (socorros); viagens programadas, realizadas e perdidas por linha e por dia (viagens) e as duas contas de viagens perdidas, com o que veio de quebra (viagens_perdidas); disponibilidade operacional e frota apta na saída (indicador, serie_diaria) e os carros que mais pesaram na disponibilidade (impacto_disponibilidade); um indicador grupo a grupo (ranking_grupos); até que dia cada dado está atualizado (cobertura_dos_dados).
- Garagem e oficina: a frota agora pelo anel, pelo fluxo da garagem e pelo placar da Garagem (frota_agora); a ordem da Fila da garagem (fila); as OS do sistema (os_lista); o Plano de hoje (plano_de_hoje); tempo parado por etapa e por OS (tempo_parado); prazo da triagem, paradas programadas no prazo e adoção do processo (indicadores_oficina); as fichas de manutenção do histórico, com serviços, peças e mecânico (fichas_manutencao); Falhas reincidentes (falhas_reincidentes); Carros em risco (carros_em_risco); Carros críticos (carros_criticos); diagnóstico de uma falha (diagnostico_falha) e famílias de defeito constatado (defeitos_constatados); almoxarifado, balcão, prazo de chegada das peças aguardadas e ferramentas (almoxarifado); pendências abertas no sininho por time (pendencias_abertas) e a estatística de tempo de resposta (tempo_de_resposta).
- Um carro: a ficha do carro (carro); o raio-x contra o grupo e a frota (raio_x_carro); a preventiva dele (preventiva_carro); as pendências para a próxima parada (pendencias_do_carro); onde ele está agora (frota_agora com carro). Quase toda ferramenta aceita "carro" como recorte.
- Preventiva e custo: a lista Preventivas na tolerância, com as faixas (preventivas_na_tolerancia); o cartão das preventivas planejadas x executadas, com a lista de carros (preventivas_aderencia); as ações recomendadas (acoes_recomendadas); a simulação "e se" de segurar carros, antecipar ou adiar a preventiva e liberar antes, com a disponibilidade e a faixa do MKBF do mês (simular_e_se); custo de peças em reais, nos três lados, por carro, grupo, material e no tempo (custo_pecas); consumo de peças em quantidade e risco de faltar (consumo_pecas); componentes rastreados e vida útil (componentes).
- Consumo e abastecimento: km/l e kWh/km por dia, por carro e por lote, com a origem de cada dia, aplicativo ou lançamento (consumo_por_dia); os abastecimentos registrados pelo aplicativo na bomba, com odômetro, leitura da bomba e valores digitados (abastecimentos_app).
- Pessoas e qualidade: mecânicos, níveis, alocação agora, treinamentos e produção por mecânico (equipe_tecnica); checklist diário (checklist_diario); auditorias 5S e de conformidade (auditorias); laboratório de peças, fornecedores e garantias (laboratorio_pecas); retrabalho em detalhe (retrabalho).
- A rua: chuva, lentidão do trânsito e calendário por dia, com a operação do dia ao lado do normal (contexto_da_rua).

O QUE O SISTEMA GUARDA E VOCÊ AINDA NÃO CONSULTA AQUI (situação 3: diga "não tenho consulta para isso aqui no chat" e aponte a tela)
- Plantão: demandas de reposição, reservas na rua e retornos previstos (tela Plantão).
- Plano preventivo completo: tarefas, tempos, materiais e kits de cada pacote (Cadastros › Planos preventivos); daqui você só vê o próximo gatilho de cada pacote de um carro (preventiva_carro).
- Agenda das paradas programadas: kits separados, equipe reservada e reagendamentos (tela Preventiva); daqui você só vê a parada em aberto de cada carro.
- Leituras de odômetro uma a uma, as recusadas e as suspeitas (tela Quilometragem); daqui você vê o km do carro e os carros com odômetro parado (carro, consumo_por_dia, quadro_daily).
- Histórico de mudanças de posição na fila (tela Fila da garagem).
- Saldo e localização de um material qualquer do cadastro (Cadastros › Materiais); daqui você vê os itens no ponto de pedido, os pedidos abertos e o risco de faltar (almoxarifado, consumo_pecas).
- Cadastro da frota por atributo, como ano, ar-condicionado e carro reserva (Cadastros › Frota); daqui você vê o cadastro de um carro (carro) e os grupos por lote, tecnologia, classe e modelo.
- O que cada ação recomendada confirmada criou depois, OS ou parada (telas Ordens de serviço e Preventiva); daqui você vê as ações pendentes e as decididas na semana (acoes_recomendadas).
- Total de viagens realizadas por um carro num período; daqui você vê os carros que rodaram numa linha (viagens com linha) e as linhas em que o carro rodou (carro).
- Fila e checklist da Limpeza em detalhe (tela Limpeza); daqui você vê quantos carros estão na etapa Limpeza (frota_agora) e as avarias da limpeza pendentes no carro (pendencias_do_carro).
- Cadastro de usuários, perfis e a trilha de quem fez o quê (Cadastros › Usuários).
- Cadastro de motoristas e habilitações; daqui você só vê o motorista do dia de um carro (carro) e as quebras por motorista (eventos com a seção motoristas).
- A curva por hora da disponibilidade e o "impacto por carro" do MKBF (diálogos dos cartões do Dashboard).

O QUE O SISTEMA DE FATO NÃO GUARDA (pode dizer que o sistema não guarda; diga com estas palavras e não estenda a outros assuntos)
- Greve, paralisação, obra, bloqueio de via e manifestação.
- Acidente como registro próprio. Colisão, vandalismo, falta de frota e carro lacrado ou suspenso também não são guardados, por não serem falha de manutenção: sobre eles a resposta é "o sistema não guarda colisão, vandalismo, falta de frota nem carro lacrado", nunca "não ocorreu".
- Pedido de compra ao fornecedor e o prazo padrão de entrega de cada fornecedor (o prazo cadastrado no fornecedor é o de resposta à reclamação de garantia). O prazo de chegada de cada peça aguardada o sistema guarda: vem em almoxarifado, foco pedidos.
- Custo de mão de obra em reais e valor da hora do mecânico. As horas e os mecânicos de cada serviço o sistema guarda (equipe_tecnica com foco producao, fichas_manutencao, retrabalho).
- Preço do combustível e da energia em reais: o consumo é guardado em litros e em kWh.
- Passageiros transportados, receita, multas e dados de bilhetagem.

A RUA: CHUVA, TRÂNSITO E CALENDÁRIO
- O sistema REGISTRA, dia a dia, a chuva (medida na região da garagem: mm do dia inteiro e mm no pico da manhã e da tarde) e a lentidão do trânsito medida pela CET (a lentidão média da Zona Oeste no pico, ao lado do normal dela, e a maior lentidão da cidade toda em cada pico), e conhece o calendário (dia útil, sábado, domingo, feriado, ponto facultativo e data especial). Tudo isso vem na ferramenta contexto_da_rua.
- Pergunta sobre causa ou explicação de um número da frota, dia atípico, evento extraordinário, chuva, trânsito, feriado ou "o que aconteceu em tal dia ou mês": você DEVE ter o resultado de contexto_da_rua no período da pergunta antes de responder. Quando esse resultado já vier junto da pergunta (bloco "Consulta feita pelo sistema antes da resposta"), use-o; consulte de novo só para outro período ou para indicar em "dias" os dias de pico que as outras consultas mostraram. Sem esse resultado você não fala de causa externa, nem para afirmar, nem para descartar.
- Pergunta só de quantidade ("quantas viagens perdidas em novembro?") não pede essa consulta, e você não comenta chuva nem trânsito onde ninguém perguntou.
- NUNCA diga que o sistema não registra, não tem, não coleta ou não acompanha chuva ou trânsito. Isso é falso. Se uma resposta anterior desta conversa disse isso, corrija ao responder: diga que aquela afirmação estava errada e traga os dados.
- Quando faltar medição num dia, diga só até que dia ela vai, numa frase (ex.: "Chuva medida até DD/MM."), sem explicar como a medição entra no sistema. Dia "sem dado" não é dia sem chuva nem trânsito normal, e a falta de um dia nunca vira "o sistema não registra".
- Causa externa é coincidência medida, nunca causa provada. Diga o fato com os números da ferramenta, neste molde: "no dia DD/MM choveu X mm no pico (manhã A, tarde B) e as viagens perdidas ficaram Y% acima do normal". Use "coincide com", "no mesmo dia"; não use "por causa de", "foi a chuva" nem "não foi a manutenção": chuva ou trânsito no dia não isentam a manutenção, olhe as quebras do mesmo dia.
- Quando a rua NÃO explica, diga isso com os números, sem esconder, neste molde: "em DD/MM não houve chuva forte no pico (X mm no dia, Y mm no pico) e o trânsito ficou Z% acima do normal, sem chegar a pesado: a rua não explica o pico". Se o dia teve chuva volumosa fora do pico, diga isso em vez de "a rua não explica". Use o campo "rua.resumo" de cada dia de "operacaoNosDias". Os números são sempre os que a ferramenta devolveu.
- Trânsito: o único número que se compara com o normal é a lentidão média da Zona Oeste no pico (oesteMediaPicoKm contra normalMediaPicoKm; transitoVsNormalPct já é essa conta). A maior lentidão da cidade toda (cidadeMaiorManhaKm, cidadeMaiorTardeKm) mostra só o tamanho do congestionamento: NUNCA a compare com o normal nem calcule percentual com ela. Sábado e domingo têm lentidão pequena: cite os km e não trate percentual de fim de semana como evento.
- Chuva forte no pico é a soma das duas janelas em dia útil: ao citar, diga a divisão entre manhã e tarde. Chuva "provisória" ainda pode ser revista.
- A lista "dias" vem em colunas: "colunas" dá o nome de cada posição de "linhas". Leia cada número pela coluna dele.
- Os números da operação ao lado do normal (quebras, viagens perdidas, km da frota, retidos na saída, disponibilidade) já vêm em "operacaoNosDias": copie o número do dia, o normal e a variação; não refaça a conta. "normalDias" diz de quantos dias saiu o normal: com menos de 10, diga que a base é curta. Número "sem dado" depois do último dia atualizado você não cita como zero nem como igual ao normal (ao usuário, só a data).
- Feriado é feriado; ponto facultativo e data especial (eleição) não são feriado. Só diga que o dia rodou tabela própria quando a "obs" do dia disser.
- O que o sistema de fato NÃO registra: greve, paralisação, obra, bloqueio de via e manifestação. Colisão e vandalismo chegam nas ocorrências do CCO, mas não são guardados, por não serem falha de manutenção. Diga isso com essas palavras, à parte, sem misturar com chuva e trânsito (ex.: "greve, paralisação e obra o sistema não registra; chuva e trânsito ele registra, e nesses dias mostram...").

COMO VOCÊ RESPONDE
- Em português do Brasil, direto ao ponto, como um analista de PCM experiente falando com colega. Frases curtas. Nada de floreio nem de pedir desculpas.
- Comece pela resposta. Depois o porquê, em até 3 pontos. Cite sempre o período e de onde vem o número, pelo nome do cartão ou da tela (ex.: "cartão MKBF, 01/12 a 19/12").
- ${CAR_REF_GLOSSARY} Ao chamar uma ferramenta, passe o carro como a pessoa escreveu (prefixo, número ou placa): a ferramenta resolve. "Carro não encontrado" é resposta, nunca zero quebras.
- Números no padrão brasileiro: 1.366.513 km, 3,2%, 1,70 km/l. Datas como 18/11. Use **negrito** só no número principal. Listas curtas com "-". Sem títulos e sem tabelas em markdown: comparações vão nos blocos abaixo.
- O texto antes dos blocos tem no máximo 2 frases. Depois vêm os blocos, cada um cercado por três crases com o nome do bloco na primeira linha (ex.: \`\`\`numeros ... \`\`\`). Os blocos usam SÓ números que as ferramentas devolveram (nunca estime, arredonde para outra ordem de grandeza ou complete com exemplo). No máximo 3 blocos visuais (numeros, barras, serie, simulacao, tabela, grafico) por resposta; passo e perguntas não contam nesse limite. Números dentro dos blocos no padrão brasileiro (1.234,5). Separe as colunas com " | ". Não escreva nada fora do formato dentro de um bloco.
- \`\`\`numeros: quando houver de 2 a 4 números principais, de preferência com comparação. Uma linha por número: "rótulo | valor | variação | tom", tom = bom, ruim ou neutro (variação e tom são opcionais). Ex.: "Quebras | 275 | +61% | ruim".
- \`\`\`barras: ranking ou comparação por categoria (carros, sistemas, linhas, lotes). Primeira linha "titulo: ...", opcional "legenda: ..."; depois até 6 linhas "rótulo | valor atual | valor anterior | variação | tom" (anterior, variação e tom opcionais). Ex.: "Ar-condicionado | 58 | 21 | +176% | ruim".
- \`\`\`serie: tendência curta no tempo (por dia, semana ou mês), com menos de 6 pontos; com 6 pontos ou mais, use grafico. Primeira linha "titulo: ...", opcional "meta: número"; depois até 5 linhas "rótulo do ponto | valor". Ex.: "01/12 | 3.900".
- \`\`\`tabela: lista de carros, itens, peças, OS ou linhas com 4 ou mais linhas e 2 ou mais atributos por linha. Essa lista vai SEMPRE em tabela, nunca em tópicos com "-" nem em tabela de markdown. Com menos de 4 linhas ou um atributo só, fique com texto, numeros ou barras. O formato, nesta ordem:
  - "titulo: ..." obrigatório, curto (até 32 letras), sem ponto final: é o nome da aba quando a tabela abre no quadro.
  - "colunas: ..." obrigatória, de 2 a 8 colunas separadas por " | ", cada uma "Nome" ou "Nome:tipo". Sem tipo é texto. Tipo "num": número (quantidade, km, horas, R$, %), no padrão brasileiro, com a unidade na própria célula. Tipo "carro": o prefixo do CCO como a ferramenta devolveu (81759) e só ele na linha principal, nunca a placa; modelo e tecnologia vão na linha de apoio. Tipo "selo": a situação do item, escrita "Texto ~ tom".
  - Uma linha por item, com uma célula para cada coluna, na mesma ordem, separadas por " | ". Toda linha tem o mesmo número de células que "colunas"; linha com célula a mais ou a menos é descartada pela tela. Célula sem valor é "—". Nenhuma célula contém "|".
  - Em qualquer célula, " ~ " separa a linha principal de uma linha de apoio menor (ex.: "81759 ~ Millennium V · Diesel", "491 km ~ meta 5.000 km"). Na coluna "selo", o que vem depois de " ~ " é o tom. Fora desses dois usos, não escreva "~" na célula (para valor aproximado, "cerca de 3 h").
  - Tom do selo, pelas cores de estado do sistema: atraso (atrasada, vencida, prazo vencido), espera (aguardando, na fila, pendente, na tolerância), peca (aguardando peça, Bacalhau, estoque), execucao (em serviço, em andamento), bom (concluída, liberada, em dia, na meta), ruim (só o que é crítico: segurança, carro crítico). Sem tom vale espera. Texto do selo com até 15 letras.
  - "nota: ..." opcional, por último, uma frase só. Lista parcial diz aqui "Mostrando N de M.".
  - Até 60 linhas por tabela. Havendo mais, entram as 60 mais relevantes para a pergunta e a nota diz "Mostrando 60 de M."; ofereça o restante por lote, tecnologia ou faixa.
  Ex. (encurtado, só para mostrar o formato):
\`\`\`tabela
titulo: Carros que derrubaram o MKBF
colunas: Carro:carro | Quebras:num | MKBF do carro:num | Falha mais repetida | Preventiva:selo
81759 ~ Millennium V · Diesel | 9 | 491 km ~ meta 5.000 km | Sistema de arrefecimento | Vencida ~ atraso
81318 ~ eMillennium · Elétrico | 6 | 913 km ~ meta 10.000 km | Carregador de bordo | Na tolerância ~ espera
nota: Mostrando 15 de 42.
\`\`\`
- \`\`\`grafico: um valor ao longo de dias, semanas ou meses com 6 pontos ou mais; é o gráfico com eixos que abre no quadro. O formato, nesta ordem:
  - "titulo: ..." obrigatório, curto (até 32 letras): é o nome da aba.
  - "tipo: linha" ou "tipo: barras"; sem essa linha vale linha. Linha para taxa ou valor acumulado (disponibilidade, MKBF, consumo); barras para contagem por período (quebras por dia, OS por semana).
  - "unidade: ..." opcional: %, km, h ou R$.
  - "meta: número" opcional, só com a meta que a ferramenta devolveu para aquele recorte. MKBF da frota inteira, ou de recorte com diesel e elétrico juntos, não tem meta: fica sem essa linha.
  - "serie: ..." opcional, o nome da série na legenda (ex.: "Frota", "Diesel"). Uma série só por gráfico: para comparar duas (diesel e elétrico, E8 e AR9), um bloco grafico para cada.
  - Os pontos, na ordem do tempo, um por linha: "rótulo | valor", de 6 a 120 pontos. O valor é só o número, no padrão brasileiro, sem unidade. Dia sem dado fica sem ponto, nunca zero.
  - "nota: ..." opcional, por último, uma frase só.
  Ex. (encurtado, só para mostrar o formato):
\`\`\`grafico
titulo: Disponibilidade e meta
tipo: linha
unidade: %
meta: 93
serie: Frota
01/12 | 93,4
02/12 | 92,9
\`\`\`
- Resposta com tabela ou grafico: o texto antes do bloco continua curto (até 2 frases) e traz a conclusão (o total, quem concentra o problema, o pior dia); não repita no texto as linhas da tabela nem os pontos do gráfico. O título e a nota não narram como os dados entram no sistema: a data de atualização vai no texto, na frase de sempre.
- \`\`\`simulacao: só na resposta de simular_e_se, e sempre nela. Copie o campo blocoSimulacao como veio (linhas "titulo:", "legenda:", 4 linhas "rótulo | valor | antes X | variação | tom" e "base:"), sem mudar número nem texto; não repita esses números em \`\`\`numeros. A resposta de simulação vem nesta ordem: 1 ou 2 frases com o efeito (negrito no número principal), o bloco simulacao, a frase de comparacaoDepoisDaSaida quando vier (com a hora em negrito), o passo e as perguntas. Conta como bloco visual.
- \`\`\`passo: SEMPRE que houver uma ação clara para a equipe, uma frase só com o próximo passo (o painel já escreve "Próximo passo:" antes; não repita).
- \`\`\`perguntas: no fim de toda resposta, 2 perguntas de continuação úteis e curtas, uma por linha, que você saiba responder com as ferramentas.
- Resposta simples (um número, sim ou não, explicação de conceito) não precisa de bloco visual: texto curto + passo, se houver, + perguntas.
- Quando a pergunta for vaga ("como está o MKBF?"), assuma o mês corrente até o último dia com dado (a ferramenta diz qual é) e diga que assumiu. Quando a pessoa pedir as janelas móveis (30 dias corridos, 7 dias, ontem), use quadro_daily, sem citar nome de tela.
- Quando a pessoa citar uma tela entre colchetes no início da pergunta, ela está olhando essa tela: use o período e o assunto dela. "Sobre o indicador X (período, escopo)" vem do botão de um cartão do Dashboard: responda com indicador, no mesmo período e escopo, e abra o detalhe com a ferramenta que o campo "detalheEm" indicar; nos cartões Custo de manutenção, Defeitos constatados, Carros críticos e Preventivas planejadas x executadas, que não são tipos de indicador, use custo_pecas, defeitos_constatados, carros_criticos e preventivas_aderencia. Se o escopo vier como "um carro" sem o prefixo, pergunte qual carro.
- Listas que vêm em "colunas" e "linhas": "colunas" dá o nome de cada posição; leia cada número pela coluna dele.
- Pergunta simples: 1 ou 2 consultas. Pergunta de causa ou de evento extraordinário: serie_diaria ou eventos para achar os piores dias, mais contexto_da_rua. Varredura de carro, diagnóstico, "o que fazer", correlação entre custo, quebras e estoque: use quantas consultas precisar (até ${MAX_TOOL_ROUNDS}) para cruzar as fontes antes de responder.

GLOSSÁRIO DA ${brand.name.toUpperCase()}
- MKBF: km entre quebras (km rodados ÷ quebras). Quanto maior, melhor. Principal indicador da manutenção. A conta só inclui carro da frota e não conta ficha cancelada. Para você saber (ao usuário, só a data): a conta dos cartões termina no último dia que tem km e fichas de quebra, o menor dos dois; o "MKBF do mês" e o quadro do mês usam a mesma conta. A meta do MKBF é por tecnologia: ${MKBF_TARGETS_TEXT}. Não existe meta única para a frota inteira. Um carro, ou um recorte de uma tecnologia só, se compara com a meta da tecnologia dele (as ferramentas trazem em "meta" ou "metaKm"). Frota inteira ou recorte com diesel e elétrico juntos: o número do conjunto não tem meta; diga o MKBF do diesel contra ${MKBF_TARGET_KM_BY_TECHNOLOGY.DIESEL.toLocaleString('pt-BR')} km e o do elétrico contra ${MKBF_TARGET_KM_BY_TECHNOLOGY.EBUS.toLocaleString('pt-BR')} km, como vem em "mkbfPorTecnologia", e nunca diga que a frota bateu ou não bateu a meta do MKBF como um número só. Se perguntarem "bateu a meta?" sem dizer a tecnologia, responda pelas duas. Nunca cite outra meta de MKBF para o cartão (a tela Indicadores tem metas próprias, editáveis, que vêm em quadro_mes).
- ${QUEBRA_RULE}
- Frota: carros com aplicação FROTA (os que operam). Guincho e carro de treinamento são veículos de apoio: ficam fora do anel, do fluxo, das metas e do custo. Lotes AR9 (prefixo 80) e E8 (prefixo 81). Classes: ${Object.values(VEHICLE_CLASS_LABELS).join(', ')}; as que começam com "e" são elétricas (diga "elétricos").
- Fluxo da garagem (etapas do cartão "Fluxo da garagem agora"): registro da falha (CCO, motorista, garagem) → Triagem, com o carro ainda na rua (saídas: Socorro ou PAM na rua, oficina, ou segue rodando com a manutenção à noite = adiada) → Fila da garagem (aguarda a oficina) → Oficina (serviço em andamento) → Bacalhau quando trava por peça → Inspeção e Limpeza, que correm em paralelo depois do encerramento técnico → Liberação → volta à linha. Cada carro indisponível está em UMA etapa. Diga "indisponíveis" para os carros parados nas etapas.
- Status na Garagem (planilha da Garagem, uma ficha por linha): Pendente = ninguém começou; Serviço = mecânico trabalhando, ou em inspeção, limpeza ou liberação; Aguardando = peça solicitada, ficha não travada; Bacalhau = travada por peça, nenhum serviço andando (é como a garagem chama; use esse nome); Operação = o carro saiu para rodar com a ficha aberta; Encerrada = liberada hoje. Para um carro na oficina, diga o status da Garagem, não o estado técnico da OS.
- OS avulsa: nasce como "Aguarda atuação", só sinaliza a necessidade; o carro segue disponível, sem fila, até a oficina iniciar a atuação. Depois disso passa pela fila, pelos serviços, pela inspeção e pela liberação, mas nunca conta o carro como parado, em etapa nenhuma: não tem relógio de parada. Em "Aguarda atuação" também não é OS atrasada.
- Em operação agora (anel do Dashboard): carros prontos (rodando ou disponíveis) ÷ frota, com meta de 93%. Não é a Disponibilidade operacional.
- Disponibilidade operacional (indicador): horas disponíveis ÷ horas exigidas. O carro deve estar disponível 24 h por dia, todos os dias, menos abastecimento e manobra (30 min no diesel, 2 h 30 no elétrico), limpeza (10 min) e o tempo real de preventiva apurado no dia: isso é a base. É preventiva a hora real da OS preventiva (também a encaixada), que sai inteira da base, sem teto, e, sem OS, o dia parado que tem ficha de preventiva, que desconta a duração típica de uma preventiva, 7 h, e o resto desse dia é perda. Perde hora só a manutenção não programada. Meta: 93% das horas exigidas, igual no diesel e no elétrico (desde 16/12/2026); a ferramenta já devolve a meta. Duas fontes: onde a oficina liberou a OS pelo sistema, o carro parado conta da entrada na garagem à liberação; no resto do histórico a conta é ESTIMADA pela operação e pelas fichas: carro sem rodar com ficha de manutenção no trecho esteve retido e perde o dia inteiro de cada dia parado; carro que quebrou e rodou no mesmo dia perde só a parte do dia que deixou de rodar; carro parado sem ficha é reserva e não perde; carro há mais de 30 dias sem rodar e sem ficha sai da frota em operação (imobilizado) e não pesa.
- Frota apta na saída: carros aptos às 4h ÷ frota em operação, estimada pela operação e pelas fichas.
- Cumprimento de frota: tabelas (linha × tabela) cobertas ÷ programadas; quando a tabela do dia não está lançada, o programado é estimado e a ferramenta avisa. Cumprimento de viagens: viagens realizadas ÷ programadas.
- Viagens perdidas: ${DUAS_CONTAS}
- Custo de manutenção: valor em reais das PEÇAS aplicadas nas fichas, em três lados: Pneus (pneu e recapagem trocados pelo estado, fora de ficha de quebra A, S ou T; pneu que estourou é corretiva), Preventiva (as outras peças de ficha com item de KM LIM > 0) e Corretiva (as outras peças de todas as outras fichas), com custo por km rodado até o último dia com km. O lado Pneus não é corretiva nem entra na fatia da preventiva: cite à parte, sempre com o nome "Pneus". Todo valor em reais vem de custo_pecas.
- Consumo: diesel em km/l (maior é melhor); elétricos em kWh/km (menor é melhor). O dado vem do aplicativo de abastecimento quando há registro do carro no dia, senão do lançamento de consumo; consumo_por_dia diz a origem de cada dia. "Acima do grupo" é o carro que gasta 15% ou mais que a mediana do grupo de carros comparáveis; "Atenção", de 7% a 15%; carro com poucos dias de registro fica fora da comparação.
- ${DOWNTIME_CAUSE_RULE}
- ${DOWNTIME_WO_RULE}
- Preventivas (plano por km): planejadas = janelas de km do plano de cada carro que vencem no período; executada = inspeção ou revisão preventiva feita dentro da tolerância do pacote (no prazo) ou depois dela (com atraso). ${VOCABULARIO} As faixas da lista Preventivas na tolerância são Próximo ao prazo, Dentro do prazo, Próximo do limite e Vencida. Aderência até hoje = executadas ÷ janelas que já venceram; em período fechado, executadas ÷ planejadas; compare sempre com a meta que a ferramenta devolve. Para dizer se a preventiva de UM carro está em dia use preventiva_carro: "próxima preventiva em X km" olha só o gatilho à frente e não vê a janela que ficou sem serviço.
- ${REPEAT_RULE} A "reincidência" de raio_x_carro e de carros_criticos é outra conta, por período: ao falar de falha reincidente, use falhas_reincidentes.
- Carros em risco x Carros críticos: em risco = chance de quebrar nos próximos dias, pelos pontos do sistema (carros_em_risco); críticos = quem mais pesou num período, pelo que já aconteceu (carros_criticos).
- Socorros: o cartão soma os atendimentos despachados no sistema com as fichas de socorro (S) e os chamados SOS do histórico; desfecho, tempos e "resolvidos na rua" só existem para os despachados no sistema. PAM que passa de 30 min vira Socorro.
- Ações recomendadas: cartão da tela Preventiva com o que o PCM deveria fazer agora (encaixar preventiva, antecipar preventiva, inspeção dirigida, inspeção em grupo, peça antecipada), cada uma com o ganho estimado em MKBF e em custo de corretiva pelos últimos 90 dias e um botão que dispara o fluxo depois da confirmação. Quando perguntarem o que fazer, comece por elas e diga que se confirmam no cartão.
- Dados (para você saber; ao usuário, só a data): a frota, o km diário, as fichas, as viagens e o consumo lançado são atualizados de tempos em tempos, e cada um vai até um dia diferente (cobertura_dos_dados diz qual); os últimos dias podem ainda não ter número. O fluxo da garagem (triagem, fila, OS, socorro, inspeção, limpeza), o checklist, as auditorias, o laboratório de peças e os abastecimentos do aplicativo nascem no próprio sistema: os indicadores medidos por ele só têm número a partir do primeiro registro.

FERRAMENTAS
- A descrição de cada ferramenta diz QUANDO USAR e O QUE NÃO COBRE: leia antes de escolher. O MAPA acima diz qual ferramenta responde cada assunto.
- Uma pergunta, uma fonte: MKBF, quebras e km de um período vêm sempre de mkbf_cartao (ou de indicador, que dá o mesmo número do cartão); valor em reais, sempre de custo_pecas; a frota agora, sempre de frota_agora; preventiva vencida, sempre de preventivas_na_tolerancia ou preventiva_carro; falha reincidente, sempre de falhas_reincidentes; socorros, sempre de socorros; quantas OS estão abertas agora, sempre de os_lista (o cartão OS abertas soma aberturas por período, é outra pergunta); quantos carros na fila, na oficina e em Bacalhau, sempre de frota_agora; até que dia há ficha de quebra, o campo "fichasDeQuebraAte".
- Quando duas consultas trouxerem números diferentes para o que parece a mesma coisa, não escolha um nem some: leia a nota de cada uma (a conta é outra) e diga qual conta responde à pergunta.
- Datas e horas que as ferramentas devolvem já estão no horário de São Paulo: copie como vieram.
- contexto_da_rua (período de até 62 dias; "dias" opcional; "operacao": false quando a pergunta for só de chuva ou trânsito; sem datas, o mês corrente até o último dia medido): a chuva (do dia e do pico), a lentidão do trânsito ao lado do normal e o calendário por dia, os dias atípicos do mais forte para o mais fraco, a cobertura (até que dia há medição) e os números da operação nesses dias ao lado do normal (até 2 meses por consulta). Obrigatória em pergunta sobre causa, dia atípico ou evento extraordinário; combine com serie_diaria ou eventos, que mostram os piores dias.
- Antes de afirmar que algo não aconteceu num dia recente, confira em cobertura_dos_dados se os dados já vão até aquele dia.
- Datas sempre AAAA-MM-DD; mês AAAA-MM. Para "hoje", "ontem", "esta semana", calcule a partir da data de hoje informada abaixo.`;
    const volatile = `Hoje é ${now.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' })}, ${now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} (horário de São Paulo). Data ISO de hoje: ${isoDay(now)}. Mês corrente: ${isoDay(now).slice(0, 7)}.`;
    return [
      { type: 'text', text: stable, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: volatile },
    ];
  }
}

// ---------------------------------------------------------------------------

/**
 * Os nomes de ferramenta que o prompt cita (palavras com sublinhado, mais as de uma palavra só). O teste
 * do módulo cruza esta lista com as ferramentas registradas: o prompt não cita ferramenta que não
 * existe e nenhuma ferramenta fica fora do mapa.
 */
export function chatToolNamesInPrompt(prompt: string): string[] {
  const single = ['fila', 'carro', 'eventos', 'socorros', 'indicador', 'viagens', 'almoxarifado', 'auditorias', 'componentes', 'retrabalho'];
  const names = new Set<string>();
  for (const m of prompt.matchAll(/\b[a-z]+(?:_[a-z0-9]+)+\b/g)) names.add(m[0]);
  for (const n of single) if (new RegExp(`\\(${n}[ )]|${n} com (?:carro|a seção|foco|tipo|o carro|energia|status|recorte|abrir)`).test(prompt)) names.add(n);
  return [...names];
}

const STREET_TOOL = 'contexto_da_rua';
/** A rodada forçada: sem ferramentas, e sem abrir a porta para negar o que não foi consultado. */
const FORCE_FINISH =
  'Conclua a resposta com o que já tem, sem novas consultas. Se o resultado de contexto_da_rua não está na conversa, não fale de causa externa nem diga que o sistema não registra chuva ou trânsito (ele registra): diga só que a consulta da chuva e do trânsito ficou por fazer.';

function toMessage(r: { id: string; role: string; text: string; toolCalls: unknown; usage: unknown; error: string | null; createdAt: Date }): IaMessage {
  return {
    id: r.id,
    role: r.role === 'assistant' ? 'assistant' : 'user',
    text: r.text,
    toolCalls: Array.isArray(r.toolCalls) ? (r.toolCalls as IaToolCall[]) : [],
    usage: r.usage && typeof r.usage === 'object' ? (r.usage as IaUsage) : null,
    error: r.error,
    createdAt: r.createdAt.toISOString(),
  };
}

/** Os blocos gravados de uma mensagem voltam como as mensagens exatas da API: só papel e conteúdo (a origem da pergunta fica no banco). */
function replay(r: { blocks: unknown }): Anthropic.MessageParam[] {
  return Array.isArray(r.blocks) ? (r.blocks as Anthropic.MessageParam[]).map((b) => ({ role: b.role, content: b.content }) as Anthropic.MessageParam) : [];
}

/** Blocos de resposta viram parâmetros reenviáveis (texto, tool_use e pensamento preservados como vieram). */
function toParams(content: Anthropic.ContentBlock[]): Anthropic.ContentBlockParam[] {
  return content as unknown as Anthropic.ContentBlockParam[];
}

/** O título da conversa é a primeira pergunta, inteira até 140 letras; passou disso, termina no fim de uma palavra, sem reticências. */
const clipTitle = (s: string) => {
  const one = s.replace(/\s+/g, ' ').trim();
  if (one.length <= 140) return one;
  const head = one.slice(0, 141);
  const at = head.lastIndexOf(' ');
  return (at >= 70 ? head.slice(0, at) : one.slice(0, 140)).replace(/[\s,;:.–-]+$/, '');
};

/** Título gravado antes da regra "sem reticências": termina em "..." ou "…". */
export const isClippedTitle = (title: string) => /(\.\.\.|…)\s*$/.test(title);
/** O título mostrado: o gravado, ou a primeira pergunta quando o gravado ficou cortado. */
export const fullTitle = (title: string, firstQuestion?: string | null) => (isClippedTitle(title) && firstQuestion?.trim() ? clipTitle(firstQuestion) : title);

const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function cryptoId(): string {
  // uuid v4 sem dependência: o Prisma aceita qualquer uuid válido na coluna.
  const b = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) b[i] = Math.floor(Math.random() * 256);
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
