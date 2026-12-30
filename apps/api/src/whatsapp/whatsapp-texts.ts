import { iaName } from '../common/brand';

/** Tudo o que o canal escreve para a pessoa no WhatsApp, num lugar só. */

/** Tamanho máximo de uma pergunta pelo WhatsApp. */
export const QUESTION_MAX_CHARS = 1500;
/** Perguntas por pessoa por hora. */
export const QUESTIONS_PER_HOUR = 20;
/** Minutos de espera depois de muitas tentativas erradas. */
export const LOCK_MINUTES = 15;

export const TEXTS = {
  /** A primeira mensagem do dia de um número cadastrado. */
  askCredentials: () => `Olá. Aqui é a ${iaName()}.\nEnvie seu RE e seu PIN, separados por espaço.`,
  /** O mesmo pedido, quando a pessoa já tinha mandado a pergunta: ela é respondida depois da identificação. */
  askCredentialsKeepQuestion: () => `Olá. Aqui é a ${iaName()}.\nEnvie seu RE e seu PIN, separados por espaço. Depois eu respondo à sua pergunta.`,
  /** RE que não existe, RE de outro número, PIN errado e conta sem PIN: a mesma frase, de propósito. */
  wrongCredentials: () => 'RE ou PIN incorreto. Confira e envie os dois de novo, separados por espaço.\nO PIN é cadastrado no sistema, em Meu perfil.',
  locked: () => `Muitas tentativas. Aguarde ${LOCK_MINUTES} minutos e tente novamente.`,
  /** Depois do RE e do PIN certos, uma vez por dia: o aviso de que é uma IA (o mesmo texto do painel do web). */
  welcome: (firstName: string) =>
    `Identificação confirmada, ${firstName}. Vale até o fim do dia.\nPor segurança, apague a mensagem com o seu PIN.\n\n${iaName()} é uma inteligência artificial e pode cometer erros. Responde com os dados do sistema; confira antes de decidir.`,
  welcomeAsk: () => 'Envie a sua pergunta. Para começar outro assunto, envie "nova conversa". Para encerrar, envie "sair".',
  welcomePending: () => 'Já estou respondendo à pergunta que você enviou.',
  alreadyIdentified: () => 'Sua identificação de hoje já está confirmada. Envie a sua pergunta.',
  loggedOut: () => 'Sessão encerrada. Para voltar, envie seu RE e seu PIN, separados por espaço.',
  notLoggedIn: () => 'Não há sessão aberta neste número. Para começar, envie seu RE e seu PIN, separados por espaço.',
  newConversation: () => 'Nova conversa iniciada. Envie a sua pergunta.',
  busy: () => 'Ainda estou respondendo a anterior.',
  rateLimited: () => `Você chegou ao limite de ${QUESTIONS_PER_HOUR} perguntas por hora. Tente novamente mais tarde.`,
  tooLong: () => `Pergunta muito longa. Envie em até ${QUESTION_MAX_CHARS.toLocaleString('pt-BR')} caracteres.`,
  textOnly: () => 'Por enquanto respondo só a perguntas em texto. Escreva a sua pergunta.',
  /** Número que não está no cadastro, conta inativa ou perfil sem acesso: a mesma frase, sem dado nenhum. */
  notAllowed: () => `Este número não está liberado para a ${iaName()}. Procure o administrador do sistema.`,
  unavailable: () => `A ${iaName()} está indisponível no momento. Tente novamente mais tarde.`,
  failed: () => 'Não consegui responder agora. Tente novamente.',
} as const;
