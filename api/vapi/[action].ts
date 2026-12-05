/**
 * Combines call.ts, webhook.ts, daily-calls.ts, and (now) push-follow-ups
 * into one Vercel function using a dynamic route segment — the Hobby plan
 * caps a deployment at 12 serverless functions (one per file under api/,
 * since this project isn't Next.js/SvelteKit), and this project already
 * sits at that cap. push-follow-ups lives here rather than its own file
 * for that reason alone — it has nothing to do with Vapi calls, it just
 * needed a home that doesn't cost a 13th function. The URLs stay exactly
 * the same for the existing three (/api/vapi/call, /api/vapi/webhook,
 * /api/vapi/daily-calls); Vercel just routes all four to this one file via
 * the [action] param instead of separate files.
 *
 * Runs as a normal Node function (no edge config) because the webhook,
 * daily-calls, and push-follow-ups branches need firebase-admin, which
 * edge can't run.
 *
 * Everything is inlined into this one file on purpose — a previous version
 * imported helpers from api/lib/firebaseAdmin.ts and api/lib/vapi.ts, and
 * that shipped a deployment where the function ran but the imported files
 * weren't actually included in its bundle (ERR_MODULE_NOT_FOUND at runtime,
 * only visible in `vercel logs`, not in the build output). Every other
 * function in this project is a single self-contained file with no local
 * imports; matching that pattern is what actually fixes it, not chasing a
 * bundler config. (npm package imports like `web-push` are unaffected by
 * this — only relative imports of other files in this repo broke.)
 */
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { initializeApp, getApps, cert, type App } from 'firebase-admin/app'
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore'
import webpush from 'web-push'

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

// The VAPI_PHONE_NUMBER_ID env var in Vercel went stale (Vapi: "`phoneNumber` does not
// exist"). Verify it once per instance and, if Vapi doesn't know it, use the account's
// own phone number instead (the first one listed).
let resolvedPhoneId: string | undefined

async function getVapiPhoneNumberId(): Promise<string> {
  if (resolvedPhoneId) return resolvedPhoneId
  const auth = { Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}` }
  const envId = process.env.VAPI_PHONE_NUMBER_ID as string
  try {
    const r = await fetch(`https://api.vapi.ai/phone-number/${envId}`, { headers: auth })
    if (r.ok) return (resolvedPhoneId = envId)
    const l = await fetch('https://api.vapi.ai/phone-number', { headers: auth })
    const list = await l.json().catch(() => [])
    if (l.ok && Array.isArray(list) && list[0]?.id) return (resolvedPhoneId = list[0].id as string)
  } catch { /* fall back to the env value */ }
  return envId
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
      phoneNumberId: await getVapiPhoneNumberId(),
      customer: { number: phoneNumber, name: employeeName },
      metadata: { employeeId, employeeName },
    }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.message || `Vapi call failed (${res.status})`)
  return data as { id: string; status: string }
}

// ── "Please call me back" campaign ──────────────────────────────────────────
// A one-line Hindi announcement call, not the usual conversational site-report
// call: say the line, then hang up immediately — no back-and-forth. Reuses the
// existing VAPI_ASSISTANT_ID (already proven to work in Hindi) via
// assistantOverrides rather than a second assistant, so no extra Vapi
// dashboard setup is needed — the override only swaps the system prompt and
// first message for this one call, voice/model/transcriber stay whatever the
// base assistant already has configured.
const CALLBACK_MESSAGE_HI = 'नमस्ते, कृपया मुझे वापस कॉल करें। धन्यवाद।'

async function startCallbackRequestCall({ employeeId, employeeName, phoneNumber }: { employeeId: string; employeeName: string; phoneNumber: string }) {
  // Vapi rejects a partial `model` override (it needs provider + model too), so
  // start from the base assistant's own model and swap only the system prompt.
  let baseModel: Record<string, unknown> = {}
  try {
    const a = await fetch(`https://api.vapi.ai/assistant/${process.env.VAPI_ASSISTANT_ID}`, {
      headers: { Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}` },
    })
    const ad = await a.json().catch(() => ({}))
    if (a.ok && ad?.model && typeof ad.model === 'object') baseModel = ad.model
  } catch { /* fall through with an empty base */ }
  const res = await fetch('https://api.vapi.ai/call', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      assistantId: process.env.VAPI_ASSISTANT_ID,
      phoneNumberId: await getVapiPhoneNumberId(),
      customer: { number: phoneNumber, name: employeeName },
      metadata: { employeeId, employeeName, campaign: 'callback-request' },
      assistantOverrides: {
        firstMessage: CALLBACK_MESSAGE_HI,
        firstMessageMode: 'assistant-speaks-first',
        endCallFunctionEnabled: true,
        maxDurationSeconds: 25, // hard safety net if the model doesn't hang up on its own
        silenceTimeoutSeconds: 10, // Vapi's minimum is 10
        model: {
          ...baseModel,
          messages: [{
            role: 'system',
            content: `आपका एकमात्र काम है बिल्कुल यही संदेश हिंदी में कहना: "${CALLBACK_MESSAGE_HI}" यह कहने के तुरंत बाद endCall फ़ंक्शन कॉल करके कॉल समाप्त कर दें। कोई सवाल न पूछें, कोई बातचीत न करें, उपयोगकर्ता की किसी प्रतिक्रिया का इंतज़ार न करें।`,
          }],
        },
      },
    }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.message || `Vapi call failed (${res.status})`)
  return data as { id: string; status: string }
}

// When an employee calls back after the "please call me back" announcement,
// that's an INBOUND call — routed by whatever assistant is attached to the
// Vapi phone number resource itself (a Vapi-side setting, independent of the
// assistantId we pass on outbound calls). If that's unset or pointing
// somewhere else, the employee would reach silence/voicemail/the wrong
// assistant instead of being asked for their site visit report. This checks
// that setting once per cron run and fixes it if needed, so the callback
// always lands on the normal conversational assistant — the same one the
// daily site-report call uses, whose "Work report 2.0" structured output
// (see extractClientReports below) is exactly the site-visit report being
// asked for here. Cheap (one GET, PATCH only if wrong) and idempotent.
let inboundAssistantChecked = false

async function ensureInboundAssistantConfigured(): Promise<void> {
  if (inboundAssistantChecked) return
  const assistantId = process.env.VAPI_ASSISTANT_ID
  if (!assistantId || !process.env.VAPI_PHONE_NUMBER_ID) return
  try {
    const phoneId = await getVapiPhoneNumberId()
    const getRes = await fetch(`https://api.vapi.ai/phone-number/${phoneId}`, {
      headers: { Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}` },
    })
    const phone = await getRes.json().catch(() => ({}))
    if (!getRes.ok) return // don't block the cron run over a diagnostic check
    if (phone?.assistantId === assistantId) { inboundAssistantChecked = true; return }
    const patchRes = await fetch(`https://api.vapi.ai/phone-number/${phoneId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${process.env.VAPI_PRIVATE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ assistantId }),
    })
    if (patchRes.ok) inboundAssistantChecked = true
  } catch {
    // network hiccup: leave unchecked, the next cron run (15 min later) tries again
  }
}

// Compares by last 10 digits so "+919082173075", "919082173075" and
// "9082173075" all match regardless of how the number was typed/stored.
// ── Galaxy voice agent (self-hosted, voice-server/) ──────────────────────
// The alternative to Vapi: Karishma running on the office server PC, dialing
// through the Viva SIP number. This function never talks to that server
// directly — it queues a voiceCalls/{id} doc, the server (listening on
// Firestore) dials it and writes status/results back. settings/voiceAgent
// holds which provider is active and the server's heartbeat.

type VoiceProvider = 'galaxy' | 'vapi'
const VOICE_SERVER_STALE_MS = 5 * 60 * 1000 // server heartbeats every 2 min

async function getVoiceAgentSettings(db: FirebaseFirestore.Firestore) {
  const snap = await db.collection('settings').doc('voiceAgent').get()
  const data = snap.data() ?? {}
  const beat = data.serverHeartbeatAt?.toMillis?.() ?? 0
  return {
    // Default to our own agent; Vapi stays one click away in the Employees page.
    provider: (data.provider === 'vapi' ? 'vapi' : 'galaxy') as VoiceProvider,
    serverOnline: beat > 0 && Date.now() - beat < VOICE_SERVER_STALE_MS,
    serverVersion: typeof data.serverVersion === 'string' ? data.serverVersion : '',
  }
}

