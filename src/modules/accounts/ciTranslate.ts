import { callClaude } from '../../lib/ai'

/**
 * English for invoice lines written in Chinese. Only lines that contain Chinese are sent, and only their
 * product text: never quantities, prices or addresses. The supplier's own text is never replaced; the
 * English is a hint shown under it.
 */

export const hasChinese = (s: string) => /[㐀-䶿一-鿿豈-﫿]/.test(s)

/** Tokens that look like model codes or sizes (they contain a digit), e.g. GD-WB11, 86, 2M+2M. */
const codeTokens = (s: string) => (s.match(/[A-Za-z0-9][A-Za-z0-9._/+-]*/g) ?? []).filter(t => /\d/.test(t))

/** A translation is only kept when every model code in the original is still in it. */
export const keepsCodes = (original: string, english: string) => {
  const low = english.toLowerCase()
  return codeTokens(original).every(t => low.includes(t.toLowerCase()))
}

export interface TranslateItem { id: string; text: string }

type Ask = (prompt: string, system?: string, maxTokens?: number, temperature?: number) => Promise<string>

const CHUNK = 25

const SYSTEM =
  'You translate product descriptions from a supplier invoice into English. Keep model codes, numbers, sizes and ' +
  'brand names exactly as written. Translate only; do not add or remove anything. Return ONLY a JSON array.'

function parseReply(raw: string): { id: string; en: string }[] {
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  try {
    const arr: unknown = JSON.parse(raw.slice(start, end + 1))
    if (!Array.isArray(arr)) return []
    return arr.flatMap(x => {
      const o = x as { id?: unknown; en?: unknown }
      return typeof o?.id === 'string' && typeof o?.en === 'string' ? [{ id: o.id, en: o.en.trim() }] : []
    })
  } catch {
    return []
  }
}

/**
 * Translates the lines that contain Chinese. `found` holds only translations that passed the checks (the
 * model codes survived, and no Chinese is left); a line without one keeps just the supplier's text.
 * `error` is set when a call failed, so the screen can say so instead of looking like nothing happened.
 */
export async function translateToEnglish(
  items: TranslateItem[],
  ask: Ask = callClaude,
): Promise<{ found: Record<string, string>; error?: string }> {
  const todo = items.filter(i => hasChinese(i.text))
  const found: Record<string, string> = {}
  let error: string | undefined
  for (let i = 0; i < todo.length; i += CHUNK) {
    const chunk = todo.slice(i, i + CHUNK)
    const prompt =
      `Translate the "text" of each item into English.\n` +
      `Return a JSON array like [{"id":"...","en":"..."}] with one entry per item, using the same ids.\n\n` +
      JSON.stringify(chunk.map(c => ({ id: c.id, text: c.text })))
    try {
      const reply = parseReply(await ask(prompt, SYSTEM, 2000, 0))
      for (const r of reply) {
        const src = chunk.find(c => c.id === r.id)
        if (!src || !r.en || hasChinese(r.en) || !keepsCodes(src.text, r.en)) continue
        found[r.id] = r.en
      }
    } catch (err) {
      error = err instanceof Error ? err.message : 'The AI service could not be reached.'
    }
  }
  return { found, error }
}
