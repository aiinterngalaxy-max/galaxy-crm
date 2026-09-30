/**
 * Marked layout + summary PDF for the device placement plan.
 *
 * Page 1: the architect's layout with every device drawn on it as a colour-coded numbered badge and a short label.
 * Page 2: the quotation table (Sr, part code, description, count per room, total) and the placement notes.
 *
 * Room outlines are not in the PDF's text, so each room's area is estimated as the region nearer to its label than to
 * any other room's label. Positions are therefore indicative (same wording as on the page) — final positions are set on site.
 */
import type { AllocationMatrix, LayoutFacts, LayoutRoom, PlacedDevice, WiringPlan } from './wiringPlan'

export interface Marker { key: string; x: number; y: number; badge: string; label: string; color: string }

/** Replace auto positions with the ones the user dragged (stored as fractions of the image). */
export function applyOverrides(markers: Marker[], pos: Record<string, { x: number; y: number }> | undefined, imgW: number, imgH: number): Marker[] {
  if (!pos) return markers
  return markers.map(m => (pos[m.key] ? { ...m, x: pos[m.key].x * imgW, y: pos[m.key].y * imgH } : m))
}

const SR_COLORS = ['#2e8b57', '#1f6fd6', '#7b3fb5', '#d32f2f', '#ef7d00', '#0e8f8f', '#222222', '#a0522d', '#c2185b']
const CURTAIN_COLOR = '#8b5a2b'
const LOCK_COLOR = '#c2185b'

/** colour of a quotation row, shared by the badges on the layout and the swatches in the table */
export const rowColor = (matrix: AllocationMatrix, sr: number | undefined): string => {
  const i = matrix.rows.findIndex(r => r.sr === sr)
  return SR_COLORS[(i < 0 ? 0 : i) % SR_COLORS.length]
}

interface Rect { x0: number; y0: number; x1: number; y1: number }

/** Approximate area of each room: the part of the plan nearer to its label than to any other label. */
function roomAreas(rooms: LayoutRoom[], bounds: Rect): Map<string, Rect> {
  const out = new Map<string, Rect>()
  const step = Math.max(4, (bounds.x1 - bounds.x0) / 260)
  for (let y = bounds.y0; y <= bounds.y1; y += step) {
    for (let x = bounds.x0; x <= bounds.x1; x += step) {
      let best = rooms[0], bd = Infinity
      for (const r of rooms) { const d = (r.x - x) ** 2 + (r.y - y) ** 2; if (d < bd) { bd = d; best = r } }
      const c = out.get(best.id)
      if (!c) out.set(best.id, { x0: x, y0: y, x1: x, y1: y })
      else { c.x0 = Math.min(c.x0, x); c.y0 = Math.min(c.y0, y); c.x1 = Math.max(c.x1, x); c.y1 = Math.max(c.y1, y) }
    }
  }
  return out
}

function shortLabel(d: PlacedDevice, hasTv: boolean, roomType: string): string {
  if (d.kind === 'vdp') return 'VIDEO DOOR PHONE'
  if (d.kind === 'lock') return 'MAIN DOOR LOCK'
  if (d.kind === 'curtain') return 'CURTAIN MOTOR'
  if (d.kind === 'ir') return hasTv ? 'IR-RF Controller (under TV)' : roomType === 'bedroom' ? 'IR-RF Controller (bed side - no TV)' : 'IR-RF Controller (seating side)'
  return d.device.replace(/\s*\+\s*/g, '+').replace(/SOCKET/gi, 'SKT').replace(/\s+/g, ' ').trim()
}

