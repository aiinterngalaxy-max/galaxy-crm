import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  SENSITIVE_PLACEHOLDER,
  isSensitivePlaceholder,
  missingEnvMessage,
  viteEnv,
} from '../env'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('isSensitivePlaceholder', () => {
  it('recognises the exact placeholder Vercel hands a build for a Sensitive var', () => {
    expect(isSensitivePlaceholder('[SENSITIVE]')).toBe(true)
  })

  it('tolerates surrounding whitespace, which a pasted value can pick up', () => {
    expect(isSensitivePlaceholder('  [SENSITIVE]  ')).toBe(true)
  })

  it('does not fire on a real value, undefined, or the empty string', () => {
    expect(isSensitivePlaceholder('libsql://galaxy.turso.io')).toBe(false)
    expect(isSensitivePlaceholder(undefined)).toBe(false)
    expect(isSensitivePlaceholder('')).toBe(false)
  })
})

describe('viteEnv', () => {
  it('returns a real value unchanged', () => {
    vi.stubEnv('VITE_TEST_REAL', 'libsql://galaxy.turso.io')
    expect(viteEnv('VITE_TEST_REAL')).toBe('libsql://galaxy.turso.io')
  })

  it('treats the Sensitive placeholder as absent, not as a value', () => {
    // The whole point: this string is non-empty, so every `if (!env.X)` guard
    // in the app passed it straight through to libsql/Firebase/Cloudinary,
    // which then failed much later with an error naming none of the cause.
    vi.stubEnv('VITE_TEST_SENSITIVE', SENSITIVE_PLACEHOLDER)
    expect(viteEnv('VITE_TEST_SENSITIVE')).toBeUndefined()
  })

  it('treats unset and blank as absent', () => {
    vi.stubEnv('VITE_TEST_BLANK', '   ')
    expect(viteEnv('VITE_TEST_BLANK')).toBeUndefined()
    expect(viteEnv('VITE_TEST_NEVER_SET')).toBeUndefined()
  })
})

describe('missingEnvMessage', () => {
  it('names the Sensitive misconfiguration when that is the actual cause', () => {
    vi.stubEnv('VITE_TURSO_DATABASE_URL', SENSITIVE_PLACEHOLDER)
    const msg = missingEnvMessage('VITE_TURSO_DATABASE_URL', 'VITE_TURSO_AUTH_TOKEN')

    expect(msg).toContain('VITE_TURSO_DATABASE_URL')
    expect(msg).toContain('Sensitive')
    expect(msg).toContain('non-Sensitive')
    // It must not send someone hunting for a variable they never set.
    expect(msg).not.toContain('is not set')
  })

  it('reports only the vars that are actually the placeholder, not every name passed', () => {
    vi.stubEnv('VITE_TURSO_DATABASE_URL', SENSITIVE_PLACEHOLDER)
    vi.stubEnv('VITE_TURSO_AUTH_TOKEN', 'a-real-token')
    expect(missingEnvMessage('VITE_TURSO_DATABASE_URL', 'VITE_TURSO_AUTH_TOKEN')).not.toContain(
      'VITE_TURSO_AUTH_TOKEN',
    )
  })

  it('falls back to the plain "not set" wording when nothing is marked Sensitive', () => {
    const msg = missingEnvMessage('VITE_SOMETHING_UNSET')
    expect(msg).toContain('is not set')
    expect(msg).not.toContain('Sensitive')
  })
})
