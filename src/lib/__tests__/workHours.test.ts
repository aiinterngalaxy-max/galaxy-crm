import { describe, it, expect } from 'vitest'
import { isTrackingHours, canFlagLost } from '../workHours'

/** a moment at hh:mm India time (IST = UTC+5:30) */
const ist = (h: number, m = 0) => Date.UTC(2026, 9, 1, h, m) - 330 * 60_000

describe('location tracking work hours (10 AM – 9 PM IST)', () => {
  it('tracks from 10:00 up to 20:59', () => {
    expect(isTrackingHours(ist(9, 59))).toBe(false)
    expect(isTrackingHours(ist(10, 0))).toBe(true)
    expect(isTrackingHours(ist(20, 59))).toBe(true)
    expect(isTrackingHours(ist(21, 0))).toBe(false)
    expect(isTrackingHours(ist(2, 30))).toBe(false)
  })

  it('does not call anyone "lost" overnight or in the first 15 minutes after 10 AM', () => {
    expect(canFlagLost(ist(10, 5))).toBe(false)
    expect(canFlagLost(ist(10, 15))).toBe(true)
    expect(canFlagLost(ist(20, 59))).toBe(true)
    expect(canFlagLost(ist(23, 0))).toBe(false)
  })
})
