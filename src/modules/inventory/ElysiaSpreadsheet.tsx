import { useState, useRef, useEffect, useCallback } from 'react'
import { Loader2, Plus } from 'lucide-react'
import {
  db, doc, collection, addDoc, runTransaction, serverTimestamp,
} from '../../lib/firebase'
import type { InventoryItem, StockStatus } from '../../types'
import { cn } from '../../lib/utils'
import { describeFirestoreError } from '../../lib/errorMessage'
import { closingOf, rollLedgerForToday, todayKey, movementStamp, STOCK_DATE_HEADERS, stockDatesOf } from '../../lib/stock'
import { normaliseKey } from '../../lib/sheetImport'
import { ElysiaRegister } from './ElysiaRegister'
import toast from 'react-hot-toast'

/**
 * Editable grid for Elysia stock — the same click-a-cell-and-type flow the leads
 * table uses, so the warehouse can correct figures without the Stock In / Stock
 * Out dialogs or a CSV round-trip.
 *
 * The important difference from the leads grid: a quantity edit here also writes
 * a stockTransactions record. Stock movements are the one thing in this app with
 * a real audit trail, and an inline edit that silently changed a closing figure
 * from 12 to 2 would leave ten units unaccounted for with nothing to show who
 * did it or when. Every quantity change made here appears in the Transaction Log
 * exactly like a button-driven one, tagged so it is obvious where it came from.
 */

function computeStatus(closing: number, reorder: number): StockStatus {
  if (closing <= 0) return 'out_of_stock'
  if (closing <= reorder) return 'low_stock'
  return 'in_stock'
}

/** Fields that are safe to edit freely — no stock movement, no audit needed. */
type TextField = 'itemCode' | 'itemName' | 'color' | 'material' | 'location' | 'clientName'
/** Fields that change the stock position and therefore must be logged. */
type NumField = 'openingStock' | 'importedQty' | 'issuedQty' | 'outwardQty' | 'reorderLevel'

interface CellProps {
  value: string
  onSave: (v: string) => Promise<void>
  numeric?: boolean
  readOnly?: boolean
  className?: string
  align?: 'left' | 'right'
}

function Cell({ value, onSave, numeric, readOnly, className, align = 'left' }: CellProps) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value)
  const [saving, setSaving] = useState(false)
  const ref = useRef<HTMLInputElement>(null)

  useEffect(() => { setDraft(value) }, [value])
  useEffect(() => { if (editing) ref.current?.select() }, [editing])

  const commit = useCallback(async () => {
    if (draft === value) { setEditing(false); return }
    setSaving(true)
    try {
      await onSave(draft)
      setEditing(false)
    } catch (err) {
      // Put the old value back rather than leaving a number on screen that was
      // never actually saved.
      setDraft(value)
      setEditing(false)
      toast.error(describeFirestoreError(err, 'Could not save'))
    } finally {
      setSaving(false)
    }
  }, [draft, value, onSave])

  if (readOnly) {
    return <span className={cn('text-gray-400', className)}>{value || '—'}</span>
  }

  if (editing) {
    return (
      <input
        ref={ref}
        type={numeric ? 'number' : 'text'}
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={e => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') { setDraft(value); setEditing(false) }
        }}
        className={cn(
          'w-full bg-gray-700 border border-indigo-500 rounded px-1 py-0.5 text-xs text-white focus:outline-none min-w-0',
          align === 'right' && 'text-right',
        )}
      />
    )
  }

  return (
    <span
      onClick={() => setEditing(true)}
      title={value || 'Click to edit'}
      className={cn(
        'cursor-text hover:bg-gray-700/60 rounded px-1 py-0.5 transition-colors block truncate',
        align === 'right' && 'text-right',
        !value && 'text-gray-600 italic',
        className,
      )}
    >
      {saving ? <Loader2 className="w-3 h-3 animate-spin inline" /> : (value || '—')}
    </span>
  )
}

