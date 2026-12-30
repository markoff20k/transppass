import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { EventStatus, type CleaningQueue, type Paginated, type FailureEventSummary } from '@app/shared';
import { api } from '@/lib/api-client';
import { Sidebar } from './sidebar';
import { Header } from './header';
import { ScreenPalette } from './screen-palette';
import { IaProvider, useIa } from '@/features/ia/ia.context';
import { IaPanel } from '@/features/ia/ia-panel';
import { IaChatProvider } from '@/features/ia/ia-chat.context';
import { MESA_PATH } from '@/features/ia/mesa-state';
import { IaEdgeTab } from '@/features/ia/ia-edge-tab';
import { PageHeaderContext, createPageHeaderActionsStore, usePageHeaderActions, type PageHeaderSpec } from './page-header.context';
import { Toaster } from '@/components/ui/toaster';
import { FetchBar } from './fetch-bar';
import { useLiveUpdates } from '@/lib/live';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { useAlertToasts } from '@/features/alerts/use-alert-toasts';
import { InfoTip } from '@/components/ui/info-tip';
import { useI18n } from '@/i18n/i18n.context';
import { useMobileShell } from '@/mobile/use-is-mobile';
import { MobileChrome, MobileHeader } from '@/mobile/mobile-shell';

/** Menu recolhido: salvo na conta (preferences.ui), com a mesma chave de antes. */
const COLLAPSE_KEY = 'tp.sidebar.collapsed';
const DRAWER_BREAKPOINT = 1024;

/**
 * Até 21/12/2026 a escolha ficava só no navegador. A cópia antiga é levada para a conta uma
 * única vez (se a conta ainda não tem a escolha) e apagada: depois disso nada do menu fica no
 * navegador, e o menu abre igual em qualquer aparelho.
 */
function takeLegacyCollapsed(): boolean {
  try {
    const was = localStorage.getItem(COLLAPSE_KEY) === '1';
    localStorage.removeItem(COLLAPSE_KEY);
    return was;
  } catch {
    return false;
  }
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
/** Como os atalhos aparecem nos rótulos. */
const SEARCH_HINT = IS_MAC ? '⌘ K' : 'Ctrl K';
const COLLAPSE_HINT = IS_MAC ? '⌘ B' : 'Ctrl B';

/** Campo de texto em foco: o atalho é dele (busca, filtro, pergunta à IA, editor). */
function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.tagName !== 'INPUT') return false;
  return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color'].includes((el as HTMLInputElement).type);
}

/**
 * Diálogo, gaveta ou painel suspenso aberto (filtro de coluna, avisos, período, seletor de frota):
 * trocar de tela por baixo perderia o que está sendo preenchido, e o painel ficaria por cima da busca.
 */
const hasLayerOpen = () => Boolean(document.querySelector('.tp-modal-layer, .tp-drawer, [role="dialog"], [aria-modal="true"]'));

/**
 * Shell: sidebar + header + subheader + conteúdo.
 *
 * Dois modos de sidebar, decididos pela largura da tela:
 *   ≥ 1024px  fixa — expandida ou recolhida em trilho, preferência guardada
 *   < 1024px  gaveta sobre o conteúdo, fecha ao navegar, no Esc e no véu
 */
export function AppShell() {
  return (
    <IaProvider>
      <IaChatProvider>
        <ShellInner />
      </IaChatProvider>
    </IaProvider>
  );
}

