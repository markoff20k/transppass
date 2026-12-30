import { useSyncExternalStore } from 'react';
import { brand } from '@/brand/brand';
import { isMobileNow, onMobileChange } from './use-is-mobile';

/**
 * "Instalar aplicativo" (colocar o sistema na tela inicial do celular ou do tablet).
 *
 *  - Android / Chrome: o navegador avisa que a instalação é possível (`beforeinstallprompt`);
 *    o aviso fica guardado aqui e o item do Menu abre a janela de instalação do próprio navegador.
 *  - iPhone / iPad: não há aviso nem janela; o item abre uma folha com o passo a passo
 *    (Compartilhar › Adicionar à Tela de Início).
 *  - Já instalado (aberto pela tela inicial, `display-mode: standalone`): o item não aparece.
 *
 * No computador este módulo só guarda o aviso, sem mexer nele: o navegador segue se comportando
 * como sempre (o item do Menu só existe no casco mobile).
 *
 * O que a instalação lê do <head> também é só do celular: com a janela até 1023 px este módulo
 * aponta o manifesto para a versão mobile (ícone com área segura, atalhos do ícone, cor da barra)
 * e acrescenta o ícone de 180 px do iPhone. De 1024 px para cima o <head> fica como o index.html
 * o escreveu: o computador segue com o manifesto e os ícones de sempre.
 */
interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export type InstallMode = 'prompt' | 'ios' | null;

let deferred: InstallPromptEvent | null = null;
let installed = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true || window.matchMedia('(display-mode: standalone)').matches || window.matchMedia('(display-mode: fullscreen)').matches;
}

/** iPhone, iPod e iPad (o iPad se apresenta como Mac com tela de toque). */
function isIos(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    // No celular o convite passa a ser o item do Menu, no lugar da faixa do navegador. No computador
    // o aviso só fica guardado (o tablet pode ser virado para em pé depois): nada do navegador muda.
    if (isMobileNow()) e.preventDefault();
    deferred = e as InstallPromptEvent;
    emit();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    installed = true;
    emit();
  });
}

const CSC = brand.id === 'csc';
const MOBILE_MANIFEST = CSC ? '/manifest-csc-m.webmanifest' : '/manifest-m.webmanifest';
const TOUCH_ICON = CSC ? '/apple-touch-icon-csc.png' : '/apple-touch-icon.png';
let manifestBefore: string | null = null;

/** Deixa o <head> de acordo com a largura da janela: versão mobile até 1023 px, original acima disso. */
function syncInstallHead(): void {
  const manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  const icon = document.querySelector<HTMLLinkElement>('link[data-m-touch-icon]');
  if (isMobileNow()) {
    if (manifest && manifestBefore === null) {
      manifestBefore = manifest.getAttribute('href');
      manifest.setAttribute('href', MOBILE_MANIFEST);
    }
    if (!icon) {
      // Ícone da tela inicial do iPhone e do iPad: 180 px, quadrado cheio (o aparelho arredonda os cantos).
      const link = document.createElement('link');
      link.rel = 'apple-touch-icon';
      link.setAttribute('sizes', '180x180');
      link.href = TOUCH_ICON;
      link.setAttribute('data-m-touch-icon', '');
      document.head.appendChild(link);
    }
    return;
  }
  if (manifest && manifestBefore !== null) {
    manifest.setAttribute('href', manifestBefore);
    manifestBefore = null;
  }
  icon?.remove();
}

if (typeof window !== 'undefined') {
  syncInstallHead();
  onMobileChange(syncInstallHead);
}

function mode(): InstallMode {
  if (installed || isStandalone()) return null;
  if (deferred) return 'prompt';
  return isIos() ? 'ios' : null;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const none = (): InstallMode => null;

/** Como este aparelho instala o sistema; `null` quando já está instalado ou o navegador não instala. */
export function useInstallMode(): InstallMode {
  return useSyncExternalStore(subscribe, mode, none);
}

/** Abre a janela de instalação do navegador (Android / Chrome). Devolve se a pessoa aceitou. */
export async function promptInstall(): Promise<boolean> {
  const event = deferred;
  if (!event) return false;
  await event.prompt();
  const choice = await event.userChoice.catch(() => ({ outcome: 'dismissed' as const }));
  // O aviso vale uma vez só: aceito ou não, o navegador manda outro quando puder instalar de novo.
  deferred = null;
  if (choice.outcome === 'accepted') installed = true;
  emit();
  return choice.outcome === 'accepted';
}
