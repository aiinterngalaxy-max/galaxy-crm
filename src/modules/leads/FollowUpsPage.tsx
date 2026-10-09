import { useState, useEffect, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, Clock, AlertCircle, Calendar, ChevronRight, CheckCircle2, Phone, X, Pencil, MessageSquare, Bell, BellRing } from 'lucide-react'
import { useAuth } from '../../contexts/AuthContext'
import { useGoBack } from '../../hooks/useGoBack'
import { usePushSubscription } from '../../hooks/usePushSubscription'
import {
  db, collection, query, where, getDocs, orderBy, limit,
  addDoc, updateDoc, doc, serverTimestamp,
} from '../../lib/firebase'
import { LEAD_STATUS_CONFIG, detectNegativeNote } from '../../lib/utils'
import { syncStatusFromNote } from '../../lib/leadStatus'
import { CallRecordingField } from '../../components/CallRecordingField'
import { recordingRequiredFor, recordingReady, recordingFields, type RecordingAttachment } from '../../lib/callRecording'
import { registerLeadCall } from '../../lib/leadScore'
import type { Lead } from '../../types'
import toast from 'react-hot-toast'

interface LastActivity {
  description: string
  type: string
  performedByName?: string
  createdAt: any
}

function formatTime(ts: any): string {
  const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true })
}

function formatDateLabel(ts: any): string {
  const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
}

function isSameDay(ts: any, ref: Date): boolean {
  const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
  return d.getFullYear() === ref.getFullYear() &&
    d.getMonth() === ref.getMonth() &&
    d.getDate() === ref.getDate()
}

function toMs(ts: any): number {
  const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
  return d.getTime()
}

const ACTIVITY_TYPES = [
  { value: 'call', label: 'Phone Call' },
  { value: 'meeting', label: 'Meeting' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'email', label: 'Email' },
  { value: 'note', label: 'Note' },
]

// Opt-in desktop push notifications — real OS-level alerts that fire even
// when the CRM isn't open (see usePushSubscription + public/sw.js + the
// cron-driven /api/vapi/push-follow-ups endpoint). One click per device;
// the browser's own permission prompt handles the rest.
function DesktopAlertsButton() {
  const { status, subscribe } = usePushSubscription()

  if (status === 'unsupported' || status === 'denied') return null

  if (status === 'granted') {
    return (
      <span className="flex items-center gap-1.5 text-xs text-green-400 px-3 py-1.5">
        <BellRing className="w-3.5 h-3.5" />
        Desktop alerts on
      </span>
    )
  }

  return (
    <button
      onClick={subscribe}
      disabled={status === 'subscribing'}
      className="flex items-center gap-1.5 text-xs text-gray-300 border border-gray-700 rounded-lg px-3 py-1.5 hover:border-indigo-500 hover:text-indigo-300 transition-colors disabled:opacity-50"
    >
      <Bell className="w-3.5 h-3.5" />
      {status === 'subscribing' ? 'Enabling…' : 'Enable Desktop Alerts'}
    </button>
  )
}

interface DoneModalProps {
  lead: Lead
  onClose: () => void
  onDone: (leadId: string) => void
}