interface ViewProps {
  items: InventoryItem[]
  /** The FULL set of items for this line, unaffected by the Stock Table's own
   *  filter chips (Type/Color/Rack/Module) — `items` above is narrowed by
   *  those chips, which is right for what's ON SCREEN, but wrong for "which
   *  item can I record a movement for": a chip filter silently emptying the
   *  Daily Register's own item picker (see NewTransactionModal in
   *  ElysiaRegister.tsx) is a real bug, not a feature. Falls back to `items`
   *  when not supplied (keeps callers that don't have a broader set working).
   */
  allItems?: InventoryItem[]
  canEdit: boolean
  userId: string
  userName: string
}

interface NewItemRowProps extends ViewProps {
  /** Which line a newly-added item is tagged with — the sheet is shared across
   *  lines (see InventoryPage's SPREADSHEET_LINES), so this can't be a fixed
   *  'elysia' or new items added while viewing e.g. General would silently be
   *  filed under Elysia instead. */
  productLine: string
}

/**
 * The "Add new item…" row, the same shape the leads grid uses: a dashed line at
 * the top of the table that turns into inputs when clicked, so adding a product
 * happens where the products are rather than behind a button somewhere else.
 *
 * It refuses a name that already exists. This sheet currently carries "1 TOUCH
 * GREY" twice at different quantities because two routes into the catalogue
 * never checked, and nobody can tell which row is the real one. One typo here
 * is how that happens again.
 */
