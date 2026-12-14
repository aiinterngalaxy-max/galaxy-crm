import { describe, it, expect } from 'vitest'
import * as XLSX from 'xlsx'
import { amountOf, dateOf, parseInvoiceFile, readInvoiceRows } from '../../modules/accounts/fedexInvoiceParse'
import { billingTotals, invoiceKey, invoiceState, sortInvoices, type FedexInvoice } from '../../modules/accounts/fedexInvoices'

// Made-up invoices laid out like the Billing Online list on screen. Numbers, dates and amounts are invented.
const HEADER = ['Invoice number', 'Due date', 'Invoice date', 'Status', 'PDF', 'Type', 'Original amount', 'Current balance', 'Payment status']

function book(rows: unknown[][], name = 'Invoices'): ArrayBuffer {
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name)
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
}

describe('FedEx invoice list reading', () => {
  it('reads each invoice by column name, with month-first dates and rupee amounts', () => {
    const r = readInvoiceRows([
      ['Invoices'],
      HEADER,
      ['2-737-11111', '12/07/2026', '11/16/2026', 'Open', 'Yes', 'Invoice', '₹53,118.07', '₹53,118.07', 'Unpaid'],
      ['2-737-22222', '11/30/2026', '11/02/2026', 'Past Due', 'Yes', 'Invoice', '4,865.38', '4,865.38', 'Unpaid'],
    ])
    expect(r.headerFound).toBe(true)
    expect(r.invoices.map(i => [i.id, i.invoiceDate, i.dueDate, i.amount, i.balance, i.statusText])).toEqual([
      ['273711111', '2026-11-16', '2026-12-07', 53118.07, 53118.07, 'Open · Unpaid'],
      ['273722222', '2026-11-02', '2026-11-30', 4865.38, 4865.38, 'Past Due · Unpaid'],
    ])
  })

  it('finds the header by name when the columns are in another order, with extra columns around them', () => {
    const r = readInvoiceRows([
      ['Account', 'Current balance', 'Notes', 'Invoice number', 'Original amount', 'Invoice date'],
      ['x', 100, '', '273733333', 250.5, '16-Nov-2026'],
    ])
    expect(r.invoices).toHaveLength(1)
    expect(r.invoices[0]).toMatchObject({ id: '273733333', amount: 250.5, balance: 100, invoiceDate: '2026-11-16' })
  })

  it('treats a credit note as negative even when written without a sign, and leaves rows with no amount out', () => {
    const r = readInvoiceRows([
      HEADER,
      ['273744444', '', '11/01/2026', 'Open', '', 'Credit note', '500.00', '500.00', ''],
      ['273755555', '', '11/01/2026', 'Open', '', 'Invoice', '', '', ''],
    ])
    expect(r.invoices).toHaveLength(1)
    expect(r.invoices[0]).toMatchObject({ kind: 'credit', amount: -500, balance: -500 })
    expect(r.skipped).toBe(1)
  })

  it('reads the Billing Online screen\'s own columns and "₹1,000.00 INR" amounts, with the currency in a header too', () => {
    for (const head of [
      ['Account number', 'Invoice number', 'Due date', 'Invoice date', 'Invoice status', 'PDF status', 'Invoice type', 'Original amount', 'Current balance', 'Payment status', 'Adjusted'],
      ['Account number', 'Invoice number', 'Due date', 'Invoice date', 'Invoice status', 'PDF status', 'Invoice type', 'Original amount (INR)', 'Current balance (INR)', 'Payment status', 'Adjusted'],
    ]) {
      const r = readInvoiceRows([
        head,
        ['1111-2222-3', '2-737-10001', '12/29/2026', '12/14/2026', 'Open', 'Pending', 'Transportation', '₹1,000.00 INR', '₹1,000.00 INR', 'Unpaid', ''],
        ['1111-2222-3', '2-737-10002', '11/17/2026', '11/02/2026', 'Past Due', 'Available', 'Transportation', '₹2,000.00 INR', '₹0.00 INR', 'Paid', ''],
      ])
      expect(r.invoices.map(i => [i.id, i.dueDate, i.amount, i.balance])).toEqual([
        ['273710001', '2026-12-29', 1000, 1000],
        ['273710002', '2026-11-17', 2000, 0],
      ])
    }
  })

  it('does not count an invoice FedEx still labels "Past Due" once it has been paid', () => {
    const r = readInvoiceRows([
      ['Invoice number', 'Due date', 'Invoice status', 'Original amount', 'Current balance', 'Payment status'],
      ['2-737-10002', '11/17/2026', 'Past Due', '2,000.00', '0.00', 'Paid'],
      ['2-737-10003', '11/24/2026', 'Past Due', '3,000.00', '500.00', 'Partially paid'],
      ['2-737-10001', '12/29/2026', 'Open', '1,000.00', '1,000.00', 'Unpaid'],
    ])
    const t = billingTotals(r.invoices as unknown as FedexInvoice[], '2026-12-14')
    expect(t).toEqual({ balance: 1500, pastDue: 500, openCount: 2, pastDueCount: 1 })
  })

  it('keeps one row when an invoice appears twice in a file', () => {
    const r = readInvoiceRows([HEADER, ['2-737-1', '', '', 'Open', '', 'Invoice', 10, 10, ''], ['2-737-1', '', '', 'Paid', '', 'Invoice', 10, 0, '']])
    expect(r.invoices).toHaveLength(1)
    expect(r.invoices[0].balance).toBe(0)
  })

  it('reads an Excel file, picking the first sheet that has invoices', async () => {
    const read = await parseInvoiceFile(book([HEADER, ['273766666', '12/07/2026', '11/16/2026', 'Open', '', 'Invoice', 99, 99, '']]))
    expect(read.invoices.map(i => i.id)).toEqual(['273766666'])
    expect(read.sheetName).toBe('Invoices')
  })

  it('reports a file with no invoice columns instead of an empty list', async () => {
    const read = await parseInvoiceFile(book([['Name', 'Qty'], ['Switch', 3]]))
    expect(read.invoices).toEqual([])
    expect(read.headerFound).toBe(false)
  })

  it('reads dates and amounts in the shapes FedEx and Excel write them', () => {
    expect(dateOf('11/16/2026')).toBe('2026-11-16')
    expect(dateOf('16/11/2026')).toBe('2026-11-16')
    expect(dateOf('2026-11-16')).toBe('2026-11-16')
    expect(dateOf('16-Nov-2026')).toBe('2026-11-16')
    expect(dateOf(46342)).toBe('2026-11-16')
    expect(dateOf('soon')).toBeUndefined()
    expect(amountOf('₹1,234.50')).toBe(1234.5)
    expect(amountOf('(300.00)')).toBe(-300)
    expect(amountOf('INR 70,070.98')).toBe(70070.98)
    expect(amountOf('')).toBeNull()
  })
})

