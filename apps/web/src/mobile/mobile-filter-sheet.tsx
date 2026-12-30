import { useId, useState } from 'react';
import { Check, SlidersHorizontal } from 'lucide-react';
import type { FilterCol, TableFilters } from '@/lib/table-filters';
import { useI18n } from '@/i18n/i18n.context';
import { MobileSheet } from './mobile-sheet';

const nf = (n: number) => n.toLocaleString('pt-BR');
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** Lista com até este número de opções vira caixas de toque; acima disso, a lista do aparelho. */
const MAX_CHECKS = 8;

type Filterable<T> = Exclude<FilterCol<T>, { kind: 'none' }>;

/** Quantos filtros estão ligados (um por coluna; o período conta uma vez; o recorte da frota conta um). */
export function activeFilterCount<T>(filters: TableFilters<T>): number {
  const { cols, values } = filters;
  const byCol = cols.filter((c) => {
    if (c.kind === 'none') return false;
    if (c.kind === 'date') return Boolean(values[`${c.key}.from`] || values[`${c.key}.to`]);
    return Boolean(values[c.key]);
  }).length;
  return byCol + (filters.fleet?.group ? 1 : 0);
}

/**
 * Botão "Filtrar" com o contador de filtros ligados, mais a folha que ele abre. É a forma pronta
 * para a tela: recebe o `filters` do useTableFilters da página (as mesmas colunas da tabela do
 * computador), criado com a chave do celular para não mexer nos filtros que o computador guarda.
 *
 *   const filters = useTableFilters(mobileKey(isMobile, 'usuarios'), rows, cols);
 *   ...
 *   <MobileFilterButton filters={filters} />
 */
export function MobileFilterButton<T>({ filters, title, className }: { filters: TableFilters<T>; title?: string; className?: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const n = activeFilterCount(filters);
  return (
    <>
      <button
        type="button"
        className={`tp-btn tp-btn--secondary m-filter-btn${className ? ` ${className}` : ''}`}
        onClick={(e) => {
          // No iPhone o toque não leva o foco ao botão: ele é quem recebe o foco de volta ao fechar a folha.
          e.currentTarget.focus({ preventScroll: true });
          setOpen(true);
        }}
        aria-haspopup="dialog"
        aria-label={n ? `${t.mobile.filter}: ${(n === 1 ? t.mobile.filtersOnOne : t.mobile.filtersOnMany).replace('{n}', String(n))}` : undefined}
      >
        <SlidersHorizontal size={18} aria-hidden />
        {t.mobile.filter}
        {n > 0 && <span className="m-filter-btn__n" aria-hidden>{n}</span>}
      </button>
      <MobileFilterSheet filters={filters} open={open} onClose={() => setOpen(false)} title={title} />
    </>
  );
}

/**
 * Folha "Filtrar": um campo por coluna filtrável da tabela. Os valores ficam na chave que a página
 * deu ao useTableFilters (no celular, `m.<tabela>.filters`). O filtro vale assim que é escolhido;
 * "Aplicar" fecha a folha e "Limpar" desliga todos.
 */
export function MobileFilterSheet<T>({ filters, open, onClose, title }: { filters: TableFilters<T>; open: boolean; onClose: () => void; title?: string }) {
  const { t } = useI18n();
  const m = t.mobile;
  const cols = filters.cols.filter((c): c is Filterable<T> => c.kind !== 'none');
  return (
    <MobileSheet
      open={open}
      onClose={onClose}
      title={title ?? m.filter}
      className="m-filter"
      footer={
        <>
          <button type="button" className="tp-btn tp-btn--ghost m-btn--block m-btn--side" onClick={filters.clear} disabled={!filters.active}>
            {m.filterClear}
          </button>
          <button type="button" className="tp-btn tp-btn--primary m-btn--block" onClick={onClose}>
            {m.filterApply}
          </button>
        </>
      }
    >
      <p className="m-filter__count" role="status">
        <b>{nf(filters.rows.length)}</b> {m.filterOf} <b>{nf(filters.total)}</b>
        {filters.active ? ` · ${m.filtersOn}` : ''}
      </p>
      {cols.map((col) => (
        <FilterField key={col.key} col={col} filters={filters} />
      ))}
    </MobileSheet>
  );
}

function FilterField<T>({ col, filters }: { col: Filterable<T>; filters: TableFilters<T> }) {
  const { t } = useI18n();
  const m = t.mobile;
  const id = useId();
  const { values, set } = filters;
  const label = capital(col.label);

  if (col.kind === 'select') {
    const options = filters.optionsOf(col.key);
    const raw = values[col.key] ?? '';
    if (col.multi || options.length <= MAX_CHECKS) {
      const picked = new Set(raw ? (col.multi ? raw.split('|') : [raw]) : []);
      const toggle = (option: string) => {
        if (!col.multi) {
          set(col.key, picked.has(option) ? '' : option);
          return;
        }
        const next = new Set(picked);
        if (next.has(option)) next.delete(option);
        else next.add(option);
        set(col.key, options.filter((o) => next.has(o)).join('|'));
      };
      return (
        <div className="m-filter__group" role="group" aria-labelledby={id}>
          <h3 id={id}>{label}</h3>
          <div className="m-checks">
            {options.map((option) => (
              <button key={option} type="button" className="m-check" aria-pressed={picked.has(option)} onClick={() => toggle(option)}>
                <i aria-hidden>
                  <Check size={14} strokeWidth={3} />
                </i>
                <span>{option}</span>
              </button>
            ))}
          </div>
        </div>
      );
    }
    return (
      <div className="m-filter__group">
        <label htmlFor={id}>{label}</label>
        <select id={id} className="tp-select" value={raw} onChange={(e) => set(col.key, e.target.value)}>
          <option value="">{col.all ?? m.filterAll}</option>
          {options.map((o) => (
            <option key={o} value={o}>{o}</option>
          ))}
        </select>
      </div>
    );
  }

  if (col.kind === 'date') {
    const from = values[`${col.key}.from`] ?? '';
    const to = values[`${col.key}.to`] ?? '';
    return (
      <div className="m-filter__group" role="group" aria-labelledby={id}>
        <h3 id={id}>{label}</h3>
        <div className="m-filter__dates">
          <label>
            <span>{m.filterFrom}</span>
            <input type="date" className="tp-input" value={from} max={to || undefined} onChange={(e) => set(`${col.key}.from`, e.target.value)} />
          </label>
          <label>
            <span>{m.filterTo}</span>
            <input type="date" className="tp-input" value={to} min={from || undefined} onChange={(e) => set(`${col.key}.to`, e.target.value)} />
          </label>
        </div>
      </div>
    );
  }

  const number = col.kind === 'number';
  return (
    <div className="m-filter__group">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="text"
        className="tp-input"
        value={values[col.key] ?? ''}
        onChange={(e) => set(col.key, e.target.value)}
        placeholder={col.placeholder ?? (number ? m.filterNumberExample : m.filterSearch)}
        autoComplete="off"
        enterKeyHint="search"
      />
      {number && <small>{m.filterNumberHint}</small>}
    </div>
  );
}
