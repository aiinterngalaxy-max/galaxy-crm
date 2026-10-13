/**
 * Marked layout + summary PDF for the device placement plan.
 *
 * Page 1: the architect's layout with every device drawn on it as a colour-coded numbered badge and a short label.
 * Page 2: the quotation table (Sr, part code, description, count per room, total) and the placement notes.
 *
 * Room outlines come from the drawn walls when there are any (wiringGeometry); otherwise each room's area is estimated as
 * the region nearer to its label than to any other room's label. A quotation room that is not on the layout at all is drawn
 * as a labelled group so no quoted item goes missing. Positions are indicative — final positions are set on site.
 */
import { isUsefulPriceTable, parseDevice, UNASSIGNED } from './wiringPlan'
import type { AllocationMatrix, LayoutFacts, LayoutRoom, MatrixRow, PlacedDevice, PlanRoom, PriceRow, PriceTable, Slot, WiringPlan } from './wiringPlan'
import type { LightLine } from './lightPlacement'
import { buildWallMap, roomBox, rayToWall, doorGaps, wallRectsFromPixels, roomRegions, localBox, type Box, type Gap, type Region, type Side, type WallMap } from './wiringGeometry'

/** a device badge, or (shape 'dot') a light of the lighting page: a dot whose top-left corner is (x, y), 14 px across at the 1500 px scale */
export interface Marker { key: string; x: number; y: number; badge: string; label: string; color: string; shape?: 'dot' }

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
  if (d.kind === 'ir') return hasTv ? 'IR-RF Controller (under TV)' : roomType === 'bedroom' ? 'IR-RF Controller (bed side)' : 'IR-RF Controller (seating side)'
  // the bracketed spec text ("(4-scenario + 4-load)") stays in the table; the drawing only needs the name
  return d.device.replace(/\s*\([^)]*\)/g, '').replace(/\s*\+\s*/g, '+').replace(/SOCKET/gi, 'SKT').replace(/\s+/g, ' ').trim()
}

// ── Geometry-based placement ──────────────────────────────────────────────────

interface Geo { wm: WallMap; boxes: Map<string, Box | null>; s: number; outside?: Uint8Array }
const geoCache = new WeakMap<LayoutFacts, Geo | null>()

/** Room boxes (from the drawn walls) and the drawing scale in px per foot, or null for layouts without wall data. */
function geometry(facts: LayoutFacts): Geo | null {
  if (geoCache.has(facts)) return geoCache.get(facts) ?? null
  let g: Geo | null = null
  if (facts.walls?.length && facts.frame) {
    const wm = buildWallMap(facts.walls, facts.frame.w, facts.frame.h)
    const boxes = new Map<string, Box | null>()
    const ratios: number[] = []
    let regions: Region[] | null = null
    for (const r of facts.rooms) {
      let b = r.box || (r.hint ? null : roomBox(wm, r.x, r.y))
      // an open room (living open to the entry, an open kitchen): the wall region its name is in, cut down to the
      // rectangle of open floor around the name so it does not take in the neighbouring room
      if (!b && r.type !== 'balcony' && !r.hint) {
        regions = regions || roomRegions(wm)
        const g = regions.filter(x => r.x >= x.box.x0 && r.x <= x.box.x1 && r.y >= x.box.y0 && r.y <= x.box.y1).sort((p, q) => p.area - q.area)[0]
        if (g) { const lb = localBox(wm, r.x, r.y, g.box); b = (lb.x1 - lb.x0) * (lb.y1 - lb.y0) >= 0.15 * g.area ? lb : g.box }
      }
      // a box that does not even contain the room's own label is not this room (walls drawn at an angle give one shared
      // bounding box for every room of a wing): the room is then placed from its label and the layout's boards
      if (b && !r.box && (r.x < b.x0 - 6 || r.x > b.x1 + 6 || r.y < b.y0 - 6 || r.y > b.y1 + 6)) b = null
      boxes.set(r.id, b)
      // a closed room's area over its printed size gives px per foot squared (open-plan regions come out far too big and are skipped)
      if (b && r.ft) { const ratio = Math.sqrt(((b.x1 - b.x0) * (b.y1 - b.y0)) / (r.ft.w * r.ft.h)); if (ratio > 12 && ratio < 30) ratios.push(ratio) }
    }
    // the same box handed to three or more rooms is a region that was never one room
    const shared = new Map<string, number>()
    for (const b of boxes.values()) if (b) { const k = [b.x0, b.y0, b.x1, b.y1].map(Math.round).join(','); shared.set(k, (shared.get(k) || 0) + 1) }
    for (const [id, b] of boxes) if (b && (shared.get([b.x0, b.y0, b.x1, b.y1].map(Math.round).join(',')) || 0) >= 3 && facts.rooms.find(r => r.id === id)?.type !== 'living') boxes.set(id, null)
    carveOverlaps(facts, boxes)
    // no printed sizes: take a bedroom to be about 12 ft x 12.5 ft
    if (!ratios.length) {
      for (const r of facts.rooms) {
        const b = boxes.get(r.id)
        if (b && r.type === 'bedroom') { const ratio = Math.sqrt(((b.x1 - b.x0) * (b.y1 - b.y0)) / 150); if (ratio > 10 && ratio < 32) ratios.push(ratio) }
      }
    }
    ratios.sort((a, b) => a - b)
    g = { wm, boxes, s: ratios.length ? ratios[Math.floor(ratios.length / 2)] : 20 }
  }
  geoCache.set(facts, g)
  return g
}

/**
 * Where walls are not drawn (an open kitchen), a room's box can take in the kitchen next to it. When a kitchen's name lies
 * inside another room's box (or a neighbour's name inside the kitchen's), the box is cut back to the kitchen's edge (or
 * to just short of the name), on the side the name is on.
 */
function carveOverlaps(facts: LayoutFacts, boxes: Map<string, Box | null>) {
  const named = facts.rooms.filter(r => !r.auto)
  const inside = (b: Box, x: number, y: number) => x > b.x0 && x < b.x1 && y > b.y0 && y < b.y1
  for (const a of named) {
    let A = boxes.get(a.id)
    if (!A) continue
    for (const b of named) {
      if (b === a || !inside(A, b.x, b.y)) continue
      // only kitchens are separated this way (nothing may go in one): a room is cut back from a kitchen inside its box,
      // and a kitchen's box from its neighbours
      if (a.type !== 'kitchen' && b.type !== 'kitchen') continue
      const B = boxes.get(b.id)
      const ownB = B && !inside(B, a.x, a.y) ? B : null
      const horizontal = Math.abs(b.x - a.x) >= Math.abs(b.y - a.y)
      const next: Box = { ...A }
      if (horizontal) {
        if (b.x < a.x) next.x0 = ownB ? Math.max(A.x0, ownB.x1) : b.x + 20; else next.x1 = ownB ? Math.min(A.x1, ownB.x0) : b.x - 20
      } else {
        if (b.y < a.y) next.y0 = ownB ? Math.max(A.y0, ownB.y1) : b.y + 20; else next.y1 = ownB ? Math.min(A.y1, ownB.y0) : b.y - 20
      }
      // never cut a room down past its own name
      if (next.x1 - next.x0 > 40 && next.y1 - next.y0 > 40 && inside(next, a.x, a.y)) A = next
    }
    boxes.set(a.id, A)
  }
}

/** Each room's box on the layout (from its walls), for checking placements; null when the layout has no wall data. */
export function layoutRoomBoxes(facts: LayoutFacts): Map<string, Box | null> | null {
  return geometry(facts)?.boxes ?? null
}

/** The layout's wall map (null without wall data), for checking placements. */
export function layoutWallMap(facts: LayoutFacts): WallMap | null {
  return geometry(facts)?.wm ?? null
}

/** badge size on the drawing, in px at the 1500 px layout scale */
export const BADGE_W = 30
export const BADGE_H = 18

/**
 * Switches and sockets are fixed on a wall: key switches, switch panels / modules (2M, 4M ... gang), sockets, dimmers.
 * Everything else keeps its own rule — IR under the TV / beside the bed, VDP and lock at the main door, curtain motor at
 * the curtain wall, presence sensor at the centre of the bathroom, hub in the room.
 */
export function isWallDevice(d: { kind?: string; device?: string }): boolean {
  if (d.kind === 'entrance' || d.kind === 'keys' || d.kind === 'socket') return true
  if (d.kind !== 'panel') return false
  return /\d+\s*m\b|switch|socket|skt|gang|dimm|knob/i.test(d.device || '')
}

/** a wall line, not a symbol: part of a straight run of wall pixels at least 24 px long (fans / lights are curves) */
function isWallLine(wm: WallMap, x: number, y: number): boolean {
  const at = (px: number, py: number) => px >= 0 && py >= 0 && px < wm.w && py < wm.h && wm.wall[py * wm.w + px] === 1
  if (!at(x, y)) return false
  let hz = 1, vt = 1
  for (let t = 1; t <= 30 && at(x - t, y); t++) hz++
  for (let t = 1; t <= 30 && at(x + t, y); t++) hz++
  for (let t = 1; t <= 30 && at(x, y - t); t++) vt++
  for (let t = 1; t <= 30 && at(x, y + t); t++) vt++
  return hz >= 24 || vt >= 24
}

/**
 * The badge at (x, y) moved the least distance that puts it against a wall line of its own room (searching outward
 * from the badge, ring by ring, inside `room` when given) — beside a door, that is the wall piece next to the door.
 * Null when no wall line is within reach (then it stays where it was).
 */
export function snapToWall(wm: WallMap, x: number, y: number, w: number, h: number, room?: Box | null, margin = 30): { x: number; y: number; side: Side } | null {
  // start inside the room, so the nearest wall is one of the room's own
  if (room) {
    x = Math.min(Math.max(x, room.x0), Math.max(room.x0, room.x1 - w))
    y = Math.min(Math.max(y, room.y0), Math.max(room.y0, room.y1 - h))
  }
  const inRoom = (px: number, py: number) => !room || (px >= room.x0 - margin && px <= room.x1 + margin && py >= room.y0 - margin && py <= room.y1 + margin)
  const reach = 400
  for (let r = 0; r <= reach; r += 2) {
    const x0 = Math.round(x - r), y0 = Math.round(y - r), x1 = Math.round(x + w + r), y1 = Math.round(y + h + r)
    let hitX = -1, hitY = -1
    for (let t = x0; t <= x1 && hitX < 0; t += 2) {
      if (inRoom(t, y0) && isWallLine(wm, t, y0)) { hitX = t; hitY = y0 } else if (inRoom(t, y1) && isWallLine(wm, t, y1)) { hitX = t; hitY = y1 }
    }
    for (let t = y0; t <= y1 && hitX < 0; t += 2) {
      if (inRoom(x0, t) && isWallLine(wm, x0, t)) { hitX = x0; hitY = t } else if (inRoom(x1, t) && isWallLine(wm, x1, t)) { hitX = x1; hitY = t }
    }
    if (hitX < 0) continue
    // shift just enough that the wall line meets the badge's edge (2 px gap)
    const sx = hitX < x ? hitX + 2 - x : hitX > x + w ? hitX - 2 - (x + w) : 0
    const sy = hitY < y ? hitY + 2 - y : hitY > y + h ? hitY - 2 - (y + h) : 0
    const side: Side = Math.abs(sx) >= Math.abs(sy) ? (sx < 0 ? 'left' : 'right') : (sy < 0 ? 'top' : 'bottom')
    return { x: x + sx, y: y + sy, side }
  }
  return null
}

/**
 * How far (px) the badge is from the nearest wall line: 0 when any wall line touches the badge or comes within reach of
 * it (a panel beside a door or a window, against the wall's end, is on the wall). Checks rings around the badge box.
 */
export function badgeWallGap(wm: WallMap, x: number, y: number, w: number, h: number, max = 120): number {
  const hit = (px: number, py: number) => isWallLine(wm, Math.round(px), Math.round(py))
  for (let r = 0; r <= max; r += 2) {
    const x0 = x - r, y0 = y - r, x1 = x + w + r, y1 = y + h + r
    for (let t = x0; t <= x1; t += 2) if (hit(t, y0) || hit(t, y1)) return r
    for (let t = y0; t <= y1; t += 2) if (hit(x0, t) || hit(x1, t)) return r
  }
  return max
}