function NewItemRow({ items, canEdit, userId, userName, productLine }: NewItemRowProps) {
  const [active, setActive] = useState(false)
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [colour, setColour] = useState('')
  const [material, setMaterial] = useState('')
  const [rack, setRack] = useState('')
  const [opening, setOpening] = useState('')
  const [reorder, setReorder] = useState('')
  const [saving, setSaving] = useState(false)
  const nameRef = useRef<HTMLInputElement>(null)

  useEffect(() => { if (active) nameRef.current?.focus() }, [active])

  const reset = () => {
    setCode(''); setName(''); setColour(''); setMaterial('')
    setRack(''); setOpening(''); setReorder(''); setActive(false)
  }

  const save = async () => {
    const itemName = name.trim()
    if (!itemName) { toast.error('Item name is required'); nameRef.current?.focus(); return }

    const clash = items.find(i => normaliseKey(i.itemName) === normaliseKey(itemName))
    if (clash) {
      toast.error(`"${clash.itemName}" already exists with ${clash.closingStock} in stock — edit that row instead`)
      return
    }

    const open = Number(opening) || 0
    const reorderLevel = Number(reorder) || 0
    setSaving(true)
    try {
      await addDoc(collection(db, 'inventory'), {
        itemCode: code.trim() || itemName.toUpperCase().replace(/\s+/g, '-').slice(0, 24),
        itemName,
        category: 'OTHER',
        color: colour.trim(),
        material: material.trim(),
        location: rack.trim(),
        productLine,
        openingStock: open,
        importedQty: 0,
        issuedQty: 0,
        outwardQty: 0,
        closingStock: open,
        ledgerDate: todayKey(),
        reorderLevel,
        stockStatus: computeStatus(open, reorderLevel),
        createdBy: userId,
        createdByName: userName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
      toast.success(`"${itemName}" added`)
      reset()
      setActive(true) // stay open for the next one
    } catch (err) {
      toast.error(describeFirestoreError(err, 'Could not add the item'))
    } finally {
      setSaving(false)
    }
  }

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') save()
    if (e.key === 'Escape') reset()
  }

  if (!canEdit) return null

  if (!active) {
    return (
      <tr
        className="border-t border-dashed border-gray-800 hover:bg-gray-800/20 cursor-pointer transition-colors"
        onClick={() => setActive(true)}
      >
        <td colSpan={16} className="px-2 py-2.5 text-xs text-gray-600 hover:text-gray-400 transition-colors">
          <span className="flex items-center gap-1.5">
            <Plus className="w-3.5 h-3.5" /> Add new item…
          </span>
        </td>
      </tr>
    )
  }

  const input = 'w-full bg-gray-800 border border-gray-700 focus:border-gold-500 rounded px-2 py-1 text-xs text-gray-200 placeholder-gray-600 focus:outline-none'

  return (
    <tr className="border-t-2 border-gold-500/40 bg-gray-800/10">
      <td className="px-2 py-2 min-w-[150px]">
        <input value={code} onChange={e => setCode(e.target.value)} onKeyDown={onKey} placeholder="Code (optional)" className={input} />
      </td>
      {/* Date Added is stamped on save; Last In / Last Out once stock moves. */}
      <td className="px-2 py-2 text-xs text-gray-600 whitespace-nowrap">Today</td>
      <td className="px-2 py-2 text-xs text-gray-600">—</td>
      <td className="px-2 py-2 text-xs text-gray-600">—</td>
      <td className="px-2 py-2 min-w-[190px]">
        <input ref={nameRef} value={name} onChange={e => setName(e.target.value)} onKeyDown={onKey} placeholder="Item name *" className={input} />
      </td>
      <td className="px-2 py-2 min-w-[90px]">
        <input value={colour} onChange={e => setColour(e.target.value)} onKeyDown={onKey} placeholder="Colour" className={input} />
      </td>
      <td className="px-2 py-2 min-w-[100px]">
        <input value={material} onChange={e => setMaterial(e.target.value)} onKeyDown={onKey} placeholder="Material" className={input} />
      </td>
      <td className="px-2 py-2 min-w-[80px]">
        <input value={rack} onChange={e => setRack(e.target.value)} onKeyDown={onKey} placeholder="Rack 2" className={input} />
      </td>
      <td className="px-2 py-2 text-xs text-gray-600">—</td>
      <td className="px-2 py-2 w-20">
        <input type="number" min="0" value={opening} onChange={e => setOpening(e.target.value)} onKeyDown={onKey} placeholder="0" className={cn(input, 'text-right')} />
      </td>
      {/* Imported, Issued, Outward and Closing all start from the opening figure. */}
      <td className="px-2 py-2 text-xs text-gray-600 text-right">0</td>
      <td className="px-2 py-2 text-xs text-gray-600 text-right">0</td>
      <td className="px-2 py-2 text-xs text-gray-600 text-right">0</td>
      <td className="px-2 py-2 text-xs text-gray-400 text-right font-bold">{Number(opening) || 0}</td>
      <td className="px-2 py-2 w-20">
        <input type="number" min="0" value={reorder} onChange={e => setReorder(e.target.value)} onKeyDown={onKey} placeholder="0" className={cn(input, 'text-right')} />
      </td>
      <td className="px-2 py-2 whitespace-nowrap">
        <div className="flex items-center gap-1.5">
          <button
            onClick={save}
            disabled={saving}
            className="text-[11px] font-medium px-2 py-1 rounded-lg disabled:opacity-50"
            style={{ background: 'linear-gradient(135deg, #C9A840, #a07820)', color: '#0A0A0F' }}
          >
            {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Add'}
          </button>
          <button onClick={reset} className="text-[11px] text-gray-500 hover:text-gray-300">Cancel</button>
        </div>
      </td>
    </tr>
  )
}

/**
 * Opens as a daily register, because that is what the Elysia team was already
 * doing on paper — General, Vitrum, Curtains and Lights share this same view. The grid below is the same
 * sheet as before — kept, not replaced, since correcting a wrong figure is a
 * different job from recording the day's movements, and only this view can
 * do it.
 */
export function ElysiaSpreadsheet({ productLine, ...props }: NewItemRowProps) {
  const [view, setView] = useState<'register' | 'sheet'>('register')

  return (
    <div>
      <div className="px-4 py-2 border-b border-gray-800 flex items-center gap-2">
        {([
          { v: 'register', label: 'Daily Register', hint: "Today's entries" },
          { v: 'sheet', label: 'Edit Sheet', hint: 'Correct any figure' },
        ] as const).map(t => (
          <button
            key={t.v}
            onClick={() => setView(t.v)}
            title={t.hint}
            className={cn(
              'text-xs px-3 py-1.5 rounded-lg font-medium transition-colors border',
              view === t.v
                ? 'border-gold-500 text-gold-400 bg-gold-500/10'
                : 'border-gray-800 text-gray-200 hover:border-gray-600 hover:text-white',
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      {view === 'register' ? <ElysiaRegister {...props} /> : <SheetGrid {...props} productLine={productLine} />}
    </div>
  )
}

function SheetGrid({
  items, canEdit, userId, userName, productLine,
}: NewItemRowProps) {
  /** Plain field edit — no stock movement, so no transaction record. */
  const saveText = async (item: InventoryItem, field: TextField, value: string) => {
    await runTransaction(db, async tx => {
      tx.update(doc(db, 'inventory', item.id), {
        [field]: value.trim(),
        updatedAt: serverTimestamp(),
      })
    })
  }

  /**
   * Quantity edit. Recomputes closing and status from the stored row inside a
   * transaction (not from the copy on screen, which may be stale if someone else
   * just edited it), and writes a matching stockTransactions entry so the change
   * is visible in the Transaction Log.
   */
  const saveNumber = async (item: InventoryItem, field: NumField, raw: string) => {
    const next = Number(raw)
    if (!Number.isFinite(next) || next < 0) {
      throw new Error('Enter a whole number of 0 or more')
    }

    await runTransaction(db, async tx => {
      const ref = doc(db, 'inventory', item.id)
      const snap = await tx.get(ref)
      if (!snap.exists()) throw new Error('This item no longer exists')
      const cur = snap.data() as InventoryItem
      // Daily register: roll to today's Opening/Imported/Issued/Outward
      // before applying this edit, same as Stock In/Out and Daily Register —
      // a no-op if this row has already been touched today.
      const rolled = { ...cur, ...rollLedgerForToday(cur) }

      const opening  = field === 'openingStock' ? next : rolled.openingStock
      const imported = field === 'importedQty'  ? next : rolled.importedQty
      const issued   = field === 'issuedQty'    ? next : rolled.issuedQty
      const outward  = field === 'outwardQty'   ? next : (rolled.outwardQty ?? 0)
      const reorder  = field === 'reorderLevel' ? next : rolled.reorderLevel
      const closing  = closingOf({ openingStock: opening, importedQty: imported, issuedQty: issued, outwardQty: outward })

      // Same direction rule as the stockTransactions row written below.
      const prev = field === 'openingStock' ? rolled.openingStock
        : field === 'importedQty' ? rolled.importedQty
        : field === 'issuedQty' ? rolled.issuedQty
        : field === 'outwardQty' ? (rolled.outwardQty ?? 0) : next
      const moved = next - prev
      const leavingField = field === 'issuedQty' || field === 'outwardQty'
      const stamp = field === 'reorderLevel' || moved === 0 ? {}
        : movementStamp((leavingField ? moved > 0 : moved < 0) ? 'issue' : 'import', serverTimestamp())

      tx.update(ref, {
        openingStock: opening,
        importedQty: imported,
        issuedQty: issued,
        outwardQty: outward,
        reorderLevel: reorder,
        closingStock: closing,
        ledgerDate: rolled.ledgerDate,
        stockStatus: computeStatus(closing, reorder),
        ...stamp,
        updatedAt: serverTimestamp(),
      })

      // Reorder level is a threshold, not stock, so it moves nothing and needs
      // no transaction. The other four change the stock position.
      if (field !== 'reorderLevel') {
        const before = field === 'openingStock' ? rolled.openingStock
          : field === 'importedQty' ? rolled.importedQty
          : field === 'issuedQty' ? rolled.issuedQty : (rolled.outwardQty ?? 0)
        const delta = next - before
        if (delta !== 0) {
          // Outward is stock leaving for a client, so the log names who it went
          // to — a bare "issue" row would say nothing about where it went.
          const leaving = field === 'issuedQty' || field === 'outwardQty'
          const client = cur.clientName?.trim()
          const txRef = doc(collection(db, 'stockTransactions'))
          tx.set(txRef, {
            itemId: item.id,
            itemCode: cur.itemCode,
            itemName: cur.itemName,
            // An increase in issued/outward reduces stock; everything else adds to it.
            type: (leaving ? delta > 0 : delta < 0) ? 'issue' : 'import',
            quantity: Math.abs(delta),
            note: field === 'outwardQty'
              ? `Spreadsheet edit — outward ${before} → ${next}${client ? ` (client: ${client})` : ''}`
              : `Spreadsheet edit — ${field} ${before} → ${next}`,
            recordedBy: userId,
            recordedByName: userName,
            createdAt: serverTimestamp(),
          })
        }
      }
    })
  }

  /**
   * Closing is a derived figure, so it cannot simply be written — it would drift
   * away from the columns it is the sum of. Typing one instead back-solves the
   * opening stock that makes the sum come out right, which keeps imported,
   * issued and outward intact and the row still adding up.
   */
  const saveClosing = async (item: InventoryItem, raw: string) => {
    const target = Number(raw)
    if (!Number.isFinite(target) || target < 0) {
      throw new Error('Enter a whole number of 0 or more')
    }

    await runTransaction(db, async tx => {
      const ref = doc(db, 'inventory', item.id)
      const snap = await tx.get(ref)
      if (!snap.exists()) throw new Error('This item no longer exists')
      const cur = snap.data() as InventoryItem
      const rolled = { ...cur, ...rollLedgerForToday(cur) }

      const movements = rolled.importedQty - rolled.issuedQty - (rolled.outwardQty ?? 0)
      const opening = target - movements
      if (opening < 0) {
        throw new Error(
          `Can't reach a closing of ${target} — ${rolled.importedQty} imported today already exceeds it. Correct Imported first.`,
        )
      }

      const delta = target - rolled.closingStock
      tx.update(ref, {
        openingStock: opening,
        closingStock: target,
        ledgerDate: rolled.ledgerDate,
        stockStatus: computeStatus(target, rolled.reorderLevel),
        ...(delta !== 0 ? movementStamp(delta > 0 ? 'import' : 'issue', serverTimestamp()) : {}),
        updatedAt: serverTimestamp(),
      })

      if (delta !== 0) {
        const txRef = doc(collection(db, 'stockTransactions'))
        tx.set(txRef, {
          itemId: item.id,
          itemCode: cur.itemCode,
          itemName: cur.itemName,
          type: delta > 0 ? 'import' : 'issue',
          quantity: Math.abs(delta),
          note: `Spreadsheet edit — closing ${rolled.closingStock} → ${target} (opening adjusted to ${opening})`,
          recordedBy: userId,
          recordedByName: userName,
          createdAt: serverTimestamp(),
        })
      }
    })
  }

  // No early return on an empty list any more: the table itself carries the
  // "Add new item…" row, and a filter matching nothing is exactly when someone
  // is most likely to be adding the thing that is missing.

  const headers = ['Code', ...STOCK_DATE_HEADERS, 'Item Name', 'Colour', 'Material', 'Rack', 'Client',
                   'Opening', 'Imported', 'Issued', 'Outward', 'Closing', 'Reorder', 'Status']

  return (
    <div>
      <div className="px-4 py-2.5 text-[11px] text-gray-500 border-b border-gray-800">
        {canEdit
          ? 'Click any cell to edit — every column, Closing included. Opening is today\'s starting stock; Imported/Issued/Outward reset to 0 each new day and only show today\'s movement. Outward is stock leaving the warehouse for the client named on the row, and every quantity change is written to the Transaction Log.'
          : 'Read-only — your role cannot edit stock.'}
      </div>

      {/* Scrolls inside its own box so the horizontal bar stays on screen. */}
      <div className="overflow-auto table-scroll max-h-[calc(100vh-26rem)] min-h-[18rem]">
        <table className="w-full text-sm">
          <thead className="sticky top-0 z-10" style={{ background: 'var(--app-bg)' }}>
            <tr className="border-b border-gray-800">
              {headers.map(h => (
                <th key={h} className="text-left text-xs font-medium text-gray-500 uppercase tracking-wider px-2 py-3 whitespace-nowrap">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800">
            <NewItemRow items={items} canEdit={canEdit} userId={userId} userName={userName} productLine={productLine} />
            {items.length === 0 && (
              <tr><td colSpan={16} className="px-4 py-8 text-center text-sm text-gray-600">No items match the filters above.</td></tr>
            )}
            {items.map(item => {
              const closing = item.closingStock
              const statusColor =
                closing <= 0 ? 'text-red-400'
                : closing <= item.reorderLevel ? 'text-yellow-400'
                : 'text-green-400'
              const statusLabel =
                closing <= 0 ? 'Out of stock'
                : closing <= item.reorderLevel ? 'Low stock' : 'In stock'

              return (
                <tr key={item.id} className="hover:bg-gray-800/30">
                  <td className="px-2 py-2 min-w-[150px]">
                    <Cell value={item.itemCode} readOnly={!canEdit}
                      onSave={v => saveText(item, 'itemCode', v)}
                      className="font-mono text-[11px] text-gray-100" />
                  </td>
                  {stockDatesOf(item).map((d, k) => (
                    <td key={STOCK_DATE_HEADERS[k]} className={cn('px-2 py-2 text-xs whitespace-nowrap', k === 0 ? 'text-gray-300' : k === 1 ? 'text-green-400' : 'text-red-400')}>{d || '—'}</td>
                  ))}

                  <td className="px-2 py-2 min-w-[190px]">
                    <Cell value={item.itemName} readOnly={!canEdit}
                      onSave={v => saveText(item, 'itemName', v)}
                      className="text-xs font-medium text-gray-200" />
                  </td>
                  <td className="px-2 py-2 min-w-[90px]">
                    <Cell value={item.color ?? ''} readOnly={!canEdit}
                      onSave={v => saveText(item, 'color', v)} className="text-xs" />
                  </td>
                  <td className="px-2 py-2 min-w-[100px]">
                    <Cell value={item.material ?? ''} readOnly={!canEdit}
                      onSave={v => saveText(item, 'material', v)} className="text-xs" />
                  </td>
                  <td className="px-2 py-2 min-w-[80px]">
                    <Cell value={item.location ?? ''} readOnly={!canEdit}
                      onSave={v => saveText(item, 'location', v)} className="text-xs" />
                  </td>
                  <td className="px-2 py-2 min-w-[140px]">
                    <Cell value={item.clientName ?? ''} readOnly={!canEdit}
                      onSave={v => saveText(item, 'clientName', v)} className="text-xs text-gray-300" />
                  </td>

                  <td className="px-2 py-2 w-20">
                    <Cell value={String(item.openingStock)} numeric align="right" readOnly={!canEdit}
                      onSave={v => saveNumber(item, 'openingStock', v)} className="text-xs text-gray-300" />
                  </td>
                  <td className="px-2 py-2 w-20">
                    <Cell value={String(item.importedQty)} numeric align="right" readOnly={!canEdit}
                      onSave={v => saveNumber(item, 'importedQty', v)} className="text-xs text-green-400" />
                  </td>
                  <td className="px-2 py-2 w-20">
                    <Cell value={String(item.issuedQty)} numeric align="right" readOnly={!canEdit}
                      onSave={v => saveNumber(item, 'issuedQty', v)} className="text-xs text-red-400" />
                  </td>

                  <td className="px-2 py-2 w-20">
                    <Cell value={String(item.outwardQty ?? 0)} numeric align="right" readOnly={!canEdit}
                      onSave={v => saveNumber(item, 'outwardQty', v)} className="text-xs text-orange-400" />
                  </td>

                  {/* Editable, but back-solved through opening stock so the row
                      keeps adding up — see saveClosing. */}
                  <td className="px-2 py-2 w-20">
                    <Cell value={String(closing)} numeric align="right" readOnly={!canEdit}
                      onSave={v => saveClosing(item, v)}
                      className={cn('text-xs font-bold tabular-nums', statusColor)} />
                  </td>

                  <td className="px-2 py-2 w-20">
                    <Cell value={String(item.reorderLevel)} numeric align="right" readOnly={!canEdit}
                      onSave={v => saveNumber(item, 'reorderLevel', v)} className="text-xs text-gray-400" />
                  </td>

                  <td className="px-2 py-2 whitespace-nowrap">
                    <span className={cn('text-xs font-medium', statusColor)}>{statusLabel}</span>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div className="px-4 py-2 text-[11px] text-gray-600 border-t border-gray-800">
        {items.length} item{items.length === 1 ? '' : 's'} · Closing = Opening + Imported − Issued − Outward (today's figures)
      </div>
    </div>
  )
}
