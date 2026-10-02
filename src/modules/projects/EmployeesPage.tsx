import { useState, useEffect } from 'react'
import { locationState, signalsOf, stateText, lastSignalText, STATE_DOT } from '../../lib/locationStatus'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, Plus, Phone, Pencil, Trash2, Navigation, Link as LinkIcon, PhoneCall, ChevronDown, ChevronUp, PlayCircle, PhoneIncoming, PhoneOutgoing, Map, Bot } from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Modal } from '../../components/ui/Modal'
import { Input } from '../../components/ui/Input'
import { Textarea } from '../../components/ui/Textarea'
import { useAuth } from '../../contexts/AuthContext'
import { useGoBack } from '../../hooks/useGoBack'
import {
  db, collection, query, orderBy, limit, getDocs, onSnapshot, addDoc, updateDoc, setDoc, doc, serverTimestamp, auth,
} from '../../lib/firebase'
import { canManageProjects } from '../../lib/utils'
import { trashItem } from '../../lib/trash'
import { describeFirestoreError } from '../../lib/errorMessage'
import { needsEnglishTranslation } from '../../lib/callTranscript'
import { PageLoader } from '../../components/ui/LoadingSpinner'
import toast from 'react-hot-toast'

interface EmployeeCall {
  id: string
  startedAt: string | null
  endedAt: string | null
  endedReason: string
  /** English, whatever language the call was in (see lib/callTranscript.ts) */
  transcript: string
  /** the call as spoken (Hindi), when `transcript` was translated */
  transcriptOriginal?: string | null
  recordingUrl: string
  /** why a call has no recording (voice-server/crm.py), when it has none */
  recordingError?: string | null
  summary: string
  analysis: Record<string, unknown> | null
  createdAt?: unknown
  /** 'galaxy-voice' from voice-server/crm.py; absent (older records, or the
   *  Vapi webhook) means it went through Vapi. */
  provider?: string
  /** 'manual' | 'daily' | 'location-reminder' | 'inbound' (the employee called the Viva number) — written by
   *  voice-server/crm.py's save_call. Absent on older records (before this field existed). */
  source?: string
  /** 'inbound' (the employee called the AI line) | 'outbound' (we called them).
   *  Absent on older records, which were all outbound. */
  direction?: string
}

function isInboundCall(call: { direction?: string; source?: string }) {
  return call.direction === 'inbound' || call.source === 'inbound'
}

/** Incoming (they called the AI line) vs Outgoing (the AI called them). */
function CallDirectionBadge({ inbound }: { inbound: boolean }) {
  const Icon = inbound ? PhoneIncoming : PhoneOutgoing
  return (
    <span
      className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 ${
        inbound ? 'bg-emerald-500/15 text-emerald-400' : 'bg-sky-500/15 text-sky-400'
      }`}
      title={inbound ? 'The employee called the AI line' : 'The AI called the employee'}
    >
      <Icon className="w-3 h-3" /> {inbound ? 'Incoming' : 'Outgoing'}
    </span>
  )
}

/** Playable recording (or why there is none), shared by both call lists. */
function CallRecording({ recordingUrl, recordingError }: { recordingUrl: string; recordingError?: string | null }) {
  if (!recordingUrl) return recordingError ? <p className="text-gray-400">No recording: {recordingError}</p> : null
  return (
    <div className="space-y-1">
      <audio controls preload="none" src={recordingUrl} className="w-full h-9" />
      <a href={recordingUrl} target="_blank" rel="noreferrer"
        className="flex items-center gap-1 text-indigo-400 hover:text-indigo-300">
        <PlayCircle className="w-3.5 h-3.5" /> Open recording in a new tab
      </a>
    </div>
  )
}

/** Small badge naming which engine placed a call — Galaxy's own agent or Vapi. */
function CallProviderBadge({ provider }: { provider?: string }) {
  const isGalaxy = provider === 'galaxy-voice' || provider === 'galaxy'
  return (
    <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 ${
      isGalaxy ? 'bg-amber-500/15 text-amber-400' : 'bg-indigo-500/15 text-indigo-400'
    }`}>
      {isGalaxy ? 'Galaxy' : 'Vapi'}
    </span>
  )
}


/** The conversation on the call ("Karishma: …" / "Rahul: …" lines) in English, folded away until opened.
 *  A Hindi transcript (an older call, saved before translation) is being translated by
 *  translateTranscripts below; `failed` means that didn't work and it's shown as spoken. */
