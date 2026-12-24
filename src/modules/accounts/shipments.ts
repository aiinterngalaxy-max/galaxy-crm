import type { TrackResult } from '../../../api/fedex-track'
import type { CiLine } from './ciParse'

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
   * What FedEx's duty emails say (shipper company, product, duties amount and whether it is paid), saved by
   * the mailbox script. Shown only where the Import Tool file has nothing, so an upload always wins.
   */
  emailDuties?: EmailDuties
  /**
   * Who the shipment is for, picked by hand: one or more customers, and/or our own stock.
   * Names are kept so the list needs no lookup. When absent, the older single customer below is used.
   */
  allocations?: Allocation[]
  /** First customer in `allocations`, kept in step with it. Older shipments only have this. */
  customerId?: string
  customerName?: string
  /** What is in this shipment, per pick: lines ticked from the customer's project orders, or typed in. */
  products?: ShipmentProduct[]
  /** Supplier commercial invoices uploaded for this shipment, with the product lines a person confirmed. */
  invoices?: CiInvoice[]
}

/** Saved by api/fedex-duties from FedEx's "ROD Duty Notification" and "Import charge payment due" mails. */
export interface EmailDuties {
  shipperCompany?: string
  product?: string
  dutiesCharges?: number
  dutiesStatus?: string
}

/** The Import Tool file's value, else the one from FedEx's duty emails. */
export const shipperCompanyOf = (s: Shipment) => s.fit?.supplierCompany || s.emailDuties?.shipperCompany
export const dutiesChargesOf = (s: Shipment) => s.fit?.dutiesCharges ?? s.emailDuties?.dutiesCharges
export const dutiesStatusOf = (s: Shipment) => s.fit?.dutiesStatus || s.emailDuties?.dutiesStatus
export const productOf = (s: Shipment) => s.tracking?.contents || s.emailDuties?.product

/** One product line of a supplier invoice, as confirmed by a person. */
export interface CiSavedLine {
  id: string
  /** The supplier's own text, as read from the file (or typed for a row added by hand). */
  supplierText: string
  /** What we call it; blank until someone fills it in. */
  ourName: string
  qty: number
  /** English for a supplier text written in Chinese, from the AI. A hint only; the supplier's text is kept. */
  englishText?: string
}

/** An uploaded supplier invoice (Excel/CSV) and its confirmed lines. */
export interface CiInvoice {
  id: string
  fileName: string
  /** Missing when the file could not be uploaded and only the lines were kept. */
  fileUrl?: string
  uploadedAt: number
  uploadedBy: string
  lines: CiSavedLine[]
}

/** A CI line as it is being edited: quantity still text. `manual` rows were added by hand, so their supplier text is typed. */
export interface CiDraft {
  id: string
  supplierText: string
  ourName: string
  qty: string
  manual: boolean
  englishText?: string
}

export const ciDraftsFromRead = (lines: CiLine[]): CiDraft[] =>
  lines.map(l => ({ id: l.id, supplierText: l.supplierText, ourName: '', qty: String(l.qty), manual: false }))

export const ciDraftsFromSaved = (lines: CiSavedLine[]): CiDraft[] =>
  lines.map(l => ({ id: l.id, supplierText: l.supplierText, ourName: l.ourName, qty: String(l.qty), manual: false, ...(l.englishText ? { englishText: l.englishText } : {}) }))

/** What to show for a line: our name when filled in, else the supplier's text. */
export const ciLabel = (l: Pick<CiSavedLine, 'supplierText' | 'ourName'>) => l.ourName || l.supplierText

/**
 * Turns the edited rows into the lines that are saved. Empty rows are dropped. A row with a name needs a
 * quantity above 0, else `error` names it; a row with a quantity but no name is an error too.
 */
