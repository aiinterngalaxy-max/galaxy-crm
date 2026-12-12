/**
 * Reads a floor-plan file for the Quotation Builder.
 *  - PDF  : every page (up to MAX_PAGES) is drawn to a PNG for the floor-plan editor, and the text on page 1 is read
 *           with its position so room names and printed sizes can be found without any AI call.
 *  - Image: optional OCR (Tesseract, already used by documentExtraction) to find room names.
 *
 * pdfjs and tesseract are imported on demand: most pages of the app never need them.
 */
import { classifyRoom, type LabelItem } from './lightingLayout'
import { parseAllocationMatrix, parsePriceList, parsePriceTables, parseTerms, matchTableImages, type AllocationMatrix, type PriceTable, type TextItem } from './wiringPlan'

export const MAX_PLAN_PAGES = 6
const MAX_PX = 1500 // same cap the builder already applies to PNGs, keeps the base64 under Firestore's 1 MB doc limit

export interface ImportedPlanPage { dataUrl: string; width: number; height: number }
export interface ImportedPdf {
  /** wall rectangles of page 1 (drawn thick black strokes / grey fills), in the same frame as pages[0] */
  walls: number[][]
  /** switch-board boxes and ceiling light points drawn on page 1 (centres, in the same frame), when the layout shows them */
  symbols?: LayoutSymbols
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
  // CAD exports often draw each label twice, one on top of the other: keep one
  const kept: typeof items = []
  for (const i of items) if (!kept.some(k => k.str === i.str && k.vertical === i.vertical && Math.abs(k.x - i.x) <= 3 && Math.abs(k.y - i.y) <= 3)) kept.push(i)
  items = kept
  const horiz = items.filter(i => i.str.trim() && !i.vertical).sort((a, b) => a.y - b.y || a.x - b.x)
  const out: LabelItem[] = []
  let cur: { text: string; x0: number; x1: number; y: number; h: number } | null = null
  const flush = () => { if (cur) out.push({ text: cur.text.trim(), x: (cur.x0 + cur.x1) / 2, y: cur.y }); cur = null }
  for (const it of horiz) {
    // a fixture word (BASIN, SHOWER, MIRROR ...) printed right after a room name is its own label, not part of the name
    const fixture = !!cur && /^(basin|shower|mirror|unit|wc|w\.c\.?|sink|console|dress|puff|table|tv)$/i.test(it.str.trim()) && classifyRoom(cur.text) !== null
    if (cur && !fixture && Math.abs(it.y - cur.y) <= Math.max(2, cur.h * 0.5) && it.x - cur.x1 <= Math.max(6, cur.h * 1.4) && it.x >= cur.x0) {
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
  let walls: number[][] = []
  let symbols: LayoutSymbols | undefined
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
      try {
        const ol = await page.getOperatorList()
        walls = extractWallRects(ol.fnArray, ol.argsArray, pdfjsLib.OPS as unknown as Record<string, number>, pdfjsLib.Util.transform, viewport.transform as number[])
        symbols = extractLayoutSymbols(ol.fnArray, ol.argsArray, pdfjsLib.OPS as unknown as Record<string, number>, pdfjsLib.Util.transform, viewport.transform as number[])
      } catch { walls = [] }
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
  return { pages, numPages: pdf.numPages, labels, extent, walls, ...(symbols ? { symbols } : {}) }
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
 * A curtain motor / main-door lock quoted on a page other than the room table. Only the quotation's own pages count: the
 * Terms & Conditions page and everything after it says "Curtain Motors ... if included in the quotation", which is a promise,
 * not an item, and must never put a curtain motor on the layout.
 */
export function quotedExtras(pages: Array<Array<{ str: string }>>): { curtain: number; lock: number } {
  const terms = pages.findIndex(p => p.some(i => /^terms\s*&\s*conditions$/i.test(i.str.trim())))
  const text = pages.slice(0, terms >= 0 ? terms : pages.length).map(p => p.map(i => i.str).join(' ')).join(' ')
  return { curtain: /curtain\s*motor/i.test(text) ? 1 : 0, lock: /main\s*door\s*lock/i.test(text) ? 1 : 0 }
}

/**
 * The "Proposed Quote Value" row of the cover/summary page ("GALAXY - VITRUM QUOTE": Automation, Lights ... then Sub Total,
 * GST, Proposed Quote Value). Its rightmost figure is the quotation's real total across all divisions. Null when absent.
 */
export function summaryQuoteTotal(pages: Array<Array<{ str: string; x: number; y: number }>>): number | null {
  for (const items of pages) {
    const label = items.find(i => /^proposed\s*quote\s*value$/i.test(i.str.trim()))
    if (!label) continue
    const vals = items
      .filter(i => i !== label && Math.abs(i.y - label.y) <= 4 && i.x > label.x && /\d/.test(i.str))
      .sort((a, b) => b.x - a.x)
    const m = vals[0]?.str.match(/\d[\d,]*(?:\.\d+)?/)
    const v = m ? Number(m[0].replace(/,/g, '')) : NaN
    if (isFinite(v) && v > 0) return v
  }
  return null
}

/**
 * Reads the quotation's room-allocation table (Living / Bed 1 / Bed 2 ... columns) and the extra items quoted on other
 * pages (curtain motor, main-door lock). Text only, so it is fast and needs no AI.
 */
export async function readQuotationMatrix(file: Blob, lib?: typeof import('pdfjs-dist')): Promise<{ matrix: AllocationMatrix | null; curtain: number; lock: number; numPages: number; looksLikeLayout: boolean; hasText: boolean }> {
  // scripts (Node) pass pdf.js's legacy build; the app loads the browser build on demand
  const pdfjsLib = lib || await import('pdfjs-dist')
  if (!lib) pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.mjs', import.meta.url).href
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise
  let matrix: AllocationMatrix | null = null
  const pages: TextItem[][] = []
  const pageImages: number[][][] = []
  let allText = ''
  const codes: Record<number, string> = {}
  const descs: Record<number, string> = {}
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n)
    const viewport = page.getViewport({ scale: 1 })
    const content = await page.getTextContent()
    const items: TextItem[] = (content.items as unknown as PdfTextItem[])
      .filter(i => typeof i.str === 'string' && i.transform && i.str.trim())
      .map(i => { const [x, y] = viewport.convertToViewportPoint(i.transform[4], i.transform[5]); return { str: i.str, x, y, w: i.width } })
    allText += ' ' + items.map(i => i.str).join(' ')
    if (!matrix) matrix = parseAllocationMatrix(items)
    try {
      const ol = await page.getOperatorList()
      pageImages.push(imageBoxes(ol.fnArray, ol.argsArray, pdfjsLib.OPS as unknown as Record<string, number>, pdfjsLib.Util.transform, viewport.transform as number[]))
    } catch { pageImages.push([]) }
    pages.push(items)
    // product pages (they have a "Part Code" column): the row's part code and full description sit right of its Sr. number
    if (!items.some(i => /part\s*code/i.test(i.str))) continue
    for (const sr of items.filter(i => /^\d{1,3}$/.test(i.str.trim()) && i.x < 42)) {
      const num = Number(sr.str)
      const band = items.filter(i => i.y >= sr.y - 14 && i.y < sr.y + 12)
      const code = band.find(i => /^(GF-|IR\s*RF)/i.test(i.str.trim()) && i.x >= 30 && i.x < 95 && Math.abs(i.y - sr.y) <= 10)
      if (code && !codes[num]) {
        // a code can wrap ("GF-6M - 8S + 1" / "SKT"); a wrapped "-socket" is only a note, not part of the code
        const tail = band.filter(i => i !== code && i.x >= 30 && i.x < 85 && i.y > code.y && i.y < code.y + 12 && !/^-|^\d+$/.test(i.str.trim())).map(i => i.str.trim())
        codes[num] = [code.str.trim(), ...tail].join('').replace(/\s*([-+])\s*/g, '$1')
      }
      const desc = band.filter(i => i.x >= 85 && i.x < 250).sort((a, b) => a.y - b.y || a.x - b.x).map(i => i.str.trim()).join(' ').replace(/\s+/g, ' ')
      if (desc && !descs[num]) descs[num] = desc
    }
  }
  // no room table at all (a single-product quote): its price list, as items not assigned to a room
  if (!matrix) for (const items of pages) { matrix = parsePriceList(items); if (matrix) break }
  if (matrix) {
    for (const r of matrix.rows) { if (codes[r.sr]) r.code = codes[r.sr]; if (descs[r.sr]) r.desc = descs[r.sr] }
    // product pictures from the price list ("Product Image" column), matched to each row by its Sr. number; a row the
    // quotation shows no picture for simply gets none. Cropping needs a canvas, so it is skipped outside the browser.
    if (typeof document !== 'undefined') {
      const want = new Set(matrix.rows.map(r => r.sr))
      for (let n = 0; n < pages.length && want.size; n++) {
        const found = matchRowImages(pages[n], pageImages[n] || [], want)
        if (!found.size) continue
        try {
          const crops = await cropFromPage(await pdf.getPage(n + 1), [...found.values()])
          ;[...found.keys()].forEach((sr, k) => {
            const row = matrix!.rows.find(r => r.sr === sr)
            if (row && crops[k]) { row.image = crops[k]; want.delete(sr) }
          })
        } catch { /* a picture is a nice-to-have: the quotation still loads without it */ }
      }
    }
    // the quotation's price tables, each row with its own picture
    const tables: PriceTable[] = []
    for (let n = 0; n < pages.length; n++) {
      const onPage = parsePriceTables(pages[n])
      if (!onPage.length) continue
      tables.push(...onPage)
      if (typeof document === 'undefined') continue
      const found = matchTableImages(onPage, pageImages[n] || [])
      if (!found.size) continue
      try {
        const crops = await cropFromPage(await pdf.getPage(n + 1), [...found.values()])
        ;[...found.keys()].forEach((row, k) => { if (crops[k]) row.image = crops[k] })
      } catch { /* the table still shows without pictures */ }
    }
    for (const t of tables) for (const r of t.rows) delete r.y
    if (tables.length) matrix.priceTables = tables
    // the Terms & Conditions page(s), from the page headed "Terms & Conditions" on
    const first = pages.findIndex(p => p.some(i => /^terms\s*&\s*conditions$/i.test(i.str.trim())))
    if (first >= 0) {
      const terms = pages.slice(first).flatMap(p => parseTerms(p) || [])
      if (terms.length) matrix.terms = terms
    }
    const st = summaryQuoteTotal(pages)
    if (st) matrix.summaryTotal = st
    matrix.date = allText.match(/\b\d{2}\/\d{2}\/\d{4}\b/)?.[0]
    const line = allText.match(/galaxy\s+([a-z]+)\s+automation\s+setup/i)
    if (line) matrix.title = `GALAXY ${line[1].toUpperCase()} AUTOMATION SETUP`
  }
  // no price list or room table at all: is it a floor plan / layout picked by mistake?
  const looksLikeLayout = !matrix && /\b(layout|legend|light(ing)?\s*point|switch\s*board|ceiling|electrical|bed\s*room|kitchen|toilet|living)\b/i.test(allText)
  const extras = quotedExtras(pages)
  return { matrix, curtain: extras.curtain, lock: extras.lock, numPages: pdf.numPages, looksLikeLayout, hasText: allText.trim().length > 20 }
}

/**
 * Every image drawn on a PDF page, as [x0, y0, x1, y1] in viewport units (`base` = the viewport transform).
 * Pure over its inputs, like extractWallRects.
 */
export function imageBoxes(
  fnArray: ArrayLike<number>, argsArray: ArrayLike<unknown>,
  OPS: Record<string, number>, mul: (a: number[], b: number[]) => number[], base: number[],
): number[][] {
  const name: Record<number, string> = {}
  for (const [k, v] of Object.entries(OPS)) name[v] = k
  let ctm = base.slice()
  const stack: number[][] = []
  const out: number[][] = []
  for (let i = 0; i < fnArray.length; i++) {
    const op = name[fnArray[i]]
    if (op === 'save') stack.push(ctm.slice())
    else if (op === 'restore') ctm = stack.pop() || ctm
    else if (op === 'transform') ctm = mul(ctm, argsArray[i] as number[])
    else if (op === 'paintImageXObject' || op === 'paintInlineImageXObject' || op === 'paintImageXObjectRepeat') {
      // an image fills the unit square of the current transform
      const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]])
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1])
      out.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)])
    }
  }
  return out
}

