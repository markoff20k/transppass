/**
 * A frase de leitura do mês na tela Preventiva: como o mês está contra a meta, o que ficou para trás
 * e por onde começar. Quem escreve é o sistema, com os números que a tela já mostra (sem IA).
 *
 * Regras de texto:
 *  - só cita o que existe (nada de "0 paradas");
 *  - singular e plural corretos;
 *  - na meta: "Dezembro está na meta: 41 de 45 preventivas feitas na tolerância.";
 *  - sem preventiva planejada no mês (ou sem resposta): "Sem dados para este período";
 *  - o primeiro passo segue a urgência: parada que não aconteceu, kit atrasado, preventiva atrasada.
 */

export interface MonthReadingInput {
  /** Mês da conta, "AAAA-MM". */
  month: string;
  /** Meta de aderência, em %. */
  goal: number;
  /** Executadas ÷ vencidas até hoje, em %; nula quando nada venceu ainda. */
  adherence: number | null;
  /** Janelas do mês (planejadas). Zero = mês sem dados. */
  planned: number;
  /** Das que já venceram, as executadas, e quantas já venceram. */
  executedToDate: number;
  dueToDate: number;
  /** Preventivas do mês que passaram do limite sem serviço. */
  overdue: number;
  /** Paradas programadas cuja data passou sem o carro parar. */
  missedStops: number;
  /** Kits que já deviam estar separados. */
  lateKits: number;
}

export type MonthReadingTone = 'good' | 'warn' | 'pending' | 'none';

export interface MonthReading {
  tone: MonthReadingTone;
  /** A primeira frase, em destaque. */
  lead: string;
  /** O que ficou para trás, em trechos; `late` marca o trecho na cor de atraso. */
  issues: { text: string; late?: boolean }[];
  /** O primeiro passo. */
  step: string | null;
  /** A frase inteira, como o leitor de tela (e o teste) a lê. */
  text: string;
}

export const NO_MONTH_DATA = 'Sem dados para este período';

const MONTHS = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const n = (v: number) => v.toLocaleString('pt-BR');
const pl = (v: number, one: string, many: string) => (v === 1 ? one : many);

/** "a, b e c". */
function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} e ${parts[parts.length - 1]}`;
}

export function monthReading(i: MonthReadingInput | null): MonthReading {
  if (!i || i.planned <= 0) return { tone: 'none', lead: NO_MONTH_DATA, issues: [], step: null, text: NO_MONTH_DATA };
  const name = MONTHS[Number(i.month.slice(5, 7)) - 1] ?? 'O mês';

  let lead: string;
  let onGoal = false;
  if (i.adherence === null || i.dueToDate === 0) {
    lead = `${name} ainda não tem preventiva vencida: ${n(i.planned)} ${pl(i.planned, 'planejada', 'planejadas')} para o mês.`;
    onGoal = true;
  } else if (i.adherence >= i.goal) {
    lead = `${name} está na meta: ${n(i.executedToDate)} de ${n(i.dueToDate)} ${pl(i.dueToDate, 'preventiva feita', 'preventivas feitas')} na tolerância.`;
    onGoal = true;
  } else {
    // Em pontos, com a mesma casa decimal da aderência do indicador ("10,7 pontos abaixo").
    const gap = Math.max(0.1, Math.round((i.goal - i.adherence) * 10) / 10);
    lead = `${name} está ${gap.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} ${gap < 2 ? 'ponto' : 'pontos'} abaixo da meta.`;
  }

  const issues: MonthReading['issues'] = [];
  if (i.overdue > 0) issues.push({ text: `${n(i.overdue)} ${pl(i.overdue, 'preventiva ficou', 'preventivas ficaram')} para trás` });
  if (i.missedStops > 0) issues.push({ text: `${n(i.missedStops)} ${pl(i.missedStops, 'parada não aconteceu', 'paradas não aconteceram')}`, late: true });
  if (i.lateKits > 0) issues.push({ text: `${n(i.lateKits)} ${pl(i.lateKits, 'kit está atrasado', 'kits estão atrasados')}` });

  const step =
    i.missedStops > 0
      ? `Comece reprogramando ${pl(i.missedStops, 'a parada', `as ${n(i.missedStops)} paradas`)}.`
      : i.lateKits > 0
        ? `Comece cobrando ${pl(i.lateKits, 'o kit atrasado', `os ${n(i.lateKits)} kits atrasados`)} do Almoxarifado.`
        : i.overdue > 0
          ? `Comece programando a parada ${pl(i.overdue, 'da preventiva atrasada', `das ${n(i.overdue)} atrasadas`)}.`
          : null;

  const body = issues.length ? `${capitalize(joinList(issues.map((x) => x.text)))}.` : '';
  // Roxo quando há parada que não aconteceu (atraso); verde só com o mês na meta e nada para trás.
  const tone: MonthReadingTone = i.missedStops > 0 ? 'pending' : onGoal && issues.length === 0 ? 'good' : 'warn';
  return { tone, lead, issues, step, text: [lead, body, step].filter(Boolean).join(' ') };
}

function capitalize(s: string): string {
  return s ? s[0]!.toLocaleUpperCase('pt-BR') + s.slice(1) : s;
}
