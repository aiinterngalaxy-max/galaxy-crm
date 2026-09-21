// Follow-up reminder push notifications. Minimal on purpose: this only
// handles the 'push' and 'notificationclick' events needed for desktop
// alerts — it is NOT a full offline/caching service worker.

self.addEventListener('push', event => {
  let data = {}
  try { data = event.data ? event.data.json() : {} } catch { /* non-JSON payload, ignore */ }

  const title = data.title || 'Follow-up reminder'
  const options = {
    body: data.body || '',
    icon: '/galaxy-logo.png',
    badge: '/galaxy-logo.png',
    tag: 'follow-up-reminder', // replaces any still-showing reminder instead of stacking
    renotify: true,
    data: { url: data.url || '/follow-ups-live' },
  }

  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const url = event.notification.data?.url || '/follow-ups-live'

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.navigate(url)
          return client.focus()
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url)
    }),
  )
})
