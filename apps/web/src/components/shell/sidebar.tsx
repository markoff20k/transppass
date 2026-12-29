import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { ChevronDown, ChevronsUpDown, LogOut, Search, UserRound, X } from 'lucide-react';
import { USER_ROLE_LABELS } from '@app/shared';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { useI18n } from '@/i18n/i18n.context';
import { brand } from '@/brand/brand';
import { BrandLogo } from '@/brand/brand-logo';
import { navGroupsFor, type NavGroup, type NavItem, type NavKey } from './nav';
import { IaOrb } from '@/features/ia/ia-orb';

interface Props {
  collapsed: boolean;
  onNavigate: () => void;
  /** No mobile a sidebar é gaveta e ganha botão de fechar. */
  drawer: boolean;
  onClose: () => void;
  /** Abre a busca de telas (o mesmo do Ctrl K). */
  onSearch: () => void;
  /** Como o atalho da busca aparece no campo ("Ctrl K"). */
  searchHint: string;
  counts?: Partial<Record<NavKey, number>>;
  /** Telas cujo contador indica atraso: o número fica roxo. */
  late?: Partial<Record<NavKey, boolean>>;
}

/** Grupos que a pessoa recolheu: salvo na conta. Todos nascem abertos. */
const GROUPS_CLOSED_KEY = 'sidebar.groupsClosed';
const NONE_CLOSED: string[] = [];

interface Tip {
  label: string;
  hint?: string;
  count?: string;
  late?: boolean;
  x: number;
  y: number;
}

/** A tela atual é do item quando o endereço é o dele ou está abaixo dele (a mesma regra do NavLink). */
function isCurrent(pathname: string, to: string): boolean {
  return to === '/' ? pathname === '/' : pathname === to || pathname.startsWith(`${to}/`);
}

const shown = (n: number) => (n > 99 ? '99+' : String(n));

