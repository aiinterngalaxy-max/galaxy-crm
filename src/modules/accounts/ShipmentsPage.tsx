import { useState, useEffect, useRef, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, Download, ExternalLink, FileSpreadsheet, Loader2, RefreshCw, Search, Trash2, Upload, X } from 'lucide-react'
import Papa from 'papaparse'
import toast from 'react-hot-toast'
import { Card } from '../../components/ui/Card'
import { Input } from '../../components/ui/Input'
import { Button } from '../../components/ui/Button'
import { cn } from '../../lib/utils'
import { useAuth } from '../../contexts/AuthContext'
import { auth, db, collection, doc, getDoc, setDoc, updateDoc, onSnapshot } from '../../lib/firebase'
import { arrayUnion } from 'firebase/firestore'
import { uploadToDrive } from '../../lib/googleDrive'
import { getDriveAccessToken } from '../../lib/googleDriveAuth'
import { extractRawText } from '../../lib/documentExtraction'
import { callClaude } from '../../lib/ai'
import {
  EMPTY_DETAILS, dutyAmount, dutyMismatch, extractionPrompt, filterShipments, needsRefresh,
  parseTrackingNumbers, readExtraction, shipmentFacts, trackDate,
  BOXES, fitUpdate, inBox, readFitRows, shipDay, statusOf, type ShipmentBox,
  type Shipment, type ShipmentDetails, type ShipmentDocKind, type TrackResult,
} from './shipments'

const COLLECTION = 'fedexShipments'
const NOT_CONFIGURED = 'fedex-not-configured'

