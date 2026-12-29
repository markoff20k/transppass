/**
 * A garantia, no código, de que a ia.Transppass não fica cega para a chuva e o trânsito.
 * O prompt manda consultar contexto_da_rua e proíbe dizer que o sistema não registra chuva ou
 * trânsito, mas prompt é pedido, não garantia. Aqui estão as duas travas que o chat aplica:
 *
 * 1. antes da resposta: se a pergunta é de causa, evento extraordinário, chuva, trânsito ou
 *    "o que aconteceu", o servidor faz a consulta e entrega o resultado junto com a pergunta;
 * 2. depois da resposta: se o texto negar que o sistema registra chuva ou trânsito, a resposta
 *    é refeita e, se ainda negar, a frase sai e entra o fato.
 */

import { withoutDataRows } from './answer-blocks';

const MONTHS = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const DAY_MS = 86_400_000;
const plain = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const addDays = (iso: string, n: number) => new Date(new Date(`${iso}T12:00:00Z`).getTime() + n * DAY_MS).toISOString().slice(0, 10);
const pad = (n: number) => String(n).padStart(2, '0');
const lastDayOf = (year: number, month: number) => `${year}-${pad(month)}-${pad(new Date(Date.UTC(year, month, 0)).getUTCDate())}`;
const min = (a: string, b: string) => (a < b ? a : b);

/** A rua pelo nome: chuva, trânsito, calendário e o que para a cidade. */
const STREET_WORDS = /\b(chuv|chov|temporal|tempestade|alag|enchente|transito|lentidao|congestion|engarraf|feriado|ponto facultativo|greve|paralisac|manifestac)/;
/** Pergunta por algo fora do comum, sem dizer o quê. */
const ODD_WORDS = /(extraordinari|atipic|anormal|fora do (normal|comum|padrao)|causa externa|fator externo|o que (aconteceu|houve|ocorreu)|aconteceu alg|houve alg|teve alg)/;
/** Pergunta de causa... */
const CAUSE_WORDS = /\b(por ?que|porque|motivo|causa|explica|razao|justifica)/;
/** ...sobre um número da frota inteira. */
const FLEET_LOSS_WORDS = /(perd|viagens|quebras|pico|pior(es)? dia|disponibilidade|mkbf)/;
/** Pergunta sobre um carro só: a rua não é o primeiro lugar onde olhar. */
const ONE_CAR = /\b(carro|prefixo|onibus|veiculo)\s*\d{2,5}\b/;

/**
 * A pergunta pede o contexto da rua? Vale para chuva, trânsito e calendário pelo nome, para
 * "evento extraordinário" e "o que aconteceu", e para o porquê de um número da frota. Pergunta só
 * de quantidade ("quantas viagens perdidas em novembro?") não entra.
 */
export function asksAboutStreet(question: string): boolean {
  const q = plain(question);
  if (STREET_WORDS.test(q)) return true;
  if (ONE_CAR.test(q)) return false;
  return ODD_WORDS.test(q) || (CAUSE_WORDS.test(q) && FLEET_LOSS_WORDS.test(q));
}

/**
 * O período da pergunta para a consulta feita pelo servidor: o mês citado pelo nome, "mês
 * passado", uma ou duas datas DD/MM, "ontem" e "semana"; sem nada disso, o mês corrente (o padrão
 * da ferramenta). `today` é AAAA-MM-DD em São Paulo. Nunca passa de hoje.
 */
