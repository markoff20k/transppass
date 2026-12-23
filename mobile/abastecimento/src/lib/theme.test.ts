import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, unknown>();
vi.mock('./storage', () => ({
  readJson: vi.fn(async (key: string, fallback: unknown) => (store.has(key) ? store.get(key) : fallback)),
  writeJson: vi.fn(async (key: string, value: unknown) => void (value == null ? store.delete(key) : store.set(key, value))),
}));
const shell = vi.hoisted(() => ({
  paintSystemBars: vi.fn(async (_bars: unknown) => undefined),
  rememberSplashTheme: vi.fn(async (_choice: string) => undefined),
  onDeviceTheme: vi.fn((_listener: (dark: boolean) => void) => undefined),
  readDeviceDark: vi.fn(async (): Promise<boolean | null> => null),
}));
vi.mock('./shell', () => shell);

import {
  applyTheme,
  asChoice,
  CHASSIS,
  currentTheme,
  DEFAULT_CHOICE,
  isLightColor,
  loadTheme,
  MIRROR_KEY,
  onThemeChoice,
  readMirror,
  releaseBootTone,
  repaintAfterSplash,
  resetThemeForTests,
  resolveTheme,
  saveTheme,
  setTheme,
  showAppBars,
  startTheme,
  THEME_KEY,
  themeAtBoot,
  themeChoice,
} from './theme';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

/** Um <html> e as duas metas, só com o que applyTheme usa. */
function fakeDoc() {
  const attrs: Record<string, string> = {};
  const meta = (name: string) => ({ setAttribute: (_: string, v: string) => void (attrs[name] = v) });
  const metas: Record<string, ReturnType<typeof meta>> = { 'meta[name="color-scheme"]': meta('color-scheme'), 'meta[name="theme-color"]': meta('theme-color') };
  return { attrs, documentElement: { setAttribute: (n: string, v: string) => void (attrs[n] = v) }, querySelector: (s: string) => metas[s] ?? null };
}

/** Variáveis de um bloco do styles.css ("--nome: valor;"). */
function cssVars(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)) out[m[1]!] = m[2]!.trim();
  return out;
}
const css = read('src/styles.css');
const darkBlock = css.slice(css.indexOf(':root {'), css.indexOf("html[data-theme='light'] {"));
const lightBlock = css.slice(css.indexOf("html[data-theme='light'] {"), css.indexOf("html[data-theme='light'] :is(.top, .hero) {"));
const dark = cssVars(darkBlock);
const light = cssVars(lightBlock);

/** O navegador de mentira: localStorage, matchMedia e as variáveis --sys-* do tema que estiver no <html>. */
function fakeBrowser({ deviceDark = false }: { deviceDark?: boolean } = {}) {
  const ls = new Map<string, string>();
  const doc = fakeDoc();
  const media = { matches: deviceDark, listeners: [] as (() => void)[], addEventListener: (_: string, l: () => void) => void media.listeners.push(l) };
  vi.stubGlobal('localStorage', { getItem: (k: string) => ls.get(k) ?? null, setItem: (k: string, v: string) => void ls.set(k, v) });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('matchMedia', () => media);
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: (name: string) => (doc.attrs['data-theme'] === 'light' ? light[name] ?? dark[name] : dark[name]) ?? '' }));
  return { ls, doc, media };
}

