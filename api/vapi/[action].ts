/**
 * Combines call.ts, webhook.ts and daily-calls.ts into one Vercel function
 * using a dynamic route segment — the Hobby plan caps a deployment at 12
 * serverless functions, and this project was already close to that limit
 * before these three existed as separate files. The URLs stay exactly the
 * same (/api/vapi/call, /api/vapi/webhook, /api/vapi/daily-calls); Vercel
 * just routes all three to this one file via the [action] param instead of
 * three separate functions.
 *
 * Runs as a normal Node function (no edge config) because the webhook and
 * daily-calls branches need firebase-admin, which edge can't run.
 *
 * Everything is inlined into this one file on purpose — a previous version
 * imported helpers from api/lib/firebaseAdmin.ts and api/lib/vapi.ts, and
 * that shipped a deployment where the function ran but the imported files
 * weren't actually included in its bundle (ERR_MODULE_NOT_FOUND at runtime,
 * only visible in `vercel logs`, not in the build output). Every other
 * function in this project is a single self-contained file with no local
 * imports; matching that pattern is what actually fixes it, not chasing a
 * bundler config.
 */
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { initializeApp, getApps, cert, type App } from 'firebase-admin/app'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'

// ── Firebase Admin (server-only, bypasses Firestore security rules) ────────
// Required env var: FIREBASE_SERVICE_ACCOUNT_JSON — full JSON key from
// Firebase Console → Project Settings → Service Accounts → Generate new
// private key, pasted as-is.

let adminApp: App | undefined

function getAdminDb() {
  if (!adminApp) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
    if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON not configured')
    const serviceAccount = JSON.parse(raw)
    adminApp = getApps()[0] ?? initializeApp({ credential: cert(serviceAccount) })
  }
  return getFirestore(adminApp)
}

// ── Vapi REST helpers ────────────────────────────────────────────────────
// Required env vars: VAPI_PRIVATE_KEY, VAPI_ASSISTANT_ID, VAPI_PHONE_NUMBER_ID

function isVapiConfigured(): boolean {
  return Boolean(process.env.VAPI_PRIVATE_KEY && process.env.VAPI_ASSISTANT_ID && process.env.VAPI_PHONE_NUMBER_ID)
}

async function startVapiCall({ employeeId, employeeName, phoneNumber }: { employeeId: string; employeeName: string; phoneNumber: string }) {
  const res = await fetch('https://api.vapi.ai/call', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      assistantId: process.env.VAPI_ASSISTANT_ID,
      phoneNumberId: process.env.VAPI_PHONE_NUMBER_ID,
      customer: { number: phoneNumber, name: employeeName },
      metadata: { employeeId, employeeName },
    }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.message || `Vapi call failed (${res.status})`)
  return data as { id: string; status: string }
}

async function verifyFirebaseUser(idToken: string, apiKey: string): Promise<boolean> {
  try {
    const r = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) },
    )
    if (!r.ok) return false
    const data = await r.json()
    const user = data?.users?.[0]
    return Boolean(user && user.disabled !== true)
  } catch {
    return false
  }
}

// ── /api/vapi/call — "Call Now" button ──────────────────────────────────────

async function handleCall(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })

  if (!isVapiConfigured()) {
    return res.status(501).json({
      error: 'not-configured',
      message: 'Vapi is not set up yet — add VAPI_PRIVATE_KEY, VAPI_ASSISTANT_ID and VAPI_PHONE_NUMBER_ID in Vercel.',
    })
  }

  const idToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!idToken) return res.status(401).json({ error: 'missing auth' })

  const firebaseApiKey = process.env.FIREBASE_API_KEY || 'AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU'
  if (!(await verifyFirebaseUser(idToken, firebaseApiKey))) {
    return res.status(403).json({ error: 'not signed in' })
  }

  const { employeeId, employeeName, phoneNumber } = req.body ?? {}
  if (!employeeId || !employeeName || !phoneNumber) {
    return res.status(400).json({ error: 'employeeId, employeeName and phoneNumber are required' })
  }

  try {
    const call = await startVapiCall({ employeeId, employeeName, phoneNumber })
    return res.status(200).json({ callId: call.id, status: call.status })
  } catch (err: any) {
    return res.status(502).json({ error: err?.message || 'Failed to start call' })
  }
}

// ── /api/vapi/status — live polling while a call is in progress ────────────
// The client hits this every few seconds after "Call Now" so the UI can show
// ringing → in-progress → ended instead of going silent until the webhook
// eventually lands.

