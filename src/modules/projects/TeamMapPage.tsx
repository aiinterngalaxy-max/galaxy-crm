import { useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { ArrowLeft, Bell, BellRing } from 'lucide-react'
import { db, collection, query, orderBy, onSnapshot } from '../../lib/firebase'
import { useGoBack } from '../../hooks/useGoBack'
import { describeFirestoreError } from '../../lib/errorMessage'
import { PageLoader } from '../../components/ui/LoadingSpinner'
import { usePushSubscription } from '../../hooks/usePushSubscription'
import toast from 'react-hot-toast'

// Same push-notification opt-in as FollowUpsPage.tsx's DesktopAlertsButton —
// this powers both the lead follow-up reminders and the stale-location
// alerts (api/vapi/[action].ts's check-stale-locations), since both read
// from the same pushSubscriptions collection. Kept here too since the
// "Follow-ups" nav item now points at a different, static page
// (DemoFollowUpsPage) and no longer links to the one with this toggle.
function DesktopAlertsButton() {
  const { status, subscribe } = usePushSubscription()

  if (status === 'unsupported' || status === 'denied') return null

  if (status === 'granted') {
    return (
      <span className="flex items-center gap-1.5 text-xs text-green-400 px-3 py-1.5">
        <BellRing className="w-3.5 h-3.5" />
        Location alerts on
      </span>
    )
  }

  return (
    <button
      onClick={subscribe}
      disabled={status === 'subscribing'}
      className="flex items-center gap-1.5 text-xs text-gray-300 border border-gray-700 rounded-lg px-3 py-1.5 hover:border-indigo-500 hover:text-indigo-300 transition-colors disabled:opacity-50"
    >
      <Bell className="w-3.5 h-3.5" />
      {status === 'subscribing' ? 'Enabling…' : 'Enable Location Alerts'}
    </button>
  )
}

// Fix default marker icons broken by bundlers — same fix RouteMap.tsx uses.
delete (L.Icon.Default.prototype as any)._getIconUrl
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png',
  iconUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png',
  shadowUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png',
})

// Matches EmployeesPage.tsx's own live-connection window so both pages agree
// on what counts as "Live" vs "last seen".
const LIVE_WINDOW_MS = 90_000

interface MappedEmployee {
  id: string
  name: string
  lat: number
  lng: number
  isLive: boolean
  lastSeenMs: number
}

