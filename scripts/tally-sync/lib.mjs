// Pure helpers for the Tally → CRM sync agent: build Tally XML requests, read the replies, keep only the
// whitelisted fields, and work out what changed since the last run. No network or file access here, so it
// can be unit-tested (lib.test.mjs).
import { createHash } from 'node:crypto'

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export const sha1 = s => createHash('sha1').update(s).digest('hex')
const fingerprint = rec => sha1(JSON.stringify(Object.keys(rec).sort().map(k => [k, rec[k]])))

// ── Requests (read-only: every one is a TALLYREQUEST "Export") ────────────────────────────────────────────

function envelope(inner, company) {
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST>${inner.header}</HEADER>` +
    `<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>` +
    (company ? `<SVCURRENTCOMPANY>${esc(company)}</SVCURRENTCOMPANY>` : '') + (inner.vars ?? '') +
    `</STATICVARIABLES>${inner.desc ?? ''}</DESC></BODY></ENVELOPE>`
}

/** Tally's own "Bills Receivable" / "Bills Payable" report: one row per pending bill. */
export function billsRequest(kind, company) {
  const report = kind === 'receivable' ? 'Bills Receivable' : 'Bills Payable'
  return envelope({ header: `<TYPE>Data</TYPE><ID>${report}</ID>` }, company)
}

/** Closing balance of every ledger under one group (and its sub-groups). */
export function ledgersRequest(group, company) {
  const name = 'GalaxyLedgers'
  return envelope({
    header: `<TYPE>Collection</TYPE><ID>${name}</ID>`,
    desc: `<TDL><TDLMESSAGE><COLLECTION NAME="${name}" ISMODIFY="No"><TYPE>Ledger</TYPE>` +
      `<CHILDOF>${esc(group)}</CHILDOF><BELONGSTO>Yes</BELONGSTO>` +
      `<FETCH>Name, Parent, ClosingBalance</FETCH></COLLECTION></TDLMESSAGE></TDL>`,
  }, company)
}

/**
 * Sales vouchers (invoices) with the fields the CRM keeps: client, date, number, "Dispatched through" / dispatch
 * doc no, and each stock line (item, its description line, quantity). Amounts, addresses and tax/round-off ledger
 * lines are deliberately not requested.
 *
 * Verified on a real TallyPrime: Tally ignores SVFROMDATE/SVTODATE for this collection and returns the whole
 * current period, so no dates are sent. `alterAbove` (verified to filter correctly) limits the reply to vouchers
 * created or edited since that AlterID — the normal 15-minute run; a full read is only needed once a day.
 */
export function invoicesRequest({ company, alterAbove }) {
  const name = 'GalaxyInvoices'
  const filters = ['GalaxyIsSales', ...(alterAbove != null ? ['GalaxyNewer'] : [])].join(', ')
  return envelope({
    header: `<TYPE>Collection</TYPE><ID>${name}</ID>`,
    desc: `<TDL><TDLMESSAGE><COLLECTION NAME="${name}" ISMODIFY="No"><TYPE>Voucher</TYPE>` +
      `<FETCH>GUID, AlterID, Date, VoucherNumber, VoucherTypeName, PartyLedgerName, IsCancelled, IsOptional, ` +
      `BasicShippedBy, BasicShipDocumentNo, ` +
      `AllInventoryEntries.StockItemName, AllInventoryEntries.BilledQty, AllInventoryEntries.BasicUserDescription</FETCH>` +
      `<FILTERS>${filters}</FILTERS></COLLECTION>` +
      `<SYSTEM TYPE="Formulae" NAME="GalaxyIsSales">$$IsSales:$VoucherTypeName</SYSTEM>` +
      (alterAbove != null ? `<SYSTEM TYPE="Formulae" NAME="GalaxyNewer">$AlterID &gt; ${Number(alterAbove)}</SYSTEM>` : '') +
      `</TDLMESSAGE></TDL>`,
  }, company)
}

/** Lists the open companies; used to tell "Tally is up" from "the company isn't loaded". */
export function companiesRequest() {
  return envelope({
    header: `<TYPE>Collection</TYPE><ID>GalaxyCompanies</ID>`,
    desc: `<TDL><TDLMESSAGE><COLLECTION NAME="GalaxyCompanies" ISMODIFY="No"><TYPE>Company</TYPE><FETCH>Name</FETCH></COLLECTION></TDLMESSAGE></TDL>`,
  })
}

/**
 * A one-day Day Book with no company named. Tally answers for the company that is *selected* in it (a bad or unopened
 * name in config.json is silently ignored) and echoes that company's name in SVCURRENTCOMPANY, so this is how the
 * agent finds out whose data it is about to copy.
 */
export function currentCompanyRequest(day) {
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>Day Book</ID></HEADER>` +
    `<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>` +
    `<SVFROMDATE>${day}</SVFROMDATE><SVTODATE>${day}</SVTODATE></STATICVARIABLES></DESC></BODY></ENVELOPE>`
}

