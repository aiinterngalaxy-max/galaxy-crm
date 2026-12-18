#!/usr/bin/env node
// Galaxy CRM ← Tally Prime sync agent. Runs on the PC that has Tally open.
//
//   node sync.mjs              run forever, syncing every `intervalMinutes`
//   node sync.mjs --once       one sync, then exit (for Task Scheduler)
//   node sync.mjs --dry-run    read Tally and print what WOULD be sent; sends nothing
//   node sync.mjs --raw        print Tally's raw XML replies (to debug a parser against your company)
//   node sync.mjs --full       also reconcile: remove from the CRM anything no longer in Tally
//   node sync.mjs --probe      read-only check of this Tally: invoice tag names + whether the AlterID filter works
//
// Read-only towards Tally: it only ever sends "Export" requests. Needs Node 18+. No npm install.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  billsRequest, ledgersRequest, companiesRequest, invoicesRequest, parseBills, parseLedgers, parseCompanies,
  parseInvoices, alterIds, maxAlterId, voucherReport, tallyError, diff,
} from './lib.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const args = new Set(process.argv.slice(2))
const DRY = args.has('--dry-run')
const RAW = args.has('--raw')
const PROBE = args.has('--probe')
const ONCE = args.has('--once') || DRY || RAW || PROBE

const cfgPath = join(here, 'config.json')
if (!existsSync(cfgPath)) { console.error('config.json not found — copy config.example.json to config.json and fill it in.'); process.exit(1) }
const cfg = {
  tallyUrl: 'http://localhost:9000',
  company: '',
  intervalMinutes: 15,
  ledgerGroups: ['Sundry Debtors', 'Sundry Creditors', 'Bank Accounts', 'Cash-in-Hand'],
  ...JSON.parse(readFileSync(cfgPath, 'utf8')),
}
const secret = process.env.TALLY_SYNC_SECRET || cfg.secret
if (!DRY && !RAW && !PROBE && (!cfg.crmUrl || !secret)) { console.error('config.json needs crmUrl and secret (or env TALLY_SYNC_SECRET).'); process.exit(1) }

const statePath = join(here, 'state.json')
const loadState = () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {})
const saveState = s => writeFileSync(statePath, JSON.stringify(s))
const log = (...a) => console.log(new Date().toISOString().replace('T', ' ').slice(0, 19), ...a)

async function tally(xml) {
  const res = await fetch(cfg.tallyUrl, { method: 'POST', headers: { 'Content-Type': 'text/xml' }, body: xml, signal: AbortSignal.timeout(300_000) })
  if (!res.ok) throw new Error(`Tally answered HTTP ${res.status}`)
  const text = await res.text()
  if (RAW) console.log(text.slice(0, 20_000))
  const err = tallyError(text)
  if (err) throw new Error(`Tally: ${err}`)
  return text
}

async function post(body) {
  let last
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(`${cfg.crmUrl.replace(/\/$/, '')}/api/tally-sync`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-tally-secret': secret }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      })
      const text = await res.text()
      if (res.ok) return JSON.parse(text)
      if (res.status >= 400 && res.status < 500) throw Object.assign(new Error(`CRM refused (${res.status}): ${text.slice(0, 300)}`), { fatal: true })
      last = new Error(`CRM error ${res.status}`)
    } catch (e) { if (e.fatal) throw e; last = e }
    await new Promise(r => setTimeout(r, 2000 * 2 ** i))
  }
  throw last
}

/**
 * Invoices from Tally. With `alterAbove`, only vouchers created/edited since that AlterID (the normal run);
 * without it, the whole period (first run and the daily full run). Tally ignores date filters for this request,
 * so none are sent. One row per voucher, whatever Tally returned.
 */
async function fetchInvoices(alterAbove) {
  const xml = await tally(invoicesRequest({ company: cfg.company, alterAbove }))
  return { records: [...new Map(parseInvoices(xml).map(r => [r.id, r])).values()], maxAlter: maxAlterId(xml) }
}

/** Read-only check to run on the Tally PC. Sends nothing to the CRM; writes a copy of the report to probe-output.txt. */
async function probe() {
  const lines = []
  const out = (...a) => { const t = a.join(' '); console.log(t); lines.push(t) }
  try {
    const xml = await tally(invoicesRequest({ company: cfg.company }))
    writeFileSync(join(here, 'probe-A.xml'), xml)
    const parsed = parseInvoices(xml)
    const ids = alterIds(xml)
    out(`Sales invoices: reply ${xml.length} characters (saved to probe-A.xml); ${parsed.length} read (${new Set(parsed.map(p => p.id)).size} unique); AlterIDs seen: ${ids.length}`)
    const dates = parsed.map(p => p.date).sort()
    if (dates.length) out(`dates: ${dates[0]} … ${dates[dates.length - 1]}`)
    if (parsed.length) out('first invoice as the CRM would store it: ' + JSON.stringify(parsed[0]))
    out(voucherReport(xml))
    if (ids.length >= 2) {
      const sorted = [...ids].sort((x, y) => x - y), pivot = sorted[Math.floor(sorted.length / 2)]
      const f = alterIds(await tally(invoicesRequest({ company: cfg.company, alterAbove: pivot })))
      out(`\nAlterID filter (> ${pivot}): ${f.length} of ${ids.length} returned`)
    }
  } catch (e) { out('FAILED: ' + e.message) }
  writeFileSync(join(here, 'probe-output.txt'), lines.join('\n'))
  console.log('\nSaved a copy to probe-output.txt')
}

