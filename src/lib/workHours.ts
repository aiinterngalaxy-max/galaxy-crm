/**
 * Location tracking work hours. The Android app (NativeLocationService.WORK_START_HOUR / WORK_END_HOUR) only tracks
 * from 10:00 to 21:00 phone time; the CRM uses the same window in India time (IST) — keep them in step, and in step
 * with api/vapi/[action].ts's check-stale-locations.
 */
export const WORK_START_HOUR = 10
export const WORK_END_HOUR = 21
/** after 10 AM a phone needs a few minutes to wake and send its first fix: nobody is "lost" before then */
export const RESUME_GRACE_MIN = 15

/** minutes since midnight in IST */
function istMinutes(ms: number): number {
  const d = new Date(ms + 330 * 60_000)
  return d.getUTCHours() * 60 + d.getUTCMinutes()
}

/** true from 10:00 to 21:00 IST — the hours phones share their location */
export function isTrackingHours(ms: number): boolean {
  const m = istMinutes(ms)
  return m >= WORK_START_HOUR * 60 && m < WORK_END_HOUR * 60
}

/** true when a silent phone should count as "location lost": in tracking hours, after the morning grace */
export function canFlagLost(ms: number): boolean {
  const m = istMinutes(ms)
  return m >= WORK_START_HOUR * 60 + RESUME_GRACE_MIN && m < WORK_END_HOUR * 60
}

export const TRACKING_HOURS_LABEL = '10 AM – 9 PM'
