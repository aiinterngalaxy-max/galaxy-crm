import { openQty, type OrderLine } from './shipments'

/**
 * Delivery challans made in the CRM (collection `challans`). A challan is the document that goes out with the goods:
 * client, products and quantities, and how it was sent. No prices. Nothing here is written to Tally.
 *
 * draft     freely editable, changes nothing
 * issued    the dispatch: order lines get their Delivered count raised and stock is deducted (see challanStore.ts)
 * cancelled an issued challan that was reversed
 */
export type ChallanStatus = 'draft' | 'issued' | 'cancelled'

/** Who may make and edit drafts (everyone who can open Accounts → Tally). */
export const CHALLAN_EDITORS = ['super_admin', 'management', 'dept_head', 'accounts'] as const
/** Who may issue and cancel: exactly the roles that can also write order lines and stock (firestore.rules). */
export const CHALLAN_ISSUERS = ['super_admin', 'management', 'dept_head'] as const

export const canEditChallans = (role: string | null | undefined) => !!role && (CHALLAN_EDITORS as readonly string[]).includes(role)
export const canIssueChallans = (role: string | null | undefined) => !!role && (CHALLAN_ISSUERS as readonly string[]).includes(role)

export interface ChallanLine {
  /** Local row key, stable while editing. */
  key: string
  name: string
  /** The variant line shown in italics under the name, e.g. "Rose Gold" or "6 Modul". */
  description?: string
  qty: number
  unit: string
  /** Set when the line comes from a project order line. */
  projectId?: string
  orderItemId?: string
  /** A product that is not on the order. */
  extra?: boolean
}

/** What issuing did to each order line, so cancelling can undo exactly that. */
export interface AppliedLine {
  projectId: string
  orderItemId: string
  itemId?: string
  itemCode?: string
  itemName?: string
  qty: number
  /** Stock lives in the SO sheet, so inventory was not touched. */
  sheet: boolean
  /** Issued without enough recorded stock ("Issue anyway"): inventory was not touched, so cancelling returns none. */
  stockSkipped?: boolean
}

/**
 * How a challan was made. 'so': from a client's open order lines (issuing marks them delivered and takes stock out).
 * 'new': written by hand with no order behind it (issuing only numbers it; no order line or stock is touched).
 */
export type ChallanSource = 'so' | 'new'

export interface Challan {
  id: string
  status: ChallanStatus
  source?: ChallanSource
  /** CH-0001. Handed out when the challan is issued, so drafts never burn a number. */
  number?: string
  seq?: number
  date: string
  customerId?: string
  customerName: string
  customerAddress?: string
  projectId?: string
  projectCode?: string
  projectTitle?: string
  deliveryNote?: string
  dispatchDocNo?: string
  dispatchedThrough?: string
  destination?: string
  remarks?: string
  lines: ChallanLine[]
  totalQty: number
  applied?: AppliedLine[]
  createdBy?: string
  createdByName?: string
  cancelReason?: string
  /** Firestore timestamps; kept loose so the pure code needs no firebase import. */
  createdAt?: unknown
  issuedAt?: unknown
  cancelledAt?: unknown
}

/** Challans saved before 'source' existed count as from the order when they point at one. */
export function challanSource(c: Pick<Challan, 'source' | 'projectId' | 'lines'>): ChallanSource {
  if (c.source) return c.source
  return c.projectId || c.lines.some(l => l.orderItemId) ? 'so' : 'new'
}

export const challanNumber = (seq: number) => `CH-${String(seq).padStart(4, '0')}`

/** Local YYYY-MM-DD (not toISOString, which shifts the date in IST). */
export function todayISO(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** 2026-12-05 -> 5-Dec-26, the way the Tally invoice prints it. */
export function printDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  return m ? `${Number(m[3])}-${MONTHS[Number(m[2]) - 1]}-${m[1].slice(2)}` : iso
}

/** 6 + "Nos" -> "6.00 Nos." */
export function qtyLabel(qty: number, unit: string): string {
  return `${qty.toFixed(2)} ${(unit || 'Nos').replace(/\.$/, '')}.`
}

export const totalQty = (lines: Pick<ChallanLine, 'qty'>[]) =>
  Math.round(lines.reduce((t, l) => t + (Number.isFinite(l.qty) ? l.qty : 0), 0) * 100) / 100

const lineKey = (o: { projectId?: string; orderItemId?: string }) => `${o.projectId}/${o.orderItemId}`

