import { readJson, writeJson } from './storage';
import { onDeviceTheme, paintSystemBars, readDeviceDark, rememberSplashTheme, type WindowFrame } from './shell';

/**
 * Tema do aplicativo: Claro, Escuro ou Automático (segue o aparelho).
 *
 * - A escolha é do APARELHO (o celular da bomba é compartilhado), não da pessoa: vale desde a
 *   abertura e a tela de entrar. Fica em Preferences, chave "theme", como o resto do aplicativo.
 * - Quem nunca escolheu fica no Escuro: atualizar o aplicativo não muda nada sozinho.
 * - O tema entra no <html> (data-theme="dark" | "light") antes do primeiro quadro, por um script
 *   curto no index.html. Esse script não pode esperar a ponte do Android, então lê uma cópia da
 *   escolha em localStorage (MIRROR_KEY), que este módulo mantém igual à de Preferences. No
 *   navegador as duas são a mesma chave.
 * - "Automático" segue o aparelho também com o aplicativo aberto: no Android quem avisa é o
 *   plugin AppFrame (a atividade não é recriada); no navegador, prefers-color-scheme.
 * - As barras do Android (status e navegação) são pintadas com as variáveis --sys-* do tema
 *   (styles.css): uma dupla para a abertura e outra para as telas com cabeçalho.
 *
 * Nada aqui roda ao carregar o módulo: quem liga é startTheme(), chamado em main.tsx.
 */
export type ThemeChoice = 'light' | 'dark' | 'auto';
export type Theme = 'light' | 'dark';

export const THEME_KEY = 'theme';
/** Cópia lida pelo index.html antes do primeiro quadro. O valor é o JSON da escolha, como em Preferences. */
export const MIRROR_KEY = 'CapacitorStorage.theme';
export const DEFAULT_CHOICE: ThemeChoice = 'dark';
export const THEME_OPTIONS: { value: ThemeChoice; label: string }[] = [
  { value: 'light', label: 'Claro' },
  { value: 'dark', label: 'Escuro' },
  { value: 'auto', label: 'Automático' },
];

/** Qualquer valor guardado que não seja uma das três escolhas vira o padrão. */
export const asChoice = (v: unknown): ThemeChoice => (v === 'light' || v === 'dark' || v === 'auto' ? v : DEFAULT_CHOICE);

export const resolveTheme = (choice: ThemeChoice, deviceDark: boolean): Theme => (choice === 'auto' ? (deviceDark ? 'dark' : 'light') : choice);

/** Cor "#rrggbb" clara o bastante para pedir ícones escuros na barra do sistema. */
export function isLightColor(hex: string): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return false;
  const n = parseInt(m[1]!, 16);
  const lin = (c: number) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255) > 0.4;
}

interface DocLike {
  documentElement: { setAttribute(name: string, value: string): void };
  querySelector(selector: string): { setAttribute(name: string, value: string): void } | null;
}

/** Fundo do chassi por tema: o mesmo de --chassis-2 (styles.css), do index.html e das cores do Android. */
export const CHASSIS: Record<Theme, string> = { dark: '#171817', light: '#dfe2dc' };

/** Põe o tema na página: atributo do <html>, e as duas metas que o navegador e o teclado leem. */
export function applyTheme(theme: Theme, doc: DocLike = document): void {
  doc.documentElement.setAttribute('data-theme', theme);
  doc.querySelector('meta[name="color-scheme"]')?.setAttribute('content', theme);
  doc.querySelector('meta[name="theme-color"]')?.setAttribute('content', CHASSIS[theme]);
}

export const loadTheme = async (): Promise<ThemeChoice> => asChoice(await readJson<unknown>(THEME_KEY, DEFAULT_CHOICE));

function mirror(choice: ThemeChoice): void {
  try {
    localStorage.setItem(MIRROR_KEY, JSON.stringify(choice));
  } catch {
    // Sem a cópia, a abertura seguinte nasce no padrão e acerta ao ler Preferences.
  }
}

export function readMirror(): ThemeChoice {
  try {
    const raw = localStorage.getItem(MIRROR_KEY);
    return raw ? asChoice(JSON.parse(raw)) : DEFAULT_CHOICE;
  } catch {
    return DEFAULT_CHOICE;
  }
}

export async function saveTheme(choice: ThemeChoice): Promise<void> {
  mirror(choice);
  await writeJson(THEME_KEY, choice);
}

// ---------------------------------------------------------------------------
// Estado vivo

type Phase = 'boot' | 'app';
let choice: ThemeChoice = DEFAULT_CHOICE;
/** O que o Android disse do aparelho; null = ainda não disse (ou é o navegador). */
let nativeDark: boolean | null = null;
let phase: Phase = 'boot';
/** Tom da janela de abertura do Android enquanto a abertura do aplicativo ainda o copia (ver themeAtBoot). */
let bootTone: Theme | null = null;
let started = false;
/** A pessoa já trocou o tema nesta sessão: a leitura inicial de Preferences, se chegar depois, não desfaz a troca. */
let chosenNow = false;
const listeners = new Set<() => void>();

