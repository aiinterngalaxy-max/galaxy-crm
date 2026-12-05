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
  /** 'extra' = asked for outside the quotation; shown as "Update in quotation". */
  source?: 'quotation' | 'extra'
  /** For an extra: units the quotation must already cover before this one counts as added. */
  quoteBase?: number
}

export interface QuoteLine {
  label: string
  qty: number
  keys: string[]
}

/** Name comparison that ignores case, spacing, punctuation and a plural "s". */
export function quoteKey(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, '').replace(/s$/, '')
}

// Tax and payment rows that carry a number in the quantity column.
const NOT_A_PRODUCT = /^\s*(add|less)\s*:|\b(gst|received|balance|payment|discount)\b/i

/** One line per product, with quantities added up across rooms and tabs. */
export function quoteLines(rows: { label: string; altLabel?: string; quantity: number | null }[]): QuoteLine[] {
  const byKey = new Map<string, QuoteLine>()
  for (const r of rows) {
    const label = r.label.replace(/\s+/g, ' ').trim()
    const key = quoteKey(label)
    if (!key || NOT_A_PRODUCT.test(label)) continue
    const line = byKey.get(key) ?? { label, qty: 0, keys: [key] }
    line.qty += r.quantity ?? 0
    const alt = quoteKey(r.altLabel ?? '')
    if (alt && !line.keys.includes(alt)) line.keys.push(alt)
    byKey.set(key, line)
  }
  return [...byKey.values()]
}

export function findQuoteLine(lines: QuoteLine[], label: string): QuoteLine | undefined {
  const key = quoteKey(label)
  return lines.find(l => l.keys[0] === key) ?? lines.find(l => l.keys.includes(key))
}

/**
 * Where a new extra starts counting from: what the quotation already has of it,
 * plus other extras of the same product still waiting to be added.
 */
export function extraBase(list: ProjectDelivery[], lines: QuoteLine[], label: string, skipId?: string): number {
  const key = quoteKey(label)
  const waiting = list.flatMap(d => d.items)
    .filter(i => i.id !== skipId && i.source === 'extra' && quoteKey(i.label) === key)
    .reduce((sum, i) => sum + i.qty, 0)
  return (findQuoteLine(lines, label)?.qty ?? 0) + waiting
}

/**
 * Compares the timeline with a fresh read of the quotation. An extra the
 * quotation now covers becomes an ordinary quotation product (ticks are kept).
 * Returns the same list object when nothing changed.
 */
export function reconcileWithQuote(list: ProjectDelivery[], lines: QuoteLine[]): { list: ProjectDelivery[]; added: string[] } {
  const added: string[] = []
  let changed = false
  const next = list.map(d => ({
    ...d,
    items: d.items.map((i): DeliveryItem => {
      const line = findQuoteLine(lines, i.label)
      if (i.source === 'quotation') return i
      // Saved before sources existed.
      if (!i.source) {
        changed = true
        return line ? { ...i, source: 'quotation' } : { ...i, source: 'extra', quoteBase: 0 }
      }
      // Added while the quotation could not be read: start counting from now.
      if (i.quoteBase === undefined) {
        changed = true
        return { ...i, quoteBase: line?.qty ?? 0 }
      }
      if (line && line.qty >= i.quoteBase + i.qty) {
        changed = true
        added.push(i.label)
        const { quoteBase: _, ...rest } = i
        return { ...rest, source: 'quotation' }
      }
      return i
    }),
  }))
  return { list: changed ? next : list, added }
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