/** Tunable placement constants (px at the layout's own scale unless noted). */
export const PLACE = {
  bedSpanV: 6.6,      // ft between the two bed-side sockets when the bed head is on a left/right wall
  bedSpanH: 9.5,      // ... on a top/bottom wall
  bedShiftV: -0.13,   // bed centre along a side wall, as a fraction of the room height from the middle
  bedShiftH: 0.08,    // ... along a top/bottom wall, fraction of room width
  doorDepth: 79,      // 2M distance from the door wall
  irBedDx: 18, irBedDy: 33,
  sofaTop: 27,
}

const opposite = (s: Side): Side => (s === 'left' ? 'right' : s === 'right' ? 'left' : s === 'top' ? 'bottom' : 'top')
const nearestSide = (b: Box, p: { x: number; y: number }): Side => {
  const d: Array<[Side, number]> = [['left', Math.abs(p.x - b.x0)], ['right', Math.abs(p.x - b.x1)], ['top', Math.abs(p.y - b.y0)], ['bottom', Math.abs(p.y - b.y1)]]
  return d.sort((a, c) => a[1] - c[1])[0][0]
}

/**
 * Placement from the switch boards a layout draws, for rooms whose walls cannot be read (a wing drawn at an angle, walls
 * that do not close). The boards are the layout's own: nothing is invented, and a kitchen's boards are never used.
 *  - bedroom : the two boards nearest the room's BED mark are the left / right bed-side panels, the board nearest the
 *              circulation (passage / living) is the entrance panel
 *  - living  : the board nearest where you enter (ENT / main entry) is the main-door switch, then the two boards furthest
 *              apart are the two ends of the sofa, the rest the room's own board
 *  - others  : the room's nearest free boards, in order
 */
export function boardSlots(
  room: PlanRoom, lr: LayoutRoom, facts: LayoutFacts, used: Set<number>, exclude: (x: number, y: number) => boolean, reach: number,
): Partial<Record<Slot, Array<[number, number]>>> {
  const boards = facts.boards || []
  const d2 = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1])
  const free = () => boards.map((b, i) => ({ b, i })).filter(({ b, i }) => !used.has(i) && !exclude(b[0], b[1]))
  const take = (i: number) => { used.add(i); return [boards[i][0], boards[i][1]] as [number, number] }
  const nearest = (to: number[], n: number, within = reach) =>
    free().map(o => ({ ...o, d: d2(o.b, to) })).filter(o => o.d <= within).sort((p, q) => p.d - q.d).slice(0, n)
  const out: Partial<Record<Slot, Array<[number, number]>>> = {}
  const circulation = facts.rooms.filter(r => (r.type === 'passage' || r.type === 'lobby' || r.type === 'living') && r.id !== lr.id)
  if (room.type === 'bedroom') {
    const beds = (facts.beds || []).filter(p => {
      const own = [...facts.rooms].filter(r => r.type === 'bedroom').sort((a, b) => d2([a.x, a.y], p) - d2([b.x, b.y], p))[0]
      return own?.id === lr.id
    })
    const bed = beds.sort((a, b) => d2(a, [lr.x, lr.y]) - d2(b, [lr.x, lr.y]))[0] || [lr.x, lr.y]
    const pair = nearest(bed, 2, reach * 1.2)
    if (pair.length === 2) { out.bedLeft = [take(pair[0].i)]; out.bedRight = [take(pair[1].i)]; out.bedSide = [out.bedLeft[0], out.bedRight[0]] }
    else if (pair.length === 1) { out.bedLeft = [take(pair[0].i)]; out.bedSide = [out.bedLeft[0]] }
    const door = circulation.sort((a, b) => d2([a.x, a.y], [lr.x, lr.y]) - d2([b.x, b.y], [lr.x, lr.y]))[0]
    const ent = nearest([lr.x, lr.y], 99, reach * 1.3).sort((p, q) => d2(p.b, door ? [door.x, door.y] : [lr.x, lr.y]) - d2(q.b, door ? [door.x, door.y] : [lr.x, lr.y]))[0]
    if (ent) out.entrance = [take(ent.i)]
    out.near = nearest([lr.x, lr.y], 2, reach).map(o => take(o.i))
    return out
  }
  if (room.type === 'living') {
    const entry = facts.mainEntry
    const around = nearest([lr.x, lr.y], 99, reach * 1.35)
    const door = entry ? [...around].sort((p, q) => d2(p.b, [entry.x, entry.y]) - d2(q.b, [entry.x, entry.y]))[0] : around[0]
    if (door) out.mainDoor = [take(door.i)]
    // the sofa's two ends: the leftmost and rightmost boards that belong to the living room (a board nearer the dining
    // room's label is the dining room's)
    const dinings = facts.rooms.filter(r => r.type === 'dining' && r.id !== lr.id)
    const rest = around.filter(o => !used.has(o.i) && !dinings.some(r => d2(o.b, [r.x, r.y]) + 20 < d2(o.b, [lr.x, lr.y])))
    const byX = [...rest].sort((p, q) => p.b[0] - q.b[0])
    if (byX.length >= 2) out.sofa = [take(byX[0].i), take(byX[byX.length - 1].i)]
    out.board = nearest([lr.x, lr.y], 3, reach * 1.35).map(o => take(o.i))
    out.entrance = out.board
    return out
  }
  const mine = nearest([lr.x, lr.y], 4, reach).map(o => take(o.i))
  out.entrance = mine; out.board = mine; out.near = mine
  return out
}