/**
 * Which picture belongs to which quotation row: a row's Sr. number sits in the left column and its product picture is
 * on the same row, to the right of it. Only Sr. numbers in `want` count (so terms-and-conditions numbering is ignored),
 * and page-wide images (letterhead, banners) are skipped.
 */
export function matchRowImages(items: TextItem[], boxes: number[][], want: Set<number>): Map<number, number[]> {
  const out = new Map<number, number[]>()
  const pics = boxes.filter(b => b[2] - b[0] >= 12 && b[3] - b[1] >= 12 && b[2] - b[0] <= 260 && b[3] - b[1] <= 200)
  if (!pics.length) return out
  const srs = items.filter(i => /^\d{1,3}$/.test(i.str.trim()) && i.x < 110 && want.has(Number(i.str)))
  // closest picture / row pairs first, each used once: a row with no picture of its own (Sr. 19, whose Sr. sits next to the
  // picture of the row below) must not take its neighbour's
  const pairs: Array<{ n: number; pic: number[]; d: number }> = []
  for (const sr of srs) for (const b of pics) {
    if (b[0] > sr.x + sr.w && sr.y >= b[1] - 8 && sr.y <= b[3] + 8) pairs.push({ n: Number(sr.str), pic: b, d: Math.abs((b[1] + b[3]) / 2 - sr.y) })
  }
  const used = new Set<number[]>()
  for (const p of pairs.sort((a, b) => a.d - b.d)) {
    if (out.has(p.n) || used.has(p.pic)) continue
    out.set(p.n, p.pic); used.add(p.pic)
  }
  return out
}

