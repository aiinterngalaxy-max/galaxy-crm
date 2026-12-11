/**
 * Reads a supplier's commercial invoice from a PDF that has selectable text (one exported from Excel or
 * Word, which is most of them) into the same product lines as the Excel reader (ciParse.ts).
 *
 * The text is read with its position on the page, and the table is rebuilt from that:
 *   - the header row is found by its Qty / Quantity heading, and the columns by the other headings
 *     (Product name / Description, Model, Colour), so layouts that differ still work;
 *   - each row is anchored on its quantity, and a cell's text (which can run over many lines) belongs to
 *     the row whose quantity is nearest to it vertically (cells are centred in their row);
 *   - pages headed "Packing list" are skipped. Only the invoice is read.
 *
 * No AI, no OCR. A scanned PDF has no text to read; the caller is told, and the lines are added by hand.
 * Everything read is only a proposal: a person checks it in the review table next to the PDF.
 */
import type { CiLine, CiParse } from './ciParse'
import { joinParts } from './ciParse'

/** One piece of text on a page. `y` is measured down from the top of the page. */
export interface PdfText {
  s: string
  x: number
  y: number
  w: number
}

export interface PdfPage {
  text: PdfText[]
}

export interface CiPdfParse extends CiParse {
  /** Something the person should know, e.g. a packing list page that was left out. '' when nothing. */
  note: string
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const centre = (t: PdfText) => t.x + t.w / 2

const QTY_HEADING = /^(qty|quantity|qnty)$/
const NAME_HEADING = /\b(product name|description|item name|name of goods|goods|particulars)\b|^(name|item|product)$/
const MODEL_HEADING = /\b(model|model no|part no|item code|product code|sku)\b/
const COLOUR_HEADING = /colo/
const NOT_A_ROW = /^(total|sub ?total|grand total|remarks?|notes?|bank|signature)\b/i
const INTEGER = /^\d{1,6}$/

/** How close in height two pieces of text are to count as one line / one header block, in PDF points. */
const SAME_LINE = 3
const HEADER_REACH = 32
/** Header words whose centres are within this distance of each other belong to one column. */
const SAME_COLUMN = 16

const CJK = /[\u2e80-\u9fff\uf900-\ufaff]/

/**
 * The text of a cell. Bilingual cells list the English first and the Chinese after it, so pieces with Chinese
 * in them are left out when the cell also has English pieces; a cell that is only Chinese is kept as it is.
 * Fullwidth brackets become plain ones.
 */
function cellText(items: PdfText[]): string {
  const english = items.filter(t => !CJK.test(t.s))
  const use = english.length ? english : items
  return textOf(use).replace(/（/g, '(').replace(/）/g, ')').replace(/，/g, ',').replace(/\s+/g, ' ').trim()
}

function textOf(items: PdfText[]): string {
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x)
  const lines: PdfText[][] = []
  for (const it of sorted) {
    const last = lines[lines.length - 1]
    if (last && Math.abs(last[0].y - it.y) <= SAME_LINE) last.push(it)
    else lines.push([it])
  }
  return lines.map(l => l.sort((a, b) => a.x - b.x).map(i => i.s.trim()).join(' ')).join(' ')
}

interface Column { lo: number; hi: number; kind: 'qty' | 'name' | 'model' | 'colour' | 'other' }
interface Header { columns: Column[]; bottom: number }

/** Columns from the heading block around a Qty heading, or null when no name or model column sits beside it. */
function readHeader(text: PdfText[]): Header | null {
  const qty = text.filter(t => QTY_HEADING.test(norm(t.s))).sort((a, b) => a.y - b.y)[0]
  if (!qty) return null
  const band = text.filter(t => Math.abs(t.y - qty.y) <= HEADER_REACH)
  // Headings are split into pieces ("PRODUCT" "NAME", "COLO" "R", a Chinese line under each): those that sit
  // above one another, or side by side, close together make one column.
  const sorted = [...band].sort((a, b) => centre(a) - centre(b))
  const groups: PdfText[][] = []
  for (const t of sorted) {
    const last = groups[groups.length - 1]
    if (last && centre(t) - centre(last[last.length - 1]) <= SAME_COLUMN) last.push(t)
    else groups.push([t])
  }
  const centres = groups.map(g => g.reduce((n, t) => n + centre(t), 0) / g.length)
  const columns: Column[] = groups.map((g, i) => {
    const label = norm(textOf(g))
    const kind: Column['kind'] = label.split(' ').some(w => QTY_HEADING.test(w)) ? 'qty'
      : MODEL_HEADING.test(label) ? 'model'
        : COLOUR_HEADING.test(label) ? 'colour'
          : NAME_HEADING.test(label) ? 'name' : 'other'
    return {
      kind,
      lo: i === 0 ? -Infinity : (centres[i - 1] + centres[i]) / 2,
      hi: i === groups.length - 1 ? Infinity : (centres[i] + centres[i + 1]) / 2,
    }
  })
  if (!columns.some(c => c.kind === 'qty') || !columns.some(c => c.kind === 'name' || c.kind === 'model')) return null
  return { columns, bottom: Math.max(...band.map(t => t.y)) + 2 }
}

