import { extrasOf, hasExtras, extrasKeyCols, isLight, socketSummary, socketSides, socketsHorizontal, isStacked, SOCKET_2M, FAN_2M, isProduct4M, rightOf4M, wideLayout, type Wizard } from './iconsData'
import { colorHex, colorFrame, engraveInk } from './PanelPreview'
import { iconById, loadNameFor } from './iconLibrary'

/** Every key on a panel, in order: `${placedId}:${index}`. */
export const keyIds = (w: Wizard): string[] =>
  w.accessories.flatMap(p => Array.from({ length: p.keys }, (_, k) => `${p.id}:${k}`))

/** Wire-load name of a key: what was typed, else the name of a well-known icon (Music, Fan, Curtain…). */
export const loadLabel = (w: Wizard, id: string): string => {
  const typed = (w.loads ?? {})[id]
  return typed !== undefined ? typed : loadNameFor(w.icons[id])
}

/** columns of the little icon / wire-load grids */
export const chartCols = (n: number) => (n <= 2 ? Math.max(1, n) : n === 3 ? 2 : n === 4 ? 2 : n === 6 ? 3 : Math.ceil(n / 2))

/** short panel label, e.g. "4T" for Elysia 4 Touch, otherwise the module size */
export const panelLabel = (w: Wizard) =>
  w.panel === 'Elysia' ? w.size.replace(/\s*Touch/i, 'T') : (w.sizeVariant || w.size)

export interface AreaGroup<T = Wizard> { area: string; items: T[] }

/**
 * Items grouped by room, so a room's panels stay together whatever order they were added in. Rooms keep
 * the order they first appear; blank rooms go last under "Unassigned".
 */
export function groupBy<T>(items: T[], roomOf: (item: T) => string | undefined): AreaGroup<T>[] {
  const map = new Map<string, AreaGroup<T>>()
  for (const item of items) {
    const name = (roomOf(item) ?? '').trim().replace(/\s+/g, ' ')
    const key = name.toLowerCase()
    if (!map.has(key)) map.set(key, { area: name || 'Unassigned', items: [] })
    map.get(key)!.items.push(item)
  }
  return [...map].sort((a, b) => Number(!a[0]) - Number(!b[0])).map(([, group]) => group)
}

export const groupByArea = (items: Wizard[]): AreaGroup[] => groupBy(items, w => w.area)

const loadImage = (src: string) =>
  new Promise<HTMLImageElement | null>(resolve => {
    const im = new Image()
    im.onload = () => resolve(im)
    im.onerror = () => resolve(null)
    im.src = src
  })

const CELL = 84 // size of a standard chart cell
const SHARP = 2 // canvas pixels per chart unit

export interface Box { x: number; y: number; w: number; h: number }

/**
 * Where each key sits in a chart. The icon chart and the wire load chart both use this, so they always
 * match, and Elysia panels follow the shape of the real plate. Boxes are in key order.
 */
export function chartLayout(w: Wizard): Box[] {
  const base = keyLayout(w)
  // 12 Module with two sockets: the touches sit in the middle of the plate with space either side
  if (isHoriz(w)) return base.map(b => ({ ...b, x: b.x + HORIZ_MARGIN }))
  // a built-in socket on the left pushes the keys to the right to make room for it
  const sides = socketSidesOf(w)
  if (!sides.left && !sides.right) return base
  // keys sit in the middle of the (at least SOCKET_MIN_H tall) plate beside the socket
  const keysBottom = Math.max(...base.map(b => b.y + b.h))
  const dy = Math.max(0, (SOCKET_MIN_H - keysBottom) / 2)
  return base.map(b => ({ ...b, x: b.x + (sides.left ? SOCKET_W : 0), y: b.y + dy }))
}

/** Built-in sockets of a Touch Panel size variant, and the side each is on. */
const SOCKET_W = 120
const SOCKET_MIN_H = 120 // a side socket never gets a shorter column than this
const isHoriz = (w: Wizard) => w.panel !== 'Elysia' && socketsHorizontal(w.sizeVariant)
const socketSidesOf = (w: Wizard) => (w.panel === 'Elysia' || isHoriz(w) || w.sizeVariant === SOCKET_2M ? {} : socketSides(w.sizeVariant, w.socketSide))
const SOCKET_ROW_H = 118
const isFan2m = (w: Wizard) => w.panel !== 'Elysia' && w.sizeVariant === FAN_2M
/** top of a wide-plate row: rows 2-3 are the band between two sockets, set a little lower */
const wideY = (row: number) => (row < 2 ? row * CELL : CELL * 2 + 14 + (row - 2) * CELL)
const wideOf = (w: Wizard) => (w.panel !== 'Elysia' ? wideLayout(w.sizeVariant) : null)
const is4m = (w: Wizard) => w.panel !== 'Elysia' && isProduct4M(w.sizeVariant)
/** 4M products: where the keys sit, the fan squares (x centre, up / down), and the right-hand socket face */
const GAP_4M = 14
function layout4m(variant: string) {
  const right = rightOf4M(variant)
  const fans = /FAN/i.test(variant)
  const faceW = right === 'usb' ? 150 : right === 'socket' ? 100 : 0
  const rows = (cols: number, n: number): [number, number][] => Array.from({ length: n }, (_, i) => [(i % cols) * CELL, Math.floor(i / cols) * CELL])
  const keys: [number, number][] = variant === '4M 8 GANG' ? rows(4, 8) : variant === '4M 6 GANG + 1 FAN' ? rows(3, 6) : !right ? [[CELL, 0], [CELL * 2, 0], [CELL, CELL], [CELL * 2, CELL]] : fans ? [[0, 0], [0, CELL]] : [[0, 0], [CELL, 0], [0, CELL], [CELL, CELL]]
  const fanX = variant === '4M 8 GANG' ? [] : variant === '4M 6 GANG + 1 FAN' ? [CELL * 3.5] : !right ? [CELL / 2, CELL * 3.5] : fans ? [CELL * 1.5] : []
  const markX = fanX.length ? fanX : right ? [CELL / 2] : []
  const faceX = CELL * 2 + GAP_4M
  return { right, fans, faceW, keys, fanX, markX, faceX, width: right ? faceX + faceW : CELL * 4 }
}
const is2mSocket = (w: Wizard) => w.panel !== 'Elysia' && w.sizeVariant === SOCKET_2M
const HORIZ_MARGIN = 130

