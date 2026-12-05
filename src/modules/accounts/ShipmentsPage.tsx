import { useState, useEffect, useRef, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, ChevronDown, ExternalLink, Loader2, RefreshCw, Search, Trash2, Upload } from 'lucide-react'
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
  type Shipment, type ShipmentDetails, type ShipmentDocKind, type TrackResult,
} from './shipments'

const COLLECTION = 'fedexShipments'
const NOT_CONFIGURED = 'fedex-not-configured'

const rupees = (n: number | null) => (n === null ? '—' : `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`)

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
  const [show, setShow] = useState<'all' | 'active' | 'delivered'>('all')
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
      if (added.length === 1) setOpenId(added[0])
      await refresh(added)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not add the shipment')
    }
  }

  const shown = filterShipments(list, search, show)

  return (
    <div className="space-y-6 max-w-5xl">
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

      <div className="flex flex-col sm:flex-row gap-3 sm:items-end">
        <Input label="Search" placeholder="Tracking number, supplier, product or origin" value={search}
          leftIcon={<Search className="w-4 h-4" />} onChange={e => setSearch(e.target.value)} />
        <select aria-label="Show" className="form-input sm:w-44" value={show}
          onChange={e => setShow(e.target.value as typeof show)}>
          <option value="all">All</option>
          <option value="active">On the way</option>
          <option value="delivered">Delivered</option>
        </select>
      </div>

      {loading && (
        <div className="flex items-center justify-center py-12 text-gray-600 text-sm gap-2">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading…
        </div>
      )}
      {!loading && error && <Card><p className="text-sm text-red-400 text-center py-6">Could not load shipments: {error}</p></Card>}
      {!loading && !error && shown.length === 0 && (
        <Card><p className="text-sm text-gray-500 text-center py-6">{list.some(s => !s.removed) ? 'Nothing matches.' : 'No shipments yet. Add a tracking number above.'}</p></Card>
      )}

      <div className="space-y-2">
        {shown.map(s => {
          const t = s.tracking
          const open = openId === s.id
          return (
            <Card key={s.id} padding="sm">
              <button onClick={() => setOpenId(open ? null : s.id)} aria-expanded={open}
                className="w-full text-left grid grid-cols-2 md:grid-cols-[1.3fr_1fr_1fr_1.3fr_0.8fr_auto] gap-3 items-center">
                <Cell label="Tracking" value={s.trackingNumber} sub={t?.status || (s.trackingError ? 'FedEx error' : 'Not fetched')}
                  subClass={t?.delivered ? 'text-green-400' : s.trackingError ? 'text-red-400' : 'text-blue-400'} />
                <Cell label={t?.delivered ? 'Delivered' : 'ETA'} value={trackDate((t?.delivered ? t.actualDelivery : t?.estimatedDelivery) ?? '') || '—'} />
                <Cell label="From" value={t?.origin || '—'} />
                <Cell label="Product" value={s.product || '—'} sub={s.supplier} />
                <Cell label="Duty" value={rupees(dutyAmount(s))} />
                <ChevronDown className={cn('w-4 h-4 text-gray-500 transition-transform', open && 'rotate-180')} />
              </button>
              {open && <ShipmentEditor shipment={s} />}
            </Card>
          )
        })}
      </div>
    </div>
  )
}

function Cell({ label, value, sub, subClass }: { label: string; value: string; sub?: string; subClass?: string }) {
  return (
    <div className="min-w-0">
      <p className="text-[10px] uppercase tracking-wider text-gray-600">{label}</p>
      <p className="text-sm text-gray-200 truncate">{value}</p>
      {sub && <p className={cn('text-xs truncate', subClass ?? 'text-gray-500')}>{sub}</p>}
    </div>
  )
}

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
      {!editing && (!s.product || dutyAmount(s) === null) && (
        <p className="text-xs text-gray-500">Product and duty are not in FedEx tracking. They appear here after you upload the supplier invoice and duty bill.</p>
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
