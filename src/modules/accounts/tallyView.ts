/** Pure helpers for the read-only Tally page (Accounts > Tally). */

export interface TallyOutstanding {
  id: string
  kind: 'receivable' | 'payable'
  party: string
  billRef: string
  pending: number
  billDate?: string
  dueDate?: string
}

export interface TallyInvoiceItem {
  name: string
  description?: string
  qty: number
  unit?: string
}

export interface TallyInvoice {
  id: string
  voucherNo: string
  date: string
  party: string
  dispatchedThrough?: string
  dispatchDocNo?: string
  items: TallyInvoiceItem[]
}

export interface TallyLedger {
  id: string
  name: string
  group: string
  balance: number
  side: 'Dr' | 'Cr'
}

export interface TallyStatus {
  lastSeenMs?: number
  lastChangeMs?: number
  tallyUp?: boolean
  message?: string
  company?: string
  outstandingsCount?: number
  ledgersCount?: number
}

const DAY = 86_400_000

/** Whole days past the due date (0 if not yet due or no due date). `today` is YYYY-MM-DD. */
export function daysOverdue(dueDate: string | undefined, today: string): number {
  if (!dueDate) return 0
  const d = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${dueDate}T00:00:00Z`)) / DAY
  return d > 0 ? Math.floor(d) : 0
}

export function outstandingTotals(rows: TallyOutstanding[], today: string) {
  let receivable = 0, payable = 0, overdueReceivable = 0, overdueCount = 0
  for (const r of rows) {
    const over = daysOverdue(r.dueDate, today) > 0
    if (r.kind === 'receivable') { receivable += r.pending; if (over) { overdueReceivable += r.pending; overdueCount++ } }
    else payable += r.pending
  }
  const round = (n: number) => Math.round(n * 100) / 100
  return { receivable: round(receivable), payable: round(payable), overdueReceivable: round(overdueReceivable), overdueCount }
}

export function searchRows<T>(rows: T[], q: string, fields: (r: T) => string[]): T[] {
  const needle = q.trim().toLowerCase()
  return needle ? rows.filter(r => fields(r).some(f => f.toLowerCase().includes(needle))) : rows
}

export type Freshness = 'fresh' | 'stale' | 'dead' | 'never'

/** The agent reports every ~15 min. Past 45 min something is wrong; past 3 h the data can't be trusted. */
export function freshness(lastSeenMs: number | undefined, now: number): Freshness {
  if (!lastSeenMs) return 'never'
  const age = now - lastSeenMs
  return age <= 45 * 60_000 ? 'fresh' : age <= 3 * 3_600_000 ? 'stale' : 'dead'
}

export function ago(ms: number | undefined, now: number): string {
  if (!ms) return 'never'
  const m = Math.max(0, Math.round((now - ms) / 60_000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`
}

/** "How it was sent", as typed into Tally's Dispatched through; blank on many invoices. */
export const NOT_RECORDED = 'Not recorded'
export const viaOf = (inv: TallyInvoice): string => inv.dispatchedThrough?.trim() || NOT_RECORDED

/** Every piece of text on an invoice that the search box should match. */
export function invoiceSearchFields(inv: TallyInvoice): string[] {
  return [inv.party, inv.voucherNo, viaOf(inv), inv.dispatchDocNo ?? '', ...inv.items.flatMap(i => [i.name, i.description ?? ''])]
}

/** "15 Nos", "6 Nos" — whole numbers without a trailing .00. */
export function qtyLabel(i: TallyInvoiceItem): string {
  const n = Number.isInteger(i.qty) ? String(i.qty) : String(Math.round(i.qty * 100) / 100)
  return i.unit ? `${n} ${i.unit}` : n
}

export const totalQty = (inv: TallyInvoice): number => Math.round(inv.items.reduce((a, i) => a + i.qty, 0) * 100) / 100
