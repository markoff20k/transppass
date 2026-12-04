import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Paginated, Vehicle } from '@app/shared';
import { api } from '@/lib/api-client';

/**
 * Prefixo do CCO de cada carro ("81" no lote E8, "80" no AR9, mais o número):
 * é como o carro aparece em toda a tela. Vem da mesma lista de carros que os
 * seletores usam, então a consulta é uma só e fica em cache.
 */
export function useCcoPrefixes(): Map<string, string> {
  const vehicles = useQuery({
    queryKey: ['vehicles', 'select'],
    queryFn: () => api.get<Paginated<Vehicle>>('/vehicles?perPage=500'),
    staleTime: 10 * 60_000,
  });
  return useMemo(() => {
    const map = new Map<string, string>();
    for (const v of vehicles.data?.data ?? []) if (v.ccoPrefix) map.set(v.code, v.ccoPrefix);
    return map;
  }, [vehicles.data]);
}

/** O carro em texto corrido (toast, título, opção de lista, filtro): "81759"; sem prefixo, o próprio número. */
export function useCarLabel(): (code: string | null | undefined) => string {
  const prefixes = useCcoPrefixes();
  return useCallback((code) => (code ? prefixes.get(code) ?? code : ''), [prefixes]);
}

/** Começo do prefixo do CCO: 80 (lote AR9) ou 81 (lote E8). */
export type CcoLot = '80' | '81';
export const CCO_LOTS: readonly CcoLot[] = ['80', '81'];

/** O carro passa no seletor 80/81 (vazio deixa passar todos; carro sem prefixo só com "Todos"). */
export function matchesLot(prefixes: Map<string, string>, code: string | null | undefined, lot: CcoLot | ''): boolean {
  return !lot || (prefixes.get(code ?? '') ?? '').startsWith(lot);
}

/** Divide o prefixo em lote (81/80) e número do carro; null quando o carro não tem prefixo. */
export function splitCcoPrefix(code: string, prefix: string | null | undefined): { lot: string; car: string } | null {
  if (!prefix || !prefix.endsWith(code) || prefix.length <= code.length) return null;
  return { lot: prefix.slice(0, prefix.length - code.length), car: code };
}

interface Props {
  code: string | null | undefined;
  /** Quando a tela já tem o prefixo (ficha do carro), dispensa a consulta. */
  prefix?: string | null;
  className?: string;
}

/** O carro como aparece no CCO: "81" (lote) em negrito e o número do carro em peso normal. */
export function CarCode({ code, prefix, className }: Props) {
  const prefixes = useCcoPrefixes();
  if (!code) return null;
  const parts = splitCcoPrefix(code, prefix ?? prefixes.get(code));
  if (!parts) return <span className={['car-code', className].filter(Boolean).join(' ')}>{code}</span>;
  return (
    <span className={['car-code', className].filter(Boolean).join(' ')}>
      <b className="car-code__lot">{parts.lot}</b>
      <span className="car-code__num">{parts.car}</span>
    </span>
  );
}

/** Seletor de carros 80/81 do topo das tabelas e listas de carros. */
export function LotSegmented({ value, onChange }: { value: CcoLot | ''; onChange: (v: CcoLot | '') => void }) {
  const opts: { key: CcoLot | ''; label: string }[] = [{ key: '', label: 'Todos' }, ...CCO_LOTS.map((l) => ({ key: l, label: l }))];
  return (
    <span className="tp-segmented car-lot" role="radiogroup" aria-label="Carros 80 ou 81">
      {opts.map((o) => (
        <button key={o.key || 'all'} type="button" role="radio" aria-checked={value === o.key} className={`tp-segmented__item${value === o.key ? ' is-active' : ''}`} onClick={() => onChange(o.key)}>
          {o.label}
        </button>
      ))}
    </span>
  );
}
