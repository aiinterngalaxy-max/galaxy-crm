/**
 * What the quotation's lighting page says (lights and their count per room) and the pure geometry that reads it against a
 * layout. Kept apart from lightPlacement so the room finder (wiringRooms) can use it without a circular import.
 */
import type { Box } from './wiringGeometry'
import { roomTypeOf, type AllocationMatrix } from './wiringPlan'
import type { RoomType } from './lightingLayout'
import type { Marker } from './wiringMarkup'

export type LightKind = 'cob3' | 'single' | 'other'
export interface LightSpec { column: string; type: RoomType; item: string; kind: LightKind; count: number; sr?: number }
export interface LightLine { room: string; item: string; quoted: number; placed: number; placement: string; sr?: number; kind: LightKind }
export interface LightPlan { markers: Marker[]; lines: LightLine[]; notes: string[] }

export const LIGHT_COLORS: Record<LightKind, string> = { cob3: '#00838f', single: '#7b3fb5', other: '#ef6c00' }
export const KIND_LABEL: Record<LightKind, string> = { cob3: 'COB 3in1', single: 'COB single', other: 'light' }

// ── Reading the lighting page ─────────────────────────────────────────────────

const isDriver = (text: string) => /driver|smps|controller|adapter|power\s*supply/i.test(text) && !/\blight|cob|lamp|spot/i.test(text)
export const isLight = (text: string) => /light|cob|spot|lamp|strip|profile|track|chandelier|fume|\bled\b/i.test(text)

/** Every light of the quotation with its count per room column: the price tables that have room columns after Amount. */
export function lightSpecs(matrix: AllocationMatrix): { specs: LightSpec[]; unread: string[] } {
  const specs: LightSpec[] = []
  const unread: string[] = []
  for (const t of matrix.priceTables || []) {
    const amount = t.columns.findIndex(c => /amount/i.test(c))
    const tail = t.columns.map((_, i) => i).filter(i => amount >= 0 && i > amount && t.columns[i].trim())
    if (!tail.length) continue
    const col = (re: RegExp) => t.columns.findIndex(c => re.test(c))
    const desc = col(/description|item|spec/i), model = col(/model/i), watt = col(/watt/i)
    if (!t.rows.some(r => isLight(`${r.cells[desc] || ''} ${r.cells[model] || ''}`))) continue
    let sr: number | undefined
    t.rows.forEach((r, ri) => {
      if (r.sr != null) sr = r.sr
      const text = `${r.cells[desc] || ''} ${r.cells[model] || ''}`.replace(/\s+/g, ' ').trim()
      if (!text || isDriver(text) || !isLight(text)) return
      const kind: LightKind = /3\s*in\s*1/i.test(text) ? 'cob3' : /\bcob\b|spot|down\s*light/i.test(text) && !/strip|profile|dual|track/i.test(text) ? 'single' : 'other'
      const w = (r.cells[watt] || '').replace(/\s*w$/i, '').trim()
      // the driver printed under a light travels with it: "COB LIGHT (3in1) EGL 901, 12W + Zigbee driver 12W"
      const next = t.rows[ri + 1]
      const nextText = next ? `${next.cells[desc] || ''} ${next.cells[model] || ''}`.replace(/\s+/g, ' ').trim() : ''
      const driver = next && next.sr == null && isDriver(nextText) && tail.every(c => (next.cells[c] || '') === (r.cells[c] || '')) ? ` + ${nextText.replace(/^\W+/, '')}${next.cells[watt] ? ` ${next.cells[watt].replace(/\s*w$/i, '')}W` : ''}` : ''
      const item = `${text}${w ? `, ${w}W` : ''}${driver}`
      for (const c of tail) {
        const raw = (r.cells[c] || '').trim()
        if (!raw) continue
        if (!/^\d+$/.test(raw)) { unread.push(`${t.columns[c]}: "${raw}" for ${text}`); continue }
        specs.push({ column: t.columns[c].trim(), type: roomTypeOf(t.columns[c]), item, kind, count: Number(raw), ...(sr != null ? { sr } : {}) })
      }
    })
  }
  return { specs, unread }
}


// ── Geometry helpers ──────────────────────────────────────────────────────────

