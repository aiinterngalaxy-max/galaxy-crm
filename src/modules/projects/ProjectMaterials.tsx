import { useState, useEffect, useRef, useMemo } from 'react'
import { Package, Upload, Truck, X, AlertTriangle, Check, Trash2, Palette, Undo2, Plus, RefreshCw } from 'lucide-react'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import {
  db, collection, doc, addDoc, updateDoc, onSnapshot, query, orderBy,
  serverTimestamp, runTransaction, getDocs, writeBatch, arrayUnion, increment,
} from '../../lib/firebase'
import { ColorsModal, emptyColorSelections, type ColorSelections } from './ColorsModal'
import type { InventoryItem, StockStatus } from '../../types'
import { formatCurrency } from '../../lib/utils'
import toast from 'react-hot-toast'
import { cn } from '../../lib/utils'
import { closingOf, movementStamp } from '../../lib/stock'
import { extractQuotationPdf, dimensionToFeet, type Dimension, type QuotationExtractionResult, type QuotationItem } from '../../lib/quotationPdfExtraction'
import { QuotationReviewModal } from './QuotationReviewModal'
import { fetchSoSheet } from '../../lib/soSheetParse'
import { useSoStock } from '../../lib/soStock'

// ─── Types ───────────────────────────────────────────────────────────────────────

interface OrderItem {
  id: string
  itemId: string
  itemCode: string
  itemName: string
  unitPrice: number
  orderedQty: number
  deliveredQty: number
  addedQty?: number // total units the client added on after the original order
  addOnLog?: { qty: number; note?: string; by?: string; date?: string }[]
  source?: string // 'sheet' when the row came from the live SO sheet
}

type CurtainMotorType = 'standard' | 'tabular'
type CurtainRemote    = '1ch' | '2ch' | 'tab' | 'none'
type CurtainKaan      = 'big' | 'small'

interface MappingRow {
  csvLabel: string          // raw text from the CSV (panel name or code)
  orderedQty: number
  unitPrice: number
  // Elysia fields
  module: string            // resolved/chosen Elysia module, '' if unresolved
  material: string          // defaults to Aluminium
  color: string             // defaults to Grey
  auto: boolean             // whether module was auto-resolved
  // Curtain fields
  isCurtain: boolean
  curtainType?: CurtainMotorType   // standard | tabular (for motor rows)
  curtainFeet?: number             // track length in feet (motor rows)
  curtainRemote?: CurtainRemote    // remote choice (motor rows)
  curtainKaan?: CurtainKaan        // kaan type (standard motor rows)
  curtainDirectQty?: number        // for remote/controller rows: dispatch directly
  curtainInventoryCode?: string    // itemCode to dispatch directly
  // Generic fields — for rows that are neither a recognized Elysia panel nor a
  // curtain item (e.g. "IR-RF Controller", "Hub for controlling all devices").
  // These pass straight through as a named inventory item, no Module/Material/
  // Colour needed, so nothing gets stuck waiting on a manual pick.
  isGeneric?: boolean
  genericItemCode?: string
  genericItemName?: string
  // Delivery status as stated on the quotation itself (a "Status"/"Delivered"
  // column) — 'delivered' pre-fills deliveredQty and deducts stock on import
  // exactly like a manual dispatch; undefined/'pending' leaves it pending,
  // same as before. Editable per-row in the review step in case the AI misreads it.
  deliveredStatus?: 'delivered' | 'pending'
  // Room + dimensions + everything else the quotation stated for this row,
  // carried through for traceability on the resulting orderItems docs —
  // display/record-keeping only, does not change which productLine/dispatch
  // path a row takes. Zero data loss means none of this gets dropped just
  // because the existing Elysia/Curtain/Generic dispatch logic doesn't need
  // it to decide what to create.
  room?: string
  width?: Dimension | null
  height?: Dimension | null
  length?: Dimension | null
  description?: string
  discount?: number | null
  tax?: number | null
  statedAmount?: number | null      // the PDF's own printed line total, kept verbatim even if it disagrees with qty×rate
}

// ─── Curtain detection ─────────────────────────────────────────────────────────

function suggestBelt(feet: number): number {
  if (feet <= 10) return 7
  if (feet <= 12) return 8
  if (feet <= 15) return 9.5
  if (feet <= 20) return 12
  return Math.ceil(feet * 0.62)
}

function detectCurtainRow(label: string): Partial<MappingRow> | null {
  const up = label.toUpperCase()
  // Tabular motor
  if (up.includes('GS/CM/003') || (up.includes('TABULAR') && up.includes('MOTOR'))) {
    return { isCurtain: true, curtainType: 'tabular', curtainFeet: 0, curtainRemote: 'none', curtainKaan: 'small' }
  }
  // Standard motor (5-wire / wifi)
  if (up.includes('GS/CM/001') || up.includes('GS/CM/002') || (up.includes('CURTAIN') && up.includes('MOTOR'))) {
    return { isCurtain: true, curtainType: 'standard', curtainFeet: 0, curtainRemote: 'none', curtainKaan: 'small' }
  }
  // Single channel remote / controller
  if (up.includes('GS/CM/004') || (up.includes('SINGLE') && up.includes('CHANNEL'))) {
    return { isCurtain: true, curtainInventoryCode: '1 CH REMOTE' }
  }
  // Double channel remote
  if (up.includes('GS/CM/005') || (up.includes('DOUBLE') && up.includes('CHANNEL'))) {
    return { isCurtain: true, curtainInventoryCode: '2 CH REMOTE' }
  }
  return null
}

function calcCurtainLines(row: MappingRow): Array<{ itemCode: string; qty: number; label: string }> {
  if (!row.isCurtain) return []
  // Direct-dispatch items (remotes/controllers)
  if (row.curtainInventoryCode) return [{ itemCode: row.curtainInventoryCode, qty: row.orderedQty, label: row.csvLabel }]
  if (!row.curtainType || !row.curtainFeet) return []

  const f      = row.curtainFeet
  const motors = f <= 19 ? 1 : 2
  const lines: Array<{ itemCode: string; qty: number; label: string }> = []

  if (row.curtainType === 'standard') {
    lines.push({ itemCode: 'MOTOR',         qty: motors,     label: 'Motor' })
    lines.push({ itemCode: 'RUNNERS(Pack)', qty: f * 3,      label: 'Runners' })
    lines.push({ itemCode: 'CARRIERS',      qty: motors,     label: 'Carriers' })
    lines.push({ itemCode: 'BRACKET',       qty: motors * 4, label: 'Bracket' })
    lines.push({ itemCode: row.curtainKaan === 'big' ? 'BIG KAAN' : 'SMALL KAAN', qty: motors * 2, label: 'Kaan' })
    lines.push({ itemCode: 'BELT',          qty: suggestBelt(f), label: 'Belt' })
  } else {
    lines.push({ itemCode: 'TABULAR', qty: motors, label: 'Tabular Motor' })
    lines.push({ itemCode: 'TABULAR HOOK [PAIR]', qty: motors * 2, label: 'Tabular Hook' })
  }

  if (row.curtainRemote && row.curtainRemote !== 'none') {
    const map: Record<string, string> = { '1ch': '1 CH REMOTE', '2ch': '2 CH REMOTE', 'tab': 'TAB REMOTE' }
    lines.push({ itemCode: map[row.curtainRemote], qty: 1, label: 'Remote' })
  }

  return lines
}

function computeStatus(closing: number, reorder: number): StockStatus {
  if (closing <= 0) return 'out_of_stock'
  if (closing <= reorder) return 'low_stock'
  return 'in_stock'
}

// ─── Elysia module/code generation (mirrors InventoryPage.tsx's Add Item logic) ──

const ELYSIA_SWITCH_MODULES = ['1T', '2T', '3T', '4T', 'D/T Knob', 'Music Knob', '4T LCD', '6T', '8T', 'Multifunctional Switch', 'Multifunctional Type-C']
const ELYSIA_SOCKET_MODULES = ['Single Socket USB C', 'Single Socket 5Pin', 'Single Socket 3Pin', 'Double Socket USB C', 'Double Socket 5Pin', 'Apple Wire Socket']
const ELYSIA_MODULES = [...ELYSIA_SWITCH_MODULES, ...ELYSIA_SOCKET_MODULES]
const ELYSIA_MATERIALS = ['Aluminium', 'Skin', 'PC']
const ELYSIA_COLORS = ['Grey', 'Black', 'White', 'Blue', 'Red', 'Gold', 'Silver', 'Brown', 'Orange']

function isSocketModule(module: string): boolean {
  return ELYSIA_SOCKET_MODULES.some(m => m.toUpperCase() === module.toUpperCase())
}

function buildElysiaItemName(module: string, color: string): string {
  const c = color.trim()
  if (isSocketModule(module)) return `${module.toUpperCase()} ${c}`.trim()
  if (module === '4T LCD') return `4 TOUCH LCD ${c}`.trim()
  if (/^\d+T$/.test(module)) {
    const n = module.replace(/[^0-9]/g, '')
    return `${n} TOUCH ${c}`.trim()
  }
  return `${module.toUpperCase()} ${c}`.trim()
}

function buildElysiaItemCode(module: string, color: string, material: string): string {
  return [module.trim().toUpperCase(), color.trim().toUpperCase(), material.trim().toUpperCase()].filter(Boolean).join('-')
}

// Reverse: figure out an existing item's module from its category/name (category = module for
// switches, but is always literally "SOCKET" for sockets — recover the real module from the name).
function moduleOfItem(item: InventoryItem): string {
  if (item.category.toUpperCase() !== 'SOCKET') return item.category
  return ELYSIA_SOCKET_MODULES.find(m => item.itemName.toUpperCase().startsWith(m.toUpperCase())) ?? ''
}

// ─── Panel name → Module dictionary ──────────────────────────────────────────────
// Translates quotation sheet "Panel" descriptions (sales copy) into actual inventory modules.
// Exact-match only on a normalized string — no fuzzy guessing, unmapped rows need a manual pick.

function normalizePanelName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ')
}

const PANEL_DICTIONARY: Record<string, string> = {
  // 1T
  [normalizePanelName('Zero fire 1 Key Switch')]: '1T',
  // 2T
  [normalizePanelName('Zero fire 2 key switches')]: '2T',
  [normalizePanelName('Zero fire 2 key switch')]: '2T',
  // 3T
  [normalizePanelName('Zero fire 3 key switches')]: '3T',
  [normalizePanelName('Zero fire 3 key switch')]: '3T',
  // 4T
  [normalizePanelName('Zero fire 4 key switches')]: '4T',
  [normalizePanelName('Zero fire 4 key switch')]: '4T',
  // 4T LCD
  [normalizePanelName('Zero-fire 4 -key switch (4-way load control)')]: '4T LCD',
  [normalizePanelName('Zero-fire 4 -key switch( 4-way load)')]: '4T LCD',
  [normalizePanelName('Zero-fire 4 -key switch (4-way load)')]: '4T LCD',
  // 6T
  [normalizePanelName('Zero-fire 6-key switches (2-way scenario + 4-way load control)')]: '6T',
  [normalizePanelName('Zero-fire 6-switch (2-scenario + 4-load)')]: '6T',
  // 8T
  [normalizePanelName('Zero-fire 8-key switches (4-way scenario + 4-way load control)')]: '8T',
  [normalizePanelName('Zero-fire 8-switch (4-scenario + 4-load)')]: '8T',
  // D/T Knob
  [normalizePanelName('Galaxy Intelligent Dimming Switch With 2 Way Composite Switch')]: 'D/T Knob',
  [normalizePanelName('Intelligent Dimming Switch With Knob')]: 'D/T Knob',
  // Sockets
  [normalizePanelName('Single Socket - USB')]: 'Single Socket USB C',
  [normalizePanelName('Single Socket')]: 'Single Socket USB C',
  [normalizePanelName('Double Socket - USB')]: 'Double Socket USB C',
  [normalizePanelName('Double Socket')]: 'Double Socket USB C',
  [normalizePanelName('Flexi Wired Charger USB + C')]: 'Apple Wire Socket',
  [normalizePanelName('Wired Charger (USB + C)')]: 'Apple Wire Socket',
  // "Galaxy Intelligent Fan Controller With 1 Switch" intentionally left unmapped for now.
}

