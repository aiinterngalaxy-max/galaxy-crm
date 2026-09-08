import { useState, useEffect, useRef } from 'react'
import { useParams } from 'react-router-dom'
import { Navigation, CheckCircle2, AlertTriangle, MapPin } from 'lucide-react'
import { db, doc, getDoc, updateDoc, serverTimestamp } from '../../lib/firebase'
import { Button } from '../../components/ui/Button'

type PageState = 'loading' | 'invalid' | 'ready' | 'sharing' | 'denied'

// Public, unauthenticated page opened from a link shared with a field
// employee (WhatsApp, SMS) so they can report their live location without a
// Galaxy account or the CRM login flow — most field staff never sign in.
// The doc id in the URL doubles as the secret token, same pattern as
// DemoFeedbackPage; firestore.rules only lets this page touch
// lastLocation/lastLocationAt, never name/contact/notes.
//
// Live while this tab stays open on the employee's phone. Backgrounding the
// tab (switching apps) does NOT stop it — watchPosition keeps firing while
// the browser process is alive. Screen auto-lock is the real threat: mobile
// OSes freeze the whole page the instant the screen locks, which would kill
// the watcher too. The Screen Wake Lock API (requestWakeLock below) holds
// the screen on for as long as sharing is active so that auto-lock never
// triggers in the first place — this is the only lever a web page has here;
// there's no way to keep running once the screen is *actually* locked
// (that needs a native app with background-location permission). Closing
// the tab, or the OS killing the browser outright, still stops it — nothing
// can prevent that from a web page either.
const MIN_WRITE_INTERVAL_MS = 30_000

export function EmployeeCheckIn() {
  const { employeeId } = useParams<{ employeeId: string }>()
  const [state, setState] = useState<PageState>('loading')
  const [name, setName] = useState('')
  const [lastSentAt, setLastSentAt] = useState<Date | null>(null)
  const watchIdRef = useRef<number | null>(null)
  const lastWriteRef = useRef(0)
  const wakeLockRef = useRef<WakeLockSentinel | null>(null)
  const sharingRef = useRef(false)

  useEffect(() => {
    if (!employeeId) { setState('invalid'); return }
    getDoc(doc(db, 'employees', employeeId))
      .then(snap => {
        if (!snap.exists()) { setState('invalid'); return }
        setName(snap.data().name || '')
        setState('ready')
      })
      .catch(() => setState('invalid'))
  }, [employeeId])

  async function acquireWakeLock() {
    if (!('wakeLock' in navigator)) return
    try {
      wakeLockRef.current = await navigator.wakeLock.request('screen')
    } catch {
      // Denied, unsupported in this context, or the tab isn't visible right
      // now — harmless either way, geolocation keeps working regardless.
    }
  }

  useEffect(() => {
    // The wake lock is released by the browser the moment the tab is
    // backgrounded, and does NOT come back on its own — re-request it the
    // moment the employee switches back so the screen still won't lock
    // while they're actively looking at the page again.
    function onVisible() {
      if (document.visibilityState === 'visible' && sharingRef.current) acquireWakeLock()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])

  useEffect(() => () => {
    if (watchIdRef.current !== null) navigator.geolocation.clearWatch(watchIdRef.current)
    wakeLockRef.current?.release().catch(() => {})
  }, [])

  function startSharing() {
    if (!employeeId || !('geolocation' in navigator)) return
    setState('sharing')
    sharingRef.current = true
    acquireWakeLock()
    const watchId = navigator.geolocation.watchPosition(
      pos => {
        const now = Date.now()
        if (now - lastWriteRef.current < MIN_WRITE_INTERVAL_MS) return
        lastWriteRef.current = now
        updateDoc(doc(db, 'employees', employeeId), {
          lastLocation: { lat: pos.coords.latitude, lng: pos.coords.longitude },
          lastLocationAt: serverTimestamp(),
        }).then(() => setLastSentAt(new Date())).catch(() => { /* best-effort */ })
      },
      () => setState('denied'),
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 20_000 },
    )
    watchIdRef.current = watchId
  }

  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-gray-950">
      <div className="w-full max-w-md rounded-2xl p-8 space-y-5" style={{
        background: 'rgba(255,255,255,0.05)',
        backdropFilter: 'blur(48px) saturate(200%)',
        border: '1px solid rgba(255,255,255,0.10)',
      }}>
        <div className="flex items-center gap-3">
          <img src="/galaxy-logo.png" alt="Galaxy" className="w-10 h-10 object-contain shrink-0" />
          <div>
            <h1 className="text-base font-bold leading-none" style={{ color: '#C9A840' }}>Galaxy</h1>
            <p className="text-xs text-gray-500 mt-0.5">Home Automation CRM</p>
          </div>
        </div>

        {state === 'loading' && (
          <p className="text-sm text-gray-400 text-center py-8">Loading…</p>
        )}

        {state === 'invalid' && (
          <div className="text-center py-8 space-y-2">
            <AlertTriangle className="w-8 h-8 text-yellow-500 mx-auto" />
            <p className="text-sm text-gray-300">This link isn't valid.</p>
            <p className="text-xs text-gray-500">Ask your manager to send you the correct check-in link.</p>
          </div>
        )}

        {(state === 'ready' || state === 'sharing' || state === 'denied') && (
          <div className="space-y-4">
            <div>
              <h2 className="text-lg font-semibold text-gray-100">Hi {name || 'there'} 👋</h2>
              <p className="text-sm text-gray-400 mt-1">
                Tap below to share your current location with your team. It keeps your screen from
                auto-locking while this page is open, so switching apps or tabs is fine — only
                closing this tab stops sharing.
              </p>
            </div>

            {state === 'ready' && (
              <Button onClick={startSharing} icon={<Navigation className="w-4 h-4" />} className="w-full">
                Share My Location
              </Button>
            )}

            {state === 'sharing' && (
              <div className="flex items-center gap-3 rounded-lg border border-green-800 bg-green-900/20 px-4 py-3">
                <CheckCircle2 className="w-5 h-5 text-green-400 shrink-0" />
                <div>
                  <p className="text-sm text-green-300 font-medium">Sharing your location</p>
                  <p className="text-xs text-green-600 mt-0.5">
                    {lastSentAt ? `Last sent ${lastSentAt.toLocaleTimeString()}` : 'Getting your position…'}
                  </p>
                </div>
              </div>
            )}

            {state === 'denied' && (
              <div className="flex items-center gap-3 rounded-lg border border-red-800 bg-red-900/20 px-4 py-3">
                <MapPin className="w-5 h-5 text-red-400 shrink-0" />
                <div>
                  <p className="text-sm text-red-300 font-medium">Location permission denied</p>
                  <p className="text-xs text-red-600 mt-0.5">Allow location access in your browser settings and reopen this link.</p>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
