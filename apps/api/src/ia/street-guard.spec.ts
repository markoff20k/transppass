import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { asksAboutStreet, deniesStreetData, STREET_CORRECTION, STREET_FACT, STREET_RULE_SHORT, streetPeriodOf, streetPreamble, stripStreetDenial } from './street-guard';

/** A resposta que o cliente recebeu em 22/12/2026. */
const CLIENT_SAW =
  'Os dados não mostram um evento único que explique dezembro. Mostram um pico de quebras concentrado de 14/12 a 16/12, quase todo no diesel, somado a muitos carros retidos na saída. Causa externa (chuva, paralisação, trânsito) o sistema não registra, e o quadro não marca feriado nem tabela especial no mês.';

describe('a pergunta pede o contexto da rua?', () => {
  it.each([
    'teve algum evento extraordinário em dezembro para ter tido tantas perdas?',
    'choveu muito semana passada?',
    'como estava o trânsito no dia 16/12?',
    'o que aconteceu em 15/12?',
    'por que as viagens perdidas subiram em dezembro?',
    'qual o motivo do pico de quebras de 14 a 16/12?',
    'teve feriado no mês?',
    'houve alguma causa externa para a queda da disponibilidade?',
    'O QUE HOUVE ONTEM?',
  ])('sim: %s', (q) => expect(asksAboutStreet(q)).toBe(true));

  it.each([
    'quantas viagens perdidas em novembro?',
    'como está o MKBF?',
    'como está a fila agora?',
    'por que o carro 81759 está parado?',
    'qual o motivo da quebra do carro 123 ontem?',
    'quais carros mais quebraram em dezembro?',
    'o que fazer com o estoque zerado?',
  ])('não: %s', (q) => expect(asksAboutStreet(q)).toBe(false));
});

describe('o período da consulta feita pelo servidor', () => {
  const today = '2026-12-22';
  it('mês citado pelo nome: o mês inteiro, sem passar de hoje', () => {
    expect(streetPeriodOf('teve algum evento extraordinário em dezembro para ter tido tantas perdas?', today)).toEqual({ de: '2026-12-01', ate: '2026-12-22' });
    expect(streetPeriodOf('o que aconteceu em novembro?', today)).toEqual({ de: '2026-11-01', ate: '2026-11-30' });
    expect(streetPeriodOf('choveu muito em março?', today)).toEqual({ de: '2026-03-01', ate: '2026-03-31' });
    // Mês que ainda não chegou neste ano é o do ano passado; com o ano escrito, vale o escrito.
    expect(streetPeriodOf('como foi o trânsito em fevereiro de 2025?', today)).toEqual({ de: '2025-02-01', ate: '2025-02-28' });
    expect(streetPeriodOf('choveu em dezembro?', '2026-03-10')).toEqual({ de: '2025-12-01', ate: '2025-12-31' });
  });

  it('datas escritas: o trecho entre elas, ou a semana em volta de um dia só', () => {
    expect(streetPeriodOf('qual o motivo do pico de quebras de 14/12 a 16/12?', today)).toEqual({ de: '2026-12-14', ate: '2026-12-16', dias: ['2026-12-14', '2026-12-16'] });
    expect(streetPeriodOf('o que aconteceu em 15/12?', today)).toEqual({ de: '2026-12-12', ate: '2026-12-18', dias: ['2026-12-15'] });
    expect(streetPeriodOf('o que aconteceu em 21/12?', today)).toEqual({ de: '2026-12-18', ate: '2026-12-22', dias: ['2026-12-21'] });
    // Trecho maior que dois meses: ficam os últimos 62 dias.
    expect(streetPeriodOf('o que houve de 01/08 a 20/12?', today)).toMatchObject({ de: '2026-10-20', ate: '2026-12-20' });
  });

  it('mês passado, ontem e semana; sem nada, o padrão da ferramenta (mês corrente)', () => {
    expect(streetPeriodOf('o que houve no mês passado?', today)).toEqual({ de: '2026-11-01', ate: '2026-11-30' });
    expect(streetPeriodOf('o que houve no mês passado?', '2027-01-05')).toEqual({ de: '2026-12-01', ate: '2026-12-31' });
    expect(streetPeriodOf('choveu ontem?', today)).toEqual({ de: '2026-12-16', ate: '2026-12-22', dias: ['2026-12-21'] });
    expect(streetPeriodOf('como foi o trânsito nesta semana?', today)).toEqual({ de: '2026-12-09', ate: '2026-12-22' });
    expect(streetPeriodOf('teve algum evento extraordinário?', today)).toEqual({});
  });
});

