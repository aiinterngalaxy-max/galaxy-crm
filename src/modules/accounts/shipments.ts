import type { TrackResult } from '../../../api/fedex-track'

export type { TrackResult }

/**
 * One row in Accounts > Shipments. Everything shown comes from FedEx, from one of
 * two places: `tracking` (FedEx Track API) or `fit` (FedEx Import Tool download).
 * See docs/SHIPMENTS_WORKFLOW.md.
 */
export interface Shipment {
  id: string
  trackingNumber: string
  tracking?: TrackResult & { fetchedAt: number }
  trackingError?: string
  createdAtMs: number
  /** Deleted from the list. The record stays so the mailbox import doesn't bring it back. */
  removed?: boolean
  /** What the FedEx Import Tool download says about this shipment. */
  fit?: FitInfo
  /**
   * Who the shipment is for, picked by hand: one or more customers, and/or our own stock.
   * Names are kept so the list needs no lookup. When absent, the older single customer below is used.
   */
  allocations?: Allocation[]
  /** First customer in `allocations`, kept in step with it. Older shipments only have this. */
  customerId?: string
  customerName?: string
  /** Products on the supplier's commercial invoice (CI), typed in by hand. */
  ciItems?: CiItem[]
}

/** One line of a commercial invoice: just the product and how many. */
export interface CiItem {
  name: string
  qty: number
}

/** A line as it is being typed: quantity is still text. */
export interface CiDraftRow {
  name: string
  qty: string
}

/**
 * Turns typed rows into what is saved. Rows with no product name are dropped;
 * a named row needs a quantity above 0, otherwise `error` says which row is wrong.
 */
export function cleanCiItems(rows: CiDraftRow[]): { items: CiItem[]; error?: string } {
  const items: CiItem[] = []
  for (const [i, row] of rows.entries()) {
    const name = row.name.trim().replace(/\s+/g, ' ')
    if (!name) continue
    const qty = Number(row.qty.trim())
    if (!row.qty.trim() || !Number.isFinite(qty) || qty <= 0) {
      return { items: [], error: `Row ${i + 1} (${name}): enter a quantity above 0` }
    }
    items.push({ name, qty })
  }
  return { items }
}

/** "Hub × 2, Motion sensor × 4" for the details panel, download and search. */
export const ciItemsText = (items: CiItem[] | undefined) =>
  (items ?? []).map(it => `${it.name} × ${it.qty}`).join(', ')

/** One shipment can be "clubbed": goods for several customers, our stock, or both. */
export interface Allocation {
  kind: 'customer' | 'stock'
  /** Customer document id; STOCK_ID for stock. */
  id: string
  name: string
}

export const STOCK_ID = 'stock'
export const STOCK: Allocation = { kind: 'stock', id: STOCK_ID, name: 'Stock' }

/** Picks for a shipment, stock first. Reads the older single-customer fields when there is no list yet. */
export function allocationsOf(s: Pick<Shipment, 'allocations' | 'customerId' | 'customerName'>): Allocation[] {
  const list = s.allocations ?? (s.customerId ? [{ kind: 'customer' as const, id: s.customerId, name: s.customerName || 'Removed customer' }] : [])
  return [...list.filter(a => a.kind === 'stock'), ...list.filter(a => a.kind === 'customer')]
}

/** Short text for the table: "Not assigned", "Stock", "Acme Homes", "Acme Homes +1", "Stock + 2 customers". */
export function allocationSummary(list: Allocation[]): string {
  const stock = list.some(a => a.kind === 'stock')
  const customers = list.filter(a => a.kind === 'customer')
  if (!stock && !customers.length) return 'Not assigned'
  if (stock && !customers.length) return 'Stock'
  if (stock) return `Stock + ${customers.length} customer${customers.length === 1 ? '' : 's'}`
  return customers.length === 1 ? customers[0].name : `${customers[0].name} +${customers.length - 1}`
}

