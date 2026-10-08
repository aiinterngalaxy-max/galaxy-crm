import { describe, it, expect } from 'vitest'
import { inferStatusFromNote } from '../utils'

describe('inferStatusFromNote', () => {
  it('"not required" makes the lead Not Required, except a confirmed one', () => {
    expect(inferStatusFromNote('Not required, he dont know', 'new')).toBe('lost')
    expect(inferStatusFromNote('customer not interested', 'quote_sent')).toBe('lost')
    expect(inferStatusFromNote('not required', 'won')).toBeNull()
    expect(inferStatusFromNote('not required', 'lost')).toBeNull()
  })

  it('"connected" moves New / Not Required leads to Contacted, never one further along', () => {
    expect(inferStatusFromNote('Connected, will call back', 'new')).toBe('contacted')
    expect(inferStatusFromNote('spoke to him today', 'lost')).toBe('contacted')
    expect(inferStatusFromNote('connected', 'demo')).toBeNull()
    expect(inferStatusFromNote('connected', 'qualified')).toBeNull()
  })

  it('"not connected" / unrelated notes change nothing', () => {
    expect(inferStatusFromNote('not connected, no answer', 'new')).toBeNull()
    expect(inferStatusFromNote('call tomorrow evening', 'new')).toBeNull()
    expect(inferStatusFromNote('', 'new')).toBeNull()
  })
})