// ── Reading replies ───────────────────────────────────────────────────────────────────────────────────

/** Tally can emit characters XML forbids (&#4; and friends); drop them, then decode the common entities. */
export function clean(xml) {
  return xml.replace(/&#(?:[0-8]|1[1-2]|1[4-9]|2[0-9]|3[0-1]);/g, '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
}
const decode = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'))
  return m ? decode(m[1]).trim() : ''
}

/** Tally amounts: "-12,345.50", "12345.5 Dr", "1,200.00 Cr", "". Returns a number or undefined. */
export function amount(s) {
  const t = String(s ?? '').trim()
  if (!t) return undefined
  const n = parseFloat(t.replace(/,/g, '').replace(/\s*(Dr|Cr)\s*$/i, ''))
  return Number.isFinite(n) ? n : undefined
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }
/** "1-Apr-2026" / "01-Apr-26" / "20260401" → "2026-04-01"; anything else → undefined. */
export function isoDate(s) {
  const t = String(s ?? '').trim()
  let y, m, d
  let x = t.match(/^(\d{4})(\d{2})(\d{2})$/)
  if (x) { y = +x[1]; m = +x[2]; d = +x[3] }
  else if ((x = t.match(/^(\d{1,2})-([A-Za-z]{3})[a-z]*-(\d{2}|\d{4})$/))) {
    d = +x[1]; m = MONTHS[x[2].toLowerCase()]; y = +x[3]; if (y < 100) y += 2000
  } else return undefined
  const dt = new Date(Date.UTC(y, (m || 0) - 1, d))
  if (!m || dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return undefined
  return dt.toISOString().slice(0, 10)
}

/**
 * Bills Receivable / Payable report → one record per pending bill. In Tally's export, money we are owed
 * (debit) is negative, so the magnitude is kept and the direction comes from which report was asked for.
 * The report is a flat run of <BILLFIXED> (date, ref, party) … <BILLCL> (pending) <BILLDUE> (due date).
 */
export function readBills(xml) {
  const x = clean(xml)
  const out = []
  const re = /<BILLFIXED>([\s\S]*?)<\/BILLFIXED>([\s\S]*?)(?=<BILLFIXED>|<\/ENVELOPE>|$)/g
  for (const m of x.matchAll(re)) {
    const party = tag(m[1], 'BILLPARTY')
    const billRef = tag(m[1], 'BILLREF')
    const signed = amount(tag(m[2], 'BILLCL'))
    if (!party || !billRef || signed === undefined) continue
    out.push({ party, billRef, signed, billDate: isoDate(tag(m[1], 'BILLDATE')), dueDate: isoDate(tag(m[2], 'BILLDUE')) })
  }
  return out
}

export function parseBills(xml, kind) {
  const out = []
  for (const b of readBills(xml)) {
    const pending = Math.abs(b.signed)
    if (pending === 0) continue
    const rec = { kind, party: b.party, billRef: b.billRef, pending: Math.round(pending * 100) / 100 }
    if (b.billDate) rec.billDate = b.billDate
    if (b.dueDate) rec.dueDate = b.dueDate
    rec.id = sha1(['bill', kind, b.party, b.billRef, b.billDate ?? ''].join('|'))
    out.push(rec)
  }
  return out
}

/** Ledger collection → { name, group, balance (always ≥ 0), side: 'Dr' | 'Cr' }. Tally exports debits as negative. */
export function readLedgers(xml) {
  const x = clean(xml)
  const out = []
  for (const m of x.matchAll(/<LEDGER\b([^>]*)>([\s\S]*?)<\/LEDGER>/g)) {
    const nameAttr = m[1].match(/NAME="([^"]*)"/)
    const name = decode(nameAttr ? nameAttr[1] : tag(m[2], 'NAME')).trim()
    if (!name) continue
    const rawText = tag(m[2], 'CLOSINGBALANCE')
    out.push({ name, parent: tag(m[2], 'PARENT'), signed: amount(rawText) ?? 0, rawText })
  }
  return out
}

