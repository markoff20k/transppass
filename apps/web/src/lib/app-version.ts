/**
 * Vigia de versão — a tela aberta descobre sozinha que o sistema foi atualizado.
 *
 * O build grava o mesmo identificador em dois lugares: dentro do app
 * (`__APP_BUILD__`) e em `/version.json`, que o servidor entrega sempre sem
 * cache (vite.config.ts, nginx.conf). Quando os dois diferem, saiu versão nova.
 *
 * Quando confere: ao abrir, ao voltar para a aba, a cada troca de tela, a cada
 * 5 minutos e quando o canal ao vivo reconecta (o servidor reiniciou).
 *
 * O que faz com a versão nova:
 *  - Modo TV (endereço terminado em /tv): recarrega sozinho.
 *  - Demais telas: mostra o aviso (components/status/update-notice.tsx) e
 *    recarrega na próxima troca de tela, que é um momento seguro.
 *  - Nunca recarrega com diálogo ou gaveta aberta, gravação em andamento ou
 *    campo preenchido na tela: nesses casos fica só o aviso.
 *  - Servidor fora do ar ou resposta estranha: não faz nada, sem aviso falso.
 *
 * Contra laço: a recarga automática acontece no máximo uma vez por versão. A
 * marca fica no sessionStorage, que é da aba e sobrevive à recarga (memória
 * não sobrevive; endereço sujaria o link). Não é estado de interface nem
 * preferência: some ao fechar a aba. Sem sessionStorage, fica só o aviso.
 */

/** Identificador desta tela aberta. */
export const APP_BUILD: string = __APP_BUILD__;

/** Raiz do site, não da marca: o mesmo arquivo serve `/` e `/csc`. */
const VERSION_URL = `${import.meta.env.BASE_URL}version.json`;
const RELOADED_KEY = 'pcm.version.reloaded';
const CHECK_EVERY_MS = 5 * 60_000;
/** Foco, troca de tela e reconexão em sequência viram uma consulta só. */
const MIN_GAP_MS = 15_000;
/** No Modo TV, digitação recente (PIN, busca) segura a recarga. */
const TV_TYPING_MS = 2 * 60_000;
const TV_RETRY_MS = 15_000;
/** Tempo para a tela anterior desmontar depois de uma troca de tela. */
const ROUTE_SETTLE_MS = 120;

/** O mínimo do roteador que o vigia usa (createBrowserRouter). */
interface RouterLike {
  state: { location: { pathname: string }; navigation: { state: string } };
  subscribe(listener: (state: RouterLike['state']) => void): () => void;
}

interface WatchOptions {
  router: RouterLike;
  /** Há gravação em andamento (mutações do React Query). */
  isSaving: () => boolean;
}

type Listener = () => void;

let available: string | null = null;
let dismissed: string | null = null;
let lastCheck = 0;
let checking: Promise<void> | null = null;
let lastTyping = 0;
let tvTimer: ReturnType<typeof setTimeout> | undefined;
let routeTimer: ReturnType<typeof setTimeout> | undefined;
let options: WatchOptions | null = null;
const listeners = new Set<Listener>();
const editedFields = new Set<Element>();

function emit() {
  for (const l of listeners) l();
}

