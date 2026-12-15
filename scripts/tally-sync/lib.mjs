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
    (company ? `<SVCURRENTCOMPANY>${esc(company)}</SVCURRENTCOMPANY>` : '') +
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