/** Where every device of the plan is drawn on the layout image (frame: `imgW` x `imgH`, the same frame the layout labels were read in). */
export function computeMarkers(plan: WiringPlan, facts: LayoutFacts, matrix: AllocationMatrix, imgW: number, imgH: number): Marker[] {
  if (facts.rooms.length === 0) return []
  const k = Math.max(imgW, imgH) / 1500
  const pad = 0.035 * Math.max(imgW, imgH)
  const xs = facts.rooms.map(r => r.x), ys = facts.rooms.map(r => r.y)
  const bounds: Rect = { x0: Math.min(...xs) - pad, y0: Math.min(...ys) - pad, x1: Math.max(...xs) + pad, y1: Math.max(...ys) + pad }
  const areas = roomAreas(facts.rooms, bounds)
  const centroid = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 }
  const markers: Marker[] = []
  const boxes: Array<Rect> = []
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

  const add = (key: string, x: number, y: number, d: PlacedDevice, label: string) => {
    const badge = d.kind === 'curtain' ? 'CM' : d.kind === 'lock' && d.sr == null ? 'DL' : String(d.sr ?? '')
    const color = d.kind === 'curtain' ? CURTAIN_COLOR : d.kind === 'lock' && d.sr == null ? LOCK_COLOR : rowColor(matrix, d.sr)
    const w = (34 + label.length * 6.4) * k, h = 20 * k
    let px = clamp(x, 10 * k, imgW - w - 10 * k), py = clamp(y, 10 * k, imgH - h - 10 * k)
    for (let t = 0; t < 8 && boxes.some(b => px < b.x1 && px + w > b.x0 && py < b.y1 && py + h > b.y0); t++) py += 22 * k
    boxes.push({ x0: px, y0: py, x1: px + w, y1: py + h })
    markers.push({ key, x: px, y: py, badge, label, color })
  }

  const passages = facts.rooms.filter(r => r.type === 'passage' || r.type === 'lobby')
  for (const room of plan.rooms) {
    const lr = facts.rooms.find(r => r.id === room.layoutRoomId)
    if (!lr) continue
    const A = areas.get(lr.id) || { x0: lr.x - 80 * k, y0: lr.y - 80 * k, x1: lr.x + 80 * k, y1: lr.y + 80 * k }
    const w = A.x1 - A.x0, h = A.y1 - A.y0
    const L = { x: lr.x, y: lr.y }
    const tv = facts.tvPoints
      .filter(t => { const near = [...facts.rooms].sort((a, b) => Math.hypot(a.x - t.x, a.y - t.y) - Math.hypot(b.x - t.x, b.y - t.y))[0]; return near?.id === lr.id })
      .sort((a, b) => Math.hypot(a.x - L.x, a.y - L.y) - Math.hypot(b.x - L.x, b.y - L.y))[0]
    const seen: Record<string, number> = {}
    // the bed's head is on the wall opposite the TV; with no TV it goes on the left wall, sockets at both ends of it
    const tvAbove = !!tv && tv.y < L.y - 20 * k, tvBelow = !!tv && tv.y > L.y + 20 * k
    const bedLeft: [number, number] = room.hasTv && tvAbove ? [L.x - 115 * k, L.y + 110 * k] : room.hasTv && tvBelow ? [L.x - 115 * k, L.y - 150 * k] : [L.x - 105 * k, L.y - 150 * k]
    const bedRight: [number, number] = room.hasTv && tvAbove ? [L.x + 80 * k, L.y + 110 * k] : room.hasTv && tvBelow ? [L.x + 80 * k, L.y - 150 * k] : [L.x - 100 * k, L.y - 15 * k]
    room.devices.forEach((d, di) => {
      for (let q = 0; q < d.qty; q++) {
        const slot = d.slot || 'near'
        const i = seen[slot] = (seen[slot] ?? -1) + 1
        let x = L.x, y = L.y
        if (slot === 'entrance') {
          // doors open onto the passage: put it on the room's edge facing the nearest passage (else the middle of the plan)
          const others = passages.filter(p => p.id !== lr.id)
          const T = others.sort((a, b) => Math.hypot(a.x - L.x, a.y - L.y) - Math.hypot(b.x - L.x, b.y - L.y))[0] || centroid
          const dx = T.x - L.x, dy = T.y - L.y
          const tx = dx === 0 ? Infinity : ((dx > 0 ? A.x1 - 14 * k : A.x0 + 14 * k) - L.x) / dx
          const ty = dy === 0 ? Infinity : ((dy > 0 ? A.y1 - 14 * k : A.y0 + 14 * k) - L.y) / dy
          const t = Math.max(0, Math.min(tx, ty))
          x = L.x + dx * t - 15 * k; y = L.y + dy * t - 10 * k
        } else if (slot === 'bedLeft') { [x, y] = bedLeft }
        else if (slot === 'bedRight') { [x, y] = bedRight }
        else if (slot === 'bedSide') { x = L.x - 85 * k; y = L.y - 118 * k }
        else if (slot === 'ir') { x = tv ? tv.x - 15 * k : L.x - 85 * k; y = tv ? tv.y + 24 * k : L.y - 118 * k }
        // sofa faces the TV, so its sockets sit on the wall opposite the TV wall, one at each end of the sofa
        else if (slot === 'sofa') { x = L.x - 170 * k; y = i === 0 ? L.y - 205 * k : L.y + 67 * k }
        else if (slot === 'board') { if (i === 0) { x = L.x - 170 * k; y = L.y - 68 * k } else { x = L.x + 300 * k; y = L.y + 110 * k } }
        else if (slot === 'window') { x = L.x - 97 * k; y = L.y - 233 * k }
        else { x = L.x - 100 * k; y = L.y - 60 * k + i * 22 * k }
        // stay inside this room's area
        x = clamp(x, A.x0 + 4 * k, Math.max(A.x0 + 4 * k, A.x1 - 90 * k)); y = clamp(y, A.y0 + 4 * k, Math.max(A.y0 + 4 * k, A.y1 - 24 * k))
        add(`${room.column}|${di}|${q}`, x, y, d, shortLabel(d, room.hasTv, room.type))
      }
    })
  }

  // VDP and the main door lock go at the main entrance
  const e = facts.mainEntry
  const living = facts.rooms.find(r => r.type === 'living')
  const base = e ? { x: e.x, y: e.y - 60 * k } : living ? { x: (areas.get(living.id)?.x0 ?? living.x) + 20 * k, y: (areas.get(living.id)?.y1 ?? living.y) - 40 * k } : { x: centroid.x, y: centroid.y }
  plan.entrance.forEach((d, i) => { for (let q = 0; q < d.qty; q++) add(`main|${i}|${q}`, base.x - 30 * k + i * 70 * k, base.y - i * 8 * k, d, shortLabel(d, false, '')) })
  return markers
}

