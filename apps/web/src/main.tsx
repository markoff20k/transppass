import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from 'react-router-dom';
import { AppErrorBoundary } from '@/components/status/app-error-boundary';
import { AuthProvider } from '@/features/auth/auth-provider';
import { ThemeProvider } from '@/features/theme/theme-provider';
import { UpdateNotice } from '@/components/status/update-notice';
import { startAppVersionWatch } from '@/lib/app-version';
import { queryClient } from '@/lib/query-client';
import { router } from '@/routes';
// Fontes empacotadas com o app: sem CDN, funcionam com a garagem offline.
import '@fontsource/barlow/400.css';
import '@fontsource/barlow/500.css';
import '@fontsource/barlow/600.css';
import '@fontsource/barlow/700.css';
// 400: o número do carro depois do 80/81 (prefixo do CCO) fica em peso normal.
import '@fontsource/barlow-condensed/400.css';
import '@fontsource/barlow-condensed/600.css';
import '@fontsource/barlow-condensed/700.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-mono/600.css';
import '@fontsource-variable/doto/full.css';
import './styles.css';
// Celular e tablet em pé: todas as regras ficam dentro de @media screen and (max-width: 1023.98px).
import './mobile/index.css';
import { I18nProvider } from '@/i18n/i18n-provider';

/**
 * No modo mock o MSW precisa estar interceptando ANTES do primeiro render:
 * o AuthProvider dispara /auth/me na montagem, e essa chamada não pode
 * escapar para a rede. O import é dinâmico para que o MSW fique fora do
 * bundle de produção.
 */
async function bootstrap() {
  if (import.meta.env.VITE_MOCK === 'true') {
    const { startMockWorker } = await import('./mocks/browser');
    await startMockWorker();
  }

  const container = document.getElementById('root');
  if (!container) throw new Error('Elemento #root nao encontrado');

  createRoot(container).render(
    <StrictMode>
      {/* Por fora de tudo: erro que escapa do roteador ainda mostra a tela de erro, não a página em branco. */}
      <AppErrorBoundary>
        <ThemeProvider>
          <I18nProvider>
            <QueryClientProvider client={queryClient}>
              <AuthProvider>
                <RouterProvider router={router} />
              </AuthProvider>
              {/* Fora do roteador: o aviso de versão nova aparece em qualquer tela, até no login. */}
              <UpdateNotice />
            </QueryClientProvider>
          </I18nProvider>
        </ThemeProvider>
      </AppErrorBoundary>
    </StrictMode>,
  );

  // Tela aberta durante um deploy: descobre a versão nova sem a pessoa recarregar (lib/app-version.ts).
  startAppVersionWatch({ router, isSaving: () => queryClient.isMutating() > 0 });
}

void bootstrap();
