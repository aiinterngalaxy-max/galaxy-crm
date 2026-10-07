/**
 * The stock ledger in one place.
 *
 * Closing stock is derived, never typed: it is what opening plus everything
 * received minus everything that left adds up to. That sum is recomputed in
 * several places (Stock In / Stock Out, project material issue, curtain
 * dispatch, CSV import, the Elysia spreadsheet) and every one of them has to
 * use the same terms — a site that forgets one of them quietly resurrects
 * stock that already left the warehouse.
 *
 * `outwardQty` is stock dispatched to a client, as opposed to `issuedQty`
 * which is stock consumed internally (site installs, project material). Both
 * reduce closing; they are separate so the sheet can show where stock went.
 * It is optional because rows created before the column existed have no value
 * for it — treat a missing one as 0 everywhere.
 *
 * Opening/Imported/Issued/Outward are a DAILY register, not a lifetime
 * running total — see `rollLedgerForToday` below. Only three write-paths
 * (Stock In/Out, the Elysia/General Spreadsheet's Edit Sheet, and the Daily
 * Register's New Transaction) currently roll the ledger day-to-day; curtain
 * dispatch, project material issue, CSV/Sheet import and Recycle Bin
 * restore still treat these fields as an all-time running total, by design
 * (kept out of scope of the daily-rollover change to avoid touching flows
 * other teams depend on differently).
 */

export interface StockLedger {
  openingStock: number
  importedQty: number
  issuedQty: number
  outwardQty?: number
}

export function closingOf(l: StockLedger): number {
  return l.openingStock + l.importedQty - l.issuedQty - (l.outwardQty ?? 0)
}

/** Local YYYY-MM-DD. Not toISOString(), which would shift the date in IST. */
export function todayKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export interface DailyLedger extends StockLedger {
  /** Which day the current opening/imported/issued/outward figures belong to. */
  ledgerDate?: string
}

/**
 * Rolls a ledger forward to `today` (default: right now) if it is still
 * dated to an earlier day, matching how a paper/Excel daily register works:
 * yesterday's Closing becomes today's Opening, and Imported/Issued/Outward
 * reset to 0 so they only ever show TODAY's movement rather than a running
 * total since the item was first created.
 *
 * Returns the fields to merge into the stored item BEFORE applying whatever
 * new movement triggered the write — e.g. `{...rollLedgerForToday(cur),
 * importedQty: rolled.importedQty + qty}`. Returns `{}` (a true no-op, safe
 * to spread unconditionally) when the item is already dated to `today`, so
 * this can — and should — be called on every write without checking first.
 *
 * A missing `ledgerDate` (every row that existed before this concept did)
 * rolls exactly like a stale one: closingOf(l) is always the item's real,
 * correct current stock regardless of how it got there, so it is exactly
 * the right number to promote to Opening the first time a row is touched.
 */
export function rollLedgerForToday(l: DailyLedger, today: string = todayKey()): Partial<DailyLedger> & { closingStock?: number } {
  if (l.ledgerDate === today) return {}
  const opening = closingOf(l)
  return {
    openingStock: opening,
    importedQty: 0,
    issuedQty: 0,
    outwardQty: 0,
    closingStock: opening,
    ledgerDate: today,
  }
}

/**
 * What a stock movement was, in the words the warehouse uses.
 *
 * The stored `type` only says which way the ledger moved: `issue` out, `import`
 * in. That cannot tell a supplier's delivery from a customer's return, so
 * entries made through the register also carry `txnKind`, which can.
 *
 * This mapping lives here because it is read in two places — the register and
 * the transaction log — and a second copy would drift. It already did once:
 * the log called every `import` a return, so deliveries read as customers
 * sending goods back.
 */
export type TxnKind = 'sent' | 'returned' | 'received'

export const TXN_LABEL: Record<TxnKind, string> = {
  sent: 'Sent', returned: 'Returned', received: 'Received',
}

