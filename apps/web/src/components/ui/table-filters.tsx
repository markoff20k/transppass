import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import type { TableFilters } from '@/lib/table-filters';
import { FleetGroupFilter } from './fleet-group-filter';

const nf = (n: number) => n.toLocaleString('pt-BR');

/**
 * Linha de filtros de toda tabela: segunda linha do cabeçalho, um controle
 * embaixo de cada título. O modelo vem de `useTableFilters` em lib/table-filters.
 */
export function FilterRow<T>({
  filters,
  cells,
}: {
  filters: TableFilters<T>;
  /** Controle próprio no lugar do da coluna (pela `key`): o filtro que a tela guarda fora da tabela, como a situação ligada ao indicador do topo. */
  cells?: Readonly<Record<string, ReactNode>>;
}) {
  const { cols, values, set } = filters;
  const ref = useRef<HTMLTableRowElement>(null);
  // A linha gruda logo abaixo dos títulos, e a altura deles muda de tabela para tabela: mede e avisa o CSS.
  useLayoutEffect(() => {
    const head = ref.current?.previousElementSibling;
    const table = ref.current?.closest('table');
    if (!head || !table) return;
    const sync = () => table.style.setProperty('--tp-table-head-h', `${head.getBoundingClientRect().height}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(head);
    return () => observer.disconnect();
  }, []);
  return (
    <tr ref={ref} className="tp-table__filters">
      {cols.map((col) => {
        if (cells && col.key in cells) return <th key={col.key}>{cells[col.key]}</th>;
        if (col.kind === 'none') return <th key={col.key} aria-hidden />;
        if (col.kind === 'select') {
          return (
            <th key={col.key}>
              <select className="tp-select" value={values[col.key] ?? ''} onChange={(e) => set(col.key, e.target.value)} aria-label={`Filtrar por ${col.label}`}>
                <option value="">{col.all ?? 'Todos'}</option>
                {filters.optionsOf(col.key).map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>
            </th>
          );
        }
        if (col.kind === 'date') {
          const from = values[`${col.key}.from`] ?? '';
          const to = values[`${col.key}.to`] ?? '';
          return (
            <th key={col.key}>
              <span className="tp-table__dates">
                <input type="date" className="tp-input" value={from} max={to || undefined} onChange={(e) => set(`${col.key}.from`, e.target.value)} aria-label={`${col.label}: de`} title="De" />
                <input type="date" className="tp-input" value={to} min={from || undefined} onChange={(e) => set(`${col.key}.to`, e.target.value)} aria-label={`${col.label}: até`} title="Até" />
              </span>
            </th>
          );
        }
        const number = col.kind === 'number';
        return (
          <th key={col.key} className={number ? 'is-num' : undefined}>
            <input
              type="text"
              className={`tp-input${number ? ' tp-table__filter-num' : ''}`}
              inputMode={number ? 'numeric' : undefined}
              value={values[col.key] ?? ''}
              onChange={(e) => set(col.key, e.target.value)}
              placeholder={col.placeholder ?? (number ? 'ex.: >30' : 'Buscar')}
              title={number ? 'Um número, >1000, <500 ou 1000-2000' : undefined}
              aria-label={`Filtrar por ${col.label}`}
            />
          </th>
        );
      })}
    </tr>
  );
}

/**
 * O que acompanha os filtros no topo do cartão: quantas linhas passaram e o
 * botão de limpar. Sem filtro, mostra a dica do cartão (`children`), no mesmo
 * lugar, para a tabela não pular quando o primeiro filtro liga.
 */
export function FilterTools<T>({ filters, children }: { filters: TableFilters<T>; children?: ReactNode }) {
  return (
    <span className="tp-filter-tools">
      {filters.fleet && <FleetGroupFilter value={filters.fleet.group} onChange={filters.fleet.set} />}
      {filters.active ? (
        <>
          <span className="tp-muted">
            <b className="tp-filter-on">{nf(filters.rows.length)} de {nf(filters.total)}</b> · filtros ligados
          </span>
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={filters.clear}>
            <X size={14} aria-hidden /> Limpar filtros
          </button>
        </>
      ) : (
        children != null && <span className="tp-muted">{children}</span>
      )}
    </span>
  );
}

/** Linha do corpo quando nenhum registro passa nos filtros: a tabela fica na tela para o filtro ser desfeito. */
export function FilterEmpty<T>({ filters, colSpan, children }: { filters: TableFilters<T>; colSpan: number; children: ReactNode }) {
  if (filters.rows.length > 0 || !filters.active) return null;
  return (
    <tr>
      <td colSpan={colSpan} className="tp-table__empty-row">{children}</td>
    </tr>
  );
}