/** The fields saved for a new set of picks; customerId/customerName follow the first customer. */
export function allocationUpdate(list: Allocation[]) {
  const ordered = allocationsOf({ allocations: list })
  const first = ordered.find(a => a.kind === 'customer')
  return { allocations: ordered, customerId: first?.id ?? '', customerName: first?.name ?? '' }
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

/** Label created: still waiting for FedEx's first scan, so asked again sooner. */
export const LABEL_REFRESH_AFTER_MS = 15 * 60 * 1000

/**
 * The supplier has printed the label but FedEx has not scanned the package yet.
 * FedEx's code for this is OC ("Shipment information sent to FedEx"). Live tracking wins over the file.
 */
export function isLabelCreated(s: Shipment): boolean {
  if (s.tracking?.statusCode === 'OC') return true
  return /label created|shipment information sent/i.test(s.tracking?.status || s.fit?.status || '')
}

export function needsRefresh(s: Shipment, now: number): boolean {
  // Saved before weight, service etc. were kept: fetch once more, delivered or not.
  if (s.tracking && s.tracking.service === undefined) return true
  if (s.tracking?.delivered) return false
  if (!s.tracking) return true
  return now - s.tracking.fetchedAt > (isLabelCreated(s) ? LABEL_REFRESH_AFTER_MS : REFRESH_AFTER_MS)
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

/** Shipper company names that differ only in case or spacing count as one company. */
export const shipperKey = (name: string | undefined) => (name ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

export interface ShipperOption {
  /** shipperKey of the name; '' for shipments the FedEx file gave no shipper company for. */
  key: string
  name: string
  count: number
}

/** Every shipper company once, A to Z, with how many shipments it has; "no shipper company" last. */
export function shipperCompanies(list: Shipment[]): ShipperOption[] {
  const groups = new Map<string, { count: number; spellings: Map<string, number> }>()
  for (const s of list) {
    if (s.removed) continue
    const raw = (s.fit?.supplierCompany ?? '').trim().replace(/\s+/g, ' ')
    const key = shipperKey(raw)
    const g = groups.get(key) ?? { count: 0, spellings: new Map<string, number>() }
    g.count++
    g.spellings.set(raw, (g.spellings.get(raw) ?? 0) + 1)
    groups.set(key, g)
  }
  return [...groups].map(([key, g]) => ({
    key,
    // Shown as it is spelt most often.
    name: key ? [...g.spellings].sort((a, b) => b[1] - a[1])[0][0] : 'No shipper company',
    count: g.count,
  })).sort((a, b) => Number(!a.key) - Number(!b.key) || a.name.localeCompare(b.name))
}

/** `shipper` is a shipperKey to show only that company's shipments; null shows all. */
export function filterShipments(list: Shipment[], search: string, box: ShipmentBox, shipper: string | null = null): Shipment[] {
  const needle = search.trim().toLowerCase()
  return list
    .filter(s => !s.removed && inBox(s, box))
    .filter(s => shipper === null || shipperKey(s.fit?.supplierCompany) === shipper)
    .filter(s => !needle || COLUMNS.some(([, value]) => value(s).toLowerCase().includes(needle)))
    // Label created first (they have no ship date yet, so would otherwise sink to the bottom), then newest first.
    .sort((a, b) => Number(isLabelCreated(b)) - Number(isLabelCreated(a)) ||
      shipDay(b).localeCompare(shipDay(a)) || b.createdAtMs - a.createdAtMs)
}

// ─── FedEx Import Tool download (shipments.csv) ──────────────────────────────

export interface FitInfo {
  status: string
  actions: string
  assignedTo: string
  specialHandling: string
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
        assignedTo: get('Assigned To'),
        specialHandling: get('Special Handling'),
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

/** Date part of a FedEx timestamp as "5 Dec 2026", without shifting it into another time zone. */
export function trackDate(value: string): string {
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return ''
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${Number(m[3])} ${months[Number(m[2]) - 1]} ${m[1]}`
}

/** Shown when FedEx did not give a value. Nothing is typed, estimated or defaulted. */
export const NONE = '-'
export const CI_COLUMN = 'Commercial invoice items'

export const SHIPPER_COLUMN = 'Shipper company'

/** The one column that is picked in the CRM instead of coming from FedEx. */
export const CUSTOMER_COLUMN = 'Customer'

/** "273.00 USD" → "$273.00". Any other currency is shown as FedEx gave it. */
export function formatInvoiceValue(value: string | undefined): string {
  const v = (value ?? '').trim()
  const usd = /USD/i.test(v) && v.match(/^(?:USD\s*)?([\d.,]+)\s*(?:USD)?$/i)
  return usd ? `$${usd[1]}` : v
}

/** Duties and taxes are charged in India, so the FiT number is rupees: 1234.8 → "₹1,234.80". */
export function formatRupees(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return ''
  return `₹${value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

type Column = [string, (s: Shipment) => string]
const col = (label: string, value: (s: Shipment) => string | undefined): Column => [label, s => value(s) || NONE]

/** Table, details panel and downloaded file. Live tracking wins over the Import Tool file. */
export const COLUMNS: Column[] = [
  col('Tracking number', s => s.trackingNumber),
  // Every pick in full, for the details panel, the download and search. The table shows a summary.
  col(CUSTOMER_COLUMN, s => allocationsOf(s).map(a => a.name).join(', ')),
  col('Status', s => s.tracking?.status || s.fit?.status),
  col('Ship date', s => trackDate(shipDay(s))),
  col('ETA', s => (s.tracking?.delivered ? '' : trackDate(s.tracking?.estimatedDelivery ?? ''))),
  col('Invoice value', s => formatInvoiceValue(s.fit?.invoiceValue)),
  col('Duties and taxes charges', s => formatRupees(s.fit?.dutiesCharges)),
  col('Duties and taxes status', s => s.fit?.dutiesStatus),
  col('Product', s => s.tracking?.contents),
  col(CI_COLUMN, s => ciItemsText(s.ciItems)),
  col(SHIPPER_COLUMN, s => s.fit?.supplierCompany),
  col('Shipper name', s => s.fit?.supplierContact),
  col('Delivered', s => trackDate(s.tracking?.actualDelivery ?? '')),
  col('Service type', s => s.tracking?.service || s.fit?.serviceType),
  col('No of packages', s => s.tracking?.packages || s.fit?.packages),
  col('Weight', s => s.tracking?.weight),
  col('Box size', s => s.tracking?.dimensions),
  col('Special handling', s => s.tracking?.handling || s.fit?.specialHandling),
  col('Last seen', s => s.tracking?.lastLocation),
  col('Received at', s => s.tracking?.receivedAt),
  col('Broker option', s => s.fit?.brokerOption),
]

/** Shown in the details panel and the download, but not as a table column. */
const NOT_IN_TABLE = ['Product', CI_COLUMN]
export const TABLE_COLUMNS: Column[] = COLUMNS.filter(([label]) => !NOT_IN_TABLE.includes(label))
