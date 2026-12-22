import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { normalizeGarageFlow, type GarageFlow } from '@app/shared';
import { api } from '@/lib/api-client';

const FLOW_KEY = ['dashboard', 'flow'] as const;

/**
 * A consulta do cartão "Fluxo da garagem agora" (GET /dashboard/flow). O Dashboard a abre junto
 * com a consulta principal, para o cartão não esperar em fila; o cartão usa a mesma chave.
 * Repete a cada minuto e entra na invalidação geral dos avisos ao vivo (lib/live.ts).
 *
 * A resposta é conferida aqui, num ponto só (normalizeGarageFlow): campo faltando vira o valor
 * neutro, e resposta que não é um fluxo vira ERRO da consulta. O cartão mostra a mensagem com
 * "Tentar de novo" em vez de quebrar o Dashboard inteiro.
 */
export function useGarageFlow() {
  return useQuery({
    queryKey: FLOW_KEY,
    queryFn: async (): Promise<GarageFlow> => {
      const flow = normalizeGarageFlow(await api.get<unknown>('/dashboard/flow'));
      if (!flow) throw new Error('Resposta inesperada de /dashboard/flow');
      return flow;
    },
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });
}