/** The lines of one page, given the column layout. `top` is where the table body starts. */
function readBody(text: PdfText[], header: Header, top: number, pageIndex: number): CiLine[] {
  const qtyCol = header.columns.find(c => c.kind === 'qty') as Column
  const anchors = text
    .filter(t => t.y > top && INTEGER.test(t.s.trim()) && centre(t) >= qtyCol.lo && centre(t) <= qtyCol.hi && Number(t.s) > 0)
    .sort((a, b) => a.y - b.y)
  if (!anchors.length) return []

  // Below the last row: stop at "Total" / "Remarks", else half a row's height under the last quantity.
  const last = anchors[anchors.length - 1]
  const gaps = anchors.slice(1).map((a, i) => a.y - anchors[i].y)
  const halfRow = gaps.length ? gaps.reduce((n, g) => n + g, 0) / gaps.length / 2 : 40
  const stop = text.filter(t => t.y > last.y && NOT_A_ROW.test(t.s.trim())).sort((a, b) => a.y - b.y)[0]
  const bottom = Math.min(last.y + halfRow, stop ? stop.y - 1 : Infinity)

  return anchors.map((a, i) => {
    const from = i === 0 ? top : (anchors[i - 1].y + a.y) / 2
    const to = i === anchors.length - 1 ? bottom : (a.y + anchors[i + 1].y) / 2
    const cell = (kind: Column['kind']) => {
      const col = header.columns.find(c => c.kind === kind)
      if (!col) return ''
      return cellText(text.filter(t => t.y > from && t.y <= to && centre(t) >= col.lo && centre(t) < col.hi))
    }
    return { id: `ci-p${pageIndex}-${i}`, supplierText: joinParts([cell('name'), cell('model'), cell('colour')]), qty: Number(a.s) }
  }).filter(l => l.supplierText)
}

const PACKING = /PACKING\s+LIST/
const INVOICE = /INVOICE/

/** Product lines of the invoice pages, from text already read off the pages. Packing list pages are left out. */
export function readCiPdfPages(pages: PdfPage[]): CiPdfParse {
  const lines: CiLine[] = []
  const skipped: number[] = []
  let header: Header | null = null
  let headerFound = false
  pages.forEach((page, p) => {
    const whole = page.text.map(t => t.s).join(' ').toUpperCase()
    if (PACKING.test(whole) && !INVOICE.test(whole)) { skipped.push(p + 1); return }
    const found = readHeader(page.text)
    if (found) { header = found; headerFound = true }
    // A table that carries on to the next page repeats no heading: the same columns are used from the top.
    if (header) lines.push(...readBody(page.text, header, found ? found.bottom : -Infinity, p + 1))
  })
  const note = skipped.length ? `The packing list on page ${skipped.join(', ')} was not read (only the invoice is).` : ''
  if (skipped.length === pages.length) {
    throw new Error('This PDF only has a packing list. Upload the commercial invoice; packing lists are not read yet.')
  }
  return { sheetName: 'PDF', sheetIndex: 0, lines, headerFound, note }
}

/** Reads the text of a PDF in the browser and returns the invoice lines. Throws when the file cannot be opened. */
export async function parseCiPdf(buf: ArrayBuffer): Promise<CiPdfParse> {
  const pdfjs = await import('pdfjs-dist')
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.mjs', import.meta.url).href
  let doc: Awaited<ReturnType<typeof pdfjs.getDocument>['promise']>
  try {
    // A copy, because pdf.js takes ownership of the bytes it is given.
    doc = await pdfjs.getDocument({ data: new Uint8Array(buf.slice(0)) }).promise
  } catch {
    throw new Error('Could not open this PDF. Upload the invoice as an Excel file, or try the PDF again.')
  }
  const pages: PdfPage[] = []
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n)
    const height = page.getViewport({ scale: 1 }).height
    const content = await page.getTextContent()
    pages.push({
      text: content.items.flatMap(it => ('str' in it && it.str.trim()
        ? [{ s: it.str, x: it.transform[4], y: height - it.transform[5], w: it.width }]
        : [])),
    })
  }
  if (!pages.some(p => p.text.length > 20)) {
    return {
      sheetName: 'PDF', sheetIndex: 0, lines: [], headerFound: false,
      note: 'This PDF has no selectable text (it looks scanned), so it cannot be read yet. Add the lines by hand from the PDF shown beside the table.',
    }
  }
  return readCiPdfPages(pages)
}
