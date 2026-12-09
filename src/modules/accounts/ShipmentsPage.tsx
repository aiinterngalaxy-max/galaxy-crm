import { useState, useEffect, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, Check, ChevronDown, ChevronRight, Download, FileSpreadsheet, ListFilter, Loader2, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react'
import Papa from 'papaparse'
import toast from 'react-hot-toast'
import { Card } from '../../components/ui/Card'
import { Input } from '../../components/ui/Input'
import { Button } from '../../components/ui/Button'
import { cn } from '../../lib/utils'
import { useAuth } from '../../contexts/AuthContext'
import { auth, db, addDoc, collection, doc, getDoc, getDocs, limit, query, serverTimestamp, setDoc, updateDoc, onSnapshot } from '../../lib/firebase'
import {
  allocationsOf, allocationSummary, CI_COLUMN, cleanCiItems, allocationUpdate, BOXES, COLUMNS, CUSTOMER_COLUMN, SHIPPER_COLUMN, shipperCompanies, STOCK, STOCK_ID, filterShipments, inBox, LABEL_REFRESH_AFTER_MS, needsRefresh, parseTrackingNumbers, readFitRows, TABLE_COLUMNS, trackDate,
  type Allocation, type CiDraftRow, type CiItem, type Shipment, type ShipperOption, type ShipmentBox, type TrackResult,
} from './shipments'

const COLLECTION = 'fedexShipments'
const NOT_CONFIGURED = 'fedex-not-configured'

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

/**
 * Scrolls only the nearest scrolling panel (the layout's <main>) so `el` sits at its top.
 * Not scrollIntoView: that also scrolls the layout's overflow-hidden wrappers, which
 * pushes the header off-screen and leaves a blank strip at the bottom.
 */
function scrollPanelTo(el: HTMLElement, gap = 16) {
  let panel = el.parentElement
  while (panel && !/(auto|scroll)/.test(getComputedStyle(panel).overflowY)) panel = panel.parentElement
  if (!panel) {
    window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - gap, behavior: 'smooth' })
    return
  }
  const top = el.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop - gap
  panel.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
}

/**
 * A horizontal scroll area with a second scroll bar above it, kept in sync with the
 * usual one below, so a wide table can be scrolled sideways without going to its end.
 * The top bar only shows when the content is wider than the area.
 */
function TopAndBottomScroll({ children }: { children: React.ReactNode }) {
  const top = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [overflows, setOverflows] = useState(false)

  useEffect(() => {
    const el = body.current
    if (!el) return
    const measure = () => { setWidth(el.scrollWidth); setOverflows(el.scrollWidth > el.clientWidth + 1) }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    if (el.firstElementChild) ro.observe(el.firstElementChild)
    return () => ro.disconnect()
  }, [])

  // Each bar follows the other; skip the echo when the values already match.
  const follow = (from: HTMLDivElement | null, to: HTMLDivElement | null) => {
    if (from && to && to.scrollLeft !== from.scrollLeft) to.scrollLeft = from.scrollLeft
  }

  return (
    <>
      <div ref={top} aria-hidden onScroll={() => follow(top.current, body.current)}
        className={cn('plain-scroll overflow-x-auto overflow-y-hidden', !overflows && 'hidden')}>
        <div style={{ width, height: 1 }} />
      </div>
      <div ref={body} className="plain-scroll overflow-x-auto" onScroll={() => follow(body.current, top.current)}>
        {children}
      </div>
    </>
  )
}

interface CustomerOption { id: string; name: string }

