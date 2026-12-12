import { useEffect, useState } from 'react'
import { Loader2, Plus, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { Button } from '../../components/ui/Button'
import { cn } from '../../lib/utils'
import { db, doc, updateDoc } from '../../lib/firebase'
import { loadOrderLines } from './orderLines'
import {
  allocationsOf, ciAllocated, ciLabel, ciLeft, ciOverAllocated, ciRefLines, cleanProducts, fillOurNames, openQty, STOCK_ID,
  type Allocation, type OrderLine, type PendingCi, type ProductDraft, type Shipment, type ShipmentProduct,
} from './shipments'

const COLLECTION = 'fedexShipments'

const fromSaved = (p: ShipmentProduct): ProductDraft => ({
  forId: p.forId, name: p.name, qty: String(p.qty), checked: true,
  projectId: p.projectId, projectTitle: p.projectTitle, orderItemId: p.orderItemId, ciLineId: p.ciLineId,
})
const blank = (forId: string): ProductDraft => ({ forId, name: '', qty: '', checked: true })

type Lines = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; lines: OrderLine[] }

/**
 * What is in this shipment, per pick. For a customer: their open project order lines to tick, with how
 * many came. For anything not on an order, and for stock: rows typed in by hand.
 */
export function ShipmentProducts({ shipment: s, pending }: {
  shipment: Shipment
  /** An invoice still under review: its lines can be linked now and are saved together with the products. */
  pending?: PendingCi | null
}) {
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

  const { items, error: rowError } = cleanProducts(drafts, pickedIds)
  // Lines of the invoice(s) uploaded for this shipment, and how much of each the rows below take.
  const pendingNew = pending && !(s.invoices ?? []).some(i => i.id === pending.invoice.id) ? pending : null
  const ciLines = ciRefLines({ invoices: [...(s.invoices ?? []), ...(pendingNew ? [pendingNew.invoice] : [])] })
  const taken = ciAllocated(items)
  const error = rowError ?? ciOverAllocated(items, ciLines) ?? (pendingNew?.error ? `Invoice: ${pendingNew.error}` : undefined)
  const dirty = !!error || !!pendingNew || JSON.stringify(items) !== JSON.stringify(cleanProducts(saved.map(fromSaved), pickedIds).items)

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

  /** Pieces of an invoice line still free, not counting what `d` itself already takes from it. */
  const freeOn = (ref: string, d?: ProductDraft) => {
    const l = ciLines.find(x => x.ref === ref)
    if (!l) return 0
    const own = d && d.ciLineId === ref && d.checked ? Number(d.qty) || 0 : 0
    return ciLeft(l.line.qty, (taken.get(ref) ?? 0) - own)
  }
  /** Linking a row to an invoice line also sets how many: what it wants, but no more than the line has free. */
  const linkPatch = (d: ProductDraft | undefined, ref: string, wanted: number): Partial<ProductDraft> => {
    if (!ref) return { ciLineId: undefined }
    const free = freeOn(ref, d)
    const want = Number(d?.qty) || wanted
    return { ciLineId: ref, ...(free > 0 && want > 0 ? { qty: String(Math.min(want, free)) } : {}) }
  }
  const restToStock = (ref: string) => {
    const l = ciLines.find(x => x.ref === ref)
    const left = l ? freeOn(ref) : 0
    if (!l || left <= 0) return
    setDrafts(ds => {
      const at = ds.findIndex(d => d.forId === STOCK_ID && !d.orderItemId && d.ciLineId === ref)
      if (at >= 0) return ds.map((d, i) => (i === at ? { ...d, qty: String((Number(d.qty) || 0) + left), checked: true } : d))
      return [...ds, { forId: STOCK_ID, name: ciLabel(l.line), qty: String(left), checked: true, ciLineId: ref }]
    })
  }

  const save = async () => {
    if (error) { toast.error(error); return }
    setSaving(true)
    try {
      // A name picked from an order line is also written onto the invoice line it was linked to, if that is still blank.
      const saved = s.invoices ?? []
      const all = fillOurNames([...saved, ...(pendingNew ? [{ ...pendingNew.invoice, uploadedAt: Date.now() }] : [])], items)
      const patch: { products: ShipmentProduct[]; invoices?: typeof all } = { products: items }
      if (pendingNew || JSON.stringify(all) !== JSON.stringify(saved)) patch.invoices = all
      await updateDoc(doc(db, COLLECTION, s.id), patch)
      setDrafts(items.map(fromSaved))
      toast.success(pendingNew ? 'Invoice and products saved' : items.length ? 'Products saved' : 'Products cleared')
    } catch (err) {
      console.error('[shipments] saving products failed', err)
      toast.error('Could not save the products')
    } finally {
      setSaving(false)
    }
  }

  const field = 'h-8 rounded-lg bg-gray-900 border border-gray-700 px-2.5 text-sm text-gray-100 placeholder-gray-600 focus:outline-none focus:border-gold-500 disabled:opacity-40'
  const onEnter = (e: React.KeyboardEvent) => { if (e.key === 'Enter' && dirty) void save() }

  /** "From invoice line": which line of the supplier invoice this row comes from. Only when an invoice was uploaded. */
  const ciSelect = (d: ProductDraft | undefined, wanted: number, onPick: (patch: Partial<ProductDraft>) => void, who: string) => {
    if (!ciLines.length || !d) return null
    const gone = !!d.ciLineId && !ciLines.some(l => l.ref === d.ciLineId)
    return (
      <label className="flex items-center gap-1.5 text-[11px] text-gray-500 pl-6">
        From invoice line
        <select aria-label={`Invoice line for ${d.name || 'product'}, ${who}`} value={d.ciLineId ?? ''} className={cn(field, 'h-7 text-xs flex-1 min-w-0 max-w-[22rem]')}
          onChange={e => onPick(linkPatch(d, e.target.value, wanted))}>
          <option value="">Not linked</option>
          {gone && <option value={d.ciLineId}>(line no longer on the invoice)</option>}
          {ciLines.map(l => (
            <option key={l.ref} value={l.ref}>{ciLabel(l.line)}{l.line.englishText ? ` (${l.line.englishText})` : ''} · {freeOn(l.ref, d)} left</option>
          ))}
        </select>
      </label>
    )
  }

  const typedRows = (a: Allocation) => drafts.filter(d => d.forId === a.id && !d.orderItemId)

  const typedEditor = (a: Allocation, label: string) => (
    <>
      {typedRows(a).map((d, i) => (
        <div key={i} className="space-y-1">
        <div className="flex gap-2 items-center">
          <input aria-label={`Product name, ${a.name}`} value={d.name} placeholder="Product name" onKeyDown={onEnter}
            onChange={e => setTyped(d, { name: e.target.value })} className={cn(field, 'flex-1 min-w-0')} />
          <input aria-label={`Quantity of ${d.name || 'product'}, ${a.name}`} value={d.qty} placeholder="Qty" inputMode="decimal" onKeyDown={onEnter}
            onChange={e => setTyped(d, { qty: e.target.value })} className={cn(field, 'w-20')} />
          <button type="button" aria-label={`Remove ${d.name || 'row'}`} onClick={() => setDrafts(ds => ds.filter(x => x !== d))}
            className="w-7 h-8 flex items-center justify-center text-gray-500 hover:text-red-400">
            <X className="w-4 h-4" />
          </button>
        </div>
        {ciSelect(d, Number(d.qty) || 0, patch => setTyped(d, patch), a.name)}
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
            <li key={line.orderItemId} className="space-y-1">
              <div className="flex gap-2 items-center">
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
              </div>
              {checked && Number(d?.qty) > openQty(line) && (
                <p className="pl-6 text-[11px] text-amber-400">More than this order still needs ({openQty(line)}).</p>
              )}
              {checked && ciSelect(d, openQty(line), patch => setLine(a.id, line, patch), a.name)}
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
      {/* While an invoice is under review its lines are already listed above, and the pickers show how many are left. */}
      {!!ciLines.length && !pendingNew && (
        <div className="rounded-lg border border-gray-800 p-2.5 space-y-1">
          <h4 className="text-xs font-medium text-gray-300">On the invoice</h4>
          <ul className="space-y-0.5">
            {ciLines.map(l => {
              const got = taken.get(l.ref) ?? 0
              const left = ciLeft(l.line.qty, got)
              const over = got > l.line.qty + 1e-9
              return (
                <li key={l.ref} className="flex items-center justify-between gap-2 text-xs">
                  <span className="min-w-0 truncate text-gray-300">{ciLabel(l.line)}{l.line.ourName && l.line.supplierText ? <span className="text-gray-600"> · {l.line.supplierText}</span> : null}{l.line.englishText ? <span className="text-gray-600"> · {l.line.englishText}</span> : null}</span>
                  <span className="flex items-center gap-2 shrink-0">
                    <span className={cn(over ? 'text-red-400' : left === 0 ? 'text-green-400' : got > 0 ? 'text-amber-400' : 'text-gray-500')}>
                      {over ? `${got} given out, only ${l.line.qty}` : `${got} of ${l.line.qty} given out${left ? ` · ${left} left` : ' ✓'}`}
                    </span>
                    {left > 0 && picks.some(a => a.id === STOCK_ID) && (
                      <button type="button" onClick={() => restToStock(l.ref)} className="text-gold-400 hover:text-gold-300 underline">
                        Rest to Stock
                      </button>
                    )}
                  </span>
                </li>
              )
            })}
          </ul>
        </div>
      )}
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
          <Button size="sm" onClick={save} disabled={saving}>{saving ? 'Saving…' : pendingNew ? 'Save invoice and products' : 'Save'}</Button>
        </div>
      )}
    </section>
  )
}
