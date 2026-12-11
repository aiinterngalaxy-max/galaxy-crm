import { describe, it, expect } from 'vitest'
import * as XLSX from 'xlsx'
import { parseCiFile, parseCiColumns, readCiGrid } from '../../modules/accounts/ciParse'

// Made-up invoices in the five layouts suppliers have sent so far. Names, quantities and layout
// follow the real files; supplier details, addresses and prices are invented or left out.
function book(sheets: Record<string, unknown[][]>): ArrayBuffer {
  const wb = XLSX.utils.book_new()
  for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name)
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
}

const texts = (r: Awaited<ReturnType<typeof parseCiFile>>, sheet = r.defaultSheet) => r.sheets[sheet].lines.map(l => [l.supplierText, l.qty])

describe('CI parsing', () => {
  it('reads Description / colour / QTY, skipping the TOTAL row and rows with no quantity', async () => {
    const r = await parseCiFile(book({ CI: [
      ['COMMERCIAL INVOICE'],
      ['Buyer', 'Some Buyer LLP', '', 'Seller', 'Some Seller Ltd'],
      ['Sr.No', 'HSN Code', 'Description', 'Picture', 'colour', 'QTY', 'Unit Price', 'Total'],
      [1, 85371090, '4T Aluminum alloy', '', 'black', 3, 9.9, 29.7],
      [2, 85371090, 'KNOB', '', 'gold color', 1, 5.5, 5.5],
      [3, 85371090, 'Sample, no qty', '', 'gold color', '', 5.5, ''],
      ['TOTAL', '', '', '', '', 4, '', 35.2],
    ] }))
    expect(texts(r)).toEqual([['4T Aluminum alloy – black', 3], ['KNOB – gold color', 1]])
  })

  it('keeps Chinese text as written and reads a Description-only layout without a colour column', async () => {
    const r = await parseCiFile(book({ CI: [
      ['Sr.No', 'HSN Code', 'Description', 'Picture', 'colour', 'QTY', 'Unit Price', 'Total'],
      [1, 85371090, 'ROSE GOLD 2M+2M', '', '', 10, 1.15, 11.5],
      [3, 85371090, 'SOCKET+C黑色带USBC插座-3个', '', '黑色NO,USB铝合金', 3, 4.99, 14.97],
      ['', '', '', '', '', 82, '', 260.38],
    ] }))
    expect(texts(r)).toEqual([['ROSE GOLD 2M+2M', 10], ['SOCKET+C黑色带USBC插座-3个 – 黑色NO,USB铝合金', 3]])
  })

  it('joins name, model and colour; uses the invoice sheet, not the carton-count packing list', async () => {
    const r = await parseCiFile(book({
      'Comm Inv': [
        ['Commercial Invoice'],
        ['No.', 'HSN', 'Model', 'Name', 'Colour', 'Unit Price', 'Quantity', 'Total'],
        [1, 8536500090, 'M6-N4BL(zigbee)', 'M6 intelligent 4-key switch (glass)', 'Glass: Golden brown *8, grey*3', 15.68, 11, 172.48],
        ['Express cost in china', '', '', '', '', '', '', 5.15],
        ['Total amount', '', '', '', '', '', '', 1392.7],
      ],
      'Pack list': [
        ['No.', 'HSN', 'Description', 'Material & Use', 'Carton Size (cm)', 'Qty.', 'Gross Weight', 'Net Weight'],
        [1, 8536500090, 'Smart Switches', 'Plastic+Glass', '31*27*13', 13, 3.1, 2.9],
      ],
    }))
    expect(r.sheets.map(s => s.name)).toEqual(['Comm Inv', 'Pack list'])
    expect(r.defaultSheet).toBe(0)
    expect(texts(r)).toEqual([['M6 intelligent 4-key switch (glass) – M6-N4BL(zigbee) – Glass: Golden brown *8, grey*3', 11]])
    // The other sheet is still there to switch to.
    expect(texts(r, 1)).toEqual([['Smart Switches', 13]])
  })

  it('uses the model as the name when there is no description, one row per colour, and ignores the amount total', async () => {
    const r = await parseCiFile(book({ invoice: [
      ['Commercial Invoice'],
      ['Sr.', 'Model No.', 'color', 'HSN CODE', 'Qty.', 'Unit Price\n(#USD#)', 'Amount\n(#USD#)'],
      [1, 'WALL SOCKET 86', 'white', 853669, 1, 11, 11],
      [2, 'WALL SOCKET 86', 'BLACK', 853669, 1, 11, 11],
      ['', '', '', '', '', '', 22],
    ] }))
    expect(texts(r)).toEqual([['WALL SOCKET 86 – white', 1], ['WALL SOCKET 86 – BLACK', 1]])
  })

  it('shows the packing list lines when the invoice is a single "Lighting switch" row, and drops its Total', async () => {
    const r = await parseCiFile(book({
      'Comm Inv': [
        ['Description of Goods', 'Material', 'Usage', 'HSN Code', 'Qty', 'Unit Value', 'Total Value'],
        ['Lighting switch', 'Plastic', '110-220V', 8537109090, 27, 15, 405],
        ['Total', '', '', '', 27, '', 405],
      ],
      'Packing list': [
        ['Invoice No', 20260724],
        ['Product Name', 'Model', 'HSN Code', 'QTY', 'L*W*H', 'N.W', 'G.W'],
        ['1 Gang Light Switch', '2MQ', 8537109090, 1, '36*27*21', 6.8, 7],
        ['4 Gang + 4 Gang', '4MQ', 8537109090, 1],
        ['Total', '', '', 27, '', 6.8, 7],
      ],
    }))
    expect(texts(r, 0)).toEqual([['Lighting switch', 27]])
    expect(texts(r, 1)).toEqual([['1 Gang Light Switch – 2MQ', 1], ['4 Gang + 4 Gang – 4MQ', 1]])
  })

  it('reports a sheet with no recognisable header, and the person can name the columns', async () => {
    const buf = book({ Sheet1: [
      ['Item', 'How many'],
      ['Widget A', 4],
      ['Widget B', '2'],
      ['Total', 6],
    ] })
    const r = await parseCiFile(buf)
    expect(r.sheets[0]).toMatchObject({ headerFound: false, lines: [] })
    const grid = await readCiGrid(buf, 0)
    expect(grid.columns).toBe(2)
    expect(grid.rows[0]).toEqual(['Item', 'How many'])
    expect((await parseCiColumns(buf, 0, 0, 1)).map(l => [l.supplierText, l.qty])).toEqual([['Widget A', 4], ['Widget B', 2]])
  })

  it('reads a CSV, and refuses a file that is not a spreadsheet', async () => {
    const csv = new TextEncoder().encode('Description,Qty\nSocket,5\nTotal,5\n')
    const r = await parseCiFile(csv.buffer as ArrayBuffer)
    expect(texts(r)).toEqual([['Socket', 5]])
    await expect(parseCiFile(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0xff]).buffer as ArrayBuffer)).resolves.toBeTruthy()
  })
})
