/**
 * Placement harness: runs one quotation + layout case through the same code the CRM uses and checks Galaxy's rules.
 *
 * A case is the JSON the CRM downloads from "Save as training case" (or scripts/wiring-case.ts makes from the two PDFs):
 * the quotation's room table, the layout as read (labels, TV marks, walls) and, optionally, where every badge really goes
 * (`truth`, the badges after a person dragged them into place). Cases live in ./cases and run in wiringCases.test.ts.
 */
import { buildWiringPlan, parseDevice, roomTypeOf, unpackLayoutFacts, isSwitchDevice, type LayoutFacts, type PlacedDevice, type StoredLayoutFacts, type WiringInputs, type WiringPlan } from '../../wiringPlan'
import { withAutoRooms } from '../../wiringRooms'
import { placeLights, type LightPlan } from '../../lightPlacement'
import { computeMarkers, layoutRoomBoxes, layoutWallMap, badgeWallGap, isWallDevice, findMainDoor, livingEntrance, kitchenZones, layoutScale, BADGE_W, BADGE_H, type Marker } from '../../wiringMarkup'

export interface WiringCase {
  name: string
  quotation?: string
  wiring: WiringInputs
  facts: StoredLayoutFacts
  frame: { w: number; h: number }
  /** [quotation column ("main" for the entrance), badge, x, y] of every badge where it really goes */
  truth?: Array<[string, string, number, number]>
  /** largest mean badge error (px) this case is held to against `truth`; default 60 */
  maxMean?: number
  /** rule breaks the engine still has on this case (a layout it cannot read yet); held there so it can only get better; default 0 */
  maxProblems?: number
}

export interface CaseResult {
  facts: LayoutFacts
  plan: WiringPlan
  markers: Marker[]
  /** the lighting page's lights as placed (dots), the lines for the table and what could not be placed */
  lights: LightPlan
  /** rule breaks, one line each; an empty list is a pass */
  problems: string[]
  score: { mean: number; max: number; rows: Array<{ col: string; badge: string; err: number }> } | null
}

type B = { x0: number; y0: number; x1: number; y1: number }
const within = (b: B, x: number, y: number, pad: number) => x >= b.x0 - pad && x <= b.x1 + pad && y >= b.y0 - pad && y <= b.y1 + pad

export function runCase(c: WiringCase): CaseResult {
  const base = unpackLayoutFacts(c.facts) || { rooms: [], tvPoints: [], mainEntry: null }
  const facts = withAutoRooms(base, c.wiring.matrix)
  const plan = buildWiringPlan(c.wiring, facts)
  const markers = computeMarkers(plan, facts, c.wiring.matrix, c.frame.w, c.frame.h)
  const lights = placeLights({ matrix: c.wiring.matrix, facts, plan, markers, imgW: c.frame.w, imgH: c.frame.h })
  return { facts, plan, markers, lights, problems: [...checkRules(c, facts, plan, markers), ...checkLights(c, facts, lights)], score: c.truth ? scoreTruth(markers, c.truth) : null }
}

/**
 * 12. the lighting page's lights (rules of the user, 2026-10-05): every quoted point light is placed; the kitchen's lights
 * at the CENTRE of the kitchen (lights only - no device ever goes in a kitchen); a passage's lights at its start and its
 * end (two lights are well apart); the living room's lights in two rows, half along the TV wall and half opposite.
 */
