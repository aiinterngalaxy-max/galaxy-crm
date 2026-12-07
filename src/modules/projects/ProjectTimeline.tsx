import { useEffect, useRef, useState } from 'react'
import { BellRing, CalendarClock, CheckCircle2, Pencil, Plus, RefreshCw, Trash2, Upload, X } from 'lucide-react'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { Modal } from '../../components/ui/Modal'
import { Input } from '../../components/ui/Input'
import { Textarea } from '../../components/ui/Textarea'
import {
  db, doc, onSnapshot, runTransaction, serverTimestamp,
  addDoc, collection, getDoc, getDocs, query, where,
} from '../../lib/firebase'
import { fetchSoSheet } from '../../lib/soSheetParse'
import { uploadToCloudinary } from '../../lib/cloudinaryUpload'
import { compressForUpload } from '../../lib/uploadCompression'
import { usePushSubscription } from '../../hooks/usePushSubscription'
import {
  approvalBlockers, daysUntil, deliveryPhase, extraBase, hasOpenDelivery, istDateKey,
  quoteKey, quoteLines, reconcileWithQuote,
  type DeliveryItem, type DeliveryPhase, type ProjectDelivery, type QuoteLine,
} from '../../lib/deliveryTimeline'
import { cn } from '../../lib/utils'
import toast from 'react-hot-toast'

const QUOTE_REFRESH_MS = 5 * 60_000

const QUICK_PRODUCTS = ['Door Lock', 'LCD', 'Lights', 'Curtains']

