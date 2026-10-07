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

/**
 * A drawing's page border (and its title block lines) is drawn like a wall and would turn the empty margin around the plan
 * into a "room". The frame is a connected set of wall pieces whose outline encloses every other wall piece and is itself
 * hollow; it is dropped. A plan cropped tight to the flat has no other wall piece outside its outline, so it is kept.
 */
export function dropPageFrame(rects: number[][]): number[][] {
  const n = rects.length
  if (n < 6) return rects
  const parent = rects.map((_, i) => i)
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])))
  const touch = (a: number[], b: number[]) => a[0] <= b[2] + 3 && b[0] <= a[2] + 3 && a[1] <= b[3] + 3 && b[1] <= a[3] + 3
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (touch(rects[i], rects[j])) parent[find(i)] = find(j)
  const groups = new Map<number, number[]>()
  rects.forEach((_, i) => { const r = find(i); groups.set(r, [...(groups.get(r) || []), i]) })
  if (groups.size < 2) return rects
  const bbox = (ids: number[]) => ids.reduce((b, i) => [Math.min(b[0], rects[i][0]), Math.min(b[1], rects[i][1]), Math.max(b[2], rects[i][2]), Math.max(b[3], rects[i][3])], [Infinity, Infinity, -Infinity, -Infinity])
  const area = (b: number[]) => (b[2] - b[0]) * (b[3] - b[1])
  for (const [root, ids] of groups) {
    const rest = [...groups.entries()].filter(([r]) => r !== root).flatMap(([, v]) => v)
    if (!rest.length) continue
    const fb = bbox(ids), rb = bbox(rest)
    const encloses = fb[0] <= rb[0] + 2 && fb[1] <= rb[1] + 2 && fb[2] >= rb[2] - 2 && fb[3] >= rb[3] - 2
    const filled = ids.reduce((a, i) => a + area(rects[i]), 0) / Math.max(1, area(fb))
    // a hollow outline (thin lines all round) that wraps the rest of the drawing
    if (encloses && filled < 0.08 && area(fb) > 1.3 * area(rb)) return rects.filter((_, i) => !ids.includes(i))
  }
  return rects
}

export function buildWallMap(rects: number[][], w: number, h: number): WallMap {
  const wall = new Uint8Array(w * h)
  for (const [x0, y0, x1, y1] of dropPageFrame(rects)) {
    const ax = Math.max(0, Math.floor(x0)), bx = Math.min(w - 1, Math.ceil(x1))
    const ay = Math.max(0, Math.floor(y0)), by = Math.min(h - 1, Math.ceil(y1))
    for (let y = ay; y <= by; y++) wall.fill(1, y * w + ax, y * w + bx + 1)
  }
  return { w, h, wall, sealed: dilate(wall, w, h, DOOR_SEAL) }
}

/** Area of the room around (x, y): null when it is not closed off (open balcony, glazing) or too small. */
export function roomBox(m: WallMap, x: number, y: number): Box | null {
  const { w, h, sealed } = m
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
  return boxFromCore(m, queue, qt)
}

