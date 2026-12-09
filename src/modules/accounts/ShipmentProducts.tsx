import { useEffect, useState } from 'react'
import { Loader2, Plus, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { Button } from '../../components/ui/Button'
import { cn } from '../../lib/utils'
import { db, collection, doc, getDocs, query, updateDoc, where } from '../../lib/firebase'
import {
  allocationsOf, cleanProducts, openQty, STOCK_ID,
  type Allocation, type OrderLine, type ProductDraft, type Shipment, type ShipmentProduct,
} from './shipments'

const COLLECTION = 'fedexShipments'
/** Projects that are finished or dropped have nothing left to ship. */
const CLOSED = ['completed', 'cancelled']
const CACHE_MS = 5 * 60 * 1000

// One customer's open order lines, kept for a few minutes so reopening shipments costs no reads.
const cache = new Map<string, { at: number; lines: Promise<OrderLine[]> }>()

async function fetchOrderLines(customerId: string): Promise<OrderLine[]> {
  const projects = await getDocs(query(collection(db, 'projects'), where('customerId', '==', customerId)))
  const live = projects.docs.filter(p => !CLOSED.includes(p.data().status))
  const lists = await Promise.all(live.map(async p => {
    const title = String(p.data().title || p.data().projectCode || 'Project')
    const items = await getDocs(collection(db, 'projects', p.id, 'orderItems'))
    return items.docs.map(o => ({
      projectId: p.id,
      projectTitle: title,
      orderItemId: o.id,
      name: String(o.data().itemName || o.data().itemCode || 'Item'),
      ordered: Number(o.data().orderedQty) || 0,
      delivered: Number(o.data().deliveredQty) || 0,
    }))
  }))
  return lists.flat()
}

function loadOrderLines(customerId: string, fresh = false): Promise<OrderLine[]> {
  const hit = cache.get(customerId)
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.lines
  const lines = fetchOrderLines(customerId)
  cache.set(customerId, { at: Date.now(), lines })
  lines.catch(() => cache.delete(customerId))
  return lines
}

const fromSaved = (p: ShipmentProduct): ProductDraft => ({
  forId: p.forId, name: p.name, qty: String(p.qty), checked: true,
  projectId: p.projectId, projectTitle: p.projectTitle, orderItemId: p.orderItemId,
})
const blank = (forId: string): ProductDraft => ({ forId, name: '', qty: '', checked: true })

type Lines = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; lines: OrderLine[] }

/**
 * What is in this shipment, per pick. For a customer: their open project order lines to tick, with how
 * many came. For anything not on an order, and for stock: rows typed in by hand.
 */
