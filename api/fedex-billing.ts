/**
 * FedEx billing PDFs from the mailbox script into Accounts > FedEx > Billing.
 *
 * The mailbox script (scripts/fedex-gmail) sends a FedEx billing PDF as base64 with header
 * x-inbox-secret (the same FEDEX_INBOX_SECRET the tracking import uses). Two kinds are read, by rule,
 * with no AI:
 *
 *   "Your FedEx Invoice <no>"  -> the invoice (number, date, due date, amount) in `fedexInvoices`, and
 *                                  every tracking number's charge lines in `fedexCharges`;
 *   "Your FedEx account"       -> the Statement of Account: the Amount Due of each invoice is written to
 *                                  `fedexInvoices`, so Account balance and Past due follow FedEx's own figures.
 *
 * Nothing is saved unless the numbers add up (lines to subtotal, shipments to the invoice, invoices to the
 * statement balance); a PDF that does not add up is reported back and left alone. Names and addresses in the
 * PDF are never read. Safe to send the same PDF twice.
 *
 * Needs FEDEX_INBOX_SECRET and FIREBASE_SERVICE_ACCOUNT_JSON. Self-contained on purpose: files under api/
 * are bundled one by one, so nothing here imports another file of this repo.
 */
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { initializeApp, getApps, cert, type App } from 'firebase-admin/app'
import { getFirestore, type Firestore } from 'firebase-admin/firestore'

type Obj = Record<string, unknown>

const round2 = (n: number) => Math.round(n * 100) / 100
const money = (s: string) => round2(parseFloat(s.replace(/,/g, '')))
const AMOUNT = String.raw`-?[\d,]+\.\d\d`

/** dd/mm/yyyy (FedEx India) -> YYYY-MM-DD. */
function isoDate(s: string): string | undefined {
  const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  if (!m) return undefined
  const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]))
  if (d.getUTCFullYear() !== +m[3] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[1]) return undefined
  return d.toISOString().slice(0, 10)
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

// ── Reading ───────────────────────────────────────────────────────────────────

export interface PdfPiece { s: string; x: number; y: number; w: number }

/**
 * Pieces of text with their position -> lines of text. Pieces on the same baseline are one line; a gap
 * wider than a word space becomes two spaces, so a table's columns can be told apart again.
 */
export function pieceLines(pieces: PdfPiece[]): string[] {
  const rows: { y: number; items: PdfPiece[] }[] = []
  for (const p of [...pieces].sort((a, b) => b.y - a.y)) {
    if (!p.s.trim()) continue
    const row = rows.find(r => Math.abs(r.y - p.y) <= 2.5)
    if (row) row.items.push(p)
    else rows.push({ y: p.y, items: [p] })
  }
  return rows.map(r => {
    let out = ''
    let end = -Infinity
    for (const p of r.items.sort((a, b) => a.x - b.x)) {
      const gap = p.x - end
      out += out === '' ? p.s : gap > 4 ? `  ${p.s}` : gap > 0.5 && !out.endsWith(' ') && !p.s.startsWith(' ') ? ` ${p.s}` : p.s
      end = p.x + p.w
    }
    return out.replace(/\s+$/, '')
  }).filter(Boolean)
}

export type PdfKind = 'invoice' | 'statement' | 'other'

export function kindOf(lines: string[]): PdfKind {
  const text = lines.join('\n')
  // The monthly Statement of Account, and the "Reminder: payment outstanding" letter that lists the same invoices.
  if (/Account Balance:/i.test(text) && (/Statement of Account/i.test(text) || /Transaction Details/i.test(text))) return 'statement'
  if (/Freight\/Tax Invoice/i.test(text) && /Invoice Number:/i.test(text)) return 'invoice'
  return 'other'
}

export interface InvoiceShipment {
  trackingNumber: string
  shipDate?: string
  service: string
  pieces: number
  weightKg: number
  /** Freight + other charges as printed, before GST (GST is on the invoice, not per shipment). */
  total: number
  lines: { label: string; amount: number }[]
}

