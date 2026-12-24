import { VehicleStatus, vehicleStatusLabel, type FleetPanelRow, type VehicleOverview } from '@app/shared';
import { api } from '@/lib/api-client';

/**
 * O texto do selo do carro (124 px, até 15 letras): o estado inteiro fica na dica do selo.
 * "Aguardando triagem" não cabe no selo; nele, a fila em que o carro está: "Triagem".
 */
export function chipLabel(v: { status: VehicleStatus; readyToRelease?: boolean | null }): string {
  if (!v.readyToRelease && v.status === VehicleStatus.AWAITING_TRIAGE) return 'Triagem';
  return vehicleStatusLabel(v);
}

/** A ficha do carro: mesma consulta da página do carro, então o cache é compartilhado. */
export const overviewQuery = (id: string) => ({
  queryKey: ['vehicle', 'overview', id] as const,
  queryFn: () => api.get<VehicleOverview>(`/vehicles/${id}/overview`),
  staleTime: 30_000,
});

export type ReadingTone = 'fresh' | 'aging' | 'stale';

/**
 * Como o carro está de odômetro. É o que o operador precisa ler de relance:
 * "lido hoje" está em dia; "ontem" ainda vale; acima do limite do RF-14 a
 * projeção de km fica desatualizada e o carro pede um lançamento.
 */
export function readingOf(row: FleetPanelRow): { tone: ReadingTone; text: string } {
  const d = row.daysSinceLastReading;
  if (d === null) return { tone: 'stale', text: 'sem leitura de km' };
  if (row.isKmDegraded) return { tone: 'stale', text: `odômetro há ${d} dias` };
  if (d === 0) return { tone: 'fresh', text: 'odômetro lido hoje' };
  if (d === 1) return { tone: 'aging', text: 'odômetro lido ontem' };
  return { tone: 'aging', text: `odômetro há ${d} dias` };
}
