/**
 * The lights of the quotation's lighting page, placed on the layout.
 *
 * The lighting page lists each light with a count per room (Living / Passage / Dinning / Kitchen ...). Each room's lights
 * are placed by Galaxy's rules and drawn as dots (not draggable badges; they are lights, not devices):
 *  - kitchen : the lights at the CENTRE of the kitchen (lights only: no automation device ever goes in a kitchen)
 *  - passage : at the START and the END of the passage (one light = the start)
 *  - living  : two rows across the room - half along the TV wall (above the TV) and half on the opposite side;
 *              single COB lights on the TV unit's strip. The living room is cut off from an open-plan dining area by the
 *              layout's own ceiling points (the group that has as many points as the dining column has lights)
 *  - dining / any other room: on the layout's ceiling points in that room when there are as many as quoted, else evenly
 * Whatever cannot be placed (strip metres, a room not found on the layout) is not guessed: it is listed as not placed.
 */
import { roomRegions, localBox, type Box, type WallMap } from './wiringGeometry'
import type { AllocationMatrix, LayoutFacts, PriceTable, WiringPlan } from './wiringPlan'
import { layoutRoomBoxes, layoutWallMap, type Marker } from './wiringMarkup'
import { lightSpecs, isLight, splitOpenPlan, ownPoints, evenly, spread, inBox, overlap, gapBetween, KIND_LABEL, LIGHT_COLORS, type LightKind, type LightSpec, type LightLine, type LightPlan, type P } from './lightSpecs'
import type { RoomType } from './lightingLayout'

export type { LightKind, LightSpec, LightLine, LightPlan } from './lightSpecs'
export { lightSpecs, LIGHT_COLORS } from './lightSpecs'

// ── Geometry helpers ──────────────────────────────────────────────────────────

/** A grid of n points in the box: rows of up to `perRow`, each cell's centre. */
function grid(box: Box, n: number, perRow = Math.max(1, Math.ceil(n / (n > 3 ? 2 : 1)))): P[] {
  const rows = Math.ceil(n / perRow)
  const out: P[] = []
  const ys = evenly(box.y0, box.y1, rows)
  for (let r = 0; r < rows; r++) {
    const inRow = Math.min(perRow, n - r * perRow)
    for (const x of evenly(box.x0, box.x1, inRow)) out.push([x, ys[r]])
  }
  return out
}

/** n of the points, the ones furthest from each other (so a group of ceiling points stays spread over the room). */
function farthest(points: P[], n: number): P[] {
  if (points.length <= n) return points
  const chosen: P[] = [points.reduce((a, b) => (a[0] + a[1] < b[0] + b[1] ? a : b))]
  while (chosen.length < n) {
    const rest = points.filter(p => !chosen.includes(p))
    chosen.push(rest.reduce((best, p) => (Math.min(...chosen.map(c => Math.hypot(c[0] - p[0], c[1] - p[1]))) > Math.min(...chosen.map(c => Math.hypot(c[0] - best[0], c[1] - best[1]))) ? p : best)))
  }
  return chosen
}

/** The side of the box the TV is on (the wall nearest the TV point); the bottom wall when no TV is known. */
function tvSide(box: Box, tv: P | null): 'top' | 'bottom' | 'left' | 'right' {
  if (!tv) return 'bottom'
  const d: Array<['top' | 'bottom' | 'left' | 'right', number]> = [['top', Math.abs(tv[1] - box.y0)], ['bottom', Math.abs(tv[1] - box.y1)], ['left', Math.abs(tv[0] - box.x0)], ['right', Math.abs(tv[0] - box.x1)]]
  return d.sort((a, b) => a[1] - b[1])[0][0]
}

/**
 * Two rows across the living room, parallel to the TV wall: the first (the larger half) along the TV wall - above the
 * TV - the second on the opposite side. `depth` is how far in from a wall a row sits, as a share of the room's depth.
 */
