import { WHATSAPP_TEXT_LIMIT, answerToWhatsappText, formatAnswerForWhatsapp, mesaFooter, parseBrNumber, proseToWhatsapp, splitForWhatsapp } from './whatsapp-format';

const F = '```';
const WEB = 'https://pcm.exemplo.com.br';
const one = (answer: string, webUrl: string | null = WEB) => answerToWhatsappText(answer, { webUrl });

describe('Resposta da ia.Transppass em texto de WhatsApp', () => {
  describe('texto fora dos blocos', () => {
    it('negrito de dois asteriscos vira um só, e o texto segue em parágrafos curtos', () => {
      expect(one('MKBF de dezembro: **3.888 km**, de 01/12 a 20/12.\n\nDados atualizados até 20/12.')).toBe('MKBF de dezembro: *3.888 km*, de 01/12 a 20/12.\n\nDados atualizados até 20/12.');
    });

    it('título de markdown vira negrito, link vira texto com o endereço e marcador vira hífen', () => {
      expect(proseToWhatsapp('## Resumo\n* item um\n• item dois\nVeja [a tela](https://x.y/z).')).toBe('*Resumo*\n- item um\n- item dois\nVeja a tela: https://x.y/z.');
    });

    it('asteriscos duplos sem par e crases soltas não chegam à pessoa', () => {
      expect(proseToWhatsapp('Valor **aberto e `código`')).toBe('Valor aberto e código');
    });

    it('resposta sem bloco não ganha a frase da Mesa de análise', () => {
      expect(one('Sem dados para este período. Dados atualizados até 20/12.')).toBe('Sem dados para este período. Dados atualizados até 20/12.');
    });
  });

  describe('numeros', () => {
    it('uma linha por número, com a variação entre parênteses e sem o tom', () => {
      const out = one(`Quebras subiram.\n\n${F}numeros\nQuebras | 275 | +61% | ruim\nMKBF | 3.888 km | −12% | ruim\nKm rodados | 1.366.513\n${F}`);
      expect(out).toBe('Quebras subiram.\n\nQuebras: *275* (+61%)\nMKBF: *3.888 km* (−12%)\nKm rodados: *1.366.513*');
    });
  });

  describe('barras', () => {
    it('título em negrito e uma linha por item, com o anterior e a variação', () => {
      const out = one(`${F}barras\ntitulo: Quebras por sistema\nlegenda: dezembro x novembro\nAr-condicionado | 58 | 21 | +176% | ruim\nFreios | 12 | 14 | −14% | bom\nPortas | 9\n${F}`);
      expect(out).toBe('*Quebras por sistema*\n- Ar-condicionado: *58* (antes 21, +176%)\n- Freios: *12* (antes 14, −14%)\n- Portas: *9*');
    });
  });

  describe('simulacao', () => {
    it('os quatro números antes × depois e a base da conta', () => {
      const out = one(
        `${F}simulacao\ntitulo: Segurar 3 carros amanhã\nlegenda: depois x antes\nDisponibilidade | 90,2% | antes 91,5% · meta 93% | −1,3 p.p. | ruim\nCarros na saída | 412 | antes 415 | −3 carros | ruim\nbase: média dos últimos 30 dias\n${F}`,
      );
      expect(out).toBe('*Segurar 3 carros amanhã*\n- Disponibilidade: *90,2%* (antes 91,5% · meta 93%, −1,3 p.p.)\n- Carros na saída: *412* (antes 415, −3 carros)\nBase: média dos últimos 30 dias');
    });
  });

  describe('grafico e serie', () => {
    const chart = `${F}grafico\ntitulo: Disponibilidade e meta\ntipo: linha\nunidade: %\nmeta: 93\nserie: Frota\n01/12 | 93,4\n02/12 | 92,9\n03/12 | 90,1\n04/12 | 94,8\n05/12 | 93,0\n06/12 | 92,2\nnota: Dia 06/12 parcial.\n${F}`;

    it('gráfico: título com a série, o período, o último valor, o menor, o maior e a meta, com a unidade', () => {
      expect(one(`Disponibilidade em **92,7%** na média.\n\n${chart}`)).toBe(
        [
          'Disponibilidade em *92,7%* na média.',
          '',
          '*Disponibilidade e meta · Frota*',
          'De 01/12 a 06/12',
          'Último: *92,2%* (06/12)',
          'Menor: 90,1% (03/12)',
          'Maior: 94,8% (04/12)',
          'Meta: 93%',
          'Dia 06/12 parcial.',
          '',
          `Gráfico completo na Mesa de análise: ${WEB}/mesa-de-analise`,
        ].join('\n'),
      );
    });

    it('série curta: o mesmo resumo, sem a frase da Mesa (a série não abre no quadro)', () => {
      const out = one(`${F}serie\ntitulo: MKBF por mês\nmeta: 5.000\nout | 4.210\nnov | 3.791\ndez | 3.888\n${F}`);
      expect(out).toBe('*MKBF por mês*\nDe out a dez\nÚltimo: *3.888* (dez)\nMenor: 3.791 (nov)\nMaior: 4.210 (out)\nMeta: 5.000');
    });

    it('unidade em km e em reais; valores com milhar comparados como número', () => {
      const km = one(`${F}grafico\ntitulo: MKBF\nunidade: km\n01/12 | 3.900\n02/12 | 12.100\n03/12 | 990\n${F}`, null);
      expect(km).toContain('Último: *990 km* (03/12)');
      expect(km).toContain('Menor: 990 km (03/12)');
      expect(km).toContain('Maior: 12.100 km (02/12)');
      expect(one(`${F}grafico\ntitulo: Custo\nunidade: R$\njan | 1.200,50\nfev | 900\n${F}`, null)).toContain('Último: *R$ 900* (fev)');
    });

    it('ponto sem número não entra (dia sem dado nunca vira zero) e um ponto só mostra apenas o último', () => {
      const out = one(`${F}grafico\ntitulo: Quebras\n01/12 | —\n02/12 | 7\n${F}`, null);
      expect(out).toBe('*Quebras*\nÚltimo: *7* (02/12)\n\nGráfico completo na Mesa de análise, no sistema.');
    });
  });

  describe('tabela', () => {
    const rows = Array.from({ length: 14 }, (_, i) => `817${String(i).padStart(2, '0')} ~ Millennium V · Diesel | ${20 - i} | ${400 + i} km ~ meta 5.000 km | Arrefecimento | Vencida ~ atraso`);
    const table = `${F}tabela\ntitulo: Carros que derrubaram o MKBF\ncolunas: Carro:carro | Quebras:num | MKBF do carro:num | Falha mais repetida | Preventiva:selo\n${rows.join('\n')}\nnota: Mostrando 14 de 42.\n${F}`;

    it('título, cabeçalho das colunas, 10 linhas compactas, o aviso de corte com o total da nota e o link da Mesa', () => {
      const out = one(`Os 42 carros abaixo concentram as quebras.\n\n${table}`);
      const lines = out.split('\n');
      expect(lines[0]).toBe('Os 42 carros abaixo concentram as quebras.');
      expect(lines[2]).toBe('*Carros que derrubaram o MKBF*');
      expect(lines[3]).toBe('_Carro · Quebras · MKBF do carro · Falha mais repetida · Preventiva_');
      expect(lines[4]).toBe('*81700* (Millennium V · Diesel) · 20 · 400 km (meta 5.000 km) · Arrefecimento · Vencida');
      expect(lines.filter((l) => l.startsWith('*817'))).toHaveLength(10);
      expect(out).toContain('Mostrando 10 de 42.');
      expect(out).not.toContain('Mostrando 14 de 42');
      expect(lines[lines.length - 1]).toBe(`Tabela completa na Mesa de análise: ${WEB}/mesa-de-analise`);
      // O tom do selo (a cor) e as marcas do formato não vão para a pessoa.
      expect(out).not.toMatch(/atraso|~|\|/);
    });

    it('tabela que cabe inteira não ganha "Mostrando", e a nota fica', () => {
      const out = one(`${F}tabela\ntitulo: Peças no ponto de pedido\ncolunas: Peça | Saldo:num | Situação:selo\nFiltro de ar | 2 | Pedir ~ peca\nLona de freio | 0 | Zerada ~ ruim\nnota: Saldo de hoje às 10h.\n${F}`);
      expect(out).toBe(
        `*Peças no ponto de pedido*\n_Peça · Saldo · Situação_\n*Filtro de ar* · 2 · Pedir\n*Lona de freio* · 0 · Zerada\nSaldo de hoje às 10h.\n\nTabela completa na Mesa de análise: ${WEB}/mesa-de-analise`,
      );
    });

    it('mais de 10 linhas sem nota: o total é o número de linhas da tabela', () => {
      const many = Array.from({ length: 12 }, (_, i) => `Item ${i + 1} | ${i}`).join('\n');
      expect(one(`${F}tabela\ntitulo: Itens\ncolunas: Item | Qtd:num\n${many}\n${F}`)).toContain('Mostrando 10 de 12.');
    });

    it('apoio redundante cai, célula vazia some e linha com célula a mais ou a menos é descartada', () => {
      const out = one(`${F}tabela\ntitulo: OS\ncolunas: OS | Carro:carro | Etapa\n123 ~ 123 | 81759 ~ Oficina | Oficina\n124 | — | Fila\n125 | 81318\n${F}`, null);
      expect(out).toBe('*OS*\n_OS · Carro · Etapa_\n*123* · 81759 · Oficina\n*124* · Fila\n\nTabela completa na Mesa de análise, no sistema.');
    });

    it('tabela e gráfico na mesma resposta: uma frase só no fim', () => {
      const out = one(`${table}\n\n${F}grafico\ntitulo: Quebras por dia\n01/12 | 4\n02/12 | 6\n${F}`);
      expect(out.endsWith(`Tabela e gráfico completos na Mesa de análise: ${WEB}/mesa-de-analise`)).toBe(true);
      expect(out.match(/Mesa de análise/g)).toHaveLength(1);
    });
  });

  describe('passo, perguntas e blocos fora do contrato', () => {
    it('passo vira "Próximo passo:" (sem repetir o rótulo) e as perguntas de continuação saem', () => {
      const out = one(`Resposta.\n\n${F}passo\nPróximo passo: encaixar a preventiva do 81759 na parada de hoje.\n${F}\n\n${F}perguntas\nQuais carros mais quebraram?\nComo está a fila?\n${F}`);
      expect(out).toBe('Resposta.\n\n*Próximo passo:* encaixar a preventiva do 81759 na parada de hoje.');
    });

    it('bloco desconhecido vai como texto simples; nunca sobram crases nem o nome do bloco', () => {
      const out = one(`Antes.\n\n${F}outro\nlinha a | b\n${F}\n\nDepois.`);
      expect(out).toBe('Antes.\n\nlinha a · b\n\nDepois.');
    });

    it('nome do bloco com acento ou maiúscula é reconhecido, e bloco que ficou aberto também é convertido', () => {
      expect(one(`${F}Números\nQuebras | 3\n${F}`)).toBe('Quebras: *3*');
      expect(one(`Texto.\n\n${F}numeros\nQuebras | 3\n`)).toBe('Texto.\n\nQuebras: *3*');
    });

    it('nenhuma resposta sai com as crases dos blocos', () => {
      const all = `A.\n${F}numeros\nA | 1\n${F}\n${F}barras\ntitulo: T\nA | 1\n${F}\n${F}serie\ntitulo: S\na | 1\n${F}\n${F}tabela\ntitulo: T\ncolunas: A | B\nx | y\n${F}\n${F}grafico\ntitulo: G\na | 1\n${F}\n${F}passo\nFaça.\n${F}\n${F}perguntas\nP?\n${F}`;
      const out = formatAnswerForWhatsapp(all, { webUrl: WEB }).join('\n');
      expect(out).not.toContain('`');
      expect(out).not.toMatch(/^(numeros|barras|serie|tabela|grafico|passo|perguntas)$/m);
      expect(out).not.toContain('P?');
    });
  });

  describe('a frase da Mesa de análise', () => {
    it('com e sem URL configurada, e sem barra dobrada', () => {
      expect(mesaFooter(true, false, 'https://a.b/')).toBe('Tabela completa na Mesa de análise: https://a.b/mesa-de-analise');
      expect(mesaFooter(false, true, null)).toBe('Gráfico completo na Mesa de análise, no sistema.');
      expect(mesaFooter(false, false, WEB)).toBe('');
    });
  });

  describe('número no padrão brasileiro', () => {
    it('lê milhar, decimal, sinal tipográfico e unidade', () => {
      expect(parseBrNumber('1.234,5')).toBe(1234.5);
      expect(parseBrNumber('−3 carros')).toBe(-3);
      expect(parseBrNumber('93,4%')).toBe(93.4);
      expect(parseBrNumber('—')).toBeNull();
    });
  });

  describe('resposta longa', () => {
    it('resposta curta sai numa mensagem só', () => {
      expect(formatAnswerForWhatsapp('Oi.\n\nTudo certo.')).toEqual(['Oi.\n\nTudo certo.']);
    });

    it('corta em parágrafos inteiros, cada mensagem dentro do limite, sem perder texto', () => {
      const paragraphs = Array.from({ length: 30 }, (_, i) => `Parágrafo ${i + 1}: ${'texto '.repeat(60).trim()}.`);
      const parts = formatAnswerForWhatsapp(paragraphs.join('\n\n'));
      expect(parts.length).toBeGreaterThan(1);
      for (const p of parts) {
        expect(p.length).toBeLessThanOrEqual(WHATSAPP_TEXT_LIMIT);
        expect(p.startsWith('Parágrafo')).toBe(true);
        expect(p.endsWith('.')).toBe(true);
      }
      expect(parts.join('\n\n')).toBe(paragraphs.join('\n\n'));
    });

    it('parágrafo maior que o limite é cortado por linha, e linha maior que o limite por palavra', () => {
      const lines = Array.from({ length: 12 }, (_, i) => `linha ${i} ${'x'.repeat(40)}`);
      const byLine = splitForWhatsapp(lines.join('\n'), 120);
      expect(byLine.every((p) => p.length <= 120)).toBe(true);
      expect(byLine.join('\n')).toBe(lines.join('\n'));
      const byWord = splitForWhatsapp('palavra '.repeat(50).trim(), 60);
      expect(byWord.every((p) => p.length <= 60 && !p.startsWith(' ') && !/palavr$/.test(p))).toBe(true);
      expect(byWord.join(' ')).toBe('palavra '.repeat(50).trim());
    });

    it('palavra sem espaço maior que o limite ainda assim cabe (corte seco)', () => {
      const parts = splitForWhatsapp('a'.repeat(250), 100);
      expect(parts.map((p) => p.length)).toEqual([100, 100, 50]);
    });

    it('o limite padrão fica abaixo dos 4.096 caracteres do WhatsApp', () => {
      expect(WHATSAPP_TEXT_LIMIT).toBeLessThanOrEqual(4096);
    });
  });
});
