/**
 * A trava da forma de dizer até quando há dado.
 *
 * Em 23/12/2026 a ia.Transppass escreveu ao cliente: "De 21/12 a 23/12 ainda é sem dado de km e de
 * viagens, não zero; 44 fichas de quebra desses dias já chegaram e ficam fora da conta até a remessa
 * de km." O conteúdo estava certo; a forma, não: quem opera a frota quer saber só até que dia os
 * números vão ("Dados atualizados até 20/12."). O prompt manda dizer assim; esta trava é a garantia
 * em código: resposta que narra como o sistema recebe ou cruza os dados volta ao modelo para ser
 * reescrita, como fazem street-guard.ts e denial-guard.ts.
 *
 * A honestidade não muda: a trava nunca apaga a informação. Se a reescrita falhar, a resposta
 * original fica (feia, mas verdadeira).
 */

import { isDataBlock, readLinesOfDataBlock } from './answer-blocks';

/** Quem ou o quê "chega": só o dado, nunca o carro ou a peça. */
const DATA_NOUN = '(?:dados?|fichas?|km|quilometragem|viagens|consumo|medi[çc][ãa]o|medi[çc][õo]es|lan[çc]amentos?|registros?|informa[çc][ãa]o|informa[çc][õo]es|n[úu]meros?)';
const ARRIVED = '(?:cheg(?:ou|aram|a|am|ar|arem|ado|ados|ada|adas)|foi recebid[oa]|foram recebid[oa]s)';

/**
 * O que é da rotina da garagem e não da atualização dos dados. "A peça ainda não chegou" e "guincho
 * fica fora do MKBF" são informação de trabalho e regra de negócio: a trava não toca nelas.
 */
const GARAGE_THING = /\bpe[çc]as?\b|\bmateria(?:l|is)\b|\balmoxarifado\b|\bestoque\b|\bcarros?\b|\bve[íi]culos?\b|[ôo]nibus|\bguinchos?\b|\bpedidos?\b|\bcompras?\b|\bmec[âa]nicos?\b/i;
const BUSINESS_RULE = /\bguinchos?\b|\btreinamento\b|\bapoio\b|\bherdad[ao]s?\b|\bfora\s+da\s+frota\b|\bprogramad[ao]s?\b|\blimpeza\b/i;
/** A frase fala de dia, de período ou de dado que ainda falta: é aí que "fora da conta" e "não é zero" viram mecânica. */
const TIMING = /\bfichas?\b|\bdias?\b|\bper[íi]odos?\b|\d{1,2}\/\d{1,2}|\bainda\b|\bat[ée](?=\s)|\bsem\s+(?:km|dados?|registros?|fichas?)\b|\bremessas?\b/i;

interface Pattern {
  re: RegExp;
  /** O nome que o pedido de correção cita. */
  name: string;
  /** Só vale quando a frase também casa com isto. */
  needs?: RegExp;
  /** Não vale quando a frase casa com isto. */
  unless?: RegExp;
}

