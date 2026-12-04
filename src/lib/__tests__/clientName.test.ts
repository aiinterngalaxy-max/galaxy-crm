import { describe, it, expect } from 'vitest'
import { pickClientName } from '../../modules/projects/icons/clientName'

describe('client name on the icon chart', () => {
  it('never returns a project number', () => {
    expect(pickClientName('GHA-P-2026-041')).toBe('')
    expect(pickClientName('GHA-P-2026-041', '', ' Mr Test ')).toBe('Mr Test')
  })
})
