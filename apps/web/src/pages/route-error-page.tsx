import { useEffect } from 'react';
import { isRouteErrorResponse, useRouteError } from 'react-router-dom';
import { ErrorScreen } from '@/components/status/error-screen';
import { NotFoundPage } from '@/pages/not-found-page';

/**
 * Erro numa tela (renderização, carga de dados ou de uma parte do sistema):
 * o roteador troca a tela por esta, e o resto do sistema segue de pé.
 * Endereço que o roteador não conhece continua sendo a 404.
 */
export function RouteErrorPage() {
  const error = useRouteError();
  const notFound = isRouteErrorResponse(error) && error.status === 404;

  useEffect(() => {
    if (!notFound) console.error('[erro inesperado]', error);
  }, [error, notFound]);

  return notFound ? <NotFoundPage /> : <ErrorScreen error={error} />;
}