/** The page drawn once at 2x, each box cut out as a small JPEG thumbnail (max 96 px, white behind transparency). */
async function cropFromPage(page: { getViewport(o: { scale: number }): unknown; render(o: unknown): { promise: Promise<void> } }, boxes: number[][]): Promise<string[]> {
  const scale = 2
  const viewport = page.getViewport({ scale }) as { width: number; height: number }
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(viewport.width); canvas.height = Math.round(viewport.height)
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvas, canvasContext: ctx, viewport, intent: 'print' }).promise
  const out = boxes.map(([x0, y0, x1, y1]) => {
    const sw = (x1 - x0) * scale, sh = (y1 - y0) * scale
    const k = Math.min(1, 96 / Math.max(sw, sh))
    const thumb = document.createElement('canvas')
    thumb.width = Math.max(1, Math.round(sw * k)); thumb.height = Math.max(1, Math.round(sh * k))
    const t = thumb.getContext('2d')!
    t.fillStyle = '#fff'; t.fillRect(0, 0, thumb.width, thumb.height)
    t.drawImage(canvas, x0 * scale, y0 * scale, sw, sh, 0, 0, thumb.width, thumb.height)
    return thumb.toDataURL('image/jpeg', 0.85)
  })
  canvas.width = 0; canvas.height = 0
  return out
}