describe('a resposta nega que o sistema registra chuva ou trânsito?', () => {
  it('a frase que o cliente viu é pega', () => {
    expect(deniesStreetData(CLIENT_SAW)).toBe(true);
  });

  it.each([
    'O sistema não registra chuva nem trânsito.',
    'Chuva e trânsito o sistema não acompanha.',
    'Não há dados de chuva no sistema.',
    'O sistema não coleta informações de trânsito, então não dá para dizer.',
    'Sobre causa externa: o sistema não mede a chuva nem a lentidão.',
    'Não temos registro de trânsito, só de quebras.',
    'O trânsito nunca é monitorado: o sistema nunca registra lentidão.',
  ])('nega: %s', (t) => expect(deniesStreetData(t)).toBe(true));

  it.each([
    // O molde do próprio prompt.
    'Greve, paralisação e acidente o sistema não registra; chuva e trânsito ele registra, e nesses dias mostram 6,5 mm no pico.',
    'Greve e paralisação o sistema não registra, mas chuva e trânsito ele registra.',
    // Cobertura: fala de um dia ou de um período.
    'A chuva está gravada até 13/12; depois desse dia ainda não há medição gravada.',
    'Sem dados de chuva para este período (chuva gravada até 13/12/2026).',
    'Não há dados de chuva de 14 a 16 de dezembro: a medição gravada vai até 13/12.',
    'Em 14/12 não choveu no pico e o trânsito ficou 33% abaixo do normal, então a rua não explica o pico.',
    'No dia 16/12 choveu 6,5 mm no pico e o trânsito ficou 24% acima do normal.',
    'O sistema registra a chuva e a lentidão do trânsito por dia.',
    'O quadro não marca feriado nem tabela especial no mês.',
    // A correção de uma resposta antiga cita a frase errada para desmenti-la.
    'A afirmação anterior de que o sistema não registra chuva e trânsito estava errada: ele registra os dois por dia.',
    'Corrigindo o que eu disse antes: não é verdade que o sistema não registra chuva.',
  ])('não nega: %s', (t) => expect(deniesStreetData(t)).toBe(false));

  it('último recurso: a frase falsa sai, o fato entra antes dos blocos e o resto fica como estava', () => {
    const answer = `${CLIENT_SAW}\n\n\`\`\`perguntas\nQuais carros mais quebraram?\n\`\`\``;
    const fixed = stripStreetDenial(answer);
    expect(deniesStreetData(fixed)).toBe(false);
    expect(fixed).toContain('Mostram um pico de quebras concentrado de 14/12 a 16/12');
    expect(fixed).not.toContain('o sistema não registra, e o quadro');
    expect(fixed).toContain(STREET_FACT);
    expect(fixed.indexOf(STREET_FACT)).toBeLessThan(fixed.indexOf('```perguntas'));
    expect(fixed.trimEnd().endsWith('```')).toBe(true);
    // Texto sem a negação volta igual.
    expect(stripStreetDenial('O MKBF de dezembro é 2.342 km.')).toBe('O MKBF de dezembro é 2.342 km.');
  });

  it('os textos fixos da trava não negam o registro nem citam fornecedor', () => {
    for (const t of [STREET_FACT, streetPreamble({ de: '2026-12-01' }, '{}')]) expect(deniesStreetData(t)).toBe(false);
    expect(STREET_CORRECTION).toContain('Isso é falso');
    expect(`${STREET_FACT} ${STREET_CORRECTION}`).not.toMatch(/open-?meteo|waze/i);
    expect(streetPreamble({ de: '2026-12-01', ate: '2026-12-22' }, '{"tool":"contexto_da_rua"}')).toContain('<contexto_da_rua>{"tool":"contexto_da_rua"}</contexto_da_rua>');
  });
});

describe('todo prompt que a IA recebe leva a regra da rua', () => {
  const SRC = join(__dirname, '..');
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));
  /** Quem monta um pedido de texto ao modelo. Ficam de fora os provedores e a leitura da foto da bomba (só lê um número). */
  const askers = walk(SRC)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && !/provider\.ts$|fuel-photo-reader/.test(f))
    .filter((f) => /\.complete\(|completeJson\(|\.turn\(/.test(readFileSync(f, 'utf8')));

  it('a varredura acha os cinco lugares que escrevem prompt', () => {
    expect(askers.map((f) => f.replace(/\\/g, '/').split('/src/')[1]).sort()).toEqual([
      'garage/advice/workshop-advice.service.ts',
      'ia/actions/recommended-actions.service.ts',
      'ia/ia-indicators.service.ts',
      'ia/ia-readings.service.ts',
      'ia/ia.service.ts',
    ]);
  });

  it('cada um proíbe negar o registro de chuva e trânsito', () => {
    for (const f of askers) {
      const source = readFileSync(f, 'utf8');
      expect({ f, ok: /STREET_RULE|NUNCA diga que o sistema não registra, não tem, não coleta ou não acompanha chuva ou trânsito/.test(source) }).toEqual({ f, ok: true });
    }
    // A leitura mensal e a frase do dia: as duas levam a regra, cada uma no seu texto de sistema.
    const readings = readFileSync(join(SRC, 'ia/ia-readings.service.ts'), 'utf8');
    expect(readings.match(/nunca escreva que o sistema não registra chuva ou trânsito|\$\{STREET_RULE_SHORT\}/g)).toHaveLength(2);
    expect(STREET_RULE_SHORT).toContain('nunca escreva que o sistema não registra chuva ou trânsito');
    expect(deniesStreetData(STREET_RULE_SHORT)).toBe(false);
  });
});