export function parseLedgers(xml, groupLabel) {
  return readLedgers(xml).map(l => ({
    name: l.name,
    group: groupLabel,
    balance: Math.round(Math.abs(l.signed) * 100) / 100,
    side: l.signed < 0 ? 'Dr' : 'Cr',
    id: sha1(['ledger', l.name].join('|')),
  }))
}

/**
 * Cross-check bills against ledger balances. For each party the signed sum of its pending bills should equal its
 * ledger's closing balance (same sign convention: debit negative). Differences mean on-account receipts/advances,
 * opening balances without a bill, or a mixed-up sign. Pure; used by `node sync.mjs --check`.
 */
export function crossCheck(bills, ledgers) {
  const r2 = n => Math.round(n * 100) / 100
  const sumBy = new Map()
  for (const b of bills) sumBy.set(b.party, r2((sumBy.get(b.party) ?? 0) + b.signed))
  const byName = new Map(ledgers.map(l => [l.name, l]))
  const rows = []
  for (const [party, billSum] of sumBy) {
    const l = byName.get(party)
    rows.push({ party, billSum, ledger: l ? r2(l.signed) : null, diff: l ? r2(l.signed - billSum) : null })
  }
  const matched = rows.filter(r => r.diff !== null && Math.abs(r.diff) < 0.01).length
  const mismatched = rows.filter(r => r.diff !== null && Math.abs(r.diff) >= 0.01).sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))
  const noLedger = rows.filter(r => r.diff === null)
  const billParties = new Set(sumBy.keys())
  return { parties: rows.length, matched, mismatched, noLedger, ledgersWithoutBills: ledgers.filter(l => Math.abs(l.signed) >= 0.01 && !billParties.has(l.name)) }
}

export function parseCompanies(xml) {
  return [...clean(xml).matchAll(/<COMPANY\b[^>]*>([\s\S]*?)<\/COMPANY>/g)].map(m => tag(m[1], 'NAME')).filter(Boolean)
}

/** Tally answers some failures with 200 and <LINEERROR> / <RESPONSE>. */
export function tallyError(xml) {
  const e = xml.match(/<LINEERROR>([\s\S]*?)<\/LINEERROR>/i)
  return e ? decode(e[1]).trim() : ''
}

/** "15.00 Nos", "6.00 Nos.", "1,200 Pcs" → { qty: 15, unit: 'Nos' }; anything without a leading number → undefined. */
export function quantity(s) {
  const m = String(s ?? '').trim().match(/^(-?[\d,]*\.?\d+)\s*(.*)$/)
  if (!m) return undefined
  const qty = parseFloat(m[1].replace(/,/g, ''))
  if (!Number.isFinite(qty)) return undefined
  return { qty, unit: m[2].replace(/\s*=.*$/, '').replace(/\.+$/, '').trim() }
}

