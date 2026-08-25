// @ts-nocheck
/**
 * Content Studio database access.
 *
 * This file used to build a libsql client in the BROWSER from
 * `import.meta.env.VITE_TURSO_DATABASE_URL` and `VITE_TURSO_AUTH_TOKEN`. Vite
 * inlines every VITE_-prefixed value as a literal string into the shipped JS
 * bundle, so the Turso URL and auth token were downloadable by anyone who opened
 * the deployed app and read `/assets/index-*.js`. That was confirmed against the
 * live production bundle, not inferred.
 *
 * It now goes through `api/turso/query.ts`, which holds the credentials
 * server-side, requires a valid Firebase ID token, and refuses any statement that
 * touches a table outside `cmo_*`. Same pattern `api/ai/chat.ts` already uses for
 * the Groq key.
 *
 * The exported surface (`all` / `one` / `run` / `batch` / `resetClient`) is
 * deliberately unchanged, so `queries.ts` and `integrations/` need no edits.
 *
 * ROTATE THE OLD TOKEN. Moving the code server-side does not un-publish a
 * credential that has already shipped in a public bundle.
 */

type InValue = unknown

interface ResultLike {
  rows: unknown[]
  rowsAffected: number
  /** Sent as a string because it is a BigInt server-side and BigInt is not JSON. */
  lastInsertRowid: string | null
}

/**
 * Content Studio is reachable whenever the app is served — the credentials live
 * on the server now, so the browser cannot know whether Turso is configured until
 * it asks. A failed call surfaces the server's message rather than a guess.
 */
export const isTursoConfigured = true

async function idToken(): Promise<string> {
  // Imported lazily so this module stays usable in tests that mock it wholesale.
  const { auth } = await import('../firebase')
  const user = auth.currentUser
  if (!user) throw new Error('You are signed out. Sign in again to load Content Studio.')
  return user.getIdToken()
}

async function post(statements: { sql: string; args?: InValue[] }[], mode: 'read' | 'write'): Promise<ResultLike[]> {
  const res = await fetch('/api/turso/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: await idToken(), statements, mode }),
  })

  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    // Surfaced, never swallowed: a permission or config failure that renders as an
    // empty screen is indistinguishable from genuinely having no data.
    throw new Error(data?.error || `Database request failed (${res.status})`)
  }
  return (data?.results ?? []) as ResultLike[]
}

export async function all<T = any>(sql: string, args: InValue[] = []): Promise<T[]> {
  const [rs] = await post([{ sql, args }], 'read')
  return (rs?.rows ?? []) as unknown as T[]
}

export async function one<T = any>(sql: string, args: InValue[] = []): Promise<T | null> {
  const rows = await all<T>(sql, args)
  return rows.length ? rows[0] : null
}

export async function run(sql: string, args: InValue[] = []): Promise<ResultLike> {
  const [rs] = await post([{ sql, args }], 'write')
  return rs
}

export async function batch(statements: { sql: string; args?: InValue[] }[]): Promise<ResultLike[]> {
  if (!statements.length) return []
  return post(statements, 'write')
}

/**
 * Kept for API compatibility. There is no longer a client-side connection to
 * reset — each call is a stateless request — but `queries.ts` calls this after a
 * settings change and removing it would be a breaking change for no gain.
 */
export function resetClient(): void {
  /* no client-side connection to close */
}