/** voice-server 1.1.0+ holds a queued call until its `notBefore` (main.py on_job). */
function voiceServerHonoursNotBefore(version: string): boolean {
  const [maj, min] = version.split('.').map(n => Number(n) || 0)
  return maj > 1 || (maj === 1 && min >= 1)
}

/** voice-server 1.3.0+ knows source "callback-request" (say "call me back", hang up). An older one would
 *  run the full site-report conversation instead, so callback calls are refused until it is updated. */
function voiceServerHandlesCallbackRequest(version: string): boolean {
  const [maj, min] = version.split('.').map(n => Number(n) || 0)
  return maj > 1 || (maj === 1 && min >= 3)
}

/** voice-server 1.3.4+ holds the one-hour retry of a call-back request until its exact time and skips it when the
 *  employee's report is already in (reportSince). Older servers (1.3.3 has no such check) get the retry from the
 *  hourly trigger instead. */
function voiceServerSchedulesRetries(version: string): boolean {
  const [maj, min, pat] = version.split('.').map(n => Number(n) || 0)
  return maj > 1 || (maj === 1 && (min > 3 || (min === 3 && pat >= 4)))
}

async function queueGalaxyCall(
  db: FirebaseFirestore.Firestore,
  job: { employeeId: string; employeeName: string; phoneNumber: string; source: 'manual' | 'daily' | 'callback-request'; notBefore?: string; reportSince?: string },
): Promise<string> {
  // The "turn your location on" reminder call was switched off for good
  // (2026-10-02, at the owner's request): the only automatic AI call is the
  // 9:30 PM daily report call. Guard here too, so no code path can queue one.
  if ((job.source as string) === 'location-reminder') throw new Error('Location-reminder calls are disabled')
  const ref = await db.collection('voiceCalls').add({
    ...job,
    status: 'queued',
    createdAt: FieldValue.serverTimestamp(),
  })
  return ref.id
}

function normalizePhone(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw.replace(/\D/g, '').slice(-10)
}

async function findEmployeeIdByPhone(db: FirebaseFirestore.Firestore, phone: string | null | undefined): Promise<string | null> {
  const target = normalizePhone(phone)
  if (!target) return null
  const snap = await db.collection('employees').get()
  const match = snap.docs.find((doc) => normalizePhone(doc.data()?.contact) === target)
  return match?.id ?? null
}

// Vapi's Structured Outputs results live at message.artifact.structuredOutputs
// (an object keyed by random field IDs, not by name) — not in message.analysis,
// which only ever has summary/successEvaluation. Found by fetching a call
// directly from Vapi's API and inspecting its artifact field.
//
// Reads the "Work report 2.0" field specifically rather than the "clientReports"
// field this project's own custom Array-type field produces — the custom field
// only extracted the first client even when the employee described several
// (confirmed on a 2-client test call), while "Work report 2.0"'s fixed
// Client 1/Client 2/Client 3 slots correctly captured all of them. If that
// field is ever renamed or removed in the Vapi dashboard, this will need
// updating to match.
interface ClientReport {
  clientName: string
  tasksCompleted: string
  tasksPending: string
  problemsFaced: string
  clientComplaint: string
}

function extractClientReports(artifact: any): ClientReport[] {
  const outputs = artifact?.structuredOutputs
  if (!outputs || typeof outputs !== 'object') return []
  const entry = Object.values(outputs).find((o: any) => o?.name === 'Work report 2.0') as any
  const result = entry?.result
  if (!result || typeof result !== 'object') return []

  const reports: ClientReport[] = []
  for (const key of Object.keys(result)) {
    if (!/^Client \d+$/.test(key)) continue
    const c = result[key]
    if (!c || typeof c !== 'object' || !c['Client Name']) continue // skip unused slots
    reports.push({
      clientName: c['Client Name'] ?? '',
      tasksCompleted: c['Tasks Completed'] ?? '',
      tasksPending: c['Tasks Pending'] ?? '',
      problemsFaced: c['Problems faced'] ?? '',
      clientComplaint: c['Client complaint'] ?? '',
    })
  }
  return reports
}

// Vapi's dashboard field editor doesn't support editing an already-saved
// Structured Output field (every click on an existing field's row navigates
// to Logs instead of an editor — confirmed dead end), so "speak in Hindi but
// extract in English" can't be configured on the Vapi side. Translating here
// instead, right after extraction, keeps it fully in our own control.
// Reuses the Groq key already set up for the LLM swap elsewhere in this
// project (VITE_-prefixed because it's normally read client-side, but env
// vars aren't restricted from server functions — just a naming leftover).
async function translateReportsToEnglish(reports: ClientReport[]): Promise<ClientReport[]> {
  const groqKey = process.env.GROQ_API_KEY || process.env.VITE_GROQ_API_KEY
  if (!groqKey || reports.length === 0) return reports

  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${groqKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        // llama-3.3-70b-versatile was retired from Groq — every call to it
        // failed, so translation silently fell back to the untranslated text.
        model: 'openai/gpt-oss-120b',
        reasoning_effort: 'low',
        temperature: 0,
        messages: [
          {
            role: 'system',
            content: 'Translate every string value in this JSON array to English if it is written in Hindi, Hinglish, or any other language. Leave values already in English unchanged. Preserve the exact same JSON structure, keys, and array order — do not add, remove, or rename anything. Respond with ONLY the JSON array, no explanation, no markdown fences.',
          },
          { role: 'user', content: JSON.stringify(reports) },
        ],
      }),
    })
    const data = await res.json().catch(() => ({}))
    const text: string | undefined = data?.choices?.[0]?.message?.content
    const parsed = text ? JSON.parse(text) : null
    return Array.isArray(parsed) && parsed.length === reports.length ? parsed : reports
  } catch {
    return reports // translation failing shouldn't block saving the original report
  }
}

// Call transcripts are shown in English in the CRM whatever language the call
// was in (voice-server/report.py translate_transcript does the same for the
// self-hosted agent). Same rule as there: a line with any Devanagari/Indic
// script (U+0900–U+0DFF) gets translated; Latin-letter lines are left alone.
// Kept in sync with src/lib/callTranscript.ts (no local imports in api/ —
// see the header comment).
const INDIC_SCRIPT = /[\u0900-\u0DFF]/

/** "Speaker: text" transcript → the same transcript with Hindi lines in
 *  English. Returns the input unchanged when nothing needs translating;
 *  throws when Groq fails, so callers decide whether that's fatal. */