export function streetPeriodOf(question: string, today: string): { de?: string; ate?: string; dias?: string[] } {
  const q = plain(question);
  const [year, month] = today.split('-').map(Number) as [number, number];
  const dates = [...q.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/g)]
    .map((m) => {
      const [d, mo] = [Number(m[1]), Number(m[2])];
      if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
      // Sem ano: a data mais recente que não passa de hoje.
      const y = m[3] ? Number(m[3]) : `${year}-${pad(mo)}-${pad(d)}` > today ? year - 1 : year;
      return `${y}-${pad(mo)}-${pad(d)}`;
    })
    .filter((d): d is string => d !== null && d <= today)
    .sort();
  if (dates.length >= 2) {
    const [de, ate] = [dates[0] as string, dates[dates.length - 1] as string];
    // Mais de dois meses não cabe numa consulta: ficam os últimos 62 dias do trecho.
    return { de: addDays(ate, -61) > de ? addDays(ate, -61) : de, ate, ...(dates.length <= 10 ? { dias: dates } : {}) };
  }
  if (dates.length === 1) {
    const d = dates[0] as string;
    // Um dia só: a semana em volta dele, para o dia aparecer ao lado dos vizinhos.
    return { de: addDays(d, -3), ate: min(addDays(d, 3), today), dias: [d] };
  }
  const named = MONTHS.findIndex((m) => new RegExp(`\\b${m}\\b`).test(q));
  if (named >= 0) {
    const explicit = q.match(/\b(20\d{2})\b/);
    const y = explicit ? Number(explicit[1]) : named + 1 > month ? year - 1 : year;
    const de = `${y}-${pad(named + 1)}-01`;
    return de > today ? {} : { de, ate: min(lastDayOf(y, named + 1), today) };
  }
  if (/mes passado|ultimo mes|mes anterior/.test(q)) {
    const [y, m] = month === 1 ? [year - 1, 12] : [year, month - 1];
    return { de: `${y}-${pad(m)}-01`, ate: lastDayOf(y, m) };
  }
  if (/\bontem\b|\bhoje\b|\bagora\b/.test(q)) return { de: addDays(today, -6), ate: today, dias: [/\bontem\b/.test(q) ? addDays(today, -1) : today] };
  if (/semana|ultimos dias/.test(q)) return { de: addDays(today, -13), ate: today };
  return {};
}