const rupees = (n: number | null) => (n === null ? '—' : `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)

async function fetchTracking(numbers: string[]): Promise<TrackResult[]> {
  const idToken = await auth.currentUser?.getIdToken()
  const res = await fetch('/api/fedex-track', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken, trackingNumbers: numbers }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.error || `Tracking failed (${res.status})`)
  return data.results ?? []
}

/** Asks FedEx about these numbers (30 per call) and saves the answers on each shipment. */
async function refreshShipments(numbers: string[]): Promise<void> {
  for (let i = 0; i < numbers.length; i += 30) {
    const results = await fetchTracking(numbers.slice(i, i + 30))
    await Promise.all(results.filter(r => numbers.includes(r.trackingNumber)).map(r =>
      updateDoc(doc(db, COLLECTION, r.trackingNumber),
        // A FedEx error must not wipe the last good tracking saved here.
        r.error ? { trackingError: r.error } : { tracking: { ...r, fetchedAt: Date.now() }, trackingError: '' }),
    ))
  }
}

export function ShipmentsPage() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const [list, setList] = useState<Shipment[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [entry, setEntry] = useState('')
  const [search, setSearch] = useState('')
  const [box, setBox] = useState<ShipmentBox>('all')
  const [perPage, setPerPage] = useState(25)
  const [page, setPage] = useState(0)
  const [importing, setImporting] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [notConfigured, setNotConfigured] = useState(false)
  const autoRefreshed = useRef(false)

  const refresh = useCallback(async (numbers: string[], quiet = false) => {
    if (numbers.length === 0) return
    setBusy(true)
    try {
      await refreshShipments(numbers)
      setNotConfigured(false)
      if (!quiet) toast.success('Tracking updated')
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Tracking failed'
      if (message === NOT_CONFIGURED) setNotConfigured(true)
      else toast.error(message)
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => onSnapshot(collection(db, COLLECTION), snap => {
    const rows = snap.docs.map(d => ({ ...EMPTY_DETAILS, documents: [], ...d.data(), id: d.id }) as unknown as Shipment)
    setList(rows)
    setError('')
    setLoading(false)
    if (!autoRefreshed.current && !snap.metadata.fromCache) {
      autoRefreshed.current = true
      refresh(rows.filter(s => !s.removed && needsRefresh(s, Date.now())).map(s => s.trackingNumber), true)
    }
  }, err => {
    console.error('[shipments] listener failed', err)
    setError(err.message)
    setLoading(false)
  }), [refresh])

  const add = async (e: React.FormEvent) => {
    e.preventDefault()
    const { valid, invalid } = parseTrackingNumbers(entry)
    if (invalid.length) return toast.error(`Not a FedEx tracking number: ${invalid.join(', ')}`)
    if (!valid.length) return
    try {
      const added: string[] = []
      for (const n of valid) {
        const ref = doc(db, COLLECTION, n)
        const found = await getDoc(ref)
        if (found.exists()) {
          if (found.data()?.removed) { await updateDoc(ref, { removed: false }); added.push(n) }
          else toast(`${n} is already in the list`)
          continue
        }
        await setDoc(ref, {
          ...EMPTY_DETAILS,
          trackingNumber: n,
          documents: [],
          createdBy: user?.id ?? '',
          createdByName: user?.name ?? '',
          createdAtMs: Date.now(),
        })
        added.push(n)
      }
      setEntry('')
      if (added.length === 1) { setBox('all'); setOpenId(added[0]) }
      await refresh(added)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not add the shipment')
    }
  }

  const importFile = async (file: File) => {
    setImporting(true)
    try {
      const parsed = Papa.parse<Record<string, string>>(await file.text(), { header: true, skipEmptyLines: true })
      const rows = readFitRows(parsed.data)
      if (!rows.length) throw new Error('No shipments found. Use the CSV from the Download button of the FedEx Import Tool.')
      const fresh: string[] = []
      let updated = 0
      for (const { trackingNumber, fit } of rows) {
        const ref = doc(db, COLLECTION, trackingNumber)
        const found = await getDoc(ref)
        if (found.exists()) {
          await updateDoc(ref, fitUpdate(found.data() as ShipmentDetails, fit))
          updated++
        } else {
          await setDoc(ref, {
            ...EMPTY_DETAILS, ...fitUpdate(undefined, fit), trackingNumber, documents: [],
            createdBy: user?.id ?? '', createdByName: user?.name ?? '', createdAtMs: Date.now(),
          })
          fresh.push(trackingNumber)
        }
      }
      toast.success(`File read: ${fresh.length} added, ${updated} updated`)
      await refresh(fresh, true)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not read the file')
    } finally {
      setImporting(false)
    }
  }

  const shown = filterShipments(list, search, box)
  const pages = Math.max(1, Math.ceil(shown.length / perPage))
  const current = Math.min(page, pages - 1)
  const rows = shown.slice(current * perPage, (current + 1) * perPage)
  const selected = list.find(s => s.id === openId && !s.removed)

  const download = () => {
    const csv = Papa.unparse(shown.map(s => Object.fromEntries(COLUMNS.map(([label, value]) => [label, value(s)]))), { escapeFormulae: true })
    const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = 'galaxy-shipments.csv'
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-4">
        <button onClick={() => navigate('/accounts')} aria-label="Back to Accounts"
          className="text-gray-400 hover:text-gray-200 transition-colors">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="flex-1">
          <h1 className="page-title">Shipments</h1>
          <p className="text-sm text-gray-500 mt-0.5">FedEx tracking, ETA, origin, product and duty</p>
        </div>
        <Button variant="secondary" size="sm" disabled={busy} icon={<RefreshCw className={cn('w-4 h-4', busy && 'animate-spin')} />}
          onClick={() => refresh(list.filter(s => !s.removed && (!s.tracking?.delivered || needsRefresh(s, Date.now()))).map(s => s.trackingNumber))}>
          Refresh
        </Button>
      </div>

      {notConfigured && (
        <Card>
          <p className="text-sm text-amber-400">
            FedEx keys are not added yet, so status and ETA stay empty. You can still add shipments, products, duty and documents.
          </p>
        </Card>
      )}

      <form onSubmit={add} className="flex gap-3 items-end">
        <Input label="Add tracking number" placeholder="Paste one or more, separated by commas" value={entry}
          onChange={e => setEntry(e.target.value)} />
        <Button type="submit" variant="primary" disabled={busy || !entry.trim()}>Add</Button>
      </form>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        {BOXES.map(([key, label]) => (
          <button key={key} aria-pressed={box === key} onClick={() => { setBox(key); setPage(0) }}
            className={cn('text-left rounded-xl border bg-gray-900 px-4 py-3 transition-colors',
              box === key ? 'border-gold-500' : 'border-gray-800 hover:border-gray-700')}>
            <p className="text-2xl font-semibold text-gray-100 tabular-nums">{list.filter(s => !s.removed && inBox(s, key)).length}</p>
            <p className="text-[11px] uppercase tracking-wider text-gray-500">{label}</p>
          </button>
        ))}
      </div>

      <div className="flex flex-col sm:flex-row gap-3 sm:items-end">
        <Input label="Search" placeholder="Tracking number, supplier, product or origin" value={search}
          leftIcon={<Search className="w-4 h-4" />} onChange={e => { setSearch(e.target.value); setPage(0) }} />
        <label className={cn('flex items-center justify-center gap-1.5 whitespace-nowrap text-sm text-gray-200 border border-gray-700 rounded-lg px-3 py-2 cursor-pointer hover:border-gold-500/50', importing && 'opacity-50 pointer-events-none')}>
          {importing ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSpreadsheet className="w-4 h-4" />} Upload FedEx file
          <input type="file" accept=".csv" className="hidden" aria-label="Upload FedEx file"
            onChange={e => { const f = e.target.files?.[0]; if (f) importFile(f); e.target.value = '' }} />
        </label>
        <Button variant="secondary" disabled={!shown.length} icon={<Download className="w-4 h-4" />} onClick={download}>Download</Button>
      </div>

      {selected && (
        <Card padding="sm">
          <div className="flex items-center justify-between">
            <p className="text-sm font-semibold text-gray-100">{selected.trackingNumber}</p>
            <button onClick={() => setOpenId(null)} aria-label="Close details" className="p-1.5 text-gray-500 hover:text-gray-200">
              <X className="w-4 h-4" />
            </button>
          </div>
          <ShipmentEditor key={selected.id} shipment={selected} />
        </Card>
      )}

      {loading && (
        <div className="flex items-center justify-center py-12 text-gray-600 text-sm gap-2">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading…
        </div>
      )}
      {!loading && error && <Card><p className="text-sm text-red-400 text-center py-6">Could not load shipments: {error}</p></Card>}
      {!loading && !error && shown.length === 0 && (
        <Card><p className="text-sm text-gray-500 text-center py-6">{list.some(s => !s.removed) ? 'Nothing matches.' : 'No shipments yet. Add a tracking number above.'}</p></Card>
      )}

      {shown.length > 0 && (
        <Card padding="none">
          <div className="overflow-x-auto">
            <table className="w-full text-xs whitespace-nowrap">
              <thead>
                <tr className="border-b border-gray-800 text-left text-[10px] uppercase tracking-wider text-gray-500">
                  {COLUMNS.map(([label], i) => <th key={label} className="px-3 py-2">{label}{i === 0 && <span className="sr-only"> (open for details)</span>}</th>)}
                </tr>
              </thead>
              <tbody>
                {rows.map(s => (
                  <tr key={s.id} className={cn('border-b border-gray-800/60 last:border-0', openId === s.id && 'bg-gray-800/40')}>
                    {COLUMNS.map(([label, value], i) => (
                      <td key={label} className="px-3 py-2.5 text-gray-300 max-w-[16rem] truncate" title={value(s)}>
                        {i === 0
                          ? <button onClick={() => { setOpenId(s.id); window.scrollTo({ top: 0, behavior: 'smooth' }) }} className="text-gold-400 hover:underline">{value(s)}</button>
                          : value(s) || '—'}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-gray-800 px-3 py-2 text-xs text-gray-500">
            <span>Showing {current * perPage + 1} to {current * perPage + rows.length} of {shown.length}</span>
            <span className="flex items-center gap-2">
              <select aria-label="Items per page" className="form-input w-20 py-1" value={perPage} onChange={e => { setPerPage(Number(e.target.value)); setPage(0) }}>
                {[10, 25, 50].map(n => <option key={n} value={n}>{n}</option>)}
              </select>
              <Button variant="secondary" size="sm" disabled={current === 0} onClick={() => setPage(current - 1)}>Previous</Button>
              <Button variant="secondary" size="sm" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>Next</Button>
            </span>
          </div>
        </Card>
      )}
    </div>
  )
}

/** Table columns, also used for the downloaded file. */
const COLUMNS: [string, (s: Shipment) => string][] = [
  ['Tracking number', s => s.trackingNumber],
  ['Status', statusOf],
  ['Ship date', s => trackDate(shipDay(s))],
  ['ETA / delivered', s => trackDate((s.tracking?.delivered ? s.tracking.actualDelivery : s.tracking?.estimatedDelivery) ?? '')],
  ['Supplier', s => s.supplier || s.fit?.supplierCompany || ''],
  ['From', s => s.tracking?.origin || [s.fit?.shipperCity, s.fit?.shipperCountry].filter(Boolean).join(', ')],
  ['Invoice value', s => s.fit?.invoiceValue ?? ''],
  ['Duties and taxes', s => (dutyAmount(s) === null ? '' : rupees(dutyAmount(s)))],
  ['Duties status', s => s.fit?.dutiesStatus ?? ''],
  ['Product', s => s.product],
  ['Recipient', s => s.fit?.recipientName ?? ''],
  ['Service type', s => s.tracking?.service || s.fit?.serviceType || ''],
  ['Packages', s => s.tracking?.packages || s.fit?.packages || ''],
  ['Documents', s => (s.documents.length ? `${s.documents.length} uploaded` : s.fit?.actions || 'None uploaded')],
  ['Broker', s => s.fit?.brokerOption ?? ''],
  ['Account number', s => s.fit?.accountNumber ?? ''],
]

const TEXT_FIELDS = [
  ['supplier', 'Supplier'], ['product', 'Product'], ['invoiceNumber', 'Supplier invoice no.'], ['boeNumber', 'Bill of entry no.'],
] as const
const AMOUNT_FIELDS = [
  ['bcd', 'Basic customs duty'], ['sws', 'Social welfare surcharge'], ['igst', 'IGST'],
  ['otherCharges', 'Other charges'], ['dutyTotal', 'Total duty paid'],
] as const

function pickDetails(s: Shipment): ShipmentDetails {
  return Object.fromEntries(
    (Object.keys(EMPTY_DETAILS) as (keyof ShipmentDetails)[]).map(k => [k, s[k] ?? EMPTY_DETAILS[k]]),
  ) as unknown as ShipmentDetails
}

function ShipmentEditor({ shipment: s }: { shipment: Shipment }) {
  const [draft, setDraft] = useState<ShipmentDetails>(() => pickDetails(s))
  const [working, setWorking] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [editing, setEditing] = useState(false)
  const t = s.tracking

  const save = async () => {
    try {
      await updateDoc(doc(db, COLLECTION, s.id), { ...draft })
      setEditing(false)
      toast.success('Saved')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save')
    }
  }

  const upload = async (kind: ShipmentDocKind, file: File) => {
    try {
      setWorking('Uploading…')
      await getDriveAccessToken() // first, while the click still allows Google's popup
      const { driveFileId, driveViewUrl } = await uploadToDrive(file, () => {})
      await updateDoc(doc(db, COLLECTION, s.id), {
        documents: arrayUnion({ kind, fileName: file.name, driveFileId, driveViewUrl }),
      })
    } catch (err) {
      setWorking('')
      return toast.error(err instanceof Error ? err.message : 'Upload failed')
    }
    try {
      setWorking('Reading the document…')
      const text = await extractRawText(file, file.type, file.name)
      if (!text.trim()) throw new Error('No readable text in that file. Type the details in.')
      const reply = await callClaude(extractionPrompt(kind, text),
        'You read business documents. Never invent values. Return only JSON.', 800, 0)
      const { fields, rejected } = readExtraction(kind, reply, text)
      if (Object.keys(fields).length) await updateDoc(doc(db, COLLECTION, s.id), { ...fields })
      if (rejected.length) toast.error(`Check by hand, not found in the document: ${rejected.join(', ')}`)
      if (Object.keys(fields).length) toast.success('Details added from the document. Check them against it.')
      else toast('Nothing could be read. Use Edit to type the details.')
    } catch (err) {
      toast.error(`File saved, but it could not be read: ${err instanceof Error ? err.message : 'unknown error'}`)
    } finally {
      setWorking('')
    }
  }

  const remove = async () => {
    try {
      await updateDoc(doc(db, COLLECTION, s.id), { removed: true })
      toast.success('Removed. Add the number again to bring it back.')
    } catch {
      toast.error('Could not delete')
    }
  }

  return (
    <div className="border-t border-gray-800 mt-3 pt-4 space-y-5">
      {s.trackingError && <p className="text-xs text-red-400">FedEx: {s.trackingError}</p>}

      {editing ? (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {TEXT_FIELDS.map(([key, label]) => (
              <Input key={key} id={`${s.id}-${key}`} label={label} value={draft[key]}
                onChange={e => setDraft(d => ({ ...d, [key]: e.target.value }))} />
            ))}
            {AMOUNT_FIELDS.map(([key, label]) => (
              <Input key={key} id={`${s.id}-${key}`} label={`${label} (₹)`} type="number" min="0" step="0.01" value={draft[key] ?? ''}
                onChange={e => setDraft(d => ({ ...d, [key]: e.target.value === '' ? null : Number(e.target.value) }))} />
            ))}
            <Input id={`${s.id}-notes`} label="Notes" value={draft.notes} onChange={e => setDraft(d => ({ ...d, notes: e.target.value }))} />
          </div>
          {dutyMismatch(draft) && <p className="text-xs text-amber-400">The duty parts do not add up to the total. Check the bill.</p>}
        </>
      ) : (
        <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3">
          {shipmentFacts(s).map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-[10px] uppercase tracking-wider text-gray-600">{label}</dt>
              <dd className="text-sm text-gray-200 break-words">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {!editing && !s.product && (
        <p className="text-xs text-gray-500">The product is not in FedEx tracking or the FedEx file. Upload the supplier invoice to fill it.</p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        {editing ? (
          <>
            <Button variant="primary" size="sm" onClick={save} disabled={!!working}>Save</Button>
            <Button variant="secondary" size="sm" onClick={() => setEditing(false)}>Cancel</Button>
          </>
        ) : (
          <Button variant="secondary" size="sm" disabled={!!working} onClick={() => { setDraft(pickDetails(s)); setEditing(true) }}>Edit</Button>
        )}
        {(['invoice', 'duty'] as const).map(kind => (
          <label key={kind} className={cn('flex items-center gap-1.5 text-xs text-gray-300 border border-gray-700 rounded-lg px-3 py-1.5 cursor-pointer hover:border-gold-500/50', working && 'opacity-50 pointer-events-none')}>
            <Upload className="w-3.5 h-3.5" /> Upload {kind === 'invoice' ? 'supplier invoice' : 'duty bill'}
            <input type="file" className="hidden" accept=".pdf,.png,.jpg,.jpeg,.webp,.xls,.xlsx"
              onChange={e => { const f = e.target.files?.[0]; if (f) upload(kind, f); e.target.value = '' }} />
          </label>
        ))}
        {working && <span className="flex items-center gap-1.5 text-xs text-gray-500"><Loader2 className="w-3.5 h-3.5 animate-spin" /> {working}</span>}
        <div className="ml-auto">
          {confirming ? (
            <span className="flex gap-2">
              <Button variant="danger" size="sm" onClick={remove}>Delete</Button>
              <Button variant="secondary" size="sm" onClick={() => setConfirming(false)}>Cancel</Button>
            </span>
          ) : (
            <button onClick={() => setConfirming(true)} aria-label="Delete shipment" className="p-1.5 text-gray-500 hover:text-red-400">
              <Trash2 className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {s.documents.length > 0 && (
        <div className="flex flex-wrap gap-3">
          {s.documents.map(d => (
            <a key={d.driveFileId} href={d.driveViewUrl} target="_blank" rel="noopener noreferrer"
              className="flex items-center gap-1 text-xs text-gray-400 hover:text-gold-400">
              <ExternalLink className="w-3 h-3" /> {d.kind === 'invoice' ? 'Invoice' : 'Duty bill'}: {d.fileName}
            </a>
          ))}
        </div>
      )}

      {t && (
        <div className="space-y-2">
          <p className="text-xs text-gray-500">
            Shipped {trackDate(t.shipDate) || '—'} · From {t.origin || '—'} · To {t.destination || '—'} · Last seen {t.lastLocation || '—'} ·
            Checked {new Date(t.fetchedAt).toLocaleString('en-IN')}
          </p>
          <ul className="space-y-1">
            {t.events.map((ev, i) => (
              <li key={i} className="text-xs text-gray-400">
                <span className="text-gray-600">{trackDate(ev.date)}</span> · {ev.description}{ev.location ? ` · ${ev.location}` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