async function translateTranscriptToEnglish(transcript: string): Promise<string> {
  const lines = transcript.split('\n')
  const todo: { i: number; label: string; text: string }[] = []
  lines.forEach((line, i) => {
    if (!INDIC_SCRIPT.test(line)) return
    const m = line.match(/^([^:]{1,40}):\s*(.*)$/)
    if (m && !INDIC_SCRIPT.test(m[1])) todo.push({ i, label: m[1], text: m[2] })
    else todo.push({ i, label: '', text: line })
  })
  if (!todo.length) return transcript

  const groqKey = process.env.GROQ_API_KEY || process.env.VITE_GROQ_API_KEY
  if (!groqKey) throw new Error('GROQ_API_KEY not configured')
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${groqKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'openai/gpt-oss-120b',
      reasoning_effort: 'low',
      temperature: 0,
      max_completion_tokens: 4000,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: 'You translate lines of a phone-call transcript (Hindi, Hinglish or mixed Hindi/English, from a home-automation company\'s site-report call) into natural, plain English for the office CRM. Translate meaning faithfully — keep names, site/client names, numbers and technical words (switch, wiring, panel, etc.) as they are; never add, summarise or drop anything. If a line is garbled or unintelligible, give your best literal English rendering. Input is JSON {"lines": [...]}. Respond with JSON only, exactly {"lines": [...]}, with the same number of lines in the same order.',
        },
        { role: 'user', content: JSON.stringify({ lines: todo.map(t => t.text) }) },
      ],
    }),
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(data?.error?.message || `Groq ${r.status}`)
  const out = JSON.parse(data?.choices?.[0]?.message?.content || '{}')?.lines
  if (!Array.isArray(out) || out.length !== todo.length) throw new Error('translation came back with the wrong number of lines')
  const translated = [...lines]
  todo.forEach((t, k) => {
    const en = String(out[k] ?? '').trim()
    if (en) translated[t.i] = t.label ? `${t.label}: ${en}` : en
  })
  return translated.join('\n')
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

  const idToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!idToken) return res.status(401).json({ error: 'missing auth' })

  const firebaseApiKey = process.env.FIREBASE_API_KEY || 'AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU'
  if (!(await verifyFirebaseUser(idToken, firebaseApiKey))) {
    return res.status(403).json({ error: 'not signed in' })
  }

  const { employeeId, employeeName, phoneNumber, source: rawSource } = req.body ?? {}
  if (!employeeId || !employeeName || !phoneNumber) {
    return res.status(400).json({ error: 'employeeId, employeeName and phoneNumber are required' })
  }
  // "Call Now" only ever places the normal conversational report call.
  // Location-reminder calls are switched off for good (see queueGalaxyCall).
  if (rawSource === 'location-reminder') {
    return res.status(410).json({ error: 'location-reminder-disabled', message: 'Location reminder calls are turned off.' })
  }
  const source = 'manual' as const

  // Call-me-back mode: "Call Now" to anyone makes the Galaxy voice agent say
  // "please call me back" in Hindi and hang up; their callback is then the
  // site-report call (voice-server answers incoming calls). Always Galaxy —
  // the Vapi/Galaxy switch is ignored in this mode.
  if (CALLBACK_MODE) {
    const db = getAdminDb()
    const agent = await getVoiceAgentSettings(db)
    if (!agent.serverOnline) {
      return res.status(503).json({
        error: 'voice-server-offline',
        message: 'The Galaxy voice agent is offline — check that the voice server is running on the office PC (see DEPLOYMENT.md).',
      })
    }
    if (!voiceServerHandlesCallbackRequest(agent.serverVersion)) {
      return res.status(503).json({
        error: 'voice-server-outdated',
        message: `The voice server on the office PC is still on version ${agent.serverVersion || 'unknown'} — update it to 1.3.0 (git pull, then docker compose up -d --build in voice-server/).`,
      })
    }
    try {
      const callId = await queueGalaxyCall(db, { employeeId, employeeName, phoneNumber, source: 'callback-request' })
      return res.status(200).json({ callId, status: 'queued', provider: 'galaxy' })
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Failed to queue call' })
    }
  }

  const db = getAdminDb()
  const agent = await getVoiceAgentSettings(db)

  if (agent.provider === 'galaxy') {
    if (!agent.serverOnline) {
      return res.status(503).json({
        error: 'voice-server-offline',
        message: 'The Galaxy voice agent is offline — check that Docker is running on the office server PC (see DEPLOYMENT.md), or switch AI calling to Vapi.',
      })
    }
    try {
      const callId = await queueGalaxyCall(db, { employeeId, employeeName, phoneNumber, source })
      return res.status(200).json({ callId, status: 'queued', provider: 'galaxy' })
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Failed to queue call' })
    }
  }

  if (!isVapiConfigured()) {
    return res.status(501).json({
      error: 'not-configured',
      message: 'Vapi is not set up yet — add VAPI_PRIVATE_KEY, VAPI_ASSISTANT_ID and VAPI_PHONE_NUMBER_ID in Vercel.',
    })
  }

  try {
    const call = await startVapiCall({ employeeId, employeeName, phoneNumber })
    return res.status(200).json({ callId: call.id, status: call.status, provider: 'vapi' })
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

  if (req.query.provider === 'galaxy') {
    try {
      const snap = await getAdminDb().collection('voiceCalls').doc(callId).get()
      if (!snap.exists) return res.status(404).json({ error: 'call not found' })
      const d = snap.data() ?? {}
      return res.status(200).json({ status: d.status ?? 'queued', endedReason: d.endedReason ?? null })
    } catch (err: any) {
      return res.status(502).json({ error: err?.message || 'Failed to check call status' })
    }
  }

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

  try {
    const db = getAdminDb()

    // Outbound calls we placed carry employeeId in metadata. Inbound calls
    // (someone calling the Vapi number directly) carry none, so fall back to
    // matching the caller's number against employees.contact.
    let employeeId: string | undefined = message.call?.metadata?.employeeId
    const isInbound = message.call?.type === 'inboundPhoneCall' || !employeeId
    if (!employeeId) {
      employeeId = (await findEmployeeIdByPhone(db, message.call?.customer?.number)) ?? undefined
    }

    const clientReports = await translateReportsToEnglish(extractClientReports(message.artifact))
    const spokenTranscript: string = message.transcript ?? ''
    const englishTranscript = await translateTranscriptToEnglish(spokenTranscript).catch(err => {
      console.error('transcript translation failed', err)
      return spokenTranscript // the CRM retries via /api/vapi/translate-transcript when it's shown
    })

    const callRecord = {
      // Vapi sends these at the top level of `message`, not under
      // `message.call` — the call object only carries them in some webhook
      // versions, which is why this was showing as "Unknown time".
      startedAt: message.startedAt ?? message.call?.startedAt ?? null,
      endedAt: message.endedAt ?? message.call?.endedAt ?? null,
      endedReason: message.endedReason ?? message.call?.endedReason ?? 'unknown',
      transcript: englishTranscript,
      transcriptOriginal: englishTranscript !== spokenTranscript ? spokenTranscript : null,
      recordingUrl: message.recordingUrl ?? message.artifact?.recordingUrl ?? '',
      summary: message.summary ?? '',
      analysis: { ...(message.analysis ?? {}), clientReports },
      direction: isInbound ? 'inbound' : 'outbound',
      provider: 'vapi',
      createdAt: FieldValue.serverTimestamp(),
    }

    if (!employeeId) {
      // No employee matches this number — still keep the transcript instead
      // of dropping it, so an inbound call from an unrecognized number isn't
      // silently lost.
      await db.collection('unmatchedCalls').add({
        ...callRecord,
        callerNumber: message.call?.customer?.number ?? null,
      })
      return res.status(200).json({ ok: true, matched: false })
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

// ── /api/vapi/delete-call — remove a call record (e.g. a trial/test call) ──
// The calls subcollection and unmatchedCalls have `allow write: if false` in
// firestore.rules — only the Admin SDK can touch them, so client code can't
// forge a transcript. Deleting still needs to go through here for the same
// reason, just gated by "signed in" like the rest of this file rather than
// opening client writes back up.

async function handleDeleteCall(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'DELETE') return res.status(405).json({ error: 'DELETE only' })

  const idToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!idToken) return res.status(401).json({ error: 'missing auth' })
  const firebaseApiKey = process.env.FIREBASE_API_KEY || 'AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU'
  if (!(await verifyFirebaseUser(idToken, firebaseApiKey))) {
    return res.status(403).json({ error: 'not signed in' })
  }

  const { employeeId, callId } = req.body ?? {}
  if (!callId || typeof callId !== 'string') {
    return res.status(400).json({ error: 'callId required' })
  }

  try {
    const db = getAdminDb()
    const ref = employeeId
      ? db.collection('employees').doc(employeeId).collection('calls').doc(callId)
      : db.collection('unmatchedCalls').doc(callId)
    await ref.delete()
    return res.status(200).json({ ok: true })
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to delete call' })
  }
}

// ── /api/vapi/translate-transcript — English transcript for an older call ──
// Calls saved before transcripts were translated at save time (or whose
// translation failed then) still hold the Hindi as spoken. The Employees page
// calls this when it shows one; the English is written back once, with the
// original kept in transcriptOriginal, so each call is translated only once.
// Admin SDK for the same reason as delete-call: client writes to call records
// are denied by firestore.rules.

async function handleTranslateTranscript(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' })

  const idToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!idToken) return res.status(401).json({ error: 'missing auth' })
  const firebaseApiKey = process.env.FIREBASE_API_KEY || 'AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU'
  if (!(await verifyFirebaseUser(idToken, firebaseApiKey))) {
    return res.status(403).json({ error: 'not signed in' })
  }

  const { employeeId, callId } = req.body ?? {}
  if (!callId || typeof callId !== 'string' || (employeeId != null && typeof employeeId !== 'string')) {
    return res.status(400).json({ error: 'callId required' })
  }

  try {
    const db = getAdminDb()
    const ref = employeeId
      ? db.collection('employees').doc(employeeId).collection('calls').doc(callId)
      : db.collection('unmatchedCalls').doc(callId)
    const snap = await ref.get()
    if (!snap.exists) return res.status(404).json({ error: 'call not found' })
    const spoken = String(snap.get('transcript') ?? '')
    const english = await translateTranscriptToEnglish(spoken)
    if (english !== spoken) {
      await ref.update({ transcript: english, transcriptOriginal: snap.get('transcriptOriginal') || spoken })
    }
    return res.status(200).json({ transcript: english })
  } catch (err: any) {
    console.error('translate-transcript failed', err)
    return res.status(502).json({ error: err?.message || 'Failed to translate transcript' })
  }
}

