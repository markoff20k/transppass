import { Capacitor, registerPlugin } from '@capacitor/core';
import { SplashScreen } from '@capacitor/splash-screen';

/**
 * Passagem da janela de abertura do Android para a primeira tela do aplicativo.
 * A janela do sistema põe o símbolo no centro da janela inteira; o aplicativo ocupa só a
 * área entre a barra de status e a de navegação. `AppFrame` (plugin do próprio app) diz onde
 * essa área começa, e a abertura web desloca o símbolo para o mesmo ponto.
 */
interface AppFramePlugin {
  /** Em dp (o mesmo que px do CSS): topo da área do aplicativo na janela, altura dela e a altura da janela. */
  get(): Promise<{ top: number; webHeight: number; windowHeight: number }>;
}
const AppFrame = registerPlugin<AppFramePlugin>('AppFrame');

const within = <T,>(p: Promise<T>, ms: number): Promise<T | null> => Promise.race([p.catch(() => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);

/** Deslocamento, em px, do centro da janela em relação ao centro da área do aplicativo. */
export const bootShift = (f: { top: number; webHeight: number; windowHeight: number }) => f.windowHeight / 2 - (f.top + f.webHeight / 2);

export async function alignBootToWindow(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  const f = await within(AppFrame.get(), 400);
  if (!f || !f.windowHeight || !f.webHeight) return;
  document.documentElement.style.setProperty('--boot-shift', `${bootShift(f).toFixed(2)}px`);
}

export async function hideSystemSplash(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  await within(SplashScreen.hide({ fadeOutDuration: 150 }), 600);
}
