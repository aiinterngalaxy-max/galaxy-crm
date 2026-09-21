import { SeedButton } from './SeedButton'
import { Page } from './ui'
import { SENSITIVE_PLACEHOLDER } from '@/lib/env'

/**
 * Two very different situations used to render identically here: a fresh
 * database that genuinely needs seeding, and a database we never reached at
 * all. The second one was being shown as "the cmo_* tables aren't initialised
 * yet" above a Seed button that could not possibly succeed — the real cause
 * (a misconfigured Turso URL) was demoted to a parenthetical "(db note: …)"
 * carrying libsql's raw `URL_INVALID` text.
 *
 * A connection failure is not a first run, so say so and drop the button.
 */
function isConnectionFailure(error: string): boolean {
  return (
    error.includes(SENSITIVE_PLACEHOLDER) ||
    error.includes('is not set') ||
    error.includes('URL_INVALID') ||
    error.includes('not in a valid format') ||
    error.includes('UNAUTHORIZED') ||
    error.includes('Failed to fetch')
  )
}

// Shown when the cmo_* tables are missing/empty (fresh database), or when the
// database could not be reached at all.
export function FirstRun({ error, onSeeded }: { error?: string; onSeeded?: () => void }) {
  const unreachable = !!error && isConnectionFailure(error)

  return (
    <Page>
      <div className="glass-card p-8 max-w-2xl mx-auto mt-10 text-center">
        <div className="inline-flex h-12 w-12 items-center justify-center rounded-xl bg-gray-800 text-gold-500 text-2xl font-extrabold mb-4">
          G
        </div>

        {unreachable ? (
          <>
            <h1 className="text-xl font-bold text-gray-100">Content Studio can&apos;t reach its database</h1>
            <p className="text-sm text-gray-500 mt-2">
              This is a configuration problem, not missing data — nothing here needs to be set up or
              re-seeded. Content Studio reads Galaxy&apos;s Turso database over{' '}
              <code className="text-gold-400">VITE_TURSO_DATABASE_URL</code> and{' '}
              <code className="text-gold-400">VITE_TURSO_AUTH_TOKEN</code>, and the connection was
              refused before any query ran.
            </p>
            <p className="mt-4 text-left text-xs text-gray-400 bg-gray-900/60 border border-gray-800 rounded-lg p-3 break-words">
              {error}
            </p>
            <p className="mt-4 text-xs text-gray-600">
              Existing content is untouched — it becomes visible again as soon as the connection works.
            </p>
          </>
        ) : (
          <>
            <h1 className="text-xl font-bold text-gray-100">Set up Content Command</h1>
            <p className="text-sm text-gray-500 mt-2">
              This dashboard shares Galaxy&apos;s Turso database. The content tables
              (<code className="text-gold-400">cmo_*</code>) aren&apos;t initialised yet. Load the Galaxy marketing
              demo dataset to explore every view — it creates the tables and seeds realistic content, ideas, shoots
              and performance.
            </p>
            <div className="mt-5 flex justify-center">
              <SeedButton onSeeded={onSeeded} />
            </div>
            {error && <p className="mt-4 text-xs text-gray-600">(db note: {error})</p>}
            <p className="mt-6 text-xs text-gray-600">
              Or call <code className="text-gold-400">/api/init?seed=1</code> once after deploy.
            </p>
          </>
        )}
      </div>
    </Page>
  )
}
