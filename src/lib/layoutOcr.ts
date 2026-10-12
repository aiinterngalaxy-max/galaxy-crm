/**
 * Room names read off a layout that is a picture (an image upload, or a PDF whose page is one scanned / pasted image),
 * where the names are not text the PDF can give. Tesseract (already used by documentExtraction / planImport) reads the
 * page a few times — as drawn, then with coloured lettering turned to black at a few strengths, since architects print
 * room names in colour over coloured fills — and the words that are room words (allowing OCR slips: "TolLET",
 * "MAIN'DOORY") are grouped into labels like "WASH TOILET", "LIVING DINING", "MAIN DOOR ENTRY".
 */
import type { LabelItem } from './lightingLayout'

export interface OcrWord { text: string; x: number; y: number; w: number; h: number; conf: number }

const ROOM_WORDS = [
  'BEDROOM', 'BED', 'TOILET', 'BATHROOM', 'BATH', 'WASH', 'WASHROOM', 'POWDER', 'KITCHEN', 'LIVING', 'DINING', 'HALL', 'LOUNGE',
  'DRAWING', 'PASSAGE', 'CORRIDOR', 'DRESSING', 'WARDROBE', 'BALCONY', 'TERRACE', 'DECK', 'FOYER', 'ENTRY', 'ENTRANCE',
  'LOBBY', 'MAIN', 'DOOR', 'MASTER', 'KIDS', 'GUEST', 'PARENTS', 'POOJA', 'PUJA', 'MANDIR', 'UTILITY', 'STORE',
  'STUDY', 'OFFICE', 'LAUNDRY', 'SERVANT', 'ROOM',
]

function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  }
  return d[a.length][b.length]
}

/** The room word an OCR'd word stands for ("TolLET" -> TOILET, "DOORY" -> DOOR), or null. */
export function roomWord(raw: string): string | null {
  const w = raw.toUpperCase().replace(/[^A-Z]/g, '')
  if (w.length < 3) return null
  let best: string | null = null, bd = Infinity
  for (const r of ROOM_WORDS) {
    const d = distance(w, r)
    const allowed = r.length >= 7 ? 2 : r.length >= 4 ? 1 : 0
    if (d <= allowed && d < bd) { bd = d; best = r }
  }
  return best
}

/** Tesseract's TSV output -> words with their centres. */
export function wordsFromTsv(tsv: string): OcrWord[] {
  return tsv.split('\n').map(l => l.split('\t')).filter(c => c[0] === '5' && c[11] && c[11].trim()).map(c => ({
    text: c[11].trim(), x: Number(c[6]) + Number(c[8]) / 2, y: Number(c[7]) + Number(c[9]) / 2, w: Number(c[8]), h: Number(c[9]), conf: Number(c[10]),
  }))
}

/**
 * Room labels from the words of every pass: each word is split on punctuation ("MAIN'DOORY") and matched to a room word,
 * the same word read by several passes counts once, and words printed together (one line, or stacked) form one label.
 */
export function roomLabelsFromWords(words: OcrWord[]): LabelItem[] {
  const hits: Array<{ word: string; x: number; y: number; w: number; h: number }> = []
  // room names are printed large: small text (title-block notes, legend, dimensions) is not a room name
  const big = words.filter(w => w.conf >= 20 && w.h >= 12)
  const initials: Array<{ x: number; y: number; w: number; h: number }> = []
  for (const w of big) {
    const parts = w.text.split(/[^A-Za-z]+/).filter(Boolean)
    // a lone "M" ("M. BEDROOM") is read below, once the bedroom word beside it is known
    if (parts.length === 1 && /^m$/i.test(parts[0])) { initials.push({ x: w.x, y: w.y, w: w.w, h: Math.max(12, Math.min(w.h, 40)) }); continue }
    const step = parts.length > 1 ? w.h * 2.2 : 0
    parts.forEach((p, k) => {
      const word = roomWord(p)
      if (!word) return
      const x = w.x + (k - (parts.length - 1) / 2) * step
      if (hits.some(o => o.word === word && Math.hypot(o.x - x, o.y - w.y) < 30)) return
      hits.push({ word, x, y: w.y, w: parts.length > 1 ? w.w / parts.length : w.w, h: Math.max(12, Math.min(w.h, 40)) })
    })
  }
  // "M. BEDROOM" is the master bedroom: an "M" standing just left of a BED / BEDROOM word on the same line
  for (const m of initials) {
    const bed = hits.find(o => (o.word === 'BEDROOM' || o.word === 'BED') && Math.abs(o.y - m.y) <= m.h && o.x > m.x && o.x - m.x - (o.w + m.w) / 2 <= m.h * 2.5)
    if (bed) hits.push({ word: 'MASTER', x: m.x, y: m.y, w: m.w, h: m.h })
  }
  // group: words of one label are next to each other on a line (a small gap between them) or one under the other
  const together = (a: typeof hits[number], b: typeof hits[number]) => {
    const h = Math.max(a.h, b.h)
    const gapX = Math.abs(a.x - b.x) - (a.w + b.w) / 2
    const sameLine = Math.abs(a.y - b.y) <= h * 0.8 && gapX <= h * 1.6
    const stacked = Math.abs(a.y - b.y) <= h * 2 && Math.abs(a.x - b.x) <= Math.max(a.w, b.w) * 0.6
    return sameLine || stacked
  }
  const groups: typeof hits[] = []
  for (const hword of [...hits].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const g = groups.find(g => g.some(o => together(o, hword)))
    if (g) g.push(hword); else groups.push([hword])
  }
  return groups.map(g => {
    const sorted = [...g].sort((a, b) => a.y - b.y || a.x - b.x)
    const text = [...new Set(sorted.map(o => o.word))].join(' ')
    return { text, x: g.reduce((a, o) => a + o.x, 0) / g.length, y: g.reduce((a, o) => a + o.y, 0) / g.length }
  })
}

