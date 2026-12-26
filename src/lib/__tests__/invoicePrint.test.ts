import { describe, it, expect } from 'vitest'
import { renderInvoiceHtml } from '../../modules/accounts/invoicePrint'
import type { TallyInvoice } from '../../modules/accounts/tallyView'

const inv: TallyInvoice = {
  id: 'abc', voucherNo: '379', date: '2026-12-05', party: 'Naad Saiyed', dispatchedThrough: 'By Majid', dispatchDocNo: 'AWB 123',
  items: [
    { name: 'Switch', description: '6A', qty: 15, unit: 'Nos' },
    { name: 'Plates', qty: 6, unit: 'Nos.' },
  ],
}

describe('readable invoice page', () => {
  const html = renderInvoiceHtml(inv, 'Galaxy Home Automation * * *')
  it('shows client, number, date, how it was sent and every product with its quantity', () => {
    expect(html).toContain('Naad Saiyed')
    expect(html).toContain('379')
    expect(html).toContain('5-Dec-26')
    expect(html).toContain('By Majid')
    expect(html).toContain('AWB 123')
    expect(html).toContain('<b>Switch</b><i>6A</i>')
    expect(html).toContain('15.00 Nos.')
    expect(html).toContain('6.00 Nos.')
    expect(html).toContain('21.00 Nos.') // total
  })
  it('has no rate/amount columns and says it is a copy, not the tax invoice', () => {
    expect(html.replace(/<div class="fine">[\s\S]*?<\/div>/, '')).not.toMatch(/Rate|Amount|₹/) // only the footer sentence may mention them
    expect(html).toContain('COPY FROM TALLY')
    expect(html).toContain('open Tally for the tax invoice')
    expect(html).toContain('recorded in Galaxy Home Automation * * *')
  })
  it('has a screen-only print button and no auto-print', () => {
    expect(html).toContain('id="print-btn"')
    expect(html).toContain('@media print { .toolbar { display: none; } }')
    expect(html).not.toContain('window.print()},300')
  })
  it('escapes everything it prints, and leaves the "sent via" blank when Tally recorded none', () => {
    const h = renderInvoiceHtml({ ...inv, party: '<img src=x onerror=alert(1)>', dispatchedThrough: undefined, dispatchDocNo: undefined,
      items: [{ name: '<b>x</b>', description: '"q"', qty: 1 }] })
    expect(h).not.toContain('<img src=x')
    expect(h).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(h).toContain('&lt;b&gt;x&lt;/b&gt;')
    expect(h).not.toContain('Not recorded')
    expect(h).toContain('1.00 Nos.')
  })
})
