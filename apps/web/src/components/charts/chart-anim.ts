/**
 * A animação de todos os gráficos do sistema: ao abrir, barras sobem e linhas se desenham; ao
 * trocar período ou filtro, transiciona do valor antigo para o novo. A atualização automática com
 * os mesmos números não mexe em nada (o Recharts anima só a diferença). Ligada mesmo com
 * "reduzir movimento" do sistema: pedido do cliente (12/12/2026).
 */
export const CHART_ANIM = {
  isAnimationActive: true,
  animationDuration: 700,
  animationEasing: 'ease-out',
} as const;
