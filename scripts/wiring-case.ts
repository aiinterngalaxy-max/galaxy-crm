/**
 * Turn a quotation PDF + its layout (PDF or image) into a placement test case, and draw what the CRM would place.
 *
 *   npx tsx scripts/wiring-case.ts <quotation.pdf> <layout.pdf|png|jpg> [--name <case>] [--unlabelled] [--out <dir>]
 *
 * Writes src/lib/__tests__/wiring/cases/<case>.json (run by `npm test`) and <out>/<case>.png (the marked layout).
 * --unlabelled drops the layout's room names / TV marks, to check a layout that is not marked room-wise.
 * To make the case hold the badges to where they really go, open it in the CRM, drag them into place and use
 * "Save as training case" instead: that JSON carries the positions (`truth`) and replaces this one.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import { readQuotationMatrix, mergeRuns, extractWallRects, extractLayoutSymbols, type LayoutSymbols } from '../src/lib/planImport'
import { layoutFactsFromLabels, packLayoutFacts, type LayoutFacts } from '../src/lib/wiringPlan'
import { wallRectsFromPixels, chooseWalls } from '../src/lib/wiringGeometry'
import { ocrRoomLabels, labelsOnDrawing } from '../src/lib/layoutOcr'
import Tesseract from 'tesseract.js'
import { drawMarkers } from '../src/lib/wiringMarkup'
import { runCase, type WiringCase } from '../src/lib/__tests__/wiring/harness'

const MAX_PX = 1500
const args = process.argv.slice(2)
const flag = (f: string) => { const i = args.indexOf(f); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v }
const name = flag('--name')
const out = flag('--out') || 'wiring-out'
const unlabelled = args.includes('--unlabelled')
const [quotePath, layoutPath] = args.filter(a => !a.startsWith('--'))
if (!quotePath || !layoutPath) {
  console.error('usage: npx tsx scripts/wiring-case.ts <quotation.pdf> <layout.pdf|png|jpg> [--name <case>] [--unlabelled] [--out <dir>]')
  process.exit(1)
}
const caseName = (name || path.basename(layoutPath).replace(/\.[^.]+$/, '')).replace(/[^\w-]+/g, '_') + (unlabelled ? '_unlabelled' : '')

type Canvas = ReturnType<typeof createCanvas>

/** Layout page 1 as the CRM reads it: the image (max 1500 px), its text with positions, and its walls. */
async function readLayout(file: string): Promise<{ canvas: Canvas; facts: LayoutFacts; symbols?: LayoutSymbols }> {
  if (/\.pdf$/i.test(file)) {
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)) }).promise
    const page = await pdf.getPage(1)
    const base = page.getViewport({ scale: 1 })
    const scale = MAX_PX / Math.max(base.width, base.height)
    const viewport = page.getViewport({ scale })
    const canvas = createCanvas(Math.round(viewport.width), Math.round(viewport.height))
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
    await page.render({ canvas: canvas as never, canvasContext: ctx as never, viewport, intent: 'print' }).promise
    const ol = await page.getOperatorList()
    let walls = extractWallRects(ol.fnArray, ol.argsArray, pdfjs.OPS as unknown as Record<string, number>, pdfjs.Util.transform as never, viewport.transform as number[])
    const symbols = extractLayoutSymbols(ol.fnArray, ol.argsArray, pdfjs.OPS as unknown as Record<string, number>, pdfjs.Util.transform as never, viewport.transform as number[])
    const content = await page.getTextContent()
    const runs = (content.items as Array<{ str: string; transform: number[]; width: number; height: number }>)
      .filter(i => typeof i.str === 'string' && i.transform)
      .map(i => {
        const [px, py] = viewport.convertToViewportPoint(i.transform[4], i.transform[5])
        const m = pdfjs.Util.transform(viewport.transform, i.transform)
        return { str: i.str, x: px, y: py, w: i.width * scale, h: Math.max(i.height * scale, 4), vertical: Math.abs(m[1]) > Math.abs(m[0]) }
      })
    // the PDF's own wall shapes or the picture's walls, whichever closes more rooms (a scanned PDF has no vector walls at all)
    walls = walls.length < 20 ? pixelWalls(canvas) : chooseWalls(walls, pixelWalls(canvas), canvas.width, canvas.height)
    const frame = { w: canvas.width, h: canvas.height }
    return { canvas, facts: layoutFactsFromLabels(mergeRuns(runs), Math.max(frame.w, frame.h), walls, frame, symbols), symbols }
  }
  const img = await loadImage(fs.readFileSync(file))
  const s = Math.min(1, MAX_PX / Math.max(img.width, img.height))
  const canvas = createCanvas(Math.round(img.width * s), Math.round(img.height * s))
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  return { canvas, facts: { rooms: [], tvPoints: [], mainEntry: null, walls: pixelWalls(canvas), frame: { w: canvas.width, h: canvas.height } } }
}

