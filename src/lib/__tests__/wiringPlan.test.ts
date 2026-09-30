import { computeMarkers } from '../wiringMarkup'
import { describe, it, expect } from 'vitest'
import { parseAllocationMatrix, buildWiringPlan, layoutFactsFromLabels, type LayoutFacts } from '../wiringPlan'

import { page, T } from './wiring/vishalMatrix'

describe('parseAllocationMatrix', () => {
  it('reads the room columns and per-room counts of every module row', () => {
    const m = parseAllocationMatrix(page)!
    expect(m.columns).toEqual(['Living', 'Bed 1', 'Bed 2', 'Bed 3'])
    expect(m.rows.map(r => r.name)).toEqual([
      '2M 4 GANG', '4M 2 GANG +1 FAN + SOCKET', '4M 4GANG + SOCKET', '6M 8 GANG + SOCKET', '8M 7GANG + FAN + SOCKET', 'IR - RF Wall / Table', 'VDP',
    ])
    expect(m.rows.map(r => r.counts)).toEqual([[1, 1, 1, 1], [0, 1, 1, 1], [0, 1, 1, 1], [2, 0, 0, 0], [2, 0, 0, 0], [1, 1, 1, 1], [1, 0, 0, 0]])
    expect(m.rows.every(r => r.total === r.counts.reduce((a, b) => a + b, 0))).toBe(true)
  })
  it('returns null for a page without the table', () => {
    expect(parseAllocationMatrix([T('Terms & Conditions', 10, 10, 80)])).toBeNull()
  })
})

describe('buildWiringPlan', () => {
  const matrix = parseAllocationMatrix(page)!
  const inputs = { fileName: 'q.pdf', matrix, curtain: 1, lock: 1, tv: {}, map: {} }

  it('applies the placement rules without a layout', () => {
    const plan = buildWiringPlan(inputs, null)
    expect(plan.entrance.map(e => e.device)).toEqual(['Video Door Phone', 'Main Door Smart Lock'])
    const bed = plan.rooms[1]
    expect(bed.devices.find(d => d.device.startsWith('2M'))!.placement).toMatch(/entrance/)
    // the panel without a fan is the first side of the bed, the fan one the second
    expect(bed.devices.find(d => d.device.startsWith('4M 4'))!.placement).toMatch(/Left/)
    expect(bed.devices.find(d => d.device.startsWith('4M 2'))!.placement).toMatch(/Right/)
    // no TV known for a bedroom -> IR beside the bed
    expect(bed.devices.find(d => /IR/.test(d.device))!.placement).toMatch(/Beside the bed/)
    const living = plan.rooms[0]
    expect(living.devices.find(d => d.device.startsWith('6M'))).toMatchObject({ qty: 2, placement: expect.stringMatching(/sofa/) })
    expect(living.devices.find(d => /IR/.test(d.device))!.placement).toMatch(/under the TV/)
    expect(plan.warnings).toEqual([])
  })

  it('puts the IR under the TV only in rooms the layout marks a TV point for', () => {
    const facts: LayoutFacts = {
      rooms: [
        { id: 'l', name: 'Living Room', type: 'living', x: 100, y: 500 },
        { id: 'm', name: 'Master Bedroom', type: 'bedroom', x: 500, y: 100 },
        { id: 'k', name: 'Kids Bedroom', type: 'bedroom', x: 800, y: 100 },
        { id: 'p', name: "Parent's Bedroom", type: 'bedroom', x: 800, y: 400 },
      ],
      tvPoints: [{ x: 780, y: 420 }],
      mainEntry: null,
    }
    const plan = buildWiringPlan(inputs, facts)
    const ir = (i: number) => plan.rooms[i].devices.find(d => /IR/.test(d.device))!.placement
    expect(plan.rooms.map(r => r.name)).toEqual(['Living Room · Living', 'Master Bedroom · Bed 1', 'Kids Bedroom · Bed 2', "Parent's Bedroom · Bed 3"])
    expect(ir(3)).toMatch(/under the TV/)
    expect(ir(1)).toMatch(/Beside the bed/)
    // the user can override the detected TV
    const overridden = buildWiringPlan({ ...inputs, tv: { 'Bed 1': true } }, facts)
    expect(overridden.rooms[1].devices.find(d => /IR/.test(d.device))!.placement).toMatch(/under the TV/)
  })
})

describe('layoutFactsFromLabels', () => {
  it('finds rooms, TV marks and the main entry, and ignores the legend entry', () => {
    const facts = layoutFactsFromLabels([
      { text: 'LEGEND', x: 1200, y: 600 }, { text: 'TV LED POINT', x: 1200, y: 800 },
      { text: 'LIVING ROOM', x: 300, y: 400 }, { text: 'MASTER BEDROOM', x: 700, y: 300 },
      { text: 'TV LED POINT', x: 400, y: 300 }, { text: 'MAIN ENTRY', x: 200, y: 900 },
    ], 1500)
    expect(facts.rooms.map(r => r.type)).toEqual(['living', 'bedroom'])
    expect(facts.tvPoints).toEqual([{ x: 400, y: 300 }])
    expect(facts.mainEntry).toEqual({ x: 200, y: 900 })
  })
})

describe('computeMarkers without readable room names', () => {
  const matrix = parseAllocationMatrix(page)!
  const plan = buildWiringPlan({ fileName: 'q.pdf', matrix, curtain: 1, lock: 1, tv: {}, map: {} }, null)
  const quoted = plan.rooms.reduce((n, r) => n + r.devices.reduce((a, d) => a + d.qty, 0), 0) + plan.entrance.reduce((a, d) => a + d.qty, 0)

  it('still gives every quoted device a badge on the layout, lined up on its edge', () => {
    const markers = computeMarkers(plan, { rooms: [], tvPoints: [], mainEntry: null }, matrix, 1600, 1100)
    expect(markers).toHaveLength(quoted)
    expect(new Set(markers.map(m => m.key)).size).toBe(quoted)
    expect(markers.every(m => m.x >= 0 && m.x < 1600 && m.y >= 0 && m.y < 1100)).toBe(true)
    expect(markers.some(m => m.label.startsWith('Main door:'))).toBe(true)
  })
})
