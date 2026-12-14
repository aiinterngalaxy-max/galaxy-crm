import { useEffect, useRef, useState } from 'react'
import { doc, onSnapshot, setDoc, serverTimestamp, db } from '../../lib/firebase'
import { Link2, RefreshCw, Table2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { Modal } from '../../components/ui/Modal'
import { Button } from '../../components/ui/Button'
import { Input } from '../../components/ui/Input'
import { describeFirestoreError } from '../../lib/errorMessage'
import { downloadSheet } from '../../lib/soSheetParse'

/**
 * Elysia "SO sheet" table: a live mirror of a Google Sheet.
 * Kept completely apart from the stock report — its own document (settings/<line>SoSheet) — so the
 * old data is never changed by linking a sheet. The sheet is the source of truth and is re-read
 * every minute; the table is read-only.
 */
const SYNC_INTERVAL_MS = 60_000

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

/** line decides which document holds the link and synced tabs (settings/<line>SoSheet) — each product line has its own */
export function ElysiaSoTable({ canEdit, userName, line = 'elysia' }: { canEdit: boolean; userName: string; line?: 'elysia' | 'vitrum' }) {
  const DOC_PATH = ['settings', `${line}SoSheet`] as const
  const [link, setLink] = useState('')
  const [sheets, setSheets] = useState<SheetTab[]>([])
  const [active, setActive] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkInput, setLinkInput] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState('')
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
  ), [])

  const sync = async (manual = false, url = stateRef.current.link) => {
    if (!url || syncingRef.current) return
    syncingRef.current = true
    setSyncing(true)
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
        toast.success(`Synced from sheet — ${fresh.length} tabs`)
      } else if (manual) toast.success('Already up to date')
      setSyncError('')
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
    if (!link || !canEdit || !loaded) return
    syncRef.current()
    const t = setInterval(() => { if (document.visibilityState === 'visible') syncRef.current() }, SYNC_INTERVAL_MS)
    return () => clearInterval(t)
  }, [link, canEdit, loaded])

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
  const shown = allRows.slice(hIdx + 1).filter(r => !q || r.some(v => v.toLowerCase().includes(q)))

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-gray-800">
        <Table2 className="w-4 h-4 text-indigo-400" />
        <span className="text-sm font-semibold text-gray-100">SO sheet</span>
        <span className="text-xs text-gray-500">{tab ? `${Math.max(allRows.length - hIdx - 1, 0)} rows` : '0 rows'} · live from Google Sheet</span>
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

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          {headers.length > 0 && (
            <thead>
              {titleRows.map((r, i) => <tr key={`t${i}`}><td colSpan={headers.length} className="px-2 py-2 text-sm font-semibold text-gray-300">{r.filter(Boolean).join('  ')}</td></tr>)}
              <tr className="border-b border-gray-800 text-[11px] uppercase tracking-wide text-gray-400">
                {headers.map((h, i) => <th key={i} className="px-2 py-2.5 font-medium whitespace-nowrap">{h}</th>)}
              </tr>
            </thead>
          )}
          <tbody>
            {shown.length === 0 && (
              <tr><td className="p-10 text-center text-sm text-gray-600">{link ? (q ? 'No rows match the search.' : 'Nothing synced yet.') : 'No SO link yet — press Upload SO Link and paste your Google Sheet link.'}</td></tr>
            )}
            {shown.map((r, i) => (
              <tr key={i} className="border-b border-gray-800/70 hover:bg-gray-900/40">
                {r.map((v, j) => <td key={j} className="px-2 py-2 text-sm text-gray-100 whitespace-nowrap">{v}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Modal open={linkOpen} onClose={() => setLinkOpen(false)} title="SO Link (Google Sheet)" size="md"
        footer={<><Button variant="secondary" onClick={() => setLinkOpen(false)}>Cancel</Button><Button onClick={saveLink}>Save Link</Button></>}
      >
        <Input label="Google Sheet link" placeholder="https://docs.google.com/spreadsheets/…" value={linkInput} onChange={e => setLinkInput(e.target.value)} />
        <p className="text-xs text-gray-500 mt-2">The sheet must be shared so anyone with the link can view. Changes in the sheet appear here every minute. Your existing stock report is not changed. Clear the field and save to stop syncing.</p>
      </Modal>
    </div>
  )
}
