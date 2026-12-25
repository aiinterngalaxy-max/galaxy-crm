import { describe, it, expect } from 'vitest'
import { readBills, readLedgers, crossCheck, parseBills, parseLedgers, parseCompanies, isoDate, amount, diff, tallyError, billsRequest, ledgersRequest } from './lib.mjs'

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

// ── Invoices ─────────────────────────────────────────────────────────────────────────────────────────────
// Modelled on real invoices 378 (Courier, 8 stock lines + "GST Apply" + round-off ledger lines), 360/374 (no
// dispatch) and 379 (Self). The XML tag names are the documented Tally ones; confirm them with `--probe`.
import { parseInvoices, alterIds, maxAlterId, quantity, invoicesRequest, syncKinds, currentCompanyRequest, parseCurrentCompany, sameCompany, companyGuard } from './lib.mjs'

const line = (name, qty, desc) => `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>${name}</STOCKITEMNAME>` +
  (desc ? `<BASICUSERDESCRIPTION.LIST TYPE="String"><BASICUSERDESCRIPTION>${desc}</BASICUSERDESCRIPTION></BASICUSERDESCRIPTION.LIST>` : '') +
  `<BILLEDQTY>${qty}</BILLEDQTY><AMOUNT>-1.00</AMOUNT><ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>Sales</LEDGERNAME></ACCOUNTINGALLOCATIONS.LIST></ALLINVENTORYENTRIES.LIST>`
const voucher = (o, lines) => `<VOUCHER VCHTYPE="Sales" ACTION="Create"><GUID>${o.guid}</GUID><ALTERID>${o.alter}</ALTERID>` +
  `<DATE>${o.date}</DATE><VOUCHERNUMBER>${o.no}</VOUCHERNUMBER><PARTYLEDGERNAME>${o.party}</PARTYLEDGERNAME>` +
  `${o.via ? `<BASICSHIPPEDBY>${o.via}</BASICSHIPPEDBY>` : ''}${o.cancelled ? '<ISCANCELLED>Yes</ISCANCELLED>' : ''}` +
  `${lines}<LEDGERENTRIES.LIST><LEDGERNAME>GST Apply</LEDGERNAME><AMOUNT>2478.00</AMOUNT></LEDGERENTRIES.LIST></VOUCHER>`

const INV378 = voucher({ guid: 'g-378', alter: 900, date: '20261204', no: '378', party: 'Ashish Diwan', via: 'Courier' },
  line('Switch', '15.00 Nos', '6A') + line('Switch', '10.00 Nos', '16A') + line('6A Socket - Norisys', '10.00 Nos') +
  line('Plates', '6.00 Nos', 'Plate 2 Module'))
const INV379 = voucher({ guid: 'g-379', alter: 905, date: '20261205', no: '379', party: 'Naad Saiyed', via: 'Self' },
  line('Plastic Frame', '21.00 Nos.', 'Rose Gold') + line('Back Box', '3.00 Nos.'))
const INV360 = voucher({ guid: 'g-360', alter: 880, date: '20261204', no: '360', party: 'Naad Saiyed' }, line('Back Box', '3.00 Nos.', 'Back Box'))

