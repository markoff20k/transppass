import 'reflect-metadata';
import { IaService, fullTitle, isClippedTitle } from './ia.service';

const LONG = 'Quais três carros eu deveria tirar de operação para uma revisão geral antes do fim do mês?';
const CLIPPED = 'Quais três carros eu deveria tirar de operação para uma rev...';

describe('isClippedTitle', () => {
  it('reconhece o título gravado com reticências, em três pontos ou no caractere único', () => {
    expect(isClippedTitle(CLIPPED)).toBe(true);
    expect(isClippedTitle('Faça o raio-x do carro 80409 e propon…')).toBe(true);
    expect(isClippedTitle('Como está o MKBF...  ')).toBe(true);
  });

  it('título inteiro não é cortado, mesmo com ponto final ou reticências no meio', () => {
    expect(isClippedTitle('Como está o MKBF do mês?')).toBe(false);
    expect(isClippedTitle('Resumo da semana.')).toBe(false);
    expect(isClippedTitle('E o carro 81759... continua parado?')).toBe(false);
    expect(isClippedTitle('Nova conversa')).toBe(false);
  });
});

describe('fullTitle', () => {
  it('troca o título cortado pela primeira pergunta inteira, sem reticências', () => {
    expect(fullTitle(CLIPPED, LONG)).toBe(LONG);
  });

  it('junta quebras de linha e espaços da pergunta numa linha só', () => {
    expect(fullTitle(CLIPPED, '  Quais três carros\n eu deveria   tirar de operação?  ')).toBe('Quais três carros eu deveria tirar de operação?');
  });

  it('pergunta com mais de 140 letras termina no fim de uma palavra, sem reticências', () => {
    const question = 'Quais carros mais pesaram na disponibilidade do mês passado, quantas horas cada um ficou parado e o que a oficina deveria atacar primeiro para recuperar a meta de 93%?';
    const title = fullTitle('Quais carros mais pesaram na disponibilidade do mês passad…', question);
    expect(title.length).toBeLessThanOrEqual(140);
    expect(question.startsWith(title)).toBe(true);
    expect(question[title.length]).toBe(' ');
    expect(isClippedTitle(title)).toBe(false);
  });

  it('título inteiro fica como está, com ou sem a primeira pergunta', () => {
    expect(fullTitle('Como está o MKBF do mês?', 'Outra pergunta')).toBe('Como está o MKBF do mês?');
    expect(fullTitle('Nova conversa')).toBe('Nova conversa');
  });

  it('título cortado sem a primeira pergunta (conversa sem mensagem) fica como está', () => {
    expect(fullTitle(CLIPPED)).toBe(CLIPPED);
    expect(fullTitle(CLIPPED, null)).toBe(CLIPPED);
    expect(fullTitle(CLIPPED, '   ')).toBe(CLIPPED);
  });
});

const at = (iso: string) => new Date(iso);
const row = (id: string, title: string, messages: number) => ({ id, title, createdAt: at('2026-12-20T10:00:00.000Z'), updatedAt: at('2026-12-20T10:05:00.000Z'), _count: { messages } });

function serviceWith(rows: ReturnType<typeof row>[], firsts: { conversationId: string; text: string }[]) {
  const prisma = {
    aiConversation: { findMany: jest.fn(async () => rows), findFirst: jest.fn() },
    aiMessage: { findMany: jest.fn(async () => firsts) },
  };
  const svc = new IaService(prisma as never, { definitions: [], find: () => undefined, execute: jest.fn() } as never, null);
  return { svc, prisma };
}

