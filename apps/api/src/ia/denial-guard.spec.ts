import { deniedSystemData, deniesSystemData, stripSystemDenial, SYSTEM_DENIAL_FACT, systemDenialCorrection } from './denial-guard';

/**
 * A trava geral: "o sistema não registra X" só passa para o que está na lista declarada do que o
 * sistema de fato não guarda. É a mesma garantia que já existia para chuva e trânsito, agora para
 * qualquer assunto (viagens por carro, prazo de peça, checklist...).
 */
describe('denial-guard: a IA não nega dado que o sistema guarda', () => {
  it.each([
    'O sistema não registra viagens por carro.',
    'Consumo por modelo o sistema não guarda.',
    'Infelizmente o sistema não tem o dado de hodômetro por leitura.',
    'A base não acompanha o checklist diário dos carros.',
    'O sistema não mede o tempo de resposta das equipes',
  ])('pega: %s', (text) => {
    expect(deniesSystemData(text)).toBe(true);
  });

  it.each([
    // A lista declarada.
    'Greve, paralisação e obra o sistema não registra.',
    'O sistema não guarda pedido de compra ao fornecedor nem o prazo padrão de entrega.',
    'O sistema não guarda o custo de mão de obra em reais.',
    'O sistema não registra o preço do combustível.',
    'O sistema não registra passageiros transportados nem receita.',
    // Cobertura: fala de um dia ou de um período.
    'O sistema não tem registro de viagens depois de 09/12.',
    'Sem dados para este período: consultei as viagens de 15/12 a 20/12 e a planilha vai até 09/12.',
    // Estado de agora não é negação de dado.
    'O sistema não tem nenhuma OS atrasada agora.',
    // Limite da própria IA, dito do jeito certo.
    'Não tenho consulta para isso aqui no chat; a informação está na tela Plantão.',
    // Correção de uma negação anterior.
    'A afirmação de que o sistema não registra chuva estava errada.',
    'Isso não quer dizer que o sistema não guarda o dado.',
  ])('deixa passar: %s', (text) => {
    expect(deniedSystemData(text)).toBeNull();
  });

  it('os blocos do painel ficam de fora: só o texto corrido conta', () => {
    expect(deniesSystemData('O MKBF foi de 4.359 km.\n\n```perguntas\nO sistema não registra viagens por carro?\n```')).toBe(false);
  });

  it('o pedido de correção cita o trecho e as duas saídas certas', () => {
    const c = systemDenialCorrection('O sistema não registra viagens por carro.');
    expect(c).toContain('O sistema não registra viagens por carro.');
    expect(c).toContain('Sem dados para este período');
    expect(c).toContain('não tenho consulta para isso aqui no chat');
  });

  it('último recurso: tira a frase e escreve o limite certo, preservando os blocos', () => {
    const fixed = stripSystemDenial('O carro 81759 rodou em 3 linhas. O sistema não registra viagens por carro.\n\n```passo\nAbrir a ficha do carro.\n```');
    expect(fixed).not.toMatch(/não registra viagens/);
    expect(fixed).toContain('O carro 81759 rodou em 3 linhas.');
    expect(fixed).toContain(SYSTEM_DENIAL_FACT);
    expect(fixed).toContain('```passo\nAbrir a ficha do carro.\n```');
    expect(deniesSystemData(fixed)).toBe(false);
  });
});
