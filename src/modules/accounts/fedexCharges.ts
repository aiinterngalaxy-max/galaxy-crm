/**
 * FedEx charges per tracking number: what FedEx billed for each shipment, line by line (transport,
 * discount, fuel, taxes ...). One Firestore document per tracking number in `fedexCharges`, keyed by
 * the tracking number, so reading the same file again updates a shipment instead of adding it twice.
 *
 * Only the money and the shipment's size are kept. Sender and recipient names and addresses in the
 * download are left out on purpose: billing doesn't need them.
 *
 * Nothing here reads FedEx or Firestore. The rows come from an uploaded Billing Online charge
 * download (see fedexChargeParse.ts).
 */
export interface FedexChargeLine {
  /** FedEx's own label, as written (Transportation Charge, Fuel Surcharge, MH CGST 9.% ...). */
  label: string
  /** Discounts are negative. */
  amount: number
}

export interface FedexCharge {
  /** Document id and tracking number (the air waybill number). */
  id: string
  trackingNumber: string
  /** The invoice number without dashes, the same key as in `fedexInvoices`. */
  invoiceId: string
  invoiceNumber: string
  /** YYYY-MM-DD. Missing when the file had no readable date. */
  invoiceDate?: string
  dueDate?: string
  currency: string
  /** FedEx's service name, e.g. "FedEx Intl Priority". */
  service?: string
  pieces?: number
  weight?: number
  weightUnit?: string
  origin?: string
  destination?: string
  lines: FedexChargeLine[]
  /** What FedEx billed for this tracking number in all. */
  total: number
  /** The whole invoice's amount as printed on each row, kept to check the totals against. */
  invoiceTotal?: number
  source: 'upload' | 'email'
  updatedAtMs: number
  updatedBy: string
  updatedByName: string
}

export type ParsedCharge = Omit<FedexCharge, 'source' | 'updatedAtMs' | 'updatedBy' | 'updatedByName'>

const round2 = (n: number) => Math.round(n * 100) / 100

export interface InvoiceCheck {
  invoiceNumber: string
  /** The tracking numbers' totals added up. */
  chargesTotal: number
  /** The invoice amount FedEx printed on the rows. Missing when the file didn't have it. */
  invoiceTotal?: number
  /** True when the two agree to within 5 paise, or when there is no printed total to compare. */
  ok: boolean
}

/**
 * For each invoice in the file: do the tracking numbers' totals add up to the invoice amount?
 * A mismatch usually means rows are missing from the download, so it is shown before saving.
 */
export function invoiceChecks(charges: Pick<ParsedCharge, 'invoiceId' | 'invoiceNumber' | 'total' | 'invoiceTotal'>[]): InvoiceCheck[] {
  const by = new Map<string, InvoiceCheck>()
  for (const c of charges) {
    const cur = by.get(c.invoiceId) ?? { invoiceNumber: c.invoiceNumber, chargesTotal: 0, ok: true }
    cur.chargesTotal = round2(cur.chargesTotal + c.total)
    if (c.invoiceTotal !== undefined) cur.invoiceTotal = c.invoiceTotal
    by.set(c.invoiceId, cur)
  }
  const out = [...by.values()]
  for (const c of out) c.ok = c.invoiceTotal === undefined || Math.abs(c.chargesTotal - c.invoiceTotal) <= 0.05
  return out
}

/** Newest invoice first, then by tracking number, so a screen lists the latest shipments on top. */
export function sortCharges<T extends Pick<FedexCharge, 'invoiceDate' | 'trackingNumber'>>(list: T[]): T[] {
  return [...list].sort((a, b) =>
    (b.invoiceDate ?? '').localeCompare(a.invoiceDate ?? '') || a.trackingNumber.localeCompare(b.trackingNumber))
}