/** As expressões que descrevem a mecânica dos dados. */
const JARGON: Pattern[] = [
  { re: /\bremessas?\b/i, name: 'remessa', unless: /\bremessas?\s+de\s+(?:pe[çc]as?|materia(?:l|is)|pneus?|[óo]leo)\b/i },
  { re: /\bn[ãa]o\s+(?:[ée]\s+)?zero\b/i, name: 'não zero', needs: /\bsem\s+dados?\b|\bdias?\b|\bper[íi]odos?\b|\d{1,2}\/\d{1,2}|\bainda\b/i },
  { re: /\bfalta\s+de\s+(?:registros?|dados?|lan[çc]amentos?),\s+n[ãa]o\s/i, name: 'não zero' },
  { re: /\bfora\s+d[aoe]s?\s+(?:contas?|c[áa]lculo|n[úu]mero|indicador|mkbf|quebras|custo|ader[êe]ncia|total)(?![\wà-ú])/i, name: 'fora da conta', needs: TIMING, unless: BUSINESS_RULE },
  { re: /\b(?:fichas?|registros?|quebras?|dias?)\b[^.;!?\n]{0,80}?\bfic(?:a|am|aram|ar[ãa]o)\s+de\s+fora(?![\wà-ú])/i, name: 'fora da conta', unless: BUSINESS_RULE },
  { re: new RegExp(`\\b${DATA_NOUN}\\b[^.;!?\\n]{0,60}?\\b(?:j[áa]|ainda\\s+n[ãa]o|n[ãa]o)\\s+${ARRIVED}\\b`, 'i'), name: 'chegou / ainda não chegou', unless: GARAGE_THING },
  { re: new RegExp(`\\b(?:j[áa]|ainda\\s+n[ãa]o)\\s+${ARRIVED}\\b[^.;!?\\n]{0,40}?\\b${DATA_NOUN}\\b`, 'i'), name: 'chegou / ainda não chegou', unless: GARAGE_THING },
  // "O km chegou até 19/12 e as fichas de quebra chegaram até 09/12."
  { re: new RegExp(`\\b${DATA_NOUN}\\b[^.;!?\\n]{0,40}?\\b(?:chegou|chegaram|veio|vieram|entrou|entraram)\\s+(?:s[óo]\\s+)?at[ée]\\s`, 'i'), name: 'chegou / ainda não chegou', unless: GARAGE_THING },
  // "As fichas estão carregadas só até 10/12", "o último dia com socorro carregado", "o dado não vem na carga".
  { re: /\bcarregad[ao]s?\s+s[óo]\s+at[ée]\s|[úu]ltimo\s+dia\s+com\s+[^.;!?\n]{0,30}?\bcarregad[ao]s?\b|\b[úu]ltima\s+ficha\b[^.;!?\n]{0,30}?\bcarregada\b|\bn[ãa]o\s+v[eê]m\s+na\s+carga\b/i, name: 'como o dado é carregado' },
  // "O período foi encurtado: há peça aplicada só até 09/12."
  { re: /\bper[íi]odo\s+(?:pedido\s+)?foi\s+(?:encurtado|cortado|reduzido|recuado)\b/i, name: 'explicar o corte do período' },
  // "Planilha de viagens" (nome de uma medida), "Planilha" (origem do consumo na tela) e "planilha da
  // Garagem" (uma tela) são nomes do sistema e passam; o que não passa é a planilha como remessa de dado.
  {
    re: /\bplanilhas?\s+(?:de|do|da|das|dos)\s+(?:km|quilometragem|opera[çc][ãa]o|fichas?|quebras?|dados|transppass)\b|\bas\s+planilhas\b|\bplanilhas?\s+(?:carro-linha-dia\s+)?incompletas?\b|\blacunas?\s+da\s+planilha\b|\bplanilhas?\b[^.;!?\n]{0,40}?\b(?:vai|v[ãa]o|chega|chegam|chegou|chegaram|s[óo]\s+tem|tem\s+dado)\b[^.;!?\n]{0,20}?\bat[ée]\s/i,
    name: 'planilha',
  },
  { re: /\b(?:as\s+duas|cada|aquela|daquela|dessa|desta|outra)\s+fontes?\b|\bfontes?\s+(?:de|do|da|dos|das)\s+(?:dados?|km|fichas?|viagens)\b|\bfontes?\s+(?:vai|v[ãa]o|chega|chegam|para|param)\b/i, name: 'fonte' },
  { re: /\bcobertura\s+(?:d[oae]s?\s+)?(?:dados?|fontes?|fichas?|km|viagens)\b/i, name: 'cobertura' },
];

/**
 * A pergunta é sobre até quando há dado ou de onde ele vem: aí a explicação cabe (em linguagem
 * simples). Só a forma de pergunta sobre o dado dispensa a trava: "MKBF atualizado de dezembro",
 * "cobertura de estoque" e "planilha da Garagem" são outros assuntos.
 */
