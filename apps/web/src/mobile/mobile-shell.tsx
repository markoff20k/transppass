import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, FlaskConical } from 'lucide-react';
import type { DemoStatus } from '@app/shared';
import { api } from '@/lib/api-client';
import { toast } from '@/lib/toast';
import { brand } from '@/brand/brand';
import { BrandMark } from '@/brand/brand-logo';
import { useAuth } from '@/features/auth/use-auth';
import { useI18n } from '@/i18n/i18n.context';
import { navGroupsFor, type NavKey } from '@/components/shell/nav';
import { usePageHeaderSpec } from '@/components/shell/page-header.context';
import { AlertsCenter } from '@/features/alerts/alerts-center';
import { Avatar } from '@/components/ui/avatar';
import { InfoTip } from '@/components/ui/info-tip';
import { MobileTabBar } from './mobile-tabbar';
import { MobileMenuSheet } from './mobile-menu-sheet';
import { MobileInstallSheet } from './mobile-install-sheet';
import { MobileShortcutsSheet } from './mobile-shortcuts-sheet';
import { ACCOUNT_PATH, isCurrentPath } from './shortcuts';
import { closeAllSheets } from './sheet-store';
import { promptInstall, useInstallMode } from './install';
import { useKeyboardInset } from './use-keyboard-inset';
import { useMobileSimulator } from './use-mobile-simulator';

/** Título com mais letras que isto entra em corpo menor, para caber em duas linhas sem corte. */
const LONG_TITLE = 22;

/**
 * Cabeçalho compacto do casco mobile: marca, título da tela, sininho com contador e a foto da
 * pessoa (Minha conta). O que o cabeçalho do computador tem a mais (atalhos, Simulação, idioma,
 * tema) fica na folha do Menu. Em tela de detalhe (uma OS aberta, o consumo de um carro) a marca
 * dá lugar à seta de voltar para a tela de onde ela saiu.
 */
export function MobileHeader() {
  const { user } = useAuth();
  const { t } = useI18n();
  const spec = usePageHeaderSpec();
  const { pathname } = useLocation();

  // Tela do menu: o nome é o do menu e do rodapé (o mesmo nos três lugares, e já traduzido).
  // Tela de detalhe (uma OS, um carro): o título que ela declara. Sem nenhum dos dois, o nome do sistema.
  const screens = navGroupsFor(user?.role).flatMap((g) => g.items.flatMap((i) => [i, ...(i.children ?? [])]));
  const exact = screens.find((i) => i.to === pathname);
  const under = screens.find((i) => isCurrentPath(pathname, i.to));
  const title = exact ? t.nav[exact.key] : pathname === ACCOUNT_PATH ? t.header.profile : (spec?.title ?? (under ? t.nav[under.key] : brand.system));
  const back = [...(spec?.crumbs ?? [])].reverse().find((c) => Boolean(c.to));

  // Todos veem que a Simulação está ligada (no computador, o botão âmbar do cabeçalho).
  const demo = useQuery({ queryKey: ['demo-status'], queryFn: () => api.get<DemoStatus>('/demo'), staleTime: 30_000 });
  const profileLabel = user?.name ? `${t.header.profile} · ${user.name}` : t.header.profile;

  return (
    <header className={`header m-head${back?.to ? ' m-head--back' : ''}`}>
      {back?.to ? (
        <Link to={back.to} className="m-head__btn m-head__back" aria-label={t.mobile.backTo.replace('{t}', back.label)}>
          <ChevronLeft aria-hidden />
        </Link>
      ) : (
        <Link to="/" className="m-head__brand" aria-label={`${brand.company}: ${t.header.home}`}>
          <BrandMark size={brand.id === 'csc' ? 18 : 19} title="" />
        </Link>
      )}
      {/* O título da tela para o leitor de tela é o <h1> do cabeçalho da página, logo abaixo. */}
      <div className={`m-head__title${title.length > LONG_TITLE ? ' is-long' : ''}`} aria-hidden={spec ? true : undefined}>
        {title}
      </div>
      {spec?.description && (
        <InfoTip label={t.nav.aboutScreen} align="center" className="m-head__about">
          <span className="tp-tip__title">{t.nav.aboutScreen}</span>
          <span className="tp-tip__body">{spec.description}</span>
        </InfoTip>
      )}
      <span className="m-head__spacer" />
      {demo.data?.enabled && (
        <span className="m-head__sim" role="img" aria-label={t.header.simulatorOn} title={t.header.simulatorOn}>
          <FlaskConical aria-hidden />
        </span>
      )}
      <AlertsCenter />
      <Link to={ACCOUNT_PATH} className="m-head__btn m-head__profile" aria-label={profileLabel}>
        <Avatar name={user?.name} src={user?.avatarUrl} />
      </Link>
    </header>
  );
}

