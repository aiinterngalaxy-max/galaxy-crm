import { AlertTriangle, X } from 'lucide-react'
import { Button } from '../../components/ui/Button'
import type { QuotationExtractionResult, QuotationItem } from '../../lib/quotationPdfExtraction'

// A qty-1 row's price is stated in `amount`, never `unitPrice` (see
// quotationPdfExtraction.ts's field rules) — for display as a single "Rate"
// column, that IS the effective per-unit rate. Only a qty>1 row has a real,
// independently-stated unitPrice.
function effectiveRate(it: QuotationItem): number | null {
  return it.unitPrice ?? (it.quantity === 1 ? it.amount : null)
}

function NotFound() {
  return <span className="text-[10px] text-amber-500/80 italic">not found</span>
}

// ─── Product / Qty / Rate / Amount review, shown before the existing per-item
// resolution/import step. Deliberately shows only these four fields — Room,
// Category, Status, page number, Discount, Tax, and Width/Height/Length are
// still extracted and carried through to the resulting orderItems doc
// untouched (see traceFields in ProjectMaterials.tsx), just not surfaced here.
// Purely a fetch/validate/display layer: nothing here writes to Firestore —
// "Continue to Import" hands the (possibly hand-corrected) items to the
// caller, which resolves them the same way CSV/PDF rows always have and
// opens the existing Review & Import modal.
export function QuotationReviewModal({ result, onChange, onConfirm, onClose }: {
  result: QuotationExtractionResult
  onChange: (items: QuotationItem[]) => void
  onConfirm: () => void
  onClose: () => void
}) {
  const { items, issues, totalPagesInPdf, pagesProcessed } = result
  const set = (id: string, patch: Partial<QuotationItem>) =>
    onChange(items.map(it => (it.id === id ? { ...it, ...patch } : it)))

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
            Processed pages {minPage}–{maxPage} of {totalPagesInPdf} · {items.length} line item(s)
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

        <div className="rounded-xl border border-gray-800 divide-y divide-gray-800/60">
          <div className="grid grid-cols-[1fr_5rem_5.5rem_6rem] gap-2 px-3 py-2 text-[11px] text-gray-500 uppercase tracking-wide">
            <span>Product</span><span>Qty</span><span>Rate</span><span>Amount</span>
          </div>
          {items.map(it => {
            const rate = effectiveRate(it)
            const rateEditable = it.quantity != null && it.quantity > 1
            return (
              <div key={it.id} className="grid grid-cols-[1fr_5rem_5.5rem_6rem] gap-2 items-center px-3 py-2">
                <input
                  type="text"
                  className="form-input text-xs w-full bg-transparent border-transparent hover:border-gray-800 focus:border-gray-700 px-1 py-0.5"
                  value={it.label}
                  onChange={e => set(it.id, { label: e.target.value })}
                  title="Item name — click to edit"
                />
                {it.quantity == null ? <NotFound /> : (
                  <input type="number" className="form-input text-xs w-full"
                    value={it.quantity} onChange={e => set(it.id, { quantity: Number(e.target.value) || 0 })} />
                )}
                {rate == null ? <NotFound /> : (
                  <input type="number" className="form-input text-xs w-full"
                    value={rate}
                    disabled={!rateEditable}
                    title={rateEditable ? undefined : 'This row has no quantity greater than 1, so its rate and amount are the same figure — edit Amount instead'}
                    onChange={e => set(it.id, { unitPrice: Number(e.target.value) || 0 })} />
                )}
                {it.amount == null ? <NotFound /> : (
                  <input type="number" className="form-input text-xs w-full"
                    value={it.amount} onChange={e => set(it.id, { amount: Number(e.target.value) || 0 })} />
                )}
              </div>
            )
          })}
        </div>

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
