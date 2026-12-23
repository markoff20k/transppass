import type Anthropic from '@anthropic-ai/sdk';
import { trimToolResults } from './ia-history';

/**
 * O histórico reenviado ao modelo: os resultados de consulta das respostas anteriores voltam do
 * mais novo para o mais antigo até um teto; o que passa vira uma linha curta. Com 46 ferramentas
 * e resultados de 5 a 12 mil caracteres, uma conversa longa estourava o contexto.
 */
const turn = (id: string, name: string, size: number): Anthropic.MessageParam[] => [
  { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: JSON.stringify({ tool: name, dado: 'x'.repeat(size) }) }] },
  { role: 'assistant', content: [{ type: 'text', text: `resposta de ${name}` }] },
];
const resultOf = (m: Anthropic.MessageParam) => ((m.content as Anthropic.ToolResultBlockParam[])[0]!.content as string) ?? '';

describe('trimToolResults', () => {
  const history: Anthropic.MessageParam[] = [{ role: 'user', content: 'pergunta 1' }, ...turn('t1', 'eventos', 9000), { role: 'user', content: 'pergunta 2' }, ...turn('t2', 'frota_agora', 9000), { role: 'user', content: 'pergunta 3' }, ...turn('t3', 'mkbf_cartao', 9000)];

  it('mantém os resultados mais recentes inteiros e resume os antigos, dizendo qual consulta era', () => {
    const out = trimToolResults(history, 20_000);
    expect(resultOf(out[10]!)).toHaveLength(resultOf(history[10]!).length);
    expect(resultOf(out[6]!)).toHaveLength(resultOf(history[6]!).length);
    const old = JSON.parse(resultOf(out[2]!)) as { tool: string; omitido: string };
    expect(old.tool).toBe('eventos');
    expect(old.omitido).toMatch(/consulte de novo/);
    // O par consulta/resultado segue inteiro (o serviço recusa consulta sem resultado).
    expect((out[2]!.content as Anthropic.ToolResultBlockParam[])[0]!.tool_use_id).toBe('t1');
    expect(out).toHaveLength(history.length);
  });

  it('abaixo do teto não mexe em nada; texto da pessoa e da resposta nunca é cortado', () => {
    expect(trimToolResults(history, 100_000)).toEqual(history);
    const out = trimToolResults(history, 0);
    expect(out[0]).toEqual(history[0]);
    expect(out[3]).toEqual(history[3]);
  });
});