interface ChromeProps {
  /** Os mesmos números do menu lateral do computador. */
  counts?: Partial<Record<NavKey, number>>;
  late?: Partial<Record<NavKey, boolean>>;
}

/** Cor da barra do navegador e do aparelho: a do cabeçalho, que muda com o tema. */
function useThemeColor() {
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const head = document.querySelector<HTMLElement>('.m-head');
    if (!meta || !head) return undefined;
    const before = meta.content;
    const paint = () => {
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.fillStyle = getComputedStyle(head).backgroundColor;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      meta.content = `#${[r, g, b].map((v) => (v ?? 0).toString(16).padStart(2, '0')).join('')}`;
    };
    paint();
    // O tema chega ao documento (data-theme, data-contrast no <html>) depois da troca na tela:
    // a cor é lida de novo quando o atributo muda, no quadro seguinte, já com o estilo novo.
    let frame = 0;
    const repaint = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(paint);
    };
    const observer = new MutationObserver(repaint);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-contrast', 'data-brand'] });
    const scheme = window.matchMedia('(prefers-color-scheme: dark)');
    scheme.addEventListener('change', repaint);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      scheme.removeEventListener('change', repaint);
      meta.content = before;
    };
  }, []);
}

/**
 * Viewport do casco mobile: a página ocupa a tela toda do aparelho (`viewport-fit=cover`, com o casco
 * respeitando a área segura) e não encolhe abaixo de 100% (`minimum-scale=1`: o rodapé fica preso
 * ao pé da tela mesmo se uma tela passar da largura). Vale só com o casco montado; ao sair dele
 * (tablet deitado, login) a meta volta a ser a do index.html, que ninguém mais altera.
 */
function useMobileViewport() {
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (!meta) return undefined;
    const before = meta.content;
    meta.content = `${before}, minimum-scale=1.0, viewport-fit=cover`;
    return () => {
      meta.content = before;
    };
  }, []);
}

/**
 * O que o casco mobile tem além do cabeçalho: o rodapé de atalhos e as folhas que saem dele
 * (Menu, Personalizar atalhos, Instalar). É montado pelo AppShell no lugar do menu lateral, só
 * com a janela até 1023 px.
 */
export function MobileChrome({ counts, late }: ChromeProps) {
  const { user } = useAuth();
  const { t } = useI18n();
  const { pathname } = useLocation();
  const [menu, setMenu] = useState(false);
  const [picks, setPicks] = useState(false);
  const [install, setInstall] = useState(false);
  const keyboard = useKeyboardInset();
  const simulator = useMobileSimulator();
  const installMode = useInstallMode();
  useThemeColor();
  useMobileViewport();

  // Trocar de tela fecha o que estiver aberto.
  useEffect(() => {
    setMenu(false);
    setPicks(false);
    setInstall(false);
  }, [pathname]);

  const onMenu = () => {
    if (menu) {
      setMenu(false);
      return;
    }
    closeAllSheets();
    setPicks(false);
    setInstall(false);
    setMenu(true);
  };

  const onInstall = () => {
    setMenu(false);
    if (installMode === 'ios') {
      setInstall(true);
      return;
    }
    void promptInstall().then((accepted) => {
      if (accepted) toast.success(t.mobile.installDone);
    });
  };

  return (
    <>
      <MobileTabBar role={user?.role} counts={counts} late={late} menuOpen={menu} onMenu={onMenu} hidden={keyboard} />
      <MobileMenuSheet
        open={menu}
        onClose={() => setMenu(false)}
        counts={counts}
        late={late}
        simulator={simulator}
        installMode={installMode}
        onInstall={onInstall}
        onShortcuts={() => {
          setMenu(false);
          setPicks(true);
        }}
      />
      <MobileShortcutsSheet open={picks} onClose={() => setPicks(false)} />
      <MobileInstallSheet open={install} onClose={() => setInstall(false)} />
    </>
  );
}