describe('invoice parsing', () => {
  const r = parseInvoices(`<ENVELOPE>${INV378}${INV379}${INV360}</ENVELOPE>`)
  it('reads client, date, number and how it was sent', () => {
    expect(r.map(x => [x.voucherNo, x.party, x.date, x.dispatchedThrough])).toEqual([
      ['378', 'Ashish Diwan', '2026-12-04', 'Courier'], ['379', 'Naad Saiyed', '2026-12-05', 'Self'], ['360', 'Naad Saiyed', '2026-12-04', undefined]])
  })
  it('keeps stock lines only: product, its description line, quantity, unit (GST/round-off ledgers never appear)', () => {
    expect(r[0].items).toEqual([
      { name: 'Switch', description: '6A', qty: 15, unit: 'Nos' },
      { name: 'Switch', description: '16A', qty: 10, unit: 'Nos' },
      { name: '6A Socket - Norisys', qty: 10, unit: 'Nos' },
      { name: 'Plates', description: 'Plate 2 Module', qty: 6, unit: 'Nos' },
    ])
    expect(JSON.stringify(r)).not.toMatch(/GST|2478|AMOUNT|Sales/)
    expect(r[1].items[0].unit).toBe('Nos') // "Nos." and "Nos" are the same unit
  })
  it('whitelist: nothing but the agreed fields', () => {
    expect(Object.keys(r[0]).sort()).toEqual(['date', 'dispatchedThrough', 'id', 'items', 'party', 'voucherNo'])
    expect(Object.keys(r[2]).sort()).toEqual(['date', 'id', 'items', 'party', 'voucherNo'])
  })
  it('skips cancelled vouchers, vouchers with no stock lines, and ones with no GUID', () => {
    const cancelled = voucher({ guid: 'g-x', alter: 1, date: '20261201', no: '1', party: 'P', cancelled: true }, line('A', '1 Nos'))
    const noStock = voucher({ guid: 'g-y', alter: 2, date: '20261201', no: '2', party: 'P' }, '')
    const noGuid = INV360.replace('<GUID>g-360</GUID>', '')
    expect(parseInvoices(cancelled + noStock + noGuid)).toEqual([])
  })
  it('ids are stable per voucher (GUID), not per invoice number', () => {
    expect(parseInvoices(INV360)[0].id).toBe(r[2].id)
    expect(new Set(r.map(x => x.id)).size).toBe(3)
  })
  it('alter ids and quantities', () => {
    expect(alterIds(INV378 + INV379)).toEqual([900, 905])
    expect(maxAlterId(INV378 + INV379)).toBe(905)
    expect(maxAlterId('<ENVELOPE/>')).toBe(0)
    expect(quantity('6.00 Nos.')).toEqual({ qty: 6, unit: 'Nos' })
    expect(quantity('abc')).toBeUndefined()
  })
  it('request asks for dispatch + stock lines but never amounts or addresses', () => {
    const x = invoicesRequest({})
    expect(x).toContain('BasicShippedBy')
    expect(x).toContain('AllInventoryEntries.StockItemName')
    expect(x).not.toMatch(/Amount|Address|Rate/i)
    expect(x).toContain('<TALLYREQUEST>Export</TALLYREQUEST>')
    expect(x).not.toMatch(/SVFROMDATE|SVTODATE/) // Tally ignores them for this request; none are sent
    expect(x).not.toContain('GalaxyNewer')
    expect(invoicesRequest({ alterAbove: 7 })).toContain('$AlterID &gt; 7')
  })
})

describe('voucher fallbacks and probe report', () => {
  const noGuidTag = `<ENVELOPE><COLLECTION><VOUCHER REMOTEID="abc-0000001" VCHTYPE="Sales" ACTION="Create"><DATE TYPE="Date">20261204</DATE><VOUCHERNUMBER TYPE="String">378</VOUCHERNUMBER><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><PARTYLEDGERNAME TYPE="String">Ashish Diwan</PARTYLEDGERNAME><ALTERID TYPE="Number"> 900</ALTERID>` +
    `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Switch</STOCKITEMNAME><BILLEDQTY> 15.00 Nos</BILLEDQTY></ALLINVENTORYENTRIES.LIST></VOUCHER></COLLECTION></ENVELOPE>`
  it('uses the REMOTEID attribute when there is no GUID tag, and reads tags that carry TYPE attributes', () => {
    const [r] = parseInvoices(noGuidTag)
    expect(r).toMatchObject({ voucherNo: '378', party: 'Ashish Diwan', date: '2026-12-04', items: [{ name: 'Switch', qty: 15, unit: 'Nos' }] })
    expect(alterIds(noGuidTag)).toEqual([900])
  })
  it('report lists tag names and the key values', async () => {
    const { voucherReport } = await import('./lib.mjs')
    const rep = voucherReport(noGuidTag)
    expect(rep).toContain('tag names')
    expect(rep).toContain('ALLINVENTORYENTRIES.LIST')
    expect(rep).toContain('PARTYLEDGERNAME=Ashish Diwan')
    expect(rep).toContain('first stock line: name=Switch qty=15.00 Nos')
    expect(voucherReport('<ENVELOPE/>')).toMatch(/no Sales voucher/)
  })
})

describe('bills vs ledgers cross-check', () => {
  const bills = readBills(`<ENVELOPE>
<BILLFIXED><BILLDATE>1-Apr-2026</BILLDATE><BILLREF>1</BILLREF><BILLPARTY>Acme</BILLPARTY></BILLFIXED><BILLCL>-1,000.00</BILLCL>
<BILLFIXED><BILLDATE>2-Apr-2026</BILLDATE><BILLREF>2</BILLREF><BILLPARTY>Acme</BILLPARTY></BILLFIXED><BILLCL>-500.00</BILLCL>
<BILLFIXED><BILLDATE>3-Apr-2026</BILLDATE><BILLREF>3</BILLREF><BILLPARTY>Zed</BILLPARTY></BILLFIXED><BILLCL>300.00</BILLCL>
<BILLFIXED><BILLDATE>3-Apr-2026</BILLDATE><BILLREF>4</BILLREF><BILLPARTY>Ghost</BILLPARTY></BILLFIXED><BILLCL>-5.00</BILLCL></ENVELOPE>`)
  const ledgers = readLedgers(`<ENVELOPE><LEDGER NAME="Acme"><PARENT>Sundry Debtors</PARENT><CLOSINGBALANCE>-1,500.00</CLOSINGBALANCE></LEDGER>
<LEDGER NAME="Zed"><PARENT>Sundry Debtors</PARENT><CLOSINGBALANCE>-200.00</CLOSINGBALANCE></LEDGER>
<LEDGER NAME="Idle"><PARENT>Sundry Debtors</PARENT><CLOSINGBALANCE>-40.00</CLOSINGBALANCE></LEDGER></ENVELOPE>`)
  it('keeps the sign and the parent', () => {
    expect(bills.map(b => b.signed)).toEqual([-1000, -500, 300, -5])
    expect(ledgers[0]).toMatchObject({ name: 'Acme', parent: 'Sundry Debtors', signed: -1500 })
  })
  it('finds matches, differences (an advance), unknown parties and idle balances', () => {
    const c = crossCheck(bills, ledgers)
    expect(c.matched).toBe(1)
    expect(c.mismatched).toEqual([{ party: 'Zed', billSum: 300, ledger: -200, diff: -500 }])
    expect(c.noLedger.map(r => r.party)).toEqual(['Ghost'])
    expect(c.ledgersWithoutBills.map(l => l.name)).toEqual(['Idle'])
  })
})

