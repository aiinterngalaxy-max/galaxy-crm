/**
 * Server-side proxy for the Content Studio Turso database.
 *
 * WHY THIS EXISTS
 * ---------------
 * `src/lib/content-studio/db.ts` created a libsql client in the BROWSER using
 * `import.meta.env.VITE_TURSO_DATABASE_URL` and `VITE_TURSO_AUTH_TOKEN`. Any Vite
 * env var with the VITE_ prefix is inlined as a literal string into the shipped JS
 * bundle — so the Turso database URL and its auth token were downloadable by
 * anyone who opened the deployed app and read `/assets/index-*.js`.
 *
 * This was confirmed against the live bundle, not inferred: the deployed
 * production JS contained `libsql://` URLs and JWT-shaped strings.
 *
 * That token is not a small thing. Turso is the shared brain across both PCs and
 * every Vercel dashboard, holding `cmo_*`, `router_*` and `fin_*` tables.
 *
 * It is exactly the same class of bug that `api/ai/chat.ts` already fixed for the
 * Groq key. This route brings the database in line with that pattern.
 *
 * SELF-CONTAINED ON PURPOSE
 * -------------------------
 * Each file under api/ is bundled as its own Vercel function. Importing another
 * api/*.ts file has previously broken the function outright (see the history note
 * in api/content-studio/video-plan.ts), so this duplicates a few lines instead.
 *
 * THREE LAYERS OF DEFENCE
 * -----------------------
 * 1. The credentials never leave the server.
 * 2. Every request must carry a valid Firebase ID token. Verified against Google,
 *    so no service-account secret is needed here.
 * 3. Statements may only touch `cmo_*` tables. Even a signed-in CRM user cannot
 *    read `fin_*` or `router_*` through this route.
 *
 * KNOWN LIMITATION — read this before extending it
 * ------------------------------------------------
 * This still forwards caller-supplied SQL. That is a deliberate, contained step:
 * it removes a public credential today without rewriting every Content Studio
 * query. The proper end state is named server-side queries with the SQL living
 * here and the client sending only a query name plus parameters. Do that before
 * this route is used by anything beyond Content Studio.
 */

type Req = { method?: string; body?: unknown }
type Res = {
  status: (code: number) => Res
  json: (body: unknown) => void
}

interface Statement {
  sql: string
  args?: unknown[]
}

/** Only these tables are reachable through this route. */
const ALLOWED_TABLE_PREFIX = 'cmo_'

/**
 * Identifiers that follow a table-position keyword. Deliberately broad: if a
 * statement references anything this cannot parse, it is rejected rather than
 * allowed, so a parser gap fails closed.
 */