function ShellInner() {
  const { user: me } = useAuth();
  useLiveUpdates(me?.id);
  useAlertToasts();
  const ia = useIa();
  const { t } = useI18n();
  const location = useLocation();
  const [collapsedPref, setCollapsed] = useUiState<boolean | null>(COLLAPSE_KEY, null);
  const collapsed = collapsedPref === true;
  const migrate = useRef({ pref: collapsedPref, set: setCollapsed });
  migrate.current = { pref: collapsedPref, set: setCollapsed };
  useEffect(() => {
    if (takeLegacyCollapsed() && migrate.current.pref === null) migrate.current.set(true);
  }, []);
  const [palette, setPalette] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [isNarrow, setIsNarrow] = useState(() => window.innerWidth < DRAWER_BREAKPOINT);
  const [spec, setSpecState] = useState<PageHeaderSpec | null>(null);
  // Casco do celular e do tablet em pé (até 1023 px): rodapé de atalhos no lugar do menu lateral.
  // De 1024 px para cima é sempre falso, e nada abaixo muda. O abastecedor não tem menu no navegador.
  const mobile = useMobileShell();

  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${DRAWER_BREAKPOINT - 1}px)`);
    const onChange = () => {
      setIsNarrow(mq.matches);
      if (!mq.matches) setDrawer(false);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Gaveta fecha ao navegar e no Esc.
  useEffect(() => {
    setDrawer(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setDrawer(false);
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [drawer]);

  const toggleCollapse = useCallback(() => {
    setCollapsed((v) => v !== true);
  }, [setCollapsed]);

  // Atalhos do shell: Ctrl K abre a busca de telas, Ctrl B recolhe o menu. Nenhum dos dois
  // age com um campo de texto em foco nem com diálogo, gaveta ou painel suspenso aberto.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key !== 'k' && key !== 'b') return;
      if (key === 'k' && palette) {
        e.preventDefault();
        setPalette(false);
        return;
      }
      if (palette || isTyping(e.target)) return;
      if (key === 'b' && isNarrow) return;
      // Fora de campo de texto o atalho é do sistema: o navegador não leva o foco para a barra dele.
      e.preventDefault();
      if (hasLayerOpen()) return;
      if (key === 'k') setPalette(true);
      else toggleCollapse();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [palette, isNarrow, toggleCollapse]);

  // A busca fecha ao trocar de tela.
  useEffect(() => {
    setPalette(false);
  }, [location.pathname]);

  const setSpec = useCallback((next: PageHeaderSpec | null) => setSpecState(next), []);
  const [actionsStore] = useState(createPageHeaderActionsStore);
  const headerCtx = useMemo(() => ({ spec, setSpec, actions: actionsStore }), [spec, setSpec, actionsStore]);

  // Contadores da sidebar: o que está esperando alguém.
  const pendingTriage = useQuery({
    queryKey: ['events', 'pending-triage', 'count'],
    queryFn: () =>
      api.get<Paginated<FailureEventSummary>>('/events?pendingTriage=true&perPage=1'),
    refetchInterval: 30_000,
    select: (d) => d.meta.total,
  });
  const fieldActive = useQuery({
    queryKey: ['events', 'field', 'count'],
    queryFn: () =>
      api.get<Paginated<FailureEventSummary>>(
        `/events?status=${EventStatus.FIELD_SERVICE}&perPage=1`,
      ),
    refetchInterval: 30_000,
    select: (d) => d.meta.total,
  });
  // OS abertas: carros presos na garagem, da abertura à liberação (o mesmo número do cartão da página).
  // Limpeza: carros esperando ou em limpeza (os limpos, à espera da liberação, não contam).
  const { user } = useAuth();
  const seesCleaning = ['ADMIN', 'LIMPEZA', 'MANUTENCAO', 'PCM', 'INSPETOR'].includes(user?.role ?? '');
  const pendingCleaning = useQuery({
    queryKey: ['work-orders', 'cleanings'],
    queryFn: () => api.get<CleaningQueue>('/work-orders/cleanings'),
    refetchInterval: 30_000,
    enabled: seesCleaning,
    select: (d) => d.items.filter((i) => i.status !== 'DONE').length,
  });
  // A conta é a do Dashboard: a OS ligada (limpeza do encerramento, preventiva encaixada) e a OS de
  // limpeza ficam fora. Há OS com o prazo vencido: o contador fica roxo (atraso é roxo em toda tela).
  const openWorkOrders = useQuery({
    queryKey: ['work-orders', 'open', 'count'],
    queryFn: () => api.get<{ open: number; overdue: number }>('/work-orders/open-count'),
    refetchInterval: 30_000,
  });
  const counts = { triage: pendingTriage.data ?? 0, field: fieldActive.data ?? 0, workOrders: openWorkOrders.data?.open ?? 0, cleaning: pendingCleaning.data ?? 0 };

  const classes = ['shell'];
  if (collapsed && !isNarrow) classes.push('shell--collapsed');
  if (drawer) classes.push('shell--drawer');
  // Na Mesa de análise a conversa é a própria tela: o painel lateral e o botão flutuante não aparecem.
  const onMesa = location.pathname === MESA_PATH;
  if (ia.open && !onMesa) classes.push('shell--ia');
  if (onMesa) classes.push('shell--mesa');
  if (mobile) classes.push('shell--m');
  const late = { workOrders: (openWorkOrders.data?.overdue ?? 0) > 0 };

  return (
    <PageHeaderContext.Provider value={headerCtx}>
      <div className={classes.join(' ')}>
        {mobile ? null : (
          <Sidebar
            collapsed={collapsed}
            onNavigate={() => setDrawer(false)}
            drawer={isNarrow}
            onClose={() => setDrawer(false)}
            onSearch={() => setPalette(true)}
            searchHint={SEARCH_HINT}
            counts={counts}
            late={late}
          />
        )}
        <div className="shell__scrim" onClick={() => setDrawer(false)} aria-hidden />

        {mobile ? <MobileHeader /> : <Header onOpenDrawer={() => setDrawer(true)} collapsed={collapsed} onToggleCollapse={toggleCollapse} collapseHint={COLLAPSE_HINT} />}

        <div className="content">
          <FetchBar />
          {/* R1 (24/12/2026): o cabeçalho da página é sempre a faixa compacta, fixa abaixo da barra ao
              rolar (o período e as ações ficam à mão no meio de uma tabela longa). A frase que explica a
              tela fica no (i) ao lado do título. */}
          {spec && (
            <div className="subheader is-stuck">
              <div className="subheader__text">
                <div className="subheader__heading">
                  <h1 className="subheader__title">{spec.title}</h1>
                  {spec.description && (
                    <InfoTip label={t.nav.aboutScreen} align="start" className="subheader__about">
                      <span className="tp-tip__title">{t.nav.aboutScreen}</span>
                      <span className="tp-tip__body">{spec.description}</span>
                    </InfoTip>
                  )}
                </div>
              </div>
              <SubheaderActions />
            </div>
          )}
          <main className="content__body">
            {/* O abastecedor trabalha no aplicativo do celular: no navegador, só o próprio perfil (senha e PIN). */}
            {me?.role === 'ABASTECEDOR' && location.pathname !== '/perfil' ? <Navigate to="/perfil" replace /> : <Outlet />}
          </main>
        </div>
        {/* Rodapé do casco mobile: depois do conteúdo, para o foco seguir cabeçalho, conteúdo, rodapé. */}
        {mobile && <MobileChrome counts={counts} late={late} />}
        <IaPanel />
        {!onMesa && !mobile && <IaEdgeTab />}
        <Toaster />
        {palette && <ScreenPalette onClose={() => setPalette(false)} counts={counts} />}
      </div>
    </PageHeaderContext.Provider>
  );
}

/** Só esta parte do subheader acompanha os botões da página, a cada render dela. */
function SubheaderActions() {
  const actions = usePageHeaderActions();
  return actions ? <div className="subheader__actions">{actions}</div> : null;
}
