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
  /**
   * Texto fora da lista. Com `onCustom`, o campo aceita o que foi digitado mesmo sem opção
   * correspondente, e as opções passam a ser sugestões. `custom` é o texto em uso.
   */
  custom?: string;
  onCustom?: (text: string) => void;
  /** Linha secundária da opção "Usar …" (ex.: "fora do cadastro"). */
  customHint?: string;
  /** Sem o X de limpar: para o campo que sempre tem uma opção, ou quando limpar não mudaria nada. */
  clearable?: boolean;
}

// Sem acento, minúsculo e sem pontuação ("·", "/", "—"): o texto exibido no campo também acha a opção.
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const display = (o: SearchOption) => `${o.label}${o.hint ? ` · ${o.hint}` : ''}`;

/**
 * Seleção com busca para listas grandes (453 carros, 907 motoristas, 2.500
 * materiais): digita-se parte do nome, código ou placa e a lista filtra.
 * Teclado: setas, Enter escolhe, Esc fecha. Nada fica escondido: rolar até o
 * fim da lista traz os próximos. Sem dependência externa.
 *
 * Com `onCustom` vira campo de texto livre com sugestões: o que se digita já
 * vale enquanto se digita; texto igual ao de uma opção vira a opção, e escolher
 * na lista (clique, ou setas e Enter) troca o texto pela opção.
 */
export function SearchSelect({ id, options, value, onChange, placeholder = 'Buscar…', disabled, max = 40, emptyText = 'Nada encontrado', className, custom = '', onCustom, customHint, clearable = true }: Props) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [limit, setLimit] = useState(max);
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // O foco veio de um clique no campo? Só o clique, a seta e a digitação abrem a lista; foco que
  // chega por código (diálogo abrindo, volta do foco) ou pelo Tab deixa a lista fechada.
  const byPointer = useRef(false);
  // A lista abre por cima de tudo, presa ao campo: num painel baixo ela não fica cortada.
  const floating = useFloating(field, open, 320);

  const selected = useMemo(() => options.find((o) => o.id === value) ?? null, [options, value]);

  const pool = useMemo(() => {
    const q = fold(query.trim());
    const terms = q.split(/\s+/).filter(Boolean);
    return terms.length ? options.filter((o) => { const hay = fold(`${o.label} ${o.hint ?? ''} ${o.keywords ?? ''}`); return terms.every((t) => hay.includes(t)); }) : options;
  }, [options, query]);
  const results = useMemo(() => pool.slice(0, limit), [pool, limit]);

  const free = Boolean(onCustom);
  const typed = query.trim();
  const offerCustom = free && typed.length > 0;

  // Fechar a lista. No texto livre o valor já foi passado a cada tecla: aqui só se limpa a busca.
  const settle = () => {
    if (free && open) setQuery('');
    setOpen(false);
  };
  const settleRef = useRef(settle);
  useEffect(() => {
    settleRef.current = settle;
  });

  const openList = () => {
    // O texto em uso (livre ou o nome da opção) volta para o campo: dá para corrigir sem redigitar.
    if (!open && free && !query) setQuery(selected ? selected.label : custom);
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (root.current && !root.current.contains(t) && !listRef.current?.contains(t)) settleRef.current();
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  // No texto livre nada vem destacado: Enter fica com o que foi digitado, não com a primeira sugestão.
  useEffect(() => {
    setActive(free ? -1 : 0);
    setLimit(max);
  }, [query, open, max, free]);

  const choose = (o: SearchOption) => {
    onChange(o.id);
    if (free) onCustom?.('');
    setQuery('');
    setOpen(false);
  };

  // Texto livre: cada tecla já vale. Igual ao nome de uma opção, vira a opção; senão, é o texto.
  const typeFree = (text: string) => {
    setQuery(text);
    setOpen(true);
    const t = fold(text);
    const exact = t ? options.find((o) => fold(o.label) === t) : undefined;
    if (exact) {
      if (exact.id !== value) onChange(exact.id);
      if (custom) onCustom?.('');
      return;
    }
    if (value) onChange('');
    onCustom?.(text.trim());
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
          // Campo de uma linha não quebra texto: a opção escolhida inteira fica na dica.
          title={selected ? display(selected) : undefined}
          placeholder={selected ? display(selected) : placeholder}
          // No texto livre o campo mostra só o nome da opção: o que se digita depois continua o nome.
          value={open ? query : selected ? (free ? selected.label : display(selected)) : custom}
          onMouseDown={() => {
            byPointer.current = true;
            openList();
          }}
          // Foco sem clique: a lista fica fechada e o texto em uso vem selecionado, para a digitação
          // trocar o texto (e abrir a lista) em vez de emendar nele.
          onFocus={(e) => {
            if (!byPointer.current) e.currentTarget.select();
          }}
          // Sair do campo (Tab) também fecha o texto livre; com o mouse na lista, quem decide é o clique.
          onBlur={() => {
            byPointer.current = false;
            if (free && !listRef.current?.matches(':hover')) settle();
            // Fora do texto livre, sair pelo Tab fecha a lista que a digitação ou a seta abriu.
            else if (!free && !listRef.current?.matches(':hover')) { setOpen(false); setQuery(''); }
          }}
          onChange={(e) => {
            if (free) {
              typeFree(e.target.value);
              return;
            }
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
            if (e.key === 'ArrowDown') { e.preventDefault(); openList(); if (active >= results.length - 2) setLimit((l) => l + max); setActive((a) => Math.min(a + 1, pool.length - 1 + (offerCustom ? 1 : 0))); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, free ? -1 : 0)); }
            else if (e.key === 'Enter') { if (open && active >= 0 && results[active]) { e.preventDefault(); choose(results[active]!); } else if (open && free) { e.preventDefault(); settle(); } }
            // Esc com a lista aberta fecha só a lista: não chega ao diálogo que está por baixo.
            else if (e.key === 'Escape') { if (open) { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); } setOpen(false); setQuery(''); }
            // Lista fechada com uma opção no campo: a letra digitada começa uma busca nova, não emenda no nome.
            else if (!open && !free && selected && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) e.currentTarget.select();
          }}
        />
        {clearable && (selected || (free && custom)) && !disabled && (
          <button type="button" className="tp-combo__clear" aria-label="Limpar" onClick={() => { onChange(''); onCustom?.(''); setQuery(''); }}>
            <X size={13} />
          </button>
        )}
        {/* A seta fica sempre à vista: o campo continua parecendo uma lista depois de escolhido. */}
        <ChevronDown size={14} aria-hidden className="tp-combo__chevron" />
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
          {offerCustom && (
            <li
              role="option"
              aria-selected={typed === custom}
              className={`tp-combo__item tp-combo__custom${active === results.length ? ' is-active' : ''}`}
              onMouseEnter={() => setActive(results.length)}
              onMouseDown={(e) => { e.preventDefault(); settle(); }}
            >
              <span className="tp-combo__label">Usar “{typed}”</span>
              {customHint && <span className="tp-combo__hint">{customHint}</span>}
            </li>
          )}
        </ul>,
        document.body,
      )}
    </div>
  );
}
