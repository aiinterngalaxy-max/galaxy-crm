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
  const free = roomRegions(wm)
    .filter(g => !facts.rooms.some(r => inside(g, r)) && aspect(g) <= 3.2)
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
    for (const g of [...free]) if (g.area >= 0.06 * ref && g.area <= 0.7 * ref) take('bathroom', x => x === g)
  }
  const out = added.length ? { ...facts, rooms: [...facts.rooms, ...added] } : facts
  byKey.set(key, out)
  return out
}
