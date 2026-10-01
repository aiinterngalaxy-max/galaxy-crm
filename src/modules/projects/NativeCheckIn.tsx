import { useState, useEffect, useRef } from 'react'
import { Navigation, CheckCircle2, MapPin, AlertTriangle, Moon, Settings } from 'lucide-react'
import { Preferences } from '@capacitor/preferences'
import { registerPlugin } from '@capacitor/core'
import type { BackgroundGeolocationPlugin } from '@capacitor-community/background-geolocation'

const BackgroundGeolocation = registerPlugin<BackgroundGeolocationPlugin>('BackgroundGeolocation')

interface NativeLocationWriterPlugin {
  start(options: { employeeId: string }): Promise<void>
  stop(): Promise<void>
  requestPhoneStatePermission(): Promise<void>
  /** "Allow all the time" — lets sharing restart by itself after a reboot */
  requestBackgroundLocation(): Promise<void>
  /** "No restrictions" battery — stops the phone killing sharing */
  requestBatteryExemption(): Promise<void>
  /** the phone maker's Autostart / background-app screen */
  openAutostartSettings(): Promise<void>
}
const NativeLocationWriter = registerPlugin<NativeLocationWriterPlugin>('NativeLocationWriter')

import { db, doc, getDoc, onSnapshot } from '../../lib/firebase'
import { Button } from '../../components/ui/Button'
import { Input } from '../../components/ui/Input'
import { isTrackingHours, TRACKING_HOURS_LABEL } from '../../lib/workHours'

type PageState = 'loading' | 'needsLink' | 'invalid' | 'ready' | 'sharing' | 'denied'

const PREF_KEY = 'galaxy_employee_id'

// Mirrors STALE_THRESHOLD_MS in api/vapi/[action].ts and LIVE_WINDOW_MS in
// EmployeesPage.tsx — this is purely for the in-app banner, read straight off
// the employee's own doc, so it always shows what the CRM itself would show.
const STALE_MS = 90_000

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
 * Firestore write target (employees/{id}.lastLocation/lastLocationAt), but
 * the actual capture-and-write happens entirely in native code
 * (NativeLocationService.java), not here.
 *
 * Earlier versions of this page used @capacitor-community/background-
 * geolocation's JS callback to do the Firestore write via the Firebase JS
 * SDK. That worked with the screen on, but on a locked screen many phones
 * suspend the WebView's renderer process — a separate OS process from this
 * app's foreground service — so location kept being *captured* natively but
 * never *reported*, because reporting depended on JS that had been frozen.
 * NativeLocationService writes straight to Firestore's REST API from native
 * code, sidestepping the WebView (and this page) entirely once started.
 *
 * This page now only: (1) remembers which employee this phone belongs to,
 * (2) triggers Android's permission prompts once via BackgroundGeolocation
 * (immediately released — its own service is not what tracks), (3) starts/
 * stops the native service, and (4) reads the employee's own doc back to
 * show a live "sharing" / "not reaching the CRM" status, exactly mirroring
 * what a manager would see on the CRM itself.
 */
