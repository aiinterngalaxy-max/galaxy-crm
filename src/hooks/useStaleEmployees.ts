import { useEffect, useState } from 'react'
import { db, collection, query, orderBy, onSnapshot } from '../lib/firebase'
import { useAuth } from '../contexts/AuthContext'
import { canManageProjects } from '../lib/utils'
import { canFlagLost } from '../lib/workHours'

// Mirrors STALE_THRESHOLD_MS in api/vapi/[action].ts's check-stale-locations
// — both need to agree on what "stale" means. 90s = 3x the tracking app's
// own 30-second reporting interval (see the battery-efficiency patch in
// patches/@capacitor-community+background-geolocation+*.patch): enough
// buffer that a single normal reporting gap never falsely triggers this,
// but still close to real-time. This hook is what actually delivers on
// "fast" — it's pure client-side/live (Firestore onSnapshot + a frequent
// recheck below), unlike the push-notification path in
// check-stale-locations, which is bottlenecked by its GitHub Actions cron
// interval and can't get anywhere near 90 seconds.
const STALE_THRESHOLD_MS = 90 * 1000

export interface StaleEmployee {
  id: string
  name: string
  lastSeenMs: number
  /** the phone reported its Location switch off — lost right away, no 90s wait */
  locationOff?: boolean
}

/**
 * Employees who were being tracked but have gone quiet for 15+ minutes —
 * powers the in-app "location lost" banner (StaleLocationBanner.tsx). Purely
 * client-side and Firestore-live, so it works with zero setup (no push
 * permission, no subscription) unlike the OS notification path.
 */
export function useStaleEmployees() {
  const { user, role } = useAuth()
  const [employees, setEmployees] = useState<{ id: string; name: string; lastLocationAt: unknown; locationOff: boolean }[]>([])
  const [now, setNow] = useState(() => Date.now())

  const enabled = !!user && canManageProjects(role ?? 'pending')

  useEffect(() => {
    if (!enabled) return
    const q = query(collection(db, 'employees'), orderBy('name', 'asc'))
    return onSnapshot(
      q,
      snap => setEmployees(snap.docs.map(d => ({ id: d.id, name: d.data().name || 'Unknown', lastLocationAt: d.data().lastLocationAt, locationOff: d.data().deviceStatus?.locationOff === true }))),
      () => { /* offline or a permissions edge case — banner just stays empty */ },
    )
  }, [enabled])

  // Staleness is purely time-based — an employee can cross the 90-second
  // line with no Firestore write happening at all, so recheck periodically
  // rather than only reacting to onSnapshot. 5s keeps the banner's actual
  // appearance close to the moment the threshold is crossed, matching a
  // 90s threshold — the old 30s recheck was fine at 15 minutes but would be
  // a third of the whole budget here.
  useEffect(() => {
    if (!enabled) return
    const t = setInterval(() => setNow(Date.now()), 5_000)
    return () => clearInterval(t)
  }, [enabled])

  const stale: StaleEmployee[] = enabled
    ? employees
        .map((e): StaleEmployee | null => {
          const ts = e.lastLocationAt as any
          const ms: number | null = ts?.toMillis ? ts.toMillis() : ts?.toDate ? ts.toDate().getTime() : ts ? new Date(ts).getTime() : null
          return ms === null ? null : { id: e.id, name: e.name, lastSeenMs: ms, locationOff: e.locationOff }
        })
        // phones only track 10 AM – 9 PM: outside that (and for the first minutes after 10) nobody is "lost"
        .filter((e): e is StaleEmployee => e !== null && canFlagLost(now) && (!!e.locationOff || now - e.lastSeenMs > STALE_THRESHOLD_MS))
        .sort((a, b) => a.lastSeenMs - b.lastSeenMs)
    : []

  return { enabled, stale }
}
