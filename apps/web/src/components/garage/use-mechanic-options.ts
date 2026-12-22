import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { TechnicianRow } from '@app/shared';
import { api } from '@/lib/api-client';

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

/** Mecânicos ativos para os painéis: apelido = primeiro nome; dois iguais ganham nome inteiro + matrícula. */
export function useMechanicOptions() {
  const technicians = useQuery({
    queryKey: ['technicians', 'active'],
    queryFn: () => api.get<TechnicianRow[]>('/technicians?onlyActive=true'),
    staleTime: 60_000,
  });
  const options = useMemo(() => {
    const list = (technicians.data ?? []).filter((t) => t.isActive);
    const count = new Map<string, number>();
    for (const t of list) count.set(firstName(t.name), (count.get(firstName(t.name)) ?? 0) + 1);
    return list
      .map((t) => ({ value: t.id, label: (count.get(firstName(t.name)) ?? 0) > 1 ? `${t.name} · ${t.registration}` : firstName(t.name) }))
      .sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));
  }, [technicians.data]);
  return { isLoading: technicians.isLoading, options };
}

/** "André", "André e Bruno", "André, Bruno e Carlos". */
export function namesText(names: string[]): string {
  const list = names.filter(Boolean);
  return list.length <= 1 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} e ${list[list.length - 1]}`;
}
