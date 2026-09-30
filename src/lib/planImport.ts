/**
 * Reads a floor-plan file for the Quotation Builder.
 *  - PDF  : every page (up to MAX_PAGES) is drawn to a PNG for the floor-plan editor, and the text on page 1 is read
 *           with its position so room names and printed sizes can be found without any AI call.
 *  - Image: optional OCR (Tesseract, already used by documentExtraction) to find room names.
 *
 * pdfjs and tesseract are imported on demand: most pages of the app never need them.
 */
import type { LabelItem } from './lightingLayout'
import { parseAllocationMatrix, type AllocationMatrix, type TextItem } from './wiringPlan'

export const MAX_PLAN_PAGES = 6
const MAX_PX = 1500 // same cap the builder already applies to PNGs, keeps the base64 under Firestore's 1 MB doc limit

export interface ImportedPlanPage { dataUrl: string; width: number; height: number }
export interface ImportedPdf {
  pages: ImportedPlanPage[]
  numPages: number
  /** text runs of page 1 in rendered-pixel coordinates (same frame as pages[0]) */
  labels: LabelItem[]
  /** max(width,height) of page 1, used to size the "printed size is near this label" radius */
  extent: number
}

interface PdfTextItem { str: string; transform: number[]; width: number; height: number }

/** Join text fragments that sit on one line ("13'-1\"" + " X " + "12'-7\"") into one run. */
export function mergeRuns(items: Array<{ str: string; x: number; y: number; w: number; h: number; vertical: boolean }>): LabelItem[] {
  const horiz = items.filter(i => i.str.trim() && !i.vertical).sort((a, b) => a.y - b.y || a.x - b.x)
  const out: LabelItem[] = []
  let cur: { text: string; x0: number; x1: number; y: number; h: number } | null = null
  const flush = () => { if (cur) out.push({ text: cur.text.trim(), x: (cur.x0 + cur.x1) / 2, y: cur.y }); cur = null }
  for (const it of horiz) {
    if (cur && Math.abs(it.y - cur.y) <= Math.max(2, cur.h * 0.5) && it.x - cur.x1 <= Math.max(6, cur.h * 1.4) && it.x >= cur.x0) {
      cur.text += (it.x - cur.x1 > cur.h * 0.25 ? ' ' : '') + it.str
      cur.x1 = Math.max(cur.x1, it.x + it.w)
    } else {
      flush()
      cur = { text: it.str, x0: it.x, x1: it.x + it.w, y: it.y, h: it.h }
    }
  }
  flush()
  // vertical (rotated) labels stay as they are: each is normally one string
  for (const it of items) if (it.vertical && it.str.trim()) out.push({ text: it.str.trim(), x: it.x, y: it.y + it.w / 2 })
  return out
}

export async function importPdf(file: File): Promise<ImportedPdf> {
  const pdfjsLib = await import('pdfjs-dist')
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.mjs', import.meta.url).href
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise

  const pages: ImportedPlanPage[] = []
  let labels: LabelItem[] = []
  let extent = MAX_PX
  const count = Math.min(pdf.numPages, MAX_PLAN_PAGES)
  for (let n = 1; n <= count; n++) {
    const page = await pdf.getPage(n)
    const base = page.getViewport({ scale: 1 })
    const scale = MAX_PX / Math.max(base.width, base.height)
    const viewport = page.getViewport({ scale })
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(viewport.width)
    canvas.height = Math.round(viewport.height)
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas not available in this browser')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    // 'print' intent: pdf.js's default 'display' intent schedules drawing on requestAnimationFrame, which never fires while
    // the tab is in the background, so a multi-page import would stall if the user switched tabs
    await page.render({ canvas, canvasContext: ctx, viewport, intent: 'print' }).promise
    pages.push({ dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height })
    if (n === 1) {
      extent = Math.max(canvas.width, canvas.height)
      const content = await page.getTextContent()
      const runs = (content.items as unknown as PdfTextItem[])
        .filter(i => typeof i.str === 'string' && i.transform)
        .map(i => {
          const [px, py] = viewport.convertToViewportPoint(i.transform[4], i.transform[5])
          // direction of the text baseline as displayed (page rotation included): rotated pages store all text sideways
          const m = pdfjsLib.Util.transform(viewport.transform, i.transform)
          const vertical = Math.abs(m[1]) > Math.abs(m[0])
          return { str: i.str, x: px, y: py, w: i.width * scale, h: Math.max(i.height * scale, 4), vertical }
        })
      labels = mergeRuns(runs)
    }
    canvas.width = 0
    canvas.height = 0
  }
  return { pages, numPages: pdf.numPages, labels, extent }
}

/** OCR fallback for PNG/scanned plans. Slow (seconds per page) so the UI runs it only when the user asks. */
export async function ocrLabels(dataUrl: string): Promise<{ labels: LabelItem[]; extent: number }> {
  const { default: Tesseract } = await import('tesseract.js')
  const { data } = await Tesseract.recognize(dataUrl, 'eng')
  const lines = ((data as unknown as { lines?: Array<{ text: string; bbox: { x0: number; y0: number; x1: number; y1: number } }> }).lines || [])
  const labels = lines
    .filter(l => l.text && l.text.trim().length > 1)
    .map(l => ({ text: l.text.trim(), x: (l.bbox.x0 + l.bbox.x1) / 2, y: (l.bbox.y0 + l.bbox.y1) / 2 }))
  const img = await new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataUrl })
  return { labels, extent: Math.max(img.width, img.height) }
}

/**
 * Reads the quotation's room-allocation table (Living / Bed 1 / Bed 2 ... columns) and the extra items quoted on other
 * pages (curtain motor, main-door lock). Text only, so it is fast and needs no AI.
 */
export async function readQuotationMatrix(file: File): Promise<{ matrix: AllocationMatrix | null; curtain: number; lock: number; numPages: number }> {
  const pdfjsLib = await import('pdfjs-dist')
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.mjs', import.meta.url).href
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise
  let matrix: AllocationMatrix | null = null
  let allText = ''
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n)
    const viewport = page.getViewport({ scale: 1 })
    const content = await page.getTextContent()
    const items: TextItem[] = (content.items as unknown as PdfTextItem[])
      .filter(i => typeof i.str === 'string' && i.transform && i.str.trim())
      .map(i => { const [x, y] = viewport.convertToViewportPoint(i.transform[4], i.transform[5]); return { str: i.str, x, y, w: i.width } })
    allText += ' ' + items.map(i => i.str).join(' ')
    if (!matrix) matrix = parseAllocationMatrix(items)
  }
  return { matrix, curtain: /curtain\s*motor/i.test(allText) ? 1 : 0, lock: /main\s*door\s*lock/i.test(allText) ? 1 : 0, numPages: pdf.numPages }
}