const loadImage = (src: string) => new Promise<HTMLImageElement>((resolve, reject) => {
  const img = new Image()
  img.crossOrigin = 'anonymous'
  img.onload = () => resolve(img)
  img.onerror = () => reject(new Error('Could not load the layout image'))
  img.src = src
})

/** The layout image with the markers drawn on it (JPEG data URL) plus its pixel size. */
export async function renderMarkedLayout(imageUrl: string, build: (w: number, h: number) => Marker[]): Promise<{ dataUrl: string; width: number; height: number }> {
  const img = await loadImage(imageUrl)
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth; canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(img, 0, 0)
  const k = Math.max(canvas.width, canvas.height) / 1500
  for (const m of build(canvas.width, canvas.height)) {
    const bw = Math.max(26, 9 * m.badge.length + 12) * k, bh = 16 * k
    ctx.fillStyle = m.color
    ctx.beginPath()
    const r = 3 * k
    ctx.moveTo(m.x + r, m.y); ctx.arcTo(m.x + bw, m.y, m.x + bw, m.y + bh, r); ctx.arcTo(m.x + bw, m.y + bh, m.x, m.y + bh, r)
    ctx.arcTo(m.x, m.y + bh, m.x, m.y, r); ctx.arcTo(m.x, m.y, m.x + bw, m.y, r); ctx.closePath(); ctx.fill()
    ctx.fillStyle = '#fff'; ctx.font = `bold ${11 * k}px Arial, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
    ctx.fillText(m.badge, m.x + bw / 2, m.y + bh / 2 + 0.5 * k)
    ctx.textAlign = 'left'; ctx.font = `bold ${10.5 * k}px Arial, sans-serif`
    ctx.lineWidth = 3 * k; ctx.strokeStyle = 'rgba(255,255,255,0.92)'; ctx.strokeText(m.label, m.x + bw + 4 * k, m.y + bh / 2)
    ctx.fillStyle = m.color; ctx.fillText(m.label, m.x + bw + 4 * k, m.y + bh / 2)
  }
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.92), width: canvas.width, height: canvas.height }
}

/** The notes printed under the table: what was applied and what to double-check. */
export function planNotes(plan: WiringPlan, matrix: AllocationMatrix, hasLayout: boolean): string[] {
  const notes: string[] = []
  const bedrooms = plan.rooms.filter(r => r.type === 'bedroom')
  const nameSr = (d: PlacedDevice) => `${d.device} (Sr ${d.sr})`
  const bed = bedrooms[0]
  if (bed) {
    const at = (slots: string[]) => bed.devices.filter(d => d.slot && slots.includes(d.slot) && d.sr != null).map(nameSr)
    const ent = at(['entrance']), sides = at(['bedLeft', 'bedRight']), ir = bed.devices.find(d => d.kind === 'ir')
    const parts: string[] = []
    if (ent.length) parts.push(`${ent.join(', ')} at the entrance`)
    if (sides.length) parts.push(`${sides.join(' and ')} at the two sides of the bed (sockets left and right of the bed)`)
    if (ir) parts.push(`IR-RF (Sr ${ir.sr}) under the TV, or at the side of the bed when the bedroom has no TV`)
    notes.push(`Placement rules applied in every bedroom: ${parts.join('; ')}.`)
  }
  // "Master Bedroom · Bed 1" -> "Master"; "Living Room · Living" -> "Living"
  const base = (r: { name: string; type: string }) => r.name.split(' · ')[0].replace(/\s*bed\s*room$/i, '').replace(/\s+room$/i, '').trim() || r.name
  const label = (r: { name: string; type: string }) => (r.type === 'bedroom' ? `${base(r)} bedroom` : base(r))
  const cand = plan.rooms.filter(r => r.type === 'living' || r.type === 'bedroom')
  const withTv = cand.filter(r => r.hasTv).map(label), without = cand.filter(r => !r.hasTv).map(label)
  if (hasLayout) {
    notes.push(`TV positions: the architect drew a TV only in ${withTv.length ? withTv.join(' and ') : 'no room'}.${without.length ? ` ${without.join(' and ')} ${without.length > 1 ? 'are' : 'is'} treated as NO TV - if ${without.length > 1 ? 'either gets' : 'it gets'} a TV, move its IR-RF under it.` : ''}`)
  } else {
    notes.push('TV positions: no layout was read, so only the living room is assumed to have a TV - bedrooms are treated as NO TV.')
  }
  const extras: string[] = []
  const cm = plan.rooms.flatMap(r => r.devices.filter(d => d.kind === 'curtain').map(d => `Curtain Motor x${d.qty} (${r.column})`))
  extras.push(...cm)
  const lock = plan.entrance.filter(d => d.kind === 'lock' && d.sr == null).map(d => `MAIN DOOR LOCK x${d.qty} (main door)`)
  extras.push(...lock)
  if (extras.length) notes.push(`Also in the quotation: ${extras.join(' and ')}.`)
  const bedCols = bedrooms.map(r => r.column)
  if (hasLayout && bedrooms.length > 1) notes.push(`${bedCols.join(' / ')} are shown as ${bedrooms.map(base).join(' / ')} bedroom - swap if the client means otherwise.`)
  return notes
}

/** description as printed on the quotation's product page, falling back to the allocation-table name */
function rowDescription(r: { name: string; desc?: string }): string {
  const d = (r.desc || r.name).replace(/\s+/g, ' ')
  return /wall/i.test(r.name) && !/\(/.test(d) ? `${d} (Wall / Table)` : d
}

export interface WiringPdfInput {
  marked: { dataUrl: string; width: number; height: number } | null
  plan: WiringPlan
  matrix: AllocationMatrix
  customer: string
  hasLayout: boolean
}

export async function buildWiringPdf(inp: WiringPdfInput): Promise<Blob> {
  const { jsPDF } = await import('jspdf')
  const W = 1191, H = 842
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: [W, H] })
  if (inp.marked) {
    const s = Math.min(W / inp.marked.width, H / inp.marked.height)
    const iw = inp.marked.width * s, ih = inp.marked.height * s
    doc.addImage(inp.marked.dataUrl, 'JPEG', (W - iw) / 2, (H - ih) / 2, iw, ih)
    doc.addPage([W, H], 'landscape')
  }
  const { matrix } = inp
  const hex = (c: string) => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)] as const
  doc.setTextColor(20); doc.setFont('helvetica', 'normal'); doc.setFontSize(15)
  doc.text(`GALAXY VITRUM AUTOMATION SETUP - ${inp.customer || 'Client'}${matrix.date ? `   (quotation dated ${matrix.date})` : ''}`, 50, 62)
  doc.setFontSize(9); doc.setTextColor(120)
  doc.text('Item names and quantities exactly as in the quotation. Positions on the plan are indicative; final positions are set on site.', 50, 84)

  const colX0 = 560, colStep = Math.min(75, 260 / Math.max(1, matrix.columns.length))
  const totalX = colX0 + colStep * matrix.columns.length + 20
  const hy = 120
  doc.setFontSize(9); doc.setTextColor(110)
  doc.text('Sr.', 50, hy); doc.text('Part code', 90, hy); doc.text('Description (quotation)', 190, hy)
  matrix.columns.forEach((c, i) => doc.text(c, colX0 + i * colStep, hy, { align: 'center' }))
  doc.text('Total', totalX, hy, { align: 'center' })
  let y = 148
  const colTotals = matrix.columns.map(() => 0)
  let grand = 0
  for (const r of matrix.rows) {
    const [cr, cg, cb] = hex(rowColor(matrix, r.sr))
    doc.setFillColor(cr, cg, cb); doc.roundedRect(50, y - 11, 30, 15, 2, 2, 'F')
    doc.setTextColor(255); doc.setFontSize(8.5); doc.text(String(r.sr), 65, y, { align: 'center' })
    doc.setTextColor(30); doc.setFontSize(9.5)
    doc.text(r.code || (/ir/i.test(r.name) ? 'IR RF' : /vdp/i.test(r.name) ? 'VDP' : ''), 90, y)
    doc.text(rowDescription(r), 190, y)
    r.counts.forEach((c, i) => { colTotals[i] += c; doc.text(c ? String(c) : '-', colX0 + i * colStep, y, { align: 'center' }) })
    const tot = r.counts.reduce((a, b) => a + b, 0); grand += tot
    doc.text(String(tot), totalX, y, { align: 'center' })
    y += 27.5
  }
  y += 6
  doc.setTextColor(30); doc.text('TOTAL PANELS / ITEMS', 190, y)
  colTotals.forEach((c, i) => doc.text(String(c), colX0 + i * colStep, y, { align: 'center' }))
  doc.text(String(grand), totalX, y, { align: 'center' })

  y += 40
  doc.setFontSize(9); doc.setTextColor(60)
  for (const note of planNotes(inp.plan, matrix, inp.hasLayout)) {
    const lines = doc.splitTextToSize(note, W - 100) as string[]
    doc.text(lines, 50, y); y += lines.length * 13 + 6
  }
  return doc.output('blob')
}
