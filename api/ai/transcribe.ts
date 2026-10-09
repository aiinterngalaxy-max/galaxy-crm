/**
 * Speech to text for call recordings (lead follow-ups).
 *
 * The browser uploads the recording to Cloudinary (it is far bigger than the 4.5 MB a Vercel function accepts as a request
 * body) and sends this route only the recording's URL. The route fetches the audio itself, squeezes it to a small mono mp3
 * through Cloudinary where it can (a 30-minute phone call is ~15 MB as 32 kbps mp3, under Groq's 25 MB file limit), and
 * sends it to Groq's Whisper. The Groq key stays on the server, like every other AI call in the app (see api/ai/chat.ts).
 *
 * Self-contained: each file under api/ is bundled as its own function, and importing another api/*.ts file broke deploys.
 *
 * Only signed-in CRM users may call it, and only for audio that sits in this app's own Cloudinary account.
 */

interface Req { method?: string; body?: unknown }
interface Res { status: (n: number) => Res; json: (b: unknown) => void }

const CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || 'tjez7kaf'
const GROQ_MAX_BYTES = 24 * 1024 * 1024
const STT_MODEL = process.env.GROQ_STT_MODEL || 'whisper-large-v3'
const STT_TIMEOUT_MS = 50_000

async function verifyFirebaseUser(idToken: string): Promise<boolean> {
  // the web API key is public by design (it ships in the app); it is only used to ask Google whether the token is valid
  const apiKey = process.env.FIREBASE_API_KEY || 'AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU'
  try {
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    })
    if (!r.ok) return false
    const user = (await r.json())?.users?.[0]
    return Boolean(user && user.disabled !== true)
  } catch {
    return false
  }
}

/** The recording as a small mono mp3 when Cloudinary can make one, else the file as uploaded. */
async function fetchAudio(url: string): Promise<{ blob: Blob; name: string } | { error: string; status: number }> {
  const small = url.replace('/video/upload/', '/video/upload/f_mp3,br_32k/').replace(/\.[a-z0-9]{2,5}(\?.*)?$/i, '.mp3')
  for (const candidate of small !== url ? [small, url] : [url]) {
    try {
      const r = await fetch(candidate)
      if (!r.ok) continue
      const len = Number(r.headers.get('content-length') || 0)
      if (len > GROQ_MAX_BYTES) continue
      const blob = await r.blob()
      if (blob.size > GROQ_MAX_BYTES) continue
      return { blob, name: candidate === small ? 'recording.mp3' : (new URL(url).pathname.split('/').pop() || 'recording.mp3') }
    } catch { /* try the next candidate */ }
  }
  return { error: 'This recording is too long or too large to convert to text in one go (limit about 24 MB after compression). Upload a shorter recording.', status: 413 }
}

export default async function handler(req: Req, res: Res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return }
  const body = (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body ?? {}) as { idToken?: string; audioUrl?: string }
  if (!body.idToken || !(await verifyFirebaseUser(body.idToken))) { res.status(403).json({ error: 'not signed in' }); return }

  let audioUrl: URL
  try { audioUrl = new URL(String(body.audioUrl || '')) } catch { res.status(400).json({ error: 'bad audio link' }); return }
  if (audioUrl.hostname !== 'res.cloudinary.com' || !audioUrl.pathname.startsWith(`/${CLOUD_NAME}/`)) {
    res.status(400).json({ error: 'the recording must be one uploaded through the CRM' }); return
  }

  const groqKey = process.env.GROQ_API_KEY || process.env.VITE_GROQ_API_KEY
  if (!groqKey) { res.status(500).json({ error: 'No Groq key on the server. Add GROQ_API_KEY in Vercel → Settings → Environment Variables.' }); return }

  const audio = await fetchAudio(audioUrl.toString())
  if ('error' in audio) { res.status(audio.status).json({ error: audio.error }); return }

  const form = new FormData()
  form.append('file', audio.blob, audio.name)
  form.append('model', STT_MODEL)
  form.append('response_format', 'json')
  form.append('temperature', '0')
  // Names the team actually says on calls, so Whisper spells them right
  form.append('prompt', 'Galaxy Home Automation, Vitrum, Elysia, smart home, automation, floor plan, quotation, demo, site visit, follow-up.')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), STT_TIMEOUT_MS)
  try {
    const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST', headers: { Authorization: `Bearer ${groqKey}` }, body: form, signal: controller.signal,
    })
    if (!r.ok) {
      const detail = (await r.text()).slice(0, 300)
      res.status(r.status === 429 ? 429 : 502).json({ error: r.status === 429 ? 'The speech-to-text service is busy right now. Try again in a minute.' : `Speech-to-text failed (${r.status}). ${detail}` })
      return
    }
    const data = await r.json()
    res.status(200).json({ text: String(data?.text ?? '').trim() })
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'AbortError'
    res.status(timedOut ? 504 : 502).json({ error: timedOut ? 'Converting the recording took too long. Try a shorter recording.' : 'Could not reach the speech-to-text service.' })
  } finally {
    clearTimeout(timer)
  }
}