const inv = (over: Partial<FedexInvoice>): FedexInvoice => ({
  id: '1', invoiceNumber: '1', amount: 100, balance: 100, kind: 'invoice', statusText: '', currency: 'INR',
  source: 'upload', updatedAtMs: 0, updatedBy: '', updatedByName: '', ...over,
})

describe('FedEx invoice state and totals', () => {
  const today = '2026-12-14'

  it('uses one key for an invoice however its number is written', () => {
    expect(invoiceKey('2-737-54920')).toBe('273754920')
    expect(invoiceKey('273754920')).toBe('273754920')
  })

  it('is paid with nothing left, past due by FedEx\'s wording or by the due date, otherwise open', () => {
    expect(invoiceState(inv({ balance: 0 }), today)).toBe('paid')
    expect(invoiceState(inv({ statusText: 'Paid' }), today)).toBe('paid')
    expect(invoiceState(inv({ statusText: 'Partially paid' }), today)).toBe('open')
    expect(invoiceState(inv({ statusText: 'Open · Unpaid' }), today)).toBe('open')
    expect(invoiceState(inv({ statusText: 'Past Due' }), today)).toBe('past_due')
    expect(invoiceState(inv({ dueDate: '2026-12-13' }), today)).toBe('past_due')
    expect(invoiceState(inv({ dueDate: '2026-12-14' }), today)).toBe('open')
    expect(invoiceState(inv({ kind: 'credit', balance: -50 }), today)).toBe('open')
  })

  it('totals what is still to pay and the past-due part, taking credit notes off and leaving paid ones out', () => {
    const t = billingTotals([
      inv({ id: 'a', balance: 1000, dueDate: '2026-12-20' }),
      inv({ id: 'b', balance: 400.25, dueDate: '2026-11-30' }),
      inv({ id: 'c', balance: 0, statusText: 'Paid' }),
      inv({ id: 'd', kind: 'credit', balance: -100 }),
    ], today)
    expect(t).toEqual({ balance: 1300.25, pastDue: 400.25, openCount: 2, pastDueCount: 1 })
  })

  it('lists the newest invoice first, undated ones last', () => {
    const sorted = sortInvoices([
      inv({ id: 'a', invoiceNumber: 'a', invoiceDate: '2026-11-02' }),
      inv({ id: 'b', invoiceNumber: 'b' }),
      inv({ id: 'c', invoiceNumber: 'c', invoiceDate: '2026-11-16' }),
    ])
    expect(sorted.map(i => i.id)).toEqual(['c', 'a', 'b'])
  })
})
