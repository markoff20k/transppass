/**
 * A animação de todos os gráficos do sistema: ao abrir, barras sobem e linhas se desenham; ao
 * trocar período ou filtro, transiciona do valor antigo para o novo. A atualização automática com
 * os mesmos números não mexe em nada (o Recharts anima só a diferença). Os gráficos só são
 * desenhados quando entram na tela (useSeen), para a entrada ser vista. Com "reduzir movimento"
 * do sistema nada anima: nem os gráficos, nem as barras de proporção, nem o anel do topo.
 */
const reduceMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export const CHART_ANIM = {
  isAnimationActive: !reduceMotion,
  animationDuration: 700,
  animationEasing: 'ease-out',
} as const;