// ── /api/vapi/daily-calls — Vercel Cron, 9:30 PM IST (16:00 UTC) ────────────────────────

/**
 * Employees who must never get an AUTOMATIC AI call (the 9 PM daily site-report call or the
 * "turn your location on" reminder). Manual "Call Now" is not affected.
 * Two ways in: the per-employee `noAutoCalls` switch on the Employees page, and a built-in list for
 * Lavaaa and Tengenn (the CRM stores them as "Lavaaaaaa" / "Tengennnnnn", hence the loose patterns).
 */
// Krish (the owner) is never called automatically.
// Amit, Lavaaa, Tengen, Krish and Nisha are never called automatically
// (Krish, 26 Oct 2026; Nisha added 27 Oct 2026). Belt-and-suspenders with
// DAILY_CALL_ONLY below, which already restricts auto-calls to exactly five
// people — this list is what explicitly keeps everyone else out even if
// that allowlist logic ever changes.
const NO_AUTO_CALL_NAMES = [/^amit(\s|$)/, /^lava+$/, /^tengen+$/, /^krish(\s|$)/, /^nisha+/]
// ALLOWLIST (Krish, 16 Oct 2026): the daily site-report call goes ONLY to these five people. Anyone else (Amit, Lavaaa,
// Tengen, Krish, new employees) is never called automatically; manual "Call Now" and incoming calls are not affected.
// To add someone, add their first-name pattern here AND to the harness note (docs/INTER_MODEL_HARNESS.md 13c).
const DAILY_CALL_ONLY: RegExp[] = [/^dh[ie]+raj/, /^darsh?an/, /^suf/, /^shah[ie]+d/, /^maj[ie]+d/]
function isAutoCallBlocked(emp: { name?: string; noAutoCalls?: boolean }): boolean {
  if (emp.noAutoCalls) return true
  const n = (emp.name || '').trim().toLowerCase()
  if (!DAILY_CALL_ONLY.some(re => re.test(n))) return true
  return NO_AUTO_CALL_NAMES.some(re => re.test(n))
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10)
}

/**
 * First-call time for each of the five allowed employees (IST, minutes after midnight) — only slots[0] is read by
 * handleCallbackCron (callSlotsFor(name)[0]); any further entries in an array are unused leftovers from the old
 * daily-calls system, kept out on purpose below. The retry itself is NOT a second fixed time — handleCallbackCron
 * calls again exactly 1 hour after the last attempt (CALLBACK_RETRY_MS) if no site report has come in, which is
 * why these times already line up to produce the exact schedule asked for (Krish, 27 Oct 2026):
 *   Dheeraj 6:00 PM, retry 7:00 PM — Darshan 8:30 PM, retry 9:30 PM — Shahid 10:00 PM, retry 11:00 PM — Sufiyan/Majid 10:30 PM, retry 11:30 PM
 * Matched on the employee's first name (loose, the CRM spells some names oddly).
 */
const DEFAULT_CALL_SLOTS = [21 * 60 + 30]
const CALL_SLOT_RULES: { name: RegExp; slots: number[] }[] = [
  { name: /^dh[ie]+raj/, slots: [18 * 60] },        // Dheeraj: 6:00 PM, auto-retry 7:00 PM (1hr later) if no report
  { name: /^darsh?an/, slots: [20 * 60 + 30] },     // Darshan: 8:30 PM, auto-retry 9:30 PM
  { name: /^shah[ie]+d/, slots: [22 * 60] },        // Shahid: 10:00 PM, auto-retry 11:00 PM
  { name: /^suf/, slots: [22 * 60 + 30] },          // Sufiyan: 10:30 PM, auto-retry 11:30 PM
  { name: /^maj[ie]+d/, slots: [22 * 60 + 30] },    // Majid: 10:30 PM, auto-retry 11:30 PM
]
function callSlotsFor(name: string): number[] {
  const n = name.trim().toLowerCase()
  return CALL_SLOT_RULES.find(r => r.name.test(n))?.slots ?? DEFAULT_CALL_SLOTS
}
const SLOT_LEAD_MIN = 60   // a call may be queued this long before its time (the voice server holds it)
const SLOT_GRACE_MIN = 75  // and is still placed this long after it if the triggers ran late

// MASTER KILL SWITCH (23 Nov 2026, Krish): the AI voice agent no longer places automatic calls
// (work-report calls or "please call me back" calls). Manual calls from the CRM are unaffected.
const AUTO_CALLS_DISABLED = true

async function handleDailyCalls(req: VercelRequest, res: VercelResponse) {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }
  if (AUTO_CALLS_DISABLED) return res.status(200).json({ skipped: true, reason: 'automatic AI calls are discontinued' })
  // Replaced by the "please call me back" flow (handleCallbackCron).
  if (CALLBACK_MODE) {
    return res.status(200).json({ skipped: true, reason: 'daily calls are now the call-me-back flow (callback-cron)' })
  }

  // The daily site-report call rings at 9:30 PM IST sharp, once a night — never in the morning or afternoon,
  // whatever triggers this. Vercel Hobby's daily cron fires anywhere within its hour, so two crons run
  // (vercel.json): one in the 8:30–9:29 PM hour queues the calls with notBefore = 9:30 PM and the office voice
  // server holds them until then (exact time); one in the 9:30–10:29 PM hour is the fallback when the early one
  // couldn't (an older voice server, or Vapi, which dials the moment it's asked). Each employee is still called
  // at most once a day (dailyCallAttempts), so whichever runs second finds nothing left to do.
  const istNow = new Date(Date.now() + 330 * 60_000)
  const istMinutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes()
  const allSlots = [DEFAULT_CALL_SLOTS, ...CALL_SLOT_RULES.map(r => r.slots)].flat()
  if (istMinutes < Math.min(...allSlots) - SLOT_LEAD_MIN || istMinutes > 23 * 60 + 59) {
    return res.status(200).json({ skipped: true, reason: 'daily site-report calls only go out from 8:30 PM to midnight IST' })
  }
  // 00:00 IST today in epoch ms; a slot's call time is this + slot minutes.
  const istMidnightUtc = Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()) - 330 * 60_000

  const db = getAdminDb()
  const { provider, serverVersion } = await getVoiceAgentSettings(db)
  const canHoldCalls = provider === 'galaxy' && voiceServerHonoursNotBefore(serverVersion)
  if (provider === 'vapi' && !isVapiConfigured()) {
    return res.status(200).json({ skipped: true, reason: 'Vapi not configured yet' })
  }
  // Galaxy calls are queued even if the voice server is briefly offline (e.g.
  // a WSL restart); it dials them when it comes back, and drops any that are
  // more than 2 hours old so nobody gets a check-in call late at night.

  const today = todayKey()
  const snap = await db.collection('employees').get()

  const results: { employeeId: string; name: string; result: string }[] = []

  for (const doc of snap.docs) {
    const emp = doc.data() as { name?: string; contact?: string; dailyCallDate?: string; dailyCallAttempts?: number; noAutoCalls?: boolean }
    const name = emp.name || 'Unknown'
    const phone = (emp.contact || '').trim()

    if (isAutoCallBlocked(emp)) {
      results.push({ employeeId: doc.id, name, result: 'skipped-no-auto-calls' })
      continue
    }

    if (!phone) {
      results.push({ employeeId: doc.id, name, result: 'skipped-no-phone' })
      continue
    }

    const isNewDay = emp.dailyCallDate !== today
    const attemptsSoFar = isNewDay ? 0 : (emp.dailyCallAttempts ?? 0)
    const slots = callSlotsFor(name)

    // NOTE: `dailyCallAnswered` is not looked at here. Any answered call (a location reminder, an incoming call, a
    // manual "Call Now") sets it, so it used to make this job skip people who had simply picked up an earlier call that
    // day — and they got no daily call and no record at all (2 Oct: Amit, Dheeraj and Majid). Only this job's own
    // calls (dailyCallAttempts, set below) count as "the daily call was made".
    if (attemptsSoFar >= slots.length) {
      results.push({ employeeId: doc.id, name, result: 'skipped-already-called-today' })
      continue
    }

    // Retry slots: only if the previous call has finished and was not answered. Still queued / ringing / talking → wait
    // for the next run; answered → this employee is done for the night.
    if (attemptsSoFar >= 1) {
      const prevId = isNewDay ? undefined : (emp as { dailyCallLastVoiceCallId?: string }).dailyCallLastVoiceCallId
      const prev = provider === 'galaxy' && prevId ? (await db.collection('voiceCalls').doc(prevId).get()).data() : undefined
      if (!prev) {
        results.push({ employeeId: doc.id, name, result: 'skipped-no-record-of-previous-call' })
        continue
      }
      if (prev.status !== 'ended') {
        results.push({ employeeId: doc.id, name, result: 'waiting-for-previous-call' })
        continue
      }
      if (prev.answered === true) {
        await doc.ref.set({ dailyCallAttempts: slots.length }, { merge: true })
        results.push({ employeeId: doc.id, name, result: 'skipped-answered-no-retry' })
        continue
      }
    }

    // The next slot still worth placing (one whose time passed more than the grace ago is dropped).
    let slotIdx = attemptsSoFar
    while (slotIdx < slots.length && istMinutes > slots[slotIdx] + SLOT_GRACE_MIN) slotIdx++
    if (slotIdx >= slots.length) {
      results.push({ employeeId: doc.id, name, result: 'skipped-time-passed' })
      continue
    }
    const slot = slots[slotIdx]
    if (istMinutes < slot - SLOT_LEAD_MIN) {
      results.push({ employeeId: doc.id, name, result: 'not-yet-due' })
      continue
    }
    if (istMinutes < slot && !canHoldCalls) {
      results.push({ employeeId: doc.id, name, result: 'too-early-to-dial-later-run-will-place-it' })
      continue
    }
    const notBefore = new Date(istMidnightUtc + slot * 60_000).toISOString()

    try {
      let voiceCallId: string | undefined
      if (provider === 'galaxy') {
        voiceCallId = await queueGalaxyCall(db, { employeeId: doc.id, employeeName: name, phoneNumber: phone, source: 'daily', notBefore })
      } else {
        await startVapiCall({ employeeId: doc.id, employeeName: name, phoneNumber: phone })
      }
      await doc.ref.set({
        dailyCallDate: today,
        dailyCallAttempts: slotIdx + 1,
        ...(voiceCallId ? { dailyCallLastVoiceCallId: voiceCallId } : {}),
      }, { merge: true })
      results.push({ employeeId: doc.id, name, result: 'call-triggered' })
    } catch (err: any) {
      results.push({ employeeId: doc.id, name, result: `error: ${err?.message || 'unknown'}` })
    }
  }

  // A record of tonight's run, so a missed call can always be explained (who was called, who was skipped and why):
  // dailyCallRuns/{date}. Written with the admin SDK, so it needs no Firestore rule.
  try {
    await db.collection('dailyCallRuns').doc(today).set({
      date: today,
      provider,
      lastRunAt: FieldValue.serverTimestamp(),
      lastRunIstMinutes: istMinutes,
      runs: FieldValue.increment(1),
      results,
    }, { merge: true })
  } catch (err) {
    console.error('could not write dailyCallRuns', err)
  }

  return res.status(200).json({ date: today, provider, results })
}

