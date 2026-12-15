import { describe, it, expect } from 'vitest'
import { ensurePdfGlobals, kindOf, parseInvoice, parseStatement, pieceLines, startingBalance, type PdfPiece } from '../../../api/fedex-billing'

// Made-up text laid out like FedEx's two PDFs; none of it is real.
const INVOICE = [
  'Freight/Tax Invoice',
  'Invoice Number:                               900000111',
  'Invoice Date:                                 07/12/2026',
  'Due Date:                                     22/12/2026',
  'ACME TRADERS LLP                                                   Amount Due                                    1,180.00 INR',
  'Shipments: 2',
  'Shipment           Ship Date   Service                        Pieces Weight        Reference             Freight   Other Charges         Total',
  '800000000001       20/11/2026 Economy Service                      2 7.40 kg                            600.00         100.00    700.00',
  'Dims: 1x1x1 Cm                   Billed Weight: 16.50 kg           Charges                                                          Amount',
  'Shipper                             Consignee                         Transportation Charge                                          1,000.00',
  'JANE DOE                            ACME TRADERS LLP                  Discount                                                      -500.00',
  'SOME FACTORY, CHINA                 MUMBAI, INDIA                     Fuel Surcharge                                                  150.00',
  '                                                                      Demand Surcharge                                                 50.00',
  'Fuel Surcharge - FedEx has applied a fuel surcharge of 49.00 % to this shipment.',
  '                                                                      Subtotal INR      700.00',
  'Shipment           Ship Date   Service                        Pieces Weight        Reference             Freight   Other Charges         Total',
  '800000000002       21/11/2026 FedEx Intl Priority                  1 1.20 kg                            200.00         100.00    300.00',
  'Shipper                             Consignee                         Transportation Charge                                            400.00',
  'JOHN ROE                            ACME TRADERS LLP                  Discount                                                      -200.00',
  '                                                                      Fuel Surcharge                                                  100.00',
  '                                                                      Subtotal INR      300.00',
]

const STATEMENT = [
  'Statement of Account',
  'Date:                                           01/12/2026',
  'Bill to Account No:                             123456789',
  'Account Balance:                                1,100.00 INR',
  '900000001  02/11/2026  Payment     Eft: IN_I900000001_26112     -5,000.00   400.00',
  '900000001  02/11/2026  Invoice     Express transportation        5,400.00   400.00',
  '900000002  16/11/2026  Invoice     Express transportation        1,000.00   800.00',
  '900000002  16/11/2026  Payment     Eft: IN_I900000002_26112       -200.00   800.00',
  '900000003  17/08/2026  Adjustment  WHT ADJ Pending Cert            -100.00   -100.00',
]

describe('FedEx invoice PDF', () => {
  it('is recognised and read', () => {
    expect(kindOf(INVOICE)).toBe('invoice')
    const inv = parseInvoice(INVOICE)!
    expect(inv.invoiceNumber).toBe('900000111')
    expect(inv.invoiceDate).toBe('2026-12-07')
    expect(inv.dueDate).toBe('2026-12-22')
    expect(inv.amountDue).toBe(1180)
    expect(inv.shipments.map(s => s.trackingNumber)).toEqual(['800000000001', '800000000002'])
    expect(inv.shipmentsTotal).toBe(1000)
    expect(inv.problems).toEqual([])
    expect(inv.shipments[0]).toMatchObject({ service: 'Economy Service', pieces: 2, weightKg: 7.4, total: 700 })
    expect(inv.shipments[0].lines).toEqual([
      { label: 'Transportation Charge', amount: 1000 }, { label: 'Discount', amount: -500 },
      { label: 'Fuel Surcharge', amount: 150 }, { label: 'Demand Surcharge', amount: 50 },
    ])
  })

  it('never keeps a name or address', () => {
    const text = JSON.stringify(parseInvoice(INVOICE))
    for (const word of ['JANE', 'DOE', 'ACME', 'FACTORY', 'MUMBAI', 'JOHN', 'ROE']) expect(text).not.toContain(word)
  })

  it('reports charges that do not add up instead of trusting them', () => {
    const broken = INVOICE.map(l => l.replace('-500.00', '-400.00'))
    const inv = parseInvoice(broken)!
    expect(inv.problems.join(' ')).toMatch(/800000000001: charges add to 800/)
  })

  it('reports a shipment that is missing', () => {
    const inv = parseInvoice(INVOICE.slice(0, 15))!
    expect(inv.problems.join(' ')).toMatch(/says 2 shipments but 1 were read/)
  })
})

describe('FedEx statement PDF', () => {
  it('reads the balance and the amount due per invoice', () => {
    expect(kindOf(STATEMENT)).toBe('statement')
    const st = parseStatement(STATEMENT)!
    expect(st.date).toBe('2026-12-01')
    expect(st.accountBalance).toBe(1100)
    expect(st.problems).toEqual([])
    expect(st.invoices).toEqual([
      { invoiceNumber: '900000001', amountDue: 400, invoiceDate: '2026-11-02', amount: 5400 },
      { invoiceNumber: '900000002', amountDue: 800, invoiceDate: '2026-11-16', amount: 1000 },
      { invoiceNumber: '900000003', amountDue: -100 },
    ])
  })

  it('does not trust a statement whose invoices do not add up to its balance', () => {
    const st = parseStatement(STATEMENT.map(l => l.replace('1,100.00 INR', '9,999.00 INR')))!
    expect(st.problems.join(' ')).toMatch(/add to 1100 but the account balance is 9999/)
  })
})