/** Where every device of the plan is drawn on the layout (frame: `imgW` x `imgH`, the same frame the layout labels were read in). */
export function computeMarkers(plan: WiringPlan, facts: LayoutFacts, matrix: AllocationMatrix, imgW: number, imgH: number): Marker[] {
  const k = Math.max(imgW, imgH) / 1500
  const pad = 0.035 * Math.max(imgW, imgH)
  const geo = geometry(facts)
  // the drawing's extent: the walls when known, else the room labels, else the whole image
  const wallBounds = facts.walls?.length
    ? facts.walls.reduce<Rect>((b, [x0, y0, x1, y1]) => ({ x0: Math.min(b.x0, x0), y0: Math.min(b.y0, y0), x1: Math.max(b.x1, x1), y1: Math.max(b.y1, y1) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity })
    : null
  const xs = facts.rooms.map(r => r.x), ys = facts.rooms.map(r => r.y)
  const bounds: Rect = wallBounds || (xs.length
    ? { x0: Math.min(...xs) - pad, y0: Math.min(...ys) - pad, x1: Math.max(...xs) + pad, y1: Math.max(...ys) + pad }
    : { x0: imgW * 0.08, y0: imgH * 0.08, x1: imgW * 0.92, y1: imgH * 0.92 })
  const areas = facts.rooms.length ? roomAreas(facts.rooms, bounds) : new Map<string, Rect>()
  const centroid = { x: (bounds.x0 + bounds.x1) / 2, y: (bounds.y0 + bounds.y1) / 2 }
  const markers: Marker[] = []
  const boxes: Array<Rect> = []
  const boardsUsed = new Set<number>()
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

  const kitchens = kitchenZones(plan, facts)
  const inKitchen = (x: number, y: number) => kitchens.some(z => z.inside(x, y))
  // a kitchen with no wall box is its label point and the area round it
  const kitchenSpot = (x: number, y: number) => inKitchen(x, y) || facts.rooms.some(r => r.type === 'kitchen' && !(geo?.boxes.get(r.id) || r.box) && Math.hypot(r.x - x, r.y - y) < 110 * k)
  /** a badge in a kitchen (or against its wall) is moved out of it the shortest way, staying in its own room when known */
  const outOfKitchen = (px: number, py: number, w: number, h: number, room: Box | null): [number, number] => {
    const c = () => [px + w / 2, py + h / 2] as const
    if (!inKitchen(...c())) return [px, py]
    let best: [number, number] | null = null, bd = Infinity
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (let t = 8; t <= 600; t += 8) {
        const nx = px + dx * t, ny = py + dy * t, cx = nx + w / 2, cy = ny + h / 2
        if (room && (cx < room.x0 || cx > room.x1 || cy < room.y0 || cy > room.y1)) continue
        if (inKitchen(cx, cy)) continue
        if (t < bd) { bd = t; best = [nx + dx * 12, ny + dy * 12] }
        break
      }
    }
    return best || [px, py]
  }
  /** a room's usable area with any bordering kitchen (and its wall) cut away */
  const awayFromKitchens = (room: Box | null): Box | null => {
    if (!room) return room
    const r = { ...room }
    for (const z of kitchens) {
      const k0 = { x0: z.box.x0 - 32, y0: z.box.y0 - 32, x1: z.box.x1 + 32, y1: z.box.y1 + 32 }
      if (k0.x1 <= r.x0 || k0.x0 >= r.x1 || k0.y1 <= r.y0 || k0.y0 >= r.y1) continue
      // cut on the side the kitchen is on (the cut that keeps the most of the room)
      const cuts: Box[] = [{ ...r, x0: Math.max(r.x0, k0.x1) }, { ...r, x1: Math.min(r.x1, k0.x0) }, { ...r, y0: Math.max(r.y0, k0.y1) }, { ...r, y1: Math.min(r.y1, k0.y0) }]
        .filter(c => c.x1 - c.x0 > 40 && c.y1 - c.y0 > 40)
      const best = cuts.sort((p, q) => (q.x1 - q.x0) * (q.y1 - q.y0) - (p.x1 - p.x0) * (p.y1 - p.y0))[0]
      if (best) Object.assign(r, best)
    }
    return r
  }
  const add = (key: string, x: number, y: number, d: PlacedDevice, label: string, onWall = true, roomBox0: Box | null = null) => {
    const room = onWall ? awayFromKitchens(roomBox0) : roomBox0
    // trimmed away from a kitchen: its walls must be found inside the trimmed room, not on the kitchen side
    const reach = room && roomBox0 && (room.x0 !== roomBox0.x0 || room.x1 !== roomBox0.x1 || room.y0 !== roomBox0.y0 || room.y1 !== roomBox0.y1) ? 4 : 30
    const badge = d.kind === 'curtain' ? 'CM' : d.kind === 'lock' && d.sr == null ? 'DL' : String(d.sr ?? '')
    const color = d.kind === 'curtain' ? CURTAIN_COLOR : d.kind === 'lock' && d.sr == null ? LOCK_COLOR : rowColor(matrix, d.sr)
    // only the badges themselves are kept apart; label text may run over the drawing (and each other) as on a hand-marked plan
    const w = BADGE_W * k, h = BADGE_H * k
    let px = clamp(x, 6 * k, imgW - w - 6 * k)
    let py = clamp(y, 6 * k, imgH - h - 6 * k)
    if (onWall) [px, py] = outOfKitchen(px, py, w, h, room)
    // a switch or socket goes on a switch board the layout itself draws in its room: the nearest free one
    let onBoard = false
    if (onWall && isWallDevice(d) && facts.boards?.length && room) {
      const cx = px + w / 2, cy = py + h / 2, m = 14 * k
      let bi = -1, bd = Infinity
      facts.boards.forEach(([bx, by], i) => {
        if (boardsUsed.has(i) || bx < room.x0 - m || bx > room.x1 + m || by < room.y0 - m || by > room.y1 + m || inKitchen(bx, by)) return
        const dist = Math.hypot(bx - cx, by - cy)
        if (dist < bd) { bd = dist; bi = i }
      })
      if (bi >= 0) {
        const [bx, by] = facts.boards[bi]
        boardsUsed.add(bi)
        // the badge sits beside the board, on the room's side of it
        px = clamp(bx > (room.x0 + room.x1) / 2 ? bx - w - 3 * k : bx + 7 * k, 0, imgW - w)
        py = clamp(by - h / 2, 0, imgH - h)
        onBoard = true
      }
    }
    // switches, sockets, panels, IR, VDP, locks... are fixed on a wall: never left floating in a room
    // (one already against a wall stays exactly where the placement rules put it)
    const floating = !onBoard && onWall && isWallDevice(d) && geo && badgeWallGap(geo.wm, px, py, w, h) > 10 * k
    const wall = floating && geo ? snapToWall(geo.wm, px, py, w, h, room, reach) : null
    if (wall) { px = clamp(wall.x, 0, imgW - w); py = clamp(wall.y, 0, imgH - h) }
    // a badge that would overlap another moves to the nearest free spot — for a wall device, only to a spot that is
    // still against a wall (sliding along it), never out into the room
    const overlaps = (x: number, y: number) => boxes.some(b => x < b.x1 && x + w > b.x0 && y < b.y1 && y + h > b.y0)
    if (overlaps(px, py)) {
      const mustTouch = onWall && isWallDevice(d) && geo && badgeWallGap(geo.wm, px, py, w, h) <= 10 * k
      const along = wall && (wall.side === 'top' || wall.side === 'bottom') ? 'x' : 'y'
      let moved = false
      for (let t = 1; t <= 10 && !moved; t++) {
        const steps: Array<[number, number]> = along === 'x'
          ? [[t * (w + 4 * k), 0], [-t * (w + 4 * k), 0], [0, t * (h + 3 * k)], [0, -t * (h + 3 * k)]]
          : [[0, t * (h + 3 * k)], [0, -t * (h + 3 * k)], [t * (w + 4 * k), 0], [-t * (w + 4 * k), 0]]
        for (const [sx, sy] of steps) {
          const nx = clamp(px + sx, 0, imgW - w), ny = clamp(py + sy, 0, imgH - h)
          if (overlaps(nx, ny)) continue
          if (mustTouch && geo && badgeWallGap(geo.wm, nx, ny, w, h) > 10 * k) continue
          if (room && !(nx + w / 2 >= room.x0 - 30 && nx + w / 2 <= room.x1 + 30 && ny + h / 2 >= room.y0 - 30 && ny + h / 2 <= room.y1 + 30)) continue
          px = nx; py = ny; moved = true; break
        }
      }
    }
    // snapping onto a wall must not put it back on a kitchen wall
    if (onWall && inKitchen(px + w / 2, py + h / 2)) {
      [px, py] = outOfKitchen(px, py, w, h, room)
      if (isWallDevice(d) && geo) { const again = snapToWall(geo.wm, px, py, w, h, room, reach); if (again && !inKitchen(again.x + w / 2, again.y + h / 2)) { px = again.x; py = again.y } }
    }
    boxes.push({ x0: px, y0: py, x1: px + w, y1: py + h })
    markers.push({ key, x: px, y: py, badge, label, color })
  }

  const passages = facts.rooms.filter(r => r.type === 'passage' || r.type === 'lobby')
  const bathOf = pickBathrooms(plan, facts, geo)
  // how many sensors go in each bathroom (rooms can share one), so they sit together around its centre
  const bathTotal = new Map<string, number>(), bathSeen = new Map<string, number>()
  for (const b of bathOf.values()) bathTotal.set(b.id, (bathTotal.get(b.id) || 0) + 1)
  // quotation rooms with no room on the layout: one labelled group each, in a grid over the drawing
  const lost = plan.rooms.filter(r => !facts.rooms.some(x => x.id === r.layoutRoomId) && r.devices.length)
  const gridCols = Math.max(1, Math.ceil(Math.sqrt(lost.length)))
  const gridRows = Math.max(1, Math.ceil(lost.length / gridCols))
  const ownerOf = (t: { x: number; y: number }) => [...facts.rooms].sort((a, b) => Math.hypot(a.x - t.x, a.y - t.y) - Math.hypot(b.x - t.x, b.y - t.y))[0]
  const entry = facts.mainEntry
  const door = findMainDoor(facts)
  const livingEntry = livingEntrance(plan, facts)
  const livingRoom = facts.rooms.find(r => r.type === 'living')
  const mainFallback = livingRoom ? { x: (areas.get(livingRoom.id)?.x0 ?? livingRoom.x) + 20 * k, y: (areas.get(livingRoom.id)?.y1 ?? livingRoom.y) - 40 * k } : { x: centroid.x, y: centroid.y }

  for (const room of plan.rooms) {
    const lr = facts.rooms.find(r => r.id === room.layoutRoomId)
    if (!lr) {
      const gi = lost.indexOf(room)
      if (gi < 0) continue
      // the group stays inside the flat itself: the room labels' extent (the walls' extent can take in the page frame and
      // notes around the plan), and the whole column of badges is kept above the bottom edge
      const gb: Rect = xs.length
        ? { x0: Math.max(bounds.x0, Math.min(...xs) - pad), y0: Math.max(bounds.y0, Math.min(...ys) - pad), x1: Math.min(bounds.x1, Math.max(...xs) + pad), y1: Math.min(bounds.y1, Math.max(...ys) + pad) }
        : bounds
      const cw = (gb.x1 - gb.x0) / gridCols, ch = (gb.y1 - gb.y0) / gridRows
      const count = room.devices.reduce((a, d) => a + (d.slot === 'bath' ? 0 : d.qty), 0)
      const gx = gb.x0 + (gi % gridCols) * cw + cw * 0.15
      const gy = clamp(gb.y0 + Math.floor(gi / gridCols) * ch + ch * 0.15, gb.y0, Math.max(gb.y0, gb.y1 - count * 22 * k))
      let n = 0
      room.devices.forEach((d, di) => {
        // a presence sensor is never drawn outside a bathroom, not even in this list of items without a room
        if (d.slot === 'bath') return
        for (let q = 0; q < d.qty; q++) add(`${room.column}|${di}|${q}`, gx, gy + n++ * 22 * k, d, `${room.column}: ${shortLabel(d, room.hasTv, room.type)}`, false)
      })
      continue
    }
    const A = areas.get(lr.id) || { x0: lr.x - 80 * k, y0: lr.y - 80 * k, x1: lr.x + 80 * k, y1: lr.y + 80 * k }
    const w = A.x1 - A.x0, h = A.y1 - A.y0
    const L = { x: lr.x, y: lr.y }
    const tv = facts.tvPoints
      .filter(t => ownerOf(t)?.id === lr.id)
      .sort((a, b) => Math.hypot(a.x - L.x, a.y - L.y) - Math.hypot(b.x - L.x, b.y - L.y))[0]
    const box = geo?.boxes.get(lr.id) || null
    const s = geo?.s ?? 20
    const seen: Record<string, number> = {}

    // ── bedroom: bed head on the wall opposite the TV (left wall when there is no TV), sockets at both ends of the bed
    const bed = (() => {
      if (!geo || !box || room.type !== 'bedroom') return null
      const W = box.x1 - box.x0, Hh = box.y1 - box.y0
      const tvSide = room.hasTv && tv ? nearestSide(box, tv) : null
      const head: Side = tvSide ? opposite(tvSide) : 'left'
      let p1: [number, number], p2: [number, number]
      if (head === 'left' || head === 'right') {
        const c = (box.y0 + box.y1) / 2 + PLACE.bedShiftV * Hh, sp = PLACE.bedSpanV * s
        const x = head === 'left' ? box.x0 - 1 : box.x1 - 25
        p1 = [x, c - sp / 2]; p2 = [x, c + sp / 2]
      } else {
        const c = (box.x0 + box.x1) / 2 + PLACE.bedShiftH * W, sp = PLACE.bedSpanH * s
        const y = head === 'bottom' ? box.y1 - 63 : box.y0 + 30
        p1 = [c - sp / 2 - 6, y]; p2 = [c + sp / 2 - 6, y]
      }
      // the door: the opening nearest the passage; the 2M goes on the wall beside it, a door-width or so inside
      const target = [...passages.filter(p => p.id !== lr.id), ...facts.rooms.filter(r => r.type === 'living' && r.id !== lr.id)]
        .sort((a, b) => Math.hypot(a.x - L.x, a.y - L.y) - Math.hypot(b.x - L.x, b.y - L.y))[0]
      const gaps: Gap[] = doorGaps(geo.wm, box).filter(g => g.b - g.a + 1 >= 40 && g.b - g.a + 1 <= 125)
      const mid = (g: Gap): [number, number] => g.side === 'top' ? [(g.a + g.b) / 2, box.y0] : g.side === 'bottom' ? [(g.a + g.b) / 2, box.y1] : g.side === 'left' ? [box.x0, (g.a + g.b) / 2] : [box.x1, (g.a + g.b) / 2]
      const door = target ? gaps.sort((a, b) => Math.hypot(mid(a)[0] - target.x, mid(a)[1] - target.y) - Math.hypot(mid(b)[0] - target.x, mid(b)[1] - target.y))[0] : gaps[0]
      let ent: [number, number] | null = null
      if (door) {
        if (door.side === 'top' || door.side === 'bottom') {
          const nearLeft = door.a - box.x0 < box.x1 - door.b
          ent = [nearLeft ? box.x0 + 7 : box.x1 - 21, door.side === 'bottom' ? box.y1 - PLACE.doorDepth : box.y0 + PLACE.doorDepth - 13]
        } else {
          const nearTop = door.a - box.y0 < box.y1 - door.b
          ent = [door.side === 'left' ? box.x0 + PLACE.doorDepth - 13 : box.x1 - PLACE.doorDepth - 8, nearTop ? box.y0 + 7 : box.y1 - 24]
        }
      }
      const horizontalTvWall = tvSide === 'top' || tvSide === 'bottom'
      const ir: [number, number] = room.hasTv && tv ? [tv.x + (horizontalTvWall ? -32 : 1), tv.y + 16] : [p1[0] + PLACE.irBedDx, p1[1] + PLACE.irBedDy]
      return { p1, p2, ent, ir }
    })()

    // ── living room: TV wall from the printed size, sofa on the opposite wall
    const living = (() => {
      if (!geo || !box || room.type !== 'living') return null
      // an open-plan living / dining area: the printed size marks the living part; a room found from the walls is all living
      const LB: Box = lr.ft ? { x0: box.x0, y0: box.y0, x1: box.x0 + lr.ft.w * s, y1: box.y0 + lr.ft.h * s } : box
      const tvSide = room.hasTv && tv ? nearestSide(LB, tv) : 'right'
      const sofaWall = opposite(tvSide)
      const vertical = sofaWall === 'left' || sofaWall === 'right'
      const span = (vertical ? LB.y1 - LB.y0 : LB.x1 - LB.x0)
      // a printed size marks the living part of an open plan and the run may carry on past it; a box from the walls is
      // the whole room, so the run stays inside it
      const run = lr.ft ? span : Math.max(0, span - 2 * PLACE.sofaTop - 20)
      const at = (t: number): [number, number] => vertical
        ? [sofaWall === 'left' ? LB.x0 - 4 : LB.x1 - 22, LB.y0 + PLACE.sofaTop + t * run]
        : [LB.x0 + PLACE.sofaTop + t * run, sofaWall === 'top' ? LB.y0 + 2 : LB.y1 - 22]
      const dining = facts.rooms.find(r => r.type === 'dining')
      let far: [number, number]
      if (dining) { const y = dining.y + 45; far = [dining.x + rayToWall(geo.wm, dining.x, y, 1, 0) - 17, y - 3.5] } else far = [LB.x1 - 140, LB.y1 - 40]
      const horizontalTvWall = tvSide === 'top' || tvSide === 'bottom'
      // no TV mark: the TV wall is the one facing the sofa, the IR at its middle
      const ir: [number, number] = tv ? [tv.x + (horizontalTvWall ? -32 : 1), tv.y + 16]
        : tvSide === 'right' ? [LB.x1 - 120, (LB.y0 + LB.y1) / 2] : tvSide === 'left' ? [LB.x0 + 10, (LB.y0 + LB.y1) / 2]
        : [(LB.x0 + LB.x1) / 2, tvSide === 'top' ? LB.y0 + 10 : LB.y1 - 30]
      // sockets around the sofa: its two ends, then the middle
      return { sofa: [at(0), at(1), at(0.5)], board: [at(0.5), far], cm: [LB.x0 + 67, LB.y0 - 2] as [number, number], ir }
    })()

    // rooms whose walls give no box (tilted wings): switches and sockets go on the layout's own switch boards
    const byBoards = !box && facts.boards?.length ? boardSlots(room, lr, facts, boardsUsed, (x, y) => kitchenSpot(x, y), 190 * k) : null
    room.devices.forEach((d, di) => {
      for (let q = 0; q < d.qty; q++) {
        const slot = d.slot || 'near'
        const i = seen[slot] = (seen[slot] ?? -1) + 1
        const onBoard = byBoards && isWallDevice(d) ? byBoards[slot]?.[Math.min(i, (byBoards[slot]?.length || 1) - 1)] : null
        if (onBoard) {
          add(`${room.column}|${di}|${q}`, onBoard[0] - BADGE_W / 2 * k, onBoard[1] - BADGE_H / 2 * k, d, slot === 'mainDoor' ? `${shortLabel(d, room.hasTv, room.type)} (main door)` : shortLabel(d, room.hasTv, room.type), false)
          continue
        }
        // a presence sensor goes only inside a bathroom: with none in the layout it is not drawn (the plan says so)
        if (slot === 'bath' && !bathOf.get(`${room.column}|${i}`) && room.type !== 'bathroom') continue
        let x = L.x, y = L.y
        let placed = true
        if (bed && slot === 'bedLeft') [x, y] = bed.p1
        else if (bed && slot === 'bedRight') [x, y] = bed.p2
        else if (bed && slot === 'bedSide') [x, y] = bed.ir
        else if (bed && slot === 'ir') [x, y] = bed.ir
        else if (bed && slot === 'entrance' && bed.ent) [x, y] = bed.ent
        else if (living && slot === 'sofa') [x, y] = living.sofa[Math.min(i, living.sofa.length - 1)]
        else if (living && slot === 'board') [x, y] = living.board[Math.min(i, 1)]
        else if (living && slot === 'window') [x, y] = living.cm
        else if (living && slot === 'ir') [x, y] = living.ir
        else if (slot === 'mainDoor' && livingEntry) {
          [x, y] = livingEntry.switchAt
          placed = true
        } else if (slot === 'mainDoor' && door) {
          [x, y] = door.switchAt
          placed = true
        } else if (slot === 'mainDoor' && entry) [x, y] = [entry.x - 32, entry.y - 110]
        else if (slot === 'mainDoor') [x, y] = [mainFallback.x, mainFallback.y - 30 * k]
        else if (living && slot === 'entrance' && entry) [x, y] = [entry.x - 32, entry.y - 110]
        else if (slot === 'center' && box) [x, y] = [(box.x0 + box.x1) / 2 - 15, (box.y0 + box.y1) / 2 - 9]
        else if (slot === 'bath' && bathOf.get(`${room.column}|${i}`)) {
          // presence sensors: the centre of the bathroom (several in one bathroom sit as a group around its centre)
          const b = bathOf.get(`${room.column}|${i}`)!, bb = geo?.boxes.get(b.id) || b.box
          const n = bathTotal.get(b.id) || 1, idx = bathSeen.get(b.id) || 0
          bathSeen.set(b.id, idx + 1)
          const off = (idx - (n - 1) / 2) * 22 * k
          ;[x, y] = bb ? [(bb.x0 + bb.x1) / 2 - 15 * k, (bb.y0 + bb.y1) / 2 - 9 * k + off] : [b.x - 15 * k, b.y - 9 * k + off]
        } else placed = false
        if (!placed) {
          // no wall data for this room: estimate from the room label and its neighbours
          if (slot === 'entrance') {
            const others = passages.filter(p => p.id !== lr.id)
            const T = others.sort((a, b) => Math.hypot(a.x - L.x, a.y - L.y) - Math.hypot(b.x - L.x, b.y - L.y))[0] || centroid
            const dx = T.x - L.x, dy = T.y - L.y
            const tx = dx === 0 ? Infinity : ((dx > 0 ? A.x1 - 14 * k : A.x0 + 14 * k) - L.x) / dx
            const ty = dy === 0 ? Infinity : ((dy > 0 ? A.y1 - 14 * k : A.y0 + 14 * k) - L.y) / dy
            const t = Math.max(0, Math.min(tx, ty))
            x = L.x + dx * t - 15 * k; y = L.y + dy * t - 10 * k
          } else if (slot === 'center' || slot === 'bath') { x = L.x - 15 * k; y = L.y - 30 * k }
          else if (slot === 'bedLeft') { x = L.x - 105 * k; y = L.y - 150 * k }
          else if (slot === 'bedRight') { x = L.x - 100 * k; y = L.y - 15 * k }
          else if (slot === 'bedSide') { x = L.x - 85 * k; y = L.y - 118 * k }
          else if (slot === 'ir') { x = tv ? tv.x - 15 * k : L.x - 85 * k; y = tv ? tv.y + 24 * k : L.y - 118 * k }
          else if (slot === 'sofa') { x = L.x - 170 * k; y = i === 0 ? L.y - 205 * k : L.y + 67 * k }
          else if (slot === 'board') { if (i === 0) { x = L.x - 170 * k; y = L.y - 68 * k } else { x = L.x + 300 * k; y = L.y + 110 * k } }
          else if (slot === 'window') { x = L.x - 97 * k; y = L.y - 233 * k }
          else { x = L.x - 100 * k; y = L.y - 60 * k + i * 22 * k }
          x = clamp(x, A.x0 + 4 * k, Math.max(A.x0 + 4 * k, A.x1 - 90 * k)); y = clamp(y, A.y0 + 4 * k, Math.max(A.y0 + 4 * k, A.y1 - 24 * k))
        }
        // a room's own items stay within its walls (the living room's entrance panel is at the main entry, outside it)
        if (box && slot !== 'bath' && slot !== 'window' && slot !== 'mainDoor' && !(room.type === 'living' && slot === 'entrance')) {
          x = clamp(x, box.x0 - 8 * k, Math.max(box.x0, box.x1 - 24 * k)); y = clamp(y, box.y0 - 8 * k, Math.max(box.y0, box.y1 - 18 * k))
        }
        // the living room's entrance panel is at the main entry, outside the room box: any nearby wall will do there
        // the main-door switch belongs to the main door's room; the living room's entrance panel may be at the main entry
        // (the main-door switch may only settle on a wall within a few steps of the door)
        const near = door ? 3 * 2.5 * (geo?.s ?? 20) : 0
        const at = livingEntry || door
        const own = slot === 'mainDoor'
          ? (at ? { x0: Math.max(at.box.x0, at.x - near), y0: Math.max(at.box.y0, at.y - near), x1: Math.min(at.box.x1, at.x + near), y1: Math.min(at.box.y1, at.y + near) } : null)
          : room.type === 'living' && slot === 'entrance' ? null : box
        add(`${room.column}|${di}|${q}`, x, y, d, slot === 'mainDoor' ? `${shortLabel(d, room.hasTv, room.type)} (main door)` : shortLabel(d, room.hasTv, room.type), true, own)
      }
    })
    void w; void h
  }

  // VDP and the main door lock go at the main entrance
  const living = facts.rooms.find(r => r.type === 'living')
  const fallback = living ? { x: (areas.get(living.id)?.x0 ?? living.x) + 20 * k, y: (areas.get(living.id)?.y1 ?? living.y) - 40 * k } : { x: centroid.x, y: centroid.y }
  plan.entrance.forEach((d, i) => {
    for (let q = 0; q < d.qty; q++) {
      let x: number, y: number
      if (entry) { [x, y] = d.kind === 'vdp' ? [entry.x - 13, entry.y - 87] : [entry.x - 35, entry.y - 62] }
      else if (door) { [x, y] = [door.x + door.out[0] * 40 * k - 15 * k + i * 36 * k * Math.abs(door.out[1]), door.y + door.out[1] * 40 * k - 9 * k + i * 22 * k * Math.abs(door.out[0])] }
      else { x = fallback.x - 30 * k + i * 70 * k; y = fallback.y - i * 8 * k }
      add(`main|${i}|${q}`, x, y, d, shortLabel(d, false, ''))
    }
  })
  // every label names its room (Entry / Living / Dining / Bed 1 / Master bed ...) as the quotation's room column does, so a badge is
  // readable even where the drawing's rooms could not be told apart
  return markers.map(m => {
    const col = m.key.split('|')[0]
    return col === 'main' || m.label.startsWith(`${col}:`) ? m : { ...m, label: `${col}: ${m.label}` }
  })
}