describe('IaService.listConversations', () => {
  it('devolve o título inteiro e a primeira pergunta de cada conversa', async () => {
    const { svc } = serviceWith(
      [row('c1', CLIPPED, 2), row('c2', 'Como está o MKBF do mês?', 4), row('c3', 'Nova conversa', 0)],
      [
        { conversationId: 'c1', text: LONG },
        { conversationId: 'c2', text: '  Como está o MKBF do mês?\n' },
      ],
    );
    const list = await svc.listConversations('u1');
    expect(list.map((c) => c.title)).toEqual([LONG, 'Como está o MKBF do mês?', 'Nova conversa']);
    expect(list.map((c) => c.firstQuestion)).toEqual([LONG, 'Como está o MKBF do mês?', null]);
    expect(list.map((c) => c.messageCount)).toEqual([2, 4, 0]);
    expect(list.some((c) => isClippedTitle(c.title))).toBe(false);
  });

  it('busca as primeiras perguntas numa consulta só, de todas as conversas listadas e só as do usuário', async () => {
    const { svc, prisma } = serviceWith([row('c1', CLIPPED, 2), row('c2', 'Como está o MKBF do mês?', 4)], []);
    await svc.listConversations('u1');
    expect(prisma.aiConversation.findMany).toHaveBeenCalledTimes(1);
    expect((prisma.aiConversation.findMany.mock.calls as unknown as [{ where: unknown }][])[0]![0].where).toEqual({ userId: 'u1' });
    expect(prisma.aiMessage.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.aiMessage.findMany).toHaveBeenCalledWith({
      where: { conversationId: { in: ['c1', 'c2'] }, role: 'user' },
      orderBy: { createdAt: 'asc' },
      distinct: ['conversationId'],
      select: { conversationId: true, text: true },
    });
  });

  it('com busca: o termo no título ou em alguma pergunta da pessoa, sem diferenciar maiúsculas, e sempre só as conversas dela', async () => {
    const { svc, prisma } = serviceWith([row('c2', 'Como está o MKBF do mês?', 4)], [{ conversationId: 'c2', text: 'Como está o MKBF do mês?' }]);
    const list = await svc.listConversations('u1', '  mkbf  ');
    expect(list.map((c) => c.id)).toEqual(['c2']);
    expect(list[0]).toMatchObject({ title: 'Como está o MKBF do mês?', firstQuestion: 'Como está o MKBF do mês?' });
    const args = (prisma.aiConversation.findMany.mock.calls as unknown as [{ where: unknown; orderBy: unknown; take: number }][])[0]![0];
    expect(args.where).toEqual({
      userId: 'u1',
      OR: [{ title: { contains: 'mkbf', mode: 'insensitive' } }, { messages: { some: { role: 'user', text: { contains: 'mkbf', mode: 'insensitive' } } } }],
    });
    expect(args.orderBy).toEqual({ updatedAt: 'desc' });
    expect(args.take).toBe(40);
  });

  it('busca vazia ou só de espaços é a lista de sempre; termo longo é cortado em 120 letras', async () => {
    const { svc, prisma } = serviceWith([], []);
    await svc.listConversations('u1', '   ');
    await svc.listConversations('u1', 'x'.repeat(300));
    const calls = prisma.aiConversation.findMany.mock.calls as unknown as [{ where: { userId: string; OR?: [{ title: { contains: string } }, unknown] } }][];
    expect(calls[0]![0].where).toEqual({ userId: 'u1' });
    expect(calls[1]![0].where.OR![0].title.contains).toHaveLength(120);
  });

  it('sem conversa, não consulta as mensagens', async () => {
    const { svc, prisma } = serviceWith([], []);
    expect(await svc.listConversations('u1')).toEqual([]);
    expect(prisma.aiMessage.findMany).not.toHaveBeenCalled();
  });

  it('título cortado de conversa sem pergunta gravada fica como está e sem primeira pergunta', async () => {
    const { svc } = serviceWith([row('c1', CLIPPED, 1)], []);
    const [c] = await svc.listConversations('u1');
    expect(c).toMatchObject({ title: CLIPPED, firstQuestion: null });
  });
});

describe('IaService.getConversation', () => {
  it('a conversa aberta mostra o título inteiro, pela primeira pergunta dela', async () => {
    const { svc, prisma } = serviceWith([], []);
    prisma.aiConversation.findFirst.mockResolvedValue({
      id: 'c1',
      title: CLIPPED,
      createdAt: at('2026-12-20T10:00:00.000Z'),
      updatedAt: at('2026-12-20T10:05:00.000Z'),
      messages: [
        { id: 'm1', role: 'user', text: LONG, toolCalls: null, usage: null, error: null, createdAt: at('2026-12-20T10:00:00.000Z') },
        { id: 'm2', role: 'assistant', text: 'Resposta.', toolCalls: null, usage: null, error: null, createdAt: at('2026-12-20T10:01:00.000Z') },
        { id: 'm3', role: 'user', text: 'E em novembro?', toolCalls: null, usage: null, error: null, createdAt: at('2026-12-20T10:02:00.000Z') },
      ],
    });
    const c = await svc.getConversation('u1', 'c1');
    expect(c.title).toBe(LONG);
    expect(c.firstQuestion).toBe(LONG);
    expect(c.messages).toHaveLength(3);
  });
});
