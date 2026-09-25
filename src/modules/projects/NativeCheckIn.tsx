import { useState, useEffect, useRef } from 'react'
import { Navigation, CheckCircle2, MapPin, AlertTriangle } from 'lucide-react'
import { Preferences } from '@capacitor/preferences'
import { registerPlugin } from '@capacitor/core'
import type { BackgroundGeolocationPlugin, Location, CallbackError } from '@capacitor-community/background-geolocation'
import { LocalNotifications } from '@capacitor/local-notifications'

const BackgroundGeolocation = registerPlugin<BackgroundGeolocationPlugin>('BackgroundGeolocation')
import { db, doc, getDoc, updateDoc, serverTimestamp } from '../../lib/firebase'
import { Button } from '../../components/ui/Button'
import { Input } from '../../components/ui/Input'

type PageState = 'loading' | 'needsLink' | 'invalid' | 'ready' | 'sharing' | 'denied'

const PREF_KEY = 'galaxy_employee_id'
const MIN_WRITE_INTERVAL_MS = 15_000 // background-geolocation's distanceFilter already throttles by movement; this is a second floor on writes specifically
// distanceFilter only calls back when the phone has actually moved, so a
// stationary employee (parked at a site, or asleep) would otherwise never
// refresh lastLocationAt and the CRM would show them as increasingly "stale"
// despite the app tracking correctly. This resends the last known fix on a
// timer, independent of movement, so "last seen" reflects the app being
// alive rather than the phone being in motion. Kept well under the 90s
// "stale"/"live" thresholds elsewhere (STALE_THRESHOLD_MS, LIVE_WINDOW_MS) so
// one missed heartbeat doesn't flip an actively-tracking employee to "lost".
const HEARTBEAT_MS = 45_000

// How long with no successful write before this phone nags the employee to
// reconnect. Well above the 90s the CRM itself uses for "stale", so a single
// slow network call never triggers it — this is for genuine gaps (killed
// app, permission revoked, airplane mode), not routine jitter.
const ALERT_AFTER_MS = 3 * 60_000
// How often the notification is reposted while the gap continues — Android
// won't keep buzzing a single notification on its own, so this is what
// gives the "keeps nagging" effect rather than a one-off buzz.
const ALERT_REPEAT_MS = 15_000
const ALERT_CHANNEL_ID = 'location-lost'
const ALERT_NOTIFICATION_ID = 991

