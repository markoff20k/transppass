import { useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { WhatIfRequest, WhatIfResponse } from '@app/shared';
import { api } from '@/lib/api-client';

/** Espera depois da última troca (carro, dia, hora) antes de pedir a conta. */
export const WHAT_IF_DEBOUNCE_MS = 350;

interface Options {
  /**
   * A comparação que o sistema também calcula (ex.: a mesma ação às 9h, depois da saída;
   * `pullOutAlternative` em what-if-tiles). Nulo: só a simulação principal.
   */
  alternative?: (req: WhatIfRequest) => WhatIfRequest | null;
  /** Desliga sem perder o último resultado da tela (padrão: ligado). */
  enabled?: boolean;
}

export interface WhatIfState {
  /** A resposta do pedido mais novo (ou, enquanto recalcula, a anterior, com `busy`). */
  data: WhatIfResponse | undefined;
  /** A resposta da comparação, do mesmo pedido de `data`. */
  alternative: WhatIfResponse | undefined;
  /** O pedido a que `data` responde (o início, para a frase da saída). */
  request: WhatIfRequest | null;
  /** O pedido da comparação a que `alternative` responde. */
  alternativeRequest: WhatIfRequest | null;
  /** Recalculando: há um pedido mais novo que o corpo na tela. Ligar o véu com isto. */
  busy: boolean;
  /** Primeira conta ainda sem resposta (nada a mostrar). */
  loading: boolean;
  error: Error | null;
  /** Pede a mesma conta de novo (depois de uma falha). */
  retry: () => void;
}

const post = (req: WhatIfRequest, signal: AbortSignal) => api.post<WhatIfResponse>('/simulations/what-if', req, { signal });

/**
 * Simulador "e se" com o antes × depois sempre do pedido mais novo.
 *
 * Cada troca espera 350 ms; o pedido vira a chave da consulta, então uma resposta velha nunca
 * toma o lugar da nova (a consulta antiga é cancelada pelo sinal). Enquanto recalcula, o corpo
 * anterior fica na tela (`keepPreviousData`) e `busy` liga o véu. Com `alternative`, as duas
 * contas andam juntas e `busy` só apaga quando as duas respondem ao mesmo pedido.
 */
export function useWhatIf(request: WhatIfRequest | null, opts: Options = {}): WhatIfState {
  const enabled = opts.enabled ?? true;
  const key = request ? JSON.stringify(request) : null;
  const [settledKey, setSettledKey] = useState<string | null>(key);

  useEffect(() => {
    if (key === settledKey) return undefined;
    const t = setTimeout(() => setSettledKey(key), WHAT_IF_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [key, settledKey]);

  const settled = useMemo<WhatIfRequest | null>(() => (settledKey ? (JSON.parse(settledKey) as WhatIfRequest) : null), [settledKey]);
  const { alternative: makeAlternative } = opts;
  const altRequest = useMemo(() => (settled && makeAlternative ? makeAlternative(settled) : null), [settled, makeAlternative]);
  const altKey = altRequest ? JSON.stringify(altRequest) : null;

  const main = useQuery({
    queryKey: ['simulations', 'what-if', settledKey],
    queryFn: ({ signal }) => post(settled as WhatIfRequest, signal),
    enabled: enabled && !!settled,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  });
  const alt = useQuery({
    queryKey: ['simulations', 'what-if', altKey],
    queryFn: ({ signal }) => post(altRequest as WhatIfRequest, signal),
    enabled: enabled && !!altRequest,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  });

  // O corpo da tela: a última dupla (principal + comparação) que responde ao mesmo pedido. Uma
  // resposta só vale quando não é a anterior guardada (placeholder); assim os números, a frase da
  // saída e o início que ela cita nunca misturam dois pedidos.
  const mainFresh = !!settled && main.data !== undefined && !main.isPlaceholderData;
  const altFresh = !altRequest || (alt.data !== undefined && !alt.isPlaceholderData) || alt.isError;
  const shown = useRef<Snapshot | null>(null);
  if (!key) shown.current = null;
  else if (mainFresh && altFresh && shown.current?.key !== `${settledKey}|${altKey}`) {
    shown.current = {
      key: `${settledKey}|${altKey}`,
      data: main.data as WhatIfResponse,
      request: settled,
      alternative: altRequest && !alt.isError ? alt.data : undefined,
      alternativeRequest: altRequest && !alt.isError ? altRequest : null,
    };
  }

  const debouncing = key !== settledKey;
  const snap = shown.current;
  // Depois de uma falha, o véu volta quando `retry` refaz a conta ou quando o pedido muda.
  const busy = !!key && enabled && (main.isError ? main.isFetching || debouncing : debouncing || !mainFresh || !altFresh);

  return {
    data: snap?.data,
    alternative: snap?.alternative,
    request: snap?.request ?? null,
    alternativeRequest: snap?.alternativeRequest ?? null,
    busy,
    loading: !!key && !snap && !main.isError,
    error: (main.error as Error | null) ?? null,
    retry: () => {
      void main.refetch();
      if (altRequest) void alt.refetch();
    },
  };
}

interface Snapshot {
  key: string;
  data: WhatIfResponse;
  request: WhatIfRequest | null;
  alternative: WhatIfResponse | undefined;
  alternativeRequest: WhatIfRequest | null;
}
