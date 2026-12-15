import type Anthropic from '@anthropic-ai/sdk';
import { sanitizeHistory } from './ia-history';

type M = Anthropic.MessageParam;
const thinking = { type: 'thinking', thinking: 'raciocínio', signature: 'assinatura-de-outra-conversa' } as unknown as Anthropic.ContentBlockParam;
const toolUse = (id: string) => ({ type: 'tool_use', id, name: 'frota_resumo', input: {} }) as Anthropic.ContentBlockParam;
const toolResult = (id: string) => ({ type: 'tool_result', tool_use_id: id, content: '{}' }) as Anthropic.ContentBlockParam;
const text = (t: string) => ({ type: 'text', text: t }) as Anthropic.ContentBlockParam;

describe('sanitizeHistory', () => {
  it('tira o raciocínio assinado das respostas anteriores e mantém consultas e texto (o 400 "bound to a different conversation")', () => {
    const history: M[] = [
      { role: 'user', content: 'Como está a disponibilidade?' },
      { role: 'assistant', content: [thinking, toolUse('t1')] },
      { role: 'user', content: [toolResult('t1')] },
      { role: 'assistant', content: [thinking, text('91,0% em novembro.')] },
      { role: 'user', content: 'Qual modelo tem a maior disponibilidade?' },
    ];
    const out = sanitizeHistory(history);
    const blocks = out.flatMap((m) => (typeof m.content === 'string' ? [] : m.content));
    expect(blocks.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking')).toBe(false);
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(blocks.filter((b) => b.type === 'tool_use')).toHaveLength(1);
    expect(blocks.filter((b) => b.type === 'tool_result')).toHaveLength(1);
  });

  it('resposta interrompida no meio das consultas: a consulta sem resultado sai e a conversa segue válida', () => {
    const out = sanitizeHistory([
      { role: 'user', content: 'Quais carros estão parados?' },
      { role: 'assistant', content: [text('Vou consultar.'), toolUse('t9')] },
      { role: 'user', content: 'Esquece, e a fila?' },
    ]);
    expect(out).toEqual([
      { role: 'user', content: 'Quais carros estão parados?' },
      { role: 'assistant', content: 'Vou consultar.' },
      { role: 'user', content: 'Esquece, e a fila?' },
    ]);
  });

  it('resultado sem a consulta sai; resposta que ficou vazia some e as perguntas seguidas viram uma só', () => {
    const out = sanitizeHistory([
      { role: 'user', content: 'Primeira' },
      { role: 'assistant', content: [thinking] },
      { role: 'user', content: [toolResult('órfão'), text('Segunda')] },
    ]);
    expect(out).toEqual([{ role: 'user', content: [text('Primeira'), text('Segunda')] }]);
  });

  it('histórico cortado começando por uma resposta: começa pela pessoa', () => {
    const out = sanitizeHistory([
      { role: 'assistant', content: [text('resposta antiga')] },
      { role: 'user', content: 'Nova pergunta' },
    ]);
    expect(out).toEqual([{ role: 'user', content: 'Nova pergunta' }]);
  });
});
