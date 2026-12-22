/* global self, URL */
/*
 * Aviso no celular com o sistema fechado (Web Push). Com o sistema aberto e na
 * frente, o toast da própria tela já avisa: aqui não repete.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

/*
 * Um service worker para as duas marcas (Transppass e, em /csc, Grupo CSC). A página grava no
 * Cache Storage de qual marca é este aparelho (features/alerts/push.ts); o aviso sai com o nome,
 * o ícone e o endereço dela. Sem registro, vale a Transppass, como sempre foi.
 * Quando o servidor disser a marca da inscrição no próprio aviso (`brand: 'csc'`), ela vale mais
 * que o registro do aparelho, que só guarda a última marca aberta neste navegador.
 */
const KNOWN_BRANDS = {
  transppass: { id: 'transppass', basename: '', system: 'Transppass PCM', name: 'Transppass', wordmark: 'TRANSPPASS', ia: 'ia.Transppass', icon: '/icon-192.png', badge: '/icon-badge.png' },
  csc: { id: 'csc', basename: '/csc', system: 'CSC PCM', name: 'CSC', wordmark: 'GRUPO CSC', ia: 'ia.CSC', icon: '/icon-csc-192.png', badge: '/icon-csc-badge.png' },
};

async function deviceBrand(fromPush) {
  if (typeof fromPush === 'string' && KNOWN_BRANDS[fromPush]) return KNOWN_BRANDS[fromPush];
  try {
    const cache = await self.caches.open('pcm-brand');
    const res = await cache.match('/__brand.json');
    return res ? await res.json() : null;
  } catch {
    return null;
  }
}

/* O texto do aviso é redigido no servidor para todos os aparelhos: o nome da marca entra aqui. */
function brandText(brand, text) {
  if (!brand || brand.id === 'transppass' || typeof text !== 'string') return text;
  return text.replace(/(?<![@\w./-])(ia\.)?(Transppass|TRANSPPASS)(?![\w@-]|\.[a-z])/g, (m, ia, word) => {
    if (ia) return brand.ia;
    // Como na tela (brand/brand.ts): em caixa alta é o nome do logotipo.
    return word === 'TRANSPPASS' ? brand.wordmark || brand.name : brand.name;
  });
}

function brandHref(brand, href) {
  const base = brand && brand.basename ? brand.basename : '';
  if (!base || !href.startsWith('/') || href === base || href.startsWith(base + '/')) return href;
  return base + href;
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Transppass PCM', body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (windows.some((w) => w.visibilityState === 'visible' && w.focused)) return;
      const critical = data.severity === 'critical';
      const brand = await deviceBrand(data.brand);
      await self.registration.showNotification(brandText(brand, data.title) || (brand && brand.system) || 'Transppass PCM', {
        body: brandText(brand, data.body) || '',
        tag: data.tag,
        renotify: Boolean(data.tag) && critical,
        requireInteraction: critical,
        icon: (brand && brand.icon) || '/icon-192.png',
        badge: (brand && brand.badge) || '/icon-badge.png',
        data: { href: brandHref(brand, data.href || '/') },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const href = (event.notification.data && event.notification.data.href) || '/';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Só reaproveita janela da mesma marca do aviso: uma aba da Transppass não é levada para
      // /csc (nem o contrário). Sem janela da marca, abre uma nova.
      const inCsc = (path) => /^\/csc(\/|$)/i.test(path);
      const target = new URL(href, self.location.origin);
      for (const w of windows) {
        const url = new URL(w.url);
        if (url.origin === self.location.origin && inCsc(url.pathname) === inCsc(target.pathname)) {
          await w.focus();
          if ('navigate' in w) await w.navigate(href).catch(() => undefined);
          return;
        }
      }
      await self.clients.openWindow(href);
    })(),
  );
});
