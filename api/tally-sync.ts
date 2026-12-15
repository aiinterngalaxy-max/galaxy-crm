/**
 * Tally → CRM ingest (Accounts > Tally, read-only in the CRM).
 *
 * The sync agent (scripts/tally-sync) runs on the PC that has Tally Prime open, reads outstanding bills and
 * ledger balances, and POSTs only what changed here with header x-tally-secret. This endpoint is the only
 * writer of `tallyOutstandings`, `tallyLedgers` and `tallySync/status`; firestore.rules lets the CRM read them
 * and nothing else.
 *
 * Only a fixed list of fields per record is kept — anything else the agent sends is dropped.
 *
 * Needs TALLY_SYNC_SECRET and FIREBASE_SERVICE_ACCOUNT_JSON (Vercel → Environment Variables).
 * Self-contained on purpose: files under api/ are bundled one by one.
 */
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { timingSafeEqual } from 'node:crypto'
import { initializeApp, getApps, cert, type App } from 'firebase-admin/app'
import { getFirestore, type Firestore } from 'firebase-admin/firestore'

type Obj = Record<string, unknown>
type Kind = 'outstandings' | 'ledgers'

const COLLECTION: Record<Kind, string> = { outstandings: 'tallyOutstandings', ledgers: 'tallyLedgers' }
const MAX_UPSERTS = 2000
const MAX_IDS = 50_000

const ID = /^[a-f0-9]{40}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e12 ? v : undefined

/** Keeps the whitelisted fields of one outstanding bill, or null if it isn't valid. */
export function cleanOutstanding(r: Obj): Obj | null {
  const id = typeof r.id === 'string' && ID.test(r.id) ? r.id : undefined
  const party = str(r.party, 200)
  const billRef = str(r.billRef, 100)
  const pending = num(r.pending)
  const kind = r.kind === 'receivable' || r.kind === 'payable' ? r.kind : undefined
  if (!id || !party || !billRef || pending === undefined || pending < 0 || !kind) return null
  const out: Obj = { id, kind, party, billRef, pending }
  if (typeof r.billDate === 'string' && DATE.test(r.billDate)) out.billDate = r.billDate
  if (typeof r.dueDate === 'string' && DATE.test(r.dueDate)) out.dueDate = r.dueDate
  return out
}

/** Keeps the whitelisted fields of one ledger balance, or null if it isn't valid. */
export function cleanLedger(r: Obj): Obj | null {
  const id = typeof r.id === 'string' && ID.test(r.id) ? r.id : undefined
  const name = str(r.name, 200)
  const group = str(r.group, 100)
  const balance = num(r.balance)
  const side = r.side === 'Dr' || r.side === 'Cr' ? r.side : undefined
  if (!id || !name || !group || balance === undefined || balance < 0 || !side) return null
  return { id, name, group, balance, side }
}

export function secretMatches(given: unknown, expected: string | undefined): boolean {
  if (!expected || typeof given !== 'string') return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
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

async function commit(db: Firestore, ops: ((b: FirebaseFirestore.WriteBatch) => void)[]) {
  for (let i = 0; i < ops.length; i += 400) {
    const batch = db.batch()
    ops.slice(i, i + 400).forEach(op => op(batch))
    await batch.commit()
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })
  if (!secretMatches(req.headers['x-tally-secret'], process.env.TALLY_SYNC_SECRET)) {
    return res.status(401).json({ error: 'Not authorised' })
  }
  const body = (req.body ?? {}) as Obj
  const kind = body.kind
  if (kind !== 'heartbeat' && kind !== 'outstandings' && kind !== 'ledgers') return res.status(400).json({ error: 'Unknown kind' })

  try {
    const db = getDb()
    const now = Date.now()
    let upserted = 0
    let deleted = 0

    if (kind !== 'heartbeat') {
      const col = db.collection(COLLECTION[kind])
      const clean = kind === 'outstandings' ? cleanOutstanding : cleanLedger
      const upserts = Array.isArray(body.upserts) ? (body.upserts as Obj[]) : []
      if (upserts.length > MAX_UPSERTS) return res.status(413).json({ error: `At most ${MAX_UPSERTS} records per request` })
      const good = upserts.map(u => clean(u ?? {})).filter((u): u is Obj => u !== null)
      if (good.length !== upserts.length) return res.status(400).json({ error: `${upserts.length - good.length} invalid record(s)` })

      const removed = Array.isArray(body.removed) ? (body.removed as unknown[]) : []
      if (removed.some(id => typeof id !== 'string' || !ID.test(id))) return res.status(400).json({ error: 'Invalid id in removed' })

      const ops: ((b: FirebaseFirestore.WriteBatch) => void)[] = []
      for (const u of good) ops.push(b => b.set(col.doc(u.id as string), { ...u, syncedAtMs: now }))
      for (const id of removed as string[]) ops.push(b => b.delete(col.doc(id)))
      upserted = good.length
      deleted = removed.length

      // Reconcile: the agent's full list of ids; anything else in the collection is stale. An empty list is
      // refused, so a Tally with no company loaded can never wipe the CRM's copy.
      if (Array.isArray(body.allIds)) {
        const all = body.allIds as unknown[]
        if (all.length === 0) return res.status(400).json({ error: 'Refusing to reconcile against an empty list' })
        if (all.length > MAX_IDS || all.some(id => typeof id !== 'string' || !ID.test(id))) return res.status(400).json({ error: 'Invalid allIds' })
        const keep = new Set(all as string[])
        const existing = await col.select().get()
        for (const d of existing.docs) if (!keep.has(d.id)) { ops.push(b => b.delete(d.ref)); deleted++ }
      }
      await commit(db, ops)
    }

    const totals = body.totals as Obj | undefined
    await db.collection('tallySync').doc('status').set({
      lastSeenMs: now,
      tallyUp: body.tallyUp !== false,
      ...(typeof body.message === 'string' && body.tallyUp === false ? { message: body.message.slice(0, 200) } : { message: '' }),
      ...(str(body.company, 200) ? { company: str(body.company, 200) } : {}),
      ...(totals && num(totals.outstandings) !== undefined ? { outstandingsCount: num(totals.outstandings) } : {}),
      ...(totals && num(totals.ledgers) !== undefined ? { ledgersCount: num(totals.ledgers) } : {}),
      ...(upserted || deleted ? { lastChangeMs: now } : {}),
    }, { merge: true })

    return res.status(200).json({ ok: true, upserted, deleted })
  } catch (e) {
    console.error('tally-sync failed', e)
    return res.status(500).json({ error: 'Could not save' })
  }
}
