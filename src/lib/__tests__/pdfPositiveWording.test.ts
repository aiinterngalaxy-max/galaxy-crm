import { describe, it, expect } from 'vitest'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import { buildWiringPlan, UNASSIGNED, type AllocationMatrix } from '../wiringPlan'
import { buildWiringPdf } from '../wiringMarkup'
import { placeLights } from '../lightPlacement'

// 9 Oct 2026 (Vinod Jain, a curtain-only quotation): the PDF said "Not room-wise", "Not placed - no layout with walls was
// read", "0 of 3" in red. The owner: never use negative words - if something is not in the quotation, leave it out.
const NEGATIVE = /\b(no|not|nothing|none|cannot|could not|unable|missing|without|never)\b/i

async function pdfText(m: AllocationMatrix, curtain = 0): Promise<string> {
  const plan = buildWiringPlan({ fileName: 'q.pdf', matrix: m, curtain, lock: 0, tv: {}, map: {} } as never, null)
  const lights = placeLights({ matrix: m, facts: null, plan, markers: [], imgW: 1500, imgH: 1060 })
  const blob = await buildWiringPdf({ marked: null, plan, matrix: m, customer: 'Test Client', hasLayout: false, lights })
  const doc = await (pdfjs as never as typeof import('pdfjs-dist')).getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise
  let out = ''
  for (let n = 1; n <= doc.numPages; n++) out += ((await (await doc.getPage(n)).getTextContent()).items as Array<{ str: string }>).map(i => i.str).join(' ') + '\n'
  return out
}

const curtainOnly: AllocationMatrix = {
  columns: [UNASSIGNED],
  rows: [{ sr: 3, name: 'Curtain Motor for Zigbee Setup Operational with Remote Control, Zigbee Curtain Panel, Finger Touch', total: 3, counts: [3] }],
  priceTables: [{
    title: 'Galaxy Curtain Setup',
    columns: ['Sr.', 'Description', 'Qty', 'Galaxy Selling Price', 'Disc. Offer', 'Rate After Discount', 'Amount (INR)'],
    rows: [{ sr: 3, cells: ['3', 'Curtain Motor for Zigbee Setup Operational with Remote Control, Zigbee Curtain Panel, Finger Touch', '3', '24,570', '35%', '15,971', '47,912'] }],
    summary: [{ cells: ['', 'Subtotal', '3', '', '', '', '47,912'] }, { cells: ['', 'Curtain Setup Quote Value', '', '', '', '', '52,703'] }],
  }],
}

const rooms: AllocationMatrix = {
  columns: ['Living', 'Bed 1', 'Master bed'],
  rows: [
    { sr: 4, name: '2M - 4 TOUCH', total: 5, counts: [1, 2, 2] },
    { sr: 9, name: 'IR', total: 3, counts: [1, 1, 1] },
    { sr: 12, name: 'Presence Sensors', total: 2, counts: [0, 1, 1] },
    { sr: 18, name: 'Single Socket - USB', total: 2, counts: [0, 1, 1] },
  ],
}

describe('the downloaded PDF never uses negative words', () => {
  it('a curtain-only quotation: no "Not room-wise", no lights table, no "not placed"', async () => {
    const text = await pdfText(curtainOnly)
    expect(text).toMatch(/Curtain Motor/)
    expect(text).not.toMatch(NEGATIVE)
    expect(text).not.toMatch(/\bLights\b/)
    expect(text).not.toMatch(/0 of 3/)
  })

  it('a quotation with rooms: bedrooms without a TV, no layout - nothing negative is printed', async () => {
    const text = await pdfText(rooms)
    expect(text).toMatch(/Master bed/)
    expect(text).not.toMatch(NEGATIVE)
  })
})
