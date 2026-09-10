import { useState, useEffect } from 'react'
import { ArrowLeft, Plus, Phone, Pencil, Trash2, Navigation, Link as LinkIcon, PhoneCall, ChevronDown, ChevronUp, PlayCircle, MessageCircle } from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Modal } from '../../components/ui/Modal'
import { Input } from '../../components/ui/Input'
import { Textarea } from '../../components/ui/Textarea'
import { useAuth } from '../../contexts/AuthContext'
import { useGoBack } from '../../hooks/useGoBack'
import {
  db, collection, query, orderBy, limit, getDocs, onSnapshot, addDoc, updateDoc, doc, serverTimestamp, auth,
} from '../../lib/firebase'
import { canManageProjects } from '../../lib/utils'
import { trashItem } from '../../lib/trash'
import { describeFirestoreError } from '../../lib/errorMessage'
import { PageLoader } from '../../components/ui/LoadingSpinner'
import toast from 'react-hot-toast'

interface EmployeeCall {
  id: string
  startedAt: string | null
  endedAt: string | null
  endedReason: string
  transcript: string
  recordingUrl: string
  summary: string
  analysis: Record<string, unknown> | null
}

interface WhatsappMessage {
  id: string
  direction: 'outbound' | 'inbound'
  body: string
  status: string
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
  /** Written by api/vapi/webhook.ts after each AI follow-up call. */
  lastCallStatus?: 'answered' | 'missed'
  lastCallAt?: unknown
  /** Written by the whatsapp-send/whatsapp-webhook actions. */
  lastWhatsappStatus?: 'sent' | 'replied'
  lastWhatsappAt?: unknown
}

