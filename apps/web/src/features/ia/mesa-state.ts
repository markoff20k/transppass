import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useUiState } from '@/features/auth/use-ui-pref';
import { useIa } from './ia.context';

/** Endereço da Mesa de análise. */
export const MESA_PATH = '/mesa-de-analise';
/** O botão "Perguntar à ia.Transppass" do cabeçalho, na Mesa: leva o cursor ao campo da pergunta. */
export const MESA_FOCUS_EVENT = 'tp:mesa-focus';

/**
 * O quadro de uma conversa, salvo na conta: as respostas fixadas (abas que ficam), a resposta
 * aberta sem fixar (uma só: abrir outra ocupa o lugar dela) e a aba à vista.
 */
export interface MesaBoard {
  pins: string[];
  peek: string | null;
  active: string | null;
}

export type MesaBoards = Record<string, MesaBoard>;

export const EMPTY_BOARD: MesaBoard = { pins: [], peek: null, active: null };
const NO_BOARDS: MesaBoards = {};
/** Quantas conversas guardam o quadro na conta: as mais antigas saem. */
const BOARDS_KEPT = 24;

function putBoard(boards: MesaBoards, conversationId: string, next: MesaBoard): MesaBoards {
  const rest = Object.entries(boards).filter(([id]) => id !== conversationId);
  // O quadro esvaziado também fica salvo: fechar todas as abas não traz a última resposta de volta.
  return Object.fromEntries([...rest, [conversationId, next] as [string, MesaBoard]].slice(-BOARDS_KEPT));
}

/** O quadro da conversa atual e como mudá-lo. `saved` diz se a conta já tem um quadro desta conversa. */
export function useMesaBoard(conversationId: string | null) {
  const [boards, setBoards] = useUiState<MesaBoards>('mesa.boards', NO_BOARDS);
  const saved = conversationId ? boards[conversationId] : undefined;
  const update = useCallback(
    (change: (board: MesaBoard) => MesaBoard) => {
      if (!conversationId) return;
      setBoards((all) => putBoard(all, conversationId, change(all[conversationId] ?? EMPTY_BOARD)));
    },
    [conversationId, setBoards],
  );
  return { board: saved ?? EMPTY_BOARD, saved: saved !== undefined, update };
}

/**
 * O que abre no quadro: a resposta ou, quando ela traz mais de uma tabela ou gráfico (comparar duas
 * tecnologias vem em dois gráficos), cada um deles, com a própria aba.
 */
export const boardItemId = (messageId: string, ordinal: number, total: number) => (total > 1 ? `${messageId}#${ordinal}` : messageId);

/** Abre uma resposta no quadro: fixada, só vai para a frente; solta, ocupa o lugar da resposta aberta sem fixar. */
export const openInBoard = (board: MesaBoard, messageId: string): MesaBoard => ({
  pins: board.pins,
  peek: board.pins.includes(messageId) ? board.peek : messageId,
  active: messageId,
});

/**
 * Do painel lateral para a Mesa de análise: a mesma conversa abre na tela cheia, com a resposta
 * pedida no quadro, e o painel se fecha (na Mesa a conversa é a própria tela).
 */
export function useOpenInMesa() {
  const navigate = useNavigate();
  const { conversationId, setOpen } = useIa();
  const { update } = useMesaBoard(conversationId);
  return useCallback(
    (messageId?: string) => {
      if (messageId) update((board) => openInBoard(board, messageId));
      setOpen(false);
      navigate(MESA_PATH);
    },
    [navigate, setOpen, update],
  );
}