const DENY_VERB = '(?:registra|registrou|registram|coleta|coletou|monitora|acompanha|mede|armazena|guarda)';
const STREET_NOUN = '(?:chuva|chuvas|clima|tr[âa]nsito|lentid[ãa]o|congestionamento)';
/** "não registra ... chuva" no mesmo trecho. */
const DENY_THEN_NOUN = new RegExp(`\\b(?:n[ãa]o|nunca|nem)\\s+(?:se\\s+)?${DENY_VERB}\\b[^.;:!?\\n]{0,80}?\\b${STREET_NOUN}\\b`, 'i');
/** "chuva ... o sistema não registra" no mesmo trecho (a frase que o cliente viu). */
const NOUN_THEN_DENY = new RegExp(`\\b${STREET_NOUN}\\b[^.;:!?\\n]{0,80}?\\b(?:n[ãa]o|nunca)\\s+(?:se\\s+)?${DENY_VERB}\\b`, 'i');
/** "não há / não tem / sem dado, registro ou medição de chuva", sem falar de um dia ou período. */
const NO_DATA_OF = new RegExp(`\\b(?:n[ãa]o\\s+(?:h[áa]|tem|temos|possui|existe|existem|disp[õo]e de)|sem)\\s+(?:nenhum\\s+|qualquer\\s+)?(?:dado|dados|registro|registros|medi[çc][ãa]o|medi[çc][õo]es|informa[çc][ãa]o|informa[çc][õo]es|fonte|coleta)\\s+(?:de|do|da|sobre)\\s+(?:a\\s+|o\\s+)?${STREET_NOUN}\\b`, 'i');
/** O trecho fala de um dia ou de um período: aí "sem dado" é cobertura, não negação do registro. */
const ABOUT_A_PERIOD =
  /\d{1,2}\/\d{1,2}|\bdias? \d|\bde (?:janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b|gravad|neste dia|nesse dia|nesses dias|nestes dias|neste per[íi]odo|nesse per[íi]odo|para este per[íi]odo|at[ée] o dia|depois d|ainda n[ãa]o|\bhoje\b|\bontem\b/i;
/** O trecho afirma o registro depois da negação ("...não registra, mas chuva e trânsito ele registra"). */
const AFFIRMS_AFTER = new RegExp(`\\b${STREET_NOUN}\\b[^.;:!?\\n]{0,40}?\\b(?:ele|ela|o sistema|sim)?\\s*(?:registra|mede|coleta|acompanha)\\b`, 'i');

/** Os trechos do texto: frases, partidas também em ponto e vírgula, dois-pontos e "mas". */
const clausesOf = (text: string) => text.split(/(?<=[.!?;:])\s+|\n+|,\s+(?:mas|por[ée]m|j[áa]|enquanto)\s+/);

/** Quem nega é o sistema (ou a própria IA): aí a frase fala do registro, não de um dia sem chuva. */
const SYSTEM_SUBJECT = /\b(?:o sistema|sistema|a ferramenta|a base|o banco)\b/i;

/** O trecho desmente a negação ("a afirmação de que o sistema não registra chuva estava errada") ou a proíbe. */
const RETRACTS = /estava errad|est[áa] errad|era fals|[ée] fals|incorret|equivocad|n[ãa]o [ée] verdade|ao contr[áa]rio|corrig|nunca (?:diga|escreva|afirme)/i;

function clauseDenies(clause: string): boolean {
  if (RETRACTS.test(clause)) return false;
  // "chuva ... o sistema não registra": só é cobertura se a data estiver dentro do próprio trecho.
  const nounFirst = NOUN_THEN_DENY.exec(clause);
  if (nounFirst) return !ABOUT_A_PERIOD.test(nounFirst[0]);
  const denyFirst = DENY_THEN_NOUN.exec(clause);
  if (denyFirst) {
    // "...não registra, chuva e trânsito ele registra": a afirmação vem logo depois.
    if (AFFIRMS_AFTER.test(clause.slice(denyFirst.index))) return false;
    return SYSTEM_SUBJECT.test(clause) ? !ABOUT_A_PERIOD.test(denyFirst[0]) : !ABOUT_A_PERIOD.test(clause);
  }
  return NO_DATA_OF.test(clause) && !ABOUT_A_PERIOD.test(clause);
}

/**
 * O texto nega que o sistema registra chuva ou trânsito? Frase de cobertura ("a chuva está
 * gravada até 13/12; depois disso ainda não há medição") não conta: ela fala de um dia. As linhas
 * dos blocos tabela e grafico são dado, não afirmação: delas só o título e a nota são lidos.
 */
export function deniesStreetData(text: string): boolean {
  return clausesOf(withoutDataRows(text)).some(clauseDenies);
}

/**
 * A regra curta para os textos que a IA redige sem receber chuva nem trânsito (frase do dia,
 * plano da oficina, ações recomendadas): não atribuir nada à rua e nunca negar o registro.
 */
export const STREET_RULE_SHORT =
  'O sistema registra a chuva (medida na região da garagem) e a lentidão do trânsito da CET por dia, mas este texto não recebe esses dados: não atribua nenhum número a chuva ou a trânsito e nunca escreva que o sistema não registra chuva ou trânsito.';

/** O fato que entra no lugar da frase falsa. */
export const STREET_FACT = 'O sistema registra, dia a dia, a chuva (medida na região da garagem) e a lentidão do trânsito medida pela CET; o que ele não registra é greve, paralisação, obra e manifestação.';

/** Último recurso: tira as frases que negam o registro e escreve o fato. Devolve o texto corrigido. */
export function stripStreetDenial(text: string): string {
  // Só o texto corrido: os blocos (```passo, ```perguntas) seguem como vieram e fecham a resposta.
  const fence = text.indexOf('```');
  const prose = fence < 0 ? text : text.slice(0, fence);
  if (!deniesStreetData(prose)) return text;
  const paragraphs = prose
    .split(/\n{2,}/)
    .map((p) =>
      p
        .split(/(?<=[.!?])\s+/)
        .filter((s) => !deniesStreetData(s))
        .join(' ')
        .trim(),
    )
    .filter(Boolean);
  const body = [...paragraphs.slice(0, -1), `${paragraphs[paragraphs.length - 1] ?? ''} ${STREET_FACT}`.trim()].join('\n\n');
  return fence < 0 ? body : `${body}\n\n${text.slice(fence)}`;
}

/** O pedido de correção que o chat faz ao modelo quando a resposta nega o registro. */
export const STREET_CORRECTION =
  'Sua resposta afirmou ou deu a entender que o sistema não registra, não tem ou não acompanha chuva ou trânsito. Isso é falso: o sistema registra, dia a dia, a chuva (medida na região da garagem) e a lentidão do trânsito medida pela CET, na consulta contexto_da_rua. Reescreva a resposta inteira, no mesmo formato, sem essa afirmação. Se os dados da rua vieram na conversa, use os números deles; se não vieram, diga que a consulta da chuva e do trânsito ficou por fazer nesta resposta. O que o sistema de fato não registra é greve, paralisação, obra e manifestação.';

/** O bloco que acompanha a pergunta quando o servidor faz a consulta antes da resposta. */
export function streetPreamble(input: Record<string, unknown>, content: string): string {
  return `[Consulta feita pelo sistema antes da resposta, por regra: contexto_da_rua ${JSON.stringify(input)}. Trate como resultado de ferramenta. Para outro período ou para dias específicos, consulte contexto_da_rua de novo, com "dias".]\n<contexto_da_rua>${content}</contexto_da_rua>`;
}
