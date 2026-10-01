import { useEffect, useRef } from 'react'
import { doc, updateDoc, serverTimestamp } from 'firebase/firestore'
import { Capacitor, registerPlugin } from '@capacitor/core'
import type { BackgroundGeolocationPlugin, Location, CallbackError } from '@capacitor-community/background-geolocation'
import { db } from '../lib/firebase'

const BackgroundGeolocation = registerPlugin<BackgroundGeolocationPlugin>('BackgroundGeolocation')

// How often a moved position is allowed to hit Firestore — watchPosition can
// fire many times a minute on a moving phone; without this every twitch of
// GPS accuracy would spend a write.
const MIN_WRITE_INTERVAL_MS = 30_000

// distanceFilter (native path) only calls back when the phone has actually
// moved, so a stationary user would otherwise never refresh lastLocationAt
// and the "Team Location" widget would show them as increasingly stale
// despite tracking correctly. Resend the last known fix on a timer,
// independent of movement — same pattern NativeCheckIn.tsx uses. The resend only happens while the phone's location is
// actually on (a fresh check each time): resending blindly kept an employee "Live" after they switched location off.
const HEARTBEAT_MS = 45_000

/** Resolves true when the phone can still produce a position (location switched on and permitted). */
function locationStillOn(): Promise<boolean> {
  if (!('geolocation' in navigator)) return Promise.resolve(false)
  return new Promise(resolve => navigator.geolocation.getCurrentPosition(
    () => resolve(true),
    () => resolve(false),
    { enableHighAccuracy: false, maximumAge: 5 * 60_000, timeout: 15_000 },
  ))
}

/**
 * Shares this user's live position onto their `users/{uid}` doc while
 * they've granted location permission — powers the "Team Location" widget
 * on the Management dashboard.
 *
 * Two different mechanisms depending on where this runs:
 * - Inside the native Android app (the APK): uses
 *   @capacitor-community/background-geolocation, the same plugin
 *   NativeCheckIn.tsx already uses for employee check-ins. This is what
 *   actually survives the screen locking / app being minimized, at the
 *   cost of Android requiring a persistent "tracking active" notification
 *   the whole time it runs — that trade isn't optional, it's how Android
 *   keeps background location tracking honest.
 * - In a normal web browser (the Vercel-hosted site, not the APK): falls
 *   back to the browser's plain Geolocation API, which has no access once
 *   the tab is closed or the phone is locked — foreground-only there, same
 *   as before.
 */
export function useLocationTracking(userId: string | undefined, enabled: boolean) {
  const lastWriteRef = useRef(0)
  const lastPositionRef = useRef<{ lat: number; lng: number } | null>(null)

  useEffect(() => {
    if (!enabled || !userId) return

    function send(lat: number, lng: number) {
      lastWriteRef.current = Date.now()
      lastPositionRef.current = { lat, lng }
      updateDoc(doc(db, 'users', userId!), {
        lastLocation: { lat, lng },
        lastLocationAt: serverTimestamp(),
      }).catch(() => { /* best-effort; a missed ping isn't worth surfacing */ })
    }

    if (Capacitor.isNativePlatform()) {
      let watcherId: string | null = null
      let heartbeat: ReturnType<typeof setInterval> | null = null
      let cancelled = false

      BackgroundGeolocation.addWatcher(
        {
          backgroundTitle: 'Galaxy CRM is sharing your location',
          backgroundMessage: 'Your location is visible to your team while the app is running.',
          requestPermissions: true,
          stale: false,
          distanceFilter: 30,
        },
        (position?: Location, error?: CallbackError) => {
          // an error here is the plugin reporting location switched off / permission revoked: stop vouching for the old fix
          if (error) { lastPositionRef.current = null; return }
          if (!position) return
          const now = Date.now()
          if (now - lastWriteRef.current < MIN_WRITE_INTERVAL_MS) return
          send(position.latitude, position.longitude)
        },
      ).then(id => {
        if (cancelled) { BackgroundGeolocation.removeWatcher({ id }).catch(() => {}); return }
        watcherId = id
        heartbeat = setInterval(() => {
          const last = lastPositionRef.current
          if (!last) return
          locationStillOn().then(on => {
            if (on) send(last.lat, last.lng)
            else lastPositionRef.current = null
          })
        }, HEARTBEAT_MS)
      }).catch(() => { /* permission denied or unavailable — silently do nothing */ })

      return () => {
        cancelled = true
        if (watcherId) BackgroundGeolocation.removeWatcher({ id: watcherId }).catch(() => {})
        if (heartbeat) clearInterval(heartbeat)
      }
    }

    if (!('geolocation' in navigator)) return

    const watchId = navigator.geolocation.watchPosition(
      pos => {
        const now = Date.now()
        if (now - lastWriteRef.current < MIN_WRITE_INTERVAL_MS) return
        send(pos.coords.latitude, pos.coords.longitude)
      },
      () => { /* permission denied or unavailable — silently do nothing */ },
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 20_000 },
    )

    return () => navigator.geolocation.clearWatch(watchId)
  }, [enabled, userId])
}
