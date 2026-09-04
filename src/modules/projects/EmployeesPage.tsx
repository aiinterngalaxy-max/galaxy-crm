import { useEffect, useState } from 'react'
import { ArrowLeft, Navigation, Users as UsersIcon } from 'lucide-react'
import { Card } from '../../components/ui/Card'
import { useGoBack } from '../../hooks/useGoBack'
import { db, collection, getDocs } from '../../lib/firebase'
import type { User as AppUser } from '../../types'
import { PageLoader } from '../../components/ui/LoadingSpinner'
import toast from 'react-hot-toast'

// Same "live" window as the Management dashboard's Team Location card — a
// position counts as live for this long after its last ping.
const LIVE_WINDOW_MS = 5 * 60_000

function timeAgo(ms: number): string {
  const diff = Date.now() - ms
  if (diff < 60_000) return 'just now'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

export function EmployeesPage() {
  const goBack = useGoBack('/projects')
  const [employees, setEmployees] = useState<AppUser[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    getDocs(collection(db, 'users'))
      .then(snap => {
        const all = snap.docs.map(d => ({ id: d.id, ...d.data() }) as AppUser)
        setEmployees(all.filter(u => u.isActive).sort((a, b) => a.name.localeCompare(b.name)))
      })
      .catch(() => toast.error("Couldn't load employees"))
      .finally(() => setLoading(false))
  }, [])

  function openLocation(emp: AppUser) {
    if (!emp.lastLocation) {
      toast.error(`${emp.name} hasn't shared their location yet — it appears once they open the CRM and allow location access`)
      return
    }
    window.open(`https://www.google.com/maps?q=${emp.lastLocation.lat},${emp.lastLocation.lng}`, '_blank', 'noopener,noreferrer')
  }

  if (loading) return <PageLoader />

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <button onClick={goBack} className="text-gray-500 hover:text-gray-300">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div>
          <h1 className="page-title">Employees</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {employees.length} employee{employees.length === 1 ? '' : 's'} · tap a name to open their last shared location
          </p>
        </div>
      </div>

      {employees.length === 0 ? (
        <Card>
          <p className="text-gray-500 text-sm text-center py-8">No employees found.</p>
        </Card>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {employees.map(emp => {
            const ts = emp.lastLocationAt as any
            const ms: number | null = emp.lastLocation
              ? (ts?.toMillis ? ts.toMillis() : ts?.toDate ? ts.toDate().getTime() : ts ? new Date(ts).getTime() : null)
              : null
            const isLive = ms !== null && Date.now() - ms < LIVE_WINDOW_MS
            return (
              <button key={emp.id} onClick={() => openLocation(emp)} className="text-left">
                <Card className="hover:border-indigo-500 transition-colors cursor-pointer h-full">
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-full bg-indigo-900/40 flex items-center justify-center shrink-0">
                      <span className="text-sm font-bold text-indigo-400">{emp.name?.[0] ?? '?'}</span>
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-gray-100 truncate">{emp.name}</p>
                      <p className="text-xs text-gray-500 capitalize">{emp.role?.replace(/_/g, ' ')}</p>
                    </div>
                    <Navigation className="w-4 h-4 text-gray-600 shrink-0" />
                  </div>
                  <div className="mt-3 flex items-center gap-1.5 text-xs">
                    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${ms !== null ? (isLive ? 'bg-green-500' : 'bg-gray-600') : 'bg-gray-700'}`} />
                    <span className="text-gray-500">
                      {ms === null ? 'No location shared yet' : isLive ? 'Live' : `Last seen ${timeAgo(ms)}`}
                    </span>
                  </div>
                </Card>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
