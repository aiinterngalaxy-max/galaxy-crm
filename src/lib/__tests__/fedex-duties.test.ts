import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { runInNewContext } from 'vm'
import { applyDuty, cleanItem, STATUS_PAID, STATUS_PENDING, type DutyItem } from '../../../api/fedex-duties'
import {
  COLUMNS, NONE, dutiesChargesOf, dutiesStatusOf, filterShipments, inBox, productOf, shipperCompanies, shipperCompanyOf,
  type Shipment,
} from '../../modules/accounts/shipments'

// Made-up shipments and mail text in the shape of FedEx's duty mails; no real names or numbers.
const ship = (extra: Partial<Shipment> = {}): Shipment => ({ id: '123456789012', trackingNumber: '123456789012', createdAtMs: 1, ...extra })
const cell = (s: Shipment, label: string) => COLUMNS.find(([l]) => l === label)![1](s)

describe('cleanItem', () => {
  it('accepts a notification and a payment-due item', () => {
    expect(cleanItem({ id: 'm1', kind: 'rod', trackingNumber: '123456789012', shipperCompany: ' ACME  CO ', description: 'SWITCHES', totalPayable: 5461 }))
      .toEqual({ id: 'm1', kind: 'rod', trackingNumber: '123456789012', shipperCompany: 'ACME CO', description: 'SWITCHES', totalPayable: 5461 })
    expect(cleanItem({ id: 'm2', kind: 'due', trackingNumber: '123456789012', amount: '5,460.80' }))
      .toEqual({ id: 'm2', kind: 'due', trackingNumber: '123456789012', amount: 5460.8 })
  })
  it('refuses what is not a tracking number, has no id or no usable amount', () => {
    expect(cleanItem({ id: 'm', kind: 'due', trackingNumber: '123', amount: 5 })).toBe('not a tracking number')
    expect(cleanItem({ kind: 'due', trackingNumber: '123456789012', amount: 5 })).toBe('no mail id')
    expect(cleanItem({ id: 'm', kind: 'due', trackingNumber: '123456789012', amount: -5 })).toBe('no amount')
    expect(cleanItem({ id: 'm', kind: 'due', trackingNumber: '123456789012', amount: 99_000_000 })).toBe('no amount')
    expect(cleanItem({ id: 'm', kind: 'rod', trackingNumber: '123456789012' })).toBe('nothing to save')
    expect(cleanItem({ id: 'm', kind: 'other', trackingNumber: '123456789012' })).toBe('unknown kind')
    expect(cleanItem(null)).toBe('not an object')
  })
  it('strips control characters and cuts long text', () => {
    const item = cleanItem({ id: 'm', kind: 'rod', trackingNumber: '123456789012', shipperCompany: `A\u0000B\n${'x'.repeat(300)}` }) as DutyItem
    expect(item.shipperCompany).toHaveLength(80)
    expect(item.shipperCompany).toMatch(/^A B x+$/)
  })
})

describe('applyDuty', () => {
  const rod: DutyItem = { id: 'a', kind: 'rod', trackingNumber: '123456789012', shipperCompany: 'ACME', description: 'SWITCHES', totalPayable: 5461 }
  const due: DutyItem = { id: 'b', kind: 'due', trackingNumber: '123456789012', amount: 5460.8 }

  it('fills the fields from a notification and marks the duties pending', () => {
    expect(applyDuty(undefined, rod, 10)).toEqual({
      shipperCompany: 'ACME', product: 'SWITCHES', dutiesCharges: 5461, dutiesSource: 'rod', dutiesStatus: STATUS_PENDING, updatedAtMs: 10,
    })
  })
  it('lets the exact amount replace the rounded one, and never the other way round', () => {
    const afterDue = applyDuty(applyDuty(undefined, rod, 1), due, 2)
    expect(afterDue.dutiesCharges).toBe(5460.8)
    expect(applyDuty(afterDue, rod, 3).dutiesCharges).toBe(5460.8)
    expect(applyDuty(applyDuty(undefined, due, 1), rod, 2).dutiesCharges).toBe(5460.8)
  })
  it('keeps a paid shipment paid and never writes a blank over a value', () => {
    const paid = { dutiesStatus: STATUS_PAID, shipperCompany: 'ACME', dutiesCharges: 5460.8, dutiesSource: 'due' as const }
    const next = applyDuty(paid, { id: 'c', kind: 'rod', trackingNumber: '123456789012', description: 'KNOBS' }, 5)
    expect(next).toMatchObject({ dutiesStatus: STATUS_PAID, shipperCompany: 'ACME', dutiesCharges: 5460.8, product: 'KNOBS' })
  })
  it('does not change the stored object it was given', () => {
    const stored = { shipperCompany: 'ACME' }
    applyDuty(stored, due, 1)
    expect(stored).toEqual({ shipperCompany: 'ACME' })
  })
})

