import { describe, it, expect } from 'vitest'
import { trackerPosition } from '../projectTracker'

const stage = (status: string, ticked = 0, total = 2) =>
  ({ status, tasks: Array.from({ length: total }, (_, i) => ({ completed: i < ticked })) })

describe('project tracker position', () => {
  it('sits on the first unfinished stage with its share of ticked tasks', () => {
    expect(trackerPosition([stage('completed', 2), stage('in_progress', 1), stage('locked')]))
      .toEqual({ done: 1, current: 1, fraction: 0.5 })
  })

  it('has no current step once everything is finished', () => {
    expect(trackerPosition([stage('completed', 2)])).toEqual({ done: 1, current: -1, fraction: 0 })
  })

  it('copes with a stage that has no tasks', () => {
    expect(trackerPosition([{ status: 'in_progress' }]).fraction).toBe(0)
  })
})