export function ShipmentProducts({ shipment: s }: { shipment: Shipment }) {
  const picks = allocationsOf(s)
  const pickedIds = picks.map(a => a.id)
  const saved = (s.products ?? []).filter(p => pickedIds.includes(p.forId))
  const [drafts, setDrafts] = useState<ProductDraft[]>(() => saved.map(fromSaved))
  const [lines, setLines] = useState<Record<string, Lines>>({})
  const [saving, setSaving] = useState(false)

  const customerIds = picks.filter(a => a.kind === 'customer').map(a => a.id)
  const customerKey = customerIds.join(',')

  const load = (customerId: string, fresh = false) => {
    setLines(l => ({ ...l, [customerId]: { state: 'loading' } }))
    loadOrderLines(customerId, fresh).then(
      got => setLines(l => ({ ...l, [customerId]: { state: 'ready', lines: got } })),
      err => {
        console.error('[shipments] loading project orders failed', err)
        setLines(l => ({ ...l, [customerId]: { state: 'error', message: err instanceof Error ? err.message : 'Could not load project orders' } }))
      },
    )
  }

  useEffect(() => {
    for (const id of customerIds) if (!lines[id]) load(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerKey])

  const { items, error } = cleanProducts(drafts, pickedIds)
  const dirty = !!error || JSON.stringify(items) !== JSON.stringify(cleanProducts(saved.map(fromSaved), pickedIds).items)

  const draftFor = (forId: string, line: OrderLine) => drafts.find(d => d.forId === forId && d.orderItemId === line.orderItemId)
  const setLine = (forId: string, line: OrderLine, patch: Partial<ProductDraft>) => setDrafts(ds => {
    const at = ds.findIndex(d => d.forId === forId && d.orderItemId === line.orderItemId)
    if (at >= 0) return ds.map((d, i) => (i === at ? { ...d, ...patch } : d))
    return [...ds, {
      forId, name: line.name, qty: String(openQty(line) || ''), checked: false,
      projectId: line.projectId, projectTitle: line.projectTitle, orderItemId: line.orderItemId, ...patch,
    }]
  })
  const setTyped = (d: ProductDraft, patch: Partial<ProductDraft>) => setDrafts(ds => ds.map(x => (x === d ? { ...x, ...patch } : x)))

  const save = async () => {
    if (error) { toast.error(error); return }
    setSaving(true)
    try {
      await updateDoc(doc(db, COLLECTION, s.id), { products: items })
      setDrafts(items.map(fromSaved))
      toast.success(items.length ? 'Products saved' : 'Products cleared')
    } catch (err) {
      console.error('[shipments] saving products failed', err)
      toast.error('Could not save the products')
    } finally {
      setSaving(false)
    }
  }

  const field = 'h-8 rounded-lg bg-gray-900 border border-gray-700 px-2.5 text-sm text-gray-100 placeholder-gray-600 focus:outline-none focus:border-gold-500 disabled:opacity-40'
  const onEnter = (e: React.KeyboardEvent) => { if (e.key === 'Enter' && dirty) void save() }

  const typedRows = (a: Allocation) => drafts.filter(d => d.forId === a.id && !d.orderItemId)

  const typedEditor = (a: Allocation, label: string) => (
    <>
      {typedRows(a).map((d, i) => (
        <div key={i} className="flex gap-2 items-center">
          <input aria-label={`Product name, ${a.name}`} value={d.name} placeholder="Product name" onKeyDown={onEnter}
            onChange={e => setTyped(d, { name: e.target.value })} className={cn(field, 'flex-1 min-w-0')} />
          <input aria-label={`Quantity of ${d.name || 'product'}, ${a.name}`} value={d.qty} placeholder="Qty" inputMode="decimal" onKeyDown={onEnter}
            onChange={e => setTyped(d, { qty: e.target.value })} className={cn(field, 'w-20')} />
          <button type="button" aria-label={`Remove ${d.name || 'row'}`} onClick={() => setDrafts(ds => ds.filter(x => x !== d))}
            className="w-7 h-8 flex items-center justify-center text-gray-500 hover:text-red-400">
            <X className="w-4 h-4" />
          </button>
        </div>
      ))}
      <button type="button" onClick={() => setDrafts(ds => [...ds, blank(a.id)])}
        className="flex items-center gap-1 text-xs text-gold-400 hover:text-gold-300">
        <Plus className="w-3.5 h-3.5" /> {label}
      </button>
    </>
  )

  const customerGroup = (a: Allocation) => {
    const l = lines[a.id]
    if (!l || l.state === 'loading') {
      return <p className="flex items-center gap-1.5 text-xs text-gray-500"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading project orders…</p>
    }
    if (l.state === 'error') {
      return (
        <p className="text-xs text-red-400">
          Could not load this customer's project orders ({l.message}).{' '}
          <button type="button" onClick={() => load(a.id, true)} className="underline hover:text-red-300">Try again</button>
        </p>
      )
    }
    // Open lines, plus any already ticked for this shipment even if since delivered.
    const shown = l.lines.filter(line => openQty(line) > 0 || draftFor(a.id, line))
    // Ticked earlier from a project that is now closed or a line that is gone: still listed so it can be unticked.
    const missing = drafts.filter(d => d.forId === a.id && d.orderItemId && !l.lines.some(x => x.orderItemId === d.orderItemId))
    if (!shown.length && !missing.length) return <p className="text-xs text-gray-500">No open project orders for this customer.</p>
    return (
      <ul className="space-y-1">
        {shown.map(line => {
          const d = draftFor(a.id, line)
          const checked = !!d?.checked
          return (
            <li key={line.orderItemId} className="flex gap-2 items-center">
              <label className="flex-1 min-w-0 flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={checked} onChange={e => setLine(a.id, line, { checked: e.target.checked })}
                  className="accent-gold-500 w-4 h-4 shrink-0" />
                <span className="min-w-0">
                  <span className="block text-sm text-gray-200 truncate">{line.name}</span>
                  <span className="block text-[11px] text-gray-500 truncate">
                    {line.projectTitle} · {openQty(line)} of {line.ordered} still to come
                  </span>
                </span>
              </label>
              <input aria-label={`Quantity of ${line.name}, ${a.name}`} value={d ? d.qty : String(openQty(line) || '')} inputMode="decimal"
                disabled={!checked} onKeyDown={onEnter}
                onChange={e => setLine(a.id, line, { qty: e.target.value })} className={cn(field, 'w-20')} />
              <span className="w-7" />
            </li>
          )
        })}
        {missing.map(d => (
          <li key={d.orderItemId} className="flex gap-2 items-center">
            <label className="flex-1 min-w-0 flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={d.checked} onChange={e => setTyped(d, { checked: e.target.checked })}
                className="accent-gold-500 w-4 h-4 shrink-0" />
              <span className="min-w-0">
                <span className="block text-sm text-gray-200 truncate">{d.name}</span>
                <span className="block text-[11px] text-gray-500 truncate">{d.projectTitle || 'Project'} · no longer open</span>
              </span>
            </label>
            <input aria-label={`Quantity of ${d.name}, ${a.name}`} value={d.qty} inputMode="decimal" disabled={!d.checked} onKeyDown={onEnter}
              onChange={e => setTyped(d, { qty: e.target.value })} className={cn(field, 'w-20')} />
            <span className="w-7" />
          </li>
        ))}
      </ul>
    )
  }

  return (
    <section aria-label="Products in this shipment" className="rounded-xl border border-gray-800 p-3 space-y-3">
      <h3 className="text-[10px] uppercase tracking-wider text-gray-600">Products in this shipment</h3>
      {!picks.length && <p className="text-xs text-gray-500">Pick a customer or Stock in the Customer box above to list products.</p>}
      {picks.map(a => (
        <div key={a.id} className="space-y-1.5">
          <h4 className="text-xs font-medium text-gray-300">{a.kind === 'stock' ? 'Stock (warehouse)' : a.name}</h4>
          {a.kind === 'customer' && customerGroup(a)}
          {typedEditor(a, a.id === STOCK_ID ? 'Add product' : 'Add product not on an order')}
        </div>
      ))}
      {dirty && (
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={() => setDrafts(saved.map(fromSaved))} disabled={saving}>Cancel</Button>
          <Button size="sm" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
        </div>
      )}
    </section>
  )
}
