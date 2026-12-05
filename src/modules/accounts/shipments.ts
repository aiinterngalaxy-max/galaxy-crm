import type { TrackResult } from '../../../api/fedex-track'

export type { TrackResult }

export interface ShipmentDetails {
  supplier: string
  product: string
  invoiceNumber: string
  boeNumber: string
  bcd: number | null
  sws: number | null
  igst: number | null
  otherCharges: number | null
  dutyTotal: number | null
  notes: string
}

export type ShipmentDocKind = 'invoice' | 'duty'

export interface ShipmentDoc {
  kind: ShipmentDocKind
  fileName: string
  driveFileId: string
  driveViewUrl: string
}

export interface Shipment extends ShipmentDetails {
  id: string
  trackingNumber: string
  tracking?: TrackResult & { fetchedAt: number }
  trackingError?: string
  documents: ShipmentDoc[]
  createdByName: string
  createdAtMs: number
  /** Deleted from the list. The record stays so the mailbox import doesn't bring it back. */
  removed?: boolean
  /** What the FedEx Import Tool download says about this shipment. */
  fit?: FitInfo
}

export const EMPTY_DETAILS: ShipmentDetails = {
  supplier: '', product: '', invoiceNumber: '', boeNumber: '',
  bcd: null, sws: null, igst: null, otherCharges: null, dutyTotal: null, notes: '',
}

export const REFRESH_AFTER_MS = 3 * 60 * 60 * 1000

/** Splits pasted text into tracking numbers; spaces inside one number are allowed only on single-number input. */
export function parseTrackingNumbers(input: string): { valid: string[]; invalid: string[] } {
  const valid: string[] = []
  const invalid: string[] = []
  for (const part of input.split(/[,;\n]+/)) {
    const raw = part.trim()
    if (!raw) continue
    const compact = raw.replace(/[\s-]+/g, '')
    if (/^\d{10,34}$/.test(compact)) {
      if (!valid.includes(compact)) valid.push(compact)
    } else invalid.push(raw)
  }
  return { valid, invalid }
}

/** The stated total if there is one, else the sum of the parts, else null (never a fake zero). */
export function dutyAmount(d: ShipmentDetails): number | null {
  if (d.dutyTotal !== null) return d.dutyTotal
  const parts = [d.bcd, d.sws, d.igst, d.otherCharges].filter((n): n is number => n !== null)
  return parts.length ? Math.round(parts.reduce((a, b) => a + b, 0) * 100) / 100 : null
}

export function dutyMismatch(d: ShipmentDetails): boolean {
  if (d.dutyTotal === null || [d.bcd, d.sws, d.igst].some(n => n === null)) return false
  const sum = d.bcd! + d.sws! + d.igst! + (d.otherCharges ?? 0)
  return Math.abs(sum - d.dutyTotal) > 2
}

export function needsRefresh(s: Shipment, now: number): boolean {
  // Saved before weight, service etc. were kept: fetch once more, delivered or not.
  if (s.tracking && s.tracking.service === undefined) return true
  if (s.tracking?.delivered) return false
  return !s.tracking || now - s.tracking.fetchedAt > REFRESH_AFTER_MS
}

export type ShipmentBox = 'all' | 'transit' | 'documents' | 'payment' | 'cleared'

export const BOXES: [ShipmentBox, string][] = [
  ['transit', 'In transit'], ['documents', 'Document missing'], ['payment', 'Payment pending'],
  ['cleared', 'Customs cleared'], ['all', 'All shipments'],
]

const isDelivered = (s: Shipment) => !!s.tracking?.delivered || /^delivered$/i.test(s.fit?.status ?? '')

/** Which of the dashboard boxes a shipment counts in, besides "all". Delivered ones count in none. */
export function inBox(s: Shipment, box: ShipmentBox): boolean {
  if (box === 'all') return true
  if (isDelivered(s)) return false
  const documents = /document/i.test(s.fit?.status ?? '')
  if (box === 'documents') return documents
  if (box === 'payment') return /pending/i.test(`${s.fit?.dutiesStatus ?? ''} ${s.fit?.status ?? ''}`)
  if (box === 'cleared') {
    return /clear/i.test(s.fit?.status ?? '') ||
      !!s.tracking?.events?.some(e => /release\s*-\s*import|clearance completed/i.test(e.description))
  }
  return !documents
}

