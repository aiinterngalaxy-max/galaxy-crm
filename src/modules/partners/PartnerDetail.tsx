import { useState, useEffect } from 'react'
import { useParams, useNavigate, Link } from 'react-router-dom'
import {
  ArrowLeft, Phone, Mail, MapPin, MessageCircle, Building2,
  TrendingUp, Users, CheckCircle2, XCircle, Clock, Edit2, Save, X, CalendarClock, Plus,
} from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { Input } from '../../components/ui/Input'
import { Select } from '../../components/ui/Select'
import { Textarea } from '../../components/ui/Textarea'
import { Badge } from '../../components/ui/Badge'
import { Card, StatCard } from '../../components/ui/Card'
import { PageLoader } from '../../components/ui/LoadingSpinner'
import { EmptyState } from '../../components/ui/EmptyState'
import { QuoteDocuments } from '../../components/QuoteDocuments'
import { useAuth } from '../../contexts/AuthContext'
import { useGoBack } from '../../hooks/useGoBack'
import { Modal } from '../../components/ui/Modal'
import { ActivityLog } from '../leads/ActivityLog'
import { CallRecordingField } from '../../components/CallRecordingField'
import { recordingRequiredFor, recordingReady, recordingFields, analyzeCall, type RecordingAttachment } from '../../lib/callRecording'
import { db, collection, doc, onSnapshot, updateDoc, getDocs, serverTimestamp, query, where, Timestamp } from '../../lib/firebase'
import { formatCurrency, formatCurrencyShort, formatDate, toDate, canManageLeads, LEAD_STATUS_CONFIG } from '../../lib/utils'
import type { Partner, Lead, PartnerType, LeadActivity, ActivityType, CallOutcome } from '../../types'
import toast from 'react-hot-toast'

const ACTIVITY_TYPE_OPTIONS = [
  { value: 'call', label: 'Phone Call' },
  { value: 'meeting', label: 'Meeting' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'email', label: 'Email' },
  { value: 'note', label: 'Note' },
  { value: 'follow_up', label: 'Follow-up Scheduled' },
]

const CALL_OUTCOME_OPTIONS = [
  { value: 'answered', label: 'Answered' },
  { value: 'ringing', label: 'Ringing' },
  { value: 'voicemail', label: 'Voicemail' },
  { value: 'no_answer', label: 'No Answer' },
  { value: 'callback_requested', label: 'Callback Requested' },
  { value: 'interested', label: 'Interested' },
  { value: 'not_interested', label: 'Not Interested' },
]

const PARTNER_TYPE_OPTIONS = [
  { value: 'architect', label: 'Architect' },
  { value: 'interior_designer', label: 'Interior Designer' },
  { value: 'builder', label: 'Builder' },
  { value: 'consultant', label: 'Consultant' },
  { value: 'dealer', label: 'Dealer' },
  { value: 'other', label: 'Other' },
]

const PARTNER_TYPE_LABELS: Record<PartnerType, string> = {
  architect: 'Architect',
  interior_designer: 'Interior Designer',
  builder: 'Builder',
  consultant: 'Consultant',
  dealer: 'Dealer',
  other: 'Other',
}

