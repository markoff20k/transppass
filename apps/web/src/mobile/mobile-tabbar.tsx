import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { UserRound } from 'lucide-react';
import type { UserRole } from '@app/shared';
import { navItemByKey, type NavItem, type NavKey } from '@/components/shell/nav';
import { useI18n } from '@/i18n/i18n.context';
import { DuotomIcon, MobileNavIcon } from './icons';
import { ACCOUNT_PATH, footerShortcutsFor, isCurrentPath, type FooterShortcut } from './shortcuts';
import { closeAllSheets, useOpenSheets } from './sheet-store';

interface Props {
  role: UserRole | undefined;
  /** Os mesmos números do menu lateral: o que está esperando alguém, por tela. */
  counts?: Partial<Record<NavKey, number>>;
  /** Telas cujo contador indica atraso: o número fica roxo. */
  late?: Partial<Record<NavKey, boolean>>;
  menuOpen: boolean;
  onMenu: () => void;
  /** Teclado do celular aberto: o rodapé sai da tela. */
  hidden: boolean;
}

/* Entalhe da barra (medidas da referência aprovada): 70 px de largura, 46 de profundidade,
   cantos de entrada com raio 10 e de fundo com raio 22. A largura é fixa: só as laterais esticam. */
const HALF = 35;
const DEPTH = 46;
const R_IN = 10;
const R_BOTTOM = 22;

function notchTop(w: number): string {
  const cx = w / 2;
  return `M0,0 H${cx - HALF - R_IN} Q${cx - HALF},0 ${cx - HALF},${R_IN} V${DEPTH - R_BOTTOM} Q${cx - HALF},${DEPTH} ${cx - HALF + R_BOTTOM},${DEPTH} H${cx + HALF - R_BOTTOM} Q${cx + HALF},${DEPTH} ${cx + HALF},${DEPTH - R_BOTTOM} V${R_IN} Q${cx + HALF},0 ${cx + HALF + R_IN},0 H${w}`;
}

function notchFill(w: number): string {
  const cx = w / 2;
  return `M${cx - HALF - R_IN},0 Q${cx - HALF},0 ${cx - HALF},${R_IN} V${DEPTH - R_BOTTOM} Q${cx - HALF},${DEPTH} ${cx - HALF + R_BOTTOM},${DEPTH} H${cx + HALF - R_BOTTOM} Q${cx + HALF},${DEPTH} ${cx + HALF},${DEPTH - R_BOTTOM} V${R_IN} Q${cx + HALF},0 ${cx + HALF + R_IN},0 Z`;
}

const shown = (n: number) => (n > 99 ? '99+' : String(n));

/** Rótulo do rodapé: no celular quebra antes da última palavra ("Fila da / garagem"); no tablet, uma linha. */
function TabLabel({ text }: { text: string }) {
  const cut = text.lastIndexOf(' ');
  if (cut < 0) return <span className="m-tab__lb">{text}</span>;
  return (
    <span className="m-tab__lb">
      {text.slice(0, cut)} <br className="m-tab__br" />
      {text.slice(cut + 1)}
    </span>
  );
}

/**
 * Rodapé fixo do casco mobile, com cinco itens:
 * [atalho 1 do perfil] [atalho 2 do perfil] [Dashboard] [Mesa de análise] [Menu].
 * O Dashboard fica no meio, num botão maior e elevado, com entalhe na barra; com uma folha aberta
 * (Menu, Filtrar), o botão baixa para dentro da barra e o entalhe fecha. Tela aberta pelo Menu que
 * não é atalho deixa o item Menu marcado.
 */
