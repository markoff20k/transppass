import type Anthropic from '@anthropic-ai/sdk';
import { AnthropicProvider, echoableContent } from './anthropic.provider';

type Block = Anthropic.Beta.BetaContentBlock;
const text = (t: string) => ({ type: 'text', text: t, citations: null }) as unknown as Block;
const thinking = () => ({ type: 'thinking', thinking: '', signature: 'sig' }) as unknown as Block;
const toolUse = (id: string) => ({ type: 'tool_use', id, name: 'frota', input: {} }) as unknown as Block;
const fallback = () => ({ type: 'fallback', from: { model: 'claude-fable-5-2' }, to: { model: 'claude-opus-4-8' } }) as unknown as Block;

describe('echoableContent: o que volta para a conversa depois de uma troca de modelo', () => {
  it('sem troca, tudo como veio', () => {
    const c = [thinking(), text('a'), toolUse('t1')];
    expect(echoableContent(c)).toBe(c);
  });

  it('antes do marcador sai o raciocínio e a consulta do modelo que recusou; o texto e o marcador ficam', () => {
    const c = [thinking(), text('começo'), toolUse('t0'), fallback(), thinking(), text('resto'), toolUse('t1')];
    const out = echoableContent(c).map((b) => (b.type === 'tool_use' ? `tool_use:${(b as { id: string }).id}` : b.type));
    expect(out).toEqual(['text', 'fallback', 'thinking', 'text', 'tool_use:t1']);
  });

  it('com duas trocas, vale o último marcador', () => {
    const c = [toolUse('a'), fallback(), thinking(), toolUse('b'), fallback(), text('ok')];
    expect(echoableContent(c).map((b) => b.type)).toEqual(['fallback', 'fallback', 'text']);
  });
});

describe('AnthropicProvider: toda chamada pede a reserva em caso de recusa', () => {
  function withClient(message: Partial<Anthropic.Beta.BetaMessage>) {
    const provider = new AnthropicProvider('chave-de-teste', 'claude-fable-5-2');
    const stream = jest.fn(() => ({
      on: jest.fn(),
      finalMessage: jest.fn().mockResolvedValue({
        model: 'claude-fable-5-2',
        stop_reason: 'end_turn',
        content: [],
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, iterations: [] },
        ...message,
      }),
    }));
    (provider as unknown as { client: unknown }).client = { beta: { messages: { stream } } };
    return { provider, stream };
  }

  it('turn: fallbacks "default" com o beta do servidor; consulta do modelo que recusou não volta para executar', async () => {
    const { provider, stream } = withClient({ content: [toolUse('velha'), fallback(), text('resposta'), toolUse('nova')], stop_reason: 'tool_use' });
    const r = await provider.turn({ system: [], messages: [{ role: 'user', content: 'oi' }], tools: [], maxTokens: 1000, onText: () => undefined });
    const body = (stream.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(body.fallbacks).toBe('default');
    expect(body.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(body.model).toBe('claude-fable-5-2');
    expect(r.content.filter((b) => b.type === 'tool_use').map((b) => (b as { id: string }).id)).toEqual(['nova']);
  });

  it('complete: leitura pede a reserva e junta só o texto', async () => {
    const { provider, stream } = withClient({ content: [text('parte 1 '), fallback(), text('parte 2')] });
    const r = await provider.complete({ system: 's', prompt: 'p', maxTokens: 500 });
    expect(((stream.mock.calls[0] as unknown[])[0] as Record<string, unknown>).fallbacks).toBe('default');
    expect(r.text).toBe('parte 1 parte 2');
    expect(r.truncated).toBe(false);
  });

  it('complete: parada no teto de tokens (raciocínio sem texto) volta marcada como cortada', async () => {
    const { provider } = withClient({ content: [thinking()], stop_reason: 'max_tokens' });
    const r = await provider.complete({ system: 's', prompt: 'p', maxTokens: 600 });
    expect(r).toMatchObject({ text: '', truncated: true });
  });
});