export function PartnerDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const goBack = useGoBack('/partners')
  const { user, role } = useAuth()
  const canEdit = role ? canManageLeads(role) : false
  const [partner, setPartner] = useState<Partner | null>(null)
  const [leads, setLeads] = useState<Lead[]>([])
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editData, setEditData] = useState<Partial<Partner>>({})
  const [followUpDate, setFollowUpDate] = useState('')
  const [followUpNote, setFollowUpNote] = useState('')
  const [savingFollowUp, setSavingFollowUp] = useState(false)

  // Log Activity (same form as a lead's). Entries live on the partner doc itself, newest first.
  const [showActivityForm, setShowActivityForm] = useState(false)
  const [actType, setActType] = useState<ActivityType>('call')
  const [actNote, setActNote] = useState('')
  const [actOutcome, setActOutcome] = useState<CallOutcome | ''>('')
  const [actFollowUp, setActFollowUp] = useState('')
  const [actRecording, setActRecording] = useState<RecordingAttachment | null>(null)
  const [actPerformedBy, setActPerformedBy] = useState('')
  const [actSubmitting, setActSubmitting] = useState(false)
  const [bdUsers, setBdUsers] = useState<{ id: string; name: string }[]>([])

  useEffect(() => {
    getDocs(collection(db, 'users')).then(snap => {
      setBdUsers(snap.docs
        .map(d => ({ id: d.id, ...d.data() } as { id: string; name: string; role: string }))
        .filter(u => ['bd_exec', 'dept_head', 'management', 'super_admin'].includes(u.role))
        .map(u => ({ id: u.id, name: u.name })))
    }).catch(console.error)
  }, [])

  useEffect(() => {
    if (!id) return
    const unsub = onSnapshot(doc(db, 'partners', id), snap => {
      if (snap.exists()) {
        const p = { id: snap.id, ...snap.data() } as Partner
        setPartner(p)
        setEditData(p)
      }
      setLoading(false)
    })
    return unsub
  }, [id])

  useEffect(() => {
    if (!id) return
    const unsub = onSnapshot(
      query(collection(db, 'leads'), where('partnerId', '==', id)),
      snap => setLeads(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Lead))
    )
    return unsub
  }, [id])

  const handleSave = async () => {
    if (!id) return
    setSaving(true)
    try {
      await updateDoc(doc(db, 'partners', id), {
        ...editData,
        updatedAt: serverTimestamp(),
      })
      toast.success('Partner updated')
      setEditing(false)
    } catch {
      toast.error('Failed to update')
    } finally {
      setSaving(false)
    }
  }

  const saveFollowUp = async () => {
    if (!id || !followUpDate) return
    setSavingFollowUp(true)
    try {
      await updateDoc(doc(db, 'partners', id), {
        nextFollowUp: Timestamp.fromDate(new Date(followUpDate)),
        followUpNote: followUpNote.trim(),
        updatedAt: serverTimestamp(),
      })
      toast.success('Follow-up scheduled')
      setFollowUpDate('')
      setFollowUpNote('')
    } catch {
      toast.error('Failed to schedule follow-up')
    } finally {
      setSavingFollowUp(false)
    }
  }

  const clearFollowUp = async () => {
    if (!id) return
    setSavingFollowUp(true)
    try {
      await updateDoc(doc(db, 'partners', id), {
        nextFollowUp: null,
        followUpNote: '',
        updatedAt: serverTimestamp(),
      })
      toast.success('Follow-up cleared')
    } catch {
      toast.error('Failed to clear follow-up')
    } finally {
      setSavingFollowUp(false)
    }
  }

  const activities = ((partner?.activities ?? []) as LeadActivity[])

  const saveActivities = async (next: LeadActivity[], extra: Record<string, unknown> = {}) => {
    await updateDoc(doc(db, 'partners', id!), { activities: next, updatedAt: serverTimestamp(), ...extra })
  }

  const submitActivity = async () => {
    if (!actNote.trim() || !id) return
    if (recordingRequiredFor(actType) && !recordingReady(actRecording)) { toast.error('Upload the call recording first — a call follow-up cannot be saved without it'); return }
    if (actRecording && !recordingReady(actRecording)) { toast.error('Wait for the recording to finish uploading'); return }
    setActSubmitting(true)
    try {
      const performer = bdUsers.find(u => u.id === actPerformedBy) ?? { id: user?.id ?? '', name: user?.name ?? '' }
      const entry: Record<string, unknown> = {
        id: `act-${Date.now()}`,
        leadId: id,
        type: actType,
        description: actNote.trim(),
        performedBy: performer.id,
        performedByName: performer.name,
        createdAt: Timestamp.fromDate(new Date()),
      }
      if (actOutcome) entry.outcome = actOutcome
      if (actFollowUp) entry.followUpDate = Timestamp.fromDate(new Date(actFollowUp))
      if (recordingReady(actRecording)) Object.assign(entry, recordingFields(actRecording))
      // like a lead: logging without a new follow-up date clears the pending reminder
      await saveActivities([entry as unknown as LeadActivity, ...activities], {
        nextFollowUp: actFollowUp ? Timestamp.fromDate(new Date(actFollowUp)) : null,
        ...(actFollowUp ? {} : { followUpNote: '' }),
      })
      toast.success('Activity logged')
      setShowActivityForm(false)
      setActNote(''); setActRecording(null); setActOutcome(''); setActFollowUp(''); setActPerformedBy('')
    } catch (err) {
      console.error(err)
      toast.error('Failed to log activity')
    } finally {
      setActSubmitting(false)
    }
  }

  const deleteActivity = async (activityId: string) => {
    try {
      await saveActivities(activities.filter(a => a.id !== activityId))
      toast.success('Activity deleted')
    } catch {
      toast.error('Failed to delete activity')
    }
  }

  const analyseActivity = async (act: LeadActivity) => {
    if (!act.transcript) return
    toast.loading("Reading the customer's mood and interest…", { id: `an-${act.id}` })
    try {
      const analysis = await analyzeCall(act.transcript)
      await saveActivities(activities.map(a => (a.id === act.id ? { ...a, analysis } : a)))
      toast.success('Done', { id: `an-${act.id}` })
    } catch {
      toast.error('Could not read this call — please try again', { id: `an-${act.id}` })
    }
  }

  if (loading) return <PageLoader />
  if (!partner) return (
    <div className="text-center py-20 text-gray-500">
      Partner not found. <button className="text-gold-400 underline" onClick={() => navigate('/partners')}>Go back</button>
    </div>
  )

  // Stats
  const totalLeads = leads.length
  const wonLeads   = leads.filter(l => l.status === 'won')
  const lostLeads  = leads.filter(l => l.status === 'lost')
  const activeLeads = leads.filter(l => !['won', 'lost'].includes(l.status))
  const totalRevenue = wonLeads.reduce((s, l) => s + (l.estimatedBudget || 0), 0)
  const pipelineValue = activeLeads.reduce((s, l) => s + (l.estimatedBudget || 0), 0)
  const conversionRate = totalLeads > 0 ? Math.round((wonLeads.length / totalLeads) * 100) : 0

  // Sort leads: active first, then won, then lost
  const sortedLeads = [...leads].sort((a, b) => {
    const order = { won: 1, lost: 2 }
    const aO = ['won', 'lost'].includes(a.status) ? (order[a.status as keyof typeof order] ?? 0) : 0
    const bO = ['won', 'lost'].includes(b.status) ? (order[b.status as keyof typeof order] ?? 0) : 0
    return aO - bO
  })

  return (
    <div className="space-y-5 max-w-5xl">
      {/* Back + header (same layout as the lead page) */}
      <div className="flex items-start gap-4">
        <button onClick={goBack} className="text-gray-500 hover:text-gray-300 mt-1">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="page-title">{partner.firmName || partner.name}</h1>
            <Badge
              color={partner.status === 'active' ? 'text-green-400' : 'text-gray-400'}
              bg={partner.status === 'active' ? 'bg-green-900/30' : 'bg-gray-800'}
              className="text-sm px-3 py-1"
            >
              {partner.status === 'active' ? 'Active' : 'Inactive'}
            </Badge>
          </div>
          <p className="text-xs text-gray-500 mt-1">
            {partner.firmName ? `${partner.name} · ` : ''}{PARTNER_TYPE_LABELS[partner.type]}
          </p>
        </div>
        {!editing ? (
          <div className="flex gap-2">
            {canEdit && (
              <Button variant="secondary" icon={<Plus className="w-4 h-4" />} size="sm" onClick={() => setShowActivityForm(true)}>Log Activity</Button>
            )}
            <Button data-tour="add-btn" variant="secondary" icon={<Edit2 className="w-4 h-4" />} size="sm" onClick={() => setEditing(true)}>Edit</Button>
          </div>
        ) : (
          <div className="flex gap-2">
            <Button variant="secondary" icon={<X className="w-4 h-4" />} size="sm" onClick={() => { setEditing(false); setEditData(partner) }}>Cancel</Button>
            <Button icon={<Save className="w-4 h-4" />} size="sm" loading={saving} onClick={handleSave}>Save</Button>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {/* Left: profile — pinned on desktop so it can't end before the
            stats+leads column and leave blank grid space next to it (see
            LeadDetail, which had the same 1-col/2-col grid and hit this). */}
        <div className="space-y-4 lg:sticky lg:top-5 lg:self-start lg:max-h-[calc(100vh-6rem)] lg:overflow-y-auto lg:pr-1">
          <Card>
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">{editing ? 'Edit Partner' : 'Contact'}</h3>

            {editing ? (
              <div className="space-y-3">
                <Input label="Contact Name" value={editData.name || ''} onChange={e => setEditData(d => ({ ...d, name: e.target.value }))} />
                <Input label="Firm Name" value={editData.firmName || ''} onChange={e => setEditData(d => ({ ...d, firmName: e.target.value }))} />
                <Select
                  label="Type"
                  options={PARTNER_TYPE_OPTIONS}
                  value={editData.type}
                  onChange={e => setEditData(d => ({ ...d, type: e.target.value as PartnerType }))}
                />
                <Input label="Phone" value={editData.phone || ''} onChange={e => setEditData(d => ({ ...d, phone: e.target.value }))} />
                <Input label="WhatsApp" value={editData.whatsapp || ''} onChange={e => setEditData(d => ({ ...d, whatsapp: e.target.value }))} />
                <Input label="Email" type="email" value={editData.email || ''} onChange={e => setEditData(d => ({ ...d, email: e.target.value }))} />
                <Input label="City" value={editData.city || ''} onChange={e => setEditData(d => ({ ...d, city: e.target.value }))} />
                <Input label="GST Number" value={editData.gstNo || ''} onChange={e => setEditData(d => ({ ...d, gstNo: e.target.value.toUpperCase() }))} style={{ textTransform: 'uppercase' }} />
                <Select
                  label="Status"
                  options={[{ value: 'active', label: 'Active' }, { value: 'inactive', label: 'Inactive' }]}
                  value={editData.status}
                  onChange={e => setEditData(d => ({ ...d, status: e.target.value as 'active' | 'inactive' }))}
                />
                <Textarea label="Notes" value={editData.notes || ''} onChange={e => setEditData(d => ({ ...d, notes: e.target.value }))} rows={3} />
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="flex items-center gap-2 text-sm">
                  <Phone className="w-4 h-4 text-gray-600" />
                  <a href={`tel:${partner.phone}`} className="text-gray-200 hover:text-indigo-400">{partner.phone}</a>
                </div>
                {partner.whatsapp && (
                  <div className="flex items-center gap-2 text-sm">
                    <MessageCircle className="w-4 h-4 text-gray-600" />
                    <a href={`https://wa.me/91${partner.whatsapp.replace(/\D/g, '').slice(-10)}`} target="_blank" rel="noopener noreferrer" className="text-gray-200 hover:text-green-400">{partner.whatsapp}</a>
                  </div>
                )}
                {partner.email && (
                  <div className="flex items-center gap-2 text-sm">
                    <Mail className="w-4 h-4 text-gray-600" />
                    <a href={`mailto:${partner.email}`} className="text-gray-200 hover:text-indigo-400">{partner.email}</a>
                  </div>
                )}
                {partner.city && (
                  <div className="flex items-start gap-2 text-sm">
                    <MapPin className="w-4 h-4 text-gray-600 mt-0.5" />
                    <span className="text-gray-400">{partner.city}</span>
                  </div>
                )}
                {partner.gstNo && (
                  <div className="flex items-center gap-2 text-sm">
                    <Building2 className="w-4 h-4 text-gray-600" />
                    <span className="font-mono tracking-wide text-gray-300">{partner.gstNo}</span>
                  </div>
                )}
                <div className="pt-1 border-t border-gray-800 flex flex-col gap-1.5 text-xs">
                  <div className="flex justify-between">
                    <span className="text-gray-500">Type</span>
                    <span className="text-gray-300">{PARTNER_TYPE_LABELS[partner.type]}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">Added</span>
                    <span className="text-gray-300">{formatDate(partner.createdAt)}</span>
                  </div>
                </div>
                {partner.notes && (
                  <div className="pt-1 border-t border-gray-800">
                    <p className="text-xs text-gray-500 mb-1">Notes</p>
                    <p className="text-sm text-gray-400">{partner.notes}</p>
                  </div>
                )}
              </div>
            )}
          </Card>

          {/* Follow-up */}
          <Card>
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">Follow-up</h3>

            {partner.nextFollowUp ? (
              <div className="mb-3">
                {(() => {
                  const followMs = toDate(partner.nextFollowUp)?.getTime() ?? 0
                  const overdue = followMs > 0 && followMs < Date.now()
                  return (
                    <span className={`inline-flex items-center gap-1.5 text-sm px-2.5 py-1 rounded-lg ${overdue ? 'bg-red-900/30 text-red-400' : 'bg-green-900/30 text-green-400'}`}>
                      <CalendarClock className="w-3.5 h-3.5" />
                      {formatDate(partner.nextFollowUp, 'dd MMM yyyy, hh:mm a')}{overdue ? ' · Overdue' : ''}
                    </span>
                  )
                })()}
                {partner.followUpNote && <p className="text-sm text-gray-400 mt-2">{partner.followUpNote}</p>}
              </div>
            ) : (
              <p className="text-xs text-gray-600 mb-3">No follow-up scheduled.</p>
            )}

            {canEdit && (
              <div className="space-y-2">
                <input
                  type="datetime-local"
                  value={followUpDate}
                  onChange={e => setFollowUpDate(e.target.value)}
                  className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 focus:outline-none focus:border-gray-500"
                />
                <input
                  type="text"
                  value={followUpNote}
                  onChange={e => setFollowUpNote(e.target.value)}
                  placeholder="Note (optional)"
                  className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-200 placeholder-gray-600 focus:outline-none focus:border-gray-500"
                />
                <div className="flex gap-2">
                  <Button size="sm" icon={<Save className="w-3.5 h-3.5" />} loading={savingFollowUp} disabled={!followUpDate} onClick={saveFollowUp}>
                    {partner.nextFollowUp ? 'Update' : 'Schedule'}
                  </Button>
                  {partner.nextFollowUp && (
                    <Button size="sm" variant="secondary" disabled={savingFollowUp} onClick={clearFollowUp}>Clear</Button>
                  )}
                </div>
              </div>
            )}
          </Card>

          {/* Quote PDFs */}
          <QuoteDocuments
            collectionName="partners"
            docId={id!}
            documents={partner.quoteDocuments ?? []}
            canEdit={canEdit}
            uploadedByName={user?.name}
          />
        </div>

        {/* Right: stats + leads */}
        <div className="lg:col-span-2 space-y-5">
          {/* Stats row */}
          <div data-tour="stat-cards" className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <StatCard label="Total Leads" value={totalLeads} icon={<Users className="w-5 h-5 text-blue-400" />} iconBg="bg-blue-500/20" />
            <StatCard label="Won" value={wonLeads.length} icon={<CheckCircle2 className="w-5 h-5 text-green-400" />} iconBg="bg-green-500/20"
              subValue={`${conversionRate}% rate`}
            />
            <StatCard label="Revenue" value={totalRevenue > 0 ? formatCurrencyShort(totalRevenue) : '₹0'} icon={<TrendingUp className="w-5 h-5 text-gold-400" />} iconBg="bg-gold-500/20" />
            <StatCard label="Pipeline" value={pipelineValue > 0 ? formatCurrencyShort(pipelineValue) : '₹0'} icon={<Clock className="w-5 h-5 text-violet-400" />} iconBg="bg-violet-500/20" />
          </div>

          {/* Leads table */}
          <div data-tour="partner-leads"><Card padding="none" className="overflow-hidden">
            <div className="p-5 border-b border-gray-800 flex items-center justify-between">
              <h3 className="section-header">Leads from this Partner ({totalLeads})</h3>
              <Link
                to={`/leads?partnerId=${partner.id}`}
                className="text-xs text-gold-400 hover:text-gold-300 transition-colors"
              >
                View all
              </Link>
            </div>

            {leads.length === 0 ? (
              <div className="px-5 py-10">
                <EmptyState
                  icon={<Users className="w-6 h-6" />}
                  title="No leads yet"
                  description="When you add a lead from this partner, it will appear here"
                />
              </div>
            ) : (
              <div className="divide-y divide-gray-800">
                {sortedLeads.map(lead => {
                  const statusCfg = LEAD_STATUS_CONFIG[lead.status]
                  return (
                    <Link
                      key={lead.id}
                      to={`/leads/${lead.id}`}
                      className="flex items-center gap-4 px-5 py-3.5 hover:bg-white/[0.02] transition-colors"
                    >
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-gray-200 truncate">{lead.name}</p>
                        <div className="flex items-center gap-2 mt-0.5">
                          {lead.address && (
                            <p className="text-xs text-gray-500 truncate">{lead.address}</p>
                          )}
                          {lead.propertySize && (
                            <span className="text-xs text-gray-600">· {lead.propertySize}</span>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        {lead.estimatedBudget && (
                          <p className="text-sm text-gray-300 hidden sm:block">{formatCurrencyShort(lead.estimatedBudget)}</p>
                        )}
                        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${statusCfg.color} ${statusCfg.bg}`}>
                          {statusCfg.label}
                        </span>
                      </div>
                    </Link>
                  )
                })}
              </div>
            )}
          </Card></div>

          {/* Activity timeline */}
          <Card padding="none">
            <div className="p-5 border-b border-gray-800 flex items-center justify-between">
              <h3 className="section-header">Activity Timeline</h3>
              {canEdit && (
                <Button variant="secondary" size="sm" icon={<Plus className="w-3.5 h-3.5" />} onClick={() => setShowActivityForm(true)}>Log Activity</Button>
              )}
            </div>
            <ActivityLog activities={activities} onDelete={canEdit ? deleteActivity : undefined} onAnalyse={canEdit ? analyseActivity : undefined} />
          </Card>

          {/* Summary breakdown */}
          {totalLeads > 0 && (
            <Card>
              <h3 className="section-header mb-4">Performance Breakdown</h3>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-green-900/30 flex items-center justify-center">
                    <CheckCircle2 className="w-4 h-4 text-green-400" />
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-gray-100">{wonLeads.length} Won</p>
                    <p className="text-xs text-gray-500">{formatCurrency(totalRevenue)}</p>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-blue-900/30 flex items-center justify-center">
                    <Clock className="w-4 h-4 text-blue-400" />
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-gray-100">{activeLeads.length} Active</p>
                    <p className="text-xs text-gray-500">{formatCurrency(pipelineValue)} pipeline</p>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-red-900/30 flex items-center justify-center">
                    <XCircle className="w-4 h-4 text-red-400" />
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-gray-100">{lostLeads.length} Lost</p>
                    <p className="text-xs text-gray-500">{conversionRate}% win rate</p>
                  </div>
                </div>
              </div>
            </Card>
          )}
        </div>
      </div>

      {/* Log Activity Modal */}
      <Modal
        open={showActivityForm}
        onClose={() => setShowActivityForm(false)}
        title="Log Activity"
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setShowActivityForm(false)}>Cancel</Button>
            <Button onClick={submitActivity} loading={actSubmitting}
              disabled={(recordingRequiredFor(actType) && !recordingReady(actRecording)) || (!!actRecording && !recordingReady(actRecording))}>Save Activity</Button>
          </>
        }
      >
        <div className="space-y-4">
          <Select label="Activity Type" options={ACTIVITY_TYPE_OPTIONS} value={actType}
            onChange={e => setActType(e.target.value as ActivityType)} />
          {actType === 'call' && (
            <Select label="Call Outcome" options={CALL_OUTCOME_OPTIONS} placeholder="Select outcome"
              value={actOutcome} onChange={e => setActOutcome(e.target.value as CallOutcome)} />
          )}
          <Textarea label="Notes *" placeholder="What happened? Key points discussed…"
            value={actNote} onChange={e => setActNote(e.target.value)} rows={3} />
          <CallRecordingField value={actRecording} onChange={setActRecording} required={recordingRequiredFor(actType)} />
          <Select
            label="Performed by"
            value={actPerformedBy || user?.id || ''}
            onChange={e => setActPerformedBy(e.target.value)}
            options={bdUsers.map(u => ({ value: u.id, label: u.name }))}
            placeholder={user?.name ?? 'Select team member'}
          />
          <Input label="Schedule Follow-up" type="datetime-local"
            value={actFollowUp} onChange={e => setActFollowUp(e.target.value)}
            hint="Leave blank if no further follow-up is needed — this clears any pending reminder for this partner." />
        </div>
      </Modal>
    </div>
  )
}
