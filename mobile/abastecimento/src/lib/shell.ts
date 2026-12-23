import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { SplashScreen } from '@capacitor/splash-screen';

/**
 * Passagem da janela de abertura do Android para a primeira tela do aplicativo, e a parte da
 * janela que o tema alcança (barras do sistema, fundo, tom da janela de abertura).
 * A janela do sistema põe o símbolo no centro da janela inteira; o aplicativo ocupa só a
 * área entre a barra de status e a de navegação. `AppFrame` (plugin do próprio app) diz onde
 * essa área começa, e a abertura web desloca o símbolo para o mesmo ponto.
 */
export interface WindowFrame {
  /** Em dp (o mesmo que px do CSS): topo da área do aplicativo na janela, altura dela e a altura da janela. */
  top: number;
  webHeight: number;
  windowHeight: number;
  /** O aparelho está no modo escuro. */
  deviceDark?: boolean;
  /** Tom da janela de abertura que o Android mostrou nesta abertura. */
  splash?: 'light' | 'dark';
}
export interface SystemBars {
  /** Cores "#rrggbb". */
  status: string;
  nav: string;
  /** Fundo da janela e do WebView, atrás da página. */
  background: string;
  /** Barra clara: os ícones do sistema ficam escuros. */
  lightStatus: boolean;
  lightNav: boolean;
}
interface AppFramePlugin {
  get(): Promise<WindowFrame>;
  setBars(bars: SystemBars): Promise<void>;
  /** Android 13 em diante: a janela de abertura passa a nascer no tom da escolha. */
  setSplash(options: { choice: 'light' | 'dark' | 'auto' }): Promise<void>;
  addListener(event: 'deviceTheme', listener: (state: { dark: boolean }) => void): Promise<PluginListenerHandle>;
}
const AppFrame = registerPlugin<AppFramePlugin>('AppFrame');

const within = <T,>(p: Promise<T>, ms: number): Promise<T | null> => Promise.race([p.catch(() => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);

/** Deslocamento, em px, do centro da janela em relação ao centro da área do aplicativo. */
export const bootShift = (f: { top: number; webHeight: number; windowHeight: number }) => f.windowHeight / 2 - (f.top + f.webHeight / 2);

/** Medidas e tom da janela, lidos do Android. No navegador (e se o Android não responder), null. */
export async function readWindowFrame(): Promise<WindowFrame | null> {
  if (!Capacitor.isNativePlatform()) return null;
  return within(AppFrame.get(), 400);
}

/** Só o modo do aparelho, com folga de tempo: para o Automático, quando a leitura da abertura não chegou. */
export async function readDeviceDark(): Promise<boolean | null> {
  if (!Capacitor.isNativePlatform()) return null;
  const frame = await within(AppFrame.get(), 5000);
  return frame && typeof frame.deviceDark === 'boolean' ? frame.deviceDark : null;
}

export function alignBootToWindow(f: WindowFrame | null): void {
  if (!f || !f.windowHeight || !f.webHeight) return;
  document.documentElement.style.setProperty('--boot-shift', `${bootShift(f).toFixed(2)}px`);
}

export async function hideSystemSplash(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  await within(SplashScreen.hide({ fadeOutDuration: 150 }), 600);
}

export async function paintSystemBars(bars: SystemBars): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  await within(AppFrame.setBars(bars), 600);
}

export async function rememberSplashTheme(choice: 'light' | 'dark' | 'auto'): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  await within(AppFrame.setSplash({ choice }), 600);
}

/** O aparelho trocou de modo claro para escuro (ou o contrário) com o aplicativo aberto. */
export function onDeviceTheme(listener: (dark: boolean) => void): void {
  if (!Capacitor.isNativePlatform()) return;
  void AppFrame.addListener('deviceTheme', (s) => listener(!!s.dark)).catch(() => undefined);
}
