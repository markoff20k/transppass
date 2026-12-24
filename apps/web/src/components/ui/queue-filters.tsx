import { Filter as FilterIcon, X } from 'lucide-react';
import type { TableFilters } from '@/lib/table-filters';
import type { QueueFilters } from '@/lib/queue-filters';
import { FleetGroupFilter } from './fleet-group-filter';

/** Barra, linha de filtros e vazio das filas de trabalho; o modelo vem de `useQueueFilters` (lib/queue-filters). */
const nf = (n: number) => n.toLocaleString('pt-BR');

/**
 * Barra embaixo do placar: recorte da frota, contagem com filtro ligado, "Limpar filtros" e "Filtros".
 * Com "Filtros" aberto vem junto o painel de campos empilhados (`QueueFilterPanel`): no celular ele
 * fica no lugar da linha de filtros da tabela, que rola de lado e esconde as colunas do fim;
 * `panel="always"` é para a fila sem tabela (os cartões da Limpeza), em qualquer largura.
 * `toggle={false}` tira o botão "Filtros" (e o painel) enquanto não há tabela para filtrar: fila vazia,
 * carregando ou com erro. O recorte da frota fica.
 */
export function QueueFilterBar<T>({ q, panel = 'narrow', toggle = true }: { q: QueueFilters<T>; panel?: 'narrow' | 'always'; toggle?: boolean }) {
  const { filters, open, setOpen, columnOn } = q;
  return (
    <>
    <div className="gs-bar sq-bar">
      <div className="gs-tools">
        {filters.fleet && <FleetGroupFilter value={filters.fleet.group} onChange={filters.fleet.set} />}
        {columnOn && (
          <>
            <span className="tp-muted">
              <b className="tp-filter-on">
                {nf(filters.rows.length)} de {nf(filters.total)}
              </b>{' '}
              · filtros ligados
            </span>
            <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={filters.clear}>
              <X size={14} aria-hidden /> Limpar filtros
            </button>
          </>
        )}
        {toggle && (
          <button
            type="button"
            className={`tp-btn tp-btn--ghost tp-btn--sm gs-filterbtn${open ? ' is-open' : ''}`}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            title={open ? 'Esconder os filtros' : 'Buscar e filtrar'}
          >
            <FilterIcon size={15} aria-hidden />
            <span>Filtros</span>
          </button>
        )}
      </div>
    </div>
    {toggle && open && <QueueFilterPanel filters={filters} always={panel === 'always'} />}
    </>
  );
}

/**
 * Os mesmos filtros da linha da tabela, um embaixo do outro e com o nome em cima: campos de toque,
 * com letra de 16 px (o iPhone não aproxima a tela ao focar). Some na tela larga, onde vale a linha.
 */
function QueueFilterPanel<T>({ filters, always }: { filters: TableFilters<T>; always: boolean }) {
  const { cols, values, set } = filters;
  return (
    <div className={`sq-fpanel${always ? ' sq-fpanel--always' : ''}`} role="group" aria-label="Filtros">
      {cols.map((col) => {
        if (col.kind === 'none' || col.kind === 'date') return null;
        const label = col.label.charAt(0).toUpperCase() + col.label.slice(1);
        const number = col.kind === 'number';
        return (
          <label key={col.key} className="tp-field">
            <span className="tp-label">{label}</span>
            {col.kind === 'select' ? (
              <select className="tp-select" value={values[col.key] ?? ''} onChange={(e) => set(col.key, e.target.value)}>
                <option value="">{col.all ?? 'Todas'}</option>
                {filters.optionsOf(col.key).map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                className="tp-input tp-input--touch"
                inputMode={number ? 'numeric' : undefined}
                enterKeyHint="search"
                autoComplete="off"
                value={values[col.key] ?? ''}
                onChange={(e) => set(col.key, e.target.value)}
                placeholder={col.placeholder ?? (number ? '>30' : 'Buscar')}
                title={number ? 'Minutos: um número, >30, <10 ou 10-30' : undefined}
              />
            )}
          </label>
        );
      })}
    </div>
  );
}

/**
 * Linha de filtros embaixo dos títulos: um campo por coluna, na ordem da tabela. `spans` diz
 * quantas colunas da tabela cada filtro ocupa (a Limpeza tem uma coluna por item do contrato
 * sob um filtro vazio).
 */
export function QueueFilterRow<T>({ filters, spans }: { filters: TableFilters<T>; spans?: Record<string, number> }) {
  const { cols, values, set } = filters;
  return (
    <tr className="gs-frow">
      {cols.map((col) => {
        const span = spans?.[col.key];
        if (span === 0) return null;
        if (col.kind === 'none' || col.kind === 'date') return <th key={col.key} colSpan={span} aria-hidden />;
        if (col.kind === 'select')
          return (
            <th key={col.key} colSpan={span}>
              <select className="tp-select" value={values[col.key] ?? ''} onChange={(e) => set(col.key, e.target.value)} aria-label={`Filtrar ${col.label}`}>
                <option value="">{col.all ?? 'Todas'}</option>
                {filters.optionsOf(col.key).map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            </th>
          );
        const number = col.kind === 'number';
        return (
          <th key={col.key} colSpan={span}>
            <input
              type="text"
              className="tp-input"
              inputMode={number ? 'numeric' : undefined}
              value={values[col.key] ?? ''}
              onChange={(e) => set(col.key, e.target.value)}
              placeholder={col.placeholder ?? (number ? '>30' : 'Buscar')}
              title={number ? 'Minutos: um número, >30, <10 ou 10-30' : undefined}
              aria-label={`Filtrar ${col.label}`}
            />
          </th>
        );
      })}
    </tr>
  );
}

/** Nenhuma linha passou nos filtros: a tabela fica na tela, com o botão para desfazer. */
export function QueueFilterEmpty<T>({ q, base, colSpan, tv = false, children }: { q: QueueFilters<T>; base: number; colSpan: number; tv?: boolean; children: string }) {
  const { filters } = q;
  if (base === 0 || !filters.active || filters.rows.length > 0) return null;
  return (
    <tr>
      <td colSpan={colSpan} className="sq-empty">
        {children}
        {!tv && (
          <>
            {' '}
            <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={filters.clear}>
              Limpar filtros
            </button>
          </>
        )}
      </td>
    </tr>
  );
}
