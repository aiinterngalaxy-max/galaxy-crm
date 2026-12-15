import { describe, it, expect } from 'vitest'
import { parseBills, parseLedgers, parseCompanies, isoDate, amount, diff, tallyError, billsRequest, ledgersRequest } from './lib.mjs'

const BILLS = `<ENVELOPE>
<BILLFIXED><BILLDATE>1-Apr-2026</BILLDATE><BILLREF>INV/001</BILLREF><BILLPARTY>Acme &amp; Co</BILLPARTY></BILLFIXED>
<BILLCL>-12,345.50</BILLCL><BILLDUE>30-Apr-2026</BILLDUE><BILLOVERDUE>20</BILLOVERDUE>
<BILLFIXED><BILLDATE>5-May-26</BILLDATE><BILLREF>INV/002</BILLREF><BILLPARTY>Zed</BILLPARTY></BILLFIXED>
<BILLCL>800.00</BILLCL>
<BILLFIXED><BILLDATE>5-May-26</BILLDATE><BILLREF>PAID</BILLREF><BILLPARTY>Zed</BILLPARTY></BILLFIXED>
<BILLCL>0.00</BILLCL>
</ENVELOPE>`

describe('tally parsing', () => {
  it('reads pending bills, keeps magnitude, decodes names, skips zero balances', () => {
    const r = parseBills(BILLS, 'receivable')
    expect(r).toHaveLength(2)
    expect(r[0]).toMatchObject({ party: 'Acme & Co', billRef: 'INV/001', pending: 12345.5, billDate: '2026-04-01', dueDate: '2026-04-30', kind: 'receivable' })
    expect(r[1].dueDate).toBeUndefined()
    expect(r[1].billDate).toBe('2026-05-05')
    expect(r[0].id).toMatch(/^[a-f0-9]{40}$/)
  })
  it('keeps only whitelisted fields', () => {
    expect(Object.keys(parseBills(BILLS, 'payable')[0]).sort()).toEqual(['billDate', 'billRef', 'dueDate', 'id', 'kind', 'party', 'pending'])
  })
  it('reads ledgers; negative = Dr', () => {
    const xml = `<ENVELOPE><LEDGER NAME="Cash"><PARENT>Cash-in-Hand</PARENT><CLOSINGBALANCE>-5,000.00</CLOSINGBALANCE></LEDGER>
      <LEDGER NAME="Vendor X"><CLOSINGBALANCE>250.25</CLOSINGBALANCE></LEDGER></ENVELOPE>`
    const l = parseLedgers(xml, 'Bank Accounts')
    expect(l.map(x => [x.name, x.balance, x.side, x.group])).toEqual([['Cash', 5000, 'Dr', 'Bank Accounts'], ['Vendor X', 250.25, 'Cr', 'Bank Accounts']])
    expect(Object.keys(l[0]).sort()).toEqual(['balance', 'group', 'id', 'name', 'side'])
  })
  it('strips illegal control chars Tally emits', () => {
    expect(parseBills(BILLS.replace('Zed', 'Z&#4;ed'), 'receivable')[1].party).toBe('Zed')
  })
  it('dates and amounts', () => {
    expect(isoDate('20260401')).toBe('2026-04-01')
    expect(isoDate('31-Feb-2026')).toBeUndefined()
    expect(isoDate('')).toBeUndefined()
    expect(amount('1,200.00 Cr')).toBe(1200)
    expect(amount('')).toBeUndefined()
  })
  it('companies and errors', () => {
    expect(parseCompanies('<COMPANY NAME="x"><NAME>Galaxy Home</NAME></COMPANY>')).toEqual(['Galaxy Home'])
    expect(tallyError('<RESPONSE><LINEERROR>Could not set SVCurrentCompany</LINEERROR></RESPONSE>')).toContain('SVCurrentCompany')
  })
  it('requests are export-only and escape input', () => {
    expect(billsRequest('receivable', 'A & B')).toContain('<TALLYREQUEST>Export</TALLYREQUEST>')
    expect(billsRequest('receivable', 'A & B')).toContain('A &amp; B')
    expect(ledgersRequest('Sundry Debtors')).not.toMatch(/Import/i)
  })
})

describe('diff', () => {
  const a = { id: 'a', party: 'P', pending: 1 }
  const b = { id: 'b', party: 'Q', pending: 2 }
  it('first run sends everything', () => expect(diff([a, b], {}).upserts).toHaveLength(2))
  it('second run sends only changes and removals', () => {
    const first = diff([a, b], {})
    const second = diff([{ ...a, pending: 9 }], first.next)
    expect(second.upserts).toEqual([{ ...a, pending: 9 }])
    expect(second.removed).toEqual(['b'])
    expect(diff([a, b], first.next).upserts).toEqual([])
  })
})