const PHASE_BADGE: Record<DeliveryPhase, { text: string; cls: string }> = {
  approved:  { text: 'Sent - approved',    cls: 'bg-emerald-900/40 text-emerald-300' },
  upcoming:  { text: 'Scheduled',          cls: 'bg-gray-800 text-gray-300' },
  send_soon: { text: 'Send soon',          cls: 'bg-amber-900/40 text-amber-300' },
  today:     { text: 'Cross-check today',  cls: 'bg-indigo-900/50 text-indigo-300' },
  overdue:   { text: 'Overdue',            cls: 'bg-red-900/40 text-red-300' },
}

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`

function formatDay(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-IN', {
    weekday: 'long', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  })
}

interface Props {
  projectId: string
  canManage: boolean
  userName: string
  soLink?: string
}

interface Draft {
  id: string | null
  date: string
  note: string
  items: DeliveryItem[]
}

export function ProjectTimeline({ projectId, canManage, userName, soLink }: Props) {
  const [deliveries, setDeliveries] = useState<ProjectDelivery[]>([])
  const [loadError, setLoadError] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [newItem, setNewItem] = useState('')
  // null until the quotation has been read successfully.
  const [quote, setQuote] = useState<QuoteLine[] | null>(null)
  const [quoteError, setQuoteError] = useState('')
  const [reading, setReading] = useState(false)
  // The last successful read, saved on the project so the list shows at once
  // while a fresh copy (slow for sheets with pictures) is downloading.
  const [saved, setSaved] = useState<{ link: string; lines: QuoteLine[] } | null>(null)
  const [filter, setFilter] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState<string | null>(null)
  const { status: pushStatus, subscribe } = usePushSubscription()
  const today = istDateKey()

  useEffect(() => onSnapshot(
    doc(db, 'projects', projectId),
    snap => {
      setDeliveries((snap.data()?.deliveries as ProjectDelivery[] | undefined) ?? [])
      setSaved((snap.data()?.timelineQuote as { link: string; lines: QuoteLine[] } | undefined) ?? null)
      setLoadError('')
    },
    err => setLoadError(err.message),
  ), [projectId])

  // Every change re-reads the list inside a transaction, so two people ticking
  // at the same time don't overwrite each other.
  async function change(apply: (list: ProjectDelivery[]) => ProjectDelivery[]): Promise<boolean> {
    try {
      await runTransaction(db, async tx => {
        const ref = doc(db, 'projects', projectId)
        const snap = await tx.get(ref)
        const next = apply((snap.data()?.deliveries as ProjectDelivery[] | undefined) ?? [])
        tx.update(ref, { deliveries: next, hasOpenDelivery: hasOpenDelivery(next), updatedAt: serverTimestamp() })
      })
      return true
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save the timeline')
      return false
    }
  }

  // Reads the quotation behind the SO link and clears "Update in quotation" on
  // any extra it now covers.
  async function readQuote(): Promise<QuoteLine[] | null> {
    if (!soLink) return null
    setReading(true)
    try {
      const lines = quoteLines((await fetchSoSheet(soLink)).items)
      setQuote(lines)
      setQuoteError('')
      if (canManage) await syncExtras(lines)
      return lines
    } catch (err) {
      setQuoteError(err instanceof Error ? err.message : 'Could not read the SO link')
      return null
    } finally {
      setReading(false)
    }
  }

  async function syncExtras(lines: QuoteLine[]) {
    let added: string[] = []
    try {
      await runTransaction(db, async tx => {
        const ref = doc(db, 'projects', projectId)
        const snap = await tx.get(ref)
        const current = (snap.data()?.deliveries as ProjectDelivery[] | undefined) ?? []
        const result = reconcileWithQuote(current, lines)
        added = result.added
        const kept = snap.data()?.timelineQuote as { link: string; lines: QuoteLine[] } | undefined
        const fresh = { link: soLink!, lines }
        const quoteChanged = kept?.link !== soLink || JSON.stringify(kept?.lines.map(l => [l.label, l.qty])) !== JSON.stringify(lines.map(l => [l.label, l.qty]))
        if (result.list !== current || quoteChanged) {
          tx.update(ref, {
            ...(result.list !== current ? { deliveries: result.list } : {}),
            ...(quoteChanged ? { timelineQuote: fresh } : {}),
            updatedAt: serverTimestamp(),
          })
        }
      })
      if (added.length) toast.success(`Now in the quotation: ${added.join(', ')}`)
    } catch (err) {
      console.error('[ProjectTimeline] quotation sync failed:', err)
      setQuoteError('Could not save the quotation changes to the timeline')
    }
  }

  // Latest-closure ref so the timer never runs a stale copy.
  const readRef = useRef(readQuote)
  readRef.current = readQuote
  useEffect(() => {
    setQuote(null)
    setQuoteError('')
    setPicked([])
    if (!soLink) return
    const refresh = () => { if (document.visibilityState === 'visible') readRef.current() }
    readRef.current()
    const timer = setInterval(refresh, QUOTE_REFRESH_MS)
    document.addEventListener('visibilitychange', refresh)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', refresh) }
  }, [soLink, projectId])

  // Edits one delivery that is still open.
  const patch = (id: string, apply: (d: ProjectDelivery) => ProjectDelivery) =>
    change(list => list.map(d => d.id === id && d.status !== 'approved' ? apply(d) : d))

  function openForm(existing?: ProjectDelivery, preset: DeliveryItem[] = []) {
    setNewItem('')
    setDraft(existing
      ? { id: existing.id, date: existing.date, note: existing.note, items: existing.items }
      : { id: null, date: '', note: '', items: preset })
    // A fresh read every time, so the list matches the quotation as it is now.
    if (soLink) readQuote()
  }

  function makeExtra(label: string, others: DeliveryItem[]): DeliveryItem {
    const item: DeliveryItem = { id: newId(), label, qty: 1, checked: false, source: 'extra' }
    // With a link that has not been read yet, the starting count is set on the next read.
    if (!soLink || quote) {
      const unsaved = [{ id: '', date: '', note: '', status: 'scheduled' as const, items: others.filter(i => !deliveries.some(d => d.items.some(x => x.id === i.id))) }]
      item.quoteBase = extraBase([...deliveries, ...unsaved], quote ?? [], label)
    }
    return item
  }

  function addExtra(label: string) {
    const clean = label.trim()
    if (!clean) return
    setDraft(d => !d || d.items.some(i => i.source === 'extra' && i.label.toLowerCase() === clean.toLowerCase())
      ? d
      : { ...d, items: [...d.items, makeExtra(clean, d.items)] })
  }

  // The quotation calls an extra by another name: point it at that line.
  function linkToQuote(deliveryId: string, itemId: string, label: string) {
    change(list => list.map(d => d.id !== deliveryId ? d : {
      ...d,
      items: d.items.map(i => {
        if (i.id !== itemId) return i
        const { quoteBase: _, ...rest } = i
        return { ...rest, label, source: 'quotation' as const }
      }),
    }))
  }

  async function saveDraft() {
    if (!draft) return
    // A product typed but not yet added still counts.
    const typed = newItem.trim()
    const items = typed ? [...draft.items, makeExtra(typed, draft.items)] : draft.items
    if (!draft.date) return void toast.error('Pick the delivery date')
    if (items.length === 0) return void toast.error('Add at least one product')
    setSaving(true)
    // Extras that were not on this delivery before: management must add them to the quotation.
    const before = draft.id ? deliveries.find(d => d.id === draft.id)?.items ?? [] : []
    const newExtras = items.filter(i => i.source === 'extra' && !before.some(b => b.id === i.id))
    const ok = draft.id
      ? await patch(draft.id, d => {
          // Moving the date means a fresh cross-check on the new day.
          const moved = d.date !== draft.date
          const next: ProjectDelivery = {
            ...d, date: draft.date, note: draft.note.trim(),
            // Ticks made while this form was open are kept.
            items: items.map(i => ({ ...i, checked: moved ? false : d.items.find(x => x.id === i.id)?.checked ?? i.checked })),
          }
          if (moved) {
            delete next.challanUrl
            delete next.challanUploadedAt
            delete next.challanUploadedByName
          }
          return next
        })
      : await change(list => [...list, {
          id: newId(), date: draft.date, note: draft.note.trim(), items,
          status: 'scheduled' as const, createdByName: userName,
        }])
    setSaving(false)
    if (ok) {
      setDraft(null)
      if (newExtras.length) void notifyExtras(newExtras, draft.date)
      if (quote) syncExtras(quote)
    }
  }

  // Tells management and the project's PM right away that products were added
  // outside the quotation, so the quotation can be updated.
  async function notifyExtras(extras: DeliveryItem[], date: string) {
    try {
      const proj = (await getDoc(doc(db, 'projects', projectId))).data() as { title?: string; projectCode?: string; assignedPM?: string } | undefined
      const managers = await getDocs(query(collection(db, 'users'), where('role', 'in', ['super_admin', 'management'])))
      const ids = new Set(managers.docs.map(d => d.id))
      if (proj?.assignedPM) ids.add(proj.assignedPM)
      const name = proj?.title || proj?.projectCode || 'Project'
      const list = extras.map(i => i.label).join(', ')
      await Promise.all([...ids].map(uid => addDoc(collection(db, 'notifications'), {
        recipientId: uid, type: 'delivery_due',
        title: `Update quotation: ${name}`,
        body: `${userName || 'Someone'} added extra product${extras.length > 1 ? 's' : ''} to the ${date} delivery that ${extras.length > 1 ? 'are' : 'is'} not in the quotation: ${list}. Please update the quotation.`,
        relatedEntityType: 'project', relatedEntityId: projectId,
        isRead: false, createdAt: serverTimestamp(),
      })))
    } catch (err) {
      console.error('Extra-product alert failed', err)
    }
  }

  async function uploadChallan(delivery: ProjectDelivery, file: File) {
    if (!file.type.startsWith('image/') && !file.type.includes('pdf')) {
      return void toast.error('Upload a photo or PDF of the challan')
    }
    setUploading(delivery.id)
    try {
      const { blob } = await compressForUpload(file)
      const { url } = await uploadToCloudinary(blob, file.name)
      const ok = await patch(delivery.id, d => ({
        ...d, challanUrl: url, challanUploadedByName: userName, challanUploadedAt: new Date().toISOString(),
      }))
      if (ok) toast.success('Challan uploaded')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Challan upload failed')
    } finally {
      setUploading(null)
    }
  }

  async function approve(delivery: ProjectDelivery) {
    let refused: string[] = []
    const ok = await patch(delivery.id, d => {
      // Checked again against the saved copy, not just what is on screen.
      refused = approvalBlockers(d)
      return refused.length ? d : { ...d, status: 'approved', approvedByName: userName, approvedAt: new Date().toISOString() }
    })
    if (!ok) return
    if (refused.length) toast.error(refused.join('. '))
    else toast.success('Approved - products can be sent')
  }

  // Open deliveries first (nearest date on top), then sent ones, newest first.
  const sorted = [...deliveries].sort((a, b) =>
    a.status !== b.status ? (a.status === 'approved' ? 1 : -1)
      : a.status === 'approved' ? b.date.localeCompare(a.date) : a.date.localeCompare(b.date))

  const shown = quote ?? (saved && saved.link === soLink ? saved.lines : null)
  const visible = (shown ?? []).filter(l => l.label.toLowerCase().includes(filter.trim().toLowerCase()))
  const chosen = (shown ?? []).filter(l => picked.includes(l.keys[0]))
  const scheduledQty = (line: QuoteLine) => deliveries.flatMap(d => d.items)
    .filter(i => i.source !== 'extra' && line.keys.includes(quoteKey(i.label)))
    .reduce((sum, i) => sum + i.qty, 0)

  function scheduleChosen() {
    openForm(undefined, chosen.map(l => ({ id: newId(), label: l.label, qty: l.qty, checked: false, source: 'quotation' as const })))
    setPicked([])
  }

  return (
    <div data-tour="project-timeline">
      <div className="flex items-center justify-between gap-2 flex-wrap mb-3">
        <h2 className="section-header">Timeline</h2>
        <div className="flex items-center gap-2">
          {soLink && (
            <Button size="sm" variant="secondary" loading={reading} icon={<RefreshCw className="w-3.5 h-3.5" />} onClick={() => readQuote()}>
              Refresh quotation
            </Button>
          )}
          {(pushStatus === 'default' || pushStatus === 'subscribing') && (
            <Button size="sm" variant="secondary" loading={pushStatus === 'subscribing'}
              icon={<BellRing className="w-3.5 h-3.5" />} onClick={subscribe}>
              Phone alerts
            </Button>
          )}
          {canManage && (
            <Button size="sm" variant="secondary" icon={<Plus className="w-3.5 h-3.5" />} onClick={scheduleChosen}>
              Add Delivery
            </Button>
          )}
        </div>
      </div>

      {quoteError && <p className="text-sm text-red-400 mb-2">Quotation not read: {quoteError}</p>}

      {soLink && (
        <Card className="mb-2">
          <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
            <p className="text-sm font-semibold text-gray-100">Products in quotation{shown ? ` (${shown.length})` : ''}</p>
            {reading && <p className="text-xs text-amber-300">Reading the SO sheet… large sheets can take 30 seconds</p>}
          </div>
          {shown && shown.length > 8 && <Input placeholder="Search products" value={filter} onChange={e => setFilter(e.target.value)} />}
          {shown && (
            <ul className="mt-2 max-h-72 overflow-y-auto">
              {visible.map(l => {
                const key = l.keys[0]
                const already = scheduledQty(l)
                return (
                  <li key={key}>
                    <label className={cn('flex items-start gap-2 text-sm py-1', canManage && 'cursor-pointer')}>
                      {canManage && (
                        <input type="checkbox" className="w-4 h-4 mt-0.5 shrink-0 accent-amber-500" checked={picked.includes(key)}
                          onChange={e => setPicked(p => e.target.checked ? [...p, key] : p.filter(k => k !== key))} />
                      )}
                      <span className="flex-1 min-w-0 text-gray-200">{l.label}</span>
                      {already > 0 && <span className="text-xs text-emerald-400 shrink-0">{already} on timeline</span>}
                      <span className="text-xs text-gray-400 shrink-0">× {l.qty}</span>
                    </label>
                  </li>
                )
              })}
              {visible.length === 0 && <li className="text-xs text-gray-500 py-1">No matching product.</li>}
            </ul>
          )}
          {!shown && !reading && !quoteError && <p className="text-xs text-gray-500">Not read yet. Press Refresh quotation.</p>}
          {canManage && chosen.length > 0 && (
            <div className="mt-2">
              <Button size="sm" icon={<CalendarClock className="w-3.5 h-3.5" />} onClick={scheduleChosen}>
                Schedule delivery ({chosen.length})
              </Button>
            </div>
          )}
        </Card>
      )}
      {!soLink && <p className="text-sm text-amber-300 mb-2">Add the SO link with "Upload SO Link" at the top of the page to list the quotation products here.</p>}

      {loadError && <p className="text-sm text-red-400 mb-2">Could not load the timeline: {loadError}</p>}

      {sorted.length === 0 && !loadError && (
        <Card>
          <p className="text-sm text-gray-500 text-center py-3">
            No deliveries scheduled. Add one when the client asks for products on a later date.
          </p>
        </Card>
      )}

      <div className="space-y-2">
        {sorted.map(d => {
          const phase = deliveryPhase(d, today)
          const open = d.status !== 'approved'
          const checkDay = open && daysUntil(d.date, today) <= 0
          const blockers = open ? approvalBlockers(d, today) : []
          const ticked = d.items.filter(i => i.checked).length
          return (
            <Card key={d.id}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <CalendarClock className="w-4 h-4 text-gray-400 shrink-0" />
                    <span className="font-semibold text-gray-100">{formatDay(d.date)}</span>
                    <span className={cn('text-xs px-2 py-0.5 rounded-full', PHASE_BADGE[phase].cls)}>{PHASE_BADGE[phase].text}</span>
                    <span className="text-xs text-gray-500">{ticked}/{d.items.length} ticked</span>
                  </div>
                  {d.note && <p className="text-sm text-gray-400 mt-1 whitespace-pre-wrap">{d.note}</p>}
                </div>
                {canManage && open && (
                  <div className="flex gap-1 shrink-0">
                    <button type="button" aria-label="Edit delivery" className="p-1.5 text-gray-500 hover:text-gray-200" onClick={() => openForm(d)}>
                      <Pencil className="w-4 h-4" />
                    </button>
                    <button type="button" aria-label="Delete delivery" className="p-1.5 text-gray-500 hover:text-red-400"
                      onClick={() => { if (window.confirm(`Delete the delivery for ${formatDay(d.date)}?`)) change(list => list.filter(x => x.id !== d.id)) }}>
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                )}
              </div>

              <ul className="mt-3 space-y-1">
                {d.items.map(item => (
                  <li key={item.id} className="flex items-center gap-2 flex-wrap">
                    <label className={cn('flex items-center gap-2 text-sm py-1', canManage && checkDay ? 'cursor-pointer' : 'opacity-70')}>
                      <input type="checkbox" className="w-4 h-4 accent-amber-500" checked={item.checked}
                        disabled={!canManage || !checkDay}
                        onChange={e => {
                          const checked = e.target.checked
                          patch(d.id, x => ({ ...x, items: x.items.map(i => i.id === item.id ? { ...i, checked } : i) }))
                        }} />
                      <span className={cn('text-gray-200', item.checked && 'line-through text-gray-500')}>{item.label}</span>
                      <span className="text-xs text-gray-500">× {item.qty}</span>
                    </label>
                    {item.source === 'extra' && (
                      <span className="text-xs px-2 py-0.5 rounded-full bg-red-900/40 text-red-300">Update in quotation</span>
                    )}
                    {item.source === 'extra' && canManage && quote && quote.length > 0 && (
                      <select aria-label={`Quotation line for ${item.label}`} value=""
                        className="max-w-[11rem] bg-gray-900 border border-gray-700 rounded-lg px-1.5 py-0.5 text-xs text-gray-400"
                        onChange={e => { if (e.target.value) linkToQuote(d.id, item.id, e.target.value) }}>
                        <option value="">Already there as…</option>
                        {quote.map(l => <option key={l.keys[0]} value={l.label}>{l.label}</option>)}
                      </select>
                    )}
                  </li>
                ))}
              </ul>

              <div className="mt-3 flex items-center gap-3 flex-wrap">
                {d.challanUrl && (
                  <a href={d.challanUrl} target="_blank" rel="noreferrer" className="text-sm text-indigo-400 underline">
                    View challan{d.challanUploadedByName ? ` (${d.challanUploadedByName})` : ''}
                  </a>
                )}
                {canManage && checkDay && (
                  <label className="inline-flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-lg border border-gray-700 text-gray-200 cursor-pointer hover:border-gray-500">
                    <Upload className="w-3.5 h-3.5" />
                    {uploading === d.id ? 'Uploading…' : d.challanUrl ? 'Replace challan photo' : 'Upload challan photo'}
                    <input type="file" accept="image/*,application/pdf" className="hidden" disabled={uploading !== null}
                      onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) uploadChallan(d, f) }} />
                  </label>
                )}
                {canManage && open && (
                  <Button size="sm" variant="secondary" icon={<Plus className="w-3.5 h-3.5" />} onClick={() => openForm(d)}>
                    Extra product
                  </Button>
                )}
                {canManage && open && (
                  <Button size="sm" disabled={blockers.length > 0} icon={<CheckCircle2 className="w-3.5 h-3.5" />} onClick={() => approve(d)}>
                    Approve &amp; Send
                  </Button>
                )}
                {!open && (
                  <span className="text-xs text-emerald-400">
                    Approved by {d.approvedByName || 'unknown'}{d.approvedAt ? ` on ${formatDay(istDateKey(new Date(d.approvedAt)))}` : ''}
                  </span>
                )}
              </div>
              {canManage && blockers.length > 0 && <p className="text-xs text-gray-500 mt-2">{blockers.join(' · ')}</p>}
            </Card>
          )
        })}
      </div>

      <Modal open={draft !== null} onClose={() => setDraft(null)} title={draft?.id ? 'Edit Delivery' : 'Add Delivery'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDraft(null)}>Cancel</Button>
            <Button loading={saving} onClick={saveDraft}>Save</Button>
          </>
        }>
        {draft && (
          <div className="space-y-4">
            <Input label="Delivery date" type="date" min={draft.id ? undefined : today} value={draft.date}
              onChange={e => setDraft({ ...draft, date: e.target.value })} />
            <Textarea label="What the client said" placeholder="e.g. We will coordinate, send products next Monday"
              value={draft.note} onChange={e => setDraft({ ...draft, note: e.target.value })} />
            <div>
              <p className="text-sm text-gray-300 mb-2">Products to send</p>
              {draft.items.length === 0 && (
                <p className="text-xs text-gray-500 mb-2">
                  Nothing added yet. For quotation products, close this, tick them under "Products in quotation" and press Schedule delivery.
                </p>
              )}
              <div className="space-y-1.5">
                {draft.items.map(item => (
                  <div key={item.id} className="flex items-center gap-2">
                    <span className="flex-1 min-w-0 text-sm text-gray-200">
                      {item.label}
                      {item.source === 'extra' && <span className="ml-2 text-xs text-red-300">Update in quotation</span>}
                    </span>
                    <input type="number" min={1} aria-label={`Quantity of ${item.label}`} value={item.qty}
                      className="w-20 bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-sm text-gray-100"
                      onChange={e => {
                        const qty = Math.max(1, Number(e.target.value) || 1)
                        setDraft({ ...draft, items: draft.items.map(i => i.id === item.id ? { ...i, qty } : i) })
                      }} />
                    <button type="button" aria-label={`Remove ${item.label}`} className="p-1 text-gray-500 hover:text-red-400"
                      onClick={() => setDraft({ ...draft, items: draft.items.filter(i => i.id !== item.id) })}>
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div>
              <p className="text-sm text-gray-300 mb-1">Extra product asked by the client</p>
              <p className="text-xs text-gray-500 mb-2">Not in the quotation. It stays marked "Update in quotation" until the quotation includes it.</p>
              <div className="flex gap-2">
                <div className="flex-1">
                  <Input placeholder="Type the extra product and press Enter" value={newItem}
                    onChange={e => setNewItem(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addExtra(newItem); setNewItem('') } }} />
                </div>
                <Button variant="secondary" onClick={() => { addExtra(newItem); setNewItem('') }}>Add extra</Button>
              </div>
              <div className="flex flex-wrap gap-1.5 mt-2">
                {QUICK_PRODUCTS.map(p => (
                  <button key={p} type="button" onClick={() => addExtra(p)}
                    className="text-xs px-2 py-1 rounded-full border border-gray-700 text-gray-300 hover:border-gray-500">+ {p}</button>
                ))}
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
