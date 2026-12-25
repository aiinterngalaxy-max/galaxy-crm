import { describe, it, expect } from 'vitest'
import { computeStatus, dispatchPatch, returnPatch } from '../dispatch'
import {
  challanNumber, cleanLine, groupByOrderLine, lineProblem, linesFromOrder, overOrder, printDate, qtyLabel, totalQty,
  canEditChallans, canIssueChallans, challanSearchFields, challanSource, filterClients, stepQty, type Challan, type ChallanLine,
} from '../../modules/accounts/challan'
import { renderChallanHtml } from '../../modules/accounts/challanPrint'
import { printableHtml } from '../../modules/accounts/printChallan'
import type { OrderLine } from '../../modules/accounts/shipments'

const order = (o: Partial<OrderLine> & { orderItemId: string }): OrderLine =>
  ({ projectId: 'p1', projectTitle: 'Villa', name: 'Item', ordered: 10, delivered: 0, ...o })
const line = (o: Partial<ChallanLine>): ChallanLine => ({ key: 'k', name: 'Item', qty: 1, unit: 'Nos', ...o })

describe('dispatch maths (shared with Materials & Delivery)', () => {
  it('dispatching within the order just raises delivered', () => {
    expect(dispatchPatch({ orderedQty: 10 }, 4)).toEqual({ deliveredQty: 4, orderedQty: 10, addedQty: 0 })
  })
  it('dispatching beyond the order records the extra and grows ordered', () => {
    expect(dispatchPatch({ orderedQty: 10 }, 12)).toEqual({ deliveredQty: 12, orderedQty: 12, addedQty: 2 })
  })
  it('a return first removes the extra, then lowers delivered', () => {
    expect(returnPatch({ orderedQty: 12, deliveredQty: 12, addedQty: 2 }, 1)).toEqual({ deliveredQty: 11, addedQty: 1, orderedQty: 11 })
    expect(returnPatch({ orderedQty: 10, deliveredQty: 4, addedQty: 0 }, 4)).toEqual({ deliveredQty: 0, addedQty: 0, orderedQty: 10 })
  })
  it('issue then cancel is a no-op on the order line', () => {
    const before = { orderedQty: 10, deliveredQty: 3, addedQty: 0 }
    const issued = { ...before, ...dispatchPatch(before, 3 + 12) }
    expect({ ...issued, ...returnPatch(issued, 12) }).toEqual(before)
  })
  it('stock status thresholds', () => {
    expect(computeStatus(0, 5)).toBe('out_of_stock')
    expect(computeStatus(5, 5)).toBe('low_stock')
    expect(computeStatus(6, 5)).toBe('in_stock')
  })
})

describe('challan lines', () => {
  it('loads only the chosen project\'s lines that still have something open, at the open quantity', () => {
    const ls = [
      order({ orderItemId: 'a', ordered: 10, delivered: 4 }),
      order({ orderItemId: 'b', ordered: 5, delivered: 5 }),
      order({ orderItemId: 'c', projectId: 'p2' }),
    ]
    const out = linesFromOrder(ls, 'p1')
    expect(out.map(l => [l.orderItemId, l.qty])).toEqual([['a', 6]])
  })
  it('a second challan for the same order only sees what the first left open', () => {
    const second = linesFromOrder([order({ orderItemId: 'a', ordered: 10, delivered: 6 })], 'p1')
    expect(second[0].qty).toBe(4)
  })
  it('validates', () => {
    expect(lineProblem([])).toMatch(/at least one/)
    expect(lineProblem([line({ name: ' ' })])).toMatch(/name/)
    expect(lineProblem([line({ qty: 0 })])).toMatch(/quantity/)
    expect(lineProblem([line({ qty: NaN })])).toMatch(/quantity/)
    expect(lineProblem([line({ qty: 1.5, orderItemId: 'a', projectId: 'p1' })])).toMatch(/whole units/)
    expect(lineProblem([line({ qty: 1.5 })])).toBe('')
    expect(lineProblem([line({ qty: 2, orderItemId: 'a', projectId: 'p1' })])).toBe('')
  })
  it('groups two lines of the same order line and ignores extras', () => {
    const g = groupByOrderLine([
      line({ key: '1', qty: 2, projectId: 'p1', orderItemId: 'a' }),
      line({ key: '2', qty: 3, projectId: 'p1', orderItemId: 'a' }),
      line({ key: '3', qty: 9, extra: true }),
    ])
    expect(g).toHaveLength(1)
    expect(g[0].qty).toBe(5)
  })
  it('flags a line that goes beyond what is open', () => {
    const m = overOrder([line({ qty: 8, projectId: 'p1', orderItemId: 'a' })], [order({ orderItemId: 'a', ordered: 10, delivered: 4 })])
    expect(m.get('p1/a')).toEqual({ open: 6, extra: 2, short: 0 })
  })
  it('sending less than is open reports how much is left out', () => {
    const o = [order({ orderItemId: 'a', ordered: 10, delivered: 4 })]
    expect(overOrder([line({ qty: 4, projectId: 'p1', orderItemId: 'a' })], o).get('p1/a')).toEqual({ open: 6, extra: 0, short: 2 })
    expect(overOrder([line({ qty: 6, projectId: 'p1', orderItemId: 'a' })], o).get('p1/a')).toEqual({ open: 6, extra: 0, short: 0 })
  })
  it('totals without float noise and cleans lines for saving', () => {
    expect(totalQty([line({ qty: 0.1 }), line({ qty: 0.2 })])).toBe(0.3)
    const c = cleanLine(line({ name: ' Back Box ', description: '  ', qty: 3.456 }))
    expect(c).not.toHaveProperty('description')
    expect(c).not.toHaveProperty('projectId')
    expect(c.name).toBe('Back Box')
    expect(c.qty).toBe(3.46)
  })
})

