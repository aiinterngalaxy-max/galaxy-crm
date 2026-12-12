/**
 * Device-placement ("wiring") plan for the Quotation Builder.
 *
 * Inputs, both read straight from the PDFs' own text (no AI):
 *  - the quotation's room-allocation table (columns Living / Bed 1 / Bed 2 ..., one row per module type), and
 *  - the architect's light-marking layout: room names, "TV LED POINT" marks and the "MAIN ENTRY" mark, with positions.
 *
 * Output: for every room, where each module goes, following Galaxy's placement rules:
 *  - a 2M 4Gang at the entrance of every room
 *  - sockets on BOTH sides of the bed (left / right)
 *  - the IR blaster directly under the TV; when the room has no TV point, beside the bed (left or right)
 *  - the VDP (and main door lock) at the entrance of the main door
 *  - in the living room, sockets go where the sofa is
 *  - a presence sensor always goes inside the bathroom (the room's attached one, or the bathroom column itself)
 *
 * Only what the quotation lists is placed: nothing is added, and every quoted item is placed even when the layout's
 * rooms carry no names (see wiringRooms.withAutoRooms) or a room cannot be found (it is then drawn as a labelled group).
 */
import { classifyRoom, roomName, parseSizeFt, type LabelItem, type RoomType } from './lightingLayout'

export interface TextItem { str: string; x: number; y: number; w: number }
export interface MatrixRow { sr: number; name: string; total: number | null; counts: number[]; /** part code from the quotation's product page, e.g. GF-2M-4S */ code?: string; /** full description from the product page (e.g. VIDEO DOOR PHONE) */ desc?: string; /** product picture from the quotation's price list (JPEG data URL), when it has one */ image?: string }
export interface AllocationMatrix {
  columns: string[]; rows: MatrixRow[]
  /** quotation date as printed (dd/mm/yyyy) */ date?: string
  /** product line named on the quotation, e.g. GALAXY ELYSIA AUTOMATION SETUP */ title?: string
  /** the quotation's own price tables (Sr / picture / description / qty / rate / disc / amount + totals), as printed */
  priceTables?: PriceTable[]
  /** the all-divisions "Proposed Quote Value" Total printed on the summary page (Automation + Lights + ... incl. GST), when the PDF has one */
  summaryTotal?: number
  /** the quotation's Terms & Conditions page, section by section, as printed */
  terms?: TermsSection[]
  /** floor bands printed above the room headings ("GROUND FLR", "FIRST FLOOR"): how many of `columns` each covers, left to right */
  floors?: Array<{ label: string; columns: number }>
}

export interface TermsSection { title: string; items: string[] }

const num = (s: string) => /^\d{1,3}$/.test(s.trim())

const ROOM_SPLIT = /\s+(?=(?:living|bed|dining|dinning|entry|kitchen|master|kids?|guest|passage|toilet|bath|study|office|parents?)\b)/i

/**
 * A spreadsheet header that overflowed into its neighbours' cells prints as ONE text item ("Entry Living Dining Bed 1"
 * over five columns). Split such headings at their room words and give each room the centre of the column its counts sit
 * in: the printed counts' x positions, matched from the right (the last heading is the last column), with columns that
 * hold no count anywhere (an empty "Entry") placed at the same pitch. Null when no heading needs splitting or the counts
 * do not line up with the headings.
 */
/** A heading's rooms: split at each room word, but "Master bed" / "Kids bed" stay one room. */
function roomWords(str: string): string[] {
  const out: string[] = []
  for (const w of str.split(ROOM_SPLIT)) {
    if (out.length && /^bed\b/i.test(w) && /(^|\s)(master|kids?|guest|parents?)$/i.test(out[out.length - 1])) out[out.length - 1] += ' ' + w
    else out.push(w)
  }
  return out
}

export function splitMergedRoomHeadings(heads: Array<{ str: string; c: number }>, dataCenters: number[]): Array<{ str: string; c: number }> | null {
  const parts = heads.map(h => ({ ...h, words: roomWords(h.str) }))
  if (!parts.some(p => p.words.length > 1)) return null
  const names = parts.flatMap(p => p.words)
  const sorted = [...dataCenters].sort((a, b) => a - b)
  const clusters: number[] = []
  for (const x of sorted) {
    const last = clusters[clusters.length - 1]
    if (last != null && x - last <= 6) clusters[clusters.length - 1] = (last + x) / 2
    else clusters.push(x)
  }
  if (clusters.length < 2 || clusters.length > names.length) return null
  const gaps = clusters.slice(1).map((c, i) => c - clusters[i]).sort((a, b) => a - b)
  const pitch = gaps[Math.floor(gaps.length / 2)]
  if (!(pitch > 8)) return null
  const lastHead = parts[parts.length - 1]
  const right = clusters[clusters.length - 1]
  // the counts must sit under the headings: a merged heading is centred over its columns, so the last column of counts is
  // at or right of its centre, and no further right than the headings can reach
  if (right < lastHead.c - pitch || right > lastHead.c + pitch * (names.length + 1)) return null
  const out = names.map((str, j) => {
    const want = right - (names.length - 1 - j) * pitch
    const hit = clusters.find(c => Math.abs(c - want) <= pitch / 3)
    return { str, c: hit ?? want }
  })
  return out
}

/**
 * Finds the room-allocation table on a page: a header row with "Sr." and "Panel" then a "Total" column and the room columns,
 * followed by one row per module type whose room cells hold how many of that module go in each room.
 * Items carry positions in one consistent unit (y grows downward). Null when the page has no such table.
 */
export function parseAllocationMatrix(items: TextItem[]): AllocationMatrix | null {
  const clean = items.filter(i => i.str.trim()).map(i => ({ ...i, str: i.str.trim() }))
  // a page can have several "Sr." headers (a price table, then the room table): try each
  for (const sr of clean.filter(i => /^(sr|s)\.?\s*(no\.?)?$/i.test(i.str))) {
    const m = parseMatrixAt(clean, sr)
    if (m) return m
  }
  return null
}

