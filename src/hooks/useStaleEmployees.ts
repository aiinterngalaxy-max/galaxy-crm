import { useEffect, useState } from 'react'
import { db, collection, query, orderBy, onSnapshot } from '../lib/firebase'
import { useAuth } from '../contexts/AuthContext'
import { canManageProjects } from '../lib/utils'

// Mirrors STALE_THRESHOLD_MS in api/vapi/[action].ts's check-stale-locations
// — both need to agree on what "stale" means, since that endpoint is the
// one sending the (separate, OS-level) push notification while this hook
// drives the in-app banner. Keeping the same 15-minute bar means "why does
// the banner say stale but I didn't get a push" never happens the other
// way around either.
const STALE_THRESHOLD_MS = 15 * 60 * 1000

export interface StaleEmployee {
  id: string
  name: string
  lastSeenMs: number
}

/**
 * Employees who were being tracked but have gone quiet for 15+ minutes —
 * powers the in-app "location lost" banner (StaleLocationBanner.tsx). Purely
 * client-side and Firestore-live, so it works with zero setup (no push
 * permission, no subscription) unlike the OS notification path.
 */
export function useStaleEmployees() {
  const { user, role } = useAuth()
  const [employees, setEmployees] = useState<{ id: string; name: string; lastLocationAt: unknown }[]>([])
  const [now, setNow] = useState(() => Date.now())

  const enabled = !!user && canManageProjects(role ?? 'pending')

  useEffect(() => {
    if (!enabled) return
    const q = query(collection(db, 'employees'), orderBy('name', 'asc'))
    return onSnapshot(
      q,
      snap => setEmployees(snap.docs.map(d => ({ id: d.id, name: d.data().name || 'Unknown', lastLocationAt: d.data().lastLocationAt }))),
      () => { /* offline or a permissions edge case — banner just stays empty */ },
    )
  }, [enabled])

  // Staleness is purely time-based — an employee can cross the 15-minute
  // line with no Firestore write happening at all, so recheck periodically
  // rather than only reacting to onSnapshot.
  useEffect(() => {
    if (!enabled) return
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [enabled])

  const stale: StaleEmployee[] = enabled
    ? employees
        .map(e => {
          const ts = e.lastLocationAt as any
          const ms: number | null = ts?.toMillis ? ts.toMillis() : ts?.toDate ? ts.toDate().getTime() : ts ? new Date(ts).getTime() : null
          return ms === null ? null : { id: e.id, name: e.name, lastSeenMs: ms }
        })
        .filter((e): e is StaleEmployee => e !== null && now - e.lastSeenMs > STALE_THRESHOLD_MS)
        .sort((a, b) => a.lastSeenMs - b.lastSeenMs)
    : []

  return { enabled, stale }
}
