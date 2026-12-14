import { useState, useEffect, useMemo, useRef } from 'react'
import { trashItem } from '../../lib/trash'
import { useParams } from 'react-router-dom'
import {
  Package, Plus,
  Search, ArrowDownCircle, ArrowUpCircle, PackagePlus, History, X, Download, Upload, FileSpreadsheet, Trash2, Pencil, ScanLine, Calculator,
} from 'lucide-react'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { Badge } from '../../components/ui/Badge'
import { useAuth } from '../../contexts/AuthContext'
import {
  db, collection, query, orderBy, onSnapshot, addDoc, updateDoc, doc, deleteDoc,
  serverTimestamp, limit, runTransaction, getDoc, setDoc,
} from '../../lib/firebase'
import type { InventoryItem, StockTransaction, StockStatus } from '../../types'
import { ElysiaSpreadsheet } from './ElysiaSpreadsheet'
import { ElysiaStockReport } from './ElysiaStockReport'
import { ElysiaSoTable } from './ElysiaSoTable'
import { closingOf, rollLedgerForToday, txnKindOf, isOutwardKind, TXN_LABEL, type TxnKind, movementStamp, STOCK_DATE_HEADERS, stockDatesOf } from '../../lib/stock'
import { parseCsv } from '../../lib/csv'
import { SheetImportModal } from './SheetImportModal'
import { ScannerModal } from './ScannerModal'
import { STOCK_FROM_CSV } from './elysiaStockSeed'
import { CurtainDispatchModal } from './CurtainDispatchModal'
import toast from 'react-hot-toast'
import { cn } from '../../lib/utils'
import { describeFirestoreError } from '../../lib/errorMessage'

const STATIC_CATEGORIES = ['ALL']

const STATUS_CONFIG: Record<StockStatus, { label: string; color: string; bg: string; dot: string }> = {
  in_stock:     { label: 'In Stock',     color: 'text-green-400',  bg: 'bg-green-900/30',  dot: 'bg-green-400' },
  low_stock:    { label: 'Low Stock',    color: 'text-yellow-400', bg: 'bg-yellow-900/30', dot: 'bg-yellow-400' },
  out_of_stock: { label: 'Out of Stock', color: 'text-red-400',    bg: 'bg-red-900/30',    dot: 'bg-red-400' },
}

function computeStatus(closing: number, reorder: number): StockStatus {
  if (closing <= 0) return 'out_of_stock'
  if (closing <= reorder) return 'low_stock'
  return 'in_stock'
}

// Known color names, longest/most-specific phrases first so e.g. "Rose Gold" wins over "Gold"
const KNOWN_COLORS = [
  'Champagne Gold', 'Rose Gold', 'Matt Black', 'Matt White', 'Pearl White',
  'Sandstone Beige', 'Antique Brass', 'Brushed Steel', 'Gun Metal',
  'White', 'Black', 'Silver', 'Gold', 'Ivory', 'Beige', 'Bronze', 'Brown',
  'Grey', 'Gray', 'Champagne', 'Graphite', 'Charcoal', 'Sandstone', 'Wine',
  'Blue', 'Red', 'Green', 'Copper', 'Brass', 'Cream', 'Pearl', 'Matt', 'Glossy',
]

// Vitrum two-tone finish codes, e.g. "B/G" = Black/Gold, "W/S" = White/Silver
const FINISH_CODE_MAP: Record<string, string> = { B: 'Black', W: 'White', G: 'Gold', S: 'Silver' }
const FINISH_CODE_RE = /\b([BWGS])\s*\/\s*([BWGS])\b/i
const COMBO_COLOR_RE = /\b(white|black|silver|gold|grey|gray)\s*\/\s*(white|black|silver|gold|grey|gray)\b/i

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()

function extractColor(text: string): string | null {
  const combo = text.match(COMBO_COLOR_RE)
  if (combo) return `${cap(combo[1])} / ${cap(combo[2])}`

  const code = text.match(FINISH_CODE_RE)
  if (code) {
    const a = FINISH_CODE_MAP[code[1].toUpperCase()]
    const b = FINISH_CODE_MAP[code[2].toUpperCase()]
    if (a && b) return `${a} / ${b}`
  }

  const lower = text.toLowerCase()
  for (const c of KNOWN_COLORS) {
    if (lower.includes(c.toLowerCase())) return c
  }
  return null
}

// Normalizes stored color values to a consistent casing so e.g. "ROSE GOLD" and "Rose Gold"
// (both entered for the same color at different times) collapse into a single filter option.
function normalizeColorValue(raw: string): string {
  const trimmed = raw.trim()
  const known = KNOWN_COLORS.find(c => c.toLowerCase() === trimmed.toLowerCase())
  return known ?? trimmed
}

function getItemColor(item: InventoryItem): string | null {
  if (item.color) return normalizeColorValue(item.color)
  return extractColor(item.itemName) || extractColor(item.itemCode)
}

function getItemType(item: InventoryItem): 'Switch' | 'Socket' {
  return item.category?.toUpperCase() === 'SOCKET' ? 'Socket' : 'Switch'
}

// Collapses inconsistent spacing in stored switch module codes, e.g. "4 T" and "4T", so they
// don't appear as separate filter options.
function normalizeModuleValue(raw: string): string {
  return raw.trim().replace(/(\d)\s+T\b/gi, '$1T')
}

// Switch items store their module directly as category. Socket items all share category "SOCKET",
// so the specific module (Single Socket USB C, etc) is recovered from the item name prefix instead.
function getItemModule(item: InventoryItem): string {
  if (getItemType(item) === 'Switch') return normalizeModuleValue(item.category)
  return ELYSIA_SOCKET_MODULES.find(m => item.itemName.toUpperCase().startsWith(m.toUpperCase())) ?? ''
}

function extractRackNumber(location: string | undefined): string {
  return location?.match(/\d+/)?.[0] ?? ''
}

function formatRack(value: string): string {
  const n = value.trim()
  return n ? `Rack ${n}` : ''
}

// ─── CSV Import/Export ──────────────────────────────────────────────────────────

const CSV_INPUT_HEADERS_BASE = ['Item Code', 'Category', 'Item Name', 'Rack', 'Opening Stock', 'Imported Qty', 'Issued Qty', 'Reorder Level']

/** Export only: the Date Added / Last In / Last Out columns go right before Item Name.
 *  (Import ignores them — it looks columns up by name.) */
function withDatesBeforeName(headers: string[], dates: string[]): string[] {
  const at = headers.indexOf('Item Name')
  return at === -1 ? [...dates, ...headers] : [...headers.slice(0, at), ...dates, ...headers.slice(at)]
}

function getCsvHeaders(line?: string): string[] {
  return line === 'elysia'
    ? ['Product', 'Module', 'Material', 'Color', 'Rack', 'Opening Stock']
    : CSV_INPUT_HEADERS_BASE
}

// Recount/data-entry template. Elysia mirrors the simplified Add Item form (Product/Module/Material/
// Color/Rack/Opening Stock) — Item Code and Item Name are derived on import, same as manual entry.
function getRecountHeaders(line?: string): string[] {
  return line === 'elysia'
    ? ['Product', 'Module', 'Material', 'Color', 'Rack', 'Opening Stock']
    : ['Item Code', 'Category', 'Item Name', 'Rack', 'Counted Stock', 'Reorder Level']
}