describe('what the agent sends', () => {
  it('is invoices and ledgers unless config.json says otherwise', () => {
    expect(syncKinds(undefined)).toEqual(['ledgers', 'invoices'])
    expect(syncKinds(['invoices'])).toEqual(['invoices'])
    expect(syncKinds(['invoices', 'ledgers', 'outstandings'])).toEqual(['outstandings', 'ledgers', 'invoices'])
    expect(syncKinds(['nonsense'])).toEqual([])
  })
})

describe('which company is Tally answering for', () => {
  it('asks a one-day Day Book without naming a company, so Tally answers for the selected one', () => {
    const x = currentCompanyRequest('20261225')
    expect(x).toContain('<ID>Day Book</ID>')
    expect(x).toContain('<SVFROMDATE>20261225</SVFROMDATE><SVTODATE>20261225</SVTODATE>')
    expect(x).not.toContain('SVCURRENTCOMPANY')
  })
  it('reads the echoed company name, entities decoded, and returns empty when the reply does not say', () => {
    expect(parseCurrentCompany('<ENVELOPE><DESC><STATICVARIABLES><SVCURRENTCOMPANY>Galaxy Home Automation * * *</SVCURRENTCOMPANY></STATICVARIABLES></DESC></ENVELOPE>')).toBe('Galaxy Home Automation * * *')
    expect(parseCurrentCompany('<SVCURRENTCOMPANY> Smith &amp; Sons </SVCURRENTCOMPANY>')).toBe('Smith & Sons')
    expect(parseCurrentCompany('<ENVELOPE></ENVELOPE>')).toBe('')
  })
  it('compares names ignoring case and spacing, but not asterisks', () => {
    expect(sameCompany('Galaxy  Home Automation * * *', ' galaxy home automation * * * ')).toBe(true)
    expect(sameCompany('Galaxy Home Automation *', 'Galaxy Home Automation * * *')).toBe(false)
  })
  const STAR = 'Galaxy Home Automation * * *'
  it('a company named in config.json must be the one open in Tally', () => {
    expect(companyGuard({ pinned: STAR, actual: STAR })).toEqual({ action: 'ok', changed: false })
    const g = companyGuard({ pinned: STAR, actual: 'Galaxy Home Automation LLP', remembered: STAR, accept: true })
    expect(g.action).toBe('refuse') // --accept-company does not override a name written in config.json
    expect(g.message).toMatch(/^Sync paused: .*"Galaxy Home Automation \* \* \*".*"Galaxy Home Automation LLP"/)
    expect(g.message.length).toBeLessThan(200)
  })
  it('with no company in config.json, a switch pauses until accepted, and then forces a full re-sync', () => {
    const g = companyGuard({ actual: 'Galaxy Home Automation LLP', remembered: STAR })
    expect(g.action).toBe('refuse')
    expect(g.message).toContain('--accept-company')
    expect(g.message.length).toBeLessThan(220)
    expect(companyGuard({ actual: 'Galaxy Home Automation LLP', remembered: STAR, accept: true })).toEqual({ action: 'ok', changed: true })
  })
  it('first run, same company, and an unreadable reply never block the sync', () => {
    expect(companyGuard({ actual: STAR })).toEqual({ action: 'ok', changed: false })
    expect(companyGuard({ actual: STAR, remembered: STAR })).toEqual({ action: 'ok', changed: false })
    expect(companyGuard({ pinned: STAR, actual: '', remembered: 'Other' })).toEqual({ action: 'ok', changed: false })
  })
  it('changing the company in config.json (and selecting it) counts as a change, so it re-syncs fully', () => {
    expect(companyGuard({ pinned: 'B Co', actual: 'B Co', remembered: 'A Co' })).toEqual({ action: 'ok', changed: true })
  })
})
