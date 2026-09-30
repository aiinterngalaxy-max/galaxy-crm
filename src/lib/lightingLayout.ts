/**
 * Lighting / electrical layout suggester for the Quotation Builder.
 *
 * Pure functions, no I/O. Takes room names (and sizes when the plan states them) and proposes, per room:
 * main lights, accent lights, ceiling fans, exhaust fans, cove/strip length and switchboards.
 *
 * The numbers come from six finished layouts by different designers (see data/lightingStyles.json). Designer
 * style moves the counts far more than room size does, so the caller picks a STYLE and every count is a
 * starting point the user edits. Nothing here prices anything: Galaxy's catalogue has no ceiling lights.
 */
import styleData from '../data/lightingStyles.json'

export type RoomType =
  | 'bedroom' | 'living' | 'dining' | 'kitchen' | 'bathroom' | 'wardrobe'
  | 'mandir' | 'utility' | 'lobby' | 'passage' | 'balcony' | 'other'

export interface LightingRoom {
  id: string
  name: string
  type: RoomType
  sqft: number
  /** where sqft came from: printed on the plan, a typical default for the room type, or typed by the user */
  sizeSource: 'plan' | 'default' | 'manual'
  main: number
  accent: number
  fan: number
  exhaust: number
  coveM: number
  switchboards: number
  /** true once the user changed any count, so "Regenerate" never silently overwrites their edit */
  edited?: boolean
}

export interface LightingExtra { id: string; label: string; qty: number }

export interface LightingPlan {
  style: string
  rooms: LightingRoom[]
  extras: LightingExtra[]
  source: 'pdf' | 'manual'
}

export const DEFAULT_STYLE = 'pratish'
export const STYLE_OPTIONS: Array<{ id: string; label: string; description: string }> =
  Object.entries(styleData.styles).map(([id, s]) => ({ id, label: s.label, description: s.description }))

export const ROOM_TYPE_LABELS: Record<RoomType, string> = {
  bedroom: 'Bedroom', living: 'Living', dining: 'Dining', kitchen: 'Kitchen', bathroom: 'Bathroom / toilet',
  wardrobe: 'Wardrobe / dressing', mandir: 'Mandir / pooja', utility: 'Utility / store', lobby: 'Lobby / entrance',
  passage: 'Passage', balcony: 'Balcony', other: 'Other',
}

/** typical size used only when the plan does not print one; always flagged so the user knows to check it */
const DEFAULT_SQFT: Record<RoomType, number> = {
  bedroom: 130, living: 200, dining: 100, kitchen: 80, bathroom: 40, wardrobe: 40,
  mandir: 30, utility: 30, lobby: 50, passage: 40, balcony: 40, other: 60,
}

/** switchboards drawn per room in the one layout that showed them (Pratish switchboard page) */
const SWITCHBOARDS: Record<RoomType, number> = {
  bedroom: 4, living: 6, dining: 2, kitchen: 2, bathroom: 1, wardrobe: 1,
  mandir: 1, utility: 1, lobby: 1, passage: 1, balcony: 0, other: 1,
}

const KEYWORDS: Array<[RoomType, RegExp]> = [
  ['bathroom', /\b(bath\s*room|bathroom|toilet|w\.?\s?c\.?|powder|shower|lavatory|washroom)\b/i],
  ['bedroom', /\b(bed\s*room|bedroom|master\s*br|guest\s*room|kids?\s*room|nursery)\b/i],
  ['wardrobe', /\b(wardrobe|dressing|walk[\s-]?in|closet)\b/i],
  ['kitchen', /\b(kitchen|pantry|modular\s*kitchen)\b/i],
  ['living', /\b(living|hall|lounge|drawing\s*room|family\s*room)\b/i],
  ['dining', /\b(dining)\b/i],
  ['mandir', /\b(mandir|pooja|puja|temple|prayer)\b/i],
  ['utility', /\b(utility|laundry|wash\s*area|servant|maid|store\s*room|storeroom)\b/i],
  ['lobby', /\b(lobby|foyer|entrance|entry|vestibule)\b/i],
  ['passage', /\b(passage|corridor|lift\s*lobby|gallery)\b/i],
  ['balcony', /\b(balcony|terrace|deck|sit[\s-]?out|verandah|veranda)\b/i],
]

