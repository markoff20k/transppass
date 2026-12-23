import type { BoardInsight } from '@app/shared';
import { coverageJargon } from './coverage-guard';

/**
 * A leitura do mês por regras (metrics/board.service.ts) na forma que a ia.Transppass pode repetir.
 *
 * As regras do quadro descrevem como o dado entra ("as planilhas cobrem o mês até...", "até a
 * próxima remessa", "o km chegou até..."). A ia.Transppass lê esses itens em dois lugares: no chat
 * (quadro_mes, campo leituraDoMes) e como dado do prompt da leitura do mês. Antes de chegar ao
 * modelo, cada item passa por aqui: os de atualização viram só a data, e nos demais sai a frase que
 * narra a mecânica. Nenhum número muda.
 */

interface BoardCut {
  mkbfThrough?: { day: string | null; km?: string | null; by?: string | null } | null;
}

const short = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;

/** Trocas de frase conhecidas: o mesmo fato, sem contar de onde o dado vem. */
const REWRITES: Array<[RegExp, string]> = [
  [/planilha carro-linha-dia incompleta/g, 'dia com números incompletos'],
  [/\bA planilha escala\b/g, 'A escala tem'],
  [/ É dado que faltou, não frota: o cumprimento de frota do dia fica em branco\./g, ' O cumprimento de frota do dia fica em branco.'],
  [/ É o último dia da remessa e pode ter vindo incompleto\./g, ' Os números desse dia podem estar incompletos.'],
  [/ até a escala chegar\./g, '.'],
];

/** As frases do texto, cada uma com a pontuação dela. */
const sentences = (text: string) => text.split(/(?<=[.!?])\s+/).filter((s) => s.trim() !== '');

function plainText(text: string): string {
  const rewritten = REWRITES.reduce((t, [re, to]) => t.replace(re, to), text);
  // O que ainda narrar a mecânica sai: a frase inteira, nunca um pedaço dela.
  return sentences(rewritten)
    .filter((s) => coverageJargon(s) === null)
    .join(' ');
}

/** Um item da leitura por regras, pronto para o modelo ler e repetir. */
export function plainBoardInsight<T extends Pick<BoardInsight, 'kind' | 'date' | 'title' | 'text'>>(item: T, board: BoardCut = {}): T {
  if (item.kind === 'data') {
    if (!item.date) return { ...item, title: plainText(item.title), text: plainText(item.text) };
    const cut = board.mkbfThrough;
    // O item do corte de quebras e MKBF: o dia é o do corte, e ele pode ficar antes do km.
    if (cut?.day && cut.day === item.date && /^(?:Fichas de quebra|Km rodado) até /.test(item.title)) {
      const byFichas = cut.by === 'fichas' && !!cut.km && cut.km > cut.day;
      return {
        ...item,
        title: `Quebras e MKBF atualizados até ${short(cut.day)}`,
        text: byFichas ? `Km atualizado até ${short(cut.km as string)}; fichas de quebra até ${short(cut.day)}.` : `Quebras e MKBF atualizados até ${short(cut.day)}.`,
      };
    }
    return { ...item, title: `Dados atualizados até ${short(item.date)}`, text: `Dados atualizados até ${short(item.date)}.` };
  }
  return { ...item, title: plainText(item.title), text: plainText(item.text) };
}

export const plainBoardInsights = <T extends Pick<BoardInsight, 'kind' | 'date' | 'title' | 'text'>>(items: readonly T[], board: BoardCut = {}): T[] =>
  items.map((i) => plainBoardInsight(i, board)).filter((i) => i.title.trim() !== '' && i.text.trim() !== '');