export interface ParsedInvoice {
  invoiceNumber: string
  invoiceDate?: string
  dueDate?: string
  /** Amount Due on the invoice, GST included. */
  amountDue: number
  shipments: InvoiceShipment[]
  /** Sum of the shipments, before GST. */
  shipmentsTotal: number
  /** Why the charges can not be trusted; empty when everything adds up. */
  problems: string[]
}

const SHIPMENT_HEAD = new RegExp(String.raw`^(\d{10,15})\s+(\d{2}/\d{2}/\d{4})\s+(.+?)\s+(\d+)\s+([\d.]+)\s*kg\b.*?(${AMOUNT})\s+(${AMOUNT})\s+(${AMOUNT})$`)
const AMOUNT_ONLY = new RegExp(`^${AMOUNT}$`)
/** A charge line ends the text line: label, then amount, as the last two cells. The cells before them (names, addresses) are never read. */
const LABEL = /^[A-Za-z][A-Za-z0-9 ./&%()'+-]{1,60}$/

export function parseInvoice(lines: string[]): ParsedInvoice | null {
  let invoiceNumber = ''
  let invoiceDate: string | undefined
  let dueDate: string | undefined
  let amountDue = NaN
  let declared = 0
  for (const line of lines) {
    let m: RegExpMatchArray | null
    if (!invoiceNumber && (m = line.match(/Invoice Number:\s*(\d{9})\b/))) invoiceNumber = m[1]
    else if (!invoiceDate && (m = line.match(/Invoice Date:\s*(\d{2}\/\d{2}\/\d{4})/))) invoiceDate = isoDate(m[1])
    else if (!dueDate && (m = line.match(/Due Date:\s*(\d{2}\/\d{2}\/\d{4})/))) dueDate = isoDate(m[1])
    else if (Number.isNaN(amountDue) && (m = line.match(new RegExp(String.raw`Amount Due\s+(${AMOUNT})\s*INR`)))) amountDue = money(m[1])
    else if (!declared && (m = line.match(/^Shipments:\s*(\d+)\s*$/))) declared = +m[1]
  }
  if (!invoiceNumber || Number.isNaN(amountDue)) return null

  const shipments: InvoiceShipment[] = []
  const subtotals: number[] = []
  let current: InvoiceShipment | null = null
  for (const line of lines) {
    const head = line.match(SHIPMENT_HEAD)
    if (head) {
      current = {
        trackingNumber: head[1], shipDate: isoDate(head[2]), service: head[3].trim(),
        pieces: +head[4], weightKg: parseFloat(head[5]), total: money(head[8]), lines: [],
      }
      shipments.push(current)
      subtotals.push(NaN)
      continue
    }
    if (!current) continue
    const cells = line.trim().split(/\s{2,}/)
    if (cells.length < 2) continue
    const amount = cells[cells.length - 1]
    const label = cells[cells.length - 2].trim()
    if (!AMOUNT_ONLY.test(amount) || !LABEL.test(label)) continue
    if (/^subtotal\b/i.test(label)) subtotals[subtotals.length - 1] = money(amount)
    else if (!/^(total|amount)\b/i.test(label)) current.lines.push({ label, amount: money(amount) })
  }

  const problems: string[] = []
  if (shipments.length === 0) problems.push('no shipment lines were found')
  if (declared && declared !== shipments.length) problems.push(`the invoice says ${declared} shipments but ${shipments.length} were read`)
  shipments.forEach((s, i) => {
    const sum = round2(s.lines.reduce((t, l) => t + l.amount, 0))
    if (s.lines.length === 0) problems.push(`${s.trackingNumber}: no charge lines`)
    else if (Math.abs(sum - s.total) > 0.05) problems.push(`${s.trackingNumber}: charges add to ${sum} but the shipment total is ${s.total}`)
    if (!Number.isNaN(subtotals[i]) && Math.abs(subtotals[i] - s.total) > 0.05) problems.push(`${s.trackingNumber}: subtotal ${subtotals[i]} differs from ${s.total}`)
  })
  const shipmentsTotal = round2(shipments.reduce((t, s) => t + s.total, 0))
  // GST sits on the invoice, not on each shipment: the shipments can only be a little under the amount due.
  if (shipments.length && (shipmentsTotal > amountDue + 0.05 || shipmentsTotal < amountDue * 0.7)) {
    problems.push(`shipments add to ${shipmentsTotal} but the amount due is ${amountDue}`)
  }
  return { invoiceNumber, invoiceDate, dueDate, amountDue, shipments, shipmentsTotal, problems }
}

export interface StatementInvoice {
  invoiceNumber: string
  /** The date of its "Invoice" row; missing when the statement only shows payments against it. */
  invoiceDate?: string
  /** The original amount from its "Invoice" row. */
  amount?: number
  /** FedEx's Amount Due on the statement; negative when over-paid or credited. */
  amountDue: number
}

export interface ParsedStatement {
  date?: string
  accountBalance: number
  /** Payments FedEx has received but not yet applied to an invoice (negative), as listed on a reminder letter. */
  unapplied: number
  invoices: StatementInvoice[]
  problems: string[]
}

export function parseStatement(lines: string[]): ParsedStatement | null {
  let date: string | undefined
  let accountBalance = NaN
  const byNumber = new Map<string, StatementInvoice>()
  let unapplied = 0
  for (const line of lines) {
    let m: RegExpMatchArray | null
    if (!date && (m = line.match(/\bDate:\s*(\d{2}\/\d{2}\/\d{4})/))) date = isoDate(m[1])
    if (Number.isNaN(accountBalance) && (m = line.match(new RegExp(String.raw`Account Balance:\s*(${AMOUNT})\s*INR`)))) accountBalance = money(m[1])
    const segs = line.trim().split(/\s{2,}/)
    // Reminder letter: "<invoice>  EXPF  11/06/2026  95  4,685.40  -79.41" (type, date, age, original, due)
    if (segs.length === 6 && /^\d{9}$/.test(segs[0]) && /^\d{2}\/\d{2}\/\d{4}$/.test(segs[2]) && AMOUNT_ONLY.test(segs[4]) && AMOUNT_ONLY.test(segs[5])) {
      byNumber.set(segs[0], { invoiceNumber: segs[0], invoiceDate: isoDate(segs[2]), amount: money(segs[4]), amountDue: money(segs[5]) })
      continue
    }
    // Reminder letter: a payment not yet applied to any invoice: "Payment  21/08/2026  -1,737.32  -1,737.32"
    if (segs.length === 4 && /^payment$/i.test(segs[0]) && /^\d{2}\/\d{2}\/\d{4}$/.test(segs[1]) && AMOUNT_ONLY.test(segs[3])) {
      unapplied = round2(unapplied + money(segs[3]))
      continue
    }
    if (segs.length < 6 || !/^\d{9}$/.test(segs[0]) || !/^\d{2}\/\d{2}\/\d{4}$/.test(segs[1])) continue
    const due = segs[segs.length - 1]
    const act = segs[segs.length - 2]
    if (!new RegExp(`^${AMOUNT}$`).test(due) || !new RegExp(`^${AMOUNT}$`).test(act)) continue
    const row = byNumber.get(segs[0]) ?? { invoiceNumber: segs[0], amountDue: money(due) }
    row.amountDue = money(due)
    if (/^invoice$/i.test(segs[2])) { row.invoiceDate = isoDate(segs[1]); row.amount = money(act) }
    byNumber.set(segs[0], row)
  }
  if (Number.isNaN(accountBalance)) return null
  const invoices = [...byNumber.values()]
  const problems: string[] = []
  if (!date) problems.push('the statement date was not found')
  if (invoices.length === 0) problems.push('no invoices were found on the statement')
  const sum = round2(invoices.reduce((t, i) => t + i.amountDue, 0) + unapplied)
  if (Math.abs(sum - accountBalance) > 0.05) problems.push(`invoices add to ${sum} but the account balance is ${accountBalance}`)
  return { date, accountBalance, unapplied, invoices, problems }
}

/**
 * What a new invoice document starts with. An invoice dated on or before the newest statement already applied,
 * and not on it, was paid in full: starting it as open would make an old invoice, read late, look unpaid.
 */
export function startingBalance(amountDue: number, invoiceDate: string | undefined, lastStatement: string | undefined): { balance: number; balanceAsOf?: string } {
  if (invoiceDate && lastStatement && invoiceDate <= lastStatement) return { balance: 0, balanceAsOf: lastStatement }
  return { balance: amountDue, ...(invoiceDate ? { balanceAsOf: invoiceDate } : {}) }
}

// ── Saving ────────────────────────────────────────────────────────────────────

/** FedEx India invoices fall due 15 days after the invoice date (7 Dec -> 22 Dec). Only used when no due date is known. */
const TERMS_DAYS = 15

let adminApp: App | undefined
function getDb(): Firestore {
  if (!adminApp) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
    if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON not configured')
    adminApp = getApps()[0] ?? initializeApp({ credential: cert(JSON.parse(raw)) })
  }
  return getFirestore(adminApp)
}

