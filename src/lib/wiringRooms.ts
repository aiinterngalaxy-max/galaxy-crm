/**
 * Rooms for layouts that are not marked room-wise.
 *
 * Many architects' layouts name only some rooms, or none (and an image upload has no text at all). The quotation still
 * says which rooms it covers (Living / Bed 1 / Bed 2 / Bath ...), so every closed room is found from the drawn walls and
 * the quotation's rooms that the labels did not cover are matched to them by size:
 *  - living  : the largest room
 *  - bedroom : the next largest, roughly square rooms, preferring those sharing a wall with a small room (an attached toilet)
 *  - office / kitchen / other columns : the next largest that are left; entry / dining / passage share the living room
 *  - bathroom: the small closed rooms (only looked for when a presence sensor or a bathroom column needs one)
 * Each is a guess the user can change in the "Layout room" picker; nothing here adds or removes a quoted item.
 */
import { buildWallMap, roomRegions, localBox, type Region } from './wiringGeometry'
import { lightSpecs, ownPoints, splitOpenPlan, gapBetween, boxArea, overlap } from './lightSpecs'
import { parseDevice, roomTypeOf, UNASSIGNED, type AllocationMatrix, type LayoutFacts, type LayoutRoom } from './wiringPlan'
import type { RoomType } from './lightingLayout'

/** column types that are normally part of the living room's open plan */
export const OPEN_PLAN = new Set<RoomType>(['dining', 'lobby', 'passage'])

const cache = new WeakMap<LayoutFacts, Map<string, LayoutFacts>>()

const inside = (r: Region, p: { x: number; y: number }) => p.x >= r.box.x0 && p.x <= r.box.x1 && p.y >= r.box.y0 && p.y <= r.box.y1
const aspect = (r: Region) => {
  const w = r.box.x1 - r.box.x0, h = r.box.y1 - r.box.y0
  return Math.max(w, h) / Math.max(1, Math.min(w, h))
}

/** `facts` plus a room for every quotation room the labels did not cover, found from the walls. Cached per facts. */
export function withAutoRooms(facts: LayoutFacts, matrix: AllocationMatrix): LayoutFacts {
  return withLightRooms(autoRoomsBase(facts, matrix), matrix)
}

const lightCache = new WeakMap<LayoutFacts, Map<string, LayoutFacts>>()

/**
 * Rooms the lighting page needs that the walls and labels leave open:
 *  - a kitchen known only from a "KINDLY CONFIRM HOB POSITION" note takes the wall region nearest that note
 *  - an open-plan living area is cut into living and dining when the lighting page has a dining column: the group of
 *    ceiling points that has as many points as the dining column has lights, set apart from the rest, is the dining part
 */
function withLightRooms(facts: LayoutFacts, matrix: AllocationMatrix): LayoutFacts {
  if (!facts.walls?.length || !facts.frame) return facts
  const key = matrix.columns.join('|') + '#' + JSON.stringify((matrix.priceTables || []).map(t => t.rows.map(r => r.cells.join(',')).join(';')))
  const byKey = lightCache.get(facts) || new Map<string, LayoutFacts>()
  lightCache.set(facts, byKey)
  const hit = byKey.get(key)
  if (hit) return hit
  const { specs } = lightSpecs(matrix)
  const sum = (t: string) => specs.filter(s => s.type === t).reduce((a, s) => a + s.count, 0)
  const hint = facts.rooms.find(r => r.type === 'kitchen' && r.hint && !r.box)
  const nDining = sum('dining')
  const needDining = nDining > 0 && !facts.rooms.some(r => r.type === 'dining')
  let out = facts
  if (hint || needDining) {
    const regions = roomRegions(buildWallMap(facts.walls, facts.frame.w, facts.frame.h))
    let rooms = [...facts.rooms]
    if (hint) {
      const largest = Math.max(...regions.map(g => g.area), 1)
      const at = { x0: hint.x, y0: hint.y, x1: hint.x, y1: hint.y }
      const taken = (g: Region) => rooms.some(r => r !== hint && r.box && overlap(r.box, g.box) > 0.5 * g.area)
      const near = regions.filter(g => g.area <= 0.5 * largest && !taken(g)).map(g => ({ g, d: gapBetween(g.box, at) })).filter(c => c.d <= 150).sort((a, b) => a.d - b.d)[0]
      if (near) rooms = rooms.map(r => (r === hint ? { ...r, box: near.g.box, x: near.g.deep.x, y: near.g.deep.y } : r))
    }
    const living = rooms.find(r => r.type === 'living' && r.box)
    if (needDining && living?.box) {
      const lb = living.box
      const cut = splitOpenPlan(lb, ownPoints(lb, (facts.lights || []).map(p => [p[0], p[1]] as [number, number]), [...regions.map(g => g.box), ...rooms.filter(r => r !== living && r.box).map(r => r.box!)]), nDining, sum('living'), null, false)
      if (cut && boxArea(cut.dining) > 0.05 * boxArea(lb) && boxArea(cut.living) > 0.1 * boxArea(lb)) {
        rooms = rooms.map(r => (r === living ? { ...r, box: cut.living } : r))
        rooms.push({ id: 'auto-dining-1', name: 'Dining 1 (from walls)', type: 'dining', x: (cut.dining.x0 + cut.dining.x1) / 2, y: (cut.dining.y0 + cut.dining.y1) / 2, auto: true, box: cut.dining })
      }
    }
    out = { ...facts, rooms }
  }
  byKey.set(key, out)
  return out
}

