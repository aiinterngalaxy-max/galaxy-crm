/**
 * Reads a quotation / SO spreadsheet (Google Sheet exported as .xlsx, or an
 * uploaded Excel file) into the same QuotationItem shape the PDF extractor
 * produces, so Materials & Delivery can reuse its existing resolution logic.
 *
 * No AI involved — it finds the header row by column-name keywords on every tab,
 * so it keeps working as rows are added/removed in the sheet.
 */
import * as XLSX from 'xlsx'
import type { QuotationItem } from './quotationPdfExtraction'

export interface SheetQuotationItem extends QuotationItem {
  /** The part-code column value, if the sheet has one separate from the name. */
  altLabel: string
}

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

const COL_PATTERNS: Record<string, RegExp> = {
  code:   /^(part code|item code|product code|model|model no|sku|code|part no|part number)$/,
  name:   /^(description|panel|item|item name|product|product name|particulars|name|details|item description)$/,
  qty:    /^(qty|quantity|nos|no of units|units|ordered|ordered qty)$/,
  rate:   /^(rate|price|unit price|unit rate|mrp|unit cost|rate inr|price inr|rate after discount|discounted rate|net rate|offer rate)$/,
  amount: /^(amount|total|line total|total amount|amount inr|value)$/,
  room:   /^(room|area|location|zone|space)$/,
  status: /^(status|delivery status|delivered|delivery)$/,
}

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  const s = String(v ?? '').replace(/[₹,\s]/g, '').replace(/^rs\.?/i, '')
  if (!s) return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

const SKIP_NAME = /^(total|sub ?total|grand total|gst|igst|cgst|sgst|tax|discount|round off|net)\b/i

// Service / charge lines are not products and must never reach Materials & Delivery
// (e.g. "Installation & Setup Charges", "Installation Instruction & Setup Charges").
// Matched anywhere in the item name or part code.
const SKIP_SERVICE = /\b(installation|setup|set up|charges?|instructions?|labou?r|service)\b/i

export function parseSoWorkbook(buf: ArrayBuffer): SheetQuotationItem[] {
  const wb = XLSX.read(buf, { type: 'array' })
  const out: SheetQuotationItem[] = []

  wb.SheetNames.forEach((sheetName, sIdx) => {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheetName], { header: 1, defval: '', blankrows: false })

    const detectHeader = (row: unknown[]): Record<string, number> | null => {
      const found: Record<string, number> = {}
      row.forEach((cell, c) => {
        const h = norm(cell)
        if (!h || typeof cell !== 'string') return
        for (const [key, re] of Object.entries(COL_PATTERNS)) {
          if (re.test(h) && found[key] === undefined) found[key] = c
        }
      })
      return found.qty !== undefined && (found.code !== undefined || found.name !== undefined) ? found : null
    }

    // A sheet can hold several tables (e.g. "Smart Locks", "Lights"), each with its
    // own header row, so the header is re-detected on every row, not just once.
    let cols: Record<string, number> | null = null
    let currentRoom = ''
    for (let r = 0; r < rows.length; r++) {
      const hdr = detectHeader(rows[r])
      if (hdr) { cols = hdr; continue }
      if (!cols) continue
      const cols_ = cols
      const row = rows[r]
      const cell = (k: string) => (cols_[k] === undefined ? '' : String(row[cols_[k]] ?? '').trim())
      const code = cell('code')
      const name = cell('name')
      const qty = cols_.qty === undefined ? null : num(row[cols_.qty])

      // A row with text but no qty/rate/amount is a room/section heading — remember it.
      if (!qty && (code || name) && num(row[cols_.rate ?? -1]) == null && num(row[cols_.amount ?? -1]) == null && cols_.room === undefined) {
        currentRoom = name || code
        continue
      }
      if (!qty || qty <= 0) continue
      const label = name || code
      if (!label || SKIP_NAME.test(label)) continue
      if (SKIP_SERVICE.test(label) || SKIP_SERVICE.test(code)) continue

      const statusRaw = cell('status').toLowerCase()
      const status: QuotationItem['status'] =
        /^(delivered|done|yes|y|✓)$/.test(statusRaw) ? 'delivered' : /^(pending|no|n)$/.test(statusRaw) ? 'pending' : ''

      out.push({
        id: `sheet-${sIdx}-${r}`,
        room: cell('room') || currentRoom,
        category: 'Other',
        label,
        altLabel: code && code !== label ? code : '',
        description: '',
        quantity: qty,
        width: null, height: null, length: null,
        unitPrice: cols_.rate === undefined ? null : num(row[cols_.rate]),
        amount: cols_.amount === undefined ? null : num(row[cols_.amount]),
        discount: null, tax: null,
        status,
        sourcePage: sIdx + 1,
      })
    }
  })
  return out
}