// ── /api/vapi/callback-cron — triggered by vercel.json's own crons ─────────
// Daily "please call me back" flow (Krish, 26 Oct 2026) — REPLACES the old
// direct 9:30 PM site-report call while CALLBACK_MODE is on. Each night, at
// the employee's own slot time (callSlotsFor — the same per-person times as
// before), Vapi calls once, says the Hindi line and hangs up. The employee
// calls back; that inbound call lands on the site-report assistant. If no
// site report has come in an hour after the last announcement, call again
// (up to MAX_CALLBACK_ATTEMPTS a night, never past midnight IST). Once a
// report is captured the employee is done for the night. The 1-hour spacing
// is enforced here, not by trigger frequency. Tracked in
// callbackRequests/{employeeId} (reset each IST day via its `date` field),
// separate from dailyCallAttempts. Same allowlist / opt-outs as the daily
// call (isAutoCallBlocked).
//
// Triggered by: 15 entries in vercel.json's "crons" array, one per IST hour
// 9am-11pm (Vercel Hobby only allows once-a-day-per-entry, hence 15 separate
// daily entries instead of one frequent one — confirmed the hard way: a
// single "*/5 * * * *" entry made the whole deployment fail config
// validation outright). They sit where the old daily-calls entries used to
// be — those are dead weight while CALLBACK_MODE is on (handleDailyCalls
// below just returns {skipped} for as long as it's true), so this reuses
// that slot rather than adding on top of it. If CALLBACK_MODE is ever
// turned back off, vercel.json needs the old daily-calls entries restored.
// Also still pinged by .github/workflows/callback-retry.yml (every 5 min)
// as a second, independent trigger — redundant on purpose: 27 Oct 2026,
// employees who didn't answer their first call (Dheeraj, Darshan) went
// hours with no retry because GitHub Actions' scheduler silently skipped
// ticks for a long stretch. Vercel's own cron is the dependable one now;
// GitHub Actions is just a bonus for faster pickup when it does fire.
const CALLBACK_MODE = true
const CALLBACK_RETRY_MS = 60 * 60 * 1000 // 1 hour between attempts
const MAX_CALLBACK_ATTEMPTS = 2 // first call + exactly 1 hourly retry per night (Krish, 27 Oct 2026)
// The first call is queued as soon as a run sees the employee that day and held by the voice server until the exact
// slot time, so it no longer depends on a run landing in a narrow window before the slot. A run that finds the slot
// already more than this long past does not ring them late; it reports 'missed-slot' instead.
const FIRST_CALL_GRACE_MS = 30 * 60_000

function istDateKey(nowMs: number): string {
  return new Date(nowMs + 330 * 60_000).toISOString().slice(0, 10)
}

