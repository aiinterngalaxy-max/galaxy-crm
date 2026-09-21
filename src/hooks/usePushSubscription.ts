import { useCallback, useEffect, useState } from 'react'
import { db, doc, setDoc, serverTimestamp } from '../lib/firebase'
import { useAuth } from '../contexts/AuthContext'

// Same base64url -> Uint8Array conversion the Push API docs use for turning
// a VAPID public key into an applicationServerKey.
function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const rawData = atob(base64)
  return Uint8Array.from([...rawData].map(c => c.charCodeAt(0)))
}

// Short, stable-per-browser id for the subscription doc, so re-subscribing
// on the same device (e.g. after clearing site data) overwrites the same
// doc instead of piling up duplicates.
async function subscriptionDocId(endpoint: string): Promise<string> {
  const bytes = new TextEncoder().encode(endpoint)
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
}

export type PushStatus = 'unsupported' | 'default' | 'denied' | 'granted' | 'subscribing'

export function usePushSubscription() {
  const { user } = useAuth()
  const [status, setStatus] = useState<PushStatus>('default')

  useEffect(() => {
    if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
      setStatus('unsupported')
      return
    }
    setStatus(Notification.permission === 'granted' ? 'granted' : Notification.permission === 'denied' ? 'denied' : 'default')
  }, [])

  const subscribe = useCallback(async () => {
    if (!user || status === 'unsupported') return
    setStatus('subscribing')
    try {
      const permission = await Notification.requestPermission()
      if (permission !== 'granted') { setStatus(permission === 'denied' ? 'denied' : 'default'); return }

      const vapidKey = import.meta.env.VITE_VAPID_PUBLIC_KEY
      if (!vapidKey) { console.error('VITE_VAPID_PUBLIC_KEY not configured'); setStatus('default'); return }

      const registration = await navigator.serviceWorker.register('/sw.js')
      await navigator.serviceWorker.ready

      const existing = await registration.pushManager.getSubscription()
      const subscription = existing ?? await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey) as BufferSource,
      })

      const json = subscription.toJSON()
      const id = await subscriptionDocId(subscription.endpoint)
      await setDoc(doc(db, 'pushSubscriptions', id), {
        uid: user.id,
        endpoint: subscription.endpoint,
        keys: json.keys,
        createdAt: serverTimestamp(),
      })

      setStatus('granted')
    } catch (err) {
      console.error('[usePushSubscription] subscribe failed:', err)
      setStatus(Notification.permission === 'granted' ? 'granted' : 'default')
    }
  }, [user, status])

  return { status, subscribe }
}
