import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { IaMessageOrigin, IaStatus } from '@app/shared';
import { api } from '@/lib/api-client';
import { useUiPref } from '@/features/auth/use-ui-pref';
import { useMobileShell } from '@/mobile/use-is-mobile';

interface IaContextValue {
  status: IaStatus | null;
  open: boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  conversationId: string | null;
  setConversationId: (id: string | null) => void;
  /**
   * Abre o painel numa conversa nova e já envia esta pergunta (o "Perguntar" dos cartões). A origem
   * padrão é 'system' (pergunta montada por botão, fora das últimas perguntas); o painel passa
   * 'typed' ao repetir uma das últimas perguntas da pessoa. `panel: false` (Mesa de análise) envia
   * sem abrir o painel: lá a conversa é a própria tela.
   */
  ask: (question: string, origin?: IaMessageOrigin, options?: { panel?: boolean }) => void;
  /** Pergunta esperando o painel enviar; o painel limpa depois de enviar. */
  pendingQuestion: string | null;
  pendingOrigin: IaMessageOrigin;
  clearPendingQuestion: () => void;
}

const IaContext = createContext<IaContextValue | null>(null);

/**
 * Estado do painel da ia.Transppass: aberto ou fechado e a conversa atual,
 * guardados na conta (voltam iguais depois de refresh ou em outra máquina).
 * O status (provedor e modelo) vem da API e muda só com reinício dela.
 */
export function IaProvider({ children }: { children: ReactNode }) {
  const [openSaved, setOpenSaved] = useUiPref<boolean>('ia.open', false);
  // No celular e no tablet em pé (até 1023 px) o painel cobre a tela: ele não abre sozinho por ter
  // ficado aberto no computador, e abrir ou fechar ali não muda o que o computador guarda ('ia.open').
  // De 1024 px para cima `mobile` é sempre falso e vale só a preferência da conta, como sempre.
  const mobile = useMobileShell();
  const [openMobile, setOpenMobile] = useState(false);
  const open = mobile ? openMobile : openSaved;
  const setOpenPref = mobile ? setOpenMobile : setOpenSaved;
  // A conversa aberta também é de cada lado: o celular guarda a dele em 'm.ia.conversation' e não troca
  // a conversa que o computador tem aberta ('ia.conversation'). O histórico é o mesmo nos dois.
  const [conversationSaved, setConversationSaved] = useUiPref<string | null>('ia.conversation', null);
  const [conversationMobile, setConversationMobile] = useUiPref<string | null>('m.ia.conversation', null);
  const conversationId = mobile ? conversationMobile : conversationSaved;
  const setConversationPref = mobile ? setConversationMobile : setConversationSaved;
  const status = useQuery({
    queryKey: ['ia', 'status'],
    queryFn: () => api.get<IaStatus>('/ia/status'),
    staleTime: 5 * 60_000,
  });
  const setOpen = useCallback((v: boolean) => setOpenPref(v), [setOpenPref]);
  const toggle = useCallback(() => setOpenPref((v) => !v), [setOpenPref]);
  const setConversationId = useCallback((id: string | null) => setConversationPref(id), [setConversationPref]);
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [pendingOrigin, setPendingOrigin] = useState<IaMessageOrigin>('system');
  const ask = useCallback(
    (question: string, origin: IaMessageOrigin = 'system', options: { panel?: boolean } = {}) => {
      setConversationPref(null);
      setPendingOrigin(origin);
      setPendingQuestion(question);
      if (options.panel !== false) setOpenPref(true);
    },
    [setConversationPref, setOpenPref],
  );
  const clearPendingQuestion = useCallback(() => setPendingQuestion(null), []);
  const value = useMemo<IaContextValue>(
    () => ({ status: status.data ?? null, open, setOpen, toggle, conversationId, setConversationId, ask, pendingQuestion, pendingOrigin, clearPendingQuestion }),
    [status.data, open, setOpen, toggle, conversationId, setConversationId, ask, pendingQuestion, pendingOrigin, clearPendingQuestion],
  );
  return <IaContext.Provider value={value}>{children}</IaContext.Provider>;
}

export function useIa(): IaContextValue {
  const ctx = useContext(IaContext);
  if (!ctx) throw new Error('useIa fora do IaProvider');
  return ctx;
}
