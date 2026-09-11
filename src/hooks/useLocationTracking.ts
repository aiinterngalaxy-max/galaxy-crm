import { useEffect, useRef } from 'react'
import { doc, updateDoc, serverTimestamp } from 'firebase/firestore'
import { db } from '../lib/firebase'

// How often a moved position is allowed to hit Firestore — watchPosition can
// fire many times a minute on a moving phone; without this every twitch of
// GPS accuracy would spend a write.
const MIN_WRITE_INTERVAL_MS = 30_000

/**
 * Shares this user's live position onto their `users/{uid}` doc while they
 * have the CRM open and have granted location permission — powers the "Team
 * Location" widget on the Management dashboard.
 *
 * This only ever runs while the tab is open: the browser Geolocation API has
 * no access once the tab is closed or the phone is locked, so this is NOT
 * background/always-on tracking — see the dashboard widget's copy, which
 * says so explicitly to avoid the false impression this is unconditional.
 */
export function useLocationTracking(userId: string | undefined, enabled: boolean) {
  const lastWriteRef = useRef(0)

  useEffect(() => {
    if (!enabled || !userId) return
    if (!('geolocation' in navigator)) return

    const watchId = navigator.geolocation.watchPosition(
      pos => {
        const now = Date.now()
        if (now - lastWriteRef.current < MIN_WRITE_INTERVAL_MS) return
        lastWriteRef.current = now
        updateDoc(doc(db, 'users', userId), {
          lastLocation: { lat: pos.coords.latitude, lng: pos.coords.longitude },
          lastLocationAt: serverTimestamp(),
        }).catch(() => { /* best-effort; a missed ping isn't worth surfacing */ })
      },
      () => { /* permission denied or unavailable — silently do nothing */ },
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 20_000 },
    )

    return () => navigator.geolocation.clearWatch(watchId)
  }, [enabled, userId])
}
