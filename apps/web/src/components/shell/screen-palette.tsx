import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { ArrowDown, ArrowUp, Search, UserRound, type LucideIcon } from 'lucide-react';
import { useAuth } from '@/features/auth/use-auth';
import { useI18n } from '@/i18n/i18n.context';
import { navGroupsFor, type NavKey } from './nav';
import { EmptyState } from '@/components/ui/empty-state';
import { IaOrb } from '@/features/ia/ia-orb';

interface Props {
  onClose: () => void;
  counts?: Partial<Record<NavKey, number>>;
}

interface Row {
  id: string;
  to: string;
  icon: LucideIcon;
  /** A marca da ia.Transppass no lugar do ícone (Mesa de análise). */
  mark?: 'ia';
  /** Chave do contador do menu, quando a tela tem um. */
  countKey?: NavKey;
  label: string;
  group: string;
  groupLabel: string;
  /** Texto já sem acento e sem caixa, pronto para comparar. */
  name: string;
  nameWords: string[];
  terms: string;
  termWords: string[];
  groupName: string;
  groupWords: string[];
}

/** Busca sem acento e sem caixa: "manutencao" acha "Manutenção". */
const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const words = (s: string) => s.split(/[^a-z0-9]+/).filter(Boolean);

/**
 * Quão bem a tela responde ao que foi digitado (menor é melhor; null = não aparece).
 * Vale o nome do menu, os outros nomes da tela (sigla, título da página, endereço) e o grupo.
 * Começo de palavra vem antes de trecho no meio: "cad" é o grupo Cadastros antes de "Indicadores".
 * Com uma ou duas letras só conta começo de palavra: "os" é Ordens de serviço, não "Eventos".
 */
function rank(row: Row, q: string): number | null {
  if (row.name.startsWith(q) || row.termWords.includes(q)) return 0;
  if (row.nameWords.some((w) => w.startsWith(q))) return 1;
  if (row.termWords.some((w) => w.startsWith(q)) || (q.includes(' ') && row.terms.includes(q))) return 2;
  if (row.groupWords.some((w) => w.startsWith(q))) return 3;
  if (q.length < 3) return null;
  if (row.name.includes(q)) return 4;
  if (row.terms.includes(q)) return 5;
  if (row.groupName.includes(q)) return 6;
  return null;
}

/**
 * Busca de telas (Ctrl K): lista só as telas que o perfil pode ver, a mesma fonte do menu
 * lateral, mais "Minha conta". Filtra pelo nome da tela, por outros nomes dela ou pelo grupo;
 * setas escolhem, Enter abre, Esc fecha.
 */