function checkLights(c: WiringCase, facts: LayoutFacts, lights: LightPlan): string[] {
  const out: string[] = []
  const k = Math.max(c.frame.w, c.frame.h) / 1500
  const boxes = layoutRoomBoxes(facts)
  const centre = (m: Marker): [number, number] => [m.x + 7 * k, m.y + 7 * k]
  for (const l of lights.lines) if (l.kind !== 'other' && l.placed !== l.quoted) out.push(`lights: ${l.room}: ${l.quoted - l.placed} of ${l.quoted} ${l.item} not placed (${l.placement})`)
  const dots = (room: string, kind?: string) => lights.markers.filter(m => m.key.split('|')[1] === room && (!kind || m.key.split('|')[2] === kind)).map(centre)
  for (const room of new Set(lights.lines.map(l => l.room))) {
    const type = roomTypeOf(room)
    const pts = dots(room)
    if (type === 'kitchen' && pts.length) {
      const kb = facts.rooms.filter(r => r.type === 'kitchen').map(r => boxes?.get(r.id) || r.box).find((b): b is B => !!b)
      if (kb) {
        const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length, my = pts.reduce((a, p) => a + p[1], 0) / pts.length
        if (Math.hypot(mx - (kb.x0 + kb.x1) / 2, my - (kb.y0 + kb.y1) / 2) > 25 * k) out.push(`lights: ${room}: the lights are not at the centre of the kitchen`)
      }
    }
    if ((type === 'passage' || type === 'lobby') && pts.length >= 2) {
      const far = Math.max(...pts.flatMap(a => pts.map(b => Math.hypot(a[0] - b[0], a[1] - b[1]))))
      if (far < 40 * k) out.push(`lights: ${room}: the passage lights are bunched together - they go at its start and its end`)
    }
    if (type === 'living') {
      const cob = dots(room, 'cob3')
      if (cob.length >= 2) {
        const rows = (axis: 0 | 1) => { const vs = cob.map(p => p[axis]).sort((a, b) => a - b); const groups: number[][] = []; for (const v of vs) { const g = groups[groups.length - 1]; if (g && v - g[g.length - 1] <= 14 * k) g.push(v); else groups.push([v]) } return groups }
        const ok = [0, 1].some(a => { const g = rows(a as 0 | 1); return g.length === 2 && Math.abs(g[0].length - g[1].length) <= 1 && g[1][0] - g[0][g[0].length - 1] >= 40 * k })
        if (!ok) out.push(`lights: ${room}: the living lights are not in two rows (one along the TV wall, one on the opposite side)`)
      }
    }
  }
  return out
}

