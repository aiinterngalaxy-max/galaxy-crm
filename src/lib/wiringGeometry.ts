/**
 * Room geometry from the layout's own wall shapes (see planImport.extractWallRects).
 *
 * Walls are rasterised, door openings are sealed by thickening, and a flood fill from each room label gives the room's
 * area; the thickening is then given back and door-leak rows/columns are trimmed. Everything is in the layout image's
 * pixel frame (the same frame as the room labels).
 */
export interface Box { x0: number; y0: number; x1: number; y1: number }
export type Side = 'top' | 'bottom' | 'left' | 'right'
export interface Gap { side: Side; a: number; b: number }

export interface WallMap {
  w: number
  h: number
  wall: Uint8Array
  /** wall rectangles thickened by DOOR_SEAL px, so door openings are closed */
  sealed: Uint8Array
}

const DOOR_SEAL = 38

/** Max filter with a square window (two 1-D passes). */
function dilate(src: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const tmp = new Uint8Array(src.length), out = new Uint8Array(src.length)
  const near = new Int32Array(Math.max(w, h))
  for (let y = 0; y < h; y++) {
    const row = y * w
    let last = -1e9
    for (let x = 0; x < w; x++) { if (src[row + x]) last = x; near[x] = x - last }
    last = 1e9
    for (let x = w - 1; x >= 0; x--) { if (src[row + x]) last = x; if (Math.min(near[x], last - x) <= r) tmp[row + x] = 1 }
  }
  for (let x = 0; x < w; x++) {
    let last = -1e9
    for (let y = 0; y < h; y++) { if (tmp[y * w + x]) last = y; near[y] = y - last }
    last = 1e9
    for (let y = h - 1; y >= 0; y--) { if (tmp[y * w + x]) last = y; if (Math.min(near[y], last - y) <= r) out[y * w + x] = 1 }
  }
  return out
}

export function buildWallMap(rects: number[][], w: number, h: number): WallMap {
  const wall = new Uint8Array(w * h)
  for (const [x0, y0, x1, y1] of rects) {
    const ax = Math.max(0, Math.floor(x0)), bx = Math.min(w - 1, Math.ceil(x1))
    const ay = Math.max(0, Math.floor(y0)), by = Math.min(h - 1, Math.ceil(y1))
    for (let y = ay; y <= by; y++) wall.fill(1, y * w + ax, y * w + bx + 1)
  }
  return { w, h, wall, sealed: dilate(wall, w, h, DOOR_SEAL) }
}