function CallTranscript({ text, original, failed }: { text?: string; original?: string | null; failed?: boolean }) {
  const lines = (text || '').split('\n').map(l => l.trim()).filter(Boolean)
  if (!lines.length) return null
  const notEnglish = needsEnglishTranslation(text)
  return (
    <details className="rounded border border-gray-800">
      <summary className="cursor-pointer select-none px-2 py-1 text-gray-300 hover:text-white">
        Conversation ({lines.length} lines)
        {notEnglish && <span className="ml-2 text-[10px] text-gray-400">{failed ? 'English translation failed — shown as spoken' : 'Translating to English…'}</span>}
      </summary>
      <div className="px-2 pb-2 pt-1 space-y-1 max-h-72 overflow-y-auto">
        {lines.map((line, i) => {
          const m = line.match(/^([^:]{1,40}):\s*(.*)$/)
          return m ? (
            <p key={i} className="text-white"><span className={m[1].trim() === 'Karishma' || /^(ai|assistant|bot)$/i.test(m[1].trim()) ? 'text-amber-400' : 'text-emerald-400'}>{m[1]}: </span>{m[2]}</p>
          ) : <p key={i} className="text-white">{line}</p>
        })}
        {original && !notEnglish && (
          <details className="pt-1">
            <summary className="cursor-pointer select-none text-[10px] text-gray-400 hover:text-gray-200">As spoken (original language)</summary>
            <p className="whitespace-pre-wrap text-gray-400 pt-1">{original}</p>
          </details>
        )}
      </div>
    </details>
  )
}

// One entry per client site the employee mentioned during the call —
// extracted by Vapi's Structured Data plan on the Kavya assistant (see
// vapi_structured_data_schema.json). Older calls saved before that schema
// was configured won't have this, so callers fall back to summary/transcript.
interface ClientReport {
  clientName: string
  tasksCompleted: string
  tasksPending: string
  problemsFaced: string
  clientComplaint: string
}

function getClientReports(analysis: Record<string, unknown> | null): ClientReport[] {
  if (!analysis) return []
  // Vapi nests extracted fields under analysis.structuredData; be
  // permissive in case a future/older payload puts them at the top level.
  const structured = (analysis as any).structuredData ?? analysis
  const reports = structured?.clientReports
  return Array.isArray(reports) ? reports : []
}

// Inbound calls from a number that doesn't match any employee's contact —
// written by api/vapi/webhook.ts into the top-level 'unmatchedCalls'
// collection instead of being silently dropped.
interface UnmatchedCall {
  id: string
  callerNumber: string | null
  startedAt: string | null
  endedAt: string | null
  endedReason: string
  transcript: string
  transcriptOriginal?: string | null
  recordingUrl: string
  summary: string
  analysis: Record<string, unknown> | null
  createdAt?: unknown
  provider?: string
}

// Vapi's webhook doesn't always carry startedAt (older records saved before
// that field was mapped correctly have it as null forever) — fall back to
// the Firestore write time so a call still shows *some* date instead of
// "Unknown time".
function formatCallTime(startedAt: string | null, createdAt: unknown): string {
  let date: Date | null = startedAt ? new Date(startedAt) : null
  if ((!date || isNaN(date.getTime())) && createdAt) {
    const ts = createdAt as any
    date = ts?.toDate ? ts.toDate() : ts?.toMillis ? new Date(ts.toMillis()) : null
  }
  if (!date || isNaN(date.getTime())) return 'Unknown time'
  return date.toLocaleString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
  })
}

// A manually-maintained roster (name, contact) — separate from the 'users'
// login-accounts collection, since most field employees never sign into the
// CRM. lastLocation/lastLocationAt stay optional: they only ever get set if
// this employee's name is later wired up to a real location source.
interface Employee {
  id: string
  name: string
  contact: string
  notes: string
  lastLocation?: { lat: number; lng: number }
  lastLocationAt?: unknown
  /** written by the Android app; locationOff = the phone's Location switch is off (never "Live" then) */
  deviceStatus?: { onCall?: boolean; screenOn?: boolean; locationOff?: boolean; heartbeatAt?: unknown; appVersion?: string }
  /** Written by api/vapi/webhook.ts after each AI follow-up call. */
  lastCallStatus?: 'answered' | 'missed'
  lastCallAt?: unknown
  /** Opt-in: check-stale-locations calls this employee with a one-way
   *  "please turn your location back on" reminder the moment they go stale.
   *  Being trialled on one phone before enabling more broadly. */
  locationReminderCall?: boolean
  /** when true no automatic AI call (daily site report / location reminder) is ever placed; "Call Now" still works */
  noAutoCalls?: boolean
}

const emptyForm = { name: '', contact: '', notes: '' }

// settings/voiceAgent — written by voice-server/ (heartbeat every 2 min) and
// by the provider switch below. 'galaxy' = our own agent on the office server
// PC dialing through the Viva number; 'vapi' = the hosted Vapi assistant.
interface VoiceAgentSettings {
  provider?: 'galaxy' | 'vapi'
  serverHeartbeatAt?: { toMillis?: () => number } | null
  activeCallId?: string | null
}
const VOICE_SERVER_STALE_MS = 5 * 60 * 1000