export interface MainDoor {
  /** middle of the door opening */
  x: number; y: number
  /** the room it opens into, and which side of it the door is on */
  box: Box; side: Side
  /** unit vector pointing out of the flat through the door */
  out: [number, number]
  /** where the main-door switch goes (badge top-left, before it is set against the wall) */
  switchAt: [number, number]
}

/** Pixels of the drawing connected to the image edge without crossing a (door-sealed) wall: outside the flat. */
function outsideMask(g: Geo): Uint8Array {
  if (g.outside) return g.outside
  const { w, h, sealed } = g.wm
  const out = new Uint8Array(w * h), queue = new Int32Array(w * h)
  let qt = 0
  const push = (i: number) => { if (!out[i] && !sealed[i]) { out[i] = 1; queue[qt++] = i } }
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x) }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1) }
  for (let qh = 0; qh < qt; qh++) {
    const i = queue[qh], px = i % w
    if (px > 0) push(i - 1); if (px < w - 1) push(i + 1); if (i >= w) push(i - w); if (i < w * (h - 1)) push(i + w)
  }
  g.outside = out
  return out
}

/** The box of each layout room (by room id), as the placement sees it; empty without wall data. */
export function roomBoxes(facts: LayoutFacts): Map<string, { x0: number; y0: number; x1: number; y1: number } | null> {
  return geometry(facts)?.boxes ?? new Map()
}

/**
 * The flat's main door: the door opening nearest the "MAIN ENTRY / MAIN DOOR" mark when the layout has one; otherwise
 * the door opening of the living room (else foyer / passage / dining) that leads outside the flat. Null without walls.
 */
