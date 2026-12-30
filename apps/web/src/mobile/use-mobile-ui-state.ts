import { useUiState } from '@/features/auth/use-ui-pref';

/**
 * Estado de interface do celular e do tablet em pé, salvo na conta (preferences.ui) em chave
 * própria, com o prefixo "m.". O computador nunca lê nem grava chave "m.": o que a pessoa
 * arruma no celular não muda a tela do computador, e o contrário também vale.
 *
 * Uso, igual ao useUiState:
 *   const [view, setView] = useMobileUiState<'lista' | 'mapa'>('frota.view', 'lista');   // grava "m.frota.view"
 */
export function useMobileUiState<T>(key: string, fallback: T) {
  return useUiState<T>(`m.${key}`, fallback);
}

/**
 * A chave de um hook que a tela já usa (useTableFilters, usePager, useUiState), para o ramo mobile
 * gravar em lugar próprio sem mudar nada no computador:
 *   const filters = useTableFilters(mobileKey(isMobile, 'usuarios'), rows, cols);   // "m.usuarios" no celular
 * Com `mobile` falso devolve a chave como veio, a que o computador sempre usou.
 */
export function mobileKey(mobile: boolean, key: string): string {
  return mobile ? `m.${key}` : key;
}