/** The room box of a flood-filled core (`queue[0..n)`): the thickening is given back, door-leak strips are trimmed. */
function boxFromCore(m: WallMap, queue: Int32Array, n: number, seal = DOOR_SEAL): Box | null {
  const { w, h, wall } = m
  // give the thickening back (without crossing real walls), then trim the thin strips that leaked through door openings
  const core = new Uint8Array(w * h)
  for (let k = 0; k < n; k++) core[queue[k]] = 1
  const grown = dilate(core, w, h, seal)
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
export function rayToWall(m: WallMap, x: number, y: number, dx: number, dy: number, max = 900, minRun = 70): number {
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
    if (m.wall[py * m.w + px] && runs(px, py) >= minRun) return d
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

// ── Rooms without labels ──────────────────────────────────────────────────────

export interface Region {
  box: Box; /** box area, px² */ area: number; /** a point inside the room */ x: number; y: number
  /** the most open point of the room (farthest from its walls) — in an L-shaped open plan, the middle of its main part */
  deep: { x: number; y: number }
}

/** The pixel of a flood-filled region farthest from the region's edge (two-pass chamfer distance over its bounding box). */
function deepestPoint(queue: Int32Array, n: number, w: number): { x: number; y: number } {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1
  for (let k = 0; k < n; k++) { const px = queue[k] % w, py = (queue[k] / w) | 0; if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py }
  const bw = x1 - x0 + 3, bh = y1 - y0 + 3
  const d = new Float32Array(bw * bh)
  for (let k = 0; k < n; k++) d[(((queue[k] / w) | 0) - y0 + 1) * bw + (queue[k] % w) - x0 + 1] = 1e6
  const D = 1, DD = 1.414
  for (let y = 1; y < bh - 1; y++) for (let x = 1; x < bw - 1; x++) {
    const i = y * bw + x
    if (!d[i]) continue
    d[i] = Math.min(d[i], d[i - 1] + D, d[i - bw] + D, d[i - bw - 1] + DD, d[i - bw + 1] + DD)
  }
  let best = 0, bx = 0, by = 0
  for (let y = bh - 2; y >= 1; y--) for (let x = bw - 2; x >= 1; x--) {
    const i = y * bw + x
    if (!d[i]) continue
    d[i] = Math.min(d[i], d[i + 1] + D, d[i + bw] + D, d[i + bw + 1] + DD, d[i + bw - 1] + DD)
    if (d[i] > best) { best = d[i]; bx = x; by = y }
  }
  return { x: bx + x0 - 1, y: by + y0 - 1 }
}

/**
 * Every closed room of the plan, found from the walls alone (for layouts whose rooms carry no name). Regions that touch the
 * image edge (the outside) or are too small to be a room (wall cavities, ducts, furniture) are dropped.
 */
export function roomRegions(m: WallMap): Region[] {
  const out = regionsWith(m, m.sealed, DOOR_SEAL, [])
  // a living / dining area is often open to the main door or a passage (an opening wider than a door): closing wider
  // openings finds it, without disturbing the rooms already found
  return regionsWith(m, dilate(m.wall, m.w, m.h, DOOR_SEAL * 2), DOOR_SEAL * 2, out)
}

function regionsWith(m: WallMap, sealed: Uint8Array, seal: number, found: Region[]): Region[] {
  const { w, h } = m
  const seen = new Uint8Array(w * h)
  const queue = new Int32Array(w * h)
  const out: Region[] = [...found]
  const taken = (x: number, y: number) => found.some(r => x >= r.box.x0 && x <= r.box.x1 && y >= r.box.y0 && y <= r.box.y1)
  for (let start = 0; start < w * h; start++) {
    if (seen[start] || sealed[start]) continue
    let qh = 0, qt = 0, border = false, sx = 0, sy = 0
    queue[qt++] = start; seen[start] = 1
    while (qh < qt) {
      const i = queue[qh++]
      const px = i % w, py = (i / w) | 0
      sx += px; sy += py
      if (px <= 3 || py <= 3 || px >= w - 4 || py >= h - 4) border = true
      if (px > 0 && !seen[i - 1] && !sealed[i - 1]) { seen[i - 1] = 1; queue[qt++] = i - 1 }
      if (px < w - 1 && !seen[i + 1] && !sealed[i + 1]) { seen[i + 1] = 1; queue[qt++] = i + 1 }
      if (py > 0 && !seen[i - w] && !sealed[i - w]) { seen[i - w] = 1; queue[qt++] = i - w }
      if (py < h - 1 && !seen[i + w] && !sealed[i + w]) { seen[i + w] = 1; queue[qt++] = i + w }
    }
    if (border || qt < 300 || qt > w * h * 0.3) continue
    // the core pixel nearest the centroid, so an L-shaped room still gets a point inside it
    const cx = sx / qt, cy = sy / qt
    let best = queue[0], bd = Infinity
    for (let k = 0; k < qt; k++) {
      const d = (queue[k] % w - cx) ** 2 + (((queue[k] / w) | 0) - cy) ** 2
      if (d < bd) { bd = d; best = queue[k] }
    }
    if (taken(best % w, (best / w) | 0)) continue
    const box = boxFromCore(m, queue, qt, seal)
    if (!box) continue
    out.push({ box, area: (box.x1 - box.x0) * (box.y1 - box.y0), x: best % w, y: (best / w) | 0, deep: deepestPoint(queue, qt, w) })
  }
  return out
}

/** Min filter (erosion) with a square window: the complement of dilating the complement. */
function erode(src: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const inv = new Uint8Array(src.length)
  for (let i = 0; i < src.length; i++) inv[i] = src[i] ? 0 : 1
  const d = dilate(inv, w, h, r)
  for (let i = 0; i < d.length; i++) d[i] = d[i] ? 0 : 1
  return d
}

/** Axis-aligned rectangles covering a mask: runs on each row, stacked while the next row has the same run. */
function maskToRects(mask: Uint8Array, w: number, h: number): number[][] {
  const out: number[][] = []
  let open = new Map<number, number[]>()
  for (let y = 0; y < h; y++) {
    const next = new Map<number, number[]>()
    let x = 0
    while (x < w) {
      if (!mask[y * w + x]) { x++; continue }
      const x0 = x
      while (x < w && mask[y * w + x]) x++
      const key = x0 * 65536 + x
      const r = open.get(key)
      if (r) { r[3] = y; next.set(key, r) } else { const nr = [x0, y, x - 1, y]; out.push(nr); next.set(key, nr) }
    }
    open = next
  }
  return out
}

/**
 * Which walls to trust when a plan gives both: the ones drawn in the PDF (vector) or the ones read from its picture.
 * CAD layouts draw walls as hatched polygons, double lines or glass strips, so the PDF's own wall shapes can leave rooms
 * open; the picture's walls (windows bridged) often close them. The set that closes more rooms wins; a tie keeps the PDF's.
 */
export function chooseWalls(vector: number[][] | undefined, pixel: number[][] | undefined, w: number, h: number): number[][] {
  const v = vector || [], p = pixel || []
  if (!p.length) return v
  if (!v.length) return p
  const rooms = (walls: number[][]) => roomRegions(buildWallMap(walls, w, h)).length
  return rooms(p) > rooms(v) ? p : v
}

/**
 * Wall rectangles of a raster plan (an image upload, or a scanned PDF with no vector walls), in the image's pixel frame.
 * Walls are the dark, thick strokes: thin lines (furniture, text, dimensions, light symbols) are removed by an opening,
 * walls drawn as two thin parallel lines are closed into one solid stroke first, window lines spanning two wall ends are
 * put back, and small leftover specks are dropped.
 */
export function wallRectsFromPixels(rgba: ArrayLike<number>, w: number, h: number): number[][] {
  const n = w * h
  const dark = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const a = rgba[4 * i + 3]
    if (a > 128 && 0.299 * rgba[4 * i] + 0.587 * rgba[4 * i + 1] + 0.114 * rgba[4 * i + 2] < 150) dark[i] = 1
  }
  // an opening keeps strokes at least 5 px thick: solid / filled walls stay, text and furniture lines go
  const open = (m: Uint8Array) => dilate(erode(m, w, h, 2), w, h, 2)
  let thick = open(dark)
  let solid = 0
  for (let i = 0; i < n; i++) solid += thick[i]
  // hardly any solid walls: the walls are drawn as two thin parallel lines, so close each pair into one stroke first
  if (solid < n * 0.002) thick = open(erode(dilate(dark, w, h, 3), w, h, 3))
  // windows (and thin partition walls) are thin straight lines running from one wall end to another: put them back,
  // or every room with a window would leak to the outside. Furniture and text lines do not end on walls at both ends.
  const nearWall = dilate(thick, w, h, 6)
  const bridge = (len: number, at: (t: number, s: number) => number, lines: number, span: number) => {
    for (let s = 0; s < lines; s++) {
      let t = 0
      while (t < span) {
        if (!dark[at(t, s)]) { t++; continue }
        // a window is often drawn as several segments with hairline gaps: a run carries on over gaps of up to 3 px
        const t0 = t
        let end = t
        while (t < span) {
          if (dark[at(t, s)]) { end = t; t++; continue }
          if (t - end > 3) break
          t++
        }
        if (end - t0 + 1 >= len && nearWall[at(t0, s)] && nearWall[at(end, s)]) for (let u = t0; u <= end; u++) thick[at(u, s)] = 1
        t = end + 1
      }
    }
  }
  bridge(30, (x, y) => y * w + x, h, w)
  bridge(30, (y, x) => y * w + x, w, h)
  // connected pieces of the thick mask; keep the largest (the wall network) and anything long enough to be a wall piece
  const label = new Int32Array(n)
  const queue = new Int32Array(n)
  const pieces: Array<{ id: number; size: number; span: number }> = []
  let id = 0
  for (let s = 0; s < n; s++) {
    if (!thick[s] || label[s]) continue
    id++
    let qh = 0, qt = 0, x0 = w, x1 = 0, y0 = h, y1 = 0
    queue[qt++] = s; label[s] = id
    while (qh < qt) {
      const i = queue[qh++]
      const px = i % w, py = (i / w) | 0
      if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py
      if (px > 0 && thick[i - 1] && !label[i - 1]) { label[i - 1] = id; queue[qt++] = i - 1 }
      if (px < w - 1 && thick[i + 1] && !label[i + 1]) { label[i + 1] = id; queue[qt++] = i + 1 }
      if (py > 0 && thick[i - w] && !label[i - w]) { label[i - w] = id; queue[qt++] = i - w }
      if (py < h - 1 && thick[i + w] && !label[i + w]) { label[i + w] = id; queue[qt++] = i + w }
    }
    pieces.push({ id, size: qt, span: Math.max(x1 - x0, y1 - y0) })
  }
  if (!pieces.length) return []
  const biggest = pieces.reduce((a, b) => (b.size > a.size ? b : a))
  const keep = new Uint8Array(id + 1)
  for (const p of pieces) if (p === biggest || p.span >= 0.027 * Math.max(w, h)) keep[p.id] = 1
  const mask = new Uint8Array(n)
  for (let i = 0; i < n; i++) if (label[i] && keep[label[i]]) mask[i] = 1
  return maskToRects(mask, w, h)
}

/**
 * The rectangle of open floor around (x, y), out to the first wall each way, within `box`. For an L-shaped room (living +
 * dining + passage with no wall between) this is the arm the point is in, not the bounding box that spills over other rooms.
 */
export function localBox(m: WallMap, x: number, y: number, box: Box): Box {
  const x0 = Math.max(box.x0, x - rayToWall(m, x, y, -1, 0)), x1 = Math.min(box.x1, x + rayToWall(m, x, y, 1, 0))
  const y0 = Math.max(box.y0, y - rayToWall(m, x, y, 0, -1)), y1 = Math.min(box.y1, y + rayToWall(m, x, y, 0, 1))
  return { x0, y0, x1, y1 }
}