const WHO = { updatedBy: 'mailbox', updatedByName: 'FedEx email' }

export async function saveInvoice(db: Firestore, inv: ParsedInvoice, now = Date.now()) {
  const id = inv.invoiceNumber.replace(/[^A-Za-z0-9]/g, '')
  const ref = db.collection('fedexInvoices').doc(id)
  const newest = await db.collection('fedexInvoices').orderBy('statementAsOf', 'desc').limit(1).get()
  const lastStatement = newest.docs[0]?.get('statementAsOf') as string | undefined
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref)
    const base = {
      invoiceNumber: inv.invoiceNumber, amount: inv.amountDue, kind: 'invoice', currency: 'INR',
      ...(inv.invoiceDate ? { invoiceDate: inv.invoiceDate } : {}),
      ...(inv.dueDate ? { dueDate: inv.dueDate } : {}),
      updatedAtMs: now, ...WHO,
    }
    // A balance already set by a statement or an upload is newer than this email's face value.
    if (snap.exists) tx.set(ref, base, { merge: true })
    else tx.set(ref, { ...base, source: 'email', statusText: '', ...startingBalance(inv.amountDue, inv.invoiceDate, lastStatement) })
  })
  let charges = 0
  if (inv.problems.length === 0) {
    for (let i = 0; i < inv.shipments.length; i += 400) {
      const batch = db.batch()
      for (const s of inv.shipments.slice(i, i + 400)) {
        batch.set(db.collection('fedexCharges').doc(s.trackingNumber), {
          trackingNumber: s.trackingNumber, invoiceId: id, invoiceNumber: inv.invoiceNumber,
          ...(inv.invoiceDate ? { invoiceDate: inv.invoiceDate } : {}),
          ...(inv.dueDate ? { dueDate: inv.dueDate } : {}),
          currency: 'INR', service: s.service, pieces: s.pieces, weight: s.weightKg, weightUnit: 'kg',
          lines: s.lines, total: s.total, invoiceTotal: inv.shipmentsTotal,
          source: 'email', updatedAtMs: now, ...WHO,
        }, { merge: true })
        charges++
      }
      await batch.commit()
    }
  }
  return { invoice: id, charges, problems: inv.problems }
}

