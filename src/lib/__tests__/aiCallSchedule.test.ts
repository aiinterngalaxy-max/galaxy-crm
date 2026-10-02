import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'

// The owner's rule (2026-10-02): the ONLY automatic AI call is the 9:30 PM IST
// daily site-report call. The "turn your location on" reminder call is gone
// for good — these checks fail if any layer starts placing it again.
const root = resolve(__dirname, '../../..')
const read = (f: string) => readFileSync(resolve(root, f), 'utf8')

describe('automatic AI calls: 9:30 PM daily call only', () => {
  it('Vercel runs exactly one cron: daily-calls at 16:00 UTC = 9:30 PM IST', () => {
    const crons = JSON.parse(read('vercel.json')).crons
    expect(crons).toEqual([{ path: '/api/vapi/daily-calls', schedule: '0 16 * * *' }])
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