beforeEach(() => {
  store.clear();
  resetThemeForTests();
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

describe('escolha e tema', () => {
  it('Automático segue o aparelho; Claro e Escuro vencem o aparelho', () => {
    expect(resolveTheme('auto', true)).toBe('dark');
    expect(resolveTheme('auto', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });

  it('quem nunca escolheu, ou tem valor estranho guardado, fica no Escuro', () => {
    expect(DEFAULT_CHOICE).toBe('dark');
    for (const v of [null, undefined, '', 'sepia', 3, {}, 'LIGHT']) expect(asChoice(v)).toBe('dark');
    for (const v of ['light', 'dark', 'auto']) expect(asChoice(v)).toBe(v);
  });

  it('guarda e lê a escolha em Preferences, e deixa a cópia para o index.html', async () => {
    const { ls } = fakeBrowser();
    expect(await loadTheme()).toBe('dark');
    await saveTheme('light');
    expect(store.get(THEME_KEY)).toBe('light');
    expect(ls.get(MIRROR_KEY)).toBe('"light"');
    expect(await loadTheme()).toBe('light');
    expect(readMirror()).toBe('light');
    store.set(THEME_KEY, 'sepia');
    expect(await loadTheme()).toBe('dark');
  });

  it('a cópia ilegível vale como o padrão', () => {
    const { ls } = fakeBrowser();
    ls.set(MIRROR_KEY, '{quebrado');
    expect(readMirror()).toBe('dark');
  });

  it('applyTheme escreve o atributo do <html> e as duas metas', () => {
    const doc = fakeDoc();
    applyTheme('light', doc);
    expect(doc.attrs).toEqual({ 'data-theme': 'light', 'color-scheme': 'light', 'theme-color': '#dfe2dc' });
    applyTheme('dark', doc);
    expect(doc.attrs).toEqual({ 'data-theme': 'dark', 'color-scheme': 'dark', 'theme-color': '#171817' });
  });

  it('barra clara pede ícones escuros; grafite pede ícones claros', () => {
    for (const c of ['#dfe2dc', '#e2e5df', '#ffffff']) expect(isLightColor(c)).toBe(true);
    for (const c of ['#171817', '#343735', '#252827', 'nada']) expect(isLightColor(c)).toBe(false);
  });
});

describe('tema vivo', () => {
  it('abre no que a cópia diz e corrige pela escolha guardada em Preferences', async () => {
    const { ls, doc } = fakeBrowser();
    ls.set(MIRROR_KEY, '"dark"');
    store.set(THEME_KEY, 'light');
    const heard = vi.fn();
    startTheme();
    onThemeChoice(heard);
    expect(doc.attrs['data-theme']).toBe('dark');
    await vi.waitFor(() => expect(doc.attrs['data-theme']).toBe('light'));
    expect(themeChoice()).toBe('light');
    expect(ls.get(MIRROR_KEY)).toBe('"light"');
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('trocar em Ajustes aplica na hora, guarda, avisa o Android e pinta as barras', async () => {
    const { ls, doc } = fakeBrowser();
    startTheme();
    showAppBars();
    await setTheme('light');
    expect(doc.attrs['data-theme']).toBe('light');
    expect(store.get(THEME_KEY)).toBe('light');
    expect(ls.get(MIRROR_KEY)).toBe('"light"');
    expect(shell.rememberSplashTheme).toHaveBeenCalledWith('light');
    // Telas com cabeçalho: barra de status grafite com ícones claros, navegação clara com ícones escuros.
    expect(shell.paintSystemBars).toHaveBeenLastCalledWith({ status: '#343735', nav: '#d8dbd5', background: '#dfe2dc', lightStatus: false, lightNav: true });
    await setTheme('dark');
    expect(shell.paintSystemBars).toHaveBeenLastCalledWith({ status: '#171817', nav: '#171817', background: '#171817', lightStatus: false, lightNav: false });
  });

  it('na abertura do tema claro as duas barras são claras, com ícones escuros', async () => {
    fakeBrowser();
    startTheme();
    await setTheme('light');
    expect(shell.paintSystemBars).toHaveBeenLastCalledWith({ status: '#dfe2dc', nav: '#d5d8d2', background: '#dfe2dc', lightStatus: true, lightNav: true });
  });

  it('abertura no tom da janela: as barras ficam nesse tom até a passagem, e só então vão para o tema', async () => {
    fakeBrowser();
    startTheme();
    await setTheme('light');
    // Android 8 a 12 com o tema claro: a janela do sistema abriu grafite.
    expect(themeAtBoot({ top: 24, webHeight: 692, windowHeight: 740, deviceDark: false, splash: 'dark' })).toBe('dark');
    const grafite = { status: '#171817', nav: '#171817', background: '#171817', lightStatus: false, lightNav: false };
    expect(shell.paintSystemBars).toHaveBeenLastCalledWith(grafite);
    releaseBootTone();
    expect(shell.paintSystemBars).toHaveBeenLastCalledWith({ status: '#dfe2dc', nav: '#d5d8d2', background: '#dfe2dc', lightStatus: true, lightNav: true });
    showAppBars();
    expect(shell.paintSystemBars).toHaveBeenLastCalledWith({ status: '#343735', nav: '#d8dbd5', background: '#dfe2dc', lightStatus: false, lightNav: true });
  });

  it('depois que a janela do Android sai, as barras são pintadas de novo (o Android 12+ as repõe)', async () => {
    vi.useFakeTimers();
    try {
      fakeBrowser();
      startTheme();
      await setTheme('light');
      shell.paintSystemBars.mockClear();
      repaintAfterSplash([0, 100, 300]);
      vi.advanceTimersByTime(350);
      expect(shell.paintSystemBars).toHaveBeenCalledTimes(3);
      expect(shell.paintSystemBars).toHaveBeenLastCalledWith({ status: '#dfe2dc', nav: '#d5d8d2', background: '#dfe2dc', lightStatus: true, lightNav: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('Automático: o modo do aparelho chega mesmo que a leitura da abertura não tenha respondido', async () => {
    const { ls, doc } = fakeBrowser({ deviceDark: true });
    ls.set(MIRROR_KEY, '"auto"');
    store.set(THEME_KEY, 'auto');
    shell.readDeviceDark.mockResolvedValueOnce(false);
    startTheme();
    expect(themeAtBoot(null)).toBeNull();
    await vi.waitFor(() => expect(doc.attrs['data-theme']).toBe('light'));
  });

  it('Automático segue o aparelho com o aplicativo aberto (navegador e Android)', async () => {
    const { doc, media } = fakeBrowser({ deviceDark: false });
    startTheme();
    await setTheme('auto');
    expect(currentTheme()).toBe('light');
    media.matches = true;
    media.listeners.forEach((l) => l());
    expect(doc.attrs['data-theme']).toBe('dark');
    // O Android avisa pelo plugin, e a palavra dele vence a do navegador.
    const fromDevice = shell.onDeviceTheme.mock.calls[0]![0];
    fromDevice(false);
    expect(doc.attrs['data-theme']).toBe('light');
  });

  it('com Claro ou Escuro escolhido, a troca do aparelho não muda nada', async () => {
    const { doc, media } = fakeBrowser({ deviceDark: false });
    startTheme();
    await setTheme('dark');
    media.matches = true;
    media.listeners.forEach((l) => l());
    shell.onDeviceTheme.mock.calls[0]![0](false);
    expect(doc.attrs['data-theme']).toBe('dark');
  });

  it('abertura: devolve o tom da janela do Android só quando ele difere do tema', async () => {
    fakeBrowser();
    startTheme();
    const frame = { top: 24, webHeight: 692, windowHeight: 740 };
    expect(themeAtBoot(null)).toBeNull();
    expect(themeAtBoot({ ...frame, deviceDark: false, splash: 'dark' })).toBeNull();
    await setTheme('light');
    expect(themeAtBoot({ ...frame, deviceDark: false, splash: 'dark' })).toBe('dark');
    expect(themeAtBoot({ ...frame, deviceDark: false, splash: 'light' })).toBeNull();
    await setTheme('auto');
    expect(themeAtBoot({ ...frame, deviceDark: true, splash: 'dark' })).toBeNull();
    expect(currentTheme()).toBe('dark');
  });
});

describe('as cópias da cor não ficam para trás', () => {
  const androidColor = (xml: string, name: string) => new RegExp(`<color name="${name}">(#[0-9A-Fa-f]{6})</color>`).exec(xml)?.[1]?.toLowerCase();
  const colors = read('android/app/src/main/res/values/colors.xml');
  const night = read('android/app/src/main/res/values-night/colors.xml');
  const html = read('index.html');

  it('o chassi de cada tema é o mesmo no CSS, no index.html, no theme.ts e no Android', () => {
    expect(dark['--chassis-2']).toBe(CHASSIS.dark);
    expect(light['--chassis-2']).toBe(CHASSIS.light);
    expect(androidColor(colors, 'chassis')).toBe(CHASSIS.dark);
    expect(androidColor(colors, 'chassis_light')).toBe(CHASSIS.light);
    expect(html).toContain(`html, body { background: ${CHASSIS.dark}; }`);
    expect(html).toContain(`html[data-theme='light'] body { background: ${CHASSIS.light}; }`);
    expect(read('capacitor.config.ts')).toContain(`backgroundColor: '${CHASSIS.dark}'`);
  });

  it('a janela de abertura do Android tem o fundo e o símbolo da abertura do aplicativo', () => {
    expect(dark['--splash-dark']).toBe(CHASSIS.dark);
    expect(dark['--splash-light']).toBe(CHASSIS.light);
    expect(dark['--sys-status-boot']).toBe(CHASSIS.dark);
    expect(light['--sys-status-boot']).toBe(CHASSIS.light);
    expect(light['--sys-nav-boot']).toBe('#d5d8d2'); // a base da abertura com a textura
    // Símbolo: "TP" claro sobre o grafite, grafite sobre a chapa clara.
    expect(dark['--boot-ink']).toBe(dark['--splash-dark-ink']);
    expect(light['--boot-ink']).toBe(dark['--splash-light-ink']);
    expect(read('android/app/src/main/res/drawable/ic_splash_mark.xml').toLowerCase()).toContain(`android:fillcolor="${dark['--splash-dark-ink']}"`);
    expect(read('android/app/src/main/res/drawable/ic_splash_mark_light.xml').toLowerCase()).toContain(`android:fillcolor="${dark['--splash-light-ink']}"`);
    // Automático: os recursos do Android seguem o modo do aparelho.
    expect(androidColor(colors, 'splash_auto')).toBe(CHASSIS.light);
    expect(androidColor(night, 'splash_auto')).toBe(CHASSIS.dark);
    expect(androidColor(colors, 'splash_auto_ink')).toBe(dark['--splash-light-ink']);
    expect(androidColor(night, 'splash_auto_ink')).toBe(dark['--splash-dark-ink']);
  });

  it('o index.html lê a mesma cópia e cai no mesmo padrão', () => {
    expect(html).toContain(`localStorage.getItem('${MIRROR_KEY}')`);
    expect(html).toContain(`var c = '${DEFAULT_CHOICE}';`);
    expect(html).toContain('data-theme="dark"');
  });

  it('no escuro a barra do Android continua como era; no claro é a faixa grafite em cima e o rodapé embaixo', () => {
    for (const v of ['--sys-status', '--sys-status-boot', '--sys-nav', '--sys-nav-boot']) expect(dark[v]).toBe('#171817');
    expect(light['--sys-status']).toBe(light['--bar-1']);
    expect(light['--sys-nav']).toBe('#d8dbd5'); // o rodapé com a textura
  });
});

describe('regras do tema no CSS', () => {
  it('toda variável do tema claro existe no escuro (nenhuma nasce só num tema)', () => {
    expect(Object.keys(light).filter((v) => !(v in dark))).toEqual([]);
  });

  it('nenhum CSS de tela escreve cor: só variáveis', () => {
    for (const name of ['auth', 'home', 'settings', 'connection', 'fueling']) {
      const body = read(`src/screens/${name}.css`).replace(/\/\*[\s\S]*?\*\//g, '');
      expect(body.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g) ?? [], `${name}.css`).toEqual([]);
    }
  });

  it('fora dos blocos de variáveis, o styles.css só tem a máscara da rolagem como cor', () => {
    const rules = css.slice(css.indexOf('2. Base')).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(rules.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g) ?? []).toEqual(['#000', '#000']);
  });
});
