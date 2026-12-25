import { IA_MESSAGE_ORIGINS, IA_RECENT_QUESTIONS_LIMIT, type IaMessageOrigin, type IaRecentQuestion, iaQuestionKey, pickRecentQuestions } from '@app/shared';

/**
 * As últimas perguntas digitadas pela pessoa, derivadas das mensagens que o banco já guarda (nada
 * novo é gravado e não há coluna nova).
 *
 * Como se separa a pergunta digitada da pergunta de botão:
 * 1. Mensagens novas levam a origem dentro do JSON `blocks` da própria mensagem (`origin` no primeiro
 *    item): 'typed' = campo do painel; 'suggestion' = cartão de início ou pergunta de continuação;
 *    'system' = botão de outra tela. Só 'typed' entra. A origem sai antes de o histórico voltar ao
 *    modelo (ia.service.ts, replay).
 * 2. Mensagens antigas (sem origem) passam por duas regras de texto: o começo fixo das perguntas
 *    montadas por botão ("Sobre o indicador ...", "Faça o raio-x do carro ...") e a pergunta de
 *    continuação, que é igual a uma linha da resposta anterior da mesma conversa. O toque num cartão
 *    de início antigo não deixou marca: sai pelo texto, que é fixo (os cartões com número do
 *    Dashboard e as perguntas prontas de cada tela, como estavam em 23/12/2026). Efeito aceito:
 *    uma pergunta ANTIGA digitada com o mesmo texto de um cartão também fica de fora. Mensagem com
 *    origem gravada nunca passa por estas regras de texto.
 *
 * Leitura: em páginas de RECENT_QUESTIONS_SCAN mensagens, até completar as cinco ou acabar (teto de
 * RECENT_QUESTIONS_MAX_PAGES páginas). Quem usa mais os botões do que o campo não perde as perguntas
 * digitadas mais antigas; além do teto, elas deixam de aparecer.
 */

/** Quantas mensagens da pessoa são lidas por vez para achar as últimas perguntas distintas. */
export const RECENT_QUESTIONS_SCAN = 80;
/** Teto de páginas lidas (80 × 5 = 400 mensagens da pessoa). */
export const RECENT_QUESTIONS_MAX_PAGES = 5;

const ORIGINS = new Set<string>(IA_MESSAGE_ORIGINS);

/** A origem gravada com a mensagem; null nas mensagens antigas. */
export function originOf(blocks: unknown): IaMessageOrigin | null {
  const first = Array.isArray(blocks) ? (blocks[0] as { origin?: unknown } | undefined) : undefined;
  const origin = first && typeof first === 'object' ? first.origin : undefined;
  return typeof origin === 'string' && ORIGINS.has(origin) ? (origin as IaMessageOrigin) : null;
}

/** Começo fixo das perguntas que um botão do sistema monta (português e inglês da tela). */
const BUTTON_QUESTION = [/^sobre o indicador\b/, /^about the .+ indicator\b/, /^faca o raio-x do carro\b/];

/** Mensagem antiga: a pergunta foi montada por um botão de outra tela? */
export function isButtonQuestion(text: string): boolean {
  const key = iaQuestionKey(text);
  return BUTTON_QUESTION.some((re) => re.test(key));
}

/** Mensagem antiga: a pergunta é uma das sugestões de continuação da resposta anterior? */
export function isFollowUpOf(text: string, previousAnswer: string | null | undefined): boolean {
  if (!previousAnswer) return false;
  const key = iaQuestionKey(text);
  return previousAnswer.split('\n').some((line) => iaQuestionKey(line.trim().replace(/^(?:[-•*]|\d+[.)])\s+/, '')) === key);
}

/**
 * Cartões de início com número do Dashboard (o mês e a variação mudam): português e inglês da tela.
 * A chave de comparação já vem sem acento e em minúsculas.
 */
const START_CARD_TEMPLATES = [
  /^por que o mkbf de \S+ (?:caiu|subiu) \d+%\?$/,
  /^como esta o mkbf de \S+\?$/,
  /^why did mkbf in \S+ (?:drop|rise) \d+%\?$/,
  /^how is mkbf in \S+\?$/,
];