async function handleCallbackCron(req: VercelRequest, res: VercelResponse) {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }
  if (AUTO_CALLS_DISABLED) return res.status(200).json({ skipped: true, reason: 'automatic AI calls are discontinued' })
  const now = Date.now()
  const today = istDateKey(now)
  const istMidnightUtc = Date.parse(`${today}T00:00:00Z`) - 330 * 60_000
  const istNow = new Date(now + 330 * 60_000)
  const istMinutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes()
  const db = getAdminDb()
  const { serverVersion } = await getVoiceAgentSettings(db)
  if (!voiceServerHandlesCallbackRequest(serverVersion)) {
    return res.status(200).json({ skipped: true, reason: 'voice server older than 1.3.0 — update it first' })
  }
  const schedulesRetries = voiceServerSchedulesRetries(serverVersion)
  const empSnap = await db.collection('employees').get()
  const results: { employeeId: string; name: string; result: string }[] = []

  for (const doc of empSnap.docs) {
    const emp = doc.data() as { name?: string; contact?: string; noAutoCalls?: boolean }
    const name = emp.name || 'Unknown'
    const phone = (emp.contact || '').trim()

    if (isAutoCallBlocked(emp)) {
      results.push({ employeeId: doc.id, name, result: 'skipped-no-auto-calls' })
      continue
    }
    if (!phone) {
      results.push({ employeeId: doc.id, name, result: 'skipped-no-phone' })
      continue
    }
    const slot = callSlotsFor(name)[0]
    const slotMs = istMidnightUtc + slot * 60_000

    const reqRef = db.collection('callbackRequests').doc(doc.id)
    const reqSnap = await reqRef.get()
    const saved = reqSnap.data() as {
      date?: string
      status?: 'awaiting' | 'resolved' | 'gave-up'
      lastAnnouncementAt?: FirebaseFirestore.Timestamp
      attempts?: number
    } | undefined
    // A new IST day starts from scratch; yesterday's state never blocks tonight.
    const state = saved?.date === today ? saved : undefined

    if (state?.status === 'resolved' || state?.status === 'gave-up') {
      results.push({ employeeId: doc.id, name, result: `skipped-${state.status}` })
      continue
    }

    // The first call and its one-hour retry were both queued up front, with exact times. Nothing more to decide
    // today; the voice server checks for the report when the retry is due.
    if (state?.retryVoiceCallId) {
      results.push({ employeeId: doc.id, name, result: 'already-scheduled' })
      continue
    }

    // Already called at least once: has the employee called back since then?
    if (state?.lastAnnouncementAt) {
      const callsSnap = await db.collection('employees').doc(doc.id).collection('calls')
        .orderBy('createdAt', 'desc').limit(5).get()
      const sinceMs = state.lastAnnouncementAt.toMillis()
      // "Called back" alone isn't enough to stop — they're not done until the
      // site report actually came through on that call (clientReports from
      // the Work report 2.0 structured output, or failing that a real
      // transcript, in case extraction missed something but they clearly
      // talked). A call that connects but yields nothing (wrong number,
      // dropped, "call you later") must not stop the hourly retries.
      const gotReport = callsSnap.docs.some(c => {
        const d = c.data()
        if (d.direction !== 'inbound' || (d.createdAt?.toMillis?.() ?? 0) <= sinceMs) return false
        const reports = d.analysis?.clientReports
        if (Array.isArray(reports) && reports.length > 0) return true
        return typeof d.transcript === 'string' && d.transcript.trim().length > 60
      })
      if (gotReport) {
        await reqRef.set({ status: 'resolved', resolvedAt: FieldValue.serverTimestamp() }, { merge: true })
        results.push({ employeeId: doc.id, name, result: 'resolved-site-report-received' })
        continue
      }
      const elapsed = now - sinceMs
      if (elapsed < CALLBACK_RETRY_MS) {
        results.push({ employeeId: doc.id, name, result: 'waiting-for-1hr-window' })
        continue
      }
      if ((state.attempts ?? 1) >= MAX_CALLBACK_ATTEMPTS) {
        await reqRef.set({ status: 'gave-up' }, { merge: true })
        results.push({ employeeId: doc.id, name, result: 'gave-up-max-attempts' })
        continue
      }
    }

    // Never ring people after midnight IST (Sufiyan's 10:30 PM call gets a retry
    // at 11:30 PM at the latest).
    if (istMinutes > 23 * 60 + 59 || istMinutes < 5 * 60) {
      results.push({ employeeId: doc.id, name, result: 'skipped-night-hours' })
      continue
    }

    const firstCall = !state
    if (firstCall && now > slotMs + FIRST_CALL_GRACE_MS) {
      results.push({ employeeId: doc.id, name, result: 'missed-slot' })
      continue
    }

    try {
      // The first call rings at exactly the slot time, held by the voice server until then (or right away if this
      // run is within the grace window after it). The retry is queued now for exactly one hour after that, so it
      // never waits for a later trigger. On an older voice server it is still queued by the hourly run instead.
      const dueMs = firstCall ? Math.max(slotMs, now) : now
      const voiceCallId = await queueGalaxyCall(db, {
        employeeId: doc.id, employeeName: name, phoneNumber: phone, source: 'callback-request',
        ...(dueMs > now ? { notBefore: new Date(dueMs).toISOString() } : {}),
      })
      let retryVoiceCallId: string | undefined
      if (firstCall && schedulesRetries) {
        retryVoiceCallId = await queueGalaxyCall(db, {
          employeeId: doc.id, employeeName: name, phoneNumber: phone, source: 'callback-request',
          notBefore: new Date(dueMs + CALLBACK_RETRY_MS).toISOString(),
          reportSince: new Date(dueMs).toISOString(),
        })
      }
      await reqRef.set({
        lastVoiceCallId: voiceCallId,
        ...(retryVoiceCallId ? { retryVoiceCallId } : {}),
        employeeId: doc.id,
        employeeName: name,
        phoneNumber: phone,
        date: today,
        status: 'awaiting',
        lastAnnouncementAt: Timestamp.fromMillis(dueMs),
        attempts: (state?.attempts ?? 0) + 1,
        ...(state ? {} : { createdAt: FieldValue.serverTimestamp() }),
      }, { merge: true })
      results.push({ employeeId: doc.id, name, result: firstCall ? 'first-call' : 'retried' })
    } catch (err: any) {
      results.push({ employeeId: doc.id, name, result: `error: ${err?.message || 'unknown'}` })
    }
  }

  return res.status(200).json({ ranAt: new Date(now).toISOString(), results })
}

// ── /api/vapi/push-follow-ups — GitHub Actions cron, every 1-2 hours ───────
// Vercel Hobby cron jobs can only run once a day (deploy-time rejected
// otherwise), so the every-1-2-hours schedule this needs lives as a GitHub
// Actions workflow instead, hitting this URL with the same CRON_SECRET
// bearer token the daily-calls cron already uses.
//
// Required env vars: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT
// (e.g. mailto:someone@example.com — required by the Web Push spec).

let vapidConfigured = false

function ensureVapidConfigured() {
  if (vapidConfigured) return
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = process.env
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !VAPID_SUBJECT) {
    throw new Error('VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT not configured')
  }
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY)
  vapidConfigured = true
}

function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

async function handlePushFollowUps(req: VercelRequest, res: VercelResponse) {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  try {
    ensureVapidConfigured()
  } catch (err: any) {
    return res.status(200).json({ skipped: true, reason: err.message })
  }

  const db = getAdminDb()
  const now = new Date()

  // Same "due today" rule the in-app banner uses: scheduled for today's
  // calendar day (already-passed times included), lead not won/lost.
  const leadsSnap = await db.collection('leads').where('nextFollowUp', '!=', null).get()
  const dueToday = leadsSnap.docs
    .map(d => d.data())
    .filter(l => {
      if (['won', 'lost'].includes(l.status)) return false
      const ts = l.nextFollowUp
      const date: Date | null = ts?.toDate ? ts.toDate() : ts ? new Date(ts) : null
      return date && !isNaN(date.getTime()) && isSameDay(date, now)
    })
    .sort((a, b) => a.nextFollowUp.toDate().getTime() - b.nextFollowUp.toDate().getTime())

  if (dueToday.length === 0) {
    return res.status(200).json({ sent: 0, reason: 'nothing due today' })
  }

  const title = dueToday.length > 1 ? `${dueToday.length} follow-ups today` : '1 follow-up today'
  const names = dueToday.slice(0, 5).map((l: any) => l.name).join(', ')
  const body = dueToday.length > 5 ? `${names}, +${dueToday.length - 5} more` : names
  const payload = JSON.stringify({ title, body, url: '/follow-ups-live' })

  const subsSnap = await db.collection('pushSubscriptions').get()
  let sent = 0
  let removed = 0
  const errors: string[] = []

  await Promise.all(subsSnap.docs.map(async subDoc => {
    const sub = subDoc.data() as { endpoint: string; keys: { p256dh: string; auth: string } }
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload)
      sent++
    } catch (err: any) {
      // 404/410 = the browser/device unsubscribed or the subscription
      // expired — clean it up so future runs don't keep retrying it.
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        await subDoc.ref.delete()
        removed++
      } else {
        errors.push(`${subDoc.id}: ${err?.message || 'unknown error'}`)
      }
    }
  }))

  return res.status(200).json({ dueToday: dueToday.length, sent, removed, errors })
}

// ── /api/vapi/check-stale-locations — GitHub Actions cron, every 5 min ─────
// Alerts managers (via the same push subscriptions used for follow-up
// reminders) when an employee who was being tracked goes quiet — the app
// killed by a swipe-away, permission revoked, phone off, etc. Only fires on
// the *transition* into staleness (staleAlertSentAt tracks that), so it's
// one notification per outage, not one every run for as long as someone's
// phone stays off.
//
// This push path can't get close to real-time no matter how low
// STALE_THRESHOLD_MS goes — it's bottlenecked by the cron's own interval
// (GitHub Actions' practical floor is ~5 minutes). The in-app banner
// (useStaleEmployees.ts, same threshold) is the one that's actually
// near-instant, since it's pure client-side/live.

const STALE_THRESHOLD_MS = 90 * 1000

