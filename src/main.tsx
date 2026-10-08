import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import * as Sentry from '@sentry/react'
import App from './App'
import { nudgeRepaint } from './lib/utils'
import { installStaleChunkReload } from './lib/staleChunk'
import './index.css'

// Same laptop/GPU-driver repaint bug nudgeRepaint was written for (see its
// definition in lib/utils.ts) also shows up whenever a native file-picker
// dialog closes at all — not just after a successful upload, e.g. cancelling
// the dialog or the upload itself failing. The window regains focus every
// time that dialog closes, so nudging there covers those cases too.
window.addEventListener('focus', nudgeRepaint)
installStaleChunkReload()

Sentry.init({
  dsn: import.meta.env.VITE_SENTRY_DSN,
  enabled: !!import.meta.env.VITE_SENTRY_DSN && import.meta.env.PROD,
  environment: import.meta.env.MODE,
  tracesSampleRate: 0.2,
  integrations: [
    Sentry.browserTracingIntegration(),
    Sentry.replayIntegration({ maskAllText: false, blockAllMedia: false }),
  ],
  replaysSessionSampleRate: 0.1,
  replaysOnErrorSampleRate: 1.0,
})

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>
)
