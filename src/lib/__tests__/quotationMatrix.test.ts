import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import { readQuotationMatrix, imageBoxes, matchRowImages } from '../planImport'
import { UNASSIGNED, parsePriceTables, quotationTotals, quotationLineItems, withMatrixRooms } from '../wiringPlan'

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

// 8 Oct 2026 (Rupesh Bende): a "Sr. | Product | Description | Image | Qty | Galaxy Selling Price | Disc. | Rate | Amount |
// Entry Living Dining Bed 1 | Master bed" quotation. Its price headings were read as rooms, the room headings that print
// as ONE cell ("Entry Living Dining Bed 1") were merged, and a product's description ran into its neighbour's row.
describeIfFixtures('a quotation with a Description column and room columns after Amount (Rupesh Bende)', () => {
  it('reads every room as its own column and every product room by room, in order', async () => {
    const { matrix } = await read('rupesh_bende.pdf')
    expect(matrix!.columns).toEqual(['Entry', 'Living', 'Dining', 'Bed 1', 'Master bed', UNASSIGNED])
    expect(matrix!.rows.map(r => [r.sr, r.name, r.total, r.counts])).toEqual([
      [4, '2M - 4 TOUCH', 6, [0, 1, 1, 2, 2, 0]],
      [9, 'IR', 3, [0, 1, 0, 1, 1, 0]],
      [12, 'Presence Sensors', 2, [0, 0, 0, 1, 1, 0]],
      [16, 'HUB', 2, [0, 0, 0, 1, 1, 0]],
      [18, 'Single Socket - USB', 1, [0, 0, 0, 0, 1, 0]],
      [19, 'Cob Driver', 12, [0, 0, 0, 0, 0, 12]],
      [24, 'T1E-TPP01-Z (Built-in Gateway & Alexa) - 4"LCD', 1, [0, 0, 0, 0, 0, 1]],
      [47, 'Fiber Optic Lights', 1, [0, 0, 0, 0, 0, 1]],
    ])
  })

  it('keeps each description with its own row, and does not mistake "TOTAL NUMBER OF POINTS" for the totals line', async () => {
    const { matrix } = await read('rupesh_bende.pdf')
    const t = matrix!.priceTables![0]
    expect(t.columns).toEqual(['Sr.', 'Product', 'Description', 'Image', 'Qty', 'Galaxy Selling Price', 'Disc. Offer', 'Rate After Discount', 'Amount (INR)', 'Living', 'Dining', 'Bed 1', 'Master bed'])
    const row = (sr: number) => t.rows.find(r => r.sr === sr)!
    expect(row(19).cells[2]).toBe('Cob Driver')
    expect(row(24).cells[2]).toMatch(/^T1E - Smart Central Control Panel/)
    expect(row(24).cells[2]).not.toMatch(/FIBER/)
    expect(row(47).cells[2]).toMatch(/^FIBER OPTIC LIGHTS/)
    expect(row(47).cells.slice(4, 9)).toEqual(['1', '98,500', '50%', '49,250', '49,250'])
    expect(row(4).cells.slice(9)).toEqual(['1', '1', '2', '2'])
  })
})

describeIfFixtures('the Terms & Conditions page of an uploaded quotation (Rupesh Bende)', () => {
  it('is read section by section with every point whole and in order', async () => {
    const { matrix } = await read('rupesh_bende.pdf')
    const t = matrix!.terms!
    expect(t.map(s => [s.title, s.items.length])).toEqual([
      ['Financials', 7],
      ['Scope of Works by Galaxy Home Automation', 10],
      ['Scope of Works by Clients', 5],
      ['Standard Project Schedule', 4],
    ])
    expect(t[0].items[0]).toBe('GST @ 18% will be charged extra, as applicable.')
    expect(t[0].items[2]).toBe('Payment : 15% Advance on Confirmation of Order, 75% Against Proforma Invoice (as Material Ready), Balance against Delivery.')
    expect(t[1].items[4]).toMatch(/^Alexa, Google Home .* successfully set up\.$/)
  })
})

describeIfFixtures('the price table as shown on screen (room headings printed as one cell)', () => {
  it('shows one clean column per room that holds something, with each count in its own cell (Rupesh Bende)', async () => {
    const { matrix } = await read('rupesh_bende.pdf')
    const t = withMatrixRooms(matrix!.priceTables![0], matrix!)
    expect(t.columns.slice(9)).toEqual(['Living', 'Dining', 'Bed 1', 'Master bed'])
    expect(t.rows[0].cells.slice(9)).toEqual(['1', '1', '2', '2'])
    expect(t.rows[1].cells.slice(9)).toEqual(['1', '', '1', '1'])
  })
})

// 8 Oct 2026 (Sanjay, Pune): GROUND FLR / FIRST FLOOR bands over the rooms, a per-room totals row, headings that print merged
// ("Entry Living Dining", "Bed 1 Bed 2") or wrapped ("Family" / "1"). The output must read exactly like the quotation.
describeIfFixtures('a quotation with floors (Sanjay)', () => {
  it('reads each room by its own name, the floors over them, and every count in its own room', async () => {
    const { matrix } = await read('sanjay_floors.pdf')
    expect(matrix!.columns).toEqual(['Entry', 'Living', 'Dining', 'Pooja', 'Bed 1', 'Bed 2', 'Family 1', 'Passage', 'Family 2', 'Master', 'Master W-W', 'Bed 3', 'Comman Area'])
    expect(matrix!.floors).toEqual([{ label: 'GROUND FLR', columns: 6 }, { label: 'FIRST FLOOR', columns: 7 }])
    const counts = (sr: number) => matrix!.rows.find(r => r.sr === sr)!.counts
    expect(counts(4)).toEqual([1, 2, 1, 1, 3, 3, 1, 1, 1, 5, 2, 4, 0])
    expect(counts(10)).toEqual([0, 1, 0, 0, 1, 1, 1, 0, 1, 1, 0, 1, 0])
    expect(counts(18)).toEqual([0, 0, 0, 0, 2, 2, 0, 0, 0, 2, 2, 2, 0])
    expect(counts(14)).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    // the room totals the quotation prints above the headings
    const totals = matrix!.columns.map((_, i) => matrix!.rows.reduce((a, r) => a + r.counts[i], 0))
    expect(totals).toEqual([2, 5, 4, 1, 8, 8, 4, 1, 4, 9, 5, 9, 0])
  })

  it('shows the same floors and rooms in the on-screen quotation table', async () => {
    const { matrix } = await read('sanjay_floors.pdf')
    const t = withMatrixRooms(matrix!.priceTables![0], matrix!)
    expect(t.floorBands).toEqual([{ label: 'GROUND FLR', span: 6 }, { label: 'FIRST FLOOR', span: 6 }]) // Comman Area holds nothing
    expect(t.columns.slice(9)).toEqual(['Entry', 'Living', 'Dining', 'Pooja', 'Bed 1', 'Bed 2', 'Family 1', 'Passage', 'Family 2', 'Master', 'Master W-W', 'Bed 3'])
    expect(t.rows[0].cells.slice(9)).toEqual(['1', '2', '1', '1', '3', '3', '1', '1', '1', '5', '2', '4'])
  })
})
