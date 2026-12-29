import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { PreventiveBurndown } from '@app/shared';
import { api } from '@/lib/api-client';
import { burndownGroupKey } from '@/components/dashboard/preventive-burndown-group';

/**
 * O burndown das preventivas como o Dashboard o consulta (GET /dashboard/preventive-burndown), para a
 * frota inteira: a mesma rota, a mesma conta (aderência até hoje, meta, herdadas fora dos números) e a
 * mesma chave de cache do cartão do Dashboard sem recorte. Um mês só traz a série dia a dia; período
 * de vários meses traz os meses em `history`.
 */
export function useMonthBurndown(month: string, fromMonth: string = month) {
  const range = fromMonth !== month;
  const params = new URLSearchParams({ month });
  if (range) params.set('fromMonth', fromMonth);
  const all = burndownGroupKey(null);
  return useQuery({
    queryKey: range ? ['dashboard', 'preventive-burndown', month, all, '', fromMonth] : ['dashboard', 'preventive-burndown', month, all, ''],
    queryFn: () => api.get<PreventiveBurndown>(`/dashboard/preventive-burndown?${params.toString()}`),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
}

/** "dez/2026" a partir de "2026-12", com os nomes de mês do idioma. */
export function monthText(month: string, months: readonly string[]): string {
  return `${months[Number(month.slice(5, 7)) - 1] ?? month.slice(5, 7)}/${month.slice(0, 4)}`;
}
