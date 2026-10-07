import { describe, it, expect } from 'vitest'
import { parsePriceTables, type AllocationMatrix, type TextItem } from '../wiringPlan'
import { lightSpecs } from '../lightSpecs'
import items from './wiring/darrylLightingItems.json'
import deviceItems from './wiring/darrylDeviceItems.json'

/**
 * The lighting page of the Darryl Pinto (Airoli) quotation, as the PDF prints it: three lines under one Sr. (a 3in1 COB,
 * its Zigbee driver, a single COB), each with its own Qty, and room counts (Living / Passage / Dinning / Kitchen) at the
 * right of their cells, under the right half of the heading.
 */
describe('lighting page of a quotation', () => {
  const [table] = parsePriceTables(items as TextItem[])

  it('keeps every line as its own row, with its own qty, rate and amount', () => {
    expect(table.title).toBe('Lightings')
    expect(table.columns).toEqual(['Sr.', 'Images', 'Description', 'MODEL NO', 'Watt', 'Qty.', 'Rate', 'Amount (INR)', 'Living', 'Passage', 'Dinning', 'Kitchen'])
    expect(table.rows.map(r => [r.sr, r.cells[2], r.cells[5], r.cells[6], r.cells[7]])).toEqual([
      [2, 'COB LIGHT (3in1)', '14', '650', '9,100'],
      [null, 'Zigbee driver', '14', '890', '12,460'],
      [null, 'COB LIGHT (Single with driver)', '6', '575', '3,450'],
    ])
  })

  it('puts each room count under its own room', () => {
    const rooms = (i: number) => table.rows[i].cells.slice(8)
    expect(rooms(0)).toEqual(['8', '', '6', ''])
    expect(rooms(1)).toEqual(['8', '', '6', ''])
    expect(rooms(2)).toEqual(['2', '2', '', '2'])
  })

  it('reads the lights per room: the driver travels with its light, the counts add up to the Qty', () => {
    const matrix = { columns: ['Living'], rows: [], priceTables: [table] } as unknown as AllocationMatrix
    const { specs } = lightSpecs(matrix)
    expect(specs.map(s => [s.column, s.kind, s.count])).toEqual([
      ['Living', 'cob3', 8], ['Dinning', 'cob3', 6],
      ['Living', 'single', 2], ['Passage', 'single', 2], ['Kitchen', 'single', 2],
    ])
    expect(specs[0].item).toBe('COB LIGHT (3in1) EGL 901, 12W + Zigbee driver 12W')
    const sum = (kind: string) => specs.filter(s => s.kind === kind).reduce((a, s) => a + s.count, 0)
    expect([sum('cob3'), sum('single')]).toEqual([14, 6])
  })
})

/** The device page of the same quotation: the 8M 10-gang panel under its part code has a Qty but no Sr. of its own. */
describe('device page of a quotation', () => {
  it('keeps a row that has no Sr. as its own row (it is not folded into the next one)', () => {
    const [table] = parsePriceTables(deviceItems as TextItem[])
    expect(table.rows.map(r => [r.sr, r.cells[2], r.cells[5], r.cells[9]])).toEqual([
      [11, '4M 4GANG + SOCKET', '1', '11,138'],
      [null, '8M 10 GANG + SOCKET', '2', '33,780'],
      [41, '32A RELAY', '1', '4,171'],
      [43, 'IR Controller', '1', '3,572'],
      [48, 'Zigbee Hub', '1', '4,883'],
    ])
  })
})