/** Words that mean the text is a fixture, furniture item, annotation or title block, never a room. */
const NOT_A_ROOM = /\b(lights?|lighting|fan|a\.?c\.?|split|cassette|point|pelmet|switch(?:es)?|boards?|sockets?|tables?|sofa|unit|counter|cabinet|cupboard|shelf|mirror|niche|storage|overhead|hgt|ht|cill|win|layout|drawing|plan|main\s*entry|main\s*entrance|lift|duct|pipes?|sink|basin|hob|fridge|refrigerator|machine|chair|console|tv|rack|scale|date|north)\b/i
/** A bare "W.C" / "WC" is usually the toilet fixture drawn inside a bathroom, so it only counts as a room when no proper bathroom label is near. */
const WEAK_BATH = /^[^a-z]*w\.?\s?c\.?[^a-z]*$/i

/** Room type for a label, or null when the text is not a room name. Bathroom wins over bedroom ("Master bathroom"). */
export function classifyRoom(label: string): RoomType | null {
  const text = label.replace(/\s+/g, ' ').trim()
  if (!text || text.length > 60) return null
  // "dining area" / "wash area" style names are rooms even though they contain ordinary words
  if (NOT_A_ROOM.test(text.replace(/\b(drawing\s*room)\b/gi, ''))) return null
  for (const [type, re] of KEYWORDS) if (re.test(text)) return type
  return null
}

/** "13'-1\" X 12'-7\"", "14'-3\"x10'-6\"", "11' x 12'" -> feet. Null when not a room size. */
export function parseSizeFt(text: string): { w: number; h: number } | null {
  const num = String.raw`(\d{1,2})\s*(?:'|’|ft|feet)?\s*(?:-\s*(\d{1,2})\s*(?:"|”|''|in)?)?`
  const re = new RegExp(`${num}\\s*[xX×]\\s*${num}`)
  const m = text.match(re)
  if (!m) return null
  const w = Number(m[1]) + Number(m[2] || 0) / 12
  const h = Number(m[3]) + Number(m[4] || 0) / 12
  if (w < 2 || h < 2 || w > 45 || h > 45) return null
  return { w, h }
}

export interface LabelItem { text: string; x: number; y: number }

/**
 * Rooms from the text of a PDF plan. `labels` are text runs with positions in any consistent unit;
 * `radius` is how near (same unit) a printed size must be to count as that room's size.
 */
