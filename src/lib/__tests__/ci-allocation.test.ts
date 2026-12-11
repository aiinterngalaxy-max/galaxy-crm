import { describe, it, expect } from 'vitest'
import {
  ciAllocated, ciLeft, ciOverAllocated, ciRef, ciRefLines, cleanProducts,
  type CiInvoice, type ProductDraft, type ShipmentProduct,
} from '../../modules/accounts/shipments'

const invoice = (id: string, lines: [string, number][]): CiInvoice => ({
  id, fileName: `${id}.xlsx`, fileUrl: '', uploadedAt: 0, uploadedBy: '',
  lines: lines.map(([lineId, qty]) => ({ id: lineId, supplierText: `Supplier ${lineId}`, ourName: '', qty })),
})
// Both files number their lines the same way (ci-0-5), as the readers do.
const two = { invoices: [invoice('inv1', [['ci-0-5', 10], ['ci-0-6', 4]]), invoice('inv2', [['ci-0-5', 7]])] }
const product = (patch: Partial<ShipmentProduct>): ShipmentProduct => ({ forId: 'c1', name: 'Switch', qty: 1, ...patch })

describe('linking products to invoice lines', () => {
  it('keeps same-numbered lines of two invoices apart', () => {
    const refs = ciRefLines(two).map(l => l.ref)
    expect(refs).toEqual([ciRef('inv1', 'ci-0-5'), ciRef('inv1', 'ci-0-6'), ciRef('inv2', 'ci-0-5')])
    expect(new Set(refs).size).toBe(3)
    expect(ciRefLines({})).toEqual([])
  })

  it('adds up what is given out per invoice line, across customers and stock, ignoring unlinked rows', () => {
    const a = ciRef('inv1', 'ci-0-5')
    const taken = ciAllocated([product({ qty: 4, ciLineId: a }), product({ forId: 'stock', qty: 3, ciLineId: a }), product({ qty: 9 })])
    expect(taken.get(a)).toBe(7)
    expect(taken.size).toBe(1)
  })

  it('shows what is left, never below 0, without floating-point crumbs', () => {
    expect(ciLeft(10, 7)).toBe(3)
    expect(ciLeft(10, 12)).toBe(0)
    expect(ciLeft(0.3, 0.1 + 0.2)).toBe(0)
  })

  it('blocks giving out more than an invoice line has, naming it, but allows exactly all of it', () => {
    const lines = ciRefLines(two)
    const a = ciRef('inv1', 'ci-0-5')
    expect(ciOverAllocated([product({ qty: 10, ciLineId: a })], lines)).toBeUndefined()
    expect(ciOverAllocated([product({ qty: 6, ciLineId: a }), product({ forId: 'stock', qty: 5, ciLineId: a })], lines))
      .toBe('Supplier ci-0-5: 11 given out, but the invoice has only 10')
    expect(ciOverAllocated([product({ qty: 0.1 + 0.2, ciLineId: ciRef('inv2', 'ci-0-5') })], [{ ...lines[2], line: { ...lines[2].line, qty: 0.3 } }])).toBeUndefined()
    // A line given out in another invoice's key does not count against this one.
    expect(ciOverAllocated([product({ qty: 8, ciLineId: ciRef('inv2', 'ci-0-5') })], lines)).toBe('Supplier ci-0-5: 8 given out, but the invoice has only 7')
  })

  it('keeps the invoice link on a saved product only when there is one', () => {
    const draft = (patch: Partial<ProductDraft>): ProductDraft => ({ forId: 'c1', name: 'Switch', qty: '2', checked: true, ...patch })
    const { items } = cleanProducts([draft({ ciLineId: 'inv1:ci-0-5' }), draft({ name: 'Hub' })], ['c1'])
    expect(items).toEqual([
      { forId: 'c1', name: 'Switch', qty: 2, ciLineId: 'inv1:ci-0-5' },
      { forId: 'c1', name: 'Hub', qty: 2 },
    ])
  })
})
