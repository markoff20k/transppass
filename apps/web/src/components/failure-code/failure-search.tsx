import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, Search, X } from 'lucide-react';
import {
  FAILURE_MODES,
  VMRS_SUBSYSTEMS,
  VMRS_SYSTEMS,
  composeFailureCode,
  failureModesFor,
  type FailureModeDef,
  type FrequentFailure,
  type VmrsSubsystemDef,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { useFloating } from '@/components/ui/floating';
import type { FailureCodeValue } from './failure-code.utils';

interface Option {
  key: string;
  mode: FailureModeDef;
  sub: VmrsSubsystemDef;
  systemName: string;
  count: number;
  phrases: string[];
  /** Palavras de cada parte, com o peso dela na relevância. */
  fields: { words: string[]; weight: number }[];
  /** Nome, descrição e palavras do CCO juntos, para a frase inteira valer bônus. */
  text: string;
}

// Sem acento, minúsculo e sem pontuação: "não dá partida" acha "Sem partida / não liga".
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const PAGE = 40;
/** Palavras que não ajudam a achar a falha ("não dá partida" busca por "não" e "partida"). */
const STOP = new Set(['a', 'o', 'e', 'os', 'as', 'da', 'de', 'do', 'das', 'dos', 'na', 'no', 'nas', 'nos', 'em', 'um', 'uma', 'com', 'ao', 'que', 'ta', 'esta']);
const wordsOf = (s: string) => fold(s).split(' ').filter(Boolean);

/**
 * Relevância de uma opção para a busca: cada palavra precisa começar alguma palavra
 * da opção (nome da falha, palavras do CCO e local valem mais que a descrição), e a
 * frase inteira achada no nome, na descrição ou no CCO ganha bônus. Zero = fora.
 */
function scoreOf(o: Option, terms: string[], phrase: string): number {
  let total = 0;
  for (const t of terms) {
    let best = 0;
    for (const f of o.fields) if (f.weight > best && f.words.some((w) => w.startsWith(t))) best = f.weight;
    if (best === 0) return 0;
    total += best;
  }
  return total + (phrase.length >= 6 && o.text.includes(phrase) ? 4 : 0);
}

/** As falhas que a frota mais registra, com as palavras do CCO (180 dias). */
function useFrequentFailures() {
  return useQuery({
    queryKey: ['catalog', 'frequent-failures'],
    queryFn: () => api.get<FrequentFailure[]>('/catalog/frequent-failures'),
    staleTime: 60 * 60_000,
  });
}

/** Todas as combinações Modo × Subsistema válidas, com o que a frota mais usa na frente. */
function useOptions(frequent: FrequentFailure[] | undefined): Option[] {
  return useMemo(() => {
    const systemName = new Map(VMRS_SYSTEMS.map((s) => [s.code, s.name]));
    const byKey = new Map((frequent ?? []).map((f) => [`${f.failureModeCode}|${f.subsystemCode}`, f]));
    const make = (mode: FailureModeDef, sub: VmrsSubsystemDef): Option => {
      const f = byKey.get(`${mode.code}|${sub.code}`);
      const sys = systemName.get(sub.systemCode) ?? '';
      return {
        key: `${mode.code}|${sub.code}`,
        mode,
        sub,
        systemName: sys,
        count: f?.count ?? 0,
        phrases: f?.phrases ?? [],
        fields: [
          { words: wordsOf(mode.name), weight: 3 },
          { words: wordsOf((f?.phrases ?? []).join(' ')), weight: 3 },
          { words: wordsOf(sub.name), weight: 3 },
          { words: wordsOf(sys), weight: 2 },
          { words: wordsOf(mode.description), weight: 1 },
          { words: wordsOf(`${mode.code} ${sub.code} ${mode.code}-${sub.code}`), weight: 1 },
        ],
        text: fold([mode.name, mode.description, ...(f?.phrases ?? [])].join(' ')),
      };
    };
    const all = VMRS_SUBSYSTEMS.flatMap((sub) => failureModesFor(sub.systemCode).map((mode) => make(mode, sub)));
    // Combinação do histórico fora da tabela de modos do sistema também entra.
    const seen = new Set(all.map((o) => o.key));
    for (const f of frequent ?? []) {
      const key = `${f.failureModeCode}|${f.subsystemCode}`;
      const mode = FAILURE_MODES.find((m) => m.code === f.failureModeCode);
      const sub = VMRS_SUBSYSTEMS.find((s) => s.code === f.subsystemCode);
      if (!seen.has(key) && mode && sub) all.push(make(mode, sub));
    }
    return all.sort((a, b) => b.count - a.count || Number(b.sub.isGeneric) - Number(a.sub.isGeneric) || a.mode.name.localeCompare(b.mode.name, 'pt-BR'));
  }, [frequent]);
}

const codeOf = (o: Option) => composeFailureCode(o.mode.code, o.sub.code, null);
const titleOf = (o: Option) => `${o.mode.name} · ${o.sub.name}`;

/**
 * "O que aconteceu?": a falha do jeito que a pessoa fala ("não dá partida", "ar não
 * gela", "porta"). A busca cobre todas as combinações válidas do padrão, com as que a
 * frota mais registra na frente; um clique preenche Modo e Subsistema de uma vez.
 * Antes de digitar, a lista mostra as mais registradas; embaixo, os atalhos de um clique.
 */
export function FailureSearch({ id, value, onChange }: { id: string; value: FailureCodeValue; onChange: (next: FailureCodeValue) => void }) {
  const listId = useId();
  const frequent = useFrequentFailures();
  const options = useOptions(frequent.data);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [limit, setLimit] = useState(PAGE);
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const floating = useFloating(field, open, 360);

  const selected = options.find((o) => o.mode.code === value.failureModeCode && o.sub.code === value.subsystemCode) ?? null;
  const top = useMemo(() => options.filter((o) => o.count > 0).slice(0, 10), [options]);

  const results = useMemo(() => {
    const words = wordsOf(query);
    if (!words.length) return top;
    const terms = words.filter((w) => !STOP.has(w)).length ? words.filter((w) => !STOP.has(w)) : words;
    const phrase = words.join(' ');
    return options
      .map((o) => ({ o, s: scoreOf(o, terms, phrase) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || b.o.count - a.o.count)
      .map((x) => x.o);
  }, [options, query, top]);
  const shown = results.slice(0, limit);

  useEffect(() => {
    setActive(0);
    setLimit(PAGE);
  }, [query, open]);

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
    if (open) listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  const choose = (o: Option) => {
    onChange({ failureModeCode: o.mode.code, subsystemCode: o.sub.code, position: '' });
    setQuery('');
    setOpen(false);
  };

  // Atalhos de um clique: as mais registradas, uma por palavra do CCO.
  const chips = useMemo(() => {
    const used = new Set<string>();
    const out: { option: Option; label: string }[] = [];
    for (const o of top) {
      const label = o.phrases[0] ?? o.mode.name;
      if (used.has(fold(label))) continue;
      used.add(fold(label));
      out.push({ option: o, label });
      if (out.length === 8) break;
    }
    return out;
  }, [top]);

  return (
    <div ref={root} className="fsearch">
      <div className={`tp-combo${open ? ' is-open' : ''}`}>
        <div ref={field} className="tp-combo__field">
          <Search size={14} aria-hidden />
          <input
            id={id}
            className="tp-input"
            role="combobox"
            aria-expanded={open}
            aria-controls={listId}
            aria-autocomplete="list"
            autoComplete="off"
            placeholder={selected ? titleOf(selected) : 'Digite como falaria: não dá partida, ar não gela, porta…'}
            value={open ? query : selected ? titleOf(selected) : ''}
            onFocus={() => setOpen(true)}
            onChange={(e) => {
              setQuery(e.target.value);
              setOpen(true);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); if (active >= shown.length - 2) setLimit((l) => l + PAGE); setActive((a) => Math.min(a + 1, results.length - 1)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
              else if (e.key === 'Enter') { const o = shown.at(active); if (open && o) { e.preventDefault(); choose(o); } }
              else if (e.key === 'Escape') { if (open) { e.stopPropagation(); setOpen(false); setQuery(''); } }
              else if (e.key === 'Tab') setOpen(false);
            }}
          />
          {selected ? (
            <button type="button" className="tp-combo__clear" aria-label="Limpar a falha" onClick={() => { onChange({ failureModeCode: '', subsystemCode: '', position: '' }); setQuery(''); }}>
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
            className="tp-combo__list is-floating fsearch__list"
            style={floating}
            onScroll={(e) => {
              const el = e.currentTarget;
              if (limit < results.length && el.scrollTop + el.clientHeight >= el.scrollHeight - 48) setLimit((l) => l + PAGE);
            }}
          >
            {!query.trim() && top.length > 0 && <li className="fsearch__head">Mais registradas nos últimos 6 meses</li>}
            {!query.trim() && top.length === 0 && <li className="tp-combo__empty">Digite o que aconteceu: ex.: não dá partida, vazamento, porta.</li>}
            {query.trim() && results.length === 0 && <li className="tp-combo__empty">Nada com “{query.trim()}”. Tente outra palavra ou ajuste o código abaixo.</li>}
            {shown.map((o, i) => (
              <li
                key={o.key}
                role="option"
                data-index={i}
                aria-selected={selected?.key === o.key}
                className={`tp-combo__item fsearch__item${i === active ? ' is-active' : ''}${selected?.key === o.key ? ' is-selected' : ''}`}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => { e.preventDefault(); choose(o); }}
              >
                <span className="tp-combo__label"><b>{o.mode.name}</b> · {o.sub.name}</span>
                <span className="tp-combo__hint">
                  {codeOf(o)}
                  {o.phrases.length > 0 && ` · CCO: ${o.phrases.join(', ')}`}
                  {o.count > 0 && ` · ${o.count.toLocaleString('pt-BR')} registros`}
                </span>
              </li>
            ))}
            {results.length > shown.length && <li className="tp-combo__more">{shown.length} de {results.length} · role para ver o resto</li>}
          </ul>,
          document.body,
        )}
      </div>
      {chips.length > 0 && (
        <div className="fsearch__chips" role="group" aria-label="Falhas mais comuns">
          <span className="fsearch__chips-label">Mais comuns:</span>
          {chips.map(({ option, label }) => (
            <button
              key={option.key}
              type="button"
              className={`fsearch__chip${selected?.key === option.key ? ' is-active' : ''}`}
              title={`${titleOf(option)} · ${codeOf(option)}`}
              onClick={() => choose(option)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