/** Fixed controls (dimmer slider, fan touches, curtain open/close) of a panel's accessories, or null when it has none. */
function chartExtras(w: Wizard): { dimm: boolean; fan: number; curtain: boolean } | null {
  if (is4m(w) || wideOf(w)) return null
  if (isFan2m(w)) return null // drawn as its own plate
  const list = w.accessories.filter(p => hasExtras(p.name)).map(p => extrasOf(p.name))
  if (!list.length) return null
  return { dimm: list.some(e => e.dimm), fan: list.reduce((n, e) => n + e.fan, 0), curtain: list.some(e => e.curtain) }
}
const EXTRA_COL_W = 60

function keyLayout(w: Wizard): Box[] {
  const n = keyIds(w).length
  const box = (x: number, y: number, bw = CELL, bh = CELL): Box => ({ x, y, w: bw, h: bh })
  const grid = (cols: number, bw = CELL, bh = CELL) => Array.from({ length: n }, (_, i) => box((i % cols) * bw, Math.floor(i / cols) * bh, bw, bh))
  // fan / dimmer / curtain accessories: the touches fill the first columns, the fixed controls come after them
  if (is2mSocket(w)) return [box(0, 0, SOCKET_W, 44)]
  if (isFan2m(w)) return [box(0, 0), box(0, CELL)]
  if (is4m(w)) return layout4m(w.sizeVariant).keys.map(([x, y]) => box(x, y))
  const wd = wideOf(w)
  if (wd) return wd.items.filter(i => i.key !== undefined).sort((a, b) => a.key! - b.key!).map(i => box(i.col * CELL, wideY(i.row)))
  if (w.panel !== 'Elysia' && isStacked(w.sizeVariant)) return grid(1)
  if (w.panel !== 'Elysia' && chartExtras(w)) return grid(extrasKeyCols(n))
  if (w.panel !== 'Elysia') return (isHoriz(w) ? grid(5, 60, CELL) : grid(chartCols(n)))
  if (n === 1) return [box(0, 0, CELL * 2, CELL * 2)]
  if (n === 2) return grid(2, CELL, CELL * 2)
  if (n === 3) return [box(0, 0), box(0, CELL), box(CELL, 0, CELL, CELL * 2)]
  if (n === 6) return grid(3, 96, 108)
  // 8 Touch: two wide slabs with a clear gap, each with a touch in its four corners
  if (n === 8) return Array.from({ length: n }, (_, i) => box((i % 2) * 120, Math.floor(i / 2) * 56 + (i >= 4 ? 14 : 0), 120, 56))
  return grid(2)
}

/** Keys that share one piece of the real plate: a 4 Touch slab (4 and 8 Touch) or a tall slab (6 Touch). */
export function slabsOf(w: Wizard): Box[] {
  const boxes = chartLayout(w)
  const n = boxes.length
  const groups = w.panel === 'Elysia' && (n === 4 || n === 8) ? Array.from({ length: n / 4 }, (_, s) => [0, 1, 2, 3].map(q => s * 4 + q))
    : w.panel === 'Elysia' && n === 6 ? [[0, 3], [1, 4], [2, 5]]
    : boxes.map((_, i) => [i])
  return groups.map(g => {
    const part = g.map(i => boxes[i])
    const x = Math.min(...part.map(b => b.x)), y = Math.min(...part.map(b => b.y))
    return { x, y, w: Math.max(...part.map(b => b.x + b.w)) - x, h: Math.max(...part.map(b => b.y + b.h)) - y }
  })
}

/** The plate in the chosen colour, drawn behind the icons. */
function paintPlate(g: CanvasRenderingContext2D, slabs: Box[], width: number, height: number, hex: string, darkGaps: boolean, frame?: string) {
  // 6 and 8 Touch are separate slabs with the dark wall box showing between them
  g.fillStyle = darkGaps ? '#0b0b10' : hex; g.fillRect(0, 0, width, height)
  for (const s of slabs) {
    const e = darkGaps ? 2 : 4
    const r = [s.x + e, s.y + e, s.w - e * 2, s.h - e * 2] as const
    g.fillStyle = hex === '#000000' ? '#2b2b2f' : hex; g.fillRect(...r)
    const shine = g.createLinearGradient(s.x, s.y, s.x + s.w * .5, s.y + s.h)
    shine.addColorStop(0, 'rgba(255,255,255,.28)'); shine.addColorStop(.45, 'rgba(255,255,255,.04)'); shine.addColorStop(1, 'rgba(0,0,0,.24)')
    g.fillStyle = shine; g.fillRect(...r)
    g.strokeStyle = 'rgba(0,0,0,.35)'; g.lineWidth = 1; g.strokeRect(...r)
  }
  g.strokeStyle = '#222'; g.lineWidth = 2; g.strokeRect(1, 1, width - 2, height - 2)
  if (frame) { g.strokeStyle = frame; g.lineWidth = 8; g.strokeRect(4, 4, width - 8, height - 8) }
}

