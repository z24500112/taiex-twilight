// 通知設定's service worker: shows the pushes the notify worker sends
// (internal/notify, Web Push) as system notifications, which Windows shows as
// toasts, and opens the delivery's list when one is clicked.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

self.addEventListener('push', event => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = {body: event.data ? event.data.text() : ''}
  }
  event.waitUntil((async () => {
    await self.registration.showNotification(data.title || '暮盤通知', {
      body: data.body || '',
      tag: data.tag || 'notify',
      // A newer push of the same rule replaces the shown one and still alerts.
      renotify: true,
      icon: '/apple-touch-icon.png',
      badge: '/favicon.svg',
      lang: 'zh-TW',
      timestamp: Date.now(),
      data: {url: data.url || '/', delivery: data.delivery || 0},
    })
    // 通知測試 (通知方式 › 瀏覽器推播, web/src/components/Notifications.tsx) waits for this: the push
    // reached this browser and went to the system to be shown.
    const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true})
    for (const client of windows) client.postMessage({type: 'notify-received', delivery: data.delivery || 0})
  })())
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const url = new URL(event.notification.data?.url || '/', self.location.origin).href
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true})
    for (const client of windows) {
      if (new URL(client.url).origin !== self.location.origin) continue
      // The open page shows the delivery itself (web/src/main.tsx), even
      // when the browser does not let the window come to the front.
      client.postMessage({type: 'notify-open', url})
      try {
        await client.focus()
      } catch {}
      return
    }
    await self.clients.openWindow(url)
  })())
})
