import type Anthropic from '@anthropic-ai/sdk';
import { FakeProvider } from './fake.provider';

const tools: Anthropic.Tool[] = ['frota_resumo', 'carro', 'quadro_mes', 'mkbf', 'indicadores_oficina', 'consumo_frota', 'consumo_carro', 'fila', 'os_lista', 'eventos', 'preventivas', 'aderencia_preventivas', 'contexto_da_rua'].map((name) => ({
  name,
  description: name,
  input_schema: { type: 'object', properties: {} },
}));

const ask = (text: string) => ({ system: [], tools, maxTokens: 100, onText: () => undefined, messages: [{ role: 'user' as const, content: text }] });

describe('FakeProvider', () => {
  const p = new FakeProvider();

  it.each([
    ['Como está o MKBF do mês?', 'quadro_mes'],
    ['quem está na fila?', 'fila'],
    ['como está o carro 085?', 'carro'],
    ['consumo diesel deste mês', 'consumo_frota'],
    ['quais OS estão atrasadas?', 'os_lista'],
    ['quantas quebras houve ontem?', 'eventos'],
    ['preventivas vencidas', 'preventivas'],
    ['quando é a próxima revisão do plano?', 'preventivas'],
    ['como está a aderência das preventivas?', 'aderencia_preventivas'],
    ['mostra o burndown de dezembro', 'aderencia_preventivas'],
    ['preventivas planejadas x executadas', 'aderencia_preventivas'],
    ['tempo parado por causa', 'indicadores_oficina'],
    ['como está a frota agora?', 'frota_resumo'],
    ['teve algum evento extraordinário em dezembro para ter tido tantas perdas?', 'contexto_da_rua'],
    ['choveu forte no pico esta semana?', 'contexto_da_rua'],
    ['como estava o trânsito ontem?', 'contexto_da_rua'],
    ['o que aconteceu no dia 16/12?', 'contexto_da_rua'],
  ])('escolhe a ferramenta pela pergunta: %s → %s', async (q, expected) => {
    const r = await p.turn(ask(q));
    expect(r.stopReason).toBe('tool_use');
    const use = r.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    expect(use?.name).toBe(expected);
  });

  it('depois de contexto_da_rua, a resposta simulada diz o que foi medido e nunca nega chuva nem trânsito', async () => {
    const content = JSON.stringify({
      tool: 'contexto_da_rua',
      periodo: { de: '2026-12-01', ate: '2026-12-21' },
      cobertura: { chuva: { ate: '2026-12-13' }, transito: { ate: '2026-12-21' }, aviso: 'Sem chuva gravada em 8 de 21 dias (14/12 a 21/12); a medição gravada vai até 13/12. Esses dias não foram medidos: não é zero.' },
      resumo: { dias: 21, diasComChuvaMedida: 13, diasComTransitoMedido: 21, diasAtipicos: [{ dia: '2026-12-09', semana: 'qua', motivos: ['chuva forte no pico: 8,1 mm (manhã 0 mm, tarde 8,1 mm)'] }] },
    });
    const r = await p.turn({
      ...ask('x'),
      messages: [
        { role: 'user', content: 'teve evento extraordinário?' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'contexto_da_rua', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content }] },
      ],
    });
    const text = r.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
    expect(text).toContain('O sistema mede a chuva na região da garagem e a lentidão do trânsito da CET');
    expect(text).toContain('13 de 21 dias têm chuva medida');
    expect(text).toContain('09/12 (chuva forte no pico: 8,1 mm');
    expect(text).toContain('a medição gravada vai até 13/12');
    expect(text).toContain('Greve, paralisação, obra e manifestação o sistema não registra.');
    expect(text).not.toMatch(/(chuva|trânsito)[^.]*o sistema não registra/i);
  });

  it('consulta da rua que veio com a pergunta: responde dela, sem consultar de novo', async () => {
    const content = JSON.stringify({ tool: 'contexto_da_rua', cobertura: { chuva: { ate: '2026-12-21' }, transito: { ate: '2026-12-22' }, aviso: null }, resumo: { dias: 22, diasComChuvaMedida: 21, diasComTransitoMedido: 22, diasAtipicos: [] , semDiaAtipico: 'Nenhum dia atípico.' } });
    const r = await p.turn(ask(`teve evento extraordinário em dezembro?\n\n[Consulta feita pelo sistema antes da resposta, por regra: contexto_da_rua {}.]\n<contexto_da_rua>${content}</contexto_da_rua>`));
    expect(r.stopReason).toBe('end_turn');
    const text = r.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
    expect(text).toContain('21 de 22 dias têm chuva medida');
    expect(text).toContain('chuva gravada até 21/12');
    expect(text).not.toMatch(/(chuva|trânsito)[^.]*o sistema não registra/i);
  });

  it('o carro 085 vira entrada { code: "085" }', async () => {
    const r = await p.turn(ask('como está o carro 085?'));
    const use = r.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    expect(use?.input).toEqual({ code: '085' });
  });

  it('aderência das preventivas de um lote vira entrada { lote }', async () => {
    const r = await p.turn(ask('aderência das preventivas do lote 81'));
    const use = r.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    expect(use?.name).toBe('aderencia_preventivas');
    expect(use?.input).toEqual({ lote: '81' });
    const named = await p.turn(ask('aderência das preventivas do lote AR9'));
    expect(named.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')?.input).toEqual({ lote: '80' });
  });

  it('sem a ferramenta de aderência, a pergunta segue para preventivas', async () => {
    const r = await p.turn({ ...ask('como está a aderência das preventivas?'), tools: tools.filter((t) => t.name !== 'aderencia_preventivas') });
    const use = r.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    expect(use?.name).toBe('preventivas');
  });

  it('depois do resultado, redige texto em streaming e encerra', async () => {
    let streamed = '';
    const r = await p.turn({
      ...ask('x'),
      onText: (d) => {
        streamed += d;
      },
      messages: [
        { role: 'user', content: 'quem está na fila?' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'fila', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: JSON.stringify({ tool: 'fila', waiting: 3, queue: [1, 2, 3] }) }] },
      ],
    });
    expect(r.stopReason).toBe('end_turn');
    const text = r.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
    expect(text).toBe(streamed);
    expect(text).toContain('fila');
    expect(text).toContain('waiting = 3');
  });

  it('a resposta simulada segue o contrato dos blocos do painel', async () => {
    const r = await p.turn({
      ...ask('x'),
      messages: [
        { role: 'user', content: 'como está a frota agora?' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'frota_resumo', input: {} }] },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: JSON.stringify({ tool: 'frota_resumo', total: 1234, prontos: 1100, byStatus: [{ status: 'Rodando', count: 900 }, { status: 'Fila', count: 12 }] }),
            },
          ],
        },
      ],
    });
    const text = r.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
    expect(text).toMatch(/^Resposta simulada/);
    expect(text).toContain('```numeros\ntotal | 1.234\nprontos | 1.100\n```');
    expect(text).toContain('```barras\ntitulo: O que as consultas devolveram\nRodando | 900\nFila | 12\n```');
    expect(text).toMatch(/```passo\n[^\n]+\n```/);
    expect(text).toMatch(/```perguntas\n[^\n]+\n[^\n]+\n```$/);
  });

  it('sem números no resultado, a resposta simulada usa exemplos com série', async () => {
    const r = await p.turn({
      ...ask('x'),
      messages: [
        { role: 'user', content: 'x' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'carro', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'texto livre' }] },
      ],
    });
    const text = r.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
    expect(text).toContain('```numeros\nKm rodados | 644 mil | −3% | neutro');
    expect(text).toContain('```serie\n');
    expect(text).toContain('meta: 4000');
  });

  it('a leitura do mês devolve JSON com resumo e os itens de regra do prompt', async () => {
    const insights = [{ kind: 'mkbf', tone: 'info', date: null, title: 'MKBF 3.000 km', text: 'ok' }];
    const r = await p.complete({ system: 's', maxTokens: 100, prompt: `antes <dados>${JSON.stringify({ month: '2026-11', insights })}</dados> depois` });
    const parsed = JSON.parse(r.text) as { summary: string; insights: unknown[] };
    expect(parsed.summary).toContain('2026-11');
    expect(parsed.insights).toEqual(insights);
  });

  const card = { kind: 'mkbf', indicator: 'MKBF', value: 4000, previous: 3800, higherIsBetter: true, neverHadData: false, fellBack: false, used: { from: '2026-12-01', to: '2026-12-10' } };
  const burndown = { kind: 'preventiveBurndown', mes: '2026-12', fechado: false, aderenciaAteHoje: 62.5, meta: 90, situacaoDaMeta: 'abaixo da meta', planejadas: 40, executadas: 18, vencidas: 9, herdadas: { total: 5, feitas: 2, emAberto: 3 } };
  const indicators = async (cards: unknown[]) => {
    const r = await p.complete({ system: 's', maxTokens: 100, prompt: `regras <indicadores>${JSON.stringify(cards)}</indicadores>` });
    return JSON.parse(r.text) as { summary: string; items: { kind: string; tone: string; title: string; text: string }[] };
  };

  it('a leitura dos indicadores corta a explicação do nome: título e texto cabem no formato', async () => {
    const long = { ...card, kind: 'availability', indicator: 'Disponibilidade operacional (horas disponíveis ÷ horas da janela de operação, 4h à 1h; estimada pela operação e pelas fichas até a oficina liberar as OS no sistema)', value: 93.4, previous: 92.1 };
    const parsed = await indicators([long]);
    expect(parsed.items[0]!.title).toBe('Disponibilidade operacional: 93,4');
    expect(parsed.items[0]!.text.startsWith('Disponibilidade operacional em 93,4, ')).toBe(true);
  });

  it('a leitura dos indicadores escreve o item das preventivas a partir dos fatos do burndown', async () => {
    const parsed = await indicators([card, burndown]);
    expect(parsed.items.map((i) => i.kind)).toEqual(['mkbf', 'preventiveBurndown']);
    const pb = parsed.items[1]!;
    expect(pb.tone).toBe('bad');
    expect(pb.title).toBe('Preventivas: aderência 62,5% até hoje (meta 90%)');
    expect(pb.text).toContain('18 de 40');
    expect(pb.text).toContain('9 atrasadas');
    expect(pb.text).toContain('3 herdadas em aberto');
    expect(pb.text).not.toContain('undefined');
    expect(parsed.summary).toContain('2 cartões');
  });

  it('só o burndown na tela também rende leitura; mês fechado não diz "até hoje"', async () => {
    const parsed = await indicators([{ ...burndown, fechado: true, aderenciaAteHoje: undefined, aderencia: 92.1, situacaoDaMeta: 'na meta' }]);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]).toMatchObject({ kind: 'preventiveBurndown', tone: 'good', title: 'Preventivas: aderência 92,1% (meta 90%)' });
  });

  it('burndown com recorte: o título diz de que lote ou pacote é o número', async () => {
    const title = async (recorte: { lote: string | null; pacote: string | null }) => (await indicators([{ ...burndown, recorte }])).items[0]!.title;
    expect(await title({ lote: '81', pacote: null })).toBe('Preventivas (lote 81): aderência 62,5% até hoje (meta 90%)');
    expect(await title({ lote: null, pacote: 'Revisão A' })).toBe('Preventivas (Revisão A): aderência 62,5% até hoje (meta 90%)');
    expect(await title({ lote: '80', pacote: 'Revisão A' })).toBe('Preventivas (lote 80, Revisão A): aderência 62,5% até hoje (meta 90%)');
  });

  const day = { now: '2026-12-10T12:00:00.000Z', weekday: 'quinta-feira', hour: 9, fleet: { total: 200, ready: 180 } };
  const dayPhrase = async (data: unknown) => (JSON.parse((await p.complete({ system: 's', maxTokens: 100, prompt: `regras <dados>${JSON.stringify(data)}</dados>` })).text) as { summary: string }).summary;

  it('a frase do dia cita as preventivas quando estão abaixo da meta ou com janela vencida', async () => {
    const s = await dayPhrase({ ...day, preventivas: { mes: '2026-12', aderenciaAteHoje: 62.5, meta: 90, situacaoDaMeta: 'abaixo da meta', vencidas: 9, herdadasEmAberto: 3, proximos7dias: 6 } });
    expect(s).toBe('Leitura de teste: 180 de 200 carros prontos. Preventivas do mês com aderência de 62,5% (meta 90%) e 9 atrasadas.');
    expect(s.length).toBeLessThanOrEqual(360);
  });

  it('a frase do dia não força as preventivas: na meta e sem vencidas (ou sem o dado), ficam de fora', async () => {
    const onGoal = await dayPhrase({ ...day, preventivas: { mes: '2026-12', aderenciaAteHoje: 100, meta: 90, situacaoDaMeta: 'na meta', vencidas: 0, herdadasEmAberto: 0, proximos7dias: 2 } });
    expect(onGoal).toBe('Leitura de teste: 180 de 200 carros prontos.');
    expect(await dayPhrase(day)).toBe(onGoal);
  });
});
