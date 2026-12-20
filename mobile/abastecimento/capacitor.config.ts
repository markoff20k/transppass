import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'online.transppass.abastecimento',
  appName: 'Abastecimento',
  webDir: 'dist',
  android: {
    // Celular da bomba: sem depuração remota no APK de produção.
    webContentsDebuggingEnabled: process.env.FUEL_DEBUG === '1',
  },
  plugins: {
    // As chamadas à API saem pelo Android (não pelo navegador do app): sem CORS no caminho.
    CapacitorHttp: { enabled: true },
  },
};

export default config;
