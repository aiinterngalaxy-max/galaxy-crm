import { useState } from 'react'
import { AlertTriangle, X, ChevronDown, ChevronUp, SlidersHorizontal } from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { cn } from '../../lib/utils'
import type { Dimension, QuotationExtractionResult, QuotationItem } from '../../lib/quotationPdfExtraction'

// A qty-1 row's price is stated in `amount`, never `unitPrice` (see
// quotationPdfExtraction.ts's field rules) — for display as a single "Rate"
// column, that IS the effective per-unit rate. Only a qty>1 row has a real,
// independently-stated unitPrice.
function effectiveRate(it: QuotationItem): number | null {
  return it.unitPrice ?? (it.quantity === 1 ? it.amount : null)
}

function DimInput({ value, onChange }: { value: Dimension | null; onChange: (d: Dimension | null) => void }) {
  return (
    <div className="flex items-center gap-1">
      <input
        type="number" className="form-input text-xs w-16" placeholder="—"
        value={value?.value ?? ''}
        onChange={e => {
          const v = e.target.value
          if (v === '') { onChange(null); return }
          onChange({ value: Number(v) || 0, unit: value?.unit ?? '' })
        }}
      />
      <input
        type="text" className="form-input text-xs w-12" placeholder="unit"
        value={value?.unit ?? ''}
        onChange={e => onChange(value ? { ...value, unit: e.target.value } : (e.target.value ? { value: 0, unit: e.target.value } : null))}
      />
    </div>
  )
}

function NotFound() {
  return <span className="text-[10px] text-amber-500/80 italic">not found</span>
}

