import { useEffect, useRef, useSyncExternalStore } from 'react';

/**
 * Folhas de baixo para cima abertas agora (Menu, Filtrar, Instalar e as que as telas criarem).
 * O rodapé lê este número: com qualquer folha aberta, o botão do Dashboard baixa para dentro da
 * barra e o entalhe fecha. Cada folha entra ao abrir e sai ao fechar (MobileSheet faz isso sozinha).
 */
type Closer = () => void;

const open = new Map<symbol, Closer>();
const listeners = new Set<() => void>();
let count = 0;

function emit() {
  count = open.size;
  listeners.forEach((l) => l());
}

/** Registra uma folha aberta; devolve a função que a retira. `close` é como o rodapé a fecha. */
export function registerSheet(close: Closer): () => void {
  const id = Symbol('sheet');
  open.set(id, close);
  emit();
  return () => {
    if (open.delete(id)) emit();
  };
}

/** Fecha todas as folhas abertas (toque num item do rodapé). */
export function closeAllSheets(): void {
  [...open.values()].forEach((close) => close());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const get = () => count;
const none = () => 0;

/**
 * Para o que abre como folha sem ser uma MobileSheet (a central de avisos em tela cheia): enquanto
 * `open` for verdadeiro, conta como folha aberta, e o rodapé a fecha ao trocar de tela.
 */
export function useSheetOpen(open: boolean, close: Closer): void {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return undefined;
    // Uma folha por vez: a que estiver aberta (o Menu, por exemplo) fecha antes.
    closeAllSheets();
    return registerSheet(() => closeRef.current());
  }, [open]);
}

/** Quantas folhas estão abertas. */
export function useOpenSheets(): number {
  return useSyncExternalStore(subscribe, get, none);
}
