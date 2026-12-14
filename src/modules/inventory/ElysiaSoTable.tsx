import { useEffect, useRef, useState } from 'react'
import { doc, onSnapshot, setDoc, serverTimestamp, db } from '../../lib/firebase'
import { Link2, RefreshCw, Table2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { Modal } from '../../components/ui/Modal'
import { Button } from '../../components/ui/Button'
import { Input } from '../../components/ui/Input'
import { describeFirestoreError } from '../../lib/errorMessage'
import { fetchSheetBuffer } from '../../lib/soSheetParse'

/**
 * Elysia "SO sheet" table: a live mirror of a Google Sheet.
 * Kept completely apart from the stock report — its own document (settings/elysiaSoSheet) — so the
 * old data is never changed by linking a sheet. The sheet is the source of truth and is re-read
 * every minute; the table is read-only.
 */
const DOC_PATH = ['settings', 'elysiaSoSheet'] as const
const SYNC_INTERVAL_MS = 60_000

interface SoDoc { link?: string; headers?: string[]; rows?: string[][]; syncedAt?: unknown }

const cellText = (v: unknown): string => {
  if (v == null) return ''
  if (v instanceof Date) return `${String(v.getDate()).padStart(2, '0')}/${String(v.getMonth() + 1).padStart(2, '0')}/${v.getFullYear()}`
  return String(v).trim()
}

export function ElysiaSoTable({ canEdit, userName }: { canEdit: boolean; userName: string }) {
  const [link, setLink] = useState('')
  const [headers, setHeaders] = useState<string[]>([])
  const [rows, setRows] = useState<string[][]>([])
  const [loaded, setLoaded] = useState(false)
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkInput, setLinkInput] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState('')
  const [search, setSearch] = useState('')
  const syncingRef = useRef(false)
  const stateRef = useRef({ headers, rows, link })
  stateRef.current = { headers, rows, link }

  useEffect(() => onSnapshot(
    doc(db, ...DOC_PATH),
    snap => {
      const d = snap.data() as SoDoc | undefined
      setLink(d?.link ?? ''); setHeaders(d?.headers ?? [])
      // Firestore can't store nested arrays, rows are saved as { c: [...] }
      setRows(((d?.rows ?? []) as unknown as { c: string[] }[]).map(r => r.c ?? []))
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
      const wb = XLSX.read(await fetchSheetBuffer(url), { cellDates: true })
      const table = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: '' })
        .filter(r => r.some(v => cellText(v) !== ''))
      if (table.length < 1) throw new Error('The sheet is empty')
      const width = Math.max(...table.map(r => r.length))
      const pad = (r: unknown[]) => Array.from({ length: width }, (_, i) => cellText(r[i]))
      const newHeaders = pad(table[0])
      const newRows = table.slice(1).map(pad)
      const cur = stateRef.current
      const same = JSON.stringify(newHeaders) === JSON.stringify(cur.headers) && JSON.stringify(newRows) === JSON.stringify(cur.rows)
      if (!same) {
        if (canEdit) {
          await setDoc(doc(db, ...DOC_PATH), {
            link: url, headers: newHeaders, rows: newRows.map(c => ({ c })), syncedAt: serverTimestamp(), updatedBy: userName,
          })
        } else { setHeaders(newHeaders); setRows(newRows) }
        toast.success(`Synced from sheet — ${newRows.length} rows`)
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
        link: url, headers: url === link ? headers : [], rows: url === link ? rows.map(c => ({ c })) : [], updatedBy: userName, updatedAt: serverTimestamp(),
      })
      setLinkOpen(false)
      toast.success(url ? 'SO link saved — syncing…' : 'SO link removed')
    } catch (err) {
      toast.error(describeFirestoreError(err, 'Could not save the SO link'))
    }
  }

  const q = search.trim().toLowerCase()
  const shown = rows.filter(r => !q || r.some(v => v.toLowerCase().includes(q)))

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-gray-800">
        <Table2 className="w-4 h-4 text-indigo-400" />
        <span className="text-sm font-semibold text-gray-100">SO sheet</span>
        <span className="text-xs text-gray-500">{rows.length} rows · live from Google Sheet</span>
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

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          {headers.length > 0 && (
            <thead>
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