const emptyForm = { name: '', contact: '', notes: '' }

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
  const [historyOpenId, setHistoryOpenId] = useState<string | null>(null)
  const [callHistory, setCallHistory] = useState<Record<string, EmployeeCall[]>>({})
  const [loadingHistoryId, setLoadingHistoryId] = useState<string | null>(null)
  const [sendingWhatsappId, setSendingWhatsappId] = useState<string | null>(null)
  const [whatsappHistoryOpenId, setWhatsappHistoryOpenId] = useState<string | null>(null)
  const [whatsappHistory, setWhatsappHistory] = useState<Record<string, WhatsappMessage[]>>({})
  const [loadingWhatsappHistoryId, setLoadingWhatsappHistoryId] = useState<string | null>(null)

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

  async function callNow(e: Employee) {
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
        body: JSON.stringify({ employeeId: e.id, employeeName: e.name, phoneNumber: e.contact.trim() }),
      })
      const data = await res.json()
      if (res.status === 501) {
        toast.error('AI calling is not set up yet — Vapi credentials are missing.')
        return
      }
      if (!res.ok) {
        toast.error(data?.error || 'Failed to start call')
        return
      }
      toast.success(`Calling ${e.name}…`)
      setLiveStatus(prev => ({ ...prev, [e.id]: 'queued' }))
      if (data.callId) pollCallStatus(e.id, data.callId, idToken)
    } catch {
      toast.error('Failed to start call')
    } finally {
      setCallingId(null)
    }
  }

  // Polls every 3s for up to 2 minutes, or until Vapi reports the call has
  // ended — whichever comes first. Stops on its own either way so a stuck
  // call can't poll forever.
  function pollCallStatus(employeeId: string, callId: string, idToken: string) {
    let attempts = 0
    const maxAttempts = 40
    const interval = setInterval(async () => {
      attempts++
      try {
        const res = await fetch(`/api/vapi/status?callId=${encodeURIComponent(callId)}`, {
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

  async function toggleHistory(e: Employee) {
    const next = historyOpenId === e.id ? null : e.id
    setHistoryOpenId(next)
    if (next && !callHistory[e.id]) {
      setLoadingHistoryId(e.id)
      try {
        const snap = await getDocs(
          query(collection(db, 'employees', e.id, 'calls'), orderBy('createdAt', 'desc'), limit(10)),
        )
        setCallHistory(prev => ({ ...prev, [e.id]: snap.docs.map(d => ({ id: d.id, ...d.data() }) as EmployeeCall) }))
      } catch {
        toast.error("Couldn't load call history")
      } finally {
        setLoadingHistoryId(null)
      }
    }
  }

  async function sendWhatsapp(e: Employee) {
    if (!e.contact.trim()) {
      toast.error(`Add a phone number for ${e.name} first`)
      return
    }
    const idToken = await auth.currentUser?.getIdToken()
    if (!idToken) {
      toast.error('You must be signed in')
      return
    }
    setSendingWhatsappId(e.id)
    try {
      const res = await fetch('/api/vapi/whatsapp-send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ employeeId: e.id, phoneNumber: e.contact.trim() }),
      })
      const data = await res.json()
      if (res.status === 501) {
        toast.error('WhatsApp is not set up yet — Twilio credentials are missing.')
        return
      }
      if (!res.ok) {
        toast.error(data?.error || 'Failed to send WhatsApp message')
        return
      }
      toast.success(`WhatsApp sent to ${e.name}`)
    } catch {
      toast.error('Failed to send WhatsApp message')
    } finally {
      setSendingWhatsappId(null)
    }
  }

  async function toggleWhatsappHistory(e: Employee) {
    const next = whatsappHistoryOpenId === e.id ? null : e.id
    setWhatsappHistoryOpenId(next)
    if (next) {
      // Always refetch (not cached like call history) so a just-sent
      // message or a reply that arrived while the panel was closed shows
      // up immediately rather than needing a page refresh.
      setLoadingWhatsappHistoryId(e.id)
      try {
        const snap = await getDocs(
          query(collection(db, 'employees', e.id, 'whatsapp'), orderBy('createdAt', 'desc'), limit(20)),
        )
        setWhatsappHistory(prev => ({ ...prev, [e.id]: snap.docs.map(d => ({ id: d.id, ...d.data() }) as WhatsappMessage) }))
      } catch {
        toast.error("Couldn't load WhatsApp history")
      } finally {
        setLoadingWhatsappHistoryId(null)
      }
    }
  }

  function copyCheckInLink(e: Employee) {
    const link = `${window.location.origin}/checkin/${e.id}`
    navigator.clipboard.writeText(link)
      .then(() => toast.success(`Check-in link copied — send it to ${e.name}`))
      .catch(() => toast.error('Could not copy link'))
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
        {canManage && (
          <Button onClick={openAdd} icon={<Plus className="w-4 h-4" />} variant="warning">
            Add Employee
          </Button>
        )}
      </div>

      {employees.length === 0 ? (
        <Card>
          <p className="text-gray-500 text-sm text-center py-8">No employees added yet.</p>
        </Card>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {employees.map(emp => {
            const ts = emp.lastLocationAt as any
            const ms: number | null = emp.lastLocation
              ? (ts?.toMillis ? ts.toMillis() : ts?.toDate ? ts.toDate().getTime() : ts ? new Date(ts).getTime() : null)
              : null
            const isLive = ms !== null && Date.now() - ms < LIVE_WINDOW_MS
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
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${ms !== null ? (isLive ? 'bg-green-500' : 'bg-gray-600') : 'bg-gray-700'}`} />
                  <span className="text-gray-500 flex-1 text-left">
                    {ms === null
                      ? 'No location shared yet'
                      : isLive
                        ? 'Live'
                        : `Not connected (screen locked or closed) · last seen ${timeAgo(ms)}`}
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
                  <div className="mt-2 pt-2 border-t border-gray-800">
                    {liveStatus[emp.id] && (
                      <div className="flex items-center gap-1.5 mb-2 text-xs">
                        <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-yellow-500 animate-pulse" />
                        <span className="text-yellow-400 font-medium">
                          {{
                            queued: 'Queued…',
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
                        {historyOpenId === emp.id ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                    {!liveStatus[emp.id] && emp.lastCallStatus && (
                      <p className="text-[10px] text-gray-600 mt-1.5">
                        Last call: {emp.lastCallStatus === 'answered' ? 'Answered' : 'Missed'}
                      </p>
                    )}

                    {historyOpenId === emp.id && (
                      <div className="mt-2 space-y-2">
                        {loadingHistoryId === emp.id ? (
                          <p className="text-xs text-gray-600 text-center py-3">Loading…</p>
                        ) : (callHistory[emp.id] ?? []).length === 0 ? (
                          <p className="text-xs text-gray-600 text-center py-3">No calls yet.</p>
                        ) : (
                          (callHistory[emp.id] ?? []).map(call => (
                            <div key={call.id} className="rounded-lg border border-gray-800 p-2.5 text-xs space-y-1.5">
                              <div className="flex items-center justify-between text-gray-500">
                                <span>{call.startedAt ? new Date(call.startedAt).toLocaleString() : 'Unknown time'}</span>
                                <span className="capitalize">{call.endedReason.replace(/-/g, ' ')}</span>
                              </div>
                              {call.summary && <p className="text-gray-300">{call.summary}</p>}
                              {call.transcript && (
                                <p className="text-gray-500 whitespace-pre-wrap max-h-24 overflow-y-auto">{call.transcript}</p>
                              )}
                              {call.recordingUrl && (
                                <a href={call.recordingUrl} target="_blank" rel="noreferrer"
                                  className="flex items-center gap-1 text-indigo-400 hover:text-indigo-300">
                                  <PlayCircle className="w-3.5 h-3.5" /> Play recording
                                </a>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    )}

                    <div className="mt-2 pt-2 border-t border-gray-800">
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm" variant="secondary" className="flex-1"
                          icon={<MessageCircle className="w-3.5 h-3.5" />}
                          loading={sendingWhatsappId === emp.id}
                          onClick={() => sendWhatsapp(emp)}
                        >
                          Send WhatsApp
                        </Button>
                        <button
                          onClick={() => toggleWhatsappHistory(emp)}
                          className="p-2 rounded-lg border border-gray-800 text-gray-500 hover:text-gray-300 hover:border-gray-700"
                          title="WhatsApp history"
                        >
                          {whatsappHistoryOpenId === emp.id ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                      {emp.lastWhatsappStatus && (
                        <p className="text-[10px] text-gray-600 mt-1.5">
                          {emp.lastWhatsappStatus === 'replied' ? 'They replied' : 'Sent, no reply yet'}
                        </p>
                      )}

                      {whatsappHistoryOpenId === emp.id && (
                        <div className="mt-2 space-y-2">
                          {loadingWhatsappHistoryId === emp.id ? (
                            <p className="text-xs text-gray-600 text-center py-3">Loading…</p>
                          ) : (whatsappHistory[emp.id] ?? []).length === 0 ? (
                            <p className="text-xs text-gray-600 text-center py-3">No messages yet.</p>
                          ) : (
                            (whatsappHistory[emp.id] ?? []).map(msg => (
                              <div key={msg.id}
                                className={`rounded-lg border p-2.5 text-xs ${msg.direction === 'inbound' ? 'border-green-900 bg-green-950/30' : 'border-gray-800'}`}>
                                <p className="text-gray-500 mb-1">{msg.direction === 'inbound' ? `${emp.name} replied` : 'Sent'}</p>
                                <p className="text-gray-300 whitespace-pre-wrap">{msg.body}</p>
                              </div>
                            ))
                          )}
                        </div>
                      )}
                    </div>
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
