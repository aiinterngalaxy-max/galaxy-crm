#!/usr/bin/env node
// Galaxy CRM ← Tally Prime sync agent. Runs on the PC that has Tally open.
//
//   node sync.mjs              run forever, syncing every `intervalMinutes`
//   node sync.mjs --once       one sync, then exit (for Task Scheduler)
//   node sync.mjs --dry-run    read Tally and print what WOULD be sent; sends nothing
//   node sync.mjs --raw        print Tally's raw XML replies (to debug a parser against your company)
//   node sync.mjs --full       also reconcile: remove from the CRM anything no longer in Tally
//   node sync.mjs --check      read-only cross-check of bills vs ledger balances (writes check-output.txt)
//   node sync.mjs --accept-company  after Tally's open company changed on purpose: switch the CRM over to it (full re-sync)
//   node sync.mjs --probe      read-only check of this Tally: invoice tag names + whether the AlterID filter works
//
// Read-only towards Tally: it only ever sends "Export" requests. Needs Node 18+. No npm install.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  billsRequest, ledgersRequest, companiesRequest, invoicesRequest, parseBills, parseLedgers, parseCompanies,
  parseInvoices, alterIds, maxAlterId, voucherReport, tallyError, diff, readBills, readLedgers, crossCheck, syncKinds,
  currentCompanyRequest, parseCurrentCompany, companyGuard,
} from './lib.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const args = new Set(process.argv.slice(2))
const DRY = args.has('--dry-run')
const RAW = args.has('--raw')
const PROBE = args.has('--probe')
const CHECK = args.has('--check')
const ACCEPT = args.has('--accept-company')
const ONCE = args.has('--once') || DRY || RAW || PROBE || CHECK

const cfgPath = join(here, 'config.json')
if (!existsSync(cfgPath)) { console.error('config.json not found — copy config.example.json to config.json and fill it in.'); process.exit(1) }
const cfg = {
  tallyUrl: 'http://localhost:9000',
  company: '',
  intervalMinutes: 15,
  ledgerGroups: ['Sundry Debtors', 'Sundry Creditors', 'Bank Accounts', 'Cash-in-Hand'],
  send: ['invoices', 'ledgers'], // add 'outstandings' to copy outstanding bills too
  ...JSON.parse(readFileSync(cfgPath, 'utf8')),
}
const secret = process.env.TALLY_SYNC_SECRET || cfg.secret
if (!DRY && !RAW && !PROBE && !CHECK && (!cfg.crmUrl || !secret)) { console.error('config.json needs crmUrl and secret (or env TALLY_SYNC_SECRET).'); process.exit(1) }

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

/** Read-only: how do outstanding bills and ledger balances relate? Prints facts only; sends nothing to the CRM. */
async function check() {
  const lines = []
  const out = t => { console.log(t); lines.push(t) }
  const inr = n => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const sum = a => a.reduce((t, n) => t + n, 0)
  const bills = { receivable: readBills(await tally(billsRequest('receivable', cfg.company))), payable: readBills(await tally(billsRequest('payable', cfg.company))) }
  const ledgers = {}
  for (const g of cfg.ledgerGroups) ledgers[g] = readLedgers(await tally(ledgersRequest(g, cfg.company)))

  out('=== 1. Bills (signed: Tally exports debit as negative) ===')
  for (const k of ['receivable', 'payable']) {
    const b = bills[k]
    const neg = b.filter(x => x.signed < 0), pos = b.filter(x => x.signed > 0)
    out(`${k}: ${b.length} bills | negative (debit): ${neg.length}, total ${inr(sum(neg.map(x => x.signed)))} | positive (credit): ${pos.length}, total ${inr(sum(pos.map(x => x.signed)))}`)
    out(`   net ${inr(sum(b.map(x => x.signed)))}   what the CRM shows today (sum of absolute values): ${inr(sum(b.map(x => Math.abs(x.signed))))}`)
    const wrong = k === 'receivable' ? pos : neg
    out(`   bills with the OPPOSITE sign to a normal ${k} (advances / credit notes): ${wrong.length}`)
    for (const x of wrong.slice(0, 8)) out(`      ${x.party} | ${x.billRef} | ${x.billDate ?? ''} | ${inr(x.signed)}`)
  }

  out('\n=== 2. Ledgers per requested group ===')
  const seen = new Map()
  for (const [g, list] of Object.entries(ledgers)) {
    const parents = {}
    for (const l of list) parents[l.parent || '(none)'] = (parents[l.parent || '(none)'] ?? 0) + 1
    const dr = list.filter(l => l.signed < 0), cr = list.filter(l => l.signed > 0)
    out(`${g}: ${list.length} ledgers | Dr ${dr.length} = ${inr(-sum(dr.map(l => l.signed)) || 0)} | Cr ${cr.length} = ${inr(sum(cr.map(l => l.signed)))}`)
    out(`   actual PARENT values Tally reports: ${JSON.stringify(parents)}`)
    const suffixed = list.filter(l => /\s(Dr|Cr)\s*$/i.test(l.rawText)).length
    if (suffixed) out(`   !! ${suffixed} balances carry a Dr/Cr suffix: side would be read wrongly`)
    for (const l of list) seen.set(l.name, (seen.get(l.name) ?? 0) + 1)
  }
  const dups = [...seen].filter(([, n]) => n > 1)
  out(`ledgers returned under more than one group: ${dups.length}${dups.length ? ' e.g. ' + dups.slice(0, 5).map(d => d[0]).join(', ') : ''}`)

  out('\n=== 3. Cross-check: each party\'s bills vs its ledger balance ===')
  for (const [k, group] of [['receivable', 'Sundry Debtors'], ['payable', 'Sundry Creditors']]) {
    if (!ledgers[group]) { out(`${k}: group "${group}" not in ledgerGroups, skipped`); continue }
    const c = crossCheck(bills[k], ledgers[group])
    out(`${k}: ${c.parties} parties with bills | bills add up to the ledger: ${c.matched} | differ: ${c.mismatched.length} | no ledger of that name: ${c.noLedger.length} | ledger has a balance but no bills: ${c.ledgersWithoutBills.length}`)
    for (const r of c.mismatched.slice(0, 12)) out(`   differs: ${r.party} | bills ${inr(r.billSum)} | ledger ${inr(r.ledger)} | gap ${inr(r.diff)}`)
    for (const r of c.noLedger.slice(0, 5)) out(`   no ledger: ${r.party}`)
    for (const l of c.ledgersWithoutBills.slice(0, 5)) out(`   balance but no bills: ${l.name} ${inr(l.signed)}`)
  }
  writeFileSync(join(here, 'check-output.txt'), lines.join('\n'))
  console.log('\nSaved a copy to check-output.txt')
}

