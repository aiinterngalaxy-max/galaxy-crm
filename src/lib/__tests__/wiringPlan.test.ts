import { describe, it, expect } from 'vitest'
import { parseAllocationMatrix, buildWiringPlan, layoutFactsFromLabels, type TextItem, type LayoutFacts } from '../wiringPlan'

// positions copied from a real quotation page (room-allocation table: Living / Bed 1-3)
const T = (str: string, x: number, y: number, w = 6): TextItem => ({ str, x, y, w })
const page: TextItem[] = [
  T('Sr.', 34, 118, 11), T('Panel', 83, 118, 25), T('Module', 134, 118, 36), T('Touch', 177, 118, 27), T('Other', 219, 118, 27), T('Total', 282, 118, 22),
  T('Living', 320, 118, 29), T('Bed 1', 365, 118, 31), T('Bed 2', 412, 118, 28), T('Bed 3', 458, 118, 28),
  T('19', 287, 95, 11), T('7', 332, 95), T('4', 377, 95), T('4', 423, 95), T('4', 469, 95),
  T('1', 332, 140), T('1', 377, 140), T('1', 423, 140), T('1', 469, 140),
  T('2M 4 GANG', 76, 142, 38), T('4', 36, 143), T('2M', 144, 143, 15), T('4', 187, 143), T('4', 290, 143),
  T('1', 377, 161), T('1', 423, 161), T('1', 469, 161),
  T('4M 2 GANG', 76, 158, 38), T('+1 FAN + SOCKET', 67, 168, 56), T('9', 36, 164), T('4M', 144, 164, 15), T('2', 187, 164), T('FD+SKT', 215, 164, 33), T('3', 290, 164),
  T('1', 377, 181), T('1', 423, 181), T('1', 469, 181),
  T('4M 4GANG +', 74, 178, 44), T('SOCKET', 82, 188, 25), T('11', 33, 184, 11), T('4M', 144, 184, 15), T('4', 187, 184), T('SKT', 223, 184, 16), T('3', 290, 184),
  T('2', 332, 202), T('6M 8 GANG +', 73, 199, 44), T('SOCKET', 82, 208, 25), T('26', 33, 205, 11), T('6M', 144, 205, 15), T('8', 187, 205), T('SKT', 223, 205, 16), T('2', 290, 205),
  T('2', 332, 222), T('8M 7GANG + FAN +', 63, 219, 63), T('SOCKET', 82, 229, 25), T('30', 33, 225, 11), T('8M', 144, 225, 15), T('7', 187, 225), T('FD+SKT', 215, 225, 33), T('2', 290, 225),
  T('1', 332, 242), T('1', 377, 242), T('1', 423, 242), T('1', 469, 242),
  T('Wall /', 139, 241, 24), T('IR - RF', 82, 247, 26), T('Table', 141, 253, 21), T('44', 33, 247, 11), T('4', 290, 247),
  T('VDP', 87, 266, 15), T('49', 33, 267, 11), T('1', 290, 267), T('1', 332, 266),
  T('19', 287, 298, 11), T('7', 332, 298), T('4', 377, 298), T('4', 423, 298), T('4', 469, 298),
]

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
    expect(bed.devices.find(d => d.device.startsWith('4M 2'))!.placement).toMatch(/Left/)
    expect(bed.devices.find(d => d.device.startsWith('4M 4'))!.placement).toMatch(/Right/)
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