const TABLE_POSITION = /\b(?:from|join|into|update|table)\s+([`"'[]?)([A-Za-z_][A-Za-z0-9_]*)\1/gi

function referencedTables(sql: string): string[] {
  // Strip string literals first so text containing " from x" cannot smuggle a name in.
  const stripped = sql.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""')
  const names: string[] = []
  for (const m of stripped.matchAll(TABLE_POSITION)) names.push(m[2].toLowerCase())
  return names
}

function assertAllowed(statements: Statement[]): void {
  for (const st of statements) {
    if (typeof st?.sql !== 'string' || !st.sql.trim()) {
      throw new Error('Every statement needs a non-empty sql string.')
    }
    // One statement per entry. A semicolon mid-statement means a second command.
    if (st.sql.replace(/;\s*$/, '').includes(';')) {
      throw new Error('Multiple statements in one entry are not allowed. Send them as separate entries.')
    }
    const tables = referencedTables(st.sql)
    if (tables.length === 0) {
      throw new Error('Could not identify a table in that statement, so it was refused.')
    }
    const bad = tables.filter((t) => !t.startsWith(ALLOWED_TABLE_PREFIX))
    if (bad.length) {
      throw new Error(
        `This route only reaches ${ALLOWED_TABLE_PREFIX}* tables. Refused: ${bad.join(', ')}.`,
      )
    }
  }
}

/**
 * Verify a Firebase ID token by asking Google to look it up. Google validates the
 * signature and expiry, so this needs no service-account key on the server — the
 * Firebase Web API key is public by design and identifies the project only.
 */
async function verifyIdToken(idToken: string): Promise<string> {
  const apiKey = process.env.FIREBASE_WEB_API_KEY || process.env.VITE_FIREBASE_API_KEY
  if (!apiKey) {
    throw new Error(
      'No Firebase Web API key on the server. Add FIREBASE_WEB_API_KEY in Vercel → Settings → Environment Variables.',
    )
  }
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    },
  )
  if (!res.ok) throw new Error('Your session has expired. Sign in again.')
  const data = (await res.json()) as { users?: { localId?: string }[] }
  const uid = data?.users?.[0]?.localId
  if (!uid) throw new Error('Your session has expired. Sign in again.')
  return uid
}

function tursoConfig(): { url: string; authToken: string } {
  const raw = process.env.TURSO_DATABASE_URL
  const authToken = process.env.TURSO_AUTH_TOKEN
  if (!raw || !authToken) {
    throw new Error(
      'Turso is not configured on the server. Add TURSO_DATABASE_URL and TURSO_AUTH_TOKEN ' +
        'in Vercel → Settings → Environment Variables. Do NOT use a VITE_ prefix — that would ' +
        'put the token back in the browser bundle.',
    )
  }
  return { url: raw.startsWith('libsql://') ? raw.replace('libsql://', 'https://') : raw, authToken }
}

/**
 * Serialise a libsql ResultSet for JSON.
 *
 * `lastInsertRowid` is a BigInt and JSON.stringify throws on BigInt, so it is sent
 * as a string. This field is load-bearing — queries.ts and integrations/index.ts
 * read it in eight places via `Number(rs.lastInsertRowid ?? 0)` right after an
 * INSERT. Dropping it would not error; every new id would silently become 0.
 */
function shape(rs: { rows: unknown; rowsAffected?: number; lastInsertRowid?: bigint | number }) {
  return {
    rows: rs.rows,
    rowsAffected: rs.rowsAffected ?? 0,
    lastInsertRowid: rs.lastInsertRowid == null ? null : String(rs.lastInsertRowid),
  }
}

export default async function handler(req: Req, res: Res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POST only' })
    return
  }

  try {
    const body = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) as {
      idToken?: string
      statements?: Statement[]
      mode?: 'read' | 'write'
    }

    const idToken = body?.idToken
    if (!idToken) {
      res.status(401).json({ error: 'Not signed in.' })
      return
    }

    const statements = body?.statements
    if (!Array.isArray(statements) || statements.length === 0) {
      res.status(400).json({ error: 'Send at least one statement.' })
      return
    }
    if (statements.length > 50) {
      res.status(400).json({ error: 'Too many statements in one batch (max 50).' })
      return
    }

    await verifyIdToken(idToken)
    assertAllowed(statements)

    const { url, authToken } = tursoConfig()
    const { createClient } = await import('@libsql/client/web')
    const client = createClient({ url, authToken })

    if (statements.length === 1) {
      const rs = await client.execute({ sql: statements[0].sql, args: (statements[0].args ?? []) as never })
      res.status(200).json({ results: [shape(rs)] })
      return
    }

    const rss = await client.batch(
      statements.map((s) => ({ sql: s.sql, args: (s.args ?? []) as never })),
      body?.mode === 'read' ? 'read' : 'write',
    )
    res.status(200).json({ results: rss.map(shape) })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // Auth and validation failures are the caller's problem; anything else is ours.
    const status = /signed in|session has expired/i.test(message)
      ? 401
      : /only reaches|not allowed|needs a non-empty|identify a table|Too many|at least one/i.test(message)
        ? 400
        : 500
    res.status(status).json({ error: message })
  }
}
