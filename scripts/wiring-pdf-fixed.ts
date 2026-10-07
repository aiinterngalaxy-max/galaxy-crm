/**
 * Placement picture for a layout that was marked by hand from the drawing itself (rotated wings, named rooms, a legend
 * with switch boards / COB lights / linear lights ...): every item comes with its own position instead of from the
 * placement engine. Same look as wiring-pdf.ts: numbered badge + device name beside it, lights as dots, rooms named.
 *
 *   npx tsx scripts/wiring-pdf-fixed.ts <handmarked/x_fixed.json> <layout.pdf> <out-without-extension>
 *
 * The data file holds: frame, rooms [{name,x,y}], autos [{room,badge,item,placement,x,y,label,color}], dots [{room,kind,item,
 * placement,x,y}] (COB / linear lights) and tracks [{x,y}]. Writes <out>.png, <out>.json (table rows) and <out>.notes.json.
 */
import fs from 'node:fs'
import { createCanvas } from '@napi-rs/canvas'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import { drawMarkers, type Marker } from '../src/lib/wiringMarkup'

const [dataPath, layoutPath, outBase] = process.argv.slice(2)
interface Auto { room: string; badge: string; item: string; placement: string; x: number; y: number; label: string; color: string }
interface Dot { room: string; kind: 'COB' | 'LZ'; item: string; placement: string; x: number; y: number }
const d: { frame: { w: number; h: number }; rooms: Array<{ name: string; x: number; y: number }>; autos: Auto[]; dots: Dot[]; tracks: Array<{ x: number; y: number }>; notes?: string[]; nothing?: string[] } = JSON.parse(fs.readFileSync(dataPath, 'utf8'))
const COB_COLOUR = '#00838f', LZ_COLOUR = '#ef6c00'
const ROOM_COLOUR = (name: string) => /living|dining/i.test(name) ? '#1f6fd6' : /bhavik/i.test(name) ? '#7b3fb5' : /divya/i.test(name) ? '#d32f2f' : /master|ashok/i.test(name) ? '#ef7d00' : '#6b6b6b'

