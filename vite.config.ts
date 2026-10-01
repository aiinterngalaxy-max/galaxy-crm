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
    ([key, placeholder]) => !env[key] || env[key] === placeholder,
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

/** One id per build: written to /version.json and baked into the app, so an open tab can tell a newer one went live. */
const BUILD_ID = String(Date.now())
const versionFile = () => ({
  name: 'galaxy-version-file',
  generateBundle(this: { emitFile: (f: { type: 'asset'; fileName: string; source: string }) => void }) {
    this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ id: BUILD_ID }) })
  },
})

export default defineConfig(({ mode }) => {
  assertRealFirebaseConfig(mode)
  return {
    plugins: [react(), versionFile()],
    define: { __BUILD_ID__: JSON.stringify(BUILD_ID) },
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
