import { initializeApp, getApps, cert, type App } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'

/**
 * Server-only Firestore access for endpoints that must write without a
 * signed-in browser session — Vapi's webhook and the daily-calls cron have
 * no Firebase Auth token to present, so the normal client SDK + security
 * rules path doesn't apply to them. The Admin SDK bypasses rules entirely,
 * which is why firestore.rules explicitly denies client writes to
 * employees/{id}/calls — this is the only intended writer.
 *
 * Required env var (Vercel → Settings → Environment Variables):
 *   FIREBASE_SERVICE_ACCOUNT_JSON — the full JSON key from Firebase Console →
 *   Project Settings → Service Accounts → Generate new private key, pasted
 *   as one line.
 */
let app: App | undefined

export function getAdminDb() {
  if (!app) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
    if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON not configured')
    const serviceAccount = JSON.parse(raw)
    app = getApps()[0] ?? initializeApp({ credential: cert(serviceAccount) })
  }
  return getFirestore(app)
}