/** Read once per page visit, not per row. */
async function loadCustomers(): Promise<CustomerOption[]> {
  const snap = await getDocs(query(collection(db, 'customers'), limit(1000)))
  return snap.docs
    .map(d => ({ id: d.id, name: String(d.data().name ?? '').trim() }))
    .filter(c => c.name)
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** Saved like a customer made anywhere else in the CRM, so it shows up on the Customers page too. */
async function createCustomer(name: string): Promise<CustomerOption> {
  const ref = await addDoc(collection(db, 'customers'), {
    name, phone: '', email: null, address: '', type: 'residential', tags: [],
    totalProjectValue: 0, totalPaid: 0, quotationIds: [], projectIds: [],
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  })
  return { id: ref.id, name }
}

/** Long customer lists are cut here; the search box reaches the rest. */
const PICKER_LIMIT = 200
const PICKER_WIDTH = 272

/**
 * A small panel opened from a button and drawn on the page body, so a scroll area (the table)
 * never clips it. Opens upwards only when there is clearly more room above. Closes on Esc,
 * a click outside, scrolling or resizing.
 */
function useFloatingPanel(width: number, onClose?: () => void) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; maxHeight: number }>({ left: 0, maxHeight: 0 })
  const buttonRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  useEffect(() => { onCloseRef.current = onClose }, [onClose])

  const close = useCallback(() => { setOpen(false); onCloseRef.current?.() }, [])

  const show = () => {
    const r = buttonRef.current?.getBoundingClientRect()
    if (!r) return
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8))
    const below = window.innerHeight - r.bottom - 12
    const above = r.top - 12
    setPos(below >= 260 || below >= above
      ? { left, top: r.bottom + 4, maxHeight: Math.min(below, 420) }
      : { left, bottom: window.innerHeight - r.top + 4, maxHeight: Math.min(above, 420) })
    setOpen(true)
  }

  useEffect(() => {
    if (!open) return
    const outside = (e: Event) => {
      const t = e.target as Node
      if (!panelRef.current?.contains(t) && !buttonRef.current?.contains(t)) close()
    }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { close(); buttonRef.current?.focus() } }
    document.addEventListener('mousedown', outside)
    window.addEventListener('scroll', outside, true) // the page moved, so the panel would be in the wrong place
    window.addEventListener('resize', close)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', outside)
      window.removeEventListener('scroll', outside, true)
      window.removeEventListener('resize', close)
      document.removeEventListener('keydown', key)
    }
  }, [open, close])

  const style: React.CSSProperties = { position: 'fixed', left: pos.left, top: pos.top, bottom: pos.bottom, maxHeight: pos.maxHeight, width }
  return { open, show, close, buttonRef, panelRef, style }
}

/**
 * Who a shipment is for: Stock, any number of customers, or both ("clubbed").
 * Opens a small panel on the page body, so the table's scroll area never clips it.
 * Every tick is saved at once.
 */
