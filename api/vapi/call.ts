export const config = { runtime: 'edge' }

/**
 * Triggers a single on-demand AI follow-up call to one employee — the
 * "Call Now" button on the Employees page. Auth pattern copied from
 * api/cloudinary-sign.ts: the edge runtime has no Firebase Admin SDK, so a
 * caller's ID token is verified via Google's identitytoolkit REST endpoint
 * rather than locally.
 *
 * Required env vars: see api/lib/vapi.ts. Until they're set, this returns
 * 501 so the button can show "not configured yet" instead of a raw error.
 */
import { isVapiConfigured, startVapiCall } from '../lib/vapi'

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: CORS })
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

export default async function handler(req: Request) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405)

  if (!isVapiConfigured()) {
    return json({ error: 'not-configured', message: 'Vapi is not set up yet — add VAPI_PRIVATE_KEY, VAPI_ASSISTANT_ID and VAPI_PHONE_NUMBER_ID in Vercel.' }, 501)
  }

  const authHeader = req.headers.get('Authorization') || ''
  const idToken = authHeader.replace(/^Bearer\s+/i, '')
  if (!idToken) return json({ error: 'missing auth' }, 401)

  const firebaseApiKey = process.env.FIREBASE_API_KEY || 'AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU'
  if (!(await verifyFirebaseUser(idToken, firebaseApiKey))) {
    return json({ error: 'not signed in' }, 403)
  }

  let body: { employeeId?: string; employeeName?: string; phoneNumber?: string }
  try {
    body = await req.json()
  } catch {
    return json({ error: 'bad request body' }, 400)
  }
  const { employeeId, employeeName, phoneNumber } = body
  if (!employeeId || !employeeName || !phoneNumber) {
    return json({ error: 'employeeId, employeeName and phoneNumber are required' }, 400)
  }

  try {
    const call = await startVapiCall({ employeeId, employeeName, phoneNumber })
    return json({ callId: call.id, status: call.status })
  } catch (err: any) {
    return json({ error: err?.message || 'Failed to start call' }, 502)
  }
}
