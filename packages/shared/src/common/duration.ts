/**
 * Tempo num formato só, em todo texto do sistema (detalhe de cartão, letreiro, leitura da IA):
 *  - abaixo de 1 hora: "45 min" ("menos de 1 min" quando não chega a um minuto);
 *  - de 1 hora a 99h59: "55h36";
 *  - de 100 horas em diante: horas inteiras com ponto de milhar, "17.866 h".
 * Recebe minutos; valor nulo, negativo ou inválido vira "0 min".
 */
export function formatDuration(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) return '0 min';
  if (minutes < 1) return 'menos de 1 min';
  const total = Math.round(minutes);
  if (total < 60) return `${total} min`;
  if (total < 100 * 60) return `${Math.floor(total / 60)}h${String(total % 60).padStart(2, '0')}`;
  return `${Math.round(total / 60).toLocaleString('pt-BR')} h`;
}
