import type { RoomGroup } from '../../../lib/roomWiseSheet'
import { COLORS, EMPTY_WIZARD, elysiaTouches, type Wizard } from './iconsData'

/**
 * Builds the icon chart straight from a project's SO / quotation (rooms and products):
 * a product such as "4T-GREY-ALUMINIUM" is an Elysia panel (4 touch, Grey, Aluminum); the lights, fans and
 * AC switches in the same room become the wire load of that panel's touches, each with its icon.
 */

export interface RoomPanel {
  room: string
  touches: number
  material: 'Aluminum' | 'Skin' | 'PC'
  color: string
  qty: number
  loads: string[]
  /** loads that did not fit on the panels found in the room */
  leftover: string[]
}

const TOUCHES = [1, 2, 3, 4, 6, 8]

/** load name -> icon id, per icon set (only icons that exist in that set) */
const ICON_FOR: Record<'Elysia' | 'Skin', Record<string, string>> = {
  Elysia: { WALL: 'elysia-88', COVE: 'elysia-63', COB: 'elysia-69', CHANDELIER: 'elysia-107', FAN: 'elysia-90', TRACK: 'elysia-77', AC: 'elysia-71' },
  Skin: { WALL: 'skin-27', COVE: 'skin-2', COB: 'skin-8', FAN: 'skin-34.2', TRACK: 'skin-18', AC: 'skin-10' },
}

const LOAD_RULES: Array<[string, RegExp]> = [
  ['CHANDELIER', /chandelier/i],
  ['COB', /\bcob\b/i],
  ['COVE', /\bcove\b/i],
  ['WALL', /wall\s*(light|lamp|washer)|\bwall\b/i],
  ['TRACK', /\btrack\b/i],
  ['FAN', /\bfan\b|\bbldc\b/i],
  ['AC', /\bfor ac\b|\bac\b.*switch|switch.*\bac\b/i],
]

const colorFrom = (text: string): string => {
  const t = text.toLowerCase().replace(/gray/g, 'grey').replace(/wood(?!en)/g, 'wooden').replace(/\baluminium\b/g, 'aluminum')
  const hit = [...COLORS].sort((a, b) => b.name.length - a.name.length).find(c => t.includes(c.name.toLowerCase()))
  return hit?.name ?? ''
}

/** "4T-GREY-ALUMINIUM" -> { touches: 4, material: 'Aluminum', color: 'Grey' }, or null when it is not a touch panel. */
export function parsePanel(name: string): { touches: number; material: 'Aluminum' | 'Skin' | 'PC'; color: string } | null {
  const t = name.match(/(?:^|[^a-z0-9])(\d)\s*-?\s*t(?:ouch)?(?![a-z])/i)
  if (!t || !TOUCHES.includes(Number(t[1]))) return null
  const mat = /alumin/i.test(name) ? 'Aluminum' : /\bskin\b/i.test(name) ? 'Skin' : /(^|[^a-z])pc([^a-z]|$)/i.test(name) ? 'PC' : null
  if (!mat) return null
  return { touches: Number(t[1]), material: mat, color: colorFrom(name) }
}

export const loadOf = (name: string): string | null => LOAD_RULES.find(([, re]) => re.test(name))?.[0] ?? null

/** Rooms -> the panels in each room with the wire load assigned to their touches. */
export function derivePanels(groups: RoomGroup[]): RoomPanel[] {
  const out: RoomPanel[] = []
  for (const g of groups) {
    const panels = g.lines.map(l => ({ l, p: parsePanel(l.name) })).filter(x => x.p)
    if (!panels.length) continue
    const loads: string[] = []
    for (const l of g.lines) {
      const ld = parsePanel(l.name) ? null : loadOf(l.name)
      if (ld && !loads.includes(ld)) loads.push(ld)
    }
    let next = 0
    for (const { l, p } of panels) {
      for (let q = 0; q < Math.max(1, l.qty); q++) {
        const slice = loads.slice(next, next + p!.touches)
        next += slice.length
        out.push({ room: g.room, touches: p!.touches, material: p!.material, color: p!.color, qty: 1, loads: slice, leftover: [] })
      }
    }
    const left = loads.slice(next)
    if (left.length) out[out.length - 1].leftover = left
  }
  return out
}

/** A derived panel as a builder Wizard, so the same PDF code draws it. */
export function panelToWizard(p: RoomPanel): Wizard {
  const set = p.material === 'Skin' ? 'Skin' : 'Elysia'
  const size = `${p.touches} Touch`
  const icons: Record<string, string> = {}
  const loads: Record<string, string> = {}
  p.loads.forEach((ld, i) => {
    loads[`touch:${i}`] = ld
    const icon = ICON_FOR[set][ld]
    if (icon) icons[`touch:${i}`] = icon
  })
  return {
    ...EMPTY_WIZARD, panel: 'Elysia', material: p.material, size, sizeVariant: size, accessories: elysiaTouches(size),
    icons, loads, color: p.color, area: p.room, qty: p.qty,
  }
}
