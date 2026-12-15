/**
 * Tempo e variação escritos de um jeito só em todo o Dashboard:
 * tempo em "55h36" (ou "40 min" abaixo de uma hora) e variação com o sinal de
 * menos tipográfico, uma casa decimal abaixo de 10 e nenhuma acima.
 */

import { formatMinutes } from '@/lib/format';

const MINUS = '−';

/** Minutos em "55h36"; abaixo de uma hora, "40 min"; de 100 horas em diante, "184 h" (a regra de lib/format). */
export function formatHm(minutes: number): string {
  return formatMinutes(minutes);
}

/** Horas (com fração) em "55h24". */
export function formatHours(hours: number): string {
  return formatHm(hours * 60);
}

/** O número da variação sem sinal: "2,8" abaixo de 10, "35" acima. */
export function formatDeltaAbs(value: number): string {
  const abs = Math.abs(value);
  const digits = abs < 9.95 ? 1 : 0;
  return abs.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Variação com sinal e unidade: "−2,8 pp", "+35%", "0,0%" (o zero sem sinal). O sufixo já traz o espaço, quando tem (" pp"). */
export function formatDelta(value: number, suffix = '%'): string {
  const text = formatDeltaAbs(value);
  if (Number(text.replace(/\./g, '').replace(',', '.')) === 0) return `0,0${suffix}`;
  return `${value > 0 ? '+' : MINUS}${text}${suffix}`;
}

/** Número escrito em pt-BR ("11.064", "55,4") de volta a número. */
const parseBr = (s: string) => Number(s.replace(/\./g, '').replace(',', '.'));

/**
 * O texto que a ia.Transppass redige chega pronto do servidor; antes de mostrar,
 * o tempo e a variação entram no mesmo formato dos cartões ao lado:
 * "55,4 h" vira "55h24", "11.064 min" vira "184h24", "-5%" vira "−5%",
 * "vs." perde o ponto, "p.p." vira "pp" e "p90 12 min" vira "9 em cada 10 em até 12 min".
 * Hora de relógio ("4h", "das 4h à 1h") fica como está.
 */
export function tidyIaText(text: string): string {
  return text
    .replace(/\bp90\s+(?:de\s+)?(\d[\d.]*(?:,\d+)?\s?(?:min|h)\b)/gi, '9 em cada 10 em até $1')
    .replace(/(\d{1,3}(?:\.\d{3})+|\d+)(,\d+)?\s?min(?:utos)?\b/g, (_, int: string, dec?: string) => formatHm(parseBr(`${int}${dec ?? ''}`)))
    // "20,6 h/dia por carro" é taxa, não duração: fica como o cartão escreve (o "/" barra a troca).
    .replace(/(\d{1,3}(?:\.\d{3})+|\d+)(?:(,\d+)\s?h(?:oras)?|\s(?:h|horas))(?![\wÀ-ÿ/])/g, (_, int: string, dec?: string) => formatHours(parseBr(`${int}${dec ?? ''}`)))
    .replace(/(^|[\s(])-(?=\d)/g, `$1${MINUS}`)
    .replace(/\bvs\./g, 'vs')
    .replace(/\bp\.\s?p\.(?=\s+[A-ZÀ-Ý])/g, 'pp.')
    .replace(/\bp\.\s?p\./g, 'pp');
}