// ─── Room → Category → Item review, shown before the existing per-item
// resolution/import step. Purely a fetch/validate/display layer: nothing
// here writes to Firestore — "Continue to Import" hands the (possibly
// hand-corrected) items to the caller, which resolves them the same way
// CSV/PDF rows always have and opens the existing Review & Import modal.
export function QuotationReviewModal({ result, onChange, onConfirm, onClose }: {
  result: QuotationExtractionResult
  onChange: (items: QuotationItem[]) => void
  onConfirm: () => void
  onClose: () => void
}) {
  const { items, issues, totalPagesInPdf, pagesProcessed } = result
  const set = (id: string, patch: Partial<QuotationItem>) =>
    onChange(items.map(it => (it.id === id ? { ...it, ...patch } : it)))
  // Lets staff drop a row the AI extraction got wrong at THIS, the earliest
  // review step — before it ever reaches inventory resolution — most
  // commonly a genuine duplicate (the same physical product listed once on
  // a priced table and again on an unpriced summary/allocation table
  // elsewhere in the PDF) that no deterministic rule caught.
  const removeItem = (id: string) => onChange(items.filter(it => it.id !== id))

  const rooms = Array.from(new Set(items.map(it => it.room || '(No room specified)')))
  const [collapsedRooms, setCollapsedRooms] = useState<Set<string>>(new Set())
  // Discount/Tax/Width/Height/Length are real fields, still fully editable — just
  // tucked behind a per-item toggle so the primary view reads as Name/Qty/Rate/Amount.
  const [expandedItems, setExpandedItems] = useState<Set<string>>(new Set())
  const toggleExpanded = (id: string) => setExpandedItems(s => {
    const next = new Set(s)
    next.has(id) ? next.delete(id) : next.add(id)
    return next
  })

  const minPage = pagesProcessed.length ? Math.min(...pagesProcessed) : 0
  const maxPage = pagesProcessed.length ? Math.max(...pagesProcessed) : 0

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
      <div className="glass-card w-full max-w-4xl rounded-2xl p-6 space-y-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-100">Quotation Extraction Review</h2>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300"><X className="w-5 h-5" /></button>
        </div>

        <div className="rounded-lg border border-gray-800 bg-gray-900/60 p-3 space-y-1.5">
          <p className="text-xs text-gray-400">
            Processed pages {minPage}–{maxPage} of {totalPagesInPdf} · {items.length} line item(s) across {rooms.length} room(s)
          </p>
          {issues.length > 0 ? (
            <div className="space-y-1 pt-1 max-h-40 overflow-y-auto">
              {issues.slice(0, 25).map((iss, i) => (
                <p key={i} className="text-xs text-amber-400 flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {iss.message}
                </p>
              ))}
              {issues.length > 25 && (
                <p className="text-xs text-gray-500 pl-5">+ {issues.length - 25} more — scroll or fix the ones above first.</p>
              )}
            </div>
          ) : (
            <p className="text-xs text-green-400">No validation issues found.</p>
          )}
        </div>

        {rooms.map(room => {
          const roomItems = items.filter(it => (it.room || '(No room specified)') === room)
          const cats = Array.from(new Set(roomItems.map(it => it.category)))
          const isCollapsed = collapsedRooms.has(room)
          return (
            <div key={room} className="rounded-xl border border-gray-800">
              <button
                type="button"
                onClick={() => setCollapsedRooms(s => {
                  const next = new Set(s)
                  next.has(room) ? next.delete(room) : next.add(room)
                  return next
                })}
                className="w-full flex items-center justify-between px-4 py-2.5 text-left"
              >
                <span className="text-sm font-semibold text-gray-200">
                  {room} <span className="text-xs text-gray-500 font-normal">({roomItems.length})</span>
                </span>
                {isCollapsed ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronUp className="w-4 h-4 text-gray-500" />}
              </button>
              {!isCollapsed && (
                <div className="px-4 pb-4 space-y-4">
                  {cats.map(cat => (
                    <div key={cat} className="space-y-2">
                      <p className="text-xs font-semibold text-gold-400 uppercase tracking-wide">{cat}</p>
                      {roomItems.filter(it => it.category === cat).map(it => {
                        const rate = effectiveRate(it)
                        const rateEditable = it.quantity != null && it.quantity > 1
                        const isExpanded = expandedItems.has(it.id)
                        const hasExtraDetails = it.discount != null || it.tax != null || it.width || it.height || it.length || it.description
                        return (
                          <div key={it.id} className="rounded-lg border border-gray-800 p-3 space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <input
                                type="text"
                                className="form-input text-xs flex-1 bg-transparent border-transparent hover:border-gray-800 focus:border-gray-700 px-1 py-0.5"
                                value={it.label}
                                onChange={e => set(it.id, { label: e.target.value })}
                                title="Item name — click to edit"
                              />
                              <div className="flex items-center gap-2 shrink-0">
                                {it.sourcePage != null && <span className="text-[10px] text-gray-600">p.{it.sourcePage}</span>}
                                {it.status && (
                                  <span className={cn(
                                    'text-[11px] px-2 py-0.5 rounded-full',
                                    it.status === 'delivered' ? 'bg-green-900/40 text-green-400' : 'bg-gray-800 text-gray-400',
                                  )}>
                                    {it.status === 'delivered' ? 'Delivered' : 'Pending'}
                                  </span>
                                )}
                                <button
                                  type="button" onClick={() => toggleExpanded(it.id)}
                                  className={cn('p-1 rounded hover:bg-gray-800', hasExtraDetails ? 'text-gold-400' : 'text-gray-600')}
                                  title="Discount, tax, dimensions, description"
                                >
                                  <SlidersHorizontal className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button" onClick={() => removeItem(it.id)}
                                  className="p-1 rounded hover:bg-gray-800 text-gray-600 hover:text-red-400"
                                  title="Remove this row — not a real item / duplicate"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                            <div className="grid grid-cols-3 gap-2 items-end">
                              <div>
                                <label className="block mb-0.5 text-[11px] text-gray-500">Qty</label>
                                {it.quantity == null ? <NotFound /> : (
                                  <input type="number" className="form-input text-xs w-full"
                                    value={it.quantity} onChange={e => set(it.id, { quantity: Number(e.target.value) || 0 })} />
                                )}
                              </div>
                              <div>
                                <label className="block mb-0.5 text-[11px] text-gray-500">Rate</label>
                                {rate == null ? <NotFound /> : (
                                  <input type="number" className="form-input text-xs w-full"
                                    value={rate}
                                    disabled={!rateEditable}
                                    title={rateEditable ? undefined : 'This row has no quantity greater than 1, so its rate and amount are the same figure — edit Amount instead'}
                                    onChange={e => set(it.id, { unitPrice: Number(e.target.value) || 0 })} />
                                )}
                              </div>
                              <div>
                                <label className="block mb-0.5 text-[11px] text-gray-500">Amount</label>
                                {it.amount == null ? <NotFound /> : (
                                  <input type="number" className="form-input text-xs w-full"
                                    value={it.amount} onChange={e => set(it.id, { amount: Number(e.target.value) || 0 })} />
                                )}
                              </div>
                            </div>
                            {isExpanded && (
                              <div className="pt-2 border-t border-gray-800 space-y-2">
                                {it.description ? (
                                  <input
                                    type="text"
                                    className="form-input text-[11px] w-full bg-transparent border-transparent hover:border-gray-800 focus:border-gray-700 px-1 py-0.5 text-gray-500"
                                    value={it.description}
                                    onChange={e => set(it.id, { description: e.target.value })}
                                    title="Description / notes — click to edit"
                                  />
                                ) : null}
                                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 items-end">
                                  <div>
                                    <label className="block mb-0.5 text-[11px] text-gray-500">Discount</label>
                                    {it.discount == null ? <NotFound /> : (
                                      <input type="number" className="form-input text-xs w-full"
                                        value={it.discount} onChange={e => set(it.id, { discount: Number(e.target.value) || 0 })} />
                                    )}
                                  </div>
                                  <div>
                                    <label className="block mb-0.5 text-[11px] text-gray-500">Tax</label>
                                    {it.tax == null ? <NotFound /> : (
                                      <input type="number" className="form-input text-xs w-full"
                                        value={it.tax} onChange={e => set(it.id, { tax: Number(e.target.value) || 0 })} />
                                    )}
                                  </div>
                                  <div>
                                    <label className="block mb-0.5 text-[11px] text-gray-500">Width</label>
                                    <DimInput value={it.width} onChange={v => set(it.id, { width: v })} />
                                  </div>
                                  <div>
                                    <label className="block mb-0.5 text-[11px] text-gray-500">Height</label>
                                    <DimInput value={it.height} onChange={v => set(it.id, { height: v })} />
                                  </div>
                                  <div>
                                    <label className="block mb-0.5 text-[11px] text-gray-500">Length</label>
                                    <DimInput value={it.length} onChange={v => set(it.id, { length: v })} />
                                  </div>
                                </div>
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}

        <div className="flex gap-3 pt-1">
          <Button variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
          <Button variant="primary" className="flex-1" onClick={onConfirm}>
            Continue to Import
          </Button>
        </div>
      </div>
    </div>
  )
}