export function cleanCiDrafts(drafts: CiDraft[]): { lines: CiSavedLine[]; error?: string } {
  const lines: CiSavedLine[] = []
  for (const d of drafts) {
    const supplierText = d.supplierText.trim().replace(/\s+/g, ' ')
    const ourName = d.ourName.trim().replace(/\s+/g, ' ')
    const qtyText = d.qty.trim()
    if (!supplierText && !ourName && !qtyText) continue
    if (!supplierText && !ourName) return { lines: [], error: `A row with quantity ${qtyText} has no product name` }
    const qty = Number(qtyText.replace(/,/g, ''))
    if (!qtyText || !Number.isFinite(qty) || qty <= 0) return { lines: [], error: `${ourName || supplierText}: enter a quantity above 0` }
    const englishText = d.englishText?.trim()
    lines.push({ id: d.id, supplierText, ourName, qty, ...(englishText ? { englishText } : {}) })
  }
  return { lines }
}

/** An invoice still under review: its lines can already be linked to products, before it is saved. */
export interface PendingCi {
  invoice: CiInvoice
  /** Why the review table cannot be saved yet (e.g. a row without a quantity), if so. */
  error?: string
}

/**
 * The invoice being reviewed, as the products section sees it. Rows that are not valid yet (no quantity,
 * no name) are left out instead of blocking, so the valid lines can be linked while the rest is fixed;
 * `error` says what still has to be fixed before saving. Null when no line is valid yet.
 */
export function ciPendingInvoice(meta: { id: string; fileName: string; uploadedBy: string }, drafts: CiDraft[]): PendingCi | null {
  const lines = drafts.flatMap(d => cleanCiDrafts([d]).lines)
  if (!lines.length) return null
  const { error } = cleanCiDrafts(drafts)
  return { invoice: { ...meta, uploadedAt: 0, lines }, ...(error ? { error } : {}) }
}

/**
 * Fills "our name" of an invoice line from the order line it was linked to, so it is entered once.
 * Only a blank name is filled, from a product that came from a customer's order line; the first such
 * product wins. Names a person typed are never changed.
 */
export function fillOurNames(invoices: CiInvoice[], items: Pick<ShipmentProduct, 'name' | 'ciLineId' | 'orderItemId'>[]): CiInvoice[] {
  const named = new Map<string, string>()
  for (const p of items) if (p.ciLineId && p.orderItemId && p.name.trim() && !named.has(p.ciLineId)) named.set(p.ciLineId, p.name.trim())
  if (!named.size) return invoices
  return invoices.map(inv => ({
    ...inv,
    lines: inv.lines.map(l => (l.ourName ? l : { ...l, ourName: named.get(ciRef(inv.id, l.id)) ?? l.ourName })),
  }))
}

/**
 * One product in a shipment, for one pick in `allocations` (a customer, or stock).
 * When it was ticked from a project's material order, the project and order line are kept with it.
 */
export interface ShipmentProduct {
  /** Customer id, or STOCK_ID. */
  forId: string
  name: string
  qty: number
  projectId?: string
  projectTitle?: string
  orderItemId?: string
  /** The invoice line this came from (see `ciRef`), when it was linked to one. */
  ciLineId?: string
}

/** A product line of a customer's project order, as the Shipments page offers it. */
export interface OrderLine {
  projectId: string
  projectTitle: string
  /** The CRM project code, printed as the Buyer's Order No. on a challan. */
  projectCode?: string
  orderItemId: string
  name: string
  ordered: number
  delivered: number
}

/** Units of an order line not delivered yet. */
export const openQty = (l: Pick<OrderLine, 'ordered' | 'delivered'>) => Math.max(0, l.ordered - l.delivered)

/** A product row as it is being edited: ticked or not, and quantity still text. */
export interface ProductDraft {
  forId: string
  name: string
  qty: string
  checked: boolean
  projectId?: string
  projectTitle?: string
  orderItemId?: string
  ciLineId?: string
}

/**
 * Turns the edited rows into what is saved. Unticked and unnamed rows are dropped, and so are rows
 * for a customer no longer picked. A kept row needs a quantity above 0, else `error` names it.
 */
export function cleanProducts(drafts: ProductDraft[], pickedIds: string[]): { items: ShipmentProduct[]; error?: string } {
  const items: ShipmentProduct[] = []
  for (const d of drafts) {
    const name = d.name.trim().replace(/\s+/g, ' ')
    if (!d.checked || !name || !pickedIds.includes(d.forId)) continue
    const qty = Number(d.qty.trim())
    if (!d.qty.trim() || !Number.isFinite(qty) || qty <= 0) return { items: [], error: `${name}: enter a quantity above 0` }
    items.push({
      forId: d.forId, name, qty,
      ...(d.orderItemId ? { projectId: d.projectId, projectTitle: d.projectTitle, orderItemId: d.orderItemId } : {}),
      ...(d.ciLineId ? { ciLineId: d.ciLineId } : {}),
    })
  }
  return { items }
}

