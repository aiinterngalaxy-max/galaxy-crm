import { Fragment, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ChevronDown, ChevronRight, FileText, RefreshCw, Search } from 'lucide-react'
import { db, collection, doc, limit, onSnapshot, orderBy, query } from '../../lib/firebase'
import { cn } from '../../lib/utils'
import { describeFirestoreError } from '../../lib/errorMessage'
import {
  ago, freshness, invoiceSearchFields, NOT_RECORDED, qtyLabel, searchRows, totalQty, viaOf,
  type TallyInvoice, type TallyLedger, type TallyStatus,
} from './tallyView'
import { ChallanTab } from './ChallanTab'
import { renderInvoiceHtml } from './invoicePrint'
import { openHtmlTab } from './printChallan'

/**
 * Accounts > Tally — a read-only mirror of Tally Prime (plus the CRM's own delivery challans): sales invoices (who, when, which products and how many,
 * how it was sent) and ledger balances.
 * Nothing here writes: the sync agent on the Tally PC pushes through api/tally-sync.ts and the rules deny
 * all client writes. Cost: one listener per tab (capped), so opening the page is at most LIMIT reads per
 * collection and later syncs only cost the changed documents.
 */
const LIMIT = 3000
const INVOICE_PAGE = 300 // newest first; "Show more" raises it by this much

