import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Download, FastForward, FlaskConical, Languages, LogOut, Search, SlidersHorizontal, SunMoon, UserRound } from 'lucide-react';
import { USER_ROLE_LABELS, type DemoStatus } from '@app/shared';
import { Theme } from '@app/design-kit';
import { useAuth } from '@/features/auth/use-auth';
import { useTheme } from '@/features/theme/use-theme';
import { useI18n } from '@/i18n/i18n.context';
import { Locale, LOCALE_LABELS } from '@/i18n/dictionaries';
import { navGroupsFor, navItemsFor, type NavGroup, type NavItem, type NavKey } from '@/components/shell/nav';
import { Avatar } from '@/components/ui/avatar';
import { foldText } from '@/lib/table-filters';
import { formatDateTime } from '@/lib/format';
import { MobileSheet } from './mobile-sheet';
import { MobileNavIcon } from './icons';
import { ACCOUNT_PATH, isCurrentPath } from './shortcuts';
import type { InstallMode } from './install';
import type { MobileSimulator } from './use-mobile-simulator';
import { useMobilePicks } from './mobile-shortcuts-sheet';

interface Props {
  open: boolean;
  onClose: () => void;
  counts?: Partial<Record<NavKey, number>>;
  late?: Partial<Record<NavKey, boolean>>;
  simulator: MobileSimulator;
  installMode: InstallMode;
  onInstall: () => void;
  onShortcuts: () => void;
}

const shown = (n: number) => (n > 99 ? '99+' : String(n));

/**
 * Folha do Menu (5º item do rodapé): todas as telas do perfil, nos mesmos grupos e com os mesmos
 * nomes do menu lateral (subitens incluídos), busca "Buscar tela", a tela atual marcada e, no pé,
 * a pessoa com o que no computador fica no cabeçalho e no menu da conta: Minha conta, tema, idioma,
 * Simulação, atalhos, Instalar aplicativo e Sair. No tablet (600 px ou mais) a lista tem duas colunas.
 */