export function NativeCheckIn() {
  const [state, setState] = useState<PageState>('loading')
  const [employeeId, setEmployeeId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [linkInput, setLinkInput] = useState('')
  const [lastSeenMs, setLastSeenMs] = useState<number | null>(null)
  // the app's "still here" heartbeat: an idle phone with location on keeps sending it while no new fix comes
  const [heartbeatMs, setHeartbeatMs] = useState<number | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const watcherIdRef = useRef<string | null>(null)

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
    await NativeLocationWriter.stop().catch(() => {})
    if (watcherIdRef.current) await BackgroundGeolocation.removeWatcher({ id: watcherIdRef.current }).catch(() => {})
    await Preferences.remove({ key: PREF_KEY })
    setEmployeeId(null)
    setLinkInput('')
    setState('needsLink')
  }

  useEffect(() => () => {
    if (watcherIdRef.current) BackgroundGeolocation.removeWatcher({ id: watcherIdRef.current }).catch(() => {})
  }, [])

  // Reflects the employee's own doc back into the UI — the same data a
  // manager would see on the CRM's Employees page — rather than trusting
  // this page's own guess about whether writes are landing.
  useEffect(() => {
    if (state !== 'sharing' || !employeeId) return
    const unsub = onSnapshot(doc(db, 'employees', employeeId), snap => {
      const ts = snap.data()?.lastLocationAt as { toMillis?: () => number } | undefined
      setLastSeenMs(ts?.toMillis ? ts.toMillis() : null)
      const hb = snap.data()?.deviceStatus?.heartbeatAt as { toMillis?: () => number } | undefined
      setHeartbeatMs(hb?.toMillis ? hb.toMillis() : null)
    })
    const tick = setInterval(() => setNowMs(Date.now()), 5_000)
    return () => { unsub(); clearInterval(tick) }
  }, [state, employeeId])

  const offHours = !isTrackingHours(nowMs)
  const connectionLost = !offHours && lastSeenMs !== null && nowMs - lastSeenMs > STALE_MS
    && !(heartbeatMs !== null && nowMs - heartbeatMs < 15 * 60_000)

  async function startSharing() {
    if (!employeeId) return
    setState('sharing')
    try {
      // Triggers Android's location-permission prompt (and gives a clean
      // 'denied' path via the catch below) using the plugin already set up
      // for that — then immediately released, since NativeLocationService
      // is what actually tracks from here on, not this watcher.
      const watcherId = await BackgroundGeolocation.addWatcher(
        {
          backgroundTitle: 'Galaxy CRM is tracking your location',
          backgroundMessage: 'Your location is being shared with your team.',
          requestPermissions: true,
          stale: true,
        },
        () => {},
      )
      await BackgroundGeolocation.removeWatcher({ id: watcherId })
      watcherIdRef.current = null

      await NativeLocationWriter.start({ employeeId })
      // Best-effort — call-state reporting just stays "unknown" if this is
      // ever declined, it never blocks location sharing itself.
      await NativeLocationWriter.requestPhoneStatePermission().catch(() => {})
      // so sharing survives a reboot and the phone's battery saver: each is a one-time system prompt, best-effort
      await NativeLocationWriter.requestBackgroundLocation().catch(() => {})
      await NativeLocationWriter.requestBatteryExemption().catch(() => {})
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

            {state === 'sharing' && offHours && (
              <div className="flex items-center gap-3 rounded-lg border border-gray-700 bg-gray-800/40 px-4 py-3">
                <Moon className="w-5 h-5 text-gray-400 shrink-0" />
                <div>
                  <p className="text-sm text-gray-200 font-medium">Paused outside work hours</p>
                  <p className="text-xs text-gray-500 mt-0.5">Location is only shared {TRACKING_HOURS_LABEL}. It resumes by itself at 10 AM.</p>
                </div>
              </div>
            )}

            {state === 'sharing' && !offHours && !connectionLost && (
              <div className="flex items-center gap-3 rounded-lg border border-green-800 bg-green-900/20 px-4 py-3">
                <CheckCircle2 className="w-5 h-5 text-green-400 shrink-0" />
                <div>
                  <p className="text-sm text-green-300 font-medium">Sharing your location</p>
                  <p className="text-xs text-green-600 mt-0.5">
                    {lastSeenMs ? `Last sent ${new Date(lastSeenMs).toLocaleTimeString()}` : 'Getting your position…'}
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
                    Your location hasn't gone through in a while — your phone should be buzzing
                    you about this too. Check your internet connection.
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
                    Open Android Settings → Apps → Galaxy CRM → Permissions → Location, and allow it.
                  </p>
                </div>
              </div>
            )}

            {state === 'sharing' && (
              <button onClick={() => NativeLocationWriter.openAutostartSettings().catch(() => {})}
                className="w-full flex items-center justify-center gap-1.5 text-xs text-gray-400 hover:text-gray-200 border border-gray-800 rounded-lg py-2">
                <Settings className="w-3.5 h-3.5" /> Sharing keeps stopping? Allow Autostart for Galaxy CRM
              </button>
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
