import { describe, it, expect } from 'vitest'
import { daysOverdue, outstandingTotals, freshness, searchRows, ago } from '../../modules/accounts/tallyView'

describe('tallyView', () => {
  it('daysOverdue', () => {
    expect(daysOverdue('2026-04-30', '2026-05-10')).toBe(10)
    expect(daysOverdue('2026-05-10', '2026-05-10')).toBe(0)
    expect(daysOverdue(undefined, '2026-05-10')).toBe(0)
  })
  it('totals split receivable/payable and overdue', () => {
    const t = outstandingTotals([
      { id: '1', kind: 'receivable', party: 'A', billRef: '1', pending: 100.1, dueDate: '2026-01-01' },
      { id: '2', kind: 'receivable', party: 'B', billRef: '2', pending: 50, dueDate: '2027-01-01' },
      { id: '3', kind: 'payable', party: 'C', billRef: '3', pending: 70, dueDate: '2026-01-01' },
    ], '2026-06-01')
    expect(t).toEqual({ receivable: 150.1, payable: 70, overdueReceivable: 100.1, overdueCount: 1 })
  })
  it('freshness thresholds', () => {
    const now = 10_000_000_000
    expect(freshness(undefined, now)).toBe('never')
    expect(freshness(now - 20 * 60_000, now)).toBe('fresh')
    expect(freshness(now - 60 * 60_000, now)).toBe('stale')
    expect(freshness(now - 4 * 3_600_000, now)).toBe('dead')
    expect(ago(now - 5 * 60_000, now)).toBe('5 min ago')
  })
  it('search', () => {
    expect(searchRows([{ n: 'Acme' }, { n: 'Zed' }], 'ac', r => [r.n])).toEqual([{ n: 'Acme' }])
  })
})

import { invoiceSearchFields, viaOf, qtyLabel, totalQty, NOT_RECORDED, type TallyInvoice } from '../../modules/accounts/tallyView'

describe('tallyView invoices', () => {
  const inv: TallyInvoice = { id: 'a', voucherNo: '379', date: '2026-12-05', party: 'Naad Saiyed', dispatchedThrough: 'Self',
    items: [{ name: 'Plastic Frame', description: 'Rose Gold', qty: 21, unit: 'Nos' }, { name: 'Back Box', qty: 3.5 }] }
  it('how it was sent, with a label for blank', () => {
    expect(viaOf(inv)).toBe('Self')
    expect(viaOf({ ...inv, dispatchedThrough: undefined })).toBe(NOT_RECORDED)
    expect(viaOf({ ...inv, dispatchedThrough: '  ' })).toBe(NOT_RECORDED)
  })
  it('search covers client, number, product, variant and dispatch', () => {
    const hit = (q: string) => searchRows([inv], q, invoiceSearchFields).length === 1
    expect(hit('naad')).toBe(true)
    expect(hit('rose gold')).toBe(true)
    expect(hit('back box')).toBe(true)
    expect(hit('379')).toBe(true)
    expect(hit('self')).toBe(true)
    expect(hit('courier')).toBe(false)
  })
  it('quantities', () => {
    expect(qtyLabel(inv.items[0])).toBe('21 Nos')
    expect(qtyLabel(inv.items[1])).toBe('3.5')
    expect(totalQty(inv)).toBe(24.5)
  })
})