const ASKS_COVERAGE = new RegExp(
  [
    'at[ée]\\s+quando',
    '\\bs[óo]\\s+(?:vai\\s+|v[ãa]o\\s+|tem\\s+|temos\\s+)?at[ée]\\s',
    'at[ée]\\s+que\\s+dia',
    'at[ée]\\s+onde\\s+v[ãa]o',
    'por\\s*qu[eê]\\s+(?:s[óo]|para|parou|termina|vai\\s+s[óo])',
    '\\batualizad[ao]s?\\s+at[ée](?=\\s|\\?|$)',
    '(?:est[áa]|est[ãa]o|t[áa]|t[ãa]o|ficou|ficaram|foi|foram)\\s+(?:des)?atualizad[ao]s?(?=\\s*(?:\\?|$|at[ée]\\s|hoje|agora))',
    '\\bdesatualizad',
    `\\bcobertura\\s+d[oae]s?\\s+${DATA_NOUN}\\b`,
    `\\bremessas?\\s+d[eoa]s?\\s+(?:hoje|ontem|${DATA_NOUN})\\b`,
    '(?:pr[óo]xima|[úu]ltima|nova)\\s+remessa',
    `\\bplanilhas?\\s+d[eoa]s?\\s+(?:dados|km|quilometragem|fichas?)\\b`,
    'de\\s+onde\\s+v[eê]m',
    'como\\s+(?:o\\s+sistema\\s+)?(?:recebe|chega|chegam|entra|entram)',
    '[úu]ltimo\\s+dia\\s+com\\s+dado',
    'cheg(?:ou|aram)\\s+(?:o|a|os|as)\\s+(?:dado|ficha|km)',
    'fora\\s+da\\s+conta',
    `por\\s*qu[eê]\\s[^?\\n]{0,40}?\\b(?:${DATA_NOUN}|quebras?|dias?)\\b[^?\\n]{0,40}?n[ãa]o\\s+(?:conta|contam|entra|entram|aparece|aparecem)`,
  ].join('|'),
  'i',
);

export const asksAboutCoverage = (question: string) => ASKS_COVERAGE.test(question);

const clausesOf = (text: string) => text.split(/(?<=[.!?])\s+|\n+/);

/**
 * O que o usuário lê como texto: tudo o que está fora dos blocos (antes, entre e depois deles) e o
 * conteúdo do bloco passo, que o painel mostra como frase, o título e a base do bloco simulacao e o
 * título e a nota dos blocos tabela e grafico. Os blocos de dado (numeros, barras, serie, perguntas,
 * as linhas da simulação, as colunas e as linhas da tabela, os pontos do gráfico) ficam de fora.
 */
function proseOf(text: string): string {
  const parts = text.split('```');
  // Índice par: fora de bloco. Ímpar: dentro (a primeira linha é o tipo do bloco).
  return parts
    .map((part, i) => {
      if (i % 2 === 0) return part;
      const [kind = '', ...body] = part.split('\n');
      const name = kind.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (name === 'passo') return body.join('\n');
      // A simulação mostra o título e a base da conta como frase: também é texto lido.
      if (name === 'simulacao') return body.filter((l) => /^\s*(?:t[ií]tulo|base)\s*:/i.test(l)).map((l) => l.replace(/^\s*[^:]+:\s*/, '')).join('\n');
      // A tabela e o gráfico mostram o título (nome da aba) e a nota do rodapé como frase.
      if (isDataBlock(name)) return readLinesOfDataBlock(body);
      return '';
    })
    .join('\n');
}

const hits = (clause: string) => [...new Set(JARGON.filter((p) => p.re.test(clause) && (!p.needs || p.needs.test(clause)) && (!p.unless || !p.unless.test(clause))).map((p) => p.name))];

export interface CoverageJargonHit {
  /** A frase da resposta que narra a mecânica. */
  clause: string;
  /** As expressões achadas nela. */
  terms: string[];
}

/** A primeira frase do texto que narra como o dado entra no sistema; null quando não há. */
export function coverageJargon(text: string): CoverageJargonHit | null {
  for (const clause of clausesOf(proseOf(text))) {
    const terms = hits(clause);
    if (terms.length) return { clause: clause.trim(), terms };
  }
  return null;
}

