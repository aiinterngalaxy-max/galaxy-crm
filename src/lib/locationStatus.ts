/**
 * One employee's location state, the same everywhere (Team Map, Employees page, the "locations lost" banner;
 * api/vapi check-stale-locations mirrors it for alerts and reminder calls).
 *
 *  - live     a fresh position in the last 90 s
 *  - idle     the app is alive and location is on (its "still here" heartbeat, app 1.4+), but the phone is lying idle so
 *             Android gives no new fix — not lost
 *  - off      the phone reported its Location switch off (and no fresh position since)
 *  - lost     nothing from the phone for 15 min (app killed, no internet, phone off) — or, for an app without the
 *             heartbeat (before 1.4), no position for 90 s as before
 *  - offHours outside tracking hours (10 AM – 9 PM)
 */
import { canFlagLost, isTrackingHours } from './workHours'

export const LIVE_WINDOW_MS = 90_000
/** a heartbeat comes every 2 min (awake) to 10 min (asleep): 15 min without one means the app is gone */
export const HEARTBEAT_WINDOW_MS = 15 * 60_000

export type LocationState = 'live' | 'idle' | 'off' | 'lost' | 'offHours'

export interface LocationSignals {
  lastLocationMs: number | null
  heartbeatMs?: number | null
  locationOff?: boolean
}

const toMs = (ts: unknown): number | null => {
  const t = ts as { toMillis?: () => number; toDate?: () => Date } | string | number | null | undefined
  if (t == null) return null
  if (typeof t === 'object' && t.toMillis) return t.toMillis()
  if (typeof t === 'object' && t.toDate) return t.toDate().getTime()
  const ms = new Date(t as string | number).getTime()
  return Number.isFinite(ms) ? ms : null
}

/** The signals off an employees/{id} doc (lastLocationAt, deviceStatus.heartbeatAt / locationOff). */
export function signalsOf(doc: { lastLocationAt?: unknown; deviceStatus?: { heartbeatAt?: unknown; locationOff?: boolean } | null }): LocationSignals {
  return { lastLocationMs: toMs(doc.lastLocationAt), heartbeatMs: toMs(doc.deviceStatus?.heartbeatAt), locationOff: doc.deviceStatus?.locationOff === true }
}

export function locationState(s: LocationSignals, now: number): LocationState {
  const freshFix = s.lastLocationMs != null && now - s.lastLocationMs < LIVE_WINDOW_MS
  if (!isTrackingHours(now)) return freshFix && !s.locationOff ? 'live' : 'offHours'
  // "location off" is only believed while the phone is still checking in: an app that reported "off" and was then killed
  // can never report "on again", so after 15 min of silence it is "not connected" instead of a stuck "off"
  // a real position in the last 90 s always wins over an "off" report: the phone that wrote it plainly has location on,
  // and the "off" can only come from a second phone set up as the same employee (or a switch flipped seconds ago)
  if (freshFix) return 'live'
  const heartbeatFresh = s.heartbeatMs != null && now - s.heartbeatMs < HEARTBEAT_WINDOW_MS
  if (s.locationOff && (heartbeatFresh || s.heartbeatMs == null)) return 'off'
  if (s.heartbeatMs != null && now - s.heartbeatMs < HEARTBEAT_WINDOW_MS) return 'idle'
  return 'lost'
}

/** Whether the "locations lost" banner / alerts count this employee (never in the morning grace or off hours). */
export function countsAsLost(s: LocationSignals, now: number): boolean {
  const st = locationState(s, now)
  return canFlagLost(now) && (st === 'lost' || st === 'off')
}

export function timeAgo(ms: number, now = Date.now()): string {
  const diff = now - ms
  if (diff < 60_000) return 'just now'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

/** Short wording for a state, as the CRM shows it. */
export function stateText(st: LocationState, s: LocationSignals, now: number): string {
  const seen = s.lastLocationMs != null ? timeAgo(s.lastLocationMs, now) : 'never'
  switch (st) {
    case 'live': return 'Live'
    case 'idle': return `On · phone idle (last fix ${seen})`
    case 'off': return `Location turned off on the phone · last seen ${seen}`
    case 'offHours': return `Off hours (tracking 10 AM – 9 PM) · last seen ${seen}`
    default: return `Not connected · last seen ${seen}`
  }
}

/** dot colour per state */
export const STATE_DOT: Record<LocationState, string> = {
  live: 'bg-green-500', idle: 'bg-yellow-400', off: 'bg-red-500', lost: 'bg-gray-600', offHours: 'bg-gray-600',
}

/** "last signal from phone: 3m ago" — when the app last checked in at all (app 1.4+), to see whether it is running */
export function lastSignalText(s: LocationSignals, now: number): string | null {
  return s.heartbeatMs != null ? `last signal from phone ${timeAgo(s.heartbeatMs, now)}` : null
}
