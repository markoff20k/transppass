import { useSyncExternalStore } from 'react';
import { useAuth } from '@/features/auth/use-auth';

/**
 * O corte único do sistema: "mobile" é a janela com até 1023 px de largura (celular e tablet em pé).
 * De 1024 px para cima vale o computador, sem nenhuma mudança (tablet deitado e TV incluídos).
 * A mesma consulta está escrita em todo arquivo CSS desta pasta: `@media screen and (max-width: 1023.98px)`.
 *
 * `screen and` é obrigatório: o papel de impressão (A4 = 794 px) é mais estreito que o corte, e sem
 * ele imprimir a partir do computador trocaria o casco no meio da impressão.
 */
export const MOBILE_MAX_WIDTH = 1023.98;
export const MOBILE_QUERY = `screen and (max-width: ${MOBILE_MAX_WIDTH}px)`;

/** Celular: até 767 px. De 768 a 1023 px é o tablet em pé (rótulos do rodapé em uma linha). */
export const PHONE_QUERY = 'screen and (max-width: 767.98px)';

function store(query: string) {
  const mq = typeof window === 'undefined' || !window.matchMedia ? null : window.matchMedia(query);
  return {
    subscribe: (listener: () => void) => {
      mq?.addEventListener('change', listener);
      return () => mq?.removeEventListener('change', listener);
    },
    get: () => mq?.matches ?? false,
  };
}

const mobile = store(MOBILE_QUERY);
const phone = store(PHONE_QUERY);
const never = () => false;

/**
 * Só a largura: verdadeiro com a janela até 1023 px. Tela e componente compartilhado usam
 * `useMobileShell()`, que também confere se a pessoa tem o casco mobile.
 */
export function useIsMobile(): boolean {
  return useSyncExternalStore(mobile.subscribe, mobile.get, never);
}

/**
 * O casco mobile está na tela? Janela até 1023 px E perfil com menu no navegador. O Abastecedor não
 * tem menu no navegador: para ele tudo fica como era antes do casco mobile, em qualquer largura.
 * É este o teste dos ramos `mobile ? <Novo /> : <existente intacto />` em arquivo compartilhado.
 */
export function useMobileShell(): boolean {
  const { user } = useAuth();
  return useIsMobile() && user?.role !== 'ABASTECEDOR';
}

/** Verdadeiro até 767 px. Só faz sentido dentro do casco mobile. */
export function useIsPhone(): boolean {
  return useSyncExternalStore(phone.subscribe, phone.get, never);
}

/** Fora do React (ouvinte de evento, módulo): a janela está no corte mobile agora? */
export function isMobileNow(): boolean {
  return mobile.get();
}

/** Fora do React: avisa quando a janela entra ou sai do corte mobile. Devolve como parar de ouvir. */
export function onMobileChange(listener: () => void): () => void {
  return mobile.subscribe(listener);
}
