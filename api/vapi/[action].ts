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
import { getFirestore, FieldValue } from 'firebase-admin/firestore'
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
  }
}

async function queueGalaxyCall(
  db: FirebaseFirestore.Firestore,
  job: { employeeId: string; employeeName: string; phoneNumber: string; source: 'manual' | 'daily' | 'location-reminder' },
): Promise<string> {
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
  // "Call Now" always sends the normal conversational report call; the
  // Employees page's "Test location reminder" button sends this instead to
  // place the same one-way "please turn your location back on" call the
  // stale-location cron queues automatically, on demand for QA.
  const source: 'manual' | 'location-reminder' = rawSource === 'location-reminder' ? 'location-reminder' : 'manual'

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
const NO_AUTO_CALL_NAMES = [/^lava+$/, /^tengen+$/]
function isAutoCallBlocked(emp: { name?: string; noAutoCalls?: boolean }): boolean {
  if (emp.noAutoCalls) return true
  const n = (emp.name || '').trim().toLowerCase()
  return NO_AUTO_CALL_NAMES.some(re => re.test(n))
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10)
}

async function handleDailyCalls(req: VercelRequest, res: VercelResponse) {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  // The daily site-report call happens ONLY at night, once, 9:30 PM IST — never in the morning or afternoon, whatever triggers
  // this (a late cron run, a manual hit). Vercel's daily cron can fire anywhere in its hour, hence the window to 10:45.
  const istNow = new Date(Date.now() + 330 * 60_000)
  const istMinutes = istNow.getUTCHours() * 60 + istNow.getUTCMinutes()
  if (istMinutes < 21 * 60 + 30 || istMinutes > 22 * 60 + 45) {
    return res.status(200).json({ skipped: true, reason: 'daily site-report calls only go out between 9:30 and 10:45 PM IST' })
  }

  const db = getAdminDb()
  const { provider } = await getVoiceAgentSettings(db)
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
    const emp = doc.data() as { name?: string; contact?: string; dailyCallDate?: string; dailyCallAttempts?: number; dailyCallAnswered?: boolean; noAutoCalls?: boolean }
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
    const alreadyAnswered = isNewDay ? false : Boolean(emp.dailyCallAnswered)

    if (alreadyAnswered) {
      results.push({ employeeId: doc.id, name, result: 'skipped-already-answered' })
      continue
    }
    // one site-report call per employee per day, at 9 PM
    if (attemptsSoFar >= 1) {
      results.push({ employeeId: doc.id, name, result: 'skipped-already-called-today' })
      continue
    }

    try {
      if (provider === 'galaxy') {
        await queueGalaxyCall(db, { employeeId: doc.id, employeeName: name, phoneNumber: phone, source: 'daily' })
      } else {
        await startVapiCall({ employeeId: doc.id, employeeName: name, phoneNumber: phone })
      }
      await doc.ref.set({ dailyCallDate: today, dailyCallAttempts: attemptsSoFar + 1 }, { merge: true })
      results.push({ employeeId: doc.id, name, result: 'call-triggered' })
    } catch (err: any) {
      results.push({ employeeId: doc.id, name, result: `error: ${err?.message || 'unknown'}` })
    }
  }

  return res.status(200).json({ date: today, provider, results })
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

// Location-reminder calls only go out Mon-Sat, 10am-7pm IST — nobody wants
// Karishma ringing them at night or on Sunday just because their phone's
// GPS glitched. Push notifications to managers aren't restricted, only the
// phone call. IST has no DST, so a fixed Asia/Kolkata read is exact.
function isWithinCallWindow(nowMs: number): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata', weekday: 'short', hour: 'numeric', hourCycle: 'h23',
  }).formatToParts(new Date(nowMs))
  const weekday = parts.find(p => p.type === 'weekday')?.value ?? ''
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? -1)
  if (weekday === 'Sun') return false
  return hour >= 10 && hour < 19
}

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
  // also block the per-employee location-reminder phone call, which is a
  // separate opt-in feature with no dependency on push subscribers.
  const subsSnap = await db.collection('pushSubscriptions').get()

  const employeesSnap = await db.collection('employees').get()
  // Each gets its own tag (location-{employeeId}) so the notification can be
  // individually replaced (renotify) while still stale, and individually
  // closed the moment they reconnect — instead of one combined notification
  // for everyone that can't distinguish "still down" from "back up".
  const newlyStale: { id: string; name: string; lastMs: number; contact?: string; locationReminderCall?: boolean }[] = []
  const callCandidates: { id: string; name: string; contact: string }[] = []
  const recovered: { id: string; name: string }[] = []
  const debugStatus: any[] = []
  const withinWindow = isWithinCallWindow(now)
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
          contact: emp.contact, locationReminderCall: emp.locationReminderCall,
        })
      } else if (isDebug) {
        debugStatus.push({ name: emp.name, ageMin, reason: 'stale but already alerted for this outage' })
      }

      // The call is tracked separately from the push alert above: outside
      // calling hours (Mon-Sat 10am-7pm IST) it's simply deferred, not
      // skipped for the whole outage — so someone who goes stale at 8pm
      // still gets called once 10am rolls around, as long as they're still
      // disconnected then. locationReminderCallSentAt only gets set once a
      // call is actually queued, never on a time-window skip.
      const alreadyCalled = emp.locationReminderCallSentAt && emp.locationReminderCallSentAt.toMillis() > lastMs
      if (emp.locationReminderCall && emp.contact && !alreadyCalled && !isAutoCallBlocked(emp)) {
        if (withinWindow) {
          callCandidates.push({ id: empDoc.id, name: emp.name || 'An employee', contact: emp.contact })
        } else if (isDebug) {
          debugStatus.push({ name: emp.name, ageMin, reason: 'stale, call due, but outside calling hours (Mon-Sat 10am-7pm IST) — deferred' })
        }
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

  // Opt-in, per employee (Employees page toggle) — trialling on one phone
  // before turning it on generally. Queues the same way Call Now/daily
  // calls do; the voice-server picks it up and plays a one-way reminder
  // (announcement.py), no report or conversation involved. One call per
  // outage — not one every 5-minute cron tick for as long as someone stays
  // disconnected — and only inside calling hours (see isWithinCallWindow).
  for (const emp of callCandidates) {
    try {
      await queueGalaxyCall(db, {
        employeeId: emp.id, employeeName: emp.name, phoneNumber: emp.contact, source: 'location-reminder',
      })
      await db.collection('employees').doc(emp.id).set({ locationReminderCallSentAt: FieldValue.serverTimestamp() }, { merge: true })
    } catch (err: any) {
      errors.push(`location-reminder call to ${emp.name}: ${err?.message || 'unknown error'}`)
    }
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
    },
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

// ── Dispatch ─────────────────────────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const action = req.query.action
  switch (action) {
    case 'call': return handleCall(req, res)
    case 'status': return handleStatus(req, res)
    case 'webhook': return handleWebhook(req, res)
    case 'daily-calls': return handleDailyCalls(req, res)
    case 'delete-call': return handleDeleteCall(req, res)
    case 'translate-transcript': return handleTranslateTranscript(req, res)
    case 'push-follow-ups': return handlePushFollowUps(req, res)
    case 'check-stale-locations': return handleCheckStaleLocations(req, res)
    case 'backfill-flagged-negative': return handleBackfillFlaggedNegative(req, res)
    case 'debug-voice-status': return handleDebugVoiceStatus(req, res)
    default: return res.status(404).json({ error: 'unknown action' })
  }
}
