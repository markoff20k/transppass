import type { LucideIcon } from 'lucide-react';
import type { UserRole } from '@app/shared';
import { brand } from '@/brand/brand';
import { navItemsFor, type NavKey } from '@/components/shell/nav';

/** Atalho oferecido nas telas de situação (404, erro inesperado). */
export interface StatusShortcut {
  key: NavKey;
  to: string;
  label: string;
  icon: LucideIcon;
}

/** Telas oferecidas como atalho, na ordem; só entram as que o perfil pode abrir. */
const SHORTCUTS: NavKey[] = ['queue', 'workOrders', 'fleet', 'metrics'];

export function statusShortcutsFor(role: UserRole | undefined, labels: Record<NavKey, string>): StatusShortcut[] {
  if (role === undefined) return [];
  const allowed = navItemsFor(role);
  return SHORTCUTS.flatMap((key) =>
    allowed.filter((item) => item.key === key).map((item) => ({ key, to: item.to, label: labels[key], icon: item.icon })),
  );
}

/** Endereço de uma tela para um link comum (com recarga), respeitando a base do app. */
export function appHref(to: string): string {
  return `${import.meta.env.BASE_URL.replace(/\/$/, '')}${brand.basename}${to}`;
}

/**
 * Falha ao baixar uma parte do sistema: quase sempre o sistema foi atualizado
 * com a tela aberta e o arquivo que ela conhece mudou de nome no servidor.
 */
export function isChunkError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return (
    name === 'ChunkLoadError' ||
    /dynamically imported module|Importing a module script failed|Loading (CSS )?chunk|Unable to preload CSS/i.test(message)
  );
}

/** Código curto para a pessoa informar ao suporte: data, hora e 4 caracteres (ex.: 261221-1432-K7QF). */
export function makeErrorRef(at: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  // Sem 0/O, 1/I: o código é ditado por telefone.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let tail = '';
  for (let i = 0; i < 4; i += 1) tail += alphabet[Math.floor(Math.random() * alphabet.length)];
  return `${two(at.getFullYear() % 100)}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}-${tail}`;
}

/** A mensagem técnica do erro, para quem dá suporte — nunca vai para a tela do usuário. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}${error.stack ? `\n${error.stack.split('\n').slice(0, 12).join('\n')}` : ''}`;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const e = error as { status?: unknown; statusText?: unknown; data?: unknown };
    if (e.status !== undefined) return `${String(e.status)} ${String(e.statusText ?? '')} ${typeof e.data === 'string' ? e.data : ''}`.trim();
    try {
      return JSON.stringify(error);
    } catch {
      /* objeto que não vira texto */
    }
  }
  return String(error);
}

/** Copia um texto; sem a área de transferência do navegador, tenta o caminho antigo. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* sem permissão ou fora de contexto seguro: tenta pelo campo de texto */
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}
