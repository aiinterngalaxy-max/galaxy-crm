import { useEffect, useMemo, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { Receipt, Upload, X } from 'lucide-react'
import { db, collection, doc, limit, onSnapshot, query, writeBatch } from '../../lib/firebase'
import { useAuth } from '../../contexts/AuthContext'
import { cn } from '../../lib/utils'
import { billingTotals, inr, invoiceState, sortInvoices, type FedexInvoice, type InvoiceState } from './fedexInvoices'
import { parseInvoiceFile, type InvoiceRead } from './fedexInvoiceParse'

const COLLECTION = 'fedexInvoices'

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
 * Invoices come in from a Billing Online download that is dropped on this page, read by column
 * names and checked by a person before saving. Saving again with a newer download updates the
 * same invoices (they are keyed by invoice number), so nothing doubles.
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

  const today = todayISO()
  const sorted = useMemo(() => sortInvoices(list), [list])
  const totals = useMemo(() => billingTotals(list, today), [list, today])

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
      const read = await parseInvoiceFile(await file.arrayBuffer())
      if (!read.invoices.length) {
        toast.error(read.headerFound
          ? 'The file has no invoice rows with an amount.'
          : 'No invoice list found. The file needs columns for the invoice number and an amount or balance.')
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

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <h1 className="page-title">FedEx billing</h1>
        <button type="button" disabled={reading}
          onClick={() => input.current?.click()}
          className="flex items-center gap-2 px-3 py-2 text-sm rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50">
          <Upload className="w-4 h-4" />{reading ? 'Reading…' : 'Upload invoice list'}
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
          <p className="text-xs text-gray-500 mt-1">{totals.pastDueCount} past due invoice{totals.pastDueCount === 1 ? '' : 's'}</p>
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

      <div
        onDragOver={e => { e.preventDefault(); setDragging(true) }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => { e.preventDefault(); setDragging(false); void readFile(e.dataTransfer.files) }}
        className={cn('rounded-xl border p-3 transition-colors', dragging ? 'border-indigo-500 bg-indigo-500/5' : 'border-gray-800')}
      >
        {loading ? (
          <p className="text-sm text-gray-500 p-3">Loading…</p>
        ) : sorted.length === 0 ? (
          <div className="flex items-start gap-3 p-3 text-sm text-gray-400">
            <Receipt className="w-5 h-5 mt-0.5 text-gray-500 shrink-0" />
            <p>
              No invoices yet. In FedEx Billing Online, open Invoices, click Download and choose Excel or CSV,
              then drop the file here or use Upload invoice list.
            </p>
          </div>
        ) : (
          <InvoiceTable rows={sorted} today={today} />
        )}
      </div>
    </div>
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
