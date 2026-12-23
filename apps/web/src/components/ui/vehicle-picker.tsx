import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bus, ChevronDown, X } from 'lucide-react';
import { useFloating } from './floating';
import { splitCcoPrefix, useCcoPrefixes } from './car-code';
import { FleetGroupFilter } from './fleet-group-filter';
import { groupLabel, useFleetGroupState, useFleetGroupTest } from '@/lib/fleet-group';

export interface PickerVehicle {
  id: string;
  code: string;
  plate: string;
  model?: string | null;
}

interface Props {
  id?: string;
  vehicles: PickerVehicle[];
  value: string;
  onChange: (id: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Faixa de prefixo do CCO (80000–80099, 81700–81799…); prefixo que não é número vai para "Outros". */
function bandOf(code: string): { key: string; label: string } {
  const n = Number(code);
  if (!Number.isFinite(n)) return { key: 'z', label: 'Outros' };
  const lo = Math.floor(n / 100) * 100;
  const width = Math.max(3, code.length);
  return { key: String(lo).padStart(8, '0'), label: `${String(lo).padStart(width, '0')}–${String(lo + 99).padStart(width, '0')}` };
}

/**
 * Prefixo no botão da grade: lote em negrito, número em peso normal. Sem span
 * por dentro, que o botão já estiliza o span da placa; os pesos vão no elemento.
 */
function PickerCode({ code, prefix }: { code: string; prefix: string }) {
  const parts = splitCcoPrefix(code, prefix);
  if (!parts) return <b>{code}</b>;
  return (
    <b style={{ fontWeight: 400 }}>
      <b style={{ fontWeight: 700 }}>{parts.lot}</b>
      {parts.car}
    </b>
  );
}

/**
 * Escolha do carro: a frota inteira em grade, por faixa de prefixo, e o mesmo
 * campo filtra por prefixo, placa ou modelo. Nada fica escondido atrás de um
 * "refine a busca". Teclado: setas andam na grade, Enter escolhe, Esc fecha;
 * prefixo digitado inteiro já fica marcado.
 */
export function VehiclePicker({ id, vehicles, value, onChange, placeholder = 'Prefixo, placa ou modelo', disabled, className }: Props) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  // A grade abre por cima de tudo, presa ao campo: num painel baixo ela não fica cortada.
  const floating = useFloating(field, open, 440, 6);

  // O carro aparece e se ordena pelo prefixo do CCO ("81759"); a busca aceita também o número do carro.
  const prefixes = useCcoPrefixes();
  const all = useMemo(
    () =>
      vehicles
        .map((v) => ({ ...v, label: prefixes.get(v.code) ?? v.code }))
        .sort((a, b) => a.label.localeCompare(b.label, 'pt-BR', { numeric: true })),
    [vehicles, prefixes],
  );
  const selected = useMemo(() => all.find((v) => v.id === value) ?? null, [all, value]);

  // O recorte da frota (lote, tecnologia, classe, modelo) estreita a grade; fica salvo na conta e
  // vale para todo seletor de carro, como valia o antigo Todos / E8 / AR9.
  const [group, setGroup] = useFleetGroupState('vpick');
  const inGroup = useFleetGroupTest(group);
  const results = useMemo(() => {
    const terms = fold(query.trim()).split(/\s+/).filter(Boolean);
    if (!terms.length && !inGroup) return all;
    return all.filter((v) => {
      if (inGroup && !inGroup(v.code)) return false;
      const hay = fold(`${v.code} ${v.label} ${v.plate} ${v.model ?? ''}`);
      return terms.every((t) => hay.includes(t));
    });
  }, [all, query, inGroup]);

  const groups = useMemo(() => {
    const out: { key: string; label: string; items: { v: (typeof results)[number]; i: number }[] }[] = [];
    results.forEach((v, i) => {
      const b = bandOf(v.label);
      const last = out.at(-1);
      if (last && last.key === b.key) last.items.push({ v, i });
      else out.push({ ...b, items: [{ v, i }] });
    });
    return out;
  }, [results]);

  // Ao filtrar, o prefixo digitado inteiro vem marcado; senão, o primeiro da lista.
  useEffect(() => {
    const q = query.trim();
    const exact = q ? results.findIndex((v) => v.label === q || v.code === q || v.code === q.padStart(v.code.length, '0')) : -1;
    setActive(exact >= 0 ? exact : 0);
  }, [query, results]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      // O painel do recorte da frota abre por portal fora da grade: clicar nele (ou no véu dele, no
      // celular) mexe no recorte, não fecha o seletor de carro.
      if ((t as Element).closest?.('.wfleet__pop, .period__backdrop')) return;
      if (root.current && !root.current.contains(t) && !panel.current?.contains(t)) close();
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  // Abre com o carro escolhido à vista.
  useEffect(() => {
    if (!open || query) return;
    const at = selected ? results.findIndex((v) => v.id === selected.id) : -1;
    if (at >= 0) setActive(at);
    requestAnimationFrame(() => body.current?.querySelector('.is-selected')?.scrollIntoView({ block: 'center' }));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (open) body.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  function close() {
    setOpen(false);
    setQuery('');
  }
  function choose(v: PickerVehicle) {
    onChange(v.id);
    close();
  }
  /** Colunas da grade como o navegador montou, para as setas subirem e descerem uma linha. */
  function columns(): number {
    const grid = body.current?.querySelector('.vpick__grid');
    return grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 1;
  }

  // Prefixo e modelo; a placa entra na busca, mas não se mostra (só a ficha do carro a mostra).
  const shown = selected ? `${selected.label}${selected.model ? ` · ${selected.model}` : ''}` : '';

  return (
    <div ref={root} className={`vpick${open ? ' is-open' : ''}${disabled ? ' is-disabled' : ''}${className ? ` ${className}` : ''}`}>
      <div ref={field} className="vpick__field">
        <Bus size={15} aria-hidden />
        <input
          ref={input}
          id={id}
          className="tp-input"
          role="combobox"
          aria-expanded={open}
          aria-controls={panelId}
          aria-autocomplete="list"
          autoComplete="off"
          disabled={disabled}
          // Campo de uma linha não quebra texto: o prefixo e o modelo inteiros ficam na dica.
          title={shown || undefined}
          placeholder={shown || placeholder}
          value={open ? query : shown}
          // Abre no clique, ao digitar ou na seta para baixo; só receber o foco não abre (o diálogo
          // põe o foco no primeiro campo e a grade apareceria sozinha por cima do formulário).
          onClick={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            const last = results.length - 1;
            if (e.key === 'ArrowRight' && open) { e.preventDefault(); setActive((a) => Math.min(a + 1, last)); }
            else if (e.key === 'ArrowLeft' && open) { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
            else if (e.key === 'ArrowDown') { e.preventDefault(); if (!open) setOpen(true); else setActive((a) => Math.min(a + columns(), last)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - columns(), 0)); }
            else if (e.key === 'Enter') { const v = results.at(active); if (open && v) { e.preventDefault(); choose(v); } }
            // Com o painel do recorte aberto, o Esc fecha só ele (o próprio painel ouve o documento).
            else if (e.key === 'Escape') { if (open && !document.querySelector('.wfleet__pop')) { e.stopPropagation(); close(); } }
            else if (e.key === 'Tab') close();
          }}
        />
        {selected && !disabled ? (
          <button type="button" className="vpick__clear" aria-label="Limpar o carro" onClick={() => { onChange(''); setQuery(''); }}>
            <X size={13} />
          </button>
        ) : (
          <ChevronDown size={14} aria-hidden className="vpick__chevron" />
        )}
      </div>

      {open && createPortal(
        <div ref={panel} id={panelId} className="vpick__panel is-floating" style={floating} role="listbox" aria-label="Carros da frota">
          {/* Campo estreito (gaveta no celular): o botão do recorte desce de linha em vez de vazar. */}
          <div className="vpick__head" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
            <span>
              {query.trim() || inGroup
                ? <><b>{results.length}</b> de {all.length} carros</>
                : <><b>{all.length}</b> carros na frota</>}
            </span>
            {/* Sem roubar o foco do campo: as setas e o Enter seguem andando na grade. O painel do
                recorte é filho daqui na árvore do React, então os cliques nele também não roubam;
                ao aplicar, o painel devolve o foco ao próprio botão e o campo o pega de volta. */}
            <span className="vpick__lot" onMouseDown={(e) => e.preventDefault()}>
              <FleetGroupFilter
                value={group}
                onChange={(g) => {
                  setGroup(g);
                  requestAnimationFrame(() => input.current?.focus());
                }}
              />
            </span>
            <span className="vpick__keys">setas para andar · Enter escolhe · Esc fecha</span>
          </div>
          <div ref={body} className="vpick__body">
            {results.length === 0 && (
              <p className="vpick__empty">
                {query.trim() ? `Nenhum carro com “${query.trim()}”` : 'Nenhum carro'}
                {inGroup ? ` no recorte ${groupLabel(group)}` : ''}.
              </p>
            )}
            {groups.map((g) => (
              <section key={g.key} className="vpick__band">
                <h4 className="vpick__band-name">{g.label} <span>{g.items.length} {g.items.length === 1 ? 'carro' : 'carros'}</span></h4>
                <div className="vpick__grid">
                  {g.items.map(({ v, i }) => (
                    <button
                      key={v.id}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={v.id === value}
                      data-index={i}
                      title={[v.label, v.model].filter(Boolean).join(' · ')}
                      className={`vpick__car${i === active ? ' is-active' : ''}${v.id === value ? ' is-selected' : ''}`}
                      onMouseEnter={() => setActive(i)}
                      onMouseDown={(e) => { e.preventDefault(); choose(v); }}
                    >
                      <PickerCode code={v.code} prefix={v.label} />
                      {v.model && <span>{v.model}</span>}
                    </button>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
