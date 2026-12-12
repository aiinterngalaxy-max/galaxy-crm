import React, { useState, useEffect, useMemo } from 'react'
import { useNavigate, useSearchParams, useParams } from 'react-router-dom'
import { ArrowLeft, ArrowRight, Check, Plus, UserPlus, X, Upload, FileImage, Trash2, Download } from 'lucide-react'
import { RoomCard } from './builder/RoomCard'
import { FloorPlanEditor, type FPZone } from './builder/FloorPlanEditor'
import { LightingLayoutStep } from './builder/LightingLayoutStep'
import { WiringPlanPanel } from './builder/WiringPlanPanel'
import { emptyPlan, roomsFromLabels, DEFAULT_STYLE, type LightingPlan } from '../../lib/lightingLayout'
import { layoutFactsFromLabels, packLayoutFacts, unpackLayoutFacts, quotationTotals, quotationLineItems, type LayoutFacts, type WiringInputs } from '../../lib/wiringPlan'
import { markedLayoutImage } from '../../lib/placementView'
import { importPdf, ocrLabels, readQuotationMatrix } from '../../lib/planImport'
import { PricingSummary } from './builder/PricingSummary'
import { computePricing } from '../../lib/pricingEngine'
import { PRESETS, ACTIVE_PRESETS } from '../../data/presets'
import { formatCurrency } from '../../lib/utils'
import { db, collection, addDoc, getDocs, serverTimestamp, doc, getDoc, updateDoc } from '../../lib/firebase'
import { uploadToCloudinary } from '../../lib/cloudinaryUpload'

function dataUrlToBlob(dataUrl: string): Blob {
  const [head, body = ''] = dataUrl.split(',')
  const mime = /data:([^;]+)/.exec(head)?.[1] || 'application/octet-stream'
  const bin = atob(body)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

/** Deep-removes undefined values (Firestore rejects them), leaving Dates / sentinels untouched */
function stripUndefined(v: any): any {
  if (Array.isArray(v)) return v.map(x => (x === undefined ? null : stripUndefined(x)))
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, any> = {}
    for (const [k, val] of Object.entries(v)) if (val !== undefined) out[k] = stripUndefined(val)
    return out
  }
  return v
}
import { nextQuotationCode } from '../../lib/counters'
import { useAuth } from '../../contexts/AuthContext'
import toast from 'react-hot-toast'
import { reloadIfStaleChunk } from '../../lib/staleChunk'
import type { Customer } from '../../types'

// ── Types ──────────────────────────────────────────────────────────────────────
interface QuoteRoomProduct { productId: string; qty: number }
interface QuoteRoom { id: string; name: string; type: string; products: QuoteRoomProduct[] }
interface CRMProduct { id: string; partCode?: string; name: string; category: string; gsp: number; isActive?: boolean; imageUrl?: string; image?: string }

interface QuoteState {
  customerId: string
  customerName: string
  leadId: string
  validDays: number
  paymentTerms: string
  notes: string
  bhkType: string
  sectionDiscounts: Record<string, number>
  floorPlan: { data: string; mimeType: string; fileName: string } | null
  extraFloorPlans: Array<{ data: string; mimeType: string; fileName: string }>
  floorPlanZones: FPZone[]
  lightingPlan: LightingPlan | null
  /** the uploaded quotation's room-allocation table (+ the user's TV / room overrides); with the layout it drives the device placement plan */
  wiring: WiringInputs | null
  /** rooms, TV points and main entry read off the uploaded PDF layout */
  layoutFacts: LayoutFacts | null
  rooms: QuoteRoom[]
  pdfAttachment: { data: string; fileName: string } | null
  pdfUrl: string | null
}

const PAYMENT_TERMS_OPTIONS = [
  { value: '40% on booking, 30% mid-installation, 20% near completion, 10% post-completion', label: '40-30-20-10 Milestone' },
  { value: '30% advance, 40% on Phase 1, 30% on completion', label: '30-40-30 Milestone' },
  { value: '50% advance, 50% on completion',                  label: '50-50 Advance' },
  { value: '100% advance',                                    label: '100% Advance' },
  { value: 'Custom terms',                                    label: 'Custom' },
]

/** floor plans and quotations are read in the browser (only a resized image is stored), so large CAD exports are fine */
const MAX_UPLOAD_MB = 100

const STEPS = [
  { id: 'client',    label: 'Client Details' },
  { id: 'floorplan', label: 'Floor Plan' },
  { id: 'layout',    label: 'Lighting Layout' },
  // Rooms & Products and BOQ were removed: the lighting layout (device placement + the quotation's own price tables)
  // goes straight to the summary
  { id: 'summary',   label: 'Summary' },
]

const makeRoom = (template: { name: string; type: string; products: QuoteRoomProduct[] }): QuoteRoom => ({
  id: crypto.randomUUID(),
  name: template.name,
  type: template.type,
  products: template.products || [],
})

// ── Quick Add Customer ─────────────────────────────────────────────────────────
function QuickAddCustomer({ onCreated, onCancel }: { onCreated: (c: Customer) => void; onCancel: () => void }) {
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [email, setEmail] = useState('')
  const [address, setAddress] = useState('')
  const [saving, setSaving] = useState(false)

  const handleCreate = async () => {
    if (!name || !phone) { toast.error('Name and phone required'); return }
    setSaving(true)
    try {
      const ref = await addDoc(collection(db, 'customers'), {
        name, phone, email: email || null, address: address || '',
        type: 'residential', tags: [], totalProjectValue: 0, totalPaid: 0,
        createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
      })
      toast.success(`Customer "${name}" created`)
      onCreated({ id: ref.id, name, phone, email, address, type: 'residential', tags: [], totalProjectValue: 0, totalPaid: 0, createdAt: null as never, updatedAt: null as never })
    } catch { toast.error('Failed to create customer') }
    finally { setSaving(false) }
  }

  return (
    <div className="bg-gray-800/60 border border-indigo-800/50 rounded-xl p-4 space-y-3">
      <div className="flex items-center justify-between mb-1">
        <p className="text-sm font-semibold text-indigo-300 flex items-center gap-2"><UserPlus className="w-4 h-4" /> New Customer</p>
        <button onClick={onCancel} className="text-gray-500 hover:text-gray-300"><X className="w-4 h-4" /></button>
      </div>
      <div className="grid grid-cols-2 gap-3">
        {[['Full Name *', name, setName], ['Phone *', phone, setPhone], ['Email', email, setEmail], ['Address', address, setAddress]].map(([label, val, setter]) => (
          <div key={label as string}>
            <label className="form-label mb-1">{label as string}</label>
            <input className="form-input" value={val as string} onChange={e => (setter as any)(e.target.value)} placeholder="" />
          </div>
        ))}
      </div>
      <div className="flex gap-2 justify-end">
        <button onClick={onCancel} className="px-4 py-2 text-sm rounded-xl border border-gray-700 text-gray-400 hover:bg-gray-800 transition-colors">Cancel</button>
        <button onClick={handleCreate} disabled={saving} className="px-4 py-2 text-sm rounded-xl bg-indigo-600 text-white hover:bg-indigo-500 transition-colors disabled:opacity-60">
          {saving ? 'Creating…' : 'Create & Select'}
        </button>
      </div>
    </div>
  )
}