export async function saveStatement(db: Firestore, st: ParsedStatement, now = Date.now()) {
  if (st.problems.length || !st.date) return { applied: 0, settled: 0, skipped: 0, problems: st.problems }
  const asOf = st.date
  const col = db.collection('fedexInvoices')
  let applied = 0
  let skipped = 0
  const listed = new Set<string>()
  for (const inv of st.invoices) {
    const id = inv.invoiceNumber
    listed.add(id)
    const ref = col.doc(id)
    await db.runTransaction(async tx => {
      const snap = await tx.get(ref)
      const old = snap.data() ?? {}
      // Never let an older statement undo newer information (a later statement, or a download uploaded since).
      const newer = (typeof old.balanceAsOf === 'string' && old.balanceAsOf > asOf)
        || (typeof old.updatedAtMs === 'number' && old.source === 'upload' && new Date(old.updatedAtMs).toISOString().slice(0, 10) > asOf)
      if (newer) { skipped++; return }
      const invoiceDate = (old.invoiceDate as string | undefined) ?? inv.invoiceDate
      const dueDate = (old.dueDate as string | undefined) ?? (invoiceDate ? addDays(invoiceDate, TERMS_DAYS) : undefined)
      tx.set(ref, {
        invoiceNumber: (old.invoiceNumber as string | undefined) ?? inv.invoiceNumber,
        amount: (old.amount as number | undefined) ?? inv.amount ?? inv.amountDue,
        balance: inv.amountDue, balanceAsOf: asOf, statementAsOf: asOf, kind: 'invoice', currency: 'INR',
        statusText: (old.statusText as string | undefined) ?? '',
        ...(invoiceDate ? { invoiceDate } : {}),
        ...(dueDate ? { dueDate, ...(old.dueDate ? {} : { dueDateDerived: true }) } : {}),
        source: (old.source as string | undefined) ?? 'email', updatedAtMs: now, ...WHO,
      }, { merge: true })
      applied++
    })
  }
  // An invoice dated on or before the statement that it does not list has been paid in full.
  let settled = 0
  const open = await col.where('balance', '>', 0).get()
  for (const d of open.docs) {
    const x = d.data()
    if (listed.has(d.id)) continue
    if (typeof x.invoiceDate !== 'string' || x.invoiceDate > asOf) continue
    if (typeof x.balanceAsOf === 'string' && x.balanceAsOf > asOf) continue
    await d.ref.set({ balance: 0, balanceAsOf: asOf, statementAsOf: asOf, updatedAtMs: now, ...WHO }, { merge: true })
    settled++
  }
  return { applied, settled, skipped, problems: [] as string[] }
}

