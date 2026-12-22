import type { PushConfig } from '@app/shared';
import { api } from '@/lib/api-client';
import { brand } from '@/brand/brand';

export type PushState = 'unsupported' | 'unavailable' | 'denied' | 'off' | 'on';

/** O navegador sabe receber aviso com a página fechada (no iPhone, só com o app na tela inicial). */
export function pushSupported(): boolean {
  return import.meta.env.VITE_MOCK !== 'true' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

function keyBytes(base64: string): Uint8Array {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration('/');
  return reg ? reg.pushManager.getSubscription() : null;
}

/** Situação deste aparelho: sem suporte, servidor sem chave, bloqueado, desligado ou ligado. */
export async function pushState(): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  const { publicKey } = await api.get<PushConfig>('/notifications/push');
  if (!publicKey) return 'unavailable';
  if (Notification.permission === 'denied') return 'denied';
  if (!(await currentSubscription())) return 'off';
  await rememberBrand().catch(() => undefined);
  return 'on';
}

/** Pede a permissão, cadastra o aparelho no servidor e devolve a situação final. */
export async function enablePush(): Promise<PushState> {
  const { publicKey } = await api.get<PushConfig>('/notifications/push');
  if (!publicKey) return 'unavailable';
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off';
  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) as BufferSource }));
  const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
  // O service worker é um só para as duas marcas: fica sabendo de qual delas é este aparelho.
  await rememberBrand();
  await api.post('/notifications/push/subscribe', { endpoint: json.endpoint, keys: json.keys });
  return 'on';
}

/**
 * Guarda a marca deste aparelho onde o service worker lê (Cache Storage): o aviso com o sistema
 * fechado sai com o nome, o ícone e o endereço da marca em que a pessoa ligou os avisos.
 */
async function rememberBrand(): Promise<void> {
  if (!('caches' in window)) return;
  const cache = await caches.open(BRAND_CACHE);
  await cache.put(BRAND_CACHE_KEY, new Response(JSON.stringify({ id: brand.id, basename: brand.basename, system: brand.system, name: brand.name, wordmark: brand.wordmark, ia: brand.ia, icon: brand.icon, badge: brand.badge }), { headers: { 'Content-Type': 'application/json' } }));
}
const BRAND_CACHE = 'pcm-brand';
const BRAND_CACHE_KEY = '/__brand.json';

export async function disablePush(): Promise<PushState> {
  const sub = await currentSubscription();
  if (sub) {
    await api.post('/notifications/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => undefined);
    await sub.unsubscribe();
  }
  return 'off';
}
