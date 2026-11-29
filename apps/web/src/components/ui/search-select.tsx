import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Search, X } from 'lucide-react';
import { useFloating } from './floating';

export interface SearchOption {
  id: string;
  label: string;
  /** Linha secundária: código, placa, matrícula. Também entra na busca. */
  hint?: string;
  /** Texto extra que só entra na busca (ex.: a descrição do modo de falha). */
  keywords?: string;
}

interface Props {
  id?: string;
  options: SearchOption[];
  value: string;
  onChange: (id: string) => void;
  placeholder?: string;
  disabled?: boolean;
  /** Quantos resultados entram por vez; rolar até o fim traz os próximos. */
  max?: number;
  emptyText?: string;
  className?: string;
}

// Sem acento, minúsculo e sem pontuação ("·", "/", "—"): o texto exibido no campo também acha a opção.
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const display = (o: SearchOption) => `${o.label}${o.hint ? ` · ${o.hint}` : ''}`;

/**
 * Seleção com busca para listas grandes (453 carros, 907 motoristas, 2.500
 * materiais): digita-se parte do nome, código ou placa e a lista filtra.
 * Teclado: setas, Enter escolhe, Esc fecha. Nada fica escondido: rolar até o
 * fim da lista traz os próximos. Sem dependência externa.
 */
export function SearchSelect({ id, options, value, onChange, placeholder = 'Buscar…', disabled, max = 40, emptyText = 'Nada encontrado', className }: Props) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [limit, setLimit] = useState(max);
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // A lista abre por cima de tudo, presa ao campo: num painel baixo ela não fica cortada.
  const floating = useFloating(field, open, 320);

  const selected = useMemo(() => options.find((o) => o.id === value) ?? null, [options, value]);

  const pool = useMemo(() => {
    const q = fold(query.trim());
    const terms = q.split(/\s+/).filter(Boolean);
    return terms.length ? options.filter((o) => { const hay = fold(`${o.label} ${o.hint ?? ''} ${o.keywords ?? ''}`); return terms.every((t) => hay.includes(t)); }) : options;
  }, [options, query]);
  const results = useMemo(() => pool.slice(0, limit), [pool, limit]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (root.current && !root.current.contains(t) && !listRef.current?.contains(t)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  useEffect(() => {
    setActive(0);
    setLimit(max);
  }, [query, open, max]);

  const choose = (o: SearchOption) => {
    onChange(o.id);
    setQuery('');
    setOpen(false);
  };

  return (
    <div ref={root} className={`tp-combo${open ? ' is-open' : ''}${disabled ? ' is-disabled' : ''}${className ? ` ${className}` : ''}`}>
      <div ref={field} className="tp-combo__field">
        <Search size={14} aria-hidden />
        <input
          id={id}
          className="tp-input"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          disabled={disabled}
          // O navegador não sugere o que já foi digitado: a sugestão vira texto sem escolher opção nenhuma.
          autoComplete="off"
          placeholder={selected ? display(selected) : placeholder}
          value={open ? query : selected ? display(selected) : ''}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            // Texto igual ao nome de uma opção (colado ou vindo do navegador) já é a escolha.
            const typed = fold(e.target.value);
            const exact = typed ? options.find((o) => fold(display(o)) === typed || fold(o.label) === typed) : undefined;
            if (exact) {
              choose(exact);
              return;
            }
            setQuery(e.target.value);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); if (active >= results.length - 2) setLimit((l) => l + max); setActive((a) => Math.min(a + 1, pool.length - 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
            else if (e.key === 'Enter') { if (open && results[active]) { e.preventDefault(); choose(results[active]!); } }
            else if (e.key === 'Escape') { setOpen(false); setQuery(''); }
          }}
        />
        {selected && !disabled ? (
          <button type="button" className="tp-combo__clear" aria-label="Limpar" onClick={() => { onChange(''); setQuery(''); }}>
            <X size={13} />
          </button>
        ) : (
          <ChevronDown size={14} aria-hidden className="tp-combo__chevron" />
        )}
      </div>
      {open && createPortal(
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          className="tp-combo__list is-floating"
          style={floating}
          onScroll={(e) => {
            const el = e.currentTarget;
            if (limit < pool.length && el.scrollTop + el.clientHeight >= el.scrollHeight - 48) setLimit((l) => l + max);
          }}
        >
          {results.length === 0 && <li className="tp-combo__empty">{emptyText}</li>}
          {results.map((o, i) => (
            <li
              key={o.id}
              role="option"
              aria-selected={o.id === value}
              className={`tp-combo__item${i === active ? ' is-active' : ''}${o.id === value ? ' is-selected' : ''}`}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => { e.preventDefault(); choose(o); }}
            >
              <span className="tp-combo__label">{o.label}</span>
              {o.hint && <span className="tp-combo__hint">{o.hint}</span>}
            </li>
          ))}
          {pool.length > results.length && (
            <li className="tp-combo__more">{results.length} de {pool.length} · role para ver o resto</li>
          )}
        </ul>,
        document.body,
      )}
    </div>
  );
}