function pixelWalls(canvas: Canvas): number[][] {
  const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
  return wallRectsFromPixels(data, canvas.width, canvas.height)
}

async function main() {
  const q = await readQuotationMatrix(new Blob([fs.readFileSync(quotePath)]), pdfjs as never)
  if (!q.matrix) throw new Error(`No room-wise table (Living / Bed columns) found in ${quotePath}`)
  let { canvas, facts: read, symbols } = await readLayout(layoutPath)
  // a picture layout (no room names as text): read them off the image, as the CRM does
  if (!read.rooms.length) {
    const ctx = canvas.getContext('2d')
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const worker = await Tesseract.createWorker('eng')
    const labels = labelsOnDrawing(await ocrRoomLabels(data, canvas.width, canvas.height, async px => {
      const c = createCanvas(canvas.width, canvas.height)
      const id = c.getContext('2d').createImageData(canvas.width, canvas.height); id.data.set(px)
      c.getContext('2d').putImageData(id, 0, 0)
      const { data: out } = await worker.recognize(c.toBuffer('image/png'), {}, { tsv: true } as never)
      return String((out as { tsv?: string }).tsv || '')
    }), read.walls)
    await worker.terminate()
    console.log(`room names read from the picture: ${labels.map(l => l.text).join(', ') || 'none'}`)
    read = { ...layoutFactsFromLabels(labels, Math.max(canvas.width, canvas.height), read.walls, read.frame, symbols), walls: read.walls, frame: read.frame }
  }
  const facts = unlabelled ? { ...read, rooms: [], tvPoints: [], mainEntry: null } : read
  const c: WiringCase = {
    name: caseName,
    quotation: path.basename(quotePath),
    wiring: { fileName: path.basename(quotePath), matrix: q.matrix, curtain: q.curtain, lock: q.lock, tv: {}, map: {} },
    facts: packLayoutFacts(facts),
    frame: { w: canvas.width, h: canvas.height },
  }
  const r = runCase(c)
  const casesDir = path.join('src', 'lib', '__tests__', 'wiring', 'cases')
  fs.mkdirSync(casesDir, { recursive: true })
  fs.writeFileSync(path.join(casesDir, `${caseName}.json`), JSON.stringify(c))
  drawMarkers(canvas.getContext('2d') as never, r.markers, canvas.width, canvas.height)
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(path.join(out, `${caseName}.png`), canvas.toBuffer('image/png'))

  console.log(`${caseName}: ${q.matrix.columns.join(' / ')} · ${q.matrix.rows.length} module rows · ${r.markers.length} badges`)
  console.log(`layout rooms: ${r.facts.rooms.map(x => `${x.name} [${x.type}]`).join(', ') || 'none'}`)
  for (const room of r.plan.rooms) console.log(`  ${room.column} -> ${room.name}${room.hasTv ? ' (TV)' : ''}: ${room.devices.map(d => `${d.qty}× ${d.device} @${d.slot}`).join('; ')}`)
  for (const w of r.plan.warnings) console.log(`  ! ${w}`)
  console.log(r.problems.length ? `RULE BREAKS:\n  ${r.problems.join('\n  ')}` : 'all placement rules hold')
  console.log(`wrote ${path.join(casesDir, `${caseName}.json`)} and ${path.join(out, `${caseName}.png`)}`)
}

main().catch(err => { console.error(err); process.exit(1) })