// ── The endpoint ──────────────────────────────────────────────────────────────

/**
 * pdf.js expects a few browser objects. Locally it borrows them from the optional @napi-rs/canvas
 * package, but that package is not bundled into the Vercel function, so reading fails with
 * "DOMMatrix is not defined". We only read text (nothing is drawn), so a small 2D matrix and two
 * empty classes are enough. Anything already provided by the runtime is left alone.
 */
export function ensurePdfGlobals() {
  const g = globalThis as unknown as Record<string, unknown>
  if (!g.DOMMatrix) {
    class Matrix2D {
      a = 1; b = 0; c = 0; d = 1; e = 0; f = 0
      constructor(init?: ArrayLike<number> | string) {
        if (init && typeof init !== 'string' && init.length >= 6) {
          this.a = +init[0]; this.b = +init[1]; this.c = +init[2]; this.d = +init[3]; this.e = +init[4]; this.f = +init[5]
        }
      }
      get m11() { return this.a } get m12() { return this.b } get m21() { return this.c } get m22() { return this.d }
      get m41() { return this.e } get m42() { return this.f }
      multiplySelf(o: Matrix2D) { return this.set(this.a * o.a + this.c * o.b, this.b * o.a + this.d * o.b, this.a * o.c + this.c * o.d, this.b * o.c + this.d * o.d, this.a * o.e + this.c * o.f + this.e, this.b * o.e + this.d * o.f + this.f) }
      preMultiplySelf(o: Matrix2D) { return this.set(o.a * this.a + o.c * this.b, o.b * this.a + o.d * this.b, o.a * this.c + o.c * this.d, o.b * this.c + o.d * this.d, o.a * this.e + o.c * this.f + o.e, o.b * this.e + o.d * this.f + o.f) }
      translateSelf(tx = 0, ty = 0) { return this.set(this.a, this.b, this.c, this.d, this.a * tx + this.c * ty + this.e, this.b * tx + this.d * ty + this.f) }
      scaleSelf(sx = 1, sy = sx) { return this.set(this.a * sx, this.b * sx, this.c * sy, this.d * sy, this.e, this.f) }
      invertSelf() {
        const det = this.a * this.d - this.b * this.c
        if (!det) return this.set(NaN, NaN, NaN, NaN, NaN, NaN)
        return this.set(this.d / det, -this.b / det, -this.c / det, this.a / det, (this.c * this.f - this.d * this.e) / det, (this.b * this.e - this.a * this.f) / det)
      }
      private set(a: number, b: number, c: number, d: number, e: number, f: number) {
        this.a = a; this.b = b; this.c = c; this.d = d; this.e = e; this.f = f
        return this
      }
    }
    g.DOMMatrix = Matrix2D
  }
  if (!g.Path2D) g.Path2D = class Path2D {}
  if (!g.ImageData) g.ImageData = class ImageData {}
}

