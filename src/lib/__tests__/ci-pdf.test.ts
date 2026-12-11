import { describe, it, expect } from 'vitest'
import { readCiPdfPages, type PdfPage, type PdfText } from '../../modules/accounts/ciPdf'

// Made-up text laid out like an invoice exported from a spreadsheet to PDF: bilingual headings, "COLOR"
// split in two, one "QTY" heading over a quantity and a unit column, and tall rows whose cells are centred
// (the spec runs over several lines, the quantity sits in the middle). `y` runs down the page.
const t = (s: string, x: number, y: number, w = s.length * 5): PdfText => ({ s, x, y, w })

const headerBlock = (y: number): PdfText[] => [
  t('MODEL', 110, y, 35), t('PRODUCT NAME', 150, y, 62), t('SPEC.', 262, y, 30), t('HSN Code', 340, y, 40),
  t('COLO', 385, y - 4, 16), t('R', 391, y + 8, 6), t('QTY', 420, y, 20),
  t('产品目录编码', 100, y + 25, 60), t('产品名称/英文', 150, y + 25, 62), t('数量', 408, y + 25, 18), t('单位', 432, y + 25, 18),
]

/** One invoice row, vertically centred on `mid`. */
function row(mid: number, o: { model: string[]; name: string[]; colour: string; qty: string; spec?: string[] }): PdfText[] {
  const stack = (lines: string[], x: number) => lines.map((s, i) => t(s, x, mid + (i - (lines.length - 1) / 2) * 11))
  return [
    ...stack(o.model, 115), ...stack(o.name, 158), ...stack(o.spec ?? ['Voltage: AC220V', 'Load: 500W', 'Delay: 5s'], 232),
    t('85365000', 340, mid, 40), t(o.colour, 380, mid, 25), t(o.qty, 412, mid, 10), t('PCS', 432, mid, 16), t('US$5.30', 470, mid, 35),
  ]
}

const invoicePage = (): PdfPage => ({
  text: [
    t('COMMERCIAL INVOICE', 250, 150),
    ...headerBlock(180),
    ...row(260, { model: ['GD-X1'], name: ['24G Sensor', 'switch', '24G 存在式雷达', '感应开关'], colour: 'white', qty: '25' }),
    ...row(350, { model: ['GD-X2'], name: ['24G Sensor', 'switch', '24G 存在式雷达'], colour: 'white', qty: '25' }),
    ...row(440, { model: ['GD-X2', '（Tuya）'], name: ['24G Sensor', 'switch', '（Tuya）', '24G 存在式雷达'], colour: 'white', qty: '1' }),
    t('total', 420, 500), t('US$273.00', 470, 500),
    t('Remarks:', 60, 540), t('1. BRAND', 60, 555),
  ],
})

const packingPage = (): PdfPage => ({
  text: [
    t('PACKING LIST', 250, 100),
    t('NO.', 60, 150), t('Product ID', 100, 150), t('QTY', 400, 150),
    t('1', 60, 170), t('GD-X1', 100, 170), t('25', 400, 170),
  ],
})

describe('CI PDF reading', () => {
  it('rebuilds the rows from tall, centred cells and leaves the Chinese lines out', () => {
    const r = readCiPdfPages([invoicePage()])
    expect(r.headerFound).toBe(true)
    expect(r.lines.map(l => [l.supplierText, l.qty])).toEqual([
      ['24G Sensor switch – GD-X1 – white', 25],
      ['24G Sensor switch – GD-X2 – white', 25],
      ['24G Sensor switch (Tuya) – GD-X2 (Tuya) – white', 1],
    ])
  })

  it('does not take the price, the HSN code, the unit or the total as quantities', () => {
    const r = readCiPdfPages([invoicePage()])
    expect(r.lines).toHaveLength(3)
    expect(r.lines.reduce((n, l) => n + l.qty, 0)).toBe(51)
  })

  it('skips a packing list page and says so', () => {
    const r = readCiPdfPages([invoicePage(), packingPage()])
    expect(r.lines).toHaveLength(3)
    expect(r.note).toMatch(/packing list on page 2 was not read/)
    expect(readCiPdfPages([invoicePage()]).note).toBe('')
  })

  it('reads a packing list that comes first, and a table that carries on to a second page without a heading', () => {
    const next: PdfPage = { text: row(120, { model: ['GD-X9'], name: ['Dimmer'], colour: 'black', qty: '4' }) }
    const r = readCiPdfPages([packingPage(), invoicePage(), next])
    expect(r.note).toMatch(/page 1/)
    expect(r.lines.map(l => [l.supplierText, l.qty]).slice(-1)).toEqual([['Dimmer – GD-X9 – black', 4]])
    expect(r.lines).toHaveLength(4)
  })

  it('keeps text that is only Chinese', () => {
    const page = invoicePage()
    page.text = page.text.filter(x => !['white'].includes(x.s) || x.y !== 260)
    page.text.push(t('黑色', 380, 260, 20))
    expect(readCiPdfPages([page]).lines[0].supplierText).toBe('24G Sensor switch – GD-X1 – 黑色')
  })

  it('refuses a PDF with only a packing list, and reports no table when there is no Qty heading', () => {
    expect(() => readCiPdfPages([packingPage()])).toThrow(/only has a packing list/)
    const r = readCiPdfPages([{ text: [t('COMMERCIAL INVOICE', 250, 100), t('Some text', 60, 200)] }])
    expect(r).toMatchObject({ headerFound: false, lines: [] })
  })
})

describe('OCR words to a page', () => {
  it('scales pixel boxes back to page points and drops blanks', async () => {
    const { ocrWordsToPage } = await import('../../modules/accounts/ciPdf')
    const page = ocrWordsToPage([
      { text: 'Qty', bbox: { x0: 250, y0: 90, x1: 300, y1: 110 } },
      { text: '  ', bbox: { x0: 0, y0: 0, x1: 5, y1: 5 } },
    ], 2.5)
    expect(page.text).toEqual([{ s: 'Qty', x: 100, y: 44, w: 20 }])
  })
})

describe('quantity-and-unit fallback for OCR text', () => {
  it('finds a quantity before PCS and ignores numbers, prices and headings', async () => {
    const { readUnitAnchoredLines } = await import('../../modules/accounts/ciPdf')
    const row = (y: number, ...cells: string[]) => cells.map((s, i) => ({ s, x: 20 + i * 60, y, w: 40 }))
    const lines = readUnitAnchoredLines([{ text: [
      ...row(100, '1', 'GD-WB4', 'sensor', '85365000', '|white|', '25', '|', 'PCS', 'US$5.30'),
      ...row(160, 'Total', 'US$273.00'),
      ...row(200, '3', 'GD-WB11 (Tuya)', '85365000', 'white', '1', 'PC'),
    ] }])
    expect(lines.map(l => [l.supplierText, l.qty])).toEqual([
      ['GD-WB4 sensor white', 25],
      ['GD-WB11 (Tuya) white', 1],
    ])
  })
})