describe('challan formatting and roles', () => {
  it('numbers, dates and quantities read like the Tally invoice', () => {
    expect(challanNumber(7)).toBe('CH-0007')
    expect(challanNumber(12345)).toBe('CH-12345')
    expect(printDate('2026-12-05')).toBe('5-Dec-26')
    expect(qtyLabel(6, 'Nos')).toBe('6.00 Nos.')
    expect(qtyLabel(6, 'Nos.')).toBe('6.00 Nos.')
  })
  it('issuing is limited to the roles that can write stock', () => {
    expect(canIssueChallans('accounts')).toBe(false)
    expect(canEditChallans('accounts')).toBe(true)
    expect(canIssueChallans('dept_head')).toBe(true)
    expect(canEditChallans('bd_exec')).toBe(false)
    expect(canEditChallans(null)).toBe(false)
  })
})

describe('challan print', () => {
  const c: Challan = {
    id: 'x', status: 'issued', number: 'CH-0001', date: '2026-12-05', customerName: 'Naad <Saiyed> & Co', dispatchedThrough: 'Self',
    projectCode: 'PRJ-9', remarks: 'By Shajjid\nCall first', totalQty: 9,
    lines: [line({ name: 'Plastic Frame', description: 'Rose Gold', qty: 6 }), line({ key: 'k2', name: 'Back Box', qty: 3 })],
  }
  it('has the products, quantities and total, and escapes user text', () => {
    const html = renderChallanHtml(c)
    expect(html).toContain('Plastic Frame')
    expect(html).toContain('<i>Rose Gold</i>')
    expect(html).toContain('6.00 Nos.')
    expect(html).toContain('9.00 Nos.')
    expect(html).toContain('PRJ-9')
    expect(html).toContain('5-Dec-26')
    expect(html).toContain('Naad &lt;Saiyed&gt; &amp; Co')
    expect(html).toContain('By Shajjid<br>Call first')
  })
  it('prints no prices and marks drafts and cancelled challans', () => {
    expect(renderChallanHtml(c)).not.toMatch(/Rate|Amount|₹/)
    expect(renderChallanHtml({ ...c, status: 'draft', number: undefined })).toContain('DRAFT')
    expect(renderChallanHtml({ ...c, status: 'cancelled' })).toContain('CANCELLED')
  })
  it('is searchable by number, client and product', () => {
    expect(challanSearchFields(c).join(' ')).toMatch(/CH-0001.*Naad.*Plastic Frame/s)
  })
})

describe('client search and quantity stepper', () => {
  const clients = ['Naad Saiyed', 'Ms Nicole', 'Mr. Ajit Mandhare', 'Dr Chitra Dound', 'Saiyed Traders'].map((name, i) => ({ id: String(i), name }))
  it('finds clients by any part of the name, names starting with it first', () => {
    expect(filterClients(clients, 'saiyed').map(c => c.name)).toEqual(['Saiyed Traders', 'Naad Saiyed'])
    expect(filterClients(clients, '  NICOLE ').map(c => c.name)).toEqual(['Ms Nicole'])
    expect(filterClients(clients, 'zzz')).toEqual([])
  })
  it('an empty search shows the first clients, cut at the limit', () => {
    expect(filterClients(clients, '', 2)).toHaveLength(2)
    expect(filterClients(clients, '')).toHaveLength(5)
  })
  it('+ adds one, − takes one off but stops at 1', () => {
    expect(stepQty(3, 1)).toBe(4)
    expect(stepQty(3, -1)).toBe(2)
    expect(stepQty(1, -1)).toBe(1)
    expect(stepQty(0.5, -1)).toBe(0.5)
    expect(stepQty(2.5, -1)).toBe(1.5)
    expect(stepQty(NaN, 1)).toBe(1)
  })
})

describe('printing', () => {
  it('the page prints itself, so the CRM tab never has to call print()', () => {
    const out = printableHtml('<html><body><p>x</p></body></html>')
    expect(out).toContain('window.print()')
    expect(out.indexOf('<script>')).toBeLessThan(out.indexOf('</body>'))
    expect(out.match(/<script>/g)).toHaveLength(1)
  })
  it('still works on a page with no closing body tag', () => {
    expect(printableHtml('<p>x</p>')).toContain('window.print()')
  })
})

describe('challan source', () => {
  it('uses what was saved, and works it out for older challans', () => {
    expect(challanSource({ source: 'new', projectId: 'p1', lines: [] })).toBe('new')
    expect(challanSource({ source: 'so', lines: [] })).toBe('so')
    expect(challanSource({ projectId: 'p1', lines: [] })).toBe('so')
    expect(challanSource({ lines: [line({ projectId: 'p1', orderItemId: 'a' })] })).toBe('so')
    expect(challanSource({ lines: [line({ extra: true })] })).toBe('new')
  })
})
