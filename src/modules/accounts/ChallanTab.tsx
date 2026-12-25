import { useEffect, useMemo, useRef, useState } from 'react'
import { Ban, ClipboardList, FilePlus2, FileText, Plus, Printer, Trash2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { db, collection, getDocs, limit, onSnapshot, orderBy, query } from '../../lib/firebase'
import { useAuth } from '../../contexts/AuthContext'
import { useSoStock } from '../../lib/soStock'
import { cn } from '../../lib/utils'
import { describeFirestoreError } from '../../lib/errorMessage'
import { Modal } from '../../components/ui/Modal'
import { Button } from '../../components/ui/Button'
import { loadOrderLines } from './orderLines'
import { openQty, type OrderLine } from './shipments'
import { searchRows } from './tallyView'
import {
  canEditChallans, canIssueChallans, challanSearchFields, challanSource, lineFromOrderLine, linesFromOrder,
  lineProblem, overOrder, printDate, qtyLabel, todayISO, totalQty,
  type Challan, type ChallanLine, type ChallanSource, type ChallanStatus, type CustomerOption,
} from './challan'
import { cancelChallan, deleteChallan, issueChallan, saveDraft, StockShortError, type ChallanDraft, type Shortage } from './challanStore'
import { printChallan } from './printChallan'
import { ClientPicker } from './ClientPicker'
import { ProductNameInput } from './ProductNameInput'
import { catalogOptions, loadProductOptions } from './productOptions'
import type { ProductOption } from './productSuggest'
import { QtyStepper } from './QtyStepper'

/**
 * Accounts > Tally > Challan — delivery challans made here, not in Tally. Pick the client, the order lines that are
 * still open load in, and each can be changed, removed, or joined by extra products, so one order can go out as
 * several challans. Issuing is the dispatch (order lines marked delivered, stock deducted).
 */
const STATUS_STYLE: Record<ChallanStatus, string> = {
  draft: 'bg-gray-800 text-gray-300',
  issued: 'bg-green-500/15 text-green-400',
  cancelled: 'bg-red-500/15 text-red-400',
}
const input = 'w-full rounded-lg bg-gray-900 border border-gray-800 px-2.5 py-1.5 text-sm text-gray-100 placeholder:text-gray-600'

async function loadCustomers(): Promise<CustomerOption[]> {
  const snap = await getDocs(query(collection(db, 'customers'), limit(1000)))
  return snap.docs
    .map(d => ({ id: d.id, name: String(d.data().name ?? '').trim(), address: d.data().address ? String(d.data().address) : undefined }))
    .filter(c => c.name)
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** Returned by an action that has not finished and wants the editor to stay open. */
const KEEP_OPEN = '__keep_open__'
let keySeq = 0
const newKey = () => `n${Date.now().toString(36)}${keySeq++}`

export function ChallanTab({ q }: { q: string }) {
  const { user, role } = useAuth()
  const [rows, setRows] = useState<Challan[] | null>(null)
  const [error, setError] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | ChallanStatus>('all')
  const [editing, setEditing] = useState<Challan | null>(null)
  const [choosing, setChoosing] = useState(false)
  const [creating, setCreating] = useState<ChallanSource | null>(null)

  useEffect(() => onSnapshot(query(collection(db, 'challans'), orderBy('createdAt', 'desc'), limit(300)),
    s => setRows(s.docs.map(d => ({ ...(d.data() as Challan), id: d.id }))),
    e => setError(`Could not read challans: ${describeFirestoreError(e, 'unknown error')}`)), [])

  const shown = useMemo(() => {
    const list = statusFilter === 'all' ? rows ?? [] : (rows ?? []).filter(r => r.status === statusFilter)
    return searchRows(list, q, challanSearchFields)
  }, [rows, statusFilter, q])

  const canEdit = canEditChallans(role)

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <label className="text-gray-400">Status
          <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as typeof statusFilter)}
            className="ml-2 rounded-lg bg-gray-900 border border-gray-800 px-2 py-1 text-gray-100">
            <option value="all">All</option><option value="draft">Draft</option><option value="issued">Issued</option><option value="cancelled">Cancelled</option>
          </select>
        </label>
        <span className="text-gray-500">{rows ? `${shown.length} challan${shown.length === 1 ? '' : 's'}` : ''}</span>
        {canEdit && <Button className="ml-auto" size="sm" icon={<Plus className="w-4 h-4" />} onClick={() => setChoosing(true)}>New challan</Button>}
      </div>
      {error && <p className="text-sm rounded-lg border border-red-500/40 text-red-300 px-3 py-2">{error}</p>}

      <div className="rounded-xl border border-gray-800 overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-900 text-gray-400">
            <tr>{['Challan', 'Date', 'Client', 'Project', 'Products', 'Qty', 'Sent via', 'Status', ''].map((h, i) =>
              <th key={i} className={cn('px-3 py-2 text-left font-medium', h === 'Qty' && 'text-right')}>{h}</th>)}</tr>
          </thead>
          <tbody className="divide-y divide-gray-800">
            {rows === null && <tr><td colSpan={9} className="px-3 py-6 text-center text-gray-500">Loading…</td></tr>}
            {rows !== null && shown.length === 0 && (
              <tr><td colSpan={9} className="px-3 py-8 text-center text-gray-500">
                {rows.length === 0 ? 'No challans yet. Use “New challan” to make the first one.' : 'No challans match.'}
              </td></tr>
            )}
            {shown.map(c => (
              <tr key={c.id} className="hover:bg-gray-900/60 cursor-pointer" onClick={() => setEditing(c)}>
                <td className="px-3 py-2 font-medium text-gray-100 whitespace-nowrap">{c.number ?? 'Draft'}</td>
                <td className="px-3 py-2 text-gray-300 whitespace-nowrap">{printDate(c.date)}</td>
                <td className="px-3 py-2 text-gray-100">{c.customerName}</td>
                <td className="px-3 py-2 text-gray-400">{c.projectCode || c.projectTitle || '–'}</td>
                <td className="px-3 py-2 text-gray-400 max-w-xs truncate">{c.lines.map(l => l.name).join(', ')}</td>
                <td className="px-3 py-2 text-right tabular-nums text-gray-300">{totalQty(c.lines)}</td>
                <td className="px-3 py-2 text-gray-400">{c.dispatchedThrough || '–'}</td>
                <td className="px-3 py-2"><span className={cn('text-xs rounded-full px-2 py-0.5 capitalize', STATUS_STYLE[c.status])}>{c.status}</span></td>
                <td className="px-3 py-2 text-right">
                  <button type="button" title="Print" onClick={e => { e.stopPropagation(); printChallan(c) }} className="p-1 text-gray-400 hover:text-gray-100">
                    <Printer className="w-4 h-4" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {choosing && (
        <Modal open onClose={() => setChoosing(false)} title="New challan" size="lg">
          <div className="grid sm:grid-cols-2 gap-3">
            <button type="button" onClick={() => { setChoosing(false); setCreating('so') }}
              className="text-left rounded-xl border border-gray-800 bg-gray-900 hover:border-yellow-500/60 p-4 space-y-2">
              <ClipboardList className="w-5 h-5 text-yellow-400" />
              <p className="font-medium text-gray-100">Create from SO</p>
              <p className="text-xs text-gray-400">Pick a client and the products still open on their order load in. Change, remove or add to them. Issuing marks them delivered and takes the stock out.</p>
            </button>
            <button type="button" onClick={() => { setChoosing(false); setCreating('new') }}
              className="text-left rounded-xl border border-gray-800 bg-gray-900 hover:border-yellow-500/60 p-4 space-y-2">
              <FilePlus2 className="w-5 h-5 text-yellow-400" />
              <p className="font-medium text-gray-100">Create new</p>
              <p className="text-xs text-gray-400">A blank challan. The order's products are not loaded; add the products yourself. Issuing only numbers it and changes no order or stock.</p>
            </button>
          </div>
        </Modal>
      )}

      {(editing || creating) && (
        <ChallanEditor
          challan={editing}
          mode={editing ? challanSource(editing) : creating ?? 'so'}
          actor={{ uid: user?.id ?? '', name: user?.name ?? '' }}
          canEdit={canEdit}
          canIssue={canIssueChallans(role)}
          onClose={() => { setEditing(null); setCreating(null) }}
        />
      )}
    </div>
  )
}

interface EditorProps {
  challan: Challan | null
  mode: ChallanSource
  actor: { uid: string; name: string }
  canEdit: boolean
  canIssue: boolean
  onClose: () => void
}

function ChallanEditor({ challan, mode, actor, canEdit, canIssue, onClose }: EditorProps) {
  const fromSo = mode === 'so'
  const locked = !!challan && challan.status !== 'draft'
  const soStock = useSoStock()
  const [customers, setCustomers] = useState<CustomerOption[]>([])
  // Items to suggest while typing a product; read only when a product box is first used.
  const [products, setProducts] = useState<ProductOption[]>(() => catalogOptions())
  const productsAsked = useRef(false)
  const loadProducts = () => {
    if (productsAsked.current) return
    productsAsked.current = true
    loadProductOptions().then(setProducts).catch(e => toast.error(`Could not load the stock items to suggest (the catalog still works): ${describeFirestoreError(e, 'unknown error')}`))
  }
  const [customerId, setCustomerId] = useState(challan?.customerId ?? '')
  const [customerName, setCustomerName] = useState(challan?.customerName ?? '')
  const [customerAddress, setCustomerAddress] = useState(challan?.customerAddress ?? '')
  const [orderLines, setOrderLines] = useState<OrderLine[]>([])
  const [loadingLines, setLoadingLines] = useState(false)
  const [projectId, setProjectId] = useState(challan?.projectId ?? '')
  const [lines, setLines] = useState<ChallanLine[]>(challan?.lines ?? [])
  const [date, setDate] = useState(challan?.date ?? todayISO())
  const [dispatchedThrough, setDispatchedThrough] = useState(challan?.dispatchedThrough ?? '')
  const [dispatchDocNo, setDispatchDocNo] = useState(challan?.dispatchDocNo ?? '')
  const [destination, setDestination] = useState(challan?.destination ?? '')
  const [deliveryNote, setDeliveryNote] = useState(challan?.deliveryNote ?? '')
  const [remarks, setRemarks] = useState(challan?.remarks ?? '')
  // Once a new challan is saved as a draft it keeps that id, so a failed issue and a retry never makes a second draft.
  const [savedId, setSavedId] = useState<string | null>(challan?.id ?? null)
  const [short, setShort] = useState<Shortage[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [reason, setReason] = useState('')

  useEffect(() => {
    if (locked) return
    loadCustomers().then(setCustomers).catch(e => toast.error(`Could not load clients: ${describeFirestoreError(e, 'unknown error')}`))
  }, [locked])

  // Open order lines of the chosen client.
  useEffect(() => {
    if (locked || !fromSo || !customerId) { setOrderLines([]); return }
    let stop = false
    setLoadingLines(true)
    // fresh: a challan issued a minute ago must already have reduced what is open
    loadOrderLines(customerId, true)
      .then(l => { if (!stop) setOrderLines(l) })
      .catch(e => toast.error(`Could not load the order: ${describeFirestoreError(e, 'unknown error')}`))
      .finally(() => { if (!stop) setLoadingLines(false) })
    return () => { stop = true }
  }, [customerId, locked, fromSo])

  const projects = useMemo(() => {
    const m = new Map<string, { id: string; title: string; code?: string; open: number }>()
    for (const l of orderLines) {
      const p = m.get(l.projectId) ?? { id: l.projectId, title: l.projectTitle, code: l.projectCode, open: 0 }
      p.open += openQty(l)
      m.set(l.projectId, p)
    }
    return [...m.values()]
  }, [orderLines])
  const project = projects.find(p => p.id === projectId)

  const pickCustomer = (c: CustomerOption) => {
    setCustomerId(c.id)
    setCustomerName(c.name)
    setCustomerAddress(c.address ?? '')
    setProjectId('')
    setLines([])
  }
  const clearCustomer = () => {
    setCustomerId('')
    setCustomerName('')
    setCustomerAddress('')
    setProjectId('')
    setLines([])
  }
  const pickProject = (id: string) => {
    setProjectId(id)
    setLines(id ? linesFromOrder(orderLines, id) : [])
  }
  // A client with exactly one project with something open: load it straight away (new challans only).
  useEffect(() => {
    if (locked || !fromSo || challan || projectId || lines.length > 0 || projects.length !== 1) return
    pickProject(projects[0].id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects])

  const setLine = (key: string, patch: Partial<ChallanLine>) => setLines(ls => ls.map(l => l.key === key ? { ...l, ...patch } : l))
  const used = new Set(lines.map(l => l.orderItemId).filter(Boolean))
  const addable = orderLines.filter(l => (!projectId || l.projectId === projectId) && !used.has(l.orderItemId))
  const over = useMemo(() => overOrder(lines, orderLines), [lines, orderLines])
  const problem = lineProblem(lines)

  const draft = (): ChallanDraft => ({
    source: mode, date, customerId: customerId || undefined, customerName, customerAddress, projectId: projectId || undefined,
    projectCode: project?.code ?? challan?.projectCode, projectTitle: project?.title ?? challan?.projectTitle,
    deliveryNote, dispatchDocNo, dispatchedThrough, destination, remarks, lines,
  })

  const run = async (what: string, fn: () => Promise<string | void>) => {
    setBusy(true)
    try {
      const msg = await fn()
      if (msg === KEEP_OPEN) return
      toast.success(msg || what)
      onClose()
    } catch (e) {
      toast.error(e instanceof Error && !('code' in e) ? e.message : describeFirestoreError(e, `Could not ${what.toLowerCase()}`))
    } finally { setBusy(false) }
  }

  const save = () => run('Draft saved', async () => { await saveDraft(savedId, draft(), actor) })
  const saveAndIssue = (allowShort = false) => run('Issued', async () => {
    const id = await saveDraft(savedId, draft(), actor)
    setSavedId(id)
    try {
      const number = await issueChallan(id, actor, soStock.lookup, { allowShort })
      if (!fromSo) return `Challan ${number} issued`
      return `Challan ${number} issued${allowShort ? ' — stock not deducted for the short items' : ' — stock and delivered quantities updated'}`
    } catch (e) {
      if (e instanceof StockShortError) { setShort(e.shortages); return KEEP_OPEN }
      throw e
    }
  })
  const remove = () => run(challan?.status === 'cancelled' ? 'Challan deleted' : 'Draft deleted', async () => { if (challan) await deleteChallan(challan.id) })
  const cancel = () => run('Cancelled', async () => {
    if (!challan) return
    const { sheetItems } = await cancelChallan(challan.id, reason, actor)
    return sheetItems.length
      ? `Challan cancelled. Add back to the SO sheet stock by hand: ${sheetItems.join(', ')}`
      : 'Challan cancelled — stock and delivered quantities restored'
  })

  const title = challan ? `${challan.number ?? 'Draft challan'} · ${challan.customerName}` : fromSo ? 'New challan from SO' : 'New challan'
  const readOnly = locked || !canEdit

  return (
    <Modal open onClose={onClose} title={title} size="2xl">
      <div className="space-y-4">
        {challan?.status === 'cancelled' && (
          <p className="text-sm rounded-lg border border-red-500/40 text-red-300 px-3 py-2">Cancelled{challan.cancelReason ? `: ${challan.cancelReason}` : ''}</p>
        )}
        <div className="grid sm:grid-cols-2 gap-3">
          <div className="text-xs text-gray-400">Client
            {readOnly
              ? <div className="mt-1 text-sm text-gray-100">{customerName}</div>
              : <ClientPicker customers={customers} value={customerName} onPick={pickCustomer} onClear={clearCustomer}
                  onCreated={c => setCustomers(list => [...list, c].sort((x, y) => x.name.localeCompare(y.name)))} />}
          </div>
          {fromSo && (
          <label className="text-xs text-gray-400">Project / order
              {readOnly
                ? <div className="mt-1 text-sm text-gray-100">{challan?.projectCode || challan?.projectTitle || '–'}</div>
                : <select value={projectId} onChange={e => pickProject(e.target.value)} disabled={!customerId || loadingLines} className={cn(input, 'mt-1')}>
                    <option value="">{loadingLines ? 'Loading order…' : projects.length ? 'Choose a project…' : customerId ? 'No open order lines — add products by hand' : 'Pick a client first'}</option>
                    {projectId && !project && <option value={projectId}>{challan?.projectCode || challan?.projectTitle}</option>}
                    {projects.map(p => <option key={p.id} value={p.id}>{p.code ? `${p.code} · ` : ''}{p.title} ({p.open} to send)</option>)}
                  </select>}
            </label>
          )}
          <label className="text-xs text-gray-400">Date
            <input type="date" value={date} onChange={e => setDate(e.target.value)} disabled={readOnly} className={cn(input, 'mt-1')} />
          </label>
          <label className="text-xs text-gray-400">Dispatched through
            <input value={dispatchedThrough} onChange={e => setDispatchedThrough(e.target.value)} disabled={readOnly} className={cn(input, 'mt-1')} />
          </label>
          <label className="text-xs text-gray-400">Dispatch doc no. / tracking
            <input value={dispatchDocNo} onChange={e => setDispatchDocNo(e.target.value)} disabled={readOnly} className={cn(input, 'mt-1')} />
          </label>
          <label className="text-xs text-gray-400">Delivery note
            <input value={deliveryNote} onChange={e => setDeliveryNote(e.target.value)} disabled={readOnly} className={cn(input, 'mt-1')} />
          </label>
          <label className="text-xs text-gray-400">Destination
            <input value={destination} onChange={e => setDestination(e.target.value)} disabled={readOnly} className={cn(input, 'mt-1')} />
          </label>
        </div>

        <div>
          <div className="flex items-center justify-between mb-1">
            <span className="text-xs text-gray-400">Products</span>
            {!readOnly && (
              <div className="flex gap-2">
                {fromSo && addable.length > 0 && (
                  <select value="" onChange={e => { const l = orderLines.find(o => o.orderItemId === e.target.value); if (l) setLines(ls => [...ls, lineFromOrderLine(l)]) }}
                    className="rounded-lg bg-gray-900 border border-gray-800 px-2 py-1 text-xs text-gray-100 max-w-[14rem]">
                    <option value="">Add from the order…</option>
                    {addable.map(l => <option key={l.orderItemId} value={l.orderItemId}>{l.name} ({openQty(l)} open)</option>)}
                  </select>
                )}
                <Button size="sm" variant="secondary" icon={<Plus className="w-3.5 h-3.5" />}
                  onClick={() => setLines(ls => [...ls, { key: newKey(), name: '', qty: 1, unit: 'Nos', ...(fromSo ? { extra: true } : {}) }])}>{fromSo ? 'Other product' : 'Add product'}</Button>
              </div>
            )}
          </div>
          <div className="rounded-lg border border-gray-800 divide-y divide-gray-800">
            {lines.length === 0 && <p className="px-3 py-4 text-sm text-gray-500">{!fromSo ? 'No products yet. Use “Add product”.' : customerId || challan ? 'No products yet.' : 'Pick a client to load their order.'}</p>}
            {lines.map(l => {
              const o = l.orderItemId && l.projectId ? over.get(`${l.projectId}/${l.orderItemId}`) : undefined
              const fixedName = readOnly || !!l.orderItemId
              return (
                <div key={l.key} className="p-3 space-y-2">
                  <div className="flex items-start gap-2">
                    {fixedName
                      ? <p className="flex-1 text-sm font-medium text-gray-100 break-words">{l.name}</p>
                      : <ProductNameInput value={l.name} options={products} onFirstUse={loadProducts} placeholder="Type to find a product"
                          onChange={name => setLine(l.key, { name })}
                          onPick={p => setLine(l.key, { name: p.name })} className={cn(input, 'w-full')} />}
                    {!readOnly && (
                      <button type="button" title="Remove" onClick={() => setLines(ls => ls.filter(x => x.key !== l.key))}
                        className="p-1.5 -mt-1 text-gray-500 hover:text-red-400"><Trash2 className="w-4 h-4" /></button>
                    )}
                  </div>
                  {l.extra && <span className="block text-[11px] text-amber-400">Not on the order</span>}
                  <div className="flex flex-wrap items-start gap-2">
                    <input value={l.description ?? ''} onChange={e => setLine(l.key, { description: e.target.value })} disabled={readOnly} placeholder="Variant (optional)"
                      className={cn(input, 'flex-1 min-w-[9rem]')} />
                    <div className="w-36 shrink-0">
                      <QtyStepper value={l.qty} onChange={n => setLine(l.key, { qty: n })} disabled={readOnly} whole={!!l.orderItemId} />
                      {o && (
                        <span className={cn('block text-[11px] mt-0.5 text-center', o.extra ? 'text-amber-400' : o.short ? 'text-sky-400' : 'text-gray-500')}>
                          {o.extra ? `+${o.extra} beyond the order` : o.short ? `−${o.short} below the order` : `${o.open} open`}
                        </span>
                      )}
                    </div>
                    <input value={l.unit} onChange={e => setLine(l.key, { unit: e.target.value })} disabled={readOnly} aria-label="Unit"
                      className={cn(input, 'w-20 shrink-0 text-center')} />
                  </div>
                </div>
              )
            })}
          </div>
          {lines.length > 0 && <p className="text-xs text-gray-500 mt-1 text-right">Total {qtyLabel(totalQty(lines), 'Nos')}</p>}
        </div>

        <label className="block text-xs text-gray-400">Remarks
          <textarea value={remarks} onChange={e => setRemarks(e.target.value)} disabled={readOnly} rows={2} className={cn(input, 'mt-1')} />
        </label>

        {cancelling && (
          <div className="space-y-2 rounded-lg border border-red-500/40 p-3">
            <p className="text-sm text-red-300">Cancelling puts the quantities back on the order and returns the stock. This cannot be undone. Once cancelled, the challan can be deleted.</p>
            <input value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason" className={input} />
            <div className="flex gap-2 justify-end">
              <Button size="sm" variant="ghost" onClick={() => setCancelling(false)}>Keep challan</Button>
              <Button size="sm" variant="danger" loading={busy} disabled={!reason.trim()} onClick={cancel}>Cancel challan</Button>
            </div>
          </div>
        )}

        {short && (
          <div className="space-y-2 rounded-lg border border-amber-500/40 p-3">
            <p className="text-sm text-amber-300">The recorded stock does not cover this challan:</p>
            <ul className="text-sm text-gray-200 list-disc pl-5">
              {short.map(x => <li key={x.name}>{x.name}: sending {x.qty}, {x.have} in stock{x.sheet ? ' (SO sheet)' : ''}</li>)}
            </ul>
            <p className="text-xs text-gray-400">
              “Issue anyway” marks these as delivered on the order and numbers the challan, but leaves their stock record alone (it never goes negative).
              Use it while stock is still being loaded. The challan is saved as a draft until you choose.
            </p>
            <div className="flex gap-2 justify-end">
              <Button size="sm" variant="ghost" onClick={() => setShort(null)}>Back</Button>
              <Button size="sm" loading={busy} onClick={() => saveAndIssue(true)}>Issue anyway</Button>
            </div>
          </div>
        )}

        {deleting && challan && (
          <div className="space-y-2 rounded-lg border border-red-500/40 p-3">
            <p className="text-sm text-red-300">
              Delete {challan.number ? `${challan.number} for ${challan.customerName}` : `this draft for ${challan.customerName}`}? This cannot be undone.
              {challan.status === 'cancelled' && ' Its number is not reused, so the challan numbers will skip it.'}
            </p>
            <div className="flex gap-2 justify-end">
              <Button size="sm" variant="ghost" onClick={() => setDeleting(false)}>Keep it</Button>
              <Button size="sm" variant="danger" loading={busy} onClick={remove}>Delete</Button>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 justify-end border-t border-gray-800 pt-3">
          {problem && !readOnly && <span className="mr-auto text-xs text-amber-400">{problem}</span>}
          {challan && <Button variant="secondary" icon={<Printer className="w-4 h-4" />} onClick={() => printChallan({ ...challan, ...draft(), totalQty: totalQty(lines) } as Challan)}>Print</Button>}
          {challan?.status === 'issued' && canIssue && !cancelling && (
            <Button variant="danger" icon={<Ban className="w-4 h-4" />} onClick={() => setCancelling(true)}>Cancel challan</Button>
          )}
          {((challan?.status === 'draft' && canEdit) || (challan?.status === 'cancelled' && canIssue)) && !deleting && (
            <Button variant="ghost" icon={<Trash2 className="w-4 h-4" />} onClick={() => setDeleting(true)}>{challan.status === 'draft' ? 'Delete draft' : 'Delete challan'}</Button>
          )}
          {!readOnly && <Button variant="secondary" icon={<FileText className="w-4 h-4" />} loading={busy} disabled={!!problem || !customerName.trim()} onClick={save}>Save draft</Button>}
          {!readOnly && canIssue && <Button loading={busy} disabled={!!problem || !customerName.trim()} onClick={() => saveAndIssue()}>Save & issue</Button>}
        </div>
        {!readOnly && !canIssue && <p className="text-xs text-gray-500 text-right">Drafts are saved here; a dept head or management issues the challan (that is what takes the stock out).</p>}
      </div>
    </Modal>
  )
}
