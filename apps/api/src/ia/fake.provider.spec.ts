import type Anthropic from '@anthropic-ai/sdk';
import { FakeProvider } from './fake.provider';

const tools: Anthropic.Tool[] = [
  'frota_agora', 'fila', 'os_lista', 'carro', 'raio_x_carro', 'carros_criticos', 'eventos', 'pendencias_do_carro', 'socorros', 'plano_de_hoje', 'falhas_reincidentes', 'carros_em_risco',
  'fichas_manutencao', 'tempo_parado', 'indicador', 'cobertura_dos_dados', 'serie_diaria', 'dia_da_operacao', 'mkbf_cartao', 'quadro_mes', 'indicadores_oficina', 'tempo_de_resposta',
  'preventivas_na_tolerancia', 'preventivas_aderencia', 'preventiva_carro', 'acoes_recomendadas', 'abastecimentos_app', 'consumo_por_dia', 'custo_pecas', 'viagens', 'viagens_perdidas',
  'almoxarifado', 'consumo_pecas', 'equipe_tecnica', 'checklist_diario', 'auditorias', 'componentes', 'laboratorio_pecas', 'pendencias_abertas', 'quadro_daily', 'retrabalho', 'contexto_da_rua',
  'simular_e_se',
].map((name) => ({
  name,
  description: name,
  input_schema: { type: 'object', properties: {} },
}));

const ask = (text: string) => ({ system: [], tools, maxTokens: 100, onText: () => undefined, messages: [{ role: 'user' as const, content: text }] });

