import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * Fails the PRODUCTION build outright if a required Firebase env var is
 * missing or is one of firebase.ts's own hardcoded placeholder fallbacks.
 *
 * Confirmed live 2026-08-31: every one of these vars sat marked "Sensitive"
 * in Vercel for months, which silently blocks the build process from ever
 * reading the real value — `vercel build` got an empty string for each,
 * firebase.ts's `|| 'PLACEHOLDER_API_KEY'`-style fallback quietly took over,
 * and a fully broken Firebase config (a fake API key, "placeholder-project"
 * as the project id, etc.) shipped to production without a single build
 * error anywhere. The app still LOADS fine with placeholder config — the
 * login page renders — so nothing looked wrong until someone actually tried
 * to sign in and Google's servers rejected the fake key. That gap between
 * "the build succeeded" and "sign-in silently doesn't work" is exactly what
 * this closes: dev/local builds are exempt (isFirebaseConfigured's own
 * setup banner already handles that case), but a `mode === 'production'`
 * build — the one that actually ships — hard-fails immediately if these
 * aren't real values, so a misconfigured env var breaks the DEPLOY, not
 * some visitor's sign-in attempt weeks later with no error anywhere.
 */
/**
 * What a Sensitive var actually hands the build. The comment above says
 * "empty string", which was true for the vars that triggered it — but it is
 * not the only shape. Confirmed 2026-09-02 by reading the live production
 * bundle: `VITE_FIREBASE_APP_ID` (still marked Sensitive) is compiled in as
 * the literal eleven characters below, and so were all 27 other Sensitive
 * `VITE_*` vars. That value is non-empty, so the `!env[key]` test below sails
 * straight past it — the exact hole this constant closes.
 */
const SENSITIVE_PLACEHOLDER = '[SENSITIVE]'

/**
 * A `VITE_*` var set to the Sensitive placeholder is always a mistake: it is
 * never a value anyone meant to ship, and Vite bakes it into the public
 * bundle where it fails later as whatever the consuming library says about
 * the garbage it was handed (Content Studio surfaced it as libsql's
 * `URL_INVALID: The URL '[SENSITIVE]' is not in a valid format`).
 *
 * This warns rather than aborts. The hard failure below is reserved for the
 * config the whole app is dead without; a peripheral integration's key being
 * misconfigured should be loudly visible, not a block on shipping every
 * unrelated CRM fix.
 */
function warnSensitiveViteVars(mode: string) {
  if (mode !== 'production') return
  const env = loadEnv(mode, process.cwd(), '')
  const sensitive = Object.keys(env)
    .filter((k) => k.startsWith('VITE_') && env[k]?.trim() === SENSITIVE_PLACEHOLDER)
    .sort()
  if (sensitive.length === 0) return

  console.warn(
    `\n⚠️  ${sensitive.length} VITE_* environment variable(s) are marked "Sensitive" in Vercel and will ` +
      `ship to the browser as the literal string "${SENSITIVE_PLACEHOLDER}", not their real value:\n` +
      sensitive.map((k) => `      - ${k}`).join('\n') +
      `\n\n    Vite inlines VITE_* at build time, so a Sensitive variable can never reach the browser. ` +
      `Re-add each as a normal (non-Sensitive) variable. Note this costs nothing in security: a VITE_* ` +
      `value is compiled into a JS bundle every visitor downloads, so it is public either way.\n`,
  )
}

function assertRealFirebaseConfig(mode: string) {
  if (mode !== 'production') return
  const env = loadEnv(mode, process.cwd(), '')
  const placeholders: Record<string, string> = {
    VITE_FIREBASE_API_KEY: 'PLACEHOLDER_API_KEY',
    VITE_FIREBASE_AUTH_DOMAIN: 'placeholder.firebaseapp.com',
    VITE_FIREBASE_PROJECT_ID: 'placeholder-project',
    VITE_FIREBASE_STORAGE_BUCKET: 'placeholder.appspot.com',
  }
  const bad = Object.entries(placeholders).filter(
    ([key, placeholder]) =>
      !env[key] || env[key] === placeholder || env[key]?.trim() === SENSITIVE_PLACEHOLDER,
  )
  if (bad.length > 0) {
    throw new Error(
      `Production build aborted: ${bad.map(([k]) => k).join(', ')} ${bad.length > 1 ? 'are' : 'is'} missing or ` +
        `still the placeholder value in this environment. This usually means the variable is marked "Sensitive" ` +
        `in Vercel project settings, which silently prevents the build from ever reading its real value — set it ` +
        `to "Encrypted"/non-sensitive instead (Sensitive provides no real protection for a VITE_-prefixed value ` +
        `anyway, since Vite embeds it directly into the public JS bundle regardless).`,
    )
  }
}

export default defineConfig(({ mode }) => {
  assertRealFirebaseConfig(mode)
  warnSensitiveViteVars(mode)
  return {
    plugins: [react()],
    resolve: {
      alias: {
        '@': '/src',
      },
    },
    optimizeDeps: {
      exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'],
    },
    test: {
      environment: 'node',
      globals: true,
    },
  }
})
