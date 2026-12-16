import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'

// The owner's rule (2026-10-02): the ONLY automatic AI call is the 9:30 PM IST
// daily site-report call. The "turn your location on" reminder call is gone
// for good — these checks fail if any layer starts placing it again.
const root = resolve(__dirname, '../../..')
const read = (f: string) => readFileSync(resolve(root, f), 'utf8')

describe('automatic AI calls: 9:30 PM daily call only', () => {
  it('Vercel runs no crons: the calls are triggered by pinging the API (GitHub workflows), never by a Vercel cron', () => {
    // Vercel's Hobby-plan cron can fire anywhere in its hour or be skipped, so the daily call moved to
    // .github/workflows/daily-call.yml (and the call-back campaign to callback-retry.yml). A cron here would
    // double-trigger the handler outside the workflows' control.
    expect(JSON.parse(read('vercel.json')).crons).toBeUndefined()
    expect(read('.github/workflows/daily-call.yml')).toContain('/api/vapi/daily-calls')
  })

  it('daily calls are due at exactly 9:30 PM IST, and never dialed early', () => {
    const api = read('api/vapi/[action].ts')
    expect(api).toContain('const DEFAULT_CALL_SLOTS = [21 * 60 + 30]')
    expect(api).toContain("source: 'daily', notBefore })")
    // a slot's call time = IST midnight + slot minutes (9:30 PM IST = 16:00 UTC)
    expect(api).toContain('istMidnightUtc + slot * 60_000')
    // before its time, only queue when the voice server will hold the call until notBefore
    expect(api).toMatch(/istMinutes < slot && !canHoldCalls/)
    const main = read('voice-server/main.py')
    // the voice server must be at least 1.1.0 (the first version that honours notBefore); it has moved on since
    const [maj, min] = (main.match(/^VERSION = "(\d+)\.(\d+)\.\d+"/m) ?? []).slice(1).map(Number)
    expect(maj > 1 || (maj === 1 && min >= 1)).toBe(true)
    expect(main).toContain('loop.call_later(wait, jobs.put_nowait, call_id)')
  })

  it('per-employee first-call times: Dheeraj 6:00 PM, Darshan 8:30 PM, Shahid 10:00 PM, Sufiyan and Majid 10:30 PM; one retry an hour later, only if unanswered', () => {
    const api = read('api/vapi/[action].ts')
    expect(api).toContain('{ name: /^dh[ie]+raj/, slots: [18 * 60] }')
    expect(api).toContain('{ name: /^darsh?an/, slots: [20 * 60 + 30] }')
    expect(api).toContain('{ name: /^shah[ie]+d/, slots: [22 * 60] }')
    expect(api).toContain('{ name: /^suf/, slots: [22 * 60 + 30] }')
    expect(api).toContain('{ name: /^maj[ie]+d/, slots: [22 * 60 + 30] }')
    // the retry is not a second fixed time: it is exactly one hour after the last attempt
    expect(api).toContain('const CALLBACK_RETRY_MS = 60 * 60 * 1000')
    expect(api).toContain('notBefore: new Date(dueMs + CALLBACK_RETRY_MS).toISOString()')
    // and in the daily-calls handler a retry slot is only used when the previous call went unanswered
    expect(api).toContain("prev.status !== 'ended'")
    expect(api).toContain('prev.answered === true')
    expect(api).toContain("'skipped-answered-no-retry'")
  })

  it('only Dheeraj, Darshan, Sufiyan, Shahid and Majid get the daily call (allowlist, 16 Oct 2026); Amit and everyone else never do', () => {
    const api = read('api/vapi/[action].ts')
    expect(api).toContain('const DAILY_CALL_ONLY: RegExp[] = [/^dh[ie]+raj/, /^darsh?an/, /^suf/, /^shah[ie]+d/, /^maj[ie]+d/]')
    expect(api).toContain('if (!DAILY_CALL_ONLY.some(re => re.test(n))) return true')
  })

  it('the API never queues a location-reminder call', () => {
    const api = read('api/vapi/[action].ts')
    expect(api).not.toMatch(/source:\s*'location-reminder'/)
    // the queue itself refuses one, and /call turns the request away
    expect(api).toContain("if ((job.source as string) === 'location-reminder') throw")
    expect(api).toContain("if (rawSource === 'location-reminder')")
  })

  it('the voice server drops any location-reminder job still in the queue without dialing', () => {
    const main = read('voice-server/main.py')
    const guard = main.indexOf('if data.get("source") == "location-reminder":')
    expect(guard).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(main.indexOf('await place_call(', guard))
  })

  it('the Employees page has no way to turn it on or place it', () => {
    const page = read('src/modules/projects/EmployeesPage.tsx')
    expect(page).not.toContain('toggleLocationReminderCall')
    expect(page).not.toContain("callNow(emp, 'location-reminder')")
    expect(page).not.toContain('locationReminderCall:')
  })
})
