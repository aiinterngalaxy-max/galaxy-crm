import { describe, it, expect } from 'vitest'
import { buildInvoiceRows, searchInvoices } from '../../modules/accounts/fedexInvoiceView'
import type { FedexInvoice } from '../../modules/accounts/fedexInvoices'
import type { ParsedCharge } from '../../modules/accounts/fedexCharges'

// Invented invoices and tracking numbers.
const ch = (awb: string, inv: string, total: number, invoiceTotal: number, date: string): ParsedCharge => ({
  id: awb, trackingNumber: awb, invoiceId: inv, invoiceNumber: inv, invoiceDate: date, dueDate: '2026-12-31',
  currency: 'INR', lines: [], total, invoiceTotal,
})
const list = (id: string, amount: number, balance: number): FedexInvoice => ({
  id, invoiceNumber: id.replace(/(\d)(\d{3})(\d{5})/, '$1-$2-$3'), amount, balance, kind: 'invoice', statusText: 'Open',
  currency: 'INR', source: 'upload', updatedAtMs: 0, updatedBy: '', updatedByName: '', invoiceDate: '2026-12-07', dueDate: '2026-12-22',
})

describe('invoice rows', () => {
  const charges = [
    ch('880000000002', '273700001', 3973.5, 7758.7, '2026-02-19'),
    ch('880000000001', '273700001', 3785.2, 7758.7, '2026-02-19'),
    ch('880000000003', '273700002', 2200.9, 2200.9, '2026-03-05'),
  ]

  it('groups tracking numbers under their invoice, newest invoice first, tracking numbers in order', () => {
    const rows = buildInvoiceRows([], charges)
    expect(rows.map(r => r.id)).toEqual(['273700002', '273700001'])
    expect(rows[1].shipments.map(s => s.trackingNumber)).toEqual(['880000000001', '880000000002'])
    expect(rows[1]).toMatchObject({ amount: 7758.7, chargesTotal: 7758.7, complete: true, invoiceDate: '2026-02-19', dueDate: '2026-12-31' })
    expect(rows[1].list).toBeUndefined()
  })

  it('marks an invoice incomplete when its saved tracking numbers fall short of the invoice amount', () => {
    const rows = buildInvoiceRows([], [charges[0]])
    expect(rows[0]).toMatchObject({ chargesTotal: 3973.5, amount: 7758.7, complete: false })
  })

  it('puts the invoice-list status and balance next to the same invoice, even with dashes in its number', () => {
    const rows = buildInvoiceRows([list('273700002', 2200.9, 0)], charges)
    const r = rows.find(x => x.id === '273700002')!
    expect(r.list?.balance).toBe(0)
    expect(r.invoiceNumber).toBe('2-737-00002')
    expect(r.shipments).toHaveLength(1)
  })

  it('lists an invoice known only from the invoice list, with no tracking numbers', () => {
    const rows = buildInvoiceRows([list('273799999', 500, 500)], [])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: '273799999', amount: 500, shipments: [], complete: true })
  })
})

describe('invoice search', () => {
  const rows = buildInvoiceRows([], [
    ch('880000000001', '273700001', 100, 100, '2026-02-19'),
    ch('880000000003', '273700002', 50, 50, '2026-03-05'),
  ])

  it('shows everything for an empty search', () => {
    expect(searchInvoices(rows, '  ').map(m => m.row.id)).toEqual(['273700002', '273700001'])
  })

  it('finds an invoice by its number, with or without dashes, or by part of it', () => {
    expect(searchInvoices(rows, '2-737-00001').map(m => m.row.id)).toEqual(['273700001'])
    expect(searchInvoices(rows, '273700001').map(m => m.row.id)).toEqual(['273700001'])
    expect(searchInvoices(rows, '00002').map(m => [m.row.id, m.byTracking])).toEqual([['273700002', false]])
  })

  it('finds an invoice by one of its tracking numbers, and says so, so the invoice can open', () => {
    expect(searchInvoices(rows, '880000000003').map(m => [m.row.id, m.byTracking])).toEqual([['273700002', true]])
  })

  it('finds nothing for an unknown number', () => {
    expect(searchInvoices(rows, '999')).toEqual([])
  })
})
