import type { FedexInvoice } from './fedexInvoices'
import { invoiceKey } from './fedexInvoices'

/**
 * Reads a FedEx Billing Online invoice-list download (Excel or CSV) into invoices.
 *
 * Billing Online's columns are named on screen: Invoice number, Due date, Invoice date, Status,
 * Type, Original amount, Current balance, Payment status. The header row is found by those names,
 * not by position, so a different column order or a few extra columns still read. No AI.
 * Whatever is read is shown to a person before anything is saved.
 */
export type ParsedInvoice = Omit<FedexInvoice, 'source' | 'updatedAtMs' | 'updatedBy' | 'updatedByName'>

export interface InvoiceRead {
  invoices: ParsedInvoice[]
  /** Rows that had an invoice number but no amount or balance, so they were left out. */
  skipped: number
  /** True when no header row with an invoice number and an amount or balance was found. */
  headerFound: boolean
  sheetName: string
}

type Cell = unknown
const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const clean = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim()

const H = {
  number: /^(invoice|inv) (no|number|num|nbr)$|^invoice$|^invoice id$/,
  invoiceDate: /^(invoice|inv) date$/,
  dueDate: /^due date$|^payment due date$/,
  amount: /^(original|invoice|total|invoiced) (amount|amt|value)$|^amount$/,
  balance: /^(current|outstanding|open|remaining) (balance|amount)$|^balance$|^outstanding$/,
  status: /^status$|^invoice status$/,
  payment: /^payment status$/,
  type: /^(invoice )?type$|^document type$/,
}

interface Cols { number: number; invoiceDate: number; dueDate: number; amount: number; balance: number; status: number; payment: number; type: number }

function detectHeader(row: Cell[]): Cols | null {
  const cols: Cols = { number: -1, invoiceDate: -1, dueDate: -1, amount: -1, balance: -1, status: -1, payment: -1, type: -1 }
  row.forEach((cell, c) => {
    if (typeof cell !== 'string') return
    // "Original amount (INR)" is the same column as "Original amount".
    const h = norm(cell).replace(/\binr\b/g, '').replace(/\s+/g, ' ').trim()
    if (!h) return
    for (const key of Object.keys(H) as (keyof typeof H)[]) {
      if (cols[key] < 0 && H[key].test(h)) { cols[key] = c; break }
    }
  })
  if (cols.number < 0 || (cols.amount < 0 && cols.balance < 0)) return null
  return cols
}

/** An amount as a number: commas, a currency sign or "INR", and (1,234.50) for negative are all accepted. */
export function amountOf(v: Cell): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  let s = String(v ?? '').trim()
  if (!s) return null
  const negative = /^\(.*\)$/.test(s) || /^-/.test(s) || /\bCR\b/i.test(s)
  s = s.replace(/[^0-9.]/g, '')
  if (!/^\d+(\.\d+)?$/.test(s)) return null
  const n = Number(s)
  return negative ? -n : n
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const iso = (y: number, m: number, d: number) =>
  y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31
    ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : undefined

/**
 * A date as YYYY-MM-DD. Billing Online shows dates month first (11/16/2026), so "a/b/yyyy" is read
 * as month/day, unless the first number is above 12, which can only be a day. Excel's own dates
 * (a serial number) and "16-Nov-2026" and "2026-11-16" are read too. Anything else is left out
 * rather than guessed.
 */
export function dateOf(v: Cell): string | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 20000 && v < 80000) {
    const d = new Date(Math.round((v - 25569) * 86400000))
    return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
  }
  const s = clean(v)
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (m) return iso(+m[1], +m[2], +m[3])
  m = s.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})/)
  if (m) {
    const a = +m[1], b = +m[2]
    return a > 12 ? iso(+m[3], b, a) : iso(+m[3], a, b)
  }
  m = s.match(/^(\d{1,2})[- ]([A-Za-z]{3})[a-z]*[- ,]+(\d{4})/)
  if (m) {
    const mi = MONTHS.indexOf(m[2].toLowerCase())
    return mi >= 0 ? iso(+m[3], mi + 1, +m[1]) : undefined
  }
  return undefined
}

/** The invoices in a sheet's rows. Exported for tests. */
export function readInvoiceRows(rows: Cell[][]): Omit<InvoiceRead, 'sheetName'> {
  let cols: Cols | null = null
  const byKey = new Map<string, ParsedInvoice>()
  let skipped = 0
  for (const row of rows) {
    const header = detectHeader(row)
    if (header) { cols = header; continue }
    if (!cols) continue
    const invoiceNumber = clean(row[cols.number])
    if (!/\d/.test(invoiceNumber)) continue
    const typeText = cols.type >= 0 ? clean(row[cols.type]) : ''
    const kind: 'invoice' | 'credit' = /credit/i.test(typeText) ? 'credit' : 'invoice'
    let amount = cols.amount >= 0 ? amountOf(row[cols.amount]) : null
    let balance = cols.balance >= 0 ? amountOf(row[cols.balance]) : null
    if (amount === null && balance === null) { skipped++; continue }
    if (amount === null) amount = balance
    if (balance === null) balance = amount
    // A credit note is an amount in our favour, so it counts as negative even when written without a sign.
    if (kind === 'credit') {
      if (amount !== null && amount > 0) amount = -amount
      if (balance !== null && balance > 0) balance = -balance
    }
    const statusText = [cols.status >= 0 ? clean(row[cols.status]) : '', cols.payment >= 0 ? clean(row[cols.payment]) : '']
      .filter(Boolean).join(' · ')
    const id = invoiceKey(invoiceNumber)
    const parsed: ParsedInvoice = {
      id, invoiceNumber, kind, statusText, currency: 'INR',
      amount: amount as number, balance: balance as number,
      ...(cols.invoiceDate >= 0 && dateOf(row[cols.invoiceDate]) ? { invoiceDate: dateOf(row[cols.invoiceDate]) } : {}),
      ...(cols.dueDate >= 0 && dateOf(row[cols.dueDate]) ? { dueDate: dateOf(row[cols.dueDate]) } : {}),
    }
    byKey.set(id, parsed) // the same invoice twice in one file: the later row wins
  }
  return { invoices: [...byKey.values()], skipped, headerFound: !!cols }
}

/** Reads the first sheet of the file that has invoices. Throws a plain message when the file cannot be read. */
export async function parseInvoiceFile(buf: ArrayBuffer): Promise<InvoiceRead> {
  const XLSX = await import('xlsx')
  let wb: import('xlsx').WorkBook
  try {
    wb = XLSX.read(buf, { type: 'array' })
  } catch {
    throw new Error('Could not read this file. Download the invoice list from Billing Online as Excel (.xlsx) or CSV.')
  }
  let fallback: InvoiceRead | null = null
  for (const name of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json<Cell[]>(wb.Sheets[name], { header: 1, defval: '', blankrows: false })
    const read = { ...readInvoiceRows(rows), sheetName: name }
    if (read.invoices.length) return read
    fallback ??= read
  }
  return fallback ?? { invoices: [], skipped: 0, headerFound: false, sheetName: '' }
}