function parseMatrixAt(clean: TextItem[], sr: TextItem): AllocationMatrix | null {
  const panel = clean.filter(i => /^(panels?|products?|items?|particulars?|description)$/i.test(i.str) && Math.abs(i.y - sr.y) <= 3 && i.x > sr.x).sort((a, b) => a.x - b.x)[0]
  if (!panel) return null
  // a separate Description column (Sr. | Product | Description | Image | Qty ...): the product name is the Product column only
  const descHdr = /^description$/i.test(panel.str) ? undefined : clean.find(i => /^description$/i.test(i.str) && Math.abs(i.y - sr.y) <= 3 && i.x > panel.x)
  // the per-row total column is called "Total", "Rooms" or "Qty" depending on the quotation template; with none, the room
  // columns start after the last of the fixed columns (Module / Touch / Other ...)
  const realTotal = clean.find(i => /^(total|rooms|qty\.?|quantity|nos\.?|total\s*qty)$/i.test(i.str) && Math.abs(i.y - sr.y) <= 14 && i.x > panel.x)
  const total = realTotal
    || clean.filter(i => /^(module|touch|other|type|colou?r|finish)$/i.test(i.str) && Math.abs(i.y - sr.y) <= 3 && i.x > panel.x).sort((a, b) => b.x - a.x)[0]
  if (!total) return null
  const headerY = sr.y
  // Price-list template (Sr. | Product | Description | Image | Qty | Selling Price | Disc. | Rate | Amount | <rooms>): the room columns
  // start after the Amount column, not after Qty, or the price headings are read as rooms
  const amountHdr = realTotal && /^(qty\.?|quantity|nos\.?|total\s*qty)$/i.test(realTotal.str)
    ? clean.filter(i => /^amount/i.test(i.str) && Math.abs(i.y - sr.y) <= 14 && i.x > realTotal.x).sort((a, b) => a.x - b.x)[0]
    : undefined
  const edge = amountHdr ? { x: amountHdr.x, w: Math.max(amountHdr.w, 36) } : { x: total.x, w: total.w }
  // room-name headers: right of the total column, possibly wrapped over two lines ("Bed" / "Room 1")
  const hdr0 = clean.filter(i => i.y >= sr.y - 14 && i.y <= sr.y + 28 && i.x > edge.x + edge.w - 2 && !num(i.str) && !/^\(?inr\)?$/i.test(i.str) && !/^[-–—\s]+$/.test(i.str)).sort((a, b) => a.y - b.y || a.x - b.x)
  // fragments of one word that touch on a line ("Passag" "e", "O" "ffi" "ce" - a ligature) are one header word
  const hdr: TextItem[] = []
  for (const it of hdr0) {
    const last = hdr[hdr.length - 1]
    if (last && Math.abs(last.y - it.y) <= 2 && it.x - (last.x + last.w) < 1.5 && it.x >= last.x) hdr[hdr.length - 1] = { ...last, str: last.str + it.str, w: it.x + it.w - last.x }
    else hdr.push({ ...it })
  }
  hdr.sort((a, b) => a.x - b.x)
  const groups: TextItem[][] = []
  for (const it of hdr) {
    // words side by side on one line with a real gap between them ("Entry" "Living" "Dining") are separate columns; only
    // words stacked over two lines ("Master" / "bed") or touching ("Bed" "1") are one heading
    const g = groups.find(g => Math.abs(g[0].x + g[0].w / 2 - (it.x + it.w / 2)) <= 22
      && g.every(o => Math.abs(o.y - it.y) > 3 || Math.abs(it.x - (o.x + o.w)) < 4 || Math.abs(o.x - (it.x + it.w)) < 4))
    if (g) g.push(it); else groups.push([it])
  }
  const colItems: TextItem[] = groups.map(g => {
    const byY = [...g].sort((a, b) => a.y - b.y)
    const x0 = Math.min(...g.map(i => i.x)), x1 = Math.max(...g.map(i => i.x + i.w))
    // a word wrapped in a narrow column ("Passag" / "e") carries on without a space
    return { str: byY.map(i => i.str).reduce((acc, t) => (acc && /[a-z]$/i.test(acc) && /^[a-z]{1,2}$/.test(t) ? acc + t : acc ? `${acc} ${t}` : t), ''), x: x0, y: byY[0].y, w: x1 - x0 }
  }).sort((a, b) => a.x - b.x)
  // a spreadsheet header that overflowed into the next cell ("Living Bed 1" over two columns) is split at its room words,
  // using the per-room total row printed just above the header to find the columns it covers
  const sumX = clean.filter(i => num(i.str) && i.y < sr.y - 4 && i.y > sr.y - 30 && i.x > edge.x + edge.w - 2).map(i => i.x + i.w / 2)
  for (let c = colItems.length - 1; c >= 0; c--) {
    const it = colItems[c]
    const inside = sumX.filter(x => x >= it.x - 4 && x <= it.x + it.w + 4).sort((a, b) => a - b)
    if (inside.length < 2) continue
    const parts = it.str.split(/\s+(?=(?:living|bed|dining|dinning|entry|kitchen|master|kids?|guest|passage|toilet|bath|study|office|parents?)\b)/i)
    if (parts.length !== inside.length) continue
    colItems.splice(c, 1, ...parts.map((str, k) => ({ str, x: inside[k] - 6, y: it.y, w: 12 })))
  }
  // A per-room totals row above the headings (2 5 4 1 8 8 ...) gives every room column's exact position, even when the
  // headings are merged ("Entry Living Dining", "Bed 1 Bed 2") or wrapped over two lines ("Family" / "1")
  let floors: AllocationMatrix['floors']
  const byTotals = roomsByTotalsRow(clean, sr, edge)
  if (byTotals) {
    colItems.splice(0, colItems.length, ...byTotals.columns.map(c => ({ str: c.name, x: c.c - 6, y: headerY, w: 12 })))
    floors = byTotals.floors
  }
  // one heading holding several rooms and no per-room totals row above it: split it using where the counts sit
  if (!byTotals && colItems.some(c => ROOM_SPLIT.test(c.str))) {
    const dataC = clean.filter(i => num(i.str) && i.y > headerY + 8 && i.x + i.w / 2 > edge.x + edge.w + 4).map(i => i.x + i.w / 2)
    const split = splitMergedRoomHeadings(colItems.map(c => ({ str: c.str, c: c.x + c.w / 2 })), dataC)
    if (split) colItems.splice(0, colItems.length, ...split.map(h => ({ str: h.str, x: h.c - 6, y: headerY, w: 12 })))
  }
  const columns = colItems.map(c => c.str)
  const centers = colItems.map(c => c.x + c.w / 2)
  const moduleHdr = clean.find(i => /^module$/i.test(i.str) && Math.abs(i.y - headerY) <= 3)
  const nameMaxX = moduleHdr ? moduleHdr.x - 5 : panel.x + 60
  // the Product column's text starts well left of where the Description column's text starts (wrapped description lines
  // and their fragments all start at or right of the Description text's own left edge)
  const nameSplitC = descHdr && !moduleHdr ? panel.x + 0.4 * (descHdr.x - panel.x) : null

  // one row per serial number in the first column, below the header
  const rowsAt = clean
    .filter(i => num(i.str) && i.x < panel.x - 15 && i.y > headerY + 8)
    .sort((a, b) => a.y - b.y)
  if (rowsAt.length === 0) return null
  const rowY = rowsAt.map(r => r.y)
  // product names may be centred or left-aligned: they start right of the serial-number column
  const nameMinX = Math.max(...rowsAt.map(r => r.x + r.w)) + (descHdr ? 1 : 4)
  const lastRowY = rowY[rowY.length - 1]

  const rows: MatrixRow[] = rowsAt.map((r, i) => {
    const top = i === 0 ? headerY + 8 : (rowY[i - 1] + r.y) / 2
    const bottom = i === rowsAt.length - 1 ? r.y + 12 : (r.y + rowY[i + 1]) / 2
    const inBand = (it: TextItem) => it.y >= top && it.y < bottom
    // name: the Panel-column lines, then any non-"2M" text in the Module column ("Wall /" "Table")
    const byPos = (a: TextItem, b: TextItem) => a.y - b.y || a.x - b.x
    const panelParts = clean.filter(it => inBand(it) && it.x >= nameMinX && (nameSplitC != null ? it.x < nameSplitC : it.x < nameMaxX) && !num(it.str)).sort(byPos)
    const moduleParts = moduleHdr
      ? clean.filter(it => inBand(it) && it.x >= moduleHdr.x - 5 && it.x < moduleHdr.x + 45 && !num(it.str) && !/^\d+M$/i.test(it.str)).sort(byPos)
      : []
    // fragments that touch on one line ("Zero" "fi" "re" - a ligature) are one word
    const glue = (parts: TextItem[]) => parts.reduce((acc, it, i) => {
      const prev = parts[i - 1]
      return acc + (prev && Math.abs(prev.y - it.y) <= 2 && it.x - (prev.x + prev.w) < 1.5 ? '' : i ? ' ' : '') + it.str
    }, '')
    // a row with nothing in the Product column (Sr. 19 "Cob Driver") is named by its Description
    const descParts = descHdr && !panelParts.length
      ? clean.filter(it => inBand(it) && nameSplitC != null && it.x >= nameSplitC && it.x < descHdr.x + 90 && !num(it.str)).sort(byPos).filter((it, _k, all) => it.y - all[0].y <= 6)
      : []
    const nameParts = [glue(panelParts), glue(moduleParts), glue(descParts)].filter(Boolean)
    const totalCell = realTotal && clean.find(it => num(it.str) && Math.abs(it.x + it.w / 2 - (total.x + total.w / 2)) <= 14 && Math.abs(it.y - r.y) <= 9 && it.x > panel.x)
    const counts = centers.map(() => 0)
    for (const it of clean) {
      if (!num(it.str) || it.y > lastRowY + 9) continue
      // a cell belongs to the row it sits closest to
      const nearest = rowY.reduce((best, y, k) => (Math.abs(y - it.y) < Math.abs(rowY[best] - it.y) ? k : best), 0)
      if (nearest !== i || Math.abs(it.y - r.y) > 13) continue
      const cx = it.x + it.w / 2
      // the nearest room column (columns can be closer together than the old fixed 16 units)
      const col = centers.reduce((best, c, k) => (Math.abs(c - cx) < Math.abs(centers[best] - cx) ? k : best), 0)
      const gap = centers.length > 1 ? Math.min(...centers.slice(1).map((c, k) => c - centers[k])) : 32
      if (centers.length && Math.abs(centers[col] - cx) <= Math.max(6, Math.min(16, gap * 0.6))) counts[col] += Number(it.str)
    }
    return { sr: Number(r.str), name: nameParts.join(' ').replace(/\s+/g, ' ').trim(), total: totalCell ? Number(totalCell.str) : null, counts }
  })
  // quantities the quotation does not put in any room (room cells left blank, only the total filled in) are kept, in a
  // "Not room-wise" group, so every quoted item is still placed
  const rest = rows.map(r => (r.total != null ? Math.max(0, r.total - r.counts.reduce((a, b) => a + b, 0)) : 0))
  if (rest.some(n => n > 0)) { columns.push(UNASSIGNED); rows.forEach((r, i) => r.counts.push(rest[i])) }
  const usable = rows.filter(r => r.name && r.counts.some(c => c > 0))
  return usable.length ? { columns, rows: usable, ...(floors?.length ? { floors } : {}) } : null
}

/**
 * Room columns from the per-room totals row printed above the headings. Returns each column's centre and its name (headings
 * assembled from every piece printed over it: "Family" + "1", "Master" + "W-W", merged "Bed 1 Bed 2" split), and the floor bands
 * above ("GROUND FLR" / "FIRST FLOOR") as how many columns each covers. Null unless the names account for every column.
 */
function roomsByTotalsRow(clean: TextItem[], sr: TextItem, edge: { x: number; w: number }): { columns: Array<{ name: string; c: number }>; floors: Array<{ label: string; columns: number }> } | null {
  const right = clean.filter(i => i.x > edge.x + edge.w - 2)
  const totals = right.filter(i => num(i.str) && i.y < sr.y - 4 && i.y > sr.y - 30)
  if (totals.length < 4) return null
  // the totals sit on one line: the most common y
  const ys = totals.map(t => Math.round(t.y))
  const totalsY = ys.sort((a, b) => ys.filter(v => v === b).length - ys.filter(v => v === a).length)[0]
  const line = totals.filter(t => Math.abs(t.y - totalsY) <= 2).sort((a, b) => a.x - b.x)
  const centers = line.map(t => t.x + t.w / 2)
  if (centers.length < 4) return null
  // heading pieces: below the totals line, down to the line under the headings
  const pieces = right.filter(i => i.y > totalsY + 3 && i.y <= sr.y + 12 && !/^[-–—\s]+$/.test(i.str) && !/^\(?inr\)?$/i.test(i.str))
  const nameOf: string[][] = centers.map(() => [])
  const parts: Array<{ it: TextItem; k: number[] }> = []
  for (const it of pieces.sort((a, b) => a.y - b.y || a.x - b.x)) {
    const inside = centers.map((c, k) => (c >= it.x - 3 && c <= it.x + it.w + 3 ? k : -1)).filter(k => k >= 0)
    const words = it.str.split(ROOM_SPLIT)
    if (inside.length > 1) {
      // one printed cell over several columns: one room word each
      const names = roomWords(it.str)
      if (names.length !== inside.length) return null
      inside.forEach((k, j) => nameOf[k].push(names[j]))
    } else {
      void words
      const c = it.x + it.w / 2
      const k = centers.reduce((best, cc, j) => (Math.abs(cc - c) < Math.abs(centers[best] - c) ? j : best), 0)
      nameOf[k].push(it.str)
    }
    parts.push({ it, k: inside })
  }
  const names = nameOf.map(n => n.join(' ').replace(/\s+/g, ' ').trim())
  if (names.some(n => !n)) return null
  // floor bands: text above the totals line
  const bandTexts = right.filter(i => i.y < totalsY - 3 && i.y > totalsY - 30 && !num(i.str) && /[a-z]{3}/i.test(i.str)).sort((a, b) => a.x - b.x)
  let floors: Array<{ label: string; columns: number }> = []
  if (bandTexts.length >= 2 && bandTexts.length <= 4) {
    const labelC = bandTexts.map(b => b.x + b.w / 2)
    const L = bandTexts.length, n = centers.length
    // contiguous groups whose middle is nearest each label's middle
    let best: number[] | null = null, bestCost = Infinity
    const cuts: number[] = []
    const tryCuts = (from: number, left: number) => {
      if (left === 0) {
        const bounds = [0, ...cuts, n]
        let cost = 0
        for (let g = 0; g < L; g++) { const seg = centers.slice(bounds[g], bounds[g + 1]); cost += Math.abs(seg.reduce((a, b) => a + b, 0) / seg.length - labelC[g]) }
        if (cost < bestCost) { bestCost = cost; best = [...bounds] }
        return
      }
      for (let c = from; c <= n - left; c++) { cuts.push(c); tryCuts(c + 1, left - 1); cuts.pop() }
    }
    tryCuts(1, L - 1)
    if (best) floors = bandTexts.map((b, g) => ({ label: b.str, columns: (best as number[])[g + 1] - (best as number[])[g] }))
  }
  return { columns: names.map((name, k) => ({ name, c: centers[k] })), floors }
}

