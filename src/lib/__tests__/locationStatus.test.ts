import { describe, it, expect } from 'vitest'
import { locationState, countsAsLost } from '../locationStatus'

/** 3 PM IST on 1 Oct 2026 (inside tracking hours) */
const now = Date.UTC(2026, 9, 1, 15, 0) - 330 * 60_000
const min = 60_000

describe('employee location state', () => {
  it('a fresh position is live', () => {
    expect(locationState({ lastLocationMs: now - 30_000 }, now)).toBe('live')
  })

  it('an idle phone with location on (heartbeat still coming, no new fix) is not lost', () => {
    const s = { lastLocationMs: now - 40 * min, heartbeatMs: now - 4 * min }
    expect(locationState(s, now)).toBe('idle')
    expect(countsAsLost(s, now)).toBe(false)
  })

  it('a silent phone (no fix, no heartbeat for 15 min) is lost', () => {
    const s = { lastLocationMs: now - 40 * min, heartbeatMs: now - 20 * min }
    expect(locationState(s, now)).toBe('lost')
    expect(countsAsLost(s, now)).toBe(true)
  })

  it('location switched off is reported at once, even with a fresh heartbeat', () => {
    const s = { lastLocationMs: now - 5 * min, heartbeatMs: now - 1 * min, locationOff: true }
    expect(locationState(s, now)).toBe('off')
    expect(countsAsLost(s, now)).toBe(true)
  })

  it('a fresh position beats an "off" report (a second phone set up as the same employee)', () => {
    const s = { lastLocationMs: now - 30_000, heartbeatMs: now - 10_000, locationOff: true }
    expect(locationState(s, now)).toBe('live')
    expect(countsAsLost(s, now)).toBe(false)
  })

  it('a stuck "location off" from a phone that went silent becomes not connected after 15 min', () => {
    const s = { lastLocationMs: now - 30 * min, heartbeatMs: now - 20 * min, locationOff: true }
    expect(locationState(s, now)).toBe('lost')
  })

  it('an app without the heartbeat (before 1.4) keeps the 90-second rule', () => {
    expect(locationState({ lastLocationMs: now - 2 * min }, now)).toBe('lost')
  })

  it('nobody is lost outside tracking hours', () => {
    const night = Date.UTC(2026, 9, 1, 23, 0) - 330 * 60_000
    expect(locationState({ lastLocationMs: night - 60 * min }, night)).toBe('offHours')
    expect(countsAsLost({ lastLocationMs: night - 60 * min }, night)).toBe(false)
  })
})
