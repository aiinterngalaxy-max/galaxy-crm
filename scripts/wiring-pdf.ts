/**
 * The client's placement picture, drawn the way the CRM draws it: every placed item a numbered badge (its quotation Sr.)
 * with the device name beside it, on the layout; rooms named; the main door's switch marked. Writes <out>.png and
 * <out>.json (the table, grouped by room) for the PDF.
 *
 *   npx tsx scripts/wiring-pdf.ts <handmarked case.json> <layout.pdf> <out-without-extension>
 *
 * Reads the hand-marked case (wiring/handmarked/<name>.json): the verified room outlines, dragged positions and, when the
 * quotation has a lighting page, `lights` (room, item, placement, x, y).
 */
import fs from 'node:fs'
import { createCanvas } from '@napi-rs/canvas'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import { roomTypeOf } from '../src/lib/wiringPlan'
import { runCase, type WiringCase } from '../src/lib/__tests__/wiring/harness'
import { applyOverrides, drawMarkers, type Marker } from '../src/lib/wiringMarkup'
import { placeLights, LIGHT_COLORS } from '../src/lib/lightPlacement'

const [casePath, layoutPath, outBase] = process.argv.slice(2)
const c: WiringCase & { lights?: Array<{ room: string; item: string; placement: string; x: number; y: number; badge?: string; label?: string; color?: string }> } = JSON.parse(fs.readFileSync(casePath, 'utf8'))
const lights = c.lights || []
const PALETTE = ['#1f6fd6', '#2e8b57', '#d32f2f', '#7b3fb5', '#ef7d00', '#0e8f8f', '#a0522d', '#c2185b']
const LIGHT_COLOUR = '#00838f'

/** The side panel: every kind of light with how many were quoted / placed, the automation badges, and a red NOT PLACED box. */
function drawPanel(ctx: CanvasRenderingContext2D, lp: NonNullable<ReturnType<typeof placeLights>>, x: number, k: number, w: number, nBadges: number) {
  let y = 24 * k
  const text = (t: string, size: number, color: string, bold = false, dx = 0) => { ctx.font = `${bold ? 'bold ' : ''}${size * k}px Arial, sans-serif`; ctx.fillStyle = color; ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.fillText(t, x + dx, y); y += (size + 7) * k }
  const wrap = (t: string, size: number, color: string, dx = 0) => {
    ctx.font = `${size * k}px Arial, sans-serif`
    let line = ''
    for (const word of t.split(' ')) { const next = line ? `${line} ${word}` : word; if (ctx.measureText(next).width > w - dx && line) { text(line, size, color, false, dx); line = word } else line = next }
    if (line) text(line, size, color, false, dx)
  }
  text('WHAT IS MARKED ON THIS LAYOUT', 17, '#111', true)
  y += 6 * k
  for (const kind of ['cob3', 'single', 'other'] as const) {
    const lines = lp.lines.filter(l => l.kind === kind)
    if (!lines.length) continue
    const quoted = lines.reduce((a, l) => a + l.quoted, 0), placed = lines.reduce((a, l) => a + l.placed, 0)
    ctx.beginPath(); ctx.arc(x + 8 * k, y + 8 * k, 7 * k, 0, Math.PI * 2); ctx.fillStyle = LIGHT_COLORS[kind]; ctx.fill()
    text(`${kind === 'cob3' ? 'COB light (3in1) + Zigbee driver' : kind === 'single' ? 'COB light (single, with driver)' : 'Other lights'} - ${quoted} quoted, ${placed} placed`, 13, '#111', true, 24 * k)
    wrap(lines.map(l => `${l.room} ${l.placed}${l.placed < l.quoted ? ` of ${l.quoted}` : ''}`).join('  |  '), 12, '#333', 24 * k)
    y += 6 * k
  }
  wrap(`Numbered badges = the quotation's Sr. numbers: ${nBadges} automation items placed.`, 12, '#333')
  y += 14 * k
  const missing = lp.lines.filter(l => l.placed < l.quoted)
  const top = y
  text(missing.length || lp.notes.length ? 'NOT PLACED - STILL REMAINING' : 'NOTHING LEFT UNPLACED', 16, missing.length ? '#c62828' : '#2e7d32', true)
  if (!missing.length && !lp.notes.length) wrap('Every light on the lighting page is on the layout.', 12, '#333')
  for (const l of missing) wrap(`${l.quoted - l.placed} x ${l.item} (${l.room}): ${l.placement.replace(/^Not placed - /, '')}.`, 12, '#222')
  for (const n of lp.notes.filter(n => !missing.some(l => n.startsWith(l.room)))) wrap(n, 12, '#222')
  ctx.lineWidth = 2.5 * k; ctx.strokeStyle = missing.length ? '#c62828' : '#2e7d32'; ctx.strokeRect(x - 8 * k, top - 8 * k, w + 16 * k, y - top + 12 * k)
}

