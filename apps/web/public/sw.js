const CACHE_NAME = 'sidera-static-v1';

const STATIC_PREFIXES = ['/assets/', '/avatars/', '/icons/'];

function isCacheableStaticAsset(url) {
  if (url.origin !== self.location.origin) return false;
  if (url.pathname === '/manifest.webmanifest') return true;
  return STATIC_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
}

function isApiPath(pathname) {
  return pathname === '/api' || pathname.startsWith('/api/');
}

const OFFLINE_HTML =
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SIDERA · 当前离线</title><style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#16171b;color:#eeeef0;font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;padding:24px;text-align:center}main{max-width:340px;padding:24px;border:1px solid #303137;border-radius:14px;background:#1e2025}h1{font-size:17px;margin:0 0 8px}p{margin:0 0 16px;color:#aaaab2;font-size:13px}button{border:0;border-radius:8px;padding:10px 16px;background:#efeff2;color:#16171b;font:inherit;font-weight:600;cursor:pointer}</style></head><body><main><h1>暂时无法连接 SIDERA</h1><p>请检查网络连接或确认宿主机正在运行。</p><button onclick="location.reload()">重新连接</button></main></body></html>';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const accept = request.headers.get('accept') || '';
  if (accept.includes('text/event-stream')) return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isApiPath(url.pathname)) return;

  if (isCacheableStaticAsset(url)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        const response = await fetch(request);
        if (response && response.ok && response.type === 'basic') {
          await cache.put(request, response.clone());
        }
        return response;
      })
    );
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(OFFLINE_HTML, {
            status: 503,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store'
            }
          })
      )
    );
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const rawUrl = typeof data.url === 'string' ? data.url : '/';
  const targetUrl = rawUrl.startsWith('/') && !rawUrl.startsWith('//') ? rawUrl : '/';
  const projectKey = typeof data.projectKey === 'string' ? data.projectKey : '';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clients) => {
      const existing = clients.find((client) => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });
      if (existing) {
        if (projectKey || targetUrl !== '/') {
          existing.postMessage({ type: 'sidera:notification-click', projectKey, url: targetUrl });
        }
        if ('focus' in existing) return existing.focus();
        return undefined;
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