// Position pings arrive at most every 30s (see EmployeeCheckIn.tsx), so this
// needs to be comfortably above that or a live connection would flicker to
// "Not connected" between pings — 90s gives one full missed ping of slack
// before actually calling it disconnected.
const LIVE_WINDOW_MS = 90_000

function timeAgo(ms: number): string {
  const diff = Date.now() - ms
  if (diff < 60_000) return 'just now'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

export function EmployeesPage() {
  const { user, role } = useAuth()
  const canManage = canManageProjects(role ?? 'pending')
  const goBack = useGoBack('/projects')
  const navigate = useNavigate()

  const [employees, setEmployees] = useState<Employee[]>([])
  const [loading, setLoading] = useState(true)
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<Employee | null>(null)
  const [form, setForm] = useState(emptyForm)
  const [saving, setSaving] = useState(false)
  const [callingId, setCallingId] = useState<string | null>(null)
  // Live "ringing / in progress / ended" text shown next to Call Now while a
  // call is active — polled from Vapi rather than waiting for the
  // end-of-call webhook, which can take a while to land.
  const [liveStatus, setLiveStatus] = useState<Record<string, string>>({})
  // Each employee's history opens independently — a Set of ids rather than a
  // single id, so looking at one card's recording doesn't collapse another's.
  const [openHistoryIds, setOpenHistoryIds] = useState<Set<string>>(new Set())
  const [voiceAgent, setVoiceAgent] = useState<VoiceAgentSettings | null>(null)
  const [callHistory, setCallHistory] = useState<Record<string, EmployeeCall[]>>({})
  const [loadingHistoryIds, setLoadingHistoryIds] = useState<Set<string>>(new Set())
  const [unmatchedOpen, setUnmatchedOpen] = useState(false)
  const [unmatchedCalls, setUnmatchedCalls] = useState<UnmatchedCall[] | null>(null)
  const [loadingUnmatched, setLoadingUnmatched] = useState(false)
  // Calls whose Hindi transcript couldn't be translated to English (see translateTranscripts).
  const [translateFailedIds, setTranslateFailedIds] = useState<Set<string>>(new Set())

  useEffect(() => {
    const q = query(collection(db, 'employees'), orderBy('name', 'asc'))
    return onSnapshot(
      q,
      snap => {
        setEmployees(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Employee))
        setLoading(false)
      },
      err => {
        console.error(err)
        setLoading(false)
        toast.error(describeFirestoreError(err, "Couldn't load employees"))
      },
    )
  }, [])

  useEffect(() => {
    return onSnapshot(
      doc(db, 'settings', 'voiceAgent'),
      snap => setVoiceAgent((snap.data() as VoiceAgentSettings) ?? {}),
      err => toast.error(describeFirestoreError(err, "Couldn't load AI calling status")),
    )
  }, [])

  const voiceProvider = voiceAgent?.provider === 'vapi' ? 'vapi' : 'galaxy'
  const heartbeatMs = voiceAgent?.serverHeartbeatAt?.toMillis?.() ?? null
  const voiceServerOnline = heartbeatMs !== null && Date.now() - heartbeatMs < VOICE_SERVER_STALE_MS

  async function setVoiceProvider(provider: 'galaxy' | 'vapi') {
    try {
      await setDoc(doc(db, 'settings', 'voiceAgent'), { provider }, { merge: true })
      toast.success(provider === 'galaxy' ? 'AI calls now use the Galaxy voice agent' : 'AI calls now use Vapi')
    } catch (err) {
      toast.error(describeFirestoreError(err, "Couldn't switch AI calling"))
    }
  }

  const openAdd = () => {
    setEditing(null)
    setForm(emptyForm)
    setModalOpen(true)
  }

  const openEdit = (e: Employee) => {
    setEditing(e)
    setForm({ name: e.name, contact: e.contact, notes: e.notes })
    setModalOpen(true)
  }

  const handleSave = async () => {
    if (!form.name.trim()) {
      toast.error('Name is required')
      return
    }
    setSaving(true)
    try {
      if (editing) {
        await updateDoc(doc(db, 'employees', editing.id), { ...form, updatedAt: serverTimestamp() })
        toast.success('Employee updated')
      } else {
        await addDoc(collection(db, 'employees'), {
          ...form,
          createdBy: user?.id ?? '', createdByName: user?.name ?? '',
          createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
        })
        toast.success('Employee added')
      }
      setModalOpen(false)
    } catch (err) {
      toast.error(describeFirestoreError(err, 'Failed to save employee'))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (e: Employee) => {
    if (!window.confirm(`Delete "${e.name}"? It will go to the Recycle Bin.`)) return
    try {
      await trashItem('employees', e.id, user?.id ?? '', user?.name ?? 'Unknown')
      toast.success('Employee moved to Recycle Bin')
    } catch {
      toast.error('Failed to delete employee')
    }
  }

  function openLocation(e: Employee) {
    if (!e.lastLocation) {
      toast.error(`${e.name} hasn't shared a location yet`)
      return
    }
    window.open(`https://www.google.com/maps?q=${e.lastLocation.lat},${e.lastLocation.lng}`, '_blank', 'noopener,noreferrer')
  }

  async function callNow(e: Employee, source: 'manual' | 'location-reminder' = 'manual') {
    if (!e.contact.trim()) {
      toast.error(`Add a phone number for ${e.name} first`)
      return
    }
    const idToken = await auth.currentUser?.getIdToken()
    if (!idToken) {
      toast.error('You must be signed in')
      return
    }
    setCallingId(e.id)
    try {
      const res = await fetch('/api/vapi/call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ employeeId: e.id, employeeName: e.name, phoneNumber: e.contact.trim(), source }),
      })
      const data = await res.json()
      if (res.status === 501) {
        toast.error('AI calling is not set up yet — Vapi credentials are missing.')
        return
      }
      if (res.status === 503) {
        toast.error(data?.message || 'The Galaxy voice agent is offline.')
        return
      }
      if (!res.ok) {
        toast.error(data?.error || 'Failed to start call')
        return
      }
      toast.success(source === 'location-reminder' ? `Calling ${e.name} with the location reminder…` : `Calling ${e.name}…`)
      setLiveStatus(prev => ({ ...prev, [e.id]: 'queued' }))
      if (data.callId) pollCallStatus(e.id, data.callId, idToken, data.provider)
    } catch {
      toast.error('Failed to start call')
    } finally {
      setCallingId(null)
    }
  }

  // Polls every 3s for up to 2 minutes, or until Vapi reports the call has
  // ended — whichever comes first. Stops on its own either way so a stuck
  // call can't poll forever.
  function pollCallStatus(employeeId: string, callId: string, idToken: string, provider?: string) {
    let attempts = 0
    // Galaxy calls can wait behind another call in the server's queue, so
    // they get a longer window (8 min) than Vapi's (2 min).
    const maxAttempts = provider === 'galaxy' ? 160 : 40
    const interval = setInterval(async () => {
      attempts++
      try {
        const providerParam = provider === 'galaxy' ? '&provider=galaxy' : ''
        const res = await fetch(`/api/vapi/status?callId=${encodeURIComponent(callId)}${providerParam}`, {
          headers: { Authorization: `Bearer ${idToken}` },
        })
        const data = await res.json()
        if (res.ok && data.status) {
          setLiveStatus(prev => ({ ...prev, [employeeId]: data.status }))
          if (data.status === 'ended') {
            clearInterval(interval)
            // Give the webhook a moment to land, then clear the live badge
            // so the card falls back to its normal "Last call" line.
            setTimeout(() => setLiveStatus(prev => {
              const next = { ...prev }
              delete next[employeeId]
              return next
            }), 5000)
          }
        }
      } catch { /* skip this tick, try again next interval */ }
      if (attempts >= maxAttempts) clearInterval(interval)
    }, 3000)
  }

  /** Older calls (saved before transcripts were translated at save time) can still hold the
   *  Hindi as spoken. The server translates each once, writes the English back to the call
   *  (call records are Admin-SDK-only in firestore.rules) and returns it for `apply`. */
  async function translateTranscripts(
    calls: { id: string; transcript: string }[],
    employeeId: string | null,
    apply: (callId: string, english: string, original: string) => void,
  ) {
    const pending = calls.filter(c => needsEnglishTranslation(c.transcript))
    if (!pending.length) return
    const idToken = await auth.currentUser?.getIdToken()
    if (!idToken) return
    const failed: string[] = []
    await Promise.all(pending.map(async c => {
      try {
        const res = await fetch('/api/vapi/translate-transcript', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
          body: JSON.stringify({ employeeId, callId: c.id }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || typeof data?.transcript !== 'string') throw new Error(data?.error || `HTTP ${res.status}`)
        apply(c.id, data.transcript, c.transcript)
      } catch (err) {
        console.error(`translate-transcript ${c.id}`, err)
        failed.push(c.id)
      }
    }))
    if (failed.length) {
      setTranslateFailedIds(prev => new Set([...prev, ...failed]))
      toast.error(`Couldn't translate ${failed.length} call transcript${failed.length > 1 ? 's' : ''} to English`)
    }
  }

  async function toggleHistory(e: Employee) {
    const isOpen = openHistoryIds.has(e.id)
    setOpenHistoryIds(prev => {
      const next = new Set(prev)
      if (isOpen) next.delete(e.id); else next.add(e.id)
      return next
    })
    if (!isOpen) {
      // Always refetch on open (not just the first time) so a call that
      // just landed shows up without needing a full page refresh.
      setLoadingHistoryIds(prev => new Set(prev).add(e.id))
      try {
        const snap = await getDocs(
          query(collection(db, 'employees', e.id, 'calls'), orderBy('createdAt', 'desc'), limit(10)),
        )
        const calls = snap.docs.map(d => ({ id: d.id, ...d.data() }) as EmployeeCall)
        setCallHistory(prev => ({ ...prev, [e.id]: calls }))
        void translateTranscripts(calls, e.id, (callId, english, original) =>
          setCallHistory(prev => ({
            ...prev,
            [e.id]: (prev[e.id] ?? []).map(c => c.id === callId ? { ...c, transcript: english, transcriptOriginal: c.transcriptOriginal || original } : c),
          })))
      } catch {
        toast.error("Couldn't load call history")
      } finally {
        setLoadingHistoryIds(prev => {
          const next = new Set(prev)
          next.delete(e.id)
          return next
        })
      }
    }
  }

  async function toggleUnmatched() {
    const next = !unmatchedOpen
    setUnmatchedOpen(next)
    if (next) {
      setLoadingUnmatched(true)
      try {
        const snap = await getDocs(
          query(collection(db, 'unmatchedCalls'), orderBy('createdAt', 'desc'), limit(20)),
        )
        const calls = snap.docs.map(d => ({ id: d.id, ...d.data() }) as UnmatchedCall)
        setUnmatchedCalls(calls)
        void translateTranscripts(calls, null, (callId, english, original) =>
          setUnmatchedCalls(prev => (prev ?? []).map(c =>
            c.id === callId ? { ...c, transcript: english, transcriptOriginal: c.transcriptOriginal || original } : c)))
      } catch {
        toast.error("Couldn't load unmatched calls")
      } finally {
        setLoadingUnmatched(false)
      }
    }
  }

  async function deleteCall(employeeId: string, callId: string) {
    if (!window.confirm('Delete this call record? This cannot be undone.')) return
    const idToken = await auth.currentUser?.getIdToken()
    if (!idToken) {
      toast.error('You must be signed in')
      return
    }
    try {
      const res = await fetch('/api/vapi/delete-call', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ employeeId, callId }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        toast.error(data?.error || 'Failed to delete call')
        return
      }
      setCallHistory(prev => ({ ...prev, [employeeId]: (prev[employeeId] ?? []).filter(c => c.id !== callId) }))
      toast.success('Call record deleted')
    } catch {
      toast.error('Failed to delete call')
    }
  }

  async function deleteUnmatchedCall(callId: string) {
    if (!window.confirm('Delete this call record? This cannot be undone.')) return
    const idToken = await auth.currentUser?.getIdToken()
    if (!idToken) {
      toast.error('You must be signed in')
      return
    }
    try {
      const res = await fetch('/api/vapi/delete-call', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ callId }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        toast.error(data?.error || 'Failed to delete call')
        return
      }
      setUnmatchedCalls(prev => (prev ?? []).filter(c => c.id !== callId))
      toast.success('Call record deleted')
    } catch {
      toast.error('Failed to delete call')
    }
  }

  function copyCheckInLink(e: Employee) {
    const link = `${window.location.origin}/checkin/${e.id}`
    navigator.clipboard.writeText(link)
      .then(() => toast.success(`Check-in link copied — send it to ${e.name}`))
      .catch(() => toast.error('Could not copy link'))
  }

  async function toggleLocationReminderCall(e: Employee) {
    const next = !e.locationReminderCall
    try {
      await updateDoc(doc(db, 'employees', e.id), { locationReminderCall: next })
      toast.success(next
        ? `Galaxy will call ${e.name} if their location disconnects`
        : `Reminder calls off for ${e.name}`)
    } catch (err) {
      toast.error(describeFirestoreError(err, 'Could not update this'))
    }
  }

  async function toggleNoAutoCalls(e: Employee) {
    const next = !e.noAutoCalls
    try {
      await updateDoc(doc(db, 'employees', e.id), { noAutoCalls: next })
      toast.success(next
        ? `${e.name} will no longer get automatic AI calls`
        : `${e.name} will get the daily AI call again`)
    } catch (err) {
      toast.error(describeFirestoreError(err, 'Could not update this'))
    }
  }

  if (loading) return <PageLoader />

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <button onClick={goBack} className="text-gray-500 hover:text-gray-300">
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div>
            <h1 className="page-title">Employees</h1>
            <p className="text-sm text-gray-500 mt-0.5">{employees.length} employee{employees.length === 1 ? '' : 's'}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button onClick={() => navigate('/projects/team-map')} icon={<Map className="w-4 h-4" />} variant="secondary">
            Team Map
          </Button>
          {canManage && (
            <Button onClick={openAdd} icon={<Plus className="w-4 h-4" />} variant="warning">
              Add Employee
            </Button>
          )}
        </div>
      </div>

      {canManage && (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <Bot className="w-4 h-4 text-gray-500 shrink-0" />
              <span className="text-sm font-semibold text-gray-100">AI calling</span>
              {voiceProvider === 'galaxy' ? (
                <span className="flex items-center gap-1.5 text-xs text-gray-400">
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${voiceServerOnline ? 'bg-green-500' : 'bg-red-500'}`} />
                  {voiceServerOnline
                    ? voiceAgent?.activeCallId ? 'Galaxy voice agent · on a call' : 'Galaxy voice agent · online'
                    : heartbeatMs ? `Galaxy voice agent · offline since ${timeAgo(heartbeatMs)}` : 'Galaxy voice agent · offline'}
                </span>
              ) : (
                <span className="text-xs text-gray-400">Vapi</span>
              )}
            </div>
            <div className="flex rounded-lg border border-gray-800 overflow-hidden text-xs">
              {(['galaxy', 'vapi'] as const).map(p => (
                <button
                  key={p}
                  onClick={() => voiceProvider !== p && setVoiceProvider(p)}
                  className={`px-3 py-1.5 ${voiceProvider === p ? 'bg-indigo-600 text-white' : 'text-gray-400 hover:bg-gray-800'}`}
                >
                  {p === 'galaxy' ? 'Galaxy agent' : 'Vapi'}
                </button>
              ))}
            </div>
          </div>
          {voiceProvider === 'galaxy' && (
            <p className="text-xs text-gray-500 mt-1.5">
              Call Now and the 9 PM daily calls dial from the Viva number via the office server PC — Hindi or English, with transcript, English report and recording saved below. Employees can also call the Viva number (080 7155 5975) themselves to give the report; those calls are saved the same way, marked "Incoming".
            </p>
          )}
        </Card>
      )}

      {canManage && (
        <Card>
          <button onClick={toggleUnmatched} className="w-full flex items-center justify-between gap-2 text-left">
            <span className="flex items-center gap-1.5 text-sm font-semibold text-gray-100">
              <PhoneIncoming className="w-4 h-4 text-gray-500" /> Unrecognized inbound calls
            </span>
            {unmatchedOpen ? <ChevronUp className="w-4 h-4 text-gray-500" /> : <ChevronDown className="w-4 h-4 text-gray-500" />}
          </button>
          <p className="text-xs text-gray-500 mt-1">Calls to the AI line from a number that doesn't match any employee's contact.</p>
          {unmatchedOpen && (
            <div className="mt-3 space-y-2">
              {loadingUnmatched ? (
                <p className="text-xs text-gray-400 text-center py-3">Loading…</p>
              ) : (unmatchedCalls ?? []).length === 0 ? (
                <p className="text-xs text-gray-400 text-center py-3">None yet.</p>
              ) : (
                (unmatchedCalls ?? []).map(call => (
                  <div key={call.id} className="rounded-lg border border-gray-800 p-2.5 text-xs space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-white font-medium">
                        {formatCallTime(call.startedAt, call.createdAt)}
                      </span>
                      <div className="flex items-center gap-2 shrink-0">
                        <CallDirectionBadge inbound />
                        <CallProviderBadge provider={call.provider} />
                        <span className="text-white">{call.callerNumber ?? 'Unknown number'}</span>
                        <button
                          onClick={() => deleteUnmatchedCall(call.id)}
                          className="text-gray-500 hover:text-red-400"
                          title="Delete this call record"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                    {(() => {
                      const reports = getClientReports(call.analysis)
                      if (reports.length > 0) {
                        return (
                          <div className="space-y-2">
                            {reports.map((cr, i) => (
                              <div key={i} className="rounded border border-gray-700 p-2 space-y-1">
                                <p className="text-white font-semibold">{cr.clientName || 'Unnamed client'}</p>
                                {cr.tasksPending && <p className="text-white"><span className="text-gray-300">Task Pending: </span>{cr.tasksPending}</p>}
                                {cr.problemsFaced && <p className="text-white"><span className="text-gray-300">Problems Faced: </span>{cr.problemsFaced}</p>}
                                {cr.tasksCompleted && <p className="text-white"><span className="text-gray-300">Tasks Completed: </span>{cr.tasksCompleted}</p>}
                                {cr.clientComplaint && <p className="text-white"><span className="text-gray-300">Client Complaint: </span>{cr.clientComplaint}</p>}
                              </div>
                            ))}
                          </div>
                        )
                      }
                      return <p className="text-gray-400">{call.summary || 'No site report captured for this call.'}</p>
                    })()}
                    <CallTranscript text={call.transcript} original={call.transcriptOriginal} failed={translateFailedIds.has(call.id)} />
                    <CallRecording recordingUrl={call.recordingUrl} recordingError={(call as { recordingError?: string | null }).recordingError} />
                  </div>
                ))
              )}
            </div>
          )}
        </Card>
      )}

      {employees.length === 0 ? (
        <Card>
          <p className="text-gray-500 text-sm text-center py-8">No employees added yet.</p>
        </Card>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {employees.map(emp => {
            const signals = signalsOf(emp)
            const ms = emp.lastLocation ? signals.lastLocationMs : null
            const state = locationState(signals, Date.now())
            return (
              <Card key={emp.id}>
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-sm font-semibold text-gray-100 truncate">{emp.name}</h3>
                  {canManage && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button onClick={() => openEdit(emp)} className="p-1 rounded hover:bg-gray-800 text-gray-500 hover:text-gray-300">
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button onClick={() => handleDelete(emp)} className="p-1 rounded hover:bg-gray-800 text-gray-500 hover:text-red-400">
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
                <div className="mt-2 space-y-1.5 text-xs text-gray-400">
                  {emp.contact && (
                    <div className="flex items-center gap-1.5"><Phone className="w-3 h-3 shrink-0" /> {emp.contact}</div>
                  )}
                  {emp.notes && <p className="text-gray-500 whitespace-pre-wrap pt-1">{emp.notes}</p>}
                </div>
                <button
                  onClick={() => openLocation(emp)}
                  className="mt-3 w-full flex items-center gap-1.5 text-xs rounded-lg border border-gray-800 px-3 py-2 hover:border-indigo-500 hover:bg-gray-800/50 transition-colors"
                >
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${ms !== null ? STATE_DOT[state] : 'bg-gray-700'}`} />
                  <span className="text-white flex-1 text-left">
                    {ms === null ? 'No location shared yet' : stateText(state, signals, Date.now())}
                    {emp.deviceStatus?.appVersion && <span className="text-gray-400"> · app {emp.deviceStatus.appVersion}</span>}
                    {lastSignalText(signals, Date.now()) && <span className="block text-gray-400">{lastSignalText(signals, Date.now())}</span>}
                  </span>
                  <Navigation className="w-3.5 h-3.5 text-gray-600 shrink-0" />
                </button>
                {canManage && (
                  <button
                    onClick={() => copyCheckInLink(emp)}
                    className="mt-2 w-full flex items-center justify-center gap-1.5 text-xs text-gray-500 hover:text-indigo-400 py-1"
                  >
                    <LinkIcon className="w-3 h-3 shrink-0" /> Copy check-in link
                  </button>
                )}
                {canManage && (
                  <button
                    onClick={() => toggleLocationReminderCall(emp)}
                    title="When on, Galaxy calls this employee with a one-way voice reminder the moment their location disconnects — currently being trialled on one phone."
                    className={`mt-1 w-full flex items-center justify-center gap-1.5 text-xs py-1 transition-colors ${
                      emp.locationReminderCall ? 'text-amber-400 hover:text-amber-300' : 'text-gray-600 hover:text-gray-400'
                    }`}
                  >
                    <Bot className="w-3 h-3 shrink-0" />
                    {emp.locationReminderCall ? 'Reminder call: ON' : 'Call if disconnected: off'}
                  </button>
                )}
                {canManage && (
                  <button
                    onClick={() => toggleNoAutoCalls(emp)}
                    title="When this says 'No automatic AI calls', the 9 PM daily site-report call and the location reminder call skip this employee. Call Now still works."
                    className={`mt-1 w-full flex items-center justify-center gap-1.5 text-xs py-1 transition-colors ${
                      emp.noAutoCalls ? 'text-red-400 hover:text-red-300' : 'text-gray-600 hover:text-gray-400'
                    }`}
                  >
                    <Bot className="w-3 h-3 shrink-0" />
                    {emp.noAutoCalls ? 'No automatic AI calls' : 'Automatic AI calls: on'}
                  </button>
                )}

                {canManage && (
                  <div className="mt-2 pt-2 border-t border-gray-800">
                    {liveStatus[emp.id] && (
                      <div className="flex items-center gap-1.5 mb-2 text-xs">
                        <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-yellow-500 animate-pulse" />
                        <span className="text-yellow-400 font-medium">
                          {{
                            queued: 'Queued…',
                            dialing: 'Dialing…',
                            ringing: 'Ringing…',
                            'in-progress': 'Call in progress…',
                            forwarding: 'Connecting…',
                            ended: 'Call ended',
                          }[liveStatus[emp.id]] ?? liveStatus[emp.id]}
                        </span>
                      </div>
                    )}
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm" variant="secondary" className="flex-1"
                        icon={<PhoneCall className="w-3.5 h-3.5" />}
                        loading={callingId === emp.id}
                        onClick={() => callNow(emp)}
                      >
                        Call Now
                      </Button>
                      <button
                        onClick={() => toggleHistory(emp)}
                        className="p-2 rounded-lg border border-gray-800 text-gray-500 hover:text-gray-300 hover:border-gray-700"
                        title="Call history"
                      >
                        {openHistoryIds.has(emp.id) ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                    {emp.locationReminderCall && (
                      <Button
                        size="sm" variant="secondary" className="w-full mt-2"
                        icon={<Navigation className="w-3.5 h-3.5" />}
                        loading={callingId === emp.id}
                        onClick={() => callNow(emp, 'location-reminder')}
                        title="Places the exact one-way call the stale-location cron sends automatically, right now, for testing"
                      >
                        Test "turn location on" call
                      </Button>
                    )}
                    {!liveStatus[emp.id] && emp.lastCallStatus && (
                      <p className="text-[10px] text-white mt-1.5">
                        Last call: {emp.lastCallStatus === 'answered' ? 'Answered' : 'Missed'}
                      </p>
                    )}

                    {openHistoryIds.has(emp.id) && (
                      <div className="mt-2 space-y-2">
                        {loadingHistoryIds.has(emp.id) ? (
                          <p className="text-xs text-gray-400 text-center py-3">Loading…</p>
                        ) : (callHistory[emp.id] ?? []).length === 0 ? (
                          <p className="text-xs text-gray-400 text-center py-3">No calls yet.</p>
                        ) : (
                          (callHistory[emp.id] ?? []).map(call => (
                            <div key={call.id} className="rounded-lg border border-gray-800 p-2.5 text-xs space-y-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-white font-medium">
                                  {formatCallTime(call.startedAt, call.createdAt)}
                                </span>
                                <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                                  <CallDirectionBadge inbound={isInboundCall(call)} />
                                  <CallProviderBadge provider={call.provider} />
                                  {call.source === 'location-reminder' && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 bg-amber-500/15 text-amber-400">
                                      Location reminder
                                    </span>
                                  )}
                                  <span className="capitalize text-white">{call.endedReason.replace(/-/g, ' ')}</span>
                                  <button
                                    onClick={() => deleteCall(emp.id, call.id)}
                                    className="text-gray-500 hover:text-red-400"
                                    title="Delete this call record"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </div>
                              {(() => {
                                const reports = getClientReports(call.analysis)
                                if (reports.length > 0) {
                                  return (
                                    <div className="space-y-2">
                                      {reports.map((cr, i) => (
                                        <div key={i} className="rounded border border-gray-700 p-2 space-y-1">
                                          <p className="text-white font-semibold">{cr.clientName || 'Unnamed client'}</p>
                                          {cr.tasksPending && <p className="text-white"><span className="text-gray-300">Task Pending: </span>{cr.tasksPending}</p>}
                                          {cr.problemsFaced && <p className="text-white"><span className="text-gray-300">Problems Faced: </span>{cr.problemsFaced}</p>}
                                          {cr.tasksCompleted && <p className="text-white"><span className="text-gray-300">Tasks Completed: </span>{cr.tasksCompleted}</p>}
                                          {cr.clientComplaint && <p className="text-white"><span className="text-gray-300">Client Complaint: </span>{cr.clientComplaint}</p>}
                                        </div>
                                      ))}
                                    </div>
                                  )
                                }
                                return <p className="text-gray-400">{call.summary || 'No site report captured for this call.'}</p>
                              })()}
                              <CallTranscript text={call.transcript} original={call.transcriptOriginal} failed={translateFailedIds.has(call.id)} />
                              <CallRecording recordingUrl={call.recordingUrl} recordingError={(call as { recordingError?: string | null }).recordingError} />
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                )}
              </Card>
            )
          })}
        </div>
      )}

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? 'Edit Employee' : 'Add Employee'}
        footer={
          <div className="flex gap-2 justify-end">
            <Button variant="ghost" onClick={() => setModalOpen(false)}>Cancel</Button>
            <Button onClick={handleSave} loading={saving}>Save</Button>
          </div>
        }
      >
        <div className="space-y-3">
          <Input label="Name *" placeholder="e.g. Dheeraj"
            value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
          <Input label="Contact" placeholder="+91 98765 43210"
            value={form.contact} onChange={e => setForm(f => ({ ...f, contact: e.target.value }))} />
          <Textarea label="Notes" placeholder="Role, site, etc."
            value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} />
        </div>
      </Modal>
    </div>
  )
}
