import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { ChevronDown, ChevronRight, Receipt, Search, Upload, X } from 'lucide-react'
import { db, collection, doc, limit, onSnapshot, query, writeBatch } from '../../lib/firebase'
import { useAuth } from '../../contexts/AuthContext'
import { cn } from '../../lib/utils'
import { billingTotals, inr, invoiceState, type FedexInvoice, type InvoiceState } from './fedexInvoices'
import { parseInvoiceFile, type InvoiceRead } from './fedexInvoiceParse'
import { parseChargeFile, type ChargeRead } from './fedexChargeParse'
import { invoiceChecks, type FedexCharge } from './fedexCharges'
import { buildInvoiceRows, inferredForTotals, searchInvoices, type ChargeLike, type InvoiceRow } from './fedexInvoiceView'

const COLLECTION = 'fedexInvoices'
const CHARGES = 'fedexCharges'

const STATE_STYLE: Record<InvoiceState, string> = {
  paid: 'bg-green-500/15 text-green-400',
  past_due: 'bg-red-500/15 text-red-400',
  open: 'bg-amber-500/15 text-amber-400',
}
const STATE_LABEL: Record<InvoiceState, string> = { paid: 'Paid', past_due: 'Past due', open: 'Open' }

/** A YYYY-MM-DD date as 16 Nov 2026. */
function show(d?: string): string {
  if (!d) return '–'
  const [y, m, day] = d.split('-').map(Number)
  return new Date(y, m - 1, day).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
}

const todayISO = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * FedEx billing: the account balance, what is past due, and the invoices.
 *
 * Two kinds of Billing Online download are dropped on this page, read by column names and checked
 * by a person before saving: the invoice list (invoices, keyed by invoice number) and the charge
 * download (what FedEx billed per tracking number, keyed by tracking number). Saving again with a
 * newer download updates the same records, so nothing doubles.
 */
