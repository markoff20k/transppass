/**
 * A trava geral contra "o sistema não registra X".
 *
 * A regra do prompt (as três situações) proíbe transformar "consultei e não achei" ou "não tenho
 * consulta" em afirmação sobre o sistema. Para chuva e trânsito já havia garantia em código
 * (street-guard.ts); esta estende a garantia a qualquer assunto: a frase "o sistema não registra,
 * não guarda, não mede, não acompanha... X" só passa quando X está na lista declarada do que o
 * sistema de fato não guarda. Frase que fala de um dia ou de um período é cobertura, não negação.
 */

/** O que o prompt declara que o sistema de fato não guarda (seção "O QUE O SISTEMA DE FATO NÃO GUARDA"). */
const DECLARED_NOT_STORED =
  /greve|paralisa|\bobras?\b|bloqueio|manifesta|acidente|colis|vandal|falta de frota|lacrad|suspens|pedido de compra|pedidos de compra|ordem de compra|prazo (?:padr[ãa]o )?de entrega|prazo de reposi|m[ãa]o de obra|valor da hora|hora do mec|pre[çc]o d[oae]s? (?:combust|diesel|energia|kwh)|pre[çc]o em reais|passageir|receita|multas?\b|bilhet|previs[ãa]o do tempo/i;

const SUBJECT = '(?:o sistema|a base|o banco de dados|o banco|a plataforma|o m[óo]dulo pcm)';
const VERB = '(?:registra|guarda|mede|acompanha|armazena|coleta|rastreia|controla|monitora)';
const HAS_NO = '(?:tem|possui|traz)\\s+(?:(?:o|a|os|as|esse|essa|este|esta|nenhum|nenhuma)\\s+)?(?:dados?|registros?|informa[çc][ãa]o|informa[çc][õo]es|cadastros?|controles?|hist[óo]rico)\\b';

/** "o sistema não registra X" / "o sistema não tem o dado de X". */
const SUBJECT_THEN_DENY = new RegExp(`\\b${SUBJECT}\\b[^.;:!?\\n]{0,40}?\\bn[ãa]o\\s+(?:${VERB}\\b|${HAS_NO})[^.;!?\\n]{0,160}`, 'i');
/** "X o sistema não registra". */
const OBJECT_THEN_DENY = new RegExp(`[^.;:!?\\n]{0,160}\\b${SUBJECT}\\s+(?:ainda\\s+)?n[ãa]o\\s+(?:${VERB}\\b|${HAS_NO})[^.;!?\\n]{0,60}`, 'i');

/** O trecho fala de um dia, de um período ou de agora: "sem registro" ali é cobertura. */
const ABOUT_A_PERIOD =
  /\d{1,2}\/\d{1,2}|\bdias? \d|\bde (?:janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b|neste dia|nesse dia|nesses dias|nestes dias|neste per[íi]odo|nesse per[íi]odo|para este per[íi]odo|at[ée] o dia|depois d|antes d|ainda n[ãa]o|\bhoje\b|\bontem\b|\bagora\b|neste momento|no momento/i;
/** O trecho desmente ou proíbe a negação. */
const RETRACTS = /estava errad|est[áa] errad|era fals|[ée] fals|incorret|equivocad|n[ãa]o [ée] verdade|ao contr[áa]rio|corrig|nunca (?:diga|escreva|afirme)|n[ãa]o quer dizer que/i;

const clausesOf = (text: string) => text.split(/(?<=[.!?;])\s+|\n+/);

/**
 * O primeiro trecho do texto que nega um dado do sistema fora da lista declarada; null quando não
 * há. Só o texto corrido conta: os blocos (```numeros, ```passo...) ficam de fora.
 */
export function deniedSystemData(text: string): string | null {
  const fence = text.indexOf('```');
  const prose = fence < 0 ? text : text.slice(0, fence);
  for (const clause of clausesOf(prose)) {
    const hit = SUBJECT_THEN_DENY.exec(clause) ?? OBJECT_THEN_DENY.exec(clause);
    if (!hit) continue;
    if (RETRACTS.test(clause) || ABOUT_A_PERIOD.test(clause) || DECLARED_NOT_STORED.test(clause)) continue;
    return clause.trim();
  }
  return null;
}

export const deniesSystemData = (text: string) => deniedSystemData(text) !== null;

/** O pedido de correção que o chat faz ao modelo. */
export const systemDenialCorrection = (clause: string) =>
  `Sua resposta afirmou que o sistema não registra, não guarda ou não tem um dado ("${clause.slice(0, 200)}"). Você só pode dizer isso dos itens da lista "O QUE O SISTEMA DE FATO NÃO GUARDA". Reescreva a resposta inteira, no mesmo formato, sem essa afirmação: se você consultou e não achou, escreva "Sem dados para este período" e, em seguida, só até que dia os dados vão ("Dados atualizados até DD/MM."), sem explicar como o sistema recebe os dados; se nenhuma consulta cobre o assunto, escreva "não tenho consulta para isso aqui no chat" e aponte a tela onde a informação está. Faltar consulta é limite seu, não prova de que o dado não existe.`;

/** O que entra no lugar da frase, no último recurso. */
export const SYSTEM_DENIAL_FACT = 'Não tenho consulta para isso aqui no chat; isso não quer dizer que o sistema não guarde o dado.';

/** Último recurso: tira as frases que negam o dado e escreve o limite certo. */
export function stripSystemDenial(text: string): string {
  const fence = text.indexOf('```');
  const prose = fence < 0 ? text : text.slice(0, fence);
  if (!deniesSystemData(prose)) return text;
  const paragraphs = prose
    .split(/\n{2,}/)
    .map((p) =>
      p
        .split(/(?<=[.!?])\s+/)
        .filter((s) => !deniesSystemData(s))
        .join(' ')
        .trim(),
    )
    .filter(Boolean);
  const body = [...paragraphs.slice(0, -1), `${paragraphs[paragraphs.length - 1] ?? ''} ${SYSTEM_DENIAL_FACT}`.trim()].join('\n\n');
  return fence < 0 ? body : `${body}\n\n${text.slice(fence)}`;
}