export const shipDay = (s: Shipment) => (s.fit?.shipDate || s.tracking?.shipDate || '').slice(0, 10)
export const statusOf = (s: Shipment) => s.tracking?.status || s.fit?.status || (s.trackingError ? 'FedEx error' : 'Not fetched')

export function filterShipments(list: Shipment[], search: string, box: ShipmentBox): Shipment[] {
  const needle = search.trim().toLowerCase()
  return list
    .filter(s => !s.removed && inBox(s, box))
    .filter(s => !needle ||
      `${s.trackingNumber} ${s.supplier} ${s.product} ${s.invoiceNumber} ${s.tracking?.origin ?? ''} ${s.fit?.supplierCompany ?? ''} ${s.fit?.recipientName ?? ''}`
        .toLowerCase().includes(needle))
    .sort((a, b) => shipDay(b).localeCompare(shipDay(a)) || b.createdAtMs - a.createdAtMs)
}

// ─── FedEx Import Tool download (shipments.csv) ──────────────────────────────

export interface FitInfo {
  status: string
  actions: string
  invoiceValue: string
  supplierCompany: string
  supplierContact: string
  shipperCountry: string
  shipperCity: string
  recipientName: string
  recipientCompany: string
  serviceType: string
  packages: string
  brokerOption: string
  accountNumber: string
  dutiesCharges: number | null
  dutiesStatus: string
  shipDate: string
}

/** Rows keyed by the file's own column names. "-" in the file means blank. */
export function readFitRows(rows: Record<string, string>[]): { trackingNumber: string; fit: FitInfo }[] {
  const out: { trackingNumber: string; fit: FitInfo }[] = []
  for (const row of rows) {
    const get = (k: string) => { const v = (row[k] ?? '').trim(); return v === '-' ? '' : v }
    const trackingNumber = get('Tracking Number').replace(/\D/g, '')
    if (!/^\d{10,34}$/.test(trackingNumber)) continue
    const day = get('Ship Date').match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
    const charges = get('Duties & Taxes Charges').replace(/,/g, '')
    out.push({
      trackingNumber,
      fit: {
        status: get('Status'),
        actions: get('Actions'),
        invoiceValue: get('Invoice Value'),
        supplierCompany: get('Shipper Company'),
        supplierContact: get('Shipper Name'),
        shipperCountry: get('Shipper Country'),
        shipperCity: get('Shipper City'),
        recipientName: get('Recipient Contact Name'),
        recipientCompany: get('Recipient Company'),
        serviceType: get('Service Type'),
        packages: get('No of Packages'),
        brokerOption: get('Broker Option'),
        accountNumber: get('Account Number'),
        dutiesCharges: charges && Number.isFinite(Number(charges)) ? Number(charges) : null,
        // The file's own header is misspelt "Taxex".
        dutiesStatus: (get('Duties & Taxex Status') || get('Duties & Taxes Status')).replace(/_/g, ' '),
        shipDate: day ? `${day[3]}-${day[2]}-${day[1]}` : '',
      },
    })
  }
  return out
}

/** What an import writes on a shipment: the file's facts, plus supplier and duty only where nothing is recorded yet. */
export function fitUpdate(existing: ShipmentDetails | undefined, fit: FitInfo) {
  const update: { fit: FitInfo; supplier?: string; dutyTotal?: number } = { fit }
  if (!existing?.supplier && fit.supplierCompany) update.supplier = fit.supplierCompany
  if ((existing?.dutyTotal ?? null) === null && fit.dutiesCharges !== null) update.dutyTotal = fit.dutiesCharges
  return update
}