export interface SoTotals {
  /** Grand total of the quotation. */
  total: number
  /** Balance / pending / due amount if the sheet states one (0 when fully paid), else null. */
  pending: number | null
  /** "Total received" / amount paid so far, if the sheet states one, else null. */
  received: number | null
}

const RECEIVED_LABEL = /(total received|amount received|received amt|received amount|total paid|amount paid|payments? received)/
const ZEROISH = (c: unknown) => c === 0 || (typeof c === 'string' && /^[\s\-–—₹0.,]*$/.test(c) && /[-–—0]/.test(c))

const TOTAL_RANK: [RegExp, number][] = [
  [/total receivable/, 5],
  [/grand total/, 4],
  [/(total payable|net payable|net total|total amount|total with gst|total incl|total inc)/, 3],
  [/^total$/, 2],
  [/^sub ?total$/, 1],
]

/** Finds the grand total and balance/pending rows anywhere in the workbook. */
export function parseSoTotals(buf: ArrayBuffer, items: SheetQuotationItem[]): SoTotals {
  const wb = XLSX.read(buf, { type: 'array' })
  let total = 0, totalRank = 0
  let pending: number | null = null
  let received: number | null = null
  for (const name of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, defval: '', blankrows: false })
    for (const row of rows) {
      const labelIdx = row.findIndex(c => typeof c === 'string' && /[a-z]/i.test(c) && norm(c).length < 40)
      if (labelIdx < 0) continue
      const label = norm(row[labelIdx])
      // rightmost number after the label = the amount for that row
      let amt: number | null = null
      for (let c = row.length - 1; c > labelIdx; c--) { const n = num(row[c]); if (n != null && n !== 0) { amt = n; break } }
      const isBalance = /(balance|pending|outstanding|amount due|balance due)/.test(label)
      // A fully-paid balance is 0 / "-" — the loop above skips zeros, so without this
      // a cleared balance never registered and the project looked unpaid forever.
      if (amt == null) {
        if (isBalance && row.slice(labelIdx + 1).some(ZEROISH)) pending = 0
        continue
      }
      if (RECEIVED_LABEL.test(label)) { received = amt; continue }
      if (isBalance) { pending = amt; continue }
      for (const [re, rank] of TOTAL_RANK) {
        if (re.test(label) && rank >= totalRank) { total = amt; totalRank = rank }
      }
    }
  }
  if (!total) total = items.reduce((sum, i) => sum + (i.amount ?? ((i.unitPrice ?? 0) * (i.quantity ?? 0))), 0)
  return {
    total: Math.round(total),
    pending: pending == null ? null : Math.round(pending),
    received: received == null ? null : Math.round(received),
  }
}

const downloading = new Map<string, Promise<ArrayBuffer>>()

/**
 * Downloads the sheet through the /api/sheet-fetch proxy. The project page asks
 * for it from several places at once, so requests in flight are shared.
 * Cache-busted so a fresh copy is read every time.
 */
function downloadSheet(link: string): Promise<ArrayBuffer> {
  let pending = downloading.get(link)
  if (!pending) {
    pending = (async () => {
      const res = await fetch(`/api/sheet-fetch?link=${encodeURIComponent(link)}&t=${Date.now()}`, { cache: 'no-store' })
      if (!res.ok) {
        let msg = res.status === 504 ? 'The SO sheet took too long to download. Try again.' : 'Could not read the SO link'
        try { msg = (await res.json()).error || msg } catch { /* keep default */ }
        throw new Error(msg)
      }
      return res.arrayBuffer()
    })().finally(() => downloading.delete(link))
    downloading.set(link, pending)
  }
  return pending
}

/**
 * Just the grand total + pending balance, with no requirement that item rows exist.
 * Used by the project page's live refresh so a payment change is picked up even if
 * the item table can't be parsed.
 */
export async function fetchSoTotals(link: string): Promise<SoTotals> {
  const buf = await downloadSheet(link)
  return parseSoTotals(buf, parseSoWorkbook(buf))
}

/** Downloads and parses. Throws with a user-readable message. */
export async function fetchSoSheet(link: string): Promise<{ items: SheetQuotationItem[]; totals: SoTotals }> {
  const buf = await downloadSheet(link)
  const items = parseSoWorkbook(buf)
  if (!items.length) throw new Error('No item rows with a Qty column were found in the sheet')
  return { items, totals: parseSoTotals(buf, items) }
}