describe('FakeProvider', () => {
  const p = new FakeProvider();

  it.each([
    ['Como está o MKBF do mês?', 'mkbf_cartao'],
    ['quem está na fila?', 'fila'],
    ['como está o carro 085?', 'carro'],
    ['consumo diesel deste mês', 'consumo_por_dia'],
    ['quais OS estão atrasadas?', 'os_lista'],
    ['quantas quebras houve ontem?', 'eventos'],
    ['preventivas vencidas', 'preventivas_na_tolerancia'],
    ['quando é a próxima revisão do plano?', 'preventivas_na_tolerancia'],
    ['como está a aderência das preventivas?', 'preventivas_aderencia'],
    ['mostra o burndown de dezembro', 'preventivas_aderencia'],
    ['preventivas planejadas x executadas', 'preventivas_aderencia'],
    ['tempo parado por causa', 'tempo_parado'],
    ['como está a frota agora?', 'frota_agora'],
    ['quantos socorros tivemos em dezembro?', 'socorros'],
    ['quanto gastamos em peças na corretiva?', 'custo_pecas'],
    ['quantos abastecimentos o aplicativo registrou ontem?', 'abastecimentos_app'],
    ['quais carros têm mais risco de quebrar?', 'carros_em_risco'],
    ['quais falhas estão voltando?', 'falhas_reincidentes'],
    ['quantos carros sem checklist hoje?', 'checklist_diario'],
    ['tem técnico de elétrico sem alta tensão?', 'equipe_tecnica'],
    ['até que dia temos dados de km?', 'cobertura_dos_dados'],
    ['Sobre o indicador Socorros (01/12 a 22/12, frota inteira): o que explica esse número?', 'indicador'],
    ['o carro 81759 está com a preventiva em dia?', 'preventiva_carro'],
    ['teve algum evento extraordinário em dezembro para ter tido tantas perdas?', 'contexto_da_rua'],
    ['choveu forte no pico esta semana?', 'contexto_da_rua'],
    ['como estava o trânsito ontem?', 'contexto_da_rua'],
    ['o que aconteceu no dia 16/12?', 'contexto_da_rua'],
    ['E se eu segurar o 81759 para preventiva amanhã?', 'simular_e_se'],
  ])('escolhe a ferramenta pela pergunta: %s → %s', async (q, expected) => {
    const r = await p.turn(ask(q));
    expect(r.stopReason).toBe('tool_use');
    const use = r.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    expect(use?.name).toBe(expected);
  });

  it('depois de simular_e_se, a resposta simulada copia o bloco do sistema e a comparação, sem escrever número', async () => {
    const block = '```simulacao\ntitulo: Simulação · 81759 · a partir de agora, por 7 h\nlegenda: antes → depois\nMKBF do mês | 3.646 a 3.651 km | antes 3.644 km | +2 a +7 km | bom\nbase: Dados atualizados até 20/12.\n```';
    const content = JSON.stringify({ tool: 'simular_e_se', mes: '2026-12', blocoSimulacao: block, comparacaoDepoisDaSaida: { frase: 'Começando às 9h, depois da saída, nenhum carro falta na saída de 26/12.' } });
    const r = await p.turn({
      ...ask('x'),
      messages: [
        { role: 'user', content: 'e se eu segurar o 81759?' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'simular_e_se', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content }] },
      ],
    });
    const text = r.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
    expect(text).toContain(block);
    expect(text).toContain('Começando às 9h, depois da saída, nenhum carro falta na saída de 26/12.');
    expect(text).toMatch(/```passo\n[^`]+\n```/);
    expect(text).not.toContain('```numeros');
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
    expect(use?.input).toEqual({ carro: '085' });
  });

  it('aderência das preventivas de um lote vira entrada { lote }', async () => {
    const r = await p.turn(ask('aderência das preventivas do lote 81'));
    const use = r.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    expect(use?.name).toBe('preventivas_aderencia');
    expect(use?.input).toEqual({ lote: 'E8' });
    const named = await p.turn(ask('aderência das preventivas do lote AR9'));
    expect(named.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')?.input).toEqual({ lote: 'AR9' });
  });

  it('sem a ferramenta de aderência, a pergunta segue para a lista da tolerância', async () => {
    const r = await p.turn({ ...ask('como está a aderência das preventivas?'), tools: tools.filter((t) => t.name !== 'preventivas_aderencia') });
    const use = r.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    expect(use?.name).toBe('preventivas_na_tolerancia');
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
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'frota_agora', input: {} }] },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: JSON.stringify({ tool: 'frota_agora', total: 1234, prontos: 1100, byStatus: [{ status: 'Rodando', count: 900 }, { status: 'Fila', count: 12 }] }),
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

  it('sem números no resultado, a resposta simulada diz isso e NÃO inventa número de exemplo', async () => {
    const r = await p.turn({
      ...ask('x'),
      messages: [
        { role: 'user', content: 'x' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'carro', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'texto livre' }] },
      ],
    });
    const text = r.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
    expect(text).toContain('As consultas não devolveram número para mostrar aqui.');
    expect(text).not.toContain('```numeros');
    expect(text).not.toContain('```serie');
    expect(text).not.toMatch(/644 mil|2\.342 km|exemplo\)/);
  });

  describe('os blocos tabela e grafico da Mesa de análise', () => {
    const TONES = ['bom', 'ruim', 'atraso', 'espera', 'peca', 'execucao'];
    /** Primeiro número da célula no padrão brasileiro, como a tela lê. */
    const brNumber = (cell: string) => {
      const m = cell.match(/[-−+]?\d{1,3}(?:\.\d{3})+(?:,\d+)?|[-−+]?\d+(?:,\d+)?/);
      return m ? Number(m[0].replace(/\./g, '').replace(',', '.').replace('−', '-')) : Number.NaN;
    };
    const blocks = (text: string, name: string) => [...text.matchAll(new RegExp('```' + name + '\\n([\\s\\S]*?)\\n```', 'g'))].map((m) => (m[1] as string).split('\n'));
    const header = (lines: string[], key: string) => lines.find((l) => !l.includes('|') && l.startsWith(`${key}: `))?.slice(key.length + 2);

    /** O leitor da tabela pelo contrato: título, colunas "Nome" ou "Nome:tipo", linhas com células separadas por "|", nota. */
    function readTable(lines: string[]) {
      const columns = (lines.find((l) => l.startsWith('colunas: ')) ?? '').slice('colunas: '.length).split('|').map((c) => {
        const [name = '', type = ''] = c.trim().split(':');
        return { name: name.trim(), type: type.trim() };
      });
      const rows = lines.filter((l) => l.includes('|') && !l.startsWith('colunas: ')).map((l) => l.split('|').map((c) => c.trim()));
      return { title: header(lines, 'titulo'), note: header(lines, 'nota'), columns, rows };
    }

    /** O leitor do gráfico pelo contrato: cabeçalhos sem barra vertical e pontos "rótulo | valor". */
    function readChart(lines: string[]) {
      const points = lines.filter((l) => l.includes('|')).map((l) => l.split('|').map((c) => c.trim()));
      return { title: header(lines, 'titulo'), type: header(lines, 'tipo'), unit: header(lines, 'unidade'), goal: header(lines, 'meta'), series: header(lines, 'serie'), note: header(lines, 'nota'), points };
    }

    /** A regra de toda tabela do contrato. */
    function expectTable(t: ReturnType<typeof readTable>) {
      expect(t.title).toBeTruthy();
      expect((t.title as string).length).toBeLessThanOrEqual(32);
      expect(t.columns.length).toBeGreaterThanOrEqual(2);
      expect(t.columns.length).toBeLessThanOrEqual(8);
      for (const c of t.columns) {
        expect(c.name).not.toBe('');
        expect(['', 'num', 'carro', 'selo']).toContain(c.type);
      }
      expect(t.rows.length).toBeLessThanOrEqual(200);
      for (const row of t.rows) {
        // Linha com número de células diferente do de colunas é descartada pela tela.
        expect(row).toHaveLength(t.columns.length);
        row.forEach((cell, i) => {
          expect(cell).not.toBe('');
          const type = t.columns[i]!.type;
          const [main = '', under] = cell.split(' ~ ');
          if (main === '—') return;
          if (type === 'num') expect(Number.isFinite(brNumber(main))).toBe(true);
          if (type === 'carro') expect(main).toMatch(/^\d{2,5}$/);
          if (type === 'selo') {
            expect(main.length).toBeLessThanOrEqual(15);
            expect(TONES).toContain(under);
          }
        });
      }
    }

    const answer = async (question: string, tool: string, payload: Record<string, unknown>) => {
      const r = await p.turn({
        ...ask('x'),
        // Sem esperar o texto sair aos pedaços: a resposta inteira vem no conteúdo.
        signal: AbortSignal.abort(),
        messages: [
          { role: 'user', content: question },
          { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: tool, input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: JSON.stringify({ tool, ...payload }) }] },
        ],
      });
      return r.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
    };

    const cars = [
      { carro: '81759', modelo: 'Millennium V', tecnologia: 'Diesel', quebras: 9, mkbfKm: 491, falhaMaisRepetida: 'Sistema de arrefecimento', situacao: 'Vencida' },
      { carro: '80412', modelo: 'Torino', tecnologia: 'Diesel', quebras: 8, mkbfKm: 623.4, falhaMaisRepetida: 'Compressor de ar | válvula ~ dreno', situacao: 'Aguardando peça' },
      { carro: '81318', modelo: 'eMillennium', tecnologia: 'Elétrico', quebras: 6, mkbfKm: 913, falhaMaisRepetida: 'Carregador de bordo', situacao: 'Na tolerância' },
      { carro: '80015', modelo: 'Torino', tecnologia: 'Diesel', quebras: 5, mkbfKm: 1234.5, falhaMaisRepetida: null, situacao: 'Em serviço' },
      { carro: '81760', modelo: 'Millennium V', tecnologia: 'Diesel', quebras: 4, mkbfKm: 2101, falhaMaisRepetida: 'Porta', situacao: 'Em dia' },
    ];

    it.each([
      ['Como ficou a disponibilidade ao longo do mês?', 'serie_diaria'],
      ['Como ficou a operação ao longo do mês?', 'serie_diaria'],
      ['Quais carros mais quebraram?', 'eventos'],
    ])('as perguntas da Mesa escolhem a consulta: %s → %s', async (q, expected) => {
      const r = await p.turn(ask(q));
      expect(r.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')?.name).toBe(expected);
    });

    it('"quais carros": a lista da consulta vira o bloco tabela do contrato, no lugar das barras', async () => {
      const text = await answer('Quais carros mais quebraram?', 'eventos', { total: 32, quebras: 30, carros: { itens: cars } });
      expect(blocks(text, 'tabela')).toHaveLength(1);
      expect(text).not.toContain('```barras');
      expect(text).not.toContain('```grafico');
      const t = readTable(blocks(text, 'tabela')[0]!);
      expectTable(t);
      expect(t.title).toBe('Carros');
      expect(t.columns).toEqual([
        { name: 'Carro', type: 'carro' },
        { name: 'Quebras', type: 'num' },
        { name: 'MKBF km', type: 'num' },
        { name: 'Falha mais repetida', type: '' },
        { name: 'Situacao', type: 'selo' },
      ]);
      // Os números são os da consulta, no padrão brasileiro; modelo e tecnologia vão na linha de apoio do carro.
      expect(t.rows).toEqual([
        ['81759 ~ Millennium V · Diesel', '9', '491 km', 'Sistema de arrefecimento', 'Vencida ~ atraso'],
        ['80412 ~ Torino · Diesel', '8', '623,4 km', 'Compressor de ar válvula dreno', 'Aguardando peça ~ peca'],
        ['81318 ~ eMillennium · Elétrico', '6', '913 km', 'Carregador de bordo', 'Na tolerância ~ espera'],
        ['80015 ~ Torino · Diesel', '5', '1.234,5 km', '—', 'Em serviço ~ execucao'],
        ['81760 ~ Millennium V · Diesel', '4', '2.101 km', 'Porta', 'Em dia ~ bom'],
      ]);
      expect(t.rows.map((r) => brNumber(r[2]!))).toEqual([491, 623.4, 913, 1234.5, 2101]);
      expect(t.note).toBeTruthy();
      // O resto da resposta segue o contrato de sempre.
      expect(text).toContain('```numeros\ntotal | 32\nquebras | 30\n```');
      expect(text).toMatch(/```perguntas\n[^\n]+\n[^\n]+\n```$/);
    });

    it('tabela longa: 60 linhas, todas inteiras, e a nota diz quantas ficaram de fora', async () => {
      const many = Array.from({ length: 70 }, (_, i) => ({ carro: String(81100 + i), pacote: 'Revisão 20.000 km', kmAlemDoLimite: 1200 + i * 37, faixa: 'Vencida' }));
      const text = await answer('Quais preventivas estão vencidas?', 'preventivas_na_tolerancia', { total: 70, carros: many });
      const t = readTable(blocks(text, 'tabela')[0]!);
      expectTable(t);
      expect(t.rows).toHaveLength(60);
      expect(t.rows[0]).toEqual(['81100', 'Revisão 20.000 km', '1.200 km', 'Vencida ~ atraso']);
      expect(t.rows[59]![0]).toBe('81159');
      expect(t.note).toBe('Mostrando 60 de 70.');
    });

    it('lista com menos de 4 registros não vira tabela', async () => {
      const text = await answer('Quais carros mais quebraram?', 'eventos', { total: 3, quebras: 3, carros: cars.slice(0, 3) });
      expect(text).not.toContain('```tabela');
    });

    const days = Array.from({ length: 20 }, (_, i) => [`2026-12-${String(i + 1).padStart(2, '0')}`, 'seg', 10 + i, 90_000 + i * 1000, i === 7 ? null : 92.5 + i / 10]);
    const daily = { colunas: ['dia', 'diaDaSemana', 'quebras', 'km', 'disponibilidadePct'], linhas: days };

    it('"ao longo do mês": a série da consulta vira o bloco grafico do contrato, com a coluna que a pergunta cita', async () => {
      const text = await answer('Como ficou a disponibilidade ao longo do mês?', 'serie_diaria', daily);
      expect(blocks(text, 'grafico')).toHaveLength(1);
      expect(text).not.toContain('```tabela');
      expect(text).not.toContain('```barras');
      const lines = blocks(text, 'grafico')[0]!;
      const c = readChart(lines);
      expect(c.title).toBe('Disponibilidade por dia');
      expect((c.title as string).length).toBeLessThanOrEqual(32);
      expect(c.type).toBe('linha');
      expect(c.unit).toBe('%');
      expect(c.series).toBe('Disponibilidade');
      // Meta só quando a consulta devolve: a resposta simulada não inventa.
      expect(c.goal).toBeUndefined();
      // Dia sem dado fica sem ponto, nunca zero.
      expect(c.points).toHaveLength(19);
      expect(c.points.some(([label]) => label === '08/12')).toBe(false);
      expect(c.points[0]).toEqual(['01/12', '92,5']);
      expect(c.points[18]).toEqual(['20/12', '94,4']);
      for (const point of c.points) {
        expect(point).toHaveLength(2);
        expect(point[0]).toMatch(/^\d{2}\/\d{2}$/);
        expect(Number.isFinite(brNumber(point[1]!))).toBe(true);
      }
      // Só cabeçalhos do contrato e pontos: nada fora do formato.
      for (const l of lines) expect(l).toMatch(/^(?:titulo|tipo|unidade|meta|serie|nota): .+$|^[^|]+ \| [^|]+$/);
    });

    it('contagem por dia sai em barras, sem unidade', async () => {
      const c = readChart(blocks(await answer('Como ficou a operação ao longo do mês?', 'serie_diaria', daily), 'grafico')[0]!);
      expect(c.title).toBe('Quebras por dia');
      expect(c.type).toBe('barras');
      expect(c.unit).toBeUndefined();
      expect(c.points).toHaveLength(20);
      expect(c.points[19]).toEqual(['20/12', '29']);
    });

    it('série com menos de 6 pontos não vira gráfico', async () => {
      const text = await answer('Como ficou a disponibilidade ao longo do mês?', 'serie_diaria', { ...daily, linhas: days.slice(0, 5) });
      expect(text).not.toContain('```grafico');
    });

    it('no máximo 120 pontos, os mais recentes', async () => {
      const long = Array.from({ length: 150 }, (_, i) => ({ dia: new Date(Date.UTC(2026, 6, 1 + i)).toISOString().slice(0, 10), quebras: i }));
      const c = readChart(blocks(await answer('Evolução das quebras', 'serie_diaria', { dias: long }), 'grafico')[0]!);
      expect(c.points).toHaveLength(120);
      expect(c.points[119]![1]).toBe('149');
    });
  });

  it('a leitura do mês devolve JSON com resumo e os itens de regra do prompt', async () => {
    const insights = [{ kind: 'mkbf', tone: 'info', date: null, title: 'MKBF 3.000 km', text: 'ok' }];
    const r = await p.complete({ system: 's', maxTokens: 100, prompt: `antes <dados>${JSON.stringify({ month: '2026-11', insights })}</dados> depois` });
    const parsed = JSON.parse(r.text) as { summary: string; insights: unknown[] };
    expect(parsed.summary).toContain('2026-11');
    expect(parsed.insights).toEqual(insights);
  });

  const card = { kind: 'mkbf', indicator: 'MKBF', value: 4000, previous: 3800, higherIsBetter: true, neverHadData: false, fellBack: false, used: { from: '2026-12-01', to: '2026-12-10' } };
  const burndown = { kind: 'preventiveBurndown', mes: '2026-12', fechado: false, aderenciaAteHoje: 62.5, meta: 90, situacaoDaMeta: 'abaixo da meta', planejadas: 40, executadas: 18, atrasadas: 9, herdadas: { total: 5, feitas: 2, emAberto: 3 } };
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
    const s = await dayPhrase({ ...day, preventivas: { mes: '2026-12', aderenciaAteHoje: 62.5, meta: 90, situacaoDaMeta: 'abaixo da meta', atrasadas: 9, herdadasEmAberto: 3, proximos7dias: 6 } });
    expect(s).toBe('Leitura de teste: 180 de 200 carros prontos. Preventivas do mês com aderência de 62,5% (meta 90%) e 9 atrasadas.');
    expect(s.length).toBeLessThanOrEqual(360);
  });

  it('a frase do dia não força as preventivas: na meta e sem vencidas (ou sem o dado), ficam de fora', async () => {
    const onGoal = await dayPhrase({ ...day, preventivas: { mes: '2026-12', aderenciaAteHoje: 100, meta: 90, situacaoDaMeta: 'na meta', atrasadas: 0, herdadasEmAberto: 0, proximos7dias: 2 } });
    expect(onGoal).toBe('Leitura de teste: 180 de 200 carros prontos.');
    expect(await dayPhrase(day)).toBe(onGoal);
  });
});

