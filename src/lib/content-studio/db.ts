// @ts-nocheck
import { createClient, type Client as LibsqlClient, type InValue } from '@libsql/client/web'
import { missingEnvMessage, viteEnv } from '@/lib/env'

let _client: LibsqlClient | undefined

function buildUrl(raw: string): string {
  return raw.startsWith('libsql://') ? raw.replace('libsql://', 'https://') : raw
}

/**
 * Read through `viteEnv`, not `import.meta.env` directly: a Vercel Sensitive
 * variable arrives as the non-empty string "[SENSITIVE]", which passes a bare
 * truthiness check and then fails deep inside libsql as a URL parse error.
 * See src/lib/env.ts.
 */
export const isTursoConfigured = !!viteEnv('VITE_TURSO_DATABASE_URL')

export function db(): LibsqlClient {
  if (_client) return _client
  const url = viteEnv('VITE_TURSO_DATABASE_URL')
  const authToken = viteEnv('VITE_TURSO_AUTH_TOKEN')
  if (!url) {
    throw new Error(missingEnvMessage('VITE_TURSO_DATABASE_URL', 'VITE_TURSO_AUTH_TOKEN'))
  }
  _client = createClient({ url: buildUrl(url), authToken })
  return _client
}

export async function all<T = any>(sql: string, args: InValue[] = []): Promise<T[]> {
  const rs = await db().execute({ sql, args })
  return rs.rows as unknown as T[]
}

export async function one<T = any>(sql: string, args: InValue[] = []): Promise<T | null> {
  const rows = await all<T>(sql, args)
  return rows.length ? rows[0] : null
}

export async function run(sql: string, args: InValue[] = []) {
  return db().execute({ sql, args })
}

export async function batch(statements: { sql: string; args?: InValue[] }[]) {
  return db().batch(
    statements.map((s) => ({ sql: s.sql, args: s.args ?? [] })),
    'write',
  )
}

export function resetClient() {
  try {
    _client?.close()
  } catch {
    // ignore
  }
  _client = undefined
}
