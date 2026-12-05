// The order-tracking style view of a project: which step it is on and how far
// the marker has travelled towards the next one.

export interface TrackerStage {
  status: string
  tasks?: { completed: boolean }[]
}

export interface TrackerPosition {
  done: number
  /** Index of the first unfinished stage; -1 when every stage is finished. */
  current: number
  /** Share of the current stage's tasks that are ticked, 0 to 1. */
  fraction: number
}

export function trackerPosition(stages: TrackerStage[]): TrackerPosition {
  const done = stages.filter(s => s.status === 'completed').length
  const current = stages.findIndex(s => s.status !== 'completed')
  const tasks = current < 0 ? [] : stages[current].tasks ?? []
  return { done, current, fraction: tasks.length ? tasks.filter(t => t.completed).length / tasks.length : 0 }
}
