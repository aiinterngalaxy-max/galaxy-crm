#!/usr/bin/env node
// Galaxy CRM ← Tally Prime sync agent. Runs on the PC that has Tally open.
//
//   node sync.mjs              run forever, syncing every `intervalMinutes`
//   node sync.mjs --once       one sync, then exit (for Task Scheduler)
//   node sync.mjs --dry-run    read Tally and print what WOULD be sent; sends nothing
//   node sync.mjs --raw        print Tally's raw XML replies (to debug a parser against your company)
//   node sync.mjs --full       also reconcile: remove from the CRM anything no longer in Tally
//   node sync.mjs --probe      read-only check of this Tally: invoice tag names + whether the AlterID filter works
//   node sync.mjs --backfill-from=2026-04-01   load invoices from that date (month by month), then carry on normally
//
// Read-only towards Tally: it only ever sends "Export" requests. Needs Node 18+. No npm install.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  billsRequest, ledgersRequest, companiesRequest, invoicesRequest, parseBills, parseLedgers, parseCompanies,
  parseInvoices, alterIds, monthRanges, vouchersBasicRequest, dayBookRequest, tallyError, diff, diffWindow,
} from './lib.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const args = new Set(process.argv.slice(2))
const DRY = args.has('--dry-run')
const RAW = args.has('--raw')
const PROBE = args.has('--probe')
const BACKFILL = process.argv.find(a => a.startsWith('--backfill-from='))?.split('=')[1]
if (BACKFILL && !/^\d{4}-\d{2}-\d{2}$/.test(BACKFILL)) { console.error('--backfill-from needs YYYY-MM-DD'); process.exit(1) }
const ONCE = args.has('--once') || DRY || RAW || PROBE

const cfgPath = join(here, 'config.json')
if (!existsSync(cfgPath)) { console.error('config.json not found — copy config.example.json to config.json and fill it in.'); process.exit(1) }
const cfg = {
  tallyUrl: 'http://localhost:9000',
  company: '',
  intervalMinutes: 15,
  ledgerGroups: ['Sundry Debtors', 'Sundry Creditors', 'Bank Accounts', 'Cash-in-Hand'],
  invoiceWindowDays: 45,
  ...JSON.parse(readFileSync(cfgPath, 'utf8')),
}
const secret = process.env.TALLY_SYNC_SECRET || cfg.secret
if (!DRY && !RAW && !PROBE && (!cfg.crmUrl || !secret)) { console.error('config.json needs crmUrl and secret (or env TALLY_SYNC_SECRET).'); process.exit(1) }

const statePath = join(here, 'state.json')
const loadState = () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {})
const saveState = s => writeFileSync(statePath, JSON.stringify(s))
const log = (...a) => console.log(new Date().toISOString().replace('T', ' ').slice(0, 19), ...a)