async function collect(incrementalFrom) {
  const company = cfg.company || parseCompanies(await tally(companiesRequest()))[0] || ''
  const bills = [
    ...parseBills(await tally(billsRequest('receivable', cfg.company)), 'receivable'),
    ...parseBills(await tally(billsRequest('payable', cfg.company)), 'payable'),
  ]
  const ledgers = []
  for (const g of cfg.ledgerGroups) ledgers.push(...parseLedgers(await tally(ledgersRequest(g, cfg.company)), g))
  // A ledger can sit under two requested groups' trees; keep one row per ledger.
  const seen = new Map(ledgers.map(l => [l.id, l]))
  const inv = await fetchInvoices(incrementalFrom)
  return { company, outstandings: bills, ledgers: [...seen.values()], invoices: inv.records, maxAlter: inv.maxAlter }
}

async function runOnce() {
  const state = loadState()
  const fullDue = args.has('--full') || !state.lastFullMs || Date.now() - state.lastFullMs > 24 * 3600_000
  let data
  // Normal runs ask Tally only for invoices created/edited since the last AlterID; the daily full run reads them all
  // (and is what notices deleted/cancelled invoices).
  const incremental = !fullDue && Number.isFinite(state.lastAlterId) ? state.lastAlterId : undefined
  try { data = await collect(incremental) } catch (e) {
    log('Tally not reachable:', e.message)
    if (!DRY && !RAW) await post({ kind: 'heartbeat', company: cfg.company, tallyUp: false, message: String(e.message).slice(0, 200) }).catch(x => log('heartbeat failed:', x.message))
    return
  }
  state.prev ??= {}
  const totals = { outstandings: data.outstandings.length, ledgers: data.ledgers.length }
  let reconciled = false
  for (const kind of ['outstandings', 'ledgers', 'invoices']) {
    const isInv = kind === 'invoices'
    const records = data[kind]
    const prev = state.prev[kind] ?? {}
    const partial = isInv && incremental !== undefined // only newer vouchers: absences mean nothing here
    // Zero rows when we previously had some usually means "company not loaded", not "everything was paid".
    if (!partial && records.length === 0 && Object.keys(prev).length > 0 && !args.has('--accept-empty')) {
      log(`${kind}: Tally returned nothing but ${Object.keys(prev).length} were synced before — skipping (use --accept-empty if that's right)`)
      continue
    }
    const d = diff(records, partial || !fullDue ? prev : {})
    const live = new Set(d.allIds)
    const removed = partial ? [] : fullDue ? Object.keys(prev).filter(id => !live.has(id)) : d.removed
    const next = partial ? { ...prev, ...d.next } : d.next
    log(`${kind}: ${records.length} from Tally${partial ? ` (new/edited since AlterID ${incremental})` : ''}, ${d.upserts.length} to send, ${removed.length} to remove${fullDue ? ' (full)' : ''}`)
    if (DRY) { console.log(JSON.stringify(d.upserts.slice(0, 3), null, 2)); continue }
    const CHUNK = isInv ? 400 : 1500
    for (let i = 0; i < Math.max(1, d.upserts.length); i += CHUNK) {
      await post({
        kind, company: data.company, totals, tallyUp: true,
        upserts: d.upserts.slice(i, i + CHUNK),
        removed: i === 0 ? removed : [],
        ...(fullDue && d.allIds.length > 0 && i + CHUNK >= d.upserts.length ? { allIds: d.allIds, ...(isInv ? { reconcileFrom: '2000-01-01' } : {}) } : {}),
      })
    }
    state.prev[kind] = next
    reconciled = reconciled || fullDue
  }
  if (!DRY && !RAW && data.maxAlter > 0) state.lastAlterId = Math.max(state.lastAlterId ?? 0, data.maxAlter)
  if (!DRY && !RAW) {
    await post({ kind: 'heartbeat', company: data.company, totals, tallyUp: true })
    if (reconciled) state.lastFullMs = Date.now()
    saveState(state)
  }
}

async function main() {
  if (PROBE) { try { await probe() } catch (e) { console.error('Probe failed:', e.message) } return }
  for (;;) {
    try { await runOnce() } catch (e) { log('sync failed:', e.message) }
    if (ONCE) return
    await new Promise(r => setTimeout(r, Math.max(5, cfg.intervalMinutes) * 60_000))
  }
}
main()
