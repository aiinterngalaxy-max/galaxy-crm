/**
 * The app's one shared AI helper — document extraction, the CRM chatbot,
 * the JD Wizard, and the resume scorer all call this.
 *
 * This used to call Groq directly from the browser with a VITE_-prefixed
 * env var. Any Vite env var with that prefix gets inlined as a literal
 * string into the shipped JS bundle — meaning the API key was sitting in
 * plain text in every visitor's browser, readable by anyone who opened
 * dev tools or fetched the bundle. It now goes through api/ai/chat.ts,
 * which holds the real key server-side, same pattern already used by
 * Content Studio's AI features.
 */
// api/ai/chat.ts itself now times out any single upstream call well under
// its own 60s maxDuration (see that file's UPSTREAM_TIMEOUT_MS) so it
// should never legitimately take the full 60s to answer — but this fetch
// had no timeout of its own at all, meaning a genuinely stuck connection
// between the browser and Vercel (not the same failure the server-side fix
// targets) would hang here indefinitely with no feedback. 65s — a little
// past the server's own budget — so a real, still-in-flight response is
// never cut off early, only a connection that's actually gone dead.
const REQUEST_TIMEOUT_MS = 65000

export async function callClaude(
  userPrompt: string,
  systemPrompt?: string,
  maxTokens = 2048,
  temperature?: number
): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch('/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: userPrompt, systemPrompt, maxTokens, temperature }),
      signal: controller.signal,
    })
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('The AI service is taking too long to respond — please try again in a moment.')
    }
    throw err
  } finally {
    clearTimeout(timer)
  }

  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.error || `AI request failed (${res.status})`)
  return String(data?.content ?? '')
}