export function findMainDoor(facts: LayoutFacts): MainDoor | null {
  const g = geometry(facts)
  if (!g) return null
  const outside = outsideMask(g)
  const { wm } = g
  const rank: Partial<Record<string, number>> = { living: 0, lobby: 1, passage: 2, dining: 3, other: 4 }
  // a "MAIN ENTRY" mark, else a room named Entrance / Entry / Foyer, points at the main door
  const named = (re: RegExp) => facts.rooms.find(r => re.test(r.name) && !r.auto)
  const lobby = named(/entrance|entry/i) || named(/foyer|lobby/i)
  const label = facts.mainEntry || (lobby ? { x: lobby.x, y: lobby.y } : null)
  type Cand = MainDoor & { score: number }
  const cands: Cand[] = []
  for (const r of facts.rooms) {
    const box = g.boxes.get(r.id) || r.box
    if (!box || (rank[r.type] === undefined && !label)) continue
    for (const gap of doorGaps(wm, box)) {
      const width = gap.b - gap.a + 1
      if (width < 30 || width > 160) continue
      const mid = (gap.a + gap.b) / 2
      const [x, y] = gap.side === 'top' ? [mid, box.y0] : gap.side === 'bottom' ? [mid, box.y1] : gap.side === 'left' ? [box.x0, mid] : [box.x1, mid]
      const out: [number, number] = gap.side === 'top' ? [0, -1] : gap.side === 'bottom' ? [0, 1] : gap.side === 'left' ? [-1, 0] : [1, 0]
      // does the opening lead straight outside the flat? Looking out through it (from its middle and both edges), the
      // view must run over outside space to the drawing's edge, or a long way, without meeting a wall — an inner door
      // looks onto the next room's wall
      const view = (ox: number, oy: number) => {
        let open = 0
        for (let t = 6; t <= 600; t += 3) {
          const px = Math.round(ox + out[0] * t), py = Math.round(oy + out[1] * t)
          if (px < 0 || py < 0 || px >= wm.w || py >= wm.h) return 999
          const i = py * wm.w + px
          if (wm.wall[i]) return t > 40 ? open : 0
          if (outside[i]) open += 3
        }
        return open
      }
      const sideways: [number, number] = [Math.abs(out[1]), Math.abs(out[0])]
      const reach = Math.min(view(x, y), view(x + sideways[0] * width * 0.3, y + sideways[1] * width * 0.3), view(x - sideways[0] * width * 0.3, y - sideways[1] * width * 0.3))
      const exterior = reach >= 150
      if (!label && !exterior) continue
      const score = label ? Math.hypot(x - label.x, y - label.y) : (rank[r.type] ?? 9) * 10_000 - Math.min(reach, 999)
      // the switch: on the wall right beside the opening, inside — on the side wall when the door is by a corner
      // (about a step and a half in), else on the door's own wall next to the opening
      const horiz = gap.side === 'top' || gap.side === 'bottom'
      const lo = horiz ? box.x0 : box.y0, hi = horiz ? box.x1 : box.y1
      const useA = gap.a - lo <= hi - gap.b
      const cornerGap = useA ? gap.a - lo : hi - gap.b
      const step = 1.5 * g.s
      let sx: number, sy: number
      if (cornerGap < 2.5 * g.s) {
        // perpendicular wall at that corner, a step and a half in from the door wall
        const along = useA ? lo + 2 : hi - 32
        if (horiz) { sx = along + 15; sy = y - out[1] * step } else { sy = along + 9; sx = x - out[0] * step }
      } else {
        const end = useA ? gap.a - 22 : gap.b + 22
        if (horiz) { sx = end; sy = y - out[1] * 20 } else { sy = end; sx = x - out[0] * 20 }
      }
      cands.push({ x, y, box, side: gap.side, out, switchAt: [sx - 15, sy - 9], score })
    }
  }
  // the entrance mark sits right against a room's wall but no opening was read there (the door leaf is drawn across
  // it): the door is on that wall, where the mark is
  if (label) {
    for (const r of facts.rooms) {
      const box = g.boxes.get(r.id) || r.box
      if (!box || r.type === 'bathroom' || r.type === 'bedroom' || r.type === 'balcony') continue
      const lx = Math.min(Math.max(label.x, box.x0), box.x1), ly = Math.min(Math.max(label.y, box.y0), box.y1)
      const sides: Array<[Side, number]> = [['left', Math.abs(label.x - box.x0)], ['right', Math.abs(label.x - box.x1)], ['top', Math.abs(label.y - box.y0)], ['bottom', Math.abs(label.y - box.y1)]]
      const [side] = sides.sort((p, q) => p[1] - q[1])[0]
      const [x, y] = side === 'top' ? [lx, box.y0] : side === 'bottom' ? [lx, box.y1] : side === 'left' ? [box.x0, ly] : [box.x1, ly]
      const dist = Math.hypot(label.x - x, label.y - y)
      if (dist > 90) continue
      const out: [number, number] = side === 'top' ? [0, -1] : side === 'bottom' ? [0, 1] : side === 'left' ? [-1, 0] : [1, 0]
      // switch beside the door on the room's side wall nearest the mark, a step and a half in
      const step = 1.5 * g.s
      const horiz = side === 'top' || side === 'bottom'
      const nearLo = horiz ? x - box.x0 < box.x1 - x : y - box.y0 < box.y1 - y
      const sx = horiz ? (nearLo ? box.x0 + 17 : box.x1 - 17) : x - out[0] * step
      const sy = horiz ? y - out[1] * step : (nearLo ? box.y0 + 11 : box.y1 - 11)
      cands.push({ x, y, box, side, out, switchAt: [sx - 15, sy - 9], score: dist })
    }
  }
  cands.sort((a, b) => a.score - b.score)
  return cands[0] || null
}

/** Where a switch goes beside an opening of `box` on `side` (from a to b along that side): on the wall next to it,
 * inside — on the side wall when the opening is by a corner (a step and a half in), else on the opening's own wall. */
function switchBeside(box: Box, side: Side, a: number, b: number, at: number, s: number): [number, number] {
  const horiz = side === 'top' || side === 'bottom'
  const out: [number, number] = side === 'top' ? [0, -1] : side === 'bottom' ? [0, 1] : side === 'left' ? [-1, 0] : [1, 0]
  const lo = horiz ? box.x0 : box.y0, hi = horiz ? box.x1 : box.y1
  const useA = a - lo <= hi - b
  const step = 1.5 * s
  let sx: number, sy: number
  if ((useA ? a - lo : hi - b) < 2.5 * s) {
    const along = useA ? lo + 2 : hi - 32
    if (horiz) { sx = along + 15; sy = at - out[1] * step } else { sy = along + 9; sx = at - out[0] * step }
  } else {
    const end = useA ? a - 22 : b + 22
    if (horiz) { sx = end; sy = at - out[1] * 20 } else { sy = end; sx = at - out[0] * 20 }
  }
  return [sx - 15, sy - 9]
}

/**
 * Where you step into the living room coming from the main door: the living room's opening nearest the main door
 * (or, with no opening read, the point of its walls nearest the door). The main-door switch goes there, inside the
 * living room. Null without a located living room or a main door.
 */
export function livingEntrance(plan: WiringPlan, facts: LayoutFacts): { x: number; y: number; box: Box; switchAt: [number, number] } | null {
  const g = geometry(facts)
  const door = findMainDoor(facts)
  const lr = plan.rooms.find(r => r.type === 'living' && r.layoutRoomId)
  const box = lr && g ? g.boxes.get(lr.layoutRoomId!) || facts.rooms.find(r => r.id === lr.layoutRoomId)?.box : null
  if (!g || !door || !box) return null
  // the main door opens straight into the living room
  const overlap = Math.max(0, Math.min(box.x1, door.box.x1) - Math.max(box.x0, door.box.x0)) * Math.max(0, Math.min(box.y1, door.box.y1) - Math.max(box.y0, door.box.y0))
  if (overlap >= 0.6 * (door.box.x1 - door.box.x0) * (door.box.y1 - door.box.y0) && door.x >= box.x0 - 8 && door.x <= box.x1 + 8 && door.y >= box.y0 - 8 && door.y <= box.y1 + 8) {
    return { x: door.x, y: door.y, box, switchAt: door.switchAt }
  }
  const mid = (gp: Gap): [number, number] => gp.side === 'top' ? [(gp.a + gp.b) / 2, box.y0] : gp.side === 'bottom' ? [(gp.a + gp.b) / 2, box.y1] : gp.side === 'left' ? [box.x0, (gp.a + gp.b) / 2] : [box.x1, (gp.a + gp.b) / 2]
  const gaps = doorGaps(g.wm, box).filter(gp => gp.b - gp.a + 1 >= 30)
    .sort((p, q) => Math.hypot(mid(p)[0] - door.x, mid(p)[1] - door.y) - Math.hypot(mid(q)[0] - door.x, mid(q)[1] - door.y))
  const gp = gaps[0]
  if (gp && Math.hypot(mid(gp)[0] - door.x, mid(gp)[1] - door.y) <= 10 * 2.5 * g.s) {
    const [x, y] = mid(gp)
    return { x, y, box, switchAt: switchBeside(box, gp.side, gp.a, gp.b, gp.side === 'top' || gp.side === 'bottom' ? y : x, g.s) }
  }
  // no opening read: the point of the living room's walls nearest the main door
  const x = Math.min(Math.max(door.x, box.x0), box.x1), y = Math.min(Math.max(door.y, box.y0), box.y1)
  const sides: Array<[Side, number]> = [['left', Math.abs(x - box.x0)], ['right', Math.abs(x - box.x1)], ['top', Math.abs(y - box.y0)], ['bottom', Math.abs(y - box.y1)]]
  const [side] = sides.sort((p, q) => p[1] - q[1])[0]
  const along = side === 'top' || side === 'bottom' ? x : y
  return { x, y, box, switchAt: switchBeside(box, side, along - 20, along + 20, side === 'top' ? box.y0 : side === 'bottom' ? box.y1 : side === 'left' ? box.x0 : box.x1, g.s) }
}

/** Pixels per foot of the layout drawing (20 when unknown). */
export function layoutScale(facts: LayoutFacts): number {
  return geometry(facts)?.s ?? 20
}

/** Every kitchen: nothing is placed in it or on its walls, whatever the quotation says. */
export function kitchenZones(plan: WiringPlan, facts: LayoutFacts): Array<{ id: string; box: Box; inside: (x: number, y: number) => boolean }> {
  const g = geometry(facts)
  return facts.rooms.filter(r => r.type === 'kitchen').flatMap(r => {
    const box = g?.boxes.get(r.id) || r.box
    if (!box) return []
    // its walls count too: a badge within 30 px of the kitchen (against its wall, either side) is "in the kitchen"
    const inside = (x: number, y: number) => x >= box.x0 - 30 && x <= box.x1 + 30 && y >= box.y0 - 30 && y <= box.y1 + 30
    return [{ id: r.id, box, inside }]
  })
}

/** Room box distance: 0 when the boxes touch or overlap (an attached bathroom shares a wall with its bedroom). */
function boxGap(a: Box, b: Box): number {
  const dx = Math.max(0, a.x0 - b.x1, b.x0 - a.x1), dy = Math.max(0, a.y0 - b.y1, b.y0 - a.y1)
  return Math.hypot(dx, dy)
}

/**
 * The bathroom each presence sensor goes in, per sensor (key `column|n`, n = the room's nth sensor). Every sensor gets
 * a bathroom of its own while there are free ones — 2 sensors and 2 bathrooms means one in each — and they only share
 * when there are more sensors than bathrooms. Bedrooms are served first (their attached bathroom), then bathroom
 * columns (their own bathroom first, then the nearest free ones), then any other room.
 */
function pickBathrooms(plan: WiringPlan, facts: LayoutFacts, geo: Geo | null): Map<string, LayoutRoom> {
  const out = new Map<string, LayoutRoom>()
  const baths = facts.rooms.filter(r => r.type === 'bathroom')
  if (!baths.length) return out
  const boxOf = (r: LayoutRoom) => geo?.boxes.get(r.id) || r.box || null
  const wanting = plan.rooms.filter(r => r.devices.some(d => d.slot === 'bath'))
  const rank = (t: string) => (t === 'bedroom' ? 0 : t === 'bathroom' ? 1 : 2)
  const order = [...wanting].sort((a, b) => rank(a.type) - rank(b.type))
  const taken = new Set<string>()
  for (const room of order) {
    const lr = facts.rooms.find(r => r.id === room.layoutRoomId)
    if (!lr) continue
    const lb = boxOf(lr)
    const dist = (b: LayoutRoom) => {
      if (b.id === lr.id) return -1
      // "Bhavik Bath" belongs to "Bhavik Bedroom": a bathroom named with the bedroom's own name word comes first
      const nm = (t: string) => new Set((t.toLowerCase().match(/[a-z]{3,}/g) || []).filter(w => !/^(bed|room|bedroom|bath|bathroom|toilet|toi|wash|master|closet|dress|dressing|powder|guest|shower)$/.test(w)))
      const mine = nm(lr.name) , theirs = nm(b.name)
      if ([...mine].some(w => theirs.has(w))) return -2
      if (/master/i.test(lr.name) && /master/i.test(b.name)) return -2
      const bb = boxOf(b)
      const near = lb && bb ? boxGap(lb, bb) : Math.hypot(b.x - lr.x, b.y - lr.y)
      // a bathroom column's further sensors go to the bathrooms most like its own (toilet A and toilet B), not just
      // the nearest space — on an unnamed layout a dressing area beside the toilet can pass for a bathroom
      if (lr.type !== 'bathroom' || !lb || !bb) return near
      const area = (x: Box) => Math.max(1, (x.x1 - x.x0) * (x.y1 - x.y0))
      const shape = (x: Box) => Math.max(x.x1 - x.x0, x.y1 - x.y0) / Math.max(1, Math.min(x.x1 - x.x0, x.y1 - x.y0))
      return near + 100 * Math.abs(Math.log(area(bb) / area(lb))) + 60 * Math.abs(Math.log(shape(bb) / shape(lb)))
    }
    const ranked = [...baths].sort((a, b) => dist(a) - dist(b))
    const units = room.devices.filter(d => d.slot === 'bath').reduce((a, d) => a + d.qty, 0)
    for (let n = 0; n < units; n++) {
      const pick = ranked.find(b => !taken.has(b.id)) || ranked[n % ranked.length]
      out.set(`${room.column}|${n}`, pick)
      taken.add(pick.id)
    }
  }
  return out
}