export async function pdfLines(bytes: Uint8Array): Promise<string[]> {
  ensurePdfGlobals()
  // pdf.js runs its worker in-process on Node; importing the worker here makes sure it is bundled.
  // @ts-expect-error pdf.js ships no type declarations for its worker file
  const worker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs')
  ;(globalThis as unknown as { pdfjsWorker?: unknown }).pdfjsWorker = worker
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const doc = await pdfjs.getDocument({ data: bytes, disableFontFace: true, verbosity: 0 }).promise
  const out: string[] = []
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n)
    const content = await page.getTextContent()
    const pieces: PdfPiece[] = []
    for (const it of content.items) {
      if (!('str' in it)) continue
      pieces.push({ s: it.str, x: it.transform[4], y: it.transform[5], w: it.width })
    }
    out.push(...pieceLines(pieces))
  }
  return out
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })
  const expected = process.env.FEDEX_INBOX_SECRET
  if (!expected) return res.status(501).json({ error: 'FEDEX_INBOX_SECRET is not set on the server' })
  if (req.headers['x-inbox-secret'] !== expected) return res.status(403).json({ error: 'wrong secret' })

  const body = (req.body ?? {}) as Obj
  const b64 = typeof body.pdfBase64 === 'string' ? body.pdfBase64 : ''
  if (!b64 || b64.length > 6_000_000) return res.status(400).json({ error: 'Send the PDF as pdfBase64 (up to about 4 MB).' })

  try {
    const lines = await pdfLines(new Uint8Array(Buffer.from(b64, 'base64')))
    const kind = kindOf(lines)
    if (kind === 'other') return res.status(200).json({ kind, note: 'not a FedEx invoice or statement; ignored' })
    const db = getDb()
    if (kind === 'invoice') {
      const inv = parseInvoice(lines)
      if (!inv) return res.status(200).json({ kind, saved: false, problems: ['the invoice number or amount due was not found'] })
      return res.status(200).json({ kind, saved: true, ...(await saveInvoice(db, inv)) })
    }
    const st = parseStatement(lines)
    if (!st) return res.status(200).json({ kind, saved: false, problems: ['the account balance was not found'] })
    const done = await saveStatement(db, st)
    return res.status(200).json({ kind, saved: st.problems.length === 0, statementDate: st.date, ...done })
  } catch (e) {
    return res.status(500).json({ error: e instanceof Error ? e.message : 'could not read the PDF' })
  }
}
