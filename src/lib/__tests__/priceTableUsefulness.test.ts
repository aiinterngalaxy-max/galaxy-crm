import { describe, it, expect } from 'vitest'
import { isUsefulPriceTable, type PriceTable } from '../wiringPlan'

const row = (cells: string[]) => ({ sr: null, cells })

describe('isUsefulPriceTable', () => {
  // 8 Oct 2026: the table below (price figures printed inside its heading band, dashes on every row) was fetched
  // from a quotation and printed in the device placement PDF. The owner: "this is of no use, do not fetch it".
  it('drops a box of totals printed in a heading band (figures in the column headings)', () => {
    const t: PriceTable = {
      columns: ['Galaxy Selling Price - 10,400-', 'Disc. Offer 35% -', 'Rate After Discount 6,760- -', 'Amount (INR) 40,560-'],
      rows: [row(['-', '-', '-', '-']), row(['-', '-', '-', '-']), row(['', '', '', '']), row(['-', '-', '-', '-']), row(['', '', '', '']), row(['-', '-', '825', '-'])],
      summary: [],
    }
    expect(isUsefulPriceTable(t)).toBe(false)
  })

  it('drops a table with nothing priced in its Amount column', () => {
    const t: PriceTable = {
      columns: ['Sr.', 'Item Description', 'Qty', 'Rate', 'Amount (INR)'],
      rows: [row(['1', 'Touch panel', '2', '-', '-']), row(['2', 'Sensor', '1', '', ''])],
      summary: [],
    }
    expect(isUsefulPriceTable(t)).toBe(false)
  })

  it('keeps a normal price table', () => {
    const t: PriceTable = {
      columns: ['Sr.', 'Item Description', 'Qty', 'G.S.P.', 'Disc. Offer', 'Rate After Discount', 'Amount (INR)'],
      rows: [row(['4', '2M 4 GANG', '4', '8,510', '45%', '4,681', '18,724']), row(['9', '4M 2 GANG', '3', '17,640', '45%', '9,702', '29,106'])],
      summary: [{ cells: ['', 'Subtotal', '', '', '', '', '47,830'] }],
    }
    expect(isUsefulPriceTable(t)).toBe(true)
  })
})

import { splitMergedRoomHeadings } from '../wiringPlan'

describe('splitMergedRoomHeadings', () => {
  // Rupesh Bende's quotation: "Entry Living Dining Bed 1" is ONE printed cell over four columns, "Master bed" the fifth;
  // the counts sit at x = 471.5, 491.5, 511.5, 533.5 (Entry has no count on any row)
  it('gives each room its own column, an empty Entry column included', () => {
    const out = splitMergedRoomHeadings([{ str: 'Entry Living Dining Bed 1', c: 486 }, { str: 'Master bed', c: 534 }], [471.5, 491.5, 511.5, 511.5, 533.5, 532])
    expect(out!.map(h => h.str)).toEqual(['Entry', 'Living', 'Dining', 'Bed 1', 'Master bed'])
    expect(out!.map(h => Math.round(h.c))).toEqual([453, 472, 492, 512, 533])
  })

  it('leaves headings that are already one room each alone', () => {
    expect(splitMergedRoomHeadings([{ str: 'Living', c: 100 }, { str: 'Master bed', c: 130 }], [100, 130])).toBeNull()
  })
})

describe('splitMergedRoomHeadings with one heading over every room', () => {
  // an Elysia quotation whose whole room band prints as ONE cell: "Entry Living Dining Bed 1 Bed 2 Bed 3"
  it('gives Entry, Living, Dining, Bed 1, Bed 2 and Bed 3 a column each', () => {
    const out = splitMergedRoomHeadings([{ str: 'Entry Living Dining Bed 1 Bed 2 Bed 3', c: 610 }], [580, 600, 620, 640, 660, 600, 620])
    expect(out!.map(h => h.str)).toEqual(['Entry', 'Living', 'Dining', 'Bed 1', 'Bed 2', 'Bed 3'])
    expect(out!.map(h => Math.round(h.c))).toEqual([560, 580, 600, 620, 640, 660])
  })
})
