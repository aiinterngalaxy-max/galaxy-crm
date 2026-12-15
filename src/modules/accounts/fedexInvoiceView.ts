import type { FedexInvoice } from './fedexInvoices'
import { inferBalance, invoiceKey, latestStatementDate } from './fedexInvoices'
import type { FedexCharge, ParsedCharge } from './fedexCharges'

/**
 * The Billing tab lists invoices, with each invoice's tracking numbers under it. An invoice can be
 * known from the invoice-list download (status and balance), from the charge download (its
 * tracking numbers and what FedEx billed on each), or both; this puts them side by side by invoice
 * number. Nothing here reads Firestore.
 */
export type ChargeLike = FedexCharge | ParsedCharge

export interface InvoiceRow {
  /** The invoice number without dashes. */
  id: string
  invoiceNumber: string
  invoiceDate?: string
  dueDate?: string
  /** What FedEx billed on the invoice, when either download says so. */
  amount?: number
  /** The saved tracking numbers' totals added up. */
  chargesTotal: number
  /** Tracking numbers on this invoice, by tracking number. */
  shipments: ChargeLike[]
  /** From the invoice-list download: status and what is still to pay. Missing when only charges are known. */
  list?: FedexInvoice
  /** False when the saved tracking numbers do not add up to the invoice amount, i.e. some are missing. */
  complete: boolean
  /** For an invoice known only from the charge download: what it owes, worked out from the newest statement (see inferBalance). */
  inferredBalance?: number
  /** The date of the statement that worked it out. */
  inferredFrom?: string
}

const round2 = (n: number) => Math.round(n * 100) / 100

export function buildInvoiceRows(invoices: FedexInvoice[], charges: ChargeLike[]): InvoiceRow[] {
  const rows = new Map<string, InvoiceRow>()
  const get = (id: string, number: string): InvoiceRow => {
    let r = rows.get(id)
    if (!r) { r = { id, invoiceNumber: number, chargesTotal: 0, shipments: [], complete: true }; rows.set(id, r) }
    return r
  }
  const printed = new Map<string, number>() // the invoice amount printed on the charge rows
  for (const c of charges) {
    const r = get(c.invoiceId, c.invoiceNumber)
    r.shipments.push(c)
    r.chargesTotal = round2(r.chargesTotal + c.total)
    r.invoiceDate ??= c.invoiceDate
    r.dueDate ??= c.dueDate
    if (c.invoiceTotal !== undefined) printed.set(c.invoiceId, c.invoiceTotal)
  }
  for (const inv of invoices) {
    const r = get(inv.id, inv.invoiceNumber)
    r.list = inv
    r.invoiceNumber = inv.invoiceNumber
    r.invoiceDate = inv.invoiceDate ?? r.invoiceDate
    r.dueDate = inv.dueDate ?? r.dueDate
  }
  const statement = latestStatementDate(invoices)
  for (const r of rows.values()) {
    r.amount = r.list?.amount ?? printed.get(r.id) ?? (r.shipments.length ? r.chargesTotal : undefined)
    if (!r.list) {
      const owed = inferBalance({ invoiceDate: r.invoiceDate, amount: r.amount }, statement)
      if (owed !== undefined) { r.inferredBalance = owed; r.inferredFrom = statement }
    }
    r.shipments.sort((a, b) => a.trackingNumber.localeCompare(b.trackingNumber))
    const total = printed.get(r.id)
    r.complete = total === undefined || Math.abs(r.chargesTotal - total) <= 0.05
  }
  return [...rows.values()].sort((a, b) =>
    (b.invoiceDate ?? '').localeCompare(a.invoiceDate ?? '') || b.id.localeCompare(a.id))
}

export interface InvoiceMatch {
  row: InvoiceRow
  /** True when the search matched one of the invoice's tracking numbers, so the invoice should open. */
  byTracking: boolean
}

/** Invoices matching a search typed as an invoice number (dashes optional) or a tracking number. */
export function searchInvoices(rows: InvoiceRow[], query: string): InvoiceMatch[] {
  const text = query.replace(/\s+/g, '').toLowerCase()
  if (!text) return rows.map(row => ({ row, byTracking: false }))
  const key = invoiceKey(text).toLowerCase()
  const out: InvoiceMatch[] = []
  for (const row of rows) {
    const byInvoice = (key !== '' && row.id.toLowerCase().includes(key)) || row.invoiceNumber.toLowerCase().includes(text)
    const byTracking = row.shipments.some(s => s.trackingNumber.includes(text))
    if (byInvoice || byTracking) out.push({ row, byTracking: byTracking && !byInvoice })
  }
  return out
}

/** The worked-out invoices in the shape `billingTotals` takes, so they count towards the balance and what is past due. */
export function inferredForTotals(rows: InvoiceRow[]): Array<{ balance: number; dueDate?: string; statusText: string; kind: 'invoice' }> {
  const out: Array<{ balance: number; dueDate?: string; statusText: string; kind: 'invoice' }> = []
  for (const r of rows) {
    if (r.inferredBalance !== undefined) out.push({ balance: r.inferredBalance, dueDate: r.dueDate, statusText: '', kind: 'invoice' })
  }
  return out
}