export const usesCoverageJargon = (text: string) => coverageJargon(text) !== null;

/** O marcador das notas internas das consultas (tools/common.ts): o que vem depois dele o modelo lê e não repete. */
const INTERNAL_MARK = 'Nota interna (não repita ao usuário)';

/**
 * O resultado de uma consulta tem frase pronta que narra a mecânica? Olha todo texto do resultado,
 * menos o que está marcado como nota interna. É a conferência das ferramentas: o que o modelo pode
 * copiar para o usuário só traz a data.
 */
export function jargonInToolResult(value: unknown): CoverageJargonHit | null {
  if (typeof value === 'string') return coverageJargon(value.split(INTERNAL_MARK)[0] as string);
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = jargonInToolResult(item);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === 'object') return jargonInToolResult(Object.values(value as Record<string, unknown>));
  return null;
}

/** A trava vale para esta pergunta? Quem perguntou da cobertura recebe a explicação. */
export const coverageJargonIn = (question: string, text: string) => (asksAboutCoverage(question) ? null : coverageJargon(text));

/** O pedido de correção que o chat faz ao modelo. */
export const coverageJargonCorrection = (hit: CoverageJargonHit) =>
  `Sua resposta explicou ao usuário como o sistema recebe ou cruza os dados ("${hit.clause.slice(0, 240)}"). Ele não perguntou isso. Reescreva a resposta inteira, no mesmo formato, com os mesmos números e os mesmos blocos, trocando só essa explicação sobre a atualização dos dados por UMA frase curta só com a data, uma vez, no fim do texto ou junto do período: "Dados atualizados até DD/MM." Se o km e as fichas de quebra param em dias diferentes e isso muda a resposta, no máximo: "Km e viagens atualizados até DD/MM; fichas de quebra até DD/MM." Se o período perguntado é depois do último dia atualizado: "Sem dados para este período. Dados atualizados até DD/MM." Use a data que as consultas devolveram. Não escreva "não zero", "fora da conta", "remessa", "planilha", "fonte", "cobertura", "chegou" ou "ainda não chegou", nem quantas fichas ficaram de fora, nem por que o período foi cortado. Mantenha tudo o que não é sobre a atualização dos dados: as regras de negócio (o que conta e o que não conta num indicador, como guincho, carro de apoio e preventivas herdadas), a situação de peças e de carros e os avisos de número estimado, parcial ou provisório. Se o km vai além das fichas de quebra, pode acrescentar: "O MKBF pode cair quando as quebras desses dias entrarem." Continua valendo: dia sem dado não vira zero e você não afirma que nada aconteceu nele.`;

/**
 * A mesma regra, curta, para os prompts que não passam pelo chat (leitura dos cartões, leitura do
 * mês e frase do dia): só a data, em uma frase.
 */
export const COVERAGE_RULE_SHORT =
  'Até quando há dado: quando os números não vão até o fim do período, diga só a data, em UMA frase curta e uma única vez ("Dados atualizados até 20/12."; se o km e as fichas de quebra param em dias diferentes e isso importa, no máximo "Km e viagens atualizados até 20/12; fichas de quebra até 23/12."). Você continua sem tratar dia sem dado como zero e sem afirmar que nada aconteceu nele, mas não explica isso a quem lê: nunca escreva "não zero", "fora da conta", "remessa", "planilha", "fonte", "cobertura", "chegou", "chegaram" ou "ainda não chegou", nem quantas fichas ficaram de fora, nem por que o período foi cortado, nem como o sistema recebe ou cruza os dados. Texto dos dados que começa com "Nota interna (não repita ao usuário)" é só para você: nunca copie. Quando os dados trouxerem "fraseParaOUsuario", a frase é essa. Errado: "De 21/12 a 23/12 ainda é sem dado de km e de viagens, não zero; 44 fichas de quebra desses dias já chegaram e ficam fora da conta até a remessa de km." Certo: "Dados atualizados até 20/12." Errado: "As fichas de quebra ainda não chegaram para parte do período." Certo: "Km atualizado até 19/12; fichas de quebra até 10/12."';