async function tally(xml) {
  const res = await fetch(cfg.tallyUrl, { method: 'POST', headers: { 'Content-Type': 'text/xml' }, body: xml, signal: AbortSignal.timeout(120_000) })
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

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
const daysAgo = n => { const d = new Date(Date.now() - n * 86_400_000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
const invoiceFrom = () => BACKFILL || daysAgo(cfg.invoiceWindowDays)

async function fetchInvoices(from, to) {
  const out = []
  for (const r of monthRanges(from, to)) out.push(...parseInvoices(await tally(invoicesRequest({ company: cfg.company, from: r.from, to: r.to }))))
  return [...new Map(out.map(r => [r.id, r])).values()] // one row per voucher, whatever Tally returned
}

/** Read-only checks to run once on the Tally PC. Sends nothing to the CRM; writes everything to probe-output.txt. */
async function probe() {
  const to = today(), from = daysAgo(14)
  const lines = []
  const out = (...a) => { const t = a.join(' '); console.log(t); lines.push(t) }
  const tryRequest = async (label, file, xml) => {
    out(`\n=== ${label} (${from} → ${to}) ===`)
    try {
      const raw = await fetch(cfg.tallyUrl, { method: 'POST', headers: { 'Content-Type': 'text/xml' }, body: xml, signal: AbortSignal.timeout(120_000) }).then(r => r.text())
      writeFileSync(join(here, file), raw)
      const parsed = parseInvoices(raw)
      const types = {}
      for (const m of raw.matchAll(/(?:VOUCHERTYPENAME>|VCHTYPE=")([^<"]+)/g)) types[m[1]] = (types[m[1]] ?? 0) + 1
      out(`reply: ${raw.length} characters, saved to ${file}`)
      out(`<VOUCHER tags: ${(raw.match(/<VOUCHER\b/g) ?? []).length}, invoices parsed: ${parsed.length}, AlterIDs seen: ${alterIds(raw).length}`)
      out(`voucher types seen: ${JSON.stringify(types)}`)
      const dates = parsed.map(p => p.date).sort()
      if (dates.length) out(`dates returned: ${dates[0]} … ${dates[dates.length - 1]}`)
      if (parsed.length) out('first parsed invoice: ' + JSON.stringify(parsed[0]))
      out('first 1500 characters of the reply:\n' + raw.slice(0, 1500))
      return { raw, parsed }
    } catch (e) { out('FAILED: ' + e.message); return null }
  }
  const a = await tryRequest('A. collection with stock lines', 'probe-A.xml', invoicesRequest({ company: cfg.company, from, to }))
  await tryRequest('B. plain voucher list (no stock lines)', 'probe-B.xml', vouchersBasicRequest({ company: cfg.company, from, to }))
  await tryRequest('C. Day Book report', 'probe-C.xml', dayBookRequest({ company: cfg.company, from, to }))
  const ids = a ? alterIds(a.raw) : []
  if (ids.length >= 2) {
    const sorted = [...ids].sort((x, y) => x - y), pivot = sorted[Math.floor(sorted.length / 2)]
    const f = alterIds(await tally(invoicesRequest({ company: cfg.company, from, to, alterAbove: pivot })))
    out(`\nAlterID filter (> ${pivot}): ${f.length} of ${ids.length} returned`)
  }
  writeFileSync(join(here, 'probe-output.txt'), lines.join('\n'))
  console.log('\nSaved everything to probe-output.txt — send me that file (or paste its contents).')
}

async function collect() {
  const company = cfg.company || parseCompanies(await tally(companiesRequest()))[0] || ''
  const bills = [
    ...parseBills(await tally(billsRequest('receivable', cfg.company)), 'receivable'),
    ...parseBills(await tally(billsRequest('payable', cfg.company)), 'payable'),
  ]
  const ledgers = []
  for (const g of cfg.ledgerGroups) ledgers.push(...parseLedgers(await tally(ledgersRequest(g, cfg.company)), g))
  // A ledger can sit under two requested groups' trees; keep one row per ledger.
  const seen = new Map(ledgers.map(l => [l.id, l]))
  return { company, outstandings: bills, ledgers: [...seen.values()], invoices: await fetchInvoices(invoiceFrom(), today()) }
}

async function runOnce() {
  const state = loadState()
  const fullDue = args.has('--full') || !state.lastFullMs || Date.now() - state.lastFullMs > 24 * 3600_000
  let data
  try { data = await collect() } catch (e) {
    log('Tally not reachable:', e.message)
    if (!DRY && !RAW) await post({ kind: 'heartbeat', company: cfg.company, tallyUp: false, message: String(e.message).slice(0, 200) }).catch(x => log('heartbeat failed:', x.message))
    return
  }
  state.prev ??= {}
  state.invDates ??= {}
  const totals = { outstandings: data.outstandings.length, ledgers: data.ledgers.length }
  const from = invoiceFrom()
  let reconciled = false
  for (const kind of ['outstandings', 'ledgers', 'invoices']) {
    const isInv = kind === 'invoices'
    const records = data[kind]
    const prev = state.prev[kind] ?? {}
    const sentBefore = isInv ? Object.keys(prev).filter(id => (state.invDates[id] ?? '') >= from).length : Object.keys(prev).length
    // Zero rows when we previously had some usually means "company not loaded", not "everything was paid".
    if (records.length === 0 && sentBefore > 0 && !args.has('--accept-empty')) {
      log(`${kind}: Tally returned nothing but ${sentBefore} were synced before — skipping (use --accept-empty if that's right)`)
      continue
    }
    let upserts, removed, next, allIds, nextDates
    if (isInv) {
      // Rolling window: older invoices are left alone; only ones dated inside it can be changed or removed.
      const w = diffWindow(records, prev, state.invDates, from)
      upserts = fullDue || BACKFILL ? records : w.upserts
      ;({ removed, next, allIds, nextDates } = w)
    } else {
      const d = diff(records, fullDue ? {} : prev)
      const live = new Set(d.allIds)
      upserts = d.upserts
      removed = fullDue ? Object.keys(prev).filter(id => !live.has(id)) : d.removed
      ;({ next, allIds } = d)
    }
    log(`${kind}: ${records.length} in Tally${isInv ? ` since ${from}` : ''}, ${upserts.length} to send, ${removed.length} to remove${fullDue ? ' (full)' : ''}`)
    if (DRY) { console.log(JSON.stringify(upserts.slice(0, 5), null, 2)); continue }
    const CHUNK = isInv ? 400 : 1500
    for (let i = 0; i < Math.max(1, upserts.length); i += CHUNK) {
      await post({
        kind, company: data.company, totals, tallyUp: true,
        upserts: upserts.slice(i, i + CHUNK),
        removed: i === 0 ? removed : [],
        ...(fullDue && allIds.length > 0 && i + CHUNK >= upserts.length ? { allIds, ...(isInv ? { reconcileFrom: from } : {}) } : {}),
      })
    }
    state.prev[kind] = next
    if (isInv) state.invDates = nextDates
    reconciled = fullDue
  }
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