type Tab = 'invoices' | 'challan' | 'balances'
const inr = (n: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(n)
const show = (d?: string) => {
  if (!d) return '–'
  const [y, m, day] = d.split('-').map(Number)
  return new Date(y, m - 1, day).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
}
const FRESH_STYLE = {
  fresh: 'bg-green-500/15 text-green-400', stale: 'bg-amber-500/15 text-amber-400',
  dead: 'bg-red-500/15 text-red-400', never: 'bg-gray-800 text-gray-400',
} as const

export function TallyPage() {
  const [params, setParams] = useSearchParams()
  const t = params.get('tab')
  const tab: Tab = t === 'balances' ? 'balances' : t === 'challan' ? 'challan' : 'invoices'
  const [status, setStatus] = useState<TallyStatus | null>(null)
  const [invoices, setInvoices] = useState<TallyInvoice[] | null>(null)
  const [invLimit, setInvLimit] = useState(INVOICE_PAGE)
  const [via, setVia] = useState('all')
  const [open, setOpen] = useState<string | null>(null)
  const [ledgers, setLedgers] = useState<TallyLedger[] | null>(null)
  const [error, setError] = useState('')
  const [q, setQ] = useState('')
  const [now, setNow] = useState(() => Date.now())

  // Surface read failures (permission-denied / missing index) instead of showing an empty table.
  const fail = (what: string) => (e: unknown) => setError(`Could not read ${what}: ${describeFirestoreError(e, 'unknown error')}`)

  useEffect(() => onSnapshot(doc(db, 'tallySync', 'status'), s => setStatus((s.data() as TallyStatus) ?? {}), fail('the sync status')), [])
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(t)
  }, [])
  useEffect(() => {
    if (tab !== 'invoices') return
    return onSnapshot(query(collection(db, 'tallyInvoices'), orderBy('date', 'desc'), limit(invLimit)),
      s => setInvoices(s.docs.map(d => d.data() as TallyInvoice)), fail('invoices'))
  }, [tab, invLimit])
  useEffect(() => {
    if (tab !== 'balances') return
    return onSnapshot(query(collection(db, 'tallyLedgers'), limit(LIMIT)),
      s => setLedgers(s.docs.map(d => d.data() as TallyLedger)), fail('ledger balances'))
  }, [tab])

  const fresh = freshness(status?.lastSeenMs, now)

  const viaOptions = useMemo(() => [...new Set((invoices ?? []).map(viaOf))].sort(), [invoices])
  const invoiceRows = useMemo(() => {
    const rows = via === 'all' ? invoices ?? [] : (invoices ?? []).filter(i => viaOf(i) === via)
    return searchRows(rows, q, invoiceSearchFields)
  }, [invoices, via, q])

  const ledgerRows = useMemo(
    () => searchRows(ledgers ?? [], q, r => [r.name, r.group]).sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name)),
    [ledgers, q],
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="page-title">Tally</h1>
          <p className="text-sm text-gray-500 mt-0.5">Read-only copy of {status?.company || 'Tally'} · invoices and ledger balances, plus delivery challans made here</p>
        </div>
        <div className={cn('flex items-center gap-2 text-xs rounded-full px-3 py-1.5', FRESH_STYLE[fresh])}>
          <RefreshCw className="w-3.5 h-3.5" />
          {fresh === 'never' ? 'Not synced yet' : `Last synced ${ago(status?.lastSeenMs, now)}`}
          {status && status.tallyUp === false && ' · Tally is closed on the office PC'}
        </div>
      </div>

      {status?.tallyUp === false && status.message && <p className="text-xs text-amber-400">{status.message}</p>}
      {error && <p className="text-sm rounded-lg border border-red-500/40 text-red-300 px-3 py-2">{error}</p>}

      <div role="tablist" className="flex gap-1 border-b border-gray-800">
        {([['invoices', 'Invoices'], ['challan', 'Challan'], ['balances', 'Ledger balances']] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id}
            onClick={() => { setQ(''); setParams(id === 'invoices' ? {} : { tab: id }, { replace: true }) }}
            className={cn('px-4 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors',
              tab === id ? 'border-indigo-500 text-indigo-400' : 'border-transparent text-gray-500 hover:text-gray-300')}>
            {label}
          </button>
        ))}
      </div>

      <div className="relative max-w-sm">
        <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
        <input value={q} onChange={e => setQ(e.target.value)} placeholder={tab === 'invoices' ? 'Search client, product, invoice no. or how sent' : tab === 'challan' ? 'Search challan no., client, product or how sent' : 'Search ledger or group'}
          className="w-full pl-9 pr-3 py-2 text-sm rounded-lg bg-gray-900 border border-gray-800 text-gray-100" />
      </div>

      {tab === 'challan' ? (
        <ChallanTab q={q} />
      ) : tab === 'invoices' ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <label className="text-gray-400">Sent via
              <select value={via} onChange={e => setVia(e.target.value)} className="ml-2 rounded-lg bg-gray-900 border border-gray-800 px-2 py-1 text-gray-100">
                <option value="all">All</option>
                {viaOptions.map(v => <option key={v} value={v}>{v}</option>)}
              </select>
            </label>
            <span className="text-gray-500">{invoiceRows.length} invoice{invoiceRows.length === 1 ? '' : 's'}{invoices && invoices.length >= invLimit ? ' (newest first)' : ''}</span>
          </div>
          <div className="rounded-xl border border-gray-800 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-xs uppercase text-gray-500 border-b border-gray-800">
                <tr>
                  <th className="w-8" />
                  {['Date', 'Invoice', 'Client', 'Sent via', 'Items'].map(h => <th key={h} className="px-3 py-2 font-medium text-left">{h}</th>)}
                  <th className="px-3 py-2 font-medium text-right">View</th>
                </tr>
              </thead>
              <tbody>
                {invoiceRows.map(inv => (
                  <Fragment key={inv.id}>
                    <tr onClick={() => setOpen(open === inv.id ? null : inv.id)} className="border-b border-gray-900 text-gray-200 cursor-pointer hover:bg-gray-900/50">
                      <td className="pl-3">{open === inv.id ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{show(inv.date)}</td>
                      <td className="px-3 py-2">{inv.voucherNo}</td>
                      <td className="px-3 py-2">{inv.party}</td>
                      <td className={cn('px-3 py-2', viaOf(inv) === NOT_RECORDED && 'text-gray-600')}>{viaOf(inv)}{inv.dispatchDocNo ? <span className="text-gray-500"> · {inv.dispatchDocNo}</span> : null}</td>
                      <td className="px-3 py-2 text-gray-400">{inv.items.length} product{inv.items.length === 1 ? '' : 's'} · {totalQty(inv)} units</td>
                      <td className="px-3 py-2 text-right">
                        <button type="button" title="Open this invoice as a readable page (print or save as PDF)" aria-label={`View invoice ${inv.voucherNo}`}
                          onClick={e => { e.stopPropagation(); openHtmlTab(renderInvoiceHtml(inv, status?.company)) }}
                          className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-md border border-gray-700 text-gray-300 hover:bg-gray-800">
                          <FileText className="w-3.5 h-3.5" /> View
                        </button>
                      </td>
                    </tr>
                    {open === inv.id && (
                      <tr className="border-b border-gray-900 bg-gray-900/40">
                        <td />
                        <td colSpan={6} className="px-3 py-2">
                          <ul className="space-y-1">
                            {inv.items.map((it, i) => (
                              <li key={i} className="flex justify-between gap-4 max-w-xl">
                                <span>{it.name}{it.description ? <span className="text-gray-500"> — {it.description}</span> : null}</span>
                                <span className="tabular-nums text-gray-300 whitespace-nowrap">{qtyLabel(it)}</span>
                              </li>
                            ))}
                          </ul>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
                {invoiceRows.length === 0 && <tr><td colSpan={7} className="px-3 py-6 text-center text-gray-500">{invoices === null ? 'Loading…' : 'No invoices match.'}</td></tr>}
              </tbody>
            </table>
          </div>
          {invoices && invoices.length >= invLimit && (
            <button type="button" onClick={() => setInvLimit(n => n + INVOICE_PAGE)}
              className="px-3 py-2 text-sm rounded-lg border border-gray-700 text-gray-300 hover:bg-gray-800">Show {INVOICE_PAGE} more</button>
          )}
        </>
      ) : (
        <Table loading={ledgers === null} empty="No ledgers match." heads={['Ledger', 'Group', 'Balance']} right={[2]}
          rows={ledgerRows.map(r => ({ key: r.id, cells: [r.name, r.group, `${inr(r.balance)} ${r.side}`] }))} />
      )}
      <p className="text-xs text-gray-600">Updated automatically from Tally about every 15 minutes. This page can't change anything in Tally.</p>
    </div>
  )
}

function Table({ heads, rows, right, loading, empty }: {
  heads: string[]; rows: { key: string; cells: React.ReactNode[] }[]; right: number[]; loading: boolean; empty: string
}) {
  return (
    <div className="rounded-xl border border-gray-800 overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-xs uppercase text-gray-500 border-b border-gray-800">
          <tr>{heads.map((h, i) => <th key={h} className={cn('px-3 py-2 font-medium', right.includes(i) ? 'text-right' : 'text-left')}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.key} className="border-b border-gray-900 last:border-0 text-gray-200">
              {r.cells.map((c, i) => <td key={i} className={cn('px-3 py-2', right.includes(i) && 'text-right tabular-nums')}>{c}</td>)}
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={heads.length} className="px-3 py-6 text-center text-gray-500">{loading ? 'Loading…' : empty}</td></tr>}
        </tbody>
      </table>
    </div>
  )
}
