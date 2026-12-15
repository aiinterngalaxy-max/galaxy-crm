/**
 * FedEx billing invoices: what is stored, and how an invoice's state and the account totals are
 * worked out. One Firestore document per invoice in `fedexInvoices`, keyed by `invoiceKey`.
 *
 * Nothing here reads FedEx or Firestore. Invoices arrive by an uploaded Billing Online download
 * (see fedexInvoiceParse.ts); later sources, such as FedEx's payment emails, can write the same
 * documents because the key is the invoice number with its punctuation removed.
 */
export interface FedexInvoice {
  /** Document id: the invoice number without dashes or spaces ("2-737-54920" and "273754920" are one invoice). */
  id: string
  /** The invoice number as FedEx shows it. */
  invoiceNumber: string
  /** YYYY-MM-DD. Missing when the file had no readable date. */
  invoiceDate?: string
  dueDate?: string
  /** Credit notes are negative. */
  amount: number
  /** What is still to pay on it. Negative for a credit note not yet used. */
  balance: number
  kind: 'invoice' | 'credit'
  /** FedEx's own status words (Open, Past Due, Paid ...), kept as written. */
  statusText: string
  currency: 'INR'
  /** Where it came from: an uploaded download, or a FedEx billing email read by the mailbox script. */
  source: 'upload' | 'email'
  /** The date (YYYY-MM-DD) the balance is true for: a FedEx statement's date, or the invoice date for a new invoice. */
  balanceAsOf?: string
  /** The date of the FedEx statement or reminder letter that set this balance; absent when only an invoice email or an upload did. */
  statementAsOf?: string
  /** True when the due date was worked out as invoice date + 15 days because no document gave one. */
  dueDateDerived?: boolean
  updatedAtMs: number
  updatedBy: string
  updatedByName: string
}

export type InvoiceState = 'paid' | 'past_due' | 'open'

/** The invoice number with everything but letters and digits removed. */
export function invoiceKey(invoiceNumber: string): string {
  return String(invoiceNumber ?? '').replace(/[^0-9A-Za-z]/g, '')
}

const round2 = (n: number) => Math.round(n * 100) / 100

/**
 * Paid, past due or open, as of `today` (YYYY-MM-DD). FedEx's own wording wins when it is clear;
 * otherwise a balance of nothing means paid and a due date already gone means past due.
 * A credit note is never "paid" or "past due": it is an amount in our favour.
 */
export function invoiceState(inv: Pick<FedexInvoice, 'balance' | 'dueDate' | 'statusText' | 'kind'>, today: string): InvoiceState {
  if (inv.kind === 'credit') return 'open'
  const text = (inv.statusText || '').toLowerCase()
  if (inv.balance <= 0) return 'paid'
  if (/\bpaid\b|\bclosed\b|\bsettled\b/.test(text) && !/partial|unpaid/.test(text)) return 'paid'
  if (/past due|overdue/.test(text)) return 'past_due'
  if (inv.dueDate && inv.dueDate < today) return 'past_due'
  return 'open'
}

export interface BillingTotals {
  /** Everything still to pay, credit notes taken off. */
  balance: number
  /** The part of it that is past due. */
  pastDue: number
  openCount: number
  pastDueCount: number
}

export function billingTotals(list: Array<Pick<FedexInvoice, 'balance' | 'dueDate' | 'statusText' | 'kind'>>, today: string): BillingTotals {
  let balance = 0
  let pastDue = 0
  let openCount = 0
  let pastDueCount = 0
  for (const inv of list) {
    const state = invoiceState(inv, today)
    if (state === 'paid') continue
    balance += inv.balance
    if (inv.kind === 'credit') continue
    openCount++
    if (state === 'past_due') { pastDue += inv.balance; pastDueCount++ }
  }
  return { balance: round2(balance), pastDue: round2(pastDue), openCount, pastDueCount }
}

/** The date (YYYY-MM-DD) of the newest FedEx statement or reminder letter read so far; empty when there is none. */
export function latestStatementDate(list: Array<Pick<FedexInvoice, 'statementAsOf'>>): string {
  return list.reduce((m, i) => (i.statementAsOf && i.statementAsOf > m ? i.statementAsOf : m), '')
}

/**
 * What an invoice known only from the charge download still owes, worked out from the newest statement.
 * A statement lists every invoice that is still open, so an invoice dated on or before it that is not
 * listed has been paid (0), and one dated after it is still open for its full amount. Undefined when
 * there is no statement yet, or the invoice has no date or amount to go on.
 */
export function inferBalance(inv: { invoiceDate?: string; amount?: number }, statementDate: string): number | undefined {
  if (!statementDate || !inv.invoiceDate || inv.amount === undefined) return undefined
  return inv.invoiceDate <= statementDate ? 0 : inv.amount
}

/** Newest invoice first; ones without a date last. */
export function sortInvoices(list: FedexInvoice[]): FedexInvoice[] {
  return [...list].sort((a, b) => (b.invoiceDate ?? '').localeCompare(a.invoiceDate ?? '') || b.invoiceNumber.localeCompare(a.invoiceNumber))
}

/** "1,234.50" for an Indian rupee amount; negative amounts keep their minus. */
export function inr(n: number): string {
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}
