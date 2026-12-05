// Rules for the project Timeline (scheduled product deliveries).
//
// Dates are plain 'YYYY-MM-DD' calendar days in India time, so "next Monday"
// means the same day on every phone and on the server.
//
// api/vapi/[action].ts repeats the reminder window below (it cannot import from
// src/). Change both together.

export interface DeliveryItem {
  id: string
  label: string
  qty: number
  checked: boolean
}

export interface ProjectDelivery {
  id: string
  date: string
  note: string
  items: DeliveryItem[]
  challanUrl?: string
  challanUploadedByName?: string
  challanUploadedAt?: string
  status: 'scheduled' | 'approved'
  approvedByName?: string
  approvedAt?: string
  createdByName?: string
}

/** Reminders start this many days before the delivery (Monday → Saturday). */
export const REMIND_DAYS_BEFORE = 2

export function istDateKey(now: Date = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10)
}

/** Whole days from `today` to `date`; negative once the date has passed. */
export function daysUntil(date: string, today: string = istDateKey()): number {
  return Math.round((Date.parse(date) - Date.parse(today)) / 86_400_000)
}

export type DeliveryPhase = 'approved' | 'upcoming' | 'send_soon' | 'today' | 'overdue'

export function deliveryPhase(d: Pick<ProjectDelivery, 'date' | 'status'>, today: string = istDateKey()): DeliveryPhase {
  if (d.status === 'approved') return 'approved'
  const days = daysUntil(d.date, today)
  if (days < 0) return 'overdue'
  if (days === 0) return 'today'
  return days <= REMIND_DAYS_BEFORE ? 'send_soon' : 'upcoming'
}

/** What still stops this delivery being approved. Empty means it can be. */
export function approvalBlockers(d: ProjectDelivery, today: string = istDateKey()): string[] {
  const blockers: string[] = []
  if (daysUntil(d.date, today) > 0) blockers.push('Cross-check opens on the delivery day')
  if (d.items.length === 0) blockers.push('Add at least one product')
  const unticked = d.items.filter(i => !i.checked).length
  if (unticked > 0) blockers.push(`${unticked} product${unticked > 1 ? 's' : ''} not ticked`)
  if (!d.challanUrl) blockers.push('Challan photo not uploaded')
  return blockers
}

export function hasOpenDelivery(list: ProjectDelivery[]): boolean {
  return list.some(d => d.status !== 'approved')
}