/**
 * O roteiro do provedor simulado contra as ferramentas DE VERDADE: toda entrada que o pickTool
 * monta tem de passar na validação da ferramenta registrada. Com ferramentas de esquema vazio (o
 * teste acima), um parâmetro com nome ou valor antigo passava sem ninguém ver.
 */
describe('pickTool contra as ferramentas registradas', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { IaToolsService } = require('./ia-tools.service') as typeof import('./ia-tools.service');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { pickTool } = require('./fake.provider') as typeof import('./fake.provider');
  const none = {} as never;
  const svc = new IaToolsService(none, none, none, none, none, none, none, none, none, none, none);
  const QUESTIONS = [
    'Como está o MKBF do mês?', 'quem está na fila?', 'como está o carro 81759?', 'consumo diesel deste mês', 'consumo dos elétricos', 'quais OS estão atrasadas?', 'quantas quebras houve ontem?',
    'preventivas vencidas', 'como está a aderência das preventivas do lote 81?', 'a preventiva do carro 80013 está em dia?', 'quanto gastamos em peças?', 'como está o estoque?', 'qual o plano de hoje?',
    'falhas reincidentes do carro 81759', 'carros em risco', 'carros críticos', 'raio-x do carro 81759', 'checklist de hoje', 'auditorias 5S', 'laboratório de peças', 'componentes além da vida útil',
    'equipe técnica', 'retrabalho do mês', 'quadro da daily', 'tempo de resposta dos times', 'pendências do sininho', 'tempo parado em dezembro', 'socorros de dezembro', 'viagens perdidas em novembro',
    'viagens por linha', 'fichas do carro 81759', 'SLA de triagem', 'operação dia a dia', 'quadro do mês', 'disponibilidade', 'choveu em dezembro?', 'até que dia temos dados?',
    'Sobre o indicador MKBF (01/12 a 22/12, frota inteira)', 'abastecimentos na bomba', 'o que vai faltar de peça?', 'o que eu faço agora?', 'diagnóstico de motor sem força', 'defeitos constatados no mês',
    'quem mais tirou da disponibilidade? impacto', 'MKBF por lote', 'dia aberto de hoje', 'a frota em 2026 rodou 500 km',
    'e se eu segurar o 81759 para preventiva?',
  ];

  it.each(QUESTIONS)('%s', (q) => {
    const chosen = pickTool(q, svc.definitions);
    expect(chosen).not.toBeNull();
    const tool = svc.find(chosen!.name);
    expect(tool).toBeDefined();
    const parsed = tool!.schema.safeParse(chosen!.input);
    expect({ tool: chosen!.name, input: chosen!.input, issues: parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) }).toEqual({ tool: chosen!.name, input: chosen!.input, issues: [] });
  });

  it('número solto não vira carro: "2026" e "500 km" não são prefixo do CCO', () => {
    expect(pickTool('a frota em 2026 rodou 500 km', svc.definitions)?.input).not.toHaveProperty('carro');
    expect(pickTool('eventos do 81759', svc.definitions)?.input).toMatchObject({ carro: '81759' });
  });

  it('o roteiro alcança as ferramentas que antes nunca eram escolhidas', () => {
    const reached = new Set(QUESTIONS.map((q) => pickTool(q, svc.definitions)?.name));
    for (const name of ['diagnostico_falha', 'defeitos_constatados', 'impacto_disponibilidade', 'dia_da_operacao', 'ranking_grupos']) expect(reached).toContain(name);
  });
});