// Dispatching more than the quotation quantity is allowed: the extra shows beside Ordered as "+N" and is
// simply overwritten (recomputed) on every dispatch — extra = delivered beyond the quotation qty.
function dispatchPatch(order: OrderItem, newDelivered: number) {
  const base = order.orderedQty - (order.addedQty ?? 0)
  const added = Math.max(order.addedQty ?? 0, newDelivered - base, 0)
  return { deliveredQty: newDelivered, orderedQty: base + added, addedQty: added }
}

interface ProjectMaterialsProps {
  projectId: string
  projectCode: string
  canManage: boolean
  userId: string
  userName: string
  /** SO / quotation sheet link — when set, order items live-sync from it. */
  soLink?: string
  /** Called after each successful sync with the sheet's grand total / pending balance. */
  onSoTotals?: (t: { total: number; pending: number | null; received?: number | null }) => void
}

const SO_SYNC_INTERVAL_MS = 60_000

export function ProjectMaterials({ projectId, projectCode, canManage, userId, userName, soLink, onSoTotals }: ProjectMaterialsProps) {
  const [inventory, setInventory] = useState<InventoryItem[]>([])
  const [orderItems, setOrderItems] = useState<OrderItem[]>([])
  const [mapping, setMapping] = useState<MappingRow[] | null>(null)
  const [importing, setImporting] = useState(false)
  const [dispatchTarget, setDispatchTarget] = useState<OrderItem | null>(null)
  const [returnTarget, setReturnTarget] = useState<OrderItem | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [bulkDispatchOpen, setBulkDispatchOpen] = useState(false)
  const [showAddItem, setShowAddItem] = useState(false)
  const [parsingFile, setParsingFile] = useState(false)
  const [parsingProgress, setParsingProgress] = useState('')
  const [quotationExtraction, setQuotationExtraction] = useState<QuotationExtractionResult | null>(null)
  const [colorSelections, setColorSelections] = useState<ColorSelections>(emptyColorSelections)
  const [showColorsModal, setShowColorsModal] = useState(false)
  const [savingColors, setSavingColors] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const [syncing, setSyncing] = useState(false)
  const [lastSynced, setLastSynced] = useState<Date | null>(null)
  const [syncError, setSyncError] = useState('')
  const [loaded, setLoaded] = useState({ inv: false, orders: false })
  const syncingRef = useRef(false)
  const projectTotals = useRef<{ total: number | null; pending: number | null; received: number | null }>({ total: null, pending: null, received: null })
  // Item codes the user deleted from a sheet-linked order. The live sync skips these so a deleted row
  // does not reappear on the next sync; "Restore deleted" clears the list.
  const ignoredCodesRef = useRef<string[]>([])
  const [ignoredCount, setIgnoredCount] = useState(0)

  useEffect(() => {
    const unsubInv = onSnapshot(query(collection(db, 'inventory'), orderBy('itemCode')), snap => {
      setInventory(snap.docs.map(d => ({ id: d.id, ...d.data() }) as InventoryItem))
      setLoaded(l => ({ ...l, inv: true }))
    })
    const unsubOrders = onSnapshot(query(collection(db, 'projects', projectId, 'orderItems'), orderBy('itemName')), snap => {
      setOrderItems(snap.docs.map(d => ({ id: d.id, ...d.data() }) as OrderItem))
      setLoaded(l => ({ ...l, orders: true }))
    })
    const unsubProject = onSnapshot(doc(db, 'projects', projectId), snap => {
      const saved = snap.data()?.colorSelections as ColorSelections | undefined
      projectTotals.current = { total: snap.data()?.totalValue ?? null, pending: snap.data()?.soPendingAmount ?? null, received: snap.data()?.soReceivedAmount ?? null }
      const ignored = (snap.data()?.soIgnoredCodes as string[] | undefined) ?? []
      ignoredCodesRef.current = ignored
      setIgnoredCount(ignored.length)
      setColorSelections(saved ?? emptyColorSelections)
    })
    return () => { unsubInv(); unsubOrders(); unsubProject() }
  }, [projectId])

  const saveColorSelections = async (value: ColorSelections) => {
    setSavingColors(true)
    try {
      await updateDoc(doc(db, 'projects', projectId), { colorSelections: value, updatedAt: serverTimestamp() })
      toast.success('Colors saved')
      setShowColorsModal(false)
    } catch (err) {
      toast.error('Failed to save colors')
      console.error(err)
    } finally {
      setSavingColors(false)
    }
  }

  // Removing a single chip from the summary row saves immediately — no need
  // to reopen the modal just to uncheck one color.
  const removeColor = (group: 'elysiaAluminum' | 'elysiaSkin' | 'vitrumGlass', value: string) => {
    saveColorSelections({ ...colorSelections, [group]: colorSelections[group].filter(v => v !== value) })
  }
  const removeFinish = (key: 'icons' | 'noIcons') => {
    saveColorSelections({ ...colorSelections, [key]: false })
  }

  const hasColorSelections =
    colorSelections.elysiaAluminum.length > 0 || colorSelections.elysiaSkin.length > 0 ||
    colorSelections.vitrumGlass.length > 0 || colorSelections.icons || colorSelections.noIcons

  const invById = useMemo(() => new Map(inventory.map(i => [i.id, i])), [inventory])
  // Stock comes from the SO Google Sheets (Elysia / Vitrum / Lights inventory pages). An item the sheets don't
  // list falls back to the old inventory record, so a missing row never blocks a delivery.
  const soStock = useSoStock()
  const stockOf = (o: { itemId: string; itemCode: string; itemName: string }): number => {
    const inv = invById.get(o.itemId)
    return soStock.lookup(o.itemCode, o.itemName, inv?.itemCode, inv?.itemName) ?? inv?.closingStock ?? 0
  }
  /** true when this item's stock is read from the sheets: the old inventory record is then left untouched */
  const fromSheet = (o: { itemId: string; itemCode: string; itemName: string }): boolean => {
    const inv = invById.get(o.itemId)
    return soStock.lookup(o.itemCode, o.itemName, inv?.itemCode, inv?.itemName) !== undefined
  }

  // ── PDF upload → full-document fetch, then resolve to mapping rows ───────────
  // Stage 1 (extractQuotationPdf, src/lib/quotationPdfExtraction.ts): reads
  // every page, room/category/dimension-tagged, validated — shown in
  // QuotationReviewModal for the user to check/correct before anything is
  // resolved against inventory. Stage 2 (resolveExtractionToMapping below):
  // the same resolution logic PDF/CSV rows have always used —
  //  - Exact: the label matches a real inventory item's code or name directly.
  //  - Curtain: the label matches a known curtain product code/description.
  //  - Quotation: the label is a Panel description — resolved via the
  //    Panel→Module dictionary, with Material/Color defaulting to Aluminium/Grey.
  //  - Generic: anything else passes through as a plain named item.
  const handleFile = async (file: File) => {
    setParsingFile(true)
    setParsingProgress('Starting…')
    try {
      // Reading the whole document 3 full times (see quotationPdfExtraction.ts)
      // genuinely takes a few minutes on a longer PDF — a live progress line
      // (which page, which of the 3 passes) so the button doesn't just look
      // frozen the whole time, requested after that duration surprised someone
      // uploading a 10-page quotation.
      const result = await extractQuotationPdf(file, setParsingProgress)
      if (!result.items.length) {
        // Zero items can mean the PDF genuinely has none, OR that every chunk
        // failed to reach the AI (Groq rate-limited and the local Qwen fallback
        // unreachable) — the latter is a service outage, not an empty document,
        // and telling the user "no line items found" sends them chasing the
        // wrong problem (re-checking/re-exporting a PDF that was never the issue).
        const allChunksFailed = result.issues.length > 0 && result.issues.every(i => i.kind === 'chunk_failed')
        // Show the FIRST chunk's own real failure reason (now that
        // quotationPdfExtraction.ts's chunkFailures carries the actual
        // error text through — see runOnePass's lastError) rather than
        // this one hardcoded sentence for every possible cause. Groq's
        // rate-limit response states the exact wait when that's why every
        // attempt failed; a bare "AI service unavailable" tells someone
        // with no access to Groq's own dashboard nothing about whether
        // retrying in a minute will help or whether it's a harder daily
        // quota exhaustion that won't clear for hours.
        toast.error(
          allChunksFailed
            ? result.issues[0].message
            : 'No line items with a quantity found in that PDF',
        )
        return
      }
      setQuotationExtraction(result)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not read PDF')
      console.error(err)
    } finally {
      setParsingFile(false)
      setParsingProgress('')
    }
  }

  const resolveExtractionToMapping = (items: QuotationItem[]): MappingRow[] => {
    const byCode = new Map(inventory.map(i => [i.itemCode.trim().toUpperCase(), i]))
    const byName = new Map(inventory.map(i => [i.itemName.trim().toUpperCase(), i]))

    // A quotation often lists the same Elysia panel twice: once on a priced
    // per-item table (Part Code + Rate/Amount) and again on a room-allocation
    // table (just Panel name × room quantities, no price column at all) — the
    // AI extracts both as real rows since it has no way to know they're the
    // same physical product from one chunk's text alone. Rather than leaving
    // the room-allocation row's price blank when the PDF genuinely does state
    // a price for that exact module elsewhere, key the two tables together by
    // the same PANEL_DICTIONARY module they both resolve to and backfill.
    const bestPriceByModule = new Map<string, number>()
    for (const item of items) {
      const dictModule = PANEL_DICTIONARY[normalizePanelName(item.label)]
      const price = item.unitPrice ?? (item.quantity === 1 ? item.amount : null)
      if (dictModule && price && price > 0 && !bestPriceByModule.has(dictModule)) {
        bestPriceByModule.set(dictModule, price)
      }
    }

    return items.map(item => {
      const label = item.label
      const orderedQty = item.quantity ?? 0
      // A quantity-1 row's price is deliberately stated in `amount`, not `unitPrice`
      // (the extractor never invents a per-unit rate when qty is 1 — see
      // quotationPdfExtraction.ts's unitPrice-vs-amount rule) — for a qty-1 row the
      // amount IS the unit price, so that's what belongs in this per-unit field.
      const unitPrice = item.unitPrice ?? (item.quantity === 1 ? item.amount : null) ?? 0
      const deliveredStatus = item.status === 'delivered' || item.status === 'pending' ? item.status : undefined
      // Carried through untouched regardless of which resolution branch a row takes —
      // none of this is needed to decide productLine/dispatch, but it's still real
      // information the PDF stated and must not be dropped on the way to Firestore.
      const dims = {
        room: item.room || undefined,
        width: item.width, height: item.height, length: item.length,
        description: item.description || undefined,
        discount: item.discount, tax: item.tax, statedAmount: item.amount,
      }

      // Exact code/name match against a real inventory item. Elysia items reverse-derive
      // their module so it's pre-filled; anything else (an already-imported generic item,
      // a curtain item matched by name, etc.) passes straight through as itself.
      const exact = byCode.get(label.toUpperCase()) || byName.get(label.toUpperCase()) || null
      if (exact) {
        if ((exact.productLine ?? 'elysia') === 'elysia') {
          const module = moduleOfItem(exact)
          return {
            csvLabel: label,
            orderedQty, unitPrice: unitPrice || bestPriceByModule.get(module) || 0, deliveredStatus, ...dims,
            module,
            material: exact.material || 'Aluminium',
            color: exact.color || 'Grey',
            auto: true,
            isCurtain: false,
          }
        }
        return {
          csvLabel: label, orderedQty, unitPrice, deliveredStatus, ...dims,
          module: '', material: '', color: '', auto: true, isCurtain: false,
          isGeneric: true, genericItemCode: exact.itemCode, genericItemName: exact.itemName,
        } as MappingRow
      }

      // Check if this is a curtain item first — a track length stated anywhere on
      // the quotation (mm/ft/in/cm/m) pre-fills track length instead of leaving it
      // for manual entry; only feet values genuinely can't be converted are left blank.
      const curtainDetected = detectCurtainRow(label)
      if (curtainDetected) {
        const feet = dimensionToFeet(item.length)
        // A motor row needs a feet value to compute its hardware breakdown
        // (motor/track/bracket/kaan counts) — confirmMapping blocks the whole
        // import until one is entered manually. That's right for a real
        // customer order (a wrong/missing length would silently mis-dispatch
        // hardware), but a general product-catalog listing (no site/room
        // context at all, e.g. a price-list PDF) never states an order-specific
        // length in the first place — there's nothing to enter. Rather than
        // block Import waiting on data that will never appear, a motor row
        // with no extractable length falls through to the generic/dictionary
        // resolution below and imports as a plain named item (no hardware
        // breakdown computed, since there's genuinely nothing to compute it
        // from) instead of stalling the whole import for every row like it.
        const needsFeetButNoneStated = curtainDetected.curtainType && !curtainDetected.curtainInventoryCode && !(feet != null && feet > 0)
        if (!needsFeetButNoneStated) {
          return {
            csvLabel: label, orderedQty, unitPrice, deliveredStatus, ...dims,
            module: 'CURTAIN', material: '', color: '', auto: true,
            ...curtainDetected,
            ...(curtainDetected.curtainFeet !== undefined && feet != null && feet > 0 ? { curtainFeet: feet } : {}),
          } as MappingRow
        }
      }

      // Quotation-style: resolve Panel name via the Elysia dictionary.
      const dictModule = PANEL_DICTIONARY[normalizePanelName(label)]
      if (dictModule) {
        return {
          csvLabel: label,
          orderedQty, unitPrice: unitPrice || bestPriceByModule.get(dictModule) || 0, deliveredStatus, ...dims,
          module: dictModule,
          material: 'Aluminium',
          color: 'Grey',
          auto: true,
          isCurtain: false,
        }
      }

      // Not a recognized Elysia panel or curtain item — import it as a generic named
      // item instead of stalling on a manual Module pick. Nothing gets dropped; the
      // item name/qty/price are still editable in the review step below.
      return {
        csvLabel: label, orderedQty, unitPrice, deliveredStatus, ...dims,
        module: '', material: '', color: '', auto: true, isCurtain: false,
        isGeneric: true, genericItemCode: label.trim().toUpperCase(), genericItemName: label.trim(),
      } as MappingRow
      // A row with no quantity found is kept, not dropped — it still shows up in the
      // next review step so the qty can be filled in there rather than the row (and
      // everything else correctly extracted for it) silently vanishing.
    }).filter(m => m.csvLabel)
  }

  const proceedToMapping = () => {
    if (!quotationExtraction) return
    const built = resolveExtractionToMapping(quotationExtraction.items)
    if (!built.length) { toast.error('No rows found'); return }
    setQuotationExtraction(null)
    setMapping(built)
  }

  const confirmMapping = async () => {
    if (!mapping) return

    // Validate curtain rows have feet entered
    const curtainMotorRows = mapping.filter(m => m.isCurtain && m.curtainType && !m.curtainInventoryCode)
    for (const m of curtainMotorRows) {
      if (!m.curtainFeet || m.curtainFeet <= 0) {
        toast.error(`Enter track length in feet for: ${m.csvLabel.slice(0, 40)}`)
        return
      }
    }

    const elysiaValid = mapping.filter(m => !m.isCurtain && !m.isGeneric && m.module && m.module !== 'CURTAIN' && m.color && m.orderedQty > 0)
    const curtainValid = mapping.filter(m => m.isCurtain)
    const genericValid = mapping.filter(m => m.isGeneric && m.genericItemCode?.trim())
    if (!elysiaValid.length && !curtainValid.length && !genericValid.length) {
      toast.error('No valid rows to import')
      return
    }

    // Every row the quotation stated must actually land in Firestore, or come back
    // as an explicit, named reason it didn't — never vanish quietly into a generic
    // "Imported N row(s)" count that doesn't add up to what was reviewed. A row
    // fails the Valid filters above for exactly one of two reasons: its quantity
    // was never resolved (still 0), or — Elysia rows only — the Module was never
    // resolved. Block the whole import and name every offending row so nothing
    // gets left behind without the user knowing.
    const unresolved = mapping.filter(m => !m.isCurtain && !m.isGeneric && (!m.module || m.module === 'CURTAIN' || !m.color))
    const noQty = mapping.filter(m => {
      if (m.isCurtain) return false
      if (m.isGeneric) return !m.genericItemCode?.trim()
      return (m.module && m.module !== 'CURTAIN' && m.color) && m.orderedQty <= 0
    })
    if (unresolved.length || noQty.length) {
      const names = (rows: MappingRow[]) => rows.slice(0, 3).map(m => m.csvLabel.slice(0, 30)).join(', ') + (rows.length > 3 ? ` +${rows.length - 3} more` : '')
      if (unresolved.length) toast.error(`${unresolved.length} row(s) still need a Module picked before importing: ${names(unresolved)}`)
      if (noQty.length) toast.error(`${noQty.length} row(s) still need a Qty before importing: ${names(noQty)}`)
      return
    }

    // A row the quotation itself marks "delivered" needs its stock deducted the same
    // way a manual Dispatch does — otherwise closingStock would stay as if the item
    // were still sitting in the warehouse when it's already gone to the client.
    // Unlike a manual dispatch this never blocks on insufficient stock: the delivery
    // already happened in reality: the number just needs recording, even if that
    // pushes closing stock negative and flags for reconciliation.
    const applyDeliveredStock = async (itemId: string, itemCode: string, itemName: string, qty: number) => {
      if (fromSheet({ itemId, itemCode, itemName })) return // stock lives in the SO sheet, which is updated there
      await runTransaction(db, async (tx) => {
        const invRef = doc(db, 'inventory', itemId)
        const invSnap = await tx.get(invRef)
        if (!invSnap.exists()) return
        const inv = invSnap.data() as InventoryItem
        const newIssued = (inv.issuedQty ?? 0) + qty
        const newClosing = closingOf({ ...inv, issuedQty: newIssued })
        tx.update(invRef, {
          issuedQty: newIssued, closingStock: newClosing,
          stockStatus: computeStatus(newClosing, inv.reorderLevel ?? 0),
          ...movementStamp('issue', serverTimestamp()),
          updatedAt: serverTimestamp(),
        })
        const txRef = doc(collection(db, 'stockTransactions'))
        tx.set(txRef, {
          itemId, itemCode, itemName, type: 'issue', quantity: qty, projectId,
          note: `Project ${projectCode} — marked delivered on quotation import`,
          recordedBy: userId, recordedByName: userName, createdAt: serverTimestamp(),
        })
      })
    }

    // Firestore rejects a literal `undefined` field value, so each of these only
    // gets spread in when actually present — kept purely for traceability back to
    // the quotation (zero data loss: nothing the PDF stated gets dropped just
    // because the Elysia/Curtain/Generic dispatch logic didn't need it to decide
    // what to create).
    const traceFields = (m: MappingRow) => ({
      ...(m.room ? { room: m.room } : {}),
      ...(m.width ? { width: m.width } : {}),
      ...(m.height ? { height: m.height } : {}),
      ...(m.length ? { length: m.length } : {}),
      ...(m.description ? { description: m.description } : {}),
      ...(m.discount != null ? { discount: m.discount } : {}),
      ...(m.tax != null ? { tax: m.tax } : {}),
      ...(m.statedAmount != null ? { statedAmount: m.statedAmount } : {}),
    })

    setImporting(true)
    try {
      // ── Elysia rows ──────────────────────────────────────────────────────────
      for (const m of elysiaValid) {
        const itemCode = buildElysiaItemCode(m.module, m.color, m.material)
        const itemName = buildElysiaItemName(m.module, m.color)
        const existing = inventory.find(i => i.itemCode === itemCode && (i.productLine ?? 'elysia') === 'elysia')
        let itemId = existing?.id
        if (!existing) {
          const category = isSocketModule(m.module) ? 'SOCKET' : m.module
          const newRef = await addDoc(collection(db, 'inventory'), {
            itemCode, category, itemName, location: '',
            material: m.material, color: m.color, productLine: 'elysia',
            openingStock: 0, importedQty: 0, issuedQty: 0, closingStock: 0, reorderLevel: 0,
            stockStatus: computeStatus(0, 0),
            createdBy: userId, createdByName: userName,
            createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
          })
          itemId = newRef.id
        }
        const delivered = m.deliveredStatus === 'delivered'
        await addDoc(collection(db, 'projects', projectId, 'orderItems'), {
          itemId, itemCode, itemName,
          unitPrice: m.unitPrice, orderedQty: m.orderedQty, deliveredQty: delivered ? m.orderedQty : 0,
          createdAt: serverTimestamp(),
          ...traceFields(m),
        })
        if (delivered) await applyDeliveredStock(itemId!, itemCode, itemName, m.orderedQty)
      }

      // ── Generic rows — plain named items, no Module/Material/Colour ──────────
      for (const m of genericValid) {
        const itemCode = m.genericItemCode!.trim().toUpperCase()
        const itemName = (m.genericItemName?.trim() || itemCode)
        const existing = inventory.find(i => i.itemCode.trim().toUpperCase() === itemCode)
        let itemId = existing?.id
        if (!existing) {
          const newRef = await addDoc(collection(db, 'inventory'), {
            itemCode, itemName, category: itemCode, location: '',
            material: '', color: '', productLine: 'other',
            openingStock: 0, importedQty: 0, issuedQty: 0, closingStock: 0, reorderLevel: 0,
            stockStatus: 'out_of_stock',
            createdBy: userId, createdByName: userName,
            createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
          })
          itemId = newRef.id
        }
        const delivered = m.deliveredStatus === 'delivered'
        await addDoc(collection(db, 'projects', projectId, 'orderItems'), {
          itemId, itemCode, itemName,
          unitPrice: m.unitPrice, orderedQty: m.orderedQty, deliveredQty: delivered ? m.orderedQty : 0,
          createdAt: serverTimestamp(),
          ...traceFields(m),
        })
        if (delivered) await applyDeliveredStock(itemId!, itemCode, itemName, m.orderedQty)
      }

      // ── Curtain rows — dispatch from curtain inventory ───────────────────────
      const curtainSnap = await (async () => {
        if (!curtainValid.length) return null
        const { getDocs, query: fsQuery, where: fsWhere } = await import('firebase/firestore')
        return getDocs(fsQuery(collection(db, 'inventory'), fsWhere('productLine', '==', 'curtains')))
      })()

      if (curtainSnap) {
        const curtainMap = new Map<string, InventoryItem & { id: string }>()
        curtainSnap.docs.forEach(d => curtainMap.set(d.data().itemCode, { id: d.id, ...d.data() } as InventoryItem & { id: string }))

        const toDispatch = new Map<string, number>() // itemCode → total qty

        for (const m of curtainValid) {
          const lines = calcCurtainLines(m)
          for (const line of lines) {
            toDispatch.set(line.itemCode, (toDispatch.get(line.itemCode) ?? 0) + line.qty)
          }
        }

        for (const [itemCode, qty] of toDispatch) {
          const item = curtainMap.get(itemCode)
          if (!item) continue
          const newIssued  = (item.issuedQty ?? 0) + qty
          const newClosing = closingOf({ ...item, issuedQty: newIssued })
          const newStatus  = newClosing <= 0 ? 'out_of_stock' : newClosing <= (item.reorderLevel ?? 0) ? 'low_stock' : 'in_stock'
          await updateDoc(doc(db, 'inventory', item.id), {
            issuedQty: newIssued, closingStock: newClosing, stockStatus: newStatus, updatedAt: serverTimestamp(),
            ...movementStamp('issue', serverTimestamp()),
          })
          // Add to project order items so it shows in dispatch log
          await addDoc(collection(db, 'projects', projectId, 'orderItems'), {
            itemId: item.id, itemCode, itemName: item.itemName,
            unitPrice: 0, orderedQty: qty, deliveredQty: qty,
            createdAt: serverTimestamp(),
          })
        }
      }

      toast.success(`Imported ${elysiaValid.length + curtainValid.length + genericValid.length} row(s)`)
      setMapping(null)
    } catch (err) {
      toast.error('Failed to save order')
      console.error(err)
    } finally {
      setImporting(false)
    }
  }

  // ── Dispatch (partial delivery) → deduct stock + log transaction ──────────────
  const doDispatch = async (order: OrderItem, qty: number) => {
    if (!Number.isInteger(qty) || qty <= 0) { toast.error('Enter a quantity of 1 or more'); return }
    try {
      if (fromSheet(order)) {
        const have = stockOf(order)
        if (qty > have) throw new Error(`Only ${have} in stock (SO sheet)`)
        await updateDoc(doc(db, 'projects', projectId, 'orderItems', order.id), dispatchPatch(order, order.deliveredQty + qty))
        toast.success(`Dispatched ${qty} × ${order.itemCode}`)
        setDispatchTarget(null)
        return
      }
      await runTransaction(db, async (tx) => {
        const invRef = doc(db, 'inventory', order.itemId)
        const orderRef = doc(db, 'projects', projectId, 'orderItems', order.id)
        const invSnap = await tx.get(invRef)
        if (!invSnap.exists()) throw new Error('Inventory item no longer exists')
        const inv = invSnap.data() as InventoryItem
        if (qty > inv.closingStock) throw new Error(`Only ${inv.closingStock} in stock`)

        const newIssued = inv.issuedQty + qty
        const newClosing = closingOf({ ...inv, issuedQty: newIssued })
        tx.update(invRef, {
          issuedQty: newIssued,
          closingStock: newClosing,
          stockStatus: computeStatus(newClosing, inv.reorderLevel),
          ...movementStamp('issue', serverTimestamp()),
          updatedAt: serverTimestamp(),
        })
        tx.update(orderRef, dispatchPatch(order, order.deliveredQty + qty))
        const txRef = doc(collection(db, 'stockTransactions'))
        tx.set(txRef, {
          itemId: order.itemId,
          itemCode: order.itemCode,
          itemName: order.itemName,
          type: 'issue',
          quantity: qty,
          projectId,
          note: `Project ${projectCode} dispatch`,
          recordedBy: userId,
          recordedByName: userName,
          createdAt: serverTimestamp(),
        })
      })
      toast.success(`Dispatched ${qty} × ${order.itemCode}`)
      setDispatchTarget(null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Dispatch failed')
      console.error(err)
    }
  }

  // ── Return to office → remove from delivered, log in Non-Working Inventory ───
  const doReturn = async (order: OrderItem, qty: number, note: string) => {
    if (!Number.isFinite(qty) || qty <= 0) { toast.error('Enter the quantity received back'); return }
    if (!note.trim()) { toast.error('Write a note about the return'); return }
    // A return first cancels the "+N" extra (3 dispatched on a 2 order = 2 +1; return 1 -> back to 2),
    // anything beyond the extra just lowers Delivered so the item shows as pending again.
    const added = order.addedQty ?? 0
    const newAdded = Math.max(0, added - qty)
    const orderPatch = {
      deliveredQty: Math.max(0, order.deliveredQty - qty),
      addedQty: newAdded,
      orderedQty: order.orderedQty - (added - newAdded),
    }
    const orderRef = doc(db, 'projects', projectId, 'orderItems', order.id)
    try {
      if (note.trim() === 'Not needed' && fromSheet(order)) {
        // stock is kept in the SO sheet: only the project's delivered count changes
        await updateDoc(orderRef, orderPatch)
        toast.success(`${qty} × ${order.itemName} returned — update the stock in the SO sheet`)
      } else if (note.trim() === 'Not needed') {
        // Perfectly good item coming back: put it back into stock (In Stock goes up), not into Non-Working Inventory.
        await runTransaction(db, async (tx) => {
          const invRef = doc(db, 'inventory', order.itemId)
          const invSnap = await tx.get(invRef)
          if (!invSnap.exists()) throw new Error('Inventory item no longer exists')
          const inv = invSnap.data() as InventoryItem
          const newImported = inv.importedQty + qty
          const newClosing = closingOf({ ...inv, importedQty: newImported })
          tx.update(invRef, {
            importedQty: newImported,
            closingStock: newClosing,
            stockStatus: computeStatus(newClosing, inv.reorderLevel),
            ...movementStamp('import', serverTimestamp()),
            updatedAt: serverTimestamp(),
          })
          tx.update(orderRef, orderPatch)
          tx.set(doc(collection(db, 'stockTransactions')), {
            itemId: order.itemId, itemCode: order.itemCode, itemName: order.itemName,
            type: 'import', txnKind: 'returned', quantity: qty, projectId,
            note: `Project ${projectCode} — returned to office (not needed)`,
            recordedBy: userId, recordedByName: userName,
            createdAt: serverTimestamp(),
          })
        })
        toast.success(`${qty} × ${order.itemName} added back to stock`)
      } else {
        const batch = writeBatch(db)
        batch.update(orderRef, orderPatch)
        batch.set(doc(collection(db, 'projects', projectId, 'faultyItems')), {
          itemCode: order.itemCode,
          itemName: order.itemName,
          qty,
          reason: note.trim(),
          reportedByName: userName,
          source: 'returned-to-office',
          createdAt: serverTimestamp(),
        })
        await batch.commit()
        toast.success(`${qty} × ${order.itemName} moved to Non-Working Inventory`)
      }
      setReturnTarget(null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to log return')
      console.error(err)
    }
  }

  // ── Add-on: client wants more of an item after the original order ───────────
  // ── Bulk dispatch ─────────────────────────────────────────────────────────────
  const doBulkDispatch = async (allRows: { order: OrderItem; qty: number }[]) => {
    let rows = allRows
    try {
      const sheetRows = rows.filter(r => fromSheet(r.order))
      for (const { order, qty } of sheetRows) {
        const have = stockOf(order)
        if (qty > have) throw new Error(`Only ${have} of ${order.itemCode} in stock (SO sheet)`)
      }
      rows = rows.filter(r => !fromSheet(r.order))
      if (sheetRows.length) {
        const batch = writeBatch(db)
        for (const { order, qty } of sheetRows) batch.update(doc(db, 'projects', projectId, 'orderItems', order.id), dispatchPatch(order, order.deliveredQty + qty))
        await batch.commit()
      }
      if (rows.length) await runTransaction(db, async (tx) => {
        const invSnaps = await Promise.all(rows.map(r => tx.get(doc(db, 'inventory', r.order.itemId))))
        for (let i = 0; i < rows.length; i++) {
          const { order, qty } = rows[i]
          const invSnap = invSnaps[i]
          if (!invSnap.exists()) throw new Error(`${order.itemCode} no longer exists`)
          const inv = invSnap.data() as InventoryItem
          if (qty > inv.closingStock) throw new Error(`Only ${inv.closingStock} of ${order.itemCode} in stock`)
          const newIssued = inv.issuedQty + qty
          const newClosing = closingOf({ ...inv, issuedQty: newIssued })
          tx.update(doc(db, 'inventory', order.itemId), {
            issuedQty: newIssued, closingStock: newClosing,
            stockStatus: computeStatus(newClosing, inv.reorderLevel),
            ...movementStamp('issue', serverTimestamp()),
            updatedAt: serverTimestamp(),
          })
          tx.update(doc(db, 'projects', projectId, 'orderItems', order.id), dispatchPatch(order, order.deliveredQty + qty))
          tx.set(doc(collection(db, 'stockTransactions')), {
            itemId: order.itemId, itemCode: order.itemCode, itemName: order.itemName,
            type: 'issue', quantity: qty, projectId,
            note: `Project ${projectCode} dispatch`,
            recordedBy: userId, recordedByName: userName,
            createdAt: serverTimestamp(),
          })
        }
      })
      toast.success(`Dispatched ${allRows.length} item type(s)`)
      setBulkDispatchOpen(false)
      setSelectedIds(new Set())
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Bulk dispatch failed')
    }
  }

  // ── Delete a single order item ────────────────────────────────────────────────
  // For rows that came from the live SO sheet the code is also remembered on the project so the
  // next sync does not add the row back. Stock that was already dispatched is NOT restored.
  const deleteOrderItem = async (o: OrderItem) => {
    const warn = o.deliveredQty > 0
      ? `\n\n${o.deliveredQty} unit(s) were already dispatched. Their stock is NOT added back — use Return first if the items came back.`
      : ''
    if (!window.confirm(`Delete "${o.itemName}" from this order? This cannot be undone.${warn}`)) return
    try {
      const batch = writeBatch(db)
      batch.delete(doc(db, 'projects', projectId, 'orderItems', o.id))
      if (o.source === 'sheet') {
        batch.update(doc(db, 'projects', projectId), { soIgnoredCodes: arrayUnion(o.itemCode.trim().toUpperCase()), updatedAt: serverTimestamp() })
      }
      await batch.commit()
      setSelectedIds(s => { const next = new Set(s); next.delete(o.id); return next })
      toast.success(`Deleted ${o.itemName}`)
    } catch (err) {
      toast.error('Failed to delete item')
      console.error(err)
    }
  }

  // Bring back everything that was deleted from a sheet-linked order, then re-sync from the sheet.
  const restoreDeleted = async () => {
    try {
      await updateDoc(doc(db, 'projects', projectId), { soIgnoredCodes: [], updatedAt: serverTimestamp() })
      ignoredCodesRef.current = []
      setIgnoredCount(0)
      await syncFromSo(true)
    } catch (err) {
      toast.error('Failed to restore deleted items')
      console.error(err)
    }
  }

  // ── Clear all order items ─────────────────────────────────────────────────────
  const clearOrder = async () => {
    if (!window.confirm('Delete all order items for this project? This cannot be undone.')) return
    try {
      const snap = await getDocs(query(collection(db, 'projects', projectId, 'orderItems')))
      const batch = writeBatch(db)
      snap.docs.forEach(d => batch.delete(d.ref))
      await batch.commit()
      toast.success('Order cleared')
    } catch {
      toast.error('Failed to clear order')
    }
  }

  // ── Live sync from the SO / quotation sheet ─────────────────────────────────
  // The SO link is the source of truth for ordered qty + price: rows added to the
  // sheet appear here, edited qty/price update, rows removed from the sheet are
  // removed here (only if nothing was delivered yet). deliveredQty is never
  // touched by a sync, and items not tied to the sheet (manual / PDF) are left alone.
  const syncFromSo = async (manual = false) => {
    if (!soLink || syncingRef.current || !loaded.inv || !loaded.orders) return
    syncingRef.current = true
    setSyncing(true)
    try {
      const { items, totals } = await fetchSoSheet(soLink)
      onSoTotals?.(totals)
      if (totals.total > 0 && (projectTotals.current.total !== totals.total || projectTotals.current.pending !== totals.pending || projectTotals.current.received !== totals.received)) {
        projectTotals.current = { total: totals.total, pending: totals.pending, received: totals.received }
        await updateDoc(doc(db, 'projects', projectId), { totalValue: totals.total, soPendingAmount: totals.pending, soReceivedAmount: totals.received, updatedAt: serverTimestamp() })
      }
      let rows = resolveExtractionToMapping(items)
      rows = rows.map((r, i) => {
        const alt = items[i]?.altLabel
        if (r.isGeneric && alt) {
          const second = resolveExtractionToMapping([{ ...items[i], label: alt }])[0]
          if (second && !second.isGeneric) return second
        }
        return r
      })

      // Aggregate rows → one entry per inventory item code
      const wanted = new Map<string, { itemCode: string; itemName: string; productLine: string; category: string; material: string; color: string; qty: number; price: number }>()
      for (const m of rows) {
        if (!(m.orderedQty > 0)) continue
        let itemCode: string, itemName: string, productLine: string, category: string
        if (!m.isCurtain && !m.isGeneric && m.module && m.module !== 'CURTAIN' && m.color) {
          itemCode = buildElysiaItemCode(m.module, m.color, m.material)
          itemName = buildElysiaItemName(m.module, m.color)
          productLine = 'elysia'
          category = isSocketModule(m.module) ? 'SOCKET' : m.module
        } else {
          const code = (m.isGeneric ? m.genericItemCode : m.csvLabel)?.trim().toUpperCase()
          if (!code) continue
          itemCode = code
          itemName = (m.isGeneric ? m.genericItemName?.trim() : m.csvLabel.trim()) || code
          productLine = 'other'; category = code
        }
        const prev = wanted.get(itemCode)
        // Same product listed at different rates → weighted-average rate, so qty × rate still equals the sheet's value.
        if (prev) { prev.price = (prev.price * prev.qty + m.unitPrice * m.orderedQty) / (prev.qty + m.orderedQty); prev.qty += m.orderedQty }
        else wanted.set(itemCode, { itemCode, itemName, productLine, category, material: m.material, color: m.color, qty: m.orderedQty, price: m.unitPrice })
      }
      // Items the user deleted stay deleted — they are not re-added from the sheet.
      const ignoredUpper = new Set(ignoredCodesRef.current.map(c => c.trim().toUpperCase()))
      for (const key of [...wanted.keys()]) if (ignoredUpper.has(key.trim().toUpperCase())) wanted.delete(key)
      if (!wanted.size && !ignoredCodesRef.current.length) throw new Error('No usable item rows in the sheet')

      const existingByCode = new Map((orderItems as (OrderItem & { source?: string })[]).map(o => [o.itemCode, o]))
      const batch = writeBatch(db)
      let added = 0, updated = 0, removed = 0

      for (const w of wanted.values()) {
        const ex = existingByCode.get(w.itemCode)
        if (ex) {
          const changed = ex.orderedQty - (ex.addedQty ?? 0) !== w.qty || (w.price > 0 && ex.unitPrice !== w.price)
          if (changed || ex.source !== 'sheet') {
            batch.update(doc(db, 'projects', projectId, 'orderItems', ex.id), {
              orderedQty: w.qty + (ex.addedQty ?? 0), ...(w.price > 0 ? { unitPrice: w.price } : {}), source: 'sheet',
            })
            if (changed) updated++
          }
          continue
        }
        const inv = inventory.find(i => i.itemCode.trim().toUpperCase() === w.itemCode.toUpperCase())
        let itemId = inv?.id
        if (!itemId) {
          const ref = await addDoc(collection(db, 'inventory'), {
            itemCode: w.itemCode, category: w.category, itemName: w.itemName, location: '',
            material: w.productLine === 'elysia' ? w.material : '', color: w.productLine === 'elysia' ? w.color : '',
            productLine: w.productLine,
            openingStock: 0, importedQty: 0, issuedQty: 0, closingStock: 0, reorderLevel: 0,
            stockStatus: computeStatus(0, 0),
            createdBy: userId, createdByName: userName,
            createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
          })
          itemId = ref.id
        }
        batch.set(doc(collection(db, 'projects', projectId, 'orderItems')), {
          itemId, itemCode: w.itemCode, itemName: inv?.itemName ?? w.itemName,
          unitPrice: w.price, orderedQty: w.qty, deliveredQty: 0,
          source: 'sheet', createdAt: serverTimestamp(),
        })
        added++
      }
      for (const o of orderItems as (OrderItem & { source?: string })[]) {
        if (o.source === 'sheet' && !wanted.has(o.itemCode) && o.deliveredQty === 0) {
          batch.delete(doc(db, 'projects', projectId, 'orderItems', o.id))
          removed++
        }
      }
      const total = added + updated + removed
      if (total > 0 || orderItems.some(o => (o as { source?: string }).source !== 'sheet' && wanted.has(o.itemCode))) await batch.commit()
      setLastSynced(new Date())
      setSyncError('')
      if (manual || total > 0) {
        toast.success(total > 0 ? `SO synced — ${added} added, ${updated} updated, ${removed} removed` : 'SO is already up to date')
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sync failed'
      setSyncError(msg)
      if (manual) toast.error(msg)
      console.error(err)
    } finally {
      syncingRef.current = false
      setSyncing(false)
    }
  }

  // Latest-closure ref so the timer below never runs a stale copy.
  const syncRef = useRef(syncFromSo)
  syncRef.current = syncFromSo
  useEffect(() => {
    if (!soLink || !canManage || !loaded.inv || !loaded.orders) return
    syncRef.current()
    const timer = setInterval(() => { if (document.visibilityState === 'visible') syncRef.current() }, SO_SYNC_INTERVAL_MS)
    const onVisible = () => { if (document.visibilityState === 'visible') syncRef.current() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible) }
  }, [soLink, canManage, loaded.inv, loaded.orders])

  // ── Totals ────────────────────────────────────────────────────────────────────
  const totals = useMemo(() => {
    let ordered = 0, delivered = 0, orderValue = 0, deliveredValue = 0
    for (const o of orderItems) {
      ordered += o.orderedQty
      delivered += o.deliveredQty
      orderValue += o.orderedQty * o.unitPrice
      deliveredValue += o.deliveredQty * o.unitPrice
    }
    return { ordered, delivered, pending: ordered - delivered, orderValue, deliveredValue, pendingValue: orderValue - deliveredValue }
  }, [orderItems])

  return (
    <Card padding="none">
      <div className="p-4 border-b border-gray-800 flex items-center justify-between flex-wrap gap-2">
        <div>
          <h3 className="text-sm font-semibold text-gray-200 flex items-center gap-2">
            <Package className="w-4 h-4 text-indigo-400" /> Materials &amp; Delivery
          </h3>
          {soLink && (
            <p className="text-xs text-gray-500 mt-1 flex items-center gap-1.5">
              <span className={cn('inline-block w-1.5 h-1.5 rounded-full', syncError ? 'bg-red-400' : 'bg-green-400 animate-pulse')} />
              {syncError
                ? <span className="text-red-400">SO sync failed: {syncError}</span>
                : <>Live from SO link{lastSynced ? ` · synced ${lastSynced.toLocaleTimeString()}` : ' · syncing…'}</>}
            </p>
          )}
          {parsingFile && parsingProgress && (
            <p className="text-xs text-gray-500 mt-1 flex items-center gap-1.5">
              <span className="inline-block w-1.5 h-1.5 rounded-full bg-indigo-400 animate-pulse" />
              {parsingProgress}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {canManage && selectedIds.size > 0 && (
            <Button size="sm" variant="primary" icon={<Truck className="w-3.5 h-3.5" />} onClick={() => setBulkDispatchOpen(true)}>
              Dispatch Selected ({selectedIds.size})
            </Button>
          )}
          {canManage && (
            <>
              {orderItems.length > 0 && (
                <Button size="sm" variant="ghost" icon={<Trash2 className="w-3.5 h-3.5 text-red-400" />} onClick={clearOrder}>
                  <span className="text-red-400">Clear Order</span>
                </Button>
              )}
              {soLink && (
                <Button size="sm" variant="secondary" icon={<RefreshCw className={cn('w-3.5 h-3.5', syncing && 'animate-spin')} />}
                  disabled={syncing} onClick={() => syncFromSo(true)}>
                  Sync SO
                </Button>
              )}
              {soLink && ignoredCount > 0 && (
                <Button size="sm" variant="ghost" onClick={restoreDeleted} disabled={syncing}>
                  Restore deleted ({ignoredCount})
                </Button>
              )}
              <Button
                size="sm" variant="secondary" icon={<Upload className="w-3.5 h-3.5" />}
                loading={parsingFile} disabled={parsingFile}
                onClick={() => fileRef.current?.click()}
              >
                {parsingFile ? 'Reading PDF…' : 'Upload Order (PDF)'}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setShowAddItem(true)}>
                + Add Item
              </Button>
              <Button size="sm" variant="secondary" icon={<Palette className="w-3.5 h-3.5" />} onClick={() => setShowColorsModal(true)}>
                {hasColorSelections ? 'Edit Colors' : 'Select Colors'}
              </Button>
              <input
                ref={fileRef} type="file" accept="application/pdf,.pdf" className="hidden"
                onChange={e => {
                  const f = e.target.files?.[0]
                  if (f) {
                    if (f.type !== 'application/pdf' && !f.name.toLowerCase().endsWith('.pdf')) {
                      toast.error('Only PDF files are accepted')
                    } else {
                      handleFile(f)
                    }
                  }
                  e.target.value = ''
                }}
              />
            </>
          )}
        </div>
      </div>

      {hasColorSelections && (
        <div className="px-4 py-3 border-b border-gray-800 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider mr-1">Colors:</span>
          {colorSelections.elysiaAluminum.map(c => (
            <ColorChip key={`al-${c}`} label={`Aluminum ${c}`} color="indigo" canRemove={canManage} onRemove={() => removeColor('elysiaAluminum', c)} />
          ))}
          {colorSelections.elysiaSkin.map(c => (
            <ColorChip key={`sk-${c}`} label={`Skin ${c}`} color="violet" canRemove={canManage} onRemove={() => removeColor('elysiaSkin', c)} />
          ))}
          {colorSelections.vitrumGlass.map(c => (
            <ColorChip key={`vt-${c}`} label={`Vitrum ${c}`} color="teal" canRemove={canManage} onRemove={() => removeColor('vitrumGlass', c)} />
          ))}
          {colorSelections.icons && (
            <ColorChip label="Icons" color="gray" canRemove={canManage} onRemove={() => removeFinish('icons')} />
          )}
          {colorSelections.noIcons && (
            <ColorChip label="No Icons" color="gray" canRemove={canManage} onRemove={() => removeFinish('noIcons')} />
          )}
        </div>
      )}

      {orderItems.length === 0 ? (
        <p className="p-6 text-xs text-gray-600 text-center">
          No order uploaded yet. Upload a PDF listing <span className="text-gray-400">Item Code</span> (or Item Name) and{' '}
          <span className="text-gray-400">Quantity</span> — optionally a Unit Price.
        </p>
      ) : (
        <>
          {/* Summary */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-gray-800/50 border-b border-gray-800">
            <Stat label="Ordered" value={String(totals.ordered)} />
            <Stat label="Delivered" value={String(totals.delivered)} accent="text-green-400" />
            <Stat label="Pending" value={String(totals.pending)} accent={totals.pending > 0 ? 'text-yellow-400' : 'text-gray-300'} />
            <Stat label="Pending Value" value={formatCurrency(totals.pendingValue)} />
          </div>

          <div className="overflow-auto max-h-[70vh]">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-800">
                  <th className="px-3 py-2.5 w-8 sticky top-0 z-10 bg-gray-900">
                    <input type="checkbox"
                      className="accent-indigo-500"
                      checked={selectedIds.size === orderItems.filter(o => o.orderedQty - o.deliveredQty > 0).length && selectedIds.size > 0}
                      onChange={e => {
                        const pending = orderItems.filter(o => o.orderedQty - o.deliveredQty > 0)
                        setSelectedIds(e.target.checked ? new Set(pending.map(o => o.id)) : new Set())
                      }}
                    />
                  </th>
                  {['Code', 'Item', 'Ordered', 'Delivered', 'Pending', 'In Stock', canManage ? 'Return' : '', ''].map(h => (
                    <th key={h} className="px-4 py-2.5 text-left text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap sticky top-0 z-10 bg-gray-900 shadow-[0_1px_0_0_rgba(255,255,255,0.08)]">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800/50">
                {orderItems.map(o => {
                  const pending = o.orderedQty - o.deliveredQty
                  const stock = stockOf(o)
                  const done = pending <= 0
                  return (
                    <tr key={o.id} className="hover:bg-gray-800/30">
                      <td className="px-3 py-2.5">
                        {!done && (
                          <input type="checkbox" className="accent-indigo-500"
                            checked={selectedIds.has(o.id)}
                            onChange={e => setSelectedIds(s => {
                              const next = new Set(s)
                              e.target.checked ? next.add(o.id) : next.delete(o.id)
                              return next
                            })}
                          />
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-xs font-mono text-gray-300 whitespace-nowrap">{o.itemCode}</td>
                      <td className="px-4 py-2.5 text-xs text-gray-200">
                        {o.itemName}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-gray-400 text-right whitespace-nowrap">
                        {(o.addedQty ?? 0) > 0 ? (
                          <>
                            <span title="As per quotation">{o.orderedQty - (o.addedQty ?? 0)}</span>
                            <span className="ml-1 text-sky-400 font-medium" title={`Extra beyond quotation — total ${o.orderedQty}`}>+{o.addedQty}</span>
                          </>
                        ) : o.orderedQty}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-green-400 text-right">{o.deliveredQty}</td>
                      <td className="px-4 py-2.5 text-right">
                        <span className={cn('text-xs font-semibold', done ? 'text-gray-500' : 'text-yellow-400')}>{pending}</span>
                      </td>
                      <td className={cn('px-4 py-2.5 text-xs text-right', stock < pending ? 'text-red-400' : 'text-gray-400')}>{stock}</td>
                      {canManage && (
                        <td className="px-4 py-2.5 text-right">
                          <button
                            onClick={() => setReturnTarget(o)}
                            className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded bg-amber-900/30 text-amber-400 hover:bg-amber-900/50 transition-colors"
                          >
                            <Undo2 className="w-3.5 h-3.5" /> Return
                          </button>
                        </td>
                      )}
                      <td className="px-4 py-2.5 text-right">
                        <div className="flex items-center justify-end gap-2">
                          {done && <span className="inline-flex items-center gap-1 text-xs text-green-400"><Check className="w-3.5 h-3.5" /> Done</span>}
                          {canManage && (
                            <button
                              onClick={() => setDispatchTarget(o)}
                              className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded bg-indigo-900/30 text-indigo-400 hover:bg-indigo-900/50 transition-colors"
                            >
                              <Truck className="w-3.5 h-3.5" /> Dispatch
                            </button>
                          )}
                          {canManage && (
                            <button
                              onClick={() => deleteOrderItem(o)}
                              title="Delete this item from the order"
                              className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded bg-red-900/30 text-red-400 hover:bg-red-900/50 transition-colors"
                            >
                              <Trash2 className="w-3.5 h-3.5" /> Delete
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
        </>
      )}

      {/* Quotation extraction review — full-document fetch, shown before resolution */}
      {quotationExtraction && (
        <QuotationReviewModal
          result={quotationExtraction}
          onChange={items => setQuotationExtraction(r => (r ? { ...r, items } : r))}
          onConfirm={proceedToMapping}
          onClose={() => setQuotationExtraction(null)}
        />
      )}

      {/* Mapping review modal */}
      {mapping && (
        <MappingModal
          mapping={mapping}
          importing={importing}
          onChange={setMapping}
          onConfirm={confirmMapping}
          onClose={() => setMapping(null)}
        />
      )}

      {/* Bulk dispatch modal */}
      {bulkDispatchOpen && (
        <BulkDispatchModal
          orders={orderItems.filter(o => selectedIds.has(o.id))}
          stockOf={stockOf}
          onConfirm={doBulkDispatch}
          onClose={() => setBulkDispatchOpen(false)}
        />
      )}

      {/* Manual add item modal */}
      {showAddItem && (
        <AddItemModal
          inventory={inventory}
          projectId={projectId}
          userId={userId}
          userName={userName}
          onClose={() => setShowAddItem(false)}
        />
      )}

      {/* Dispatch modal */}
      {dispatchTarget && (
        <DispatchModal
          order={dispatchTarget}
          stock={stockOf(dispatchTarget)}
          onConfirm={qty => doDispatch(dispatchTarget, qty)}
          onClose={() => setDispatchTarget(null)}
        />
      )}

      {/* Return to office modal */}
      {returnTarget && (
        <ReturnModal orders={orderItems} initialId={returnTarget.id} onConfirm={(o, q, n) => doReturn(o, q, n)} onClose={() => setReturnTarget(null)} />
      )}

      {/* Colors modal */}
      {showColorsModal && (
        <ColorsModal
          initial={colorSelections}
          saving={savingColors}
          onSave={saveColorSelections}
          onClose={() => setShowColorsModal(false)}
        />
      )}
    </Card>
  )
}

const CHIP_COLORS: Record<string, string> = {
  indigo: 'bg-indigo-900/30 text-indigo-300',
  violet: 'bg-violet-900/30 text-violet-300',
  teal: 'bg-teal-900/30 text-teal-300',
  gray: 'bg-gray-800 text-gray-300',
}

function ColorChip({ label, color, canRemove, onRemove }: {
  label: string; color: string; canRemove: boolean; onRemove: () => void
}) {
  return (
    <span className={cn('pl-2 pr-1 py-0.5 rounded-full text-[11px] inline-flex items-center gap-1', CHIP_COLORS[color])}>
      {label}
      {canRemove && (
        <button
          type="button"
          onClick={onRemove}
          title={`Remove ${label}`}
          className="rounded-full bg-black/25 hover:bg-black/50 p-[3px] -mr-0.5"
        >
          <X className="w-3 h-3" strokeWidth={3} />
        </button>
      )}
    </span>
  )
}

function Stat({ label, value, accent }: { label: string; value: string; accent?: string }) {
  return (
    <div className="bg-gray-900 px-4 py-3">
      <p className="text-[11px] font-medium text-gray-600 uppercase tracking-wider">{label}</p>
      <p className={cn('text-lg font-bold mt-0.5', accent ?? 'text-gray-200')}>{value}</p>
    </div>
  )
}

// ─── Editable combo field (type-to-filter, with an explicit "+ Add" row) ──────
//
// A plain <input list=…><datalist> already lets you type anything — the
// datalist is only suggestions. But that's invisible: once a box has a value
// in it there's nothing telling you it's still editable, and there's no way
// to see "the thing I'm typing isn't on the list yet, but I can add it" the
// way a native dropdown would show. This renders the dropdown ourselves so a
// "+ Add "X"" row can sit at the top whenever the typed text isn't already
// one of the known options.
function ComboField({ value, onChange, options, placeholder, className }: {
  value: string
  onChange: (v: string) => void
  options: string[]
  placeholder: string
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDocMouseDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [open])

  const trimmed = value.trim()
  const filtered = options.filter(o => o.toLowerCase().includes(trimmed.toLowerCase()))
  const exactMatch = options.some(o => o.toLowerCase() === trimmed.toLowerCase())
  const showAddNew = trimmed !== '' && !exactMatch

  return (
    <div ref={wrapRef} className="relative">
      <input
        type="text"
        className={className}
        placeholder={placeholder}
        value={value}
        onChange={e => onChange(e.target.value)}
        onFocus={() => setOpen(true)}
      />
      {open && (
        <div className="absolute z-20 mt-1 w-full max-h-56 overflow-y-auto rounded-lg border border-gray-700 bg-gray-900 shadow-xl">
          {showAddNew && (
            <button
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={() => setOpen(false)}
              className="w-full text-left px-3 py-1.5 text-xs font-semibold text-gold-400 hover:bg-gray-800 border-b border-gray-800"
            >
              + Add "{trimmed}"
            </button>
          )}
          {filtered.length === 0 && !showAddNew && (
            <p className="px-3 py-1.5 text-xs text-gray-600">Type to search…</p>
          )}
          {filtered.map(o => (
            <button
              key={o}
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={() => { onChange(o); setOpen(false) }}
              className="w-full text-left px-3 py-1.5 text-xs text-gray-200 hover:bg-gray-800"
            >
              {o}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// Delivery status pill — read from a "Status"/"Delivered" column on the quotation
// where present, but always editable in case the AI misread it. Delivered marks
// the row as fully delivered on import (deliveredQty = orderedQty) and deducts
// stock the same way a manual Dispatch would.
function DeliveryToggle({ value, onChange }: { value?: 'delivered' | 'pending'; onChange: (v: 'delivered' | 'pending') => void }) {
  const delivered = value === 'delivered'
  return (
    <button
      type="button"
      onClick={() => onChange(delivered ? 'pending' : 'delivered')}
      className={cn(
        'text-[11px] px-2 py-0.5 rounded-full shrink-0 transition-colors',
        delivered ? 'bg-green-900/40 text-green-400' : 'bg-gray-800 text-gray-400',
      )}
      title="Click to toggle delivered/pending"
    >
      {delivered ? 'Delivered' : 'Pending'}
    </button>
  )
}

// ─── Mapping review modal ──────────────────────────────────────────────────────

function MappingModal({ mapping, importing, onChange, onConfirm, onClose }: {
  mapping: MappingRow[]
  importing: boolean
  onChange: (m: MappingRow[]) => void
  onConfirm: () => void
  onClose: () => void
}) {
  const set = (idx: number, patch: Partial<MappingRow>) =>
    onChange(mapping.map((m, i) => i === idx ? { ...m, ...patch } : m))
  // Lets the user drop a row the AI extraction got wrong before import — most
  // commonly a genuine duplicate (the same physical product listed once on a
  // priced table and again on an unpriced room-allocation/summary table
  // elsewhere in the PDF, both extracted as separate items) that no
  // deterministic rule caught. Removing here only affects THIS review list,
  // never the source PDF or anything already imported.
  const removeRow = (idx: number) => onChange(mapping.filter((_, i) => i !== idx))

  const elysiaRows  = mapping.filter(m => !m.isCurtain && !m.isGeneric)
  const curtainRows = mapping.filter(m => m.isCurtain)
  const genericRows = mapping.filter(m => m.isGeneric)
  const elysiaResolved = elysiaRows.filter(m => m.module && m.module !== 'CURTAIN').length
  const curtainReady   = curtainRows.filter(m => m.curtainInventoryCode || (m.curtainFeet && m.curtainFeet > 0)).length

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
      <div className="glass-card w-full max-w-2xl rounded-2xl p-6 space-y-5 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-100">Review & Import</h2>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300"><X className="w-5 h-5" /></button>
        </div>

        {/* ── Curtain rows ─────────────────────────────────────────── */}
        {curtainRows.length > 0 && (
          <div className="space-y-3">
            <p className="text-xs font-semibold text-gold-400 uppercase tracking-wide flex items-center gap-2">
              🪟 Curtain Items
              <span className="text-gray-600 font-normal normal-case">— enter track length per item</span>
            </p>
            {mapping.map((m, idx) => {
              if (!m.isCurtain) return null

              // Direct-dispatch item (remote/controller — qty comes from CSV)
              if (m.curtainInventoryCode) {
                return (
                  <div key={idx} className="rounded-xl border border-gold-500/20 bg-gold-500/5 p-4">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <p className="text-sm font-medium text-gray-200 truncate">{m.csvLabel}</p>
                        <p className="text-xs text-gray-500 mt-0.5">→ dispatch <span className="text-gold-400 font-medium">{m.orderedQty} × {m.curtainInventoryCode}</span> from curtain stock</p>
                      </div>
                      <span className="text-xs px-2 py-0.5 rounded-full bg-green-900/40 text-green-400 shrink-0">auto</span>
                      <button type="button" onClick={() => removeRow(idx)} title="Remove this row — not a real item / duplicate" className="text-gray-600 hover:text-red-400 shrink-0">
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )
              }

              // Motor row — needs feet input
              const f = m.curtainFeet ?? 0
              const motors = f <= 19 ? 1 : 2
              const preview = f > 0
                ? m.curtainType === 'standard'
                  ? `${motors} motor · ${f * 3} runners · ${motors * 4} brackets · ${motors * 2} kaan · ${suggestBelt(f)}m belt`
                  : `${motors} tabular motor · ${motors * 2} hooks`
                : null

              const needsFeet = !f || f <= 0

              return (
                <div key={idx} className={cn('rounded-xl border p-4 space-y-3', needsFeet ? 'border-amber-600/40 bg-amber-900/10' : 'border-gold-500/20 bg-gold-500/5')}>
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-sm font-medium text-gray-200">{m.csvLabel}</p>
                      <span className="text-[11px] px-2 py-0.5 rounded-full bg-gray-800 text-gray-400 mt-1 inline-block">
                        {m.curtainType === 'standard' ? '5 Wire / WiFi Motor' : 'Tabular Motor'}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {needsFeet
                        ? <span className="text-[11px] text-amber-400 flex items-center gap-1"><AlertTriangle className="w-3 h-3" /> enter feet</span>
                        : <span className="text-[11px] text-green-400">✓ ready</span>}
                      <button type="button" onClick={() => removeRow(idx)} title="Remove this row — not a real item / duplicate" className="text-gray-600 hover:text-red-400">
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Feet input */}
                  <div className="flex items-center gap-3 flex-wrap">
                    <div className="flex items-center gap-2">
                      <label className="text-xs text-gray-400 whitespace-nowrap">Track length:</label>
                      <input
                        type="number" min={1}
                        className="form-input text-sm w-20 text-center"
                        placeholder="ft"
                        value={m.curtainFeet || ''}
                        onChange={e => set(idx, { curtainFeet: Number(e.target.value) || 0 })}
                      />
                      <span className="text-xs text-gray-500">ft</span>
                    </div>
                    {f > 0 && (
                      <span className={`text-xs font-medium ${motors > 1 ? 'text-amber-400' : 'text-green-400'}`}>
                        → {motors} motor{motors > 1 ? 's' : ''}
                      </span>
                    )}

                    {/* Kaan (standard only) */}
                    {m.curtainType === 'standard' && (
                      <div className="flex items-center gap-2">
                        <label className="text-xs text-gray-400">Kaan:</label>
                        <select
                          className="form-input text-xs py-1"
                          value={m.curtainKaan ?? 'small'}
                          onChange={e => set(idx, { curtainKaan: e.target.value as CurtainKaan })}
                        >
                          <option value="small">Small Kaan</option>
                          <option value="big">Big Kaan</option>
                        </select>
                      </div>
                    )}

                    {/* Remote */}
                    <div className="flex items-center gap-2">
                      <label className="text-xs text-gray-400">Remote:</label>
                      <select
                        className="form-input text-xs py-1"
                        value={m.curtainRemote ?? 'none'}
                        onChange={e => set(idx, { curtainRemote: e.target.value as CurtainRemote })}
                      >
                        <option value="none">No Remote</option>
                        <option value="1ch">1 Channel</option>
                        <option value="2ch">2 Channel</option>
                        <option value="tab">Tab Remote</option>
                      </select>
                    </div>
                  </div>

                  {/* Preview */}
                  {preview && (
                    <p className="text-xs text-gray-500 bg-gray-800/50 rounded-lg px-3 py-2">
                      Will dispatch: <span className="text-gray-300">{preview}</span>
                      {m.curtainRemote && m.curtainRemote !== 'none' && (
                        <span className="text-gray-300"> · 1 remote</span>
                      )}
                    </p>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {/* ── Elysia rows ──────────────────────────────────────────── */}
        {elysiaRows.length > 0 && (
          <div className="space-y-2">
            {curtainRows.length > 0 && (
              <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Switch / Socket Items</p>
            )}
            <p className="text-xs text-gray-500">
              Module resolved automatically where possible. Unresolved rows need a Module picked manually.
              Every box below — item name, Module, Material, Colour, Qty, Price — is editable: click any of them
              and type. For Module/Material/Colour, click the box to see existing options — if what you type isn't
              in the list yet, a "+ Add" option appears at the top so you can add it.
            </p>
            {mapping.map((m, idx) => {
              if (m.isCurtain || m.isGeneric) return null
              return (
                <div key={idx} className={cn('rounded-lg border p-3 space-y-2', m.module ? 'border-gray-800' : 'border-red-900/50 bg-red-900/10')}>
                  <div className="flex items-center justify-between gap-2">
                    <input
                      type="text"
                      className="form-input text-xs flex-1 bg-transparent border-transparent hover:border-gray-800 focus:border-gray-700 px-1 py-0.5"
                      value={m.csvLabel}
                      onChange={e => set(idx, { csvLabel: e.target.value })}
                      title="Item name — click to edit"
                    />
                    <div className="flex items-center gap-2 shrink-0">
                      <DeliveryToggle value={m.deliveredStatus} onChange={v => set(idx, { deliveredStatus: v })} />
                      {m.module
                        ? (m.auto ? <span className="text-[11px] text-green-400">auto-resolved</span> : <span className="text-[11px] text-indigo-400">manual</span>)
                        : <span className="text-[11px] text-red-400 flex items-center gap-1"><AlertTriangle className="w-3 h-3" /> needs Module</span>}
                      <button type="button" onClick={() => removeRow(idx)} title="Remove this row — not a real item / duplicate" className="text-gray-600 hover:text-red-400">
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                    <div className="col-span-2 sm:col-span-1">
                      <ComboField
                        value={m.module} onChange={v => set(idx, { module: v, auto: false })}
                        options={ELYSIA_MODULES} placeholder="Module — type or pick"
                        className="form-input text-xs w-full"
                      />
                    </div>

                    <ComboField
                      value={m.material} onChange={v => set(idx, { material: v })}
                      options={ELYSIA_MATERIALS} placeholder="Material — type or pick"
                      className="form-input text-xs w-full"
                    />

                    <ComboField
                      value={m.color} onChange={v => set(idx, { color: v })}
                      options={ELYSIA_COLORS} placeholder="Colour — type or pick"
                      className="form-input text-xs w-full"
                    />

                    <input type="number" min="0" className="form-input text-xs" placeholder="Qty"
                      value={m.orderedQty} onChange={e => set(idx, { orderedQty: Number(e.target.value) || 0 })} />
                    <input type="number" min="0" className="form-input text-xs" placeholder="Unit ₹"
                      value={m.unitPrice} onChange={e => set(idx, { unitPrice: Number(e.target.value) || 0 })} />
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {/* ── Generic rows — anything not a recognized Elysia panel or curtain item ── */}
        {genericRows.length > 0 && (
          <div className="space-y-2">
            {(curtainRows.length > 0 || elysiaRows.length > 0) && (
              <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Other Items</p>
            )}
            <p className="text-xs text-gray-500">
              Not a recognized switch/socket panel or curtain item — imported as-is under the name from the PDF.
              Item name, Qty, and Price are editable below.
            </p>
            {mapping.map((m, idx) => {
              if (!m.isGeneric) return null
              return (
                <div key={idx} className="rounded-lg border border-gray-800 p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <input
                      type="text"
                      className="form-input text-xs flex-1 bg-transparent border-transparent hover:border-gray-800 focus:border-gray-700 px-1 py-0.5"
                      value={m.genericItemName ?? ''}
                      onChange={e => set(idx, { genericItemName: e.target.value })}
                      title="Item name — click to edit"
                    />
                    <div className="flex items-center gap-2 shrink-0">
                      <DeliveryToggle value={m.deliveredStatus} onChange={v => set(idx, { deliveredStatus: v })} />
                      <span className="text-[11px] text-green-400">auto-resolved</span>
                      <button type="button" onClick={() => removeRow(idx)} title="Remove this row — not a real item / duplicate" className="text-gray-600 hover:text-red-400">
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <input type="number" min="0" className="form-input text-xs" placeholder="Qty"
                      value={m.orderedQty} onChange={e => set(idx, { orderedQty: Number(e.target.value) || 0 })} />
                    <input type="number" min="0" className="form-input text-xs" placeholder="Unit ₹"
                      value={m.unitPrice} onChange={e => set(idx, { unitPrice: Number(e.target.value) || 0 })} />
                  </div>
                </div>
              )
            })}
          </div>
        )}

        <div className="flex gap-3 pt-1">
          <Button variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
          <Button variant="primary" className="flex-1" loading={importing} onClick={onConfirm}>
            Import to Order
          </Button>
        </div>
      </div>
    </div>
  )
}

// ─── Bulk dispatch modal ───────────────────────────────────────────────────────

function BulkDispatchModal({ orders, stockOf, onConfirm, onClose }: {
  orders: OrderItem[]
  stockOf: (o: OrderItem) => number
  onConfirm: (rows: { order: OrderItem; qty: number }[]) => Promise<void>
  onClose: () => void
}) {
  const [qtys, setQtys] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {}
    for (const o of orders) {
      const pending = o.orderedQty - o.deliveredQty
      const stock = stockOf(o)
      init[o.id] = String(Math.min(pending, stock) || '')
    }
    return init
  })
  const [saving, setSaving] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    const rows = orders.map(o => ({ order: o, qty: Number(qtys[o.id]) || 0 })).filter(r => r.qty > 0)
    if (!rows.length) { toast.error('Enter at least one quantity'); return }
    setSaving(true)
    await onConfirm(rows)
    setSaving(false)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
      <div className="glass-card w-full max-w-lg rounded-2xl p-6 space-y-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-100 flex items-center gap-2">
            <Truck className="w-5 h-5 text-indigo-400" /> Bulk Dispatch
          </h2>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300"><X className="w-5 h-5" /></button>
        </div>
        <form onSubmit={submit} className="space-y-2">
          {orders.map(o => {
            const pending = o.orderedQty - o.deliveredQty
            const stock = stockOf(o)
            return (
              <div key={o.id} className="bg-gray-800/50 rounded-xl p-3 flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-medium text-gray-200 truncate">{o.itemName}</p>
                  <p className="text-xs text-gray-500">
                    {o.itemCode} · Pending: <span className="text-yellow-400 font-medium">{pending}</span> · Stock:{' '}
                    <span className={cn('font-medium', stock < pending ? 'text-red-400' : 'text-gray-300')}>{stock}</span>
                  </p>
                </div>
                <input
                  type="number" min="0" max={stock}
                  className="form-input text-xs w-20 shrink-0" placeholder="Qty"
                  value={qtys[o.id] ?? ''}
                  onChange={e => setQtys(q => ({ ...q, [o.id]: e.target.value }))}
                />
              </div>
            )
          })}
          <div className="flex gap-3 pt-2">
            <Button type="button" variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" className="flex-1" loading={saving}>Confirm Dispatch</Button>
          </div>
        </form>
      </div>
    </div>
  )
}

// ─── Add Item modal ────────────────────────────────────────────────────────────

function AddItemModal({ inventory, projectId, userId, userName, onClose }: {
  inventory: InventoryItem[]
  projectId: string
  userId: string
  userName: string
  onClose: () => void
}) {
  const [itemCode, setItemCode] = useState('')
  const [itemName, setItemName] = useState('')
  const [qty, setQty] = useState('')
  const [unitPrice, setUnitPrice] = useState('')
  const [saving, setSaving] = useState(false)

  const byCode = useMemo(() => new Map(inventory.map(i => [i.itemCode.trim().toUpperCase(), i])), [inventory])
  const byName = useMemo(() => new Map(inventory.map(i => [i.itemName.trim().toUpperCase(), i])), [inventory])

  const handleCodeBlur = () => {
    const match = byCode.get(itemCode.trim().toUpperCase())
    if (match && !itemName) setItemName(match.itemName)
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    const orderedQty = Number(qty)
    if (!itemCode.trim() || !itemName.trim() || orderedQty <= 0) {
      toast.error('Fill in Item Code, Item Name and Quantity')
      return
    }
    setSaving(true)
    try {
      const existing = byCode.get(itemCode.trim().toUpperCase()) || byName.get(itemName.trim().toUpperCase())
      let itemId = existing?.id
      if (!itemId) {
        const newRef = await addDoc(collection(db, 'inventory'), {
          itemCode: itemCode.trim().toUpperCase(),
          itemName: itemName.trim(),
          category: itemCode.trim().toUpperCase(),
          location: '', material: '', color: '', productLine: 'other',
          openingStock: 0, importedQty: 0, issuedQty: 0, closingStock: 0, reorderLevel: 0,
          stockStatus: 'out_of_stock',
          createdBy: userId, createdByName: userName,
          createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
        })
        itemId = newRef.id
      }
      await addDoc(collection(db, 'projects', projectId, 'orderItems'), {
        itemId,
        itemCode: itemCode.trim().toUpperCase(),
        itemName: itemName.trim(),
        unitPrice: Number(unitPrice) || 0,
        orderedQty,
        deliveredQty: 0,
        createdAt: serverTimestamp(),
      })
      toast.success('Item added')
      onClose()
    } catch (err) {
      toast.error('Failed to add item')
      console.error(err)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
      <div className="glass-card w-full max-w-sm rounded-2xl p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-100">Add Item Manually</h2>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300"><X className="w-5 h-5" /></button>
        </div>
        <form onSubmit={submit} className="space-y-3">
          <div>
            <label className="form-label">Item Code *</label>
            <input
              autoFocus className="form-input" placeholder="e.g. 2T-GREY-ALUMINIUM"
              value={itemCode} onChange={e => setItemCode(e.target.value)} onBlur={handleCodeBlur}
            />
          </div>
          <div>
            <label className="form-label">Item Name *</label>
            <input
              className="form-input" placeholder="e.g. 2 Touch Grey"
              value={itemName} onChange={e => setItemName(e.target.value)}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="form-label">Quantity *</label>
              <input type="number" min="1" className="form-input" placeholder="0"
                value={qty} onChange={e => setQty(e.target.value)} />
            </div>
            <div>
              <label className="form-label">Unit Price (₹)</label>
              <input type="number" min="0" className="form-input" placeholder="0"
                value={unitPrice} onChange={e => setUnitPrice(e.target.value)} />
            </div>
          </div>
          <div className="flex gap-3 pt-1">
            <Button type="button" variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" className="flex-1" loading={saving}>Add Item</Button>
          </div>
        </form>
      </div>
    </div>
  )
}

// ─── Dispatch modal ────────────────────────────────────────────────────────────

function DispatchModal({ order, stock, onConfirm, onClose }: {
  order: OrderItem
  stock: number
  onConfirm: (qty: number) => void
  onClose: () => void
}) {
  const pending = order.orderedQty - order.deliveredQty
  const [qty, setQty] = useState(String(Math.min(pending, stock) || ''))
  const [saving, setSaving] = useState(false)
  const max = stock

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    await onConfirm(Number(qty))
    setSaving(false)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
      <div className="glass-card w-full max-w-sm rounded-2xl p-6 space-y-5">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-100 flex items-center gap-2"><Truck className="w-5 h-5 text-indigo-400" /> Dispatch</h2>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300"><X className="w-5 h-5" /></button>
        </div>
        <div className="bg-gray-800/50 rounded-xl p-3 space-y-1">
          <p className="text-xs font-medium text-gray-200">{order.itemName}</p>
          <p className="text-xs text-gray-500">
            {order.itemCode} · Pending: <span className="text-yellow-400 font-medium">{pending}</span> · In stock: <span className={cn('font-medium', stock < pending ? 'text-red-400' : 'text-gray-300')}>{stock}</span>
          </p>
        </div>
        <form onSubmit={submit} className="space-y-4">
          <div>
            <label className="form-label">Quantity to dispatch *</label>
            <input
              autoFocus type="number" min="1" max={max} className="form-input"
              value={qty} onChange={e => setQty(e.target.value)}
            />
            {stock < pending ? (
              <p className="text-xs text-red-400 mt-1 flex items-center gap-1">
                <AlertTriangle className="w-3 h-3" /> Stock ({stock}) is below pending ({pending}) — dispatch what's available now, rest stays pending.
              </p>
            ) : (
              <p className="text-xs text-gray-500 mt-1">More than pending is fine — the extra shows as +N next to Ordered.</p>
            )}
          </div>
          <div className="flex gap-3 pt-1">
            <Button type="button" variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" className="flex-1" loading={saving} disabled={max <= 0}>Confirm Dispatch</Button>
          </div>
        </form>
      </div>
    </div>
  )
}

// ─── Return-to-office modal ─────────────────────────────────────────────────────

function ReturnModal({ orders, initialId, onConfirm, onClose }: {
  orders: OrderItem[]
  initialId: string
  onConfirm: (order: OrderItem, qty: number, note: string) => Promise<void> | void
  onClose: () => void
}) {
  const [orderId, setOrderId] = useState(initialId)
  const [qty, setQty] = useState('1')
  const [reasonType, setReasonType] = useState<'' | 'Non working' | 'Not needed' | 'Other'>('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const order = orders.find(o => o.id === orderId) ?? orders[0]

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!reasonType) { toast.error('Select why it was returned'); return }
    if (reasonType === 'Other' && !note.trim()) { toast.error('Write the reason'); return }
    setSaving(true)
    await onConfirm(order, Number(qty), reasonType === 'Other' ? note.trim() : reasonType)
    setSaving(false)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
      <div className="glass-card w-full max-w-sm rounded-2xl p-6 space-y-5">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-100 flex items-center gap-2"><Undo2 className="w-5 h-5 text-amber-400" /> Return Product</h2>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300"><X className="w-5 h-5" /></button>
        </div>
        <form onSubmit={submit} className="space-y-4">
          <div>
            <label className="form-label">Product *</label>
            <select className="form-input" value={orderId} onChange={e => setOrderId(e.target.value)}>
              {orders.map(o => <option key={o.id} value={o.id}>{o.itemName} ({o.itemCode})</option>)}
            </select>
            <p className="text-xs text-gray-500 mt-1">Delivered so far: <span className="text-green-400 font-medium">{order.deliveredQty}</span></p>
          </div>
          <div>
            <label className="form-label">Quantity received back *</label>
            <input autoFocus type="number" min="1" className="form-input"
              value={qty} onChange={e => setQty(e.target.value)} />
          </div>
          <div>
            <label className="form-label">Why was it returned? *</label>
            <div className="space-y-2">
              {(['Non working', 'Not needed', 'Other'] as const).map(opt => (
                <label key={opt} className="flex items-center gap-2 text-sm text-gray-200 cursor-pointer">
                  <input type="radio" name="return-reason" className="accent-amber-500"
                    checked={reasonType === opt} onChange={() => setReasonType(opt)} />
                  {opt}
                </label>
              ))}
            </div>
            {reasonType === 'Other' && (
              <textarea autoFocus className="form-input resize-none mt-2" rows={3} placeholder="Write the reason…"
                value={note} onChange={e => setNote(e.target.value)} />
            )}
          </div>
          <p className="text-xs text-gray-500">Non working / Other → goes to Non-Working Inventory. Not needed → goes back into stock. Either way it's taken off the Delivered count.</p>
          <div className="flex gap-3 pt-1">
            <Button type="button" variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" className="flex-1" loading={saving}>Save</Button>
          </div>
        </form>
      </div>
    </div>
  )
}

