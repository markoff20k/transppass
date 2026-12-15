import type { WidgetSeries } from '@app/shared';

/**
 * MKBF acumulado no período, ponto a ponto: km somados ÷ quebras somadas até o ponto. O MKBF de
 * um dia só existe no dia em que houve quebra (km ÷ 0 nos outros), então a linha dia a dia de um
 * carro ou de um recorte pequeno some; a acumulada sempre desenha e o último ponto é o número do
 * cartão. Antes da primeira quebra não há ponto. Série sem km e quebras por ponto volta como veio.
 */
export function cumulativeMkbf(series: WidgetSeries | null): WidgetSeries | null {
  if (!series || !series.points.some((p) => p.aux && 'km' in p.aux && 'failures' in p.aux)) return series;
  let km = 0;
  let failures = 0;
  return {
    ...series,
    points: series.points.map((p) => {
      km += p.aux?.km ?? 0;
      failures += p.aux?.failures ?? 0;
      return { ...p, value: failures > 0 ? Math.round(km / failures) : null };
    }),
  };
}

/**
 * Média acumulada no período, ponto a ponto, ponderada pelo tamanho de cada ponto (OS liberadas ou
 * quebras do dia, no `aux`). O tempo parado médio de um dia só existe no dia em que uma OS foi
 * liberada; num carro ou recorte a linha dia a dia vira um ou dois pontos soltos. A acumulada
 * desenha sempre e o último ponto é o número do cartão.
 */
export function cumulativeAverage(series: WidgetSeries | null, weightKeys: readonly string[]): WidgetSeries | null {
  if (!series) return series;
  const weightOf = (aux: Record<string, number> | undefined) => {
    for (const k of weightKeys) if (aux && typeof aux[k] === 'number') return aux[k] as number;
    return null;
  };
  if (!series.points.some((p) => weightOf(p.aux) !== null)) return series;
  let sum = 0;
  let n = 0;
  return {
    ...series,
    points: series.points.map((p) => {
      const w = weightOf(p.aux);
      // Com os minutos do ponto (aux.minutos), soma o que parou de fato, inclusive no dia sem quebra;
      // sem eles, recompõe pelo valor do ponto × o peso.
      const minutes = p.aux && typeof p.aux.minutos === 'number' ? p.aux.minutos : null;
      if (minutes !== null) sum += minutes;
      else if (p.value !== null && w) sum += p.value * w;
      if (w) n += w;
      return { ...p, value: n > 0 ? Math.round(sum / n) : null };
    }),
  };
}