/** Date part of a FedEx timestamp as "5 Dec 2026", without shifting it into another time zone. */
export function trackDate(value: string): string {
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return ''
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${Number(m[3])} ${months[Number(m[2]) - 1]} ${m[1]}`
}

/** [label, value] pairs worth showing: whatever FedEx sent and whatever came from documents. Blanks are left out. */
export function shipmentFacts(s: Shipment): [string, string][] {
  const t = s.tracking
  const money = (n: number | null) => (n === null ? '' : `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`)
  const rows: [string, string | undefined][] = [
    ['Status', t?.status],
    ['Service', t?.service],
    ['Shipped', trackDate(t?.shipDate ?? '')],
    [t?.delivered ? 'Delivered' : 'ETA', trackDate((t?.delivered ? t.actualDelivery : t?.estimatedDelivery) ?? '')],
    ['From', t?.origin],
    ['To', t?.destination],
    ['Last seen', t?.lastLocation],
    ['Received at', t?.receivedAt],
    ['Weight', t?.weight],
    ['Packages', t?.packages],
    ['Box size', t?.dimensions],
    ['Handling', t?.handling],
    ['Supplier', s.supplier],
    ['Supplier contact', s.fit?.supplierContact],
    ['Invoice value', s.fit?.invoiceValue],
    ['Recipient', [s.fit?.recipientName, s.fit?.recipientCompany].filter(Boolean).join(', ')],
    ['Duties status', s.fit?.dutiesStatus],
    ['FedEx action needed', s.fit?.actions],
    ['Broker option', s.fit?.brokerOption],
    ['Account number', s.fit?.accountNumber],
    ['Product', s.product],
    ['Supplier invoice no.', s.invoiceNumber],
    ['Bill of entry no.', s.boeNumber],
    ['Basic customs duty', money(s.bcd)],
    ['Social welfare surcharge', money(s.sws)],
    ['IGST', money(s.igst)],
    ['Other charges', money(s.otherCharges)],
    ['Total duty paid', money(s.dutyTotal)],
    ['Notes', s.notes],
  ]
  return rows.filter((r): r is [string, string] => !!r[1])
}

// ─── Reading an uploaded invoice / duty bill ──────────────────────────────────

export function extractionPrompt(kind: ShipmentDocKind, text: string): string {
  const shape = kind === 'invoice'
    ? '{"supplier":"","product":"","invoiceNumber":""}\nsupplier: the seller/exporter. product: the goods listed, with quantities, in one short line.'
    : '{"boeNumber":"","bcd":null,"sws":null,"igst":null,"otherCharges":null,"dutyTotal":null}\nAll amounts in INR as plain numbers. bcd = basic customs duty, sws = social welfare surcharge, igst = integrated GST, otherCharges = other duty or handling fees, dutyTotal = the total payable as printed. boeNumber = bill of entry number.'
  return `Read this ${kind === 'invoice' ? 'supplier invoice' : 'courier import duty bill / bill of entry'}.

SOURCE TEXT:
${text.slice(0, 20000)}

Return only this JSON:
${shape}
Leave a value "" or null if the text does not state it. Never calculate or guess.`
}

/**
 * Parses the AI reply. An amount is kept only if those digits really occur in
 * the document, so an invented duty figure can't slip into the books.
 */
export function readExtraction(
  kind: ShipmentDocKind,
  reply: string,
  source: string,
): { fields: Partial<ShipmentDetails>; rejected: string[] } {
  const start = reply.indexOf('{')
  const end = reply.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('The AI reply was not readable. Type the details in.')
  const parsed = JSON.parse(reply.slice(start, end + 1)) as Record<string, unknown>

  const fields: Partial<ShipmentDetails> = {}
  const rejected: string[] = []
  const textKeys = kind === 'invoice' ? (['supplier', 'product', 'invoiceNumber'] as const) : (['boeNumber'] as const)
  for (const k of textKeys) {
    const v = parsed[k]
    if (typeof v === 'string' && v.trim()) fields[k] = v.trim()
  }
  if (kind === 'duty') {
    const numbers = new Set(
      (source.replace(/(\d),(?=\d)/g, '$1').match(/\d+(\.\d+)?/g) ?? []).map(Number),
    )
    for (const k of ['bcd', 'sws', 'igst', 'otherCharges', 'dutyTotal'] as const) {
      const v = parsed[k]
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) continue
      if (v === 0 || numbers.has(v)) fields[k] = v
      else rejected.push(k)
    }
  }
  return { fields, rejected }
}