/**
 * Voucher export → one record per live sales invoice: { id, voucherNo, date, party, dispatchedThrough?,
 * dispatchDocNo?, items: [{ name, description?, qty, unit? }] }. Only stock lines become items, so tax ledgers
 * ("GST Apply") and round-off never appear. Cancelled / optional vouchers are skipped; so is anything without a
 * GUID, a date, a client or at least one stock line. The variant of a product ("Rose Gold", "Plate 2 Module")
 * is Tally's item description line, kept as `description`.
 */
export function parseInvoices(xml) {
  const out = []
  for (const m of clean(xml).matchAll(/<VOUCHER\b([^>]*)>([\s\S]*?)<\/VOUCHER>/g)) {
    const v = m[2]
    if (/^yes$/i.test(tag(v, 'ISCANCELLED')) || /^yes$/i.test(tag(v, 'ISOPTIONAL'))) continue
    const guid = tag(v, 'GUID') || (m[1].match(/REMOTEID="([^"]+)"/) ?? [])[1] || ''
    const date = isoDate(tag(v, 'DATE'))
    const party = tag(v, 'PARTYLEDGERNAME')
    const items = []
    for (const e of v.matchAll(/<((?:ALL)?INVENTORYENTRIES\.LIST)\b[^>]*>([\s\S]*?)<\/\1>/g)) {
      const name = tag(e[2], 'STOCKITEMNAME')
      const q = quantity(tag(e[2], 'BILLEDQTY') || tag(e[2], 'ACTUALQTY'))
      if (!name || !q || q.qty <= 0) continue
      const description = [...e[2].matchAll(/<BASICUSERDESCRIPTION>([^<]*)<\/BASICUSERDESCRIPTION>/g)]
        .map(d => decode(d[1]).trim()).filter(Boolean).join(' ')
      const it = { name, qty: q.qty }
      if (description) it.description = description
      if (q.unit) it.unit = q.unit
      items.push(it)
    }
    if (!guid || !date || !party || items.length === 0) continue
    const rec = { id: sha1(['invoice', guid].join('|')), voucherNo: tag(v, 'VOUCHERNUMBER'), date, party }
    const via = tag(v, 'BASICSHIPPEDBY')
    const doc = tag(v, 'BASICSHIPDOCUMENTNO')
    if (via) rec.dispatchedThrough = via
    if (doc) rec.dispatchDocNo = doc
    rec.items = items
    out.push(rec)
  }
  return out
}

/**
 * Text report for --probe about the first Sales voucher in a reply: which tag names Tally used (names only, no
 * data) and the values of the few fields we keep. Lets us see exactly where client / dispatch / stock lines live.
 */
export function voucherReport(xml) {
  for (const m of clean(xml).matchAll(/<VOUCHER\b([^>]*)>([\s\S]*?)<\/VOUCHER>/g)) {
    const [, attrs, v] = m
    if (!/VCHTYPE="Sales"/.test(attrs) && tag(v, 'VOUCHERTYPENAME') !== 'Sales') continue
    const names = [...new Set([...v.matchAll(/<([A-Z][A-Z0-9]*(?:\.[A-Z0-9]+)*)\b/g)].map(x => x[1]))]
    const lists = {}
    for (const e of v.matchAll(/<((?:ALL)?INVENTORYENTRIES\.LIST)\b/g)) lists[e[1]] = (lists[e[1]] ?? 0) + 1
    const first = v.match(/<((?:ALL)?INVENTORYENTRIES\.LIST)\b[^>]*>([\s\S]*?)<\/\1>/)
    const val = k => tag(v, k) || '(not present)'
    return [
      `voucher attributes: ${attrs.trim()}`,
      `tag names (${names.length}): ${names.slice(0, 250).join(', ')}`,
      `stock-line containers: ${JSON.stringify(lists)}`,
      `GUID=${val('GUID')}  ALTERID=${val('ALTERID')}  DATE=${val('DATE')}  VOUCHERNUMBER=${val('VOUCHERNUMBER')}`,
      `PARTYLEDGERNAME=${val('PARTYLEDGERNAME')}  BASICSHIPPEDBY=${val('BASICSHIPPEDBY')}  BASICSHIPDOCUMENTNO=${val('BASICSHIPDOCUMENTNO')}`,
      first ? `first stock line: name=${tag(first[2], 'STOCKITEMNAME') || '(none)'} qty=${tag(first[2], 'BILLEDQTY') || tag(first[2], 'ACTUALQTY') || '(none)'} description=${tag(first[2], 'BASICUSERDESCRIPTION') || '(none)'}` : 'first stock line: NONE FOUND in this voucher',
    ].join('\n')
  }
  return 'no Sales voucher found in this reply'
}