const loadImageEl = (src: string, cors: boolean) => new Promise<HTMLImageElement>((resolve, reject) => {
  const img = new Image()
  if (cors) img.crossOrigin = 'anonymous'
  img.onload = () => resolve(img)
  img.onerror = () => reject(new Error('Could not load the layout image'))
  img.src = src
})

/**
 * The layout image, loaded so its pixels can be read (drawing badges on it, reading walls). A reopened quotation's
 * layout is a file-storage URL: tried as a CORS image first, then fetched as a blob (same-origin to the page).
 */
async function loadImage(src: string): Promise<HTMLImageElement> {
  if (/^(data|blob):/.test(src)) return loadImageEl(src, false)
  try {
    return await loadImageEl(src, true)
  } catch {
    const res = await fetch(src, { mode: 'cors', cache: 'no-store' })
    if (!res.ok) throw new Error(`Could not load the layout image (${res.status})`)
    return loadImageEl(URL.createObjectURL(await res.blob()), false)
  }
}

/** Wall rectangles read from the layout image's pixels (image uploads and scanned PDFs carry no vector walls). */
export async function wallsFromImage(imageUrl: string): Promise<{ walls: number[][]; frame: { w: number; h: number } }> {
  const img = await loadImage(imageUrl)
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth; canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0)
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
  return { walls: wallRectsFromPixels(data, canvas.width, canvas.height), frame: { w: canvas.width, h: canvas.height } }
}

export interface Callout { n: number; room: string; device: string; detail: string; where: string; color: string; key: string }

/**
 * Numbers the placed devices 1, 2, 3 ... room by room (entrance first), the same order on the layout and in the key printed beside
 * it: the layout then shows only a big number on each badge, and the key says in full type which product it is and where it goes.
 */
export function calloutsOf(plan: WiringPlan, matrix: AllocationMatrix, markers: Marker[]): Callout[] {
  const byKey = new Map(markers.filter(m => m.shape !== 'dot').map(m => [m.key, m]))
  const out: Callout[] = []
  const add = (room: string, d: PlacedDevice, keyBase: string) => {
    for (let q = 0; q < d.qty; q++) {
      const key = `${keyBase}|${q}`, m = byKey.get(key)
      if (!m) continue
      const row = matrix.rows.find(r => r.sr === d.sr)
      const detail = row?.desc && row.desc.toLowerCase() !== d.device.toLowerCase() ? row.desc : ''
      out.push({ n: out.length + 1, room, device: d.device, detail, where: d.placement, color: m.color, key })
    }
  }
  plan.entrance.forEach((d, i) => add('Main door', d, `main|${i}`))
  for (const r of plan.rooms) r.devices.forEach((d, di) => add(r.column === UNASSIGNED ? 'Other items' : r.column, d, `${r.column}|${di}`))
  return out
}

/**
 * The layout image with the markers drawn on it (JPEG data URL) plus its pixel size.
 * A layout stored at 800-1500 px looks blurred when it fills an A4 page, so the PDF image is made at about 3200 px on its long
 * side: the picture is smoothed up to that size and the badges and their labels are drawn at the full size (sharp text, not an
 * enlarged bitmap). `build` still works in the layout's own pixels; the markers are scaled when they are drawn.
 */
export async function renderMarkedLayout(imageUrl: string, build: (w: number, h: number) => Marker[]): Promise<{ dataUrl: string; width: number; height: number }> {
  const img = await loadImage(imageUrl)
  const w = img.naturalWidth, h = img.naturalHeight
  const crop = contentBox(img)
  const s = Math.min(4, Math.max(1, 3200 / Math.max(crop.w, crop.h)))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(crop.w * s); canvas.height = Math.round(crop.h * s)
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, crop.x, crop.y, crop.w, crop.h, 0, 0, canvas.width, canvas.height)
  if (s > 1.2) sharpen(ctx, canvas.width, canvas.height)
  ctx.save(); ctx.scale(canvas.width / crop.w, canvas.height / crop.h); ctx.translate(-crop.x, -crop.y)
  // badges and their names a third larger than on screen: on a printed A4 the screen size is too small to read
  drawMarkers(ctx, build(w, h), w, h, 1.35)
  ctx.restore()
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.95), width: canvas.width, height: canvas.height }
}

/** A light unsharp-mask on an enlarged picture, so lines and lettering stay crisp instead of soft. */
function sharpen(ctx: CanvasRenderingContext2D, w: number, h: number) {
  try {
    const src = ctx.getImageData(0, 0, w, h), out = ctx.createImageData(w, h)
    const a = src.data, o = out.data, amount = 0.9
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = 4 * (y * w + x)
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) { o[i] = a[i]; o[i + 1] = a[i + 1]; o[i + 2] = a[i + 2]; o[i + 3] = 255; continue }
        for (let c = 0; c < 3; c++) {
          const blur = (a[i + c] * 4 + a[i - 4 + c] + a[i + 4 + c] + a[i - 4 * w + c] + a[i + 4 * w + c]) / 8
          o[i + c] = Math.max(0, Math.min(255, a[i + c] + amount * (a[i + c] - blur)))
        }
        o[i + 3] = 255
      }
    }
    ctx.putImageData(out, 0, 0)
  } catch { /* a picture the browser will not let us read is left as it is */ }
}

/**
 * The part of the picture that is the drawing: a screenshot or export often carries a dark (or white) frame round the page, which
 * only wastes the printed page. Cropped only when all four corners show one flat colour and the frame is a real margin.
 */
function contentBox(img: HTMLImageElement): { x: number; y: number; w: number; h: number } {
  const w = img.naturalWidth, h = img.naturalHeight, whole = { x: 0, y: 0, w, h }
  try {
    const c = document.createElement('canvas'); c.width = w; c.height = h
    const cx = c.getContext('2d', { willReadFrequently: true })!
    cx.drawImage(img, 0, 0)
    const d = cx.getImageData(0, 0, w, h).data
    const at = (x: number, y: number) => { const i = 4 * (y * w + x); return [d[i], d[i + 1], d[i + 2]] }
    const corners = [at(0, 0), at(w - 1, 0), at(0, h - 1), at(w - 1, h - 1)]
    const bg = corners[0]
    const near = (p: number[], q: number[]) => Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]) <= 45
    if (!corners.every(p => near(p, bg))) return whole
    const differs = (x: number, y: number) => !near(at(x, y), bg)
    const rowHas = (y: number) => { for (let x = 0; x < w; x += 2) if (differs(x, y)) return true; return false }
    const colHas = (x: number) => { for (let y = 0; y < h; y += 2) if (differs(x, y)) return true; return false }
    let y0 = 0, y1 = h - 1, x0 = 0, x1 = w - 1
    while (y0 < y1 && !rowHas(y0)) y0++
    while (y1 > y0 && !rowHas(y1)) y1--
    while (x0 < x1 && !colHas(x0)) x0++
    while (x1 > x0 && !colHas(x1)) x1--
    const box = { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }
    // only a real frame (at least 3% off the picture) and a drawing that is still most of it
    return box.w * box.h < 0.97 * w * h && box.w * box.h > 0.3 * w * h ? box : whole
  } catch { return whole }
}

