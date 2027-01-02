/* LifeSteward Service Worker：让 /m 满足可安装条件，不做离线缓存，避免旧页面与接口缓存问题。 */

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  // API（含 SSE 流式问答）与对象存储透传给网络，不经过 Service Worker
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/rustfs/')) return

  event.respondWith(fetch(request))
})
