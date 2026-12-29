import { HttpResponse, delay, http } from 'msw';
import { brand } from '@/brand/brand';
import type { IaConversation, IaConversationDetail, IaMessage, IaStatus, IaStreamEvent } from '@app/shared';

/**
 * ia.Transppass no modo mock (VITE_MOCK=true): provedor "simulado", duas
 * conversas de exemplo e uma resposta em SSE que consulta uma ferramenta e
 * escreve um parágrafo, para o painel ser visto sem API. Para a Mesa de análise,
 * a pergunta decide o bloco da resposta: "carros", "quebr" ou "tabela" trazem uma
 * `tabela`; "ao longo", "disponibilidade" ou "gráfico" trazem um `grafico` em linha;
 * "operação" traz um `grafico` em barras; "compar" traz dois gráficos (um por tecnologia).
 */
const status: IaStatus = { enabled: true, provider: 'fake', name: brand.ia };

const now = () => new Date().toISOString();

const TABLE_ANSWER = `Quinze carros concentram **92 das 522 quebras** de dezembro (17,6%): onze a diesel e quatro elétricos.

Sem eles, o MKBF do diesel iria de 4.180 km para 4.838 km, ainda abaixo da meta de 5.000 km. O dos elétricos iria de 8.400 km para 11.119 km, acima da meta de 10.000 km.

O 81759 lidera com 9 quebras, 6 delas no sistema de arrefecimento. Sete dos quinze estão com a preventiva vencida.

\`\`\`numeros
Quebras dos 15 carros | 92 | 17,6% das 522 do mês
MKBF do diesel | 4.180 km | meta 5.000 km
MKBF dos elétricos | 8.400 km | meta 10.000 km
Preventiva vencida | 7 de 15 | carros da lista
\`\`\`

\`\`\`tabela
titulo: Carros que derrubaram o MKBF
colunas: Carro:carro | Quebras:num | MKBF do carro:num | Falha mais repetida | Preventiva:selo
81759 ~ Millennium V · Diesel | 9 | 491 km ~ meta 5.000 km | Sistema de arrefecimento | Vencida ~ atraso
80412 ~ Torino · Diesel | 8 | 623 km ~ meta 5.000 km | Compressor de ar | Vencida ~ atraso
81233 ~ Millennium V · Diesel | 8 | 641 km ~ meta 5.000 km | Suspensão a ar | Na tolerância ~ espera
80127 ~ Apache Vip · Diesel | 7 | 659 km ~ meta 5.000 km | Embreagem | Vencida ~ atraso
81644 ~ Millennium V · Diesel | 7 | 749 km ~ meta 5.000 km | Portas | No prazo ~ bom
81318 ~ eMillennium · Elétrico | 6 | 913 km ~ meta 10.000 km | Carregador de bordo | Na tolerância ~ espera
80655 ~ Torino · Diesel | 6 | 812 km ~ meta 5.000 km | Sistema de arrefecimento | Vencida ~ atraso
81902 ~ Millennium V · Diesel | 6 | 835 km ~ meta 5.000 km | Freio | No prazo ~ bom
80233 ~ Apache Vip · Diesel | 6 | 732 km ~ meta 5.000 km | Parte elétrica | Vencida ~ atraso
81471 ~ eMillennium · Elétrico | 5 | 1.124 km ~ meta 10.000 km | Ar-condicionado | No prazo ~ bom
81086 ~ Millennium V · Diesel | 5 | 950 km ~ meta 5.000 km | Injeção | Vencida ~ atraso
80574 ~ Torino · Diesel | 5 | 1.064 km ~ meta 5.000 km | Suspensão a ar | Na tolerância ~ espera
81527 ~ eMillennium · Elétrico | 5 | 1.030 km ~ meta 10.000 km | Bateria de tração | Vencida ~ atraso
80391 ~ Apache Vip · Diesel | 5 | 816 km ~ meta 5.000 km | Compressor de ar | No prazo ~ bom
81835 ~ eMillennium · Elétrico | 4 | 1.238 km ~ meta 10.000 km | Portas | No prazo ~ bom
nota: Lista dos 15 carros com mais quebras em dezembro.
\`\`\`

\`\`\`passo
Programe a parada dos sete carros com a preventiva vencida. Quatro deles já estão na oficina esta semana.
\`\`\`

\`\`\`perguntas
Quais já têm parada programada?
Quanto custaram essas quebras?
Compare com novembro
\`\`\``;

