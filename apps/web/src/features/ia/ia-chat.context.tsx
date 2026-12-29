import { createContext, useCallback, useContext, type ReactNode } from 'react';
import { useIa } from './ia.context';
import { useIaChat } from './use-ia-chat';

export type IaChat = ReturnType<typeof useIaChat>;

const IaChatContext = createContext<IaChat | null>(null);

/**
 * A conversa em andamento com a ia.Transppass, uma só para o sistema: o painel lateral e a Mesa
 * de análise leem a mesma (conversa atual, resposta chegando, envio em curso). Abrir a conversa
 * num lugar continua no outro, inclusive no meio de uma resposta.
 */
export function IaChatProvider({ children }: { children: ReactNode }) {
  const { conversationId, setConversationId } = useIa();
  const onCreated = useCallback((id: string) => setConversationId(id || null), [setConversationId]);
  const chat = useIaChat(conversationId, onCreated);
  return <IaChatContext.Provider value={chat}>{children}</IaChatContext.Provider>;
}

export function useSharedIaChat(): IaChat {
  const ctx = useContext(IaChatContext);
  if (!ctx) throw new Error('useSharedIaChat fora do IaChatProvider');
  return ctx;
}
