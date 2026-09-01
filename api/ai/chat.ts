/**
 * Server-side proxy for the app's one shared AI helper (src/lib/ai.ts,
 * `callClaude`) — used by document extraction, the CRM chatbot, the JD
 * Wizard, and the resume scorer.
 *
 * Before this route existed, callClaude called Groq directly from the
 * browser using VITE_GROQ_API_KEY — a Vite env var with that prefix gets
 * inlined as a literal string into the shipped JS bundle, which means the
 * key was sitting in plain text in every visitor's browser, readable by
 * anyone who opened dev tools or fetched the bundle directly. That's the
 * same reason api/content-studio/creative.ts already keeps its Groq key
 * server-side; this route brings the rest of the app's AI calls in line
 * with that pattern instead of leaving a second, insecure path around.
 *
 * Self-contained rather than importing from another api/*.ts file — see
 * api/content-studio/video-plan.ts's history for why: each file under
 * api/ is bundled as its own Vercel function, and one importing another
 * broke the function outright instead of just duplicating a few lines.
 */

function groqKey(): string {
  const key = process.env.GROQ_API_KEY || process.env.VITE_GROQ_API_KEY
  if (!key) throw new Error('No Groq key on the server. Add GROQ_API_KEY in Vercel → Settings → Environment Variables.')
  return key
}

/**
 * Groq's token-per-minute cap is tracked PER MODEL, not pooled across the
 * account — a 429 on the primary model means only that model's own
 * allowance is spent, not that the key itself is out of headroom. Falling
 * back to a second model on a 429 (same pattern as
 * api/content-studio/creative.ts's TEXT_MODEL_CHAIN) means a caller almost
 * never actually sees the rate-limit error the primary model hit; it just
 * transparently gets an answer from the fallback instead.
 *
 * Checked live on the account's own Groq dashboard during a sustained outage:
 * 120b's request graph was pinned near/over its rate limit while 20b's own
 * graph showed real headroom underneath its limit. Every failing request was
 * wasting its first attempt on 120b before ever reaching 20b — put 20b first
 * so every request gets its best shot immediately instead of paying for a
 * near-certain failure before the fallback even runs.
 */
const MODEL_CHAIN = [process.env.GROQ_TEXT_MODEL || 'openai/gpt-oss-20b', 'openai/gpt-oss-120b'].filter(
  (m, i, arr) => arr.indexOf(m) === i,
)

class GroqError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/**
 * Neither the Groq fetch nor the Qwen fetch below carried any timeout at
 * all — a hung upstream connection (Groq's own infra having a bad moment,
 * or the Qwen tunnel going stale) just sat there until Vercel's platform
 * itself killed the function at its 60s maxDuration, which the caller sees
 * as a bare 504 with no JSON body at all (isRateLimited/the 503 handling
 * below never even runs — the function never got a chance to respond).
 * Confirmed live: a document extraction that should complete in well under
 * a minute instead showed a run of repeated 504s in the browser console,
 * with most of the document's chunks never producing a single item.
 *
 * A per-request timeout well under maxDuration turns that silent full-60s
 * hang into a fast, clean failure this file's own retry/fallback logic can
 * actually act on — a request stuck past 20s is treated the same as a
 * definite failure, leaving real time inside the 60s budget for the
 * fallback model and/or Qwen to still get their own shot (see
 * callGroqWithFallback below, which now treats a timeout as fallback-
 * worthy the same way a 429 already is, since a hang on ONE model says
 * nothing about whether a different model or the Qwen tunnel would also
 * hang).
 */
