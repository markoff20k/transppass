import { UserRole } from '@app/shared';
import { navItemsFor, type NavItem, type NavKey } from '@/components/shell/nav';

/**
 * Os dois atalhos da esquerda do rodapé, por perfil (decisão do cliente em 30/12/2026).
 * O rodapé tem sempre cinco itens: [atalho 1] [atalho 2] [Dashboard] [Mesa de análise] [Menu].
 */
const BY_ROLE: Partial<Record<UserRole, readonly [NavKey, NavKey]>> = {
  [UserRole.ADMIN]: ['queue', 'scheduling'],
  [UserRole.PCM]: ['queue', 'scheduling'],
  [UserRole.CCO]: ['fleet', 'events'],
  [UserRole.PLANTAO]: ['operations', 'queue'],
  [UserRole.SOCORRO]: ['field', 'fleet'],
  [UserRole.MANUTENCAO]: ['queue', 'workOrders'],
  [UserRole.MECANICO]: ['workOrders', 'fleet'],
  [UserRole.INSPETOR]: ['workOrders', 'cleaning'],
  [UserRole.ESTOQUE]: ['stock', 'scheduling'],
  [UserRole.LIMPEZA]: ['cleaning', 'events'],
  [UserRole.GESTAO]: ['metrics', 'fleet'],
};

/** Telas que já têm lugar fixo no rodapé: nunca entram como atalho do perfil. */
const FIXED: readonly NavKey[] = ['dashboard', 'analysisDesk'];

/** Atalho do rodapé: uma tela do menu ou, na falta dela, Minha conta. */
export type FooterShortcut = { kind: 'screen'; item: NavItem } | { kind: 'account' };

export const ACCOUNT_PATH = '/perfil';

/**
 * Os dois atalhos do perfil, já conferidos com o que ele enxerga no menu (navItemsFor).
 * Regra de reserva: posição livre recebe Painel da frota; se ele já está no rodapé ou o perfil
 * não o enxerga, Minha conta. Devolve `null` para quem não tem menu no navegador (Abastecedor).
 */
export function footerShortcutsFor(role: UserRole | undefined): [FooterShortcut, FooterShortcut] | null {
  const allowed = navItemsFor(role);
  if (allowed.length === 0) return null;
  const byKey = (key: NavKey) => allowed.find((i) => i.key === key && !FIXED.includes(i.key));
  const picked: FooterShortcut[] = [];
  const has = (key: NavKey) => picked.some((s) => s.kind === 'screen' && s.item.key === key);
  for (const key of (role && BY_ROLE[role]) ?? []) {
    const item = byKey(key);
    if (item && !has(key)) picked.push({ kind: 'screen', item });
  }
  while (picked.length < 2) {
    const fleet = byKey('fleet');
    if (fleet && !has('fleet')) picked.push({ kind: 'screen', item: fleet });
    else picked.push({ kind: 'account' });
  }
  return [picked[0]!, picked[1]!];
}

/** A tela atual é do item quando o endereço é o dele ou está abaixo dele (a mesma regra do menu lateral). */
export function isCurrentPath(pathname: string, to: string): boolean {
  return to === '/' ? pathname === '/' : pathname === to || pathname.startsWith(`${to}/`);
}