export function MobileMenuSheet({ open, onClose, counts, late, simulator, installMode, onInstall, onShortcuts }: Props) {
  const { user, logout } = useAuth();
  const { t, locale, setLocale } = useI18n();
  const { theme, setTheme } = useTheme();
  const { pathname } = useLocation();
  const [query, setQuery] = useState('');

  // Cada abertura começa sem busca.
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const groups = navGroupsFor(user?.role);
  const allowed = navItemsFor(user?.role);
  const [picks] = useMobilePicks();
  const chosen = picks.map((key) => allowed.find((i) => i.key === key)).filter((i): i is NavItem => Boolean(i));
  const onAccount = isCurrentPath(pathname, ACCOUNT_PATH);

  const q = foldText(query.trim());
  const matches = useMemo(() => {
    if (!q) return null;
    const hit = (item: NavItem, group: NavGroup) => {
      const groupName = group.key === 'home' ? '' : t.nav[group.key];
      return foldText(`${t.nav[item.key]} ${groupName} ${t.nav.searchTerms[item.key] ?? ''}`).includes(q);
    };
    const set = new Set<NavKey>();
    for (const g of groups) for (const i of g.items) for (const row of [i, ...(i.children ?? [])]) if (hit(row, g)) set.add(row.key);
    return set;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, user?.role, t]);
  const accountHit = !q || foldText(`${t.header.profile} ${t.nav.searchTerms.account ?? ''}`).includes(q);
  const nothing = matches !== null && matches.size === 0 && !accountHit;

  const dark = (theme === Theme.SYSTEM ? window.matchMedia('(prefers-color-scheme: dark)').matches : theme === Theme.DARK);

  const row = (item: NavItem, child = false) => {
    if (matches && !matches.has(item.key)) return null;
    const on = isCurrentPath(pathname, item.to);
    const count = counts?.[item.key] ?? 0;
    const isLate = count > 0 && Boolean(late?.[item.key]);
    return (
      <Link key={item.to} to={item.to} className={`m-menu__item${child && !matches ? ' m-menu__item--child' : ''}${on ? ' is-active' : ''}`} aria-current={on ? 'page' : undefined} onClick={onClose}>
        <MobileNavIcon item={item} size={20} />
        <span className="m-menu__label">{t.nav[item.key]}</span>
        {count > 0 && (
          <span className="m-menu__count" data-tone={isLate ? 'late' : undefined} aria-label={(count === 1 ? t.nav.pendingOne : t.nav.pendingMany).replace('{n}', shown(count))}>
            {shown(count)}
          </span>
        )}
      </Link>
    );
  };

  const group = (g: NavGroup) => {
    const rows = g.items.flatMap((i) => [row(i), ...(i.children ?? []).map((c) => row(c, true))]).filter(Boolean);
    if (rows.length === 0) return null;
    return (
      <div key={g.key} className={`m-menu__group${g.key === 'home' ? ' m-menu__group--home' : ''}`}>
        {g.key !== 'home' && <h3 className="m-menu__title">{t.nav[g.key]}</h3>}
        {rows}
      </div>
    );
  };

  const sim = simulator.data;
  const simText = !sim ? '' : sim.phase === 'building' ? t.header.simulatorBuilding : sim.phase === 'clearing' ? t.header.simulatorClearing : sim.enabled ? t.header.simulatorOn : t.header.simulatorOff;

  return (
    <MobileSheet
      open={open}
      onClose={onClose}
      title={t.mobile.menu}
      closeLabel={t.nav.closeMenu}
      className="m-menu"
      top={
        <label className="m-field">
          <Search size={20} aria-hidden />
          <input type="search" className="tp-field-bare" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t.nav.searchScreen} aria-label={t.nav.searchScreen} enterKeyHint="search" autoComplete="off" />
        </label>
      }
    >
      <nav className="m-menu__list" aria-label={t.nav.screens}>
        {groups.filter((g) => g.key === 'home').map(group)}
        {/* Os atalhos que a pessoa escolheu para o celular vêm logo depois do início. */}
        {!q && chosen.length > 0 && (
          <div className="m-menu__group m-menu__group--picked">
            <h3 className="m-menu__title">{t.header.yourShortcuts}</h3>
            {chosen.map((item) => (
              <Link key={`picked-${item.key}`} to={item.to} className="m-menu__item" onClick={onClose}>
                <MobileNavIcon item={item} size={20} />
                <span className="m-menu__label">{t.nav[item.key]}</span>
              </Link>
            ))}
          </div>
        )}
        {groups.filter((g) => g.key !== 'home').map(group)}
        {q && accountHit && (
          <div className="m-menu__group">
            <h3 className="m-menu__title">{t.nav.account}</h3>
            <Link to={ACCOUNT_PATH} className={`m-menu__item${onAccount ? ' is-active' : ''}`} aria-current={onAccount ? 'page' : undefined} onClick={onClose}>
              <UserRound className="m-ico m-ico--plain" width={20} height={20} strokeWidth={1.75} aria-hidden />
              <span className="m-menu__label">{t.header.profile}</span>
            </Link>
          </div>
        )}
      </nav>

      {nothing && (
        <div className="m-empty" role="status">
          <b>{t.nav.searchEmpty}</b>
          {t.nav.searchEmptyHint}
        </div>
      )}

      {!q && (
        <div className="m-menu__foot">
          <hr className="m-menu__sep" />
          <div className="m-menu__who">
            <Avatar name={user?.name} src={user?.avatarUrl} />
            <div>
              <b>{user?.name}</b>
              <span>{user ? (t.header.alertsRoles[user.role] ?? USER_ROLE_LABELS[user.role]) : ''}</span>
            </div>
          </div>
          <div className="m-menu__actions">
            <Link to={ACCOUNT_PATH} className={`m-menu__item${onAccount ? ' is-active' : ''}`} aria-current={onAccount ? 'page' : undefined} onClick={onClose}>
              <UserRound className="m-ico m-ico--plain" width={20} height={20} strokeWidth={1.75} aria-hidden />
              <span className="m-menu__label">{t.header.profile}</span>
            </Link>
            <button type="button" className="m-menu__item" onClick={onShortcuts}>
              <SlidersHorizontal className="m-ico m-ico--plain" width={20} height={20} strokeWidth={1.75} aria-hidden />
              <span className="m-menu__label">{t.header.shortcuts}</span>
            </button>
            {installMode && (
              <button type="button" className="m-menu__item" onClick={onInstall}>
                <Download className="m-ico m-ico--plain" width={20} height={20} strokeWidth={1.75} aria-hidden />
                <span className="m-menu__label">{t.mobile.install}</span>
              </button>
            )}
          </div>

          <div className="m-menu__prefs">
            <div className="m-menu__pref">
              <span className="m-menu__pref-name" id="m-menu-theme">
                <SunMoon className="m-ico m-ico--plain" width={20} height={20} strokeWidth={1.75} aria-hidden />
                {t.header.theme}
              </span>
              <div className="tp-segmented m-seg" role="radiogroup" aria-labelledby="m-menu-theme">
                <button type="button" role="radio" aria-checked={!dark} className={`tp-segmented__item${dark ? '' : ' is-active'}`} onClick={() => setTheme(Theme.LIGHT)}>
                  {t.header.themeLight}
                </button>
                <button type="button" role="radio" aria-checked={dark} className={`tp-segmented__item${dark ? ' is-active' : ''}`} onClick={() => setTheme(Theme.DARK)}>
                  {t.header.themeDark}
                </button>
              </div>
            </div>
            <div className="m-menu__pref">
              <span className="m-menu__pref-name" id="m-menu-lang">
                <Languages className="m-ico m-ico--plain" width={20} height={20} strokeWidth={1.75} aria-hidden />
                {t.header.language}
              </span>
              <div className="tp-segmented m-seg" role="radiogroup" aria-labelledby="m-menu-lang">
                {[Locale.PT_BR, Locale.EN].map((l) => (
                  <button key={l} type="button" role="radio" aria-checked={locale === l} lang={l} className={`tp-segmented__item${locale === l ? ' is-active' : ''}`} onClick={() => setLocale(l)}>
                    {LOCALE_LABELS[l]}
                  </button>
                ))}
              </div>
            </div>
            {sim && simulator.visible && <SimulatorRow sim={sim} simulator={simulator} text={simText} />}
          </div>

          <div className="m-menu__actions">
            <button type="button" className="m-menu__item" onClick={() => { onClose(); void logout(); }}>
              <LogOut className="m-ico m-ico--plain" width={20} height={20} strokeWidth={1.75} aria-hidden />
              <span className="m-menu__label">{t.header.signOut}</span>
            </button>
          </div>
        </div>
      )}
    </MobileSheet>
  );
}