export interface LayoutSymbols { boards: number[][]; lights: number[][] }

/**
 * What an electrical / switch-board / ceiling-lighting layout draws on top of the plan, from the PDF's drawing operators:
 *  - switch boards: small blue square boxes (with an X through them), one per board the architect wants
 *  - light points: small circles (a downlight is a ~10 px circle; fans and furniture are far bigger)
 * Both are returned as centres [x, y] in image pixels. Pure over its inputs like extractWallRects.
 */
export function extractLayoutSymbols(
  fnArray: ArrayLike<number>, argsArray: ArrayLike<unknown>,
  OPS: Record<string, number>, mul: (a: number[], b: number[]) => number[], base: number[],
): LayoutSymbols {
  const name: Record<number, string> = {}
  for (const [k, v] of Object.entries(OPS)) name[v] = k
  type St = { ctm: number[]; stroke: string }
  let st: St = { ctm: base.slice(), stroke: '#000000' }
  const stack: St[] = []
  const boards: number[][] = [], lights: number[][] = []
  const near = (list: number[][], x: number, y: number) => list.some(p => Math.hypot(p[0] - x, p[1] - y) < 4)
  const blue = (c: string) => { const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c); return !!m && parseInt(m[3], 16) > 200 && parseInt(m[1], 16) < 60 && parseInt(m[2], 16) < 60 }
  for (let i = 0; i < fnArray.length; i++) {
    const op = name[fnArray[i]]
    const a = argsArray[i] as unknown[]
    if (op === 'save') stack.push({ ...st, ctm: st.ctm.slice() })
    else if (op === 'restore') { const p = stack.pop(); if (p) st = p }
    else if (op === 'transform') st.ctm = mul(st.ctm, a as number[])
    else if (op === 'setStrokeRGBColor') st.stroke = String(a[0])
    else if (op === 'constructPath') {
      const mm = a[2] as Record<number, number> | undefined
      const raw = Array.isArray(a[1]) ? (a[1][0] as ArrayLike<number> | undefined) ?? (a[1] as unknown as ArrayLike<number>) : undefined
      if (!mm || !raw) continue
      const d = Array.from(raw)
      let lines = 0, curves = 0
      for (let k = 0; k < d.length;) { const o = d[k]; if (o === 0 || o === 1) { lines++; k += 3 } else if (o === 2) { curves++; k += 7 } else k += 1 }
      const c = st.ctm
      const xs: number[] = [], ys: number[] = []
      for (const [x, y] of [[mm[0], mm[1]], [mm[2], mm[1]], [mm[2], mm[3]], [mm[0], mm[3]]]) { xs.push(c[0] * x + c[2] * y + c[4]); ys.push(c[1] * x + c[3] * y + c[5]) }
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys)
      const w = x1 - x0, h = y1 - y0, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2
      if (w < 5 || h < 5 || w > 24 || h > 24) continue
      // a downlight is a small round symbol; a switch board is a small blue box (not always square: 1-gang to 4-gang)
      if (curves >= 3 && w <= 14 && Math.abs(w - h) <= 3 && !near(lights, cx, cy)) lights.push([Math.round(cx * 10) / 10, Math.round(cy * 10) / 10])
      else if (curves === 0 && lines >= 4 && blue(st.stroke) && Math.max(w, h) >= 8 && !near(boards, cx, cy)) boards.push([Math.round(cx * 10) / 10, Math.round(cy * 10) / 10])
    }
  }
  return { boards, lights }
}

