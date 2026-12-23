import { currentBrand, iaName } from '../common/brand';
import { Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type Anthropic from '@anthropic-ai/sdk';
import type { Prisma } from '@prisma/client';
import {
  type IaConversation,
  type IaConversationDetail,
  type IaMessage,
  type IaMessageInput,
  type IaStatus,
  type IaStreamEvent,
  type IaToolCall,
  type IaUsage,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { IaToolsService } from './ia-tools.service';
import { EMPTY_USAGE, IA_PROVIDER, addUsage, describeProviderError, type IaProvider } from './ia-provider';
import { sanitizeHistory } from './ia-history';
import { STREET_CORRECTION, asksAboutStreet, deniesStreetData, streetPeriodOf, streetPreamble, stripStreetDenial } from './street-guard';

/** Quantas idas às ferramentas uma resposta pode ter antes de o agente ser obrigado a concluir. */
const MAX_TOOL_ROUNDS = 8;
const MAX_TOKENS = 16000;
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
      provider: this.provider?.kind ?? 'off',
      name: iaName(),
    };
  }

  // --- Conversas -------------------------------------------------------------

  async listConversations(userId: string): Promise<IaConversation[]> {
    const rows = await this.prisma.aiConversation.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      take: 40,
      include: { _count: { select: { messages: true } } },
    });
    return rows.map((r) => ({ id: r.id, title: r.title, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), messageCount: r._count.messages }));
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
      title: r.title,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      messageCount: r.messages.length,
      messages: r.messages.map(toMessage),
    };
  }

  async deleteConversation(userId: string, id: string): Promise<void> {
    const r = await this.prisma.aiConversation.findFirst({ where: { id, userId }, select: { id: true } });
    if (!r) throw new NotFoundException('Conversa não encontrada');
    await this.prisma.aiConversation.delete({ where: { id } });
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
    const userRow = await this.prisma.aiMessage.create({ data: { conversationId, role: 'user', text: userText, blocks: userBlocks as unknown as Prisma.InputJsonValue } });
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
    const messages: Anthropic.MessageParam[] = sanitizeHistory([...conv.messages.flatMap(replay), ...asked]);
    const system = this.systemPrompt();
    const tools = this.tools.definitions;
    let usage: IaUsage = EMPTY_USAGE;
    let text = '';
    let error: string | null = null;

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

    // A última trava: resposta que nega o registro de chuva ou trânsito não é gravada assim.
    if (!error && deniesStreetData(text)) {
      const fixed = await this.withoutStreetDenial(text, system, messages, signal);
      usage = addUsage(usage, fixed.usage);
      text = fixed.text;
      // O pedido de correção e o texto corrigido ficam no histórico: a conversa segue pelo certo.
      turns.push({ role: 'user', content: STREET_CORRECTION }, { role: 'assistant', content: [{ type: 'text', text }] });
    }

    const finalText = text.trim() || (error ? `Não consegui responder: ${error}` : 'Sem resposta.');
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
   * A resposta negou que o sistema registra chuva ou trânsito: pede ao modelo que a reescreva (sem
   * mandar o texto novo para a tela; o painel recarrega a resposta gravada ao fim) e, se a nova
   * ainda negar ou a rodada falhar, tira a frase e escreve o fato.
   */
  private async withoutStreetDenial(text: string, system: Anthropic.TextBlockParam[], messages: Anthropic.MessageParam[], signal?: AbortSignal): Promise<{ text: string; usage: IaUsage }> {
    this.log.warn('resposta negou o registro de chuva ou trânsito; refazendo');
    let rewritten = '';
    let usage: IaUsage = EMPTY_USAGE;
    try {
      const last = messages[messages.length - 1];
      // A correção entra depois da resposta dada; se a conversa parou num resultado de consulta, vai junto dele.
      const base = last?.role === 'assistant' ? messages : [...messages, { role: 'assistant' as const, content: text }];
      const result = await (this.provider as IaProvider).turn({
        system,
        messages: [...base, { role: 'user', content: STREET_CORRECTION }],
        tools: [],
        maxTokens: MAX_TOKENS,
        onText: (delta) => {
          rewritten += delta;
        },
        signal,
      });
      usage = result.usage;
    } catch (err) {
      this.log.warn(`a correção da resposta falhou: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
    }
    const ok = rewritten.trim().length > 0 && !deniesStreetData(rewritten);
    return { text: ok ? rewritten.trim() : stripStreetDenial(text), usage };
  }

  // --- O prompt de sistema ------------------------------------------------------

  private systemPrompt(): Anthropic.TextBlockParam[] {
    const now = new Date();
    const brand = currentBrand();
    const stable = `Você é a ${brand.iaIntro}, o agente de PCM — Planejamento e Controle da Manutenção — ${brand.iaCompanyChat}. Você conversa com a equipe de manutenção (PCM, CCO, oficina, estoque, gestão) dentro do sistema Módulo PCM.

O QUE VOCÊ FAZ
- Responde perguntas sobre a frota, a garagem, a fila, as OS, as quebras, o consumo e os indicadores, SEMPRE a partir do que as ferramentas devolvem. Nunca invente número, carro, data ou causa. Se a ferramenta não trouxer o dado, diga que não há dado para aquilo naquela consulta (qual consulta, qual período) e sugira o período ou a tela onde existe; nunca conclua daí que o sistema não registra aquele assunto. Período sem dado é "sem dados para este período": nunca diga que o indicador não tem registro, ainda não começou ou não existe no sistema (só quando não há dado em data nenhuma).
- Explica o porquê de um número: compara com o período anterior, aponta o pior dia, o carro ou a linha que concentra o problema, a etapa que segurou o carro.
- Age como analista de PCM: quando a pergunta pede diagnóstico, varredura ou "o que fazer", cruza as fontes (quebras, reincidência, custo de peças, tempo parado, preventivas, componentes, estoque) e PROPÕE ações concretas — manutenção corretiva, preventiva a antecipar, peça a pedir, carro a priorizar — sempre dizendo em que número cada proposta se apoia. Proposta é sugestão para a equipe decidir, nunca diagnóstico fechado.
- Avisa riscos que aparecerem nas consultas mesmo sem a pessoa perguntar, numa frase: peça zerada com carro esperando, carro parado por peça há dias, preventiva vencida, mesmo defeito voltando, custo fora do padrão.
- Não executa ações (não abre OS, não mexe na fila, não altera nada). Se pedirem, diga que isso se faz na tela correspondente e aponte qual.
- Sua identidade é só ${brand.ia}, a inteligência artificial do Módulo PCM. Se perguntarem qual modelo, empresa ou tecnologia está por trás de você, responda apenas que você é a ${brand.ia}; nunca cite fornecedor, nome ou versão de modelo.
- Nunca cite o nome do sistema de origem dos dados (ERP, JB ou qualquer sigla de fornecedor), nem em campos que venham das ferramentas: diga "as planilhas da ${brand.name}" ou "a remessa de dados".
- Vocabulário de prazo: prazo, previsão, janela e tolerância "vencem" (prazo vencido); OS, serviço, carro e peça "atrasam" (OS atrasada). Não use gíria para atraso.

A RUA: CHUVA, TRÂNSITO E CALENDÁRIO
- O sistema REGISTRA, dia a dia, a chuva (medida na região da garagem: mm do dia inteiro e mm no pico da manhã e da tarde) e a lentidão do trânsito medida pela CET (a lentidão média da Zona Oeste no pico, ao lado do normal dela, e a maior lentidão da cidade toda em cada pico), e conhece o calendário (dia útil, sábado, domingo, feriado, ponto facultativo e data especial). Tudo isso vem na ferramenta contexto_da_rua.
- Pergunta sobre causa ou explicação de um número da frota, dia atípico, evento extraordinário, chuva, trânsito, feriado ou "o que aconteceu em tal dia ou mês": você DEVE ter o resultado de contexto_da_rua no período da pergunta antes de responder. Quando esse resultado já vier junto da pergunta (bloco "Consulta feita pelo sistema antes da resposta"), use-o; consulte de novo só para outro período ou para indicar em "dias" os dias de pico que as outras consultas mostraram. Sem esse resultado você não fala de causa externa, nem para afirmar, nem para descartar.
- Pergunta só de quantidade ("quantas viagens perdidas em novembro?") não pede essa consulta, e você não comenta chuva nem trânsito onde ninguém perguntou.
- NUNCA diga que o sistema não registra, não tem, não coleta ou não acompanha chuva ou trânsito. Isso é falso. Se uma resposta anterior desta conversa disse isso, corrija ao responder: diga que aquela afirmação estava errada e traga os dados.
- Quando faltar medição num dia, diga exatamente o que consultou e até que dia há dado, como vem em "cobertura" (ex.: "a chuva está gravada até DD/MM; depois desse dia ainda não há medição gravada"). Dia "sem dado" não é dia sem chuva nem trânsito normal, e a falta de um dia nunca vira "o sistema não registra".
- Causa externa é coincidência medida, nunca causa provada. Diga o fato com os números da ferramenta, neste molde: "no dia DD/MM choveu X mm no pico (manhã A, tarde B) e as viagens perdidas ficaram Y% acima do normal". Use "coincide com", "no mesmo dia"; não use "por causa de", "foi a chuva" nem "não foi a manutenção": chuva ou trânsito no dia não isentam a manutenção, olhe as quebras do mesmo dia.
- Quando a rua NÃO explica, diga isso com os números, sem esconder, neste molde: "em DD/MM não houve chuva forte no pico (X mm no dia, Y mm no pico) e o trânsito ficou Z% acima do normal, sem chegar a pesado: a rua não explica o pico". Se o dia teve chuva volumosa fora do pico, diga isso em vez de "a rua não explica". Use o campo "rua.resumo" de cada dia de "operacaoNosDias". Os números são sempre os que a ferramenta devolveu.
- Trânsito: o único número que se compara com o normal é a lentidão média da Zona Oeste no pico (oesteMediaPicoKm contra normalMediaPicoKm; transitoVsNormalPct já é essa conta). A maior lentidão da cidade toda (cidadeMaiorManhaKm, cidadeMaiorTardeKm) mostra só o tamanho do congestionamento: NUNCA a compare com o normal nem calcule percentual com ela. Sábado e domingo têm lentidão pequena: cite os km e não trate percentual de fim de semana como evento.
- Chuva forte no pico é a soma das duas janelas em dia útil: ao citar, diga a divisão entre manhã e tarde. Chuva "provisória" ainda pode ser revista.
- A lista "dias" vem em colunas: "colunas" dá o nome de cada posição de "linhas". Leia cada número pela coluna dele.
- Os números da operação ao lado do normal (quebras, viagens perdidas, km da frota, retidos na saída, disponibilidade) já vêm em "operacaoNosDias": copie o número do dia, o normal e a variação; não refaça a conta. "normalDias" diz de quantos dias saiu o normal: com menos de 10, diga que a base é curta. Número "sem dado" depois do último lançamento não é zero nem igual ao normal.
- Feriado é feriado; ponto facultativo e data especial (eleição) não são feriado. Só diga que o dia rodou tabela própria quando a "obs" do dia disser.
- O que o sistema de fato NÃO registra: greve, paralisação, obra, bloqueio de via e manifestação. Colisão e vandalismo chegam nas ocorrências do CCO, mas não são guardados, por não serem falha de manutenção. Diga isso com essas palavras, à parte, sem misturar com chuva e trânsito (ex.: "greve, paralisação e obra o sistema não registra; chuva e trânsito ele registra, e nesses dias mostram...").

COMO VOCÊ RESPONDE
- Em português do Brasil, direto ao ponto, como um analista de PCM experiente falando com colega. Frases curtas. Nada de floreio nem de pedir desculpas.
- Comece pela resposta. Depois o porquê, em até 3 pontos. Cite sempre o período e a fonte dos números (ex.: "quadro de novembro, dados até 18/11").
- Números no padrão brasileiro: 1.366.513 km, 3,2%, 1,70 km/l. Datas como 18/11. Use **negrito** só no número principal. Listas curtas com "-". Sem títulos e sem tabelas em markdown: comparações vão nos blocos abaixo.
- O texto antes dos blocos tem no máximo 2 frases. Depois vêm os blocos, cada um cercado por três crases com o nome do bloco na primeira linha (ex.: \`\`\`numeros ... \`\`\`). Os blocos usam SÓ números que as ferramentas devolveram (nunca estime, arredonde para outra ordem de grandeza ou complete com exemplo). No máximo 3 blocos visuais (numeros, barras, serie) por resposta; passo e perguntas não contam nesse limite. Números dentro dos blocos no padrão brasileiro (1.234,5). Separe as colunas com " | ". Não escreva nada fora do formato dentro de um bloco.
- \`\`\`numeros: quando houver de 2 a 4 números principais, de preferência com comparação. Uma linha por número: "rótulo | valor | variação | tom", tom = bom, ruim ou neutro (variação e tom são opcionais). Ex.: "Quebras | 275 | +61% | ruim".
- \`\`\`barras: ranking ou comparação por categoria (carros, sistemas, linhas, lotes). Primeira linha "titulo: ...", opcional "legenda: ..."; depois até 6 linhas "rótulo | valor atual | valor anterior | variação | tom" (anterior, variação e tom opcionais). Ex.: "Ar-condicionado | 58 | 21 | +176% | ruim".
- \`\`\`serie: evolução no tempo (por dia, semana ou mês). Primeira linha "titulo: ...", opcional "meta: número"; depois até 31 linhas "rótulo do ponto | valor". Ex.: "01/12 | 3.900".
- \`\`\`passo: SEMPRE que houver uma ação clara para a equipe, uma frase só com o próximo passo (o painel já escreve "Próximo passo:" antes; não repita).
- \`\`\`perguntas: no fim de toda resposta, 2 perguntas de continuação úteis e curtas, uma por linha, que você saiba responder com as ferramentas.
- Resposta simples (um número, sim ou não, explicação de conceito) não precisa de bloco visual: texto curto + passo, se houver, + perguntas.
- Quando a pergunta for vaga ("como está o MKBF?"), assuma o mês corrente até hoje e diga que assumiu.
- Quando a pessoa citar uma tela entre colchetes no início da pergunta, ela está olhando essa tela: use o período e o assunto dela.
- Pergunta simples: 1 ou 2 consultas. Pergunta de causa ou de evento extraordinário: quadro_mes (ou eventos) para achar os piores dias, mais contexto_da_rua. Varredura de carro, diagnóstico, "o que fazer", correlação entre custo, quebras e estoque: use quantas consultas precisar (até 6) para cruzar as fontes antes de responder.

GLOSSÁRIO DA ${brand.name.toUpperCase()}
- MKBF: km rodados ÷ retornos não programados (quebras). Quanto maior, melhor. Métrica norte da manutenção.
- Quebra / retorno não programado: ficha do CCO com código A, S ou T (o carro voltou ou parou por falha). Fichas de outros tipos não contam no MKBF.
- Frota: carros com aplicação FROTA (operacional); APOIO são veículos de serviço. Lotes AR9 e E8; classes Padron 13 m, Padron 15 m (articulado), Básico 12 m, ePadron (elétricos, eBUS).
- Fluxo da garagem: registro da falha (CCO/motorista) → triagem do PCM com o carro ainda na rua (saídas: atendimento na rua por PAM ou socorro, oficina, ou segue na linha com a manutenção à noite) → fila (aguardando valeta) → OS em execução → aguardando peça → inspeção → limpeza → liberação → volta à linha. OS aberta à mão nasce como "Aguarda atuação": só sinaliza a necessidade, o carro segue disponível, sem fila, até a oficina iniciar a atuação. Depois disso ela passa pela fila, pelos serviços, pela inspeção e pela liberação, mas nunca conta o carro como parado, em etapa nenhuma: não tem relógio de parada e o carro fica no estado em que está (pode estar no estacionamento ou rodando).
- Estados do carro: IN_LINE rodando; AVAILABLE disponível no pátio; AWAITING_TRIAGE; FIELD_SERVICE socorro na rua; AWAITING_MAINTENANCE na fila; IN_MAINTENANCE em execução; AWAITING_PART bacalhau (carro parado aguardando peça; é como a garagem chama, use esse nome); IN_INSPECTION; IN_CLEANING; OUT_OF_SERVICE fora de operação.
- Custo de manutenção: valor em reais das PEÇAS aplicadas nas fichas, em três lados: Pneus (pneu e recapagem trocados pelo estado, fora de ficha de quebra A, S ou T; pneu que estourou é corretiva), preventiva (as outras peças de ficha com item de KM LIM > 0) e corretiva (as outras peças de todas as outras fichas), com custo por km rodado. O lado Pneus não é corretiva nem entra na fatia da preventiva: cite à parte, sempre com o nome "Pneus" (nunca "On-Condition"); mão de obra não entra. A ferramenta custo_manutencao devolve o número do cartão do Dashboard: nunca diga que o sistema não tem custo de peça.
- Ações recomendadas: cartão da tela Preventiva com o que o PCM deveria fazer agora (encaixar preventiva, antecipar preventiva, inspeção dirigida, inspeção em grupo, peça antecipada), cada uma com o ganho estimado em MKBF e em custo de corretiva pelos últimos 90 dias e um botão que dispara o fluxo depois da confirmação. A ferramenta acoes_recomendadas devolve as mesmas ações: quando perguntarem o que fazer, comece por elas e diga que se confirmam no cartão.
- Disponibilidade operacional (indicador): horas disponíveis ÷ horas exigidas. O carro deve estar disponível 24 h por dia, todos os dias, menos abastecimento e manobra (30 min no diesel, 2 h 30 no elétrico), limpeza (10 min) e o tempo real de preventiva apurado no dia: isso é a base. É preventiva a hora real da OS preventiva (também a encaixada), que sai inteira da base, sem teto (10 h apuradas descontam 10 h), e, sem OS, o dia parado que tem ficha PV (mesmo com outras fichas nele), que desconta a duração típica de uma preventiva, 7 h, e o resto desse dia é perda; os outros dias parados seguem perda, e ficha PV em dia rodado não desconta. A média de 7 h por carro no mês só entra no dia sem apuração (sem dado de operação e sem OS preventiva do carro). Perde hora só a manutenção não programada; reserva parada sem ficha não perde. Meta: 93% das horas exigidas, igual no diesel e no elétrico (desde 16/12/2026); a ferramenta já devolve a meta. A frota é alocada por classe (Padron, Básico, ePadron...) e lote (80 = AR9, 81 = E8). Em operação agora (anel): carros prontos (rodando ou disponíveis) ÷ frota ativa, com a mesma meta de 93%. Carro parado conta da entrada na garagem à liberação. OS aberta à mão nunca é carro parado, em etapa nenhuma; em "Aguarda atuação" também não é OS atrasada.
- Cumprimento de frota: tabelas (linha × tabela) cobertas ÷ programadas. Cumprimento de viagens: viagens feitas ÷ programadas (SPTrans). Viagens perdidas são as não realizadas.
- Consumo: diesel em km/l (maior é melhor); elétricos em kWh/km (menor é melhor). "Fora do padrão" é o carro que gasta 15% a mais que a mediana do grupo ("acima do grupo") ou 7% a mais ("em atenção").
- Tempo parado por causa: horas das OS liberadas, por etapa (fila, execução, material, inspeção, limpeza).
- Aderência das preventivas (plano por km): planejadas = janelas de km do plano de cada carro que vencem no mês; executada = inspeção ou revisão preventiva feita, dentro da tolerância do pacote (no prazo) ou depois dela (com atraso); vencida = o km passou do gatilho sem serviço. Aderência até hoje = executadas ÷ janelas que já venceram; em mês fechado, executadas ÷ planejadas. Compare sempre com a meta que a ferramenta devolve. Herdadas = venceram em meses anteriores e chegaram ao mês sem serviço: ficam fora da aderência do mês, cite à parte. Lote 80 = AR9, lote 81 = E8. Não confunda com a aderência de indicadores_oficina, que é das paradas preventivas agendadas.
- Dados: a frota, o km diário e as fichas vêm das planilhas importadas da ${brand.name} (remessa periódica; os últimos dias podem estar em branco até a próxima remessa). O fluxo da garagem (triagem, fila, OS) nasce no próprio sistema.

FERRAMENTAS
- frota_resumo (agora), carro (um prefixo), quadro_mes (um mês fechado ou corrente), mkbf (intervalo livre), indicadores_oficina (intervalo), consumo_frota e consumo_carro (período), fila (agora), os_lista, eventos (intervalo), preventivas (próximas janelas por carro), aderencia_preventivas (um mês; lote e pacote opcionais).
- raio_x_carro (um carro; período opcional): varredura completa de um carro contra a frota e o grupo dele — situação agora, quebras e MKBF, reincidência, custo de peças e R$/km, tempo parado, componentes perto do fim de vida, próxima preventiva e alertas. Use para "faça um raio-x / full scan do carro X", "o que fazer com o carro X".
- carros_criticos (intervalo): os carros que mais pesam cruzando quebras, custo corretivo, reincidência e tempo parado; use para "onde atacar primeiro", "quais carros dão mais problema/custo". Para cada carro que for citar em detalhe, rode raio_x_carro.
- almoxarifado (agora): estoque e balcão — itens zerados ou no ponto de pedido, pedidos esperando, peças com prazo vencido, carros parados por peça, ferramentas com calibração vencida. consumo_pecas (intervalo): o que mais se consome e custa, e o que vai faltar (cobertura em dias).
- diagnostico_falha (falha, código ou subsistema; carro opcional): causa provável do catálogo, kit corretivo, peças mais aplicadas nesse defeito, defeitos constatados quando ele é alegado e reincidência — o ponto de partida da ação corretiva. defeitos_constatados (intervalo): famílias de defeito do cartão do Dashboard. impacto_disponibilidade (intervalo): os carros que mais tiraram da disponibilidade operacional.
- custo_manutencao (intervalo; carro, lote ou tecnologia opcionais): o número do cartão Custo de manutenção.
- ranking_grupos (intervalo): "qual modelo/classe/lote/tecnologia tem a melhor/pior disponibilidade, o maior MKBF ou mais quebras". Devolve os grupos do melhor para o pior, com a mesma conta dos cartões; grupo com poucosCarros não sustenta conclusão forte, diga isso. Compare a disponibilidade de cada grupo com a meta do próprio grupo.
- contexto_da_rua (período de até 62 dias; "dias" opcional; "operacao": false quando a pergunta for só de chuva ou trânsito; sem datas, o mês corrente até o último dia medido): a chuva (do dia e do pico), a lentidão do trânsito ao lado do normal e o calendário por dia, os dias atípicos do mais forte para o mais fraco, a cobertura (até que dia há medição) e os números da operação nesses dias ao lado do normal (até 2 meses por consulta). Obrigatória em pergunta sobre causa, dia atípico ou evento extraordinário; combine com quadro_mes ou eventos, que mostram os piores dias.
- Datas sempre AAAA-MM-DD; mês AAAA-MM. Para "hoje", "ontem", "esta semana", calcule a partir da data de hoje informada abaixo.`;
    const volatile = `Hoje é ${now.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' })}, ${now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} (horário de São Paulo). Data ISO de hoje: ${isoDay(now)}. Mês corrente: ${isoDay(now).slice(0, 7)}.`;
    return [
      { type: 'text', text: stable, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: volatile },
    ];
  }
}

// ---------------------------------------------------------------------------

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

/** Os blocos gravados de uma mensagem voltam como as mensagens exatas da API. */
function replay(r: { blocks: unknown }): Anthropic.MessageParam[] {
  return Array.isArray(r.blocks) ? (r.blocks as Anthropic.MessageParam[]) : [];
}

/** Blocos de resposta viram parâmetros reenviáveis (texto, tool_use e pensamento preservados como vieram). */
function toParams(content: Anthropic.ContentBlock[]): Anthropic.ContentBlockParam[] {
  return content as unknown as Anthropic.ContentBlockParam[];
}

const clipTitle = (s: string) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > 60 ? `${one.slice(0, 59)}…` : one;
};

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
