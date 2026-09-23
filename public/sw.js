// Follow-up reminder push notifications. Minimal on purpose: this only
// handles the 'push' and 'notificationclick' events needed for desktop
// alerts — it is NOT a full offline/caching service worker.

self.addEventListener('push', event => {
  let data = {}
  try { data = event.data ? event.data.json() : {} } catch { /* non-JSON payload, ignore */ }

  // type: 'clear' closes an already-shown notification instead of showing a
  // new one — used by check-stale-locations to make the "employee
  // disconnected" alert disappear on its own once they're back, rather than
  // sitting there until the manager dismisses it manually.
  if (data.type === 'clear' && data.tag) {
    event.waitUntil(
      self.registration.getNotifications({ tag: data.tag }).then(list => list.forEach(n => n.close())),
    )
    return
  }

  const title = data.title || 'Follow-up reminder'
  const options = {
    body: data.body || '',
    icon: '/galaxy-logo.png',
    badge: '/galaxy-logo.png',
    tag: data.tag || 'follow-up-reminder', // replaces any still-showing notification with the same tag instead of stacking
    renotify: true,
    requireInteraction: Boolean(data.requireInteraction), // keeps it pinned until dismissed or cleared, instead of auto-hiding after a few seconds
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
