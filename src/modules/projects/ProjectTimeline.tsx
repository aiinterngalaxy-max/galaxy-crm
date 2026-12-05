import { useEffect, useState } from 'react'
import { BellRing, CalendarClock, CheckCircle2, Pencil, Plus, Trash2, Upload, X } from 'lucide-react'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { Modal } from '../../components/ui/Modal'
import { Input } from '../../components/ui/Input'
import { Textarea } from '../../components/ui/Textarea'
import {
  db, collection, doc, getDocs, onSnapshot, runTransaction, serverTimestamp,
} from '../../lib/firebase'
import { uploadToCloudinary } from '../../lib/cloudinaryUpload'
import { compressForUpload } from '../../lib/uploadCompression'
import { usePushSubscription } from '../../hooks/usePushSubscription'
import {
  approvalBlockers, daysUntil, deliveryPhase, hasOpenDelivery, istDateKey,
  type DeliveryItem, type DeliveryPhase, type ProjectDelivery,
} from '../../lib/deliveryTimeline'
import { cn } from '../../lib/utils'
import toast from 'react-hot-toast'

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
}

interface Draft {
  id: string | null
  date: string
  note: string
  items: DeliveryItem[]
}

export function ProjectTimeline({ projectId, canManage, userName }: Props) {
  const [deliveries, setDeliveries] = useState<ProjectDelivery[]>([])
  const [loadError, setLoadError] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [newItem, setNewItem] = useState('')
  const [materials, setMaterials] = useState<{ label: string; qty: number }[]>([])
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState<string | null>(null)
  const { status: pushStatus, subscribe } = usePushSubscription()
  const today = istDateKey()

  useEffect(() => onSnapshot(
    doc(db, 'projects', projectId),
    snap => {
      setDeliveries((snap.data()?.deliveries as ProjectDelivery[] | undefined) ?? [])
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

  // Edits one delivery that is still open.
  const patch = (id: string, apply: (d: ProjectDelivery) => ProjectDelivery) =>
    change(list => list.map(d => d.id === id && d.status !== 'approved' ? apply(d) : d))

  async function openForm(existing?: ProjectDelivery) {
    setNewItem('')
    setDraft(existing
      ? { id: existing.id, date: existing.date, note: existing.note, items: existing.items }
      : { id: null, date: '', note: '', items: [] })
    try {
      const snap = await getDocs(collection(db, 'projects', projectId, 'orderItems'))
      setMaterials(snap.docs
        .map(d => d.data() as { itemName?: string; orderedQty?: number; deliveredQty?: number })
        .map(o => ({ label: o.itemName || '', qty: (o.orderedQty || 0) - (o.deliveredQty || 0) }))
        .filter(m => m.label && m.qty > 0))
    } catch {
      setMaterials([])
      toast.error('Could not load this project\'s materials - type the products instead')
    }
  }

  function addItem(label: string, qty = 1) {
    const clean = label.trim()
    if (!clean) return
    setDraft(d => !d || d.items.some(i => i.label.toLowerCase() === clean.toLowerCase())
      ? d
      : { ...d, items: [...d.items, { id: newId(), label: clean, qty, checked: false }] })
  }

  async function saveDraft() {
    if (!draft) return
    // A product typed but not yet added still counts.
    const typed = newItem.trim()
    const items = typed ? [...draft.items, { id: newId(), label: typed, qty: 1, checked: false }] : draft.items
    if (!draft.date) return void toast.error('Pick the delivery date')
    if (items.length === 0) return void toast.error('Add at least one product')
    setSaving(true)
    const ok = draft.id
      ? await patch(draft.id, d => {
          // Moving the date means a fresh cross-check on the new day.
          const moved = d.date !== draft.date
          const next: ProjectDelivery = {
            ...d, date: draft.date, note: draft.note.trim(),
            items: moved ? items.map(i => ({ ...i, checked: false })) : items,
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
    if (ok) setDraft(null)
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

  return (
    <div data-tour="project-timeline">
      <div className="flex items-center justify-between gap-2 flex-wrap mb-3">
        <h2 className="section-header">Timeline</h2>
        <div className="flex items-center gap-2">
          {(pushStatus === 'default' || pushStatus === 'subscribing') && (
            <Button size="sm" variant="secondary" loading={pushStatus === 'subscribing'}
              icon={<BellRing className="w-3.5 h-3.5" />} onClick={subscribe}>
              Phone alerts
            </Button>
          )}
          {canManage && (
            <Button size="sm" variant="secondary" icon={<Plus className="w-3.5 h-3.5" />} onClick={() => openForm()}>
              Add Delivery
            </Button>
          )}
        </div>
      </div>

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
                  <li key={item.id}>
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
              <div className="space-y-1.5 mb-2">
                {draft.items.map(item => (
                  <div key={item.id} className="flex items-center gap-2">
                    <span className="flex-1 text-sm text-gray-200">{item.label}</span>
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
              <div className="flex gap-2">
                <div className="flex-1">
                  <Input placeholder="Type a product and press Enter" value={newItem}
                    onChange={e => setNewItem(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addItem(newItem); setNewItem('') } }} />
                </div>
                <Button variant="secondary" onClick={() => { addItem(newItem); setNewItem('') }}>Add</Button>
              </div>
              <div className="flex flex-wrap gap-1.5 mt-2">
                {QUICK_PRODUCTS.map(p => (
                  <button key={p} type="button" onClick={() => addItem(p)}
                    className="text-xs px-2 py-1 rounded-full border border-gray-700 text-gray-300 hover:border-gray-500">+ {p}</button>
                ))}
              </div>
              {materials.length > 0 && (
                <div className="mt-3">
                  <p className="text-xs text-gray-500 mb-1">Pending in this project's materials</p>
                  <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto">
                    {materials.map((m, i) => (
                      <button key={`${m.label}-${i}`} type="button" onClick={() => addItem(m.label, m.qty)}
                        className="text-xs px-2 py-1 rounded-full border border-gray-700 text-gray-300 hover:border-gray-500">
                        + {m.label} × {m.qty}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