export type P = [number, number]
export const evenly = (a: number, b: number, n: number) => Array.from({ length: n }, (_, i) => a + ((b - a) * (i + 0.5)) / n)
export const spread = (a: number, b: number, n: number) => (n === 1 ? [a] : Array.from({ length: n }, (_, i) => a + ((b - a) * i) / (n - 1)))
export const inBox = (b: Box, [x, y]: number[], pad = 0) => x >= b.x0 + pad && x <= b.x1 - pad && y >= b.y0 + pad && y <= b.y1 - pad
export const boxArea = (b: Box) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0)
export const overlap = (a: Box, b: Box) => boxArea({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) })
export const gapBetween = (a: Box, b: Box) => Math.hypot(Math.max(0, a.x0 - b.x1, b.x0 - a.x1), Math.max(0, a.y0 - b.y1, b.y0 - a.y1))

/**
 * The ceiling points that belong to this room: inside its box and not inside a smaller room or wall region that overlaps it
 * (a kitchen's light lying inside the box of the L-shaped living area next to it belongs to the kitchen).
 */
export function ownPoints(box: Box, points: P[], others: Box[]): P[] {
  const area = boxArea(box)
  return points.filter(p => inBox(box, p) && !others.some(o => boxArea(o) < 0.95 * area && inBox(o, p)))
}

/**
 * An open-plan living + dining area cut in two. The layout's ceiling points show where: the dining column has `nDining`
 * lights, and one end of the area has exactly that many points in a group set apart from the rest. With no points on the
 * layout, the dining part takes its share of the longer side, at the end away from the TV.
 */
export function splitOpenPlan(box: Box, points: P[], nDining: number, nLiving: number, tv: P | null, guess = true): { dining: Box; living: Box } | null {
  const inside = points.filter(p => inBox(box, p))
  type Cut = { gap: number; dining: Box; living: Box }
  let best: Cut | null = null
  if (inside.length > nDining) {
    for (const axis of [1, 0] as const) {
      const sorted = [...inside].sort((a, b) => a[axis] - b[axis])
      for (const end of ['lo', 'hi'] as const) {
        const G = end === 'lo' ? sorted.slice(0, nDining) : sorted.slice(sorted.length - nDining)
        const R = end === 'lo' ? sorted.slice(nDining) : sorted.slice(0, sorted.length - nDining)
        const gap = end === 'lo' ? R[0][axis] - G[G.length - 1][axis] : G[0][axis] - R[R.length - 1][axis]
        if (gap < 30 || (best && gap <= best.gap)) continue
        const cut = end === 'lo' ? (G[G.length - 1][axis] + R[0][axis]) / 2 : (R[R.length - 1][axis] + G[0][axis]) / 2
        const lowHalf: Box = axis === 1 ? { ...box, y1: cut } : { ...box, x1: cut }
        const highHalf: Box = axis === 1 ? { ...box, y0: cut } : { ...box, x0: cut }
        best = end === 'lo' ? { gap, dining: lowHalf, living: highHalf } : { gap, dining: highHalf, living: lowHalf }
      }
    }
  }
  if (best) return { dining: best.dining, living: best.living }
  if (!guess) return null
  const horizontal = box.x1 - box.x0 >= box.y1 - box.y0
  const share = nDining / Math.max(1, nDining + nLiving)
  const lo = horizontal ? box.x0 : box.y0, hi = horizontal ? box.x1 : box.y1
  const cutLo = lo + (hi - lo) * share, cutHi = hi - (hi - lo) * share
  // the dining part is at the end away from the TV
  const tvAt = tv ? (horizontal ? tv[0] : tv[1]) : lo
  const diningLow = Math.abs(tvAt - lo) > Math.abs(tvAt - hi)
  const d = diningLow ? (horizontal ? { ...box, x1: cutLo } : { ...box, y1: cutLo }) : (horizontal ? { ...box, x0: cutHi } : { ...box, y0: cutHi })
  const l = diningLow ? (horizontal ? { ...box, x0: cutLo } : { ...box, y0: cutLo }) : (horizontal ? { ...box, x1: cutHi } : { ...box, y1: cutHi })
  return { dining: d, living: l }
}

