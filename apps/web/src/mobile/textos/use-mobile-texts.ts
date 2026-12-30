import { useI18n } from '@/i18n/i18n.context';
import { Locale } from '@/i18n/dictionaries';

/**
 * Textos que só existem no celular e no tablet em pé, por frente de tela.
 *
 * Cada frente guarda os dela num arquivo próprio desta pasta (`textos/<frente>.ts`), com as duas
 * línguas, e lê com este hook. Assim as frentes não disputam o `i18n/dictionaries.ts`; texto que a
 * tela do computador já tem continua vindo de `useI18n().t`, sem cópia.
 *
 * ```ts
 * export const FILAS_TEXTS = { pt: { nextStep: 'Próximo passo' }, en: { nextStep: 'Next step' } };
 * const tm = useMobileTexts(FILAS_TEXTS);
 * ```
 */
export function useMobileTexts<T>(texts: { pt: T; en: T }): T {
  const { locale } = useI18n();
  return locale === Locale.EN ? texts.en : texts.pt;
}