export function Sidebar({ collapsed, onNavigate, drawer, onClose, onSearch, searchHint, counts, late }: Props) {
  const { user, logout } = useAuth();
  const { t } = useI18n();
  const { pathname } = useLocation();
  const rail = collapsed && !drawer;

  const groups = navGroupsFor(user?.role);
  const [closedRaw, setClosed] = useUiState<string[]>(GROUPS_CLOSED_KEY, NONE_CLOSED);
  const closed = Array.isArray(closedRaw) ? closedRaw : NONE_CLOSED;
  const toggleGroup = (key: string) => setClosed((prev) => {
    const list = Array.isArray(prev) ? prev : NONE_CLOSED;
    return list.includes(key) ? list.filter((k) => k !== key) : [...list, key];
  });

  const { navRef, scrollRef, listRef, thumbRef, onThumbDown } = useNavScroll(pathname, rail);

  // Dica do menu recolhido: nome da tela e o contador, ao lado do ícone.
  const [tip, setTip] = useState<Tip | null>(null);
  const showTip = (target: EventTarget | null) => {
    if (!rail) return;
    const el = (target as HTMLElement | null)?.closest<HTMLElement>('[data-tip]');
    if (!el) return;
    const box = el.getBoundingClientRect();
    // Item cortado pela borda da lista rolada: a dica aponta para a parte que está à vista.
    const view = el.closest('.sidebar__scroll')?.getBoundingClientRect();
    const top = view ? Math.max(box.top, view.top) : box.top;
    const bottom = view ? Math.min(box.bottom, view.bottom) : box.bottom;
    if (bottom <= top) return;
    setTip({
      label: el.dataset.tip ?? '',
      hint: el.dataset.tipHint,
      count: el.dataset.tipCount,
      late: el.dataset.tipTone === 'late',
      x: box.right + 10,
      y: (top + bottom) / 2,
    });
  };
  const hideTip = useCallback(() => setTip(null), []);
  const onOver = (e: MouseEvent) => showTip(e.target);
  const onOut = (e: MouseEvent) => {
    const el = (e.target as HTMLElement).closest('[data-tip]');
    if (el && !el.contains(e.relatedTarget as Node | null)) hideTip();
  };
  const onFocus = (e: FocusEvent) => {
    if ((e.target as HTMLElement).matches(':focus-visible')) showTip(e.target);
  };
  useEffect(() => {
    if (!rail) hideTip();
  }, [rail, hideTip]);
  useEffect(() => hideTip(), [pathname, hideTip]);

  // Menu da conta: abre acima do nome (menu aberto) ou ao lado do avatar (menu recolhido).
  const userRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ byKeyboard: boolean } | null>(null);
  const [menuAt, setMenuAt] = useState<{ left: number; top: number; width?: number } | null>(null);
  const closeMenu = useCallback((refocus = false) => {
    setMenu(null);
    setMenuAt(null);
    if (refocus) userRef.current?.focus();
  }, []);
  useLayoutEffect(() => {
    if (!menu) return;
    const owner = userRef.current;
    const pop = menuRef.current;
    if (!owner || !pop) return;
    const a = owner.getBoundingClientRect();
    if (rail) setMenuAt({ left: a.right + 10, top: Math.max(8, Math.min(a.bottom, window.innerHeight - 8) - pop.offsetHeight) });
    else setMenuAt({ left: a.left, top: a.top - pop.offsetHeight - 6, width: a.width });
    if (menu.byKeyboard) pop.querySelector<HTMLElement>('[role=menuitem]')?.focus();
  }, [menu, rail]);
  useEffect(() => {
    if (!menu) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeMenu(true);
    };
    const onDown = (e: globalThis.MouseEvent) => {
      const at = e.target as Node;
      if (!menuRef.current?.contains(at) && !userRef.current?.contains(at)) closeMenu();
    };
    const onResize = () => closeMenu();
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', onResize);
    };
  }, [menu, closeMenu]);
  useEffect(() => closeMenu(), [pathname, rail, closeMenu]);
  const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role=menuitem]'));
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };

  const roleLabel = user ? USER_ROLE_LABELS[user.role] : '';

  const renderLink = (it: NavItem, child = false) => {
    const Icon = it.icon;
    const label = t.nav[it.key];
    const count = counts?.[it.key] ?? 0;
    const isLate = count > 0 && Boolean(late?.[it.key]);
    return (
      <NavLink
        key={it.to}
        to={it.to}
        end={it.to === '/'}
        onClick={onNavigate}
        aria-label={rail ? label : undefined}
        data-tip={label}
        data-tip-count={count ? shown(count) : undefined}
        data-tip-tone={isLate ? 'late' : undefined}
        className={({ isActive }) => `sidebar__link${child ? ' sidebar__link--child' : ''}${isActive ? ' is-active' : ''}`}
      >
        {it.mark === 'ia' ? (
          <span className="sidebar__icon sidebar__mark" aria-hidden>
            <IaOrb size={18} />
          </span>
        ) : (
          <Icon className="sidebar__icon" strokeWidth={1.75} aria-hidden />
        )}
        <span className="sidebar__label">{label}</span>
        {count ? <span className="sidebar__count" data-tone={isLate ? 'late' : undefined} data-wide={count > 9 ? 'true' : undefined}>{shown(count)}</span> : null}
      </NavLink>
    );
  };

  const renderGroup = (group: NavGroup) => {
    const rows = group.items.flatMap((i) => [i, ...(i.children ?? [])]);
    const open = !closed.includes(group.key);
    const hasCurrent = rows.some((r) => isCurrent(pathname, r.to));
    const sum = rows.reduce((n, r) => n + (counts?.[r.key] ?? 0), 0);
    const sumLate = rows.some((r) => (counts?.[r.key] ?? 0) > 0 && late?.[r.key]);
    const bodyId = `sidebar-group-${group.key}`;
    return (
      <div key={group.key} className="sidebar__group" data-group={group.key} data-open={open}>
        {group.key !== 'home' && (
          <button
            type="button"
            className="sidebar__group-head"
            aria-expanded={open}
            aria-controls={bodyId}
            data-has-current={hasCurrent && !open ? 'true' : undefined}
            onClick={() => toggleGroup(group.key)}
          >
            <span className="sidebar__group-title">{t.nav[group.key]}</span>
            <ChevronDown className="sidebar__chevron" strokeWidth={2} aria-hidden />
            {sum > 0 && <span className="sidebar__count" data-tone={sumLate ? 'late' : undefined}>{shown(sum)}</span>}
          </button>
        )}
        {/* No trilho aparecem sempre todas as telas, mesmo as de grupo recolhido. */}
        <div className="sidebar__group-body" id={bodyId} inert={!open && !rail}>
          <div className="sidebar__group-in">
            {group.items.map((item) => (
              <div key={item.to} className="sidebar__entry">
                {renderLink(item)}
                {item.children?.map((c) => renderLink(c, true))}
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  };

  return (
    <aside className="sidebar" aria-label={t.nav.mainNav} onMouseOver={onOver} onMouseOut={onOut} onFocus={onFocus} onBlur={hideTip}>
      <div className="sidebar__top">
        <div className="sidebar__brand">
          {/* Sem dica no trilho: ela cobriria o botão de expandir o menu, logo ao lado. */}
          <NavLink to="/" onClick={onNavigate} className="sidebar__logo" aria-label={`${brand.company}: ${t.header.home}`}>
            <BrandLogo height={44} compact={rail} />
          </NavLink>
          {drawer && (
            <button type="button" className="sidebar__close" onClick={onClose} aria-label={t.nav.closeMenu}>
              <X size={18} />
            </button>
          )}
        </div>
        <button
          type="button"
          className="sidebar__search"
          onClick={onSearch}
          aria-label={`${t.nav.searchScreen} (${searchHint})`}
          aria-haspopup="dialog"
          data-tip={t.nav.searchScreen}
          data-tip-hint={searchHint}
        >
          <Search className="sidebar__icon" strokeWidth={1.75} aria-hidden />
          <span className="sidebar__label">{t.nav.searchScreen}</span>
          <kbd className="sidebar__kbd">{searchHint}</kbd>
        </button>
      </div>

      <nav ref={navRef} className="sidebar__nav" aria-label={t.nav.screens}>
        <div ref={scrollRef} className="sidebar__scroll" onScroll={hideTip}>
          <div ref={listRef} className="sidebar__list">{groups.map(renderGroup)}</div>
        </div>
        <i ref={thumbRef} className="sidebar__thumb" aria-hidden onPointerDown={onThumbDown} />
      </nav>

      {/* Quem está conectado — no rodapé, como todo app de mesa; o menu dele leva a Minha conta e a Sair. */}
      <div className="sidebar__bottom">
        <button
          ref={userRef}
          type="button"
          className="sidebar__user"
          aria-haspopup="menu"
          aria-expanded={Boolean(menu)}
          aria-label={rail ? `${user?.name ?? ''}, ${roleLabel}` : undefined}
          data-tip={user?.name}
          data-tip-hint={roleLabel}
          onClick={(e) => {
            hideTip();
            if (menu) closeMenu();
            else setMenu({ byKeyboard: e.detail === 0 });
          }}
        >
          <span className="sidebar__avatar">
            {user?.avatarUrl ? <img src={user.avatarUrl} alt="" /> : initials(user?.name ?? '?')}
          </span>
          <span className="sidebar__user-text">
            <span className="sidebar__user-name">{user?.name}</span>
            <span className="sidebar__user-role">{roleLabel}</span>
          </span>
          {/* R3: Sair mora só no menu da conta; a seta avisa que o nome abre um menu. */}
          <ChevronsUpDown className="sidebar__icon sidebar__user-caret" strokeWidth={1.75} aria-hidden />
        </button>
      </div>

      {menu &&
        createPortal(
          <div
            ref={menuRef}
            className="sidebar-menu"
            role="menu"
            aria-label={t.header.profile}
            style={menuAt ? { left: menuAt.left, top: menuAt.top, width: menuAt.width } : { visibility: 'hidden' }}
            onKeyDown={onMenuKey}
          >
            {rail && (
              <>
                <div className="sidebar-menu__who">
                  <b>{user?.name}</b>
                  <span>{roleLabel}</span>
                </div>
                <hr className="sidebar-menu__sep" />
              </>
            )}
            <Link
              to="/perfil"
              role="menuitem"
              className="sidebar-menu__item"
              onClick={() => {
                closeMenu();
                onNavigate();
              }}
            >
              <UserRound strokeWidth={1.75} aria-hidden />
              <span>{t.header.profile}</span>
            </Link>
            <button
              type="button"
              role="menuitem"
              className="sidebar-menu__item"
              onClick={() => {
                closeMenu();
                void logout();
              }}
            >
              <LogOut strokeWidth={1.75} aria-hidden />
              <span>{t.header.signOut}</span>
            </button>
          </div>,
          document.body,
        )}

      {tip && !menu &&
        createPortal(
          <div className="sidebar-tip" role="tooltip" style={{ left: tip.x, top: tip.y }}>
            <span>{tip.label}</span>
            {tip.hint && <small>{tip.hint}</small>}
            {tip.count && <span className="sidebar__count" data-tone={tip.late ? 'late' : undefined}>{tip.count}</span>}
          </div>,
          document.body,
        )}
    </aside>
  );
}

/**
 * A lista rola por inteiro, com sombra nas pontas e um polegar fino que não ocupa largura.
 * As medidas vão direto no DOM (atributos e estilo): rolar não refaz o menu.
 */
function useNavScroll(pathname: string, rail: boolean) {
  const navRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLElement>(null);

  const sync = useCallback(() => {
    const nav = navRef.current;
    const scroll = scrollRef.current;
    const thumb = thumbRef.current;
    if (!nav || !scroll || !thumb) return;
    const { clientHeight: ch, scrollHeight: sh, scrollTop: top } = scroll;
    const need = sh > ch + 1;
    nav.dataset.up = String(top > 2);
    nav.dataset.down = String(top + ch < sh - 2);
    thumb.dataset.need = String(need);
    if (!need) return;
    const track = ch - 8;
    const h = Math.max(32, Math.round((track * ch) / sh));
    thumb.style.height = `${h}px`;
    thumb.style.transform = `translateY(${4 + ((track - h) * top) / (sh - ch)}px)`;
  }, []);

  useEffect(() => {
    const nav = navRef.current;
    const scroll = scrollRef.current;
    const list = listRef.current;
    if (!nav || !scroll || !list) return undefined;
    let moving: number | undefined;
    const onScroll = () => {
      sync();
      nav.dataset.moving = 'true';
      window.clearTimeout(moving);
      moving = window.setTimeout(() => {
        nav.dataset.moving = 'false';
      }, 700);
    };
    scroll.addEventListener('scroll', onScroll, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    ro?.observe(scroll);
    ro?.observe(list);
    sync();
    return () => {
      scroll.removeEventListener('scroll', onScroll);
      ro?.disconnect();
      window.clearTimeout(moving);
    };
  }, [sync]);

  // A tela atual fica à vista na lista (rola só a lista, nunca a página).
  useEffect(() => {
    const scroll = scrollRef.current;
    const current = scroll?.querySelector<HTMLElement>('.sidebar__link.is-active');
    if (!scroll || !current) return;
    const a = current.getBoundingClientRect();
    const b = scroll.getBoundingClientRect();
    if (a.height === 0) return;
    if (a.top < b.top + 8) scroll.scrollTop -= b.top + 8 - a.top;
    else if (a.bottom > b.bottom - 8) scroll.scrollTop += a.bottom - (b.bottom - 8);
  }, [pathname, rail]);

  // Polegar próprio: arrastar com o mouse rola a lista.
  const onThumbDown = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const scroll = scrollRef.current;
    const thumb = thumbRef.current;
    if (!scroll || !thumb) return;
    e.preventDefault();
    thumb.setPointerCapture(e.pointerId);
    thumb.dataset.drag = 'true';
    const y0 = e.clientY;
    const s0 = scroll.scrollTop;
    const ratio = (scroll.scrollHeight - scroll.clientHeight) / Math.max(1, scroll.clientHeight - 8 - thumb.offsetHeight);
    const move = (ev: PointerEvent) => {
      scroll.scrollTop = s0 + (ev.clientY - y0) * ratio;
    };
    const up = () => {
      thumb.dataset.drag = 'false';
      thumb.removeEventListener('pointermove', move);
      thumb.removeEventListener('pointerup', up);
      thumb.removeEventListener('pointercancel', up);
    };
    thumb.addEventListener('pointermove', move);
    thumb.addEventListener('pointerup', up);
    thumb.addEventListener('pointercancel', up);
  }, []);

  return { navRef, scrollRef, listRef, thumbRef, onThumbDown };
}

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]?.toUpperCase() ?? '').join('');
}
