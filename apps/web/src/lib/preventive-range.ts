import { PREVENTIVE_RANGE_BANDS, PREVENTIVE_RANGE_POINT_KM, type PreventiveRangeBand, type PreventiveRangeItem } from '@app/shared';
import { formatNumber } from '@/lib/format';

/** Quanto falta para o km da preventiva, ou quanto passou; vencida conta a partir do limite da tolerância. */
export function gapText(r: PreventiveRangeItem): string {
  if (r.band === 'overdue') return `${formatNumber(-r.kmToLimit)} km além do limite`;
  if (r.kmToTrigger > 0) return `faltam ${formatNumber(r.kmToTrigger)} km`;
  if (r.kmToTrigger === 0) return 'no km da preventiva';
  return `passou ${formatNumber(-r.kmToTrigger)} km`;
}

/** Ordem de urgência da situação na tolerância: vencida primeiro. */
export const BAND_RANK: Record<PreventiveRangeBand, number> = { overdue: 0, limit: 1, due: 2, opportunity: 3 };

/** Situações na ordem de urgência (vencida primeiro): a ordem dos filtros e da legenda. */
export const BANDS_BY_URGENCY: PreventiveRangeBand[] = [...PREVENTIVE_RANGE_BANDS].sort((a, b) => BAND_RANK[a] - BAND_RANK[b]);

/** A cor do selo de cada situação, para o ponto do filtro e da legenda. */
export const BAND_DOT: Record<PreventiveRangeBand, string> = {
  overdue: 'var(--color-pending-solid)',
  limit: 'var(--color-tol-limit-bg)',
  due: 'var(--color-tol-due-bg)',
  opportunity: 'var(--color-tol-opportunity-bg)',
};

const POINT_KM = formatNumber(PREVENTIVE_RANGE_POINT_KM);

/**
 * O que cada situação quer dizer, pela regra da conta (preventiveRangeWindows, na API):
 * a tolerância é a do plano de cada preventiva; "dentro do prazo" é a margem fixa em volta do km dela.
 * Fonte única das dicas dos selos, dos filtros e da legenda.
 */
export const BAND_HELP: Record<PreventiveRangeBand, string> = {
  overdue: 'O carro passou do limite da tolerância do plano sem fazer a preventiva. É a mais urgente.',
  limit: `O carro passou mais de ${POINT_KM} km do km da preventiva e a tolerância do plano está perto de vencer.`,
  due: `O carro chegou ao km da preventiva (até ${POINT_KM} km antes ou depois dele). É a hora de fazer.`,
  opportunity: `Ainda faltam mais de ${POINT_KM} km para o km da preventiva, e o carro já entrou na tolerância do plano: a preventiva já pode ser feita.`,
};

/** O que fazer com o carro que está na oficina com a preventiva na tolerância. */
export const BAND_HELP_ACTION = 'Encaixar preventiva faz o serviço na parada em que o carro já está na oficina.';

/** Tempo que o "Encaixar preventiva" soma à previsão, arredondado como se fala na oficina: "~45min", "~4h", "~1h30". */
export function joinTimeText(minutes: number): string {
  if (minutes <= 0) return 'sem previsão';
  if (minutes < 60) return `~${Math.max(5, Math.round(minutes / 5) * 5)}min`;
  const half = Math.round(minutes / 30) / 2;
  const h = Math.floor(half);
  return half % 1 ? `~${h}h30` : `~${h}h`;
}