/** Area of the room around (x, y): null when it is not closed off (open balcony, glazing) or too small. */
export function roomBox(m: WallMap, x: number, y: number): Box | null {
  const { w, h, wall, sealed } = m
  let sx = Math.round(x), sy = Math.round(y)
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return null
  if (sealed[sy * w + sx]) {
    // the label sits inside the thickened walls: step to the nearest open pixel
    let found = false
    for (let r = 2; r <= 70 && !found; r += 2) {
      for (let a = 0; a < 24 && !found; a++) {
        const px = Math.round(x + Math.cos((a / 24) * 2 * Math.PI) * r), py = Math.round(y + Math.sin((a / 24) * 2 * Math.PI) * r)
        if (px >= 0 && py >= 0 && px < w && py < h && !sealed[py * w + px]) { sx = px; sy = py; found = true }
      }
    }
    if (!found) return null
  }
  const seen = new Uint8Array(w * h)
  const queue = new Int32Array(w * h)
  let qh = 0, qt = 0
  queue[qt++] = sy * w + sx; seen[sy * w + sx] = 1
  let count = 0
  while (qh < qt) {
    const i = queue[qh++]
    const px = i % w, py = (i / w) | 0
    count++
    if (px <= 3 || py <= 3 || px >= w - 4 || py >= h - 4 || count > w * h * 0.3) return null
    if (px > 0 && !seen[i - 1] && !sealed[i - 1]) { seen[i - 1] = 1; queue[qt++] = i - 1 }
    if (px < w - 1 && !seen[i + 1] && !sealed[i + 1]) { seen[i + 1] = 1; queue[qt++] = i + 1 }
    if (py > 0 && !seen[i - w] && !sealed[i - w]) { seen[i - w] = 1; queue[qt++] = i - w }
    if (py < h - 1 && !seen[i + w] && !sealed[i + w]) { seen[i + w] = 1; queue[qt++] = i + w }
  }
  if (count < 30) return null
  // give the thickening back (without crossing real walls), then trim the thin strips that leaked through door openings
  const core = new Uint8Array(w * h)
  for (let k = 0; k < qt; k++) core[queue[k]] = 1
  const grown = dilate(core, w, h, DOOR_SEAL)
  const rows = new Int32Array(h), cols = new Int32Array(w)
  for (let i = 0; i < grown.length; i++) if (grown[i] && !wall[i]) { rows[(i / w) | 0]++; cols[i % w]++ }
  const maxRow = Math.max(...rows), maxCol = Math.max(...cols)
  let y0 = -1, y1 = -1, x0 = -1, x1 = -1
  for (let i = 0; i < h; i++) if (rows[i] >= 0.4 * maxRow) { if (y0 < 0) y0 = i; y1 = i }
  for (let i = 0; i < w; i++) if (cols[i] >= 0.4 * maxCol) { if (x0 < 0) x0 = i; x1 = i }
  if (x0 < 0 || y0 < 0) return null
  return { x0, y0, x1, y1 }
}

/** Distance from (x, y) to the first wall pixel going in (dx, dy); `max` when none. */
export function rayToWall(m: WallMap, x: number, y: number, dx: number, dy: number, max = 900): number {
  // a real wall keeps going sideways of the ray; a symbol (hanging light, fan) does not
  const runs = (px: number, py: number) => {
    let n = 1
    for (const sgn of [-1, 1]) {
      for (let t = 1; t <= 80; t++) {
        const qx = px + (dx === 0 ? sgn * t : 0), qy = py + (dy === 0 ? sgn * t : 0)
        if (qx < 0 || qy < 0 || qx >= m.w || qy >= m.h || !m.wall[qy * m.w + qx]) break
        n++
      }
    }
    return n
  }
  for (let d = 1; d <= max; d++) {
    const px = Math.round(x + dx * d), py = Math.round(y + dy * d)
    if (px < 0 || py < 0 || px >= m.w || py >= m.h) return d
    if (m.wall[py * m.w + px] && runs(px, py) >= 70) return d
  }
  return max
}

/** Openings (doors) along the four sides of a room box: stretches of the side with no wall on them. */
export function doorGaps(m: WallMap, b: Box): Gap[] {
  const { w, h, wall } = m
  const out: Gap[] = []
  const scan = (side: Side, from: number, to: number, hit: (t: number) => boolean) => {
    let start = -1
    for (let t = from; t <= to + 1; t++) {
      const open = t <= to && !hit(t)
      if (open && start < 0) start = t
      if (!open && start >= 0) { if (t - start >= 36) out.push({ side, a: start, b: t - 1 }); start = -1 }
    }
  }
  const at = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && wall[y * w + x] === 1
  const band = 30
  scan('top', b.x0 + 2, b.x1 - 2, x => { for (let d = -band; d <= 1; d++) if (at(x, b.y0 + d)) return true; return false })
  scan('bottom', b.x0 + 2, b.x1 - 2, x => { for (let d = -1; d <= band; d++) if (at(x, b.y1 + d)) return true; return false })
  scan('left', b.y0 + 2, b.y1 - 2, y => { for (let d = -band; d <= 1; d++) if (at(b.x0 + d, y)) return true; return false })
  scan('right', b.y0 + 2, b.y1 - 2, y => { for (let d = -1; d <= band; d++) if (at(b.x1 + d, y)) return true; return false })
  return out
}