async function handleStatus(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' })

  const idToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!idToken) return res.status(401).json({ error: 'missing auth' })
  const firebaseApiKey = process.env.FIREBASE_API_KEY || 'AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU'
  if (!(await verifyFirebaseUser(idToken, firebaseApiKey))) {
    return res.status(403).json({ error: 'not signed in' })
  }

  const callId = req.query.callId
  if (!callId || typeof callId !== 'string') return res.status(400).json({ error: 'callId required' })

  try {
    const r = await fetch(`https://api.vapi.ai/call/${callId}`, {
      headers: { Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}` },
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) return res.status(502).json({ error: data?.message || `Vapi status check failed (${r.status})` })
    return res.status(200).json({
      status: data.status,
      endedReason: data.endedReason ?? null,
    })
  } catch (err: any) {
    return res.status(502).json({ error: err?.message || 'Failed to check call status' })
  }
}

// ── /api/vapi/webhook — Vapi's end-of-call report ───────────────────────────

async function handleWebhook(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })

  const expectedSecret = process.env.VAPI_WEBHOOK_SECRET
  if (expectedSecret && req.headers['x-vapi-secret'] !== expectedSecret) {
    return res.status(401).json({ error: 'invalid secret' })
  }

  const message = req.body?.message
  if (!message || message.type !== 'end-of-call-report') {
    return res.status(200).json({ ignored: true })
  }

  const employeeId: string | undefined = message.call?.metadata?.employeeId
  if (!employeeId) {
    return res.status(200).json({ ignored: true, reason: 'no employeeId in call metadata' })
  }

  try {
    const db = getAdminDb()
    const callRecord = {
      startedAt: message.call?.startedAt ?? null,
      endedAt: message.call?.endedAt ?? null,
      endedReason: message.endedReason ?? message.call?.endedReason ?? 'unknown',
      transcript: message.transcript ?? '',
      recordingUrl: message.recordingUrl ?? message.artifact?.recordingUrl ?? '',
      summary: message.summary ?? '',
      analysis: message.analysis ?? null,
      createdAt: FieldValue.serverTimestamp(),
    }

    await db.collection('employees').doc(employeeId).collection('calls').add(callRecord)

    const answered = !['customer-did-not-answer', 'no-answer', 'voicemail', 'customer-busy'].includes(callRecord.endedReason)
    const today = new Date().toISOString().slice(0, 10)
    await db.collection('employees').doc(employeeId).set(
      {
        lastCallStatus: answered ? 'answered' : 'missed',
        lastCallAt: FieldValue.serverTimestamp(),
        ...(answered ? { dailyCallDate: today, dailyCallAnswered: true } : {}),
      },
      { merge: true },
    )

    return res.status(200).json({ ok: true })
  } catch (err: any) {
    console.error('vapi webhook error', err)
    return res.status(500).json({ error: err?.message || 'internal error' })
  }
}

// ── /api/vapi/daily-calls — Vercel Cron, 6:00 PM IST ────────────────────────

function todayKey(): string {
  return new Date().toISOString().slice(0, 10)
}

async function handleDailyCalls(req: VercelRequest, res: VercelResponse) {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  if (!isVapiConfigured()) {
    return res.status(200).json({ skipped: true, reason: 'Vapi not configured yet' })
  }

  const db = getAdminDb()
  const today = todayKey()
  const snap = await db.collection('employees').get()

  const results: { employeeId: string; name: string; result: string }[] = []

  for (const doc of snap.docs) {
    const emp = doc.data() as { name?: string; contact?: string; dailyCallDate?: string; dailyCallAttempts?: number; dailyCallAnswered?: boolean }
    const name = emp.name || 'Unknown'
    const phone = (emp.contact || '').trim()

    if (!phone) {
      results.push({ employeeId: doc.id, name, result: 'skipped-no-phone' })
      continue
    }

    const isNewDay = emp.dailyCallDate !== today
    const attemptsSoFar = isNewDay ? 0 : (emp.dailyCallAttempts ?? 0)
    const alreadyAnswered = isNewDay ? false : Boolean(emp.dailyCallAnswered)

    if (alreadyAnswered) {
      results.push({ employeeId: doc.id, name, result: 'skipped-already-answered' })
      continue
    }
    if (attemptsSoFar >= 3) {
      results.push({ employeeId: doc.id, name, result: 'skipped-max-attempts' })
      continue
    }

    try {
      await startVapiCall({ employeeId: doc.id, employeeName: name, phoneNumber: phone })
      await doc.ref.set({ dailyCallDate: today, dailyCallAttempts: attemptsSoFar + 1 }, { merge: true })
      results.push({ employeeId: doc.id, name, result: 'call-triggered' })
    } catch (err: any) {
      results.push({ employeeId: doc.id, name, result: `error: ${err?.message || 'unknown'}` })
    }
  }

  return res.status(200).json({ date: today, results })
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const action = req.query.action
  switch (action) {
    case 'call': return handleCall(req, res)
    case 'status': return handleStatus(req, res)
    case 'webhook': return handleWebhook(req, res)
    case 'daily-calls': return handleDailyCalls(req, res)
    default: return res.status(404).json({ error: 'unknown action' })
  }
}
