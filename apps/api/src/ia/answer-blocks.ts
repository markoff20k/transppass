/**
 * Os blocos de dado grandes da resposta da ia.Transppass: `tabela` e `grafico`, que a Mesa de análise
 * abre no quadro. O formato é o contrato com a tela: quem ensina o modelo é o prompt do chat
 * (ia.service.ts), quem escreve sem chave é o provedor simulado e quem lê é a web.
 *
 * Aqui fica o que as travas e o fim da resposta precisam saber desses blocos: o que neles é frase
 * lida pela pessoa (o título e a nota) e o que é dado (as colunas, as linhas e os pontos).
 */

/** Os blocos em que cada linha é um registro: a trava de texto não lê as linhas deles. */
export const DATA_BLOCKS: readonly string[] = ['tabela', 'grafico'];

const FENCE = '```';
const fold = (s: string) => s.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** O nome do bloco a partir da primeira linha depois das crases ("tabela", "Gráfico" → "grafico"). */
export const blockNameOf = (firstLine: string) => fold(firstLine);

export const isDataBlock = (name: string) => DATA_BLOCKS.includes(fold(name));

/** "titulo: ..." e "nota: ...", sem barra vertical: as duas frases que a pessoa lê num bloco de dado. */
const READ_LINE = /^\s*(?:t[ií]tulo|nota)\s*:\s*/i;

/** O título e a nota de um bloco de dado, uma frase por linha, sem o rótulo. */
export function readLinesOfDataBlock(body: readonly string[]): string {
  return body
    .filter((l) => !l.includes('|') && READ_LINE.test(l))
    .map((l) => l.replace(READ_LINE, ''))
    .join('\n');
}

/**
 * O texto sem as linhas de dado dos blocos `tabela` e `grafico`: ficam o título e a nota (frases),
 * saem as colunas, as linhas e os pontos. Os outros blocos seguem como vieram. Serve às travas que
 * leem a resposta inteira à procura de uma frase: célula de tabela não é afirmação da IA.
 */
export function withoutDataRows(text: string): string {
  const parts = text.split(FENCE);
  if (parts.length < 3) return text;
  return parts
    .map((part, i) => {
      // Índice par: fora de bloco. Ímpar: dentro (a primeira linha é o nome do bloco).
      if (i % 2 === 0) return part;
      const [kind = '', ...body] = part.split('\n');
      if (!isDataBlock(kind)) return part;
      return `${kind}\n${readLinesOfDataBlock(body)}\n`;
    })
    .join(FENCE);
}

/** Quantos blocos `tabela` e `grafico` fechados a resposta tem. */
export function dataBlockCount(text: string): number {
  const parts = text.split(FENCE);
  let n = 0;
  // O último pedaço de índice ímpar sem crase de fechamento é bloco aberto: não conta.
  for (let i = 1; i < parts.length - 1; i += 2) if (isDataBlock((parts[i] as string).split('\n')[0] ?? '')) n += 1;
  return n;
}

/** O que a pessoa lê quando a resposta para no teto de tamanho. */
export const CUT_NOTICE = 'A resposta ficou longa e parou aqui. Peça a lista em partes (por lote, por tecnologia ou por faixa) para ver o restante.';

/**
 * A resposta parou no teto de tamanho: se um bloco ficou aberto, a última linha (que pode estar
 * pela metade) sai e o bloco é fechado, para a tela desenhar o que chegou inteiro; no fim entra o
 * aviso de que a resposta parou. Nunca fica tabela cortada no meio de uma célula nem lista
 * incompleta sem aviso.
 */
export function closeCutAnswer(text: string): string {
  const open = text.split(FENCE).length % 2 === 0;
  if (!open) return `${text.trimEnd()}\n\n${CUT_NOTICE}`;
  const at = text.lastIndexOf(FENCE);
  const head = text.slice(0, at);
  const lines = text.slice(at + FENCE.length).split('\n');
  const name = lines[0] ?? '';
  // A última linha só fica se terminou (o texto acabou numa quebra de linha).
  const body = lines.slice(1, text.endsWith('\n') ? undefined : -1).filter((l) => l.trim() !== '');
  // Bloco de dado sem nenhuma linha de registro não se desenha: sai inteiro.
  const rows = body.filter((l) => l.includes('|') && !/^\s*colunas\s*:/i.test(l));
  const keep = isDataBlock(name) ? rows.length > 0 : body.length > 0;
  const closed = keep ? `${head}${FENCE}${name}\n${body.join('\n')}\n${FENCE}` : head.trimEnd();
  return `${closed.trimEnd()}\n\n${CUT_NOTICE}`;
}
