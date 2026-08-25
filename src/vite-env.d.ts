/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_FIREBASE_API_KEY: string
  readonly VITE_FIREBASE_AUTH_DOMAIN: string
  readonly VITE_FIREBASE_PROJECT_ID: string
  readonly VITE_FIREBASE_STORAGE_BUCKET: string
  readonly VITE_FIREBASE_MESSAGING_SENDER_ID: string
  readonly VITE_FIREBASE_APP_ID: string
  // No AI key here on purpose: AI runs server-side via api/ai/chat.ts using
  // GROQ_API_KEY. A VITE_-prefixed key would be inlined into the client bundle.
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
