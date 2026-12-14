import { amountOf, dateOf } from './fedexInvoiceParse'
import { invoiceKey } from './fedexInvoices'
import type { FedexChargeLine, ParsedCharge } from './fedexCharges'

/**
 * Reads a FedEx Billing Online charge download (Excel or CSV): one row per tracking number, with the
 * invoice it is on and FedEx's charge lines for it (Transportation Charge, Discount, Fuel Surcharge,
 * the taxes ...). The header row is found by its column names, not by position. No AI.
 *
 * A shipment with several packages has one row per package; the money is on the first row and the
 * other rows have none, so rows without a total are not shipments of their own. Sender and
 * recipient columns are never read.
 */
export interface ChargeRead {
  charges: ParsedCharge[]
  /** Rows with a tracking number but no total (a shipment's extra packages), merged into their shipment. */
  extraRows: number
  /** True when a header row with a tracking number, an invoice number and a total was found. */
  headerFound: boolean
  sheetName: string
}

type Cell = unknown
const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const clean = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim()

interface Cols {
  awb: number; invoice: number; invoiceDate: number; dueDate: number; currency: number
  invoiceTotal: number; total: number; service: number; pieces: number; weight: number
  weightUnit: number; origin: number; destination: number
  labels: number[]; amounts: number[]
}

const SINGLE: Record<string, keyof Omit<Cols, 'labels' | 'amounts'>> = {
  'air waybill number': 'awb',
  'fedex invoice number': 'invoice',
  'invoice date': 'invoiceDate',
  'due date': 'dueDate',
  'bill to currency': 'currency',
  'original amount due': 'invoiceTotal',
  'air waybill total amount': 'total',
  'svcpkg label': 'service',
  'pieces': 'pieces',
  'actual weight': 'weight',
  'actual weight units': 'weightUnit',
  'origin station': 'origin',
  'destination station': 'destination',
}

function detectHeader(row: Cell[]): Cols | null {
  const cols: Cols = {
    awb: -1, invoice: -1, invoiceDate: -1, dueDate: -1, currency: -1, invoiceTotal: -1, total: -1,
    service: -1, pieces: -1, weight: -1, weightUnit: -1, origin: -1, destination: -1, labels: [], amounts: [],
  }
  row.forEach((cell, c) => {
    if (typeof cell !== 'string') return
    const h = norm(cell)
    if (h === 'air waybill charge label') { cols.labels.push(c); return }
    if (h === 'air waybill charge amount') { cols.amounts.push(c); return }
    const key = SINGLE[h]
    if (key && cols[key] < 0) cols[key] = c
  })
  if (cols.awb < 0 || cols.invoice < 0 || cols.total < 0) return null
  return cols
}

/** A tracking number: digits only, whether the cell holds a number or text. */
function trackingOf(v: Cell): string {
  const s = typeof v === 'number' ? String(Math.round(v)) : clean(v)
  const digits = s.replace(/\s+/g, '')
  return /^\d{8,}$/.test(digits) ? digits : ''
}

/** The shipments in a sheet's rows. Exported for tests. */
export function readChargeRows(rows: Cell[][]): Omit<ChargeRead, 'sheetName'> {
  let cols: Cols | null = null
  const byAwb = new Map<string, ParsedCharge>()
  let extraRows = 0
  for (const row of rows) {
    const header = detectHeader(row)
    if (header) { cols = header; continue }
    if (!cols) continue
    const awb = trackingOf(row[cols.awb])
    if (!awb) continue
    const total = amountOf(row[cols.total])
    if (total === null) { extraRows++; continue }

    const lines: FedexChargeLine[] = []
    cols.labels.forEach((lc, i) => {
      const label = clean(row[lc])
      const amount = cols!.amounts[i] !== undefined ? amountOf(row[cols!.amounts[i]]) : null
      if (label && amount !== null) lines.push({ label, amount })
    })

    const invoiceNumber = clean(row[cols.invoice])
    const invoiceDate = cols.invoiceDate >= 0 ? dateOf(row[cols.invoiceDate]) : undefined
    const dueDate = cols.dueDate >= 0 ? dateOf(row[cols.dueDate]) : undefined
    const invoiceTotal = cols.invoiceTotal >= 0 ? amountOf(row[cols.invoiceTotal]) : null
    const service = cols.service >= 0 ? clean(row[cols.service]) : ''
    const pieces = cols.pieces >= 0 ? amountOf(row[cols.pieces]) : null
    const weight = cols.weight >= 0 ? amountOf(row[cols.weight]) : null
    const weightUnit = cols.weightUnit >= 0 ? clean(row[cols.weightUnit]) : ''
    const origin = cols.origin >= 0 ? clean(row[cols.origin]) : ''
    const destination = cols.destination >= 0 ? clean(row[cols.destination]) : ''
    const currency = cols.currency >= 0 ? clean(row[cols.currency]) : ''

    byAwb.set(awb, { // the same tracking number twice in one file: the later row wins
      id: awb, trackingNumber: awb,
      invoiceId: invoiceKey(invoiceNumber), invoiceNumber,
      currency: currency || 'INR',
      lines, total,
      ...(invoiceDate ? { invoiceDate } : {}),
      ...(dueDate ? { dueDate } : {}),
      ...(service ? { service } : {}),
      ...(pieces !== null ? { pieces } : {}),
      ...(weight !== null ? { weight } : {}),
      ...(weightUnit ? { weightUnit } : {}),
      ...(origin ? { origin } : {}),
      ...(destination ? { destination } : {}),
      ...(invoiceTotal !== null ? { invoiceTotal } : {}),
    })
  }
  return { charges: [...byAwb.values()].filter(c => c.invoiceId), extraRows, headerFound: !!cols }
}

/**
 * Reads the first sheet of the file that is a charge download. Returns null when no sheet is one, so
 * the caller can try the invoice-list reader. Throws a plain message when the file cannot be opened.
 */
export async function parseChargeFile(buf: ArrayBuffer): Promise<ChargeRead | null> {
  const XLSX = await import('xlsx')
  let wb: import('xlsx').WorkBook
  try {
    wb = XLSX.read(buf, { type: 'array' })
  } catch {
    throw new Error('Could not read this file. Download it from Billing Online as Excel (.xlsx) or CSV.')
  }
  for (const name of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json<Cell[]>(wb.Sheets[name], { header: 1, defval: '', blankrows: false })
    const read = readChargeRows(rows)
    if (read.headerFound) return { ...read, sheetName: name }
  }
  return null
}