async function collect(incrementalFrom, actual) {
  const company = cfg.company || actual || parseCompanies(await tally(companiesRequest()))[0] || ''
  const kinds = syncKinds(cfg.send)
  const bills = kinds.includes('outstandings') ? [
    ...parseBills(await tally(billsRequest('receivable', cfg.company)), 'receivable'),
    ...parseBills(await tally(billsRequest('payable', cfg.company)), 'payable'),
  ] : []
  const ledgers = []
  if (kinds.includes('ledgers')) for (const g of cfg.ledgerGroups) ledgers.push(...parseLedgers(await tally(ledgersRequest(g, cfg.company)), g))
  // A ledger can sit under two requested groups' trees; keep one row per ledger.
  const seen = new Map(ledgers.map(l => [l.id, l]))
  const inv = kinds.includes('invoices') ? await fetchInvoices(incrementalFrom) : { records: [], maxAlter: 0 }
  return { company, outstandings: bills, ledgers: [...seen.values()], invoices: inv.records, maxAlter: inv.maxAlter }
}

const todayYmd = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` }

async function runOnce() {
  const state = loadState()
  const report = async (tallyUp, message) => {
    if (!DRY && !RAW) await post({ kind: 'heartbeat', company: cfg.company || state.company || '', tallyUp, message: String(message).slice(0, 200) }).catch(x => log('heartbeat failed:', x.message))
  }
  // Whose data is Tally about to hand over? It follows the company selected in Tally, whatever config.json says.
  let actual = ''
  try { actual = parseCurrentCompany(await tally(currentCompanyRequest(todayYmd()))) } catch (e) {
    log('Tally not reachable:', e.message)
    return report(false, e.message)
  }
  const guard = companyGuard({ pinned: cfg.company, actual, remembered: state.company, accept: ACCEPT })
  if (guard.action === 'refuse') { log(guard.message); return report(false, guard.message) }
  if (guard.changed) log(`Company changed from "${state.company}" to "${actual}": doing a full re-sync`)
  const fullDue = args.has('--full') || guard.changed || !state.lastFullMs || Date.now() - state.lastFullMs > 24 * 3600_000
  let data
  // Normal runs ask Tally only for invoices created/edited since the last AlterID; the daily full run reads them all
  // (and is what notices deleted/cancelled invoices).
  const incremental = !fullDue && Number.isFinite(state.lastAlterId) ? state.lastAlterId : undefined
  try { data = await collect(incremental, actual) } catch (e) {
    log('Tally not reachable:', e.message)
    return report(false, e.message)
  }
  state.prev ??= {}
  const kinds = syncKinds(cfg.send)
  const totals = {
    ...(kinds.includes('outstandings') ? { outstandings: data.outstandings.length } : {}),
    ...(kinds.includes('ledgers') ? { ledgers: data.ledgers.length } : {}),
  }
  let reconciled = false
  for (const kind of kinds) {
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
  // A full read sees every invoice, so its highest AlterID is the truth (it may be lower than before if the company changed).
  if (!DRY && !RAW && data.maxAlter > 0) state.lastAlterId = fullDue ? data.maxAlter : Math.max(state.lastAlterId ?? 0, data.maxAlter)
  if (!DRY && !RAW && actual) state.company = actual
  if (!DRY && !RAW) {
    await post({ kind: 'heartbeat', company: data.company, totals, tallyUp: true })
    if (reconciled) state.lastFullMs = Date.now()
    saveState(state)
  }
}

async function main() {
  if (CHECK) { try { await check() } catch (e) { console.error('Check failed:', e.message) } return }
  if (PROBE) { try { await probe() } catch (e) { console.error('Probe failed:', e.message) } return }
  for (;;) {
    try { await runOnce() } catch (e) { log('sync failed:', e.message) }
    if (ONCE) return
    await new Promise(r => setTimeout(r, Math.max(5, cfg.intervalMinutes) * 60_000))
  }
}
main()
