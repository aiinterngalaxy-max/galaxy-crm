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

export function filterShipments(list: Shipment[], search: string, show: 'all' | 'active' | 'delivered'): Shipment[] {
  const needle = search.trim().toLowerCase()
  return list
    .filter(s => !s.removed)
    .filter(s => show === 'all' || (show === 'delivered') === !!s.tracking?.delivered)
    .filter(s => !needle ||
      `${s.trackingNumber} ${s.supplier} ${s.product} ${s.invoiceNumber} ${s.tracking?.origin ?? ''}`
        .toLowerCase().includes(needle))
    .sort((a, b) => b.createdAtMs - a.createdAtMs)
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
