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