/** Para o aviso: assina as mudanças e lê a versão nova pendente (ou null). */
export function subscribeAppVersion(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Versão nova a avisar; null quando não há, quando a pessoa fechou o aviso ou no Modo TV. */
export function pendingAppVersion(): string | null {
  if (!available || dismissed === available || isTvRoute()) return null;
  return available;
}

/**
 * A versão nova ainda abre sozinha na próxima troca de tela. Deixa de valer depois da
 * recarga automática desta versão (uma por versão): daí em diante, só pelo botão.
 */
export function appVersionOpensAlone(): boolean {
  return available !== null && reloadedFor() !== available;
}

/** A pessoa fechou o aviso: ele não volta para esta versão; a troca de tela segue recarregando. */
export function dismissAppVersionNotice(): void {
  dismissed = available;
  emit();
}

function isTvRoute(): boolean {
  return /\/tv\/?$/.test(window.location.pathname);
}

function reloadedFor(): string | null {
  try {
    return sessionStorage.getItem(RELOADED_KEY);
  } catch {
    return null;
  }
}

/** Marca a recarga automática desta versão; false quando não dá para marcar (aí não recarrega sozinho). */
function markReloaded(build: string): boolean {
  try {
    sessionStorage.setItem(RELOADED_KEY, build);
    return sessionStorage.getItem(RELOADED_KEY) === build;
  } catch {
    return false;
  }
}

function overlayOpen(): boolean {
  return document.querySelector('[aria-modal="true"], dialog[open]') !== null;
}

function isTextField(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
  if (el instanceof HTMLTextAreaElement) return true;
  if (!(el instanceof HTMLInputElement)) return false;
  return !['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'file', 'color', 'hidden'].includes(el.type);
}

/** Campo que a pessoa digitou e que continua na tela com conteúdo. */
function fieldInEdit(): boolean {
  for (const el of editedFields) {
    if (!el.isConnected) {
      editedFields.delete(el);
      continue;
    }
    if (isTextField(el) ? el.value !== '' : (el.textContent ?? '') !== '') return true;
  }
  return false;
}

/** Momento ruim para recarregar: a pessoa perderia o que está fazendo. */
function busy(): boolean {
  if (overlayOpen() || options?.isSaving()) return true;
  // Na TV a tela não troca: campo de busca esquecido não pode prender a versão velha para sempre.
  return isTvRoute() ? Date.now() - lastTyping < TV_TYPING_MS : fieldInEdit();
}

/**
 * Recarrega a tela. Antes, pede o documento de novo ao servidor passando por
 * cima do cache do navegador, para a recarga não reabrir a versão antiga.
 */
async function reloadNow(): Promise<void> {
  try {
    await fetch(window.location.href, { cache: 'reload', credentials: 'same-origin', signal: AbortSignal.timeout(4_000) });
  } catch {
    /* a recarga abaixo busca de novo */
  }
  window.location.reload();
}

/** Botão "Atualizar agora": a pessoa decidiu, recarrega sempre. */
export function applyAppVersionNow(): void {
  if (available) markReloaded(available);
  void reloadNow();
}

/** Recarga automática: uma por versão e só em momento seguro. */
function autoReload(): boolean {
  if (!available || reloadedFor() === available || busy()) return false;
  if (!markReloaded(available)) return false;
  void reloadNow();
  return true;
}

function scheduleTv(): void {
  clearTimeout(tvTimer);
  if (!available || !isTvRoute() || reloadedFor() === available) return;
  if (autoReload()) return;
  tvTimer = setTimeout(scheduleTv, TV_RETRY_MS);
}

async function readServerBuild(): Promise<string | null> {
  try {
    const res = await fetch(`${VERSION_URL}?t=${Date.now()}`, {
      cache: 'no-store',
      credentials: 'omit',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const build = body && typeof body === 'object' ? (body as { build?: unknown }).build : null;
    return typeof build === 'string' && build.trim() ? build.trim() : null;
  } catch {
    // Servidor fora do ar, sem rede, resposta que não é o arquivo de versão: sem conclusão.
    return null;
  }
}

/**
 * Confere a versão no servidor. `boot`: a tela acabou de abrir, ninguém mexeu
 * em nada ainda, então pode recarregar na hora (aba restaurada pelo navegador
 * com a página antiga guardada).
 */
export function checkAppVersion(mode: 'boot' | 'force' | 'auto' = 'auto'): Promise<void> {
  if (APP_BUILD === 'dev' || !options) return Promise.resolve();
  if (checking) return checking;
  if (mode === 'auto' && Date.now() - lastCheck < MIN_GAP_MS) return Promise.resolve();
  lastCheck = Date.now();
  checking = (async () => {
    const server = await readServerBuild();
    if (!server) return;
    const next = server === APP_BUILD ? null : server;
    if (next !== available) {
      available = next;
      emit();
    }
    if (!available) return;
    if (isTvRoute()) scheduleTv();
    else if (mode === 'boot') autoReload();
  })().finally(() => {
    checking = null;
  });
  return checking;
}

/** Liga o vigia, uma vez, na subida do app. Devolve a função que desliga. */
export function startAppVersionWatch(opts: WatchOptions): () => void {
  if (APP_BUILD === 'dev' || options) return () => undefined;
  options = opts;

  const onInput = (e: Event) => {
    if (!e.isTrusted || !(e.target instanceof Element)) return;
    const el = e.target;
    if (isTextField(el) || (el instanceof HTMLElement && el.isContentEditable)) {
      editedFields.add(el);
      lastTyping = Date.now();
    }
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') void checkAppVersion();
  };
  const onFocus = () => void checkAppVersion();
  // Página devolvida pelo navegador como estava (voltar/avançar): pode ser de antes do deploy.
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) void checkAppVersion('force');
  };

  document.addEventListener('input', onInput, true);
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('focus', onFocus);
  window.addEventListener('online', onFocus);
  window.addEventListener('pageshow', onPageShow);

  // Aba escondida espera a volta do foco; a TV está sempre à vista.
  const interval = setInterval(() => {
    if (document.visibilityState === 'visible') void checkAppVersion();
  }, CHECK_EVERY_MS);

  let path = opts.router.state.location.pathname;
  const unsubscribe = opts.router.subscribe((state) => {
    if (state.navigation.state !== 'idle' || state.location.pathname === path) return;
    path = state.location.pathname;
    // Troca de tela. Espera a tela anterior sair de cena: os campos e diálogos dela não
    // contam; os que ficam (painel da IA, diálogo do cabeçalho) seguram a recarga.
    clearTimeout(routeTimer);
    routeTimer = setTimeout(() => {
      // O endereço já é o novo: a recarga abre a tela pedida, na versão nova.
      if (available && !isTvRoute() && autoReload()) return;
      emit();
      if (available && isTvRoute()) scheduleTv();
      void checkAppVersion();
    }, ROUTE_SETTLE_MS);
  });

  void checkAppVersion('boot');

  return () => {
    document.removeEventListener('input', onInput, true);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('online', onFocus);
    window.removeEventListener('pageshow', onPageShow);
    clearInterval(interval);
    clearTimeout(tvTimer);
    clearTimeout(routeTimer);
    unsubscribe();
    options = null;
  };
}