/**
 * The Terms & Conditions page of a quotation: sections ("Financials", "Scope of Works by ...") each with its numbered
 * points. A point's number sits at the left, vertically centred on the point, so a wrapped point is found by giving each
 * line to the nearest number; a section title is a line with a blank gap above it and no number beside it.
 * Only the page(s) from the one headed "Terms & Conditions" on are read. Null when there is none.
 */
export function parseTerms(items: TextItem[]): TermsSection[] | null {
  const clean = items.filter(i => i.str.trim()).map(i => ({ ...i, str: i.str.trim() }))
  const titleItem = clean.find(i => /^terms\s*&\s*conditions$/i.test(i.str))
  if (!titleItem) return null
  const body = clean.filter(i => i.y > titleItem.y + 2)
  // the number column: small integers left of where the text starts
  const textX = Math.min(...body.filter(i => !/^\d{1,2}$/.test(i.str) || i.x > titleItem.x + 4).map(i => i.x))
  const markers = body.filter(i => /^\d{1,2}$/.test(i.str) && i.x + i.w <= textX + 1)
  const textItems = body.filter(i => !markers.includes(i))
  // lines: items within a couple of units of each other vertically
  const lines: Array<{ y: number; items: TextItem[] }> = []
  for (const it of [...textItems].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const l = lines.find(l => Math.abs(l.y - it.y) <= 3)
    if (l) l.items.push(it); else lines.push({ y: it.y, items: [it] })
  }
  const textOf = (l: { items: TextItem[] }) => [...l.items].sort((a, b) => a.x - b.x).reduce((acc, it, k, arr) => {
    const prev = arr[k - 1]
    return acc + (prev && it.x - (prev.x + prev.w) < 2 ? '' : k ? ' ' : '') + it.str
  }, '')
  // sections: a title line, then the lines up to the next title
  const blocks: Array<{ title: string; fromY: number; lines: Array<{ y: number; text: string }> }> = []
  let prevY = titleItem.y
  for (const l of lines) {
    const text = textOf(l)
    const isTitle = !markers.some(m => Math.abs(m.y - l.y) <= 8) && l.y - prevY > 18
    prevY = l.y
    if (isTitle) blocks.push({ title: text, fromY: l.y, lines: [] })
    else if (blocks.length) blocks[blocks.length - 1].lines.push({ y: l.y, text })
  }
  // each line belongs to the number nearest it; a point is its number's lines in order
  const sections: TermsSection[] = blocks.map((blk, k) => {
    const toY = blocks[k + 1]?.fromY ?? Infinity
    const mine = markers.filter(m => m.y > blk.fromY && m.y < toY)
    const owned = new Map<TextItem, string[]>()
    for (const l of blk.lines) {
      const m = mine.reduce<TextItem | null>((best, mk) => (!best || Math.abs(mk.y - l.y) < Math.abs(best.y - l.y) ? mk : best), null)
      if (m) owned.set(m, [...(owned.get(m) || []), l.text])
    }
    const items = [...owned.keys()].sort((x, y) => x.y - y.y).map(m => owned.get(m)!.join(' ').replace(/\s+/g, ' ').trim())
    return { title: blk.title, items }
  })
  const out = sections.filter(s => s.items.length)
  return out.length ? out : null
}

/**
 * A price table as shown on screen: the columns the quotation prints after Amount are its rooms, but a spreadsheet often
 * prints several of them as one heading ("Entry Living Dining", "Bed 1 Bed 2") with their counts run together. The room-wise
 * counts were already read cleanly from the room table, so they replace that tail: one column per room that holds something
 * (no empty "Entry"), one count per cell. Left as it is when the table has no tail, or when its rows do not agree with the
 * room table (a different table that happens to have Sr. numbers too).
 */
export function withMatrixRooms(t: PriceTable, matrix: AllocationMatrix): PriceTable {
  const amount = t.columns.findIndex(c => /amount/i.test(c))
  const srCol = t.columns.findIndex(c => /^s\.?\s*r/i.test(c))
  const qtyCol = t.columns.findIndex(c => /^qty/i.test(c))
  if (amount < 0 || amount >= t.columns.length - 1 || srCol < 0 || qtyCol < 0) return t
  const bySr = new Map(matrix.rows.map(r => [r.sr, r]))
  const sumOf = (r: MatrixRow) => r.counts.reduce((a, b) => a + b, 0)
  const matched = t.rows.filter(r => { const m = bySr.get(Number(r.cells[srCol])); return m && String(sumOf(m)) === (r.cells[qtyCol] || '').replace(/,/g, '') })
  if (!t.rows.length || matched.length * 2 < t.rows.length) return t
  const totals = matrix.columns.map((_, i) => matrix.rows.reduce((a, r) => a + (r.counts[i] || 0), 0))
  const idx = matrix.columns.map((_, i) => i).filter(i => matrix.columns[i] !== UNASSIGNED && totals[i] > 0)
  const head = (cells: string[]) => cells.slice(0, amount + 1)
  // the floor bands, counted over the rooms that are shown
  let floorBands: PriceTable['floorBands']
  if (matrix.floors?.length) {
    let start = 0
    floorBands = []
    for (const f of matrix.floors) {
      const span = idx.filter(i => i >= start && i < start + f.columns).length
      if (span) floorBands.push({ label: f.label, span })
      start += f.columns
    }
  }
  return {
    ...t,
    ...(floorBands?.length ? { floorBands } : {}),
    columns: [...head(t.columns), ...idx.map(i => matrix.columns[i])],
    rows: t.rows.map(r => {
      const m = bySr.get(Number(r.cells[srCol]))
      return { ...r, cells: [...head(r.cells), ...idx.map(i => (m && m.counts[i] ? String(m.counts[i]) : ''))] }
    }),
    summary: t.summary.map(s => ({ cells: [...head(s.cells), ...idx.map(() => '')] })),
  }
}

/** Column for quoted items that have no room in the quotation. */
export const UNASSIGNED = 'Not room-wise'

/**
 * Quotations with no room table at all (a door lock, curtain motor or retrofit quote): the items of its price list
 * ("Sr. | Description | Qty"), all in the "Not room-wise" group. Totals, charges and terms are skipped.
 */
export function parsePriceList(items: TextItem[]): AllocationMatrix | null {
  const clean = items.filter(i => i.str.trim()).map(i => ({ ...i, str: i.str.trim() }))
  const qty = clean.find(i => /^(qty\.?|quantity|nos\.?)$/i.test(i.str))
  if (!qty) return null
  const desc = clean.find(i => /^(description|particulars?|products?|items?)$/i.test(i.str) && Math.abs(i.y - qty.y) <= 6 && i.x < qty.x)
  if (!desc) return null
  const end = clean.find(i => /terms\s*&?\s*conditions/i.test(i.str) && i.y > qty.y)?.y ?? Infinity
  const qc = qty.x + qty.w / 2
  const cells = clean.filter(i => num(i.str) && Math.abs(i.x + i.w / 2 - qc) <= 12 && i.y > qty.y + 8 && i.y < end).sort((a, b) => a.y - b.y)
  const rows: MatrixRow[] = []
  cells.forEach((c, k) => {
    const top = k === 0 ? qty.y + 8 : (cells[k - 1].y + c.y) / 2
    const bottom = k === cells.length - 1 ? c.y + 14 : (c.y + cells[k + 1].y) / 2
    const name = clean.filter(i => i.y >= top && i.y < bottom && i.x >= desc.x - 45 && i.x < qty.x - 2 && !num(i.str))
      .sort((a, b) => a.y - b.y || a.x - b.x).map(i => i.str).join(' ').replace(/\s+/g, ' ').trim()
    if (!name || /sub\s*total|^total|installation|quote\s*value|discount|tax|gst|freight|charges/i.test(name)) return
    rows.push({ sr: rows.length + 1, name, total: Number(c.str), counts: [Number(c.str)] })
  })
  return rows.length ? { columns: [UNASSIGNED], rows } : null
}

// ── Layout facts (from the architect's PDF) ───────────────────────────────────

export interface LayoutRoom {
  id: string; name: string; type: RoomType; x: number; y: number
  /** size printed on the plan, in feet (first number is the x extent) */
  ft?: { w: number; h: number }
  /** room found from the walls alone (the layout has no name for it); its box is known, its type is a size-based guess */
  auto?: boolean
  /** a kitchen known only from a note near it ("KINDLY CONFIRM HOB POSITION"): its x, y are that note, not a point inside the room */
  hint?: boolean
  box?: { x0: number; y0: number; x1: number; y1: number }
}
export interface LayoutFacts {
  rooms: LayoutRoom[]
  tvPoints: Array<{ x: number; y: number }>
  mainEntry: { x: number; y: number } | null
  /** wall rectangles read from the PDF's drawing, in the layout image frame (absent for image uploads) */
  walls?: number[][]
  frame?: { w: number; h: number }
  /** switch-board boxes drawn on an electrical / switch-board layout (centres, same frame as the walls) */
  boards?: number[][]
  /** ceiling light points drawn on a lighting / ceiling layout (centres) */
  lights?: number[][]
  /** "BED" marks of the drawing (centres): a bedroom's bed-side panels go on the boards nearest its bed */
  beds?: number[][]
}