function csvEscape(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

function buildCsv(rows: string[][]): string {
  return rows.map(r => r.map(csvEscape).join(',')).join('\r\n')
}

function downloadCsv(filename: string, csv: string) {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

// ─── Add Item Modal ────────────────────────────────────────────────────────────

const CATEGORIES_BY_LINE: Record<string, string[]> = {
  elysia:    ['1T', '2T', '3T', '4T', 'D/T Knob', '4T LCD', '6T', '8T', 'Multifunctional Switch', 'SOCKET', 'OTHER'],
  vitrum:    ['1M', '2M', '3M', '4M', '6M', '7M', '8M', '10M', 'CITRUM', 'OTHER'],
  ariss:     ['1M', '2M', '3M', '4M', '6M', '7M', '8M', '10M', 'CITRUM', 'OTHER'],
  curtains:  ['Motor', 'Remote', 'Carriers', 'Drive Pulley', 'Hook', 'Runners', 'Roller', 'Track', 'AM 35', 'Clamp', 'Bracket', 'OTHER'],
  general:   ['Sensor', 'HUB', 'CAMERA', 'NETWORKING', 'BACKBOX', 'SOCKET', 'OTHER'],
  lights:    ['COB Light', 'Panel Light', 'Strip Light', 'Downlight', 'Spotlight', 'Track Light', 'Color Changing Light', 'Driver', 'Controller', 'OTHER'],
}

/** Lines with a hand-recounted stock sheet, so the Spreadsheet tab makes
 *  sense — see the tab-list comment further down for why the others don't. */
const SPREADSHEET_LINES = ['elysia', 'general', 'vitrum', 'ariss', 'curtains', 'lights']

const ELYSIA_MATERIALS = ['Skin', 'Aluminium', 'PC']
const ELYSIA_COLORS = ['Grey', 'Black', 'White', 'Blue', 'Red', 'Gold', 'Silver', 'Brown', 'Orange', 'Rose Gold']
const ELYSIA_SWITCH_MODULES = ['1T', '2T', '3T', '4T', 'D/T Knob', 'Music Knob', '4T LCD', '6T', '8T', 'Multifunctional Switch', 'Multifunctional Type-C', '4T Socket', '4T Touch']
// Knob is its own Product option (alongside Switch/Socket) so a knob item
// doesn't have to be found buried inside the Switch module list — kept as
// its own short list rather than removing D/T Knob / Music Knob from
// ELYSIA_SWITCH_MODULES above, so Switch's existing module dropdown is
// unchanged for anyone still used to picking a knob that way.
const ELYSIA_KNOB_MODULES = ['D/T Knob', 'Music Knob', '4T Touch']

const VITRUM_MODULES = ['1M', '2M', '3M', '4M', '6M', '7M', '8M', '10M', 'CITRUM', 'OTHER']
const VITRUM_TOUCH_OPTIONS = ['1T', '2T', '3T', '4T', '5T', '6T', '7T', '8T', '10T']
const VITRUM_CONNECTIVITY = ['WiFi', 'Zigbee']
const VITRUM_FINISHES = ['Black / Black', 'Black / Gold', 'Black / Silver', 'White / Gold', 'White / Silver', 'Silver / White']

function moduleToTouchLabel(module: string): string {
  if (module === 'CITRUM' || module === 'OTHER') return module === 'CITRUM' ? 'CITRUM' : ''
  const m = module.match(/^(\d+)M$/)
  return m ? `${m[1]} TOUCH` : module
}

interface VitrumFeatures {
  fanDimmer: 0 | 1 | 2
  lightDimmer: boolean
  socket: 0 | 1 | 2
  usbC: boolean
  curtain: boolean
}

function vitrumFeatureWords(f: VitrumFeatures): string[] {
  const words: string[] = []
  if (f.fanDimmer > 0) words.push(f.fanDimmer === 2 ? '2 FAN DIMMER' : 'FAN DIMMER')
  if (f.lightDimmer) words.push('LIGHT DIMMER')
  if (f.socket > 0) words.push(f.socket === 2 ? '2 SOCKET' : 'SOCKET')
  if (f.usbC) words.push('USB C')
  if (f.curtain) words.push('CURTAIN')
  return words
}

function vitrumFeatureAbbrevs(f: VitrumFeatures): string[] {
  const codes: string[] = []
  if (f.fanDimmer > 0) codes.push(f.fanDimmer === 2 ? '2FD' : 'FD')
  if (f.lightDimmer) codes.push('LD')
  if (f.socket > 0) codes.push(f.socket === 2 ? '2SKT' : 'SKT')
  if (f.usbC) codes.push('USB-C')
  if (f.curtain) codes.push('CURTAIN')
  return codes
}

// WiFi/Zigbee is always the last token — source data had it inconsistently at the start or end.
// Touch is a separate explicit selection; falls back to deriving from Module (e.g. CITRUM) if left blank.
function buildVitrumItemName(module: string, touch: string, features: VitrumFeatures, connectivity: string, color: string): string {
  const touchLabel = touch ? `${touch.replace(/[^0-9]/g, '')} TOUCH` : moduleToTouchLabel(module)
  const parts = [touchLabel, ...vitrumFeatureWords(features)]
  if (color) parts.push(color)
  if (connectivity) parts.push(connectivity.toUpperCase())
  return parts.filter(Boolean).join(' + ')
}

function buildVitrumItemCode(module: string, features: VitrumFeatures, connectivity: string, color: string): string {
  const finishAbbrev = color ? color.split('/').map(c => c.trim()[0]?.toUpperCase() ?? '').join('/') : ''
  const connAbbrev = connectivity === 'Zigbee' ? 'ZIG' : connectivity === 'WiFi' ? 'WI' : ''
  const parts = [module, ...vitrumFeatureAbbrevs(features), finishAbbrev, connAbbrev]
  return parts.filter(Boolean).join('-')
}
const ELYSIA_SOCKET_MODULES = ['Single Socket USB C', 'Single Socket 5Pin', 'Single Socket 3Pin', 'Double Socket USB C', 'Double Socket 5Pin', 'Apple Wire Socket']

function buildElysiaItemName(product: 'switch' | 'socket' | 'knob', module: string, color: string): string {
  const c = color.trim()
  if (product === 'socket') return `${module.toUpperCase()} ${c}`.trim()
  if (module === '4T LCD') return `4 TOUCH LCD ${c}`.trim()
  if (/^\d+T$/.test(module)) {
    const n = module.replace(/[^0-9]/g, '')
    return `${n} TOUCH ${c}`.trim()
  }
  // Non-numeric special modules (D/T Knob, Multifunctional Switch, etc.)
  return `${module.toUpperCase()} ${c}`.trim()
}

function buildElysiaItemCode(module: string, color: string, material: string): string {
  const mod = module.trim().toUpperCase()
  return [mod, color.trim().toUpperCase(), material.trim().toUpperCase()].filter(Boolean).join('-')
}

// Merges a quantity into an already-existing item as a Stock In, instead of creating a duplicate —
// same accounting as the Stock In button: importedQty/closingStock update + a stockTransactions record.
async function mergeAsStockIn(existingId: string, quantity: number, itemCode: string, itemName: string, userId: string, userName: string) {
  await runTransaction(db, async (tx) => {
    const itemRef = doc(db, 'inventory', existingId)
    const snap = await tx.get(itemRef)
    if (!snap.exists()) throw new Error('Item not found')
    const data = snap.data() as InventoryItem
    const newImported = data.importedQty + quantity
    const newClosing = closingOf({ ...data, importedQty: newImported })
    tx.update(itemRef, {
      importedQty: newImported,
      closingStock: newClosing,
      stockStatus: computeStatus(newClosing, data.reorderLevel),
      ...movementStamp('import', serverTimestamp()),
      updatedAt: serverTimestamp(),
    })
    const txRef = doc(collection(db, 'stockTransactions'))
    tx.set(txRef, {
      itemId: existingId,
      itemCode,
      itemName,
      type: 'import',
      quantity,
      note: 'Added via Add Item — existing item detected',
      recordedBy: userId,
      recordedByName: userName,
      createdAt: serverTimestamp(),
    })
  })
}

interface AddItemModalProps {
  onClose: () => void
  userId: string
  userName: string
  line?: string
  items: InventoryItem[]
}

function AddItemModal({ onClose, userId, userName, line, items }: AddItemModalProps) {
  const fixedLine = line === 'elysia' || line === 'vitrum' ? line : null
  const isCurtains = line === 'curtains'
  const isElysia = fixedLine === 'elysia'
  const isVitrum = fixedLine === 'vitrum'

  const defaultProductLine = fixedLine ?? (isCurtains ? 'curtains' : line === 'ariss' ? 'ariss' : 'vitrum')

  // Generic form (unscoped "All" view only now)
  const [form, setForm] = useState({
    itemCode: '', itemName: '', category: CATEGORIES_BY_LINE[defaultProductLine]?.[0] ?? 'OTHER', location: '',
    openingStock: '', reorderLevel: '', productLine: defaultProductLine,
  })

  // Simplified Elysia form: Product (Switch/Socket/Knob) + Module + Material + Color + Rack + Opening Stock —
  // Item Code/Name are derived; Reorder Level is set later via Stock In/Out.
  const [elysiaForm, setElysiaForm] = useState({
    product: 'switch' as 'switch' | 'socket' | 'knob',
    module: ELYSIA_SWITCH_MODULES[0],
    material: '',
    color: '',
    rack: '',
    openingStock: '',
  })

  // Simplified Vitrum form: Module + Touch + Connectivity + Features + Color + Rack + Opening Stock —
  // Item Code/Name are derived the same way Elysia's are.
  const [vitrumForm, setVitrumForm] = useState({
    module: VITRUM_MODULES[0],
    touch: '',
    connectivity: VITRUM_CONNECTIVITY[0],
    features: { fanDimmer: 0, lightDimmer: false, socket: 0, usbC: false, curtain: false } as VitrumFeatures,
    color: '',
    rack: '',
    openingStock: '',
  })

  const [saving, setSaving] = useState(false)
  const set = (k: string, v: string) => setForm(f => ({ ...f, [k]: v }))
  const categories = CATEGORIES_BY_LINE[form.productLine] ?? CATEGORIES_BY_LINE.vitrum

  const setElysiaProduct = (product: 'switch' | 'socket' | 'knob') => {
    setElysiaForm(f => ({
      ...f, product,
      module: product === 'switch' ? ELYSIA_SWITCH_MODULES[0] : product === 'knob' ? ELYSIA_KNOB_MODULES[0] : ELYSIA_SOCKET_MODULES[0],
    }))
  }

  const handleSubmitVitrum = async (e: React.FormEvent) => {
    e.preventDefault()
    const { module, touch, connectivity, features, color, rack, openingStock } = vitrumForm
    if (!color.trim()) {
      toast.error('Color is required')
      return
    }
    const opening = Number(openingStock) || 0
    const itemCode = buildVitrumItemCode(module, features, connectivity, color)
    const itemName = buildVitrumItemName(module, touch, features, connectivity, color)
    const existing = items.find(it => it.itemCode === itemCode && (it.productLine ?? 'elysia') === 'vitrum')

    if (existing) {
      if (opening <= 0) { toast.error('Enter a quantity to stock in'); return }
      const confirmed = window.confirm(
        `"${itemName}" already exists (current stock: ${existing.closingStock}). Add ${opening} units as Stock In instead of creating a duplicate?`
      )
      if (!confirmed) return
      setSaving(true)
      try {
        await mergeAsStockIn(existing.id, opening, itemCode, itemName, userId, userName)
        toast.success(`+${opening} added to existing item`)
        onClose()
      } catch {
        toast.error('Failed to update stock')
      } finally {
        setSaving(false)
      }
      return
    }

    setSaving(true)
    try {
      await addDoc(collection(db, 'inventory'), {
        itemCode, category: module, itemName,
        location: formatRack(rack),
        color: color.trim(), productLine: 'vitrum',
        openingStock: opening,
        importedQty: 0,
        issuedQty: 0,
        closingStock: opening,
        reorderLevel: 0,
        stockStatus: computeStatus(opening, 0),
        createdBy: userId,
        createdByName: userName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
      toast.success('Item added')
      onClose()
    } catch {
      toast.error('Failed to add item')
    } finally {
      setSaving(false)
    }
  }

  const handleSubmitElysia = async (e: React.FormEvent) => {
    e.preventDefault()
    const { product, module, material, color, rack, openingStock } = elysiaForm
    if (!color.trim()) {
      toast.error('Color is required')
      return
    }
    const opening = Number(openingStock) || 0
    const itemCode = buildElysiaItemCode(module, color, material)
    const itemName = buildElysiaItemName(product, module, color)
    const existing = items.find(it => it.itemCode === itemCode && (it.productLine ?? 'elysia') === 'elysia')

    if (existing) {
      if (opening <= 0) { toast.error('Enter a quantity to stock in'); return }
      const confirmed = window.confirm(
        `"${itemName}" already exists (current stock: ${existing.closingStock}). Add ${opening} units as Stock In instead of creating a duplicate?`
      )
      if (!confirmed) return
      setSaving(true)
      try {
        await mergeAsStockIn(existing.id, opening, itemCode, itemName, userId, userName)
        toast.success(`+${opening} added to existing item`)
        onClose()
      } catch {
        toast.error('Failed to update stock')
      } finally {
        setSaving(false)
      }
      return
    }

    setSaving(true)
    try {
      await addDoc(collection(db, 'inventory'), {
        itemCode, category: product === 'socket' ? 'SOCKET' : module, itemName,
        location: formatRack(rack),
        material, color: color.trim(), productLine: 'elysia',
        openingStock: opening,
        importedQty: 0,
        issuedQty: 0,
        closingStock: opening,
        reorderLevel: 0,
        stockStatus: computeStatus(opening, 0),
        createdBy: userId,
        createdByName: userName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
      toast.success('Item added')
      onClose()
    } catch {
      toast.error('Failed to add item')
    } finally {
      setSaving(false)
    }
  }

  const handleSubmitGeneric = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!form.itemCode.trim() || !form.itemName.trim()) {
      toast.error('Item code and name are required')
      return
    }
    setSaving(true)
    try {
      const opening = Number(form.openingStock) || 0
      const reorder = Number(form.reorderLevel) || 0
      const closing = opening
      await addDoc(collection(db, 'inventory'), {
        itemCode: form.itemCode.trim().toUpperCase(),
        category: form.category,
        itemName: form.itemName.trim(),
        location: formatRack(form.location),
        productLine: form.productLine,
        openingStock: opening,
        importedQty: 0,
        issuedQty: 0,
        closingStock: closing,
        reorderLevel: reorder,
        stockStatus: computeStatus(closing, reorder),
        createdBy: userId,
        createdByName: userName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
      toast.success('Item added')
      onClose()
    } catch {
      toast.error('Failed to add item')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
      <div className="glass-card w-full max-w-md rounded-2xl p-6 space-y-5 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-100">Add Inventory Item</h2>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300"><X className="w-5 h-5" /></button>
        </div>

        {isElysia ? (
          <form onSubmit={handleSubmitElysia} className="space-y-4">
            <div>
              <label className="form-label">Product</label>
              <div className="grid grid-cols-3 gap-2">
                {(['switch', 'socket', 'knob'] as const).map(p => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setElysiaProduct(p)}
                    className={cn(
                      'text-sm px-3 py-2 rounded-lg font-medium border capitalize transition-colors',
                      elysiaForm.product === p
                        ? 'border-pink-500 text-pink-400 bg-pink-900/20'
                        : 'border-gray-700 text-gray-400 hover:border-gray-600'
                    )}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="form-label">Module</label>
                <select
                  className="form-input"
                  value={elysiaForm.module}
                  onChange={e => setElysiaForm(f => ({ ...f, module: e.target.value }))}
                >
                  {(elysiaForm.product === 'switch' ? ELYSIA_SWITCH_MODULES : elysiaForm.product === 'knob' ? ELYSIA_KNOB_MODULES : ELYSIA_SOCKET_MODULES).map(m => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="form-label">Material</label>
                <select
                  className="form-input"
                  value={elysiaForm.material}
                  onChange={e => setElysiaForm(f => ({ ...f, material: e.target.value }))}
                >
                  <option value="">—</option>
                  {ELYSIA_MATERIALS.map(m => <option key={m}>{m}</option>)}
                </select>
              </div>
            </div>
            <div>
              <label className="form-label">Color *</label>
              <select
                className="form-input"
                value={elysiaForm.color}
                onChange={e => setElysiaForm(f => ({ ...f, color: e.target.value }))}
              >
                <option value="">—</option>
                {ELYSIA_COLORS.map(c => <option key={c}>{c}</option>)}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="form-label">Rack</label>
                <input
                  className="form-input"
                  type="number"
                  min="0"
                  placeholder="e.g. 2"
                  value={elysiaForm.rack}
                  onChange={e => setElysiaForm(f => ({ ...f, rack: e.target.value }))}
                />
              </div>
              <div>
                <label className="form-label">Opening Stock</label>
                <input
                  className="form-input"
                  type="number"
                  min="0"
                  placeholder="0"
                  value={elysiaForm.openingStock}
                  onChange={e => setElysiaForm(f => ({ ...f, openingStock: e.target.value }))}
                />
              </div>
            </div>
            <div className="flex gap-3 pt-1">
              <Button type="button" variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
              <Button type="submit" variant="primary" className="flex-1" loading={saving}>Add Item</Button>
            </div>
          </form>
        ) : isVitrum ? (
          <form onSubmit={handleSubmitVitrum} className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="form-label">Module</label>
                <select
                  className="form-input"
                  value={vitrumForm.module}
                  onChange={e => setVitrumForm(f => ({ ...f, module: e.target.value }))}
                >
                  {VITRUM_MODULES.map(m => <option key={m}>{m}</option>)}
                </select>
              </div>
              <div>
                <label className="form-label">Touch</label>
                <select
                  className="form-input"
                  value={vitrumForm.touch}
                  onChange={e => setVitrumForm(f => ({ ...f, touch: e.target.value }))}
                >
                  <option value="">—</option>
                  {VITRUM_TOUCH_OPTIONS.map(t => <option key={t}>{t}</option>)}
                </select>
              </div>
            </div>

            <div>
              <label className="form-label">Connectivity</label>
              <select
                className="form-input"
                value={vitrumForm.connectivity}
                onChange={e => setVitrumForm(f => ({ ...f, connectivity: e.target.value }))}
              >
                {VITRUM_CONNECTIVITY.map(c => <option key={c}>{c}</option>)}
              </select>
            </div>

            <div>
              <label className="form-label">Features</label>
              <div className="space-y-2 bg-gray-800/30 rounded-lg p-3">
                <div className="flex items-center justify-between">
                  <label className="flex items-center gap-2 text-sm text-gray-300">
                    <input
                      type="checkbox"
                      checked={vitrumForm.features.fanDimmer > 0}
                      onChange={e => setVitrumForm(f => ({
                        ...f, features: { ...f.features, fanDimmer: e.target.checked ? 1 : 0 },
                      }))}
                    />
                    Fan Dimmer
                  </label>
                  {vitrumForm.features.fanDimmer > 0 && (
                    <select
                      className="form-input w-20 py-1"
                      value={vitrumForm.features.fanDimmer}
                      onChange={e => setVitrumForm(f => ({
                        ...f, features: { ...f.features, fanDimmer: Number(e.target.value) as 1 | 2 },
                      }))}
                    >
                      <option value={1}>x1</option>
                      <option value={2}>x2</option>
                    </select>
                  )}
                </div>
                <label className="flex items-center gap-2 text-sm text-gray-300">
                  <input
                    type="checkbox"
                    checked={vitrumForm.features.lightDimmer}
                    onChange={e => setVitrumForm(f => ({ ...f, features: { ...f.features, lightDimmer: e.target.checked } }))}
                  />
                  Light Dimmer
                </label>
                <div className="flex items-center justify-between">
                  <label className="flex items-center gap-2 text-sm text-gray-300">
                    <input
                      type="checkbox"
                      checked={vitrumForm.features.socket > 0}
                      onChange={e => setVitrumForm(f => ({
                        ...f, features: { ...f.features, socket: e.target.checked ? 1 : 0 },
                      }))}
                    />
                    Socket
                  </label>
                  {vitrumForm.features.socket > 0 && (
                    <select
                      className="form-input w-20 py-1"
                      value={vitrumForm.features.socket}
                      onChange={e => setVitrumForm(f => ({
                        ...f, features: { ...f.features, socket: Number(e.target.value) as 1 | 2 },
                      }))}
                    >
                      <option value={1}>x1</option>
                      <option value={2}>x2</option>
                    </select>
                  )}
                </div>
                <label className="flex items-center gap-2 text-sm text-gray-300">
                  <input
                    type="checkbox"
                    checked={vitrumForm.features.usbC}
                    onChange={e => setVitrumForm(f => ({ ...f, features: { ...f.features, usbC: e.target.checked } }))}
                  />
                  USB-C
                </label>
                <label className="flex items-center gap-2 text-sm text-gray-300">
                  <input
                    type="checkbox"
                    checked={vitrumForm.features.curtain}
                    onChange={e => setVitrumForm(f => ({ ...f, features: { ...f.features, curtain: e.target.checked } }))}
                  />
                  Curtain
                </label>
              </div>
            </div>

            <div>
              <label className="form-label">Color *</label>
              <select
                className="form-input"
                value={vitrumForm.color}
                onChange={e => setVitrumForm(f => ({ ...f, color: e.target.value }))}
              >
                <option value="">—</option>
                {VITRUM_FINISHES.map(c => <option key={c}>{c}</option>)}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="form-label">Rack</label>
                <input
                  className="form-input"
                  type="number"
                  min="0"
                  placeholder="e.g. 2"
                  value={vitrumForm.rack}
                  onChange={e => setVitrumForm(f => ({ ...f, rack: e.target.value }))}
                />
              </div>
              <div>
                <label className="form-label">Opening Stock</label>
                <input
                  className="form-input"
                  type="number"
                  min="0"
                  placeholder="0"
                  value={vitrumForm.openingStock}
                  onChange={e => setVitrumForm(f => ({ ...f, openingStock: e.target.value }))}
                />
              </div>
            </div>
            <div className="flex gap-3 pt-1">
              <Button type="button" variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
              <Button type="submit" variant="primary" className="flex-1" loading={saving}>Add Item</Button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleSubmitGeneric} className="space-y-4">
            {fixedLine ? (
              <div>
                <label className="form-label">Product Line</label>
                <div className="form-input flex items-center text-gray-300 capitalize">{fixedLine}</div>
              </div>
            ) : (
              <div>
                <label className="form-label">Product Line</label>
                <select
                  className="form-input"
                  value={form.productLine}
                  onChange={e => {
                    const productLine = e.target.value
                    setForm(f => ({ ...f, productLine, category: CATEGORIES_BY_LINE[productLine][0] }))
                  }}
                >
                  <option value="elysia">Elysia</option>
                  <option value="vitrum">Vitrum</option>
                  <option value="ariss">Ariss</option>
                </select>
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="form-label">Item Code *</label>
                <input className="form-input" placeholder="e.g. 4T-001" value={form.itemCode} onChange={e => set('itemCode', e.target.value)} />
              </div>
              <div>
                <label className="form-label">Category</label>
                <select className="form-input" value={form.category} onChange={e => set('category', e.target.value)}>
                  {categories.map(c => <option key={c}>{c}</option>)}
                </select>
              </div>
            </div>
            <div>
              <label className="form-label">Item Name *</label>
              <input className="form-input" placeholder="e.g. 4 TOUCH WHITE" value={form.itemName} onChange={e => set('itemName', e.target.value)} />
            </div>
            <div>
              <label className="form-label">Rack</label>
              <input className="form-input" type="number" min="0" placeholder="e.g. 2" value={form.location} onChange={e => set('location', e.target.value)} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="form-label">Opening Stock</label>
                <input className="form-input" type="number" min="0" placeholder="0" value={form.openingStock} onChange={e => set('openingStock', e.target.value)} />
              </div>
              <div>
                <label className="form-label">Reorder Level</label>
                <input className="form-input" type="number" min="0" placeholder="5" value={form.reorderLevel} onChange={e => set('reorderLevel', e.target.value)} />
              </div>
            </div>
            <div className="flex gap-3 pt-1">
              <Button type="button" variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
              <Button type="submit" variant="primary" className="flex-1" loading={saving}>Add Item</Button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

// ─── Edit Item Modal ────────────────────────────────────────────────────────────

interface EditItemModalProps {
  item: InventoryItem
  onClose: () => void
}

function EditItemModal({ item, onClose }: EditItemModalProps) {
  const isElysia = (item.productLine ?? 'elysia') === 'elysia'
  const initialType = getItemType(item)

  const isKnob = initialType === 'Switch' && ELYSIA_KNOB_MODULES.includes(item.category)
  const [elysiaForm, setElysiaForm] = useState({
    product: (initialType === 'Socket' ? 'socket' : isKnob ? 'knob' : 'switch') as 'switch' | 'socket' | 'knob',
    module: initialType === 'Switch'
      ? item.category
      : (ELYSIA_SOCKET_MODULES.find(m => item.itemName.toUpperCase().startsWith(m.toUpperCase())) ?? ELYSIA_SOCKET_MODULES[0]),
    material: item.material || '',
    color: getItemColor(item) || '',
    rack: extractRackNumber(item.location),
  })

  const [genericForm, setGenericForm] = useState({
    category: item.category,
    itemName: item.itemName,
    rack: extractRackNumber(item.location),
    reorderLevel: String(item.reorderLevel),
  })

  const [saving, setSaving] = useState(false)
  const genericCategories = CATEGORIES_BY_LINE[item.productLine ?? 'vitrum'] ?? CATEGORIES_BY_LINE.vitrum

  const setElysiaProduct = (product: 'switch' | 'socket' | 'knob') => {
    setElysiaForm(f => ({
      ...f, product,
      module: product === 'switch' ? ELYSIA_SWITCH_MODULES[0] : product === 'knob' ? ELYSIA_KNOB_MODULES[0] : ELYSIA_SOCKET_MODULES[0],
    }))
  }

  const handleSubmitElysia = async (e: React.FormEvent) => {
    e.preventDefault()
    const { product, module, material, color, rack } = elysiaForm
    if (!color.trim()) {
      toast.error('Color is required')
      return
    }
    setSaving(true)
    try {
      await updateDoc(doc(db, 'inventory', item.id), {
        itemCode: buildElysiaItemCode(module, color, material),
        category: product === 'socket' ? 'SOCKET' : module,
        itemName: buildElysiaItemName(product, module, color),
        location: formatRack(rack),
        material, color: color.trim(),
        updatedAt: serverTimestamp(),
      })
      toast.success('Item updated')
      onClose()
    } catch {
      toast.error('Failed to update item')
    } finally {
      setSaving(false)
    }
  }

  const handleSubmitGeneric = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!genericForm.itemName.trim()) {
      toast.error('Item name is required')
      return
    }
    setSaving(true)
    try {
      const reorder = Number(genericForm.reorderLevel) || 0
      await updateDoc(doc(db, 'inventory', item.id), {
        category: genericForm.category,
        itemName: genericForm.itemName.trim(),
        location: formatRack(genericForm.rack),
        reorderLevel: reorder,
        stockStatus: computeStatus(item.closingStock, reorder),
        updatedAt: serverTimestamp(),
      })
      toast.success('Item updated')
      onClose()
    } catch {
      toast.error('Failed to update item')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
      <div className="glass-card w-full max-w-md rounded-2xl p-6 space-y-5 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-100">Edit Inventory Item</h2>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300"><X className="w-5 h-5" /></button>
        </div>

        {isElysia ? (
          <form onSubmit={handleSubmitElysia} className="space-y-4">
            <div>
              <label className="form-label">Product</label>
              <div className="grid grid-cols-3 gap-2">
                {(['switch', 'socket', 'knob'] as const).map(p => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setElysiaProduct(p)}
                    className={cn(
                      'text-sm px-3 py-2 rounded-lg font-medium border capitalize transition-colors',
                      elysiaForm.product === p
                        ? 'border-pink-500 text-pink-400 bg-pink-900/20'
                        : 'border-gray-700 text-gray-400 hover:border-gray-600'
                    )}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="form-label">Module</label>
                <select
                  className="form-input"
                  value={elysiaForm.module}
                  onChange={e => setElysiaForm(f => ({ ...f, module: e.target.value }))}
                >
                  {(elysiaForm.product === 'switch' ? ELYSIA_SWITCH_MODULES : elysiaForm.product === 'knob' ? ELYSIA_KNOB_MODULES : ELYSIA_SOCKET_MODULES).map(m => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="form-label">Material</label>
                <select
                  className="form-input"
                  value={elysiaForm.material}
                  onChange={e => setElysiaForm(f => ({ ...f, material: e.target.value }))}
                >
                  <option value="">—</option>
                  {ELYSIA_MATERIALS.map(m => <option key={m}>{m}</option>)}
                </select>
              </div>
            </div>
            <div>
              <label className="form-label">Color *</label>
              <select
                className="form-input"
                value={elysiaForm.color}
                onChange={e => setElysiaForm(f => ({ ...f, color: e.target.value }))}
              >
                <option value="">—</option>
                {ELYSIA_COLORS.map(c => <option key={c}>{c}</option>)}
              </select>
            </div>
            <div>
              <label className="form-label">Rack</label>
              <input
                className="form-input"
                type="number"
                min="0"
                placeholder="e.g. 2"
                value={elysiaForm.rack}
                onChange={e => setElysiaForm(f => ({ ...f, rack: e.target.value }))}
              />
            </div>
            <div className="flex gap-3 pt-1">
              <Button type="button" variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
              <Button type="submit" variant="primary" className="flex-1" loading={saving}>Save Changes</Button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleSubmitGeneric} className="space-y-4">
            <div>
              <label className="form-label">Item Code</label>
              <div className="form-input flex items-center text-gray-100">{item.itemCode}</div>
            </div>
            <div>
              <label className="form-label">Category</label>
              <select
                className="form-input"
                value={genericForm.category}
                onChange={e => setGenericForm(f => ({ ...f, category: e.target.value }))}
              >
                {genericCategories.map(c => <option key={c}>{c}</option>)}
              </select>
            </div>
            <div>
              <label className="form-label">Item Name *</label>
              <input
                className="form-input"
                value={genericForm.itemName}
                onChange={e => setGenericForm(f => ({ ...f, itemName: e.target.value }))}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="form-label">Rack</label>
                <input
                  className="form-input"
                  type="number"
                  min="0"
                  placeholder="e.g. 2"
                  value={genericForm.rack}
                  onChange={e => setGenericForm(f => ({ ...f, rack: e.target.value }))}
                />
              </div>
              <div>
                <label className="form-label">Reorder Level</label>
                <input
                  className="form-input"
                  type="number"
                  min="0"
                  value={genericForm.reorderLevel}
                  onChange={e => setGenericForm(f => ({ ...f, reorderLevel: e.target.value }))}
                />
              </div>
            </div>
            <div className="flex gap-3 pt-1">
              <Button type="button" variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
              <Button type="submit" variant="primary" className="flex-1" loading={saving}>Save Changes</Button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

// ─── Stock Transaction Modal ───────────────────────────────────────────────────

interface StockModalProps {
  item: InventoryItem
  type: 'import' | 'issue'
  onClose: () => void
  userId: string
  userName: string
}

function StockModal({ item, type, onClose, userId, userName }: StockModalProps) {
  const [qty, setQty] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const quantity = Number(qty)
    if (!quantity || quantity <= 0) { toast.error('Enter a valid quantity'); return }
    if (type === 'issue' && quantity > item.closingStock) {
      toast.error(`Only ${item.closingStock} units available`)
      return
    }
    setSaving(true)
    try {
      await runTransaction(db, async (tx) => {
        const itemRef = doc(db, 'inventory', item.id)
        const snap = await tx.get(itemRef)
        if (!snap.exists()) throw new Error('Item not found')
        const data = snap.data() as InventoryItem
        // Daily register: yesterday's Closing becomes today's Opening, and
        // Imported/Issued reset to 0 first if this row hasn't been touched
        // yet today — a no-op merge if it already has been.
        const rolled = { ...data, ...rollLedgerForToday(data) }
        const newImported = type === 'import' ? rolled.importedQty + quantity : rolled.importedQty
        const newIssued   = type === 'issue'  ? rolled.issuedQty  + quantity : rolled.issuedQty
        const newClosing  = closingOf({ ...rolled, importedQty: newImported, issuedQty: newIssued })
        tx.update(itemRef, {
          openingStock: rolled.openingStock,
          ledgerDate: rolled.ledgerDate,
          importedQty: newImported,
          issuedQty:   newIssued,
          outwardQty:  rolled.outwardQty ?? 0,
          closingStock: newClosing,
          stockStatus: computeStatus(newClosing, data.reorderLevel),
          ...movementStamp(type, serverTimestamp()),
          updatedAt: serverTimestamp(),
        })
        const txRef = doc(collection(db, 'stockTransactions'))
        tx.set(txRef, {
          itemId: item.id,
          itemCode: item.itemCode,
          itemName: item.itemName,
          type,
          quantity,
          note: note.trim() || null,
          recordedBy: userId,
          recordedByName: userName,
          createdAt: serverTimestamp(),
        })
      })
      toast.success(type === 'import' ? `+${quantity} units imported` : `${quantity} units issued`)
      onClose()
    } catch (err) {
      toast.error('Transaction failed')
      console.error(err)
    } finally {
      setSaving(false)
    }
  }

  const isImport = type === 'import'

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
      <div className="glass-card w-full max-w-sm rounded-2xl p-6 space-y-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            {isImport
              ? <ArrowDownCircle className="w-5 h-5 text-green-400" />
              : <ArrowUpCircle className="w-5 h-5 text-red-400" />}
            <h2 className="text-base font-semibold text-gray-100">{isImport ? 'Stock In' : 'Issue Stock'}</h2>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300"><X className="w-5 h-5" /></button>
        </div>
        <div className="bg-gray-800/50 rounded-xl p-3 space-y-1">
          <p className="text-xs font-medium text-gray-200">{item.itemName}</p>
          <p className="text-xs text-gray-100">{item.itemCode} · Current: <span className="text-gray-100 font-medium">{item.closingStock}</span> units</p>
        </div>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="form-label">Quantity *</label>
            <input
              autoFocus
              className="form-input"
              type="number"
              min="1"
              max={type === 'issue' ? item.closingStock : undefined}
              placeholder="0"
              value={qty}
              onChange={e => setQty(e.target.value)}
            />
          </div>
          <div>
            <label className="form-label">Note (optional)</label>
            <input className="form-input" placeholder={isImport ? 'Supplier / PO ref' : 'Project / reason'} value={note} onChange={e => setNote(e.target.value)} />
          </div>
          <div className="flex gap-3 pt-1">
            <Button type="button" variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
            <Button
              type="submit"
              variant="primary"
              className="flex-1"
              loading={saving}
              style={isImport ? {} : { background: '#ef4444' }}
            >
              {isImport ? 'Confirm Import' : 'Confirm Issue'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  )
}

// ─── Transaction Log ───────────────────────────────────────────────────────────

/** Firestore hands back a Timestamp, but a pending write briefly has none. */
function txnDate(tx: StockTransaction): Date | null {
  const ts = tx.createdAt as { seconds?: number; toDate?: () => Date } | undefined
  if (typeof ts?.toDate === 'function') return ts.toDate()
  return typeof ts?.seconds === 'number' ? new Date(ts.seconds * 1000) : null
}

/** Chip styling per movement, so the three read apart at a glance. */
const TXN_STYLE: Record<TxnKind, { chip: string; text: string; icon: typeof ArrowUpCircle }> = {
  sent:     { chip: 'bg-red-900/30 text-red-400',    text: 'text-red-400',   icon: ArrowUpCircle },
  returned: { chip: 'bg-green-900/30 text-green-400', text: 'text-green-400', icon: ArrowDownCircle },
  received: { chip: 'bg-blue-900/30 text-blue-400',   text: 'text-blue-400',  icon: PackagePlus },
}

function TransactionLog() {
  const [txns, setTxns] = useState<StockTransaction[]>([])
  const [loading, setLoading] = useState(true)
  const [kindFilter, setKindFilter] = useState<'all' | TxnKind>('all')
  const [search, setSearch] = useState('')

  useEffect(() => {
    const q = query(collection(db, 'stockTransactions'), orderBy('createdAt', 'desc'), limit(100))
    return onSnapshot(q, snap => {
      setTxns(snap.docs.map(d => ({ id: d.id, ...d.data() }) as StockTransaction))
      setLoading(false)
    })
  }, [])

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase()
    return txns
      .filter(tx => kindFilter === 'all' || txnKindOf(tx) === kindFilter)
      .filter(tx => {
        if (!q) return true
        const d = txnDate(tx)
        return [
          tx.itemName, tx.itemCode, tx.customerName, tx.carrier, tx.note, tx.recordedByName,
          // Both spellings of the date, so "08/08" and "2026-08-08" both find it.
          d?.toLocaleDateString('en-IN'), d?.toISOString().slice(0, 10),
        ].some(v => (v ?? '').toLowerCase().includes(q))
      })
  }, [txns, kindFilter, search])

  const counts = useMemo(() => ({
    all: txns.length,
    sent: txns.filter(t => txnKindOf(t) === 'sent').length,
    returned: txns.filter(t => txnKindOf(t) === 'returned').length,
    received: txns.filter(t => txnKindOf(t) === 'received').length,
  }), [txns])

  if (loading) return <div className="p-8 text-center text-sm text-gray-600">Loading…</div>
  if (!txns.length) return <div className="p-8 text-center text-sm text-gray-600">No transactions yet</div>

  return (
    <div>
      <div className="px-4 py-3 border-b border-gray-800 flex flex-wrap items-center gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {([
            { v: 'all', label: 'All' },
            { v: 'sent', label: 'Sent' },
            { v: 'returned', label: 'Returned' },
            { v: 'received', label: 'Received' },
          ] as const).map(f => (
            <button
              key={f.v}
              onClick={() => setKindFilter(f.v)}
              className={cn(
                'text-xs px-3 py-1 rounded-lg font-medium transition-colors border',
                kindFilter === f.v
                  ? 'border-gold-500 text-gold-400 bg-gold-500/10'
                  : 'border-gray-800 text-gray-200 hover:border-gray-600 hover:text-white',
              )}
            >
              {f.label} <span className="text-gray-300">{counts[f.v]}</span>
            </button>
          ))}
        </div>

        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-4 h-4 text-gray-600 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            className="form-input pl-9 py-1.5 text-xs"
            placeholder="Search date, customer, carrier, item or code…"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-800">
              {['Date', 'Time', 'Type', 'Item', 'Code', 'Customer / Supplier', 'Carrier', 'Qty', 'Note', 'By'].map(h => (
                <th key={h} className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800/50">
            {rows.length === 0 ? (
              <tr><td colSpan={10} className="px-4 py-10 text-center text-sm text-gray-600">No entries match this filter</td></tr>
            ) : rows.map(tx => {
              const kind = txnKindOf(tx)
              const style = TXN_STYLE[kind]
              const d = txnDate(tx)
              return (
                <tr key={tx.id} className="hover:bg-gray-800/30 transition-colors">
                  <td className="px-4 py-3 text-xs text-gray-100 whitespace-nowrap">
                    {d ? d.toLocaleDateString('en-IN') : '—'}
                  </td>
                  <td className="px-4 py-3 text-xs text-gray-100 whitespace-nowrap">
                    {d ? d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '—'}
                  </td>
                  <td className="px-4 py-3">
                    <span className={cn('inline-flex items-center gap-1.5 text-xs font-medium px-2 py-0.5 rounded-full whitespace-nowrap', style.chip)}>
                      <style.icon className="w-3 h-3" />
                      {TXN_LABEL[kind]}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-xs text-gray-200 font-medium">{tx.itemName}</td>
                  <td className="px-4 py-3 text-xs text-gray-100">{tx.itemCode}</td>
                  <td className="px-4 py-3 text-xs text-gray-100 whitespace-nowrap">{tx.customerName || '—'}</td>
                  <td className="px-4 py-3 text-xs text-gray-100 whitespace-nowrap">{tx.carrier || '—'}</td>
                  {/* Sign follows the ledger, not the label, so a wrongly named
                      row can never make the arithmetic look wrong. */}
                  <td className="px-4 py-3 text-xs font-semibold">
                    <span className={style.text}>
                      {isOutwardKind(kind) ? '-' : '+'}{tx.quantity}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-xs text-gray-100 max-w-[160px] truncate" title={tx.note}>{tx.note || '—'}</td>
                  <td className="px-4 py-3 text-xs text-gray-100 whitespace-nowrap">{tx.recordedByName || '—'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div className="px-4 py-2 text-[11px] text-gray-600 border-t border-gray-800">
        Showing {rows.length} of the {txns.length} most recent movements, across all product lines.
      </div>
    </div>
  )
}

// ─── Main Page ─────────────────────────────────────────────────────────────────

export function InventoryPage() {
  const { line } = useParams<{ line?: string }>()
  const { user, role } = useAuth()
  const [items, setItems] = useState<InventoryItem[]>([])
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState<'stock' | 'log' | 'sheet'>('stock')
  // Elysia's Stock Table is shown in the owner's Excel format (ElysiaStockReport). "Old table" brings back the original table
  // and its data, which are never touched; the choice is remembered in this browser.
  const [elysiaView, setElysiaView] = useState<'report' | 'so'>('report')
  const [vitrumView, setVitrumView] = useState<'report' | 'so'>('report')
  const [lightsView, setLightsView] = useState<'report' | 'so'>('report')
  const [generalView, setGeneralView] = useState<'report' | 'so'>('report')
  const [elysiaOldTable, setElysiaOldTable] = useState(() => {
    try { return localStorage.getItem('elysiaOldTable') === '1' } catch { return false }
  })
  const [vitrumOldTable, setVitrumOldTable] = useState(() => {
    try { return localStorage.getItem('vitrumOldTable') === '1' } catch { return false }
  })
  const [arissOldTable, setArissOldTable] = useState(() => {
    try { return localStorage.getItem('arissOldTable') === '1' } catch { return false }
  })
  const [curtainsOldTable, setCurtainsOldTable] = useState(() => {
    try { return localStorage.getItem('curtainsOldTable') === '1' } catch { return false }
  })
  const [generalOldTable, setGeneralOldTable] = useState(() => {
    try { return localStorage.getItem('generalOldTable') === '1' } catch { return false }
  })
  const chooseGeneralTable = (old: boolean) => {
    setGeneralOldTable(old)
    try { localStorage.setItem('generalOldTable', old ? '1' : '0') } catch { /* not remembered in a private window */ }
  }
  const chooseVitrumTable = (old: boolean) => {
    setVitrumOldTable(old)
    try { localStorage.setItem('vitrumOldTable', old ? '1' : '0') } catch { /* not remembered in a private window */ }
  }
  const chooseArissTable = (old: boolean) => {
    setArissOldTable(old)
    try { localStorage.setItem('arissOldTable', old ? '1' : '0') } catch { /* not remembered in a private window */ }
  }
  const chooseCurtainsTable = (old: boolean) => {
    setCurtainsOldTable(old)
    try { localStorage.setItem('curtainsOldTable', old ? '1' : '0') } catch { /* not remembered in a private window */ }
  }
  const chooseElysiaTable = (old: boolean) => {
    setElysiaOldTable(old)
    try { localStorage.setItem('elysiaOldTable', old ? '1' : '0') } catch { /* private window: the choice just is not remembered */ }
  }
  const [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState('ALL')
  const [categoryFilter, setCategoryFilter] = useState('ALL')
  const [colorFilter, setColorFilter] = useState('ALL')
  const [rackFilter, setRackFilter] = useState('ALL')
  const [materialFilter, setMaterialFilter] = useState('ALL')
  const [statusFilter, setStatusFilter] = useState<'all' | StockStatus>('all')
  const [showAdd, setShowAdd] = useState(false)
  const [stockModal, setStockModal] = useState<{ item: InventoryItem; type: 'import' | 'issue' } | null>(null)
  const [editingItem, setEditingItem] = useState<InventoryItem | null>(null)
  const [editingLocation, setEditingLocation] = useState<{ id: string; value: string } | null>(null)
  const [importing, setImporting] = useState(false)
  const [showScanner, setShowScanner] = useState(false)
  const [showCurtainDispatch, setShowCurtainDispatch] = useState(false)
  const [sheetImportOpen, setSheetImportOpen] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const saveLocation = async (itemId: string, value: string) => {
    try {
      await updateDoc(doc(db, 'inventory', itemId), { location: formatRack(value), updatedAt: serverTimestamp() })
      toast.success('Rack updated')
    } catch {
      toast.error('Failed to update location')
    } finally {
      setEditingLocation(null)
    }
  }

  // The Spreadsheet tab only exists for Elysia and General. Switching product
  // line while it is open would otherwise leave a selected tab with no button
  // to leave it by.
  useEffect(() => {
    if (tab === 'sheet' && !SPREADSHEET_LINES.includes(line ?? '')) setTab('stock')
  }, [line, tab])

  const canManage = role ? ['super_admin', 'management', 'dept_head'].includes(role) : false
  const canIssue  = role ? ['super_admin', 'management', 'dept_head', 'project_manager'].includes(role) : false
  const canDelete = role === 'super_admin'

  const handleDeleteItem = async (item: InventoryItem) => {
    if (!window.confirm(`Delete "${item.itemName}" (${item.itemCode})? It will go to the Recycle Bin.`)) return
    try {
      await trashItem('inventory', item.id, user?.id ?? '', user?.name ?? 'Unknown')
      toast.success('Item moved to Recycle Bin')
    } catch {
      toast.error('Failed to delete item')
    }
  }

  useEffect(() => {
    const q = query(collection(db, 'inventory'), orderBy('itemCode', 'asc'), limit(1000))
    return onSnapshot(q, snap => {
      setItems(snap.docs.map(d => ({ id: d.id, ...d.data() }) as InventoryItem))
      setLoading(false)
    })
  }, [])

  // One-time seed of the owner's first Ariss stock rows (2T/4T/6T Ariss, Grey, from
  // the 30 Sep 2026 shipment). Runs once items have loaded, only adds rows whose
  // item code isn't already present, and only for someone who can actually write.
  useEffect(() => {
    if (loading || line !== 'ariss' || !canManage || !user) return
    const seedRows: { itemCode: string; itemName: string; module: string; color: string; material: string; qty: number }[] = [
      { itemCode: '2M-2T-ARISS-GREY', itemName: '2T Ariss Grey', module: '2M', color: 'Grey', material: 'Switch-Ariss', qty: 1 },
      { itemCode: '2M-4T-ARISS-GREY', itemName: '4T Ariss Grey', module: '2M', color: 'Grey', material: 'Switch-Ariss', qty: 1 },
      { itemCode: '2M-6T-ARISS-GREY', itemName: '6T Ariss Grey', module: '2M', color: 'Grey', material: 'Switch-Ariss', qty: 2 },
    ]
    const existingCodes = new Set(items.filter(i => (i.productLine ?? 'elysia') === 'ariss').map(i => i.itemCode))
    const missing = seedRows.filter(r => !existingCodes.has(r.itemCode))
    if (!missing.length) return
    missing.forEach(r => {
      addDoc(collection(db, 'inventory'), {
        itemCode: r.itemCode, category: r.module, itemName: r.itemName,
        location: '', color: r.color, material: r.material, productLine: 'ariss',
        openingStock: r.qty,
        importedQty: 0,
        issuedQty: 0,
        closingStock: r.qty,
        reorderLevel: 0,
        stockStatus: computeStatus(r.qty, 0),
        createdBy: user.id,
        createdByName: user.name,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }).catch(err => {
        console.error(err)
        toast.error(describeFirestoreError(err, `Could not add "${r.itemName}"`))
      })
    })
  }, [loading, line, canManage, user, items])

  // One-time seed of the Ariss Excel-format stock report (settings/arissStockReport),
  // same 2T/4T/6T Ariss Grey rows as above — this is the separate hand-maintained
  // sheet ElysiaStockReport reads, same parallel setup Elysia and Vitrum already have.
  useEffect(() => {
    if (line !== 'ariss' || !canManage || !user) return
    const ref = doc(db, 'settings', 'arissStockReport')
    getDoc(ref).then(snap => {
      const existing = (snap.data()?.rows as { switchType?: string; description?: string }[] | undefined) ?? []
      const already = new Set(existing.map(r => `${r.switchType ?? ''}|${r.description ?? ''}`))
      const seedRows = [
        { date: '2026-09-30', switchType: 'Switch-Ariss', module: '2M', description: '2T Ariss', colour: 'Grey', finish: '-', input: 1, output: 0, remark: '-' },
        { date: '2026-09-30', switchType: 'Switch-Ariss', module: '2M', description: '4T Ariss', colour: 'Grey', finish: '-', input: 1, output: 0, remark: '-' },
        { date: '2026-09-30', switchType: 'Switch-Ariss', module: '2M', description: '6T Ariss', colour: 'Grey', finish: '-', input: 2, output: 0, remark: '-' },
      ].filter(r => !already.has(`${r.switchType}|${r.description}`))
      if (!seedRows.length) return
      const uid = () => Math.random().toString(36).slice(2, 10)
      const rows = [...existing, ...seedRows.map(r => ({ ...r, id: uid() }))]
      return setDoc(ref, { rows, options: snap.data()?.options ?? {}, updatedAt: serverTimestamp(), updatedBy: user.name })
    }).catch(err => {
      console.error(err)
      toast.error(describeFirestoreError(err, 'Could not add the Ariss stock report rows'))
    })
  }, [line, canManage, user])

  // One-time top-up of the Elysia Excel-format report (settings/elysiaStockReport): the table used
  // to hide Socket and Back Box rows, and the clean-up had deleted them from the saved document.
  // The owner's sheet (19 Oct 2026) has 44 sockets + 3 back boxes in Elysia. Each one is added
  // only if the report does not already hold it (same date, type, module, description, colour,
  // finish and input), so nothing is duplicated and hand edits are left alone. Runs once.
  useEffect(() => {
    if ((line ?? 'elysia') !== 'elysia' || !canManage || !user) return
    const ref = doc(db, 'settings', 'elysiaStockReport')
    getDoc(ref).then(snap => {
      if (!snap.exists() || snap.data()?.socketSeed === 1) return
      const existing = (snap.data()?.rows ?? []) as Array<{ date: string; switchType: string; module: string; description: string; colour: string; finish: string; input: number }>
      const key = (r: { date: string; switchType: string; module: string; description: string; colour: string; finish: string; input: number }) =>
        [r.date, r.switchType.trim().toLowerCase(), r.module, r.description, r.colour, r.finish, r.input].join('|')
      const have = new Map<string, number>()
      for (const r of existing) have.set(key(r), (have.get(key(r)) ?? 0) + 1)
      const uid = () => Math.random().toString(36).slice(2, 10)
      const missing = STOCK_FROM_CSV.filter(r => /^(socket|back\s*box)$/i.test(r.switchType.trim())).filter(r => {
        const k = key(r), n = have.get(k) ?? 0
        if (n > 0) { have.set(k, n - 1); return false }
        return true
      }).map(r => ({ ...r, id: uid(), remark: '' }))
      // keep the sheet's date order: stable sort, so rows already in the report keep their place within a date
      const rows = [...existing, ...missing].map((r, i) => ({ r, i })).sort((a, b) => (a.r.date || '9').localeCompare(b.r.date || '9') || a.i - b.i).map(x => x.r)
      return setDoc(ref, { rows, options: snap.data()?.options ?? {}, socketSeed: 1, updatedAt: serverTimestamp(), updatedBy: user.name })
    }).catch(err => {
      console.error(err)
      toast.error(describeFirestoreError(err, 'Could not add the Elysia sockets and back boxes'))
    })
  }, [line, canManage, user])

  // One-time seed of the Curtains Excel-format stock report (settings/curtainsStockReport)
  // with the owner's real 18-row sheet — same parallel setup as Elysia/Vitrum/Ariss. The
  // classic table (the real inventory items + transactions) is untouched and still one
  // click away via "Old table".
  useEffect(() => {
    if (line !== 'curtains' || !canManage || !user) return
    const ref = doc(db, 'settings', 'curtainsStockReport')
    getDoc(ref).then(snap => {
      if (snap.data()?.seedVersion === 1) return
      const uid = () => Math.random().toString(36).slice(2, 10)
      const rows = ([
        { date: '2026-04-09', module: 'Zigbee',     description: 'Curtain Motor:Zigbee',                       colour: '-',     input: 6,  remark: '-' },
        { date: '2026-04-09', module: 'Assesories', description: 'Curtain Assesories',                          colour: '-',     input: 1,  remark: '-' },
        { date: '2026-04-09', module: 'Remote',     description: 'Curtain Signle Channel Remote',                colour: '-',     input: 5,  remark: '-' },
        { date: '2026-04-09', module: 'Remote',     description: 'Curtain Double Channel Remote',                colour: '-',     input: 15, remark: '-' },
        { date: '2026-04-09', module: 'Tabular',    description: 'Tabular Curtain Motor',                        colour: '-',     input: 10, remark: '-' },
        { date: '2026-04-09', module: 'Remote',     description: 'Curtain Single Remote (A13-1) with display',   colour: '-',     input: 20, remark: '-' },
        { date: '2026-04-10', module: 'Zigbee',     description: 'Curtain Motor:Zigbee',                        colour: '-',     input: 24, remark: '-' },
        { date: '2026-04-11', module: 'Zigbee',     description: 'Curtain Motor:Zigbee',                        colour: '-',     input: 10, remark: '-' },
        { date: '2026-04-11', module: 'Assesories', description: 'Curtain Assesories',                          colour: '-',     input: 1,  remark: '-' },
        { date: '2026-04-11', module: 'Tabular',    description: 'Tabular Curtain Motor',                        colour: '-',     input: 10, remark: '-' },
        { date: '2026-07-23', module: 'Wifi',       description: 'Curtain Motor:Wifi',                          colour: 'White', input: 12, remark: '-' },
        { date: '2026-07-23', module: 'Zigbee',     description: 'Curtain Motor:Zigbee',                        colour: 'White', input: 6,  remark: '-' },
        { date: '2026-07-23', module: 'Assesories', description: 'Curtain Assesories',                          colour: '-',     input: 1,  remark: '-' },
        { date: '2026-07-25', module: 'Wifi',       description: 'Curtain Motor:Wifi',                          colour: '-',     input: 8,  remark: '-' },
        { date: '2026-07-25', module: 'Zigbee',     description: 'Curtain Motor:Zigbee',                        colour: '-',     input: 24, remark: '-' },
        { date: '2026-07-25', module: 'Remote',     description: 'Curtain Double Channel Remote',                colour: '-',     input: 25, remark: '-' },
        { date: '2026-08-18', module: 'Novo',       description: 'Curtain Motor: NOVO',                          colour: '-',     input: 4,  remark: 'Free of Cost' },
        { date: '2026-08-20', module: 'Zigbee',     description: 'Curtain Motor:Zigbee',                        colour: 'White', input: 4,  remark: '-' },
      ] as const).map(r => ({ id: uid(), date: r.date, switchType: 'Curtain', module: r.module, description: r.description, colour: r.colour, finish: '-', input: r.input, output: 0, remark: r.remark }))
      return setDoc(ref, { rows, options: snap.data()?.options ?? {}, seedVersion: 1, updatedAt: serverTimestamp(), updatedBy: user.name })
    }).catch(err => {
      console.error(err)
      toast.error(describeFirestoreError(err, 'Could not add the Curtains stock report rows'))
    })
  }, [line, canManage, user])

  // One-time seed of the General Excel-format stock report (settings/generalStockReport)
  // with the owner's real 42-row sheet (19 Oct 2026) — same parallel setup as Curtains. Rows
  // already in the report are kept and the sheet is appended; the classic table is untouched
  // and still one click away via "Old table". The sheet's "Material" column (2M, Accessories)
  // goes in Finish Type.
  useEffect(() => {
    if (line !== 'general' || !canManage || !user) return
    const ref = doc(db, 'settings', 'generalStockReport')
    getDoc(ref).then(snap => {
      if (snap.data()?.seedVersion === 1) return
      const uid = () => Math.random().toString(36).slice(2, 10)
      const seed = ([
        { date: "2026-03-11", module: "Presence Sensor", description: "Presence Sensor", colour: "White", finish: "-", input: 26, remark: "-" },
        { date: "2026-04-03", module: "LCD", description: "LCD 11\"", colour: "-", finish: "-", input: 6, remark: "-" },
        { date: "2026-04-07", module: "LCD", description: "LCD 4\"", colour: "-", finish: "-", input: 8, remark: "-" },
        { date: "2026-04-07", module: "LCD", description: "LCD 6\"", colour: "-", finish: "-", input: 1, remark: "-" },
        { date: "2026-04-08", module: "LCD", description: "LCD 4\"", colour: "-", finish: "-", input: 12, remark: "-" },
        { date: "2026-04-07", module: "HUB", description: "HUB", colour: "-", finish: "-", input: 50, remark: "-" },
        { date: "2026-04-27", module: "Presence Sensor", description: "Presence Sensor", colour: "White", finish: "-", input: 25, remark: "-" },
        { date: "2026-05-12", module: "Other", description: "Projector (Fox Office)", colour: "-", finish: "-", input: 1, remark: "-" },
        { date: "2026-05-12", module: "Other", description: "HDTV Matrix Switch (Box)", colour: "-", finish: "-", input: 1, remark: "-" },
        { date: "2026-05-13", module: "VDP", description: "Video DoorBell", colour: "-", finish: "-", input: 3, remark: "-" },
        { date: "2026-05-13", module: "VDP", description: "Video DoorBell Chime", colour: "-", finish: "-", input: 5, remark: "-" },
        { date: "2026-05-14", module: "Other", description: "Steam Fireplace", colour: "-", finish: "-", input: 1, remark: "-" },
        { date: "2026-05-15", module: "FAN", description: "FAN-HC2026112", colour: "-", finish: "-", input: 1, remark: "-" },
        { date: "2026-05-16", module: "Light", description: "Dimmer Driver", colour: "-", finish: "-", input: 20, remark: "-" },
        { date: "2026-05-18", module: "Light", description: "LED Strip Light", colour: "-", finish: "-", input: 2, remark: "-" },
        { date: "2026-05-26", module: "Other", description: "Fiber Optic Mesh Light (Kit)", colour: "-", finish: "-", input: 1, remark: "-" },
        { date: "2026-06-03", module: "Other", description: "Smart Switcher Panel only", colour: "-", finish: "-", input: 32, remark: "Replacement Panel" },
        { date: "2026-07-24", module: "Other", description: "Zigbee 1", colour: "Wood", finish: "2M", input: 1, remark: "-" },
        { date: "2026-07-24", module: "Other", description: "Zigbee 2", colour: "Wood", finish: "2M", input: 1, remark: "-" },
        { date: "2026-07-24", module: "Other", description: "Zigbee 3", colour: "Wood", finish: "2M", input: 1, remark: "-" },
        { date: "2026-07-24", module: "LCD", description: "5S-LCD", colour: "-", finish: "-", input: 1, remark: "-" },
        { date: "2026-07-24", module: "Other", description: "Mini Fan Switch", colour: "-", finish: "-", input: 1, remark: "Demo Center" },
        { date: "2026-07-24", module: "LCD", description: "LCD 8\"", colour: "-", finish: "-", input: 1, remark: "Demo Center" },
        { date: "2026-07-24", module: "IR", description: "WIFI IR (3 in 1 Sensor)", colour: "-", finish: "-", input: 1, remark: "Demo Center" },
        { date: "2026-07-24", module: "Other", description: "Dark Stand", colour: "-", finish: "-", input: 1, remark: "Demo Center" },
        { date: "2026-07-24", module: "HUB", description: "Smart HUB (Expensive)", colour: "-", finish: "-", input: 1, remark: "Demo Center" },
        { date: "2026-07-24", module: "Other", description: "Knob White", colour: "-", finish: "-", input: 1, remark: "Demo Center" },
        { date: "2026-07-24", module: "LCD", description: "LCD 5\"", colour: "-", finish: "-", input: 1, remark: "Demo Center" },
        { date: "2026-07-24", module: "IR", description: "IR-RF Controller", colour: "-", finish: "-", input: 20, remark: "Demo Center" },
        { date: "2026-07-24", module: "IR", description: "Smart IR+Universal Controller", colour: "-", finish: "-", input: 20, remark: "Demo Center" },
        { date: "2026-07-28", module: "LCD", description: "LCD 4\" With Button", colour: "-", finish: "-", input: 1, remark: "Demo Center" },
        { date: "2026-07-28", module: "LCD", description: "LCD 7\"", colour: "-", finish: "-", input: 1, remark: "-" },
        { date: "2026-07-28", module: "LCD", description: "LCD 10\"", colour: "-", finish: "-", input: 3, remark: "-" },
        { date: "2026-08-13", module: "LCD", description: "5S-LCD", colour: "-", finish: "-", input: 1, remark: "-" },
        { date: "2026-08-21", module: "Presence Sensor", description: "Presence Sensor", colour: "White", finish: "-", input: 25, remark: "-" },
        { date: "2026-08-25", module: "LCD", description: "LCD 4\"", colour: "-", finish: "-", input: 24, remark: "12 Free; 12 Paid" },
        { date: "2026-09-07", module: "Smart Lock", description: "Smart Handle Lock", colour: "-", finish: "-", input: 3, remark: "-" },
        { date: "2026-09-07", module: "Smart Lock", description: "Key Cylinder Cover", colour: "-", finish: "-", input: 1, remark: "-" },
        { date: "2026-09-12", module: "Fan", description: "Iron Fan Accessories: Plate", colour: "-", finish: "Accessories", input: 4, remark: "No Duty and cart" },
        { date: "2026-09-12", module: "Fan", description: "Iron Fan Accessories: Stand", colour: "-", finish: "Accessories", input: 1, remark: "-" },
        { date: "2026-09-17", module: "IR", description: "IR-RF Controller", colour: "-", finish: "-", input: 25, remark: "-" },
        { date: "2026-09-17", module: "IR", description: "Smart IR+Universal Controller", colour: "-", finish: "-", input: 25, remark: "-" },
      ] as const).map(r => ({ id: uid(), date: r.date, switchType: 'General', module: r.module, description: r.description, colour: r.colour, finish: r.finish, input: r.input, output: 0, remark: r.remark }))
      const existing = (snap.data()?.rows ?? []) as unknown[]
      return setDoc(ref, { rows: [...existing, ...seed], options: snap.data()?.options ?? {}, seedVersion: 1, updatedAt: serverTimestamp(), updatedBy: user.name })
    }).catch(err => {
      console.error(err)
      toast.error(describeFirestoreError(err, 'Could not add the General stock report rows'))
    })
  }, [line, canManage, user])

  // Vitrum's Excel-format report (settings/vitrumStockReport) was first backfilled from
  // the 74 raw inventory items (one row per item, no real shipment history) — the owner
  // sent the real 17-row sheet instead and asked for that junk replaced with it. Gated by
  // seedVersion so this replace only happens once; after that, rows are whatever the sheet
  // has, hand edits included, and this effect never touches them again.
  useEffect(() => {
    if (line !== 'vitrum' || !canManage || !user) return
    const ref = doc(db, 'settings', 'vitrumStockReport')
    getDoc(ref).then(snap => {
      if (snap.data()?.seedVersion === 2) return
      const uid = () => Math.random().toString(36).slice(2, 10)
      const rows = ([
        { date: '2026-07-24', module: '-',  description: 'Vitrum New Series',                 colour: '-',     finish: '-',     input: 27, remark: 'Demo Center' },
        { date: '2026-08-12', module: '-',  description: 'Vitrum New Series',                 colour: '-',     finish: '-',     input: 7,  remark: 'Material rec against past pre-paid payment from galaxy' },
        { date: '2026-08-12', module: '6M', description: '12Touch Vitrum',                    colour: '-',     finish: '-',     input: 2,  remark: '-' },
        { date: '2026-08-12', module: '4M', description: '8Touch Vitrum',                     colour: '-',     finish: '-',     input: 2,  remark: '-' },
        { date: '2026-08-19', module: '4M', description: '6-Touch+Fan Vitrum',                 colour: 'White', finish: '-',     input: 5,  remark: '-' },
        { date: '2026-09-30', module: '4M', description: '6Touch+Light Dimm Vitrum',           colour: 'White', finish: 'Glass', input: 6,  remark: '-' },
        { date: '2026-09-30', module: '6M', description: '6Touch+Fan+Light Vitrum',            colour: 'White', finish: 'Glass', input: 1,  remark: '-' },
        { date: '2026-09-30', module: '6M', description: '6Touch+Fan+Light Vitrum',            colour: 'Black', finish: 'Glass', input: 1,  remark: '-' },
        { date: '2026-09-30', module: '6M', description: '6Touch+Fan+Light+Socket Vitrum',     colour: 'White', finish: 'Glass', input: 1,  remark: '-' },
        { date: '2026-09-30', module: '6M', description: '6Touch+Fan+Light+Socket Vitrum',     colour: 'Black', finish: 'Glass', input: 1,  remark: '-' },
        { date: '2026-09-30', module: '6M', description: '10T+Socket Vitrum',                  colour: '-',     finish: '-',     input: 2,  remark: 'Back Material Repair Return' },
        { date: '2026-09-30', module: '2M', description: '4T Virum',                           colour: '-',     finish: '-',     input: 1,  remark: 'Back Material Repair Return' },
        { date: '2026-09-30', module: '6M', description: '10T Vitrum',                          colour: '-',     finish: '-',     input: 1,  remark: 'Back Material Repair Return' },
        { date: '2026-09-30', module: '4M', description: '8T Vitrum',                           colour: '-',     finish: '-',     input: 2,  remark: 'Back Material Repair Return' },
        { date: '2026-09-30', module: '3M', description: '3T Vitrum',                           colour: '-',     finish: '-',     input: 1,  remark: 'Back Material Repair Return' },
        { date: '2026-09-30', module: '4M', description: '4T Vitrum',                           colour: '-',     finish: '-',     input: 2,  remark: 'Back Material Repair Return' },
        { date: '2026-09-30', module: '2M', description: '4T Vitrum',                           colour: '-',     finish: '-',     input: 2,  remark: 'Back Material Repair Return' },
      ] as const).map(r => ({ id: uid(), date: r.date, switchType: 'Switch-Vitrum', module: r.module, description: r.description, colour: r.colour, finish: r.finish, input: r.input, output: 0, remark: r.remark }))
      return setDoc(ref, { rows, options: snap.data()?.options ?? {}, seedVersion: 2, updatedAt: serverTimestamp(), updatedBy: user.name })
    }).catch(err => {
      console.error(err)
      toast.error(describeFirestoreError(err, 'Could not replace the Vitrum stock report'))
    })
  }, [line, canManage, user])

  // single memo — deps are all primitives + items array, no chained memos
  const { lineItems, types, materials, colors, modules, racks, filtered } = useMemo(() => {
    const scoped = line
      ? items.filter(i => (i.productLine ?? 'elysia') === line)
      : items

    const typs = Array.from(new Set(scoped.map(getItemType))).sort()
    const mats = Array.from(new Set(scoped.map(i => i.material).filter((m): m is string => !!m))).sort()
    const cols = Array.from(new Set(scoped.map(i => getItemColor(i)).filter((c): c is string => !!c))).sort()
    // Modules: switch sub-categories (1T, 4T, CITRUM, etc) for Switch, or the Single/Double Socket
    // variant recovered from the item name for Socket. Scoped to the selected Type so picking Socket
    // shows socket modules and Switch shows switch modules, never both.
    const typeScoped = typeFilter === 'ALL' ? scoped : scoped.filter(i => getItemType(i) === typeFilter)
    const mods = Array.from(new Set(typeScoped.map(getItemModule).filter(Boolean))).sort()
    const rcks = Array.from(new Set(scoped.map(i => i.location).filter((l): l is string => !!l))).sort()

    const rows = scoped.filter(item => {
      if (typeFilter !== 'ALL' && getItemType(item) !== typeFilter) return false
      if (materialFilter !== 'ALL' && item.material !== materialFilter) return false
      if (colorFilter !== 'ALL' && getItemColor(item) !== colorFilter) return false
      if (categoryFilter !== 'ALL' && getItemModule(item) !== categoryFilter) return false
      if (rackFilter !== 'ALL' && item.location !== rackFilter) return false
      if (statusFilter !== 'all' && item.stockStatus !== statusFilter) return false
      if (search) {
        const s = search.toLowerCase()
        return item.itemName.toLowerCase().includes(s) || item.itemCode.toLowerCase().includes(s)
      }
      return true
    })

    return {
      lineItems: scoped,
      types: [...STATIC_CATEGORIES, ...typs],
      materials: [...STATIC_CATEGORIES, ...mats],
      colors: [...STATIC_CATEGORIES, ...cols],
      modules: [...STATIC_CATEGORIES, ...mods],
      racks: [...STATIC_CATEGORIES, ...rcks],
      filtered: rows,
    }
  }, [items, line, typeFilter, categoryFilter, colorFilter, rackFilter, materialFilter, statusFilter, search])

  const lineLabel = line ? (line.charAt(0).toUpperCase() + line.slice(1)) : 'All'

  const handleExport = () => {
    if (line === 'elysia') {
      const rows = [
        [...STOCK_DATE_HEADERS, ...getCsvHeaders(line), 'Closing Stock', 'Stock Status'],
        ...lineItems.map(i => [
          ...stockDatesOf(i),
          getItemType(i), getItemModule(i), i.material || '', getItemColor(i) || '',
          extractRackNumber(i.location), String(i.openingStock),
          String(i.closingStock), STATUS_CONFIG[i.stockStatus].label,
        ]),
      ]
      downloadCsv(`elysia-export-${new Date().toISOString().slice(0, 10)}.csv`, buildCsv(rows))
      return
    }

    const rows = [
      [...withDatesBeforeName(getCsvHeaders(line), [...STOCK_DATE_HEADERS]), 'Closing Stock', 'Stock Status'],
      ...lineItems.map(i => [
        i.itemCode, i.category, ...stockDatesOf(i), i.itemName,
        extractRackNumber(i.location),
        String(i.openingStock), String(i.importedQty), String(i.issuedQty), String(i.reorderLevel),
        String(i.closingStock), STATUS_CONFIG[i.stockStatus].label,
      ]),
    ]
    downloadCsv(`${line ?? 'inventory'}-export-${new Date().toISOString().slice(0, 10)}.csv`, buildCsv(rows))
  }

  const handleDownloadTemplate = () => {
    if (line === 'elysia') {
      // Mirrors the simplified Add Item form: Product/Module/Material/Color/Rack/Opening Stock.
      // Item Code and Item Name are derived on import, same as manual entry.
      const itemRows = [...lineItems]
        .sort((a, b) => a.itemCode.localeCompare(b.itemCode))
        .map(i => [
          getItemType(i), getItemModule(i), i.material || '', getItemColor(i) || '',
          extractRackNumber(i.location), String(i.closingStock),
        ])

      const exampleRows = [
        ['Switch', ELYSIA_SWITCH_MODULES[0], ELYSIA_MATERIALS[0], ELYSIA_COLORS[0], '2', '10'],
        ['Socket', ELYSIA_SOCKET_MODULES[0], ELYSIA_MATERIALS[0], ELYSIA_COLORS[0], '5', '5'],
      ]

      const rows = [getRecountHeaders(line), ...itemRows, ...exampleRows]
      downloadCsv(`elysia-data-entry-template-${new Date().toISOString().slice(0, 10)}.csv`, buildCsv(rows))
      return
    }

    // Vitrum: pre-filled with every current item so a physical recount just means filling in
    // "Counted Stock" per row, instead of retyping the whole catalog from scratch.
    const itemRows = [...lineItems]
      .sort((a, b) => a.itemCode.localeCompare(b.itemCode))
      .map(i => [i.itemCode, i.category, i.itemName, extractRackNumber(i.location), String(i.closingStock), String(i.reorderLevel)])

    const exampleCategory = CATEGORIES_BY_LINE[line ?? 'vitrum']?.[0] ?? 'OTHER'
    const exampleRow = ['NEW-ITEM-CODE', exampleCategory, 'New Item Found During Count', '2', '0', '0']

    const rows = [getRecountHeaders(line), ...itemRows, exampleRow]
    downloadCsv(`${line ?? 'inventory'}-recount-template-${new Date().toISOString().slice(0, 10)}.csv`, buildCsv(rows))
  }

  const handleImportFile = async (file: File) => {
    if (!line) {
      toast.error('Open the Elysia or Vitrum page to import')
      return
    }
    setImporting(true)
    try {
      const text = await file.text()
      const rows = parseCsv(text)
      if (rows.length < 2) {
        toast.error('CSV has no data rows')
        return
      }
      const header = rows[0].map(h => h.trim().toLowerCase())
      const idx = (name: string) => header.indexOf(name.toLowerCase())

      // Elysia's simplified data-entry format: Product/Module/Material/Color/Rack/Opening Stock.
      // Item Code and Item Name are derived the same way as the Add Item form.
      if (line === 'elysia' && idx('product') !== -1 && idx('module') !== -1) {
        const iProduct = idx('product'), iModule = idx('module'), iMat2 = idx('material')
        const iColor2 = idx('color'), iRack2 = idx('rack'), iOpen2 = idx('opening stock')

        let created2 = 0, updated2 = 0, skipped2 = 0
        for (const row of rows.slice(1)) {
          const productRaw = row[iProduct]?.trim().toLowerCase()
          const product: 'switch' | 'socket' = productRaw === 'socket' ? 'socket' : 'switch'
          const module = row[iModule]?.trim()
          const color = row[iColor2]?.trim() ?? ''
          if (!module || !color) { skipped2++; continue }

          const material = row[iMat2]?.trim() ?? ''
          const location = formatRack(row[iRack2]?.trim() ?? '')
          const opening = Number(row[iOpen2]) || 0
          const itemCode = buildElysiaItemCode(module, color, material)
          const itemName = buildElysiaItemName(product, module, color)
          const category = product === 'socket' ? 'SOCKET' : module

          const existing = items.find(it => it.itemCode === itemCode && (it.productLine ?? 'elysia') === 'elysia')
          if (existing) {
            await updateDoc(doc(db, 'inventory', existing.id), {
              category, itemName, location, material, color,
              openingStock: opening, importedQty: 0, issuedQty: 0, outwardQty: 0,
              closingStock: opening, stockStatus: computeStatus(opening, existing.reorderLevel), updatedAt: serverTimestamp(),
            })
            updated2++
          } else {
            await addDoc(collection(db, 'inventory'), {
              itemCode, category, itemName, location, material, color, productLine: 'elysia',
              openingStock: opening, importedQty: 0, issuedQty: 0,
              closingStock: opening, reorderLevel: 0, stockStatus: computeStatus(opening, 0),
              createdBy: user?.id ?? 'import', createdByName: user?.name ?? 'CSV Import',
              createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
            })
            created2++
          }
        }
        toast.success(`Import done — ${created2} added, ${updated2} updated${skipped2 ? `, ${skipped2} skipped` : ''}`)
        return
      }

      const iCode = idx('item code'), iCat = idx('category'), iName = idx('item name')
      const iRack = idx('rack') !== -1 ? idx('rack') : idx('location')
      const iMat = idx('material')
      const iColor = idx('color')
      const iCounted = idx('counted stock')
      const iOpen = idx('opening stock'), iImp = idx('imported qty'), iIss = idx('issued qty'), iReorder = idx('reorder level')
      const isRecount = iCounted !== -1

      if (iCode === -1 || iName === -1) {
        toast.error('CSV must include Item Code and Item Name columns')
        return
      }

      let created = 0, updated = 0, skipped = 0
      for (const row of rows.slice(1)) {
        const itemCode = row[iCode]?.trim().toUpperCase()
        if (!itemCode) { skipped++; continue }

        const itemName = row[iName]?.trim() || itemCode
        const category = (iCat !== -1 ? row[iCat]?.trim() : '') || (CATEGORIES_BY_LINE[line]?.[0] ?? 'OTHER')
        const rackRaw = iRack !== -1 ? (row[iRack]?.trim() ?? '') : ''
        const location = formatRack(extractRackNumber(rackRaw) || rackRaw)
        const material = line === 'elysia' && iMat !== -1 ? (row[iMat]?.trim() ?? '') : ''
        const color = line === 'elysia' && iColor !== -1 ? (row[iColor]?.trim() ?? '') : ''
        const reorder = Number(row[iReorder]) || 0
        const existing = items.find(it => it.itemCode === itemCode && (it.productLine ?? 'elysia') === line)

        if (isRecount) {
          // Recount: Counted Stock is the actual physical count, so it fully replaces the running
          // ledger — opening resets to the counted number and imported/issued reset to 0.
          const counted = Number(row[iCounted]) || 0
          if (existing) {
            await updateDoc(doc(db, 'inventory', existing.id), {
              category, itemName, location, material, color,
              // A physical count replaces the whole ledger, outward included.
              openingStock: counted, importedQty: 0, issuedQty: 0, outwardQty: 0, reorderLevel: reorder,
              closingStock: counted, stockStatus: computeStatus(counted, reorder), updatedAt: serverTimestamp(),
            })
            updated++
          } else {
            await addDoc(collection(db, 'inventory'), {
              itemCode, category, itemName, location, material, color, productLine: line,
              openingStock: counted, importedQty: 0, issuedQty: 0, reorderLevel: reorder,
              closingStock: counted, stockStatus: computeStatus(counted, reorder),
              createdBy: user?.id ?? 'import', createdByName: user?.name ?? 'CSV Import',
              createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
            })
            created++
          }
          continue
        }

        const csvOpening = Number(row[iOpen]) || 0
        const csvImported = Number(row[iImp]) || 0
        const csvIssued = Number(row[iIss]) || 0

        if (existing) {
          // Imported/Issued from the CSV are deltas added on top of existing totals — opening stock is the
          // original baseline and isn't re-applied from the file on every import.
          const importedQty = existing.importedQty + csvImported
          const issuedQty = existing.issuedQty + csvIssued
          const closingStock = closingOf({ ...existing, importedQty, issuedQty })
          await updateDoc(doc(db, 'inventory', existing.id), {
            category, itemName, location, material, color,
            importedQty, issuedQty, reorderLevel: reorder,
            closingStock, stockStatus: computeStatus(closingStock, reorder), updatedAt: serverTimestamp(),
            ...(csvImported > 0 ? movementStamp('import', serverTimestamp()) : {}),
            ...(csvIssued > 0 ? movementStamp('issue', serverTimestamp()) : {}),
          })
          updated++
        } else {
          const closingStock = csvOpening + csvImported - csvIssued
          await addDoc(collection(db, 'inventory'), {
            itemCode, category, itemName, location, material, color, productLine: line,
            openingStock: csvOpening, importedQty: csvImported, issuedQty: csvIssued, reorderLevel: reorder,
            closingStock, stockStatus: computeStatus(closingStock, reorder),
            ...(csvImported > 0 ? movementStamp('import', serverTimestamp()) : {}),
            ...(csvIssued > 0 ? movementStamp('issue', serverTimestamp()) : {}),
            createdBy: user?.id ?? 'import', createdByName: user?.name ?? 'CSV Import',
            createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
          })
          created++
        }
      }
      toast.success(`Import done — ${created} added, ${updated} updated${skipped ? `, ${skipped} skipped` : ''}`)
    } catch (err) {
      toast.error('Import failed')
      console.error(err)
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="page-title">Inventory</h1>
          <p className="text-sm text-gray-500 mt-0.5">{lineLabel} · {lineItems.length} items tracked</p>
        </div>
        {canManage && (
          <div className="flex items-center gap-2 flex-wrap justify-end">
            <Button variant="ghost" size="sm" icon={<Download className="w-4 h-4" />} onClick={handleExport}>
              Export CSV
            </Button>
            {line && (
              <>
                <Button variant="ghost" size="sm" icon={<FileSpreadsheet className="w-4 h-4" />} onClick={handleDownloadTemplate}>
                  Template
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Upload className="w-4 h-4" />}
                  loading={importing}
                  onClick={() => fileInputRef.current?.click()}
                >
                  Import CSV
                </Button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv"
                  className="hidden"
                  onChange={e => {
                    const f = e.target.files?.[0]
                    if (f) handleImportFile(f)
                    e.target.value = ''
                  }}
                />
              </>
            )}
            {line === 'elysia' && (
              <Button
                variant="ghost"
                size="sm"
                icon={<FileSpreadsheet className="w-4 h-4" />}
                onClick={() => setSheetImportOpen(true)}
              >
                Import Google Sheet
              </Button>
            )}
            {line === 'elysia' && (
              <Button
                variant="ghost"
                size="sm"
                icon={<ScanLine className="w-4 h-4" />}
                onClick={() => setShowScanner(true)}
              >
                Scan Switch
              </Button>
            )}
            {line === 'curtains' && (
              <Button
                variant="ghost"
                size="sm"
                icon={<Calculator className="w-4 h-4" />}
                onClick={() => setShowCurtainDispatch(true)}
              >
                Dispatch
              </Button>
            )}
            <Button data-tour="add-btn" variant="primary" size="sm" icon={<Plus className="w-4 h-4" />} onClick={() => setShowAdd(true)}>
              Add Item
            </Button>
          </div>
        )}
      </div>

      {/* Tabs */}
      <div data-tour="inv-tabs" className="flex gap-1 border-b border-gray-800">
        {/* Which lines get the Spreadsheet tab — see SPREADSHEET_LINES. */}
        {([
          ['stock', 'Stock Table', Package],
          ...(SPREADSHEET_LINES.includes(line ?? '') ? [['sheet', 'Spreadsheet', FileSpreadsheet] as const] : []),
          ['log', 'Transaction Log', History],
        ] as const).map(([t, label, Icon]) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={cn(
              'flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors',
              tab === t ? 'border-indigo-500 text-indigo-400' : 'border-transparent text-gray-500 hover:text-gray-300'
            )}
          >
            <Icon className="w-4 h-4" />
            {label}
          </button>
        ))}
      </div>

      {tab === 'log' ? (
        <Card padding="none">
          <TransactionLog />
        </Card>
      ) : line === 'general' && tab === 'stock' && !generalOldTable ? (
        <Card padding="none">
          <div className="flex gap-1 px-4 pt-3">
            {([['report', 'Stock report (old data)'], ['so', 'SO sheet (live)']] as const).map(([k, label]) => (
              <button key={k} onClick={() => setGeneralView(k)}
                className={`text-xs px-3 py-1.5 rounded-lg border ${generalView === k ? 'border-amber-500 text-amber-300 bg-amber-900/20' : 'border-gray-700 text-gray-300 hover:border-gray-500'}`}>{label}</button>
            ))}
          </div>
          {generalView === 'so'
            ? <ElysiaSoTable line="general" canEdit={canManage} userName={user?.name ?? 'Unknown'} />
            : <ElysiaStockReport line="general" canEdit={canManage} userName={user?.name ?? 'Unknown'} onShowOldTable={() => chooseGeneralTable(true)} />}
        </Card>
      ) : line === 'vitrum' && tab === 'stock' && !vitrumOldTable ? (
        <Card padding="none">
          <div className="flex gap-1 px-4 pt-3">
            {([['report', 'Stock report (old data)'], ['so', 'SO sheet (live)']] as const).map(([k, label]) => (
              <button key={k} onClick={() => setVitrumView(k)}
                className={`text-xs px-3 py-1.5 rounded-lg border ${vitrumView === k ? 'border-amber-500 text-amber-300 bg-amber-900/20' : 'border-gray-700 text-gray-300 hover:border-gray-500'}`}>{label}</button>
            ))}
          </div>
          {vitrumView === 'so'
            ? <ElysiaSoTable line="vitrum" canEdit={canManage} userName={user?.name ?? 'Unknown'} />
            : <ElysiaStockReport line="vitrum" canEdit={canManage} userName={user?.name ?? 'Unknown'} onShowOldTable={() => chooseVitrumTable(true)} />}
        </Card>
      ) : line === 'ariss' && tab === 'stock' && !arissOldTable ? (
        <Card padding="none">
          <ElysiaStockReport line="ariss" canEdit={canManage} userName={user?.name ?? 'Unknown'} onShowOldTable={() => chooseArissTable(true)} />
        </Card>
      ) : line === 'curtains' && tab === 'stock' && !curtainsOldTable ? (
        <Card padding="none">
          <ElysiaStockReport line="curtains" canEdit={canManage} userName={user?.name ?? 'Unknown'} onShowOldTable={() => chooseCurtainsTable(true)} />
        </Card>
      ) : (line ?? 'elysia') === 'elysia' && tab === 'stock' && !elysiaOldTable ? (
        <Card padding="none">
          <div className="flex gap-1 px-4 pt-3">
            {([['report', 'Stock report (old data)'], ['so', 'SO sheet (live)']] as const).map(([k, label]) => (
              <button key={k} onClick={() => setElysiaView(k)}
                className={`text-xs px-3 py-1.5 rounded-lg border ${elysiaView === k ? 'border-amber-500 text-amber-300 bg-amber-900/20' : 'border-gray-700 text-gray-300 hover:border-gray-500'}`}>{label}</button>
            ))}
          </div>
          {elysiaView === 'so'
            ? <ElysiaSoTable canEdit={canManage} userName={user?.name ?? 'Unknown'} />
            : <ElysiaStockReport canEdit={canManage} userName={user?.name ?? 'Unknown'} onShowOldTable={() => chooseElysiaTable(true)} />}
        </Card>
      ) : line === 'lights' && tab === 'stock' && lightsView === 'so' ? (
        <Card padding="none">
          <div className="flex gap-1 px-4 pt-3">
            {([['report', 'Stock table (old data)'], ['so', 'SO sheet (live)']] as const).map(([k, label]) => (
              <button key={k} onClick={() => setLightsView(k)}
                className={`text-xs px-3 py-1.5 rounded-lg border ${lightsView === k ? 'border-amber-500 text-amber-300 bg-amber-900/20' : 'border-gray-700 text-gray-300 hover:border-gray-500'}`}>{label}</button>
            ))}
          </div>
          <ElysiaSoTable line="lights" canEdit={canManage} userName={user?.name ?? 'Unknown'} />
        </Card>
      ) : (
        <>
          {line === 'lights' && tab === 'stock' && (
            <Card padding="none"><div className="flex gap-1 px-4 pt-3">
            {([['report', 'Stock table (old data)'], ['so', 'SO sheet (live)']] as const).map(([k, label]) => (
              <button key={k} onClick={() => setLightsView(k)}
                className={`text-xs px-3 py-1.5 rounded-lg border ${lightsView === k ? 'border-amber-500 text-amber-300 bg-amber-900/20' : 'border-gray-700 text-gray-300 hover:border-gray-500'}`}>{label}</button>
            ))}
          </div></Card>
          )}
          {(line ?? 'elysia') === 'elysia' && tab === 'stock' && (
            <div className="flex items-center justify-between rounded-lg border border-amber-700/40 bg-amber-900/10 px-3 py-2 text-xs text-amber-200">
              <span>You are looking at the original stock table.</span>
              <button onClick={() => chooseElysiaTable(false)} className="px-3 py-1 rounded-lg border border-amber-600/60 hover:border-amber-400">Show the Excel-format table</button>
            </div>
          )}
          {line === 'general' && tab === 'stock' && (
            <div className="flex items-center justify-between rounded-lg border border-amber-700/40 bg-amber-900/10 px-3 py-2 text-xs text-amber-200">
              <span>You are looking at the original stock table.</span>
              <button onClick={() => chooseGeneralTable(false)} className="px-3 py-1 rounded-lg border border-amber-600/60 hover:border-amber-400">Show the Excel-format table</button>
            </div>
          )}
          {line === 'vitrum' && tab === 'stock' && (
            <div className="flex items-center justify-between rounded-lg border border-amber-700/40 bg-amber-900/10 px-3 py-2 text-xs text-amber-200">
              <span>You are looking at the original stock table.</span>
              <button onClick={() => chooseVitrumTable(false)} className="px-3 py-1 rounded-lg border border-amber-600/60 hover:border-amber-400">Show the Excel-format table</button>
            </div>
          )}
          {line === 'ariss' && tab === 'stock' && (
            <div className="flex items-center justify-between rounded-lg border border-amber-700/40 bg-amber-900/10 px-3 py-2 text-xs text-amber-200">
              <span>You are looking at the original stock table.</span>
              <button onClick={() => chooseArissTable(false)} className="px-3 py-1 rounded-lg border border-amber-600/60 hover:border-amber-400">Show the Excel-format table</button>
            </div>
          )}
          {line === 'curtains' && tab === 'stock' && (
            <div className="flex items-center justify-between rounded-lg border border-amber-700/40 bg-amber-900/10 px-3 py-2 text-xs text-amber-200">
              <span>You are looking at the original stock table.</span>
              <button onClick={() => chooseCurtainsTable(false)} className="px-3 py-1 rounded-lg border border-amber-600/60 hover:border-amber-400">Show the Excel-format table</button>
            </div>
          )}
          {/* Filters */}
          <div data-tour="filters" className="flex flex-col sm:flex-row gap-3">
            {/* Search */}
            <div className="relative flex-1 max-w-xs">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" />
              <input
                className="form-input pl-9"
                placeholder="Search item name or code…"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
            </div>
            {/* Status pills */}
            <div className="flex gap-2 flex-wrap">
              {(['all', 'in_stock', 'low_stock', 'out_of_stock'] as const).map(s => (
                <button
                  key={s}
                  onClick={() => setStatusFilter(s)}
                  className={cn(
                    'text-xs px-3 py-1.5 rounded-full font-medium transition-colors border',
                    statusFilter === s
                      ? 'bg-indigo-600 border-indigo-500 text-white'
                      : 'border-gray-700 text-gray-400 hover:border-gray-600'
                  )}
                >
                  {s === 'all' ? 'All' : STATUS_CONFIG[s].label}
                </button>
              ))}
            </div>
          </div>

          {/* Type chips (Switch / Socket) */}
          {types.length > 1 && (
            <div>
              <p className="text-[11px] font-medium text-gray-300 uppercase tracking-wider mb-1.5">Type</p>
              <div className="flex gap-2 flex-wrap">
                {types.map(t => (
                  <button
                    key={t}
                    onClick={() => setTypeFilter(t)}
                    className={cn(
                      'text-xs px-3 py-1 rounded-lg font-medium transition-colors border',
                      typeFilter === t
                        ? 'border-pink-500 text-pink-400 bg-pink-900/20'
                        : 'border-gray-800 text-gray-200 hover:border-gray-600 hover:text-white'
                    )}
                  >
                    {t}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Material chips */}
          {materials.length > 1 && (
            <div>
              <p className="text-[11px] font-medium text-gray-300 uppercase tracking-wider mb-1.5">Material</p>
              <div className="flex gap-2 flex-wrap">
                {materials.map(mat => (
                  <button
                    key={mat}
                    onClick={() => setMaterialFilter(mat)}
                    className={cn(
                      'text-xs px-3 py-1 rounded-lg font-medium transition-colors border',
                      materialFilter === mat
                        ? 'border-purple-500 text-purple-400 bg-purple-900/20'
                        : 'border-gray-800 text-gray-200 hover:border-gray-600 hover:text-white'
                    )}
                  >
                    {mat}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Color chips */}
          {colors.length > 1 && (
            <div>
              <p className="text-[11px] font-medium text-gray-300 uppercase tracking-wider mb-1.5">Color</p>
              <div className="flex gap-2 flex-wrap">
                {colors.map(col => (
                  <button
                    key={col}
                    onClick={() => setColorFilter(col)}
                    className={cn(
                      'text-xs px-3 py-1 rounded-lg font-medium transition-colors border',
                      colorFilter === col
                        ? 'border-indigo-500 text-indigo-400 bg-indigo-900/20'
                        : 'border-gray-800 text-gray-200 hover:border-gray-600 hover:text-white'
                    )}
                  >
                    {col}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Module chips (1T, 4T, CITRUM, etc) */}
          {modules.length > 1 && (
            <div>
              <p className="text-[11px] font-medium text-gray-300 uppercase tracking-wider mb-1.5">Module</p>
              <div className="flex gap-2 flex-wrap">
                {modules.map(mod => (
                  <button
                    key={mod}
                    onClick={() => setCategoryFilter(mod)}
                    className={cn(
                      'text-xs px-3 py-1 rounded-lg font-medium transition-colors border',
                      categoryFilter === mod
                        ? 'border-yellow-500 text-yellow-400 bg-yellow-900/20'
                        : 'border-gray-800 text-gray-200 hover:border-gray-600 hover:text-white'
                    )}
                  >
                    {mod}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Rack chips */}
          {racks.length > 1 && (
            <div>
              <p className="text-[11px] font-medium text-gray-300 uppercase tracking-wider mb-1.5">Rack</p>
              <div className="flex gap-2 flex-wrap">
                {racks.map(rack => (
                  <button
                    key={rack}
                    onClick={() => setRackFilter(rack)}
                    className={cn(
                      'text-xs px-3 py-1 rounded-lg font-medium transition-colors border',
                      rackFilter === rack
                        ? 'border-green-500 text-green-400 bg-green-900/20'
                        : 'border-gray-800 text-gray-200 hover:border-gray-600 hover:text-white'
                    )}
                  >
                    {rack}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Table */}
          <div data-tour="stock-table"><Card padding="none">
            {loading ? (
              <div className="p-12 text-center text-sm text-gray-600">Loading inventory…</div>
            ) : tab === 'sheet' ? (
              /* Same filters, same rows — an editable grid instead of a read-only
                 table. Sits inside this branch so the filter bar above applies to
                 both views rather than being duplicated. */
              <ElysiaSpreadsheet
                items={filtered}
                allItems={lineItems}
                canEdit={canManage}
                userId={user?.id ?? ''}
                userName={user?.name ?? 'Unknown'}
                productLine={line ?? 'elysia'}
              />
            ) : filtered.length === 0 ? (
              <div className="p-12 text-center">
                <Package className="w-10 h-10 text-gray-700 mx-auto mb-3" />
                <p className="text-sm text-gray-500">No items found</p>
                {canManage && <p className="text-xs text-gray-600 mt-1">Add your first item using the button above</p>}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-800">
                      {['Code', 'Category', ...STOCK_DATE_HEADERS, 'Item Name', 'Color', 'Material', 'Rack', 'Opening', 'Imported', 'Issued', 'Closing', 'Reorder', 'Status', ''].map(h => (
                        <th
                          key={h}
                          className={cn(
                            'px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap',
                            h === 'Code' && 'sticky left-0 z-20 bg-gray-900 border-r border-gray-800'
                          )}
                        >
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-800/50">
                    {filtered.map(item => {
                      const cfg = STATUS_CONFIG[item.stockStatus]
                      return (
                        <tr key={item.id} className="hover:bg-gray-800/30 transition-colors group">
                          <td className="px-4 py-3 text-xs font-mono text-gray-300 whitespace-nowrap sticky left-0 z-10 bg-gray-900 group-hover:bg-gray-800 border-r border-gray-800 transition-colors">{item.itemCode}</td>
                          <td className="px-4 py-3">
                            <span className="text-xs px-2 py-0.5 rounded bg-gray-800 text-gray-400 font-medium">{item.category}</span>
                          </td>
                          {stockDatesOf(item).map((d, k) => (
                            <td key={STOCK_DATE_HEADERS[k]} className={cn('px-4 py-3 text-xs whitespace-nowrap', k === 0 ? 'text-gray-300' : k === 1 ? 'text-green-400' : 'text-red-400')}>{d || '—'}</td>
                          ))}
                          <td className="px-4 py-3 text-xs font-medium text-gray-200 max-w-[200px]">{item.itemName}</td>
                          <td className="px-4 py-3 text-xs text-gray-100">{getItemColor(item) || '—'}</td>
                          <td className="px-4 py-3 text-xs text-gray-100">{item.material || '—'}</td>
                          <td className="px-4 py-3 text-xs text-gray-100">
                            {editingLocation?.id === item.id ? (
                              <input
                                autoFocus
                                type="number"
                                min="0"
                                className="form-input py-0.5 px-2 text-xs w-20"
                                value={editingLocation.value}
                                onChange={e => setEditingLocation({ id: item.id, value: e.target.value })}
                                onBlur={() => saveLocation(item.id, editingLocation.value)}
                                onKeyDown={e => {
                                  if (e.key === 'Enter') saveLocation(item.id, editingLocation.value)
                                  if (e.key === 'Escape') setEditingLocation(null)
                                }}
                              />
                            ) : (
                              <span
                                onClick={() => setEditingLocation({ id: item.id, value: extractRackNumber(item.location) })}
                                className="cursor-pointer hover:text-gray-300 border-b border-dashed border-gray-700 hover:border-gray-500 transition-colors"
                                title="Click to edit rack"
                              >
                                {extractRackNumber(item.location) || '—'}
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-xs text-gray-100 text-right">{item.openingStock}</td>
                          <td className="px-4 py-3 text-xs text-green-400 font-medium text-right">{item.importedQty}</td>
                          <td className="px-4 py-3 text-xs text-red-400 font-medium text-right">{item.issuedQty}</td>
                          <td className="px-4 py-3 text-right">
                            <span className={cn(
                              'text-sm font-bold px-2 py-0.5 rounded',
                              item.stockStatus === 'out_of_stock' ? 'bg-red-900/40 text-red-300' :
                              item.stockStatus === 'low_stock'    ? 'bg-yellow-900/40 text-yellow-300' :
                                                                    'bg-green-900/40 text-green-300'
                            )}>
                              {item.closingStock}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-xs text-gray-100 text-right">{item.reorderLevel}</td>
                          <td className="px-4 py-3">
                            <Badge color={cfg.color} bg={cfg.bg}>
                              <span className={cn('w-1.5 h-1.5 rounded-full mr-1.5 inline-block', cfg.dot)} />
                              {cfg.label}
                            </Badge>
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-1.5 opacity-0 group-hover:opacity-100 transition-opacity">
                              {canManage && (
                                <button
                                  onClick={() => setStockModal({ item, type: 'import' })}
                                  title="Stock In"
                                  className="flex items-center gap-1 text-xs px-2 py-1 rounded bg-green-900/30 text-green-400 hover:bg-green-900/50 transition-colors"
                                >
                                  <ArrowDownCircle className="w-3.5 h-3.5" /> In
                                </button>
                              )}
                              {canIssue && (
                                <button
                                  onClick={() => setStockModal({ item, type: 'issue' })}
                                  title="Issue Stock"
                                  disabled={item.closingStock <= 0}
                                  className={cn(
                                    'flex items-center gap-1 text-xs px-2 py-1 rounded transition-colors',
                                    item.closingStock > 0
                                      ? 'bg-red-900/30 text-red-400 hover:bg-red-900/50'
                                      : 'bg-gray-800 text-gray-600 cursor-not-allowed'
                                  )}
                                >
                                  <ArrowUpCircle className="w-3.5 h-3.5" /> Out
                                </button>
                              )}
                              {canManage && (
                                <button
                                  onClick={() => setEditingItem(item)}
                                  title="Edit Item"
                                  className="flex items-center gap-1 text-xs px-2 py-1 rounded bg-gray-800 text-gray-400 hover:bg-indigo-900/50 hover:text-indigo-400 transition-colors"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                              )}
                              {canDelete && (
                                <button
                                  onClick={() => handleDeleteItem(item)}
                                  title="Delete Item"
                                  className="flex items-center gap-1 text-xs px-2 py-1 rounded bg-gray-800 text-gray-400 hover:bg-red-900/50 hover:text-red-400 transition-colors"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card></div>
        </>
      )}

      {/* Modals */}
      {showAdd && user && (
        <AddItemModal onClose={() => setShowAdd(false)} userId={user.id} userName={user.name} line={line} items={items} />
      )}
      {stockModal && user && (
        <StockModal
          item={stockModal.item}
          type={stockModal.type}
          onClose={() => setStockModal(null)}
          userId={user.id}
          userName={user.name}
        />
      )}
      {editingItem && (
        <EditItemModal item={editingItem} onClose={() => setEditingItem(null)} />
      )}
      {showScanner && (
        <ScannerModal
          items={lineItems}
          onConfirm={(item, action) => setStockModal({ item, type: action })}
          onClose={() => setShowScanner(false)}
        />
      )}
      {showCurtainDispatch && (
        <CurtainDispatchModal onClose={() => setShowCurtainDispatch(false)} />
      )}
      {sheetImportOpen && (
        <SheetImportModal
          items={lineItems}
          userId={user?.id ?? ''}
          userName={user?.name ?? 'Unknown'}
          onClose={() => setSheetImportOpen(false)}
        />
      )}
    </div>
  )
}