/** strong colour (room names printed in colour) and dark ink become black, everything else white; 0 = as drawn */
export function inkPass(rgba: ArrayLike<number>, w: number, h: number, sat: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4)
  for (let i = 0; i < w * h * 4; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2]
    if (sat === 0) { out[i] = r; out[i + 1] = g; out[i + 2] = b } else {
      const s = Math.max(r, g, b) - Math.min(r, g, b), lum = 0.299 * r + 0.587 * g + 0.114 * b
      out[i] = out[i + 1] = out[i + 2] = s > sat || lum < 90 ? 0 : 255
    }
    out[i + 3] = 255
  }
  return out
}

export const OCR_PASSES = [0, 110, 60, 35]

/** bump when the reader learns new words: quotations that kept labels from an older reader read their layout again (2: "M. BEDROOM", WASHROOM) */
export const OCR_VERSION = 2

/**
 * Room labels of a picture layout. `recognize` runs Tesseract on one RGBA image and returns its TSV (the browser and the
 * Node scripts each build the image their own way).
 */
export async function ocrRoomLabels(rgba: ArrayLike<number>, w: number, h: number, recognize: (rgba: Uint8ClampedArray) => Promise<string>): Promise<LabelItem[]> {
  const words: OcrWord[] = []
  for (const sat of OCR_PASSES) words.push(...wordsFromTsv(await recognize(inkPass(rgba, w, h, sat))))
  return roomLabelsFromWords(words)
}

/** Browser: room labels of the layout image at `url` (same pixel frame as the image). */
export async function readRoomLabelsFromImage(url: string): Promise<LabelItem[]> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const i = new Image(); i.crossOrigin = 'anonymous'; i.onload = () => resolve(i); i.onerror = reject; i.src = url
  })
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth; canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.drawImage(img, 0, 0)
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const { createWorker } = await import('tesseract.js')
  const worker = await createWorker('eng')
  try {
    return await ocrRoomLabels(data, canvas.width, canvas.height, async px => {
      const c = document.createElement('canvas')
      c.width = canvas.width; c.height = canvas.height
      { const id = new ImageData(canvas.width, canvas.height); id.data.set(px); c.getContext('2d')!.putImageData(id, 0, 0) }
      const { data: out } = await worker.recognize(c, {}, { tsv: true } as never)
      return String((out as { tsv?: string }).tsv || '')
    })
  } finally {
    await worker.terminate()
  }
}

/** Only labels on the drawing itself (inside the walls' extent); an entry mark may sit just outside the building. */
export function labelsOnDrawing(labels: LabelItem[], walls: number[][] | undefined): LabelItem[] {
  if (!walls?.length) return labels
  const x0 = Math.min(...walls.map(r => r[0])), y0 = Math.min(...walls.map(r => r[1]))
  const x1 = Math.max(...walls.map(r => r[2])), y1 = Math.max(...walls.map(r => r[3]))
  return labels.filter(l => {
    const pad = /main|entry|entrance|door/i.test(l.text) ? 140 : 10
    return l.x >= x0 - pad && l.x <= x1 + pad && l.y >= y0 - pad && l.y <= y1 + pad
  })
}