function checkRules(c: WiringCase, facts: LayoutFacts, plan: WiringPlan, markers: Marker[]): string[] {
  const out: string[] = []
  const { matrix } = c.wiring
  const k = Math.max(c.frame.w, c.frame.h) / 1500

  // 1. exactly the quotation: every quoted item once, nothing added
  const want = new Map<string, number>()
  // ...except what is never placed: whatever the quotation lists for a kitchen, and presence sensors when the layout has no bathroom
  const kitchenCols = new Set(matrix.columns.map((col, i) => (roomTypeOf(col) === 'kitchen' ? i : -1)).filter(i => i >= 0))
  const hasBath = facts.rooms.some(r => r.type === 'bathroom')
  const roomWise = matrix.rows.some(r => r.counts.some((c, i) => c > 0 && matrix.columns[i] !== 'Not room-wise'))
  for (const r of matrix.rows) {
    // lights and their drivers (COB driver, fibre-optic light / engine) are never placed on the device layout
    if (parseDevice(r.name).kind === 'light') continue
    if (parseDevice(r.name).kind === 'presence' && !hasBath) continue
    // only what the quotation gives a room is placed (a row with just a Total stays in the quotation) - unless no cell names a room at all
    const skipLoose = (i: number) => roomWise && matrix.columns[i] === 'Not room-wise'
    want.set(String(r.sr), (want.get(String(r.sr)) || 0) + r.counts.reduce((a, b, i) => a + (kitchenCols.has(i) || skipLoose(i) ? 0 : b), 0))
  }
  if (c.wiring.curtain > 0 && !matrix.rows.some(r => parseDevice(r.name).kind === 'curtain')) want.set('CM', c.wiring.curtain)
  if (c.wiring.lock > 0 && !matrix.rows.some(r => parseDevice(r.name).kind === 'lock')) want.set('DL', c.wiring.lock)
  const got = new Map<string, number>()
  for (const m of markers) got.set(m.badge, (got.get(m.badge) || 0) + 1)
  for (const badge of new Set([...want.keys(), ...got.keys()])) {
    const w = want.get(badge) || 0, g = got.get(badge) || 0
    if (w !== g) out.push(`badge ${badge}: the quotation has ${w}, the layout shows ${g}`)
  }

  // 1b. never a light or a driver (user's rule, 2026-10-12: "COB driver is light only - never add light"), and no curtain motor or lock the quotation does not list
  for (const room of plan.rooms) for (const d of room.devices) if (parseDevice(d.device).kind === 'light') out.push(`${room.column}: ${d.device} is a light - lights are never placed on the device layout`)
  for (const d of plan.entrance) if (parseDevice(d.device).kind === 'light') out.push(`entrance: ${d.device} is a light - lights are never placed on the device layout`)

  // 2. on the drawing
  for (const m of markers) if (m.x < 0 || m.y < 0 || m.x > c.frame.w || m.y > c.frame.h) out.push(`${m.key} (${m.badge}) is off the layout`)

  const boxes = layoutRoomBoxes(facts)
  const boxOf = (id: string | null) => (id ? boxes?.get(id) || facts.rooms.find(r => r.id === id)?.box || null : null)
  const devOf = (m: Marker): { room: WiringPlan['rooms'][number]; d: PlacedDevice } | null => {
    const [col, di] = m.key.split('|')
    const room = plan.rooms.find(r => r.column === col)
    return room && room.devices[Number(di)] ? { room, d: room.devices[Number(di)] } : null
  }
  const baths = facts.rooms.filter(r => r.type === 'bathroom').map(r => boxOf(r.id)).filter((b): b is B => !!b)

  for (const m of markers) {
    const hit = devOf(m)
    if (!hit) continue
    const { room, d } = hit
    const box = boxOf(room.layoutRoomId)
    // 3. a presence sensor is at the centre of a bathroom — not at its edge, and not in any other room
    if (d.slot === 'bath') {
      const cx = m.x + 15 * k, cy = m.y + 9 * k
      const central = (b: B) => {
        const bw = b.x1 - b.x0, bh = b.y1 - b.y0
        return Math.abs(cx - (b.x0 + b.x1) / 2) <= Math.max(25 * k, bw * 0.25) && Math.abs(cy - (b.y0 + b.y1) / 2) <= Math.max(25 * k, bh * 0.25)
      }
      if (baths.length && !baths.some(central)) out.push(`${room.column}: presence sensor (${m.badge}) is not at the centre of a bathroom`)
      continue
    }
    // 4. everything else of a located room is inside that room (the living room's entrance panel sits at the main entry)
    if (box && d.kind !== 'curtain' && d.slot !== 'mainDoor' && !(room.type === 'living' && d.slot === 'entrance') && !within(box, m.x, m.y, 45 * k)) out.push(`${room.column}: ${d.device} (${m.badge}) is outside its room`)
  }

  // 7. switches and sockets sit ON a wall — never floating in the middle of a room. (IR, VDP, lock, hub, curtain motor
  // and sensors follow their own rules; the labelled group of a room the layout doesn't have is a list to drag.)
  const wm = layoutWallMap(facts)
  // a badge beside a switch board the layout draws counts as on the wall (the board is on it)
  const byBoard = (m: { x: number; y: number }) => !!facts.boards?.some(([bx, by]) => bx >= m.x - 14 * k && bx <= m.x + BADGE_W * k + 14 * k && by >= m.y - 14 * k && by <= m.y + BADGE_H * k + 14 * k)
  if (wm) {
    for (const m of markers) {
      const [col, di] = m.key.split('|')
      const d = col === 'main' ? plan.entrance[Number(di)] : plan.rooms.find(r => r.column === col)?.devices[Number(di)]
      const room = plan.rooms.find(r => r.column === col)
      if (!d || !isWallDevice(d) || (room && !room.layoutRoomId)) continue
      const gap = byBoard(m) ? 0 : badgeWallGap(wm, m.x, m.y, BADGE_W * k, BADGE_H * k)
      if (gap > 10 * k) out.push(`${col}: ${d.device} (${m.badge}) is not on a wall (${Math.round(gap)} px away)`)
    }
  }

  // 9. presence sensors spread one per bathroom: no bathroom holds two while another bathroom has none
  const bathBoxes = facts.rooms.filter(r => r.type === 'bathroom').map(r => ({ r, b: boxOf(r.id) })).filter((x): x is { r: typeof x.r; b: B } => !!x.b)
  const sensors = markers.filter(m => devOf(m)?.d.slot === 'bath')
  if (bathBoxes.length && sensors.length) {
    const count = new Map<string, number>()
    for (const m of sensors) {
      const home = bathBoxes.find(x => within(x.b, m.x + 15 * k, m.y + 9 * k, 12 * k))
      if (home) count.set(home.r.id, (count.get(home.r.id) || 0) + 1)
    }
    const empty = bathBoxes.filter(x => !count.get(x.r.id)).length
    const doubled = [...count.values()].some(n => n > 1)
    if (doubled && empty > 0) out.push(`presence sensors: ${sensors.length} sensors but a bathroom has two while ${empty} bathroom(s) have none — one per bathroom`)
  }

  // 8. one quoted switch at the main door: on the wall just inside it, within 3-4 steps (about 10 ft) of the door
  const anySwitch = plan.rooms.some(r => r.devices.some(d => isSwitchDevice(d)))
  const doorSwitches = markers.filter(m => devOf(m)?.d.slot === 'mainDoor')
  if (anySwitch && doorSwitches.length !== 1) out.push(`main door: expected 1 switch at the main door, found ${doorSwitches.length}`)
  // ...where you step into the living room from the main door: inside the living room, within 2 steps of that entry
  const door = findMainDoor(facts)
  const entry = livingEntrance(plan, facts)
  if ((entry || door) && doorSwitches[0]) {
    const m = doorSwitches[0]
    const cx = m.x + BADGE_W * k / 2, cy = m.y + BADGE_H * k / 2
    const step = 2.5 * layoutScale(facts)
    if (entry) {
      const steps = Math.hypot(cx - entry.x, cy - entry.y) / step
      if (steps > 2) out.push(`main door: the switch (${m.badge}) is ${steps.toFixed(1)} steps from where you enter the living room (max 2)`)
      if (!within(entry.box, cx, cy, 20 * k)) out.push(`main door: the switch (${m.badge}) is not inside the living room`)
    } else if (door) {
      const steps = Math.hypot(cx - door.x, cy - door.y) / step
      if (steps > 4) out.push(`main door: the switch (${m.badge}) is ${steps.toFixed(1)} steps from the main door (max 4)`)
    }
    if (wm && !byBoard(m) && badgeWallGap(wm, m.x, m.y, BADGE_W * k, BADGE_H * k) > 10 * k) out.push(`main door: the switch (${m.badge}) is not on a wall`)
  }

  // 11. the main door gets a switch without a socket whenever the quotation has one (a socket there is where a person
  // standing at the door would charge a phone)
  const pureAvailable = plan.rooms.some(r => r.devices.some(d => isSwitchDevice(d) && !/socket|skt/i.test(d.device))) || plan.rooms.some(r => r.devices.some(d => d.slot === 'mainDoor' && !/socket|skt/i.test(d.device)))
  for (const m of doorSwitches) { const d = devOf(m)?.d; if (d && pureAvailable && /socket|skt/i.test(d.device)) out.push(`main door: the switch (${m.badge}) has a socket built in although a plain switch is quoted`) }
  for (const m of markers) { const d = devOf(m)?.d; if (d && d.kind === 'socket' && doorSwitches[0] && Math.hypot(m.x - doorSwitches[0].x, m.y - doorSwitches[0].y) < 50 * k) out.push(`main door: a socket (${m.badge}) is next to the main door switch — only switches there`) }

  // 10. nothing in (or on the walls of) a kitchen, whatever the quotation lists for it
  for (const z of kitchenZones(plan, facts)) {
    for (const m of markers) {
      if (m.key.startsWith('main|')) continue
      if (z.inside(m.x + BADGE_W * k / 2, m.y + BADGE_H * k / 2)) out.push(`kitchen: ${m.key.split('|')[0]} item (${m.badge}) is placed in the kitchen`)
    }
  }

  for (const room of plan.rooms) {
    const ms = markers.filter(m => m.key.startsWith(room.column + '|'))
    const at = (slot: string) => ms.filter(m => devOf(m)?.d.slot === slot)
    // 5. sockets on both sides of the bed: two different places
    if (room.type === 'bedroom' && room.layoutRoomId) {
      const L = at('bedLeft')[0], R = at('bedRight')[0]
      if (L && R && Math.hypot(L.x - R.x, L.y - R.y) < 40 * k) out.push(`${room.column}: left and right bed-side panels are on top of each other`)
    }
    // 6. IR under the TV the layout marks in this room
    const lr = facts.rooms.find(r => r.id === room.layoutRoomId)
    const ir = at('ir')[0]
    if (lr && ir && room.hasTv && room.tvSource === 'layout') {
      const owner = (t: { x: number; y: number }) => [...facts.rooms].sort((a, b) => Math.hypot(a.x - t.x, a.y - t.y) - Math.hypot(b.x - t.x, b.y - t.y))[0]
      const tv = facts.tvPoints.filter(t => owner(t)?.id === lr.id)
      if (tv.length && !tv.some(t => Math.hypot(ir.x - t.x, ir.y - t.y) < 90 * k)) out.push(`${room.column}: IR is not under the TV`)
    }
  }
  return out
}

/** Badge-by-badge distance to where a person placed it (same column + badge number, nearest first). */
export function scoreTruth(markers: Marker[], truth: NonNullable<WiringCase['truth']>) {
  const free = [...markers]
  const rows = truth.map(([col, badge, tx, ty]) => {
    const cand = free.map((m, i) => ({ m, i })).filter(({ m }) => m.key.split('|')[0] === col && m.badge === badge)
      .sort((a, b) => Math.hypot(a.m.x - tx, a.m.y - ty) - Math.hypot(b.m.x - tx, b.m.y - ty))[0]
    if (!cand) return { col, badge, err: Infinity }
    free.splice(cand.i, 1)
    return { col, badge, err: Math.round(Math.hypot(cand.m.x - tx, cand.m.y - ty)) }
  })
  const finite = rows.map(r => r.err).filter(Number.isFinite)
  return { mean: finite.length ? finite.reduce((a, b) => a + b, 0) / finite.length : Infinity, max: Math.max(0, ...rows.map(r => r.err)), rows }
}