function livingRows(box: Box, n: number, side: ReturnType<typeof tvSide>, depth: [number, number] = [0.28, 0.72]): P[] {
  const across = side === 'top' || side === 'bottom'
  const w = across ? box.x1 - box.x0 : box.y1 - box.y0
  const d = across ? box.y1 - box.y0 : box.x1 - box.x0
  const m = 0.1 * w
  const near = Math.ceil(n / 2), far = n - near
  const at = (t: number) => (side === 'bottom' ? box.y1 - t * d : side === 'top' ? box.y0 + t * d : side === 'right' ? box.x1 - t * d : box.x0 + t * d)
  const row = (cnt: number, t: number): P[] => evenly((across ? box.x0 : box.y0) + m, (across ? box.x1 : box.y1) - m, cnt).map((u): P => (across ? [u, at(t)] : [at(t), u]))
  return [...row(near, depth[0]), ...(far ? row(far, depth[1]) : [])]
}

/**
 * Start and end of a passage. Its ceiling points show which way it runs (they sit in a line along it): the first and the
 * last of them are its start and its end. Without points, the open floor round the passage's box gives the long side and
 * the lights go a step in from its two end walls.
 */
function passageEnds(box: Box, points: P[], wm: WallMap, n: number): { pts: P[]; how: string } {
  const around: Box = { x0: box.x0 - 60, y0: box.y0 - 60, x1: box.x1 + 60, y1: box.y1 + 60 }
  const near = points.filter(p => inBox(around, p))
  const inset = 22
  const how = n === 1 ? 'At the start of the passage.' : 'Start and end of the passage.'
  let vertical: boolean, onLine: number, lo: number, hi: number
  if (near.length >= 2) {
    const xs = near.map(p => p[0]), ys = near.map(p => p[1])
    vertical = Math.max(...ys) - Math.min(...ys) >= Math.max(...xs) - Math.min(...xs)
    onLine = (vertical ? xs : ys).reduce((a, b) => a + b, 0) / near.length
    // the architect's own first and last ceiling point along the passage are its start and its end
    lo = vertical ? Math.min(...ys) : Math.min(...xs)
    hi = vertical ? Math.max(...ys) : Math.max(...xs)
  } else {
    const cx = near.length ? near[0][0] : (box.x0 + box.x1) / 2, cy = near.length ? near[0][1] : (box.y0 + box.y1) / 2
    const floor = localBox(wm, cx, cy, { x0: box.x0 - 220, y0: box.y0 - 220, x1: box.x1 + 220, y1: box.y1 + 220 })
    vertical = floor.y1 - floor.y0 >= floor.x1 - floor.x0
    onLine = vertical ? cx : cy
    lo = (vertical ? floor.y0 : floor.x0) + inset
    hi = (vertical ? floor.y1 : floor.x1) - inset
  }
  const along = n === 1 ? [lo] : spread(lo, hi, n)
  return { pts: along.map((a): P => (vertical ? [onLine, a] : [a, onLine])), how }
}

// ── Placement ─────────────────────────────────────────────────────────────────

export interface PlaceLightsInput {
  matrix: AllocationMatrix
  facts: LayoutFacts | null
  plan: WiringPlan
  /** the device badges as they are drawn (the IR badge marks where the TV is) */
  markers: Marker[]
  imgW: number
  imgH: number
}