async function main() {
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(layoutPath)), verbosity: 0 }).promise
  const page = await pdf.getPage(1)
  const base = page.getViewport({ scale: 1 })
  const vp = page.getViewport({ scale: 1500 / Math.max(base.width, base.height) })
  const canvas = createCanvas(d.frame.w, d.frame.h)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvas: canvas as never, canvasContext: ctx as never, viewport: vp, intent: 'print' }).promise
  const k = 1

  // automation badges
  const bw = (b: string) => Math.max(26, 9 * b.length + 12)
  const markers: Marker[] = d.autos.map((a, i) => ({ key: `auto|${i}`, x: a.x - bw(a.badge) / 2, y: a.y - 8, badge: a.badge, color: a.color, label: a.label }))
  const trackMarkers: Marker[] = d.tracks.map((t, i) => ({ key: `track|${i}`, x: t.x - bw('TR') / 2, y: t.y - 8, badge: 'TR', color: '#222222', label: 'TRACK 2M' }))

  // light dots first (under the badges)
  for (const p of d.dots) {
    ctx.beginPath(); ctx.arc(p.x, p.y, 7, 0, Math.PI * 2)
    ctx.fillStyle = p.kind === 'COB' ? COB_COLOUR : LZ_COLOUR; ctx.fill()
    ctx.lineWidth = 1.8; ctx.strokeStyle = '#fff'; ctx.stroke()
  }
  drawMarkers(ctx as never, [...markers, ...trackMarkers], canvas.width, canvas.height)

  // room names: a tag near each room's label point, on the free spot
  const taken: number[][] = []
  for (const m of [...markers, ...trackMarkers]) taken.push([m.x, m.y, m.x + bw(m.badge) + 8 + (m.label?.length || 0) * 6.2, m.y + 16])
  for (const p of d.dots) taken.push([p.x - 8, p.y - 8, p.x + 8, p.y + 8])
  const overlap = (a: number[], b: number[]) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))
  const has = (room: string) => d.autos.some(a => a.room === room) || d.dots.some(p => p.room === room)
  const nothing = new Set(d.nothing || ['Kitchen'])
  for (const r of d.rooms) {
    // a tag only for rooms that get automation (and the kitchen / guest room, which get none): the drawing prints the other names
    if (!d.autos.some(x => x.room === r.name) && !nothing.has(r.name) && !/guest room/i.test(r.name)) continue
    const note = nothing.has(r.name) ? ' - NOTHING PLACED' : (!has(r.name) ? ' - NOTHING QUOTED' : '')
    const text = r.name.toUpperCase() + note
    ctx.font = 'bold 12px Arial, sans-serif'
    const pw = ctx.measureText(text).width + 12, ph = 19
    const cands: Array<[number, number]> = [[-pw / 2, -34], [-pw / 2, 14], [-pw / 2, -58], [-pw / 2, 38], [-pw - 10, -9], [10, -9], [-pw / 2, -82], [-pw / 2, 62]]
    let best: [number, number] = [r.x + cands[0][0], r.y + cands[0][1]], bs = Infinity
    for (const [ox, oy] of cands) { const rect = [r.x + ox, r.y + oy, r.x + ox + pw, r.y + oy + ph]; const sc = taken.reduce((s, t) => s + overlap(rect, t), 0); if (sc < bs) { bs = sc; best = [r.x + ox, r.y + oy] } }
    taken.push([best[0], best[1], best[0] + pw, best[1] + ph])
    ctx.fillStyle = nothing.has(r.name) || !has(r.name) ? '#6b6b6b' : ROOM_COLOUR(r.name)
    ctx.fillRect(best[0], best[1], pw, ph)
    ctx.fillStyle = '#fff'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(text, best[0] + 6, best[1] + ph / 2)
  }

  // key for the dots
  const kx = 30, ky = 925
  ctx.font = 'bold 12px Arial, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'
  ctx.beginPath(); ctx.arc(kx, ky, 6.5, 0, Math.PI * 2); ctx.fillStyle = COB_COLOUR; ctx.fill(); ctx.fillStyle = '#222'; ctx.fillText('COB light EGL 901 (Zigbee driver)', kx + 12, ky)
  ctx.beginPath(); ctx.arc(kx + 260, ky, 6.5, 0, Math.PI * 2); ctx.fillStyle = LZ_COLOUR; ctx.fill(); ctx.fillStyle = '#222'; ctx.fillText('Linear light EGL 124-6 (Zigbee driver)', kx + 272, ky)

  // table rows, grouped by room: automation items one by one, lights as "N x"
  const rows: Array<{ n: string; room: string; item: string; placement: string; colour: string }> = []
  const order = ['Living Room', 'Dining', 'Bhavik Bedroom', 'Bhavik Bath', 'Divya Bedroom', 'Divya Toilet', 'Master Bedroom', 'Master Toilet']
  const roomSet = [...new Set([...order, ...d.dots.map(p => p.room)])]
  for (const room of roomSet) {
    for (const a of d.autos.filter(a => a.room === room)) rows.push({ n: a.badge, room: room.toUpperCase(), item: a.item, placement: a.placement, colour: ROOM_COLOUR(room) })
    const g = new Map<string, { p: Dot; n: number }>()
    for (const p of d.dots.filter(p => p.room === room)) { const e = g.get(p.item); if (e) e.n++; else g.set(p.item, { p, n: 1 }) }
    for (const { p, n } of g.values()) rows.push({ n: p.kind === 'COB' ? '2' : '2b', room: room.toUpperCase(), item: `${n} x ${p.item}`, placement: p.placement, colour: ROOM_COLOUR(room) })
  }
  rows.push({ n: 'TR', room: 'LIVING ROOM', item: '6 x Smart magnetic track GAMT20-02TR, 2 M, black', placement: 'Along the two track-light frames drawn in the living room (TRACK LIGHT symbol)', colour: ROOM_COLOUR('Living') })
  fs.writeFileSync(`${outBase}.json`, JSON.stringify(rows))
  fs.writeFileSync(`${outBase}.notes.json`, JSON.stringify(d.notes || []))

  // crop the empty margin
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
  let x0 = canvas.width, y0 = canvas.height, x1 = 0, y1 = 0
  for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) { const i = 4 * (y * canvas.width + x); if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y } }
  x0 = Math.max(0, x0 - 8); y0 = Math.max(0, y0 - 8); x1 = Math.min(canvas.width - 1, x1 + 8); y1 = Math.min(canvas.height - 1, y1 + 8)
  const out = createCanvas(x1 - x0 + 1, y1 - y0 + 1)
  out.getContext('2d').drawImage(canvas, x0, y0, x1 - x0 + 1, y1 - y0 + 1, 0, 0, x1 - x0 + 1, y1 - y0 + 1)
  fs.writeFileSync(`${outBase}.png`, out.toBuffer('image/png'))
  console.log(`${d.autos.length} automation badges, ${d.dots.length} light dots, ${d.tracks.length} tracks, ${rows.length} table rows`)
  void k
}
main().catch(e => { console.error(e); process.exit(1) })
