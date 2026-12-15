/**
 * FedEx duty details from the mailbox script into Accounts > FedEx > Shipment tracking.
 *
 * The mailbox script (scripts/fedex-gmail) reads two kinds of FedEx mail and sends only the few fields in
 * them, never the mail text or its pay links, with header x-inbox-secret (the same FEDEX_INBOX_SECRET the
 * tracking import uses):
 *
 *   "ROD Duty Notification: AWB# <n>"   -> shipper company, product description, total payable (rounded)
 *   "Import charge payment due ... <n>" -> the exact amount due
 *
 * They are saved on the shipment in its own `emailDuties` field, so the FedEx Import Tool (FiT) upload,
 * which fills `fit`, is never overwritten. The page shows the FiT value when there is one and this one
 * otherwise. A shipment that is not in the CRM yet is reported back as `missing` so the script tries again
 * once the tracking import has added it. Safe to send the same mail twice.
 *
 * Needs FEDEX_INBOX_SECRET and FIREBASE_SERVICE_ACCOUNT_JSON. Self-contained on purpose: files under api/
 * are bundled one by one, so nothing here imports another file of this repo.
 */
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { initializeApp, getApps, cert, type App } from 'firebase-admin/app'
import { getFirestore, type Firestore } from 'firebase-admin/firestore'

type Obj = Record<string, unknown>

const COLLECTION = 'fedexShipments'
const MAX_ITEMS = 50

export const STATUS_PENDING = 'Payment pending'
export const STATUS_PAID = 'Complete'

export interface DutyItem {
  /** The mail's own id, echoed back so the script knows which mails are done. */
  id: string
  kind: 'rod' | 'due'
  trackingNumber: string
  shipperCompany?: string
  description?: string
  /** The rounded "Total Payable on Delivery" of the notification. */
  totalPayable?: number
  /** The exact "Payment due INR" of the payment-due mail. */
  amount?: number
}

/** What is saved on the shipment as `emailDuties`. */
export interface EmailDuties {
  shipperCompany?: string
  product?: string
  dutiesCharges?: number
  /** Which mail the charge came from: the exact amount beats the rounded one. */
  dutiesSource?: 'rod' | 'due'
  dutiesStatus?: string
  updatedAtMs?: number
}

/** Plain one-line text: control characters out, spaces squeezed, cut to a sensible length. */
function cleanText(v: unknown, max = 120): string {
  if (typeof v !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function cleanAmount(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(/,/g, '')) : NaN
  return Number.isFinite(n) && n > 0 && n < 10_000_000 ? Math.round(n * 100) / 100 : undefined
}

/** One item from the script, checked; or the reason it was refused. */
export function cleanItem(raw: unknown): DutyItem | string {
  if (!raw || typeof raw !== 'object') return 'not an object'
  const r = raw as Obj
  const trackingNumber = cleanText(r.trackingNumber, 20).replace(/\D/g, '')
  if (trackingNumber.length !== 12 && trackingNumber.length !== 15) return 'not a tracking number'
  const id = cleanText(r.id, 60)
  if (!id) return 'no mail id'
  if (r.kind === 'rod') {
    const shipperCompany = cleanText(r.shipperCompany, 80)
    const description = cleanText(r.description, 120)
    const totalPayable = cleanAmount(r.totalPayable)
    if (!shipperCompany && !description && totalPayable === undefined) return 'nothing to save'
    return {
      id, kind: 'rod', trackingNumber,
      ...(shipperCompany ? { shipperCompany } : {}),
      ...(description ? { description } : {}),
      ...(totalPayable !== undefined ? { totalPayable } : {}),
    }
  }
  if (r.kind === 'due') {
    const amount = cleanAmount(r.amount)
    if (amount === undefined) return 'no amount'
    return { id, kind: 'due', trackingNumber, amount }
  }
  return 'unknown kind'
}

/**
 * The shipment's `emailDuties` after this item. Only what the mail says is written, never a blank, and a
 * shipment already marked Complete is not set back to pending by a late mail.
 */
export function applyDuty(existing: EmailDuties | undefined, item: DutyItem, now: number): EmailDuties {
  const out: EmailDuties = { ...(existing ?? {}) }
  const paid = out.dutiesStatus === STATUS_PAID
  if (item.kind === 'rod') {
    if (item.shipperCompany) out.shipperCompany = item.shipperCompany
    if (item.description) out.product = item.description
    // The notification's total is rounded, so it never replaces the exact amount.
    if (item.totalPayable !== undefined && out.dutiesSource !== 'due') {
      out.dutiesCharges = item.totalPayable
      out.dutiesSource = 'rod'
    }
  } else if (item.amount !== undefined) {
    out.dutiesCharges = item.amount
    out.dutiesSource = 'due'
  }
  if (!paid) out.dutiesStatus = STATUS_PENDING
  out.updatedAtMs = now
  return out
}

let adminApp: App | undefined
function getDb(): Firestore {
  if (!adminApp) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
    if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON not configured')
    adminApp = getApps()[0] ?? initializeApp({ credential: cert(JSON.parse(raw)) })
  }
  return getFirestore(adminApp)
}

type Result = { id: string; trackingNumber?: string; status: 'saved' | 'missing' | 'ignored'; reason?: string }

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })
  const expected = process.env.FEDEX_INBOX_SECRET
  if (!expected) return res.status(501).json({ error: 'FEDEX_INBOX_SECRET is not set on the server' })
  if (req.headers['x-inbox-secret'] !== expected) return res.status(403).json({ error: 'wrong secret' })

  const items = (req.body as Obj | undefined)?.items
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'Send items: [...]' })
  if (items.length > MAX_ITEMS) return res.status(400).json({ error: `Send at most ${MAX_ITEMS} items at a time` })

  try {
    const db = getDb()
    const results: Result[] = []
    for (const raw of items) {
      const item = cleanItem(raw)
      if (typeof item === 'string') {
        const id = cleanText((raw as Obj | null)?.id, 60)
        results.push({ id, status: 'ignored', reason: item })
        continue
      }
      const ref = db.collection(COLLECTION).doc(item.trackingNumber)
      const snap = await ref.get()
      if (!snap.exists) {
        results.push({ id: item.id, trackingNumber: item.trackingNumber, status: 'missing' })
        continue
      }
      const data = snap.data() as Obj
      if (data.removed === true) {
        results.push({ id: item.id, trackingNumber: item.trackingNumber, status: 'ignored', reason: 'removed from the list' })
        continue
      }
      const next = applyDuty(data.emailDuties as EmailDuties | undefined, item, Date.now())
      await ref.set({ emailDuties: next }, { merge: true })
      results.push({ id: item.id, trackingNumber: item.trackingNumber, status: 'saved' })
    }
    return res.status(200).json({ results })
  } catch (e) {
    return res.status(500).json({ error: e instanceof Error ? e.message : 'could not save' })
  }
}