export function placeLights(inp: PlaceLightsInput): LightPlan {
  const { matrix, facts, plan } = inp
  const { specs, unread } = lightSpecs(matrix)
  const out: LightPlan = { markers: [], lines: [], notes: [] }
  if (!specs.length) return out
  for (const u of unread) out.notes.push(`Lighting page: could not read the count "${u}" - not placed.`)
  const k = Math.max(inp.imgW, inp.imgH) / 1500
  const line = (s: LightSpec, placed: number, placement: string): LightLine => ({ room: s.column, item: s.item, quoted: s.count, placed, placement, kind: s.kind, ...(s.sr != null ? { sr: s.sr } : {}) })
  const none = (s: LightSpec, why: string) => { out.lines.push(line(s, 0, `Not placed - ${why}`)); out.notes.push(`${s.column}: ${s.count} x ${s.item} not placed - ${why}.`) }
  const boxes = facts ? layoutRoomBoxes(facts) : null
  const wm = facts ? layoutWallMap(facts) : null
  if (!facts || !boxes || !wm) { for (const s of specs) none(s, 'no layout with walls was read'); return out }

  const points: P[] = (facts.lights || []).map(p => [p[0], p[1]])
  const boxOf = (id: string | null | undefined): Box | null => (id ? boxes.get(id) || facts.rooms.find(r => r.id === id)?.box || null : null)

  // where the TV is: the IR badge (under the TV), else a TV mark on the layout
  const livingPlan = plan.rooms.find(r => r.type === 'living' && r.layoutRoomId)
  const living0 = boxOf(livingPlan?.layoutRoomId) || facts.rooms.filter(r => r.type === 'living').map(r => boxOf(r.id)).find((b): b is Box => !!b) || null
  let tv: P | null = null
  if (livingPlan) {
    const di = livingPlan.devices.findIndex(d => d.kind === 'ir')
    const m = di >= 0 ? inp.markers.find(x => x.key === `${livingPlan.column}|${di}`) : null
    if (m) tv = [m.x + 15 * k, m.y + 9 * k]
  }
  if (!tv && living0) { const t = facts.tvPoints.find(p => inBox(living0, [p.x, p.y], -20)); if (t) tv = [t.x, t.y] }

  const total = (type: RoomType) => specs.filter(s => s.type === type).reduce((a, s) => a + s.count, 0)
  const allRegions = roomRegions(wm)
  // every other room or wall region the layout shows: a ceiling point inside a smaller one is that room's, not this room's
  const otherBoxes: Box[] = [...allRegions.map(g => g.box), ...facts.rooms.map(r => boxOf(r.id)).filter((b): b is Box => !!b)]
  const named = (type: RoomType): Box | null => facts.rooms.filter(r => r.type === type && !(r.hint && !r.box)).map(r => boxOf(r.id)).find((b): b is Box => !!b) || null

  // the open-plan living area is cut into living and dining when the lighting page has a dining column (the room finder
  // already did it where it could; this is for a layout whose living room is named, so it did not)
  let living = living0, dining = named('dining')
  if (living0 && !dining && total('dining')) {
    const cut = splitOpenPlan(living0, ownPoints(living0, points, otherBoxes), total('dining'), total('living'), tv)
    if (cut) { living = cut.living; dining = cut.dining }
  }
  const regions = allRegions.filter(g => !(living0 && overlap(g.box, living0) > 0.3 * g.area) && !(dining && overlap(g.box, dining) > 0.3 * g.area))
  const kitchenRoom = facts.rooms.find(r => r.type === 'kitchen')
  const kitchen: Box | null = named('kitchen') || (() => {
    if (!kitchenRoom) return null
    const cands = regions.map(g => ({ g, d: gapBetween(g.box, { x0: kitchenRoom.x, y0: kitchenRoom.y, x1: kitchenRoom.x, y1: kitchenRoom.y }) }))
      .filter(c => c.d <= 150 && c.g.area <= 0.5 * Math.max(...regions.map(r => r.area))).sort((a, b) => a.d - b.d)
    return cands[0]?.g.box || null
  })()
  const passage: Box | null = named('passage') || named('lobby') || (() => {
    if (!living0) return null
    const used = [kitchen].filter((b): b is Box => !!b)
    // the passage opens off the living / dining area as a whole
    const open: Box = dining ? { x0: Math.min(living0.x0, dining.x0), y0: Math.min(living0.y0, dining.y0), x1: Math.max(living0.x1, dining.x1), y1: Math.max(living0.y1, dining.y1) } : living0
    const cands = regions.filter(g => gapBetween(g.box, open) <= 40 && !used.some(u => overlap(u, g.box) > 0.3 * g.area) && points.some(p => inBox(g.box, p, -30)))
      .sort((a, b) => a.area - b.area)
    return cands[0]?.box || null
  })()

  const add = (s: LightSpec, pts: P[], placement: string) => {
    pts.forEach(([x, y], i) => out.markers.push({
      key: `light|${s.column}|${s.kind}|${out.markers.length}`, x: x - 7 * k, y: y - 7 * k, badge: '', shape: 'dot', color: LIGHT_COLORS[s.kind],
      label: i === 0 ? `${s.count} x ${KIND_LABEL[s.kind]}` : '',
    }))
    out.lines.push(line(s, pts.length, placement))
  }

  // lights of one room column, several kinds: they share the room's points, kinds placed in a fixed order
  const byRoom = new Map<string, LightSpec[]>()
  for (const s of specs) byRoom.set(s.column, [...(byRoom.get(s.column) || []), s])
  for (const [column, list] of byRoom) {
    const type = list[0].type
    const placeable = list.filter(s => s.kind !== 'other')
    for (const s of list.filter(s => s.kind === 'other')) none(s, 'it is not a point light (metres of strip / profile), so it has no spot on the layout')
    if (!placeable.length) continue
    const box = type === 'living' ? living : type === 'dining' ? dining : type === 'kitchen' ? kitchen : type === 'passage' || type === 'lobby' ? passage : named(type)
    if (!box) { for (const s of placeable) none(s, `the ${column} room was not found on the layout`); continue }
    const taken: P[] = []
    for (const s of placeable) {
      const n = s.count
      let pts: P[], text: string
      if (type === 'kitchen') {
        const c: P = [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2]
        const horizontal = box.x1 - box.x0 >= box.y1 - box.y0
        const step = Math.min(50, (horizontal ? box.x1 - box.x0 : box.y1 - box.y0) / (n + 1))
        pts = Array.from({ length: n }, (_, i): P => { const o = (i - (n - 1) / 2) * step; return horizontal ? [c[0] + o, c[1]] : [c[0], c[1] + o] })
        text = 'Centre of the kitchen.'
      } else if (type === 'passage' || type === 'lobby') {
        const r = passageEnds(box, points, wm, n); pts = r.pts; text = r.how
      } else if (type === 'living') {
        const side = tvSide(box, tv)
        if (s.kind === 'single') {
          pts = livingRows(box, n, side, [0.1, 0.1]).slice(0, n)
          // all on the TV unit's strip: one row along the TV wall
          const across = side === 'top' || side === 'bottom'
          const at = across ? pts[0][1] : pts[0][0]
          pts = evenly((across ? box.x0 : box.y0) + 0.1 * (across ? box.x1 - box.x0 : box.y1 - box.y0), (across ? box.x1 : box.y1) - 0.1 * (across ? box.x1 - box.x0 : box.y1 - box.y0), n).map((u): P => (across ? [u, at] : [at, u]))
          text = 'On the TV unit strip, along the TV wall.'
        } else {
          pts = livingRows(box, n, side)
          const near = Math.ceil(n / 2)
          text = n >= 2 ? `${near} in a row along the TV wall (above the TV)${n - near ? ` and ${n - near} in a row on the opposite side` : ''}.` : 'Centre of the living room.'
        }
      } else {
        const here = ownPoints(box, points, otherBoxes).filter(p => inBox(box, p, 8) && !taken.some(t => Math.hypot(t[0] - p[0], t[1] - p[1]) < 4))
        if (here.length === n) { pts = here; text = 'On the ceiling light points of the layout.' }
        else if (here.length > n) { pts = farthest(here, n); text = 'On the layout\'s ceiling light points, spread over the room.' }
        else { pts = grid({ x0: box.x0 + 0.12 * (box.x1 - box.x0), y0: box.y0 + 0.12 * (box.y1 - box.y0), x1: box.x1 - 0.12 * (box.x1 - box.x0), y1: box.y1 - 0.12 * (box.y1 - box.y0) }, n); text = 'Spread evenly over the room.' }
      }
      taken.push(...pts)
      add(s, pts, text)
    }
  }
  const sum = (kind: LightKind) => specs.filter(s => s.kind === kind).reduce((a, s) => a + s.count, 0)
  const placed = (kind: LightKind) => out.lines.filter(l => l.kind === kind).reduce((a, l) => a + l.placed, 0)
  for (const kind of ['cob3', 'single'] as const) if (sum(kind) !== placed(kind)) out.notes.push(`${KIND_LABEL[kind]}: ${placed(kind)} of ${sum(kind)} placed on the layout.`)
  return out
}

/** The lighting page's price table, if the quotation has one (for printing next to the placement). */
export function lightingTable(matrix: AllocationMatrix): PriceTable | null {
  return (matrix.priceTables || []).find(t => { const a = t.columns.findIndex(c => /amount/i.test(c)); return a >= 0 && a < t.columns.length - 1 && t.rows.some(r => isLight(r.cells.join(' '))) }) || null
}
