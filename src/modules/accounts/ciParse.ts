/**
 * Reads a supplier's commercial invoice (CI) from an Excel / CSV file into product lines:
 * what the supplier calls it, and how many. Only the invoice is read; packing lists are
 * ignored for now (a file with several sheets uses its invoice sheet).
 *
 * No AI and no matching against our own products. Suppliers name things their own way, so
 * the lines are only shown to a person, who confirms them (see docs/SHIPMENTS_WORKFLOW.md).
 *
 * Layouts differ from supplier to supplier, so nothing is read from fixed positions: on every
 * sheet the header row is found by its column names (Qty / Quantity, Description / Name /
 * Model ...), the same way src/lib/soSheetParse.ts finds the SO's.
 */

/** One product line of a CI, as the supplier wrote it. */
export interface CiLine {
  id: string
  /** The supplier's own text: name, model and colour joined. Never rewritten here. */
  supplierText: string
  /** Quantity as the file states it. Always above 0. */
  qty: number
}

export interface CiParse {
  /** The invoice sheet the lines came from. */
  sheetName: string
  sheetIndex: number
  lines: CiLine[]
  /** False when no header row with a quantity and a product column was found on the invoice sheet. */
  headerFound: boolean
  /** The total quantity the invoice itself states (its TOTAL row), when there is one. For checking the lines against. */
  statedTotal?: number
}

/** A sheet as plain text, for picking the name and quantity columns by hand. */
export interface CiGrid {
  name: string
  rows: string[][]
  columns: number
}

type Cell = unknown
type Cols = { qty: number; names: number[]; codes: number[]; colours: number[] }

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const clean = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim()

const QTY = /^(qty|quantity|qnty|pcs|nos)( (pcs|nos|units|pieces))?$/
const NAME = /^(description|descriptions|description of goods|goods|name|product|product name|item|item name|particulars)$/
const CODE = /^(model|model no|model number|item code|part no|part number|sku)$/
const COLOUR = /^(colou?r)$/

/** Rows that are not products even when a number sits in the quantity column. */
const NOT_A_PRODUCT = /^(total|sub ?total|grand total|express|freight|shipping|insurance|bank|swift|account|tax|gst|igst|discount|remark|note)\b/i

function qtyOf(v: Cell): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null
  const s = String(v ?? '').replace(/,/g, '').trim()
  if (!/^\d+(\.\d+)?$/.test(s)) return null
  const n = Number(s)
  return n > 0 ? n : null
}

function detectHeader(row: Cell[]): Cols | null {
  let qty = -1
  const names: number[] = []
  const codes: number[] = []
  const colours: number[] = []
  row.forEach((cell, c) => {
    if (typeof cell !== 'string') return
    const h = norm(cell)
    if (!h) return
    if (QTY.test(h) && qty < 0) qty = c
    else if (NAME.test(h)) names.push(c)
    else if (CODE.test(h)) codes.push(c)
    else if (COLOUR.test(h)) colours.push(c)
  })
  if (qty < 0 || (!names.length && !codes.length)) return null
  return { qty, names, codes, colours }
}

/**
 * Joins the parts of a line's text (name, model, colour) with " – ". A part already inside another
 * part is not repeated.
 */
export function joinParts(all: string[]): string {
  const parts: string[] = []
  for (const p of all.map(clean).filter(Boolean)) {
    const low = p.toLowerCase()
    if (parts.some(x => x.toLowerCase().includes(low))) continue
    parts.push(p)
  }
  return parts.join(' – ')
}

/**
 * The supplier's text for a line. With a description/name column, a model column is a code that
 * goes after it; with only a model column (e.g. "WALL SOCKET 86"), the model is the name.
 */
function lineText(row: Cell[], cols: Cols): string {
  const pick = (idx: number[]) => idx.map(i => clean(row[i])).filter(Boolean)
  return joinParts([...pick(cols.names), ...pick(cols.codes), ...pick(cols.colours)])
}

function readRows(XLSX: typeof import('xlsx'), sheet: import('xlsx').WorkSheet): Cell[][] {
  return XLSX.utils.sheet_to_json<Cell[]>(sheet, { header: 1, defval: '', blankrows: false })
}