async function handleCheckStaleLocations(req: VercelRequest, res: VercelResponse) {
  const cronSecret = process.env.CRON_SECRET
  const isDebug = req.headers['x-debug-secret'] === 'temp-galaxy-debug-2026' // TEMPORARY, remove after diagnosing
  if (!isDebug && cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  try {
    ensureVapidConfigured()
  } catch (err: any) {
    return res.status(200).json({ skipped: true, reason: err.message })
  }

  const db = getAdminDb()
  const now = Date.now()

  // TEMPORARY one-time cleanup: a debug run before the "don't mark alerted
  // with zero subscribers" fix incorrectly set staleAlertSentAt on several
  // employees, which would otherwise silently suppress their real alerts
  // forever (until their location happens to update and go stale again).
  if (isDebug && req.query.clearStale === '1') {
    const snap = await db.collection('employees').get()
    let cleared = 0
    for (const d of snap.docs) {
      if (d.data().staleAlertSentAt) { await d.ref.update({ staleAlertSentAt: FieldValue.delete() }); cleared++ }
    }
    return res.status(200).json({ cleared })
  }

  // TEMPORARY read-only diagnostic: shows every employee's actual staleness
  // status without sending anything or writing anything, so it works
  // regardless of subscriber count.
  if (isDebug && req.query.diag === '1') {
    const snap = await db.collection('employees').get()
    const report = snap.docs.map(d => {
      const emp = d.data() as any
      if (!emp.lastLocation || !emp.lastLocationAt) return { name: emp.name, status: 'never tracked' }
      const lastMs = emp.lastLocationAt.toMillis()
      const ageMin = Math.round((now - lastMs) / 60000)
      const isStale = now - lastMs > STALE_THRESHOLD_MS
      return {
        name: emp.name,
        ageMin,
        isStale,
        staleAlertSentAt: emp.staleAlertSentAt ? emp.staleAlertSentAt.toDate().toISOString() : null,
      }
    })
    return res.status(200).json({ now: new Date(now).toISOString(), report })
  }

  // No early-return when this is empty: an empty pushSubscriptions
  // collection only means there's nobody to push a browser notification to
  // (pushToAllSubscribers below is a no-op over zero docs) — it must not
  // also skip the employee bookkeeping below.
  const subsSnap = await db.collection('pushSubscriptions').get()

  const employeesSnap = await db.collection('employees').get()
  // Each gets its own tag (location-{employeeId}) so the notification can be
  // individually replaced (renotify) while still stale, and individually
  // closed the moment they reconnect — instead of one combined notification
  // for everyone that can't distinguish "still down" from "back up".
  // Push notifications to managers only. This check used to also queue a
  // "turn your location on" AI phone call — removed for good on 2026-10-02;
  // the only automatic AI call now is the 9:30 PM daily report call.
  const newlyStale: { id: string; name: string; lastMs: number }[] = []
  const recovered: { id: string; name: string }[] = []
  const debugStatus: any[] = []
  // Phones only track location 10 AM – 9 PM IST (NativeLocationService WORK_START_HOUR / WORK_END_HOUR, src/lib/workHours.ts),
  // plus 15 minutes after 10 for them to wake up: outside that, a silent phone is off duty, not lost — no alerts, no calls.
  const istMin = (() => { const d = new Date(now + 330 * 60_000); return d.getUTCHours() * 60 + d.getUTCMinutes() })()
  const trackingHours = istMin >= 10 * 60 + 15 && istMin < 21 * 60

  for (const empDoc of employeesSnap.docs) {
    const emp = empDoc.data() as {
      name?: string
      contact?: string
      lastLocation?: unknown
      lastLocationAt?: FirebaseFirestore.Timestamp
      staleAlertSentAt?: FirebaseFirestore.Timestamp
      locationReminderCallSentAt?: FirebaseFirestore.Timestamp
      locationReminderCall?: boolean
      noAutoCalls?: boolean
      deviceStatus?: { heartbeatAt?: FirebaseFirestore.Timestamp; locationOff?: boolean }
    }
    if (!emp.lastLocation || !emp.lastLocationAt) {
      if (isDebug) debugStatus.push({ name: emp.name, reason: 'never tracked (no lastLocation/lastLocationAt)' })
      continue
    }

    const lastMs = emp.lastLocationAt.toMillis()
    const ageMin = Math.round((now - lastMs) / 60000)
    // Same rule as src/lib/locationStatus.ts: a phone whose app is still sending its "still here" heartbeat (app 1.4+,
    // every 2-10 min) with location on is just idle — Android gives no new fix to a phone lying still — not lost.
    // Location switched off counts as lost straight away.
    const heartbeatMs = emp.deviceStatus?.heartbeatAt?.toMillis?.() ?? null
    const aliveIdle = heartbeatMs !== null && now - heartbeatMs < 15 * 60_000 && emp.deviceStatus?.locationOff !== true
    const isStale = emp.deviceStatus?.locationOff === true || (now - lastMs > STALE_THRESHOLD_MS && !aliveIdle)

    if (isStale && !trackingHours) {
      if (isDebug) debugStatus.push({ name: emp.name, ageMin, reason: 'silent, but outside tracking hours (10am-9pm IST) — off duty' })
    } else if (isStale) {
      // Already alerted for this specific outage (i.e. since the last time
      // a location actually came in) — don't repeat every cron run.
      const alreadyAlerted = emp.staleAlertSentAt && emp.staleAlertSentAt.toMillis() > lastMs
      if (!alreadyAlerted) {
        if (isDebug) debugStatus.push({ name: emp.name, ageMin, reason: 'NEWLY STALE — will alert' })
        newlyStale.push({
          id: empDoc.id, name: emp.name || 'An employee', lastMs,
        })
      } else if (isDebug) {
        debugStatus.push({ name: emp.name, ageMin, reason: 'stale but already alerted for this outage' })
      }

    } else if (emp.staleAlertSentAt || emp.locationReminderCallSentAt) {
      // Fresh again, and there's a pinned notification/call-sent marker out
      // there for them from before — clear both.
      if (isDebug) debugStatus.push({ name: emp.name, reason: 'RECOVERED — will clear alert' })
      recovered.push({ id: empDoc.id, name: emp.name || 'An employee' })
    } else {
      if (isDebug) debugStatus.push({ name: emp.name, ageMin, reason: 'fresh, not stale yet' })
    }
  }

  if (isDebug) debugStatus.push({ pushSubscriptionCount: subsSnap.size })

  let sent = 0
  let removed = 0
  const errors: string[] = []
  const removedIds = new Set<string>()

  async function pushToAllSubscribers(payload: string) {
    await Promise.all(subsSnap.docs.map(async subDoc => {
      if (removedIds.has(subDoc.id)) return // already dead from an earlier send this run
      const sub = subDoc.data() as { endpoint: string; keys: { p256dh: string; auth: string } }
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload)
        sent++
      } catch (err: any) {
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          await subDoc.ref.delete()
          removedIds.add(subDoc.id)
          removed++
        } else {
          errors.push(`${subDoc.id}: ${err?.message || 'unknown error'}`)
        }
      }
    }))
  }

  for (const emp of newlyStale) {
    const time = new Date(emp.lastMs).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })
    const payload = JSON.stringify({
      title: `${emp.name} — location lost`,
      body: `Disconnected since ${time}. Will clear automatically once they're back.`,
      tag: `location-${emp.id}`,
      requireInteraction: true,
      url: '/projects/team-map',
    })
    await pushToAllSubscribers(payload)
    await db.collection('employees').doc(emp.id).set({ staleAlertSentAt: FieldValue.serverTimestamp() }, { merge: true })
  }

  for (const emp of recovered) {
    const payload = JSON.stringify({ type: 'clear', tag: `location-${emp.id}` })
    await pushToAllSubscribers(payload)
    await db.collection('employees').doc(emp.id).update({
      staleAlertSentAt: FieldValue.delete(),
      locationReminderCallSentAt: FieldValue.delete(),
    })
  }

  return res.status(200).json({
    newlyStale: newlyStale.map(e => e.name),
    recovered: recovered.map(e => e.name),
    sent,
    removed,
    errors,
    debugStatus: isDebug ? debugStatus : undefined,
  })
}

// ── /api/vapi/backfill-flagged-negative — one-off, remove after running ────
// Sets flaggedNegative=true on any lead (not already status 'lost', which
// getLeadFlagColor() already covers directly) whose most recent note/activity
// text matches the same negative-phrase list the app checks going forward —
// covers leads that were marked "not required" as free text before this
// feature existed, so they show red immediately instead of waiting for the
// next note.

const NEGATIVE_NOTE_PHRASES = [
  'not required', 'not needed', "don't need", 'dont need', 'no need',
  'not interested', 'not intrested', 'no longer interested',
  'not looking', 'no longer looking',
  'cancel', 'cancelled', 'canceled',
  'reject', 'rejected', 'declined', 'decline',
  'dead lead', 'drop this', 'dropped',
]

function detectNegativeNote(text?: string): boolean {
  if (!text) return false
  const lower = text.toLowerCase()
  return NEGATIVE_NOTE_PHRASES.some(phrase => lower.includes(phrase))
}

