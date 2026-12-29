import 'reflect-metadata';
import type Anthropic from '@anthropic-ai/sdk';
import type { IaStreamEvent } from '@app/shared';
import { IaService } from './ia.service';
import type { IaProvider, IaTurnRequest, IaTurnResult } from './ia-provider';

/** Prisma em memória: uma conversa, mensagens gravadas em ordem. */
function memoryPrisma(userId = 'u1', conversationId = 'c1') {
  const messages: Record<string, unknown>[] = [];
  return {
    messages,
    aiConversation: {
      findFirst: jest.fn(async (q: { where: { id: string; userId: string } }) => (q.where.id === conversationId && q.where.userId === userId ? { id: conversationId, title: 'Nova conversa', messages: [...messages] } : null)),
      update: jest.fn(async () => undefined),
    },
    aiMessage: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: (data.id as string) ?? `m${messages.length + 1}`, createdAt: new Date(), toolCalls: null, usage: null, error: null, ...data };
        messages.push(row);
        return row;
      }),
    },
  };
}

/** Provedor roteirizado: devolve as rodadas na ordem; se acabar, repete a última. */
function scripted(turns: IaTurnResult[], onReq?: (r: IaTurnRequest) => void): IaProvider & { calls: IaTurnRequest[] } {
  const calls: IaTurnRequest[] = [];
  return {
    kind: 'fake',
    model: 'roteiro',
    calls,
    async turn(req) {
      // cópia: o serviço continua mutando o mesmo array de mensagens depois da rodada
      calls.push({ ...req, messages: [...req.messages] });
      onReq?.(req);
      const t = turns[Math.min(calls.length - 1, turns.length - 1)] as IaTurnResult;
      const text = t.content.find((b): b is Anthropic.TextBlock => b.type === 'text');
      if (text) req.onText(text.text);
      return t;
    },
    async complete() {
      return { text: '{}', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    },
  };
}

const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };
const toolUse = (id: string, name: string, input: unknown): Anthropic.ToolUseBlock => ({ type: 'tool_use', id, name, input, caller: { type: 'direct' } });
const textBlock = (text: string): Anthropic.TextBlock => ({ type: 'text', text, citations: null });

const tools = {
  definitions: [{ name: 'fila', description: 'd', input_schema: { type: 'object', properties: {} } }],
  find: (name: string) => (name === 'fila' ? { label: () => 'Fila de manutenção' } : undefined),
  execute: jest.fn(async (name: string) => ({ ok: name === 'fila', content: JSON.stringify({ tool: name, waiting: 2 }), label: name === 'fila' ? 'Fila de manutenção' : name })),
};

