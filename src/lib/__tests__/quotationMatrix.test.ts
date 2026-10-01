import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import { readQuotationMatrix } from '../planImport'
import { UNASSIGNED } from '../wiringPlan'

/** Every real quotation in fixtures/ must be readable by the CRM's "Upload quotation" — none may be rejected. */
const dir = path.join(__dirname, 'fixtures')
const read = (f: string) => readQuotationMatrix(new Blob([fs.readFileSync(path.join(dir, f))]), pdfjs as never)

describe('readQuotationMatrix on real quotations', () => {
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