/** The order lines of one project with something left to send, as challan lines (quantity = what is open). */
export function linesFromOrder(orderLines: OrderLine[], projectId: string): ChallanLine[] {
  return orderLines
    .filter(l => l.projectId === projectId && openQty(l) > 0)
    .map(l => ({ key: l.orderItemId, name: l.name, qty: openQty(l), unit: 'Nos', projectId: l.projectId, orderItemId: l.orderItemId }))
}

/** A challan line for an order line the person adds by hand. */
export const lineFromOrderLine = (l: OrderLine): ChallanLine =>
  ({ key: l.orderItemId, name: l.name, qty: Math.max(1, openQty(l)), unit: 'Nos', projectId: l.projectId, orderItemId: l.orderItemId })

/** Total quantity per order line (the same line may appear twice in one challan). */
export function groupByOrderLine(lines: ChallanLine[]): { projectId: string; orderItemId: string; qty: number; name: string }[] {
  const out = new Map<string, { projectId: string; orderItemId: string; qty: number; name: string }>()
  for (const l of lines) {
    if (!l.projectId || !l.orderItemId) continue
    const k = lineKey(l)
    const cur = out.get(k)
    if (cur) cur.qty += l.qty
    else out.set(k, { projectId: l.projectId, orderItemId: l.orderItemId, qty: l.qty, name: l.name })
  }
  return [...out.values()]
}

/**
 * For each order-linked line: how much is open, how much of this challan goes beyond it (shown as "+N beyond the
 * order") and how much of the open quantity this challan leaves out (shown as "−N below the order").
 */
export function overOrder(lines: ChallanLine[], orderLines: OrderLine[]): Map<string, { open: number; extra: number; short: number }> {
  const open = new Map(orderLines.map(o => [lineKey(o), openQty(o)]))
  const out = new Map<string, { open: number; extra: number; short: number }>()
  const round = (n: number) => Math.round(n * 100) / 100
  for (const g of groupByOrderLine(lines)) {
    const o = open.get(lineKey(g))
    if (o !== undefined) out.set(lineKey(g), { open: o, extra: round(Math.max(0, g.qty - o)), short: round(Math.max(0, o - g.qty)) })
  }
  return out
}

/** What is wrong with these lines, in words, or '' when they can be saved. */
export function lineProblem(lines: ChallanLine[]): string {
  if (lines.length === 0) return 'Add at least one product.'
  for (const l of lines) {
    if (!l.name.trim()) return 'Every line needs a product name.'
    if (!Number.isFinite(l.qty) || l.qty <= 0) return `Enter a quantity above 0 for ${l.name.trim() || 'every line'}.`
    // Order lines move stock in whole units, like the Dispatch button in Materials & Delivery.
    if (l.orderItemId && !Number.isInteger(l.qty)) return `${l.name.trim()}: order lines are sent in whole units.`
  }
  return ''
}

/** Firestore refuses undefined values; drop them. */
export function compact<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T
}

export const cleanLine = (l: ChallanLine): ChallanLine => compact({
  key: l.key,
  name: l.name.trim(),
  description: l.description?.trim() || undefined,
  qty: Math.round(l.qty * 100) / 100,
  unit: (l.unit || 'Nos').trim(),
  projectId: l.projectId,
  orderItemId: l.orderItemId,
  extra: l.extra || undefined,
})

export const challanSearchFields = (c: Challan): string[] =>
  [c.number ?? 'draft', c.customerName, c.projectCode ?? '', c.dispatchedThrough ?? '', c.remarks ?? '', ...c.lines.map(l => `${l.name} ${l.description ?? ''}`)]

export interface CustomerOption { id: string; name: string; address?: string }

/** The clients that match what was typed: names starting with it first, then names containing it. */
export function filterClients(list: CustomerOption[], text: string, limit = 60): CustomerOption[] {
  const q = text.trim().toLowerCase()
  if (!q) return list.slice(0, limit)
  const starts: CustomerOption[] = []
  const has: CustomerOption[] = []
  for (const c of list) {
    const n = c.name.toLowerCase()
    if (n.startsWith(q)) starts.push(c)
    else if (n.includes(q)) has.push(c)
  }
  return [...starts, ...has].slice(0, limit)
}

/** The quantity after pressing − or +. Never goes below 1 with the buttons; type a smaller number if you need one. */
export function stepQty(qty: number, dir: 1 | -1): number {
  const q = Number.isFinite(qty) ? qty : 0
  if (dir === 1) return Math.round((q + 1) * 100) / 100
  return q > 1 ? Math.max(1, Math.round((q - 1) * 100) / 100) : q
}