function CustomerPicker({ shipment: s, customers, onAdded }: {
  shipment: Shipment; customers: CustomerOption[]; onAdded: (c: CustomerOption) => void
}) {
  const picks = allocationsOf(s)
  const [saving, setSaving] = useState(false)
  const [search, setSearch] = useState('')
  const [adding, setAdding] = useState(false)
  const [newName, setNewName] = useState('')
  const { open, show, close, buttonRef, panelRef, style } = useFloatingPanel(PICKER_WIDTH, () => {
    setSearch(''); setAdding(false); setNewName('')
  })

  const save = async (next: Allocation[]) => {
    setSaving(true)
    try {
      await updateDoc(doc(db, COLLECTION, s.id), allocationUpdate(next))
      return true
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save who this shipment is for')
      return false
    } finally {
      setSaving(false)
    }
  }

  const picked = (id: string) => picks.some(a => a.id === id)
  const toggle = (a: Allocation) => save(picked(a.id) ? picks.filter(p => p.id !== a.id) : [...picks, a])

  const addCustomer = async () => {
    const name = newName.trim().replace(/\s+/g, ' ')
    if (!name) { toast.error('Type the customer name'); return }
    setSaving(true)
    try {
      // The same name typed again picks the customer already saved instead of making a duplicate.
      let customer = customers.find(c => c.name.toLowerCase() === name.toLowerCase())
      if (!customer) {
        customer = await createCustomer(name)
        onAdded(customer)
      }
      if (!picked(customer.id)) await updateDoc(doc(db, COLLECTION, s.id), allocationUpdate([...picks, { kind: 'customer', ...customer }]))
      toast.success(`Added ${customer.name}`)
      setAdding(false); setNewName(''); setSearch('')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not add the customer')
    } finally {
      setSaving(false)
    }
  }

  // A customer deleted since it was picked still shows, so it can be unticked and is never silently lost.
  const gone = picks.filter(a => a.kind === 'customer' && !customers.some(c => c.id === a.id)).map(({ id, name }) => ({ id, name }))
  const needle = search.trim().toLowerCase()
  const matching = [...gone, ...customers]
    .filter(c => !needle || c.name.toLowerCase().includes(needle))
    // Ticked ones first, so they are easy to find and untick in a long list.
    .sort((a, b) => Number(picked(b.id)) - Number(picked(a.id)))
  const shown = matching.slice(0, PICKER_LIMIT)
  const showStock = !needle || 'stock'.includes(needle) || STOCK.name.toLowerCase().includes(needle)
  const summary = allocationSummary(picks)

  const row = 'flex items-center gap-2 w-full rounded-lg px-2 py-1.5 text-left text-xs text-gray-200 hover:bg-gray-700/60 disabled:opacity-60'
  const box = (on: boolean) => cn('flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border',
    on ? 'border-gold-400 bg-gold-400 text-gray-950' : 'border-gray-500')

  return (
    <>
      <button ref={buttonRef} type="button" aria-haspopup="dialog" aria-expanded={open}
        aria-label={`Customer for ${s.trackingNumber}: ${summary}`}
        title={picks.map(a => a.name).join(', ') || 'Not assigned'}
        onClick={() => (open ? close() : show())}
        className="form-input py-1 text-xs w-44 flex items-center justify-between gap-1 text-left">
        <span className={cn('truncate', !picks.length && 'text-gray-500')}>{summary}</span>
        {saving
          ? <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin opacity-70" />
          : <ChevronDown className={cn('w-3.5 h-3.5 shrink-0 opacity-70 transition-transform', open && 'rotate-180')} />}
      </button>

      {open && createPortal(
        <div ref={panelRef} role="dialog" aria-label={`Who shipment ${s.trackingNumber} is for`}
          style={style}
          className="z-50 flex flex-col rounded-xl border border-gray-700 bg-gray-800 p-1.5 shadow-2xl">
          <div className="relative mb-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-500" />
            <input autoFocus value={search} onChange={e => setSearch(e.target.value)} placeholder="Search customers…"
              aria-label="Search customers" className="form-input py-1.5 pl-8 pr-2.5 text-xs" />
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {showStock && (
              <>
                <button type="button" role="checkbox" aria-checked={picked(STOCK_ID)} disabled={saving}
                  onClick={() => toggle(STOCK)} className={row}>
                  <span className={box(picked(STOCK_ID))}>{picked(STOCK_ID) && <Check className="h-3 w-3" />}</span>
                  <span className="font-medium">Stock</span>
                  <span className="text-gray-500">(warehouse)</span>
                </button>
                <div className="my-1 border-t border-gray-700" />
              </>
            )}
            {shown.map(c => (
              <button key={c.id} type="button" role="checkbox" aria-checked={picked(c.id)} disabled={saving}
                onClick={() => toggle({ kind: 'customer', ...c })} className={row}>
                <span className={box(picked(c.id))}>{picked(c.id) && <Check className="h-3 w-3" />}</span>
                <span className="truncate">{c.name}</span>
              </button>
            ))}
            {!shown.length && <p className="px-2 py-2 text-xs text-gray-500">No customer matches “{search.trim()}”.</p>}
            {matching.length > shown.length && (
              <p className="px-2 py-1.5 text-[11px] text-gray-500">Showing {shown.length} of {matching.length}. Type to find others.</p>
            )}
          </div>

          <div className="mt-1 border-t border-gray-700 pt-1">
            {adding ? (
              <div className="flex items-center gap-1 px-1 py-0.5">
                <input autoFocus aria-label="New customer name" placeholder="New customer name" maxLength={120}
                  className="form-input py-1 px-2.5 text-xs flex-1 min-w-0" value={newName} disabled={saving}
                  onChange={e => setNewName(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') addCustomer()
                    // Esc leaves the name box, not the whole panel.
                    if (e.key === 'Escape') { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); setAdding(false); setNewName('') }
                  }} />
                <button type="button" onClick={addCustomer} disabled={saving} title="Save customer" aria-label="Save customer"
                  className="p-1 rounded text-gold-400 hover:bg-gray-700 disabled:opacity-50">
                  {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                </button>
                <button type="button" onClick={() => { setAdding(false); setNewName('') }} disabled={saving} title="Cancel" aria-label="Cancel"
                  className="p-1 rounded text-gray-500 hover:text-gray-300 hover:bg-gray-700 disabled:opacity-50">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <button type="button" disabled={saving} className={cn(row, 'text-gold-400')}
                onClick={() => { setNewName(shown.length ? '' : search.trim()); setAdding(true) }}>
                <Plus className="h-3.5 w-3.5" /> Add new customer
              </button>
            )}
            {picks.length > 0 && (
              <button type="button" disabled={saving} onClick={() => save([])} className={cn(row, 'text-gray-400')}>
                <X className="h-3.5 w-3.5" /> Clear (Not assigned)
              </button>
            )}
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}

const FILTER_WIDTH = 288

/** The Shipper company column header: click to show only one company's shipments. */
function ShipperFilter({ options, value, onChange }: {
  options: ShipperOption[]; value: string | null; onChange: (key: string | null) => void
}) {
  const [search, setSearch] = useState('')
  const { open, show, close, buttonRef, panelRef, style } = useFloatingPanel(FILTER_WIDTH, () => setSearch(''))
  const chosen = options.find(o => o.key === value)
  const needle = search.trim().toLowerCase()
  const matching = options.filter(o => !needle || o.name.toLowerCase().includes(needle))
  const pick = (key: string | null) => { onChange(key); close() }
  const row = 'flex items-center gap-2 w-full rounded-lg px-2 py-1.5 text-left text-xs normal-case tracking-normal text-gray-200 hover:bg-gray-700/60'

  return (
    <>
      <button ref={buttonRef} type="button" aria-haspopup="dialog" aria-expanded={open}
        aria-label={chosen ? `Shipper company: showing ${chosen.name}. Change filter` : 'Filter by shipper company'}
        onClick={() => (open ? close() : show())}
        className={cn('inline-flex items-center gap-1 uppercase tracking-wider hover:text-gray-300', chosen && 'text-gold-400 hover:text-gold-300')}>
        {SHIPPER_COLUMN}
        <ListFilter className="h-3.5 w-3.5" aria-hidden />
      </button>
      {open && createPortal(
        <div ref={panelRef} role="dialog" aria-label="Filter by shipper company" style={style}
          className="z-50 flex flex-col rounded-xl border border-gray-700 bg-gray-800 p-1.5 shadow-2xl">
          <div className="relative mb-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-500" />
            <input autoFocus value={search} onChange={e => setSearch(e.target.value)} placeholder="Search shipper companies…"
              aria-label="Search shipper companies" className="form-input py-1.5 pl-8 pr-2.5 text-xs" />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto" role="listbox" aria-label="Shipper companies">
            {!needle && (
              <>
                <button type="button" role="option" aria-selected={value === null} onClick={() => pick(null)} className={row}>
                  <Check className={cn('h-3.5 w-3.5 shrink-0 text-gold-400', value !== null && 'invisible')} />
                  <span className="font-medium">All companies</span>
                </button>
                <div className="my-1 border-t border-gray-700" />
              </>
            )}
            {matching.map(o => (
              <button key={o.key || '(none)'} type="button" role="option" aria-selected={value === o.key}
                onClick={() => pick(o.key)} className={row} title={o.name}>
                <Check className={cn('h-3.5 w-3.5 shrink-0 text-gold-400', value !== o.key && 'invisible')} />
                <span className={cn('truncate flex-1', !o.key && 'italic text-gray-400')}>{o.name}</span>
                <span className="shrink-0 tabular-nums text-gray-500">{o.count}</span>
              </button>
            ))}
            {!matching.length && <p className="px-2 py-2 text-xs normal-case tracking-normal text-gray-500">No shipper company matches “{search.trim()}”.</p>}
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}

export function ShipmentsPage() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const [list, setList] = useState<Shipment[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [entry, setEntry] = useState('')
  const [search, setSearch] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  // shipperKey of the one shipper company shown; null shows all.
  const [shipper, setShipper] = useState<string | null>(null)
  const [box, setBox] = useState<ShipmentBox>('all')
  const [perPage, setPerPage] = useState(25)
  const [page, setPage] = useState(0)
  const [importing, setImporting] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [notConfigured, setNotConfigured] = useState(false)
  const autoRefreshed = useRef(false)
  const [customers, setCustomers] = useState<CustomerOption[]>([])
  // The page scrolls inside the layout's <main>, not the window, so scroll that panel to the details card.
  // Bumped on every click, so clicking the already-open shipment scrolls back up too.
  const detailsRef = useRef<HTMLDivElement>(null)
  const [scrollTick, setScrollTick] = useState(0)

  const [flash, setFlash] = useState(false)

  useEffect(() => {
    if (!scrollTick) return
    if (detailsRef.current) scrollPanelTo(detailsRef.current)
    // A short highlight so the eye lands on the details that just opened.
    setFlash(true)
    const t = setTimeout(() => setFlash(false), 1500)
    return () => clearTimeout(t)
  }, [scrollTick])

  // A customer added from any dropdown shows up in every other dropdown straight away.
  const addCustomer = useCallback((c: CustomerOption) => {
    setCustomers(prev => prev.some(p => p.id === c.id) ? prev : [...prev, c].sort((a, b) => a.name.localeCompare(b.name)))
  }, [])

  const openDetails = (id: string) => { setOpenId(id); setScrollTick(t => t + 1) }

  useEffect(() => {
    loadCustomers().then(setCustomers).catch(err => {
      console.error('[shipments] customers failed', err)
      toast.error(`Could not load customers: ${err instanceof Error ? err.message : 'unknown error'}`)
    })
  }, [])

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
    const rows = snap.docs.map(d => ({ ...d.data(), id: d.id }) as unknown as Shipment)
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

  // While the page stays open, keep asking FedEx about shipments that are due, so a label-created
  // row fills in soon after FedEx's first scan without a reload. fetchedAt is saved on the shipment,
  // so several people with the page open don't each ask FedEx about the same one.
  const listRef = useRef<Shipment[]>([])
  useEffect(() => { listRef.current = list }, [list])
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.hidden) return
      refresh(listRef.current.filter(s => !s.removed && needsRefresh(s, Date.now())).map(s => s.trackingNumber), true)
    }, LABEL_REFRESH_AFTER_MS)
    return () => clearInterval(timer)
  }, [refresh])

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
          trackingNumber: n,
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
          await updateDoc(ref, { fit })
          updated++
        } else {
          await setDoc(ref, {
            trackingNumber, fit,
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

  const shippers = shipperCompanies(list)
  const shipperName = shipper === null ? '' : (shippers.find(o => o.key === shipper)?.name ?? '')
  const filterShipper = (key: string | null) => { setShipper(key); setPage(0) }
  const shown = filterShipments(list, search, box, shipper)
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
          <p className="text-sm text-gray-500 mt-0.5">Every detail here comes from FedEx. A dash means FedEx did not give it.</p>
        </div>
        <Button variant="secondary" size="sm" disabled={busy} icon={<RefreshCw className={cn('w-4 h-4', busy && 'animate-spin')} />}
          onClick={() => refresh(list.filter(s => !s.removed && (!s.tracking?.delivered || needsRefresh(s, Date.now()))).map(s => s.trackingNumber))}>
          Refresh
        </Button>
      </div>

      {notConfigured && (
        <Card>
          <p className="text-sm text-amber-400">
            FedEx keys are not added yet, so live tracking is not fetched.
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
        <Input ref={searchRef} label="Search" placeholder="Search any column" value={search}
          leftIcon={<Search className="w-4 h-4" />} onChange={e => { setSearch(e.target.value); setPage(0) }}
          onKeyDown={e => { if (e.key === 'Escape' && search) { setSearch(''); setPage(0) } }}
          rightIcon={search && (
            <button type="button" aria-label="Clear search" title="Clear search"
              onClick={() => { setSearch(''); setPage(0); searchRef.current?.focus() }}
              className="flex items-center rounded p-0.5 text-gray-400 hover:bg-gray-700 hover:text-gray-200">
              <X className="w-4 h-4" />
            </button>
          )} />
        <label className={cn('flex items-center justify-center gap-1.5 whitespace-nowrap text-sm text-gray-200 border border-gray-700 rounded-lg px-3 py-2 cursor-pointer hover:border-gold-500/50', importing && 'opacity-50 pointer-events-none')}>
          {importing ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSpreadsheet className="w-4 h-4" />} Upload FedEx file
          <input type="file" accept=".csv" className="hidden" aria-label="Upload FedEx file"
            onChange={e => { const f = e.target.files?.[0]; if (f) importFile(f); e.target.value = '' }} />
        </label>
        <Button variant="secondary" disabled={!shown.length} icon={<Download className="w-4 h-4" />} onClick={download}>Download</Button>
      </div>

      {shipper !== null && (
        <div className="-mt-3 flex items-center gap-2 text-xs text-gray-400">
          Showing only
          <span className="inline-flex items-center gap-1 rounded-full border border-gold-500/40 bg-gold-500/10 py-0.5 pl-2.5 pr-1 text-gold-300">
            {SHIPPER_COLUMN}: {shipperName || 'No shipper company'}
            <button type="button" aria-label="Show all shipper companies" title="Show all shipper companies"
              onClick={() => filterShipper(null)} className="rounded-full p-0.5 hover:bg-gold-500/20">
              <X className="h-3 w-3" />
            </button>
          </span>
          <span className="tabular-nums">{shown.length} shipment{shown.length === 1 ? '' : 's'}</span>
        </div>
      )}

      {selected && (
        <div ref={detailsRef}>
        <Card padding="sm" className={cn('transition-shadow duration-700', flash && 'ring-2 ring-gold-400/70')}>
          <div className="flex items-center justify-between">
            <p className="text-sm font-semibold text-gray-100">
              <span className="text-[10px] font-medium uppercase tracking-wider text-gray-500 mr-2">Shipment details</span>
              {selected.trackingNumber}
            </p>
            <button onClick={() => setOpenId(null)} aria-label="Close details" className="p-1.5 text-gray-500 hover:text-gray-200">
              <X className="w-4 h-4" />
            </button>
          </div>
          <ShipmentDetail key={selected.id} shipment={selected} customers={customers} onCustomerAdded={addCustomer} />
        </Card>
        </div>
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
          {!selected && <p className="px-3 pt-2.5 text-xs text-gray-500">Click a shipment to see all its details.</p>}
          <TopAndBottomScroll>
            <table className="w-full text-xs whitespace-nowrap">
              <thead>
                <tr className="border-b border-gray-800 text-left text-[10px] uppercase tracking-wider text-gray-500">
                  {TABLE_COLUMNS.map(([label], i) => (
                    <th key={label} className="px-3 py-2">
                      {label === SHIPPER_COLUMN
                        ? <ShipperFilter options={shippers} value={shipper} onChange={filterShipper} />
                        : label}
                      {i === 0 && <span className="sr-only"> (open for details)</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map(s => (
                  <tr key={s.id} onClick={() => openDetails(s.id)}
                    className={cn('group cursor-pointer border-b border-gray-800/60 last:border-0 hover:bg-gray-800/30', openId === s.id && 'bg-gray-800/40')}>
                    {TABLE_COLUMNS.map(([label, value], i) => (
                      <td key={label} className="px-3 py-2.5 text-gray-300 max-w-[16rem] truncate" title={i === 0 ? 'View details' : value(s)}>
                        {i === 0
                          ? (
                            <button onClick={e => { e.stopPropagation(); openDetails(s.id) }}
                              className="inline-flex items-center gap-1 text-gold-400 underline decoration-gold-400/40 underline-offset-2 hover:decoration-gold-400">
                              {value(s)}
                              <ChevronRight className="w-3.5 h-3.5 opacity-60 group-hover:opacity-100 group-hover:translate-x-0.5 transition" aria-hidden />
                            </button>
                          )
                          : label === CUSTOMER_COLUMN
                            // Picking a customer must not also open the details.
                            ? <span onClick={e => e.stopPropagation()}><CustomerPicker shipment={s} customers={customers} onAdded={addCustomer} /></span>
                          : value(s)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </TopAndBottomScroll>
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

const toDraft = (items: CiItem[] | undefined): CiDraftRow[] =>
  items?.length ? items.map(it => ({ name: it.name, qty: String(it.qty) })) : [{ name: '', qty: '' }]

/** Products and quantities from the supplier's commercial invoice, typed in by hand. */
function CommercialInvoice({ shipment: s }: { shipment: Shipment }) {
  const saved = s.ciItems ?? []
  const [rows, setRows] = useState<CiDraftRow[]>(() => toDraft(saved))
  const [saving, setSaving] = useState(false)
  const dirty = JSON.stringify(cleanCiItems(rows).items) !== JSON.stringify(saved) ||
    rows.some(r => r.name.trim() && !(Number(r.qty) > 0))

  const setRow = (i: number, patch: Partial<CiDraftRow>) => setRows(rs => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const removeRow = (i: number) => setRows(rs => (rs.length > 1 ? rs.filter((_, j) => j !== i) : [{ name: '', qty: '' }]))

  const save = async () => {
    const { items, error } = cleanCiItems(rows)
    if (error) { toast.error(error); return }
    setSaving(true)
    try {
      await updateDoc(doc(db, COLLECTION, s.id), { ciItems: items })
      setRows(toDraft(items))
      toast.success(items.length ? 'Commercial invoice items saved' : 'Commercial invoice items cleared')
    } catch (err) {
      console.error('[shipments] saving CI items failed', err)
      toast.error('Could not save the commercial invoice items')
    } finally {
      setSaving(false)
    }
  }

  const field = 'h-8 rounded-lg bg-gray-900 border border-gray-700 px-2.5 text-sm text-gray-100 placeholder-gray-600 focus:outline-none focus:border-gold-500'
  return (
    <section className="rounded-xl border border-gray-800 p-3 space-y-2">
      <h3 className="text-[10px] uppercase tracking-wider text-gray-600">Commercial invoice (CI) items</h3>
      <div className="space-y-1.5">
        <div className="flex gap-2 text-[10px] text-gray-600">
          <span className="flex-1">Product name</span><span className="w-24">Quantity</span><span className="w-7" />
        </div>
        {rows.map((r, i) => (
          <div key={i} className="flex gap-2 items-center">
            <input aria-label={`Product name ${i + 1}`} value={r.name} placeholder="e.g. Motion sensor"
              onChange={e => setRow(i, { name: e.target.value })}
              onKeyDown={e => { if (e.key === 'Enter' && dirty) void save() }}
              className={cn(field, 'flex-1 min-w-0')} />
            <input aria-label={`Quantity ${i + 1}`} value={r.qty} placeholder="0" inputMode="decimal"
              onChange={e => setRow(i, { qty: e.target.value })}
              onKeyDown={e => { if (e.key === 'Enter' && dirty) void save() }}
              className={cn(field, 'w-24')} />
            <button type="button" onClick={() => removeRow(i)} aria-label={`Remove row ${i + 1}`}
              className="w-7 h-8 flex items-center justify-center text-gray-500 hover:text-red-400">
              <X className="w-4 h-4" />
            </button>
          </div>
        ))}
      </div>
      <div className="flex items-center justify-between gap-2">
        <button type="button" onClick={() => setRows(rs => [...rs, { name: '', qty: '' }])}
          className="flex items-center gap-1 text-xs text-gold-400 hover:text-gold-300">
          <Plus className="w-3.5 h-3.5" /> Add product
        </button>
        {dirty && (
          <span className="flex gap-2">
            <Button variant="secondary" size="sm" onClick={() => setRows(toDraft(saved))} disabled={saving}>Cancel</Button>
            <Button size="sm" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
          </span>
        )}
      </div>
    </section>
  )
}

function ShipmentDetail({ shipment: s, customers, onCustomerAdded }: {
  shipment: Shipment; customers: CustomerOption[]; onCustomerAdded: (c: CustomerOption) => void
}) {
  const [confirming, setConfirming] = useState(false)

  const remove = async () => {
    try {
      await updateDoc(doc(db, COLLECTION, s.id), { removed: true })
      toast.success('Removed. Add the number again to bring it back.')
    } catch {
      toast.error('Could not delete')
    }
  }

  return (
    <div className="border-t border-gray-800 mt-3 pt-4 space-y-4">
      <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-4 gap-y-3">
        {COLUMNS.filter(([label]) => label !== CI_COLUMN).map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-[10px] uppercase tracking-wider text-gray-600">{label}</dt>
            <dd className="text-sm text-gray-200 break-words">
              {label === CUSTOMER_COLUMN ? <CustomerPicker shipment={s} customers={customers} onAdded={onCustomerAdded} /> : value(s)}
            </dd>
          </div>
        ))}
      </dl>

      <CommercialInvoice shipment={s} />

      {!!s.tracking?.events?.length && (
        <ul className="space-y-1">
          {s.tracking.events.map((ev, i) => (
            <li key={i} className="text-xs text-gray-400">
              <span className="text-gray-600">{trackDate(ev.date)}</span> · {ev.description}{ev.location ? ` · ${ev.location}` : ''}
            </li>
          ))}
        </ul>
      )}

      <div className="flex justify-end">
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
  )
}
