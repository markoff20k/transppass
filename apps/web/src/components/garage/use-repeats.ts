import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { RepeatChain, RepeatFailures } from '@app/shared';
import { api } from '@/lib/api-client';

const REPEATS_KEY = ['garage', 'advice', 'repeats'];

/** As cadeias abertas da frota, por carro (para o selo da planilha). */
export function useRepeatsByVehicle(): Map<string, RepeatChain[]> {
  const { data } = useQuery({ queryKey: REPEATS_KEY, queryFn: () => api.get<RepeatFailures>('/garage/advice/repeats'), staleTime: 5 * 60_000 });
  return useMemo(() => {
    const m = new Map<string, RepeatChain[]>();
    for (const c of data?.chains ?? []) m.set(c.vehicleId, [...(m.get(c.vehicleId) ?? []), c]);
    return m;
  }, [data]);
}
