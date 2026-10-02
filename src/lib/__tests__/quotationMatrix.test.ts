import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import { readQuotationMatrix, imageBoxes, matchRowImages } from '../planImport'
import { UNASSIGNED, parsePriceTables, quotationTotals, quotationLineItems } from '../wiringPlan'

/** Every real quotation in fixtures/ must be readable by the CRM's "Upload quotation" — none may be rejected. */
const dir = path.join(__dirname, 'fixtures')
/** The fixtures are real customers' quotations, kept out of git (see .gitignore), so CI has none: skip there. */
const describeIfFixtures = fs.existsSync(dir) ? describe : describe.skip
const read = (f: string) => readQuotationMatrix(new Blob([fs.readFileSync(path.join(dir, f))]), pdfjs as never)

describeIfFixtures('readQuotationMatrix on real quotations', () => {
  it('reads a room table whose total column is called "Qty" (Harsh Shah)', async () => {
    const { matrix } = await read('harsh_shah.pdf')
    expect(matrix!.columns).toEqual(['Living', 'Master Bed', 'Bedroom 2', 'Passage', 'Toilet'])
    expect(matrix!.rows.find(r => /presence/i.test(r.name))!.counts).toEqual([0, 0, 0, 0, 2])
  })

  it('keeps quantities with no room filled in, as the "Not room-wise" group (Abhay)', async () => {
    const { matrix } = await read('abhay.pdf')
    expect(matrix!.columns[matrix!.columns.length - 1]).toBe(UNASSIGNED)
    expect(matrix!.rows.find(r => /4 key/i.test(r.name))!.counts.slice(-1)[0]).toBe(4)
  })

  it('reads a single-product quote with no room table (door lock)', async () => {
    const { matrix } = await read('shivam_doorlock.pdf')
    expect(matrix!.columns).toEqual([UNASSIGNED])
    expect(matrix!.rows.map(r => [r.name, r.counts[0]])).toEqual([[expect.stringMatching(/MAIN DOOR LOCK/), 1]])
  })

  it('accepts every quotation in the fixtures', async () => {
    for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.pdf'))) {
      const { matrix } = await read(f)
      expect(matrix, f).not.toBeNull()
    }
  }, 120000)
})

describeIfFixtures('product pictures from the price list', () => {
  /** Sr. number -> picture box on each page, as readQuotationMatrix matches them (cropping itself needs a browser) */
  async function pictures(f: string, srs: number[]) {
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(path.join(dir, f))) }).promise
    const found = new Map<number, number[]>()
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n)
      const vp = page.getViewport({ scale: 1 })
      const c = await page.getTextContent()
      const items = (c.items as Array<{ str: string; transform: number[]; width: number }>).filter(i => i.str?.trim())
        .map(i => { const [x, y] = vp.convertToViewportPoint(i.transform[4], i.transform[5]); return { str: i.str, x, y, w: i.width } })
      const ol = await page.getOperatorList()
      const boxes = imageBoxes(ol.fnArray, ol.argsArray, pdfjs.OPS as unknown as Record<string, number>, pdfjs.Util.transform as never, vp.transform as number[])
      const want = new Set(srs.filter(s => !found.has(s)))
      for (const [sr, b] of matchRowImages(items, boxes, want)) found.set(sr, b)
    }
    return found
  }

  it('gives each quoted row the picture printed on its own line (Harsh Shah: 6, 13, 19)', async () => {
    const found = await pictures('harsh_shah.pdf', [6, 13, 19])
    expect([...found.keys()].sort((a, b) => a - b)).toEqual([6, 13, 19])
    // each picture sits on its own row: top to bottom in Sr. order
    expect(found.get(6)![1]).toBeLessThan(found.get(13)![1])
    expect(found.get(13)![1]).toBeLessThan(found.get(19)![1])
  })

  it('gives no picture to a row the quotation shows none for, and never the letterhead', async () => {
    const found = await pictures('harsh_shah.pdf', [1, 2, 3])
    expect(found.size).toBe(0)
  })
})

describeIfFixtures('the quotation price table shown in the CRM', () => {
  it('reads Harsh Shah\'s table as printed: columns, rows and totals', async () => {
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(path.join(dir, 'harsh_shah.pdf'))) }).promise
    const page = await pdf.getPage(2)
    const vp = page.getViewport({ scale: 1 })
    const c = await page.getTextContent()
    const items = (c.items as Array<{ str: string; transform: number[]; width: number }>).filter(i => i.str?.trim())
      .map(i => { const [x, y] = vp.convertToViewportPoint(i.transform[4], i.transform[5]); return { str: i.str, x, y, w: i.width } })
    const [t] = parsePriceTables(items)
    expect(t.title).toBe('Galaxy Elysia Automation Setup')
    expect(t.columns).toEqual(['Sr.', 'Product Image', 'Colors', 'Item Description', 'Qty', 'Rate', 'Disc. Offer', 'Rate', 'Amount (INR)'])
    expect(t.rows.map(r => [r.sr, r.cells[3], r.cells[4], r.cells[5], r.cells[6], r.cells[7], r.cells[8]])).toEqual([
      [6, 'Zero fire 4 key switches', '9', '10,400', '35%', '6,760', '60,840'],
      [13, 'Presence Sensor', '2', '3,950', '35%', '2,568', '5,136'],
      [19, 'HUB for controlling All devices', '3', '7,750', '35%', '5,038', '15,114'],
    ])
    expect(t.rows[0].cells[2]).toBe('Black / White / Grey / Gold')
    const line = (label: RegExp) => t.summary.map(s => s.cells).find(s => s.some(c => label.test(c)))!
    expect(line(/subtotal/i)).toEqual(expect.arrayContaining(['14', '81,090']))
    expect(line(/installation/i)).toEqual(expect.arrayContaining(['15%', '12,164']))
    expect(line(/quote value/i)).toEqual(expect.arrayContaining(['93,254']))
  })
})

describeIfFixtures('totals saved for a quote made from an uploaded quotation', () => {
  it('reads Harsh Shah\'s Subtotal, Installation and Quote Value, and one line per product', async () => {
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(path.join(dir, 'harsh_shah.pdf'))) }).promise
    const page = await pdf.getPage(2)
    const vp = page.getViewport({ scale: 1 })
    const c = await page.getTextContent()
    const items = (c.items as Array<{ str: string; transform: number[]; width: number }>).filter(i => i.str?.trim())
      .map(i => { const [x, y] = vp.convertToViewportPoint(i.transform[4], i.transform[5]); return { str: i.str, x, y, w: i.width } })
    const matrix = { columns: [], rows: [], priceTables: parsePriceTables(items) }
    expect(quotationTotals(matrix)).toEqual({ subtotal: 81090, installation: 12164, total: 93254 })
    expect(quotationLineItems(matrix)).toEqual([
      { name: 'Zero fire 4 key switches', code: '', qty: 9, unitPrice: 6760, amount: 60840 },
      { name: 'Presence Sensor', code: '', qty: 2, unitPrice: 2568, amount: 5136 },
      { name: 'HUB for controlling All devices', code: '', qty: 3, unitPrice: 5038, amount: 15114 },
    ])
  })
})