export function FedexBilling() {
  const { user } = useAuth()
  const [list, setList] = useState<FedexInvoice[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [draft, setDraft] = useState<(InvoiceRead & { fileName: string }) | null>(null)
  const [dragging, setDragging] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const [charges, setCharges] = useState<FedexCharge[]>([])
  const [chargesError, setChargesError] = useState('')
  const [chargeDraft, setChargeDraft] = useState<(ChargeRead & { fileName: string }) | null>(null)
  const [savingCharges, setSavingCharges] = useState(false)
  const [search, setSearch] = useState('')

  // Invoices come about one a week, so the whole list is small. The limit is a safety net.
  useEffect(() => onSnapshot(query(collection(db, COLLECTION), limit(500)), snap => {
    setList(snap.docs.map(d => ({ ...d.data(), id: d.id }) as FedexInvoice))
    setError('')
    setLoading(false)
  }, err => {
    console.error('[fedex billing] listener failed', err)
    setError(err.code === 'permission-denied'
      ? 'Billing is not switched on yet: the database rule for FedEx invoices has not been deployed. Ask whoever deploys the Firestore rules to run the deploy.'
      : err.message)
    setLoading(false)
  }), [])

  // One record per tracking number, about a hundred a year, so the whole list is small.
  useEffect(() => onSnapshot(query(collection(db, CHARGES), limit(2000)), snap => {
    setCharges(snap.docs.map(d => ({ ...d.data(), id: d.id }) as FedexCharge))
    setChargesError('')
  }, err => {
    console.error('[fedex billing] charges listener failed', err)
    setChargesError(err.code === 'permission-denied'
      ? 'Charges per tracking number are not switched on yet: the database rule for FedEx charges has not been deployed. Ask whoever deploys the Firestore rules to run the deploy.'
      : err.message)
  }), [])

  const today = todayISO()
  const rows = useMemo(() => buildInvoiceRows(list, charges), [list, charges])
  const totals = useMemo(() => billingTotals([...list, ...inferredForTotals(rows)], today), [list, rows, today])
  // The newest date any balance is true for: a FedEx statement, or the latest invoice email.
  const asOf = useMemo(() => list.reduce((m, i) => (i.balanceAsOf && i.balanceAsOf > m ? i.balanceAsOf : m), ''), [list])

  const readFile = async (files: FileList | File[] | null) => {
    const picked = files ? Array.from(files) : []
    if (!picked.length) return
    if (picked.length > 1) toast('One file at a time: reading the first one.')
    const file = picked[0]
    if (/\.pdf$/i.test(file.name)) {
      return toast.error('PDF isn\'t read here. In Billing Online, use Download and choose Excel or CSV.')
    }
    setReading(true)
    try {
      const buf = await file.arrayBuffer()
      // The charge download (one row per tracking number) is tried first; anything else is read as the invoice list.
      const charge = await parseChargeFile(buf)
      if (charge) {
        if (!charge.charges.length) toast.error('The file has no tracking numbers with a charge total.')
        else setChargeDraft({ ...charge, fileName: file.name })
        return
      }
      const read = await parseInvoiceFile(buf)
      if (!read.invoices.length) {
        toast.error(read.headerFound
          ? 'The file has no invoice rows with an amount.'
          : 'This is not a FedEx invoice list or charge download. An invoice list needs columns for the invoice number and an amount or balance. A charge download needs the air waybill number, the invoice number and the air waybill total amount.')
        return
      }
      setDraft({ ...read, fileName: file.name })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not read the file')
    } finally {
      setReading(false)
      if (input.current) input.current.value = ''
    }
  }

  const save = async () => {
    if (!draft || saving) return
    setSaving(true)
    try {
      const now = Date.now()
      for (let i = 0; i < draft.invoices.length; i += 400) {
        const batch = writeBatch(db)
        for (const inv of draft.invoices.slice(i, i + 400)) {
          batch.set(doc(db, COLLECTION, inv.id), {
            ...inv, source: 'upload', updatedAtMs: now, updatedBy: user?.id ?? '', updatedByName: user?.name ?? '',
          }, { merge: true })
        }
        await batch.commit()
      }
      toast.success(`Saved ${draft.invoices.length} invoice${draft.invoices.length === 1 ? '' : 's'}`)
      setDraft(null)
    } catch (err) {
      toast.error(`Could not save the invoices: ${err instanceof Error ? err.message : 'unknown error'}`)
    } finally {
      setSaving(false)
    }
  }

  const saveCharges = async () => {
    if (!chargeDraft || savingCharges) return
    setSavingCharges(true)
    try {
      const now = Date.now()
      for (let i = 0; i < chargeDraft.charges.length; i += 400) {
        const batch = writeBatch(db)
        for (const c of chargeDraft.charges.slice(i, i + 400)) {
          batch.set(doc(db, CHARGES, c.id), {
            ...c, source: 'upload', updatedAtMs: now, updatedBy: user?.id ?? '', updatedByName: user?.name ?? '',
          }, { merge: true })
        }
        await batch.commit()
      }
      toast.success(`Saved charges for ${chargeDraft.charges.length} tracking number${chargeDraft.charges.length === 1 ? '' : 's'}`)
      setChargeDraft(null)
    } catch (err) {
      toast.error(`Could not save the charges: ${err instanceof Error ? err.message : 'unknown error'}`)
    } finally {
      setSavingCharges(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <h1 className="page-title">FedEx billing</h1>
        <button type="button" disabled={reading}
          onClick={() => input.current?.click()}
          className="flex items-center gap-2 px-3 py-2 text-sm rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50">
          <Upload className="w-4 h-4" />{reading ? 'Reading…' : 'Upload FedEx file'}
        </button>
        <input ref={input} type="file" accept=".xlsx,.xls,.csv" className="hidden"
          onChange={e => void readFile(e.target.files)} />
      </div>

      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="rounded-xl border border-gray-800 p-4">
          <p className="text-xs uppercase tracking-wide text-gray-500">Account balance</p>
          <p className="text-2xl font-semibold text-white mt-1">{inr(totals.balance)}</p>
          <p className="text-xs text-gray-500 mt-1">{totals.openCount} open invoice{totals.openCount === 1 ? '' : 's'}</p>
        </div>
        <div className="rounded-xl border border-gray-800 p-4">
          <p className="text-xs uppercase tracking-wide text-gray-500">Past due</p>
          <p className={cn('text-2xl font-semibold mt-1', totals.pastDue > 0 ? 'text-red-400' : 'text-white')}>{inr(totals.pastDue)}</p>
          <p className="text-xs text-gray-500 mt-1">
            {totals.pastDueCount} past due invoice{totals.pastDueCount === 1 ? '' : 's'}
            {asOf ? ` · balances as of ${asOf.split('-').reverse().join('/')}` : ''}
          </p>
        </div>
      </div>

      {draft && (
        <div className="rounded-xl border border-indigo-500/40 p-4 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-sm text-white">Check these before saving</p>
              <p className="text-xs text-gray-500">
                {draft.fileName} · {draft.invoices.length} invoice{draft.invoices.length === 1 ? '' : 's'} read
                {draft.skipped > 0 && ` · ${draft.skipped} row${draft.skipped === 1 ? '' : 's'} left out (no amount)`}.
                Invoices already saved are updated, not added twice.
              </p>
            </div>
            <button type="button" aria-label="Discard this file" title="Discard this file" onClick={() => setDraft(null)}
              className="text-gray-500 hover:text-gray-300"><X className="w-4 h-4" /></button>
          </div>
          <InvoiceTable rows={draft.invoices as unknown as FedexInvoice[]} today={today} />
          <div className="flex gap-2">
            <button type="button" onClick={() => void save()} disabled={saving}
              className="px-3 py-2 text-sm rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50">
              {saving ? 'Saving…' : `Save ${draft.invoices.length} invoice${draft.invoices.length === 1 ? '' : 's'}`}
            </button>
            <button type="button" onClick={() => setDraft(null)} disabled={saving}
              className="px-3 py-2 text-sm rounded-lg border border-gray-700 text-gray-300 hover:bg-gray-800">Cancel</button>
          </div>
        </div>
      )}

      {chargeDraft && <ChargeReview draft={chargeDraft} saving={savingCharges}
        onSave={() => void saveCharges()} onCancel={() => setChargeDraft(null)} />}

      <div
        onDragOver={e => { e.preventDefault(); setDragging(true) }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => { e.preventDefault(); setDragging(false); void readFile(e.dataTransfer.files) }}
        className={cn('rounded-xl border p-3 space-y-3 transition-colors', dragging ? 'border-indigo-500 bg-indigo-500/5' : 'border-gray-800')}
      >
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <p className="text-sm text-white">Invoices</p>
          <label className="relative">
            <Search className="w-4 h-4 text-gray-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Invoice or tracking number"
              aria-label="Search by invoice number or tracking number"
              className="pl-8 pr-3 py-1.5 text-sm rounded-lg bg-gray-900 border border-gray-700 text-gray-200 placeholder-gray-600 w-60" />
          </label>
        </div>
        {chargesError && <p className="text-sm text-red-400" role="alert">{chargesError}</p>}
        {loading ? (
          <p className="text-sm text-gray-500 p-1">Loading…</p>
        ) : rows.length === 0 ? (
          <div className="flex items-start gap-3 p-1 text-sm text-gray-400">
            <Receipt className="w-5 h-5 mt-0.5 text-gray-500 shrink-0" />
            <p>
              No invoices yet. In FedEx Billing Online, tick the invoices you want, click Download and choose Excel,
              then drop the file here or use Upload FedEx file. The detailed file with one row per air waybill lists each
              invoice's tracking numbers and charges.
            </p>
          </div>
        ) : (
          <InvoiceList rows={rows} query={search} today={today} />
        )}
      </div>
    </div>
  )
}

function ChargeReview({ draft, saving, onSave, onCancel }: {
  draft: ChargeRead & { fileName: string }; saving: boolean; onSave: () => void; onCancel: () => void
}) {
  const checks = useMemo(() => invoiceChecks(draft.charges), [draft.charges])
  const reviewRows = useMemo(() => buildInvoiceRows([], draft.charges), [draft.charges])
  const bad = checks.filter(c => !c.ok)
  const n = draft.charges.length
  return (
    <div className="rounded-xl border border-indigo-500/40 p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm text-white">Check these charges before saving</p>
          <p className="text-xs text-gray-500">
            {draft.fileName} · {n} tracking number{n === 1 ? '' : 's'} on {checks.length} invoice{checks.length === 1 ? '' : 's'}.
            Tracking numbers already saved are updated, not added twice.
          </p>
        </div>
        <button type="button" aria-label="Discard this file" title="Discard this file" onClick={onCancel}
          className="text-gray-500 hover:text-gray-300"><X className="w-4 h-4" /></button>
      </div>
      {bad.length === 0 ? (
        <p className="text-xs text-green-400">Each invoice's tracking numbers add up to its invoice amount.</p>
      ) : (
        <div className="text-xs text-amber-400 space-y-0.5" role="alert">
          <p>{bad.length} invoice{bad.length === 1 ? '' : 's'} do not add up. Rows may be missing from the download:</p>
          {bad.map(b => (
            <p key={b.invoiceNumber}>{b.invoiceNumber}: tracking numbers add up to {inr(b.chargesTotal)}, the invoice says {inr(b.invoiceTotal ?? 0)}</p>
          ))}
        </div>
      )}
      <div className="max-h-96 overflow-y-auto">
        <InvoiceList rows={reviewRows} query="" today="" />
      </div>
      <div className="flex gap-2">
        <button type="button" onClick={onSave} disabled={saving}
          className="px-3 py-2 text-sm rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50">
          {saving ? 'Saving…' : `Save ${n} tracking number${n === 1 ? '' : 's'}`}
        </button>
        <button type="button" onClick={onCancel} disabled={saving}
          className="px-3 py-2 text-sm rounded-lg border border-gray-700 text-gray-300 hover:bg-gray-800">Cancel</button>
      </div>
    </div>
  )
}

/**
 * Invoices, newest first, each with its tracking numbers underneath. The invoice number is the main
 * thing: a search by invoice number (dashes optional) lists that invoice, and a search by a tracking
 * number opens the invoice that holds it. Click a tracking number for FedEx's charge lines.
 */
function InvoiceList({ rows, query, today }: { rows: InvoiceRow[]; query: string; today: string }) {
  const [openInvoices, setOpenInvoices] = useState<Set<string>>(new Set())
  const [openShipment, setOpenShipment] = useState<string | null>(null)
  const matches = useMemo(() => searchInvoices(rows, query), [rows, query])
  const toggle = (id: string) => setOpenInvoices(prev => {
    const next = new Set(prev)
    if (!next.delete(id)) next.add(id)
    return next
  })
  if (matches.length === 0) return <p className="text-sm text-gray-500 p-1">No invoice or tracking number matches “{query.trim()}”.</p>
  const anyList = matches.some(m => m.row.list || m.row.inferredBalance !== undefined)
  const inferredFrom = matches.find(m => m.row.inferredBalance !== undefined)?.row.inferredFrom
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs uppercase tracking-wide text-gray-500">
            <th className="px-3 py-2 font-medium">Invoice</th>
            <th className="px-3 py-2 font-medium">Invoice date</th>
            <th className="px-3 py-2 font-medium">Due date</th>
            <th className="px-3 py-2 font-medium text-right">Tracking numbers</th>
            <th className="px-3 py-2 font-medium text-right">Amount</th>
            {anyList && <th className="px-3 py-2 font-medium">Status</th>}
            {anyList && <th className="px-3 py-2 font-medium text-right">Balance</th>}
          </tr>
        </thead>
        <tbody>
          {matches.map(({ row, byTracking }) => {
            const open = openInvoices.has(row.id) || (byTracking && query.trim() !== '')
            const worked = !row.list && row.inferredBalance !== undefined
            const balance = row.list ? row.list.balance : row.inferredBalance
            const state = !today ? null
              : row.list ? invoiceState(row.list, today)
              : worked ? invoiceState({ balance: row.inferredBalance as number, dueDate: row.dueDate, statusText: '', kind: 'invoice' }, today)
              : null
            const cols = 5 + (anyList ? 2 : 0)
            return (
              <Fragment key={row.id}>
                <tr className="border-t border-gray-800 cursor-pointer hover:bg-gray-900/50" onClick={() => toggle(row.id)}>
                  <td className="px-3 py-2 text-gray-100 font-medium">
                    <button type="button" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} tracking numbers for invoice ${row.invoiceNumber}`}
                      className="inline-flex items-center gap-1.5" onClick={e => { e.stopPropagation(); toggle(row.id) }}>
                      {open ? <ChevronDown className="w-3.5 h-3.5 text-gray-500" /> : <ChevronRight className="w-3.5 h-3.5 text-gray-500" />}
                      {row.invoiceNumber}
                      {row.list?.kind === 'credit' && <span className="ml-1 text-xs font-normal text-gray-500">credit note</span>}
                    </button>
                  </td>
                  <td className="px-3 py-2 text-gray-400">{show(row.invoiceDate)}</td>
                  <td className="px-3 py-2 text-gray-400">{show(row.dueDate)}</td>
                  <td className="px-3 py-2 text-right text-gray-400">{row.shipments.length || '–'}</td>
                  <td className="px-3 py-2 text-right text-gray-200">{row.amount !== undefined ? inr(row.amount) : '–'}</td>
                  {anyList && (
                    <td className="px-3 py-2">
                      {state ? <span className={cn('px-2 py-0.5 rounded-full text-xs', STATE_STYLE[state])}>{STATE_LABEL[state]}{worked ? '*' : ''}</span> : <span className="text-gray-600">–</span>}
                    </td>
                  )}
                  {anyList && <td className="px-3 py-2 text-right text-gray-200">{balance !== undefined ? <>{inr(balance)}{worked ? '*' : ''}</> : '–'}</td>}
                </tr>
                {open && (
                  <tr className="bg-gray-900/40">
                    <td colSpan={cols} className="px-3 py-2">
                      {row.shipments.length === 0 ? (
                        <p className="text-xs text-gray-500 ml-6">
                          No tracking numbers saved for this invoice yet. Drop the detailed Excel (one row per air waybill) to add them.
                        </p>
                      ) : (
                        <div className="ml-6 space-y-2">
                          {!row.complete && (
                            <p className="text-xs text-amber-400" role="alert">
                              The tracking numbers saved add up to {inr(row.chargesTotal)}, but the invoice is {inr(row.amount ?? 0)}. Some may be missing.
                            </p>
                          )}
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="text-left text-xs uppercase tracking-wide text-gray-500">
                                <th className="px-2 py-1 font-medium">Tracking number</th>
                                <th className="px-2 py-1 font-medium">Service</th>
                                <th className="px-2 py-1 font-medium text-right">Weight</th>
                                <th className="px-2 py-1 font-medium text-right">Total</th>
                              </tr>
                            </thead>
                            <tbody>
                              {row.shipments.map(c => (
                                <ShipmentRow key={c.id} c={c} highlight={query.trim() !== '' && c.trackingNumber.includes(query.replace(/\s+/g, ''))}
                                  open={openShipment === c.id} onToggle={() => setOpenShipment(openShipment === c.id ? null : c.id)} />
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
      {inferredFrom && (
        <p className="text-xs text-gray-500 mt-2 px-3">
          * Worked out from the FedEx statement of {show(inferredFrom)}: an invoice that is not on it has been paid, and one newer than it is still open.
          FedEx's own figure replaces it when the invoice email or the next statement arrives.
        </p>
      )}
    </div>
  )
}

function ShipmentRow({ c, open, highlight, onToggle }: { c: ChargeLike; open: boolean; highlight: boolean; onToggle: () => void }) {
  return (
    <>
      <tr className={cn('border-t border-gray-800 cursor-pointer hover:bg-gray-900/50', highlight && 'bg-indigo-500/10')} onClick={onToggle}>
        <td className="px-2 py-1.5 text-gray-200">
          <button type="button" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} charges for ${c.trackingNumber}`}
            className="inline-flex items-center gap-1.5" onClick={e => { e.stopPropagation(); onToggle() }}>
            {open ? <ChevronDown className="w-3.5 h-3.5 text-gray-500" /> : <ChevronRight className="w-3.5 h-3.5 text-gray-500" />}
            {c.trackingNumber}
          </button>
        </td>
        <td className="px-2 py-1.5 text-gray-400">{c.service ?? '–'}</td>
        <td className="px-2 py-1.5 text-right text-gray-400">{c.weight !== undefined ? `${c.weight} ${c.weightUnit ?? ''}`.trim() : '–'}</td>
        <td className="px-2 py-1.5 text-right text-gray-200">{inr(c.total)}</td>
      </tr>
      {open && (
        <tr className="bg-gray-900/60">
          <td colSpan={4} className="px-2 py-2">
            <div className="max-w-sm ml-6 space-y-0.5">
              {c.lines.map((l, i) => (
                <div key={`${l.label}-${i}`} className="flex justify-between gap-6 text-xs">
                  <span className="text-gray-400">{l.label}</span>
                  <span className={cn(l.amount < 0 ? 'text-green-400' : 'text-gray-300')}>{inr(l.amount)}</span>
                </div>
              ))}
              <div className="flex justify-between gap-6 text-xs border-t border-gray-800 pt-0.5">
                <span className="text-gray-300">Total</span><span className="text-gray-100">{inr(c.total)}</span>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

function InvoiceTable({ rows, today }: { rows: FedexInvoice[]; today: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs uppercase tracking-wide text-gray-500">
            <th className="px-3 py-2 font-medium">Invoice</th>
            <th className="px-3 py-2 font-medium">Invoice date</th>
            <th className="px-3 py-2 font-medium">Due date</th>
            <th className="px-3 py-2 font-medium">Status</th>
            <th className="px-3 py-2 font-medium text-right">Amount</th>
            <th className="px-3 py-2 font-medium text-right">Balance</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(inv => {
            const state = invoiceState(inv, today)
            return (
              <tr key={inv.id} className="border-t border-gray-800">
                <td className="px-3 py-2 text-gray-200">
                  {inv.invoiceNumber}{inv.kind === 'credit' && <span className="ml-2 text-xs text-gray-500">credit note</span>}
                </td>
                <td className="px-3 py-2 text-gray-400">{show(inv.invoiceDate)}</td>
                <td className="px-3 py-2 text-gray-400">{show(inv.dueDate)}</td>
                <td className="px-3 py-2">
                  <span className={cn('px-2 py-0.5 rounded-full text-xs', STATE_STYLE[state])}>{STATE_LABEL[state]}</span>
                </td>
                <td className="px-3 py-2 text-right text-gray-300">{inr(inv.amount)}</td>
                <td className="px-3 py-2 text-right text-gray-200">{inr(inv.balance)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
