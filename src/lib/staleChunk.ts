/**
 * After a new version is deployed, a tab that was opened before it still points at the old build's files, which no longer
 * exist ("Failed to fetch dynamically imported module: .../assets/jspdf.es.min-XXXX.js"). The fix is one reload onto the
 * new build. Reloads at most once a minute, so a genuinely broken file cannot loop.
 */
const KEY = 'galaxy-stale-chunk-reload'

export function isStaleChunkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|ChunkLoadError/i.test(msg)
}

/** True (and the page is reloading) when `err` is a stale-build error; false for any other error. */
export function reloadIfStaleChunk(err: unknown): boolean {
  if (!isStaleChunkError(err)) return false
  try {
    const last = Number(sessionStorage.getItem(KEY) || 0)
    if (Date.now() - last < 60_000) return false
    sessionStorage.setItem(KEY, String(Date.now()))
  } catch { /* storage blocked: reload anyway, once per call */ }
  window.location.reload()
  return true
}

export function installStaleChunkReload() {
  window.addEventListener('vite:preloadError', e => { e.preventDefault(); reloadIfStaleChunk(new Error('Failed to fetch dynamically imported module')) })
  window.addEventListener('unhandledrejection', e => { if (reloadIfStaleChunk(e.reason)) e.preventDefault() })
}