async function main() {
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(layoutPath)) }).promise
  const page = await pdf.getPage(1)
  const base = page.getViewport({ scale: 1 })
  const vp = page.getViewport({ scale: 1500 / Math.max(base.width, base.height) })
  const canvas = createCanvas(c.frame.w, c.frame.h)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvas: canvas as never, canvasContext: ctx as never, viewport: vp, intent: 'print' }).promise
  const k = Math.max(canvas.width, canvas.height) / 1500

  const r = runCase(c)
  const markers: Marker[] = applyOverrides(r.markers, c.wiring.pos, canvas.width, canvas.height)
  // the lighting page's lights are placed by the CRM's own lighting rules (lightPlacement) unless the case hand-marks them
  const lp = lights.length ? null : placeLights({ matrix: c.wiring.matrix, facts: r.facts, plan: r.plan, markers: r.markers, imgW: canvas.width, imgH: canvas.height })
  const colourOf = new Map<string, string>()
  for (const pr of r.plan.rooms) { const key = pr.layoutRoomId || `col:${pr.column}`; if (!colourOf.has(key)) colourOf.set(key, PALETTE[colourOf.size % PALETTE.length]) }
  const roomLabel = (pr: typeof r.plan.rooms[number]) => (r.facts.rooms.find(x => x.id === pr.layoutRoomId)?.name || pr.column).replace(/\s*\(from walls\)/i, '').toUpperCase()

  // room names: a small tag at each room's own label point
  const pill = (text: string, x: number, y: number, colour: string) => {
    ctx.font = `bold ${12 * k}px Arial, sans-serif`
    const w = ctx.measureText(text).width + 12 * k, h = 19 * k
    ctx.fillStyle = colour; ctx.fillRect(x, y, w, h)
    ctx.fillStyle = '#fff'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(text, x + 6 * k, y + h / 2)
  }
  const hasLights = (name: string) => lights.some(l => l.room === name)
  // each room's tag takes the free corner / middle of its room (away from badges and the other tags)
  const taken: Array<[number, number, number, number]> = []
  const BW = (m: Marker) => (Math.max(26, 9 * m.badge.length + 12) + 8 + (m.label?.length || 0) * 6.2) * k
  for (const m of markers) taken.push([m.x, m.y, m.x + BW(m), m.y + 16 * k])
  for (const l of lights) taken.push([l.x - 10 * k, l.y - 10 * k, l.x + 10 * k, l.y + 10 * k])
  const overlap = (a: number[], b: number[]) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))
  for (const lr of r.facts.rooms) {
    if (lr.auto && !lr.box) continue
    const pr = r.plan.rooms.find(x => x.layoutRoomId === lr.id)
    const lightsHere = lp ? lp.lines.some(l => l.placed > 0 && roomTypeOf(l.room) === lr.type) : hasLights(lr.name)
    const note = pr ? '' : lightsHere ? ' - LIGHTS ONLY' : lr.type === 'kitchen' ? ' - NOTHING PLACED' : ' - NOTHING QUOTED'
    const text = lr.name.toUpperCase() + note
    ctx.font = `bold ${12 * k}px Arial, sans-serif`
    const pw = ctx.measureText(text).width + 12 * k, ph = 19 * k
    const b0 = lr.box
    const cands: Array<[number, number]> = b0
      ? [[b0.x0 + 4, b0.y0 + 4], [b0.x0 + 4, b0.y1 - ph - 4], [b0.x1 - pw - 4, b0.y0 + 4], [b0.x1 - pw - 4, b0.y1 - ph - 4], [(b0.x0 + b0.x1) / 2 - pw / 2, (b0.y0 + b0.y1) / 2 - ph / 2], [b0.x0 + 4, (b0.y0 + b0.y1) / 2 - ph / 2], [(b0.x0 + b0.x1) / 2 - pw / 2, b0.y0 + 4], [(b0.x0 + b0.x1) / 2 - pw / 2, b0.y1 - ph - 4]]
      : [[(lr.x - 40) * k, (lr.y - 40) * k]]
    let best = cands[0], bs = Infinity
    for (const [cx, cy] of cands) { const rect = [cx, cy, cx + pw, cy + ph]; const sc = taken.reduce((a, t) => a + overlap(rect, t), 0); if (sc < bs) { bs = sc; best = [cx, cy] } }
    taken.push([best[0], best[1], best[0] + pw, best[1] + ph])
    pill(text, best[0], best[1], pr ? colourOf.get(lr.id)! : '#6b6b6b')
  }

  // the lighting page's lights are dots on the layout's own light symbols (teal = COB 3in1 + driver, orange = fume-proof);
  // the other quoted products (wardrobe / bed sensors, speaker) are named badges
  const dots = lights.filter(l => !l.color)
  const lightMarkers: Marker[] = lights.filter(l => l.color).map((l, i) => ({
    key: `light|${i}`, x: l.x - (Math.max(26, 9 * (l.badge || '2').length + 12) / 2) * k, y: l.y - 8 * k, badge: l.badge || '2', color: l.color!, label: l.label || '',
  }))
  drawMarkers(ctx as never, [...markers, ...lightMarkers, ...(lp ? lp.markers : [])], canvas.width, canvas.height)
  for (const l of dots) {
    ctx.beginPath(); ctx.arc(l.x, l.y, 7 * k, 0, Math.PI * 2)
    ctx.fillStyle = l.badge === 'F' ? '#ef6c00' : /single/i.test(l.item) ? '#7b3fb5' : LIGHT_COLOUR; ctx.fill()
    ctx.lineWidth = 2 * k; ctx.strokeStyle = '#fff'; ctx.stroke()
  }
  if (dots.length) {
    // a small key, bottom-left of the drawing area
    const kx = 40 * k, ky = (canvas.height - 34 * k)
    ctx.font = `bold ${12 * k}px Arial, sans-serif`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'
    ctx.beginPath(); ctx.arc(kx, ky, 7 * k, 0, Math.PI * 2); ctx.fillStyle = LIGHT_COLOUR; ctx.fill()
    ctx.fillStyle = '#222'; ctx.fillText('COB light (3in1) + Zigbee driver', kx + 14 * k, ky)
    if (dots.some(l => l.badge === 'F')) { ctx.beginPath(); ctx.arc(kx + 260 * k, ky, 7 * k, 0, Math.PI * 2); ctx.fillStyle = '#ef6c00'; ctx.fill(); ctx.fillStyle = '#222'; ctx.fillText('Fume-proof light', kx + 274 * k, ky) }
  }

  // the table, by room
  const rows: Array<{ n: string; room: string; item: string; placement: string; colour: string }> = []
  markers.forEach(m => {
    const [col, di] = m.key.split('|')
    const pr = r.plan.rooms.find(x => x.column === col)
    const dev = pr?.devices[Number(di)]
    rows.push({ n: m.badge, room: pr ? roomLabel(pr) : 'MAIN DOOR / ENTRANCE', item: dev?.device || m.label, placement: dev?.placement || m.label, colour: pr ? colourOf.get(pr.layoutRoomId || `col:${pr.column}`)! : '#c62828' })
  })
  // identical lights in one room are one table row ("13 x COB LIGHT ...")
  const groups = new Map<string, { l: typeof lights[number]; n: number }>()
  for (const l of lights) { const key = `${l.room}|${l.item}|${l.placement}`; const g = groups.get(key); if (g) g.n++; else groups.set(key, { l, n: 1 }) }
  for (const { l, n } of groups.values()) {
    const lr = r.facts.rooms.find(x => x.name === l.room)
    const pr = r.plan.rooms.find(x => x.layoutRoomId === lr?.id)
    rows.push({ n: l.badge || '2', room: pr ? roomLabel(pr) : l.room.toUpperCase(), item: n > 1 ? `${n} x ${l.item}` : l.item, placement: l.placement, colour: pr ? colourOf.get(pr.layoutRoomId || `col:${pr.column}`)! : (l.color || LIGHT_COLOUR) })
  }
  if (lp) {
    for (const l of lp.lines) rows.push({ n: l.sr != null ? String(l.sr) : '', room: l.room.toUpperCase(), item: `${l.quoted} x ${l.item}`, placement: l.placed < l.quoted ? `NOT PLACED (${l.placed} of ${l.quoted}) - ${l.placement}` : l.placement, colour: LIGHT_COLORS[l.kind] })
  }
  // crop the empty margin of the page away so the plan prints as large as it can
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
  let x0 = canvas.width, y0 = canvas.height, x1 = 0, y1 = 0
  for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) { const i = 4 * (y * canvas.width + x); if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y } }
  const m = 12
  x0 = Math.max(0, x0 - m); y0 = Math.max(0, y0 - m); x1 = Math.min(canvas.width - 1, x1 + m); y1 = Math.min(canvas.height - 1, y1 + m)
  const cw = x1 - x0 + 1, chh = y1 - y0 + 1
  // a panel beside the drawing: what is marked, and what is NOT placed (so what is left is plain to see)
  const PW = lp ? Math.round(520 * k) : 0
  const out = createCanvas(cw + PW, Math.max(chh, lp ? Math.round(560 * k) : chh))
  const octx = out.getContext('2d')
  octx.fillStyle = '#fff'; octx.fillRect(0, 0, out.width, out.height)
  octx.drawImage(canvas, x0, y0, cw, chh, 0, 0, cw, chh)
  if (lp) drawPanel(octx as never, lp, cw + 16 * k, k, PW - 24 * k, markers.length)
  fs.writeFileSync(`${outBase}.png`, out.toBuffer('image/png'))
  fs.writeFileSync(`${outBase}.json`, JSON.stringify(rows))
  // what the plan could not place or had to flag (kitchen items, no bathroom in the layout, ...), printed under the tables
  fs.writeFileSync(`${outBase}.notes.json`, JSON.stringify([...r.plan.warnings, ...(lp ? lp.notes : [])]))
  console.log(`${markers.length} automation badges + ${lights.length + (lp ? lp.markers.length : 0)} lights`)
}
main().catch(e => { console.error(e); process.exit(1) })
