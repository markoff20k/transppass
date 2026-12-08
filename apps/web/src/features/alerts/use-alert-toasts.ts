import { useEffect, useRef } from 'react';
import type { NotificationItem } from '@app/shared';
import { useAuth } from '@/features/auth/use-auth';
import { onLiveNotification } from '@/lib/live';
import { toast, type ToastTone } from '@/lib/toast';
import { useCcoPrefixes } from '@/components/ui/car-code';
import { chime } from './chime';
import { withCarPrefix } from './car-text';

const TONE: Record<NotificationItem['severity'], ToastTone> = { critical: 'error', warning: 'warning', info: 'info', good: 'success' };
/** Vermelho só para segurança, socorro e retrabalho; o resto do crítico fica roxo (pede ação). */
const RED_KINDS: ReadonlySet<string> = new Set(['safety', 'rescue', 'rework']);
const toneOf = (n: NotificationItem): ToastTone =>
  n.severity === 'critical' && n.kind != null && !RED_KINDS.has(n.kind) ? 'pending' : TONE[n.severity];
/** Crítico fica até alguém fechar; o resto some sozinho. */
const DURATION: Record<NotificationItem['severity'], number> = { critical: 0, warning: 9_000, info: 6_500, good: 5_000 };
const ORDER: Record<NotificationItem['severity'], number> = { critical: 0, warning: 1, info: 2, good: 3 };
/** Avisos que chegam juntos (até este intervalo) viram um toast só quando passam de dois. */
const GATHER_MS = 700;

/**
 * Toast do aviso que chega ao vivo: tom e duração pela gravidade, som no crítico,
 * nada para o próprio gesto desta aba nem para o tipo que a pessoa silenciou (o
 * crítico sempre passa). Vários de uma vez viram um resumo.
 */
export function useAlertToasts(): void {
  const { user } = useAuth();
  const prefs = useRef(user?.preferences);
  prefs.current = user?.preferences;
  const prefixes = useCcoPrefixes();
  const prefixesRef = useRef(prefixes);
  prefixesRef.current = prefixes;

  useEffect(() => {
    const car = (text: string) => withCarPrefix(text, prefixesRef.current);
    let buffer: NotificationItem[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      const list = buffer.sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
      buffer = [];
      if (list.length === 0) return;
      const worst = list[0]!;
      if (list.length > 2) {
        toast.show(toneOf(worst), `${list.length} novos avisos`, {
          description: list.slice(0, 3).map((n) => car(n.title)).join(' · ') + (list.length > 3 ? ` · e mais ${list.length - 3}` : ''),
          duration: DURATION[worst.severity] || 12_000,
          ...(worst.href ? { action: { label: 'Abrir o mais urgente', href: worst.href } } : {}),
        });
      } else {
        for (const n of list) {
          toast.show(toneOf(n), car(n.title), {
            description: car(n.body),
            duration: DURATION[n.severity],
            ...(n.href ? { action: { label: 'Abrir', href: n.href } } : {}),
          });
        }
      }
      if (worst.severity === 'critical' && prefs.current?.notificationSound !== false) chime();
    };
    const off = onLiveNotification((n, fromThisTab) => {
      const p = prefs.current;
      if (!p || p.notifications === false || fromThisTab) return;
      if (n.kind && n.severity !== 'critical' && p.mutedKinds?.includes(n.kind)) return;
      buffer.push(n);
      clearTimeout(timer);
      timer = setTimeout(flush, GATHER_MS);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, []);
}