/**
 * Wall rectangles from a PDF page's drawing operators. CAD plans draw walls as thick black strokes or grey-filled shapes;
 * furniture, light symbols, dimensions and text are thin or coloured. Each wall shape is reduced to its bounding box.
 * Pure over its inputs so it can be tested without a browser. `base` is the viewport transform (page -> image pixels).
 */
export function extractWallRects(
  fnArray: ArrayLike<number>, argsArray: ArrayLike<unknown>,
  OPS: Record<string, number>, mul: (a: number[], b: number[]) => number[], base: number[],
): number[][] {
  const name: Record<number, string> = {}
  for (const [k, v] of Object.entries(OPS)) name[v] = k
  type St = { ctm: number[]; fill: string; stroke: string; lw: number }
  let st: St = { ctm: base.slice(), fill: '#000000', stroke: '#000000', lw: 1 }
  const stack: St[] = []
  const out: number[][] = []
  const grey = (c: string) => {
    const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c)
    if (!m) return false
    const [r, g, b] = [1, 2, 3].map(i => parseInt(m[i], 16))
    return Math.abs(r - g) < 4 && Math.abs(g - b) < 4 && r > 115 && r < 140
  }
  for (let i = 0; i < fnArray.length; i++) {
    const op = name[fnArray[i]]
    const a = argsArray[i] as unknown[]
    if (op === 'save') stack.push({ ...st, ctm: st.ctm.slice() })
    else if (op === 'restore') { const p = stack.pop(); if (p) st = p }
    else if (op === 'transform') st.ctm = mul(st.ctm, a as number[])
    else if (op === 'setFillRGBColor') st.fill = String(a[0])
    else if (op === 'setStrokeRGBColor') st.stroke = String(a[0])
    else if (op === 'setLineWidth') st.lw = Number(a[0])
    else if (op === 'constructPath') {
      const paint = name[a[0] as number] || ''
      const mm = a[2] as Record<number, number> | undefined
      if (!mm) continue
      const fills = /fill/i.test(paint), strokes = /stroke/i.test(paint)
      const c = st.ctm
      const scale = Math.sqrt(Math.abs(c[0] * c[3] - c[1] * c[2]))
      const wall = (fills && grey(st.fill)) || (strokes && st.stroke.toLowerCase() === '#000000' && st.lw * scale >= 1)
      if (!wall) continue
      const xs: number[] = [], ys: number[] = []
      for (const [x, y] of [[mm[0], mm[1]], [mm[2], mm[1]], [mm[2], mm[3]], [mm[0], mm[3]]]) {
        xs.push(c[0] * x + c[2] * y + c[4]); ys.push(c[1] * x + c[3] * y + c[5])
      }
      const r = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
      if (Math.max(r[2] - r[0], r[3] - r[1]) >= 8) out.push(r.map(v => Math.round(v * 10) / 10))
    }
  }
  return out
}
