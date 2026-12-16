// Pure helpers for the Tally → CRM sync agent: build Tally XML requests, read the replies, keep only the
// whitelisted fields, and work out what changed since the last run. No network or file access here, so it
// can be unit-tested (lib.test.mjs).
import { createHash } from 'node:crypto'

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export const sha1 = s => createHash('sha1').update(s).digest('hex')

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

const tallyDate = iso => iso.replace(/-/g, '')

/**
 * Sales vouchers (invoices) dated from..to (YYYY-MM-DD), with the fields the CRM keeps: client, date, number,
 * "Dispatched through" / dispatch doc no, and each stock line (item, its description line, quantity).
 * Amounts, addresses and tax/round-off ledger lines are deliberately not requested. `alterAbove` (optional) adds
 * an AlterID filter — used only by --probe until it has been verified on this Tally.
 */
export function invoicesRequest({ company, from, to, alterAbove }) {
  const name = 'GalaxyInvoices'
  const filters = ['GalaxyIsSales', ...(alterAbove != null ? ['GalaxyNewer'] : [])].join(', ')
  return envelope({
    header: `<TYPE>Collection</TYPE><ID>${name}</ID>`,
    vars: `<SVFROMDATE>${tallyDate(from)}</SVFROMDATE><SVTODATE>${tallyDate(to)}</SVTODATE>`,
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

/** Plainest possible voucher list (no stock lines): tells us whether a basic Voucher collection works at all. */
export function vouchersBasicRequest({ company, from, to }) {
  const name = 'GalaxyVouchersBasic'
  return envelope({
    header: `<TYPE>Collection</TYPE><ID>${name}</ID>`,
    vars: `<SVFROMDATE>${tallyDate(from)}</SVFROMDATE><SVTODATE>${tallyDate(to)}</SVTODATE>`,
    desc: `<TDL><TDLMESSAGE><COLLECTION NAME="${name}" ISMODIFY="No"><TYPE>Voucher</TYPE>` +
      `<FETCH>GUID, AlterID, Date, VoucherNumber, VoucherTypeName, PartyLedgerName</FETCH></COLLECTION></TDLMESSAGE></TDL>`,
  }, company)
}

/** Tally's own Day Book report, exploded so each voucher comes with its stock lines. */
export function dayBookRequest({ company, from, to }) {
  return envelope({
    header: `<TYPE>Data</TYPE><ID>Day Book</ID>`,
    vars: `<SVFROMDATE>${tallyDate(from)}</SVFROMDATE><SVTODATE>${tallyDate(to)}</SVTODATE><EXPLODEFLAG>Yes</EXPLODEFLAG>`,
  }, company)
}

/** Diagnostic only: every field of each voucher (big replies — keep the date range short). */
export function invoicesAllFieldsRequest({ company, from, to }) {
  const name = 'GalaxyInvoicesAll'
  return envelope({
    header: `<TYPE>Collection</TYPE><ID>${name}</ID>`,
    vars: `<SVFROMDATE>${tallyDate(from)}</SVFROMDATE><SVTODATE>${tallyDate(to)}</SVTODATE>`,
    desc: `<TDL><TDLMESSAGE><COLLECTION NAME="${name}" ISMODIFY="No"><TYPE>Voucher</TYPE>` +
      `<NATIVEMETHOD>*</NATIVEMETHOD><FILTERS>GalaxyIsSales</FILTERS></COLLECTION>` +
      `<SYSTEM TYPE="Formulae" NAME="GalaxyIsSales">$$IsSales:$VoucherTypeName</SYSTEM></TDLMESSAGE></TDL>`,
  }, company)
}

/** Lists the open companies; used to tell "Tally is up" from "the company isn't loaded". */
export function companiesRequest() {
  return envelope({
    header: `<TYPE>Collection</TYPE><ID>GalaxyCompanies</ID>`,
    desc: `<TDL><TDLMESSAGE><COLLECTION NAME="GalaxyCompanies" ISMODIFY="No"><TYPE>Company</TYPE><FETCH>Name</FETCH></COLLECTION></TDLMESSAGE></TDL>`,
  })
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
export function parseBills(xml, kind) {
  const x = clean(xml)
  const out = []
  const re = /<BILLFIXED>([\s\S]*?)<\/BILLFIXED>([\s\S]*?)(?=<BILLFIXED>|<\/ENVELOPE>|$)/g
  for (const m of x.matchAll(re)) {
    const party = tag(m[1], 'BILLPARTY')
    const billRef = tag(m[1], 'BILLREF')
    const pendingRaw = amount(tag(m[2], 'BILLCL'))
    if (!party || !billRef || pendingRaw === undefined) continue
    const billDate = isoDate(tag(m[1], 'BILLDATE'))
    const dueDate = isoDate(tag(m[2], 'BILLDUE'))
    const pending = Math.abs(pendingRaw)
    if (pending === 0) continue
    const rec = { kind, party, billRef, pending: Math.round(pending * 100) / 100 }
    if (billDate) rec.billDate = billDate
    if (dueDate) rec.dueDate = dueDate
    rec.id = sha1(['bill', kind, party, billRef, billDate ?? ''].join('|'))
    out.push(rec)
  }
  return out
}

/** Ledger collection → { name, group, balance (always ≥ 0), side: 'Dr' | 'Cr' }. Tally exports debits as negative. */
export function parseLedgers(xml, groupLabel) {
  const x = clean(xml)
  const out = []
  for (const m of x.matchAll(/<LEDGER\b([^>]*)>([\s\S]*?)<\/LEDGER>/g)) {
    const nameAttr = m[1].match(/NAME="([^"]*)"/)
    const name = decode(nameAttr ? nameAttr[1] : tag(m[2], 'NAME')).trim()
    const raw = amount(tag(m[2], 'CLOSINGBALANCE'))
    if (!name) continue
    const bal = raw ?? 0
    out.push({
      name,
      group: groupLabel,
      balance: Math.round(Math.abs(bal) * 100) / 100,
      side: bal < 0 ? 'Dr' : 'Cr',
      id: sha1(['ledger', name].join('|')),
    })
  }
  return out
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

/** AlterIDs found in a voucher export (for --probe). */
export const alterIds = xml => [...clean(xml).matchAll(/<ALTERID(?:\s[^>]*)?>\s*(\d+)\s*<\/ALTERID>/gi)].map(m => Number(m[1]))

/** Calendar-month chunks covering from..to (YYYY-MM-DD, inclusive), so a first load never asks Tally for a year at once. */
export function monthRanges(from, to) {
  const out = []
  let [y, m, d] = from.split('-').map(Number)
  const pad = n => String(n).padStart(2, '0')
  for (;;) {
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
    const start = `${y}-${pad(m)}-${pad(d)}`
    const end = `${y}-${pad(m)}-${pad(last)}`
    if (end >= to) { out.push({ from: start, to }); return out }
    out.push({ from: start, to: end })
    m++; d = 1
    if (m > 12) { m = 1; y++ }
  }
}

// ── Change detection ──────────────────────────────────────────────────────────────────────────────────

const fingerprint = rec => sha1(JSON.stringify(Object.keys(rec).sort().map(k => [k, rec[k]])))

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

/**
 * Like diff(), for a rolling window: only records dated on/after `from` can be reported as removed, because
 * older ones were simply not asked for this time. `dates` maps id → date for everything already sent.
 */
export function diffWindow(records, prev, dates, from) {
  const d = diff(records, prev)
  const removed = d.removed.filter(id => (dates[id] ?? '') >= from)
  const gone = new Set(removed)
  const keep = {}
  const nextDates = {}
  for (const id of Object.keys(prev)) if (!(id in d.next) && !gone.has(id)) keep[id] = prev[id]
  for (const id of Object.keys(dates)) if (!gone.has(id)) nextDates[id] = dates[id]
  for (const r of records) nextDates[r.id] = r.date
  return { upserts: d.upserts, removed, next: { ...keep, ...d.next }, nextDates, allIds: d.allIds }
}
