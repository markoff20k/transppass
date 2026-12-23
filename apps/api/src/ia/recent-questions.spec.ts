import 'reflect-metadata';
import { iaMessageInputSchema, iaQuestionKey, iaRecallStep, pickRecentQuestions } from '@app/shared';
import { IaService } from './ia.service';
import { RECENT_QUESTIONS_MAX_PAGES, RECENT_QUESTIONS_SCAN, isButtonQuestion, isFollowUpOf, isStartCardQuestion, originOf, recentQuestionsOf, type RecentQuestionRow } from './recent-questions';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 23, 12, minute));
const typed = (text: string, minute: number, conversationId = 'c1'): RecentQuestionRow => ({ conversationId, text, createdAt: at(minute), blocks: [{ role: 'user', content: text, origin: 'typed' }] });
const from = (origin: string, text: string, minute: number, conversationId = 'c1'): RecentQuestionRow => ({ conversationId, text, createdAt: at(minute), blocks: [{ role: 'user', content: text, origin }] });
const legacy = (text: string, minute: number, conversationId = 'c1'): RecentQuestionRow => ({ conversationId, text, createdAt: at(minute), blocks: [{ role: 'user', content: `[Tela: Dashboard (/)]\n${text}` }] });
/** Como o banco devolve: da mais recente para a mais antiga. */
const newestFirst = (rows: RecentQuestionRow[]) => [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

describe('últimas perguntas: comparação e escolha', () => {
  it('compara sem diferença de maiúsculas, acentos e espaços', () => {
    expect(iaQuestionKey('  Como está   o MKBF\n do mês? ')).toBe(iaQuestionKey('como esta o mkbf do mes?'));
    expect(iaQuestionKey('Quais OS estão atrasadas?')).not.toBe(iaQuestionKey('Quais OS estão abertas?'));
  });

  it('fica com a ocorrência mais recente de perguntas iguais, a mais recente primeiro', () => {
    const out = pickRecentQuestions([
      { text: 'Como está o MKBF do mês?', askedAt: '2026-12-23T12:05:00.000Z' },
      { text: 'Quais OS estão atrasadas?', askedAt: '2026-12-23T12:04:00.000Z' },
      { text: 'como esta o mkbf  do mes?', askedAt: '2026-12-23T12:01:00.000Z' },
    ]);
    expect(out).toEqual([
      { text: 'Como está o MKBF do mês?', askedAt: '2026-12-23T12:05:00.000Z' },
      { text: 'Quais OS estão atrasadas?', askedAt: '2026-12-23T12:04:00.000Z' },
    ]);
  });

  it('para em cinco perguntas distintas', () => {
    const rows = Array.from({ length: 9 }, (_, i) => ({ text: `Pergunta ${9 - i}`, askedAt: at(9 - i).toISOString() }));
    const out = pickRecentQuestions(rows);
    expect(out.map((q) => q.text)).toEqual(['Pergunta 9', 'Pergunta 8', 'Pergunta 7', 'Pergunta 6', 'Pergunta 5']);
  });

  it('ignora texto vazio', () => {
    expect(pickRecentQuestions([{ text: '   ', askedAt: at(1).toISOString() }])).toEqual([]);
  });
});

describe('últimas perguntas: digitada × botão', () => {
  it('lê a origem gravada com a mensagem; mensagem antiga não tem origem', () => {
    expect(originOf([{ role: 'user', content: 'x', origin: 'typed' }])).toBe('typed');
    expect(originOf([{ role: 'user', content: 'x', origin: 'system' }])).toBe('system');
    expect(originOf([{ role: 'user', content: 'x' }])).toBeNull();
    expect(originOf([{ role: 'user', content: 'x', origin: 'outra' }])).toBeNull();
    expect(originOf(null)).toBeNull();
  });

  it('só a pergunta digitada entra: sugestão e botão de outra tela ficam de fora', () => {
    const rows = newestFirst([
      typed('Quais carros mais quebraram este mês?', 1),
      from('suggestion', 'O que está segurando a fila agora?', 2),
      from('system', 'Sobre o indicador MKBF (1 a 20/12, frota toda): o que explica esse número, como ele se compara ao período anterior e onde devo olhar?', 3),
      typed('E o custo de peças do 81759?', 4),
    ]);
    expect(recentQuestionsOf(rows).map((q) => q.text)).toEqual(['E o custo de peças do 81759?', 'Quais carros mais quebraram este mês?']);
  });

  it('pergunta digitada igual a uma sugestão entra (a origem manda, não o texto)', () => {
    expect(recentQuestionsOf([typed('Sobre o indicador de custo, o que mudou?', 1)]).map((q) => q.text)).toEqual(['Sobre o indicador de custo, o que mudou?']);
  });

  it('mensagem antiga: tira a pergunta montada por botão pelo começo do texto', () => {
    expect(isButtonQuestion('Sobre o indicador Disponibilidade (dezembro, frota toda): o que explica esse número, como ele se compara ao período anterior e onde devo olhar?')).toBe(true);
    expect(isButtonQuestion('About the MKBF indicator (December, whole fleet): what explains this number?')).toBe(true);
    expect(isButtonQuestion('Faça o raio-x do carro 81759 de 24/09 a 22/12/2026 e proponha as ações')).toBe(true);
    expect(isButtonQuestion('Qual indicador piorou mais este mês?')).toBe(false);
    const rows = newestFirst([legacy('Faça o raio-x do carro 81759 de 24/09 a 22/12/2026 e proponha as ações', 2), legacy('Qual indicador piorou mais este mês?', 1)]);
    expect(recentQuestionsOf(rows).map((q) => q.text)).toEqual(['Qual indicador piorou mais este mês?']);
  });

  it('mensagem antiga: tira a pergunta de continuação (igual a uma linha da resposta anterior da mesma conversa)', () => {
    const answer = 'O MKBF caiu 12%.\n\n```perguntas\n- Quais carros puxaram a queda?\n- Como foi a semana passada?\n```';
    expect(isFollowUpOf('Quais carros puxaram a queda?', answer)).toBe(true);
    expect(isFollowUpOf('Quais linhas puxaram a queda?', answer)).toBe(false);
    const rows = newestFirst([legacy('Por que o MKBF caiu?', 1), legacy('Quais carros puxaram a queda?', 3), legacy('E na garagem, o que mudou?', 5)]);
    const answers = [
      { conversationId: 'c1', text: answer, createdAt: at(2) },
      { conversationId: 'c1', text: 'Resposta sem sugestões.', createdAt: at(4) },
      // resposta de OUTRA conversa não serve de referência
      { conversationId: 'c2', text: '- E na garagem, o que mudou?', createdAt: at(4) },
    ];
    expect(recentQuestionsOf(rows, answers).map((q) => q.text)).toEqual(['E na garagem, o que mudou?', 'Por que o MKBF caiu?']);
  });

  it('mensagem antiga: tira o toque em cartão de início, que tem texto fixo', () => {
    expect(isStartCardQuestion('Por que o MKBF de dezembro caiu 39%?')).toBe(true);
    expect(isStartCardQuestion('Por que o MKBF de março subiu 4%?')).toBe(true);
    expect(isStartCardQuestion('Why did MKBF in December drop 39%?')).toBe(true);
    expect(isStartCardQuestion('Quais OS estão atrasadas e por quê?')).toBe(true);
    expect(isStartCardQuestion('o que esta segurando a fila agora?')).toBe(true);
    expect(isStartCardQuestion('Por que o MKBF de dezembro caiu 39% se a frota rodou mais?')).toBe(false);
    expect(isStartCardQuestion('O que eu faço agora para subir o MKBF?')).toBe(false);
    const rows = newestFirst([legacy('Por que o MKBF de dezembro caiu 39%?', 3, 'c3'), legacy('O que eu faço agora para subir o MKBF?', 2, 'c2'), legacy('Como está a frota agora?', 1, 'c1')]);
    expect(recentQuestionsOf(rows).map((q) => q.text)).toEqual(['O que eu faço agora para subir o MKBF?']);
  });

  it('com a origem gravada, o texto igual ao de um cartão não tira a pergunta digitada', () => {
    expect(recentQuestionsOf([typed('Por que o MKBF de dezembro caiu 39%?', 1)]).map((q) => q.text)).toEqual(['Por que o MKBF de dezembro caiu 39%?']);
  });

  it('a entrada da rota aceita a origem e recusa valor desconhecido', () => {
    expect(iaMessageInputSchema.parse({ text: 'oi', origin: 'typed' }).origin).toBe('typed');
    expect(iaMessageInputSchema.parse({ text: 'oi' }).origin).toBeUndefined();
    expect(iaMessageInputSchema.safeParse({ text: 'oi', origin: 'robo' }).success).toBe(false);
  });
});

/** Banco em memória com duas pessoas: a consulta do serviço é aplicada de verdade (dono, papel, ordem e limite). */
function memoryDb() {
  const conversations = [
    { id: 'c-ana-1', userId: 'ana' },
    { id: 'c-ana-2', userId: 'ana' },
    { id: 'c-bia-1', userId: 'bia' },
  ];
  let messages: (RecentQuestionRow & { role: string })[] = [];
  const ownerOf = (conversationId: string) => conversations.find((c) => c.id === conversationId)?.userId;
  const findMany = jest.fn(async (q: { where: { role: string; conversationId?: { in: string[] }; conversation: { userId: string } }; take?: number; skip?: number; orderBy?: { createdAt: 'desc' } }) => {
    let rows = messages.filter((m) => m.role === q.where.role && ownerOf(m.conversationId) === q.where.conversation.userId);
    if (q.where.conversationId) rows = rows.filter((m) => q.where.conversationId!.in.includes(m.conversationId));
    if (q.orderBy) rows = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return q.take ? rows.slice(q.skip ?? 0, (q.skip ?? 0) + q.take) : rows;
  });
  return {
    prisma: { aiMessage: { findMany } },
    add: (role: 'user' | 'assistant', row: RecentQuestionRow) => messages.push({ ...row, role }),
    dropConversation: (id: string) => {
      messages = messages.filter((m) => m.conversationId !== id);
    },
  };
}

describe('IaService.recentQuestions', () => {
  const service = (db: ReturnType<typeof memoryDb>) => new IaService(db.prisma as never, {} as never, null);

  it('uma pessoa nunca vê pergunta de outra', async () => {
    const db = memoryDb();
    db.add('user', typed('Pergunta da Ana', 1, 'c-ana-1'));
    db.add('user', typed('Pergunta da Bia', 2, 'c-bia-1'));
    expect((await service(db).recentQuestions('ana')).map((q) => q.text)).toEqual(['Pergunta da Ana']);
    expect((await service(db).recentQuestions('bia')).map((q) => q.text)).toEqual(['Pergunta da Bia']);
    expect(await service(db).recentQuestions('carla')).toEqual([]);
    for (const call of db.prisma.aiMessage.findMany.mock.calls) expect(call[0].where.conversation.userId).toBeDefined();
  });

  it('junta as conversas da pessoa: cinco distintas, a mais recente primeiro, sem repetição', async () => {
    const db = memoryDb();
    db.add('user', typed('Como está a frota agora?', 1, 'c-ana-1'));
    db.add('user', typed('Quais OS estão atrasadas?', 2, 'c-ana-1'));
    db.add('user', typed('Quanto a frota rodou este mês?', 3, 'c-ana-2'));
    db.add('user', typed('COMO ESTA A FROTA AGORA?', 4, 'c-ana-2'));
    db.add('user', typed('Há carro quebrado na rua agora?', 5, 'c-ana-1'));
    db.add('user', typed('Quais falhas mais se repetiram?', 6, 'c-ana-2'));
    db.add('user', typed('Qual o custo de peças do mês?', 7, 'c-ana-1'));
    db.add('user', from('system', 'Sobre o indicador MKBF (dezembro, frota toda): o que explica esse número?', 8, 'c-ana-1'));
    db.add('assistant', { conversationId: 'c-ana-1', text: 'Resposta.', blocks: [], createdAt: at(9) });
    const out = await service(db).recentQuestions('ana');
    expect(out.map((q) => q.text)).toEqual(['Qual o custo de peças do mês?', 'Quais falhas mais se repetiram?', 'Há carro quebrado na rua agora?', 'COMO ESTA A FROTA AGORA?', 'Quanto a frota rodou este mês?']);
    expect(out[0]!.askedAt).toBe(at(7).toISOString());
  });

  it('apagar a conversa tira as perguntas dela', async () => {
    const db = memoryDb();
    db.add('user', typed('Pergunta da conversa 1', 1, 'c-ana-1'));
    db.add('user', typed('Pergunta da conversa 2', 2, 'c-ana-2'));
    db.dropConversation('c-ana-2');
    expect((await service(db).recentQuestions('ana')).map((q) => q.text)).toEqual(['Pergunta da conversa 1']);
  });

  it('quem pergunta mais pelos botões não perde as digitadas mais antigas: lê em páginas até completar cinco', async () => {
    const db = memoryDb();
    for (let i = 0; i < 6; i++) db.add('user', { ...typed(`Pergunta antiga ${i + 1}`, 0, 'c-ana-1'), createdAt: new Date(Date.UTC(2026, 10, 1, 12, i)) });
    for (let i = 0; i < RECENT_QUESTIONS_SCAN + 20; i++) db.add('user', { ...from('system', `Sobre o indicador MKBF (dia ${i}): o que explica esse número?`, 0, 'c-ana-2'), createdAt: new Date(Date.UTC(2026, 11, 1, 12, 0, i)) });
    const out = await service(db).recentQuestions('ana');
    expect(out.map((q) => q.text)).toEqual(['Pergunta antiga 6', 'Pergunta antiga 5', 'Pergunta antiga 4', 'Pergunta antiga 3', 'Pergunta antiga 2']);
    expect(db.prisma.aiMessage.findMany).toHaveBeenCalledTimes(2);
  });

  it('a leitura em páginas tem teto', async () => {
    const db = memoryDb();
    db.add('user', { ...typed('Pergunta muito antiga', 0, 'c-ana-1'), createdAt: new Date(Date.UTC(2026, 0, 1)) });
    for (let i = 0; i < RECENT_QUESTIONS_SCAN * RECENT_QUESTIONS_MAX_PAGES; i++) db.add('user', { ...from('suggestion', `Sugestão ${i}`, 0, 'c-ana-2'), createdAt: new Date(Date.UTC(2026, 11, 1, 12, 0, i)) });
    expect(await service(db).recentQuestions('ana')).toEqual([]);
    expect(db.prisma.aiMessage.findMany).toHaveBeenCalledTimes(RECENT_QUESTIONS_MAX_PAGES);
  });

  it('só busca as respostas quando há mensagem antiga a conferir, e só das conversas da pessoa', async () => {
    const db = memoryDb();
    db.add('user', typed('Pergunta nova', 5, 'c-ana-1'));
    await service(db).recentQuestions('ana');
    expect(db.prisma.aiMessage.findMany).toHaveBeenCalledTimes(1);
    db.add('assistant', { conversationId: 'c-ana-1', text: '- Quais carros puxaram a queda?', blocks: [], createdAt: at(6) });
    db.add('user', legacy('Quais carros puxaram a queda?', 7, 'c-ana-1'));
    expect((await service(db).recentQuestions('ana')).map((q) => q.text)).toEqual(['Pergunta nova']);
    const last = db.prisma.aiMessage.findMany.mock.calls.at(-1)![0];
    expect(last.where).toMatchObject({ role: 'assistant', conversation: { userId: 'ana' } });
  });
});

describe('histórico pela seta no campo de pergunta', () => {
  const questions = ['terceira', 'segunda', 'primeira'];
  const step = (key: 'up' | 'down' | 'escape', draft: string, index: number | null) => iaRecallStep({ key, draft, index, questions });

  it('campo vazio: seta para cima traz a mais recente e segue para as antigas, parando na última', () => {
    expect(step('up', '', null)).toEqual({ index: 0, draft: 'terceira' });
    expect(step('up', 'terceira', 0)).toEqual({ index: 1, draft: 'segunda' });
    expect(step('up', 'segunda', 1)).toEqual({ index: 2, draft: 'primeira' });
    expect(step('up', 'primeira', 2)).toEqual({ index: 2, draft: 'primeira' });
  });

  it('seta para baixo volta e, depois da mais recente, esvazia o campo', () => {
    expect(step('down', 'primeira', 2)).toEqual({ index: 1, draft: 'segunda' });
    expect(step('down', 'terceira', 0)).toEqual({ index: null, draft: '' });
  });

  it('Esc esvazia o campo durante a navegação', () => {
    expect(step('escape', 'segunda', 1)).toEqual({ index: null, draft: '' });
  });

  it('não atrapalha a edição: com texto digitado, ou com a pergunta trazida já editada, a tecla segue normal', () => {
    expect(step('up', 'linha 1\nlinha 2', null)).toBeNull();
    expect(step('down', '', null)).toBeNull();
    expect(step('escape', 'rascunho', null)).toBeNull();
    expect(step('up', 'segunda, com um ajuste', 1)).toBeNull();
    expect(step('down', 'segunda, com um ajuste', 1)).toBeNull();
    expect(step('escape', 'segunda, com um ajuste', 1)).toBeNull();
  });

  it('cursor fora do fim da pergunta trazida: as setas voltam a mover o cursor (dá para posicionar antes de editar)', () => {
    const moved = (key: 'up' | 'down' | 'escape', draft: string, index: number | null) => iaRecallStep({ key, draft, index, questions, caretAtEnd: false });
    expect(moved('up', 'segunda', 1)).toBeNull();
    expect(moved('down', 'segunda', 1)).toBeNull();
    expect(moved('down', 'terceira', 0)).toBeNull();
    // Esc continua esvaziando o campo; e o campo vazio não depende do cursor.
    expect(moved('escape', 'segunda', 1)).toEqual({ index: null, draft: '' });
    expect(moved('up', '', null)).toEqual({ index: 0, draft: 'terceira' });
  });

  it('sem perguntas guardadas, nada acontece', () => {
    expect(iaRecallStep({ key: 'up', draft: '', index: null, questions: [] })).toBeNull();
  });
});

describe('IaService.send: a origem da pergunta', () => {
  it('grava a origem com a mensagem e não a envia ao modelo, nem na pergunta seguinte', async () => {
    const stored: Record<string, unknown>[] = [];
    const prisma = {
      aiConversation: {
        findFirst: jest.fn(async () => ({ id: 'c1', title: 'Nova conversa', messages: [...stored] })),
        update: jest.fn(async () => undefined),
      },
      aiMessage: {
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `m${stored.length + 1}`, createdAt: new Date(), toolCalls: null, usage: null, error: null, ...data };
          stored.push(row);
          return row;
        }),
      },
    };
    const sent: unknown[][] = [];
    const provider = {
      kind: 'fake' as const,
      model: 'roteiro',
      async turn(req: { messages: unknown[]; onText: (t: string) => void }) {
        sent.push(JSON.parse(JSON.stringify(req.messages)) as unknown[]);
        req.onText('Resposta.');
        return { content: [{ type: 'text', text: 'Resposta.', citations: null }], stopReason: 'end_turn', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
      },
      async complete() {
        return { text: '{}', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      },
    };
    const svc = new IaService(prisma as never, { definitions: [], find: () => undefined, execute: jest.fn() } as never, provider as never);
    await svc.send('u1', 'c1', { text: 'Quais OS estão atrasadas?', origin: 'typed' }, () => undefined);
    await svc.send('u1', 'c1', { text: 'E as de ontem?', origin: 'suggestion' }, () => undefined);

    const users = stored.filter((m) => m.role === 'user');
    expect(users.map((m) => originOf(m.blocks))).toEqual(['typed', 'suggestion']);
    expect(JSON.stringify(sent)).not.toContain('origin');
    expect(sent[1]![0]).toEqual({ role: 'user', content: 'Quais OS estão atrasadas?' });
    // Daqui sai a lista: só a digitada.
    const rows = users.map((m) => ({ conversationId: 'c1', text: m.text as string, blocks: m.blocks, createdAt: m.createdAt as Date })).reverse();
    expect(recentQuestionsOf(rows).map((q) => q.text)).toEqual(['Quais OS estão atrasadas?']);
  });
});
