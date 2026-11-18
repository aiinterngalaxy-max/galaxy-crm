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
  rate:   /^(rate|price|unit price|unit rate|mrp|unit cost|rate inr|price inr)$/,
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

export function parseSoWorkbook(buf: ArrayBuffer): SheetQuotationItem[] {
  const wb = XLSX.read(buf, { type: 'array' })
  const out: SheetQuotationItem[] = []

  wb.SheetNames.forEach((sheetName, sIdx) => {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheetName], { header: 1, defval: '', blankrows: false })

    // Header row = first row (in the top 60) that has a qty column plus a code or name column.
    let headerIdx = -1
    let cols: Record<string, number> = {}
    for (let r = 0; r < Math.min(rows.length, 60); r++) {
      const found: Record<string, number> = {}
      rows[r].forEach((cell, c) => {
        const h = norm(cell)
        if (!h) return
        for (const [key, re] of Object.entries(COL_PATTERNS)) {
          if (re.test(h) && found[key] === undefined) found[key] = c
        }
      })
      if (found.qty !== undefined && (found.code !== undefined || found.name !== undefined)) {
        headerIdx = r; cols = found; break
      }
    }
    if (headerIdx < 0) return

    let currentRoom = ''
    for (let r = headerIdx + 1; r < rows.length; r++) {
      const row = rows[r]
      const cell = (k: string) => (cols[k] === undefined ? '' : String(row[cols[k]] ?? '').trim())
      const code = cell('code')
      const name = cell('name')
      const qty = cols.qty === undefined ? null : num(row[cols.qty])

      // A row with text but no qty/rate/amount is a room/section heading — remember it.
      if (!qty && (code || name) && num(row[cols.rate ?? -1]) == null && num(row[cols.amount ?? -1]) == null && cols.room === undefined) {
        currentRoom = name || code
        continue
      }
      if (!qty || qty <= 0) continue
      const label = name || code
      if (!label || SKIP_NAME.test(label)) continue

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
        unitPrice: cols.rate === undefined ? null : num(row[cols.rate]),
        amount: cols.amount === undefined ? null : num(row[cols.amount]),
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
  /** Balance / pending / due amount if the sheet states one, else null. */
  pending: number | null
}

const TOTAL_RANK: [RegExp, number][] = [
  [/grand total/, 4],
  [/(total payable|net payable|net total|total amount|total with gst|total incl|total inc)/, 3],
  [/^total$/, 2],
]

/** Finds the grand total and balance/pending rows anywhere in the workbook. */
export function parseSoTotals(buf: ArrayBuffer, items: SheetQuotationItem[]): SoTotals {
  const wb = XLSX.read(buf, { type: 'array' })
  let total = 0, totalRank = 0
  let pending: number | null = null
  for (const name of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, defval: '', blankrows: false })
    for (const row of rows) {
      const labelIdx = row.findIndex(c => typeof c === 'string' && /[a-z]/i.test(c) && norm(c).length < 40)
      if (labelIdx < 0) continue
      const label = norm(row[labelIdx])
      // rightmost number after the label = the amount for that row
      let amt: number | null = null
      for (let c = row.length - 1; c > labelIdx; c--) { const n = num(row[c]); if (n != null && n !== 0) { amt = n; break } }
      if (amt == null) continue
      if (/(balance|pending|outstanding|amount due|balance due)/.test(label)) { pending = amt; continue }
      for (const [re, rank] of TOTAL_RANK) {
        if (re.test(label) && rank >= totalRank) { total = amt; totalRank = rank }
      }
    }
  }
  if (!total) total = items.reduce((sum, i) => sum + (i.amount ?? ((i.unitPrice ?? 0) * (i.quantity ?? 0))), 0)
  return { total: Math.round(total), pending: pending == null ? null : Math.round(pending) }
}

/** Fetch via the /api/sheet-fetch proxy and parse. Throws with a user-readable message. */
export async function fetchSoSheet(link: string): Promise<{ items: SheetQuotationItem[]; totals: SoTotals }> {
  const res = await fetch(`/api/sheet-fetch?link=${encodeURIComponent(link)}`)
  if (!res.ok) {
    let msg = 'Could not read the SO link'
    try { msg = (await res.json()).error || msg } catch { /* keep default */ }
    throw new Error(msg)
  }
  const buf = await res.arrayBuffer()
  const items = parseSoWorkbook(buf)
  if (!items.length) throw new Error('No item rows with a Qty column were found in the sheet')
  return { items, totals: parseSoTotals(buf, items) }
}
