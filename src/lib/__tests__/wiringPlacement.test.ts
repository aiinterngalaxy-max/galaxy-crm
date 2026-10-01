import { describe, it, expect } from 'vitest'
import fs from 'fs'
import { parseAllocationMatrix, buildWiringPlan, type LayoutFacts } from '../wiringPlan'
import { computeMarkers } from '../wiringMarkup'
import { page } from './wiring/vishalMatrix'
import facts from './wiring/vishalLayout.json'

/**
 * Where the reference marked layout (placed by hand, Vishal Shah) has every badge, as [column, badge, x, y] of the badge's
 * text in the 1500 px layout frame. The automatic placement is scored against these.
 */
const TRUTH: Array<[string, string, number, number]> = [
  ['Bed 1', '11', 544.1, 172.3], ['Bed 1', '44', 562.2, 205.6], ['Bed 1', '9', 547.1, 319.7], ['Bed 1', '4', 731.5, 349.1],
  ['Bed 2', '11', 865.2, 175.3], ['Bed 2', '9', 868.2, 306.8], ['Bed 2', '44', 886.4, 328.0], ['Bed 2', '4', 875.0, 349.1],
  ['Bed 3', '44', 1033.7, 470.0], ['Bed 3', '4', 950.6, 498.7], ['Bed 3', '11', 947.6, 598.5], ['Bed 3', '9', 1147.1, 598.5],
  ['Living', '26', 237.3, 249.4], ['Living', '30', 237.3, 386.9], ['Living', '26', 237.3, 522.9], ['Living', '30', 723.9, 569.8],
  // Living '4' was hand-placed at the main entry (240.3, 778.3); on 2026-10-01 the user asked for the main-door switch to
  // be where you step into the living room from the main door instead, which on this plan is its bottom-left opening
  ['Living', 'CM', 307.6, 220.7], ['Living', '44', 477.6, 365.8], ['Living', '4', 243.3, 606.0],
  ['main', '49', 259.9, 801.0], ['main', 'DL', 237.3, 826.7],
]

function score() {
  const matrix = parseAllocationMatrix(page)!
  const f = facts as unknown as LayoutFacts
  const plan = buildWiringPlan({ fileName: 'q.pdf', matrix, curtain: 1, lock: 1, tv: {}, map: {} }, f)
  const markers = computeMarkers(plan, f, matrix, 1500, 1060)
  const free = [...markers]
  const rows = TRUTH.map(([col, badge, tx, ty]) => {
    // the badge's top-left is a few px up-left of its text
    const gx = tx - 6, gy = ty - 3.5
    const cand = free.map((m, i) => ({ m, i })).filter(({ m }) => m.key.split('|')[0] === col && m.badge === badge)
      .sort((a, b) => Math.hypot(a.m.x - gx, a.m.y - gy) - Math.hypot(b.m.x - gx, b.m.y - gy))[0]
    if (!cand) return { col, badge, err: Infinity, dx: 0, dy: 0 }
    free.splice(cand.i, 1)
    return { col, badge, err: Math.hypot(cand.m.x - gx, cand.m.y - gy), dx: Math.round(cand.m.x - gx), dy: Math.round(cand.m.y - gy) }
  })
  return { rows, markers, extra: free }
}

describe('placement vs the hand-placed reference', () => {
  it('matches the reference badge by badge', () => {
    const { rows, markers, extra } = score()
    // PLACEMENT_REPORT=<file> dumps the per-badge errors, for tuning the constants in wiringMarkup.PLACE
    if (process.env.PLACEMENT_REPORT) fs.writeFileSync(process.env.PLACEMENT_REPORT, JSON.stringify({ rows, count: markers.length, extra: extra.map(e => [e.key, e.badge]) }, null, 1))
    // exactly the quotation's items: 19 modules (incl. VDP), the curtain motor and the lock — nothing added
    expect(markers).toHaveLength(21)
    expect(extra).toHaveLength(0)
    const mean = rows.reduce((a, r) => a + r.err, 0) / rows.length
    expect(mean).toBeLessThan(30)
    expect(Math.max(...rows.map(r => r.err))).toBeLessThan(120)
  })
})