/** Cartões de início de texto fixo: os do Dashboard e as perguntas prontas de cada tela (ia-suggestions.ts). */
const START_CARD_QUESTIONS = new Set(
  [
    'Quais OS estão atrasadas e por quê?',
    'Alguma OS corre risco de atrasar?',
    'Como recuperar as preventivas vencidas?',
    'Como manter as preventivas na meta?',
    'Which work orders are past due, and why?',
    'Is any work order at risk of running late?',
    'How do we recover the overdue preventives?',
    'How do we keep preventives on target?',
    'O que está segurando a fila agora?',
    'Como está o MKBF dos últimos 30 dias?',
    'Quais carros estão parados e por quê?',
    'Este carro gasta mais que os iguais a ele?',
    'Como foi o rendimento dele mês a mês?',
    'Há dias sem registro de abastecimento?',
    'Por que o rendimento do diesel mudou este mês?',
    'Quais carros mais fogem do padrão do grupo?',
    'Como está o consumo dos elétricos?',
    'Resuma o mês em três pontos.',
    'Qual foi o pior dia da frota e por quê?',
    'Quais linhas mais perderam viagens?',
    'Quem está há mais tempo na fila?',
    'Quantos carros entraram e saíram da fila hoje?',
    'Há falha de segurança esperando?',
    'Quais OS estão atrasadas?',
    'Quantas OS estão aguardando peça?',
    'Quais OS aguardam atuação?',
    'Quais falhas mais se repetiram nos últimos 7 dias?',
    'Quais carros mais quebraram este mês?',
    'Quantas quebras houve ontem?',
    'Há carro quebrado na rua agora?',
    'Quantos socorros foram resolvidos em campo este mês?',
    'Qual o tempo médio até o socorro chegar?',
    'O que está aguardando triagem?',
    'Como está o SLA de triagem este mês?',
    'Quais falhas foram deferidas?',
    'Quais carros estão com a preventiva vencida?',
    'Quem está mais perto da próxima janela?',
    'Como está a aderência à preventiva este mês?',
    'Resuma a situação deste carro.',
    'Quantas vezes ele quebrou nos últimos 30 dias?',
    'Quando é a próxima preventiva dele?',
    'Como está a frota agora?',
    'Quais carros estão fora de operação?',
    'Quantos elétricos estão rodando?',
    'Quanto a frota rodou este mês?',
    'Há carros com km degradado?',
    'Qual a média de km por dia?',
    'Como está o MKBF do mês?',
    'O que está segurando a fila?',
    // Redação nova das perguntas prontas (23/12/2026); as antigas acima seguem para o histórico gravado.
    'Quantos carros estão em Bacalhau?',
    'Quantos socorros foram resolvidos na rua este mês?',
    'Como está o prazo da triagem este mês?',
    'Quais falhas foram adiadas?',
    'Quais carros estão indisponíveis?',
    'Há carros com a leitura de km atrasada?',
  ].map(iaQuestionKey),
);

/** Mensagem antiga: o texto é o de um cartão de início (toque que não deixou marca)? */
export function isStartCardQuestion(text: string): boolean {
  const key = iaQuestionKey(text);
  return START_CARD_QUESTIONS.has(key) || START_CARD_TEMPLATES.some((re) => re.test(key));
}

/** Mensagem antiga que o texto sozinho já mostra que não foi digitada. */
const isReadyMadeQuestion = (text: string) => isButtonQuestion(text) || isStartCardQuestion(text);

export interface RecentQuestionRow {
  conversationId: string;
  text: string;
  blocks: unknown;
  createdAt: Date;
}

export interface AnswerRow {
  conversationId: string;
  text: string;
  createdAt: Date;
}

/** Mensagens antigas que ainda dependem da resposta anterior para saber se foram digitadas. */
export function legacyCandidates(rows: readonly RecentQuestionRow[]): RecentQuestionRow[] {
  return rows.filter((r) => originOf(r.blocks) === null && !isReadyMadeQuestion(r.text));
}

/**
 * `rows`: mensagens da pessoa, da mais recente para a mais antiga. `answers`: respostas das mesmas
 * conversas (só para as mensagens antigas). Devolve as últimas perguntas digitadas, sem repetição.
 */
export function recentQuestionsOf(rows: readonly RecentQuestionRow[], answers: readonly AnswerRow[] = [], limit: number = IA_RECENT_QUESTIONS_LIMIT): IaRecentQuestion[] {
  const previousAnswer = (r: RecentQuestionRow): string | null => {
    let best: AnswerRow | null = null;
    for (const a of answers) {
      if (a.conversationId !== r.conversationId || a.createdAt.getTime() > r.createdAt.getTime()) continue;
      if (!best || a.createdAt.getTime() > best.createdAt.getTime()) best = a;
    }
    return best?.text ?? null;
  };
  const typed = rows.filter((r) => {
    const origin = originOf(r.blocks);
    if (origin) return origin === 'typed';
    return !isReadyMadeQuestion(r.text) && !isFollowUpOf(r.text, previousAnswer(r));
  });
  return pickRecentQuestions(
    typed.map((r) => ({ text: r.text, askedAt: r.createdAt.toISOString() })),
    limit,
  );
}
