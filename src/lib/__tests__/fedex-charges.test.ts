import { describe, it, expect } from 'vitest'
import * as XLSX from 'xlsx'
import { parseChargeFile, readChargeRows } from '../../modules/accounts/fedexChargeParse'
import { invoiceChecks, sortCharges } from '../../modules/accounts/fedexCharges'
import { parseInvoiceFile } from '../../modules/accounts/fedexInvoiceParse'

// Made-up shipments laid out like a Billing Online charge download: one row per tracking number,
// charge labels and amounts in repeated column pairs, amounts as text with thousands commas.
// Every number, date and name here is invented.
const LABEL = 'Air Waybill Charge Label'
const AMT = 'Air Waybill Charge Amount'
const HEADER = [
  'Billing Country/Territory', 'Invoice Type', 'Bill to Account Number', 'FedEx Invoice Number', 'Invoice Date', 'Due Date',
  'Bill to Currency', 'Original Amount Due', 'Air Waybill Number', 'SvcPkg Label', 'Origin Station', 'Destination Station',
  'Pieces', 'Actual Weight', 'Actual Weight Units', 'Sender Company Name', 'Recipient Address Line 1',
  'MPS Package Tracking ID', 'Air Waybill Total Amount', LABEL, AMT, LABEL, AMT, LABEL, AMT, LABEL, AMT,
]

const row = (o: {
  inv?: string; invDate?: string; due?: string; invTotal?: string; awb: string | number; svc?: string; pieces?: string;
  weight?: string; total?: string; charges?: [string, string][]; pkg?: string
}) => {
  const r: unknown[] = [
    'IN', 'Transportation', '777123456', o.inv ?? '999000001', o.invDate ?? '18-Dec-2025', o.due ?? '02-Jan-2026',
    'INR', o.invTotal ?? '2,291.9', o.awb, o.svc ?? 'FedEx Intl Priority', 'HRBA', 'BOMCL',
    o.pieces ?? '1', o.weight ?? '2.4', 'K', 'ACME SENDER LTD', '1 TEST STREET', o.pkg ?? '', o.total ?? '',
  ]
  const c = o.charges ?? []
  for (let i = 0; i < 4; i++) r.push(c[i]?.[0] ?? '', c[i]?.[1] ?? '')
  return r
}

const ONE: [string, string][] = [['Transportation Charge', '11,074.00'], ['Discount', '-9,704.10'], ['Fuel Surcharge', '487.40'], ['MH CGST 9.%', '174.80']]

function book(rows: unknown[][], name = 'Data'): ArrayBuffer {
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name)
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
}

describe('FedEx charge download reading', () => {
  it('reads each tracking number with its invoice, dates, service, weight and charge lines', () => {
    const r = readChargeRows([HEADER, row({ awb: '880000000001', total: '1,832.30', charges: ONE, invTotal: '1,832.3' })])
    expect(r.headerFound).toBe(true)
    expect(r.charges).toHaveLength(1)
    const c = r.charges[0]
    expect(c).toMatchObject({
      id: '880000000001', trackingNumber: '880000000001', invoiceId: '999000001', invoiceNumber: '999000001',
      invoiceDate: '2025-12-18', dueDate: '2026-01-02', currency: 'INR', service: 'FedEx Intl Priority',
      pieces: 1, weight: 2.4, weightUnit: 'K', origin: 'HRBA', destination: 'BOMCL', total: 1832.3, invoiceTotal: 1832.3,
    })
    expect(c.lines).toEqual([
      { label: 'Transportation Charge', amount: 11074 },
      { label: 'Discount', amount: -9704.1 },
      { label: 'Fuel Surcharge', amount: 487.4 },
      { label: 'MH CGST 9.%', amount: 174.8 },
    ])
  })

  it('keeps only money and size: no sender or recipient text is stored', () => {
    const r = readChargeRows([HEADER, row({ awb: '880000000001', total: '100', charges: ONE })])
    const stored = JSON.stringify(r.charges)
    expect(stored).not.toContain('ACME')
    expect(stored).not.toContain('TEST STREET')
    expect(stored).not.toContain('777123456') // the bill-to account number
  })

  it('treats a package row without a total as part of its shipment, not a shipment of its own', () => {
    const r = readChargeRows([
      HEADER,
      row({ awb: 880000000002, total: '3,000.00', charges: [['Transportation Charge', '3,000.00']], pieces: '3', pkg: '880000000002' }),
      row({ awb: 880000000002, pkg: '880000000012', pieces: '', weight: '1.6' }),
      row({ awb: 880000000002, pkg: '880000000022', pieces: '', weight: '' }),
    ])
    expect(r.charges.map(c => [c.id, c.total, c.pieces])).toEqual([['880000000002', 3000, 3]])
    expect(r.extraRows).toBe(2)
  })

  it('accepts a tracking number held as an Excel number', () => {
    const r = readChargeRows([HEADER, row({ awb: 886522563964, total: '50' })])
    expect(r.charges[0].id).toBe('886522563964')
  })

  it('finds the header below a title, and ignores rows above it', () => {
    const r = readChargeRows([['FedEx invoice detail'], [], HEADER, row({ awb: '880000000003', total: '75.5', charges: [['Fuel Surcharge', '75.50']] })])
    expect(r.charges.map(c => c.total)).toEqual([75.5])
  })

  it('is not a charge file when the tracking, invoice and total columns are missing', () => {
    const r = readChargeRows([['Invoice number', 'Original amount'], ['2-737-11111', '1,000.00']])
    expect(r.headerFound).toBe(false)
    expect(r.charges).toEqual([])
  })

  it('reads a real .xlsx workbook, and leaves other files for the invoice-list reader', async () => {
    const read = await parseChargeFile(book([HEADER, row({ awb: '880000000004', total: '10' })]))
    expect(read?.sheetName).toBe('Data')
    expect(read?.charges).toHaveLength(1)
    expect(await parseChargeFile(book([['Invoice number', 'Original amount'], ['2-737-11111', '1,000.00']]))).toBeNull()
    const list = await parseInvoiceFile(book([['Invoice number', 'Original amount'], ['2-737-11111', '1,000.00']]))
    expect(list.invoices).toHaveLength(1)
  })
})

describe('FedEx charge totals check', () => {
  const c = (invoiceId: string, total: number, invoiceTotal?: number) =>
    ({ invoiceId, invoiceNumber: invoiceId, total, ...(invoiceTotal !== undefined ? { invoiceTotal } : {}) })

  it('passes an invoice whose tracking numbers add up to the invoice amount', () => {
    const [a] = invoiceChecks([c('A', 3785.2, 7758.7), c('A', 3973.5, 7758.7)])
    expect(a).toMatchObject({ chargesTotal: 7758.7, invoiceTotal: 7758.7, ok: true })
  })

  it('flags an invoice with rows missing, and passes one with no printed total', () => {
    const out = invoiceChecks([c('A', 3785.2, 7758.7), c('B', 10)])
    expect(out.find(x => x.invoiceNumber === 'A')?.ok).toBe(false)
    expect(out.find(x => x.invoiceNumber === 'B')?.ok).toBe(true)
  })

  it('lists the newest invoice first', () => {
    const sorted = sortCharges([
      { invoiceDate: '2026-01-02', trackingNumber: '2' }, { invoiceDate: '2026-03-01', trackingNumber: '9' },
      { invoiceDate: '2026-03-01', trackingNumber: '1' },
    ])
    expect(sorted.map(x => x.trackingNumber)).toEqual(['1', '9', '2'])
  })
})