/** Key of one invoice line, unique across all the invoices of a shipment (line ids repeat from file to file). */
export const ciRef = (invoiceId: string, lineId: string) => `${invoiceId}:${lineId}`

/** An invoice line with the key products use to point at it. */
export interface CiRefLine {
  ref: string
  fileName: string
  line: CiSavedLine
}

export function ciRefLines(s: Pick<Shipment, 'invoices'>): CiRefLine[] {
  return (s.invoices ?? []).flatMap(inv => inv.lines.map(line => ({ ref: ciRef(inv.id, line.id), fileName: inv.fileName, line })))
}

/** How many of each invoice line the given products take, by `ciRef`. Products not linked to a line are not counted. */
export function ciAllocated(items: { ciLineId?: string; qty: number }[]): Map<string, number> {
  const taken = new Map<string, number>()
  for (const p of items) if (p.ciLineId) taken.set(p.ciLineId, (taken.get(p.ciLineId) ?? 0) + p.qty)
  return taken
}

/** Pieces of an invoice line not given to anyone yet. Never below 0. */
export const ciLeft = (qty: number, taken: number) => Math.max(0, Math.round((qty - taken) * 1e6) / 1e6)

/** The first invoice line given out more than it has, as a message; undefined when none is. */
export function ciOverAllocated(items: ShipmentProduct[], lines: CiRefLine[]): string | undefined {
  const taken = ciAllocated(items)
  for (const l of lines) {
    const t = taken.get(l.ref) ?? 0
    if (t > l.line.qty + 1e-9) return `${ciLabel(l.line)}: ${t} given out, but the invoice has only ${l.line.qty}`
  }
  return undefined
}

/** When picks change, products of a customer (or stock) no longer picked go too. Empty when nothing to drop. */
export function dropUnpickedProducts(s: Pick<Shipment, 'products'>, next: Allocation[]): { products?: ShipmentProduct[] } {
  const ids = next.map(a => a.id)
  const kept = (s.products ?? []).filter(p => ids.includes(p.forId))
  return kept.length === (s.products ?? []).length ? {} : { products: kept }
}

/** "Acme Homes: Motion sensor × 4, Hub × 1 · Stock: Cable × 10", for the details panel, download and search. */
export function productsText(s: Pick<Shipment, 'products' | 'allocations' | 'customerId' | 'customerName'>): string {
  const products = s.products ?? []
  if (!products.length) return ''
  const names = new Map(allocationsOf(s).map(a => [a.id, a.name]))
  const groups = new Map<string, string[]>()
  for (const p of products) {
    const who = names.get(p.forId) ?? (p.forId === STOCK_ID ? 'Stock' : 'Removed customer')
    groups.set(who, [...(groups.get(who) ?? []), `${p.name} × ${p.qty}`])
  }
  return [...groups].map(([who, list]) => `${who}: ${list.join(', ')}`).join(' · ')
}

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
  if (box === 'payment') return /pending/i.test(`${dutiesStatusOf(s) ?? ''} ${s.fit?.status ?? ''}`)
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
    const raw = (shipperCompanyOf(s) ?? '').trim().replace(/\s+/g, ' ')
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
    .filter(s => shipper === null || shipperKey(shipperCompanyOf(s)) === shipper)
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
export const PRODUCTS_COLUMN = 'Products in shipment'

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
  col('Duties and taxes charges', s => formatRupees(dutiesChargesOf(s))),
  col('Duties and taxes status', s => dutiesStatusOf(s)),
  col('Product', s => productOf(s)),
  col(PRODUCTS_COLUMN, s => productsText(s)),
  col(SHIPPER_COLUMN, s => shipperCompanyOf(s)),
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
const NOT_IN_TABLE = ['Product', PRODUCTS_COLUMN]
export const TABLE_COLUMNS: Column[] = COLUMNS.filter(([label]) => !NOT_IN_TABLE.includes(label))