/** Badges and labels drawn onto a 2-D context (the browser's, or @napi-rs/canvas in scripts/wiring-case.ts). */
export function drawMarkers(ctx: CanvasRenderingContext2D, markers: Marker[], w: number, h: number, boost = 1) {
  const k = (Math.max(w, h) / 1500) * boost
  for (const m of markers) {
    if (m.shape === 'dot') {
      const r = 7 * k
      ctx.beginPath(); ctx.arc(m.x + r, m.y + r, r, 0, Math.PI * 2)
      ctx.fillStyle = m.color; ctx.fill()
      ctx.lineWidth = 2 * k; ctx.strokeStyle = '#fff'; ctx.stroke()
      if (m.label) {
        // above the dot, so it does not run into the device badges and their names
        ctx.textAlign = 'center'; ctx.textBaseline = 'bottom'; ctx.font = `bold ${10 * k}px Arial, sans-serif`
        ctx.lineWidth = 3 * k; ctx.strokeStyle = 'rgba(255,255,255,0.92)'; ctx.strokeText(m.label, m.x + r, m.y - 2 * k)
        ctx.fillStyle = m.color; ctx.fillText(m.label, m.x + r, m.y - 2 * k)
      }
      continue
    }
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
}

/** The notes printed under the table: what was applied and what to double-check. */
export function planNotes(plan: WiringPlan, matrix: AllocationMatrix, hasLayout: boolean): string[] {
  const notes: string[] = []
  const bedrooms = plan.rooms.filter(r => r.type === 'bedroom')
  const nameSr = (d: PlacedDevice) => `${d.device} (Sr ${d.sr})`
  const bed = bedrooms[0]
  if (bed) {
    // one entry per quotation row (a room can hold several of the same)
    const at = (slots: string[]) => [...new Map(bed.devices.filter(d => d.slot && slots.includes(d.slot) && d.sr != null).map(d => [d.sr, nameSr(d)])).values()]
    const ent = at(['entrance']), sides = at(['bedLeft', 'bedRight']), ir = bed.devices.find(d => d.kind === 'ir')
    const parts: string[] = []
    if (ent.length) parts.push(`${ent.join(', ')} at the entrance`)
    if (sides.length) parts.push(`${sides.join(' and ')} at the two sides of the bed (sockets left and right of the bed)`)
    if (ir) parts.push(`IR-RF (Sr ${ir.sr}) under the TV, or beside the bed`)
    if (parts.length) notes.push(`Placement rules applied in every bedroom: ${parts.join('; ')}.`)
  }
  // "Master Bedroom · Bed 1" -> "Master"; "Living Room · Living" -> "Living"
  const base = (r: { name: string; type: string }) => r.name.split(' · ')[0].replace(/\s*bed\s*room$/i, '').replace(/\s+room$/i, '').trim() || r.name
  const label = (r: { name: string; type: string }) => (r.type === 'bedroom' ? `${base(r)} bedroom` : base(r))
  const cand = plan.rooms.filter(r => r.type === 'living' || r.type === 'bedroom')
  const withTv = cand.filter(r => r.hasTv).map(label), without = cand.filter(r => !r.hasTv).map(label)
  if (hasLayout) {
    const list = (a: string[]) => (a.length > 1 ? `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}` : a[0] || '')
    if (withTv.length) notes.push(`TV positions: the architect drew a TV in ${list(withTv)}.${without.length ? ` If ${list(without)} gets a TV, move its IR-RF under it.` : ''}`)
  }
  const presence = plan.rooms.flatMap(r => r.devices.filter(d => d.slot === 'bath').map(d => `${d.device} (${r.column})`))
  if (presence.length) notes.push(`Presence sensors go inside the bathroom: ${presence.join(', ')}.`)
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
  return /wall/i.test(r.name) && !/\(|wall/i.test(d) ? `${d} (Wall / Table)` : d
}

/** The numbered-device key beside the layout: a heading per room, then each number with its product and where it goes. */
function drawKey(doc: import('jspdf').jsPDF, list: Callout[], x: number, y0: number, w: number, h: number, gold: [number, number, number]) {
  const rooms: Array<{ room: string; items: Callout[] }> = []
  for (const c of list) { const g = rooms[rooms.length - 1]; if (g && g.room === c.room) g.items.push(c); else rooms.push({ room: c.room, items: [c] }) }
  // one size for the whole key, as large as the page allows (never below 6.5 pt)
  const measure = (fs: number) => {
    let total = 0
    for (const g of rooms) {
      total += fs + 6
      for (const c of g.items) {
        doc.setFont('helvetica', 'bold'); doc.setFontSize(fs)
        const nameLines = (doc.splitTextToSize(c.detail ? `${c.device} - ${c.detail}` : c.device, w - 26) as string[]).length
        doc.setFont('helvetica', 'normal'); doc.setFontSize(fs - 1.2)
        const whereLines = c.where ? (doc.splitTextToSize(c.where, w - 26) as string[]).length : 0
        total += nameLines * (fs + 1.5) + whereLines * (fs - 0.2) + 5
      }
    }
    return total
  }
  let fs = 10
  while (fs > 6.5 && measure(fs) > h - 24) fs -= 0.5
  doc.setDrawColor(200); doc.setLineWidth(0.5); doc.rect(x, y0, w, h)
  doc.setFillColor(gold[0], gold[1], gold[2]); doc.rect(x, y0, w, 14, 'F')
  doc.setTextColor(255); doc.setFont('helvetica', 'bold'); doc.setFontSize(9)
  doc.text('Device key (numbers on the layout)', x + 6, y0 + 10)
  let y = y0 + 14 + 8
  for (const g of rooms) {
    if (y + fs > y0 + h) break
    doc.setFont('helvetica', 'bold'); doc.setFontSize(fs); doc.setTextColor(20)
    doc.setFillColor(246, 239, 220); doc.rect(x + 1, y - fs + 1, w - 2, fs + 3, 'F')
    doc.text(g.room, x + 6, y + 1)
    y += fs + 5
    for (const c of g.items) {
      const hex = c.color.replace('#', '')
      const rgb = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number]
      doc.setFont('helvetica', 'bold'); doc.setFontSize(fs)
      const nameLines = doc.splitTextToSize(c.detail ? `${c.device} - ${c.detail}` : c.device, w - 26) as string[]
      doc.setFillColor(rgb[0], rgb[1], rgb[2]); doc.roundedRect(x + 5, y - fs + 1, 15, fs + 2, 2, 2, 'F')
      doc.setTextColor(255); doc.setFontSize(fs - 0.5)
      doc.text(String(c.n), x + 12.5, y + 0.6, { align: 'center' })
      doc.setTextColor(20); doc.setFontSize(fs)
      doc.text(nameLines, x + 24, y + 0.6)
      y += nameLines.length * (fs + 1.5)
      if (c.where) {
        doc.setFont('helvetica', 'normal'); doc.setFontSize(fs - 1.2); doc.setTextColor(95)
        const wl = doc.splitTextToSize(c.where, w - 26) as string[]
        doc.text(wl, x + 24, y - 0.8)
        y += wl.length * (fs - 0.2)
      }
      y += 5
    }
  }
}

export interface WiringPdfInput {
  marked: { dataUrl: string; width: number; height: number } | null
  plan: WiringPlan
  matrix: AllocationMatrix
  customer: string
  hasLayout: boolean
  /** extra lines under the notes, e.g. quoted items that have no room */
  extraNotes?: string[]
  /** the numbered devices of the layout (calloutsOf): printed as a key beside the layout, in type that can be read */
  callouts?: Callout[]
  /** the lighting page's lights as placed (and what could not be placed), printed under the device placement */
  lights?: { lines: LightLine[]; notes: string[] }
}

/**
 * The device placement plan as a PDF, short and with nothing printed twice:
 *  page 1, A4 landscape: the layout with every device badge on it
 *  then A4 portrait (reads on a phone like the quotation):
 *  1. where every device goes, room by room, in one table (a heading row per room, with its TV point)
 *  2. the quotation in one table: each item with its picture, its room-wise quantities and, beside them, its Qty,
 *     rate, discount and amount, then the Subtotal / Installation / Quote Value lines as the quotation prints them.
 *     A price table of another shape (its own columns) prints as it is, below.
 *  3. the notes
 */
export async function buildWiringPdf(inp: WiringPdfInput): Promise<Blob> {
  const { jsPDF } = await import('jspdf')
  const autoTable = (await import('jspdf-autotable')).default
  const W = 595.28, H = 841.89, M = 30
  const { matrix, plan } = inp
  const GOLD: [number, number, number] = [176, 137, 34]
  const doc = new jsPDF({ orientation: inp.marked ? 'landscape' : 'portrait', unit: 'pt', format: 'a4' })
  const portraitPage = () => doc.addPage([W, H], 'portrait')

  const title = `${matrix.title || 'GALAXY AUTOMATION SETUP'} - ${inp.customer || 'Client'}`
  const subtitle = `${matrix.date ? `Quotation dated ${matrix.date}. ` : ''}Item names and quantities exactly as in the quotation. Positions on the plan are indicative; final positions are set on site.`
  /** title and subtitle across a page `w` wide from `top`; returns where the content below starts */
  const header = (w: number, top: number) => {
    doc.setFont('helvetica', 'bold'); doc.setFontSize(13); doc.setTextColor(20)
    const t = doc.splitTextToSize(title, w - 2 * M) as string[]
    doc.text(t, M, top)
    let at = top + t.length * 15
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(110)
    const sub = doc.splitTextToSize(subtitle, w - 2 * M) as string[]
    doc.text(sub, M, at)
    at += sub.length * 10
    return at
  }

  let y: number
  if (inp.marked) {
    // page 1, landscape: the (wide) drawing as large as the page allows
    const LW = H, LH = W
    const top = header(LW, 30) + 4
    // with numbered devices the key takes the right-hand part of the page; the layout gets the rest
    const KW = inp.callouts?.length ? 235 : 0
    const box = { x: M / 2, y: top, w: LW - M - (KW ? KW + 8 : 0), h: LH - top - 12 }
    const k = Math.min(box.w / inp.marked.width, box.h / inp.marked.height)
    const iw = inp.marked.width * k, ih = inp.marked.height * k
    doc.addImage(inp.marked.dataUrl, 'JPEG', box.x + (box.w - iw) / 2, box.y, iw, ih)
    if (KW && inp.callouts) drawKey(doc, inp.callouts, LW - M / 2 - KW, top, KW, LH - top - 12, GOLD)
    portraitPage()
    y = 44
  } else {
    y = header(W, 44) + 16
  }

  const lastY = () => ((doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? y)
  const heading = (text: string, size = 13) => {
    let at = y
    if (at > H - 120) { portraitPage(); at = 44 }
    doc.setFont('helvetica', 'bold'); doc.setFontSize(size); doc.setTextColor(20)
    doc.text(text, M, at)
    y = at + 8
  }
  /** draws a picture fitted into a table cell */
  const pictureIn = (img: string | undefined, cell: { x: number; y: number; width: number; height: number }) => {
    if (!img) return
    try {
      const { width, height } = doc.getImageProperties(img)
      const box = Math.min(cell.width - 4, cell.height - 4)
      const k = box / Math.max(width, height), w = width * k, h = height * k
      doc.addImage(img, 'JPEG', cell.x + (cell.width - w) / 2, cell.y + (cell.height - h) / 2, w, h)
    } catch { /* an unreadable picture is skipped, the row still prints */ }
  }
  const tableStyle = {
    theme: 'grid' as const,
    styles: { fontSize: 7.5, cellPadding: 2.5, textColor: 30, lineColor: 200, lineWidth: 0.5, valign: 'middle' as const },
    headStyles: { fillColor: GOLD, textColor: 255, fontStyle: 'bold' as const },
    margin: { left: M, right: M, top: 40 },
    rowPageBreak: 'avoid' as const,
  }
  const isNum = (s: string | undefined) => !!s && /^[\d,.]+%?$/.test(s.trim())
  const ROOM_FILL: [number, number, number] = [246, 239, 220]

  // 1. device placement: one table, a heading row per room
  heading('Device placement')
  const groups: Array<{ title: string; rows: PlacedDevice[] }> = [
    { title: 'Main entrance', rows: plan.entrance },
    ...plan.rooms.map(r => ({
      // quoted items that sit in no room are simply "the other items"; a TV point is only mentioned when there is one
      title: r.column === UNASSIGNED ? (plan.rooms.filter(x => x.devices.length).length > 1 || plan.entrance.length ? 'Other items' : 'Quoted items') : `${r.name}${r.hasTv ? '  (TV point marked)' : ''}`,
      rows: r.column === UNASSIGNED ? r.devices.map(d => ({ ...d, placement: d.placement.replace(/^In this room\.?$/i, 'As per site requirement.').replace(/ of this room\.?$/i, '.') })) : r.devices,
    })),
  ]
  const placeBody: Array<Array<string | { content: string; colSpan: number }>> = []
  const roomRowIdx = new Set<number>()
  // a room the quotation puts nothing in (an empty "Entry") is not listed
  for (const g of groups.filter(g => g.rows.length)) {
    roomRowIdx.add(placeBody.length)
    placeBody.push([{ content: g.title, colSpan: 3 }])
    for (const d of g.rows) placeBody.push([d.device, String(d.qty), d.placement])
  }
  autoTable(doc, {
    ...tableStyle, startY: y,
    head: [['Device', 'Qty', 'Placement']],
    body: placeBody,
    columnStyles: { 0: { cellWidth: 170 }, 1: { cellWidth: 28, halign: 'center' } },
    didParseCell: data => {
      if (data.section === 'body' && roomRowIdx.has(data.row.index)) {
        data.cell.styles.fillColor = ROOM_FILL
        data.cell.styles.fontStyle = 'bold'
        data.cell.styles.fontSize = 8.5
      }
    },
  })
  y = lastY() + 26

  // 1a. quoted items that are not marked on the layout - the lights and drivers (COB driver, fibre optic ...) and any row the quotation
  // gives no room - listed here with their quantity, so they are read from the quotation table below
  {
    const roomWise = matrix.rows.some(r => r.counts.some((c, i) => c > 0 && matrix.columns[i] !== UNASSIGNED))
    const off = matrix.rows.filter(r => {
      const total = r.counts.reduce((a, b) => a + b, 0)
      if (total <= 0) return false
      if (parseDevice(r.name).kind === 'light') return true
      return roomWise && !r.counts.some((c, i) => c > 0 && matrix.columns[i] !== UNASSIGNED)
    })
    if (off.length) {
      heading('Lights and other quoted items (in the quotation table below)')
      autoTable(doc, {
        ...tableStyle, startY: y,
        head: [['Sr', 'Item', 'Qty']],
        body: off.map(r => [String(r.sr), rowDescription(r), String(r.counts.reduce((a, b) => a + b, 0))]),
        columnStyles: { 0: { cellWidth: 28, halign: 'center' }, 2: { cellWidth: 36, halign: 'center' } },
      })
      y = lastY() + 26
    }
  }

  // 1b. the lights of the lighting page, room by room; anything not placed says so
  const placedLights = (inp.lights?.lines || []).filter(l => l.placed > 0)
  if (placedLights.length) {
    heading('Lights')
    const notPlaced = (l: LightLine) => l.placed < l.quoted
    autoTable(doc, {
      ...tableStyle, startY: y,
      head: [['Room', 'Light', 'Qty', 'Placement']],
      body: placedLights.map(l => [l.room, l.item, String(l.placed), l.placement]),
      columnStyles: { 0: { cellWidth: 60 }, 1: { cellWidth: 150 }, 2: { cellWidth: 36, halign: 'center' } },
      didParseCell: data => {
      },
    })
    y = lastY() + 26
  }

  // 2. the quotation, in one table with the room-wise quantities
  const tables = (matrix.priceTables || []).filter(isUsefulPriceTable)
  const norm = (s: string | undefined) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  const shape = (t: PriceTable) => {
    const q = t.columns.findIndex(c => /^\s*qty/i.test(c))
    // the columns after Qty are the price columns; a table that repeats the room columns after Amount (Entry / Living / ...)
    // would print every room twice, so the tail stops where the first room column starts
    const after = q >= 0 ? t.columns.slice(q + 1) : []
    // the price columns end at Amount; whatever follows it is the room columns again (however their headings were printed)
    const amountAt = after.findIndex(c => /amount/i.test(c))
    const roomAt = after.findIndex(c => matrix.columns.some(m => m !== UNASSIGNED && norm(m) === norm(c)))
    const end = amountAt >= 0 ? amountAt + 1 : roomAt >= 0 ? roomAt : after.length
    return { q, tail: after.slice(0, end) }
  }
  const tail = tables.map(shape).find(s => s.q >= 0 && s.tail.length)?.tail || []
  const merged = tail.length ? tables.filter(t => { const s = shape(t); return s.q >= 0 && s.tail.length === tail.length }) : []
  const separate = tables.filter(t => !merged.includes(t))

  const codeOf = (r: MatrixRow) => r.code || (/\bir\b/i.test(r.name) ? 'IR RF' : /\bvdp\b/i.test(r.name) ? 'VDP' : '')
  const used = new Set<MatrixRow>()
  /** the room-table row a price row is: same Sr. (unless both carry part codes that differ), else the same part code */
  const matrixRowOf = (t: PriceTable, pr: PriceRow): MatrixRow | undefined => {
    const srCol = t.columns.findIndex(c => /^\s*s(r|\.?\s*no)/i.test(c))
    const codeCol = t.columns.findIndex(c => /part|code/i.test(c))
    const sr = srCol >= 0 ? parseInt(pr.cells[srCol], 10) : NaN
    const code = codeCol >= 0 ? norm(pr.cells[codeCol]) : ''
    const free = matrix.rows.filter(r => !used.has(r))
    const specCol = t.columns.findIndex(c => /spec|desc|item/i.test(c))
    const spec = specCol >= 0 ? norm(pr.cells[specCol]) : ''
    return free.find(r => Number.isFinite(sr) && r.sr === sr && !(code && r.code && norm(r.code) !== code))
      || (code ? free.find(r => r.code && norm(r.code) === code) : undefined)
      // a row with no Sr. of its own (the 8M panel under its part code) is the room-table row of the same name
      || (!Number.isFinite(sr) && spec ? free.find(r => norm(r.name) === spec) : undefined)
  }
  const cellOf = (t: PriceTable, pr: PriceRow, re: RegExp) => { const k = t.columns.findIndex(c => re.test(c)); return k >= 0 ? pr.cells[k] || '' : '' }

  type Line =
    | { kind: 'item'; sr: string; code: string; desc: string; image?: string; counts: number[] | null; qty: string; tail: string[]; color?: string }
    | { kind: 'title'; text: string }
    | { kind: 'sum'; label: string; rooms: string[]; qty: string; tail: string[]; last: boolean }
  const colTotals = matrix.columns.map((_, i) => matrix.rows.reduce((a, r) => a + (r.counts[i] || 0), 0))
  // only the rooms the quotation puts something in (no empty "Entry", no "Not room-wise" column)
  const roomIdx = matrix.columns.map((_, i) => i).filter(i => matrix.columns[i] !== UNASSIGNED && colTotals[i] > 0)
  const nRooms = roomIdx.length
  // the quotation's floor bands ("GROUND FLR" / "FIRST FLOOR") over the rooms that are shown
  const floorBands: Array<{ label: string; span: number }> = []
  {
    let start = 0
    for (const f of matrix.floors || []) {
      const span = roomIdx.filter(i => i >= start && i < start + f.columns).length
      if (span) floorBands.push({ label: f.label, span })
      start += f.columns
    }
  }
  const fromMatrix = (r: MatrixRow, qty?: string, rest?: string[]): Line => ({
    kind: 'item', sr: String(r.sr), code: codeOf(r), desc: rowDescription(r), image: r.image, counts: r.counts,
    qty: qty || String(r.counts.reduce((a, b) => a + b, 0)), tail: rest || tail.map(() => ''), color: rowColor(matrix, r.sr),
  })
  const lines: Line[] = []
  let roomTotalsShown = false
  merged.forEach((t, ti) => {
    const { q } = shape(t)
    if (merged.length > 1 && t.title) lines.push({ kind: 'title', text: t.title })
    let hasRoomItems = false
    for (const pr of t.rows) {
      const rest = pr.cells.slice(q + 1, q + 1 + tail.length)
      const m = matrixRowOf(t, pr)
      if (m) {
        used.add(m); hasRoomItems = true
        lines.push({ ...fromMatrix(m, pr.cells[q], rest), image: m.image || pr.image } as Line)
      } else {
        lines.push({
          kind: 'item', sr: cellOf(t, pr, /^\s*s(r|\.?\s*no)/i), code: cellOf(t, pr, /part|code/i),
          desc: cellOf(t, pr, /spec|desc/i) || cellOf(t, pr, /item|product(?!\s*image)/i), image: pr.image, counts: null, qty: pr.cells[q] || '', tail: rest,
        })
      }
    }
    // room-table rows the quotation's price list does not show still print, without prices
    if (ti === 0) for (const r of matrix.rows.filter(r => !used.has(r))) { used.add(r); hasRoomItems = true; lines.push(fromMatrix(r)) }
    t.summary.forEach((s, si) => {
      const showRooms = hasRoomItems && !roomTotalsShown && si === 0
      if (showRooms) roomTotalsShown = true
      lines.push({
        kind: 'sum',
        label: s.cells.filter((c, k) => c && !(k >= q && isNum(c))).join(' '),
        rooms: showRooms ? roomIdx.map(i => String(colTotals[i])) : roomIdx.map(() => ''),
        qty: isNum(s.cells[q]) ? s.cells[q] : '',
        tail: s.cells.slice(q + 1, q + 1 + tail.length).map(c => (isNum(c) ? c : '')),
        last: si === t.summary.length - 1,
      })
    })
  })
  // no price list in the shape above: the room-wise quantities alone, with their totals
  if (!merged.length) {
    for (const r of matrix.rows) lines.push(fromMatrix(r))
    lines.push({ kind: 'sum', label: 'TOTAL PANELS / ITEMS', rooms: roomIdx.map(i => String(colTotals[i])), qty: String(colTotals.reduce((a, b) => a + b, 0)), tail: [], last: false })
  } else if (!roomTotalsShown && matrix.rows.length) {
    lines.push({ kind: 'sum', label: 'TOTAL PANELS / ITEMS', rooms: roomIdx.map(i => String(colTotals[i])), qty: String(colTotals.reduce((a, b) => a + b, 0)), tail: tail.map(() => ''), last: false })
  }

  const nCols = 4 + nRooms + 1 + tail.length
  const body = lines.map(l => {
    if (l.kind === 'title') return [{ content: l.text, colSpan: nCols }]
    if (l.kind === 'sum') return [{ content: l.label, colSpan: 4 }, ...l.rooms, l.qty, ...l.tail]
    return [l.sr, l.code, '', l.desc, ...(l.counts ? roomIdx.map(i => (l.counts![i] ? String(l.counts![i]) : '-')) : roomIdx.map(() => '')), l.qty, ...l.tail]
  })
  heading(merged.length === 1 && merged[0].title ? `Quotation - ${merged[0].title}` : 'Quotation')
  autoTable(doc, {
    ...tableStyle, startY: y,
    head: [
      ...(floorBands.length ? [[{ content: '', colSpan: 4 }, ...floorBands.map(f => ({ content: f.label, colSpan: f.span })), { content: '', colSpan: 1 + tail.length }]] : []),
      ['Sr.', 'Part code', 'Image', 'Description', ...roomIdx.map(i => matrix.columns[i]), tail.length ? 'Qty' : 'Total', ...tail],
    ],
    body,
    styles: { ...tableStyle.styles, fontSize: nCols > 12 ? 6.5 : 7 },
    headStyles: { ...tableStyle.headStyles, halign: 'center' },
    columnStyles: {
      0: { cellWidth: 20, halign: 'center' }, 1: { cellWidth: nRooms > 8 ? 36 : 46 }, 2: { cellWidth: 32, minCellHeight: 30 },
      // the description never collapses into a one-letter-wide column, however many rooms there are
      3: { cellWidth: nRooms > 8 ? 58 : 76 },
      // one narrow, centred column per room, then the quantity
      ...Object.fromEntries(roomIdx.map((_, i) => [4 + i, { cellWidth: nRooms > 8 ? 18 : nRooms > 7 ? 23 : 28, halign: 'center' as const }])),
      [4 + nRooms]: { cellWidth: 24, halign: 'center' as const },
    },
    didParseCell: data => {
      // room names in a smaller type so a narrow room column keeps them whole ("Living", not "Livin g")
      if (data.section === 'head' && data.column.index >= 4 && data.column.index < 4 + nRooms) { data.cell.styles.fontSize = nRooms > 7 ? 5 : 6; data.cell.styles.cellPadding = 1.5 }
      if (data.section !== 'body') return
      const l = lines[data.row.index]
      if (!l) return
      if (data.column.index > 4 + nRooms && isNum(String(data.cell.raw ?? ''))) data.cell.styles.halign = 'right'
      if (l.kind === 'title') { data.cell.styles.fillColor = ROOM_FILL; data.cell.styles.fontStyle = 'bold'; data.cell.styles.fontSize = 8.5; return }
      if (l.kind === 'sum') {
        data.cell.styles.fontStyle = 'bold'
        data.cell.styles.minCellHeight = 16
        if (data.column.index === 0) data.cell.styles.halign = 'right'
        if (l.last) data.cell.styles.fillColor = [253, 243, 214]
        return
      }
      if (data.column.index === 0 && l.color) {
        const hex = l.color
        data.cell.styles.fillColor = [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)]
        data.cell.styles.textColor = 255
        data.cell.styles.fontStyle = 'bold'
      }
    },
    didDrawCell: data => {
      const l = lines[data.row.index]
      if (data.section === 'body' && data.column.index === 2 && l?.kind === 'item') pictureIn(l.image, data.cell)
    },
  })
  y = lastY() + 26

  // price tables of another shape, as the quotation prints them
  for (const t of separate) {
    if (y > H - 200) { portraitPage(); y = 44 }
    heading(t.title || 'Quotation', 11)
    const imgCol = t.columns.findIndex(c => /image/i.test(c))
    const nRows = t.rows.length
    autoTable(doc, {
      ...tableStyle, startY: y,
      head: [t.columns],
      // a totals line: its label spans the empty columns up to its first figure
      body: [...t.rows.map(r => r.cells.map((c, k) => (k === imgCol ? '' : c))), ...t.summary.map(s => {
        const first = s.cells.findIndex(c => isNum(c))
        const label = s.cells.filter(c => c && !isNum(c)).join(' ')
        if (first <= 0) return s.cells
        return [{ content: label, colSpan: first, styles: { halign: 'right' as const } }, ...s.cells.slice(first)]
      })],
      columnStyles: imgCol >= 0 ? { [imgCol]: { cellWidth: 32, minCellHeight: 30 } } : {},
      didParseCell: data => {
        if (data.section !== 'body') return
        if (isNum(String(data.cell.raw ?? ''))) data.cell.styles.halign = 'right'
        if (data.row.index >= nRows) {
          data.cell.styles.fontStyle = 'bold'
          if (data.row.index === nRows + t.summary.length - 1) data.cell.styles.fillColor = [253, 243, 214]
        }
      },
      didDrawCell: data => {
        if (data.section === 'body' && data.column.index === imgCol && data.row.index < nRows) pictureIn(t.rows[data.row.index]?.image, data.cell)
      },
    })
    y = lastY() + 26
  }

  // the quotation's own Terms & Conditions, right after its tables
  const terms = matrix.terms || []
  if (terms.length) {
    portraitPage(); y = 44
    heading('Terms & Conditions', 13)
    y += 10
    for (const sec of terms) {
      if (y > H - 90) { portraitPage(); y = 44 }
      doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.setTextColor(20)
      doc.text(sec.title, M, y); y += 14
      doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(50)
      sec.items.forEach((item, n) => {
        const ls = doc.splitTextToSize(item, W - 2 * M - 18) as string[]
        if (y + ls.length * 11 > H - 30) { portraitPage(); y = 44 }
        doc.text(`${n + 1}.`, M, y)
        doc.text(ls, M + 18, y)
        y += ls.length * 11 + 3
      })
      y += 10
    }
  }

  // 3. notes
  // notes say what was done, never what is missing: a note that states a negative is left out
  const NEGATIVE = /\b(no|not|nothing|none|cannot|could not|unable|missing|without|never)\b/i
  const notes = [...planNotes(plan, matrix, inp.hasLayout), ...(inp.extraNotes || [])].filter(n => !NEGATIVE.test(n))
  if (notes.length) {
    heading('Notes', 11)
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(60)
    y += 6
    for (const note of notes) {
      const ls = doc.splitTextToSize(note, W - 2 * M) as string[]
      if (y + ls.length * 11 > H - 30) { portraitPage(); y = 44 }
      doc.text(ls, M, y); y += ls.length * 11 + 5
    }
  }
  return doc.output('blob')
}