/** Room labels, TV marks and the main-entry mark of a PDF layout. `labels` come from planImport's page-1 text with positions. */
export function layoutFactsFromLabels(labels: LabelItem[], extent: number, walls?: number[][], frame?: { w: number; h: number }, symbols?: { boards: number[][]; lights: number[][] }): LayoutFacts {
  const radius = extent * 0.05
  const legend = labels.find(l => /^legend$/i.test(l.text.trim()))
  // the drawing's legend lists "TV LED POINT" too; it is a key, not a TV
  const inLegend = (l: LabelItem) => !!legend && Math.abs(l.x - legend.x) <= extent * 0.12 && l.y >= legend.y - 10 && l.y <= legend.y + extent * 0.4
  const rooms: LayoutRoom[] = []
  for (const l of labels) {
    if (inLegend(l)) continue
    // rooms the lighting suggester has no type for still matter here: a quotation column can be "Office" or "Study"
    const type = classifyRoom(l.text) || (/^\s*(office|study|den|gym|home\s*theat(er|re)|media\s*room)\b/i.test(l.text) ? 'other' : null)
    if (!type) continue
    if (type === 'bathroom' && /^[^a-z]*w\.?\s?c\.?[^a-z]*$/i.test(l.text.replace(/["”'’\d]/g, '').trim())) continue
    // a bare "SHOWER" / "BASIN" / "POWDER" is a fixture drawn inside a bathroom that has its own name nearby ("BHAVIK BATH")
    if (type === 'bathroom' && /^\s*(shower|basin|powder|mirror)\s*$/i.test(l.text) && labels.some(o => o !== l && !inLegend(o) && classifyRoom(o.text) === 'bathroom' && !/^\s*(shower|basin|powder|mirror)\s*$/i.test(o.text) && Math.hypot(o.x - l.x, o.y - l.y) < radius * 2)) continue
    if (rooms.some(r => r.type === type && Math.hypot(r.x - l.x, r.y - l.y) < radius)) continue
    const own = parseSizeFt(l.text)
    const near = own ? null : labels.filter(o => o !== l && parseSizeFt(o.text)).sort((a, b) => Math.hypot(a.x - l.x, a.y - l.y) - Math.hypot(b.x - l.x, b.y - l.y))[0]
    const ft = own || (near && Math.hypot(near.x - l.x, near.y - l.y) <= radius ? parseSizeFt(near.text) : null)
    rooms.push({ id: crypto.randomUUID(), name: roomName(l, labels, radius), type, x: l.x, y: l.y, ...(ft ? { ft } : {}) })
  }
  // a layout that never writes "Kitchen" still shows one: the hob, sink or chimney is drawn and labelled in it
  for (const l of labels) {
    if (inLegend(l) || !/^\s*(hob|sink|chimney|gas\s*stove|cooking\s*(range|top)|kitchen\s*(platform|counter|slab))\s*$|hob\s*position/i.test(l.text)) continue
    if (rooms.some(r => r.type === 'kitchen')) continue
    rooms.push({ id: crypto.randomUUID(), name: 'Kitchen', type: 'kitchen', x: l.x, y: l.y, ...(/hob\s*position/i.test(l.text) ? { hint: true } : {}) })
  }
  const tvPoints = labels.filter(l => /(tv\s*(led\s*)?point|^\s*tv\s*(\d{2,3}\s*["”']{0,2})?\s*$)/i.test(l.text) && !inLegend(l)).map(l => ({ x: l.x, y: l.y }))
  const entry = labels.find(l => /main\s*(door|entry|entrance)/i.test(l.text) && !inLegend(l)) || labels.find(l => /^\s*ent\s*$/i.test(l.text) && !inLegend(l))
  const bedMarks = labels.filter(l => /^\s*bed\s*$/i.test(l.text) && !inLegend(l)).map(l => [l.x, l.y])
  // electric layouts that number their switch boards (SB-12 ...) beside a red box: each label is a board
  const sbLabels = labels.filter(l => /^\s*SB[-\s]?\d{1,3}\s*$/i.test(l.text) && !inLegend(l)).map(l => [l.x, l.y])
  const boardPts = symbols && symbols.boards.length >= 4 ? symbols.boards : sbLabels.length >= 4 ? sbLabels : []
  const sym = frame ? { ...(boardPts.length >= 4 ? { boards: boardPts } : {}), ...(boardPts.length >= 4 && bedMarks.length ? { beds: bedMarks } : {}), ...(symbols && symbols.lights.length >= 4 ? { lights: symbols.lights } : {}) } : {}
  return { rooms, tvPoints, mainEntry: entry ? { x: entry.x, y: entry.y } : null, ...(walls && walls.length && frame ? { walls, frame } : {}), ...sym, ...(sym && !(walls && walls.length) && frame ? { frame } : {}) }
}

/** Each TV mark is taken to belong to the room label nearest to it. */
export function roomsWithTv(facts: LayoutFacts): Set<string> {
  const out = new Set<string>()
  for (const tv of facts.tvPoints) {
    const near = [...facts.rooms].sort((a, b) => Math.hypot(a.x - tv.x, a.y - tv.y) - Math.hypot(b.x - tv.x, b.y - tv.y))[0]
    if (near) out.add(near.id)
  }
  return out
}

// ── The plan ──────────────────────────────────────────────────────────────────

export interface WiringInputs {
  fileName: string
  matrix: AllocationMatrix
  /** curtain motors / main-door locks quoted on other pages (editable, 0 = none) */
  curtain: number
  lock: number
  /** user overrides, keyed by the quotation's column label */
  tv: Record<string, boolean>
  map: Record<string, string>
  /** badges the user dragged on the marked layout: key -> position as a fraction of the image (0..1) */
  pos?: Record<string, { x: number; y: number }>
  /** room names read off a picture layout (OCR), saved so it is read once; `image` identifies which layout */
  layoutLabels?: { image: string; labels: LabelItem[]; /** OCR_VERSION it was read with: labels read by an older reader are read again */ v?: number }
}

/** where in the room a device goes; the marked-layout drawing turns each slot into a position */
export type Slot = 'entrance' | 'bedLeft' | 'bedRight' | 'bedSide' | 'ir' | 'sofa' | 'board' | 'window' | 'main' | 'near' | 'center' | 'bath' | 'mainDoor'
export interface PlacedDevice { device: string; qty: number; placement: string; sr?: number; kind?: string; slot?: Slot }
export interface PlanRoom { column: string; name: string; type: RoomType; layoutRoomId: string | null; hasTv: boolean; tvSource: 'layout' | 'manual' | 'default'; devices: PlacedDevice[] }
export interface WiringPlan {
  entrance: PlacedDevice[]
  rooms: PlanRoom[]
  /** counts of each quoted module, for the "reconciles with the quotation" line */
  totals: Array<{ name: string; qty: number }>
  warnings: string[]
}

type Kind = 'vdp' | 'ir' | 'curtain' | 'lock' | 'entrance' | 'panel' | 'keys' | 'socket' | 'presence' | 'sensor' | 'light'
interface Parsed { kind: Kind; modules: number; fan: boolean; socket: boolean }

/** A light or a light's driver / engine: COB, LED, fibre optic, spot, downlight, strip, profile ... (not a switch that controls lights). */
export const isLightItem = (name: string) => /\bcob\b|\bled\b|driver|fib(?:er|re)\s*optic|down\s*light|spot\s*light|strip|profile|\blights?\b/i.test(name)

export function parseDevice(name: string): Parsed {
  const n = name.toLowerCase()
  const fan = /\bfan\b/.test(n)
  const socket = /socket|skt/.test(n)
  const m = n.match(/(\d+)\s*m\b/)
  const modules = m ? Number(m[1]) : 0
  // lights and what feeds them (COB driver, fibre-optic light / engine, LED ...) are never placed on the device layout: a driver is
  // only a light's power supply. A switch that merely operates lights ("6M 2 LIGHT 1 FAN", a light dimmer) is still a panel.
  if (isLightItem(n) && !modules && !/dimm|switch|gang|panel|touch|key|socket|\bfan\b/.test(n)) return { kind: 'light', modules, fan, socket }
  if (/vdp|video\s*door/.test(n)) return { kind: 'vdp', modules, fan, socket }
  if (/\bir\b|ir\s*-\s*rf/.test(n)) return { kind: 'ir', modules, fan, socket }
  if (/curtain/.test(n)) return { kind: 'curtain', modules, fan, socket }
  if (/presence|occupancy|motion/.test(n)) return { kind: 'presence', modules, fan, socket }
  if (/sensor/.test(n)) return { kind: 'sensor', modules, fan, socket }
  if (/^\s*(single\s*|double\s*)?sockets?\b/.test(n)) return { kind: 'socket', modules, fan, socket }
  if (!modules && /\d+\s*[- ]?\s*(key|switch)/.test(n)) return { kind: 'keys', modules, fan, socket }
  if (/lock/.test(n)) return { kind: 'lock', modules, fan, socket }
  if (modules === 2 && !socket && !fan) return { kind: 'entrance', modules, fan, socket }
  return { kind: 'panel', modules, fan, socket }
}

export const roomTypeOf = (col: string): RoomType => {
  if (/living|hall|lounge/i.test(col)) return 'living'
  if (/bed|master|daughter|\bson\b|kids?\b|child|parents?|guest\s*room|nursery/i.test(col)) return 'bedroom'
  return classifyRoom(col) || 'other'
}

/** a layout name for the master bedroom: "Master", "M. Bedroom", "M Bed", "MBR" */
const MASTER_NAME = /master|\bm\.\s*(bed|br)|\bm\s+bed|\bmbr\b/i

/** Bedrooms in layout order: the master first, then top-to-bottom / left-to-right. */
function bedroomsInOrder(facts: LayoutFacts): LayoutRoom[] {
  const beds = facts.rooms.filter(r => r.type === 'bedroom')
  const isMaster = (r: LayoutRoom) => MASTER_NAME.test(r.name)
  return beds.sort((a, b) => Number(isMaster(b)) - Number(isMaster(a)) || a.y - b.y || a.x - b.x)
}

export function buildWiringPlan(inp: WiringInputs, facts: LayoutFacts | null): WiringPlan {
  const { matrix } = inp
  const warnings: string[] = []
  const tvIds = facts ? roomsWithTv(facts) : new Set<string>()
  const bedOrder = facts ? bedroomsInOrder(facts) : []
  // rooms the user picked by hand are taken first, so the automatic match never hands one out twice
  const used = new Set(Object.values(inp.map).filter(Boolean))
  const firstFree = (list: LayoutRoom[]) => list.find(r => !used.has(r.id)) || null
  // a column that names its room ("Kids Bed", "Master Bed", "Guest") takes the layout room carrying that word
  const words = (t: string) => new Set(t.toLowerCase().replace(/children'?s?|child/g, 'kids').replace(/parents?'?s?/g, 'parents').match(/[a-z]{3,}/g) || [])
  const GENERIC = new Set(['bed', 'bedroom', 'room', 'living', 'area', 'hall', 'from', 'walls', 'toilet', 'bathroom', 'bath'])
  const byName = (col: string, type: RoomType) => {
    const cw = [...words(col)].filter(w => !GENERIC.has(w))
    if (!cw.length || !facts) return null
    // "Master bed" takes a room the layout abbreviates ("M. BEDROOM")
    if (cw.includes('master')) { const m = facts.rooms.find(r => !used.has(r.id) && r.type === type && MASTER_NAME.test(r.name)); if (m) return m }
    return facts.rooms.find(r => !used.has(r.id) && (r.type === type || type === 'other') && [...words(r.name)].some(w => cw.includes(w))) || null
  }

  const claimedByName = new Set<string>()
  for (const col of matrix.columns) { const r = roomTypeOf(col) === 'bedroom' ? byName(col, 'bedroom') : null; if (r) claimedByName.add(r.id) }
  const namedBed = (r: LayoutRoom) => claimedByName.has(r.id)

  const rooms: PlanRoom[] = matrix.columns.map(col => {
    const type = roomTypeOf(col)
    let lr: LayoutRoom | null = null
    if (facts && col !== UNASSIGNED) {
      const chosen = inp.map[col] ? facts.rooms.find(r => r.id === inp.map[col]) : null
      lr = chosen || byName(col, type) || firstFree(type === 'bedroom' ? bedOrder.filter(r => !namedBed(r)) : facts.rooms.filter(r => r.type === type))
        || (type === 'bedroom' ? firstFree(bedOrder) : null)
      if (lr) used.add(lr.id)
      // an unnamed entry / dining / passage is part of the living room's open plan: it shares that room
      else if (['dining', 'lobby', 'passage'].includes(type)) lr = facts.rooms.find(r => r.type === 'living') || null
    }
    const manual = inp.tv[col]
    // a layout with no TV marks at all says nothing about TVs: keep the default (living room yes, bedrooms no)
    const tvKnown = !!lr && !!facts?.tvPoints.length
    const hasTv = manual !== undefined ? manual : tvKnown ? tvIds.has(lr!.id) : type === 'living'
    return {
      column: col,
      name: lr ? `${lr.name} · ${col}` : col,
      type, layoutRoomId: lr?.id ?? null, hasTv,
      tvSource: manual !== undefined ? 'manual' : tvKnown ? 'layout' : 'default',
      devices: [],
    }
  })

  // user's rule (2026-10-12): when the quotation fills in room columns, ONLY the products it gives a room are placed on the layout;
  // everything else (a row with just a Total) stays in the quotation table below. A quote with no room cells at all is the only
  // case where the loose items are still spread by the placement rules.
  const roomWise = matrix.rows.some(r => r.counts.some((c, i) => c > 0 && matrix.columns[i] !== UNASSIGNED))
  const entrance: PlacedDevice[] = []
  const totals: WiringPlan['totals'] = []
  matrix.rows.forEach(row => {
    const d = parseDevice(row.name)
    const qty = row.counts.reduce((a, b) => a + b, 0)
    totals.push({ name: row.name, qty })
    if (row.total != null && row.total !== qty) warnings.push(`${row.name}: the quotation says ${row.total} but the room columns add up to ${qty}.`)
    if (d.kind === 'vdp') { if (qty) entrance.push({ device: 'Video Door Phone', qty, placement: 'At the entrance of the main door.', sr: row.sr, kind: 'vdp', slot: 'main' }); return }
    if (d.kind === 'lock') { if (qty) entrance.push({ device: row.name, qty, placement: 'On the main door, with the VDP.', sr: row.sr, kind: 'lock', slot: 'main' }); return }
    // lights and their drivers stay in the quotation table: never a badge on the layout
    if (d.kind === 'light') return
    rooms.forEach((room, ci) => {
      if (roomWise && room.column === UNASSIGNED) return
      const q = row.counts[ci] || 0
      for (let k = 0; k < q; k++) room.devices.push({ device: row.name, qty: 1, placement: '', sr: row.sr, kind: d.kind })
    })
  })
  const autoPlaced = distributeLoose(rooms, facts)
  // nothing is ever placed in the kitchen: whatever the quotation lists for it is left out and said so
  for (const room of rooms) {
    if (room.type !== 'kitchen' || !room.devices.length) continue
    const n = room.devices.reduce((a, d) => a + d.qty, 0)
    warnings.push(`Kitchen: nothing is placed in the kitchen — ${n} quoted item${n > 1 ? 's' : ''} (${[...new Set(room.devices.map(d => d.device))].join(', ')}) not placed.`)
    room.devices = []
  }
  if (inp.lock > 0 && !entrance.some(e => /lock/i.test(e.device))) entrance.push({ device: 'Main Door Smart Lock', qty: inp.lock, placement: 'On the main door, with the VDP.', kind: 'lock', slot: 'main' })
  // a curtain motor read from another page is only added when the room table does not already list one
  const curtainInTable = matrix.rows.some(r => parseDevice(r.name).kind === 'curtain')
  const livingRoomPlan = rooms.find(r => r.type === 'living') || rooms[0]
  if (inp.curtain > 0 && !curtainInTable && livingRoomPlan) livingRoomPlan.devices.push({ device: 'Curtain Motor', qty: inp.curtain, placement: 'At the curtain track / window of this room.', kind: 'curtain', slot: 'window' })
  if (inp.curtain > 0 && !curtainInTable) totals.push({ name: 'Curtain Motor', qty: inp.curtain })
  if (inp.lock > 0 && !matrix.rows.some(r => parseDevice(r.name).kind === 'lock')) totals.push({ name: 'Main Door Smart Lock', qty: inp.lock })

  // placement text, room by room
  for (const room of rooms) {
    const socketPanels = room.devices.filter(x => { const p = parseDevice(x.device); return p.kind === 'panel' && p.socket })
    // the panel without a fan goes on the first side of the bed, the one with a fan on the second
    const socketOrder = [...socketPanels].sort((a, b) => Number(parseDevice(a.device).fan) - Number(parseDevice(b.device).fan))
    const put = (dev: PlacedDevice, slot: Slot, text: string) => { dev.slot = slot; dev.placement = text }
    const ofKind = (k: Kind) => room.devices.filter(x => parseDevice(x.device).kind === k)
    const keyDevs = ofKind('keys'), sockDevs = ofKind('socket')
    for (const dev of room.devices) {
      if (dev.placement) continue
      const p = parseDevice(dev.device)
      if (p.kind === 'presence') put(dev, 'bath', room.type === 'bathroom' ? 'Inside the bathroom, on the ceiling.' : 'Inside the bathroom of this room (its attached toilet / bath), on the ceiling.')
      else if (p.kind === 'sensor') put(dev, 'center', 'On the ceiling, in the middle of the room.')
      else if (p.kind === 'curtain') put(dev, 'window', 'At the curtain track / window of this room.')
      else if (p.kind === 'socket') {
        const idx = sockDevs.indexOf(dev)
        if (room.type === 'bedroom') put(dev, idx === 0 ? 'bedLeft' : idx === 1 ? 'bedRight' : 'bedSide', idx === 0 ? 'Left side of the bed.' : idx === 1 ? 'Right side of the bed.' : 'Beside the bed, on the wall.')
        else if (room.type === 'living') put(dev, 'sofa', 'At the sofa — sockets go where the sofa sits.')
        else put(dev, 'near', 'Near the room entrance.')
      } else if (p.kind === 'keys') {
        // a key-switch panel is the entrance panel first, then one at each side of the bed
        const idx = keyDevs.indexOf(dev)
        if (room.type === 'bedroom') {
          if (idx === 0) put(dev, 'entrance', 'At the room entrance door.')
          else if (idx === 1) put(dev, 'bedLeft', 'Left side of the bed.')
          else if (idx === 2) put(dev, 'bedRight', 'Right side of the bed.')
          else put(dev, 'bedSide', 'Beside the bed.')
        } else if (room.type === 'living') {
          // the first two go at both ends of the sofa, like the sockets
          if (idx === 0) put(dev, 'sofa', 'Left side of the sofa.')
          else if (idx === 1) put(dev, 'sofa', 'Right side of the sofa.')
          else put(dev, 'board', 'Main switch board of the room, on the entrance / TV wall.')
        }
        else put(dev, 'entrance', 'At the room entrance door.')
      } else if (p.kind === 'entrance') put(dev, 'entrance', room.type === 'living' ? 'At the room entrance (from the passage / entry side).' : 'At the room entrance door.')
      else if (p.kind === 'ir') {
        if (room.hasTv) put(dev, 'ir', 'Directly under the TV.')
        else if (room.type === 'bedroom') put(dev, 'bedSide', 'Beside the bed — left or right.')
        else put(dev, 'bedSide', 'Beside the seating area.')
      } else if (p.kind === 'panel' && !p.modules) put(dev, 'near', 'In this room.')
      else if (p.kind === 'panel' && room.type === 'bedroom') {
        if (p.socket) {
          const idx = socketOrder.indexOf(dev)
          const text = idx === 0 ? 'Left side of the bed.' : idx === 1 ? 'Right side of the bed.' : 'Beside the bed, on the wall.'
          put(dev, idx === 0 ? 'bedLeft' : idx === 1 ? 'bedRight' : 'bedSide', text + (socketPanels.length === 1 ? ' (Only one socket panel quoted — a matching one is needed on the other side.)' : ''))
        } else put(dev, 'bedSide', 'Beside the bed.')
      } else if (p.kind === 'panel' && room.type === 'living') {
        if (p.socket && !p.fan) put(dev, 'sofa', 'At the sofa — sockets go where the sofa sits.')
        else put(dev, 'board', 'Main lighting / fan board on the dining / passage-side wall.')
      } else if (p.kind === 'panel') put(dev, 'near', 'Near the room entrance.')
      else if (dev.kind !== 'curtain') put(dev, 'near', 'In this room.')
    }
    // merge identical rows ("2 × 6M 8 GANG + SOCKET" instead of two lines) only when they are placed the same way
    const merged: PlacedDevice[] = []
    for (const d of room.devices) {
      const same = merged.find(m => m.device === d.device && m.placement === d.placement && m.sr === d.sr)
      if (same) same.qty += d.qty; else merged.push({ ...d })
    }
    room.devices = merged
  }
  pickMainDoorSwitch(rooms, warnings)
  if (facts && rooms.some(r => r.devices.some(d => d.slot === 'bath')) && !facts.rooms.some(r => r.type === 'bathroom')) {
    const n = rooms.reduce((a, r) => a + r.devices.filter(d => d.slot === 'bath').reduce((b, d) => b + d.qty, 0), 0)
    warnings.push(`No bathroom in the layout — ${n} presence sensor${n > 1 ? 's' : ''} not placed (they go only inside a bathroom).`)
  }
  if (autoPlaced) warnings.push(`The quotation does not say which room ${autoPlaced} item${autoPlaced > 1 ? 's go' : ' goes'} in — placed room by room by the placement rules (living and bedrooms, never the kitchen). Drag any badge to move it.`)
  const loose = rooms.find(r => r.column === UNASSIGNED)?.devices.reduce((a, d) => a + d.qty, 0) || 0
  if (loose) warnings.push(`${loose} quoted item${loose > 1 ? 's are' : ' is'} not assigned to a room in the quotation — shown as the "${UNASSIGNED}" group; drag each onto its room.`)
  const lost = facts ? rooms.filter(r => r.column !== UNASSIGNED && !r.layoutRoomId && r.devices.length).map(r => r.column) : []
  if (lost.length) warnings.push(`${lost.join(', ')}: no matching room found on the layout, so ${lost.length > 1 ? 'their' : 'its'} items are drawn as a labelled group — pick the room in the table below or drag the badges into place.`)
  return { entrance, rooms, totals, warnings }
}

// ── Items the quotation gives no room ─────────────────────────────────────────

/**
 * Quantities with no room in the quotation (only the Total filled in) are spread over the layout's living room and
 * bedrooms: the first unit of each row goes to the living room, then round the bedrooms, master first. Presence sensors
 * go to the bedrooms' attached bathrooms. Nothing goes in the kitchen. Returns how many items were placed this way;
 * leaves everything alone when the layout shows no living room / bedroom to put them in.
 */
function distributeLoose(rooms: PlanRoom[], facts: LayoutFacts | null): number {
  const loose = rooms.find(r => r.column === UNASSIGNED)
  if (!loose || !loose.devices.length || !facts) return 0
  const seen = new Set<string>()
  const targets = rooms
    .filter(r => r.column !== UNASSIGNED && r.layoutRoomId && (r.type === 'living' || r.type === 'bedroom'))
    .sort((a, b) => Number(b.type === 'living') - Number(a.type === 'living'))
    .filter(r => !seen.has(r.layoutRoomId!) && !!seen.add(r.layoutRoomId!))
  // layout rooms the quotation has no column for still get their share
  for (const lr of facts.rooms) {
    if (seen.has(lr.id) || (lr.type !== 'living' && lr.type !== 'bedroom')) continue
    seen.add(lr.id)
    const plan: PlanRoom = { column: lr.name, name: lr.name, type: lr.type, layoutRoomId: lr.id, hasTv: lr.type === 'living', tvSource: 'default', devices: [] }
    rooms.splice(rooms.indexOf(loose), 0, plan)
    targets.push(plan)
  }
  if (!targets.length) return 0
  const beds = targets.filter(r => r.type === 'bedroom')
  const rowsOf = new Map<number | undefined, PlacedDevice[]>()
  for (const d of loose.devices) rowsOf.set(d.sr, [...(rowsOf.get(d.sr) || []), d])
  let placed = 0
  for (const devs of rowsOf.values()) {
    const pool = parseDevice(devs[0].device).kind === 'presence' && beds.length ? beds : targets
    devs.forEach((d, i) => { pool[i % pool.length].devices.push({ ...d, qty: 1 }); placed++ })
  }
  loose.devices = []
  rooms.splice(rooms.indexOf(loose), 1)
  return placed
}

// ── Main door switch ──────────────────────────────────────────────────────────

/** A switch (not a plain socket, sensor, IR, hub ...): key switches, entrance 2M, switch panels / modules. */
export function isSwitchDevice(d: { device: string; kind?: string }): boolean {
  const p = parseDevice(d.device)
  if (p.kind === 'keys' || p.kind === 'entrance') return true
  return p.kind === 'panel' && /switch|gang|\d+\s*m\b|dimm|knob/i.test(d.device)
}

export const MAIN_DOOR_TEXT = 'Main door: where you enter the living room from the main door, on the wall.'

/**
 * One switch of the quotation always goes at the main door, a few steps inside. Never an extra one: it is taken from
 * the Entry / Foyer column, else the living room's entrance switch, else a living-room switch, else one of the open
 * plan (dining / passage), else any room's. One unit is split off a merged row when needed.
 */
function pickMainDoorSwitch(rooms: PlanRoom[], warnings: string[]) {
  const byType = (t: RoomType[]) => rooms.filter(r => t.includes(r.type))
  const living = byType(['living'])
  // the main door gets switches only: whoever stands there charging a phone must not find a socket (see below)
  const find = (sw: (r: PlanRoom) => PlacedDevice[]) =>
    byType(['lobby']).flatMap(sw)[0]
    || living.flatMap(r => sw(r).filter(d => d.slot === 'entrance'))[0]
    || living.flatMap(r => sw(r).filter(d => d.slot === 'board' || d.slot === 'sofa'))[0]
    || living.flatMap(sw)[0]
    || byType(['dining', 'passage']).flatMap(sw)[0]
    || rooms.filter(r => r.type !== 'bedroom' && r.type !== 'bathroom').flatMap(sw)[0]
    || rooms.flatMap(sw)[0]
  const pure = find(r => r.devices.filter(d => isSwitchDevice(d) && !parseDevice(d.device).socket))
  const choice = pure || find(r => r.devices.filter(d => isSwitchDevice(d)))
  if (!choice) {
    if (rooms.some(r => r.devices.length)) warnings.push('The quotation has no switch to put at the main door entrance.')
    return
  }
  if (!pure) warnings.push(`No switch without a socket is quoted for the main door: the ${choice.device} (it has a socket built in) is used there.`)
  const room = rooms.find(r => r.devices.includes(choice))!
  const one: PlacedDevice = { ...choice, qty: 1, slot: 'mainDoor', placement: MAIN_DOOR_TEXT }
  if (choice.qty > 1) { choice.qty -= 1; room.devices.splice(room.devices.indexOf(choice), 0, one) }
  else room.devices[room.devices.indexOf(choice)] = one
}

// ── Saving ────────────────────────────────────────────────────────────────────

/** Firestore cannot store nested arrays, so the wall rectangles are saved as one flat list of x0, y0, x1, y1. */
export type StoredLayoutFacts = Omit<LayoutFacts, 'walls' | 'boards' | 'lights' | 'beds'> & { wallsFlat?: number[]; boardsFlat?: number[]; lightsFlat?: number[]; bedsFlat?: number[] }

export function packLayoutFacts(f: LayoutFacts): StoredLayoutFacts {
  const { walls, boards, lights, beds, ...rest } = f
  // auto rooms are recomputed from the walls every time, so they are never stored
  return { ...rest, rooms: rest.rooms.filter(r => !r.auto), ...(walls?.length ? { wallsFlat: walls.flat() } : {}), ...(boards?.length ? { boardsFlat: boards.flat() } : {}), ...(lights?.length ? { lightsFlat: lights.flat() } : {}), ...(beds?.length ? { bedsFlat: beds.flat() } : {}) }
}

const pairs = (flat: number[]) => { const out: number[][] = []; for (let i = 0; i + 1 < flat.length; i += 2) out.push(flat.slice(i, i + 2)); return out }

export function unpackLayoutFacts(s: (StoredLayoutFacts & { walls?: number[][] }) | null | undefined): LayoutFacts | null {
  if (!s) return null
  const { wallsFlat, boardsFlat, lightsFlat, bedsFlat, ...rest } = s
  const out: LayoutFacts = { ...(rest as LayoutFacts) }
  if (wallsFlat?.length) { const walls: number[][] = []; for (let i = 0; i + 3 < wallsFlat.length; i += 4) walls.push(wallsFlat.slice(i, i + 4)); out.walls = walls }
  if (boardsFlat?.length) out.boards = pairs(boardsFlat)
  if (lightsFlat?.length) out.lights = pairs(lightsFlat)
  if (bedsFlat?.length) out.beds = pairs(bedsFlat)
  return out
}

// ── The quotation's own price tables ──────────────────────────────────────────

export interface PriceRow {
  /** Sr. number as printed (null on a quote whose rows have none) */
  sr: number | null
  /** one cell per column of the table, text exactly as printed ("10,400", "35%") */
  cells: string[]
  /** product picture from this row, when the quotation has one */
  image?: string
  /** where the row sits on its page (for matching its picture; dropped before saving) */
  y?: number
}
export interface PriceTable {
  /** floor bands over the room columns ("GROUND FLR" over 6 of them ...), set when the table is shown with the room-table's rooms */
  floorBands?: Array<{ label: string; span: number }>
  /** section title printed above the table ("Galaxy Elysia Automation Setup") */
  title?: string
  /** the table's own column headings, in its own order */
  columns: string[]
  rows: PriceRow[]
  /** Subtotal / Installation / Quote Value lines, one cell per column (objects, not nested arrays: Firestore rejects those) */
  summary: Array<{ cells: string[] }>
}

const isNumCell = (s: string) => /^[\d,.]+%?$/.test(s)

/**
 * A price table worth keeping. Not kept (the owner: "this is of no use, do not fetch it"):
 *  - a table whose column HEADINGS carry price figures ("Galaxy Selling Price - 10,400-", "Rate After Discount
 *    6,760-", "Amount (INR) 40,560-"): that is a box of totals printed in a heading band, not a table of items;
 *  - a table whose Amount column is empty or dashes on every row (nothing was priced in it).
 */
export function isUsefulPriceTable(t: PriceTable): boolean {
  if (t.columns.some(c => /\d{1,3}(?:,\d{3})+|\d{4,}/.test(c))) return false
  const amount = t.columns.findIndex(c => /amount/i.test(c))
  if (amount >= 0 && t.rows.length > 0 && !t.rows.some(r => /\d/.test(r.cells[amount] || ''))) return false
  return true
}

/**
 * Every price table on a page ("Sr. | Product Image | Item Description | Qty | Rate | Disc. | Amount" and the like):
 * its headings, its rows and its Subtotal / Installation / Quote Value lines, read straight from the PDF text so the
 * CRM can show it the way the quotation does. Pictures are added by the caller (they need a canvas).
 */
export function parsePriceTables(items: TextItem[]): PriceTable[] {
  // fragments of one word that touch on a line ("Speci" "fi" "cations") are one piece of text
  const sorted = items.filter(i => i.str.trim()).map(i => ({ ...i, str: i.str.trim() })).sort((a, b) => a.y - b.y || a.x - b.x)
  const clean: TextItem[] = []
  for (const it of sorted) {
    const last = clean[clean.length - 1]
    if (last && Math.abs(last.y - it.y) <= 2 && it.x - (last.x + last.w) < 1.5 && it.x >= last.x && !isNumCell(it.str) && !isNumCell(last.str)) clean[clean.length - 1] = { ...last, str: last.str + it.str, w: it.x + it.w - last.x }
    else clean.push({ ...it })
  }
  const tables: PriceTable[] = []
  const qtys = clean.filter(i => /^(qty\.?|quantity|nos\.?)$/i.test(i.str))
  for (const q of qtys) {
    const SECTION = /setup|automation|smart\s|locks?$|curtain|lighting|theat|camera|network|wi-?fi|system/i
    // a section title printed inside the heading band ("Curtain Setup") is the title, not a column
    const inBandTitle = clean.find(i => Math.abs(i.y - q.y) <= 14 && /setup$|^lightings?$/i.test(i.str))
    const band = clean.filter(i => Math.abs(i.y - q.y) <= 14 && i !== inBandTitle)
    if (!band.some(i => /amount/i.test(i.str))) continue
    // headings: words stacked in one column ("Disc." / "Offer", "Amount" / "(INR)") are one heading
    const groups: TextItem[][] = []
    for (const it of [...band].sort((a, b) => a.x + a.w / 2 - (b.x + b.w / 2))) {
      const c = it.x + it.w / 2
      const g = groups.find(g => Math.abs(g[0].x + g[0].w / 2 - c) <= 16)
      if (g) g.push(it); else groups.push([it])
    }
    const cols = groups.map(g => {
      const byY = [...g].sort((a, b) => a.y - b.y)
      const x0 = Math.min(...g.map(i => i.x)), x1 = Math.max(...g.map(i => i.x + i.w))
      return { label: byY.map(i => i.str).join(' '), c: (x0 + x1) / 2, x0, x1 }
    }).sort((a, b) => a.c - b.c)
    // the room-total row printed just above the room headings lands in them ("2 5 Entry Living Dining"): drop those figures
    // the section title printed in the heading band ("Galaxy Elysia Automation") is not part of the Image heading
    cols.forEach(c => { c.label = c.label.replace(/^galaxy\s+\w+\s+automation\s+(?=\S)/i, '') })
    const amountCol0 = cols.findIndex(c => /amount/i.test(c.label))
    cols.forEach((c, k) => { if (k > amountCol0 && amountCol0 >= 0) c.label = c.label.replace(/^(\d+\s+)+(?=[A-Za-z])/, '') })
    const headerBottom = Math.max(...band.map(i => i.y))
    // room headings after Amount printed as one item ("Entry Living Dining Bed 1"): one column per room
    const amountAt = cols.findIndex(c => /amount/i.test(c.label))
    if (amountAt >= 0 && cols.slice(amountAt + 1).some(c => ROOM_SPLIT.test(c.label))) {
      const dataC = clean.filter(i => /^\d{1,3}$/.test(i.str) && i.y > headerBottom + 2 && i.x + i.w / 2 > cols[amountAt].x1 + 4).map(i => i.x + i.w / 2)
      const split = splitMergedRoomHeadings(cols.slice(amountAt + 1).map(c => ({ str: c.label, c: c.c })), dataC)
      if (split) cols.splice(amountAt + 1, cols.length, ...split.map(h => ({ label: h.str, c: h.c, x0: h.c - 8, x1: h.c + 8 })))
    }
    const colOf = (it: TextItem) => {
      const c = it.x + it.w / 2
      let best = 0
      cols.forEach((col, k) => { if (Math.abs(col.c - c) < Math.abs(cols[best].c - c)) best = k })
      // Product | Description side by side: text that starts in the Description half is the description's, even when a short
      // fragment of a wrapped line ("1500 , 300") is centred nearer the Product heading
      const prod = cols.findIndex(col => /^product/i.test(col.label))
      const desc = cols.findIndex(col => /^description/i.test(col.label))
      // a number printed inside a wrapped description ("LF750 , 270") belongs to it, not to the Image column beside it
      if (desc >= 0 && /image/i.test(cols[desc + 1]?.label || '') && it.x + it.w <= cols[desc + 1].x0 - 1 && it.x >= cols[desc].x0 - 30) return desc
      if (prod >= 0 && desc === prod + 1 && (best === prod || best === desc) && !isNumCell(it.str)) {
        return it.x >= cols[prod].x0 + 0.4 * (cols[desc].x0 - cols[prod].x0) ? desc : prod
      }
      return best
    }
    // the table ends at its terms / the next table's heading
    const end = Math.min(
      clean.find(i => i.y > headerBottom && /terms\s*&?\s*conditions/i.test(i.str))?.y ?? Infinity,
      qtys.find(o => o !== q && o.y > headerBottom)?.y ?? Infinity,
    ) - 1
    const body = clean.filter(i => i.y > headerBottom + 2 && i.y < end)
    const summaryRe = /sub\s*total|^total|installation|quote\s*value|grand\s*total|discount|gst|tax/i
    // a totals line starts its own line ("Subtotal", "Installation ..."); the words "TOTAL NUMBER OF POINTS" in the middle of a
    // product's description are not one
    const startsLine = (i: TextItem) => !body.some(o => o !== i && Math.abs(o.y - i.y) <= 2 && o.x < i.x && !isNumCell(o.str) && o.str !== '-' && o.str !== '- -')
    const firstSummaryY = body.find(i => summaryRe.test(i.str) && !isNumCell(i.str) && startsLine(i))?.y ?? end
    const srCol = cols.findIndex(c => /^s\.?\s*r\.?|^sr/i.test(c.label))
    const qtyCol = cols.findIndex(c => /qty|quantity|nos/i.test(c.label))
    // rows: one per Sr. number; a quote without Sr. numbers is anchored on its Qty cells instead. A row that carries a
    // Qty but no Sr. of its own (the 8M row under a part code, the driver under its light) is a row of its own too.
    let anchors: Array<TextItem & { isSr: boolean }> = srCol >= 0 ? body.filter(i => /^\d{1,3}$/.test(i.str) && colOf(i) === srCol && i.y < firstSummaryY).map(i => ({ ...i, isSr: true })) : []
    const qtyItems = qtyCol >= 0 ? body.filter(i => isNumCell(i.str) && !i.str.includes('%') && colOf(i) === qtyCol && i.y < firstSummaryY) : []
    if (!anchors.length) anchors = qtyItems.map(i => ({ ...i, isSr: false }))
    else {
      // a Qty with no Sr. is a row of its own only when the Sr. rows around it each carry their own Qty on their line; a Sr.
      // whose Qty is printed lower (a description wrapped over two lines) owns that Qty
      const srRows = [...anchors]
      const owns = (a: TextItem) => qtyItems.some(it => Math.abs(it.y - a.y) <= 6)
      for (const it of qtyItems) {
        if (srRows.some(a => Math.abs(a.y - it.y) <= 12)) continue
        const nearest = srRows.reduce((best, a) => (Math.abs(a.y - it.y) < Math.abs(best.y - it.y) ? a : best))
        if (owns(nearest)) anchors.push({ ...it, isSr: false })
      }
    }
    // a Sr. number is bottom-aligned in some rows (Sr. 19 sits below its own Qty), so a row is anchored on the line its
    // Qty is printed on, which is the middle of the row
    anchors = anchors.map(a => {
      if (!a.isSr) return a
      const q = qtyItems.filter(it => Math.abs(it.y - a.y) <= 12).sort((x, y) => Math.abs(x.y - a.y) - Math.abs(y.y - a.y))[0]
      return q ? { ...a, y: q.y } : a
    })
    anchors.sort((a, b) => a.y - b.y)
    if (!anchors.length) continue
    // A description wrapped over several lines is vertically centred in its row, so its lines can sit nearer the NEXT row's
    // Sr. than their own. Text is therefore grouped into blocks of lines (one cell's lines are a line apart, cells are
    // further apart) and each block goes to the row whose line is nearest the block's middle.
    const ownerOf = new Map<TextItem, number>()
    {
      const perCol: TextItem[][] = cols.map(() => [])
      for (const it of body) if (it.y < firstSummaryY - 4) perCol[colOf(it)].push(it)
      for (const list of perCol) {
        list.sort((a, b) => a.y - b.y)
        let block: TextItem[] = []
        const flush = () => {
          if (!block.length) return
          const mid = (block[0].y + block[block.length - 1].y) / 2
          const k = anchors.reduce((best, a, j) => (Math.abs(a.y - mid) < Math.abs(anchors[best].y - mid) ? j : best), 0)
          for (const it of block) ownerOf.set(it, k)
          block = []
        }
        for (const it of list) {
          if (block.length && it.y - block[block.length - 1].y > 9.5) flush()
          block.push(it)
        }
        flush()
      }
    }
    // the columns after Amount are the room-wise counts (Living / Passage / Dinning / Kitchen): numbers sit at the right
    // of their cell, under the heading's right half, so a count belongs to the last room heading that starts left of it
    const amountCol = cols.findIndex(c => /amount/i.test(c.label))
    const tailFrom = amountCol >= 0 ? amountCol + 1 : cols.length
    const inTail = (it: TextItem) => cols.length - tailFrom >= 2 && isNumCell(it.str) && it.x + it.w / 2 > cols[amountCol].x1 + 4
    const tailColOf = (it: TextItem) => { let k = tailFrom; for (let j = tailFrom; j < cols.length; j++) if (cols[j].x0 <= it.x + 4) k = j; return k }
    // counts printed on one line are one row's counts: the n-th line of counts belongs to the n-th row
    const tailLines: TextItem[][] = []
    for (const it of body.filter(i => i.y < firstSummaryY && inTail(i)).sort((a, b) => a.y - b.y)) {
      const last = tailLines[tailLines.length - 1]
      if (last && Math.abs(last[0].y - it.y) <= 3) last.push(it); else tailLines.push([it])
    }
    const tailOfRow = new Map<number, TextItem[]>()
    tailLines.forEach((line, n) => {
      const y = line[0].y
      const k = tailLines.length === anchors.length ? n : anchors.reduce((best, a, j) => (Math.abs(a.y - y) < Math.abs(anchors[best].y - y) ? j : best), 0)
      tailOfRow.set(k, [...(tailOfRow.get(k) || []), ...line])
    })
    const rows: PriceRow[] = anchors.map((a, k) => {
      const top = k === 0 ? headerBottom + 2 : (anchors[k - 1].y + a.y) / 2
      const bottom = k === anchors.length - 1 ? firstSummaryY - 4 : (a.y + anchors[k + 1].y) / 2
      const cells = cols.map(() => [] as string[])
      for (const it of body) {
        if (ownerOf.get(it) !== k || it.str === '-' || it.str === '- -' || (tailLines.length && inTail(it))) continue
        cells[colOf(it)].push(it.str)
      }
      for (const it of tailOfRow.get(k) || []) cells[tailColOf(it)].push(it.str)
      return { sr: a.isSr ? Number(a.str) : null, cells: cells.map(c => c.join(' ').replace(/\s+/g, ' ').trim()), y: a.y }
    })
    // summary lines, one per printed line
    const summary: Array<{ cells: string[] }> = []
    const lines = [...new Set(body.filter(i => i.y >= firstSummaryY - 4).map(i => Math.round(i.y)))].sort((a, b) => a - b)
    for (const y of lines) {
      const on = body.filter(i => Math.abs(i.y - y) <= 3 && i.str !== '-' && i.str !== '- -')
      if (!on.length) continue
      const label = on.filter(i => !isNumCell(i.str)).map(i => i.str).join(' ')
      if (!summaryRe.test(label)) continue
      const cells = cols.map(() => '')
      // the label goes in the column it is printed in (or just left of the first number, when that one is taken)
      const words = on.filter(i => !isNumCell(i.str))
      const numCols = new Set(on.filter(i => isNumCell(i.str)).map(colOf))
      let labelCol = colOf({ ...words[0], w: Math.max(...words.map(i => i.x + i.w)) - words[0].x })
      if (numCols.has(labelCol)) labelCol = Math.max(0, Math.min(...numCols) - 1)
      cells[labelCol] = label
      for (const it of on.filter(i => isNumCell(i.str))) cells[colOf(it)] = it.str
      if (!summary.some(s => s.cells.join('|') === cells.join('|'))) summary.push({ cells })
    }
    const title = clean.filter(i => i.y < q.y - 14 && i.y > q.y - 60 && /[a-z]{3}/i.test(i.str) && !/^(to|site|date|rev|quot|qt|m\.|prepare|mr|ms|mrs)\b|\d{2}[-/.]\d{2}|[^\x00-\x7F]/i.test(i.str))
      .filter(i => SECTION.test(i.str) && !/www\.|@|\.com\b/i.test(i.str))
      .sort((a, b) => b.y - a.y || b.w - a.w)[0]?.str
    const sectionTitle = inBandTitle?.str ?? title
    // a room column (after Amount) that nothing in the quotation is placed in (an empty "Entry") is left out
    const amountIx = cols.findIndex(c => /amount/i.test(c.label))
    const keep = cols.map((_, k) => k <= amountIx || amountIx < 0 || rows.length === 0 || rows.some(r => /\d/.test(r.cells[k] || '')))
    const pick = <T,>(a: T[]) => a.filter((_, k) => keep[k])
    const table: PriceTable = {
      title: sectionTitle, columns: pick(cols.map(c => c.label)),
      rows: rows.map(r => ({ ...r, cells: pick(r.cells) })), summary: summary.map(s => ({ cells: pick(s.cells) })),
    }
    if (isUsefulPriceTable(table)) tables.push(table)
  }
  return tables
}

/** Pictures for a page's price-table rows: the picture printed on each row's line, right of its Sr. column. */
export function matchTableImages(tables: PriceTable[], boxes: number[][]): Map<PriceRow, number[]> {
  const out = new Map<PriceRow, number[]>()
  const pics = boxes.filter(b => b[2] - b[0] >= 12 && b[3] - b[1] >= 12 && b[2] - b[0] <= 260 && b[3] - b[1] <= 200)
  // closest picture / row pairs first, each used once, so a row with no picture of its own does not take its neighbour's
  const pairs: Array<{ r: PriceRow; pic: number[]; d: number }> = []
  for (const t of tables) for (const r of t.rows) {
    if (r.y == null) continue
    for (const b of pics) if (r.y >= b[1] - 10 && r.y <= b[3] + 10) pairs.push({ r, pic: b, d: Math.abs((b[1] + b[3]) / 2 - r.y) })
  }
  const used = new Set<number[]>()
  for (const p of pairs.sort((a, b) => a.d - b.d)) {
    if (out.has(p.r) || used.has(p.pic)) continue
    out.set(p.r, p.pic); used.add(p.pic)
  }
  return out
}

// ── Totals and line items from the quotation's own price tables ───────────────

const money = (s: string | undefined) => (s && /^[\d,.]+$/.test(s) ? Number(s.replace(/,/g, '')) : null)
/** the last money figure on a totals line (the Amount column), ignoring percentages */
const lineAmount = (cells: string[]) => [...cells].reverse().map(money).find(v => v != null) ?? null

/**
 * Totals of the quotation as printed, summed over its sections (Automation, Curtain, Smart Locks ...): Subtotal,
 * Installation & Setup and Quote Value. Null when it has no price tables.
 */
export function quotationTotals(matrix: AllocationMatrix | null | undefined): { subtotal: number; installation: number; total: number } | null {
  const tables = matrix?.priceTables
  if (!tables?.length) return null
  let subtotal = 0, installation = 0, total = 0
  for (const t of tables) {
    const find = (re: RegExp) => t.summary.find(s => s.cells.some(c => re.test(c)))
    const sub = find(/sub\s*total|^total$/i), inst = find(/installation/i), value = find(/quote\s*value|grand\s*total/i)
    const s = sub ? lineAmount(sub.cells) ?? 0 : t.rows.reduce((a, r) => a + (lineAmount(r.cells) ?? 0), 0)
    const i = inst ? lineAmount(inst.cells) ?? 0 : 0
    subtotal += s; installation += i
    total += value ? lineAmount(value.cells) ?? s + i : s + i
  }
  // The summary page's own total covers every division (incl. Lights, which has no price table of its own here) and GST,
  // so it wins over the sum of the tables we managed to read.
  if (matrix?.summaryTotal && matrix.summaryTotal > 0) total = matrix.summaryTotal
  return { subtotal, installation, total }
}

/** One line per quoted product, from the price tables: description, qty, rate after discount, amount. */
export function quotationLineItems(matrix: AllocationMatrix | null | undefined): Array<{ name: string; code: string; qty: number; unitPrice: number; amount: number }> {
  const out: Array<{ name: string; code: string; qty: number; unitPrice: number; amount: number }> = []
  for (const t of matrix?.priceTables || []) {
    const col = (re: RegExp) => t.columns.findIndex(c => re.test(c))
    const desc = [col(/item\s*desc|description/i), col(/specification/i)].find(i => i >= 0) ?? -1
    const code = col(/part\s*code/i), qty = col(/qty|quantity|nos/i), amount = col(/amount/i)
    const rates = t.columns.map((c, i) => (/rate|g\.?s\.?p/i.test(c) ? i : -1)).filter(i => i >= 0)
    const rate = rates[rates.length - 1] ?? -1
    for (const r of t.rows) {
      const q = money(r.cells[qty]) ?? 0, a = money(r.cells[amount]) ?? 0
      out.push({ name: desc >= 0 ? r.cells[desc] : r.cells.find(c => /[a-z]{3}/i.test(c)) || '', code: code >= 0 ? r.cells[code] : '', qty: q, unitPrice: money(r.cells[rate]) ?? (q ? a / q : 0), amount: a })
    }
  }
  return out
}
