import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BRANDS } from './src/brand/brand';

/**
 * Identificador do build: data e hora (UTC) mais um sufixo, novo a cada `vite build`.
 * `APP_BUILD_ID` no ambiente fixa o valor (QA, build reproduz�vel).
 */
function makeBuildId(fixed: string | undefined): string {
  if (fixed?.trim()) return fixed.trim();
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Grava `/version.json` na raiz do site com o mesmo identificador embutido no app
 * (`__APP_BUILD__`). A tela aberta compara os dois e sabe que saiu vers�o nova
 * (src/lib/app-version.ts). O servidor entrega o arquivo sempre sem cache.
 */
function versionFile(build: string): Plugin {
  return {
    name: 'app-version-file',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: `${JSON.stringify({ build })}\n` });
    },
  };
}

/**
 * O HTML da marca CSC: o mesmo `index.html` (mesmo app, mesmos arquivos), com o título, os ícones,
 * o manifesto e o `data-brand` já escritos. Quem lê o HTML sem rodar script (prévia de link,
 * favorito) vê a marca certa. Se o `index.html` mudar e um trecho não for achado, o build para.
 */
function cscHtml(html: string): string {
  const from = BRANDS.transppass;
  const to = BRANDS.csc;
  const swaps: [string, string][] = [
    ['<html lang="pt-BR">', `<html lang="pt-BR" data-brand="${to.id}">`],
    [`href="${from.favicon}"`, `href="${to.favicon}"`],
    [`href="${from.manifest}"`, `href="${to.manifest}"`],
    [`rel="apple-touch-icon" href="${from.icon}"`, `rel="apple-touch-icon" href="${to.icon}"`],
    [`name="apple-mobile-web-app-title" content="${from.name}"`, `name="apple-mobile-web-app-title" content="${to.name}"`],
    [`<title>${from.title}</title>`, `<title>${to.title}</title>`],
  ];
  let out = html;
  for (const [a, b] of swaps) {
    if (!out.includes(a)) throw new Error(`csc.html: trecho não encontrado no index.html: ${a}`);
    out = out.replace(a, b);
  }
  return out;
}

/**
 * Em desenvolvimento, `/csc/...` já recebe o HTML da CSC. No build, grava `csc.html` ao lado do
 * `index.html`; o nginx entrega esse arquivo para `/csc` (apps/web/nginx.conf).
 */
function cscPage(): Plugin {
  let outDir = 'dist';
  return {
    name: 'csc-page',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        return ctx.server && /^\/csc(\/|$|\?)/.test(ctx.originalUrl ?? '') ? cscHtml(html) : html;
      },
    },
    writeBundle() {
      writeFileSync(join(outDir, 'csc.html'), cscHtml(readFileSync(join(outDir, 'index.html'), 'utf8')));
    },
  };
}

export default defineConfig(({ mode, command }) => {
  // O .env vive na raiz do monorepo, compartilhado com a API.
  const env = loadEnv(mode, fileURLToPath(new URL('../..', import.meta.url)), '');
  // Em desenvolvimento n�o h� vers�o publicada: o vigia de vers�o fica desligado.
  const build = command === 'build' ? makeBuildId(env.APP_BUILD_ID) : 'dev';

  return {
    plugins: [react(), versionFile(build), cscPage()],
    define: {
      __APP_BUILD__: JSON.stringify(build),
    },
    envDir: fileURLToPath(new URL('../..', import.meta.url)),
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    server: {
      port: 5173,
      proxy: {
        // Em dev o front fala /api e o Vite encaminha: sem CORS, sem URL absoluta.
        '/api': {
          target: env.VITE_API_URL || 'http://localhost:3000',
          changeOrigin: true,
        },
      },
    },
    build: {
      outDir: 'dist',
      // Sem mapas de código: com as bibliotecas de relatório (pdfmake, exceljs) o build passava
      // de 1 GB de memória e caía no servidor; e o código do front não fica exposto em produção.
      sourcemap: false,
    },
  };
});
