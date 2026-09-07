/**
 * Receives Vapi's end-of-call webhook and files the result under
 * employees/{employeeId}/calls in Firestore. Runs as a normal Node function
 * (no `export const config = { runtime: 'edge' }`) because firebase-admin
 * needs Node, not edge.
 *
 * Configure this URL in the Vapi dashboard → Assistant → Advanced →
 * Server URL: https://<your-domain>/api/vapi/webhook
 *
 * Required env vars:
 *   FIREBASE_SERVICE_ACCOUNT_JSON  see api/lib/firebaseAdmin.ts
 *   VAPI_WEBHOOK_SECRET            any string you choose — set the same
 *                                  value in Vapi's dashboard (Server URL
 *                                  Secret) so this endpoint can tell a real
 *                                  Vapi request from anyone who guesses the
 *                                  URL. Vapi sends it back as the
 *                                  `x-vapi-secret` header on every webhook.
 */
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { getAdminDb } from '../lib/firebaseAdmin'
import { FieldValue } from 'firebase-admin/firestore'

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })

  const expectedSecret = process.env.VAPI_WEBHOOK_SECRET
  if (expectedSecret && req.headers['x-vapi-secret'] !== expectedSecret) {
    return res.status(401).json({ error: 'invalid secret' })
  }

  const message = req.body?.message
  // Vapi sends several webhook event types on the same URL — status updates,
  // transcript chunks, etc. Only the final report has everything we want to
  // store, so every other type is acknowledged and ignored rather than
  // treated as an error.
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
      // Structured fields, if you configure Vapi's Analysis schema with
      // sitesVisited / percentComplete / issues etc. — stored as-is so the
      // UI can render whatever shape it ends up being.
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
        // Read by api/vapi/daily-calls.ts so an employee who already
        // answered today's call isn't retried by a later cron run.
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
