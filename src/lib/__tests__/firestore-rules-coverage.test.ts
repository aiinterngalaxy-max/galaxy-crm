import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'

/**
 * Guard against a bug class that bit us repeatedly: app code reads/writes a
 * Firestore collection that the deployed `firestore.rules` do not cover, so the
 * operation is DENIED for every role (a page loads but shows no data, a form
 * can't submit, etc.). It's invisible to normal review because the code and the
 * rules are each individually fine — the gap only exists between them.
 *
 * This test mechanically diffs the collection names referenced in code against
 * the `match` blocks in firestore.rules and fails if any is unruled.
 *
 * Scope: every string-literal path segment of a collection()/collectionGroup()/
 * doc() call that sits at a COLLECTION position, not just the first one. A
 * Firestore path alternates collection/document/collection/document starting
 * right after `db` — `collection(db, 'projects', projectId, 'faultyItems')`
 * names TWO collections ('projects' at position 1, 'faultyItems' at position
 * 3); checking only the first argument missed exactly this shape and let
 * projects/{id}/faultyItems ship with zero rule coverage (denied for
 * everyone) undetected. Position matters, not just "is it a literal": a call
 * like `doc(db, 'settings', 'rolePermissions')` has a literal SECOND argument
 * too, but that position is a document ID ('rolePermissions', a specific doc
 * inside 'settings'), not a collection — flagging every literal regardless of
 * position produced false positives on exactly that shape. Dynamic segments
 * (a variable instead of a string literal) can't be resolved statically and
 * are skipped, same as before.
 */

function walk(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name === 'node_modules' || name === '__tests__') continue
      walk(p, acc)
    } else if (/\.(ts|tsx)$/.test(name)) {
      acc.push(p)
    }
  }
  return acc
}

describe('Firestore rules coverage', () => {
  it('every collection referenced in code has a matching rule in firestore.rules', () => {
    const root = process.cwd()
    const rules = readFileSync(join(root, 'firestore.rules'), 'utf8')

    // Names that have a `match /NAME/{...}` block (top-level or nested).
    const ruled = new Set<string>()
    for (const m of rules.matchAll(/match\s+\/([A-Za-z0-9_]+)\//g)) ruled.add(m[1])
    ruled.delete('databases') // the wrapper match, not a real collection

    // Every argument after `db` in a collection()/collectionGroup()/doc() call,
    // split by top-level comma, checking only the string-literal ones sitting at
    // an odd 1-based position (1st, 3rd, 5th, …) — a Firestore path alternates
    // collection/document starting with a collection right after `db`, so only
    // those positions are ever collection names; an even position is always a
    // document ID and must not be treated as one, even when it happens to be a
    // literal (e.g. doc(db, 'settings', 'rolePermissions')).
    const callRe = /(?:collection|collectionGroup|doc)\(\s*db\s*,\s*([^)]*)\)/g
    const used = new Map<string, string>()
    for (const file of walk(join(root, 'src'))) {
      const src = readFileSync(file, 'utf8')
      for (const call of src.matchAll(callRe)) {
        const args = call[1].split(',').map(a => a.trim())
        args.forEach((arg, i) => {
          if (i % 2 !== 0) return // odd index = even path position = a document ID, not a collection
          const m = arg.match(/^['"`]([A-Za-z0-9_]+)['"`]$/)
          if (m && !used.has(m[1])) used.set(m[1], file.slice(root.length).replace(/\\/g, '/'))
        })
      }
    }

    const missing = [...used.entries()].filter(([name]) => !ruled.has(name))
    const detail = missing.map(([n, f]) => `  - "${n}" (first seen at${f})`).join('\n')
    expect(
      missing,
      `\nCollections read/written in code but with NO \`match\` rule in firestore.rules ` +
        `— these are DENIED for every role once rules deploy:\n${detail}\n`,
    ).toEqual([])
  })
})