function timeAgo(ms: number): string {
  const diff = Date.now() - ms
  if (diff < 60_000) return 'just now'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

function pinIcon(label: string, isLive: boolean) {
  const color = isLive ? '#22c55e' : '#f0c040'
  return L.divIcon({
    className: '',
    html: `<div style="background:#1a1a2e;border:2px solid ${color};border-radius:50% 50% 50% 0;width:30px;height:30px;transform:rotate(-45deg);display:flex;align-items:center;justify-content:center;box-shadow:0 2px 6px rgba(0,0,0,0.4);">
             <span style="transform:rotate(45deg);font-size:10px;font-weight:700;color:${color};white-space:nowrap;">${label.slice(0, 2).toUpperCase()}</span>
           </div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 30],
    popupAnchor: [0, -30],
  })
}

export function TeamMapPage() {
  const goBack = useGoBack('/projects/employees')
  const [loading, setLoading] = useState(true)
  const [employees, setEmployees] = useState<MappedEmployee[]>([])
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<L.Map | null>(null)
  const markersRef = useRef<L.Marker[]>([])
  const hasFitBoundsRef = useRef(false)

  useEffect(() => {
    const q = query(collection(db, 'employees'), orderBy('name', 'asc'))
    return onSnapshot(
      q,
      snap => {
        const mapped: MappedEmployee[] = []
        snap.docs.forEach(d => {
          const data = d.data() as any
          if (!data.lastLocation) return
          const ts = data.lastLocationAt
          const ms: number | null = ts?.toMillis ? ts.toMillis() : ts?.toDate ? ts.toDate().getTime() : ts ? new Date(ts).getTime() : null
          if (ms === null) return
          mapped.push({
            id: d.id,
            name: data.name || 'Unknown',
            lat: data.lastLocation.lat,
            lng: data.lastLocation.lng,
            isLive: Date.now() - ms < LIVE_WINDOW_MS,
            lastSeenMs: ms,
          })
        })
        setEmployees(mapped)
        setLoading(false)
      },
      err => {
        console.error(err)
        setLoading(false)
        toast.error(describeFirestoreError(err, "Couldn't load employee locations"))
      },
    )
  }, [])

  // Creates the map (lazily, the first time the container div actually
  // exists in the DOM) and redraws markers whenever employee locations
  // change. These can't be two separate effects: `loading` gates whether
  // the container div renders at all, so an init-only effect with a `[]`
  // dependency array would run on the very first commit — while the page
  // is still showing PageLoader and the div doesn't exist yet — find
  // containerRef.current null, bail out, and (because its deps never
  // change) never run again. The map would silently never get created.
  useEffect(() => {
    if (!containerRef.current) return
    if (!mapRef.current) {
      mapRef.current = L.map(containerRef.current, { zoomControl: true, attributionControl: false, maxZoom: 19 })
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(mapRef.current)
      L.control.attribution({ prefix: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(mapRef.current)
      mapRef.current.setView([19.076, 72.877], 6) // Mumbai-centered default until real markers arrive
    }
    // The container's size may not have been final at the exact moment
    // L.map() was called (e.g. right after the loading->loaded transition);
    // without this, Leaflet can cache a 0-size canvas and render nothing.
    mapRef.current.invalidateSize()

    const map = mapRef.current
    markersRef.current.forEach(m => m.remove())
    markersRef.current = []

    if (employees.length === 0) return

    employees.forEach(emp => {
      const marker = L.marker([emp.lat, emp.lng], { icon: pinIcon(emp.name, emp.isLive) }).addTo(map)
      // Full name always visible above the pin — the pin itself only fits a
      // 2-letter initial, and with several employees close together
      // (a common case here) nobody wants to click each one just to tell
      // who's who.
      marker.bindTooltip(emp.name, { permanent: true, direction: 'top', offset: [0, -28], className: 'team-map-label' })
      marker.bindPopup(
        `<div style="font-family:inherit;">
           <strong>${emp.name}</strong><br/>
           <span style="color:${emp.isLive ? '#22c55e' : '#888'};">${emp.isLive ? 'Live' : `Last seen ${timeAgo(emp.lastSeenMs)}`}</span>
         </div>`,
      )
      markersRef.current.push(marker)
    })

    // Only auto-fit the very first time markers appear — otherwise the map
    // would re-center under the admin's hands every ~30s as positions update.
    if (!hasFitBoundsRef.current) {
      hasFitBoundsRef.current = true
      if (employees.length === 1) {
        map.setView([employees[0].lat, employees[0].lng], 14)
      } else {
        map.fitBounds(L.latLngBounds(employees.map(e => [e.lat, e.lng])), { padding: [48, 48] })
      }
    }
  }, [employees])

  useEffect(() => {
    return () => { mapRef.current?.remove(); mapRef.current = null }
  }, [])

  if (loading) return <PageLoader />

  const liveCount = employees.filter(e => e.isLive).length

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button onClick={goBack} className="text-gray-500 hover:text-gray-300">
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div>
            <h1 className="page-title">Team Map</h1>
            <p className="text-sm text-gray-500 mt-0.5">
              {employees.length} employee{employees.length === 1 ? '' : 's'} with a location
              {liveCount > 0 && ` · ${liveCount} live`}
            </p>
          </div>
        </div>
        <DesktopAlertsButton />
      </div>

      {employees.length === 0 ? (
        <p className="text-sm text-gray-500 text-center py-16">
          No employee locations yet — locations appear here once someone shares via their check-in link or the app.
        </p>
      ) : (
        <div ref={containerRef} style={{ height: 'calc(100vh - 220px)', minHeight: 400, width: '100%', borderRadius: 12, overflow: 'hidden' }} />
      )}
    </div>
  )
}