/** AlterIDs found in a voucher export. */
export const alterIds = xml => [...clean(xml).matchAll(/<ALTERID(?:\s[^>]*)?>\s*(\d+)\s*<\/ALTERID>/gi)].map(m => Number(m[1]))

/**
 * Compare this run's records with the last run's (`prev`: { id: fingerprint }). Returns what to send and the
 * state to remember once the CRM has accepted it.
 */
export function diff(records, prev) {
  const next = {}
  const upserts = []
  for (const r of records) {
    const f = fingerprint(r)
    next[r.id] = f
    if (prev[r.id] !== f) upserts.push(r)
  }
  const removed = Object.keys(prev).filter(id => !(id in next))
  return { upserts, removed, next, allIds: Object.keys(next) }
}

/** Highest AlterID in a voucher export (0 if none): remembered so the next run asks only for newer vouchers. */
export const maxAlterId = xml => alterIds(xml).reduce((m, n) => (n > m ? n : m), 0)

/**
 * What the agent copies to the CRM. Invoices and ledger balances by default; outstanding bills are off because the
 * CRM no longer shows them. `send` in config.json can name any of 'invoices', 'ledgers', 'outstandings'.
 */
export const SYNC_KINDS = ['outstandings', 'ledgers', 'invoices']
export function syncKinds(send) {
  const want = Array.isArray(send) ? send : ['invoices', 'ledgers']
  return SYNC_KINDS.filter(k => want.includes(k))
}

// ── Which company is Tally answering for? ───────────────────────────────────────────────────────────────

/** The company named in a reply's SVCURRENTCOMPANY, or '' when the reply doesn't say. */
export function parseCurrentCompany(xml) {
  const m = clean(xml).match(/<SVCURRENTCOMPANY>([\s\S]*?)<\/SVCURRENTCOMPANY>/)
  return m ? decode(m[1]).trim() : ''
}

const squash = s => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
export const sameCompany = (a, b) => squash(a) === squash(b)

/**
 * Decides whether it is safe to copy what Tally returns now. Tally follows the company that is selected in it, so:
 *  - a company named in config.json must be the selected one, else the sync pauses (never copies another company);
 *  - with none named, a switch from the company the CRM was last synced from pauses the sync too, unless `accept`;
 *  - when it does go ahead after a change, `changed` makes the agent do a full re-sync and forget its AlterID.
 * If Tally doesn't say which company answered, it can't be checked, so the sync goes ahead as before.
 */
export function companyGuard({ pinned = '', actual = '', remembered, accept = false }) {
  if (!actual) return { action: 'ok', changed: false }
  const pin = String(pinned).trim()
  if (pin && !sameCompany(pin, actual)) {
    return { action: 'refuse', message: `Sync paused: config.json says "${pin}" but Tally has "${actual}" open. Select "${pin}" in Tally.` }
  }
  const changed = !!remembered && !sameCompany(remembered, actual)
  if (changed && !pin && !accept) {
    return { action: 'refuse', message: `Sync paused: Tally now has "${actual}" open but the CRM data is from "${remembered}". Select "${remembered}" again, or run: node sync.mjs --once --accept-company` }
  }
  return { action: 'ok', changed }
}
