import { describe, it, expect } from 'vitest'
import { kindOf, parseInvoice, parseStatement, pieceLines, type PdfPiece } from '../../../api/fedex-billing'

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
