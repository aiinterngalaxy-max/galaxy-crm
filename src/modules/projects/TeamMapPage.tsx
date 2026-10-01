import { useEffect, useRef, useState } from 'react'
import { isTrackingHours, TRACKING_HOURS_LABEL } from '../../lib/workHours'
import { locationState, stateText, STATE_DOT, type LocationState } from '../../lib/locationStatus'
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
  lastSeenMs: number
  // Only ever present for the one test-build phone reporting it — everyone
  // else's check-in simply never writes this field.
  onCall?: boolean
  screenOn?: boolean
  /** the phone reported its Location switch off (app build 1.2+): never "Live", whatever the timestamp says */
  locationOff?: boolean
  /** the app's "still here" signal (app 1.4+): alive with location on even when no new fix comes */
  heartbeatMs?: number | null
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

const stateOf = (emp: MappedEmployee, nowMs: number): LocationState =>
  locationState({ lastLocationMs: emp.lastSeenMs, heartbeatMs: emp.heartbeatMs, locationOff: emp.locationOff }, nowMs)

function statusText(emp: MappedEmployee, nowMs: number): string {
  return stateText(stateOf(emp, nowMs), { lastLocationMs: emp.lastSeenMs, heartbeatMs: emp.heartbeatMs, locationOff: emp.locationOff }, nowMs)
}

/** green pin: live; an idle phone with location on counts as connected too */
function isLiveNow(emp: MappedEmployee, nowMs: number): boolean {
  const st = stateOf(emp, nowMs)
  return st === 'live' || st === 'idle'
}

function popupHtml(emp: MappedEmployee, address: string | undefined, nowMs: number): string {
  const live = isLiveNow(emp, nowMs)
  const status: string[] = []
  if (emp.onCall) status.push('<span style="color:#dc2626;">📞 On a call</span>')
  if (emp.screenOn !== undefined) {
    status.push(emp.screenOn
      ? '<span style="color:#1a1a1a;">📱 Screen on</span>'
      : '<span style="color:#666;">🔒 Screen locked</span>')
  }
  return `<div style="font-family:inherit;">
       <strong>${emp.name}</strong><br/>
       <span style="color:${live ? '#22c55e' : '#888'};">${statusText(emp, nowMs)}</span><br/>
       <span style="color:#1a1a1a;font-size:12px;">${address ?? 'Locating address…'}</span>
       ${status.length > 0 ? `<br/><span style="font-size:12px;">${status.join(' · ')}</span>` : ''}
       <br/><a href="https://www.google.com/maps/search/?api=1&query=${emp.lat},${emp.lng}" target="_blank" rel="noopener noreferrer" style="font-size:12px;color:#4f46e5;">Open exact location in Google Maps ↗</a>
     </div>`
}

// Reverse-geocodes lat/lng into a human-readable place name via OSM's free
// Nominatim API — same map provider already used for tiles, no API key.
// Cached by rounded coordinates (~11m) so a heartbeat write to the same spot
// never re-fetches, and calls are staggered rather than fired in parallel to
// stay well under Nominatim's "max 1 request/sec" usage policy.
const geocodeCache = new Map<string, string>()

function coordKey(lat: number, lng: number): string {
  return `${lat.toFixed(4)},${lng.toFixed(4)}`
}