async function handleBackfillFlaggedNegative(req: VercelRequest, res: VercelResponse) {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  const db = getAdminDb()
  const leadsSnap = await db.collection('leads').get()

  let checked = 0
  const flagged: string[] = []

  for (const leadDoc of leadsSnap.docs) {
    const lead = leadDoc.data()
    if (lead.status === 'lost' || lead.flaggedNegative) continue

    const actSnap = await db.collection('leads').doc(leadDoc.id)
      .collection('activities').orderBy('createdAt', 'desc').limit(1).get()
    checked++
    if (actSnap.empty) continue

    const latest = actSnap.docs[0].data()
    if (detectNegativeNote(latest.description)) {
      await leadDoc.ref.update({ flaggedNegative: true })
      flagged.push(`${lead.name} (${leadDoc.id}): "${latest.description}"`)
    }
  }

  return res.status(200).json({ totalLeads: leadsSnap.size, checked, flaggedCount: flagged.length, flagged })
}

// TEMPORARY read-only diagnostic for the location-reminder call trial —
// remove once the auto-call flow is confirmed working end to end. Shows
// the voice-server heartbeat and the most recent queued/dialed calls so
// the pipeline can be checked without a Firestore console.
async function handleDebugVoiceStatus(req: VercelRequest, res: VercelResponse) {
  if (req.headers['x-debug-secret'] !== 'temp-galaxy-debug-2026') {
    return res.status(401).json({ error: 'unauthorized' })
  }
  const db = getAdminDb()
  const agentSnap = await db.collection('settings').doc('voiceAgent').get()
  const agent = agentSnap.data() ?? {}
  const beat = (agent as any).serverHeartbeatAt?.toMillis?.() ?? 0
  const callsSnap = await db.collection('voiceCalls').orderBy('createdAt', 'desc').limit(8).get()
  return res.status(200).json({
    voiceAgent: {
      provider: (agent as any).provider ?? 'galaxy',
      serverOnline: beat > 0 && Date.now() - beat < 5 * 60 * 1000,
      lastHeartbeatAgoSec: beat > 0 ? Math.round((Date.now() - beat) / 1000) : null,
      version: (agent as any).serverVersion ?? null,
      inboundRegistered: (agent as any).inboundRegistered ?? null,
      lastInboundAgoSec: (agent as any).lastInboundAt?.toMillis?.() ? Math.round((Date.now() - (agent as any).lastInboundAt.toMillis()) / 1000) : null,
      lastInboundFrom: (agent as any).lastInboundFrom ?? null,
      activeCallId: (agent as any).activeCallId ?? null,
    },
    recentInbound: (await db.collectionGroup('calls').orderBy('createdAt', 'desc').limit(40).get().catch(() => null))?.docs
      .map(d => d.data() as any).filter(c => c.direction === 'inbound').slice(0, 6)
      .map(c => ({ at: c.createdAt?.toDate?.()?.toISOString() ?? null, endedReason: c.endedReason, transcriptChars: String(c.transcript || '').length, summary: String(c.summary || '').slice(0, 120) })) ?? null,
    recentUnmatched: (await db.collection('unmatchedCalls').orderBy('createdAt', 'desc').limit(5).get().catch(() => null))?.docs
      .map(d => d.data() as any).map(c => ({ at: c.createdAt?.toDate?.()?.toISOString() ?? null, caller: c.callerNumber, endedReason: c.endedReason })) ?? null,
    recentCalls: callsSnap.docs.map(d => {
      const c = d.data() as any
      return {
        id: d.id, employeeId: c.employeeId, employeeName: c.employeeName,
        status: c.status, source: c.source, debugSourceSeen: c.debugSourceSeen ?? null,
        endedReason: c.endedReason ?? null, answered: c.answered ?? null,
        createdAtAgoSec: c.createdAt?.toMillis ? Math.round((Date.now() - c.createdAt.toMillis()) / 1000) : null,
      }
    }),
  })
}

// ── /api/vapi/delivery-reminders — GitHub Actions cron, mornings IST ──────
// Project Timeline deliveries: reminds super admins, management and the
// project's PM on the two days before the delivery date (Monday → Saturday and
// Sunday), on the day itself, and daily while it is still not approved. Writes
// a bell notification and sends a phone/desktop push.
//
// The window mirrors REMIND_DAYS_BEFORE in src/lib/deliveryTimeline.ts.

const DELIVERY_REMIND_DAYS_BEFORE = 2

async function handleDeliveryReminders(req: VercelRequest, res: VercelResponse) {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  // The bell notification must still be written if push is not configured.
  let pushError: string | null = null
  try { ensureVapidConfigured() } catch (err: any) { pushError = err.message }

  const db = getAdminDb()
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)

  const projects = await db.collection('projects').where('hasOpenDelivery', '==', true).get()
  const due: { projectId: string; title: string; pm: string; delivery: any; days: number }[] = []
  for (const p of projects.docs) {
    const data = p.data()
    for (const delivery of data.deliveries || []) {
      if (delivery.status === 'approved') continue
      const days = Math.round((Date.parse(delivery.date) - Date.parse(today)) / 86_400_000)
      if (Number.isNaN(days) || days > DELIVERY_REMIND_DAYS_BEFORE) continue
      due.push({ projectId: p.id, title: data.title || data.projectCode || 'Project', pm: data.assignedPM || '', delivery, days })
    }
  }
  if (due.length === 0) return res.status(200).json({ due: 0, notified: 0, sent: 0 })

  const managers = await db.collection('users').where('role', 'in', ['super_admin', 'management']).get()
  const managerIds = managers.docs.map(d => d.id)
  const subs = pushError ? [] : (await db.collection('pushSubscriptions').get()).docs

  let notified = 0
  let sent = 0
  const errors: string[] = []

  for (const { projectId, title, pm, delivery, days } of due) {
    const products = (delivery.items || []).map((i: any) => `${i.label} × ${i.qty}${i.source === 'extra' ? ' (update in quotation)' : ''}`).join(', ')
    const day = new Date(`${delivery.date}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' })
    const heading = days > 0 ? `Send products on ${day}: ${title}`
      : days === 0 ? `Delivery today: ${title}`
      : `Delivery overdue: ${title}`
    const body = days > 0 ? products : `${products}. Tick the list and upload the challan photo to approve.`

    for (const uid of new Set([...managerIds, pm].filter(Boolean))) {
      // One per delivery, person and day: create() fails if it already exists,
      // so running this twice never doubles up.
      try {
        await db.collection('notifications').doc(`delivery_${delivery.id}_${uid}_${today}`).create({
          recipientId: uid, type: 'delivery_due', title: heading, body,
          relatedEntityType: 'project', relatedEntityId: projectId,
          isRead: false, createdAt: FieldValue.serverTimestamp(),
        })
      } catch (err: any) {
        if (err?.code !== 6) errors.push(`notify ${uid}: ${err?.message || 'unknown error'}`)
        continue
      }
      notified++

      const payload = JSON.stringify({ title: heading, body, url: `/projects/${projectId}`, tag: `delivery-${delivery.id}` })
      for (const subDoc of subs) {
        const sub = subDoc.data() as { uid: string; endpoint: string; keys: { p256dh: string; auth: string } }
        if (sub.uid !== uid) continue
        try {
          await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload)
          sent++
        } catch (err: any) {
          if (err?.statusCode === 404 || err?.statusCode === 410) await subDoc.ref.delete()
          else errors.push(`push ${subDoc.id}: ${err?.message || 'unknown error'}`)
        }
      }
    }
  }

  return res.status(200).json({ due: due.length, notified, sent, pushError, errors })
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const action = req.query.action
  switch (action) {
    case 'call': return handleCall(req, res)
    case 'status': return handleStatus(req, res)
    case 'webhook': return handleWebhook(req, res)
    case 'daily-calls': return handleDailyCalls(req, res)
    case 'callback-cron': return handleCallbackCron(req, res)
    case 'delete-call': return handleDeleteCall(req, res)
    case 'translate-transcript': return handleTranslateTranscript(req, res)
    case 'push-follow-ups': return handlePushFollowUps(req, res)
    case 'delivery-reminders': return handleDeliveryReminders(req, res)
    case 'check-stale-locations': return handleCheckStaleLocations(req, res)
    case 'backfill-flagged-negative': return handleBackfillFlaggedNegative(req, res)
    case 'debug-voice-status': return handleDebugVoiceStatus(req, res)
    default: return res.status(404).json({ error: 'unknown action' })
  }
}