// ── Step: Client Details ───────────────────────────────────────────────────────
function ClientStep({ quote, onChange, customers, setCustomers }: {
  quote: QuoteState; onChange: (q: QuoteState) => void; customers: Customer[]; setCustomers: (c: Customer[]) => void
}) {
  const [showQuickAdd, setShowQuickAdd] = useState(false)
  // a name typed by hand, with no customer record behind it (opened quotes with a name but no id start in this mode)
  const [manual, setManual] = useState(!quote.customerId && !!quote.customerName)
  const selectedCustomer = customers.find(c => c.id === quote.customerId)

  return (
    <div className="max-w-2xl mx-auto space-y-6 py-6">
      <div className="space-y-2">
        <div>
          <label className="form-label mb-1">Customer *</label>
          {manual ? (
            <div className="flex gap-2">
              <input className="form-input flex-1" autoFocus placeholder="Type the customer's name" value={quote.customerName}
                onChange={e => onChange({ ...quote, customerId: '', customerName: e.target.value })} />
            </div>
          ) : (
          <div className="flex gap-2">
            <select className="form-input flex-1" value={quote.customerId}
              onChange={e => {
                const c = customers.find(x => x.id === e.target.value)
                onChange({ ...quote, customerId: e.target.value, customerName: c?.name || '' })
              }}>
              <option value="">Select customer…</option>
              {customers.map(c => <option key={c.id} value={c.id}>{c.name} — {c.phone}</option>)}
            </select>
            <button type="button" onClick={() => setShowQuickAdd(v => !v)}
              className="shrink-0 px-3 py-2 rounded-lg bg-indigo-600/20 border border-indigo-700/50 text-indigo-400 hover:bg-indigo-600/30 transition-colors">
              <UserPlus className="w-4 h-4" />
            </button>
          </div>
          )}
          <button type="button" className="text-xs text-indigo-400 hover:text-indigo-300 mt-1.5"
            onClick={() => { setShowQuickAdd(false); setManual(m => !m); onChange({ ...quote, customerId: '', customerName: '' }) }}>
            {manual ? '← Pick from the customer list instead' : "Not in the list? Type the name manually"}
          </button>
          {manual && <p className="text-[11px] text-gray-600 mt-1">The quotation is saved with this name only — it is not linked to a customer record.</p>}
          {selectedCustomer && <p className="text-xs text-gray-500 mt-1">{selectedCustomer.phone} · {selectedCustomer.address}</p>}
        </div>
        {showQuickAdd && (
          <QuickAddCustomer
            onCreated={c => { setCustomers([c, ...customers]); onChange({ ...quote, customerId: c.id, customerName: c.name }); setShowQuickAdd(false) }}
            onCancel={() => setShowQuickAdd(false)}
          />
        )}
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div>
          <label className="form-label mb-1">Valid for (days)</label>
          <input type="number" className="form-input" value={quote.validDays}
            onChange={e => onChange({ ...quote, validDays: Number(e.target.value) })} />
        </div>
        <div>
          <label className="form-label mb-1">Payment Terms</label>
          <select className="form-input" value={quote.paymentTerms}
            onChange={e => onChange({ ...quote, paymentTerms: e.target.value })}>
            {PAYMENT_TERMS_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>
      </div>

      <div>
        <label className="form-label mb-1">Notes / Scope of Work</label>
        <textarea className="form-input min-h-[100px] resize-y" value={quote.notes}
          placeholder="Inclusions, exclusions, special requirements…"
          onChange={e => onChange({ ...quote, notes: e.target.value })} />
      </div>
    </div>
  )
}

/**
 * The room-wise device placement PDF built from the uploaded quotation alone (no layout needed): every room's
 * devices and where they go, the quotation table, the lights, and the notes. With a layout uploaded the same PDF
 * (with the layout marked up) comes from the Device placement plan step.
 */
async function downloadQuotationPlacement(wiring: NonNullable<QuoteState['wiring']>, customerName: string) {
  const [{ buildWiringPlan }, { buildWiringPdf }, { placeLights }] = await Promise.all([
    import('../../lib/wiringPlan'), import('../../lib/wiringMarkup'), import('../../lib/lightPlacement'),
  ])
  const plan = buildWiringPlan(wiring, null)
  const lights = placeLights({ matrix: wiring.matrix, facts: null, plan, markers: [], imgW: 1500, imgH: 1060 })
  const blob = await buildWiringPdf({ marked: null, plan, matrix: wiring.matrix, customer: customerName, hasLayout: false, lights })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${(customerName || 'Quotation').replace(/[^\w-]+/g, '_')}_device_placement.pdf`
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}

// ── Step: Floor Plan ───────────────────────────────────────────────────────────
function FloorPlanStep({ quote, onChange, products, onOpenPlan }: { quote: QuoteState; onChange: (q: QuoteState) => void; products: CRMProduct[]; onOpenPlan: () => void }) {
  type FPImage = { data: string; mimeType: string; fileName: string; zones?: FPZone[] }

  // Snapshot of allImages where active image carries the live zones
  const allImages: FPImage[] = quote.floorPlan
    ? [{ ...quote.floorPlan, zones: quote.floorPlanZones || [] }, ...(quote.extraFloorPlans || [])]
    : (quote.extraFloorPlans || [])

  const [importing, setImporting] = useState(false)
  const [readingQuote, setReadingQuote] = useState(false)
  const [buildingPdf, setBuildingPdf] = useState(false)

  const addQuotation = async (files: FileList | null) => {
    const file = files?.[0]
    if (!file) return
    if (!(file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf'))) { toast.error('The quotation must be a PDF'); return }
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) { toast.error(`${file.name} is too large (max ${MAX_UPLOAD_MB} MB)`); return }
    setReadingQuote(true)
    try {
      const res = await readQuotationMatrix(file)
      if (!res.matrix) {
        // say what is wrong with the file, so the right one can be picked
        toast.error(
          res.looksLikeLayout
            ? `"${file.name}" is a layout / floor plan, not a quotation. Add layouts with "Add more", and pick the quotation PDF (the one with Sr., Qty, Rate, Amount) here.`
            : !res.hasText
              ? `"${file.name}" has no readable text (it is a scan or a picture). Upload the quotation PDF exported from Google Sheets / Excel.`
              : `No product list (Sr. / Qty / Amount) or room table was found in "${file.name}". Is this the quotation PDF?`,
          { duration: 9000 },
        )
        return
      }
      // Keep the uploaded PDF itself too (it is saved with the quotation), so it can be downloaded again.
      const pdfData = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onerror = () => reject(reader.error)
        reader.onload = ev => resolve(ev.target!.result as string)
        reader.readAsDataURL(file)
      })
      onChange({
        ...quote,
        wiring: { fileName: file.name, matrix: res.matrix, curtain: res.curtain, lock: res.lock, tv: {}, map: {} },
        pdfAttachment: { data: pdfData, fileName: file.name },
      })
      toast.success(`Read ${res.matrix.rows.length} module type(s) across ${res.matrix.columns.length} room(s)`)
    } catch (err) {
      console.error(err)
      toast.error('Could not read that quotation — is it a password-protected or damaged PDF?')
    } finally {
      setReadingQuote(false)
    }
  }

  const commit = (images: FPImage[], extra?: Partial<QuoteState>) => {
    onChange({
      ...quote,
      ...extra,
      floorPlan: images[0] ? { data: images[0].data, mimeType: images[0].mimeType, fileName: images[0].fileName } : null,
      extraFloorPlans: images.slice(1).map(img => ({ data: img.data, mimeType: img.mimeType, fileName: img.fileName, zones: img.zones })),
      floorPlanZones: images[0]?.zones || [],
    })
  }

  /** PNG -> resized PNG (max 1500 px so the base64 stays under Firestore's 1 MB limit) */
  const readPng = (file: File): Promise<FPImage | null> => new Promise(resolve => {
    const reader = new FileReader()
    reader.onerror = () => resolve(null)
    reader.onload = e => {
      const img = new Image()
      img.onerror = () => resolve(null)
      img.onload = () => {
        const MAX = 1500
        const scale = Math.min(1, MAX / Math.max(img.width, img.height))
        const canvas = document.createElement('canvas')
        canvas.width = Math.round(img.width * scale)
        canvas.height = Math.round(img.height * scale)
        canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
        resolve({ data: canvas.toDataURL('image/png'), mimeType: 'image/png', fileName: file.name, zones: [] })
      }
      img.src = e.target!.result as string
    }
    reader.readAsDataURL(file)
  })

  const addFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    setImporting(true)
    const newImages: FPImage[] = []
    let plan: LightingPlan | null = null
    let facts: LayoutFacts | null = null
    const hasRooms = (quote.lightingPlan?.rooms.length || 0) > 0
    const style = quote.lightingPlan?.style || DEFAULT_STYLE
    try {
      for (const file of Array.from(files)) {
        const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')
        const isPng = file.type.startsWith('image/')
        if (!isPdf && !isPng) { toast.error(`${file.name} is not an image or PDF`); continue }
        if (file.size > MAX_UPLOAD_MB * 1024 * 1024) { toast.error(`${file.name} is too large (max ${MAX_UPLOAD_MB} MB)`); continue }
        if (isPng) {
          const img = await readPng(file)
          if (img) newImages.push(img); else toast.error(`Could not read ${file.name}`)
          continue
        }
        try {
          const res = await importPdf(file)
          res.pages.forEach((pg, i) => newImages.push({
            data: pg.dataUrl, mimeType: 'image/png', zones: [],
            fileName: res.pages.length > 1 ? `${file.name} (page ${i + 1})` : file.name,
          }))
          if (res.numPages > res.pages.length) toast(`Only the first ${res.pages.length} pages of ${file.name} were added`)
          if (!facts) facts = layoutFactsFromLabels(res.labels, res.extent, res.walls, { w: res.pages[0].width, h: res.pages[0].height }, res.symbols)
          if (!plan && !hasRooms) {
            plan = { style, rooms: roomsFromLabels(res.labels, res.extent * 0.05, style), extras: [], source: 'pdf' }
          }
        } catch (err) {
          console.error(err)
          toast.error(`Could not read ${file.name} — is it a password-protected or damaged PDF?`)
        }
      }
    } finally {
      setImporting(false)
    }
    if (newImages.length === 0) return
    commit([...allImages, ...newImages], { ...(plan ? { lightingPlan: plan } : {}), ...(facts ? { layoutFacts: facts } : {}) })
    if (plan) {
      if (plan.rooms.length > 0) toast.success(`Found ${plan.rooms.length} room(s) on the plan — open the Lighting Layout step to check and edit`)
      else toast('No room names found in the PDF text — add rooms in the Lighting Layout step')
    } else if (hasRooms && newImages.some(i => i.fileName.toLowerCase().endsWith('.pdf') || /\(page \d+\)$/.test(i.fileName))) {
      toast('Your lighting layout already has rooms, so it was left unchanged')
    }
  }

  const switchActive = (idx: number) => {
    if (idx === 0) return
    const reordered = [...allImages]
    const [picked] = reordered.splice(idx, 1)
    reordered.unshift(picked)
    commit(reordered)
  }

  const removeImage = (idx: number) => {
    commit(allImages.filter((_, i) => i !== idx))
  }

  const handleZonesChange = (zones: FPZone[]) => {
    const zoneIds = new Set(zones.map(z => z.id))
    const presetRooms = (quote.rooms || []).filter(r => !zoneIds.has(r.id) && !(quote.floorPlanZones || []).some(z => z.id === r.id))
    const zoneRooms: QuoteRoom[] = zones.map(z => {
      const devMap: Record<string, number> = {}
      ;(z.devices || []).forEach(d => { devMap[d.productId] = (devMap[d.productId] || 0) + d.qty })
      return { id: z.id, name: z.name, type: 'Other', products: Object.entries(devMap).map(([productId, qty]) => ({ productId, qty })) }
    })
    onChange({ ...quote, floorPlanZones: zones, rooms: [...presetRooms, ...zoneRooms] })
  }

  if (!quote.floorPlan?.data) {
    return (
      <div className="max-w-5xl mx-auto px-6 py-12">
        <div
          onDrop={e => { e.preventDefault(); addFiles(e.dataTransfer.files) }}
          onDragOver={e => e.preventDefault()}
          onClick={() => document.getElementById('fp-file-input')?.click()}
          className="rounded-2xl p-10 text-center cursor-pointer border-2 border-dashed border-gray-800 hover:border-indigo-700/50 transition-colors"
        >
          <div className="w-16 h-16 rounded-2xl flex items-center justify-center mx-auto mb-5 bg-indigo-900/20 border border-indigo-800/30">
            <Upload className="w-7 h-7 text-indigo-400" />
          </div>
          <p className="text-lg font-bold text-gray-200 mb-2">Upload Floor Plan</p>
          <p className="text-sm text-gray-500 mb-6">PDF or image (PNG, JPG) · Max 100 MB · Multiple files supported</p>
          <button type="button" disabled={importing} className="px-8 py-2.5 rounded-xl bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-500 transition-colors disabled:opacity-60">{importing ? 'Reading plan…' : 'Browse Files'}</button>
          <input id="fp-file-input" type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,image/*,application/pdf" multiple className="hidden"
            onChange={e => { addFiles(e.target.files); e.target.value = '' }} />
        </div>
        <div className="mt-4 rounded-2xl border border-gray-800 bg-gray-900/60 p-4 flex flex-wrap items-center justify-center gap-3">
          {quote.wiring ? (
            <>
              <span className="text-xs text-gray-300 truncate max-w-xs" title={quote.wiring.fileName}>Quotation: {quote.wiring.fileName}</span>
              <button type="button" disabled={buildingPdf}
                onClick={async () => {
                  setBuildingPdf(true)
                  try { await downloadQuotationPlacement(quote.wiring!, quote.customerName) }
                  catch (err) { console.error(err); if (reloadIfStaleChunk(err)) { toast('The CRM was updated — reloading…'); return } toast.error(`Could not build the PDF: ${err instanceof Error ? err.message : 'unknown error'}`) }
                  finally { setBuildingPdf(false) }
                }}
                className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-500 transition-colors disabled:opacity-60">
                <Download className="w-3.5 h-3.5" /> {buildingPdf ? 'Building…' : 'Download PDF'}
              </button>
              <button type="button" onClick={() => onChange({ ...quote, pdfAttachment: null, wiring: null })}
                className="p-2 rounded-lg text-gray-500 hover:text-red-400 hover:bg-red-900/20 transition-colors" title="Remove the uploaded quotation">
                <Trash2 className="w-4 h-4" />
              </button>
            </>
          ) : (
            <label className="flex items-center gap-2 px-6 py-2.5 rounded-xl border border-indigo-700/50 text-indigo-300 text-sm font-semibold hover:bg-indigo-900/20 cursor-pointer transition-colors">
              <Upload className="w-4 h-4" /> {readingQuote ? 'Reading quotation…' : 'Upload Quotation'}
              <input type="file" accept=".pdf,application/pdf" className="sr-only" disabled={readingQuote}
                onChange={e => { addQuotation(e.target.files); e.target.value = '' }} />
            </label>
          )}
        </div>
        {quote.wiring && (
          <div className="mt-6">
            <WiringPlanPanel wiring={quote.wiring} layoutFacts={null} customerName={quote.customerName} layoutImage={null}
              onChange={w => onChange({ ...quote, wiring: w })} />
          </div>
        )}
        <div className="mt-6 grid grid-cols-3 gap-4 text-center">
          {[['1', 'Upload a PDF or image floor plan'], ['2', 'Draw zones around each room'], ['3', 'Drag products from sidebar into zones']].map(([step, text]) => (
            <div key={step} className="px-3 py-4 rounded-2xl bg-gray-900 border border-gray-800">
              <div className="w-7 h-7 rounded-full flex items-center justify-center mx-auto mb-2 text-xs font-black bg-indigo-900/30 text-indigo-400 border border-indigo-800/30">{step}</div>
              <p className="text-xs text-gray-500">{text}</p>
            </div>
          ))}
        </div>
        <p className="text-center text-xs text-gray-600 mt-4">Upload the floor plan first — the quotation is uploaded from the bar above the plan, and the lighting layout is generated from them together. A PDF plan alone also gets a suggested layout (next step). Floor plan is optional — you can skip this step and add rooms manually.</p>
      </div>
    )
  }

  return (
    <div className="flex flex-col" style={{ height: 'calc(100vh - 220px)', minHeight: '500px' }}>
      <div className="flex items-center justify-between px-5 py-2.5 shrink-0 bg-gray-900 border-b border-gray-800">
        <div className="flex items-center gap-3">
          <div className="w-7 h-7 rounded-lg flex items-center justify-center bg-indigo-900/20 border border-indigo-800/30">
            <FileImage className="w-3.5 h-3.5 text-indigo-400" />
          </div>
          <div>
            <p className="text-sm font-semibold text-gray-200">{quote.floorPlan.fileName}</p>
            <p className="text-[10px] text-gray-500">
              {(quote.floorPlanZones || []).length} zone{(quote.floorPlanZones || []).length !== 1 ? 's' : ''} drawn
              {(quote.floorPlanZones || []).length > 0 && ' · synced with Rooms tab'}
              {allImages.length > 1 && ` · ${allImages.length} images`}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {quote.wiring ? (
            <button onClick={onOpenPlan} title={quote.wiring.fileName}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-500 transition-colors">
              View device placement plan
            </button>
          ) : (
            <label className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-indigo-400 border border-indigo-800/40 hover:bg-indigo-900/20 cursor-pointer transition-colors">
              <Upload className="w-3.5 h-3.5" /> {readingQuote ? 'Reading…' : 'Upload quotation'}
              <input type="file" accept=".pdf,application/pdf" className="sr-only" disabled={readingQuote}
                onChange={e => { addQuotation(e.target.files); e.target.value = '' }} />
            </label>
          )}
          <label className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-indigo-400 border border-indigo-800/40 hover:bg-indigo-900/20 cursor-pointer transition-colors">
            <Plus className="w-3.5 h-3.5" /> {importing ? 'Reading…' : 'Add more'}
            <input type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,image/*,application/pdf" multiple className="sr-only"
              onChange={e => { addFiles(e.target.files); e.target.value = '' }} />
          </label>
          <button onClick={() => onChange({ ...quote, floorPlan: null, extraFloorPlans: [], floorPlanZones: [], layoutFacts: null })}
            className="p-1.5 rounded-lg text-gray-500 hover:text-red-400 hover:bg-red-900/20 transition-colors" title="Remove all floor plans">
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      </div>

      {allImages.length > 1 && (
        <div className="flex gap-2 px-4 py-2 bg-gray-950 border-b border-gray-800 overflow-x-auto shrink-0">
          {allImages.map((img, idx) => (
            <div key={idx} className="relative shrink-0 group">
              <button onClick={() => switchActive(idx)}
                className={`block w-16 h-16 rounded-lg overflow-hidden border-2 transition-colors ${idx === 0 ? 'border-indigo-500' : 'border-gray-700 hover:border-gray-500'}`}>
                <img src={img.data} alt={img.fileName} className="w-full h-full object-cover" />
              </button>
              <button onClick={() => removeImage(idx)}
                className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-red-600 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                <X className="w-2.5 h-2.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="flex-1 overflow-hidden relative">
        <FloorPlanEditor
          floorPlanData={quote.floorPlan.data}
          zones={quote.floorPlanZones || []}
          onZonesChange={handleZonesChange}
          products={products}
        />
      </div>
    </div>
  )
}

// ── Step: Rooms & Products ─────────────────────────────────────────────────────
function RoomsStep({ quote, onChange, products, onGoToFloorPlan }: { quote: QuoteState; onChange: (q: QuoteState) => void; products: CRMProduct[]; onGoToFloorPlan: () => void }) {
  const rooms = quote.rooms || []

  if (rooms.length === 0) {
    return (
      <div className="max-w-2xl mx-auto px-6 py-20 text-center">
        <div className="w-16 h-16 rounded-2xl flex items-center justify-center mx-auto mb-5 bg-gray-800 border border-gray-700">
          <FileImage className="w-7 h-7 text-gray-500" />
        </div>
        <p className="text-base font-semibold text-gray-300 mb-2">No zones drawn yet</p>
        <p className="text-sm text-gray-500 mb-6">Go back to the Floor Plan step, draw zones around each room, and drag products into them. Zones will appear here automatically.</p>
        <button onClick={onGoToFloorPlan}
          className="text-xs text-indigo-400 border border-indigo-800/40 bg-indigo-900/20 px-4 py-2 rounded-xl hover:bg-indigo-900/30 transition-colors">
          ← Go back to Floor Plan
        </button>
      </div>
    )
  }

  return (
    <div className="max-w-3xl mx-auto px-6 py-6 space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold uppercase tracking-widest text-gray-500">Zones / Rooms · {rooms.length}</p>
        <p className="text-xs text-gray-600">Rooms are synced from your floor plan zones</p>
      </div>
      <div className="space-y-2">
        {rooms.map((room, idx) => (
          <RoomCard key={room.id} room={room} index={idx} products={products}
            onChange={updated => onChange({ ...quote, rooms: rooms.map(r => r.id === room.id ? updated : r) })}
            onDelete={() => onChange({ ...quote, rooms: rooms.filter(r => r.id !== room.id) })} />
        ))}
      </div>
    </div>
  )
}

// ── Step: BOQ ──────────────────────────────────────────────────────────────────
function BOQStep({ quote, onChange, products, pricing }: {
  quote: QuoteState; onChange: (q: QuoteState) => void; products: CRMProduct[]
  pricing: ReturnType<typeof computePricing>
}) {
  const sectionDiscounts = quote.sectionDiscounts || {}

  if (pricing.lineItems.length === 0) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-center">
          <p className="text-gray-400 font-medium mb-1">No products added yet</p>
          <p className="text-sm text-gray-600">Go back to Rooms and add products to your rooms.</p>
        </div>
      </div>
    )
  }

  return (
    <div className="p-6 space-y-5">
      <h3 className="text-base font-semibold text-gray-200">Bill of Quantities</h3>
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {/* BOQ Table */}
        <div className="lg:col-span-2 rounded-xl overflow-hidden border border-gray-800 bg-gray-900">
          <div className="overflow-x-auto">
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="bg-gray-800/80">
                  <th className="px-3 py-2.5 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-8">Sr.</th>
                  <th className="px-3 py-2.5 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Product</th>
                  <th className="px-3 py-2.5 text-left text-xs font-medium text-gray-500 uppercase tracking-wider hidden md:table-cell">Part Code</th>
                  <th className="px-3 py-2.5 text-center text-xs font-medium text-gray-500 uppercase tracking-wider w-12">Qty</th>
                  <th className="px-3 py-2.5 text-right text-xs font-medium text-gray-500 uppercase tracking-wider">Unit Price</th>
                  <th className="px-3 py-2.5 text-right text-xs font-medium text-gray-500 uppercase tracking-wider">Amount</th>
                </tr>
              </thead>
              <tbody>
                {(() => {
                  let srNo = 0
                  const rows: React.ReactNode[] = []
                  // Group items by category
                  const byCategory: Record<string, typeof pricing.lineItems> = {}
                  pricing.lineItems.forEach(item => { if (!byCategory[item.category]) byCategory[item.category] = []; byCategory[item.category].push(item) })
                  // Also show room breakdown
                  const CATEGORY_LABELS: Record<string, string> = { ELYSIA_SWITCHES: 'Elysia Switches', VITRUM_SWITCHES: 'Vitrum Switches', IR_CONTROLLERS: 'IR Controllers', SENSORS: 'Sensors', VDP: 'Video Door Phone', CURTAINS: 'Curtains', LOCKS: 'Smart Locks', LCD_PANELS: 'LCD Panels', NETWORKING: 'Networking', CONTROLLERS: 'Controllers' }

                  Object.entries(byCategory).forEach(([cat, items]) => {
                    const sec = pricing.sections.find(s => s.category === cat)
                    const discPct = sectionDiscounts[cat] ?? 0
                    rows.push(
                      <tr key={`cat-${cat}`} className="bg-gray-800/40">
                        <td colSpan={6} className="px-3 py-2 font-bold text-xs uppercase tracking-wider text-indigo-400">
                          {CATEGORY_LABELS[cat] || cat}
                          {discPct > 0 && <span className="ml-2 text-red-400 font-normal">({discPct}% discount applied)</span>}
                        </td>
                      </tr>
                    )
                    items.forEach(item => {
                      srNo++
                      const disc = discPct / 100
                      const discountedUnit = Math.round(item.unitPrice * (1 - disc))
                      const amount = discountedUnit * item.qty
                      rows.push(
                        <tr key={item.productId} className="border-b border-gray-800">
                          <td className="px-3 py-2.5 text-xs text-gray-600">{srNo}</td>
                          <td className="px-3 py-2.5 font-medium text-gray-200">{item.name}</td>
                          <td className="px-3 py-2.5 text-xs text-gray-600 font-mono hidden md:table-cell">{item.partCode}</td>
                          <td className="px-3 py-2.5 text-center text-gray-400">{item.qty}</td>
                          <td className="px-3 py-2.5 text-right text-gray-400">
                            {formatCurrency(item.unitPrice)}
                            {discPct > 0 && <span className="ml-1 text-[10px] text-red-400">−{discPct}%</span>}
                          </td>
                          <td className="px-3 py-2.5 text-right font-semibold text-yellow-400">{formatCurrency(amount)}</td>
                        </tr>
                      )
                    })
                    if (sec) {
                      rows.push(
                        <tr key={`sec-total-${cat}`} className="bg-indigo-900/10">
                          <td colSpan={5} className="px-3 py-1.5 text-right text-xs font-semibold text-gray-400">{CATEGORY_LABELS[cat] || cat} — Subtotal</td>
                          <td className="px-3 py-1.5 text-right text-xs font-bold text-yellow-400">{formatCurrency(sec.discountedItemTotal)}</td>
                        </tr>
                      )
                      if (sec.installCharge > 0) {
                        rows.push(
                          <tr key={`install-${cat}`} className="bg-indigo-900/5">
                            <td colSpan={5} className="px-3 py-1 text-right text-xs text-indigo-400">Installation ({Math.round(sec.installRate * 100)}%)</td>
                            <td className="px-3 py-1 text-right text-xs font-semibold text-indigo-400">+{formatCurrency(sec.installCharge)}</td>
                          </tr>
                        )
                      }
                    }
                  })
                  return rows
                })()}
              </tbody>
              <tfoot>
                {pricing.discountAmount > 0 && (
                  <tr>
                    <td colSpan={5} className="px-3 py-2 text-right text-sm text-red-400">Total Discount</td>
                    <td className="px-3 py-2 text-right text-sm text-red-400">−{formatCurrency(pricing.discountAmount)}</td>
                  </tr>
                )}
                {pricing.totalInstallation > 0 && (
                  <tr>
                    <td colSpan={5} className="px-3 py-1.5 text-right text-sm text-indigo-400">Total Installation & Setup</td>
                    <td className="px-3 py-1.5 text-right text-sm font-semibold text-indigo-400">+{formatCurrency(pricing.totalInstallation)}</td>
                  </tr>
                )}
                <tr className="bg-gray-800/80">
                  <td colSpan={5} className="px-3 py-3 text-right font-bold text-gray-200">Grand Total (excl. GST)</td>
                  <td className="px-3 py-3 text-right font-bold text-lg text-yellow-400">{formatCurrency(pricing.grandSubtotal)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>

        {/* Pricing summary with editable discounts — pinned on desktop so it
            can't end before the BOQ table and leave blank grid space next
            to it (see LeadDetail, which had the same 1-col/2-col grid). */}
        <div className="lg:sticky lg:top-5 lg:self-start lg:max-h-[calc(100vh-6rem)] lg:overflow-y-auto">
        <PricingSummary
          pricing={pricing}
          sectionDiscounts={sectionDiscounts}
          editable
          onDiscountChange={(cat, val) => onChange({ ...quote, sectionDiscounts: { ...sectionDiscounts, [cat]: val } })}
          onApplyAll={val => {
            const updated: Record<string, number> = {}
            pricing.sections.forEach(s => { updated[s.category] = val })
            onChange({ ...quote, sectionDiscounts: updated })
          }}
        />
        </div>
      </div>
    </div>
  )
}

// ── Floor Plan Print ──────────────────────────────────────────────────────────
async function printFloorPlan(quote: QuoteState, products: CRMProduct[]) {
  if (!quote.floorPlan?.data) { toast.error('No floor plan uploaded'); return }
  // the window is opened right away (a popup opened after an await is blocked), then filled in
  const win = window.open('', '_blank')
  // with a quotation read, the plan shows every placed switch / socket / IR / hub / sensor (as on the placement plan)
  let image = quote.floorPlan.data
  let devices = 0
  if (quote.wiring) {
    try {
      const marked = await markedLayoutImage(quote.floorPlan.data, quote.layoutFacts, quote.wiring)
      if (marked) { image = marked.dataUrl; devices = quote.wiring.matrix.rows.reduce((a, r) => a + r.counts.reduce((x, y) => x + y, 0), 0) }
    } catch (err) {
      console.error(err)
      toast.error('Could not draw the devices on the plan — showing the plain layout')
    }
  }
  const zones = quote.floorPlanZones || []
  const COLORS = ['#6366f1','#10b981','#f59e0b','#ef4444','#8b5cf6','#06b6d4','#f97316','#ec4899','#14b8a6','#84cc16']

  const zonesSVG = zones.map((z, zi) => {
    const pts = (z.points || []).map((p: {x:number;y:number}) => `${p.x},${p.y}`).join(' ')
    const color = COLORS[zi % COLORS.length]
    const cx = (z.points || []).reduce((s: number, p: {x:number;y:number}) => s + p.x, 0) / Math.max(z.points?.length || 1, 1)
    const cy = (z.points || []).reduce((s: number, p: {x:number;y:number}) => s + p.y, 0) / Math.max(z.points?.length || 1, 1)
    const devMap: Record<string, number> = {}
    ;(z.devices || []).forEach((d: {productId:string;qty:number}) => { devMap[d.productId] = (devMap[d.productId] || 0) + d.qty })
    const devLines = Object.entries(devMap).map(([pid, qty]) => {
      const prod = products.find(p => p.id === pid || p.partCode === pid)
      return prod ? `${prod.name} ×${qty}` : `${pid} ×${qty}`
    })
    return `
      <polygon points="${pts}" fill="${color}22" stroke="${color}" stroke-width="0.5"/>
      <text x="${cx}" y="${cy - (devLines.length * 1.2)}" text-anchor="middle" font-size="2.5" font-weight="bold" fill="${color}">${z.name}</text>
      ${devLines.map((line, li) => `<text x="${cx}" y="${cy + li * 2.8}" text-anchor="middle" font-size="2" fill="#374151">${line}</text>`).join('')}
    `
  }).join('')

  const html = `<!DOCTYPE html><html><head><title>Floor Plan — ${quote.customerName}</title>
  <style>body{margin:0;font-family:sans-serif;background:#fff} @page{margin:10mm;size:A4 landscape} @media print{.no-print{display:none}}</style></head>
  <body>
    <div class="no-print" style="padding:12px;background:#1e293b;display:flex;gap:12px;align-items:center">
      <span style="color:#e2e8f0;font-weight:bold;flex:1">Floor Plan — ${quote.customerName}</span>
      <button onclick="window.print()" style="padding:8px 20px;background:#4f46e5;color:white;border:none;border-radius:8px;cursor:pointer;font-weight:600">Download PDF</button>
    </div>
    <div style="padding:16px">
      <h2 style="margin:0 0 4px;color:#0f172a">Floor Plan · ${quote.customerName}</h2>
      <p style="margin:0 0 12px;color:#64748b;font-size:13px">${devices ? `${devices} device(s) placed` : `${zones.length} zone(s)`} · ${quote.floorPlan?.fileName || ''}</p>
      <svg viewBox="0 0 100 100" style="width:100%;max-height:calc(100vh - 140px);border:1px solid #e2e8f0;border-radius:8px" preserveAspectRatio="xMidYMid meet">
        <image href="${image}" x="0" y="0" width="100" height="100" preserveAspectRatio="xMidYMid meet"/>
        ${zonesSVG}
      </svg>
    </div>
  </body></html>`

  if (win) { win.document.write(html); win.document.close() }
}

// ── Step: Summary ──────────────────────────────────────────────────────────────
function SummaryStep({ quote, pricing, saving, onSave, onPdfChange, customers, products, isEdit }: {
  quote: QuoteState; pricing: ReturnType<typeof computePricing>; saving: boolean; onSave: () => void
  onPdfChange: (pdf: { data: string; fileName: string } | null) => void
  customers: Customer[]; products: CRMProduct[]; isEdit: boolean
}) {
  const customer = customers.find(c => c.id === quote.customerId)
  // Rooms & Products / BOQ are gone: the uploaded quotation is what gets saved
  const fromQuote = quotationTotals(quote.wiring?.matrix)
  const grandTotal = pricing.lineItems.length ? pricing.grandSubtotal : fromQuote?.total ?? 0
  const checks = [
    { label: 'Customer selected or named', ok: !!quote.customerId || quote.customerName.trim().length > 1 },
    { label: 'Quotation uploaded and read', ok: !!quote.wiring || pricing.lineItems.length > 0 },
  ]
  const canSave = checks.every(c => c.ok)

  function handlePdfUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    if (file.type !== 'application/pdf') { alert('Please select a PDF file'); return }
    const reader = new FileReader()
    reader.onload = ev => onPdfChange({ data: ev.target!.result as string, fileName: file.name })
    reader.readAsDataURL(file)
  }

  const existingPdfUrl = quote.pdfUrl
  const pendingPdf = quote.pdfAttachment

  return (
    <div className="max-w-2xl mx-auto p-6 space-y-5">
      <h3 className="text-base font-semibold text-gray-200">Summary & Save</h3>

      {/* Checklist */}
      <div className="bg-gray-800/50 rounded-xl p-4 space-y-2">
        {checks.map(c => (
          <div key={c.label} className={`flex items-center gap-2.5 text-sm ${c.ok ? 'text-green-400' : 'text-yellow-400'}`}>
            <Check className={`w-4 h-4 ${c.ok ? 'text-green-500' : 'text-yellow-500'}`} />
            {c.label}
            {!c.ok && <span className="text-xs text-yellow-600">(required)</span>}
          </div>
        ))}
      </div>

      {/* Overview */}
      <div className="grid grid-cols-2 gap-3">
        {[
          { label: 'Customer', value: customer?.name || quote.customerName || '—' },
          { label: 'Property Type', value: quote.bhkType || 'Custom' },
          { label: 'Rooms', value: quote.wiring ? quote.wiring.matrix.columns.join(', ') : `${(quote.rooms || []).length} room(s)` },
          { label: 'Floor Plan', value: quote.floorPlan?.fileName || 'Not uploaded' },
          { label: 'Lighting layout', value: quote.wiring ? 'Device placement from the quotation' : quote.lightingPlan?.rooms.length ? `${quote.lightingPlan.rooms.length} room(s) planned` : 'Not filled in' },
          { label: 'Products', value: `${quote.wiring ? quote.wiring.matrix.rows.length : pricing.lineItems.length} product type(s)` },
          { label: 'Valid for', value: `${quote.validDays} days` },
        ].map(({ label, value }) => (
          <div key={label} className="flex items-start gap-3 p-3.5 rounded-xl bg-gray-800/50 border border-gray-800">
            <div className="min-w-0">
              <p className="text-xs text-gray-500">{label}</p>
              <p className="text-sm font-semibold text-gray-200 truncate">{value}</p>
            </div>
          </div>
        ))}
      </div>

      {/* PDF Attachment */}
      <div className="p-4 rounded-xl bg-gray-800/50 border border-gray-700 space-y-3">
        <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Quotation PDF Attachment</p>
        {pendingPdf ? (
          <div className="flex items-center gap-3">
            <Upload className="w-4 h-4 text-indigo-400 shrink-0" />
            <span className="text-sm text-gray-200 truncate flex-1">{pendingPdf.fileName}</span>
            <button onClick={() => onPdfChange(null)} className="text-red-400 hover:text-red-300 transition-colors">
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        ) : existingPdfUrl ? (
          <div className="flex items-center gap-3">
            <FileImage className="w-4 h-4 text-green-400 shrink-0" />
            <a href={existingPdfUrl} target="_blank" rel="noopener noreferrer"
              className="text-sm text-indigo-400 hover:text-indigo-300 underline truncate flex-1">
              View attached PDF
            </a>
            <label className="text-xs text-gray-400 hover:text-gray-200 cursor-pointer transition-colors">
              Replace
              <input type="file" accept="application/pdf" className="hidden" onChange={handlePdfUpload} />
            </label>
          </div>
        ) : (
          <label className="flex items-center gap-3 cursor-pointer group">
            <Upload className="w-4 h-4 text-gray-500 group-hover:text-indigo-400 transition-colors shrink-0" />
            <span className="text-sm text-gray-500 group-hover:text-gray-300 transition-colors">
              Click to upload a PDF (quotation document, BOQ, etc.)
            </span>
            <input type="file" accept="application/pdf" className="hidden" onChange={handlePdfUpload} />
          </label>
        )}
      </div>

      {/* Grand total */}
      <div className="flex items-center justify-between p-4 rounded-xl bg-yellow-900/10 border border-yellow-800/30">
        <span className="text-base font-semibold text-gray-200">
          {!pricing.lineItems.length && quote.wiring?.matrix?.summaryTotal ? 'Grand Total (incl. Lights & GST, as per quotation)' : 'Grand Total (excl. GST)'}
        </span>
        <span className="text-2xl font-bold text-yellow-400">{formatCurrency(grandTotal)}</span>
      </div>

      {/* Pricing summary read-only */}
      {pricing.lineItems.length > 0 && <PricingSummary pricing={pricing} sectionDiscounts={quote.sectionDiscounts || {}} editable={false} />}

      <div className="flex items-center gap-3 pt-2 flex-wrap">
        <button onClick={onSave} disabled={!canSave || saving}
          className="flex items-center gap-2 px-6 py-2.5 rounded-xl bg-indigo-600 text-white font-semibold hover:bg-indigo-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
          <Check className="w-4 h-4" />
          {saving ? 'Saving…' : isEdit ? 'Update Quotation' : 'Save Quotation'}
        </button>
        {quote.floorPlan?.data && (
          <button onClick={() => printFloorPlan(quote, products)}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl border border-gray-700 text-gray-300 hover:bg-gray-800 transition-colors text-sm font-medium">
            🗺 Download Floor Plan PDF
          </button>
        )}
      </div>
      {!canSave && <p className="text-xs text-yellow-500">Complete the required fields before saving.</p>}
    </div>
  )
}

// ── Main QuotationBuilder ──────────────────────────────────────────────────────
export function QuotationBuilder() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { id: editId } = useParams<{ id: string }>()
  const isEditMode = !!editId
  const { user } = useAuth()
  const [step, setStep] = useState(0)
  const [customers, setCustomers] = useState<Customer[]>([])
  const [products, setProducts] = useState<CRMProduct[]>([])
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(isEditMode)

  const [quote, setQuote] = useState<QuoteState>({
    customerId:      searchParams.get('customerId') || '',
    customerName:    '',
    leadId:          searchParams.get('leadId') || '',
    validDays:       30,
    paymentTerms:    PAYMENT_TERMS_OPTIONS[0].value,
    notes:           '',
    bhkType:         '',
    sectionDiscounts: {},
    floorPlan:       null,
    extraFloorPlans: [],
    floorPlanZones:  [],
    lightingPlan:    null,
    wiring:          null,
    layoutFacts:     null,
    rooms:           [],
    pdfAttachment:   null,
    pdfUrl:          null,
  })

  useEffect(() => {
    const fetches: Promise<any>[] = [
      getDocs(collection(db, 'customers')),
      getDocs(collection(db, 'products')),
    ]
    if (isEditMode && editId) fetches.push(getDoc(doc(db, 'quotations', editId)))

    Promise.all(fetches).then(([custSnap, prodSnap, quotSnap]) => {
      const loadedCustomers = custSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }) as Customer)
      setCustomers(loadedCustomers)
      setProducts(prodSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }) as CRMProduct))

      if (quotSnap?.exists()) {
        const data = quotSnap.data() as any
        setQuote({
          customerId:       data.customerId || '',
          customerName:     data.customerName || '',
          leadId:           data.leadId || '',
          validDays:        data.validDays || 30,
          paymentTerms:     data.paymentTerms || PAYMENT_TERMS_OPTIONS[0].value,
          notes:            data.notes || '',
          bhkType:          data.bhkType || '',
          sectionDiscounts: data.sectionDiscounts || {},
          floorPlan:        data.floorPlanUrl
            ? { data: data.floorPlanUrl, mimeType: 'image/png', fileName: data.floorPlanFileName || 'floor-plan.png' }
            : null,
          extraFloorPlans:  [],
          floorPlanZones:   data.floorPlanZones || [],
          lightingPlan:     data.lightingPlan || null,
          wiring:           data.wiring || null,
          layoutFacts:      unpackLayoutFacts(data.layoutFacts),
          rooms:            data.rooms || [],
          pdfAttachment:    null,
          pdfUrl:           data.pdfUrl || null,
        })
      } else if (searchParams.get('customerId')) {
        const c = loadedCustomers.find((x: Customer) => x.id === searchParams.get('customerId'))
        if (c) setQuote(q => ({ ...q, customerName: c.name }))
      }
      setLoading(false)
    }).catch(console.error)
  }, [])

  const pricing = useMemo(() => computePricing(quote.rooms, products, quote.sectionDiscounts), [quote.rooms, products, quote.sectionDiscounts])

  const hasCustomer = !!quote.customerId || quote.customerName.trim().length > 1

  const handleSave = async () => {
    if (!hasCustomer || (pricing.lineItems.length === 0 && !quote.wiring)) { toast.error('Complete required fields'); return }
    setSaving(true)
    try {
      const validUntil = new Date()
      validUntil.setDate(validUntil.getDate() + quote.validDays)

      // Upload floor plan to Storage if it's a new base64 (not already a URL)
      let floorPlanUrl: string | null = null
      if (quote.floorPlan?.data?.startsWith('data:')) {
        try {
          const quotePath = isEditMode ? editId! : `tmp_${Date.now()}`
          const ext = quote.floorPlan.mimeType === 'application/pdf' ? 'pdf' : quote.floorPlan.mimeType.split('/')[1] || 'jpg'
          floorPlanUrl = (await uploadToCloudinary(dataUrlToBlob(quote.floorPlan.data), `floor-plan-${quotePath}.${ext}`, undefined, 10 * 1024 * 1024)).url
        } catch {
          // Storage upload failed — fall back to base64 in Firestore if small enough
          // Firestore document limit is 1MB; base64 inflates by ~33%
          const approxBytes = quote.floorPlan.data.length * 0.75
          if (approxBytes > 700_000) {
            toast.error('Floor plan too large to save (~1MB max). Please compress the image or deploy Firebase Storage rules.')
          } else {
            floorPlanUrl = quote.floorPlan.data
          }
        }
      } else if (quote.floorPlan?.data) {
        floorPlanUrl = quote.floorPlan.data // already a URL or previously stored base64
      }

      // Upload PDF attachment if a new one was selected
      let pdfUrl: string | null = quote.pdfUrl || null
      if (quote.pdfAttachment?.data) {
        try {
          pdfUrl = (await uploadToCloudinary(
            dataUrlToBlob(quote.pdfAttachment.data),
            quote.pdfAttachment.fileName || 'quotation.pdf',
          )).url
        } catch (err) {
          console.error('PDF upload failed', err)
          toast.error(`PDF upload failed — quotation saved without PDF attachment (${err instanceof Error ? err.message : 'unknown error'})`)
        }
      }

      // products and totals: the catalogue picks when there are any, else the uploaded quotation's own price tables
      const fromQuote = pricing.lineItems.length ? null : quotationTotals(quote.wiring?.matrix)
      const lineItems = pricing.lineItems.length
        ? pricing.lineItems.map((item, idx) => ({
          id:          `li_${idx + 1}`,
          productId:   item.productId,
          productName: item.name,
          productSpec: item.partCode,
          quantity:    item.qty,
          unitPrice:   item.unitPrice,
          lineTotal:   item.amount,
        }))
        : quotationLineItems(quote.wiring?.matrix).map((item, idx) => ({
          id:          `li_${idx + 1}`,
          productId:   '',
          productName: item.name,
          productSpec: item.code,
          quantity:    item.qty,
          unitPrice:   item.unitPrice,
          lineTotal:   item.amount,
        }))

      const status = 'draft'

      const rawPayload = {
        customerId:         quote.customerId,
        customerName:       quote.customerName,
        leadId:             quote.leadId || null,
        status,
        validUntil,
        paymentTerms:       quote.paymentTerms,
        notes:              quote.notes,
        bhkType:            quote.bhkType || null,
        rooms:              quote.rooms,
        floorPlanZones:     quote.floorPlanZones,
        lightingPlan:       quote.lightingPlan || null,
        wiring:             quote.wiring || null,
        // Firestore rejects nested arrays: the wall rectangles are stored flat
        layoutFacts:        quote.layoutFacts ? packLayoutFacts(quote.layoutFacts) : null,
        floorPlanUrl:       floorPlanUrl || null,
        floorPlanFileName:  quote.floorPlan?.fileName || null,
        pdfUrl:             pdfUrl || null,
        sectionDiscounts:   quote.sectionDiscounts,
        subtotal:           fromQuote ? fromQuote.subtotal : pricing.productSubtotal,
        discountAmount:     pricing.discountAmount,
        discountedSubtotal: fromQuote ? fromQuote.subtotal : pricing.discountedSubtotal,
        installationTotal:  fromQuote ? fromQuote.installation : pricing.totalInstallation,
        total:              fromQuote ? fromQuote.total : pricing.grandSubtotal,
        taxRate:            18,
        taxAmount:          0,
        discount:           pricing.discountAmount,
        lineItems,
        updatedAt:          serverTimestamp(),
      }
      // Firestore throws on `undefined` anywhere in the document
      const payload = stripUndefined(rawPayload) as typeof rawPayload

      if (isEditMode && editId) {
        // Get current version to increment
        const existing = await getDoc(doc(db, 'quotations', editId))
        const currentVersion = existing.exists() ? (existing.data().version || 1) : 1
        await updateDoc(doc(db, 'quotations', editId), { ...payload, version: currentVersion + 1 })
        toast.success(`Quotation updated (V${currentVersion + 1})`)
      } else {
        const quotationRef = await addDoc(collection(db, 'quotations'), {
          ...payload,
          quotationCode:  await nextQuotationCode(),
          version:        1,
          assignedPM:     user?.id,
          assignedPMName: user?.name,
          createdBy:      user?.id,
          createdAt:      serverTimestamp(),
        })
        if (quote.customerId) {
          const { doc: d, updateDoc: upd, arrayUnion } = await import('firebase/firestore')
          await upd(d(db, 'customers', quote.customerId), { quotationIds: arrayUnion(quotationRef.id), updatedAt: serverTimestamp() })
        }

        toast.success('Quotation saved')
      }

      navigate('/quotations')
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      toast.error(`${isEditMode ? 'Failed to update quotation' : 'Failed to save quotation'}: ${reason.slice(0, 160)}`, { duration: 9000 })
      console.error(err)
    } finally {
      setSaving(false)
    }
  }

  /** OCR the active floor-plan image for room names; adds rooms the plan does not already have */
  const readNamesFromImage = async () => {
    if (!quote.floorPlan?.data) { toast.error('Upload a floor plan first'); return }
    try {
      const plan0 = quote.lightingPlan || emptyPlan(DEFAULT_STYLE)
      const { labels, extent } = await ocrLabels(quote.floorPlan.data)
      const found = roomsFromLabels(labels, extent * 0.05, plan0.style)
        .filter(r => !plan0.rooms.some(x => x.type === r.type && x.name.toLowerCase() === r.name.toLowerCase()))
      if (found.length === 0) { toast('No room names could be read from the image — add rooms by hand'); return }
      setQuote(q => ({ ...q, lightingPlan: { ...(q.lightingPlan || emptyPlan(DEFAULT_STYLE)), rooms: [...(q.lightingPlan?.rooms || []), ...found] } }))
      toast.success(`Added ${found.length} room(s) — please check the names and sizes`)
    } catch (err) {
      console.error(err)
      toast.error('Could not read the image (it may be stored somewhere the browser cannot open). Add rooms by hand.')
    }
  }

  const canGoNext = () => {
    if (step === 0) return hasCustomer
    return true
  }

  if (loading) return (
    <div className="flex items-center justify-center h-64">
      <p className="text-gray-500">Loading quotation…</p>
    </div>
  )

  return (
    <div className="flex flex-col min-h-screen bg-gray-950">
      {/* Header */}
      <div className="flex items-center gap-4 px-6 py-4 bg-gray-900 border-b border-gray-800 shrink-0">
        <button onClick={() => navigate('/quotations')} className="p-2 rounded-xl text-gray-500 hover:text-gray-300 hover:bg-gray-800 transition-colors">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="flex-1">
          <h1 className="text-base font-bold text-gray-100">{isEditMode ? 'Edit Quotation' : 'New Quotation Builder'}</h1>
          {quote.customerName && <p className="text-xs text-gray-500">{quote.customerName}</p>}
        </div>
        {pricing.lineItems.length > 0 && (
          <div className="text-right">
            <p className="text-xs text-gray-500">Grand Total</p>
            <p className="text-base font-bold text-yellow-400">{formatCurrency(pricing.grandSubtotal)}</p>
          </div>
        )}
      </div>

      {/* Step indicator */}
      <div data-tour="step-indicator" className="flex items-center gap-0 px-6 py-4 bg-gray-900 border-b border-gray-800 shrink-0 overflow-x-auto">
        {STEPS.map((s, i) => (
          <div key={s.id} className="flex items-center gap-0">
            <button data-tour={`step-${s.id}-pill`} onClick={() => { if (i < step || (i === step + 1 && canGoNext())) setStep(i) }}
              className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-medium transition-colors whitespace-nowrap ${
                i === step ? 'bg-indigo-600 text-white' : i < step ? 'text-indigo-400 hover:bg-indigo-900/20' : 'text-gray-600'
              }`}>
              <span className={`w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold ${i < step ? 'bg-indigo-900/40 text-indigo-400' : i === step ? 'bg-white/20' : 'bg-gray-800 text-gray-600'}`}>
                {i < step ? <Check className="w-3 h-3" /> : i + 1}
              </span>
              {s.label}
            </button>
            {i < STEPS.length - 1 && <div className="w-6 h-px bg-gray-800 mx-1" />}
          </div>
        ))}
      </div>

      {/* Step content */}
      <div className="flex-1 overflow-y-auto">
        {step === 0 && <div data-tour="client-step-content"><ClientStep quote={quote} onChange={setQuote} customers={customers} setCustomers={setCustomers} /></div>}
        {step === 1 && <FloorPlanStep quote={quote} onChange={setQuote} products={products} onOpenPlan={() => setStep(2)} />}
        {step === 2 && (
          <LightingLayoutStep
            plan={quote.lightingPlan || emptyPlan(DEFAULT_STYLE)}
            onChange={plan => setQuote(q => ({ ...q, lightingPlan: plan }))}
            customerName={quote.customerName}
            hasFloorPlan={!!quote.floorPlan?.data}
            isImagePlan={!!quote.floorPlan?.data}
            onReadNamesFromImage={readNamesFromImage}
            wiring={quote.wiring}
            layoutFacts={quote.layoutFacts}
            onWiringChange={w => setQuote(q => ({ ...q, wiring: w }))}
            layoutImage={quote.floorPlan?.data || null}
          />
        )}
        {step === 3 && <SummaryStep quote={quote} pricing={pricing} saving={saving} onSave={handleSave} onPdfChange={pdf => setQuote(q => ({ ...q, pdfAttachment: pdf }))} customers={customers} products={products} isEdit={isEditMode} />}
      </div>

      {/* Footer nav */}
      <div className="flex items-center justify-between px-6 py-4 bg-gray-900 border-t border-gray-800 shrink-0">
        <button onClick={() => setStep(s => Math.max(0, s - 1))} disabled={step === 0}
          className="flex items-center gap-2 px-4 py-2 rounded-xl border border-gray-700 text-gray-400 hover:text-gray-200 hover:bg-gray-800 transition-colors disabled:opacity-40 disabled:cursor-not-allowed text-sm font-medium">
          <ArrowLeft className="w-4 h-4" /> Previous
        </button>

        <span className="text-xs text-gray-600">{step + 1} / {STEPS.length}</span>

        {step < STEPS.length - 1 ? (
          <button onClick={() => { if (canGoNext()) setStep(s => s + 1); else toast.error('Please select a customer or type a name first') }}
            className="flex items-center gap-2 px-4 py-2 rounded-xl bg-indigo-600 text-white hover:bg-indigo-500 transition-colors text-sm font-semibold">
            Next <ArrowRight className="w-4 h-4" />
          </button>
        ) : (
          <button onClick={handleSave} disabled={saving || !hasCustomer || pricing.lineItems.length === 0}
            className="flex items-center gap-2 px-6 py-2 rounded-xl bg-indigo-600 text-white hover:bg-indigo-500 transition-colors text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed">
            <Check className="w-4 h-4" />
            {saving ? 'Saving…' : isEditMode ? 'Update Quotation' : 'Save Quotation'}
          </button>
        )}
      </div>
    </div>
  )
}
