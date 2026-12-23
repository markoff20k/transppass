import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'online.transppass.abastecimento',
  appName: 'Abastecimento',
  webDir: 'dist',
  android: {
    // Celular da bomba: sem depuração remota no APK de produção.
    webContentsDebuggingEnabled: process.env.FUEL_DEBUG === '1',
    // O grafite do chassi (--chassis-2 do tema escuro, o padrão) atrás da página: sem clarão ao abrir.
    // Com o tema claro, o Android troca esse fundo ao abrir (MainActivity e AppFramePlugin).
    backgroundColor: '#171817',
  },
  plugins: {
    // As chamadas à API saem pelo Android (não pelo navegador do app): sem CORS no caminho.
    CapacitorHttp: { enabled: true },
    // A janela de abertura do Android fica até o aplicativo desenhar o mesmo quadro (src/boot.tsx),
    // que então chama SplashScreen.hide(): a troca não aparece.
    SplashScreen: { launchAutoHide: false, launchFadeOutDuration: 150 },
  },
};

export default config;