describe('IaService.send', () => {
  beforeEach(() => tools.execute.mockClear());

  it('roda a consulta, devolve o resultado ao modelo e grava pergunta e resposta', async () => {
    const prisma = memoryPrisma();
    const provider = scripted([
      { content: [toolUse('t1', 'fila', {})], stopReason: 'tool_use', usage },
      { content: [textBlock('2 carros esperando valeta.')], stopReason: 'end_turn', usage },
    ]);
    const svc = new IaService(prisma as never, tools as never, provider);
    const events: IaStreamEvent[] = [];
    await svc.send('u1', 'c1', { text: 'quem está na fila?', context: { route: '/fila', label: 'Fila' } }, (e) => events.push(e));

    expect(events.map((e) => e.type)).toEqual(['start', 'tool', 'tool', 'text', 'done']);
    expect(tools.execute).toHaveBeenCalledWith('fila', {});
    // A segunda rodada recebeu o tool_result com o id certo.
    const second = provider.calls[1] as IaTurnRequest;
    const last = second.messages[second.messages.length - 1] as Anthropic.MessageParam;
    expect(last.role).toBe('user');
    expect((last.content as Anthropic.ToolResultBlockParam[])[0]).toMatchObject({ type: 'tool_result', tool_use_id: 't1' });
    // O contexto da tela vai só para o modelo, não para o texto gravado.
    const first = provider.calls[0] as IaTurnRequest;
    expect(first.messages[0]?.content).toBe('[Tela: Fila (/fila)]\nquem está na fila?');
    expect(prisma.messages[0]).toMatchObject({ role: 'user', text: 'quem está na fila?' });
    const done = events[events.length - 1] as Extract<IaStreamEvent, { type: 'done' }>;
    expect(done.message.text).toBe('2 carros esperando valeta.');
    expect(done.message.toolCalls).toHaveLength(1);
    expect(done.title).toBe('quem está na fila?');
    // Os blocos gravados do assistente têm as duas rodadas (tool_use + tool_result + texto).
    const assistantRow = prisma.messages[1] as { blocks: Anthropic.MessageParam[]; usage: { input: number } };
    expect(assistantRow.blocks.map((m) => m.role)).toEqual(['assistant', 'user', 'assistant']);
    expect(assistantRow.usage.input).toBe(20);
  });

  it('o sistema tem o bloco fixo em cache e a data de hoje no bloco volátil', async () => {
    const prisma = memoryPrisma();
    const provider = scripted([{ content: [textBlock('ok')], stopReason: 'end_turn', usage }]);
    const svc = new IaService(prisma as never, tools as never, provider);
    await svc.send('u1', 'c1', { text: 'oi' }, () => undefined);
    const sys = (provider.calls[0] as IaTurnRequest).system;
    expect(sys).toHaveLength(2);
    expect(sys[0]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(sys[0]?.text).toContain('MKBF');
    expect(sys[1]?.text).toContain('Hoje é');
    expect(sys[1]?.text).toContain(new Date().toISOString().slice(0, 7));
  });

  describe('a rua no prompt: chuva, trânsito e calendário', () => {
    const systemText = async () => {
      const provider = scripted([{ content: [textBlock('ok')], stopReason: 'end_turn', usage }]);
      await new IaService(memoryPrisma() as never, tools as never, provider).send('u1', 'c1', { text: 'oi' }, () => undefined);
      return (provider.calls[0] as IaTurnRequest).system[0]?.text ?? '';
    };

    it('diz que o sistema registra chuva e trânsito e manda consultar contexto_da_rua antes de falar de causa', async () => {
      const text = await systemText();
      expect(text).toContain('A RUA: CHUVA, TRÂNSITO E CALENDÁRIO');
      expect(text).toContain('O sistema REGISTRA, dia a dia, a chuva (medida na região da garagem');
      expect(text).toContain('a lentidão do trânsito medida pela CET');
      expect(text).toMatch(/evento extraordinário[^.]*você DEVE ter o resultado de contexto_da_rua/);
      // Pergunta só de quantidade fica de fora da obrigação.
      expect(text).toContain('Pergunta só de quantidade');
      expect(text).toContain('NUNCA diga que o sistema não registra, não tem, não coleta ou não acompanha chuva ou trânsito');
      expect(text).toContain('até que dia há dado');
      expect(text).toContain('coincidência medida, nunca causa provada');
      expect(text).toContain('a rua não explica');
      expect(text).toContain('O que o sistema de fato NÃO registra: greve, paralisação, obra, bloqueio de via e manifestação');
      expect(text).toContain('Colisão e vandalismo chegam nas ocorrências do CCO, mas não são guardados');
      // O número que se compara com o normal é a média da Zona Oeste, nunca o maior valor da cidade.
      expect(text).toContain('NUNCA a compare com o normal');
      // Chuva no dia não isenta a manutenção, e resposta antiga errada é corrigida.
      expect(text).toContain('não isentam a manutenção');
      expect(text).toContain('Se uma resposta anterior desta conversa disse isso, corrija ao responder');
      // A ferramenta está na lista de ferramentas do prompt.
      expect(text.slice(text.indexOf('FERRAMENTAS'))).toContain('- contexto_da_rua (');
    });

    it('nenhuma frase afirma que o sistema não registra chuva ou trânsito', async () => {
      const text = await systemText();
      const sentences = text.split(/(?<=[.!?])\s+|\n/).filter((s) => /não (?:registra|coleta|acompanha|mede)/i.test(s) && /chuva|trânsito|lentidão/i.test(s));
      // As únicas frases que juntam as duas coisas são as que proíbem a afirmação ou a desmentem.
      expect(sentences.length).toBeGreaterThan(0);
      for (const s of sentences) expect(s).toMatch(/NUNCA diga|nunca vira|chuva e trânsito ele registra/);
      expect(text).not.toMatch(/causa externa \([^)]*chuva[^)]*\) o sistema não registra/i);
    });

    it('não cita fornecedor da medição de chuva nem marca que o cliente não reconhece', async () => {
      const text = await systemText();
      expect(text).not.toMatch(/open-?meteo|waze/i);
    });
  });

  describe('a rua: as duas travas do chat', () => {
    const CLIENT_QUESTION = 'teve algum evento extraordinário em dezembro para ter tido tantas perdas?';
    const CLIENT_SAW =
      'Os dados não mostram um evento único que explique dezembro. Causa externa (chuva, paralisação, trânsito) o sistema não registra, e o quadro não marca feriado nem tabela especial no mês.';
    const STREET_RESULT = JSON.stringify({ tool: 'contexto_da_rua', resumo: { dias: 22 } });
    /** Ferramentas com a consulta da rua; `ok` falso simula a consulta que falhou. */
    const streetTools = (ok = true) => ({
      definitions: [{ name: 'contexto_da_rua', description: 'd', input_schema: { type: 'object', properties: {} } }],
      find: (name: string) => (name === 'contexto_da_rua' ? { label: () => 'Chuva, trânsito e calendário' } : undefined),
      execute: jest.fn(async (name: string) => ({ ok, content: ok ? STREET_RESULT : JSON.stringify({ tool: name, error: 'x' }), label: 'Chuva, trânsito e calendário · 01/12 a 22/12' })),
    });

    it('pergunta de evento extraordinário: o servidor consulta a rua antes da resposta e a entrega com a pergunta', async () => {
      const prisma = memoryPrisma();
      const st = streetTools();
      const provider = scripted([{ content: [textBlock('Em 16/12 choveu 6,5 mm no pico.')], stopReason: 'end_turn', usage }]);
      const events: IaStreamEvent[] = [];
      await new IaService(prisma as never, st as never, provider).send('u1', 'c1', { text: CLIENT_QUESTION }, (e) => events.push(e));

      // A consulta rodou uma vez, no mês da pergunta, antes da primeira rodada do modelo.
      expect(st.execute).toHaveBeenCalledTimes(1);
      const [name, input] = st.execute.mock.calls[0] as unknown as [string, { de: string; ate: string }];
      expect(name).toBe('contexto_da_rua');
      expect(input.de).toMatch(/^\d{4}-12-01$/);
      expect(events.map((e) => e.type)).toEqual(['start', 'tool', 'tool', 'text', 'done']);
      // O modelo recebeu a pergunta com o resultado junto; a pergunta gravada segue limpa.
      const first = provider.calls[0] as IaTurnRequest;
      const sent = first.messages[first.messages.length - 1]?.content as string;
      expect(sent.startsWith(CLIENT_QUESTION)).toBe(true);
      expect(sent).toContain('Consulta feita pelo sistema antes da resposta');
      expect(sent).toContain(`<contexto_da_rua>${STREET_RESULT}</contexto_da_rua>`);
      expect(prisma.messages[0]).toMatchObject({ role: 'user', text: CLIENT_QUESTION });
      expect(JSON.stringify((prisma.messages[0] as { blocks: unknown }).blocks)).not.toContain('<contexto_da_rua>');
      // A consulta aparece no painel como as outras.
      const done = events[events.length - 1] as Extract<IaStreamEvent, { type: 'done' }>;
      expect(done.message.toolCalls).toMatchObject([{ name: 'contexto_da_rua', ok: true, label: 'Chuva, trânsito e calendário · 01/12 a 22/12' }]);
    });

    it('pergunta só de quantidade não dispara a consulta da rua', async () => {
      const st = streetTools();
      const provider = scripted([{ content: [textBlock('3.412 viagens perdidas.')], stopReason: 'end_turn', usage }]);
      await new IaService(memoryPrisma() as never, st as never, provider).send('u1', 'c1', { text: 'quantas viagens perdidas em novembro?' }, () => undefined);
      expect(st.execute).not.toHaveBeenCalled();
      expect((provider.calls[0] as IaTurnRequest).messages[0]?.content).toBe('quantas viagens perdidas em novembro?');
    });

    it('consulta da rua que falhou não vai para o modelo como se fosse dado', async () => {
      const st = streetTools(false);
      const provider = scripted([{ content: [textBlock('ok')], stopReason: 'end_turn', usage }]);
      await new IaService(memoryPrisma() as never, st as never, provider).send('u1', 'c1', { text: CLIENT_QUESTION }, () => undefined);
      expect(st.execute).toHaveBeenCalledTimes(1);
      expect((provider.calls[0] as IaTurnRequest).messages[0]?.content).toBe(CLIENT_QUESTION);
    });

    it('resposta que nega o registro de chuva e trânsito é refeita antes de ser gravada', async () => {
      const prisma = memoryPrisma();
      const fixed = 'Em 14/12 e 15/12 não houve chuva forte no pico; em 16/12 choveu 6,5 mm no pico. Greve e paralisação o sistema não registra; chuva e trânsito ele registra.';
      const provider = scripted([
        { content: [textBlock(CLIENT_SAW)], stopReason: 'end_turn', usage },
        { content: [textBlock(fixed)], stopReason: 'end_turn', usage },
      ]);
      const events: IaStreamEvent[] = [];
      await new IaService(prisma as never, tools as never, provider).send('u1', 'c1', { text: 'como foi dezembro?' }, (e) => events.push(e));

      // A segunda rodada é o pedido de correção: sem ferramentas, depois da resposta dada.
      expect(provider.calls).toHaveLength(2);
      const retry = provider.calls[1] as IaTurnRequest;
      expect(retry.tools).toEqual([]);
      expect(retry.messages[retry.messages.length - 1]?.content).toContain('Isso é falso');
      expect(retry.messages[retry.messages.length - 2]?.role).toBe('assistant');
      // O que fica gravado é o texto corrigido; o texto refeito não é mandado para a tela aos pedaços.
      const done = events[events.length - 1] as Extract<IaStreamEvent, { type: 'done' }>;
      expect(done.message.text).toBe(fixed);
      expect(events.filter((e) => e.type === 'text')).toHaveLength(1);
      // O histórico guarda o pedido de correção e a resposta certa, para a conversa seguir por ela.
      const row = prisma.messages[1] as { blocks: Anthropic.MessageParam[]; usage: { input: number } };
      expect(row.blocks.map((m) => m.role)).toEqual(['assistant', 'user', 'assistant']);
      expect(row.blocks[2]?.content).toEqual([{ type: 'text', text: fixed }]);
      expect(row.usage.input).toBe(20);
    });

    it('se a resposta refeita ainda negar, a frase sai e entra o fato', async () => {
      const provider = scripted([{ content: [textBlock(CLIENT_SAW)], stopReason: 'end_turn', usage }]);
      const events: IaStreamEvent[] = [];
      await new IaService(memoryPrisma() as never, tools as never, provider).send('u1', 'c1', { text: 'como foi dezembro?' }, (e) => events.push(e));
      const done = events[events.length - 1] as Extract<IaStreamEvent, { type: 'done' }>;
      expect(done.message.text).toContain('Os dados não mostram um evento único que explique dezembro.');
      expect(done.message.text).not.toMatch(/o sistema não registra, e o quadro/);
      expect(done.message.text).toContain('O sistema registra, dia a dia, a chuva (medida na região da garagem) e a lentidão do trânsito medida pela CET');
    });

    it('resposta que fala da cobertura de um dia não é tratada como negação', async () => {
      const coverage = 'A chuva está gravada até 13/12; depois desse dia ainda não há medição gravada.';
      const provider = scripted([{ content: [textBlock(coverage)], stopReason: 'end_turn', usage }]);
      const events: IaStreamEvent[] = [];
      await new IaService(memoryPrisma() as never, tools as never, provider).send('u1', 'c1', { text: 'como foi dezembro?' }, (e) => events.push(e));
      expect(provider.calls).toHaveLength(1);
      expect((events[events.length - 1] as Extract<IaStreamEvent, { type: 'done' }>).message.text).toBe(coverage);
    });
  });

  describe('a trava geral: "o sistema não registra X" fora da lista declarada', () => {
    const DENIAL = 'O carro 81759 rodou em 3 linhas em novembro. O sistema não registra viagens por carro.';

    it('a resposta é refeita antes de ser gravada, com o pedido de correção citando o trecho', async () => {
      const prisma = memoryPrisma();
      const fixed = 'O carro 81759 rodou em 3 linhas em novembro. Não tenho consulta para o total de viagens por carro aqui no chat; a operação por carro está na ficha do carro.';
      const provider = scripted([
        { content: [textBlock(DENIAL)], stopReason: 'end_turn', usage },
        { content: [textBlock(fixed)], stopReason: 'end_turn', usage },
      ]);
      const events: IaStreamEvent[] = [];
      await new IaService(prisma as never, tools as never, provider).send('u1', 'c1', { text: 'quantas viagens o 81759 fez em novembro?' }, (e) => events.push(e));
      expect(provider.calls).toHaveLength(2);
      const retry = provider.calls[1] as IaTurnRequest;
      expect(retry.tools).toEqual([]);
      expect(String(retry.messages[retry.messages.length - 1]?.content)).toContain('O sistema não registra viagens por carro.');
      expect(String(retry.messages[retry.messages.length - 1]?.content)).toContain('não tenho consulta para isso aqui no chat');
      expect((events[events.length - 1] as Extract<IaStreamEvent, { type: 'done' }>).message.text).toBe(fixed);
    });

    it('se a refeita ainda negar, a frase sai e entra o limite certo', async () => {
      const provider = scripted([{ content: [textBlock(DENIAL)], stopReason: 'end_turn', usage }]);
      const events: IaStreamEvent[] = [];
      await new IaService(memoryPrisma() as never, tools as never, provider).send('u1', 'c1', { text: 'quantas viagens o 81759 fez?' }, (e) => events.push(e));
      const text = (events[events.length - 1] as Extract<IaStreamEvent, { type: 'done' }>).message.text;
      expect(text).toContain('O carro 81759 rodou em 3 linhas em novembro.');
      expect(text).not.toMatch(/não registra viagens/);
      expect(text).toContain('Não tenho consulta para isso aqui no chat; isso não quer dizer que o sistema não guarde o dado.');
    });

    it('o que está na lista declarada e a frase de cobertura passam sem segunda rodada', async () => {
      for (const ok of ['Greve e paralisação o sistema não registra.', 'O sistema não guarda pedido de compra ao fornecedor.', 'Sem dados para este período. Viagens atualizadas até 09/12.']) {
        const provider = scripted([{ content: [textBlock(ok)], stopReason: 'end_turn', usage }]);
        const events: IaStreamEvent[] = [];
        await new IaService(memoryPrisma() as never, tools as never, provider).send('u1', 'c1', { text: 'quantas quebras no mês?' }, (e) => events.push(e));
        expect(provider.calls).toHaveLength(1);
        expect((events[events.length - 1] as Extract<IaStreamEvent, { type: 'done' }>).message.text).toBe(ok);
      }
    });
  });

  describe('a trava da cobertura: só a data, sem a mecânica dos dados', () => {
    const CLIENT_SAW = 'MKBF de dezembro: 3.888 km, de 01/12 a 20/12. De 21/12 a 23/12 ainda é sem dado de km e de viagens, não zero; 44 fichas de quebra desses dias já chegaram e ficam fora da conta até a remessa de km.';
    const FIXED = 'MKBF de dezembro: 3.888 km, de 01/12 a 20/12. Dados atualizados até 20/12.';
    const last = (events: IaStreamEvent[]) => (events[events.length - 1] as Extract<IaStreamEvent, { type: 'done' }>).message.text;

    it('a resposta que o cliente reprovou é refeita antes de ser gravada, com o pedido citando o trecho e a frase certa', async () => {
      const prisma = memoryPrisma();
      const provider = scripted([
        { content: [textBlock(CLIENT_SAW)], stopReason: 'end_turn', usage },
        { content: [textBlock(FIXED)], stopReason: 'end_turn', usage },
      ]);
      const events: IaStreamEvent[] = [];
      await new IaService(prisma as never, tools as never, provider).send('u1', 'c1', { text: 'como está o MKBF de dezembro?' }, (e) => events.push(e));
      expect(provider.calls).toHaveLength(2);
      const retry = provider.calls[1] as IaTurnRequest;
      expect(retry.tools).toEqual([]);
      const asked = String(retry.messages[retry.messages.length - 1]?.content);
      expect(asked).toContain('De 21/12 a 23/12 ainda é sem dado');
      expect(asked).toContain('"Dados atualizados até DD/MM."');
      expect(last(events)).toBe(FIXED);
    });

    it('quem perguntou até quando há dado recebe a explicação: sem segunda rodada', async () => {
      const provider = scripted([{ content: [textBlock(CLIENT_SAW)], stopReason: 'end_turn', usage }]);
      const events: IaStreamEvent[] = [];
      await new IaService(memoryPrisma() as never, tools as never, provider).send('u1', 'c1', { text: 'por que o MKBF só vai até dia 20?' }, (e) => events.push(e));
      expect(provider.calls).toHaveLength(1);
      expect(last(events)).toBe(CLIENT_SAW);
    });

    it('a trava nunca apaga informação: se a refeita ainda narrar a mecânica, fica a resposta original', async () => {
      const provider = scripted([
        { content: [textBlock(CLIENT_SAW)], stopReason: 'end_turn', usage },
        { content: [textBlock('MKBF de dezembro: 3.888 km. A remessa de km ainda não chegou.')], stopReason: 'end_turn', usage },
      ]);
      const events: IaStreamEvent[] = [];
      await new IaService(memoryPrisma() as never, tools as never, provider).send('u1', 'c1', { text: 'como está o MKBF de dezembro?' }, (e) => events.push(e));
      expect(provider.calls).toHaveLength(2);
      expect(last(events)).toBe(CLIENT_SAW);
    });

    it('a forma certa passa sem segunda rodada', async () => {
      for (const ok of [FIXED, 'Sem dados para este período. Dados atualizados até 20/12.', 'Km e viagens atualizados até 20/12; fichas de quebra até 23/12.']) {
        const provider = scripted([{ content: [textBlock(ok)], stopReason: 'end_turn', usage }]);
        const events: IaStreamEvent[] = [];
        await new IaService(memoryPrisma() as never, tools as never, provider).send('u1', 'c1', { text: 'como está o MKBF de dezembro?' }, (e) => events.push(e));
        expect(provider.calls).toHaveLength(1);
        expect(last(events)).toBe(ok);
      }
    });
  });

  describe('os blocos tabela e grafico da Mesa de análise', () => {
    const TABLE = [
      '```tabela',
      'titulo: Carros que derrubaram o MKBF',
      'colunas: Carro:carro | Quebras:num | MKBF do carro:num | Falha mais repetida | Preventiva:selo',
      '81759 ~ Millennium V · Diesel | 9 | 491 km ~ meta 5.000 km | Sistema de arrefecimento | Vencida ~ atraso',
      '80412 ~ Torino · Diesel | 8 | 623 km ~ meta 5.000 km | Compressor de ar | Vencida ~ atraso',
      '81318 ~ eMillennium · Elétrico | 6 | 913 km ~ meta 10.000 km | Carregador de bordo | Na tolerância ~ espera',
      '80015 ~ Torino · Diesel | 5 | 1.234 km ~ meta 5.000 km | — | Em dia ~ bom',
      'nota: Mostrando 4 de 15.',
      '```',
    ].join('\n');
    const CHART = ['```grafico', 'titulo: Disponibilidade e meta', 'tipo: linha', 'unidade: %', 'meta: 93', 'serie: Frota', '01/12 | 93,4', '02/12 | 92,9', '03/12 | 91,8', '04/12 | 93,1', '05/12 | 94,0', '06/12 | 93,6', '```'].join('\n');
    const TAIL = '```perguntas\nQuais estão com a preventiva vencida?\nComo ficou o MKBF do diesel?\n```';
    const last = (events: IaStreamEvent[]) => (events[events.length - 1] as Extract<IaStreamEvent, { type: 'done' }>).message.text;
    const run = async (turns: IaTurnResult[], question = 'quais carros derrubaram o MKBF?') => {
      const prisma = memoryPrisma();
      const provider = scripted(turns);
      const events: IaStreamEvent[] = [];
      await new IaService(prisma as never, tools as never, provider).send('u1', 'c1', { text: question }, (e) => events.push(e));
      return { provider, text: last(events), prisma };
    };

    it('resposta com tabela e gráfico é gravada como veio, sem segunda rodada', async () => {
      const whole = `Quatro carros concentram as quebras de dezembro. Dados atualizados até 20/12.\n\n${TABLE}\n\n${CHART}\n\n${TAIL}`;
      const { provider, text } = await run([{ content: [textBlock(whole)], stopReason: 'end_turn', usage }]);
      expect(provider.calls).toHaveLength(1);
      expect(text).toBe(whole);
    });

    it('tabela de 60 linhas passa inteira pelas travas', async () => {
      const rows = Array.from({ length: 60 }, (_, i) => `81${100 + i} ~ Millennium V · Diesel | Revisão 20.000 km | ${(1200 + i * 37).toLocaleString('pt-BR')} km | Vencida ~ atraso | Sem parada programada`);
      const big = ['```tabela', 'titulo: Preventivas vencidas', 'colunas: Carro:carro | Pacote | Km além do limite:num | Situação:selo | Parada', ...rows, 'nota: Mostrando 60 de 84.', '```'].join('\n');
      const whole = `São **84 preventivas vencidas**; a tabela traz as 60 mais além do limite.\n\n${big}\n\n${TAIL}`;
      const { provider, text } = await run([{ content: [textBlock(whole)], stopReason: 'end_turn', usage }], 'quais preventivas estão vencidas?');
      expect(provider.calls).toHaveLength(1);
      expect(text).toBe(whole);
      expect(text.split('\n').filter((l) => /^81\d{3} ~ /.test(l))).toHaveLength(60);
    });

    it('resposta que parou no teto de tamanho no meio da tabela: fecha na última linha inteira e avisa', async () => {
      const cutText = `Quatro carros concentram as quebras de dezembro.\n\n${TABLE.slice(0, TABLE.indexOf('81318') + 12)}`;
      const { provider, text } = await run([{ content: [textBlock(cutText)], stopReason: 'max_tokens', usage }]);
      expect(provider.calls).toHaveLength(1);
      expect(text).toContain('80412 ~ Torino · Diesel | 8 | 623 km ~ meta 5.000 km | Compressor de ar | Vencida ~ atraso\n```');
      expect(text).not.toContain('81318');
      expect(text.endsWith('A resposta ficou longa e parou aqui. Peça a lista em partes (por lote, por tecnologia ou por faixa) para ver o restante.')).toBe(true);
      // Nenhum bloco fica aberto.
      expect(text.split('```').length % 2).toBe(1);
    });

    it('correção que devolve a resposta sem a tabela não vale: a frase sai e a tabela fica', async () => {
      const denial = `O carro 81759 lidera as quebras. O sistema não registra viagens por carro.\n\n${TABLE}\n\n${TAIL}`;
      const { provider, text } = await run([
        { content: [textBlock(denial)], stopReason: 'end_turn', usage },
        { content: [textBlock('O carro 81759 lidera as quebras. Não tenho consulta para o total de viagens por carro aqui no chat.')], stopReason: 'end_turn', usage },
      ]);
      expect(provider.calls).toHaveLength(2);
      expect(text).toContain(TABLE);
      expect(text).toContain(TAIL);
      expect(text).not.toMatch(/não registra viagens/);
      expect(text).toContain('Não tenho consulta para isso aqui no chat; isso não quer dizer que o sistema não guarde o dado.');
    });

    it('correção que mantém a tabela é a que fica gravada', async () => {
      const denial = `O carro 81759 lidera as quebras. O sistema não registra viagens por carro.\n\n${TABLE}\n\n${TAIL}`;
      const fixed = `O carro 81759 lidera as quebras. Não tenho consulta para o total de viagens por carro aqui no chat.\n\n${TABLE}\n\n${TAIL}`;
      const { text } = await run([
        { content: [textBlock(denial)], stopReason: 'end_turn', usage },
        { content: [textBlock(fixed)], stopReason: 'end_turn', usage },
      ]);
      expect(text).toBe(fixed);
    });

    it('correção que parou no teto de tamanho não vale: fica a resposta original', async () => {
      const jargon = `MKBF de dezembro: 3.888 km. A remessa de km ainda não entrou.\n\n${CHART}\n\n${TAIL}`;
      const { provider, text } = await run(
        [
          { content: [textBlock(jargon)], stopReason: 'end_turn', usage },
          { content: [textBlock(`MKBF de dezembro: 3.888 km. Dados atualizados até 20/12.\n\n${CHART}`)], stopReason: 'max_tokens', usage },
        ],
        'como está o MKBF de dezembro?',
      );
      expect(provider.calls).toHaveLength(2);
      expect(text).toBe(jargon);
    });
  });

  it('modelo que não para de consultar é obrigado a concluir', async () => {
    const prisma = memoryPrisma();
    let n = 0;
    const provider = scripted([{ content: [toolUse('t', 'fila', {})], stopReason: 'tool_use', usage }], (req) => {
      n += 1;
      // Na rodada forçada não há ferramentas: o roteiro devolve texto.
      if (req.tools.length === 0) (provider as unknown as { last: boolean }).last = true;
    });
    // substitui o turn para responder texto quando as ferramentas somem
    const base = provider.turn.bind(provider);
    let forced = '';
    provider.turn = async (req) => (req.tools.length === 0 ? ((forced = String(req.messages[req.messages.length - 1]?.content)), req.onText('Conclusão.'), { content: [textBlock('Conclusão.')], stopReason: 'end_turn' as const, usage }) : base(req));
    const svc = new IaService(prisma as never, tools as never, provider);
    const events: IaStreamEvent[] = [];
    await svc.send('u1', 'c1', { text: 'loop' }, (e) => events.push(e));
    const done = events[events.length - 1] as Extract<IaStreamEvent, { type: 'done' }>;
    expect(done.message.text).toBe('Conclusão.');
    expect(tools.execute).toHaveBeenCalledTimes(8);
    // A rodada forçada não abre a porta para negar a rua que não foi consultada.
    expect(forced).toContain('não fale de causa externa nem diga que o sistema não registra chuva ou trânsito (ele registra)');
    // 8 rodadas com ferramentas passaram pelo roteiro; a nona (forçada) respondeu texto
    expect(n).toBe(8);
  });

  it('erro do provedor vira mensagem gravada com o erro, e o stream termina em done', async () => {
    const prisma = memoryPrisma();
    const provider: IaProvider = { kind: 'anthropic', model: 'm', turn: async () => { throw new Error('401 chave inválida'); }, complete: async () => ({ text: '', usage }) };
    const svc = new IaService(prisma as never, tools as never, provider);
    const events: IaStreamEvent[] = [];
    await svc.send('u1', 'c1', { text: 'x' }, (e) => events.push(e));
    const done = events[events.length - 1] as Extract<IaStreamEvent, { type: 'done' }>;
    expect(done.message.error).toContain('ia.Transppass');
    expect(done.message.text).toContain('Não consegui responder');
  });

  it('conversa de outro usuário não existe para quem pergunta', async () => {
    const prisma = memoryPrisma('u1', 'c1');
    const provider = scripted([{ content: [textBlock('ok')], stopReason: 'end_turn', usage }]);
    const svc = new IaService(prisma as never, tools as never, provider);
    await expect(svc.send('u2', 'c1', { text: 'x' }, () => undefined)).rejects.toThrow('Conversa não encontrada');
  });

  it('sem provedor, a API diz que está desligada', async () => {
    const svc = new IaService(memoryPrisma() as never, tools as never, null);
    expect(svc.status()).toMatchObject({ enabled: false, provider: 'off' });
    await expect(svc.send('u1', 'c1', { text: 'x' }, () => undefined)).rejects.toThrow('desligada');
  });
});
