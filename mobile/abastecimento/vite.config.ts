import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

/**
 * Aplicativo de abastecimento. Usa os mesmos formatos (@app/shared) e as mesmas cores
 * (@app/design-kit) do sistema, lidos direto do código-fonte do monorepo: o app fica
 * fora dos workspaces para as dependências do Android não entrarem no build do servidor.
 */
export default defineConfig({
  plugins: [react()],
  base: './',
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  resolve: {
    alias: {
      '@app/shared': fileURLToPath(new URL('../../packages/shared/src/index.ts', import.meta.url)),
      '@design-kit': fileURLToPath(new URL('../../packages/design-kit/src/css', import.meta.url)),
    },
  },
  server: {
    // Só para olhar no navegador: a API de teste responde por trás do Vite, sem CORS.
    proxy: { '/api': { target: process.env.FUEL_API_PROXY || 'http://localhost:3100', changeOrigin: true } },
  },
  build: { outDir: 'dist', sourcemap: false, target: 'es2020' },
  test: { environment: 'node' },
} as never);
