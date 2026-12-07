import type { PreventiveRangeBand, PreventiveRangeItem } from '@app/shared';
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

/** Tempo que o "Encaixar preventiva" soma à previsão, arredondado como se fala na oficina: "~45min", "~4h", "~1h30". */
export function joinTimeText(minutes: number): string {
  if (minutes <= 0) return 'sem previsão';
  if (minutes < 60) return `~${Math.max(5, Math.round(minutes / 5) * 5)}min`;
  const half = Math.round(minutes / 30) / 2;
  const h = Math.floor(half);
  return half % 1 ? `~${h}h30` : `~${h}h`;
}