describe('the page falls back to the duty mails only where the Import Tool file has nothing', () => {
  const emailDuties = { shipperCompany: 'MAIL CO', product: 'SMART SWITCHES', dutiesCharges: 5460.8, dutiesStatus: STATUS_PENDING }
  const fit = (extra: object) => ({ status: '', actions: '', assignedTo: '', specialHandling: '', invoiceValue: '', supplierCompany: '', supplierContact: '',
    shipperCountry: '', shipperCity: '', recipientName: '', recipientCompany: '', serviceType: '', packages: '', brokerOption: '',
    accountNumber: '', dutiesCharges: null, dutiesStatus: '', shipDate: '', ...extra }) as Shipment['fit']

  it('shows the email values when there is no Import Tool row', () => {
    const s = ship({ emailDuties })
    expect(shipperCompanyOf(s)).toBe('MAIL CO')
    expect(dutiesChargesOf(s)).toBe(5460.8)
    expect(dutiesStatusOf(s)).toBe(STATUS_PENDING)
    expect(productOf(s)).toBe('SMART SWITCHES')
    expect(cell(s, 'Duties and taxes charges')).toBe('₹5,460.80')
    expect(cell(s, 'Shipper company')).toBe('MAIL CO')
  })
  it('lets the Import Tool value win, and fills only the blanks around it', () => {
    const s = ship({ emailDuties, fit: fit({ supplierCompany: 'FIT CO', dutiesCharges: 100, dutiesStatus: 'COMPLETE' }) })
    expect(shipperCompanyOf(s)).toBe('FIT CO')
    expect(dutiesChargesOf(s)).toBe(100)
    expect(dutiesStatusOf(s)).toBe('COMPLETE')
    const blankFit = ship({ emailDuties, fit: fit({}) })
    expect(shipperCompanyOf(blankFit)).toBe('MAIL CO')
    expect(dutiesChargesOf(blankFit)).toBe(5460.8)
  })
  it('keeps live tracking contents ahead of the email description', () => {
    expect(productOf(ship({ emailDuties, tracking: { contents: 'FROM FEDEX' } as Shipment['tracking'] }))).toBe('FROM FEDEX')
  })
  it('shows nothing extra for a shipment with no duty mail', () => {
    const s = ship()
    expect(cell(s, 'Duties and taxes charges')).toBe(NONE)
    expect(cell(s, 'Shipper company')).toBe(NONE)
  })
  it('counts email-only shipments in the payment box, the shipper list and the shipper filter', () => {
    const a = ship({ emailDuties })
    const b = ship({ id: '2', trackingNumber: '223456789012' })
    expect(inBox(a, 'payment')).toBe(true)
    expect(inBox(b, 'payment')).toBe(false)
    expect(shipperCompanies([a, b]).map(o => [o.name, o.count])).toEqual([['MAIL CO', 1], ['No shipper company', 1]])
    expect(filterShipments([a, b], '', 'all', 'mail co').map(s => s.id)).toEqual(['123456789012'])
  })
})

describe('the mailbox script reads the two mails', () => {
  // The script is plain Apps Script. Its functions are loaded as they are, without Google's services.
  const ctx: Record<string, unknown> = {}
  runInNewContext(readFileSync('scripts/fedex-gmail/Code.gs', 'utf8'), ctx)
  const parse = ctx.parseDutyMail as (subject: string, body: string) => Record<string, unknown> | null

  it('reads a notification laid out as a table', () => {
    const body = [
      'The Details of the consignment:', '| AWB: | 123456789012 |', '| Shipper name: | ACME INTELLIGENCE |',
      '| Shipper address: | 1 SOME ROAD, SOME TOWN |', '| Consignee name: | OUR COMPANY |',
      '| Description of commodities: | SMART SWITCHES |', '| Reference | |', '| Total Payable on Delivery: | 5461 |',
    ].join('\n')
    expect(parse('ROD Duty Notification: AWB# 123456789012', body)).toEqual({
      kind: 'rod', trackingNumber: '123456789012', shipperCompany: 'ACME INTELLIGENCE', description: 'SMART SWITCHES', totalPayable: 5461,
    })
  })
  it('reads a notification laid out as plain lines, and never picks up the address', () => {
    const body = 'Shipper name: ACME LTD\nShipper address: 1 SOME ROAD\nDescription of commodities: KNOBS\nTotal Payable on Delivery: 13,360'
    const out = parse('ROD Duty Notification: AWB# 123456789012', body)!
    expect(out).toMatchObject({ shipperCompany: 'ACME LTD', description: 'KNOBS', totalPayable: 13360 })
    expect(JSON.stringify(out)).not.toMatch(/ROAD/)
  })
  it('reads the exact amount from the payment-due mail and ignores its pay link', () => {
    const body = 'Hi, SOMEONE . Your duties are due. Tracking ID [123456789012](https://x/y?z=1)\n| | Payment due INR 5460.8 | |\n[PAY NOW](https://www.fedex.com/fit/?u=secret)'
    const out = parse('Import charge payment due for your FedEx shipment 123456789012', body)!
    expect(out).toEqual({ kind: 'due', trackingNumber: '123456789012', amount: 5460.8 })
    expect(JSON.stringify(out)).not.toMatch(/secret|SOMEONE/)
  })
  it('skips other mail and mail it cannot read', () => {
    expect(parse('Your shipment was delivered 123456789012', 'x')).toBeNull()
    expect(parse('ROD Duty Notification: AWB# none', 'x')).toBeNull()
    expect(parse('Import charge payment due for your FedEx shipment 123456789012', 'no amount here')).toBeNull()
  })
})
