import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { CLIENT_ID, apiEventStream } from './api-client';

interface LiveChange {
  area: string;
  client: string | null;
  at: string;
}

/**
 * Avisos ao vivo do servidor (GET /api/live): quando qualquer pessoa grava algo, em
 * qualquer perfil ou aparelho, as consultas abertas nesta tela buscam de novo. O PAM
 * que registrou a chegada no celular aparece no Dashboard do CCO na hora. A conexão
 * caída volta sozinha, com espera crescente, e ao voltar atualiza o que mudou no meio.
 */
export function useLiveUpdates(): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Várias gravações seguidas (o kit de material, item a item) viram uma busca só.
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void queryClient.invalidateQueries({ refetchType: 'active' }), 400);
    };
    void (async () => {
      let wait = 2_000;
      while (!abort.signal.aborted) {
        const opened = Date.now();
        try {
          await apiEventStream<LiveChange>('/live', undefined, {
            method: 'GET',
            signal: abort.signal,
            // A própria tela já se atualizou com a gravação que fez.
            onEvent: (change) => {
              if (change.client !== CLIENT_ID) refresh();
            },
          });
        } catch {
          /* queda da conexão: tenta de novo abaixo */
        }
        if (abort.signal.aborted) break;
        if (Date.now() - opened > 60_000) wait = 2_000;
        await new Promise((resolve) => setTimeout(resolve, wait));
        wait = Math.min(wait * 2, 30_000);
        refresh();
      }
    })();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [queryClient]);
}