describe('other PDFs and text layout', () => {
  it('ignores a PDF that is neither', () => {
    expect(kindOf(['Customs Bill of Entry', 'Duty paid'])).toBe('other')
  })

  it('joins pieces on a baseline and keeps wide gaps as column breaks', () => {
    const pieces: PdfPiece[] = [
      { s: 'Fuel', x: 10, y: 100, w: 20 }, { s: 'Surcharge', x: 32, y: 100.5, w: 40 },
      { s: '150.00', x: 200, y: 100, w: 30 }, { s: 'Total', x: 10, y: 80, w: 25 },
    ]
    expect(pieceLines(pieces)).toEqual(['Fuel Surcharge  150.00', 'Total'])
  })
})

// A made-up "Reminder: payment outstanding" letter, laid out like the real one.
const REMINDER = [
  'Date:                                         14/09/2026',
  'Account Balance:                              1,000.00 INR',
  'Reminder 2: Payment outstanding on your FedEx account',
  'Transaction Details (INR)',
  'Invoice Number                         Invoice Type                              Invoice Date                          Invoice Age                       Original (INR) Amount Due (INR)',
  'Payment                                                                          21/08/2026                                                                       -100.00                -100.00',
  '900000001                              EXPF                                      11/06/2026                            95                                          500.00                   -50.00',
  '900000002                              EXPF                                      10/08/2026                            35                                        1,000.00                1,000.00',
  '900000003                              EXPF                                      17/08/2026                            28                                          300.00                   150.00',
]

describe('FedEx payment reminder letter', () => {
  it('is read like a statement, with an unapplied payment', () => {
    expect(kindOf(REMINDER)).toBe('statement')
    const st = parseStatement(REMINDER)!
    expect(st.date).toBe('2026-09-14')
    expect(st.unapplied).toBe(-100)
    expect(st.problems).toEqual([])
    expect(st.invoices).toEqual([
      { invoiceNumber: '900000001', invoiceDate: '2026-06-11', amount: 500, amountDue: -50 },
      { invoiceNumber: '900000002', invoiceDate: '2026-08-10', amount: 1000, amountDue: 1000 },
      { invoiceNumber: '900000003', invoiceDate: '2026-08-17', amount: 300, amountDue: 150 },
    ])
  })

  it('does not trust a reminder that does not add up', () => {
    const st = parseStatement(REMINDER.map(l => l.replace('1,000.00 INR', '7,000.00 INR')))!
    expect(st.problems.join(' ')).toMatch(/add to 1000 but the account balance is 7000/)
  })
})

describe('a new invoice read after a statement', () => {
  it('starts open when it is newer than the last statement or none was read', () => {
    expect(startingBalance(500, '2026-12-07', '2026-12-01')).toEqual({ balance: 500, balanceAsOf: '2026-12-07' })
    expect(startingBalance(500, '2026-12-07', undefined)).toEqual({ balance: 500, balanceAsOf: '2026-12-07' })
  })

  it('starts paid when it is older than the last statement (and so was not on it)', () => {
    expect(startingBalance(500, '2026-11-20', '2026-12-01')).toEqual({ balance: 0, balanceAsOf: '2026-12-01' })
    expect(startingBalance(500, '2026-12-01', '2026-12-01')).toEqual({ balance: 0, balanceAsOf: '2026-12-01' })
  })
})

// Vercel does not bundle the optional canvas package pdf.js borrows these from, which broke PDF reading
// with "DOMMatrix is not defined". The stand-ins must exist and do the 2D maths pdf.js asks of them.
describe('PDF runtime stand-ins', () => {
  it('provides a working DOMMatrix when the runtime has none, and leaves a real one alone', () => {
    const g = globalThis as unknown as Record<string, unknown>
    const saved = { m: g.DOMMatrix, p: g.Path2D, i: g.ImageData }
    try {
      delete g.DOMMatrix; delete g.Path2D; delete g.ImageData
      ensurePdfGlobals()
      interface Mx { a: number; b: number; c: number; d: number; e: number; f: number; scaleSelf(x: number, y?: number): Mx; translateSelf(x: number, y: number): Mx; multiplySelf(o: Mx): Mx; invertSelf(): Mx }
      const M = g.DOMMatrix as new (init?: number[]) => Mx
      // The exact chain pdf.js runs on page load: scale(1/w, -1/h) then translate(0, -h), with w=10 and h=20.
      const m = new M().scaleSelf(1 / 10, -1 / 20).translateSelf(0, -20)
      expect([m.a, m.b, m.c, m.d, m.e, m.f].map((v) => v + 0)).toEqual([0.1, 0, 0, -0.05, 0, 1])
      expect(typeof g.Path2D).toBe('function')
      expect(typeof g.ImageData).toBe('function')
      // Multiplying by the inverse gives the identity.
      const t = new M([2, 0, 0, 4, 10, 20])
      const inv = new M([2, 0, 0, 4, 10, 20]).invertSelf()
      const id = t.multiplySelf(inv)
      expect([id.a, id.b, id.c, id.d, id.e, id.f].map((v) => v + 0)).toEqual([1, 0, 0, 1, 0, 0])
      const mine = g.DOMMatrix
      ensurePdfGlobals()
      expect(g.DOMMatrix).toBe(mine)
    } finally {
      g.DOMMatrix = saved.m; g.Path2D = saved.p; g.ImageData = saved.i
    }
  })
})
