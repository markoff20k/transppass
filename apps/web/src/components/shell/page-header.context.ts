import { createContext, useContext, useEffect, useLayoutEffect, useSyncExternalStore, type ReactNode } from 'react';

/**
 * Subheader controlado pela página.
 *
 * Cada tela declara título, descrição e ações uma vez com `usePageHeader`, e o
 * shell renderiza no lugar certo. Assim o subheader é um só para o sistema
 * inteiro, e nenhuma tela precisa saber como ele é desenhado.
 */
export interface PageHeaderSpec {
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: ReactNode;
  /** Trilha do breadcrumb: rótulos e rotas dos pais. */
  crumbs?: { label: string; to?: string }[];
}

/**
 * Os botões do subheader ficam fora do estado do shell: mudam a cada render da página
 * (o botão ativo de um seletor, um disabled), e só o subheader escuta, sem re-render em cascata.
 */
export interface PageHeaderActionsStore {
  get: () => ReactNode;
  set: (actions: ReactNode) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createPageHeaderActionsStore(): PageHeaderActionsStore {
  let current: ReactNode = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (actions) => {
      if (actions === current) return;
      current = actions;
      listeners.forEach((l) => l());
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export interface PageHeaderContextValue {
  spec: PageHeaderSpec | null;
  setSpec: (spec: PageHeaderSpec | null) => void;
  actions: PageHeaderActionsStore;
}

export const PageHeaderContext = createContext<PageHeaderContextValue | null>(null);

export function usePageHeader(spec: PageHeaderSpec): void {
  const ctx = useContext(PageHeaderContext);
  if (!ctx) throw new Error('usePageHeader precisa estar dentro do AppShell');

  const { setSpec, actions: store } = ctx;
  const { eyebrow, title, description, actions, crumbs } = spec;
  const crumbsKey = JSON.stringify(crumbs ?? []);

  useEffect(() => {
    setSpec({ eyebrow, title, description, crumbs });
    return () => setSpec(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setSpec, eyebrow, title, description, crumbsKey]);

  // Os botões acompanham todo render da página: o seletor ativo nunca fica para trás.
  useLayoutEffect(() => {
    store.set(actions ?? null);
  });
  useLayoutEffect(() => () => store.set(null), [store]);
}

/** Os botões da página atual no subheader. */
export function usePageHeaderActions(): ReactNode {
  const ctx = useContext(PageHeaderContext);
  const store = ctx?.actions;
  return useSyncExternalStore(store?.subscribe ?? noopSubscribe, store?.get ?? noopGet);
}

const noopSubscribe = () => () => {};
const noopGet = () => null;

export function usePageHeaderSpec(): PageHeaderSpec | null {
  const ctx = useContext(PageHeaderContext);
  return ctx?.spec ?? null;
}