export function MobileTabBar({ role, counts, late, menuOpen, onMenu, hidden }: Props) {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const docked = useOpenSheets() > 0;
  const shortcuts = footerShortcutsFor(role);
  const gradient = `m-tabbar-fill-${useId().replace(/:/g, '')}`;

  // A barra é desenhada na medida real dela (a largura do entalhe não estica com a tela).
  const navRef = useRef<HTMLElement>(null);
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return undefined;
    // A caixa inteira, com a área segura do aparelho: quando só ela muda (a barra do navegador
    // recolhe, o aparelho gira), a caixa de conteúdo fica igual e a de borda muda.
    const measure = () => {
      const w = nav.offsetWidth;
      const h = nav.offsetHeight;
      setBox((prev) => (prev && prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(nav, { box: 'border-box' });
    const viewport = window.visualViewport;
    window.addEventListener('resize', measure);
    window.addEventListener('orientationchange', measure);
    viewport?.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('orientationchange', measure);
      viewport?.removeEventListener('resize', measure);
    };
  }, []);

  if (!shortcuts) return null;

  const dashboard = navItemByKey('dashboard');
  const desk = navItemByKey('analysisDesk');
  const paths = [...shortcuts.map((s) => (s.kind === 'screen' ? s.item.to : ACCOUNT_PATH)), dashboard?.to ?? '/', desk?.to ?? ''];
  const current = paths.find((to) => to && isCurrentPath(pathname, to)) ?? null;
  // Nenhum dos quatro é a tela atual: ela foi aberta pelo Menu, que fica marcado.
  const menuOn = menuOpen || current === null;
  const isOn = (to: string) => !menuOpen && current === to;

  const link = (to: string, label: string, icon: ReactNode, key: string, count = 0, isLate = false) => {
    const on = isOn(to);
    return (
      <Link key={key} to={to} className={`m-tab${on ? ' is-active' : ''}`} aria-current={on ? 'page' : undefined} onClick={closeAllSheets}>
        <span className="m-tab__ic">{icon}</span>
        {count > 0 && (
          <b className="m-tab__n" data-tone={isLate ? 'late' : undefined} aria-label={(count === 1 ? t.nav.pendingOne : t.nav.pendingMany).replace('{n}', shown(count))}>
            {shown(count)}
          </b>
        )}
        <TabLabel text={label} />
      </Link>
    );
  };

  const screen = (item: NavItem) => {
    const count = counts?.[item.key] ?? 0;
    return link(item.to, t.nav[item.key], <MobileNavIcon item={item} size={28} />, item.key, count, count > 0 && Boolean(late?.[item.key]));
  };

  const shortcut = (s: FooterShortcut, i: number) =>
    s.kind === 'screen' ? screen(s.item) : link(ACCOUNT_PATH, t.header.profile, <UserRound className="m-ico m-ico--plain" width={28} height={28} strokeWidth={1.75} aria-hidden />, `account-${i}`);

  const homeOn = isOn(dashboard?.to ?? '/');

  return (
    <nav ref={navRef} className={`m-tabbar${docked ? ' is-docked' : ''}${hidden ? ' is-hidden' : ''}`} aria-label={t.mobile.shortcuts} inert={hidden}>
      {box && box.w > 0 && (
        <svg className="m-tabbar__shape" width={box.w} height={box.h} viewBox={`0 0 ${box.w} ${box.h}`} aria-hidden focusable="false">
          <defs>
            <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2={box.h}>
              <stop offset="0" style={{ stopColor: 'var(--shell-chassis-pop)' } as CSSProperties} />
              <stop offset="0.7" style={{ stopColor: 'var(--shell-chassis-hi)' } as CSSProperties} />
              <stop offset="1" style={{ stopColor: 'var(--shell-chassis-lo)' } as CSSProperties} />
            </linearGradient>
          </defs>
          <path d={`${notchTop(box.w)} V${box.h} H0 Z`} fill={`url(#${gradient})`} />
          <path className="m-tabbar__fill" d={notchFill(box.w)} fill={`url(#${gradient})`} />
          <path className="m-tabbar__edge m-tabbar__edge--notch" d={notchTop(box.w)} />
          <path className="m-tabbar__edge m-tabbar__edge--flat" d={`M0,0 H${box.w}`} />
        </svg>
      )}
      {shortcuts.map(shortcut)}
      <Link to={dashboard?.to ?? '/'} className={`m-tab m-tab--home${homeOn ? ' is-active' : ''}`} aria-current={homeOn ? 'page' : undefined} onClick={closeAllSheets}>
        <span className="m-tab__plate">
          <DuotomIcon name="dashboard" size={34} />
          <u aria-hidden />
        </span>
        <span className="m-tab__lb">{t.nav.dashboard}</span>
      </Link>
      {desk && screen(desk)}
      <button type="button" className={`m-tab m-tab--menu${menuOn ? ' is-active' : ''}`} aria-haspopup="dialog" aria-expanded={menuOpen} onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onMenu(); }}>
        <span className="m-tab__ic">
          <DuotomIcon name="menu" size={28} />
        </span>
        <span className="m-tab__lb">{t.mobile.menu}</span>
      </button>
    </nav>
  );
}
