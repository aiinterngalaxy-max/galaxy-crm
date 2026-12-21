import { useState, useEffect, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { Plus, Check, X, Loader2, FileText } from 'lucide-react'
import {
  db, collection, query, orderBy, onSnapshot,
  addDoc, updateDoc, doc, serverTimestamp, getDocs, where, limit as fsLimit,
} from '../../lib/firebase'
import {
  uploadQuotePdf, formatBytes, DuplicateQuoteError, type QuoteUploadProgress,
} from '../../lib/quoteUpload'
import { describeUploadError, logStage } from '../../lib/uploadDiagnostics'
import { useAuth } from '../../contexts/AuthContext'
import { useScrollRestoration } from '../../hooks/useScrollRestoration'
import { LEAD_STATUS_CONFIG, getScoreColor, formatDate, formatDateTime, cn, calculateLeadScore, detectNegativeNote, getLeadFlagColor, LEAD_FLAG_COLOR_STYLES } from '../../lib/utils'
import { nextLeadCode } from '../../lib/counters'
import { recalcLeadScore, registerLeadCall, adjustLeadCallCount } from '../../lib/leadScore'
import { syncStatusFromNote } from '../../lib/leadStatus'
import { Timestamp } from 'firebase/firestore'
import { trashQuoteDoc } from '../../lib/trash'
import { describeFirestoreError } from '../../lib/errorMessage'
import toast from 'react-hot-toast'
import type { Lead, LeadActivity, ActivityType, LeadStatus, LeadSource, QuoteDoc } from '../../types'

// ─── Date <-> input value ─────────────────────────────────────────────────────
//
// Built from local getters, never toISOString(): that converts to UTC, so an
// evening IST timestamp would render as the previous day in the picker and save
// back shifted by the offset.

const pad = (n: number) => String(n).padStart(2, '0')

/** Date -> "YYYY-MM-DD" for <input type="date">. */
function toDateInput(d: Date | null): string {
  if (!d) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Date -> "YYYY-MM-DDTHH:mm" for <input type="datetime-local">. */
function toDateTimeInput(d: Date | null): string {
  if (!d) return ''
  return `${toDateInput(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// ─── Editable Cell ────────────────────────────────────────────────────────────

interface CellProps {
  value: string
  onSave: (val: string) => Promise<void>
  type?: 'text' | 'select' | 'number' | 'date' | 'datetime-local'
  options?: { value: string; label: string }[]
  className?: string
  readOnly?: boolean
  /** Shown instead of "click to edit" when the cell is empty. */
  placeholder?: string
  /** Rendered in place of the raw value when not editing (e.g. a formatted date). */
  display?: React.ReactNode
}

function EditableCell({ value, onSave, type = 'text', options, className, readOnly, placeholder, display }: CellProps) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value)
  const [saving, setSaving] = useState(false)
  const inputRef = useRef<HTMLInputElement | HTMLSelectElement>(null)

  useEffect(() => { setDraft(value) }, [value])

  const commit = useCallback(async () => {
    if (draft === value) { setEditing(false); return }
    setSaving(true)
    try {
      await onSave(draft)
      setEditing(false)
    } catch {
      toast.error('Failed to save')
      setDraft(value)
      setEditing(false)
    } finally {
      setSaving(false)
    }
  }, [draft, value, onSave])

  useEffect(() => {
    if (editing) (inputRef.current as HTMLElement | null)?.focus()
  }, [editing])

  if (readOnly) {
    return <span className={cn('text-gray-400', className)}>{display ?? (value || '—')}</span>
  }

  if (editing) {
    if (type === 'select' && options) {
      return (
        <select
          ref={inputRef as React.RefObject<HTMLSelectElement>}
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={e => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false) }}
          className="w-full bg-gray-700 border border-indigo-500 rounded px-1 py-0.5 text-xs text-white focus:outline-none"
        >
          {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      )
    }
    return (
      <input
        ref={inputRef as React.RefObject<HTMLInputElement>}
        type={type === 'number' ? 'number' : type === 'date' || type === 'datetime-local' ? type : 'text'}
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={e => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false) }}
        className="w-full bg-gray-700 border border-indigo-500 rounded px-1 py-0.5 text-xs text-white focus:outline-none min-w-0"
      />
    )
  }

  return (
    <span
      onClick={() => setEditing(true)}
      className={cn(
        'cursor-text hover:bg-gray-700/60 rounded px-1 py-0.5 transition-colors block truncate',
        !value && 'text-gray-600 italic',
        className,
      )}
      title={value || 'Click to edit'}
    >
      {saving
        ? <Loader2 className="w-3 h-3 animate-spin inline" />
        : (display ?? (value || placeholder || 'click to edit'))}
    </span>
  )
}

// ─── Status options ───────────────────────────────────────────────────────────

const STATUS_OPTIONS: { value: LeadStatus; label: string }[] = [
  { value: 'new', label: 'New' },
  { value: 'contacted', label: 'Contacted' },
  { value: 'qualified', label: 'Qualified' },
  { value: 'floor_plan', label: 'Floor Plan' },
  { value: 'quote_sent', label: 'Quote Sent' },
  { value: 'won', label: 'Won' },
  { value: 'lost', label: 'Lost' },
]

const SOURCE_OPTIONS: { value: LeadSource; label: string }[] = [
  { value: 'referral', label: 'Referral' },
  { value: 'partner', label: 'Partner' },
  { value: 'google_ads', label: 'Google Ads' },
  { value: 'linkedin', label: 'LinkedIn' },
  { value: 'meta_ads', label: 'Meta Ads' },
  { value: 'instagram', label: 'Instagram' },
  { value: 'facebook', label: 'Facebook' },
  { value: 'justdial', label: 'JustDial' },
  { value: 'indiamart', label: 'IndiaMart' },
  { value: 'cold_call', label: 'Cold Call' },
  { value: 'breville', label: 'Bellevie' },
  { value: 'other', label: 'Other' },
]

// Types a person can pick in the sheet. status_change and floor_plan_upload are
// written by the app itself, so they are not offered here.
const ACTIVITY_TYPE_OPTIONS: { value: ActivityType; label: string }[] = [
  { value: 'call', label: 'Call' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'meeting', label: 'Meeting' },
  { value: 'follow_up', label: 'Follow-up' },
  { value: 'note', label: 'Note' },
  { value: 'email', label: 'Email' },
]

const ACTIVITY_TYPE_COLOR: Record<ActivityType, string> = {
  call: 'text-green-400',
  whatsapp: 'text-emerald-400',
  meeting: 'text-blue-400',
  follow_up: 'text-yellow-400',
  note: 'text-gray-400',
  status_change: 'text-indigo-400',
  floor_plan_upload: 'text-violet-400',
  email: 'text-sky-400',
}

// ─── Quote Slots ──────────────────────────────────────────────────────────────

const QUOTE_SLOTS = 4

// Four fixed slots holding the most recently uploaded quote PDFs, newest first.
// A filled slot opens its PDF; an empty one uploads into it, so quotes can be
// attached without leaving the list. Empty slots keep the column a steady width
// and make the quote count readable at a glance.
function QuoteSlots({ lead, canEdit }: { lead: Lead; canEdit: boolean }) {
  const { user } = useAuth()
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState<QuoteUploadProgress | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const docs = lead.quoteDocuments ?? []
  const recent = [...docs]
    .sort((a, b) => (b.uploadedAt ?? 0) - (a.uploadedAt ?? 0))
    .slice(0, QUOTE_SLOTS)
  const extra = Math.max(0, docs.length - QUOTE_SLOTS)

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = '' // allow re-selecting the same file later
    if (!file) return

    setUploading(true)
    setProgress({ phase: 'hashing', fraction: 0 })
    try {
      const newDoc = await uploadQuotePdf({
        file,
        collectionName: 'leads',
        docId: lead.id,
        uploadedByName: user?.name,
        existingDocs: docs,
        onProgress: setProgress,
      })
      const next: QuoteDoc[] = [...docs, newDoc]
      await updateDoc(doc(db, 'leads', lead.id), { quoteDocuments: next, updatedAt: serverTimestamp() })
      // Quote count feeds the score (+4 each, first three).
      await recalcLeadScore(lead.id, { quoteDocuments: next })
      logStage('firestore-saved', { leadId: lead.id, quotes: next.length })
      toast.success(`Quote uploaded — ${formatBytes(newDoc.size ?? file.size)}`)
    } catch (err: unknown) {
      // A duplicate is a normal outcome, not a failure: the file is already here.
      if (err instanceof DuplicateQuoteError) {
        toast(err.message, { icon: 'ℹ️' })
        return
      }
      logStage('failed', { leadId: lead.id, error: String(err) })
      toast.error(describeUploadError(err))
    } finally {
      setUploading(false)
      setProgress(null)
    }
  }

  const handleRemove = async (target: QuoteDoc) => {
    setRemoving(target.url)
    try {
      await trashQuoteDoc('leads', lead.id, target as unknown as Record<string, unknown>, user?.id ?? '', user?.name ?? 'Unknown')
      // Quote count feeds the score, so it has to come back down on removal.
      await recalcLeadScore(lead.id, { quoteDocuments: docs.filter(q => q.url !== target.url) })
      toast.success(`"${target.name}" moved to Recycle Bin`)
    } catch (err) {
      logStage('failed', { leadId: lead.id, stage: 'remove-quote', error: String(err) })
      toast.error(err instanceof Error ? err.message : 'Could not remove the quote')
    } finally {
      setRemoving(null)
    }
  }

  const pct = progress ? Math.round(progress.fraction * 100) : 0

  return (
    <div className="flex items-center gap-1">
      <input ref={fileRef} type="file" accept="application/pdf,.pdf" onChange={handleUpload} className="hidden" />
      {Array.from({ length: QUOTE_SLOTS }).map((_, i) => {
        const d = recent[i]

        if (d) {
          // The remove button sits on the corner and only appears on hover, so the
          // slot stays a clean 20px in the resting state and the row does not shift.
          return (
            <div key={i} className="relative group/slot shrink-0">
              <a
                href={d.url}
                target="_blank"
                rel="noopener noreferrer"
                title={`${d.name}${d.uploadedAt ? ` — ${formatDate(new Date(d.uploadedAt))}` : ''}${d.uploadedByName ? ` · ${d.uploadedByName}` : ''}`}
                className="w-5 h-6 rounded bg-gold-400/15 border border-gold-400/40 text-gold-400 hover:bg-gold-400/30 transition-colors flex items-center justify-center"
              >
                <FileText className="w-3 h-3" />
              </a>
              {canEdit && (
                <button
                  onClick={e => {
                    // The slot is wrapped by the row's own click handlers; without
                    // this the click would also open the PDF or the lead.
                    e.preventDefault()
                    e.stopPropagation()
                    handleRemove(d)
                  }}
                  disabled={removing === d.url}
                  title={`Remove "${d.name}" (goes to Recycle Bin)`}
                  className="absolute -top-1.5 -right-1.5 w-3.5 h-3.5 rounded-full bg-red-600 text-white flex items-center justify-center opacity-0 group-hover/slot:opacity-100 focus:opacity-100 transition-opacity hover:bg-red-500 disabled:opacity-40 shadow"
                >
                  <X className="w-2.5 h-2.5" strokeWidth={3} />
                </button>
              )}
            </div>
          )
        }

        // The first empty slot is the upload target; the rest are placeholders.
        const isNextSlot = i === recent.length
        if (canEdit && isNextSlot) {
          if (uploading) {
            // Show the percentage rather than a bare spinner — a large upload can
            // run for a minute and a spinner alone reads as "stuck".
            return (
              <span
                key={i}
                title={progress?.phase === 'compressing' ? 'Compressing…' : 'Uploading…'}
                className="h-6 px-1 rounded border border-gold-400/40 bg-gold-400/10 text-[9px] font-semibold text-gold-400 flex items-center justify-center shrink-0 tabular-nums min-w-[2.25rem]"
              >
                {progress?.phase === 'compressing' ? `${pct}%⇩` : `${pct}%`}
              </span>
            )
          }
          return (
            <button
              key={i}
              onClick={() => fileRef.current?.click()}
              title="Upload a quote PDF"
              className="w-5 h-6 rounded border border-dashed border-gray-600 text-gray-500 hover:border-gold-400/60 hover:text-gold-400 transition-colors flex items-center justify-center shrink-0"
            >
              <Plus className="w-3 h-3" />
            </button>
          )
        }

        return (
          <span
            key={i}
            className="w-5 h-6 rounded border border-dashed border-gray-700 shrink-0"
            title="No quote in this slot"
          />
        )
      })}
      {extra > 0 && <span className="text-[10px] text-gray-500 shrink-0">+{extra}</span>}
    </div>
  )
}

// ─── Note Cell ────────────────────────────────────────────────────────────────
//
// The Note column used to overwrite whatever note was already there, so only
// the latest one survived. This shows the latest inline but, on click, opens
// a dropdown with every past note (timestamped) plus a box to add a new one
// — adding always creates a fresh activity doc, it never overwrites. Full
// history is only fetched (getDocs, not onSnapshot) once the dropdown opens,
// so leads nobody clicks into don't cost an extra live listener each.
//
// Rendered through a portal into document.body (same approach as
// NotificationPanel), positioned via the trigger's own getBoundingClientRect —
// the sheet's row area is an overflow-y-auto scroll box, so a plain
// absolutely-positioned child gets clipped by that ancestor instead of
// floating over the table.

function NoteCell({ leadId, latestNote, leadNotes, canEdit }: {
  leadId: string
  latestNote: string
  /** The lead's own free-text `notes` field, set on the lead form and edited via
   *  "Edit" on the detail page — separate from the append-only activity log, and
   *  invisible to this column unless shown explicitly (see module comment). */
  leadNotes?: string
  canEdit: boolean
}) {
  const { user } = useAuth()
  const [open, setOpen] = useState(false)
  const [notes, setNotes] = useState<LeadActivity[]>([])
  const [loadingNotes, setLoadingNotes] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [coords, setCoords] = useState({ top: 0, left: 0 })
  const triggerRef = useRef<HTMLSpanElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open || !triggerRef.current) return
    const rect = triggerRef.current.getBoundingClientRect()
    const panelWidth = 320
    setCoords({
      top: rect.bottom + 4,
      // Keep the panel on-screen if the cell sits near the right edge.
      left: Math.min(rect.left, window.innerWidth - panelWidth - 8),
    })
  }, [open])

  useEffect(() => {
    if (!open) return
    function onOutside(e: MouseEvent) {
      const target = e.target as Node
      if (
        triggerRef.current && !triggerRef.current.contains(target) &&
        panelRef.current && !panelRef.current.contains(target)
      ) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onOutside)
    return () => document.removeEventListener('mousedown', onOutside)
  }, [open])

  const loadNotes = useCallback(async () => {
    setLoadingNotes(true)
    try {
      // Filtering on type here too (where + orderBy on a different field) would
      // need a composite index that doesn't exist for this subcollection. A
      // lead's activity log is small, so fetch all of it sorted by createdAt
      // (a single-field sort, always indexed automatically) and filter to
      // notes client-side instead of asking Firestore to do both.
      const snap = await getDocs(query(
        collection(db, 'leads', leadId, 'activities'),
        orderBy('createdAt', 'desc'),
      ))
      setNotes(
        snap.docs
          .map(d => ({ id: d.id, ...d.data() }) as LeadActivity)
          .filter(a => a.type === 'note'),
      )
    } catch {
      toast.error("Couldn't load notes")
    } finally {
      setLoadingNotes(false)
    }
  }, [leadId])

  const openDropdown = () => {
    setOpen(true)
    loadNotes()
  }

  const addNote = async () => {
    if (!draft.trim()) return
    setSaving(true)
    try {
      await addDoc(collection(db, 'leads', leadId, 'activities'), {
        leadId,
        type: 'note',
        description: draft.trim(),
        followUpDate: null,
        performedBy: user?.id ?? '',
        performedByName: user?.name ?? '',
        createdAt: serverTimestamp(),
      })
      await updateDoc(doc(db, 'leads', leadId), {
        flaggedNegative: detectNegativeNote(draft),
        updatedAt: serverTimestamp(),
      })
      await syncStatusFromNote(leadId, draft, { id: user?.id, name: user?.name })
      setDraft('')
      await loadNotes()
    } catch {
      toast.error('Failed to add note')
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <span
        ref={triggerRef}
        onClick={openDropdown}
        className="cursor-pointer hover:bg-gray-700/60 rounded px-1 py-0.5 transition-colors block truncate text-xs text-gray-300"
        title={latestNote || 'Click to view/add notes'}
      >
        {latestNote || <span className="text-gray-600 italic">click to view notes</span>}
      </span>

      {open && createPortal(
        <div
          ref={panelRef}
          style={{ position: 'fixed', top: coords.top, left: coords.left }}
          className="z-50 w-80 rounded-lg border border-gray-700 bg-gray-800 shadow-2xl p-2.5 text-xs"
        >
          {canEdit && (
            <div className="space-y-1.5 mb-2.5 pb-2.5 border-b border-gray-700">
              <textarea
                value={draft}
                onChange={e => setDraft(e.target.value)}
                placeholder="Add a new note…"
                rows={2}
                autoFocus
                className="w-full bg-gray-900 border border-gray-700 rounded px-2 py-1.5 text-gray-200 placeholder:text-gray-600 focus:outline-none focus:border-indigo-500 resize-none"
              />
              <div className="flex justify-end">
                <button
                  onClick={addNote}
                  disabled={!draft.trim() || saving}
                  className="px-2.5 py-1 rounded bg-indigo-600/20 text-indigo-400 hover:bg-indigo-600/40 transition-colors disabled:opacity-50"
                >
                  {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Add'}
                </button>
              </div>
            </div>
          )}
          {leadNotes && (
            <div className="mb-2.5 pb-2.5 border-b border-gray-700">
              <p className="text-gray-500 mb-1">Lead notes <span className="text-gray-600">(from lead form — edit via Edit)</span></p>
              <p className="text-gray-200 whitespace-pre-wrap">{leadNotes}</p>
            </div>
          )}
          <div className="max-h-64 overflow-y-auto space-y-2.5">
            {loadingNotes ? (
              <div className="text-gray-500 text-center py-2 flex items-center justify-center gap-1.5">
                <Loader2 className="w-3 h-3 animate-spin" /> Loading…
              </div>
            ) : notes.length === 0 ? (
              <p className="text-gray-500 text-center py-2">No activity notes yet</p>
            ) : notes.map(n => {
              const ts = n.createdAt as any
              const d: Date | null = ts?.toDate ? ts.toDate() : null
              return (
                <div key={n.id}>
                  <p className="text-gray-200 whitespace-pre-wrap">{n.description}</p>
                  <p className="text-gray-600 mt-0.5">
                    {d ? formatDateTime(d) : '—'}{n.performedByName ? ` · ${n.performedByName}` : ''}
                  </p>
                </div>
              )
            })}
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}

// ─── Lead Row ─────────────────────────────────────────────────────────────────

function LeadRow({ lead, canEdit }: { lead: Lead; canEdit: boolean }) {
  const { user } = useAuth()
  const [latestActivity, setLatestActivity] = useState<LeadActivity | null>(null)

  useEffect(() => {
    const q = query(
      collection(db, 'leads', lead.id, 'activities'),
      orderBy('createdAt', 'desc'),
      fsLimit(1),
    )
    const unsub = onSnapshot(q, snap => {
      setLatestActivity(
        snap.docs.length > 0
          ? { id: snap.docs[0].id, ...snap.docs[0].data() } as LeadActivity
          : null,
      )
    })
    return unsub
  }, [lead.id])

  const saveField = useCallback(async (field: string, value: string) => {
    const updates: Record<string, unknown> = { updatedAt: serverTimestamp() }
    if (field === 'estimatedBudget') {
      updates[field] = value ? Number(value) : null
    } else {
      updates[field] = value
    }
    // Reaching the Demo stage records the site visit; it is never unset.
    if (field === 'status' && value === 'demo' && !lead.demoGiven) {
      updates.demoGiven = true
    }
    await updateDoc(doc(db, 'leads', lead.id), updates)

    // budget, source and the demo flag all feed the score
    if (field === 'estimatedBudget' || field === 'source' || field === 'status') {
      await recalcLeadScore(lead.id)
    }
  }, [lead.id, lead.demoGiven])

  const statusCfg = LEAD_STATUS_CONFIG[lead.status]

  const activityTs = latestActivity?.createdAt as any
  const activityDate: Date | null = activityTs?.toDate ? activityTs.toDate() : null
  const activityDateTimeStr = activityDate ? formatDateTime(activityDate) : '—'

  // Falls back to the last activity's own date when no follow-up was
  // explicitly scheduled, so this column shows something automatic instead
  // of a bare "—" every time an activity is logged without picking a date.
  // Display-only: this does NOT touch lead.nextFollowUp itself, which stays
  // genuinely null — the Follow-ups reminder page/banner/push notifications
  // still correctly treat "no date chosen" as resolved/not-due. Saving this
  // cell unchanged is a no-op (EditableCell only writes on an actual diff),
  // so just viewing a fallback date here can't accidentally create a
  // phantom scheduled follow-up.
  const followUpTs = latestActivity?.followUpDate as any
  const followUpDate: Date | null = followUpTs?.toDate
    ? followUpTs.toDate()
    : (lead.nextFollowUp as any)?.toDate
      ? (lead.nextFollowUp as any).toDate()
      // No activity logged at all yet (Type/Date & Time both show "—" too,
      // e.g. a lead whose only "note" is the old lead-level notes field) —
      // fall back one more step to the lead's own Date Added, so this
      // column still shows something instead of "—" for every lead that
      // hasn't had a Log Activity entry yet.
      : activityDate ?? ((lead.createdAt as any)?.toDate?.() ?? (lead.createdAt ? new Date(lead.createdAt as any) : null))
  const followUpDateStr = followUpDate ? formatDate(followUpDate) : '—'

  /**
   * Writes one field of the lead's most recent activity, creating the activity if
   * the lead has none yet — so the four activity columns behave like every other
   * cell in the sheet rather than being read-only until you open the lead.
   *
   * Type is the awkward one: only 'call' activities count toward the score, so
   * switching a row into or out of 'call' has to move callCount with it.
   */
  const saveActivityField = useCallback(async (
    field: 'type' | 'followUpDate' | 'createdAt',
    value: string,
  ) => {
    // "YYYY-MM-DD" is parsed as UTC midnight by Date, which lands on the previous
    // day anywhere behind UTC. Build it from the parts so a picked date always
    // means that date locally.
    const asDate = (v: string): Date | null => {
      if (!v) return null
      const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v)
      const d = dateOnly
        ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
        : new Date(v)
      return isNaN(d.getTime()) ? null : d
    }

    if (!latestActivity) {
      // Nothing logged yet — start the lead's activity log from this cell.
      const type = field === 'type' ? (value as ActivityType) : 'note'
      const when = field === 'createdAt' ? asDate(value) : null
      const followUp = field === 'followUpDate' ? asDate(value) : null

      await addDoc(collection(db, 'leads', lead.id, 'activities'), {
        leadId: lead.id,
        type,
        description: '',
        followUpDate: followUp ? Timestamp.fromDate(followUp) : null,
        performedBy: user?.id ?? '',
        performedByName: user?.name ?? '',
        createdAt: when ? Timestamp.fromDate(when) : serverTimestamp(),
      })
      if (followUp) {
        await updateDoc(doc(db, 'leads', lead.id), {
          nextFollowUp: Timestamp.fromDate(followUp), updatedAt: serverTimestamp(),
        })
      }
      if (type === 'call') await registerLeadCall(lead.id)
      return
    }

    const ref = doc(db, 'leads', lead.id, 'activities', latestActivity.id)

    if (field === 'type') {
      const before = latestActivity.type
      const after = value as ActivityType
      if (before === after) return
      await updateDoc(ref, { type: after })
      // Keep the denormalised call count honest across the switch.
      const delta = (after === 'call' ? 1 : 0) - (before === 'call' ? 1 : 0)
      if (delta !== 0) await adjustLeadCallCount(lead.id, delta)
      return
    }

    const d = asDate(value)
    if (field === 'createdAt') {
      if (!d) return // never blank the log time — ordering depends on it
      await updateDoc(ref, { createdAt: Timestamp.fromDate(d) })
      return
    }

    // followUpDate — mirrored onto the lead so the Follow-ups page stays in step
    await updateDoc(ref, { followUpDate: d ? Timestamp.fromDate(d) : null })
    await updateDoc(doc(db, 'leads', lead.id), {
      nextFollowUp: d ? Timestamp.fromDate(d) : null,
      updatedAt: serverTimestamp(),
    })
  }, [lead.id, latestActivity, user?.id, user?.name])

  const flagColor = getLeadFlagColor(lead)
  return (
    <tr
      className="border-b border-gray-800 hover:bg-gray-800/30 transition-colors"
      title={
        flagColor === 'red' ? 'Not required / negative note'
        : flagColor === 'orange' ? 'Follow-up due now'
        : flagColor === 'blue' ? 'Follow-up scheduled'
        : flagColor === 'green' ? 'Demo given'
        : undefined
      }
      style={flagColor ? LEAD_FLAG_COLOR_STYLES[flagColor] : undefined}
    >
      {/* Name */}
      <td className="px-2 py-2 min-w-[140px]">
        <EditableCell
          value={lead.name}
          onSave={v => saveField('name', v)}
          readOnly={!canEdit}
          className="font-medium text-gray-200 text-xs"
        />
      </td>

      {/* Phone */}
      <td className="px-2 py-2 min-w-[140px]">
        <div className="flex items-center gap-1">
          <EditableCell
            value={lead.phone}
            onSave={v => saveField('phone', v)}
            readOnly={!canEdit}
            className="text-xs"
          />
          {lead.tier && (
            <span className="text-[10px] font-semibold text-gold-400 shrink-0">({lead.tier})</span>
          )}
        </div>
      </td>

      {/* Source */}
      <td className="px-2 py-2 min-w-[110px]">
        <EditableCell
          value={lead.source?.replace('_', ' ') ?? ''}
          onSave={v => saveField('source', v)}
          type="select"
          options={SOURCE_OPTIONS.map(o => ({ value: o.value, label: o.label }))}
          readOnly={!canEdit}
          className="text-xs capitalize"
        />
      </td>

      {/* Status */}
      <td className="px-2 py-2 min-w-[110px]">
        {canEdit ? (
          <EditableCell
            value={lead.status}
            onSave={v => saveField('status', v)}
            type="select"
            options={STATUS_OPTIONS}
            className={cn('text-xs font-medium', statusCfg?.color)}
          />
        ) : (
          <span className={cn('text-xs font-medium px-1.5 py-0.5 rounded', statusCfg?.color, statusCfg?.bg)}>
            {statusCfg?.label}
          </span>
        )}
      </td>

      {/* Quotes — up to 4 most recently uploaded PDFs */}
      <td className="px-2 py-2 min-w-[130px]">
        <QuoteSlots lead={lead} canEdit={canEdit} />
      </td>

      {/* Budget */}
      <td className="px-2 py-2 min-w-[90px]">
        <EditableCell
          value={lead.estimatedBudget ? String(lead.estimatedBudget) : ''}
          onSave={v => saveField('estimatedBudget', v)}
          type="number"
          readOnly={!canEdit}
          className="text-xs text-gray-300"
        />
      </td>

      {/* Score */}
      <td className="px-2 py-2 w-16 text-center">
        <span className={cn('text-xs font-bold', getScoreColor(lead.aiScore))}>
          {lead.aiScore ?? '—'}
        </span>
      </td>

      {/* Tier */}
      <td className="px-2 py-2 w-16 text-center">
        <EditableCell
          value={lead.tier ?? ''}
          onSave={v => saveField('tier', v)}
          type="select"
          options={[
            { value: '', label: '—' },
            { value: 'T1', label: 'T1' },
            { value: 'T2', label: 'T2' },
            { value: 'T3', label: 'T3' },
            { value: 'T4', label: 'T4' },
            { value: 'T5', label: 'T5' },
            { value: 'Ketan Shah', label: 'Ketan Shah' },
          ]}
          readOnly={!canEdit}
          className="text-xs font-semibold text-gold-400"
        />
      </td>

      {/* Assigned To */}
      <td className="px-2 py-2 min-w-[110px]">
        <EditableCell
          value={lead.assignedToName ?? ''}
          onSave={v => saveField('assignedToName', v)}
          readOnly={!canEdit}
          className="text-xs"
        />
      </td>

      {/* Date Added */}
      <td className="px-2 py-2 text-xs text-gray-600 whitespace-nowrap w-24">
        {formatDate(lead.createdAt)}
      </td>

      {/* Activity Date & Time */}
      <td className="px-2 py-2 whitespace-nowrap w-40">
        <EditableCell
          value={toDateTimeInput(activityDate)}
          onSave={v => saveActivityField('createdAt', v)}
          type="datetime-local"
          readOnly={!canEdit}
          placeholder="—"
          display={<span className="text-gray-600">{activityDateTimeStr}</span>}
          className="text-xs"
        />
      </td>

      {/* Activity Type */}
      <td className="px-2 py-2 min-w-[100px]">
        <EditableCell
          value={latestActivity?.type ?? ''}
          onSave={v => saveActivityField('type', v)}
          type="select"
          options={ACTIVITY_TYPE_OPTIONS}
          readOnly={!canEdit}
          placeholder="—"
          display={latestActivity
            ? <span className={cn('capitalize', ACTIVITY_TYPE_COLOR[latestActivity.type] ?? 'text-gray-400')}>
                {latestActivity.type.replace('_', ' ')}
              </span>
            : <span className="text-gray-600">—</span>}
          className="text-xs font-medium"
        />
      </td>

      {/* Activity Note */}
      <td className="px-2 py-2 max-w-sm">
        <NoteCell
          leadId={lead.id}
          latestNote={latestActivity?.description || lead.notes || ''}
          leadNotes={lead.notes}
          canEdit={canEdit}
        />
      </td>

      {/* Follow-up Date */}
      <td className="px-2 py-2 whitespace-nowrap w-32">
        <EditableCell
          value={toDateInput(followUpDate)}
          onSave={v => saveActivityField('followUpDate', v)}
          type="date"
          readOnly={!canEdit}
          placeholder="—"
          display={<span className="text-yellow-400/70">{followUpDateStr}</span>}
          className="text-xs"
        />
      </td>

      {/* Follow-up By */}
      <td className="px-2 py-2 text-xs text-gray-600 whitespace-nowrap min-w-[100px]">
        {latestActivity?.performedByName || '—'}
      </td>
    </tr>
  )
}

// ─── New Lead Row ─────────────────────────────────────────────────────────────

function NewLeadRow({ canEdit }: { canEdit: boolean }) {
  const { user } = useAuth()
  const [active, setActive] = useState(false)
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [source, setSource] = useState<LeadSource>('cold_call')
  const [status, setStatus] = useState<LeadStatus>('new')
  const [budget, setBudget] = useState('')
  const [tier, setTier] = useState<'' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5' | 'Ketan Shah'>('')
  const [assignedToName, setAssignedToName] = useState('')
  const [saving, setSaving] = useState(false)
  const nameRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (active) nameRef.current?.focus()
  }, [active])

  const reset = () => {
    setName(''); setPhone(''); setSource('cold_call'); setStatus('new')
    setBudget(''); setTier(''); setAssignedToName(''); setActive(false)
  }

  const save = async () => {
    if (!name.trim()) { toast.error('Name is required'); nameRef.current?.focus(); return }
    if (!phone.trim()) { toast.error('Phone is required'); return }
    setSaving(true)
    try {
      const normalizedPhone = phone.replace(/\D/g, '')
      const dupSnap = await getDocs(query(collection(db, 'leads'), where('phone', '==', normalizedPhone), fsLimit(1)))
      if (!dupSnap.empty) {
        toast.error(`Phone already used by "${dupSnap.docs[0].data().name}"`)
        setSaving(false)
        return
      }
      const leadCode = await nextLeadCode()
      const demoGiven = status === 'demo'
      const aiScore = calculateLeadScore({
        status,
        source,
        estimatedBudget: budget ? Number(budget) : undefined,
        demoGiven,
      })
      await addDoc(collection(db, 'leads'), {
        leadCode,
        status,
        source,
        name: name.trim(),
        phone: normalizedPhone,
        estimatedBudget: budget ? Number(budget) : null,
        tier: tier || null,
        assignedTo: user?.id ?? '',
        assignedToName: assignedToName.trim() || user?.name || null,
        aiScore,
        aiScoreNote: 'Auto-scored from source, budget, demo, quotes and calls.',
        demoGiven,
        callCount: 0,
        createdBy: user?.id ?? '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
      toast.success(`Lead "${name.trim()}" created`)
      reset()
    } catch (err) {
      console.error('Create lead failed:', err)
      toast.error(describeFirestoreError(err, 'Failed to create lead'))
    } finally {
      setSaving(false)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') save()
    if (e.key === 'Escape') reset()
  }

  if (!canEdit) return null

  if (!active) {
    return (
      <tr
        className="border-t border-dashed border-gray-800 hover:bg-gray-800/20 cursor-pointer transition-colors"
        onClick={() => setActive(true)}
      >
        <td colSpan={15} className="px-4 py-2.5 text-xs text-gray-600 hover:text-gray-400 transition-colors">
          <span className="flex items-center gap-1.5">
            <Plus className="w-3.5 h-3.5" /> Add new lead…
          </span>
        </td>
      </tr>
    )
  }

  const inputCls = 'w-full bg-gray-800 border border-gray-700 focus:border-indigo-500 rounded px-2 py-1 text-xs text-gray-200 placeholder-gray-600 focus:outline-none'
  const selectCls = 'w-full bg-gray-800 border border-gray-700 focus:border-indigo-500 rounded px-1 py-1 text-xs text-gray-200 focus:outline-none'

  return (
    <tr className="border-t-2 border-indigo-500/40 bg-gray-800/10">
      {/* Name */}
      <td className="px-2 py-2 min-w-[140px]">
        <input ref={nameRef} value={name} onChange={e => setName(e.target.value)} onKeyDown={handleKeyDown}
          placeholder="Full name *" className={inputCls} />
      </td>

      {/* Phone */}
      <td className="px-2 py-2 min-w-[120px]">
        <input value={phone} onChange={e => setPhone(e.target.value)} onKeyDown={handleKeyDown}
          placeholder="Phone *" className={inputCls} />
      </td>

      {/* Source */}
      <td className="px-2 py-2 min-w-[110px]">
        <select value={source} onChange={e => setSource(e.target.value as LeadSource)} className={selectCls}>
          {SOURCE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </td>

      {/* Status */}
      <td className="px-2 py-2 min-w-[110px]">
        <select value={status} onChange={e => setStatus(e.target.value as LeadStatus)} className={selectCls}>
          {STATUS_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </td>

      {/* Quotes — uploaded from Lead Detail once the lead exists */}
      <td className="px-2 py-2 text-center text-xs text-gray-600">—</td>

      {/* Budget */}
      <td className="px-2 py-2 min-w-[90px]">
        <input type="number" value={budget} onChange={e => setBudget(e.target.value)} onKeyDown={handleKeyDown}
          placeholder="Budget" className={inputCls} />
      </td>

      {/* Score — auto */}
      <td className="px-2 py-2 text-center text-xs text-gray-600">auto</td>

      {/* Tier */}
      <td className="px-2 py-2 w-16">
        <select value={tier} onChange={e => setTier(e.target.value as typeof tier)} className={selectCls}>
          <option value="">—</option>
          <option value="T1">T1</option>
          <option value="T2">T2</option>
          <option value="T3">T3</option>
          <option value="T4">T4</option>
          <option value="T5">T5</option>
          <option value="Ketan Shah">Ketan Shah</option>
        </select>
      </td>

      {/* Assigned To */}
      <td className="px-2 py-2 min-w-[110px]">
        <input value={assignedToName} onChange={e => setAssignedToName(e.target.value)} onKeyDown={handleKeyDown}
          placeholder={user?.name ?? 'Assigned to'} className={inputCls} />
      </td>

      {/* Empty cells for activity columns (new leads have no activities yet) */}
      <td />
      <td />
      <td />
      <td />
      <td />

      {/* Actions */}
      <td className="px-2 py-2 whitespace-nowrap">
        <div className="flex items-center gap-1">
          <button onClick={save} disabled={saving}
            className="p-1.5 rounded bg-indigo-600/20 text-indigo-400 hover:bg-indigo-600/40 transition-colors disabled:opacity-50"
            title="Save (Enter)">
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
          </button>
          <button onClick={reset}
            className="p-1.5 rounded text-gray-600 hover:text-gray-300 transition-colors"
            title="Cancel (Esc)">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </td>
    </tr>
  )
}

// ─── Main Spreadsheet View ────────────────────────────────────────────────────

interface Props {
  leads: Lead[]
  loading: boolean
  canEdit: boolean
}

export function LeadsSpreadsheetView({ leads, loading, canEdit }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [maxHeight, setMaxHeight] = useState<number>()
  // This box scrolls independently of <main> — same reason the List view
  // needs its own call (see LeadsPage.tsx), so coming back from a lead's
  // detail page doesn't dump the spreadsheet back to the top either. Merged
  // onto the same element as scrollRef below, since the maxHeight effect
  // still needs a plain .current ref of its own.
  const restoreRef = useScrollRestoration('leads-spreadsheet-table')
  const setScrollNode = useCallback((el: HTMLDivElement | null) => {
    ;(scrollRef as React.MutableRefObject<HTMLDivElement | null>).current = el
    restoreRef(el)
  }, [restoreRef])

  // Size the scroll box from its own position down to the bottom of the window, so
  // its horizontal scrollbar always lands on screen. A fixed max-height cannot do
  // this: the table starts below a header and filter bar whose height varies.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const recalc = () => {
      const top = el.getBoundingClientRect().top
      const FOOTER_AND_GUTTER = 56 // the "N leads · …" strip plus breathing room
      setMaxHeight(Math.max(240, window.innerHeight - top - FOOTER_AND_GUTTER))
    }
    recalc()
    window.addEventListener('resize', recalc)
    window.addEventListener('scroll', recalc, true)
    return () => {
      window.removeEventListener('resize', recalc)
      window.removeEventListener('scroll', recalc, true)
    }
  }, [])

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 text-gray-600 text-sm gap-2">
        <Loader2 className="w-4 h-4 animate-spin" /> Loading…
      </div>
    )
  }

  return (
    <div className="rounded-xl border border-gray-800 overflow-hidden">
      {/* overflow-x-scroll (not auto) keeps the bar permanently visible, making the
          extra columns discoverable. Only the bar's size is overridden — colour and
          track come from the global themed scrollbar in index.css, so every theme
          stays consistent. Height is set by the effect above. */}
      <div
        ref={setScrollNode}
        style={{ maxHeight }}
        className="overflow-x-scroll overflow-y-auto [&::-webkit-scrollbar]:h-2.5 [&::-webkit-scrollbar]:w-2.5"
      >
        <table className="w-full text-sm border-collapse">
          <thead className="sticky top-0 z-10">
            <tr>
              {['Name', 'Phone', 'Source', 'Status', 'Quotes', 'Budget (₹)', 'Score', 'Tier', 'Assigned To', 'Date Added', 'Date & Time', 'Type', 'Note', 'Follow-up', 'By'].map(h => (
                /* Background sits on the th, not the tr — a sticky thead does not
                   reliably paint a tr background. */
                <th key={h} className="bg-gray-800 border-b border-gray-700 px-2 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase tracking-wider whitespace-nowrap">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <NewLeadRow canEdit={canEdit} />
            {leads.length === 0 && !loading && (
              <tr>
                <td colSpan={15} className="px-4 py-8 text-center text-xs text-gray-600">
                  No leads match the current filters.
                </td>
              </tr>
            )}
            {[...leads].sort((a, b) => {
              const aTs = (a.createdAt as any)?.toDate?.() ?? new Date(a.createdAt as any)
              const bTs = (b.createdAt as any)?.toDate?.() ?? new Date(b.createdAt as any)
              return bTs - aTs
            }).map(lead => (
              <LeadRow key={lead.id} lead={lead} canEdit={canEdit} />
            ))}
          </tbody>
        </table>
      </div>
      <div className="px-4 py-2 bg-gray-900 border-t border-gray-800 text-xs text-gray-600">
        {leads.length} leads · Click any cell to edit · Scroll sideways for more columns →
      </div>
    </div>
  )
}