const AVAILABILITY = [93.4, 93.1, 92.6, 93.2, 93.5, 92.8, 93.0, 92.4, 91.2, 90.4, 89.8, 89.5, 90.1, 89.9, 90.6, 91.0, 91.8, 92.3, 93.0, 93.2, 93.4, 92.7, 93.1, 93.3, 92.2, 91.6, 92.5, 93.0];
const brNumber = (n: number, decimals = 1) => n.toLocaleString('pt-BR', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
const dayPoints = (values: number[], decimals = 1) => values.map((v, i) => `${String(i + 1).padStart(2, '0')}/12 | ${brNumber(v, decimals)}`).join('\n');

const CHART_ANSWER = `Dezembro está em **92,1%**, 0,9 ponto abaixo da meta de 93%. A frota ficou na meta em 11 dos 28 dias.

A queda se concentra entre os dias 9 e 16, quando a espera por peça segurou até 14 carros na oficina. Desde o dia 19 a frota voltou a encostar na meta.

\`\`\`numeros
Em dezembro | 92,1% | 0,9 ponto abaixo da meta
Meta | 93% | da frota de 456 carros
Dias na meta | 11 de 28 | até 28/12
Carros parados hoje | 37 | 27 diesel e 10 elétricos
\`\`\`

\`\`\`grafico
titulo: Disponibilidade e meta
tipo: linha
unidade: %
meta: 93
serie: Frota
${dayPoints(AVAILABILITY)}
\`\`\`

\`\`\`barras
titulo: Horas de carro parado por motivo
legenda: dezembro
Corretiva | 41%
Aguardando peça | 27%
Preventiva | 18%
Socorro | 9%
Limpeza | 5%
\`\`\`

\`\`\`passo
Veja no Almoxarifado as peças que mais seguraram carro entre os dias 9 e 16.
\`\`\`

\`\`\`perguntas
Quais peças seguraram mais carros?
Como foi novembro?
Quais carros ficaram parados o mês todo?
\`\`\``;

const BARS_ANSWER = `A oficina abriu **412 OS** em dezembro, 58 a mais que em novembro. A segunda semana concentrou a maior entrada, junto com a espera por peça.

\`\`\`grafico
titulo: OS abertas por semana
tipo: barras
serie: OS abertas
01/12 | 86
08/12 | 124
15/12 | 109
22/12 | 93
\`\`\`

\`\`\`passo
Confira na Fila da garagem as OS da semana de 08/12 que ainda aguardam atuação.
\`\`\``;

const COMPARE_ANSWER = `O MKBF do diesel fechou dezembro em **4.180 km**, abaixo da meta de 5.000 km; o dos elétricos em **8.400 km**, abaixo da meta de 10.000 km. Os dois caíram na segunda semana.

\`\`\`grafico
titulo: MKBF do diesel
tipo: linha
unidade: km
meta: 5000
serie: Diesel
01/12 | 4.620
08/12 | 3.940
15/12 | 4.050
22/12 | 4.180
\`\`\`

\`\`\`grafico
titulo: MKBF dos elétricos
tipo: linha
unidade: km
meta: 10000
serie: Elétricos
01/12 | 9.350
08/12 | 7.980
15/12 | 8.120
22/12 | 8.400
\`\`\`

\`\`\`passo
Abra os dois gráficos lado a lado no quadro para comparar as semanas.
\`\`\``;

const foldText = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** A resposta simulada conforme a pergunta: tabela, gráfico em linha, em barras, dois gráficos ou só texto. */
function answerFor(question: string): { text: string; label: string } {
  const q = foldText(question);
  if (q.includes('compar')) return { text: COMPARE_ANSWER, label: 'MKBF por tecnologia em dezembro' };
  if (q.includes('operacao')) return { text: BARS_ANSWER, label: 'OS abertas por semana em dezembro' };
  if (q.includes('ao longo') || q.includes('disponibilidade') || q.includes('grafico')) return { text: CHART_ANSWER, label: 'Disponibilidade por dia em dezembro' };
  if (q.includes('carros') || q.includes('quebr') || q.includes('tabela')) return { text: TABLE_ANSWER, label: 'Carros com mais quebras em dezembro' };
  return {
    text: `Resposta simulada para "${question}".\n\n- A frota tem **460 carros**, 441 rodando agora.\n- 4 esperando valeta; o mais antigo há 8,0h.\n- Dados do quadro de novembro, até 18/11.`,
    label: 'A frota agora',
  };
}
const conversations = new Map<string, IaConversationDetail>([
  [
    'conv-1',
    {
      id: 'conv-1',
      title: 'Como está o MKBF do mês?',
      createdAt: '2026-11-21T10:00:00.000Z',
      updatedAt: '2026-11-21T10:01:00.000Z',
      messageCount: 2,
      messages: [
        { id: 'm1', role: 'user', text: 'Como está o MKBF do mês?', toolCalls: [], usage: null, error: null, createdAt: '2026-11-21T10:00:00.000Z' },
        {
          id: 'm2',
          role: 'assistant',
          text: '**3.193 km** entre falhas em novembro, dados até 18/11.\n\n- Piorou 21,4% contra outubro (4.064 km).\n- O pior dia foi 04/11, com 41 quebras.\n- Mecânica concentra as quebras.',
          toolCalls: [{ id: 't1', name: 'quadro_mes', label: 'Quadro de 2026-11', input: { month: '2026-11' }, ok: true, ms: 420 }],
          usage: { input: 1800, output: 120, cacheRead: 2400, cacheWrite: 0 },
          error: null,
          createdAt: '2026-11-21T10:01:00.000Z',
        },
      ],
    },
  ],
  // Títulos longos (a primeira pergunta inteira): a linha da lista quebra em duas e três linhas, sem reticências.
  [
    'conv-2',
    {
      id: 'conv-2',
      title: 'Quais três carros eu deveria tirar de operação para uma revisão geral antes do fim do mês?',
      createdAt: '2026-11-20T14:20:00.000Z',
      updatedAt: '2026-11-20T14:21:00.000Z',
      messageCount: 2,
      messages: [
        { id: 'm3', role: 'user', text: 'Quais três carros eu deveria tirar de operação para uma revisão geral antes do fim do mês?', toolCalls: [], usage: null, error: null, createdAt: '2026-11-20T14:20:00.000Z' },
        { id: 'm4', role: 'assistant', text: 'Os três carros com mais quebras em 30 dias são **81759**, **81412** e **80409**.', toolCalls: [], usage: null, error: null, createdAt: '2026-11-20T14:21:00.000Z' },
      ],
    },
  ],
  [
    'conv-3',
    {
      id: 'conv-3',
      title: 'Quais carros mais pesaram na disponibilidade do mês passado, quantas horas cada um ficou parado e o que a oficina deveria atacar primeiro',
      createdAt: '2026-11-19T09:05:00.000Z',
      updatedAt: '2026-11-19T09:06:00.000Z',
      messageCount: 2,
      messages: [
        { id: 'm5', role: 'user', text: 'Quais carros mais pesaram na disponibilidade do mês passado, quantas horas cada um ficou parado e o que a oficina deveria atacar primeiro para recuperar a meta de 93%?', toolCalls: [], usage: null, error: null, createdAt: '2026-11-19T09:05:00.000Z' },
        { id: 'm6', role: 'assistant', text: 'Cinco carros somam **212 h** paradas em outubro.', toolCalls: [], usage: null, error: null, createdAt: '2026-11-19T09:06:00.000Z' },
      ],
    },
  ],
]);

// Mesa de análise: uma conversa de exemplo com tabela e gráfico, a mais recente da lista.
conversations.set('conv-mesa', {
  id: 'conv-mesa',
  title: 'Quais carros mais derrubaram o MKBF em dezembro?',
  createdAt: '2026-12-28T10:46:00.000Z',
  updatedAt: '2026-12-28T10:53:00.000Z',
  messageCount: 4,
  messages: [
    { id: 'mm1', role: 'user', text: 'Quais carros mais derrubaram o MKBF em dezembro?', toolCalls: [], usage: null, error: null, createdAt: '2026-12-28T10:46:00.000Z' },
    { id: 'mm2', role: 'assistant', text: TABLE_ANSWER, toolCalls: [{ id: 'tm1', name: 'carros', label: 'Carros com mais quebras em dezembro', input: {}, ok: true, ms: 820 }], usage: null, error: null, createdAt: '2026-12-28T10:47:00.000Z' },
    { id: 'mm3', role: 'user', text: 'Como está a disponibilidade da frota contra a meta de 93%?', toolCalls: [], usage: null, error: null, createdAt: '2026-12-28T10:52:00.000Z' },
    { id: 'mm4', role: 'assistant', text: CHART_ANSWER, toolCalls: [{ id: 'tm2', name: 'disponibilidade', label: 'Disponibilidade por dia em dezembro', input: {}, ok: true, ms: 640 }], usage: null, error: null, createdAt: '2026-12-28T10:53:00.000Z' },
  ],
});

const summary = (c: IaConversationDetail): IaConversation => ({ id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, messageCount: c.messages.length, firstQuestion: c.messages.find((m) => m.role === 'user')?.text ?? null });

const sse = (events: IaStreamEvent[], gap = 40) =>
  new ReadableStream<Uint8Array>({
    async start(controller) {
      const enc = new TextEncoder();
      for (const ev of events) {
        controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
        await new Promise((r) => setTimeout(r, gap));
      }
      controller.close();
    },
  });

export const iaHandlers = [
  http.get('*/api/ia/status', async () => {
    await delay();
    return HttpResponse.json(status);
  }),
  http.get('*/api/ia/conversations', async ({ request }) => {
    await delay();
    // A busca das conversas anteriores: o termo no título ou em qualquer pergunta da conversa.
    const q = new URL(request.url).searchParams.get('q')?.trim().toLowerCase() ?? '';
    const found = [...conversations.values()].filter((c) => !q || c.title.toLowerCase().includes(q) || c.messages.some((m) => m.role === 'user' && m.text.toLowerCase().includes(q)));
    return HttpResponse.json(found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(summary));
  }),
  http.get('*/api/ia/recent-questions', async () => {
    const asked = [...conversations.values()].flatMap((c) => c.messages.filter((m) => m.role === 'user').map((m) => ({ text: m.text, askedAt: m.createdAt })));
    return HttpResponse.json(asked.sort((a, b) => b.askedAt.localeCompare(a.askedAt)).slice(0, 5));
  }),
  http.post('*/api/ia/conversations', async () => {
    const id = `conv-${Date.now()}`;
    const c: IaConversationDetail = { id, title: 'Nova conversa', createdAt: now(), updatedAt: now(), messageCount: 0, messages: [] };
    conversations.set(id, c);
    return HttpResponse.json(summary(c), { status: 201 });
  }),
  http.get('*/api/ia/conversations/:id', async ({ params }) => {
    const c = conversations.get(String(params.id));
    return c ? HttpResponse.json(c) : HttpResponse.json({ statusCode: 404, code: 'NOT_FOUND', message: 'Conversa não encontrada', timestamp: now(), path: '' }, { status: 404 });
  }),
  http.delete('*/api/ia/conversations/:id', async ({ params }) => {
    conversations.delete(String(params.id));
    return new HttpResponse(null, { status: 204 });
  }),
  http.post('*/api/ia/conversations/:id/messages', async ({ params, request }) => {
    const c = conversations.get(String(params.id));
    if (!c) return HttpResponse.json({ statusCode: 404, code: 'NOT_FOUND', message: 'Conversa não encontrada', timestamp: now(), path: '' }, { status: 404 });
    const body = (await request.json()) as { text: string };
    const { text, label } = answerFor(body.text);
    const call = { id: `t-${Date.now()}`, name: 'frota_agora', label, input: {}, ok: true, ms: 380 };
    const messageId = `a-${Date.now()}`;
    const final: IaMessage = { id: messageId, role: 'assistant', text, toolCalls: [call], usage: { input: 1500, output: 90, cacheRead: 2400, cacheWrite: 0 }, error: null, createdAt: now() };
    const title = c.messages.length === 0 ? body.text.trim() : c.title;
    c.title = title;
    c.messages.push({ id: `u-${Date.now()}`, role: 'user', text: body.text, toolCalls: [], usage: null, error: null, createdAt: now() }, final);
    c.messageCount = c.messages.length;
    c.updatedAt = now();
    const events: IaStreamEvent[] = [
      { type: 'start', messageId, conversationId: c.id },
      { type: 'tool', call: { ...call, ms: 0 }, phase: 'start' },
      { type: 'tool', call, phase: 'end' },
      ...text.match(/.{1,24}/gs)!.map((delta) => ({ type: 'text', delta }) as IaStreamEvent),
      { type: 'done', message: final, title },
    ];
    return new HttpResponse(sse(events), { headers: { 'Content-Type': 'text/event-stream' } });
  }),
  http.get('*/api/ia/readings/day/today', async () => {
    await delay(400);
    return HttpResponse.json({ kind: 'day', key: now().slice(0, 10), summary: '13 carros parados: 4 esperando peça e 7 na fila, o mais antigo há 9,5 h; 3 OS atrasadas. O MKBF de novembro está em 4.043 km, 0,5% abaixo de outubro, com dados até 18/11.', insights: [], generatedAt: now(), usage: null });
  }),
  http.get('*/api/ia/readings/:kind/:key', async () => HttpResponse.json({ statusCode: 404, code: 'NOT_FOUND', message: 'Sem leitura', timestamp: now(), path: '' }, { status: 404 })),
  http.post('*/api/ia/readings/:kind/:key', async ({ params }) => {
    await delay(600);
    return HttpResponse.json({ kind: params.kind, key: params.key, summary: 'Leitura simulada.', insights: [], generatedAt: now(), usage: null });
  }),
];