/** One chart image for a panel: the icons, or the wire-load labels in the same shape. */
export async function chartImage(w: Wizard, mode: 'icons' | 'loads' | 'numbers'): Promise<{ url: string; w: number; h: number } | null> {
  const ids = keyIds(w)
  if (!ids.length) return null
  const boxes = chartLayout(w)
  const sides = socketSidesOf(w)
  const horiz = isHoriz(w)
  const ex = w.panel !== 'Elysia' ? chartExtras(w) : null
  const exCols = ex ? [ex.dimm && 'dimm', ex.fan > 0 && 'fan', ex.curtain && 'curtain'].filter(Boolean) as string[] : []
  const minX = Math.min(...boxes.map(b => b.x))
  const exStart = minX + (ex ? extrasKeyCols(keyIds(w).length) * CELL : 0)
  const width = Math.max(Math.max(...boxes.map(b => b.x + b.w), ex ? exStart + exCols.length * EXTRA_COL_W : 0) + (sides.right ? SOCKET_W : 0), horiz ? SOCKET_W * 2 + 40 : 0, is2mSocket(w) ? SOCKET_W : 0, isFan2m(w) ? CELL * 2 : 0, is4m(w) ? layout4m(w.sizeVariant).width : 0, wideOf(w) ? wideOf(w)!.cols * CELL + (wideOf(w)!.socket ? 14 + 100 : 0) : 0) + (horiz ? HORIZ_MARGIN : 0)
  const keysH = Math.max(...boxes.map(b => b.y + b.h)) + (sides.left || sides.right ? Math.max(0, (SOCKET_MIN_H - Math.max(...keyLayout(w).map(b => b.y + b.h))) / 2) : 0)
  const height = Math.max(keysH, wideOf(w)?.sockets2 ? CELL * 4 + 14 : 0, ex && (ex.dimm || ex.curtain) ? CELL * 2 : 0) + (horiz || is2mSocket(w) ? SOCKET_ROW_H : 0)
  const c = document.createElement('canvas')
  c.width = width * SHARP; c.height = height * SHARP
  const g = c.getContext('2d')!
  g.scale(SHARP, SHARP)
  // the icon chart is shown in the chosen plate colour; without a colour, and for wire loads, it is a white grid
  const plate = mode === 'icons' && w.color ? colorHex(w.color) : ''
  const wide = w.panel === 'Elysia' && ids.length === 8
  // a panel with a socket is drawn like the on-screen preview: bare plate, outlined keys, socket face
  const photo = w.panel !== 'Elysia'
  if (plate) paintPlate(g, photo ? [] : slabsOf(w), width, height, plate, wide || (w.panel === 'Elysia' && ids.length === 6), colorFrame(w.color))
  else { g.fillStyle = '#fff'; g.fillRect(0, 0, width, height) }
  // orange like the lit icons on the plate; white on an orange plate, where orange would vanish
  // the 8 Touch plate is engraved in white, like the real one
  const glyph = !plate ? '#111' : wide ? engraveInk(plate) : w.color === 'Orange' ? '#ffffff' : '#ff8a1f'
  // the socket, drawn in its own column at the left or right end
  const drawSocket = (amp: string, sx: number, top = 0, h = height) => {
    const mx = sx + SOCKET_W / 2, my = top + h / 2
    if (mode !== 'icons') {
      g.strokeStyle = '#222'; g.lineWidth = 2; g.strokeRect(sx + 1, top + 1, SOCKET_W - 2, h - 2)
      g.fillStyle = '#111'; g.font = '700 14px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'
      g.fillText('SOCKET', mx, my - 8); g.fillText(amp, mx, my + 10)
      return
    }
    // Vitrum socket: a dark square in a pale frame (grey frame on a dark plate) with the universal pin slots
    const sz = Math.min(104, SOCKET_W - 8, h - 8)
    const fx = mx - sz / 2, fy = my - sz / 2, dark = !isLight(plate || '#ffffff')
    g.fillStyle = dark ? '#4a4a50' : '#efe9dc'; g.fillRect(fx, fy, sz, sz)
    g.strokeStyle = 'rgba(0,0,0,.35)'; g.lineWidth = 1; g.strokeRect(fx, fy, sz, sz)
    const m = sz * .08, ix = fx + m, iy = fy + m, isz = sz - m * 2
    g.fillStyle = '#1c1c20'; g.fillRect(ix, iy, isz, isz)
    g.fillStyle = '#cfcfd2'
    g.fillRect(mx - isz * .04, iy + isz * .12, isz * .08, isz * .24)
    g.fillRect(ix + isz * .16, iy + isz * .72, isz * .24, isz * .09); g.fillRect(ix + isz * .6, iy + isz * .72, isz * .24, isz * .09)
    g.fillStyle = '#8a8a90'; g.beginPath(); g.arc(mx, iy + isz * .5, isz * .045, 0, Math.PI * 2); g.fill()
  }
  if (is2mSocket(w)) drawSocket('', 0, 44, SOCKET_ROW_H)
  if (horiz) {
    const amps = w.sizeVariant.match(/\(([^)]+)\)/)?.[1].split('+').map(a => a.trim()) ?? []
    // under the second and fourth touch columns, like the real plate
    drawSocket(amps[0] ?? '6A', width * .32 - SOCKET_W / 2, keysH, SOCKET_ROW_H); drawSocket(amps[1] ?? amps[0] ?? '6A', width * .68 - SOCKET_W / 2, keysH, SOCKET_ROW_H)
  }
  // 2M 2 GANG + 1 FAN: fan up / down squares on the right, dot + fan symbol + speed dots in the middle row
  if (isFan2m(w)) {
    const ink = plate ? (isLight(plate) ? 'rgba(60,60,60,.85)' : 'rgba(225,225,225,.85)') : '#111'
    const fx = CELL + CELL / 2, midY = CELL
    ;([[CELL / 2, 'FAN +', true], [CELL + CELL / 2, 'FAN -', false]] as const).forEach(([cy, label, up]) => {
      if (mode !== 'icons') {
        g.strokeStyle = '#222'; g.lineWidth = 2; g.strokeRect(CELL + 1, cy - CELL / 2 + 1, CELL - 2, CELL - 2)
        g.fillStyle = '#111'; g.font = '700 11px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(label, fx, cy)
        return
      }
      g.strokeStyle = ink; g.lineWidth = 1.5; g.beginPath(); g.roundRect(fx - 20, cy - 20, 40, 40, 8); g.stroke()
      g.lineWidth = 2; g.lineCap = 'round'; g.lineJoin = 'round'; g.beginPath()
      if (up) { g.moveTo(fx - 7, cy + 4); g.lineTo(fx, cy - 4); g.lineTo(fx + 7, cy + 4) } else { g.moveTo(fx - 7, cy - 4); g.lineTo(fx, cy + 4); g.lineTo(fx + 7, cy - 4) }
      g.stroke()
    })
    if (mode === 'icons') {
      g.fillStyle = ink
      g.beginPath(); g.arc(CELL / 2, midY, 3, 0, Math.PI * 2); g.fill()
      const cx = CELL, cy = midY
      g.fillStyle = '#e5484d'
      g.beginPath(); g.arc(cx, cy, 1.8, 0, Math.PI * 2); g.fill()
      for (let a = 0; a < 3; a++) {
        g.save(); g.translate(cx, cy); g.rotate((a * 120 * Math.PI) / 180)
        g.beginPath(); g.moveTo(0, -1.6); g.bezierCurveTo(-6, -9, -1.5, -13, 2.4, -10); g.bezierCurveTo(5.5, -7, 3, -3, 1.2, -1.6); g.closePath(); g.fill(); g.restore()
      }
      for (let b = -1; b <= 1; b++) { g.beginPath(); g.arc(fx, midY + b * 7, 2, 0, Math.PI * 2); g.fill() }
    }
  }
  // 6 / 8M products: fan up / down squares, fan bar, dimmer slider and the indicator square
  const wd = wideOf(w)
  if (wd) {
    const ink = plate ? (isLight(plate) ? 'rgba(60,60,60,.85)' : 'rgba(225,225,225,.85)') : '#111'
    const red = '#e5484d'
    const fanSym = (cx: number, cy: number) => {
      g.fillStyle = red; g.beginPath(); g.arc(cx, cy, 1.8, 0, Math.PI * 2); g.fill()
      for (let a = 0; a < 3; a++) {
        g.save(); g.translate(cx, cy); g.rotate((a * 120 * Math.PI) / 180)
        g.beginPath(); g.moveTo(0, -1.6); g.bezierCurveTo(-6, -9, -1.5, -13, 2.4, -10); g.bezierCurveTo(5.5, -7, 3, -3, 1.2, -1.6); g.closePath(); g.fill(); g.restore()
      }
    }
    for (const it of wd.items) {
      if (it.key !== undefined) continue
      const cx = it.col * CELL + CELL / 2
      const hasSym = wd.items.some(o => o.kind === 'fanSym')
      const cy = it.kind === 'fanBar' || it.kind === 'dimm' ? CELL : wideY(it.row) + CELL / 2
      if (mode !== 'icons') {
        const tallBox = it.kind === 'fanBar' || it.kind === 'dimm'
        const bw = tallBox ? 52 : CELL - 2, bh = tallBox ? CELL * 2 - 8 : CELL - 2
        g.strokeStyle = '#222'; g.lineWidth = 2; g.strokeRect(cx - bw / 2, cy - bh / 2, bw, bh)
        const label = it.kind === 'curtainOpen' ? 'OPEN' : it.kind === 'curtainClose' ? 'CLOSE' : it.kind === 'fanUp' ? 'FAN +' : it.kind === 'fanDown' ? 'FAN -' : it.kind === 'fanBar' || it.kind === 'fanSym' ? 'FAN' : it.kind === 'dimm' ? 'DIMMER' : ''
        g.fillStyle = '#111'; g.font = '700 11px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(label, cx, cy)
        continue
      }
      g.strokeStyle = ink; g.lineWidth = 1.5
      if (it.kind === 'fanUp' || it.kind === 'fanDown') {
        g.beginPath(); g.roundRect(cx - 20, cy - 20, 40, 40, 8); g.stroke()
        g.lineWidth = 2; g.lineCap = 'round'; g.lineJoin = 'round'; g.beginPath()
        if (it.kind === 'fanUp') { g.moveTo(cx - 7, cy + 4); g.lineTo(cx, cy - 4); g.lineTo(cx + 7, cy + 4); if (!hasSym) fanSym(cx, CELL) } else { g.moveTo(cx - 7, cy - 4); g.lineTo(cx, cy + 4); g.lineTo(cx + 7, cy - 4) }
        g.strokeStyle = ink; g.stroke()
      } else if (it.kind === 'curtainOpen' || it.kind === 'curtainClose') {
        g.beginPath(); g.roundRect(cx - 20, cy - 20, 40, 40, 8); g.stroke()
        g.fillStyle = ink
        const tri = (tip: number, base: number) => { g.beginPath(); g.moveTo(cx + tip, cy); g.lineTo(cx + base, cy - 8); g.lineTo(cx + base, cy + 8); g.closePath(); g.fill() }
        if (it.kind === 'curtainOpen') { tri(-14, -4); tri(14, 4) } else { tri(-4, -14); tri(4, 14) }
        g.fillRect(cx - 0.8, cy - 10, 1.6, 20)
      } else if (it.kind === 'fanSym') {
        g.beginPath(); g.roundRect(cx - 20, cy - 20, 40, 40, 8); g.stroke(); fanSym(cx, cy)
      } else if (it.kind === 'ind') {
        g.beginPath(); g.roundRect(cx - 20, cy - 20, 40, 40, 8); g.stroke()
      } else if (it.kind === 'fanBar') {
        g.beginPath(); g.roundRect(cx - 20, cy - 56, 40, 112, 20); g.stroke()
        g.fillStyle = red; g.beginPath(); g.arc(cx, cy - 30, 3, 0, Math.PI * 2); g.fill(); g.beginPath(); g.arc(cx, cy + 30, 3, 0, Math.PI * 2); g.fill()
        fanSym(cx, cy)
      } else {
        g.beginPath(); g.roundRect(cx - 23, cy - 60, 46, 120, 10); g.stroke()
        for (let i = 0; i < 8; i++) { const ty = cy - 46 + i * 13; g.beginPath(); g.moveTo(cx - 10, ty); g.lineTo(cx + 10, ty); g.stroke() }
      }
    }
    if (wd.sockets2) {
      const cyS = wideY(2) + CELL
      for (const col of [0, wd.cols - 1]) {
        const fx0 = col * CELL + CELL / 2 - 50, fy0 = cyS - 50
        if (mode !== 'icons') {
          g.strokeStyle = '#222'; g.lineWidth = 2; g.strokeRect(fx0 + 1, fy0 + 1, 98, 98)
          g.fillStyle = '#111'; g.font = '700 12px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('SOCKET', fx0 + 50, fy0 + 50)
        } else {
          g.fillStyle = isLight(plate || '#ffffff') ? '#efe9dc' : '#4a4a50'; g.beginPath(); g.roundRect(fx0 + 1, fy0 + 1, 98, 98, 5); g.fill()
          g.fillStyle = '#1c1c20'; g.beginPath(); g.roundRect(fx0 + 7, fy0 + 7, 86, 86, 3); g.fill()
          g.fillStyle = '#cfcfd2'; g.fillRect(fx0 + 47, fy0 + 16, 6, 18); g.fillRect(fx0 + 22, fy0 + 70, 18, 6); g.fillRect(fx0 + 60, fy0 + 70, 18, 6)
          g.fillStyle = '#8a8a90'; g.beginPath(); g.arc(fx0 + 50, fy0 + 52, 4.5, 0, Math.PI * 2); g.fill()
        }
      }
    }
    if (wd.socket) {
      const fx0 = wd.cols * CELL + 14, fy0 = CELL - 50
      if (mode !== 'icons') {
        g.strokeStyle = '#222'; g.lineWidth = 2; g.strokeRect(fx0 + 1, fy0 + 1, 98, 98)
        g.fillStyle = '#111'; g.font = '700 12px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('SOCKET', fx0 + 50, fy0 + 50)
      } else {
        g.fillStyle = isLight(plate || '#ffffff') ? '#efe9dc' : '#4a4a50'; g.beginPath(); g.roundRect(fx0 + 1, fy0 + 1, 98, 98, 5); g.fill()
        g.fillStyle = '#1c1c20'; g.beginPath(); g.roundRect(fx0 + 7, fy0 + 7, 86, 86, 3); g.fill()
        g.fillStyle = '#cfcfd2'; g.fillRect(fx0 + 47, fy0 + 16, 6, 18); g.fillRect(fx0 + 22, fy0 + 70, 18, 6); g.fillRect(fx0 + 60, fy0 + 70, 18, 6)
        g.fillStyle = '#8a8a90'; g.beginPath(); g.arc(fx0 + 50, fy0 + 52, 4.5, 0, Math.PI * 2); g.fill()
      }
    }
  }
  // 4M products: fan up / down squares, the middle marks (dot or fan symbol) and the right-hand socket face
  if (is4m(w)) {
    const L = layout4m(w.sizeVariant)
    const ink = plate ? (isLight(plate) ? 'rgba(60,60,60,.85)' : 'rgba(225,225,225,.85)') : '#111'
    L.fanX.forEach(fx => {
      ;([[CELL / 2, 'FAN +', true], [CELL + CELL / 2, 'FAN -', false]] as const).forEach(([cy, label, up]) => {
        if (mode !== 'icons') {
          g.strokeStyle = '#222'; g.lineWidth = 2; g.strokeRect(fx - CELL / 2 + 1, cy - CELL / 2 + 1, CELL - 2, CELL - 2)
          g.fillStyle = '#111'; g.font = '700 11px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(label, fx, cy)
          return
        }
        g.strokeStyle = ink; g.lineWidth = 1.5; g.beginPath(); g.roundRect(fx - 20, cy - 20, 40, 40, 8); g.stroke()
        g.lineWidth = 2; g.lineCap = 'round'; g.lineJoin = 'round'; g.beginPath()
        if (up) { g.moveTo(fx - 7, cy + 4); g.lineTo(fx, cy - 4); g.lineTo(fx + 7, cy + 4) } else { g.moveTo(fx - 7, cy - 4); g.lineTo(fx, cy + 4); g.lineTo(fx + 7, cy - 4) }
        g.stroke()
      })
      if (mode === 'icons') {
        g.fillStyle = '#e5484d'; g.beginPath(); g.arc(fx, CELL, 1.8, 0, Math.PI * 2); g.fill()
        for (let a = 0; a < 3; a++) {
          g.save(); g.translate(fx, CELL); g.rotate((a * 120 * Math.PI) / 180)
          g.beginPath(); g.moveTo(0, -1.6); g.bezierCurveTo(-6, -9, -1.5, -13, 2.4, -10); g.bezierCurveTo(5.5, -7, 3, -3, 1.2, -1.6); g.closePath(); g.fill(); g.restore()
        }
      }
    })
    if (mode === 'icons' && !L.fans && L.right) { g.fillStyle = ink; g.beginPath(); g.arc(CELL / 2, CELL, 3, 0, Math.PI * 2); g.fill() }
    if (L.right) {
      const fx0 = L.faceX, fy0 = CELL - 50, fw = L.faceW, usb = L.right === 'usb'
      if (mode !== 'icons') {
        g.strokeStyle = '#222'; g.lineWidth = 2; g.strokeRect(fx0 + 1, fy0 + 1, fw - 2, 98)
        g.fillStyle = '#111'; g.font = '700 12px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'
        g.fillText('SOCKET', fx0 + fw / 2, fy0 + (usb ? 40 : 50)); if (usb) g.fillText('USB + C TYPE', fx0 + fw / 2, fy0 + 60)
      } else {
        const dark = !isLight(plate || '#ffffff')
        g.fillStyle = dark ? '#4a4a50' : '#efe9dc'; g.beginPath(); g.roundRect(fx0 + 1, fy0 + 1, fw - 2, 98, 5); g.fill()
        g.fillStyle = '#1c1c20'; g.beginPath(); g.roundRect(fx0 + 7, fy0 + 7, fw - 14, 86, 3); g.fill()
        g.fillStyle = '#cfcfd2'
        g.fillRect(fx0 + 47, fy0 + 16, 6, 18); g.fillRect(fx0 + 22, fy0 + 70, 18, 6); g.fillRect(fx0 + 60, fy0 + 70, 18, 6)
        g.fillStyle = '#8a8a90'; g.beginPath(); g.arc(fx0 + 50, fy0 + 52, 4.5, 0, Math.PI * 2); g.fill()
        if (usb) {
          g.strokeStyle = '#cfcfd2'; g.lineWidth = 1.5; g.fillStyle = '#0c0c0f'
          g.beginPath(); g.roundRect(fx0 + 108, fy0 + 22, 26, 10, 5); g.fill(); g.stroke()
          g.beginPath(); g.roundRect(fx0 + 110, fy0 + 52, 22, 30, 2); g.fill(); g.stroke()
          g.fillStyle = '#cfcfd2'; g.fillRect(fx0 + 114, fy0 + 58, 14, 5)
        }
      }
    }
  }
  // fixed controls after the touches: dimmer slider, fan touch(es), curtain open / close
  if (ex) {
    const ink = plate ? (isLight(plate) ? 'rgba(60,60,60,.85)' : 'rgba(225,225,225,.85)') : '#111'
    const bodyH = height - (horiz ? SOCKET_ROW_H : 0)
    const square = (cx: number, cy: number, label: string, paint: () => void) => {
      if (mode !== 'icons') {
        g.strokeStyle = '#222'; g.lineWidth = 2; g.strokeRect(cx - EXTRA_COL_W / 2 + 1, cy - CELL / 2 + 1, EXTRA_COL_W - 2, CELL - 2)
        g.fillStyle = '#111'; g.font = '700 9px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(label, cx, cy, EXTRA_COL_W - 6)
        return
      }
      g.strokeStyle = ink; g.lineWidth = 1.5; g.beginPath(); g.roundRect(cx - 20, cy - 20, 40, 40, 8); g.stroke()
      g.fillStyle = ink; paint()
    }
    const tri = (cx: number, cy: number, tip: number, base: number) => { g.beginPath(); g.moveTo(cx + tip, cy); g.lineTo(cx + base, cy - 8); g.lineTo(cx + base, cy + 8); g.closePath(); g.fill() }
    exCols.forEach((c, ci) => {
      const cx = exStart + ci * EXTRA_COL_W + EXTRA_COL_W / 2
      if (c === 'dimm') {
        const sy = 10, sh = bodyH - 20, sw = 46
        if (mode !== 'icons') {
          g.strokeStyle = '#222'; g.lineWidth = 2; g.strokeRect(cx - sw / 2, sy, sw, sh)
          g.fillStyle = '#111'; g.font = '700 9px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('DIMMER', cx, sy + sh / 2)
        } else {
          g.strokeStyle = ink; g.lineWidth = 1.5; g.beginPath(); g.roundRect(cx - sw / 2, sy, sw, sh, 8); g.stroke()
          for (let i = 0; i < 8; i++) { const ty = sy + 12 + i * ((sh - 24) / 7); g.beginPath(); g.moveTo(cx - sw / 2 + 11, ty); g.lineTo(cx + sw / 2 - 11, ty); g.stroke() }
        }
      } else if (c === 'fan') {
        for (let i = 0; i < ex.fan; i++) {
          const cy = ex.fan === 1 ? bodyH / 2 : CELL * i + CELL / 2
          square(cx, cy, 'FAN', () => {
            g.beginPath(); g.arc(cx, cy, 2.4, 0, Math.PI * 2); g.fill()
            for (let a = 0; a < 3; a++) {
              g.save(); g.translate(cx, cy); g.rotate((a * 120 * Math.PI) / 180)
              g.beginPath(); g.moveTo(0, -2); g.bezierCurveTo(-8, -12, -2, -17, 3, -13); g.bezierCurveTo(7, -9, 4, -4, 1.5, -2); g.closePath(); g.fill(); g.restore()
            }
            if (w.sizeVariant === '2M 2 GANG + 1 FAN') for (let b = -1; b <= 1; b++) g.fillRect(cx + b * 7 - 1.5, cy + 28, 3, 9)
          })
        }
      } else {
        ;(['open', 'close'] as const).forEach((kind, r) => {
          const cy = CELL * r + CELL / 2
          square(cx, cy, kind === 'open' ? 'CURTAIN OPEN' : 'CURTAIN CLOSE', () => {
            if (kind === 'open') { tri(cx, cy, -14, -4); tri(cx, cy, 14, 4) } else { tri(cx, cy, -4, -14); tri(cx, cy, 4, 14) }
            g.fillRect(cx - 0.8, cy - 10, 1.6, 20)
          })
        })
      }
    })
  }
  // 2M dimmer: a small square under the single touch, beside the tall slider
  if (ex?.dimm && mode === 'icons' && ids.length === 1 && plate) {
    g.strokeStyle = isLight(plate) ? 'rgba(60,60,60,.85)' : 'rgba(215,215,215,.7)'; g.lineWidth = 1.5
    g.beginPath(); g.roundRect(boxes[0].x + boxes[0].w / 2 - 20, boxes[0].y + boxes[0].h + 6, 40, 40, 8); g.stroke()
  }
  if (sides.left) drawSocket(sides.left, 0)
  if (sides.right) drawSocket(sides.right, width - SOCKET_W)

  for (let i = 0; i < ids.length; i++) {
    const { x, y, w: bw, h: bh } = boxes[i]
    const mx = x + bw / 2, my = y + bh / 2
    if (!plate) { g.strokeStyle = '#222'; g.lineWidth = 2; g.strokeRect(x + 1, y + 1, bw - 2, bh - 2) }
    else if (photo && mode === 'icons') {
      const rowNo = [...new Set(boxes.map(b => b.y))].sort((a, b) => a - b).indexOf(y)
      // real Vitrum glass: a thin rounded outline, dark on a pale plate and pale on a dark one
      g.strokeStyle = isLight(plate) ? 'rgba(60,60,60,.85)' : 'rgba(215,215,215,.7)'; g.lineWidth = 1.5
      g.beginPath()
      g.roundRect(mx - 20, my - 20, 40, 40, wideOf(w)?.round ? 20 : 8)
      g.stroke()
    }
    if (mode === 'icons') {
      const icon = iconById(w.icons[ids[i]] ?? '')
      const img = icon ? await loadImage(icon.src) : null
      if (icon && img) {
        const size = wide ? 36 : photo ? 28 : Math.min(48, bh - 24)
        const tint = document.createElement('canvas'); tint.width = tint.height = 128
        const tg = tint.getContext('2d')!
        tg.drawImage(img, 0, 0, 128, 128); tg.globalCompositeOperation = 'source-in'; tg.fillStyle = glyph; tg.fillRect(0, 0, 128, 128)
        // a dark edge keeps the icon readable on pale plates such as silver and gold
        if (plate && !wide) { g.shadowColor = 'rgba(0,0,0,.65)'; g.shadowBlur = 4 }
        g.drawImage(tint, mx - size / 2, my - size / 2, size, size)
        g.shadowColor = 'transparent'; g.shadowBlur = 0
      }
    } else if (mode === 'numbers') {
      // the icon in plain black with its sheet number under it, in the same boxes as the wire load chart
      const icon = iconById(w.icons[ids[i]] ?? '')
      const img = icon ? await loadImage(icon.src) : null
      if (icon && img) {
        const size = Math.min(44, bh - 34, bw - 14)
        const tint = document.createElement('canvas'); tint.width = tint.height = 128
        const tg = tint.getContext('2d')!
        tg.drawImage(img, 0, 0, 128, 128); tg.globalCompositeOperation = 'source-in'; tg.fillStyle = '#111'; tg.fillRect(0, 0, 128, 128)
        g.drawImage(tint, mx - size / 2, my - size / 2 - 9, size, size)
        g.fillStyle = '#111'; g.font = '700 17px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'
        g.fillText(icon.name.replace(/^\S+\s+/, ''), mx, my + size / 2 - 2, bw - 8)
      }
    } else {
      const label = loadLabel(w, ids[i]).trim().toUpperCase()
      if (label) {
        let size = 16
        g.font = `700 ${size}px sans-serif`
        // a long name goes on two lines instead of shrinking until it cannot be read
        const lines = g.measureText(label).width > bw - 10 ? label.split(/\s+/) : [label]
        while (lines.some(t => g.measureText(t).width > bw - 10) && size > 8) { size -= 1; g.font = `700 ${size}px sans-serif` }
        g.fillStyle = '#111'; g.textAlign = 'center'; g.textBaseline = 'middle'
        lines.forEach((t, n) => g.fillText(t, mx, my + (n - (lines.length - 1) / 2) * (size + 3)))
      }
    }
  }
  return { url: c.toDataURL('image/png'), w: width, h: height }
}

