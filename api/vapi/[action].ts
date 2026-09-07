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
 */
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { FieldValue } from 'firebase-admin/firestore'
import { getAdminDb } from '../lib/firebaseAdmin'
import { isVapiConfigured, startVapiCall } from '../lib/vapi'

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
    case 'webhook': return handleWebhook(req, res)
    case 'daily-calls': return handleDailyCalls(req, res)
    default: return res.status(404).json({ error: 'unknown action' })
  }
}
