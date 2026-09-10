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
 *
 * Also hosts the WhatsApp actions (whatsapp-send / whatsapp-webhook) even
 * though the path says "vapi" — the Hobby plan's 12-function cap already
 * bit this project once (see commit history), so a second messaging
 * channel goes into the existing function's dispatch table rather than a
 * new file. The URL naming is a little odd as a result; that's a smaller
 * cost than risking the deploy again.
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

// ── WhatsApp (Twilio) ────────────────────────────────────────────────────────
// Required env vars:
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN  from twilio.com console
//   TWILIO_WHATSAPP_FROM                   e.g. "whatsapp:+14155238886" — the
//     Twilio Sandbox number while testing, or your own approved WhatsApp
//     Business number once verified with Meta for production use.
//
// Twilio Sandbox limitation: each recipient must first send the sandbox's
// join code (e.g. "join some-word") to TWILIO_WHATSAPP_FROM from their own
// WhatsApp, once, before they can receive messages from it. That's a
// one-time step per employee, done by them — not something this code can
// skip. Production (a real approved WhatsApp Business number) removes that
// requirement but needs Meta business verification first.

function isWhatsappConfigured(): boolean {
  return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_WHATSAPP_FROM)
}

async function sendWhatsappMessage(toE164: string, body: string) {
  const sid = process.env.TWILIO_ACCOUNT_SID
  const auth = process.env.TWILIO_AUTH_TOKEN
  const from = process.env.TWILIO_WHATSAPP_FROM!
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${sid}:${auth}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      From: from,
      To: `whatsapp:${toE164}`,
      Body: body,
    }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.message || `Twilio send failed (${res.status})`)
  return data as { sid: string; status: string }
}

const DEFAULT_WHATSAPP_MESSAGE =
  "Hi! This is Galaxy Home Automation's daily check-in. Could you reply with: 1) which site(s) you visited today, 2) roughly what % of work is complete, and 3) any issues? Thanks!"

// ── /api/vapi/whatsapp-send — "Send WhatsApp" button ────────────────────────

async function handleWhatsappSend(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })

  if (!isWhatsappConfigured()) {
    return res.status(501).json({
      error: 'not-configured',
      message: 'WhatsApp is not set up yet — add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_WHATSAPP_FROM in Vercel.',
    })
  }

  const idToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!idToken) return res.status(401).json({ error: 'missing auth' })
  const firebaseApiKey = process.env.FIREBASE_API_KEY || 'AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU'
  if (!(await verifyFirebaseUser(idToken, firebaseApiKey))) {
    return res.status(403).json({ error: 'not signed in' })
  }

  const { employeeId, phoneNumber, message } = req.body ?? {}
  if (!employeeId || !phoneNumber) {
    return res.status(400).json({ error: 'employeeId and phoneNumber are required' })
  }

  const body = (message && String(message).trim()) || DEFAULT_WHATSAPP_MESSAGE

  try {
    const sent = await sendWhatsappMessage(phoneNumber, body)
    const db = getAdminDb()
    await db.collection('employees').doc(employeeId).collection('whatsapp').add({
      direction: 'outbound',
      body,
      status: sent.status,
      createdAt: FieldValue.serverTimestamp(),
    })
    await db.collection('employees').doc(employeeId).set(
      { lastWhatsappStatus: 'sent', lastWhatsappAt: FieldValue.serverTimestamp() },
      { merge: true },
    )
    return res.status(200).json({ ok: true, messageSid: sent.sid })
  } catch (err: any) {
    return res.status(502).json({ error: err?.message || 'Failed to send WhatsApp message' })
  }
}

// ── /api/vapi/whatsapp-webhook — Twilio's inbound-reply webhook ────────────
// Configure in Twilio Console → WhatsApp Sandbox/Sender → "When a message
// comes in": https://<your-domain>/api/vapi/whatsapp-webhook

async function handleWhatsappWebhook(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).send('POST only')

  const from: string | undefined = req.body?.From // "whatsapp:+91XXXXXXXXXX"
  const text: string = req.body?.Body ?? ''
  if (!from) return res.status(200).send('')

  const digits = from.replace(/\D/g, '').slice(-10) // last 10 digits, ignoring country code/formatting

  try {
    const db = getAdminDb()
    const snap = await db.collection('employees').get()
    const match = snap.docs.find(d => (d.data().contact || '').replace(/\D/g, '').slice(-10) === digits)

    if (match) {
      await match.ref.collection('whatsapp').add({
        direction: 'inbound',
        body: text,
        status: 'received',
        createdAt: FieldValue.serverTimestamp(),
      })
      await match.ref.set(
        { lastWhatsappStatus: 'replied', lastWhatsappAt: FieldValue.serverTimestamp() },
        { merge: true },
      )
    }
  } catch (err) {
    console.error('whatsapp webhook error', err)
  }

  // Empty TwiML response — tells Twilio not to auto-reply anything back.
  res.setHeader('Content-Type', 'text/xml')
  return res.status(200).send('<Response></Response>')
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const action = req.query.action
  switch (action) {
    case 'call': return handleCall(req, res)
    case 'status': return handleStatus(req, res)
    case 'webhook': return handleWebhook(req, res)
    case 'daily-calls': return handleDailyCalls(req, res)
    case 'whatsapp-send': return handleWhatsappSend(req, res)
    case 'whatsapp-webhook': return handleWhatsappWebhook(req, res)
    default: return res.status(404).json({ error: 'unknown action' })
  }
}