export function roomsFromLabels(labels: LabelItem[], radius: number, style: string): LightingRoom[] {
  const sizes = labels.map(l => ({ l, s: parseSizeFt(l.text) })).filter(x => x.s)
  const typed = labels.map(l => ({ l, type: classifyRoom(l.text) })).filter((x): x is { l: LabelItem; type: RoomType } => !!x.type)
  const isWeak = (t: string) => WEAK_BATH.test(t.replace(/["”'’\d]/g, '').trim())
  const strongBath = typed.filter(x => x.type === 'bathroom' && !isWeak(x.l.text))
  const rooms: LightingRoom[] = []
  const seen: Array<{ type: RoomType; x: number; y: number }> = []
  for (const { l, type } of typed) {
    if (type === 'bathroom' && isWeak(l.text) && strongBath.some(b => Math.hypot(b.l.x - l.x, b.l.y - l.y) <= radius * 2.2)) continue
    // one label can be split across lines ("PARENTS" / "BEDROOM") or repeated by a furniture tag: keep one room per spot
    if (seen.some(s => s.type === type && Math.hypot(s.x - l.x, s.y - l.y) < radius)) continue
    seen.push({ type, x: l.x, y: l.y })
    let size: { w: number; h: number } | null = parseSizeFt(l.text)
    if (!size) {
      const near = sizes
        .map(({ l: sl, s }) => ({ s: s!, d: Math.hypot(sl.x - l.x, sl.y - l.y) }))
        .filter(n => n.d <= radius)
        .sort((a, b) => a.d - b.d)[0]
      size = near ? near.s : null
    }
    const sqft = size ? Math.round(size.w * size.h) : DEFAULT_SQFT[type]
    rooms.push(suggestRoom({
      id: crypto.randomUUID(), name: roomName(l, labels, radius), type, sqft, sizeSource: size ? 'plan' : 'default',
    }, style, size))
  }
  return rooms
}

const toTitle = (s: string) =>
  s === s.toUpperCase() ? s.toLowerCase().replace(/(^|[\s/-])([a-z])/g, (_m, a: string, b: string) => a + b.toUpperCase()) : s

/** Label text without any printed size; a bare "BEDROOM" borrows the word printed just above it ("PARENTS"). */
function roomName(l: LabelItem, all: LabelItem[], radius: number): string {
  const clean = l.text.replace(/\s+/g, ' ').replace(parseSizeRegexGlobal, '').replace(/["”]+$/g, '').trim()
  const bare = /^(bed\s*room|bedroom|bath\s*room|bathroom|toilet|wardrobe|kitchen|living|dining)( area| room)?$/i.test(clean)
  if (bare) {
    const above = all
      .filter(o => o !== l && o.y < l.y && l.y - o.y <= radius * 0.5 && Math.abs(o.x - l.x) <= radius * 0.8)
      .filter(o => /^[A-Za-z' ]{2,18}$/.test(o.text.trim()) && !classifyRoom(o.text) && !NOT_A_ROOM.test(o.text))
      .sort((a, b) => (l.y - a.y) - (l.y - b.y))[0]
    if (above) return toTitle(`${above.text.trim()} ${clean}`)
  }
  return toTitle(clean || l.text.trim())
}
const parseSizeRegexGlobal = /\d{1,2}\s*['’]\s*(?:-\s*\d{1,2}\s*["”]?)?\s*[xX×]\s*\d{1,2}\s*['’]\s*(?:-\s*\d{1,2}\s*["”]?)?/g

/** Fill the counts for a room from the chosen style. Keeps id/name/type/size; overwrites counts and clears `edited`. */
export function suggestRoom(
  base: Pick<LightingRoom, 'id' | 'name' | 'type' | 'sqft' | 'sizeSource'>,
  style: string,
  sizeFt?: { w: number; h: number } | null,
): LightingRoom {
  const styles = styleData.styles as Record<string, { types: Record<string, { per: number | null; accPer: number | null; fan: number; exh: number; lin: number }> }>
  const s = styles[style] || styles[DEFAULT_STYLE]
  const t = s.types[base.type] || s.types.bedroom
  const per = t.per || 30
  const main = base.type === 'other' ? 0 : Math.max(1, Math.round(base.sqft / per))
  const accent = t.accPer ? Math.round(base.sqft / t.accPer) : 0
  let fan = t.fan
  if (base.type === 'bedroom') fan = Math.max(1, fan)
  if (base.type === 'living') fan = Math.max(fan, Math.round(base.sqft / 150), 1)
  // ventilation is not a style choice
  const exhaust = ['bathroom', 'kitchen', 'utility'].includes(base.type) ? 1 : 0
  // cove/strip runs the room perimeter inset ~0.8 ft when the style uses it; without printed sides assume a 1.2 : 1 room
  let coveM = 0
  if (t.lin) {
    const w = sizeFt ? sizeFt.w : Math.sqrt(base.sqft * 1.2)
    const h = sizeFt ? sizeFt.h : base.sqft / Math.sqrt(base.sqft * 1.2)
    coveM = Math.round(2 * (Math.max(w - 1.6, 1) + Math.max(h - 1.6, 1)) * 0.3048 * 10) / 10
  }
  return { ...base, main, accent, fan, exhaust, coveM, switchboards: SWITCHBOARDS[base.type], edited: false }
}

/** New room the user adds by hand. */
export function newRoom(name: string, type: RoomType, style: string, sqft?: number): LightingRoom {
  const size = sqft && sqft > 0 ? sqft : DEFAULT_SQFT[type]
  return suggestRoom({ id: crypto.randomUUID(), name, type, sqft: size, sizeSource: sqft && sqft > 0 ? 'manual' : 'default' }, style)
}

/** Re-run the style on every room the user has not edited by hand. */
export function regenerate(plan: LightingPlan, style: string): LightingPlan {
  return {
    ...plan,
    style,
    rooms: plan.rooms.map(r => (r.edited ? r : suggestRoom(r, style))),
  }
}

export function emptyPlan(style: string = DEFAULT_STYLE, source: LightingPlan['source'] = 'manual'): LightingPlan {
  return { style, rooms: [], extras: [], source }
}

export function planTotals(plan: LightingPlan) {
  const t = { main: 0, accent: 0, fan: 0, exhaust: 0, coveM: 0, switchboards: 0 }
  for (const r of plan.rooms) {
    t.main += r.main; t.accent += r.accent; t.fan += r.fan
    t.exhaust += r.exhaust; t.coveM += r.coveM; t.switchboards += r.switchboards
  }
  t.coveM = Math.round(t.coveM * 10) / 10
  return t
}

/** The few fields of an uploaded quotation's line items the layout needs (kept small so it saves with the quote). */
export interface QuotationLine { room: string; category: string; label: string; quantity: number }

const normName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/**
 * Lighting layout from an uploaded quotation plus (optionally) the rooms read off the floor plan.
 *  - Rooms come from the quotation's room headings; each borrows its size from the matching floor-plan room
 *    (same name, else the next unused room of the same type), otherwise the typical size for the room type.
 *  - Counts come from the chosen style, exactly like a plan-only layout.
 *  - Switchboards: when the quotation prices Elysia panels for a room, that panel count IS the number of
 *    switchboards, so it replaces the style guess.
 *  - Floor-plan rooms the quotation does not mention are kept; other quoted categories (curtains, Wi-Fi/camera)
 *    are totalled into "extras" so they show in the layout.
 */
export function layoutFromQuotation(lines: QuotationLine[], floorRooms: LightingRoom[], style: string): LightingPlan {
  const byRoom = new Map<string, { name: string; lines: QuotationLine[] }>()
  for (const l of lines) {
    const name = l.room.trim()
    if (!name) continue
    const key = normName(name)
    if (!byRoom.has(key)) byRoom.set(key, { name, lines: [] })
    byRoom.get(key)!.lines.push(l)
  }
  const unused = [...floorRooms]
  const takeFloorRoom = (name: string, type: RoomType) => {
    const key = normName(name)
    let i = unused.findIndex(r => normName(r.name) === key)
    if (i < 0) i = unused.findIndex(r => r.type === type)
    return i >= 0 ? unused.splice(i, 1)[0] : null
  }
  const rooms: LightingRoom[] = []
  for (const { name, lines: rl } of byRoom.values()) {
    const type = classifyRoom(name) || 'other'
    const match = takeFloorRoom(name, type)
    const sqft = match ? match.sqft : DEFAULT_SQFT[type]
    const room = suggestRoom({ id: crypto.randomUUID(), name, type, sqft, sizeSource: match ? match.sizeSource : 'default' }, style)
    const panels = rl.filter(l => l.category === 'Elysia').reduce((n, l) => n + (l.quantity || 0), 0)
    if (panels > 0) { room.switchboards = Math.min(99, Math.round(panels)); room.edited = true }
    rooms.push(room)
  }
  const extras: LightingExtra[] = []
  for (const cat of ['Vitrum', 'Curtain', 'WiFi/Camera']) {
    const qty = lines.filter(l => l.category === cat).reduce((n, l) => n + (l.quantity || 0), 0)
    if (qty > 0) extras.push({ id: crypto.randomUUID(), label: `${cat} (from quotation)`, qty: Math.round(qty) })
  }
  return { style, rooms: [...rooms, ...unused], extras, source: 'pdf' }
}
