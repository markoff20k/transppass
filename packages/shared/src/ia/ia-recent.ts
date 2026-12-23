/**
 * ia.Transppass — as últimas perguntas que a própria pessoa digitou. Nada novo é gravado: a lista
 * sai das mensagens das conversas dela (apagar uma conversa tira as perguntas dela daqui). A lógica
 * pura fica neste arquivo para a API e a tela usarem a mesma regra.
 */

/** Quantas perguntas ficam à mão no painel. */
export const IA_RECENT_QUESTIONS_LIMIT = 5;

/**
 * De onde veio a pergunta enviada ao agente:
 * - typed: a pessoa digitou no campo do painel (ou repetiu uma das últimas perguntas dela);
 * - suggestion: toque num cartão de início ou numa pergunta de continuação;
 * - system: pergunta montada por um botão de outra tela ("Perguntar mais" de um cartão, raio-x do carro).
 * Só as `typed` entram nas últimas perguntas.
 */
export const IA_MESSAGE_ORIGINS = ['typed', 'suggestion', 'system'] as const;
export type IaMessageOrigin = (typeof IA_MESSAGE_ORIGINS)[number];

export interface IaRecentQuestion {
  /** A pergunta como foi digitada da última vez. */
  text: string;
  askedAt: string;
}

/** Chave de comparação: sem diferença de maiúsculas, acentos e espaços. */
export function iaQuestionKey(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * As últimas perguntas distintas, da mais recente para a mais antiga. `rows` já vem da mais recente
 * para a mais antiga; de perguntas iguais fica a ocorrência mais recente (com o texto dela).
 */
export function pickRecentQuestions(rows: readonly IaRecentQuestion[], limit: number = IA_RECENT_QUESTIONS_LIMIT): IaRecentQuestion[] {
  const seen = new Set<string>();
  const out: IaRecentQuestion[] = [];
  for (const r of rows) {
    if (out.length >= limit) break;
    const key = iaQuestionKey(r.text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ text: r.text.trim(), askedAt: r.askedAt });
  }
  return out;
}

export type IaRecallKey = 'up' | 'down' | 'escape';

export interface IaRecallResult {
  /** Posição nas últimas perguntas (0 = a mais recente); null = fora do histórico. */
  index: number | null;
  draft: string;
}

/**
 * O histórico pelo teclado no campo de pergunta, como num terminal: com o campo vazio, a seta para
 * cima traz a pergunta mais recente e segue para as mais antigas; a seta para baixo volta e, depois
 * da mais recente, esvazia o campo; Esc esvazia. Devolve null quando a tecla não é do histórico e
 * deve seguir o caminho normal do campo: há texto digitado, a pergunta trazida foi editada, ou a
 * pessoa tirou o cursor do fim dela para editar (`caretAtEnd` falso; a navegação sempre deixa o
 * cursor no fim). Nesses casos as setas voltam a mover o cursor entre as linhas.
 */
export function iaRecallStep(input: { key: IaRecallKey; draft: string; index: number | null; questions: readonly string[]; caretAtEnd?: boolean }): IaRecallResult | null {
  const { key, draft, index, questions, caretAtEnd = true } = input;
  const browsing = index !== null && index >= 0 && index < questions.length && questions[index] === draft;
  if (!browsing) {
    if (key !== 'up' || draft.trim() !== '' || questions.length === 0) return null;
    return { index: 0, draft: questions[0] as string };
  }
  if (key !== 'escape' && !caretAtEnd) return null;
  if (key === 'up') {
    const next = Math.min(index + 1, questions.length - 1);
    return { index: next, draft: questions[next] as string };
  }
  if (key === 'down' && index > 0) return { index: index - 1, draft: questions[index - 1] as string };
  // Seta para baixo na mais recente, ou Esc: o campo volta a ficar vazio.
  return { index: null, draft: '' };
}
