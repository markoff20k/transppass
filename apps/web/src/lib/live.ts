import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { LiveNotification, NotificationItem } from '@app/shared';
import { CLIENT_ID, apiEventStream } from './api-client';
import { checkAppVersion } from './app-version';

interface LiveChange {
  area: string;
  client: string | null;
  at: string;
}

type LiveEvent = LiveChange | LiveNotification;
type NotificationListener = (n: NotificationItem, fromThisTab: boolean) => void;

const listeners = new Set<NotificationListener>();

/** Quem mostra o toast se inscreve aqui; o canal entrega cada aviso endereçado a esta pessoa. */
export function onLiveNotification(listener: NotificationListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Avisos ao vivo do servidor (GET /api/live): quando qualquer pessoa grava algo, em
 * qualquer perfil ou aparelho, as consultas abertas nesta tela buscam de novo. O PAM
 * que registrou a chegada no celular aparece no Dashboard do CCO na hora. A conexão
 * caída volta sozinha, com espera crescente, e ao voltar atualiza o que mudou no meio.
 *
 * Pelo mesmo canal chegam os avisos do sininho endereçados a esta pessoa ou ao time
 * dela; a conexão é da conta, então troca quando a pessoa troca.
 */
export function useLiveUpdates(userId: string | undefined): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!userId) return;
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
          await apiEventStream<LiveEvent>('/live', undefined, {
            method: 'GET',
            signal: abort.signal,
            onEvent: (event) => {
              if ('type' in event && event.type === 'notification') {
                for (const l of listeners) l(event.notification, event.client === CLIENT_ID);
                void queryClient.invalidateQueries({ queryKey: ['notifications'] });
                return;
              }
              // A própria tela já se atualizou com a gravação que fez.
              if ((event as LiveChange).client !== CLIENT_ID || (event as LiveChange).area === 'pendencias') refresh();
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
        // Canal caiu e voltou: o servidor pode ter reiniciado num deploy.
        void checkAppVersion();
      }
    })();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [queryClient, userId]);
}
