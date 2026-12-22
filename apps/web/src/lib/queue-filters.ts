import { useUiState } from '@/features/auth/use-ui-pref';
import { useTableFilters, type FilterCol, type TableFilters } from '@/lib/table-filters';

/**
 * Busca e filtros das filas de trabalho (Triagem, Socorro, Limpeza e Almoxarifado), no padrão da
 * Planilha da Garagem: barra embaixo do placar com o recorte da frota e o botão "Filtros", que abre
 * a linha de filtros por coluna embaixo dos títulos. Tudo salvo na conta (`<key>.filters` e
 * `<key>.filtrosAbertos`); a TV segue o mesmo recorte e diz no rodapé que a lista está filtrada.
 *
 * Um componente só para as quatro filas: a barra, a linha e a mensagem de vazio são as mesmas.
 */
export interface QueueFilters<T> {
  filters: TableFilters<T>;
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Algum filtro de coluna ligado (o recorte da frota tem o próprio botão). */
  columnOn: boolean;
}

export function useQueueFilters<T>(key: string, rows: readonly T[], cols: readonly FilterCol<T>[], car: (row: T) => string | null | undefined): QueueFilters<T> {
  const filters = useTableFilters(key, rows, cols, { car });
  const [open, setOpen] = useUiState<boolean>(`${key}.filtrosAbertos`, false);
  const columnOn = Object.keys(filters.values).some((k) => k !== '_lote' && k !== '_recorte');
  return { filters, open, setOpen, columnOn };
}

/** TV: os filtros salvos por extenso, para quem olha saber que a lista está recortada. */
export function queueFilterText<T>(filters: TableFilters<T>): string {
  return filters.cols
    .flatMap((c) => {
      if (c.kind === 'none' || c.kind === 'date') return [];
      const v = filters.values[c.key];
      return v ? [`${c.label} ${v.split('|').join(', ')}`] : [];
    })
    .concat(filters.fleet?.label ? [`recorte ${filters.fleet.label}`] : [])
    .join(' · ');
}