const UPSTREAM_TIMEOUT_MS = 20000
async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new TimeoutError(`Upstream request timed out after ${UPSTREAM_TIMEOUT_MS / 1000}s`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

class TimeoutError extends Error {}

/**
 * Groq reports SOME TPM-limit rejections as 413 ("request too large"),
 * not 429, even though the underlying cause is the same per-minute quota
 * (its body still carries `"code":"rate_limit_exceeded"`) — a large system
 * prompt (like Content Studio's AI-edit vocabulary) pushed one request's
 * token count just over a small model's per-minute cap. Treat that the
 * same as a 429: fall back rather than surface Groq's raw JSON body.
 */
function isRateLimited(err: unknown): boolean {
  if (!(err instanceof GroqError)) return false
  if (err.status === 429) return true
  return err.status === 413 && err.message.includes('rate_limit_exceeded')
}

/**
 * Both models in MODEL_CHAIN (openai/gpt-oss-20b and -120b) are REASONING
 * models — Groq's API spends part of `max_tokens` on an invisible internal
 * "thinking" pass before the model ever writes the answer that ends up in
 * `message.content`. Confirmed directly against the live endpoint: the
 * identical trivial prompt ('Return this JSON: {"a":1}') returns a real
 * answer at max_tokens 100 and comes back with `content: ""` at max_tokens
 * 50 — every single time, not intermittently. A caller with a longer,
 * more demanding prompt (exactly what quotation extraction sends — a big
 * source text plus many rules asking the model to "think carefully" and
 * "re-scan") pushes the model to reason MORE before answering, which can
 * exhaust even a few-thousand-token budget on invisible reasoning alone,
 * leaving nothing for the visible JSON — a "successful" 200 response that
 * is nonetheless empty, silently.
 * `reasoning_effort: 'low'` tells the model to spend as little of its
 * budget as possible on that invisible pass — this task (extracting data
 * against an already-explicit, deterministic rule set) doesn't benefit
 * from deep chain-of-thought the way an open-ended reasoning problem would,
 * so there's no real accuracy cost to turning it down, only wasted tokens
 * saved.
 */
async function callGroq(
  model: string,
  messages: Array<{ role: string; content: string }>,
  maxTokens: number,
  temperature: number,
): Promise<string> {
  const res = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${groqKey()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature, reasoning_effort: 'low' }),
  })
  if (!res.ok) throw new GroqError(res.status, `Groq ${res.status}: ${(await res.text()).slice(0, 500)}`)
  const data = await res.json()
  return String(data?.choices?.[0]?.message?.content ?? '')
}

/**
 * Tries every model in MODEL_CHAIN in order, moving to the next ONLY on a
 * 429 — any other failure (bad request, network error) surfaces right away,
 * since trying more models won't fix a malformed prompt. This used to do a
 * second full pass over the chain after a 1.5s sleep if every model was
 * rate-limited — reasonable for a brief blip, but live testing during a
 * sustained account-wide quota exhaustion showed that extra pass never once
 * recovered, it just added a flat 1.5s+ of latency to EVERY failing request,
 * which compounds fast across the many sequential calls a large PDF
 * extraction makes. One pass through the chain is what's left: enough to
 * still benefit from a model with genuinely separate headroom, without
 * paying for a repeat that's proven not to help.
 */
/**
 * Last-resort fallback when every Groq model in the chain is rate-limited:
 * a locally-hosted Qwen3:8b, reachable only through a Cloudflare tunnel +
 * shared-secret proxy sitting in front of it (Ollama itself has no auth).
 * Deliberately tried AFTER Groq, never instead of it — Groq is the stronger
 * model when it has headroom, this is only here for the times it doesn't.
 *
 * Briefly tried FIRST instead (2026-09-01), to avoid depending on Groq's
 * rate limit — reverted the same day once confirmed live that the Qwen
 * tunnel/PC was actually offline at the time: every single AI call was
 * paying this function's own ~20s timeout before ever reaching Groq (which
 * was still the one actually answering every request), turning ordinary
 * extraction into a multi-minute wait for no benefit. Groq-first avoids
 * that tax whenever Qwen isn't reachable, which is the common case unless
 * that specific PC is confirmed on. Both env vars are required; if either
 * is unset (or the proxy/tunnel/PC is simply offline), this throws and the
 * caller falls back to surfacing the original Groq rate-limit error instead
 * of a confusing new one.
 */
async function callQwenFallback(
  messages: Array<{ role: string; content: string }>,
  maxTokens: number,
  temperature: number,
): Promise<string> {
  const tunnelUrl = process.env.QWEN_TUNNEL_URL
  const secret = process.env.QWEN_PROXY_SECRET
  if (!tunnelUrl || !secret) throw new Error('Qwen fallback not configured')

  // Ollama's /api/generate takes one flat prompt, not a messages array — fold the
  // conversation into a plain transcript, matching the standard flatten-to-prompt
  // approach for adapting a chat-shaped input to a completion-shaped endpoint.
  const prompt = messages
    .map(m => (m.role === 'system' ? m.content : `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`))
    .join('\n\n')

  const res = await fetchWithTimeout(tunnelUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen3:8b',
      prompt,
      stream: false,
      think: false,
      options: { temperature, num_predict: maxTokens },
    }),
  })
  if (!res.ok) throw new Error(`Qwen fallback HTTP ${res.status}`)
  const data = await res.json()
  return String(data?.response ?? '')
}