function DoneModal({ lead, onClose, onDone }: DoneModalProps) {
  const { user } = useAuth()
  const [actType, setActType] = useState('call')
  const [notes, setNotes] = useState('')
  const [nextFollowUp, setNextFollowUp] = useState('')
  const [saving, setSaving] = useState(false)
  const [recording, setRecording] = useState<RecordingAttachment | null>(null)

  async function submit() {
    if (!notes.trim()) { toast.error('Please add an update'); return }
    // a call or meeting follow-up is marked done only with its recording
    if (recordingRequiredFor(actType) && !recordingReady(recording)) { toast.error('Upload the call recording first — the follow-up cannot be saved without it'); return }
    if (recording && !recordingReady(recording)) { toast.error('Wait for the recording to finish uploading'); return }
    setSaving(true)
    try {
      await addDoc(collection(db, 'leads', lead.id, 'activities'), {
        leadId: lead.id,
        type: actType,
        description: notes.trim(),
        performedBy: user?.id,
        performedByName: user?.name,
        ...(nextFollowUp ? { followUpDate: new Date(nextFollowUp) } : {}),
        ...(recordingReady(recording) ? recordingFields(recording) : {}),
        createdAt: serverTimestamp(),
      })
      await updateDoc(doc(db, 'leads', lead.id), {
        nextFollowUp: nextFollowUp ? new Date(nextFollowUp) : null,
        flaggedNegative: detectNegativeNote(notes),
        updatedAt: serverTimestamp(),
      })
      await syncStatusFromNote(lead.id, notes, { id: user?.id, name: user?.name })
      // Only calls count as a "connect" for scoring.
      if (actType === 'call') await registerLeadCall(lead.id)
      toast.success('Follow-up marked as done')
      onDone(lead.id)
    } catch (e: any) {
      toast.error('Failed to save: ' + (e?.message || e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onClick={onClose}>
      <div className="bg-gray-900 border border-gray-700 rounded-2xl w-full max-w-md shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 pt-5 pb-3 border-b border-gray-800">
          <div>
            <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">Mark Done — Log Activity</p>
            <p className="text-base font-semibold text-gray-100 mt-0.5">{lead.name}</p>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300 p-1 rounded-lg hover:bg-gray-800">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div>
            <p className="text-xs font-medium text-gray-400 mb-2">What did you do?</p>
            <div className="flex flex-wrap gap-2">
              {ACTIVITY_TYPES.map(t => (
                <button
                  key={t.value}
                  onClick={() => setActType(t.value)}
                  className={`text-xs px-3 py-1.5 rounded-full border transition-all ${
                    actType === t.value
                      ? 'bg-indigo-600 border-indigo-500 text-white'
                      : 'border-gray-700 text-gray-400 hover:border-gray-500 hover:text-gray-300'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <p className="text-xs font-medium text-gray-400 mb-2">Update / Notes <span className="text-red-400">*</span></p>
            <textarea
              rows={3}
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder="What happened? Any next steps?"
              className="w-full bg-gray-800 border border-gray-700 rounded-xl px-3 py-2.5 text-sm text-gray-200 placeholder-gray-600 focus:outline-none focus:border-indigo-500 resize-none"
            />
          </div>

          <CallRecordingField value={recording} onChange={setRecording} required={recordingRequiredFor(actType)} />

          <div>
            <p className="text-xs font-medium text-gray-400 mb-2">Next Follow-up <span className="text-gray-600">(optional)</span></p>
            <input
              type="datetime-local"
              value={nextFollowUp}
              onChange={e => setNextFollowUp(e.target.value)}
              className="w-full bg-gray-800 border border-gray-700 rounded-xl px-3 py-2.5 text-sm text-gray-200 focus:outline-none focus:border-indigo-500"
            />
          </div>
        </div>

        <div className="px-5 pb-5 flex gap-3 justify-end">
          <button onClick={onClose} className="text-sm px-4 py-2 rounded-lg border border-gray-700 text-gray-400 hover:text-gray-200 hover:border-gray-600">
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={saving || (recordingRequiredFor(actType) && !recordingReady(recording)) || (!!recording && !recordingReady(recording))}
            className="text-sm px-5 py-2 rounded-lg bg-green-600 hover:bg-green-500 text-white font-medium disabled:opacity-50"
          >
            {saving ? 'Saving…' : '✓ Mark Done'}
          </button>
        </div>
      </div>
    </div>
  )
}

interface EditDateModalProps {
  lead: Lead
  onClose: () => void
  onSaved: (leadId: string, newTs: any) => void
}

function EditDateModal({ lead, onClose, onSaved }: EditDateModalProps) {
  const existing = lead.nextFollowUp as any
  const toLocalInput = (ts: any) => {
    const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  const [value, setValue] = useState(existing ? toLocalInput(existing) : '')
  const [saving, setSaving] = useState(false)

  async function save() {
    if (!value) return
    setSaving(true)
    try {
      const newDate = new Date(value)
      await updateDoc(doc(db, 'leads', lead.id), {
        nextFollowUp: newDate,
        updatedAt: serverTimestamp(),
      })
      toast.success('Follow-up date updated')
      onSaved(lead.id, newDate)
    } catch (e: any) {
      toast.error('Failed: ' + (e?.message || e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onClick={onClose}>
      <div className="bg-gray-900 border border-gray-700 rounded-2xl w-full max-w-sm shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 pt-5 pb-3 border-b border-gray-800">
          <div>
            <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">Edit Follow-up Date</p>
            <p className="text-base font-semibold text-gray-100 mt-0.5">{lead.name}</p>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300 p-1 rounded-lg hover:bg-gray-800">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-5">
          <input
            type="datetime-local"
            value={value}
            onChange={e => setValue(e.target.value)}
            className="w-full bg-gray-800 border border-gray-700 rounded-xl px-3 py-2.5 text-sm text-gray-200 focus:outline-none focus:border-indigo-500"
          />
        </div>
        <div className="px-5 pb-5 flex gap-3 justify-end">
          <button onClick={onClose} className="text-sm px-4 py-2 rounded-lg border border-gray-700 text-gray-400 hover:text-gray-200">
            Cancel
          </button>
          <button onClick={save} disabled={saving || !value}
            className="text-sm px-5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-medium disabled:opacity-50">
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  )
}

export function FollowUpsPage() {
  const { user, role } = useAuth()
  const navigate = useNavigate()
  const goBack = useGoBack('/leads')
  const [leads, setLeads] = useState<Lead[]>([])
  const [lastActivities, setLastActivities] = useState<Map<string, LastActivity>>(new Map())
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [now, setNow] = useState(new Date())
  const [tab, setTab] = useState<'all' | 'overdue' | 'today' | 'tomorrow' | 'upcoming' | 'demo'>('all')
  const [doneModal, setDoneModal] = useState<Lead | null>(null)
  const [editModal, setEditModal] = useState<Lead | null>(null)
  const [demoLeads, setDemoLeads] = useState<Lead[]>([])
  const [demoLoading, setDemoLoading] = useState(true)

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    if (!user) return

    setLoadError(null)
    getDocs(query(collection(db, 'leads'), where('nextFollowUp', '!=', null), orderBy('nextFollowUp')))
      .then(async snap => {
        const fetchedLeads = snap.docs.map(d => ({ id: d.id, ...d.data() }) as Lead)
        setLeads(fetchedLeads)

        // Fetch last activity for each lead in parallel
        const entries = await Promise.all(
          fetchedLeads.map(async lead => {
            try {
              const actSnap = await getDocs(
                query(collection(db, 'leads', lead.id, 'activities'), orderBy('createdAt', 'desc'), limit(1))
              )
              if (!actSnap.empty) {
                const d = actSnap.docs[0].data()
                return [lead.id, { description: d.description, type: d.type, performedByName: d.performedByName, createdAt: d.createdAt }] as [string, LastActivity]
              }
            } catch { /* ignore per-lead errors */ }
            return null
          })
        )
        const map = new Map<string, LastActivity>()
        entries.forEach(e => { if (e) map.set(e[0], e[1]) })
        setLastActivities(map)
      })
      .catch(err => {
        console.error('[FollowUps] fetch error:', err)
        // Surface the real reason instead of silently showing an empty page —
        // e.g. a permissions error tells an admin the Firestore rules need attention.
        const code = (err as { code?: string })?.code
        setLoadError(
          code === 'permission-denied'
            ? "You don't have permission to load follow-ups. Ask an admin to check the Firestore rules for your role."
            : code === 'failed-precondition'
              ? 'Follow-ups need a Firestore index that is still building or missing. Try again shortly.'
              : 'Could not load follow-ups. Check your connection and try again.'
        )
      })
      .finally(() => setLoading(false))
  }, [user, role])

  // Demo List — every lead that's been given a demo, regardless of whether a
  // follow-up date is set or the deal is already won/lost. Separate from the
  // date-scoped query above on purpose: Today/Tomorrow/Upcoming answer "who do
  // I need to call," this tab answers "show me the whole demo list."
  useEffect(() => {
    if (!user) return
    getDocs(query(collection(db, 'leads'), where('demoGiven', '==', true)))
      .then(snap => setDemoLeads(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Lead)))
      .catch(err => console.error('[FollowUps] demo list fetch error:', err))
      .finally(() => setDemoLoading(false))
  }, [user])

  function handleDone(leadId: string) {
    setLeads(prev => prev.filter(l => l.id !== leadId))
    setDoneModal(null)
  }

  function handleDateSaved(leadId: string, newTs: any) {
    setLeads(prev => prev.map(l => l.id === leadId ? { ...l, nextFollowUp: newTs } : l))
    setEditModal(null)
  }

  const today = useMemo(() => {
    const d = new Date(now)
    d.setHours(0, 0, 0, 0)
    return d
  }, [now.toDateString()])

  const tomorrow = useMemo(() => {
    const d = new Date(today)
    d.setDate(d.getDate() + 1)
    return d
  }, [today])

  const active = leads.filter(l => !['won', 'lost'].includes(l.status) && l.nextFollowUp)

  // Overdue = before today (a prior calendar day), not just "before this
  // exact minute" — otherwise a follow-up due later today keeps sliding
  // into Overdue the instant its clock time passes, even though it's still
  // today. Today = the whole calendar day, time already passed or not.
  const overdue      = active.filter(l => toMs(l.nextFollowUp) < today.getTime()).sort((a, b) => toMs(a.nextFollowUp) - toMs(b.nextFollowUp))
  const todayList    = active.filter(l => isSameDay(l.nextFollowUp, today)).sort((a, b) => toMs(a.nextFollowUp) - toMs(b.nextFollowUp))
  const tomorrowList = active.filter(l => isSameDay(l.nextFollowUp, tomorrow)).sort((a, b) => toMs(a.nextFollowUp) - toMs(b.nextFollowUp))
  const dayAfterTomorrow = new Date(tomorrow); dayAfterTomorrow.setDate(dayAfterTomorrow.getDate() + 1)
  // Every future follow-up, not just the next 10 — the whole point of this
  // tab is seeing every month's worth of remaining follow-ups at a glance.
  const upcoming     = active.filter(l => toMs(l.nextFollowUp) >= dayAfterTomorrow.getTime()).sort((a, b) => toMs(a.nextFollowUp) - toMs(b.nextFollowUp))
  // Every follow-up regardless of date, newest first — opposite direction
  // from Overdue's oldest-first (most-urgent-on-top) order, since "All" is
  // meant as a single at-a-glance feed rather than a priority queue.
  const all          = [...active].sort((a, b) => toMs(b.nextFollowUp) - toMs(a.nextFollowUp))

  if (loading) {
    return <div className="flex items-center justify-center h-64 text-sm text-gray-600">Loading follow-ups…</div>
  }

  const TABS = [
    { key: 'all',      label: 'All',      count: all.length },
    { key: 'overdue',  label: 'Overdue',  count: overdue.length },
    { key: 'today',    label: 'Today',    count: todayList.length },
    { key: 'tomorrow', label: 'Tomorrow', count: tomorrowList.length },
    { key: 'upcoming', label: 'Upcoming', count: upcoming.length },
    { key: 'demo',     label: 'Demo List', count: demoLeads.length },
  ] as const

  return (
    <div className="space-y-5 max-w-3xl">
      {doneModal && (
        <DoneModal lead={doneModal} onClose={() => setDoneModal(null)} onDone={handleDone} />
      )}
      {editModal && (
        <EditDateModal lead={editModal} onClose={() => setEditModal(null)} onSaved={handleDateSaved} />
      )}

      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button onClick={goBack} className="text-gray-500 hover:text-gray-300">
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div>
          <h1 className="page-title flex items-center gap-2">
            <Clock className="w-6 h-6 text-yellow-400" />
            Follow-ups
          </h1>
          <p className="text-sm text-gray-200 mt-1">
            {todayList.length > 0
              ? `${todayList.length} follow-up${todayList.length > 1 ? 's' : ''} due today`
              : 'No follow-ups due today'}
            {overdue.length > 0 && ` · ${overdue.length} overdue`}
          </p>
          </div>
        </div>
        <DesktopAlertsButton />
      </div>

      {loadError && (
        <div className="rounded-lg border border-red-900/50 bg-red-950/40 px-4 py-3 text-sm text-red-300">
          {loadError}
        </div>
      )}

      <div className="flex gap-1 p-1 bg-gray-800/60 rounded-xl w-fit">
        {TABS.map(t => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all ${
              tab === t.key
                ? 'bg-gray-700 text-white shadow'
                : 'text-gray-200 hover:text-white'
            }`}
          >
            {t.label}
            <span className={`text-xs px-1.5 py-0.5 rounded-full font-semibold ${
              tab === t.key ? 'bg-gold-500/20 text-gold-400' : 'bg-gray-700 text-gray-200'
            }`}>
              {t.count}
            </span>
          </button>
        ))}
      </div>

      {tab === 'all' && (
        <div>
          {all.length > 0
            ? <Section title="All Follow-ups" icon={<Calendar className="w-4 h-4 text-gray-400" />}
                color="text-gray-400" leads={all} now={now} navigate={navigate} showDate
                onDone={setDoneModal} onEdit={setEditModal} lastActivities={lastActivities} />
            : <Empty />}
        </div>
      )}

      {tab === 'overdue' && (
        <div>
          {overdue.length > 0
            ? <Section title="Overdue" icon={<AlertCircle className="w-4 h-4 text-red-400" />}
                color="text-red-400" leads={overdue} now={now} navigate={navigate} showDate
                onDone={setDoneModal} onEdit={setEditModal} lastActivities={lastActivities} />
            : <Empty />}
        </div>
      )}

      {tab === 'today' && (
        <div>
          {todayList.length > 0
            ? <Section title="Today" icon={<Clock className="w-4 h-4 text-yellow-400" />}
                color="text-yellow-400" leads={todayList} now={now} navigate={navigate}
                onDone={setDoneModal} onEdit={setEditModal} lastActivities={lastActivities} />
            : <Empty />}
        </div>
      )}

      {tab === 'tomorrow' && (
        <div>
          {tomorrowList.length > 0
            ? <Section title="Tomorrow" icon={<Calendar className="w-4 h-4 text-blue-400" />}
                color="text-blue-400" leads={tomorrowList} now={now} navigate={navigate}
                onDone={setDoneModal} onEdit={setEditModal} lastActivities={lastActivities} />
            : <Empty />}
        </div>
      )}

      {tab === 'upcoming' && (
        <div>
          {upcoming.length > 0
            ? <Section title="Upcoming" icon={<Calendar className="w-4 h-4 text-gray-400" />}
                color="text-gray-400" leads={upcoming} now={now} navigate={navigate} showDate
                onDone={setDoneModal} onEdit={setEditModal} lastActivities={lastActivities} />
            : <Empty />}
        </div>
      )}

      {tab === 'demo' && (
        <div>
          {demoLoading ? (
            <div className="glass-card p-12 text-center text-sm text-gray-600">Loading demo list…</div>
          ) : demoLeads.length > 0 ? (
            <DemoListSection leads={demoLeads} navigate={navigate} />
          ) : (
            <Empty />
          )}
        </div>
      )}
    </div>
  )
}

// Won -> green ("done"), Lost -> red ("rejected"), everything else -> amber
// (still needs another follow-up) — the same three-color read the source
// spreadsheet used, just as a plain dot next to each name instead of a
// colored row.
function demoDotClass(status: Lead['status']): string {
  if (status === 'won') return 'bg-green-500'
  if (status === 'lost') return 'bg-red-500'
  return 'bg-amber-500'
}

function DemoListSection({ leads, navigate }: { leads: Lead[]; navigate: (path: string) => void }) {
  const sorted = [...leads].sort((a, b) => a.name.localeCompare(b.name))
  return (
    <div className="glass-card divide-y divide-gray-800 overflow-hidden">
      {sorted.map(lead => (
        <div
          key={lead.id}
          onClick={() => navigate(`/leads/${lead.id}`)}
          className="flex items-start gap-3 px-4 py-3.5 hover:bg-white/[0.02] transition-colors cursor-pointer"
        >
          <span
            className={`w-2.5 h-2.5 rounded-full shrink-0 mt-1.5 ${demoDotClass(lead.status)}`}
            title={lead.status === 'won' ? 'Done' : lead.status === 'lost' ? 'Rejected' : 'Follow-up needed'}
          />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-gray-200 truncate">{lead.name}</p>
            <div className="flex items-center gap-2 mt-0.5 flex-wrap text-xs text-gray-200">
              {lead.phone && (
                <span className="flex items-center gap-1"><Phone className="w-3 h-3" />{lead.phone}</span>
              )}
              {lead.address && <span>· {lead.address}</span>}
              {lead.assignedToName && <span>· {lead.assignedToName}</span>}
            </div>
            {lead.notes && (
              <p className="text-xs text-gray-200 mt-1 line-clamp-2">{lead.notes}</p>
            )}
          </div>
          <ChevronRight className="w-4 h-4 text-gray-700 shrink-0 mt-1" />
        </div>
      ))}
    </div>
  )
}

function Empty() {
  return (
    <div className="glass-card p-12 text-center">
      <CheckCircle2 className="w-10 h-10 text-gray-700 mx-auto mb-3" />
      <p className="text-sm text-gray-500">No follow-ups here</p>
    </div>
  )
}

function Section({ title, icon, color, leads, now, navigate, showDate, onDone, onEdit, lastActivities }: {
  title: string
  icon: React.ReactNode
  color: string
  leads: Lead[]
  now: Date
  navigate: (path: string) => void
  showDate?: boolean
  onDone: (lead: Lead) => void
  onEdit: (lead: Lead) => void
  lastActivities: Map<string, LastActivity>
}) {
  return (
    <div>
      <div className={`flex items-center gap-2 mb-2 text-sm font-semibold ${color}`}>
        {icon}
        {title}
        <span className="text-xs bg-gray-800 text-gray-100 px-2 py-0.5 rounded-full font-normal">{leads.length}</span>
      </div>
      <div className="glass-card divide-y divide-gray-800 overflow-hidden">
        {leads.map(lead => {
          const statusCfg = LEAD_STATUS_CONFIG[lead.status]
          const dueMs = lead.nextFollowUp ? (lead.nextFollowUp as any)?.toDate ? (lead.nextFollowUp as any).toDate().getTime() : new Date(lead.nextFollowUp as any).getTime() : 0
          const isPast = dueMs < now.getTime()
          const lastAct = lastActivities.get(lead.id)
          return (
            <div key={lead.id} className="flex items-start gap-3 px-4 py-3.5 hover:bg-white/[0.02] transition-colors">
              {/* Done + Edit buttons */}
              <div className="flex flex-col items-center gap-2 pt-0.5 shrink-0">
                <button
                  onClick={() => onDone(lead)}
                  title="Mark as done"
                  className="w-5 h-5 rounded-full border-2 border-gray-600 hover:border-green-500 hover:bg-green-500/10 transition-all flex items-center justify-center group"
                >
                  <CheckCircle2 className="w-3 h-3 text-transparent group-hover:text-green-500 transition-colors" />
                </button>
                <button
                  onClick={() => onEdit(lead)}
                  title="Edit follow-up date"
                  className="text-gray-600 hover:text-indigo-400 transition-colors"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Lead info */}
              <div className="flex-1 min-w-0 cursor-pointer" onClick={() => navigate(`/leads/${lead.id}`)}>
                <p className="text-sm font-medium text-gray-200 truncate">{lead.name}</p>
                <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                  {lead.phone && (
                    <span className="flex items-center gap-1 text-xs text-gray-200">
                      <Phone className="w-3 h-3" />{lead.phone}
                    </span>
                  )}
                  {lead.assignedToName && (
                    <span className="text-xs text-gray-200">· {lead.assignedToName}</span>
                  )}
                </div>
                {/* Last activity note */}
                {lastAct && (
                  <div className="flex items-start gap-1.5 mt-1.5 bg-gray-800/50 rounded-lg px-2.5 py-1.5">
                    <MessageSquare className="w-3 h-3 text-indigo-400 mt-0.5 shrink-0" />
                    <p className="text-xs text-gray-100 line-clamp-2 leading-relaxed">
                      <span className="text-indigo-400 capitalize font-medium">{lastAct.type}</span>
                      {lastAct.performedByName && <span className="text-gray-200"> · {lastAct.performedByName}</span>}
                      <span className="text-gray-200"> — </span>
                      {lastAct.description}
                    </p>
                  </div>
                )}
                {!lastAct && (
                  <p className="text-xs text-gray-200 mt-1.5 italic">No activity logged yet</p>
                )}
              </div>

              <div className="flex items-center gap-3 shrink-0 cursor-pointer pt-0.5" onClick={() => navigate(`/leads/${lead.id}`)}>
                <div className="text-right">
                  <p className={`text-sm font-semibold ${isPast ? 'text-red-400' : 'text-yellow-400'}`}>
                    {formatTime(lead.nextFollowUp)}
                  </p>
                  {showDate && (
                    <p className="text-xs font-bold text-white bg-gray-700 rounded px-1.5 py-0.5 mt-0.5 inline-block whitespace-nowrap">{formatDateLabel(lead.nextFollowUp)}</p>
                  )}
                </div>
                <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${statusCfg.color} ${statusCfg.bg}`}>
                  {statusCfg.label}
                </span>
                <ChevronRight className="w-4 h-4 text-gray-700" />
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
