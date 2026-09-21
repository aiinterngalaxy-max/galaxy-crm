/**
 * Self-hosted fallback for api/vapi/[action].ts — same three URLs
 * (/api/voice/call, /api/voice/status, /api/voice/webhook), same Firebase
 * auth on the inbound side, same Firestore record shape on the webhook side,
 * so EmployeesPage.tsx can switch from /api/vapi/* to /api/voice/* (see
 * DEPLOYMENT.md step 6) with no other code changes.
 *
 * Unlike api/vapi, this one doesn't talk to a third-party call API directly —
 * it proxies to the voice-server VPS (VOICE_SERVER_URL), which owns the
 * actual Twilio/Deepgram/Groq/Cartesia call. This file only: (1) checks the
 * caller is a signed-in CRM user before forwarding a call/status request,
 * and (2) checks CRM_WEBHOOK_SECRET before trusting a webhook report and
 * writing it to Firestore.
 *
 * Inlined into one file for the same reason api/vapi/[action].ts is: Vercel
 * Hobby caps a deployment at 12 serverless functions, and a previous
 * multi-file version of a sibling function shipped ERR_MODULE_NOT_FOUND at
 * runtime because local imports weren't bundled. Single self-contained file,
 * no local imports, matches every other function in this project.
 */
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { initializeApp, getApps, cert, type App } from 'firebase-admin/app'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'

// ── Firebase Admin (server-only, bypasses Firestore security rules) ────────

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

function isVoiceServerConfigured(): boolean {
  return Boolean(process.env.VOICE_SERVER_URL && process.env.CALL_TRIGGER_SECRET)
}

// ── /api/voice/call — "Call Now" button (once EmployeesPage is switched) ───

async function handleCall(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })

  if (!isVoiceServerConfigured()) {
    return res.status(501).json({
      error: 'not-configured',
      message: 'Voice-server fallback is not set up yet — add VOICE_SERVER_URL and CALL_TRIGGER_SECRET in Vercel.',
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
    const base = (process.env.VOICE_SERVER_URL as string).replace(/\/+$/, '')
    const r = await fetch(`${base}/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-call-secret': process.env.CALL_TRIGGER_SECRET as string,
      },
      body: JSON.stringify({ employeeId, employeeName, phoneNumber }),
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) return res.status(502).json({ error: data?.error || `voice-server call failed (${r.status})` })
    return res.status(200).json({ callId: data.callId, status: data.status ?? 'ringing' })
  } catch (err: any) {
    return res.status(502).json({ error: err?.message || 'Failed to reach voice-server' })
  }
}

// ── /api/voice/status — live polling while a call is in progress ───────────

async function handleStatus(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' })

  if (!isVoiceServerConfigured()) {
    return res.status(501).json({ error: 'not-configured', message: 'Voice-server fallback is not set up yet.' })
  }

  const idToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!idToken) return res.status(401).json({ error: 'missing auth' })
  const firebaseApiKey = process.env.FIREBASE_API_KEY || 'AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU'
  if (!(await verifyFirebaseUser(idToken, firebaseApiKey))) {
    return res.status(403).json({ error: 'not signed in' })
  }

  const callId = req.query.callId
  if (!callId || typeof callId !== 'string') return res.status(400).json({ error: 'callId required' })

  try {
    const base = (process.env.VOICE_SERVER_URL as string).replace(/\/+$/, '')
    const r = await fetch(`${base}/status/${encodeURIComponent(callId)}`, {
      headers: { 'x-call-secret': process.env.CALL_TRIGGER_SECRET as string },
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) return res.status(502).json({ error: data?.error || `voice-server status check failed (${r.status})` })
    return res.status(200).json({ status: data.status, endedReason: data.endedReason ?? null })
  } catch (err: any) {
    return res.status(502).json({ error: err?.message || 'Failed to check call status' })
  }
}

// ── /api/voice/webhook — voice-server's end-of-call report ─────────────────
// Writes the identical record shape as api/vapi/[action].ts's webhook branch
// so the call-history panel, lastCallStatus badge, and daily-call gating all
// keep working unchanged regardless of which backend placed the call.

async function handleWebhook(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })

  const expectedSecret = process.env.CRM_WEBHOOK_SECRET
  if (expectedSecret && req.headers['x-webhook-secret'] !== expectedSecret) {
    return res.status(401).json({ error: 'invalid secret' })
  }

  const { employeeId, startedAt, endedAt, endedReason, transcript, recordingUrl, summary } = req.body ?? {}
  if (!employeeId) {
    return res.status(200).json({ ignored: true, reason: 'no employeeId' })
  }

  try {
    const db = getAdminDb()
    const callRecord = {
      startedAt: startedAt ?? null,
      endedAt: endedAt ?? null,
      endedReason: endedReason ?? 'unknown',
      transcript: transcript ?? '',
      recordingUrl: recordingUrl ?? '',
      summary: summary ?? '',
      analysis: null,
      createdAt: FieldValue.serverTimestamp(),
    }

    await db.collection('employees').doc(employeeId).collection('calls').add(callRecord)

    const answered = !['no-answer', 'voicemail', 'busy', 'failed'].includes(callRecord.endedReason)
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
    console.error('voice webhook error', err)
    return res.status(500).json({ error: err?.message || 'internal error' })
  }
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const action = req.query.action
  switch (action) {
    case 'call': return handleCall(req, res)
    case 'status': return handleStatus(req, res)
    case 'webhook': return handleWebhook(req, res)
    default: return res.status(404).json({ error: 'unknown action' })
  }
}
