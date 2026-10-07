const Q = '/api/topz-quotations'
const B = '/api/topz-bookings'

export const TOPZ_TEAM = ['Smita', 'Amisha', 'Bharti'] as const

/** Business alias each team member signs quotes with — the client sees this name, not the real one. */
export const TOPZ_BUSINESS_NAME: Record<typeof TOPZ_TEAM[number], string> = {
  Smita: 'Soniya',
  Amisha: 'Bhumika',
  Bharti: 'Nisha',
}

/** An extra add-on line on a quote (toll, parking, border tax, or any custom charge). */
export interface ExtraCharge {
  label: string
  amount: number
}

export interface SavedQuotation {
  id: string
  quoteNo: string
  createdAt: string
  status: 'draft' | 'sent' | 'follow_up' | 'lost' | 'converted'
  tripType: 'outstation' | 'local'
  isRoundTrip: boolean
  clientName: string
  clientPhone: string
  clientEmail: string
  pickupDate: string
  pickupLocation: string
  dropDate: string
  dropLocation: string
  passengers: string
  estimatedKm: string
  vehicleName: string
  vehicleCategory: string
  /** Number of identical vehicles quoted (e.g. 2 × 17-Seater). Defaults to 1. */
  units?: number
  days: number
  totalAmount: number
  /** Which team member sent this quote (real name — used to look up their business alias). */
  sentBy?: string
  /** Optional add-on charges (toll, parking, border tax, custom) included in totalAmount. */
  extraCharges?: ExtraCharge[]
  /** Flat discount taken off the whole quote after add-ons, already reflected in totalAmount. */
  specialDiscount?: number
  /** 'full' = built with the full quotation tool (default for pre-existing rows). 'quick' = fast WhatsApp quote. */
  type?: 'full' | 'quick'
  /** Where the enquiry came from. Quick Quotes default to 'WhatsApp'. */
  source?: string
  /** Freeform timing text for Quick Quotes, e.g. "6:30 AM – 11:00 PM". */
  timing?: string
  /** Freeform extra charges / terms text for Quick Quotes, e.g. "Toll/Parking extra, After 11PM +₹600". */
  extraChargesText?: string
  /** Freeform notes — for Quick Quotes, typically the pasted original WhatsApp message. */
  notes?: string
  /** Next follow-up date for a quote that hasn't converted or been lost yet. */
  followUpDate?: string
}

export interface Booking {
  id: string
  createdAt: string
  quoteNo: string
  clientName: string
  clientPhone: string
  vehicleName: string
  pickupDate: string
  dropDate: string
  pickupLocation: string
  dropLocation: string
  totalAmount: number
  advancePaid: number
  status: 'confirmed' | 'in_progress' | 'completed' | 'cancelled'
  notes: string
  tripType: 'outstation' | 'local'
  supplier?: string
  /** Profit/loss on this booking in ₹. Positive = profit, negative = loss. */
  commission: number
  /** Which team member took/handled this booking. */
  takenBy?: string
  /** Team member who actually closed/did this booking (shown beside the source). */
  doneBy?: string
  /** Date the booking was confirmed/done (YYYY-MM-DD). */
  bookingDoneDate?: string
}

async function call<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts })
  if (!res.ok) throw new Error(`API error ${res.status}: ${await res.text()}`)
  return res.json()
}

// ─── Quotations ───────────────────────────────────────────────────────────────

export async function getQuotations(): Promise<SavedQuotation[]> {
  return call<SavedQuotation[]>(Q)
}

export async function saveQuotation(q: SavedQuotation): Promise<void> {
  await call(Q, { method: 'POST', body: JSON.stringify(q) })
}

export async function updateQuotationStatus(id: string, status: SavedQuotation['status']): Promise<void> {
  await call(`${Q}?id=${encodeURIComponent(id)}&status=${encodeURIComponent(status)}`, { method: 'PUT' })
}

export async function deleteQuotation(id: string): Promise<void> {
  await call(`${Q}?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
}

// ─── Bookings ─────────────────────────────────────────────────────────────────

export async function getBookings(): Promise<Booking[]> {
  return call<Booking[]>(B)
}

export async function saveBooking(b: Booking): Promise<void> {
  await call(B, { method: 'POST', body: JSON.stringify(b) })
}

export async function updateBooking(b: Booking): Promise<void> {
  await saveBooking(b)
}

export async function deleteBooking(id: string): Promise<void> {
  await call(`${B}?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
}