const mediaDark = () => typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
const deviceDark = () => nativeDark ?? mediaDark();

export const themeChoice = () => choice;
export const currentTheme = (): Theme => resolveTheme(choice, deviceDark());
/** Para o React (useSyncExternalStore): avisa quando a escolha muda. */
export function onThemeChoice(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Barras do Android e fundo da janela na cor do tema e da fase (abertura ou telas). No navegador não faz nada. */
export function paintBars(): void {
  // A abertura ainda está no tom da janela do sistema: as barras ficam nesse tom, e não no do tema,
  // para não acender uma moldura clara em volta de uma tela ainda grafite (ou o contrário).
  if (phase === 'boot' && bootTone) {
    const tone = cssVar(bootTone === 'dark' ? '--splash-dark' : '--splash-light');
    if (tone) void paintSystemBars({ status: tone, nav: tone, background: tone, lightStatus: isLightColor(tone), lightNav: isLightColor(tone) });
    return;
  }
  const status = cssVar(phase === 'boot' ? '--sys-status-boot' : '--sys-status');
  const nav = cssVar(phase === 'boot' ? '--sys-nav-boot' : '--sys-nav');
  if (!status || !nav) return;
  void paintSystemBars({ status, nav, background: CHASSIS[currentTheme()], lightStatus: isLightColor(status), lightNav: isLightColor(nav) });
}

function refresh(): void {
  applyTheme(currentTheme());
  paintBars();
}

/**
 * Liga o tema, antes de o React montar. O index.html já pôs o data-theme pela cópia; aqui a
 * escolha é conferida com Preferences (a fonte) e o aplicativo passa a ouvir o aparelho.
 */
export function startTheme(): void {
  if (started) return;
  started = true;
  choice = readMirror();
  applyTheme(currentTheme());
  if (typeof matchMedia === 'function') matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => choice === 'auto' && refresh());
  const heard = (dark: boolean) => {
    if (nativeDark === dark) return;
    nativeDark = dark;
    if (choice === 'auto') refresh();
  };
  onDeviceTheme(heard);
  // O modo do aparelho também é pedido aqui, sem depender da leitura curta da abertura: se a ponte
  // do Android demorar na abertura a frio, o Automático acerta assim que ela responder.
  void readDeviceDark().then((dark) => dark != null && nativeDark == null && heard(dark));
  void loadTheme().then((saved) => {
    if (chosenNow || saved === choice) return;
    choice = saved;
    mirror(saved);
    refresh();
    listeners.forEach((l) => l());
  });
}

/**
 * Na abertura, com a janela do Android ainda por cima: acerta o "Automático" com o modo do
 * aparelho que o Android informa, pinta as barras da abertura e devolve o tom da janela do
 * sistema quando ele é diferente do tema (Android até o 12: a janela é sempre grafite). A
 * abertura nasce nesse tom e passa para o tema em 0,3 s, sem corte (styles.css, 9).
 */
export function themeAtBoot(frame: WindowFrame | null): Theme | null {
  if (!frame) return null;
  if (typeof frame.deviceDark === 'boolean') nativeDark = frame.deviceDark;
  const theme = currentTheme();
  bootTone = frame.splash && frame.splash !== theme ? frame.splash : null;
  refresh();
  return bootTone;
}

/** A abertura largou o tom da janela e passa para o tema: as barras acompanham. */
export function releaseBootTone(): void {
  if (!bootTone) return;
  bootTone = null;
  paintBars();
}

/**
 * A janela de abertura do Android acabou de sair. No Android 12 em diante, a saída dela repõe a cor
 * das barras e dos ícones pelo tema do manifesto (grafite), por cima do que foi pintado antes: as
 * barras são pintadas de novo logo depois, e mais algumas vezes enquanto o desvanecer termina.
 */
export function repaintAfterSplash(delays: readonly number[] = [0, 120, 260, 500, 900]): void {
  for (const ms of delays) setTimeout(paintBars, ms);
}

/** A abertura saiu: a barra de status passa a ser a do cabeçalho. */
export function showAppBars(): void {
  if (phase === 'app') return;
  phase = 'app';
  bootTone = null;
  paintBars();
}

/** Troca feita em Ajustes: vale na hora, fica guardada e o Android passa a abrir a janela no mesmo tom. */
export async function setTheme(next: ThemeChoice): Promise<void> {
  chosenNow = true;
  choice = next;
  refresh();
  listeners.forEach((l) => l());
  void rememberSplashTheme(next);
  await saveTheme(next);
}

/** Só para os testes: volta ao estado de quem acabou de carregar o módulo. */
export function resetThemeForTests(): void {
  choice = DEFAULT_CHOICE;
  nativeDark = null;
  phase = 'boot';
  bootTone = null;
  started = false;
  chosenNow = false;
  listeners.clear();
}