export function ScreenPalette({ onClose, counts }: Props) {
  const { user } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const rows = useMemo<Row[]>(() => {
    const extra: Record<string, string> = t.nav.searchTerms;
    const make = (id: string, to: string, icon: LucideIcon, label: string, group: string, groupLabel: string, countKey?: NavKey): Row => {
      const name = fold(label);
      const terms = fold(`${extra[id] ?? ''} ${to.replace(/[/-]+/g, ' ')}`).trim();
      return { id, to, icon, countKey, label, group, groupLabel, name, nameWords: words(name), terms, termWords: words(terms), groupName: fold(groupLabel), groupWords: words(fold(groupLabel)) };
    };
    const screens = navGroupsFor(user?.role).flatMap((g) => {
      const groupLabel = g.key === 'home' ? t.header.home : t.nav[g.key];
      return g.items
        .flatMap((i) => [i, ...(i.children ?? [])])
        .map((item) => ({ ...make(item.key, item.to, item.icon, t.nav[item.key], g.key, groupLabel, item.key), mark: item.mark }));
    });
    // A conta não é item do menu (mora no rodapé dele), mas é tela e todo perfil tem.
    return [...screens, make('account', '/perfil', UserRound, t.header.profile, 'account', t.nav.account)];
  }, [user?.role, t]);

  const q = fold(query.trim()).replace(/\s+/g, ' ');
  const results = useMemo(() => {
    if (!q) return rows;
    return rows
      .map((row, order) => ({ row, order, score: rank(row, q) }))
      .filter((r): r is { row: Row; order: number; score: number } => r.score !== null)
      .sort((a, b) => a.score - b.score || a.order - b.order)
      .map((r) => r.row);
  }, [rows, q]);
  const at = Math.min(selected, Math.max(0, results.length - 1));

  // O foco entra no campo e, ao fechar, volta para onde estava.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = overflow;
      if (before && document.contains(before)) before.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [at, q]);

  const open = (row: Row | undefined) => {
    if (!row) return;
    onClose();
    navigate(row.to);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (results.length) setSelected((at + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
    } else if (e.key === 'Home' && results.length) {
      e.preventDefault();
      setSelected(0);
    } else if (e.key === 'End' && results.length) {
      e.preventDefault();
      setSelected(results.length - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      open(results[at]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'Tab') {
      // O foco não sai do diálogo: a lista se percorre pelas setas.
      e.preventDefault();
    }
  };

  let lastGroup: string | null = null;

  return createPortal(
    <div className="screen-palette" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="screen-palette__box" role="dialog" aria-modal="true" aria-label={t.nav.searchScreen} onKeyDown={onKey}>
        <div className="screen-palette__field">
          <Search strokeWidth={1.75} aria-hidden />
          <input
            ref={inputRef}
            type="text"
            className="screen-palette__input tp-field-bare"
            role="combobox"
            aria-expanded="true"
            aria-controls="screen-palette-list"
            aria-activedescendant={results[at] ? `screen-palette-${results[at].id}` : undefined}
            aria-label={t.nav.searchScreen}
            placeholder={t.nav.searchScreen}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelected(0);
            }}
          />
          <kbd className="screen-palette__kbd">Esc</kbd>
        </div>

        <div ref={listRef} id="screen-palette-list" className="screen-palette__list" role="listbox" aria-label={t.nav.screens}>
          {results.length === 0 ? (
            <EmptyState title={t.nav.searchEmpty} hint={t.nav.searchEmptyHint} />
          ) : (
            results.map((row, i) => {
              const Icon = row.icon;
              const count = row.countKey ? counts?.[row.countKey] ?? 0 : 0;
              // Sem busca, a lista vem agrupada como o menu; buscando, vem por relevância e o
              // grupo aparece ao lado do nome.
              const head = !q && row.group !== lastGroup;
              lastGroup = row.group;
              return (
                <div key={row.id} role="presentation">
                  {head && <div className="screen-palette__group" role="presentation">{row.groupLabel}</div>}
                  <div
                    id={`screen-palette-${row.id}`}
                    role="option"
                    aria-selected={i === at}
                    className="screen-palette__option"
                    onMouseMove={() => i !== at && setSelected(i)}
                    onClick={() => open(row)}
                  >
                    {row.mark === 'ia' ? <IaOrb size={18} className="screen-palette__mark" /> : <Icon strokeWidth={1.75} aria-hidden />}
                    <span>{row.label}</span>
                    {q && row.groupLabel !== row.label && <small>{row.groupLabel}</small>}
                    {count > 0 && <small>{(count === 1 ? t.nav.pendingOne : t.nav.pendingMany).replace('{n}', String(count))}</small>}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="screen-palette__foot" aria-hidden>
          <span>
            <kbd className="screen-palette__kbd"><ArrowUp strokeWidth={2} /></kbd>
            <kbd className="screen-palette__kbd"><ArrowDown strokeWidth={2} /></kbd>
            {t.nav.searchMove}
          </span>
          <span><kbd className="screen-palette__kbd">Enter</kbd>{t.nav.searchOpen}</span>
          <span><kbd className="screen-palette__kbd">Esc</kbd>{t.nav.searchClose}</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
