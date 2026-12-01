/**
 * Atalhos de pergunta por tela: a ia.Transppass responde melhor quando a
 * pergunta já diz o que a pessoa está olhando. Cada rota tem um rótulo
 * (que vai junto com a pergunta, só para o modelo) e quatro perguntas prontas,
 * cada uma com o assunto (vira o ícone) e o que será consultado.
 */
export type IaTopic = 'queue' | 'mkbf' | 'fleet' | 'workOrder' | 'consumption' | 'failure' | 'preventive' | 'km' | 'summary';

export interface IaSuggestion {
  q: string;
  /** O que a ia.Transppass vai ler para responder, em poucas palavras. */
  reads: string;
  topic: IaTopic;
}

export interface IaScreen {
  label: string;
  suggestions: IaSuggestion[];
}

const s = (q: string, reads: string, topic: IaTopic): IaSuggestion => ({ q, reads, topic });

const SCREENS: { test: (path: string) => boolean; screen: IaScreen }[] = [
  {
    test: (p) => p === '/' || p.startsWith('/?'),
    screen: {
      label: 'Dashboard',
      suggestions: [
        s('O que está segurando a fila agora?', 'fila e OS de agora', 'queue'),
        s('Quais carros estão parados e por quê?', 'frota, OS e eventos', 'fleet'),
        s('Como está o MKBF dos últimos 30 dias?', 'km rodado e quebras A, S e T', 'mkbf'),
        s('Resuma o dia da garagem em três pontos.', 'fluxo, OS e eventos de hoje', 'summary'),
      ],
    },
  },
  {
    test: (p) => p.startsWith('/consumo/carro/'),
    screen: {
      label: 'Consumo do carro',
      suggestions: [
        s('Este carro gasta mais que os iguais a ele?', 'abastecimentos do grupo', 'consumption'),
        s('Como foi o rendimento dele mês a mês?', 'abastecimentos e km', 'consumption'),
        s('Há dias sem registro de abastecimento?', 'abastecimentos e operação', 'km'),
        s('Resuma a situação deste carro.', 'ficha, OS e quebras', 'summary'),
      ],
    },
  },
  {
    test: (p) => p.startsWith('/consumo'),
    screen: {
      label: 'Consumo',
      suggestions: [
        s('Por que o rendimento do diesel mudou este mês?', 'abastecimentos e km do mês', 'consumption'),
        s('Quais carros mais fogem do padrão do grupo?', 'rendimento por carro e grupo', 'consumption'),
        s('Como está o consumo dos elétricos?', 'recargas e km', 'consumption'),
        s('Resuma o consumo do mês em três pontos.', 'consumo da frota', 'summary'),
      ],
    },
  },
  {
    test: (p) => p.startsWith('/indicadores'),
    screen: {
      label: 'Indicadores',
      suggestions: [
        s('Resuma o mês em três pontos.', 'MKBF, disponibilidade e OS', 'summary'),
        s('Qual foi o pior dia da frota e por quê?', 'disponibilidade por dia', 'fleet'),
        s('O que mais puxou o MKBF para baixo?', 'quebras A, S e T do mês', 'mkbf'),
        s('Quais linhas mais perderam viagens?', 'operação por linha', 'km'),
      ],
    },
  },
  {
    test: (p) => p.startsWith('/fila'),
    screen: {
      label: 'Fila de manutenção',
      suggestions: [
        s('Quem está há mais tempo na fila?', 'fila de agora', 'queue'),
        s('Quantos carros entraram e saíram da fila hoje?', 'fila de hoje', 'queue'),
        s('Há falha de segurança esperando?', 'fila e triagem', 'failure'),
        s('Quais OS estão atrasadas?', 'OS abertas e previsões', 'workOrder'),
      ],
    },
  },
  {
    test: (p) => p.startsWith('/os'),
    screen: {
      label: 'Ordens de serviço',
      suggestions: [
        s('Quais OS estão atrasadas?', 'OS abertas e previsões', 'workOrder'),
        s('Quantas OS estão aguardando peça?', 'OS e estoque', 'workOrder'),
        s('Qual OS está há mais tempo aberta?', 'relógio das OS', 'queue'),
        s('Quais falhas mais voltaram à oficina?', 'fichas e OS do mês', 'failure'),
      ],
    },
  },
  {
    test: (p) => p.startsWith('/eventos'),
    screen: {
      label: 'Eventos',
      suggestions: [
        s('Quais falhas mais se repetiram nos últimos 7 dias?', 'eventos da semana', 'failure'),
        s('Quais carros mais quebraram este mês?', 'quebras A, S e T', 'mkbf'),
        s('Quantas quebras houve ontem?', 'eventos de ontem', 'failure'),
        s('Há carro com a mesma falha repetida?', 'eventos por carro', 'fleet'),
      ],
    },
  },
  {
    test: (p) => p.startsWith('/socorro'),
    screen: {
      label: 'Socorro',
      suggestions: [
        s('Há carro quebrado na rua agora?', 'socorros abertos', 'fleet'),
        s('Quantos socorros foram resolvidos em campo este mês?', 'socorros do mês', 'failure'),
        s('Qual o tempo médio até o socorro chegar?', 'tempos de atendimento', 'queue'),
        s('Quais falhas mais chamam socorro?', 'socorros por falha', 'failure'),
      ],
    },
  },
  {
    test: (p) => p.startsWith('/triagem'),
    screen: {
      label: 'Triagem',
      suggestions: [
        s('O que está aguardando triagem?', 'triagem de agora', 'queue'),
        s('Como está o SLA de triagem este mês?', 'tempos de triagem', 'queue'),
        s('Quais falhas foram deferidas?', 'falhas deferidas', 'failure'),
        s('Há falha de segurança esperando?', 'triagem e fila', 'failure'),
      ],
    },
  },
  {
    test: (p) => p.startsWith('/preventiva'),
    screen: {
      label: 'Preventiva',
      suggestions: [
        s('Quais carros estão com a preventiva vencida?', 'plano e km atual', 'preventive'),
        s('Quem está mais perto da próxima janela?', 'plano e média diária', 'preventive'),
        s('Como está a aderência à preventiva este mês?', 'preventivas feitas e devidas', 'preventive'),
        s('Há preventiva marcada para esta semana?', 'programação', 'preventive'),
      ],
    },
  },
  {
    test: (p) => p.startsWith('/frota/'),
    screen: {
      label: 'Carro',
      suggestions: [
        s('Resuma a situação deste carro.', 'ficha, OS e quebras', 'summary'),
        s('Quantas vezes ele quebrou nos últimos 30 dias?', 'quebras A, S e T', 'mkbf'),
        s('Quando é a próxima preventiva dele?', 'plano e km atual', 'preventive'),
        s('Ele roda menos que os iguais a ele?', 'km por dia do grupo', 'km'),
      ],
    },
  },
  {
    test: (p) => p.startsWith('/frota') || p.startsWith('/painel'),
    screen: {
      label: 'Frota',
      suggestions: [
        s('Como está a frota agora?', 'estado de cada carro', 'fleet'),
        s('Quais carros estão fora de operação?', 'frota, OS e eventos', 'fleet'),
        s('Quantos elétricos estão rodando?', 'frota elétrica', 'consumption'),
        s('Quais carros estão sem leitura de odômetro?', 'leituras de km', 'km'),
      ],
    },
  },
  {
    test: (p) => p.startsWith('/quilometragem'),
    screen: {
      label: 'Quilometragem',
      suggestions: [
        s('Quanto a frota rodou este mês?', 'km por dia', 'km'),
        s('Há carros com km degradado?', 'leituras de km', 'km'),
        s('Qual a média de km por dia?', 'km por dia', 'km'),
        s('Quais carros rodaram muito acima da média?', 'km por carro', 'fleet'),
      ],
    },
  },
];

const DEFAULT: IaScreen = {
  label: 'Módulo PCM',
  suggestions: [
    s('Como está a frota agora?', 'estado de cada carro', 'fleet'),
    s('O que está segurando a fila?', 'fila e OS de agora', 'queue'),
    s('Como está o MKBF do mês?', 'km rodado e quebras A, S e T', 'mkbf'),
    s('Resuma o dia da garagem em três pontos.', 'fluxo, OS e eventos de hoje', 'summary'),
  ],
};

export function screenOf(pathname: string): IaScreen {
  return SCREENS.find((x) => x.test(pathname))?.screen ?? DEFAULT;
}