/**
 * Rows written before `txnKind` existed — Stock In/Out buttons, an Imported
 * cell edited on the sheet, a CSV merge — have only the ledger type. Those all
 * mean stock arrived or left, so they read as Received or Sent. Returns are
 * under-reported for that period, which is honest: nothing recorded them.
 */
export function txnKindOf(t: { txnKind?: string | null; type?: string | null }): TxnKind {
  if (t.txnKind === 'sent' || t.txnKind === 'returned' || t.txnKind === 'received') return t.txnKind
  return t.type === 'issue' ? 'sent' : 'received'
}

/** Sent takes stock away; returned and received both bring it back in. */
export function isOutwardKind(k: TxnKind): boolean {
  return k === 'sent'
}

/**
 * When stock last moved, shown before the item name in the stock table, the
 * Edit Sheet and the CSV export — alongside the item's own createdAt ("Added").
 *
 * Kept on the item doc (denormalized) rather than looked up from
 * stockTransactions, so the table and the export cost no extra reads. Every
 * write path that logs a stockTransactions row also spreads `movementStamp`
 * of the same direction into its inventory update, so the two never disagree:
 * an `import` stamps lastInAt, an `issue` (issued, outward, dispatched, sent
 * to a site) stamps lastOutAt.
 *
 * Rows that haven't moved since this existed simply have no value — shown as "—".
 */
export type MovementType = 'import' | 'issue'

export function movementStamp<T>(type: MovementType, now: T): { lastInAt: T } | { lastOutAt: T } {
  return type === 'import' ? { lastInAt: now } : { lastOutAt: now }
}

/** Firestore Timestamp, a pending write's null, a Date or an ISO string → Date. */
export function stockDate(v: unknown): Date | null {
  if (!v) return null
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v
  const ts = v as { toDate?: () => Date; seconds?: number }
  if (typeof ts.toDate === 'function') return ts.toDate()
  if (typeof ts.seconds === 'number') return new Date(ts.seconds * 1000)
  if (typeof v === 'string') {
    const d = new Date(v)
    return isNaN(d.getTime()) ? null : d
  }
  return null
}

/** "02 Oct 2026" — the same in the table and the CSV, and unambiguous in Excel
 *  (a bare 02/10/2026 reads as February in a US-locale Excel). "" when unknown. */
export function formatStockDate(v: unknown): string {
  const d = stockDate(v)
  if (!d) return ''
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${String(d.getDate()).padStart(2, '0')} ${months[d.getMonth()]} ${d.getFullYear()}`
}

/** The three date columns, in display order, for the table, the sheet and the CSV. */
export const STOCK_DATE_HEADERS = ['Date Added', 'Last In', 'Last Out'] as const

export function stockDatesOf(item: { createdAt?: unknown; lastInAt?: unknown; lastOutAt?: unknown }): [string, string, string] {
  return [formatStockDate(item.createdAt), formatStockDate(item.lastInAt), formatStockDate(item.lastOutAt)]
}

/**
 * movementStamp for an entry that carries its own date (the Daily Register's
 * date picker): an entry for today gets `now` (the server time); a back-dated
 * one gets midday of that day — and only if it is newer than what the item
 * already shows, so recording last Tuesday's delivery never hides yesterday's.
 */
export function datedMovementStamp<T>(
  type: MovementType,
  entryDate: string,
  item: { lastInAt?: unknown; lastOutAt?: unknown },
  now: T,
  today: string = todayKey(),
): { lastInAt: T | Date } | { lastOutAt: T | Date } | Record<string, never> {
  if (entryDate === today || !/^\d{4}-\d{2}-\d{2}$/.test(entryDate)) return movementStamp(type, now)
  const at = new Date(`${entryDate}T12:00:00`)
  const current = stockDate(type === 'import' ? item.lastInAt : item.lastOutAt)
  if (current && current >= at) return {}
  return movementStamp<T | Date>(type, at)
}
