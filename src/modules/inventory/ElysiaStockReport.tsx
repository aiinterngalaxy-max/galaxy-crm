import { useEffect, useRef, useState } from 'react'
import { doc, onSnapshot, setDoc, serverTimestamp, db } from '../../lib/firebase'
import { Plus, Trash2, Download, Upload, Table2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { cn } from '../../lib/utils'
import { describeFirestoreError } from '../../lib/errorMessage'

/**
 * The Elysia stock table in the owner's own Excel format ("Stock report.xlsx", sheet "Import Stock"):
 *   S.N. | Date | Switch Type | Module | Description | Colour | Finish Type | Input | Output | In Stock (= Input − Output)
 *
 * It sits beside the original stock table, not over it: the original items, ledger and transactions are not touched
 * and come back with the "Old table" button. Rows are saved in one document, settings/elysiaStockReport (writable by
 * management, readable by everyone signed in), so no Firestore rule change is needed.
 */

export interface ReportRow {
  id: string
  date: string          // YYYY-MM-DD or ''
  switchType: string
  module: string
  description: string
  colour: string
  finish: string
  input: number
  output: number
  remark?: string       // free text, typed by hand
}

const DOC_PATH = ['settings', 'elysiaStockReport'] as const

/** the five columns that are drop-downs, with the label used in "Add new …" */
const PICK_FIELDS = [
  ['switchType', 'Switch Type'], ['module', 'Module'], ['description', 'Description'], ['colour', 'Colour'], ['finish', 'Finish Type'],
] as const
type PickField = typeof PICK_FIELDS[number][0]
type PickOptions = Partial<Record<PickField, string[]>>
const ADD_NEW = '__add_new__'

const uid = () => Math.random().toString(36).slice(2, 10)

/** The rows of Stock report.xlsx exactly as typed there (the first row's date cell was the invalid 04-Jan-1900, left empty). */
const FROM_EXCEL: Omit<ReportRow, 'id'>[] = [
  { date: '', switchType: 'Elysia', module: '2M', description: '4 Touch', colour: 'Rose Gold', finish: 'Aluminium', input: 40, output: 30 },
  { date: '2026-10-16', switchType: 'Vitrum', module: '4M', description: '8 Touch', colour: 'Black', finish: 'Glass', input: 35, output: 30 },
  { date: '2026-10-16', switchType: 'Ariss', module: '2M', description: '3 Touch', colour: 'Grey', finish: 'Matte', input: 25, output: 15 },
  { date: '2026-10-16', switchType: 'Vitrum', module: '4M', description: '8 Touch + Socket', colour: 'Black', finish: 'Glass', input: 35, output: 30 },
  { date: '2026-10-16', switchType: 'Elysia', module: '2M', description: '8 Touch', colour: 'Rose Gold', finish: 'Aluminium', input: 40, output: 30 },
  { date: '2026-10-16', switchType: 'Elysia', module: '2M', description: 'Single Socket USB+C', colour: 'Rose Gold', finish: 'Aluminium', input: 15, output: 15 },
  { date: '2026-10-16', switchType: 'Elysia', module: '2M', description: '4T-Knob', colour: 'Rose Gold', finish: 'Aluminium', input: 20, output: 12 },
  { date: '2026-10-16', switchType: 'Elysia', module: '2M', description: '4T-LCD', colour: 'Rose Gold', finish: 'Aluminium', input: 10, output: 9 },
]
const seedRows = (): ReportRow[] => FROM_EXCEL.map(r => ({ ...r, id: uid() }))

const HEADERS = ['S.N.', 'Date', 'Switch Type', 'Module', 'Description', 'Colour', 'Finish Type', 'Input', 'Output', 'In Stock', 'Remark']

const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }

/** an Excel date cell (serial number, Date or text) as YYYY-MM-DD; an impossible one (before 1990) as '' */
function toIsoDate(v: unknown): string {
  if (v == null || v === '') return ''
  let d: Date | null = null
  if (v instanceof Date) d = v
  else if (typeof v === 'number') d = new Date(Math.round((v - 25569) * 86400 * 1000))
  else {
    const t = new Date(String(v))
    if (!Number.isNaN(t.getTime())) d = t
  }
  if (!d || Number.isNaN(d.getTime()) || d.getFullYear() < 1990) return ''
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const norm = (h: unknown) => String(h ?? '').toLowerCase().replace(/[^a-z]/g, '')

interface Props {
  canEdit: boolean
  userName: string
  onShowOldTable: () => void
}

export function ElysiaStockReport({ canEdit, userName, onShowOldTable }: Props) {
  const [rows, setRows] = useState<ReportRow[]>(() => seedRows())
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [search, setSearch] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  // true once the document exists in Firestore: before that the sheet's own rows are only shown, not yet saved
  const [saved, setSaved] = useState(false)
  // drop-down choices added with "Add new …"; the values already used in the rows are offered too
  const [opts, setOpts] = useState<PickOptions>({})

  useEffect(() => {
    return onSnapshot(
      doc(db, ...DOC_PATH),
      snap => {
        const data = snap.data() as { rows?: ReportRow[]; options?: PickOptions } | undefined
        if (snap.exists() && Array.isArray(data?.rows)) { setRows(data!.rows!); setSaved(true) }
        if (data?.options) setOpts(data.options)
        setLoaded(true)
      },
      err => { console.error(err); setLoaded(true) },
    )
  }, [])

  const persist = async (next: ReportRow[], nextOpts: PickOptions = opts) => {
    setRows(next)
    setOpts(nextOpts)
    if (!canEdit) return
    setSaving(true)
    try {
      await setDoc(doc(db, ...DOC_PATH), { rows: next, options: nextOpts, updatedAt: serverTimestamp(), updatedBy: userName })
      setSaved(true)
    } catch (err) {
      console.error(err)
      toast.error(describeFirestoreError(err, 'Could not save the stock report'))
    } finally {
      setSaving(false)
    }
  }

  const cell = 'bg-transparent w-full px-2 py-2 text-sm text-gray-100 focus:outline-none focus:bg-gray-800/60 disabled:opacity-100'
  const edit = (id: string, patch: Partial<ReportRow>) => persist(rows.map(r => (r.id === id ? { ...r, ...patch } : r)))
  const addRow = () => persist([...rows, { id: uid(), date: new Date().toISOString().slice(0, 10), switchType: 'Elysia', module: '', description: '', colour: '', finish: '', input: 0, output: 0, remark: '' }])
  /** choices for one column: the ones added by hand, then every value already in the rows (no repeats, ignoring case) */
  const choices = (f: PickField): string[] => {
    const seen = new Set<string>(), out: string[] = []
    for (const v of [...(opts[f] || []), ...rows.map(r => r[f])]) {
      const t = (v || '').trim(), k = t.toLowerCase()
      if (t && !seen.has(k)) { seen.add(k); out.push(t) }
    }
    return out
  }
  const pick = (id: string, f: PickField, label: string, value: string) => {
    if (value !== ADD_NEW) return edit(id, { [f]: value })
    const typed = window.prompt(`New ${label}:`)?.trim()
    if (!typed) return
    const existing = choices(f).find(c => c.toLowerCase() === typed.toLowerCase())
    const name = existing ?? typed
    const nextOpts = existing ? opts : { ...opts, [f]: [...(opts[f] || []), name] }
    return persist(rows.map(r => (r.id === id ? { ...r, [f]: name } : r)), nextOpts)
  }
  const dropdown = (r: ReportRow, f: PickField, label: string) => {
    if (!canEdit) return <span className="block px-2 py-2 text-sm text-gray-100">{r[f]}</span>
    const list = choices(f)
    return (
      <select className={cn(cell, 'bg-transparent cursor-pointer')} value={r[f]} onChange={e => pick(r.id, f, label, e.target.value)}>
        {r[f] === '' && <option value="" className="bg-gray-900">—</option>}
        {list.map(c => <option key={c} value={c} className="bg-gray-900">{c}</option>)}
        <option value={ADD_NEW} className="bg-gray-900 text-indigo-300">+ Add new {label}</option>
      </select>
    )
  }
  const removeRow = (id: string) => { if (window.confirm('Delete this row?')) persist(rows.filter(r => r.id !== id)) }

  const exportExcel = async () => {
    const XLSX = await import('xlsx')
    const data = rows.map((r, i) => [i + 1, r.date, r.switchType, r.module, r.description, r.colour, r.finish, r.input, r.output, r.input - r.output, r.remark ?? ''])
    const ws = XLSX.utils.aoa_to_sheet([HEADERS, ...data])
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Import Stock')
    XLSX.writeFile(wb, 'Stock report.xlsx')
  }

  const importExcel = async (file: File) => {
    try {
      const XLSX = await import('xlsx')
      const wb = XLSX.read(await file.arrayBuffer(), { cellDates: true })
      const ws = wb.Sheets[wb.SheetNames[0]]
      const table = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: '' })
      const head = (table[0] || []).map(norm)
      const col = (...names: string[]) => head.findIndex(h => names.includes(h))
      const c = {
        date: col('date'), type: col('switchtype'), module: col('module'), desc: col('description'),
        colour: col('cololur', 'colour', 'color'), finish: col('finishtype', 'finish'), input: col('input', 'in'), output: col('output', 'out'),
        remark: col('remark', 'remarks', 'note', 'notes'),
      }
      if (c.type < 0 || c.input < 0) throw new Error('This file does not have the Switch Type and Input columns')
      const text = (r: unknown[], i: number) => (i < 0 ? '' : String(r[i] ?? '').trim())
      const imported: ReportRow[] = table.slice(1)
        .filter(r => r.some(v => String(v ?? '').trim() !== ''))
        .map(r => ({
          id: uid(), date: toIsoDate(c.date < 0 ? '' : r[c.date]), switchType: text(r, c.type), module: text(r, c.module),
          description: text(r, c.desc), colour: text(r, c.colour), finish: text(r, c.finish),
          input: num(c.input < 0 ? 0 : r[c.input]), output: num(c.output < 0 ? 0 : r[c.output]), remark: text(r, c.remark),
        }))
      if (!imported.length) throw new Error('No rows found in the file')
      const replace = window.confirm(`${imported.length} rows found.\n\nOK = replace the table with these rows\nCancel = add them below the current rows`)
      await persist(replace ? imported : [...rows, ...imported])
      toast.success(`${imported.length} rows ${replace ? 'loaded' : 'added'}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not read the Excel file')
    }
  }

  const q = search.trim().toLowerCase()
  const shown = rows.map((r, i) => ({ r, n: i + 1 })).filter(({ r }) =>
    !q || [r.switchType, r.module, r.description, r.colour, r.finish, r.remark ?? ''].some(v => v.toLowerCase().includes(q)))
  const totals = rows.reduce((a, r) => ({ input: a.input + r.input, output: a.output + r.output }), { input: 0, output: 0 })


  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-gray-800">
        <Table2 className="w-4 h-4 text-indigo-400" />
        <span className="text-sm font-semibold text-gray-100">Stock report</span>
        <span className="text-xs text-gray-500">{rows.length} rows{saving ? ' · saving…' : ''}</span>
        <input className="form-input ml-2 max-w-[220px]" placeholder="Search type, module, colour…" value={search} onChange={e => setSearch(e.target.value)} />
        <div className="ml-auto flex flex-wrap gap-2">
          {canEdit && (
            <>
              <button onClick={addRow} className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border border-gray-700 text-gray-100 hover:border-gray-500"><Plus className="w-3.5 h-3.5" />Add row</button>
              <button onClick={() => fileRef.current?.click()} className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border border-gray-700 text-gray-100 hover:border-gray-500"><Upload className="w-3.5 h-3.5" />Import Excel</button>
            </>
          )}
          <button onClick={exportExcel} className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border border-gray-700 text-gray-100 hover:border-gray-500"><Download className="w-3.5 h-3.5" />Download Excel</button>
          <button onClick={onShowOldTable} className="text-xs px-3 py-1.5 rounded-lg border border-amber-700/60 text-amber-300 hover:border-amber-500">Old table</button>
        </div>
        <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) importExcel(f); e.target.value = '' }} />
      </div>

      {loaded && !saved && canEdit && (
        <div className="px-4 py-2 text-xs text-amber-300 bg-amber-900/10 border-b border-gray-800">
          Showing the rows of your Stock report.xlsx. They are saved the first time you change something (or press Add row).
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-gray-800 text-[11px] uppercase tracking-wide text-gray-400">
              {HEADERS.map(h => <th key={h} className={cn('px-2 py-2.5 font-medium whitespace-nowrap', (h === 'Input' || h === 'Output' || h === 'In Stock') && 'text-right')}>{h}</th>)}
              {canEdit && <th className="w-8" />}
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr><td colSpan={12} className="p-10 text-center text-sm text-gray-600">No rows{q ? ' match the search' : ' yet — press Add row or Import Excel'}.</td></tr>
            )}
            {shown.map(({ r, n }) => {
              const inStock = r.input - r.output
              return (
                <tr key={r.id} className="border-b border-gray-800/70 hover:bg-gray-900/40">
                  <td className="px-2 py-2 text-sm text-gray-400 w-12">{n}</td>
                  <td className="w-[130px]"><input type="date" className={cell} disabled={!canEdit} value={r.date} onChange={e => edit(r.id, { date: e.target.value })} /></td>
                  <td>{dropdown(r, 'switchType', 'Switch Type')}</td>
                  <td className="w-20">{dropdown(r, 'module', 'Module')}</td>
                  <td className="min-w-[160px]">{dropdown(r, 'description', 'Description')}</td>
                  <td>{dropdown(r, 'colour', 'Colour')}</td>
                  <td>{dropdown(r, 'finish', 'Finish Type')}</td>
                  <td className="w-24"><input type="number" className={cn(cell, 'text-right text-green-400')} disabled={!canEdit} value={r.input} onChange={e => edit(r.id, { input: num(e.target.value) })} /></td>
                  <td className="w-24"><input type="number" className={cn(cell, 'text-right text-red-400')} disabled={!canEdit} value={r.output} onChange={e => edit(r.id, { output: num(e.target.value) })} /></td>
                  <td className={cn('px-3 py-2 text-sm font-semibold text-right w-24', inStock < 0 ? 'text-red-400' : inStock === 0 ? 'text-amber-300' : 'text-gray-100')}>{inStock}</td>
                  <td className="min-w-[200px]">
                    <input className={cell} disabled={!canEdit} placeholder={canEdit ? 'Write a remark…' : ''} value={r.remark ?? ''} onChange={e => edit(r.id, { remark: e.target.value })} />
                  </td>
                  {canEdit && <td className="px-2"><button onClick={() => removeRow(r.id)} title="Delete row" className="text-gray-600 hover:text-red-400"><Trash2 className="w-3.5 h-3.5" /></button></td>}
                </tr>
              )
            })}
          </tbody>
          {rows.length > 0 && (
            <tfoot>
              <tr className="border-t border-gray-700 text-sm font-semibold text-gray-100">
                <td colSpan={7} className="px-3 py-2.5 text-right text-gray-400">Total</td>
                <td className="px-3 py-2.5 text-right text-green-400">{totals.input}</td>
                <td className="px-3 py-2.5 text-right text-red-400">{totals.output}</td>
                <td className="px-3 py-2.5 text-right">{totals.input - totals.output}</td>
                <td />
                {canEdit && <td />}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  )
}