/** Landscape A4 icon chart, room by room: area, panel, icon chart, wire load chart, icon numbers, colour, qty. */
export async function buildIconChartPdf(items: Wizard[], client: string): Promise<Blob> {
  const { jsPDF } = await import('jspdf')
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' })
  const PW = doc.internal.pageSize.getWidth(), PH = doc.internal.pageSize.getHeight()
  const M = 28
  const cols = [
    { k: 'Sr', w: 30 }, { k: 'Area', w: 80 }, { k: 'Panel', w: 96 }, { k: 'Icon Chart', w: 160 },
    { k: 'Wire Load Chart', w: 160 }, { k: 'Icon Numbers', w: 160 }, { k: 'Color', w: 70 }, { k: 'Qty', w: 30 },
  ]
  const x0 = (i: number) => M + cols.slice(0, i).reduce((n, c) => n + c.w, 0)
  const tableW = cols.reduce((n, c) => n + c.w, 0)
  const finish = [...new Set(items.map(w => w.material).filter(Boolean))].join(' / ')

  const header = (): number => {
    doc.setFont('helvetica', 'bold'); doc.setFontSize(14)
    doc.text('GALAXY HOME AUTOMATION — ICON CHART', M, M + 8)
    doc.setFontSize(11)
    doc.text(client || 'Project', M, M + 28)
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10)
    doc.text(`${finish ? finish.toUpperCase() + ' FINISH   ·   ' : ''}${new Date().toLocaleDateString('en-GB')}`, PW - M, M + 8, { align: 'right' })
    const y = M + 42
    doc.setFillColor(245, 215, 130); doc.rect(M, y, tableW, 20, 'F')
    doc.setDrawColor(60); doc.rect(M, y, tableW, 20)
    doc.setFont('helvetica', 'bold'); doc.setFontSize(9)
    cols.forEach((c, i) => doc.text(c.k, x0(i) + c.w / 2, y + 13, { align: 'center' }))
    return y + 20
  }

  const scale = 0.42 // chart units -> pt
  let y = header()
  const top = y
  const groups = groupByArea(items)
  let sr = 0
  for (const grp of groups) {
    sr += 1
    const rows = []
    for (const w of grp.items) {
      const icons = await chartImage(w, 'icons')
      const loads = await chartImage(w, 'loads')
      const numbers = await chartImage(w, 'numbers')
      doc.setFont('helvetica', 'normal'); doc.setFontSize(7)
      const socketLines: string[] = socketSummary(w) ? doc.splitTextToSize(socketSummary(w), cols[2].w - 8) : []
      const extraH = socketLines.length * 8
      // both charts share one scale, shrunk so the wider one fits its column
      const sc = Math.min(scale, ...[[icons, 3], [loads, 4], [numbers, 5]].flatMap(([c, col]) => (c ? [(cols[col as number].w - 10) / (c as { w: number }).w] : [])))
      const labelLines: string[] = (doc.setFont('helvetica', 'bold'), doc.setFontSize(10), doc.splitTextToSize(panelLabel(w), cols[2].w - 8))
      const rowH = Math.max(34, (icons ? icons.h * sc : 0) + 12, 34 + extraH + Math.max(0, labelLines.length - 1) * 11)
      rows.push({ w, icons, loads, numbers, socketLines, extraH, rowH, sc, labelLines })
    }
    // a room that fits on one page is not split: it starts on the next page instead
    const roomH = rows.reduce((n, r) => n + r.rowH, 0)
    if (y > top && y + roomH > PH - M && top + roomH <= PH - M) { doc.addPage(); y = header() }
    let first = true
    let continued = false
    for (const { w, icons, loads, numbers, socketLines, extraH, rowH, sc, labelLines } of rows) {
      if (y + rowH > PH - M) { doc.addPage(); y = header(); continued = !first; first = true }
      doc.setDrawColor(150); doc.rect(M, y, tableW, rowH)
      doc.setFont('helvetica', 'bold'); doc.setFontSize(10)
      if (first) {
        doc.text(String(sr), x0(0) + cols[0].w / 2, y + rowH / 2 + 3, { align: 'center' })
        doc.text(`${grp.area.toUpperCase()}${continued ? ' (CONTD.)' : ''}`, x0(1) + cols[1].w / 2, y + rowH / 2 + 3, { align: 'center', maxWidth: cols[1].w - 8 })
      }
      first = false
      const extraLines = Math.max(0, labelLines.length - 1) * 11
      const panelY = y + rowH / 2 - (extraH + extraLines) / 2
      doc.text(labelLines, x0(2) + cols[2].w / 2, panelY - 2, { align: 'center', lineHeightFactor: 1.1 })
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8)
      doc.text(`${w.panel} · ${w.material}`, x0(2) + cols[2].w / 2, panelY + 10 + extraLines, { align: 'center', maxWidth: cols[2].w - 6 })
      if (socketLines.length) { doc.setFontSize(7); doc.text(socketLines, x0(2) + cols[2].w / 2, panelY + 20 + extraLines, { align: 'center' }) }
      // same size and position in their columns, so the two charts read as one pair
      for (const [chart, col] of [[icons, 3], [loads, 4], [numbers, 5]] as const) {
        if (chart) doc.addImage(chart.url, 'PNG', x0(col) + (cols[col].w - chart.w * sc) / 2, y + (rowH - chart.h * sc) / 2, chart.w * sc, chart.h * sc)
      }
      doc.setFont('helvetica', 'bold'); doc.setFontSize(10)
      doc.text((w.color || '—').toUpperCase(), x0(6) + cols[6].w / 2, y + rowH / 2 + 3, { align: 'center', maxWidth: cols[6].w - 6 })
      doc.text(String(w.qty), x0(7) + cols[7].w / 2, y + rowH / 2 + 3, { align: 'center' })
      y += rowH
    }
  }
  if (!items.length) { doc.setFont('helvetica', 'normal'); doc.text('No panels added.', M, y + 24) }
  return doc.output('blob')
}