const TOTAL_CELL = /^(grand )?total\b|^sub ?total\b/i

function linesOf(rows: Cell[][], sheetIndex: number): { lines: CiLine[]; headerFound: boolean; statedTotal?: number } {
  const lines: CiLine[] = []
  let cols: Cols | null = null
  let headerFound = false
  let statedTotal: number | undefined
  rows.forEach((row, r) => {
    // A sheet can hold more than one table, so the header is looked for on every row.
    const header = detectHeader(row)
    if (header) { cols = header; headerFound = true; return }
    if (!cols) return
    const qty = qtyOf(row[cols.qty])
    const text = lineText(row, cols)
    // A TOTAL row (labelled, or just a bare number under the quantity column) is what the invoice says it adds up to.
    if (qty && lines.length && (row.some(c => TOTAL_CELL.test(clean(c))) || !text)) statedTotal = qty
    if (!qty || !text || NOT_A_PRODUCT.test(text)) return
    lines.push({ id: `ci-${sheetIndex}-${r}`, supplierText: text, qty })
  })
  return { lines, headerFound, statedTotal }
}

const INVOICE_SHEET = /inv|comm|\bci\b/i
/** Sheets that list cartons or contents, not the invoice. Not read for now. */
const PACKING_SHEET = /pack|\bpl\b|carton/i

/**
 * The invoice sheet's lines. With several sheets, a sheet named like an invoice is used, else the
 * first one that is not a packing list. Throws when the file cannot be read or holds only packing lists.
 */
export async function parseCiFile(buf: ArrayBuffer): Promise<CiParse> {
  const XLSX = await import('xlsx')
  let wb: import('xlsx').WorkBook
  try {
    wb = XLSX.read(buf, { type: 'array' })
  } catch {
    throw new Error('Could not read this file. Upload the invoice as an Excel (.xlsx, .xls) or CSV file.')
  }
  const candidates = wb.SheetNames
    .map((name, i) => ({ name, i, ...linesOf(readRows(XLSX, wb.Sheets[name]), i) }))
    .filter(s => !PACKING_SHEET.test(s.name))
  if (!candidates.length) throw new Error('This file only has a packing list. Upload the commercial invoice; packing lists are not read yet.')
  const withLines = candidates.filter(s => s.lines.length)
  const pick = withLines.find(s => INVOICE_SHEET.test(s.name)) ?? withLines[0] ?? candidates[0]
  return { sheetName: pick.name, sheetIndex: pick.i, lines: pick.lines, headerFound: pick.headerFound, statedTotal: pick.statedTotal }
}

/** First rows of the invoice sheet as text, so the person can say which column is the name and which the quantity. */
export async function readCiGrid(buf: ArrayBuffer, sheetIndex: number, maxRows = 60): Promise<CiGrid> {
  const XLSX = await import('xlsx')
  const wb = XLSX.read(buf, { type: 'array' })
  const name = wb.SheetNames[sheetIndex]
  const rows = readRows(XLSX, wb.Sheets[name]).slice(0, maxRows).map(r => r.map(clean))
  return { name, rows, columns: rows.reduce((m, r) => Math.max(m, r.length), 0) }
}

/** Fallback when no header is recognised: the person names the columns. Rows without a quantity above 0 are left out. */
export async function parseCiColumns(buf: ArrayBuffer, sheetIndex: number, nameCol: number, qtyCol: number): Promise<CiLine[]> {
  const XLSX = await import('xlsx')
  const wb = XLSX.read(buf, { type: 'array' })
  const rows = readRows(XLSX, wb.Sheets[wb.SheetNames[sheetIndex]])
  const lines: CiLine[] = []
  rows.forEach((row, r) => {
    const qty = qtyOf(row[qtyCol])
    const text = clean(row[nameCol])
    if (qty && text && !NOT_A_PRODUCT.test(text)) lines.push({ id: `ci-${sheetIndex}-${r}`, supplierText: text, qty })
  })
  return lines
}