// A timeout on ONE model says nothing about whether a different model, or
// the separate Qwen tunnel, would also hang — treated the same as a 429 for
// fallback purposes (try the next thing in the chain) rather than aborting
// the whole request the instant one upstream call is slow. Previously a
// timeout wasn't isRateLimited, so it threw immediately here without ever
// giving the fallback model or Qwen a chance — exactly the gap that turned
// a single slow Groq response into a total loss for that chunk instead of
// a quiet recovery through the fallback chain.
function isFallbackWorthy(err: unknown): boolean {
  return isRateLimited(err) || err instanceof TimeoutError
}

async function callGroqWithFallback(
  messages: Array<{ role: string; content: string }>,
  maxTokens: number,
  temperature: number,
): Promise<string> {
  let lastErr: unknown
  for (const model of MODEL_CHAIN) {
    try {
      return await callGroq(model, messages, maxTokens, temperature)
    } catch (err) {
      lastErr = err
      if (isFallbackWorthy(err)) continue
      throw err
    }
  }
  if (isFallbackWorthy(lastErr)) {
    try {
      return await callQwenFallback(messages, maxTokens, temperature)
    } catch (qwenErr) {
      // Qwen not configured/reachable — fall through to the original Groq error below,
      // which already has the right rate-limited handling (503 + Groq's own retry-after).
      // Logged (not silently swallowed) so a real outage here is diagnosable instead of
      // looking identical to "Groq rate-limited, no fallback configured."
      console.error('Qwen fallback failed:', qwenErr instanceof Error ? qwenErr.message : qwenErr)
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('The AI service is busy right now — please try again in a moment.')
}

interface Req { method?: string; body?: unknown }
interface Res {
  status: (code: number) => Res
  json: (body: unknown) => void
}

export default async function handler(req: Req, res: Res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return }

  const body = (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body ?? {}) as {
    prompt?: string
    systemPrompt?: string
    // Full conversation history (chatbot use case) — takes priority over
    // prompt/systemPrompt when given, since it already includes the system role.
    messages?: Array<{ role: string; content: string }>
    maxTokens?: number
    temperature?: number
  }

  let messages: Array<{ role: string; content: string }>
  if (Array.isArray(body.messages) && body.messages.length) {
    messages = body.messages
  } else {
    const prompt = String(body.prompt || '').trim()
    if (!prompt) { res.status(400).json({ error: 'Missing prompt' }); return }
    messages = [
      ...(body.systemPrompt ? [{ role: 'system', content: body.systemPrompt }] : []),
      { role: 'user', content: prompt },
    ]
  }

  try {
    const maxTokens = Math.min(Math.max(Number(body.maxTokens) || 2048, 1), 8000)
    const temperature = typeof body.temperature === 'number' ? body.temperature : 0.7
    const content = await callGroqWithFallback(messages, maxTokens, temperature)
    res.status(200).json({ content })
  } catch (err) {
    // A rate limit that survives the model fallback AND the retry pass is
    // still reported — but as a short, plain message, never the raw Groq
    // JSON body (token counts, org ids, upgrade links) a caller has no use
    // for and that reads as a broken/scary error rather than "try again".
    //
    // Groq's own rate-limit error body states the exact wait ("...Please try
    // again in 12.34s...") — that's the real, authoritative answer to "when
    // will this work again," and better than telling the caller to guess or
    // check a dashboard themselves. Surfaced here instead of discarded; the
    // generic message is still the fallback if that pattern isn't present.
    if (isRateLimited(err)) {
      const raw = err instanceof Error ? err.message : ''
      const retryMatch = raw.match(/try again in ([\d.]+m?s)/i)
      res.status(503).json({
        error: retryMatch
          ? `The AI service is rate-limited — Groq says try again in ${retryMatch[1]}.`
          : 'The AI service is busy right now — please try again in a moment.',
      })
      return
    }
    // Reached only when EVERY model in the chain plus Qwen has now timed
    // out (see isFallbackWorthy above) — still a clean, fast 503 the
    // caller's own retry logic can act on, instead of either Vercel's own
    // opaque platform-level 504 (which this per-request timeout exists to
    // avoid ever reaching) or a raw TimeoutError message that reads like a
    // bug report rather than "the AI service had a slow moment."
    if (err instanceof TimeoutError) {
      res.status(503).json({ error: 'The AI service is taking too long to respond — please try again in a moment.' })
      return
    }
    res.status(err instanceof GroqError ? 502 : 500).json({ error: err instanceof Error ? err.message : String(err) })
  }
}