async function reverseGeocode(lat: number, lng: number): Promise<string> {
  const key = coordKey(lat, lng)
  const cached = geocodeCache.get(key)
  if (cached) return cached
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`,
      { headers: { 'Accept-Language': 'en' } },
    )
    const data = await res.json()
    const addr = data.address ?? {}
    // Prefer the most specific named place, falling back to broader areas —
    // a plot/road name reads far better than "Mumbai, Maharashtra, India".
    const place = addr.road || addr.suburb || addr.neighbourhood || addr.village
      || addr.town || addr.city_district || addr.city || data.name
    const locality = addr.city || addr.town || addr.state_district || addr.state
    const label = [place, locality].filter((p, i, arr) => p && arr.indexOf(p) === i).join(', ')
      || data.display_name || `${lat.toFixed(5)}, ${lng.toFixed(5)}`
    geocodeCache.set(key, label)
    return label
  } catch {
    return `${lat.toFixed(5)}, ${lng.toFixed(5)}`
  }
}

export function TeamMapPage() {
  const goBack = useGoBack('/projects/employees')
  const [loading, setLoading] = useState(true)
  const [employees, setEmployees] = useState<MappedEmployee[]>([])
  const [addresses, setAddresses] = useState<Record<string, string>>({})
  // Firestore's own listener already pushes new positions the instant they
  // land — but "Live" vs "last seen Xm ago" is a function of the clock, not
  // the data, so it goes stale on screen the moment someone's phone stops
  // sending, with no new snapshot ever arriving to prompt a re-render. This
  // tick forces one anyway, on a period well under the 90s live window.
  const [nowMs, setNowMs] = useState(() => Date.now())
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<L.Map | null>(null)
  const markersRef = useRef<Record<string, L.Marker>>({})
  const hasFitBoundsRef = useRef(false)
  const openPopupEmployeeIdRef = useRef<string | null>(null)

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])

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
            lastSeenMs: ms,
            onCall: data.deviceStatus?.onCall,
            screenOn: data.deviceStatus?.screenOn,
            locationOff: data.deviceStatus?.locationOff === true,
            heartbeatMs: data.deviceStatus?.heartbeatAt?.toMillis ? data.deviceStatus.heartbeatAt.toMillis() : null,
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

    // The 30s clock tick rebuilds every marker (only way to recolor a pin
    // that just crossed the live/stale line) — remember which one's popup
    // was open so re-opening it doesn't depend on the admin re-clicking a
    // pin every 30 seconds just to keep reading it.
    for (const [id, m] of Object.entries(markersRef.current)) {
      if (m.isPopupOpen()) openPopupEmployeeIdRef.current = id
      m.remove()
    }
    markersRef.current = {}

    if (employees.length === 0) return

    employees.forEach(emp => {
      const live = isLiveNow(emp, nowMs)
      const marker = L.marker([emp.lat, emp.lng], { icon: pinIcon(emp.name, live) }).addTo(map)
      // Full name always visible above the pin — the pin itself only fits a
      // 2-letter initial, and with several employees close together
      // (a common case here) nobody wants to click each one just to tell
      // who's who.
      marker.bindTooltip(emp.name, { permanent: true, direction: 'top', offset: [0, -28], className: 'team-map-label' })
      marker.bindPopup(popupHtml(emp, addresses[emp.id], nowMs))
      marker.on('popupopen', () => { openPopupEmployeeIdRef.current = emp.id })
      marker.on('popupclose', () => {
        if (openPopupEmployeeIdRef.current === emp.id) openPopupEmployeeIdRef.current = null
      })
      markersRef.current[emp.id] = marker
    })

    if (openPopupEmployeeIdRef.current) {
      markersRef.current[openPopupEmployeeIdRef.current]?.openPopup()
    }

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
    // addresses deliberately excluded: a separate effect below patches
    // existing markers' popup content in place once resolved, rather than
    // rebuilding every marker (which would reset zoom/pan) each time an
    // address arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employees, nowMs])

  useEffect(() => {
    return () => { mapRef.current?.remove(); mapRef.current = null }
  }, [])

  // Resolves each employee's coordinates to a place name, one at a time with
  // a pause between (Nominatim's usage policy caps free requests at ~1/sec).
  // Skips anyone already resolved for their current coordinates, so a
  // heartbeat write to the same spot never re-fetches.
  useEffect(() => {
    let cancelled = false
    async function run() {
      for (const emp of employees) {
        if (cancelled) return
        const key = coordKey(emp.lat, emp.lng)
        if (geocodeCache.get(key) && addresses[emp.id] === geocodeCache.get(key)) continue
        const label = await reverseGeocode(emp.lat, emp.lng)
        if (cancelled) return
        setAddresses(prev => (prev[emp.id] === label ? prev : { ...prev, [emp.id]: label }))
        markersRef.current[emp.id]?.setPopupContent(popupHtml(emp, label, nowMs))
        await new Promise(r => setTimeout(r, 1100))
      }
    }
    run()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employees])

  function focusEmployee(emp: MappedEmployee) {
    const map = mapRef.current
    const marker = markersRef.current[emp.id]
    if (!map || !marker) return
    map.setView([emp.lat, emp.lng], Math.max(map.getZoom(), 17))
    marker.openPopup()
  }

  if (loading) return <PageLoader />

  const liveCount = employees.filter(e => isLiveNow(e, nowMs)).length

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
              {!isTrackingHours(nowMs) && ` · off hours — phones track ${TRACKING_HOURS_LABEL}`}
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
        <>
          {/* Clicking a pin directly gets hard once a few employees are at
              nearly the same spot (one sits under another) — this list is
              the reliable way to jump to any one of them regardless of
              how badly their pins overlap on screen. */}
          <div className="flex flex-wrap gap-2">
            {employees.map(emp => (
              <button
                key={emp.id}
                onClick={() => focusEmployee(emp)}
                className="flex items-center gap-2 rounded-lg border border-gray-800 bg-gray-900/60 px-3 py-1.5 text-left hover:border-indigo-500 transition-colors"
              >
                <span className={`w-2 h-2 rounded-full shrink-0 ${STATE_DOT[stateOf(emp, nowMs)]}`} />
                <span className="text-sm text-gray-200 font-medium">{emp.name}</span>
                <span className="text-xs text-white truncate max-w-[14rem]">
                  {addresses[emp.id] ?? 'Locating…'}
                </span>
                {emp.onCall && <span className="text-xs text-red-400 shrink-0">📞</span>}
                {emp.screenOn === false && <span className="text-xs text-gray-500 shrink-0">🔒</span>}
                {stateOf(emp, nowMs) === 'off' && <span className="text-xs text-red-400 shrink-0">Location off</span>}
                {stateOf(emp, nowMs) === 'idle' && <span className="text-xs text-yellow-300 shrink-0">On · idle</span>}
              </button>
            ))}
          </div>
          <div ref={containerRef} style={{ height: 'calc(100vh - 280px)', minHeight: 400, width: '100%', borderRadius: 12, overflow: 'hidden' }} />
        </>
      )}
    </div>
  )
}
