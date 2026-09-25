import { useEffect, useState } from 'react'
import { MapPin, Navigation } from 'lucide-react'
import { Card } from '../../components/ui/Card'
import { db, collection, query, where, onSnapshot } from '../../lib/firebase'
import type { User } from '../../types'

// Position pings arrive at most every 30s (see useLocationTracking.ts), so
// this needs to be comfortably above that or a live connection would flicker
// between pings — 90s gives one full missed ping of slack before actually
// calling it disconnected. In the Android app this keeps updating in the
// background (a real foreground-service location watcher, with its own
// persistent "tracking active" notification); in a plain browser tab it's
// still foreground-only — closing/locking there should read as stale.
const LIVE_WINDOW_MS = 90_000

function timeAgo(ms: number): string {
  const diff = Date.now() - ms
  if (diff < 60_000) return 'just now'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

export function TeamLocationCard() {
  const [users, setUsers] = useState<(User & { id: string })[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const unsub = onSnapshot(
      query(collection(db, 'users'), where('isActive', '==', true)),
      snap => {
        setUsers(snap.docs.map(d => ({ id: d.id, ...d.data() }) as User & { id: string }))
        setLoading(false)
      },
      () => setLoading(false),
    )
    return unsub
  }, [])

  const withLocation = users
    .filter(u => u.lastLocation && u.lastLocationAt)
    .map(u => {
      const ts = u.lastLocationAt as any
      const ms: number = ts?.toMillis ? ts.toMillis() : ts?.toDate ? ts.toDate().getTime() : new Date(ts).getTime()
      return { ...u, ms }
    })
    .sort((a, b) => b.ms - a.ms)

  return (
    <Card padding="none">
      <div className="p-5 border-b border-gray-800">
        <h2 className="section-header flex items-center gap-2">
          <Navigation className="w-4 h-4 text-indigo-400" /> Team Location
        </h2>
        <p className="text-xs text-gray-600 mt-0.5">
          Live from the Galaxy CRM app in the background; from a browser tab only while it's open.
        </p>
      </div>
      {loading ? (
        <div className="p-5 text-sm text-gray-600 text-center">Loading…</div>
      ) : withLocation.length === 0 ? (
        <div className="p-5 text-sm text-gray-600 text-center">
          No location shared yet — it appears here once a team member opens the CRM and allows location access.
        </div>
      ) : (
        <div className="divide-y divide-gray-800 max-h-80 overflow-y-auto">
          {withLocation.map(u => {
            const isLive = Date.now() - u.ms < LIVE_WINDOW_MS
            return (
              <a
                key={u.id}
                href={`https://www.google.com/maps?q=${u.lastLocation!.lat},${u.lastLocation!.lng}`}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-3 px-5 py-3 hover:bg-gray-800/50 transition-colors"
              >
                <span className={`w-2 h-2 rounded-full shrink-0 ${isLive ? 'bg-green-500' : 'bg-gray-600'}`} />
                <div className="w-7 h-7 rounded-full bg-indigo-900/40 flex items-center justify-center shrink-0">
                  <span className="text-xs font-bold text-indigo-400">{u.name?.[0] ?? '?'}</span>
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-medium text-gray-200 truncate">{u.name}</p>
                  <p className="text-xs text-gray-500">
                    {isLive ? 'Live' : `Not connected · last seen ${timeAgo(u.ms)}`}
                  </p>
                </div>
                <MapPin className="w-3.5 h-3.5 text-gray-700 shrink-0" />
              </a>
            )
          })}
        </div>
      )}
    </Card>
  )
}
