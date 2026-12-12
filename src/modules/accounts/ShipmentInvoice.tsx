import { useEffect, useRef, useState } from 'react'
import { ExternalLink, FileUp, Languages, Loader2, Plus, Trash2, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { Button } from '../../components/ui/Button'
import { cn } from '../../lib/utils'
import { useAuth } from '../../contexts/AuthContext'
import { db, doc, runTransaction, updateDoc, uploadFileResumable } from '../../lib/firebase'
import { describeUploadError } from '../../lib/uploadDiagnostics'
import { parseCiFile, parseCiColumns, readCiGrid, type CiGrid } from './ciParse'
import { parseCiPdf } from './ciPdf'
import { hasChinese, translateToEnglish } from './ciTranslate'
import { loadOrderLines } from './orderLines'
import {
  allocationsOf, ciDraftsFromRead, ciDraftsFromSaved, cleanCiDrafts, ciLabel,
  type CiDraft, type CiInvoice, type Shipment,
} from './shipments'

const COLLECTION = 'fedexShipments'
const ACCEPT = '.xlsx,.xls,.csv,.pdf'
const isPdf = (name: string) => /\.pdf$/i.test(name)

/** What is being reviewed: a freshly read file, or the lines of an invoice already saved. */
interface Review {
  /** Set while reviewing a new file; absent when editing a saved invoice. */
  file?: File
  buf?: ArrayBuffer
  invoiceId: string
  fileName: string
  sheetName?: string
  headerFound?: boolean
  sheetIndex?: number
  /** Something to tell the person, e.g. a packing list page that was left out. */
  note?: string
  /** The PDF shown beside the table so each line can be checked against it. */
  previewUrl?: string
  /** Where the lines came from, so the person knows how far to trust them. */
  source?: string
  /** The total quantity the invoice itself states, to check the lines against. */
  statedTotal?: number
  drafts: CiDraft[]
}

const newId = () => `ci-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
const totalQty = (drafts: CiDraft[]) => drafts.reduce((n, d) => n + (Number(d.qty.replace(/,/g, '')) || 0), 0)

/**
 * The supplier invoice for this shipment: upload the Excel/CSV, check the product lines that were read,
 * add what we call each one, and confirm. Nothing is saved until Confirm.
 */
export function ShipmentInvoice({ shipment: s }: { shipment: Shipment }) {
  const { user } = useAuth()
  const invoices = s.invoices ?? []
  const [review, setReview] = useState<Review | null>(null)
  const [reading, setReading] = useState(false)
  const [readingMsg, setReadingMsg] = useState('')
  const [saving, setSaving] = useState(false)
  const [grid, setGrid] = useState<CiGrid | null>(null)
  const [cols, setCols] = useState({ name: -1, qty: -1 })
  const [removing, setRemoving] = useState<string | null>(null)
  const [uploading, setUploading] = useState<string[]>([])
  const [dragging, setDragging] = useState(false)
  const [translating, setTranslating] = useState(false)
  const [translateNote, setTranslateNote] = useState('')
  const [showEnglish, setShowEnglish] = useState(true)
  const [suggestions, setSuggestions] = useState<string[]>([])
  const [suggestError, setSuggestError] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)

  // "Our name" can be typed freely; the picked customers' order lines are offered as suggestions.
  const customerKey = allocationsOf(s).filter(a => a.kind === 'customer').map(a => a.id).join(',')
  useEffect(() => {
    if (!review) return
    let cancelled = false
    setSuggestError('')
    Promise.all(customerKey.split(',').filter(Boolean).map(id => loadOrderLines(id))).then(
      lists => { if (!cancelled) setSuggestions([...new Set(lists.flat().map(l => l.name))].sort((a, b) => a.localeCompare(b))) },
      err => {
        console.error('[shipments] loading order lines for CI suggestions failed', err)
        if (!cancelled) setSuggestError('Could not load the customer\'s order lines for suggestions. You can still type a name.')
      },
    )
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review ? 'open' : '', customerKey])

  const previewUrl = review?.previewUrl
  useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl) }, [previewUrl])

  const listId = `ci-our-names-${s.id}`

  /**
   * English for the lines written in Chinese, only when there are any. The supplier's text is kept as it
   * is and the English shows under it as a hint; if the AI cannot be reached the lines stay as read.
   */
  const translateDrafts = async (invoiceId: string, drafts: CiDraft[]) => {
    const items = drafts.filter(d => !d.englishText && hasChinese(d.supplierText)).map(d => ({ id: d.id, text: d.supplierText }))
    if (!items.length) return
    setTranslating(true)
    setTranslateNote('')
    try {
      const { found, error } = await translateToEnglish(items)
      setReview(r => (r && r.invoiceId === invoiceId
        ? { ...r, drafts: r.drafts.map(d => (found[d.id] ? { ...d, englishText: found[d.id] } : d)) }
        : r))
      const missed = items.filter(i => !found[i.id]).length
      if (error) setTranslateNote(`Could not translate: ${error}`)
      else if (missed) setTranslateNote(`${missed} line${missed === 1 ? '' : 's'} could not be translated reliably and keep the supplier's text only.`)
    } finally {
      setTranslating(false)
    }
  }

  const pickFile = async (file: File | undefined) => {
    if (fileInput.current) fileInput.current.value = ''
    if (!file) return
    if (!/\.(xlsx|xls|csv|pdf)$/i.test(file.name)) {
      toast.error('Upload the invoice as an Excel (.xlsx, .xls), CSV or PDF file.')
      return
    }
    setReading(true)
    setGrid(null)
    try {
      const buf = await file.arrayBuffer()
      if (isPdf(file.name)) {
        const read = await parseCiPdf(buf, {
          allowOcr: true,
          onProgress: (n, of) => setReadingMsg(`Scanned PDF: reading page ${n} of ${of}…`),
        })
        const drafts = ciDraftsFromRead(read.lines)
        const invoiceId = newId()
        setReview({
          file, invoiceId, fileName: file.name, note: read.note, headerFound: read.headerFound,
          source: read.via === 'ocr' ? 'OCR from a scanned PDF' : 'PDF text',
          previewUrl: URL.createObjectURL(file), drafts,
        })
        void translateDrafts(invoiceId, drafts)
        return
      }
      const read = await parseCiFile(buf)
      const drafts = ciDraftsFromRead(read.lines)
      const invoiceId = newId()
      setReview({
        file, buf, invoiceId, fileName: file.name, sheetName: read.sheetName, source: /\.csv$/i.test(file.name) ? 'CSV' : 'Excel',
        sheetIndex: read.sheetIndex, headerFound: read.headerFound, statedTotal: read.statedTotal, drafts,
      })
      void translateDrafts(invoiceId, drafts)
      if (!read.lines.length) setGrid(await readCiGrid(buf, read.sheetIndex))
    } catch (err) {
      console.error('[shipments] reading the invoice failed', err)
      toast.error(err instanceof Error ? err.message : 'Could not read the invoice')
    } finally {
      setReading(false)
      setReadingMsg('')
    }
  }

  const readChosenColumns = async () => {
    if (!review?.buf || review.sheetIndex === undefined || cols.name < 0 || cols.qty < 0 || cols.name === cols.qty) {
      toast.error('Pick one column for the product and a different one for the quantity')
      return
    }
    try {
      const lines = await parseCiColumns(review.buf, review.sheetIndex, cols.name, cols.qty)
      if (!lines.length) { toast.error('No rows with a quantity above 0 in those columns'); return }
      const drafts = ciDraftsFromRead(lines)
      setReview({ ...review, drafts })
      setGrid(null)
      void translateDrafts(review.invoiceId, drafts)
    } catch (err) {
      console.error('[shipments] reading chosen columns failed', err)
      toast.error('Could not read those columns')
    }
  }

  const setDraft = (id: string, patch: Partial<CiDraft>) =>
    setReview(r => r && { ...r, drafts: r.drafts.map(d => (d.id === id ? { ...d, ...patch } : d)) })

  /** Puts the uploaded file's link on its invoice. Reads the latest list first so a concurrent edit is not lost. */
  const attachFile = (invoiceId: string, fileUrl: string) =>
    runTransaction(db, async tx => {
      const ref = doc(db, COLLECTION, s.id)
      const current = ((await tx.get(ref)).data()?.invoices ?? []) as CiInvoice[]
      tx.update(ref, { invoices: current.map(i => (i.id === invoiceId ? { ...i, fileUrl } : i)) })
    })

  /** The file goes up after the lines are saved, so a blocked or slow upload can never hold the lines back. */
  const uploadInBackground = (invoiceId: string, file: File, fileName: string) => {
    const safe = fileName.replace(/[^\w.-]+/g, '_')
    setUploading(u => [...u, invoiceId])
    uploadFileResumable(`fedexShipments/${s.id}/invoices/${Date.now()}-${safe}`, file)
      .then(url => attachFile(invoiceId, url))
      .catch(err => {
        console.error('[shipments] uploading the invoice file failed', err)
        toast(`Invoice lines are saved, but the file could not be uploaded: ${describeUploadError(err)}`, { icon: '⚠️', duration: 12000 })
      })
      .finally(() => setUploading(u => u.filter(x => x !== invoiceId)))
  }

  const confirm = async () => {
    if (!review) return
    const { lines, error } = cleanCiDrafts(review.drafts)
    if (error) { toast.error(error); return }
    if (!lines.length) { toast.error('There are no product lines to save'); return }
    setSaving(true)
    // A write the database cannot reach is held without an error, so say so instead of looking frozen.
    const slow = setTimeout(() => toast('Still saving. The connection to the database looks slow or blocked.', { icon: '⏳', duration: 8000 }), 15000)
    try {
      const existing = invoices.find(i => i.id === review.invoiceId)
      const invoice: CiInvoice = existing
        ? { ...existing, lines }
        : { id: review.invoiceId, fileName: review.fileName, uploadedAt: Date.now(), uploadedBy: user?.name ?? '', lines }
      const next = existing ? invoices.map(i => (i.id === invoice.id ? invoice : i)) : [...invoices, invoice]
      await updateDoc(doc(db, COLLECTION, s.id), { invoices: next })
      toast.success(existing ? 'Invoice lines updated' : 'Invoice lines saved')
      if (!existing && review.file) uploadInBackground(invoice.id, review.file, review.fileName)
      setReview(null)
      setGrid(null)
    } catch (err) {
      console.error('[shipments] saving the invoice failed', err)
      toast.error(err instanceof Error ? `Could not save the invoice: ${err.message}` : 'Could not save the invoice')
    } finally {
      clearTimeout(slow)
      setSaving(false)
    }
  }

  const remove = async (id: string) => {
    try {
      await updateDoc(doc(db, COLLECTION, s.id), { invoices: invoices.filter(i => i.id !== id) })
      toast.success('Invoice removed')
    } catch (err) {
      console.error('[shipments] removing the invoice failed', err)
      toast.error('Could not remove the invoice')
    } finally {
      setRemoving(null)
    }
  }

  const field = 'h-8 rounded-lg bg-gray-900 border border-gray-700 px-2.5 text-sm text-gray-100 placeholder-gray-600 focus:outline-none focus:border-gold-500 disabled:opacity-40'

  return (
    <section
      aria-label="Supplier invoice"
      className={cn('rounded-xl border p-3 space-y-3 transition-colors', dragging ? 'border-gold-500 bg-gold-500/5' : 'border-gray-800')}
      onDragOver={e => { if (!review && !reading) { e.preventDefault(); setDragging(true) } }}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false) }}
      onDrop={e => {
        e.preventDefault()
        setDragging(false)
        if (review || reading) return
        const files = [...e.dataTransfer.files]
        if (files.length > 1) toast('Reading the first file. Drop the others one at a time.', { icon: 'ℹ️' })
        void pickFile(files[0])
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[10px] uppercase tracking-wider text-gray-600">Supplier invoice (CI)</h3>
        {!review && (
          <>
            <Button variant="secondary" size="sm" onClick={() => fileInput.current?.click()} disabled={reading}
              icon={reading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileUp className="w-3.5 h-3.5" />}>
              {reading ? (readingMsg || 'Reading…') : 'Upload invoice'}
            </Button>
            <input ref={fileInput} type="file" accept={ACCEPT} className="hidden" aria-label="Upload supplier invoice"
              onChange={e => void pickFile(e.target.files?.[0])} />
          </>
        )}
      </div>

      {!review && !invoices.length && (
        <p className="text-xs text-gray-500">Upload or drop the supplier's invoice (Excel, CSV or PDF) to list the products and quantities that came in this shipment.</p>
      )}

      {!review && invoices.map(inv => (
        <div key={inv.id} className="rounded-lg border border-gray-800 p-2.5 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            {inv.fileUrl ? (
              <a href={inv.fileUrl} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-sm text-gold-400 hover:text-gold-300 min-w-0">
                <span className="truncate">{inv.fileName}</span><ExternalLink className="w-3.5 h-3.5 shrink-0" />
              </a>
            ) : (
              <span className="text-sm text-gray-300 min-w-0 truncate" title="The file could not be uploaded, so only the lines are saved">
                {inv.fileName} <span className="text-[11px] text-amber-400">{uploading.includes(inv.id) ? '(uploading file…)' : '(file not stored)'}</span>
              </span>
            )}
            <span className="flex items-center gap-2 shrink-0">
              <span className="text-[11px] text-gray-500">{inv.lines.length} lines · {inv.lines.reduce((n, l) => n + l.qty, 0)} pieces</span>
              <Button variant="ghost" size="sm" onClick={() => setReview({ invoiceId: inv.id, fileName: inv.fileName, drafts: ciDraftsFromSaved(inv.lines) })}>Edit lines</Button>
              {removing === inv.id ? (
                <span className="flex gap-1.5">
                  <Button variant="danger" size="sm" onClick={() => void remove(inv.id)}>Remove</Button>
                  <Button variant="secondary" size="sm" onClick={() => setRemoving(null)}>Cancel</Button>
                </span>
              ) : (
                <button type="button" aria-label={`Remove ${inv.fileName}`} onClick={() => setRemoving(inv.id)} className="p-1 text-gray-500 hover:text-red-400">
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
            </span>
          </div>
          <ul className="text-xs text-gray-400 space-y-0.5">
            {inv.lines.map(l => (
              <li key={l.id} className="flex justify-between gap-3">
                <span className="min-w-0 truncate">{ciLabel(l)}{l.ourName && l.supplierText ? <span className="text-gray-600"> · {l.supplierText}</span> : null}{l.englishText ? <span className="text-gray-600"> · {l.englishText}</span> : null}</span>
                <span className="shrink-0 text-gray-300">× {l.qty}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}

      {review && (
        <div className="space-y-2">
          <p className="text-xs text-gray-400">
            {review.file
              ? <>Read from <span className="text-gray-200">{review.fileName}</span>{review.sheetName ? <> (sheet “{review.sheetName}”)</> : null}. Check every line against the invoice before confirming.</>
              : <>Editing the lines of <span className="text-gray-200">{review.fileName}</span>.</>}
          </p>
          {review.note && <p className="text-xs text-amber-400">{review.note}</p>}
          {review.file && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
              {review.source && (
                <span className={cn('rounded-full border px-2 py-0.5',
                  review.source.startsWith('OCR') ? 'border-amber-700/60 text-amber-400' : 'border-gray-700 text-gray-400')}>
                  Read from: {review.source}
                </span>
              )}
              {review.statedTotal !== undefined && (() => {
                const sum = totalQty(review.drafts)
                const ok = Math.abs(sum - review.statedTotal) < 1e-9
                return (
                  <span className={ok ? 'text-green-400' : 'text-amber-400'}>
                    {ok
                      ? `Lines add up to ${sum} pieces, matching the invoice's total ✓`
                      : `Lines add up to ${sum} pieces, but the invoice says ${review.statedTotal}. Check for a missing or wrong line.`}
                  </span>
                )
              })()}
            </div>
          )}
          {(translating || translateNote || review.drafts.some(d => d.englishText) || review.drafts.some(d => !d.englishText && hasChinese(d.supplierText))) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-gray-500">
              {translating && <span className="flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" /> Translating the Chinese lines…</span>}
              {!translating && translateNote && <span className="text-amber-400">{translateNote}</span>}
              {!translating && review.drafts.some(d => !d.englishText && hasChinese(d.supplierText)) && (
                <button type="button" className="flex items-center gap-1 text-gold-400 hover:text-gold-300"
                  onClick={() => void translateDrafts(review.invoiceId, review.drafts)}>
                  <Languages className="w-3.5 h-3.5" /> Translate to English
                </button>
              )}
              {review.drafts.some(d => d.englishText) && (
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={showEnglish} onChange={e => setShowEnglish(e.target.checked)} /> Show English
                </label>
              )}
            </div>
          )}
          {review.previewUrl && !review.drafts.length && (
            <p className="text-xs text-amber-400">
              {review.headerFound === false ? 'Could not find the table in this PDF. ' : 'No product lines were found. '}
              Add the lines by hand from the PDF shown beside the table.
            </p>
          )}

          {grid && (
            <div className="rounded-lg border border-amber-700/50 bg-amber-900/10 p-2.5 space-y-2">
              <p className="text-xs text-amber-400">
                {review.headerFound
                  ? 'No product lines were found under the headings.'
                  : 'Could not find the Quantity and product headings.'} Pick the columns, or add the lines by hand below.
              </p>
              <div className="overflow-x-auto max-h-40 overflow-y-auto">
                <table className="text-[11px] text-gray-400">
                  <tbody>
                    {grid.rows.slice(0, 14).map((row, r) => (
                      <tr key={r}>{Array.from({ length: grid.columns }, (_, c) => (
                        <td key={c} className="border border-gray-800 px-1.5 py-0.5 max-w-[12rem] truncate">{row[c]}</td>
                      ))}</tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {(['name', 'qty'] as const).map(k => (
                  <label key={k} className="flex items-center gap-1.5 text-xs text-gray-400">
                    {k === 'name' ? 'Product column' : 'Quantity column'}
                    <select aria-label={k === 'name' ? 'Product column' : 'Quantity column'} value={cols[k]} className={cn(field, 'w-24')}
                      onChange={e => setCols(c => ({ ...c, [k]: Number(e.target.value) }))}>
                      <option value={-1}>—</option>
                      {Array.from({ length: grid.columns }, (_, c) => <option key={c} value={c}>{c + 1}</option>)}
                    </select>
                  </label>
                ))}
                <Button size="sm" variant="secondary" onClick={() => void readChosenColumns()}>Read these columns</Button>
              </div>
            </div>
          )}

          {suggestError && <p className="text-xs text-amber-400">{suggestError}</p>}
          <datalist id={listId}>{suggestions.map(n => <option key={n} value={n} />)}</datalist>

          <div className={cn(review.previewUrl && 'grid gap-3 lg:grid-cols-2 items-start')}>
          {review.previewUrl && (
            <iframe src={review.previewUrl} title="Supplier invoice PDF" className="order-last lg:order-none lg:col-start-2 lg:row-start-1 w-full h-[32rem] rounded-lg border border-gray-800 bg-white" />
          )}
          <div className="overflow-x-auto lg:col-start-1 lg:row-start-1">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wider text-gray-600">
                  <th className="pr-2 pb-1 font-normal">Supplier's text</th>
                  <th className="pr-2 pb-1 font-normal">Our name</th>
                  <th className="pr-2 pb-1 font-normal w-20">Qty</th>
                  <th className="w-7" />
                </tr>
              </thead>
              <tbody>
                {review.drafts.map(d => (
                  <tr key={d.id}>
                    <td className="pr-2 py-0.5 align-middle">
                      {d.manual
                        ? <input aria-label="Supplier's text" value={d.supplierText} placeholder="Product as on the invoice" className={cn(field, 'w-full min-w-[12rem]')}
                            onChange={e => setDraft(d.id, { supplierText: e.target.value })} />
                        : <span className="block text-gray-300 min-w-[12rem]">{d.supplierText}</span>}
                      {showEnglish && d.englishText && (
                        <span className="block text-[11px] text-gray-500">{d.englishText} <span className="text-gray-600">· AI translation</span></span>
                      )}
                    </td>
                    <td className="pr-2 py-0.5">
                      <input aria-label={`Our name for ${d.supplierText || 'new row'}`} list={listId} value={d.ourName} placeholder="Our product name"
                        className={cn(field, 'w-full min-w-[12rem]')} onChange={e => setDraft(d.id, { ourName: e.target.value })} />
                    </td>
                    <td className="pr-2 py-0.5">
                      <input aria-label={`Quantity of ${d.supplierText || d.ourName || 'new row'}`} value={d.qty} inputMode="decimal" className={cn(field, 'w-20')}
                        onChange={e => setDraft(d.id, { qty: e.target.value })} />
                    </td>
                    <td>
                      <button type="button" aria-label={`Remove ${d.supplierText || d.ourName || 'row'}`} className="w-7 h-8 flex items-center justify-center text-gray-500 hover:text-red-400"
                        onClick={() => setReview(r => r && { ...r, drafts: r.drafts.filter(x => x.id !== d.id) })}>
                        <X className="w-4 h-4" />
                      </button>
                    </td>
                  </tr>
                ))}
                {!review.drafts.length && (
                  <tr><td colSpan={4} className="py-2 text-xs text-gray-500">No lines yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            <button type="button" className="flex items-center gap-1 text-xs text-gold-400 hover:text-gold-300"
              onClick={() => setReview(r => r && { ...r, drafts: [...r.drafts, { id: newId(), supplierText: '', ourName: '', qty: '', manual: true }] })}>
              <Plus className="w-3.5 h-3.5" /> Add line
            </button>
            <span className="text-xs text-gray-500">{review.drafts.length} lines · {totalQty(review.drafts)} pieces</span>
          </div>

          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="sm" disabled={saving} onClick={() => { setReview(null); setGrid(null) }}>Cancel</Button>
            <Button size="sm" disabled={saving} onClick={() => void confirm()}>{saving ? 'Saving…' : review.file ? 'Confirm and save' : 'Save'}</Button>
          </div>
        </div>
      )}
    </section>
  )
}
