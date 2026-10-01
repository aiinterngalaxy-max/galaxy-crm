import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'

declare const __BUILD_ID__: string

/**
 * Shows "A new version of the CRM is available — Reload" when a newer build has gone live while this tab was open.
 * Each build writes its id to /version.json (vite.config.ts); the tab compares it with its own every few minutes and
 * whenever it comes back into view. Without this, a tab left open keeps running the old app, and fixes look missing.
 */
export function NewVersionBanner() {
  const [stale, setStale] = useState(false)

  useEffect(() => {
    const mine = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : ''
    if (!mine || import.meta.env.DEV) return
    let alive = true
    const check = async () => {
      try {
        const res = await fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' })
        if (!res.ok) return
        const { id } = await res.json() as { id?: string }
        if (alive && id && id !== mine) setStale(true)
      } catch { /* offline: try again later */ }
    }
    check()
    const timer = setInterval(check, 5 * 60_000)
    const onVisible = () => { if (document.visibilityState === 'visible') check() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { alive = false; clearInterval(timer); document.removeEventListener('visibilitychange', onVisible) }
  }, [])

  if (!stale) return null
  return (
    <div className="shrink-0 flex items-center justify-center gap-3 px-4 py-2 text-sm font-semibold text-white" style={{ background: 'linear-gradient(135deg, #3730a3, #4f46e5)' }}>
      <RefreshCw className="w-4 h-4" />
      A new version of the CRM is available.
      <button onClick={() => window.location.reload()} className="px-3 py-1 rounded-lg bg-white text-indigo-700 text-xs font-bold hover:bg-indigo-50">
        Reload
      </button>
    </div>
  )
}
