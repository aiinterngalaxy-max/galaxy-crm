import { useEffect, useRef, useState } from 'react'
import { doc, onSnapshot, setDoc, serverTimestamp, db } from '../../lib/firebase'
import { Link2, RefreshCw, Table2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { cn } from '../../lib/utils'
import { Modal } from '../../components/ui/Modal'
import { Button } from '../../components/ui/Button'
import { Input } from '../../components/ui/Input'
import { describeFirestoreError } from '../../lib/errorMessage'
import { downloadSheet } from '../../lib/soSheetParse'

/**
 * Elysia "SO sheet" table: a live mirror of a Google Sheet.
 * Kept completely apart from the stock report — its own document (settings/<line>SoSheet) — so the
 * old data is never changed by linking a sheet. The sheet is the source of truth and is re-read
 * every 15 seconds while this page is open (for everyone, not just editors); the table is read-only.
 */
const SYNC_INTERVAL_MS = 15_000

/** one tab of the Google Sheet, exactly as named there. Rows are wrapped ({c}) because Firestore can't store nested arrays. */
interface SheetTab { name: string; rows: { c: string[] }[] }
interface SoDoc { link?: string; sheets?: SheetTab[]; syncedAt?: unknown }

/** the header row = first row (of the top 10) with at least two filled cells; rows above it are titles */
const headerIndex = (rows: string[][]) => {
  const i = rows.slice(0, 10).findIndex(r => r.filter(v => v !== '').length >= 2)
  return i < 0 ? 0 : i
}

const cellText = (v: unknown): string => {
  if (v == null) return ''
  if (v instanceof Date) return `${String(v.getDate()).padStart(2, '0')}/${String(v.getMonth() + 1).padStart(2, '0')}/${v.getFullYear()}`
  return String(v).trim()
}

type SoLine = 'elysia' | 'vitrum' | 'lights' | 'general'

/**
 * line decides which document holds the link and synced tabs (settings/<line>SoSheet) — each product line has its own.
 * Keyed by line: the sidebar pages render this in the same place of the tree, so without the key React reused one
 * instance across Elysia / Vitrum / Lights / General — it kept showing (and writing back) the previous page's sheet.
 */
export function ElysiaSoTable(props: { canEdit: boolean; userName: string; line?: SoLine }) {
  return <SoTableInner key={props.line ?? 'elysia'} {...props} />
}

function SoTableInner({ canEdit, userName, line = 'elysia' }: { canEdit: boolean; userName: string; line?: SoLine }) {
  const DOC_PATH = ['settings', `${line}SoSheet`] as const
  const [link, setLink] = useState('')
  const [sheets, setSheets] = useState<SheetTab[]>([])
  const [active, setActive] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkInput, setLinkInput] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState('')
  const [lastSynced, setLastSynced] = useState<Date | null>(null)
  const [search, setSearch] = useState('')
  const syncingRef = useRef(false)
  const stateRef = useRef({ sheets, link })
  stateRef.current = { sheets, link }

  useEffect(() => onSnapshot(
    doc(db, ...DOC_PATH),
    snap => {
      const d = snap.data() as SoDoc | undefined
      setLink(d?.link ?? ''); setSheets(d?.sheets ?? [])
      setLoaded(true)
    },
    err => { console.error(err); setLoaded(true) },
  ), [line])

  const sync = async (manual = false, url = stateRef.current.link) => {
    if (!url || syncingRef.current) return
    syncingRef.current = true
    if (manual) setSyncing(true)
    try {
      const XLSX = await import('xlsx')
      const wb = XLSX.read(await downloadSheet(url), { cellDates: true })
      const fresh: SheetTab[] = wb.SheetNames.map(name => {
        const table = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, raw: true, defval: '' })
          .filter(r => r.some(v => cellText(v) !== ''))
        const width = Math.max(1, ...table.map(r => r.length))
        return { name, rows: table.map(r => ({ c: Array.from({ length: width }, (_, i) => cellText(r[i])) })) }
      })
      if (!fresh.length) throw new Error('The sheet is empty')
      const same = JSON.stringify(fresh) === JSON.stringify(stateRef.current.sheets)
      if (!same) {
        if (canEdit) {
          await setDoc(doc(db, ...DOC_PATH), { link: url, sheets: fresh, syncedAt: serverTimestamp(), updatedBy: userName })
        } else setSheets(fresh)
        if (manual) toast.success(`Synced from sheet — ${fresh.length} tabs`)
      } else if (manual) toast.success('Already up to date')
      setSyncError('')
      setLastSynced(new Date())
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sync failed'
      setSyncError(msg)
      if (manual) toast.error(describeFirestoreError(err, msg))
      console.error(err)
    } finally {
      syncingRef.current = false
      setSyncing(false)
    }
  }
  const syncRef = useRef(sync)
  syncRef.current = sync
  useEffect(() => {
    if (!link || !loaded) return
    const run = () => { if (document.visibilityState === 'visible') syncRef.current() }
    run()
    const t = setInterval(run, SYNC_INTERVAL_MS)
    document.addEventListener('visibilitychange', run)
    window.addEventListener('focus', run)
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', run); window.removeEventListener('focus', run) }
  }, [link, loaded])

  const saveLink = async () => {
    let url = linkInput.trim()
    if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`
    if (url) { try { new URL(url) } catch { toast.error('Enter a valid link'); return } }
    try {
      await setDoc(doc(db, ...DOC_PATH), {
        link: url, sheets: url === link ? sheets : [], updatedBy: userName, updatedAt: serverTimestamp(),
      })
      setLinkOpen(false)
      toast.success(url ? 'SO link saved — syncing…' : 'SO link removed')
    } catch (err) {
      toast.error(describeFirestoreError(err, 'Could not save the SO link'))
    }
  }

  const tab = sheets[Math.min(active, sheets.length - 1)]
  const allRows = (tab?.rows ?? []).map(r => r.c)
  const hIdx = headerIndex(allRows)
  const titleRows = allRows.slice(0, hIdx)
  const headers = allRows[hIdx] ?? []
  const q = search.trim().toLowerCase()
  const body = allRows.slice(hIdx + 1)
  const shown = body.filter(r => !q || r.some(v => v.toLowerCase().includes(q)))
  // columns that have a heading or any value (empty spacer columns are dropped)
  const cols = headers.map((_, c) => c).filter(c => headers[c] !== '' || body.some(r => r[c] !== ''))
  // number columns (right-aligned): most filled cells look like numbers
  const numeric: Record<number, boolean> = {}
  for (const c of cols) {
    const vals = body.map(r => r[c]).filter(v => v !== '')
    numeric[c] = vals.length > 0 && vals.filter(v => /^-?[\d,.]+%?$/.test(v)).length / vals.length > 0.8
  }
  // a Date column that is only filled on the first row of a group: show the group's date (dimmed) on the rows below
  const dateCol = cols.find(c => /^date$/i.test(headers[c]))
  const filled: string[] = []
  { let last = ''; shown.forEach((r, i) => { if (dateCol !== undefined && r[dateCol]) last = r[dateCol]; filled[i] = last }) }

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-gray-800">
        <Table2 className="w-4 h-4 text-indigo-400" />
        <span className="text-sm font-semibold text-gray-100">SO sheet</span>
        <span className="text-xs text-gray-500">{tab ? `${Math.max(allRows.length - hIdx - 1, 0)} rows` : '0 rows'} · live from Google Sheet{lastSynced ? ` · checked ${lastSynced.toLocaleTimeString()}` : ''}</span>
        <input className="form-input ml-2 max-w-[220px]" placeholder="Search…" value={search} onChange={e => setSearch(e.target.value)} />
        <div className="ml-auto flex flex-wrap gap-2">
          {canEdit && (
            <button onClick={() => { setLinkInput(link); setLinkOpen(true) }} className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border border-gray-700 text-gray-100 hover:border-gray-500">
              <Link2 className="w-3.5 h-3.5" />{link ? 'Edit SO Link' : 'Upload SO Link'}
            </button>
          )}
          {link && (
            <button onClick={() => sync(true)} disabled={syncing} title={syncError || 'Sync now'}
              className={`inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border hover:border-gray-500 ${syncError ? 'border-red-700 text-red-300' : 'border-gray-700 text-gray-100'}`}>
              <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />{syncing ? 'Syncing…' : 'Sync'}
            </button>
          )}
        </div>
      </div>
      {syncError && <p className="px-4 py-2 text-xs text-red-300">{syncError}</p>}
      {sheets.length > 0 && (
        <div className="flex flex-wrap gap-1 px-4 py-2 border-b border-gray-800">
          {sheets.map((t, i) => (
            <button key={t.name} onClick={() => setActive(i)}
              className={`text-xs px-3 py-1.5 rounded-lg border ${tab === t ? 'border-amber-500 text-amber-300 bg-amber-900/20' : 'border-gray-700 text-gray-300 hover:border-gray-500'}`}>{t.name}</button>
          ))}
        </div>
      )}

      <div className="overflow-auto max-h-[68vh]">
        <table className="w-full text-left border-separate border-spacing-0 text-sm">
          {headers.length > 0 && (
            <thead className="sticky top-0 z-10">
              {titleRows.map((r, i) => (
                <tr key={`t${i}`}><td colSpan={cols.length + 1} className="px-3 py-2 text-sm font-semibold text-amber-300 bg-gray-900 border-b border-gray-800">{r.filter(Boolean).join('   ·   ')}</td></tr>
              ))}
              <tr>
                <th className="px-3 py-2.5 w-10 text-right text-[11px] font-semibold text-gray-500 bg-gray-800 border-b border-r border-gray-700">#</th>
                {cols.map(c => (
                  <th key={c} className={cn('px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wide text-gray-200 bg-gray-800 border-b border-r border-gray-700 whitespace-nowrap', numeric[c] && 'text-right')}>{headers[c] || ' '}</th>
                ))}
              </tr>
            </thead>
          )}
          <tbody>
            {shown.length === 0 && (
              <tr><td className="p-10 text-center text-sm text-gray-600">{link ? (q ? 'No rows match the search.' : 'Nothing synced yet.') : 'No SO link yet — press Upload SO Link and paste your Google Sheet link.'}</td></tr>
            )}
            {shown.map((r, i) => (
              <tr key={i} className={cn('hover:bg-amber-900/10', i % 2 === 1 && 'bg-white/[0.025]')}>
                <td className="px-3 py-2 text-right text-xs text-gray-600 border-b border-r border-gray-800">{i + 1}</td>
                {cols.map(c => {
                  const v = r[c]
                  const carried = dateCol === c && v === '' && filled[i]
                  const text = carried ? filled[i] : v
                  const low = /^(low stock|out of stock)$/i.test(text), ok = /^(stock|in stock)$/i.test(text)
                  return (
                    <td key={c} className={cn('px-3 py-2 border-b border-r border-gray-800 whitespace-nowrap', numeric[c] ? 'text-right tabular-nums text-gray-100' : 'text-gray-100', carried && 'text-gray-600')}>
                      {low || ok
                        ? <span className={cn('px-2 py-0.5 rounded-full text-xs font-medium', low ? 'bg-red-900/40 text-red-300' : 'bg-green-900/30 text-green-300')}>{text}</span>
                        : text}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Modal open={linkOpen} onClose={() => setLinkOpen(false)} title="SO Link (Google Sheet)" size="md"
        footer={<><Button variant="secondary" onClick={() => setLinkOpen(false)}>Cancel</Button><Button onClick={saveLink}>Save Link</Button></>}
      >
        <Input label="Google Sheet link" placeholder="https://docs.google.com/spreadsheets/…" value={linkInput} onChange={e => setLinkInput(e.target.value)} />
        <p className="text-xs text-gray-500 mt-2">The sheet must be shared so anyone with the link can view. Changes in the sheet appear here automatically within about 15 seconds. Your existing stock report is not changed. Clear the field and save to stop syncing.</p>
      </Modal>
    </div>
  )
}