function autoRoomsBase(facts: LayoutFacts, matrix: AllocationMatrix): LayoutFacts {
  if (!facts.walls?.length || !facts.frame) return facts
  const key = matrix.columns.join('|') + '#' + matrix.rows.map(r => `${r.name}:${r.counts.join(',')}`).join('|')
  const byKey = cache.get(facts) || new Map<string, LayoutFacts>()
  cache.set(facts, byKey)
  const hit = byKey.get(key)
  if (hit) return hit

  const types = matrix.columns.filter(c => c !== UNASSIGNED).map(roomTypeOf)
  const need: Partial<Record<RoomType, number>> = {}
  for (const t of types) need[t] = (need[t] || 0) + 1
  for (const r of facts.rooms) if (need[r.type]) need[r.type] = need[r.type]! - 1
  const presence = matrix.rows.some(r => parseDevice(r.name).kind === 'presence' && r.counts.some(c => c > 0))
  const wantBaths = presence || (need.bathroom || 0) > 0
  const missing = Object.values(need).some(n => (n || 0) > 0)
  if (!missing && !(presence && !facts.rooms.some(r => r.type === 'bathroom'))) { byKey.set(key, facts); return facts }

  const wm = buildWallMap(facts.walls, facts.frame.w, facts.frame.h)
  // regions holding a named room (any type: passages, kitchens ...) are that room already
  // a layout that draws light points / switch boards: a real room has at least one (the empty margin and title block do not)
  const marks = [...(facts.lights || []), ...(facts.boards || [])]
  const hasMark = (g: Region) => !marks.length || marks.some(([x, y]) => x >= g.box.x0 && x <= g.box.x1 && y >= g.box.y0 && y <= g.box.y1)
  const free = roomRegions(wm)
    .filter(g => !facts.rooms.some(r => inside(g, r)) && aspect(g) <= 3.2 && hasMark(g))
    .sort((a, b) => b.area - a.area)
  const added: LayoutRoom[] = []
  const take = (type: RoomType, ok: (g: Region) => boolean) => {
    const i = free.findIndex(ok)
    if (i < 0) return
    const [g] = free.splice(i, 1)
    const n = added.filter(a => a.type === type).length + 1
    const label = type === 'living' ? 'Living' : type === 'bedroom' ? 'Bedroom' : type === 'bathroom' ? 'Bathroom' : type[0].toUpperCase() + type.slice(1)
    // a room with no wall between its parts (an open-plan living with a kitchen or entry passage off it) is the
    // rectangle around its most open point — so nothing of it is placed in the kitchen or the passage
    const lb = localBox(wm, g.deep.x, g.deep.y, g.box)
    const box = (lb.x1 - lb.x0) * (lb.y1 - lb.y0) >= 0.3 * g.area ? lb : g.box
    added.push({ id: `auto-${type}-${n}`, name: `${label} ${n} (from walls)`, type, x: g.deep.x, y: g.deep.y, auto: true, box })
  }
  const largest = free[0]?.area || 0
  // a bedroom usually has its toilet / bath against one wall; a kitchen or the living room does not
  const gap = (a: Region, b: Region) => Math.hypot(Math.max(0, a.box.x0 - b.box.x1, b.box.x0 - a.box.x1), Math.max(0, a.box.y0 - b.box.y1, b.box.y0 - a.box.y1))
  const all = [...free]
  const attached = (g: Region) => all.some(o => o !== g && o.area <= 0.45 * g.area && o.area >= 0.08 * g.area && gap(g, o) <= 40)
  // the living room: the largest room without an attached toilet (else simply the largest)
  for (let k = 0; k < (need.living || 0); k++) {
    const pick = free.find(g => !attached(g) && g.area >= 0.5 * largest) || free[0]
    if (pick) take('living', g => g === pick)
  }
  const bedScore = (g: Region) => g.area * (attached(g) ? 1.5 : 1)
  for (let k = 0; k < (need.bedroom || 0); k++) {
    const best = free.filter(g => aspect(g) <= 2.2 && g.area >= 0.22 * largest).sort((a, b) => bedScore(b) - bedScore(a))[0]
    if (best) take('bedroom', g => g === best)
  }
  // closed rooms (office / study, kitchen ...) next; entry, dining and passage are usually open to the living room and
  // share it (buildWiringPlan) rather than taking a closed room that belongs to something else
  for (const [t, n] of Object.entries(need) as Array<[RoomType, number]>) {
    if (OPEN_PLAN.has(t) || t === 'living' || t === 'bedroom' || t === 'bathroom') continue
    for (let k = 0; k < n; k++) take(t, g => g.area >= 0.08 * largest)
  }
  if (wantBaths) {
    // bathrooms: the small closed rooms; every one is offered so each room's presence sensor can use its attached one
    const beds = [...facts.rooms, ...added].filter(r => r.type === 'bedroom' && r.box).map(r => (r.box!.x1 - r.box!.x0) * (r.box!.y1 - r.box!.y0))
    const ref = beds.length ? beds.sort((a, b) => a - b)[Math.floor(beds.length / 2)] : largest * 0.5
    for (const g of [...free]) if (g.area >= 0.06 * ref && g.area <= 0.5 * ref) take('bathroom', x => x === g)
  }
  const out = added.length ? { ...facts, rooms: [...facts.rooms, ...added] } : facts
  byKey.set(key, out)
  return out
}