// Accepts either a full check-in link (https://.../checkin/abc123) or a bare
// employee id pasted directly, since it's easy to copy just the id by
// mistake and there's no reason to force them to redo it.
function extractEmployeeId(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  const match = trimmed.match(/\/checkin\/([^/?#]+)/)
  return match ? match[1] : trimmed
}

/**
 * Native (Capacitor/Android) counterpart to EmployeeCheckIn.tsx. Same
 * Firestore write target (employees/{id}.lastLocation/lastLocationAt), same
 * visual language, but two real differences from the web version:
 *
 *  1. No URL param for the employee id — the app has no address bar, so the
 *     employee pastes their link once and it's remembered locally
 *     (@capacitor/preferences) across app restarts.
 *  2. Uses @capacitor-community/background-geolocation instead of
 *     navigator.geolocation — this is what actually survives the screen
 *     locking, at the cost of Android requiring a persistent "tracking
 *     active" notification the whole time it runs. That trade isn't
 *     optional; it's how Android keeps background location tracking honest.
 */
export function NativeCheckIn() {
  const [state, setState] = useState<PageState>('loading')
  const [employeeId, setEmployeeId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [linkInput, setLinkInput] = useState('')
  const [lastSentAt, setLastSentAt] = useState<Date | null>(null)
  const [connectionLost, setConnectionLost] = useState(false)
  const watcherIdRef = useRef<string | null>(null)
  const lastWriteRef = useRef(0)
  const lastSuccessRef = useRef(0)
  const lastPositionRef = useRef<{ lat: number; lng: number } | null>(null)
  const heartbeatIdRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const watchdogIdRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const alertIdRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const alertingRef = useRef(false)

  useEffect(() => {
    Preferences.get({ key: PREF_KEY }).then(({ value }) => {
      if (value) loadEmployee(value)
      else setState('needsLink')
    })
  }, [])

  async function loadEmployee(id: string) {
    setState('loading')
    try {
      const snap = await getDoc(doc(db, 'employees', id))
      if (!snap.exists()) { setState('invalid'); return }
      setEmployeeId(id)
      setName(snap.data().name || '')
      setState('ready')
    } catch {
      setState('invalid')
    }
  }

  async function saveLink() {
    const id = extractEmployeeId(linkInput)
    if (!id) return
    await Preferences.set({ key: PREF_KEY, value: id })
    loadEmployee(id)
  }

  async function forgetLink() {
    stopAlert()
    if (watcherIdRef.current) await BackgroundGeolocation.removeWatcher({ id: watcherIdRef.current }).catch(() => {})
    if (heartbeatIdRef.current) clearInterval(heartbeatIdRef.current)
    if (watchdogIdRef.current) clearInterval(watchdogIdRef.current)
    await Preferences.remove({ key: PREF_KEY })
    setEmployeeId(null)
    setLinkInput('')
    setState('needsLink')
  }

  useEffect(() => () => {
    if (watcherIdRef.current) BackgroundGeolocation.removeWatcher({ id: watcherIdRef.current }).catch(() => {})
    if (heartbeatIdRef.current) clearInterval(heartbeatIdRef.current)
    if (watchdogIdRef.current) clearInterval(watchdogIdRef.current)
    if (alertIdRef.current) clearInterval(alertIdRef.current)
    LocalNotifications.cancel({ notifications: [{ id: ALERT_NOTIFICATION_ID }] }).catch(() => {})
  }, [])

  // A high-importance channel is required on Android 8+ for a notification
  // to actually buzz/sound rather than sit silently in the shade — the
  // default channel Capacitor falls back to is typically low-importance.
  async function ensureAlertChannel() {
    try {
      await LocalNotifications.createChannel({
        id: ALERT_CHANNEL_ID,
        name: 'Location sharing lost',
        description: 'Alerts when this phone stops sending its location to the CRM',
        importance: 5,
        visibility: 1,
        vibration: true,
        lights: true,
      })
    } catch {
      /* channel already exists, or unsupported (iOS) — safe to ignore */
    }
  }

  async function fireAlert() {
    try {
      await LocalNotifications.schedule({
        notifications: [{
          id: ALERT_NOTIFICATION_ID,
          channelId: ALERT_CHANNEL_ID,
          title: 'Location sharing stopped',
          body: "You're not visible on the CRM right now — reopen Galaxy CRM to reconnect.",
          ongoing: true,
          autoCancel: false,
        }],
      })
    } catch {
      /* best-effort — permission may be denied */
    }
  }

  function startAlert() {
    if (alertingRef.current) return
    alertingRef.current = true
    setConnectionLost(true)
    fireAlert()
    // Reposting is what makes it keep buzzing instead of a single silent
    // notification sitting in the shade — Android does not re-alert for an
    // already-visible notification unless it's rescheduled.
    alertIdRef.current = setInterval(fireAlert, ALERT_REPEAT_MS)
  }

  function stopAlert() {
    if (!alertingRef.current) return
    alertingRef.current = false
    setConnectionLost(false)
    if (alertIdRef.current) clearInterval(alertIdRef.current)
    alertIdRef.current = null
    LocalNotifications.cancel({ notifications: [{ id: ALERT_NOTIFICATION_ID }] }).catch(() => {})
  }

  function sendLocation(employeeId: string, lat: number, lng: number) {
    lastWriteRef.current = Date.now()
    lastPositionRef.current = { lat, lng }
    return updateDoc(doc(db, 'employees', employeeId), {
      lastLocation: { lat, lng },
      lastLocationAt: serverTimestamp(),
    }).then(() => {
      lastSuccessRef.current = Date.now()
      setLastSentAt(new Date())
      stopAlert()
    }).catch(() => { /* best-effort */ })
  }

  async function startSharing() {
    if (!employeeId) return
    setState('sharing')
    try {
      await ensureAlertChannel()
      await LocalNotifications.requestPermissions().catch(() => {})

      const watcherId = await BackgroundGeolocation.addWatcher(
        {
          backgroundTitle: 'Galaxy CRM is tracking your location',
          backgroundMessage: 'Your location is being shared with your team.',
          requestPermissions: true,
          stale: false,
          distanceFilter: 30,
        },
        (position?: Location, error?: CallbackError) => {
          if (error || !position) return
          const now = Date.now()
          if (now - lastWriteRef.current < MIN_WRITE_INTERVAL_MS) return
          sendLocation(employeeId, position.latitude, position.longitude)
        },
      )
      watcherIdRef.current = watcherId
      lastSuccessRef.current = Date.now() // starting point, so the watchdog doesn't fire before the first fix even arrives

      // Movement-triggered updates alone leave a stationary employee looking
      // "lost" — resend the last known fix on a timer so staying still
      // doesn't get mistaken for the app having stopped.
      heartbeatIdRef.current = setInterval(() => {
        const last = lastPositionRef.current
        if (last) sendLocation(employeeId, last.lat, last.lng)
      }, HEARTBEAT_MS)

      // Independent of whether writes are succeeding: if too long has passed
      // since the last one actually landed, nag the employee to reopen the
      // app rather than let them walk around unknowingly invisible on the CRM.
      watchdogIdRef.current = setInterval(() => {
        if (Date.now() - lastSuccessRef.current > ALERT_AFTER_MS) startAlert()
      }, 20_000)
    } catch {
      setState('denied')
    }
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

        {state === 'needsLink' && (
          <div className="space-y-4">
            <div>
              <h2 className="text-lg font-semibold text-gray-100">Set up this phone</h2>
              <p className="text-sm text-gray-400 mt-1">
                Paste the check-in link your manager sent you. You only need to do this once.
              </p>
            </div>
            <Input
              placeholder="Paste your check-in link here"
              value={linkInput}
              onChange={e => setLinkInput(e.target.value)}
            />
            <Button onClick={saveLink} className="w-full" disabled={!linkInput.trim()}>Continue</Button>
          </div>
        )}

        {state === 'invalid' && (
          <div className="text-center py-8 space-y-3">
            <MapPin className="w-8 h-8 text-yellow-500 mx-auto" />
            <p className="text-sm text-gray-300">That link isn't valid.</p>
            <Button variant="ghost" onClick={forgetLink}>Try a different link</Button>
          </div>
        )}

        {(state === 'ready' || state === 'sharing' || state === 'denied') && (
          <div className="space-y-4">
            <div>
              <h2 className="text-lg font-semibold text-gray-100">Hi {name || 'there'} 👋</h2>
              <p className="text-sm text-gray-400 mt-1">
                Tap below to share your location with your team — this keeps working even with your
                screen locked. Android will show a permanent notification the whole time it's active.
              </p>
            </div>

            {state === 'ready' && (
              <Button onClick={startSharing} icon={<Navigation className="w-4 h-4" />} className="w-full">
                Start Sharing Location
              </Button>
            )}

            {state === 'sharing' && !connectionLost && (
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

            {state === 'sharing' && connectionLost && (
              <div className="flex items-center gap-3 rounded-lg border border-red-800 bg-red-900/20 px-4 py-3 animate-pulse">
                <AlertTriangle className="w-5 h-5 text-red-400 shrink-0" />
                <div>
                  <p className="text-sm text-red-300 font-medium">Not reaching the CRM</p>
                  <p className="text-xs text-red-600 mt-0.5">
                    Your location hasn't gone through in a few minutes. Check your internet
                    connection, or reopen this app.
                  </p>
                </div>
              </div>
            )}

            {state === 'denied' && (
              <div className="flex items-center gap-3 rounded-lg border border-red-800 bg-red-900/20 px-4 py-3">
                <MapPin className="w-5 h-5 text-red-400 shrink-0" />
                <div>
                  <p className="text-sm text-red-300 font-medium">Location permission denied</p>
                  <p className="text-xs text-red-600 mt-0.5">
                    Open Android Settings → Apps → Galaxy CRM → Permissions → Location, and choose "Allow all the time".
                  </p>
                </div>
              </div>
            )}

            <button onClick={forgetLink} className="w-full text-xs text-gray-600 hover:text-gray-400 text-center pt-1">
              Not you? Switch account
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