/** Simulação, como no cabeçalho do computador: todos veem se está ligada; ADMIN e PCM ligam, desligam e avançam. */
function SimulatorRow({ sim, simulator, text }: { sim: DemoStatus; simulator: MobileSimulator; text: string }) {
  const { t } = useI18n();
  const busy = Boolean(sim.phase);
  const failed = !busy && Boolean(sim.phaseError);
  return (
    <div className={`m-menu__pref m-menu__pref--sim${sim.enabled ? ' is-on' : ''}`}>
      <span className="m-menu__pref-name" id="m-menu-sim">
        <FlaskConical className="m-ico m-ico--plain" width={20} height={20} strokeWidth={1.75} aria-hidden />
        <span className="m-menu__pref-text">
          <b>{failed ? t.header.simulatorFailed : text}</b>
          {simulator.canToggle && <small>{busy ? t.header.simulatorPhaseHint : t.header.simulatorSwitchHint}</small>}
        </span>
      </span>
      {simulator.canToggle && (
        <button type="button" role="switch" aria-checked={sim.enabled} aria-labelledby="m-menu-sim" className={`tp-switch m-switch${sim.enabled ? ' is-on' : ''}`} disabled={simulator.toggling || busy} onClick={() => simulator.toggle(!sim.enabled)}>
          <i className="tp-switch__knob" />
        </button>
      )}
      {simulator.canToggle && (
        <div className="m-menu__sim-more">
          <p>
            {sim.lastPulseAt
              ? `${t.header.simulatorLastPulse} ${formatDateTime(sim.lastPulseAt)}${sim.lastSteps.length ? ` · ${sim.lastSteps.join(' · ')}` : ''}`
              : t.header.simulatorNoPulse}
          </p>
          <button type="button" className="tp-btn tp-btn--secondary" disabled={!sim.enabled || simulator.pulsing || busy} onClick={simulator.pulse}>
            <FastForward size={16} aria-hidden />
            {simulator.pulsing ? t.header.simulatorAdvancing : t.header.simulatorAdvance}
          </button>
          {failed && (
            <p className="m-menu__sim-error">
              <b>{t.header.simulatorFailedHint}</b> {sim.phaseError}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
