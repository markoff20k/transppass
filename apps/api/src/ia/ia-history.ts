import type Anthropic from '@anthropic-ai/sdk';

type Block = Anthropic.ContentBlockParam;
type Message = Anthropic.MessageParam;
type Turn = { role: 'user' | 'assistant'; content: Block[] };

const asBlocks = (content: Message['content']): Block[] => (typeof content === 'string' ? (content ? [{ type: 'text', text: content }] : []) : [...content]);
const isThinking = (b: Block) => b.type === 'thinking' || b.type === 'redacted_thinking';

/**
 * O histórico gravado, pronto para reenviar. Cada regra aqui evita um 400 que derrubava a
 * conversa inteira ("a ia.Transppass não conseguiu processar esta pergunta"):
 *
 * 1. O raciocínio (blocos `thinking`) das respostas anteriores sai: ele é assinado e só vale para o
 *    mesmo começo de conversa, e o prompt de sistema muda a cada pergunta (data e hora de agora).
 *    Reenviado, o serviço recusa ("bound to a different conversation"). O texto e as consultas
 *    das respostas ficam.
 * 2. Consulta sem resultado (resposta interrompida no meio) sai, e resultado sem a consulta também.
 * 3. A conversa começa pela pessoa; mensagens seguidas do mesmo lado viram uma só; mensagem vazia sai.
 *
 * Só para o histórico: dentro da resposta em andamento os blocos seguem como vieram.
 */
export function sanitizeHistory(history: Message[]): Message[] {
  // 1. Sem raciocínio das respostas anteriores; sem mensagem vazia.
  let msgs: Turn[] = history
    .filter((m): m is Message & { role: 'user' | 'assistant' } => m.role === 'user' || m.role === 'assistant')
    .map((m): Turn => ({ role: m.role, content: m.role === 'assistant' ? asBlocks(m.content).filter((b) => !isThinking(b)) : asBlocks(m.content) }))
    .filter((m) => m.content.length > 0);

  // 2. Cada consulta (tool_use) precisa do resultado logo na mensagem seguinte, e vice-versa.
  const out: Turn[] = [];
  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i]!;
    if (m.role === 'assistant') {
      const next = msgs[i + 1];
      const answered = new Set(next?.role === 'user' ? next.content.filter((b) => b.type === 'tool_result').map((b) => (b as Anthropic.ToolResultBlockParam).tool_use_id) : []);
      const content = m.content.filter((b) => b.type !== 'tool_use' || answered.has((b as Anthropic.ToolUseBlockParam).id));
      if (content.length) out.push({ role: 'assistant', content });
    } else {
      const prev = out[out.length - 1];
      const asked = new Set(prev?.role === 'assistant' ? prev.content.filter((b) => b.type === 'tool_use').map((b) => (b as Anthropic.ToolUseBlockParam).id) : []);
      const content = m.content.filter((b) => b.type !== 'tool_result' || asked.has((b as Anthropic.ToolResultBlockParam).tool_use_id));
      if (content.length) out.push({ role: 'user', content });
    }
  }
  msgs = out;

  // 3. Começa pela pessoa; lados iguais em sequência viram uma mensagem.
  while (msgs.length && msgs[0]!.role !== 'user') msgs.shift();
  const merged: Turn[] = [];
  for (const m of msgs) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content = [...last.content, ...m.content];
    else merged.push({ role: m.role, content: [...m.content] });
  }
  // Mensagem que é um texto só volta como texto simples, como foi gravada.
  return merged.map((m) => (m.content.length === 1 && m.content[0]!.type === 'text' ? { role: m.role, content: (m.content[0] as Anthropic.TextBlockParam).text } : m)) as Message[];
}

/** Quantos caracteres de resultados de consulta das respostas ANTERIORES voltam para o modelo. */
export const HISTORY_RESULTS_BUDGET = 24_000;

/**
 * Os resultados de consulta das respostas anteriores, do mais novo para o mais antigo, até o teto:
 * os que passam dele viram uma linha curta ("omitido; consulte de novo"). Sem isso cada pergunta
 * reenvia todos os resultados já vistos (5 a 12 mil caracteres cada) e uma conversa longa estoura o
 * contexto. Também serve à regra de dado "de agora" velho: o que saiu tem de ser consultado de novo.
 * Só para o histórico: a resposta em andamento segue com os resultados inteiros.
 */
export function trimToolResults(history: Message[], budget = HISTORY_RESULTS_BUDGET): Message[] {
  const names = new Map<string, string>();
  for (const m of history) {
    if (m.role !== 'assistant' || typeof m.content === 'string') continue;
    for (const b of m.content) if (b.type === 'tool_use') names.set(b.id, b.name);
  }
  const sizeOf = (c: Anthropic.ToolResultBlockParam['content']) => (typeof c === 'string' ? c.length : JSON.stringify(c ?? '').length);
  let used = 0;
  const out: Message[] = new Array(history.length);
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i]!;
    if (m.role !== 'user' || typeof m.content === 'string') {
      out[i] = m;
      continue;
    }
    out[i] = {
      ...m,
      content: [...m.content]
        .reverse()
        .map((b): Block => {
          if (b.type !== 'tool_result') return b;
          const size = sizeOf(b.content);
          if (used + size <= budget) {
            used += size;
            return b;
          }
          used = budget;
          const name = names.get(b.tool_use_id);
          return { ...b, content: JSON.stringify({ ...(name ? { tool: name } : {}), omitido: 'Resultado desta consulta saiu do histórico da conversa para caber. Se precisar do dado, consulte de novo: não responda de memória.' }) };
        })
        .reverse(),
    };
  }
  return out;
}
