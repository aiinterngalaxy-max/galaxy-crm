import { useState, useEffect } from 'react'
import { isHiddenAssignee } from '../../lib/hiddenAssignees'
import { trashItem } from '../../lib/trash'
import { useParams, useNavigate } from 'react-router-dom'
import {
  ArrowLeft, Phone, Mail, MapPin, Edit2, Calendar,
  CheckCircle2, XCircle, Plus, Clock, UserCheck, ExternalLink,
  FileText as QuoteIcon, FolderOpen, Trash2, MessageSquare, Star, MessageCircle
} from 'lucide-react'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Modal } from '../../components/ui/Modal'
import { Select } from '../../components/ui/Select'
import { Textarea } from '../../components/ui/Textarea'
import { Input } from '../../components/ui/Input'
import { ActivityLog } from './ActivityLog'
import { nextProjectCode } from '../../lib/counters'
import { DEFAULT_WORKFLOW_STAGES } from '../projects/ProjectDetail'
import { useGoBack } from '../../hooks/useGoBack'
import { QuoteDocuments } from '../../components/QuoteDocuments'
import { useAuth } from '../../contexts/AuthContext'
import {
  db, doc, getDoc, updateDoc, addDoc, collection, getDocs, query, where,
  serverTimestamp, Timestamp, deleteDoc, orderBy, setDoc, onSnapshot, arrayUnion,
} from '../../lib/firebase'
import {
  LEAD_STATUS_CONFIG, getScoreColor, getScoreBg, getLeadScoreBreakdown, formatDate,
  formatCurrency, canManageLeads, detectNegativeNote
} from '../../lib/utils'
import { recalcLeadScore, registerLeadCall } from '../../lib/leadScore'
import { syncStatusFromNote } from '../../lib/leadStatus'
import { CallRecordingField } from '../../components/CallRecordingField'
import { recordingRequiredFor, recordingReady, recordingFields, analyzeCall, type RecordingAttachment } from '../../lib/callRecording'
import type { Lead, LeadStatus, LeadActivity, ActivityType, CallOutcome, Quotation, QuoteDoc } from '../../types'
import toast from 'react-hot-toast'

const STATUS_OPTIONS = Object.entries(LEAD_STATUS_CONFIG).map(([v, c]) => ({
  value: v, label: c.label
}))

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

export function LeadDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const goBack = useGoBack('/leads')
  const { user, role, isAdmin } = useAuth()
  const [lead, setLead] = useState<Lead | null>(null)
  const [activities, setActivities] = useState<LeadActivity[]>([])
  const [quotations, setQuotations] = useState<Quotation[]>([])
  const [loading, setLoading] = useState(true)
  const [showActivityForm, setShowActivityForm] = useState(false)
  const [actRecording, setActRecording] = useState<RecordingAttachment | null>(null)
  const [showConvertModal, setShowConvertModal] = useState(false)
  const [converting, setConverting] = useState(false)
  const [convertingProject, setConvertingProject] = useState(false)
  const [updating, setUpdating] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [showEditModal, setShowEditModal] = useState(false)
  const [editData, setEditData] = useState<Partial<Lead>>({})
  const [editSaving, setEditSaving] = useState(false)
  const [feedbackLink, setFeedbackLink] = useState<{ token: string; used: boolean; rating?: number; feedback?: string } | null>(null)
  const [sharingFeedback, setSharingFeedback] = useState(false)

  // Activity form state
  const [actType, setActType] = useState<ActivityType>('call')
  const [actNote, setActNote] = useState('')
  const [actOutcome, setActOutcome] = useState<CallOutcome | ''>('')
  const [actFollowUp, setActFollowUp] = useState('')
  const [actSubmitting, setActSubmitting] = useState(false)
  const [actPerformedBy, setActPerformedBy] = useState<string>('')
  const [bdUsers, setBdUsers] = useState<{ id: string; name: string }[]>([])

  // pickers leave out the hidden team members, except one the lead is already assigned to (so its dropdown does not go blank)
  const pickable = (keepId?: string) => bdUsers.filter(u => !isHiddenAssignee(u.name) || u.id === keepId)
  const canEdit = role ? canManageLeads(role) : false
  const isWon = lead?.status === 'won'
  const isConverted = !!lead?.convertedToCustomerId

  useEffect(() => {
    if (!id) return
    async function load() {
      try {
        const docSnap = await getDoc(doc(db, 'leads', id!))
        if (docSnap.exists()) {
          setLead({ id: docSnap.id, ...docSnap.data() } as Lead)
        }

        const actSnap = await getDocs(query(
          collection(db, 'leads', id!, 'activities'),
          orderBy('createdAt', 'desc')
        ))
        setActivities(actSnap.docs.map(d => ({ id: d.id, ...d.data() }) as LeadActivity))
      } catch (err) {
        console.error(err)
      } finally {
        setLoading(false)
      }
    }
    load()
  }, [id])

  // Load linked quotations
  useEffect(() => {
    if (!id) return
    getDocs(query(collection(db, 'quotations'), where('leadId', '==', id)))
      .then(snap => setQuotations(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Quotation)))
      .catch(console.error)
  }, [id])

  // Load BD team members for "performed by" selector
  useEffect(() => {
    getDocs(collection(db, 'users')).then(snap => {
      const users = snap.docs
        .map(d => ({ id: d.id, ...d.data() } as { id: string; name: string; role: string }))
        .filter(u => ['bd_exec', 'dept_head', 'management', 'super_admin'].includes(u.role))
        .map(u => ({ id: u.id, name: u.name }))
      setBdUsers(users)
    }).catch(console.error)
  }, [])

  // Live-watch the currently-shared feedback link (if any) while the edit modal
  // is open, so the moment the client submits via WhatsApp their star rating and
  // feedback flow straight into the same fields the staff can also fill in
  // manually — no page refresh, no separate "apply" step. Only reachable via
  // the client's own single-use link (demoFeedbackLinks security rules), so
  // this can only ever go from unset -> the client's real submission, once.
  useEffect(() => {
    if (!showEditModal || !lead?.pendingFeedbackToken) { setFeedbackLink(null); return }
    const token = lead.pendingFeedbackToken
    const unsub = onSnapshot(doc(db, 'demoFeedbackLinks', token), snap => {
      if (!snap.exists()) { setFeedbackLink(null); return }
      const d = snap.data() as { used?: boolean; rating?: number; feedback?: string }
      setFeedbackLink({ token, used: !!d.used, rating: d.rating, feedback: d.feedback })
      if (d.used) {
        setEditData(prev => ({ ...prev, demoRating: d.rating ?? prev.demoRating, demoFeedback: d.feedback ?? prev.demoFeedback }))
      }
    })
    return unsub
  }, [showEditModal, lead?.pendingFeedbackToken])

  const updateStatus = async (newStatus: LeadStatus) => {
    if (!lead || !id) return
    setUpdating(true)
    try {
      // Reaching the Demo stage means the site visit happened. It is never unset —
      // a completed demo stays completed as the lead moves on to Quote and beyond.
      const marksDemo = newStatus === 'demo' && !lead.demoGiven
      await updateDoc(doc(db, 'leads', id), {
        status: newStatus,
        ...(marksDemo ? { demoGiven: true } : {}),
        updatedAt: serverTimestamp(),
      })
      await addDoc(collection(db, 'leads', id, 'activities'), {
        leadId: id,
        type: 'status_change',
        description: `Status changed from ${LEAD_STATUS_CONFIG[lead.status].label} to ${LEAD_STATUS_CONFIG[newStatus].label}`,
        performedBy: user?.id,
        performedByName: user?.name,
        createdAt: serverTimestamp(),
      })
      const newScore = await recalcLeadScore(id)
      setLead(prev => prev
        ? { ...prev, status: newStatus, ...(marksDemo ? { demoGiven: true } : {}), ...(newScore != null ? { aiScore: newScore } : {}) }
        : null)
      toast.success('Status updated')
    } catch {
      toast.error('Update failed')
    } finally {
      setUpdating(false)
    }
  }

  const convertToCustomer = async () => {
    if (!lead || !id) return
    setConverting(true)
    try {
      // 1. Create customer document from lead data
      const customerRef = await addDoc(collection(db, 'customers'), {
        name: lead.name,
        email: lead.email || '',
        phone: lead.phone,
        address: lead.address || '',
        customerType: 'residential',
        tags: [],
        leadId: id,
        projectIds: [],
        quotationIds: [],
        invoiceIds: [],
        totalRevenue: 0,
        outstandingAmount: 0,
        isActive: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })

      // 2. Update lead with customer reference
      await updateDoc(doc(db, 'leads', id), {
        convertedToCustomerId: customerRef.id,
        status: 'won',
        updatedAt: serverTimestamp(),
      })

      // 3. Log activity
      await addDoc(collection(db, 'leads', id, 'activities'), {
        leadId: id,
        type: 'status_change',
        description: `Lead converted to customer. Customer profile created.`,
        performedBy: user?.id,
        performedByName: user?.name,
        createdAt: serverTimestamp(),
      })

      setLead(prev => prev ? { ...prev, convertedToCustomerId: customerRef.id, status: 'won' } : null)
      toast.success('Lead converted to customer!')
      setShowConvertModal(false)

      // Navigate to customer
      navigate(`/customers/${customerRef.id}`)
    } catch (err) {
      toast.error('Conversion failed')
      console.error(err)
    } finally {
      setConverting(false)
    }
  }

  // Lead → Project in one click: makes the customer profile too if it doesn't exist yet,
  // then creates the project (same default workflow stages as the quotation flow).
  const convertToProject = async () => {
    if (!lead || !id) return
    if (lead.convertedToProjectId) { navigate(`/projects/${lead.convertedToProjectId}`); return }
    setConvertingProject(true)
    try {
      let customerId = lead.convertedToCustomerId
      if (!customerId) {
        const customerRef = await addDoc(collection(db, 'customers'), {
          name: lead.name, email: lead.email || '', phone: lead.phone, address: lead.address || '',
          customerType: 'residential', tags: [], leadId: id, projectIds: [], quotationIds: [], invoiceIds: [],
          totalRevenue: 0, outstandingAmount: 0, isActive: true,
          createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
        })
        customerId = customerRef.id
      }

      const projectRef = await addDoc(collection(db, 'projects'), {
        projectCode: await nextProjectCode(),
        title: `${lead.name} — ${lead.projectType || 'Home Automation'}`,
        customerId,
        customerName: lead.name,
        leadId: id,
        quotationId: 'direct_entry',
        status: 'planning',
        riskLevel: 'low',
        riskFlags: [],
        completionPercent: 0,
        workflowTotal: DEFAULT_WORKFLOW_STAGES.length,
        workflowDone: 0,
        stagesPaidAmount: 0,
        milestones: [],
        assignedPM: user?.id || '',
        assignedPMName: user?.name || '',
        clientContact: lead.phone || '',
        siteAddress: lead.address || '',
        city: '',
        landmark: '',
        projectValue: 0,
        totalValue: 0,
        totalPaid: 0,
        collectedAmount: 0,
        createdBy: user?.id || '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })

      await Promise.all(
        DEFAULT_WORKFLOW_STAGES.map(stage =>
          addDoc(collection(db, 'projects', projectRef.id, 'workflow'), {
            ...stage,
            paymentAmount: 0,
            status: stage.orderIndex === 0 ? 'in_progress' : 'locked',
            createdAt: serverTimestamp(),
          })
        )
      )

      await updateDoc(doc(db, 'customers', customerId), { projectIds: arrayUnion(projectRef.id), updatedAt: serverTimestamp() })
      await updateDoc(doc(db, 'leads', id), {
        convertedToCustomerId: customerId,
        convertedToProjectId: projectRef.id,
        status: 'won',
        updatedAt: serverTimestamp(),
      })
      await addDoc(collection(db, 'leads', id, 'activities'), {
        leadId: id,
        type: 'status_change',
        description: 'Lead converted to project.',
        performedBy: user?.id,
        performedByName: user?.name,
        createdAt: serverTimestamp(),
      })

      toast.success('Lead converted to project!')
      navigate(`/projects/${projectRef.id}`)
    } catch (err) {
      toast.error('Failed to convert to project')
      console.error(err)
    } finally {
      setConvertingProject(false)
    }
  }

  const submitActivity = async () => {
    if (!actNote.trim() || !id) return
    // a call or meeting is saved only with its recording (uploaded; its text may still be retried later)
    if (recordingRequiredFor(actType) && !recordingReady(actRecording)) { toast.error('Upload the call recording first — a call follow-up cannot be saved without it'); return }
    if (actRecording && !recordingReady(actRecording)) { toast.error('Wait for the recording to finish uploading'); return }
    setActSubmitting(true)
    try {
      const performer = bdUsers.find(u => u.id === actPerformedBy) ?? { id: user?.id ?? '', name: user?.name ?? '' }
      const data: Partial<LeadActivity> = {
        leadId: id,
        type: actType,
        description: actNote,
        performedBy: performer.id,
        performedByName: performer.name,
        createdAt: serverTimestamp() as unknown as Timestamp,
      }
      if (actOutcome) data.outcome = actOutcome as CallOutcome
      if (actFollowUp) data.followUpDate = Timestamp.fromDate(new Date(actFollowUp))
      if (recordingReady(actRecording)) Object.assign(data, recordingFields(actRecording))

      const ref = await addDoc(collection(db, 'leads', id, 'activities'), data)
      // Use current time for optimistic UI — serverTimestamp() can't be rendered locally
      const optimistic: LeadActivity = { ...data, id: ref.id, createdAt: Timestamp.fromDate(new Date()) } as LeadActivity

      // Logging an activity without picking a new follow-up date means this
      // one's resolved — clear nextFollowUp so it drops off the reminder
      // banner/badge/push instead of leaving the old date (and its popups)
      // sitting there. Picking a new date reschedules it as before.
      const newFollowUp = actFollowUp ? Timestamp.fromDate(new Date(actFollowUp)) : null
      // Re-checked against THIS note's text every time, so a later positive
      // update un-flags a lead that was previously marked "not required".
      const flaggedNegative = detectNegativeNote(actNote)
      await updateDoc(doc(db, 'leads', id), {
        nextFollowUp: newFollowUp,
        flaggedNegative,
        updatedAt: serverTimestamp(),
      })
      setLead(prev => prev ? { ...prev, nextFollowUp: newFollowUp as any, flaggedNegative } : null)

      setActivities(prev => [optimistic, ...prev])

      // A note like "not required" / "connected" also moves the lead's status, so Update Status below matches it.
      const moved = await syncStatusFromNote(id, actNote, { id: user?.id, name: user?.name })
      if (moved) {
        setLead(prev => prev ? { ...prev, status: moved.status, ...(moved.demoGiven ? { demoGiven: true } : {}), ...(moved.aiScore != null ? { aiScore: moved.aiScore } : {}) } : null)
        setActivities(prev => [{
          id: `status-${Date.now()}`, leadId: id, type: 'status_change',
          description: `Status changed to ${LEAD_STATUS_CONFIG[moved.status].label}`,
          performedBy: user?.id ?? '', performedByName: user?.name ?? '', createdAt: Timestamp.fromDate(new Date()),
        } as LeadActivity, ...prev])
      }

      // Only calls count as a "connect" for scoring.
      if (actType === 'call') {
        await registerLeadCall(id)
        const fresh = await getDoc(doc(db, 'leads', id))
        if (fresh.exists()) {
          const d = fresh.data() as Lead
          setLead(prev => prev ? { ...prev, aiScore: d.aiScore, callCount: d.callCount } : null)
        }
      }

      toast.success('Activity logged')
      setShowActivityForm(false)
      setActNote('')
      setActRecording(null)
      setActOutcome('')
      setActFollowUp('')
      setActPerformedBy('')
    } catch (err) {
      toast.error('Failed to log activity')
      console.error(err)
    } finally {
      setActSubmitting(false)
    }
  }


  const openEditModal = () => {
    setEditData({
      name: lead?.name,
      phone: lead?.phone,
      email: lead?.email,
      whatsapp: lead?.whatsapp,
      address: lead?.address,
      source: lead?.source,
      projectType: lead?.projectType,
      propertySize: lead?.propertySize,
      estimatedBudget: lead?.estimatedBudget,
      assignedTo: lead?.assignedTo,
      assignedToName: lead?.assignedToName,
      notes: lead?.notes,
      createdAt: lead?.createdAt,
      demoGiven: lead?.demoGiven,
      demoRating: lead?.demoRating,
      demoFeedback: lead?.demoFeedback,
    })
    setShowEditModal(true)
  }

  const saveEdit = async () => {
    if (!id || !lead) return
    setEditSaving(true)
    try {
      const assignedUser = bdUsers.find(u => u.id === editData.assignedTo)
      // Explicitly pick only the fields we want to update — never spread the whole editData
      const update: Record<string, any> = {
        name:            editData.name ?? lead.name,
        phone:           editData.phone ?? lead.phone,
        email:           editData.email ?? null,
        whatsapp:        editData.whatsapp ?? null,
        address:         editData.address ?? null,
        source:          editData.source ?? lead.source,
        projectType:     editData.projectType ?? null,
        propertySize:    editData.propertySize ?? null,
        estimatedBudget: editData.estimatedBudget ?? null,
        assignedTo:      editData.assignedTo ?? lead.assignedTo,
        assignedToName:  assignedUser?.name ?? lead.assignedToName,
        notes:           editData.notes ?? null,
        createdAt:       editData.createdAt ?? lead.createdAt,
        demoGiven:       editData.demoGiven ?? lead.demoGiven ?? false,
        // editData.demoRating is always seeded from lead.demoRating when the modal
        // opens (openEditModal), so it already reflects "current lead value, or
        // whatever the user changed it to" — no need to fall back to lead.demoRating
        // again here, and doing so would undo a deliberate "Clear rating" (0 is the
        // explicit cleared value; || turns that into null exactly like an unset one).
        demoRating:      (editData.demoGiven ?? lead.demoGiven) ? (editData.demoRating || null) : null,
        demoFeedback:    (editData.demoGiven ?? lead.demoGiven) ? (editData.demoFeedback ?? lead.demoFeedback ?? null) : null,
        updatedAt:       serverTimestamp(),
      }
      const notesChanged = (editData.notes ?? '') !== (lead.notes ?? '')
      await updateDoc(doc(db, 'leads', id), { ...update, ...(notesChanged ? { flaggedNegative: detectNegativeNote(editData.notes) } : {}) })
      // Notes edited to "not required" / "connected" also move the status, like a logged activity does.
      const moved = notesChanged && editData.notes ? await syncStatusFromNote(id, editData.notes, { id: user?.id, name: user?.name }) : null
      // source and estimatedBudget both feed the score
      const newScore = await recalcLeadScore(id)
      setLead(prev => prev
        ? {
            ...prev, ...update, updatedAt: prev.updatedAt,
            ...(notesChanged ? { flaggedNegative: detectNegativeNote(editData.notes) } : {}),
            ...(moved ? { status: moved.status } : {}),
            ...(newScore != null ? { aiScore: newScore } : {}),
          }
        : null)
      toast.success('Lead updated!')
      setShowEditModal(false)
    } catch (err: any) {
      toast.error('Failed to save: ' + (err?.message || err))
      console.error(err)
    } finally {
      setEditSaving(false)
    }
  }

  // Creates a fresh single-use feedback link (demoFeedbackLinks/{token}) and
  // opens WhatsApp with it pre-filled so the client can rate/review their own
  // demo — no Galaxy account needed. firestore.rules locks the doc to flip
  // from unused -> used exactly once, so once the client submits, revisiting
  // the same link (or anyone else finding it) can never overwrite or reuse it.
  const shareFeedbackViaWhatsApp = async () => {
    if (!id || !lead) return
    const phone = lead.whatsapp || lead.phone
    if (!phone) { toast.error('This lead has no phone/WhatsApp number'); return }
    setSharingFeedback(true)
    try {
      const token = crypto.randomUUID()
      await setDoc(doc(db, 'demoFeedbackLinks', token), {
        leadId: id,
        leadName: lead.name,
        used: false,
        rating: null,
        feedback: null,
        createdAt: serverTimestamp(),
        submittedAt: null,
        createdBy: user?.id ?? '',
      })
      await updateDoc(doc(db, 'leads', id), { pendingFeedbackToken: token })
      setLead(prev => prev ? { ...prev, pendingFeedbackToken: token } : prev)

      const link = `${window.location.origin}/feedback/${token}`
      const message = `Hi ${lead.name}, thanks for taking the time for a demo with Galaxy Home Automation! We'd love to hear your feedback — please rate your experience here: ${link}`
      const digits = phone.replace(/\D/g, '').replace(/^0/, '91').replace(/^(?!91)/, '91')
      window.open(`https://wa.me/${digits}?text=${encodeURIComponent(message)}`, '_blank')
      toast.success('Feedback link ready — opening WhatsApp')
    } catch (err) {
      toast.error('Failed to create feedback link')
      console.error(err)
    } finally {
      setSharingFeedback(false)
    }
  }

  const handleDeleteLead = async () => {
    if (!id) return
    setDeleting(true)
    try {
      await trashItem('leads', id, user?.id ?? '', user?.name ?? 'Unknown')
      toast.success('Lead deleted')
      navigate('/leads')
    } catch (err) {
      toast.error('Failed to delete lead')
      console.error(err)
    } finally {
      setDeleting(false)
      setConfirmDelete(false)
    }
  }

  const deleteActivity = async (activityId: string) => {
    if (!id) return
    try {
      await deleteDoc(doc(db, 'leads', id, 'activities', activityId))
      setActivities(prev => prev.filter(a => a.id !== activityId))
      toast.success('Activity deleted')
    } catch {
      toast.error('Failed to delete activity')
    }
  }

  /** the sentiment reading for a call that was saved without one (or whose reading failed) */
  const analyseActivity = async (act: LeadActivity) => {
    if (!id || !act.transcript) return
    toast.loading("Reading the customer's mood and interest…", { id: `an-${act.id}` })
    try {
      const analysis = await analyzeCall(act.transcript)
      await updateDoc(doc(db, 'leads', id, 'activities', act.id), { analysis })
      setActivities(prev => prev.map(a => (a.id === act.id ? { ...a, analysis } : a)))
      toast.success('Done', { id: `an-${act.id}` })
    } catch {
      toast.error('Could not read this call — please try again', { id: `an-${act.id}` })
    }
  }

  if (loading) {
    return <div className="flex items-center justify-center h-64"><div className="text-sm text-gray-600">Loading lead…</div></div>
  }

  if (!lead) {
    return (
      <div className="flex flex-col items-center justify-center h-64 gap-4">
        <p className="text-gray-500">Lead not found.</p>
        <Button variant="secondary" onClick={() => navigate('/leads')}>Back to Leads</Button>
      </div>
    )
  }

  // Older leads have a single `floorPlanUrl` instead of the `floorPlanDocuments`
  // array; show that as one entry until it's replaced or removed.
  const floorPlanDocs: QuoteDoc[] = lead.floorPlanDocuments?.length
    ? lead.floorPlanDocuments
    : lead.floorPlanUrl
      ? [{ name: 'Floor Plan', url: lead.floorPlanUrl, uploadedAt: Date.now() }]
      : []

  const statusCfg = LEAD_STATUS_CONFIG[lead.status]

  return (
    <div className="space-y-5 max-w-5xl">
      {/* Back + Header */}
      <div className="flex items-start gap-4">
        <button onClick={goBack} className="text-gray-500 hover:text-gray-300 mt-1">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="flex-1">
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="page-title">{lead.name}</h1>
            <Badge color={statusCfg.color} bg={statusCfg.bg} className="text-sm px-3 py-1">
              {statusCfg.label}
            </Badge>
            {/* Hovering explains where the score came from, so the number is never
                a black box to whoever is working the lead. */}
            <span
              data-tour="ai-score"
              title={getLeadScoreBreakdown({
                source: lead.source,
                estimatedBudget: lead.estimatedBudget,
                floorPlanUrl: lead.floorPlanUrl,
                demoGiven: lead.demoGiven,
                quoteCount: lead.quoteDocuments?.length ?? 0,
                callCount: lead.callCount ?? 0,
              }).map(r => `${r.label}: +${r.points}`).join('\n')}
              className={`text-sm font-bold px-2.5 py-1 rounded-lg cursor-help ${getScoreBg(lead.aiScore)} ${getScoreColor(lead.aiScore)}`}
            >
              Score: {lead.aiScore}/100
            </span>
            {isConverted && (
              <Badge color="text-green-400" bg="bg-green-900/30" dot dotColor="bg-green-500">Converted</Badge>
            )}
          </div>
          <p className="text-xs text-gray-500 mt-1">{lead.leadCode}</p>
        </div>
        <div className="flex gap-2 flex-wrap">
          {canEdit && (
            <Button variant="secondary" size="sm" icon={<Edit2 className="w-3.5 h-3.5" />}
              onClick={openEditModal}>
              Edit
            </Button>
          )}
          {canEdit && (
            <Button data-tour="add-btn" variant="secondary" size="sm" icon={<Plus className="w-3.5 h-3.5" />}
              onClick={() => setShowActivityForm(true)}>
              Log Activity
            </Button>
          )}
          {isAdmin && (
            confirmDelete ? (
              <div className="flex items-center gap-2">
                <span className="text-xs text-red-400">Delete this lead?</span>
                <Button size="sm" variant="danger" loading={deleting} onClick={handleDeleteLead}>Yes, Delete</Button>
                <Button size="sm" variant="secondary" onClick={() => setConfirmDelete(false)}>Cancel</Button>
              </div>
            ) : (
              <Button size="sm" variant="danger" icon={<Trash2 className="w-3.5 h-3.5" />}
                onClick={() => setConfirmDelete(true)}>
                Delete
              </Button>
            )
          )}
          {isWon && !isConverted && canEdit && (
            <Button data-tour="convert-btn" size="sm" variant="success" icon={<UserCheck className="w-3.5 h-3.5" />}
              onClick={() => setShowConvertModal(true)}>
              Convert to Customer
            </Button>
          )}
          {isWon && canEdit && (
            <Button size="sm" variant="primary" icon={<FolderOpen className="w-3.5 h-3.5" />}
              loading={convertingProject} onClick={convertToProject}>
              {lead.convertedToProjectId ? 'View Project' : 'Convert to Project'}
            </Button>
          )}
          {isConverted && (
            <Button size="sm" variant="secondary" icon={<ExternalLink className="w-3.5 h-3.5" />}
              onClick={() => navigate(`/customers/${lead.convertedToCustomerId}`)}>
              View Customer
            </Button>
          )}
        </div>
      </div>

      {/* Won Banner */}
      {isWon && !isConverted && (
        <div className="bg-green-900/20 border border-green-800/50 rounded-xl p-4 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <CheckCircle2 className="w-5 h-5 text-green-400 shrink-0" />
            <div>
              <p className="text-sm font-semibold text-green-300">Lead marked as Won!</p>
              <p className="text-xs text-green-700">Convert this lead to a customer to start creating quotations and projects.</p>
            </div>
          </div>
          {canEdit && (
            <div className="flex gap-2 flex-wrap">
              <Button data-tour="convert-btn" size="sm" variant="success" icon={<UserCheck className="w-3.5 h-3.5" />}
                onClick={() => setShowConvertModal(true)}>
                Convert Now
              </Button>
              <Button size="sm" variant="primary" icon={<FolderOpen className="w-3.5 h-3.5" />}
                loading={convertingProject} onClick={convertToProject}>
                Convert to Project
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Converted Banner */}
      {isConverted && (
        <div className="bg-indigo-900/20 border border-indigo-800/50 rounded-xl p-4 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <UserCheck className="w-5 h-5 text-indigo-400 shrink-0" />
            <div>
              <p className="text-sm font-semibold text-indigo-300">Converted to Customer</p>
              <p className="text-xs text-indigo-700">This lead has been converted. Quotations and projects are managed from the customer profile.</p>
            </div>
          </div>
          <div className="flex gap-2 flex-wrap">
            <Button size="sm" variant="secondary" icon={<ExternalLink className="w-3.5 h-3.5" />}
              onClick={() => navigate(`/customers/${lead.convertedToCustomerId}`)}>
              Customer Profile
            </Button>
            <Button size="sm" variant="secondary" icon={<QuoteIcon className="w-3.5 h-3.5" />}
              onClick={() => navigate(`/quotations?customerId=${lead.convertedToCustomerId}`)}>
              Quotations
            </Button>
            <Button size="sm" variant="primary" icon={<Plus className="w-3.5 h-3.5" />}
              onClick={() => navigate(`/quotations/new?customerId=${lead.convertedToCustomerId}&leadId=${id}`)}>
              New Quotation
            </Button>
            {canEdit && (
              <Button size="sm" variant="primary" icon={<FolderOpen className="w-3.5 h-3.5" />}
                loading={convertingProject} onClick={convertToProject}>
                {lead.convertedToProjectId ? 'View Project' : 'Convert to Project'}
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {/* Left: Details — pinned in place on desktop (own scroll if it's ever
            taller than the screen) so it never "runs out" while the Activity
            Timeline is still scrolling, which used to leave a long stretch of
            blank grid track next to whichever column ended first. */}
        <div className="space-y-4 lg:sticky lg:top-5 lg:self-start lg:max-h-[calc(100vh-6rem)] lg:overflow-y-auto lg:pr-1">
          {/* Contact Info */}
          <Card>
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">Contact</h3>
            <div className="space-y-2.5">
              <div className="flex items-center gap-2 text-sm">
                <Phone className="w-4 h-4 text-gray-600" />
                <a href={`tel:${lead.phone}`} className="text-gray-200 hover:text-indigo-400">{lead.phone}</a>
              </div>
              {lead.whatsapp && (
                <div className="flex items-center gap-2 text-sm">
                  <MessageSquare className="w-4 h-4 text-gray-600" />
                  <a href={`https://wa.me/${lead.whatsapp}`} target="_blank" rel="noopener noreferrer" className="text-gray-200 hover:text-green-400">{lead.whatsapp}</a>
                </div>
              )}
              {lead.email && (
                <div className="flex items-center gap-2 text-sm">
                  <Mail className="w-4 h-4 text-gray-600" />
                  <a href={`mailto:${lead.email}`} className="text-gray-200 hover:text-indigo-400">{lead.email}</a>
                </div>
              )}
              {lead.address && (
                <div className="flex items-start gap-2 text-sm">
                  <MapPin className="w-4 h-4 text-gray-600 mt-0.5" />
                  <span className="text-gray-400">{lead.address}</span>
                </div>
              )}
              <div className="pt-1 border-t border-gray-800 flex flex-col gap-1.5 text-xs">
                <div className="flex justify-between">
                  <span className="text-gray-500">Source</span>
                  <span className="capitalize text-gray-300">{lead.source?.replace(/_/g, ' ')}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500">Type</span>
                  <span className="text-gray-300">{lead.businessType === 'b2b' ? 'B2B — Via Partner' : 'B2C — Direct Client'}</span>
                </div>
                {lead.partnerName && (
                  <div className="flex justify-between">
                    <span className="text-gray-500">Partner</span>
                    <span className="text-gray-300">{lead.partnerName}</span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-gray-500">Added</span>
                  <span className="text-gray-300">{formatDate(lead.createdAt)}</span>
                </div>
              </div>
            </div>
          </Card>

          {/* Project Info */}
          <Card>
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">Project Details</h3>
            <div className="space-y-2 text-sm">
              {lead.projectType && (
                <div className="flex justify-between">
                  <span className="text-gray-500">Project Type</span>
                  <span className="text-gray-200">{lead.projectType}</span>
                </div>
              )}
              {lead.propertySize && (
                <div className="flex justify-between">
                  <span className="text-gray-500">Property Size</span>
                  <span className="text-gray-200">{lead.propertySize}</span>
                </div>
              )}
              {lead.estimatedBudget && (
                <div className="flex justify-between">
                  <span className="text-gray-500">Budget</span>
                  <span className="text-green-400 font-semibold">{formatCurrency(lead.estimatedBudget)}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-gray-500">Assigned To</span>
                <span className="text-gray-200">{lead.assignedToName || '—'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">Demo Given</span>
                <span className={lead.demoGiven ? 'text-green-400' : 'text-gray-500'}>{lead.demoGiven ? 'Yes ✓' : 'No'}</span>
              </div>
              {lead.demoGiven && lead.demoRating != null && (
                <div className="flex justify-between items-center">
                  <span className="text-gray-500">Demo Rating</span>
                  <span className="flex gap-0.5">
                    {[1, 2, 3, 4, 5].map(n => (
                      <Star key={n} className={`w-3.5 h-3.5 ${n <= lead.demoRating! ? 'fill-gold-400 text-gold-400' : 'text-gray-700'}`} />
                    ))}
                  </span>
                </div>
              )}
              {lead.demoGiven && lead.demoFeedback && (
                <div className="pt-2 border-t border-gray-800">
                  <p className="text-gray-500 text-xs mb-1">Demo Feedback</p>
                  <p className="text-gray-300 whitespace-pre-wrap">{lead.demoFeedback}</p>
                </div>
              )}
              {lead.nextFollowUp && (
                <div className="flex justify-between">
                  <span className="text-gray-500">Follow-up</span>
                  <span className="text-yellow-400 flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    {formatDate(lead.nextFollowUp, 'dd MMM, hh:mm a')}
                  </span>
                </div>
              )}
              <div className="pt-2 border-t border-gray-800">
                <p className="text-gray-500 text-xs mb-1">Notes</p>
                {lead.notes
                  ? <p className="text-gray-300 text-xs leading-relaxed">{lead.notes}</p>
                  : <p className="text-gray-600 text-xs italic">No notes — add via Edit</p>
                }
              </div>
            </div>
          </Card>

          {/* Linked Quotations */}
          {quotations.length > 0 && (
            <Card>
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">Quotations</h3>
              <div className="space-y-2">
                {quotations.map(q => (
                  <button
                    key={q.id}
                    onClick={() => navigate('/quotations')}
                    className="w-full text-left flex items-center justify-between p-2 rounded-lg bg-gray-800/50 hover:bg-gray-800 transition-colors"
                  >
                    <div>
                      <p className="text-xs font-mono text-indigo-400">{q.quotationCode}</p>
                      <p className="text-xs text-gray-500">{formatCurrency(q.total)}</p>
                    </div>
                    <Badge
                      color={q.status === 'approved' ? 'text-green-400' : q.status === 'pending_approval' ? 'text-yellow-400' : 'text-gray-400'}
                      bg="bg-gray-800"
                    >
                      {q.status}
                    </Badge>
                  </button>
                ))}
              </div>
            </Card>
          )}

          {/* Status Change */}
          {canEdit && (
            <Card>
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">Update Status</h3>
              <div data-tour="status-buttons" className="grid grid-cols-1 gap-1.5">
                {Object.entries(LEAD_STATUS_CONFIG).map(([s, cfg]) => (
                  <button
                    key={s}
                    disabled={updating || lead.status === s}
                    onClick={() => updateStatus(s as LeadStatus)}
                    className={`text-left text-xs px-3 py-2 rounded-lg border transition-colors disabled:opacity-40 ${
                      lead.status === s
                        ? `${cfg.bg} ${cfg.color} border-current`
                        : 'border-gray-800 text-gray-500 hover:border-gray-600 hover:text-gray-300'
                    }`}
                  >
                    {lead.status === s && '→ '}{cfg.label}
                  </button>
                ))}
              </div>
            </Card>
          )}

          {/* Floor Plan(s) */}
          <QuoteDocuments
            collectionName="leads"
            docId={id!}
            documents={floorPlanDocs}
            canEdit={canEdit}
            uploadedByName={user?.name}
            onChange={docs => setLead(prev => prev ? {
              ...prev,
              floorPlanDocuments: docs,
              floorPlanUrl: docs.length ? docs[docs.length - 1].url : undefined,
            } : prev)}
            title="Floor Plan"
            field="floorPlanDocuments"
            allowImages
            noun="Floor plan"
          />

          {/* Quote PDFs */}
          <QuoteDocuments
            collectionName="leads"
            docId={id!}
            documents={lead.quoteDocuments ?? []}
            canEdit={canEdit}
            uploadedByName={user?.name}
            onChange={docs => setLead(prev => prev ? { ...prev, quoteDocuments: docs } : prev)}
          />
        </div>

        {/* Right: Activity Timeline */}
        <div data-tour="activity-timeline" className="lg:col-span-2">
          <Card padding="none">
            <div className="p-5 border-b border-gray-800 flex items-center justify-between">
              <h3 className="section-header">Activity Timeline</h3>
            </div>
            <ActivityLog activities={activities} onDelete={canEdit ? deleteActivity : undefined} onAnalyse={canEdit ? analyseActivity : undefined} />
          </Card>
        </div>
      </div>

      {/* Convert to Customer Modal */}
      <Modal
        open={showConvertModal}
        onClose={() => setShowConvertModal(false)}
        title="Convert Lead to Customer"
        description="This will create a customer profile from this lead's data. You can then create quotations and projects for them."
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setShowConvertModal(false)}>Cancel</Button>
            <Button variant="success" onClick={convertToCustomer} loading={converting}
              icon={<UserCheck className="w-4 h-4" />}>
              Convert to Customer
            </Button>
          </>
        }
      >
        <div className="bg-gray-800/60 rounded-xl p-4 space-y-2 text-sm">
          <p className="text-gray-400">A customer profile will be created with:</p>
          <div className="space-y-1 mt-2">
            <p className="text-gray-200 font-medium">{lead.name}</p>
            <p className="text-gray-500">{lead.phone}</p>
            {lead.email && <p className="text-gray-500">{lead.email}</p>}
            {lead.address && <p className="text-gray-500">{lead.address}</p>}
          </div>
        </div>
      </Modal>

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
            options={pickable(actPerformedBy).map(u => ({ value: u.id, label: u.name }))}
            placeholder={user?.name ?? 'Select team member'}
          />
          <Input label="Schedule Follow-up" type="datetime-local"
            value={actFollowUp} onChange={e => setActFollowUp(e.target.value)}
            hint="Leave blank if no further follow-up is needed — this clears any pending reminder for this lead." />
        </div>
      </Modal>

      {/* Edit Lead Modal */}
      <Modal
        open={showEditModal}
        onClose={() => setShowEditModal(false)}
        title="Edit Lead"
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setShowEditModal(false)}>Cancel</Button>
            <Button onClick={saveEdit} loading={editSaving}>Save Changes</Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input label="Full Name *" value={editData.name ?? ''} onChange={e => setEditData(d => ({ ...d, name: e.target.value }))} />
            <Input label="Phone" value={editData.phone ?? ''} onChange={e => setEditData(d => ({ ...d, phone: e.target.value }))} />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input label="Email" type="email" value={editData.email ?? ''} onChange={e => setEditData(d => ({ ...d, email: e.target.value }))} />
            <Input label="WhatsApp" value={editData.whatsapp ?? ''} onChange={e => setEditData(d => ({ ...d, whatsapp: e.target.value }))} />
          </div>
          <Input label="Address / Location" value={editData.address ?? ''} onChange={e => setEditData(d => ({ ...d, address: e.target.value }))} />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Select
              label="Lead Source"
              value={editData.source ?? ''}
              onChange={e => setEditData(d => ({ ...d, source: e.target.value as Lead['source'] }))}
              options={[
                { value: 'referral', label: 'Word of Mouth / Referral' },
                { value: 'partner', label: 'B2B Partner' },
                { value: 'google_ads', label: 'Google Ads' },
                { value: 'linkedin', label: 'LinkedIn' },
                { value: 'instagram', label: 'Instagram' },
                { value: 'facebook', label: 'Facebook' },
                { value: 'justdial', label: 'JustDial' },
                { value: 'indiamart', label: 'IndiaMART' },
                { value: 'cold_call', label: 'Cold Call' },
                { value: 'breville', label: 'Bellevie' },
                { value: 'other', label: 'Other' },
              ]}
            />
            <Select
              label="Assign To"
              value={editData.assignedTo ?? ''}
              onChange={e => setEditData(d => ({ ...d, assignedTo: e.target.value }))}
              options={pickable(editData.assignedTo).map(u => ({ value: u.id, label: u.name }))}
              placeholder="Select team member"
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Input label="Project Type" value={editData.projectType ?? ''} onChange={e => setEditData(d => ({ ...d, projectType: e.target.value }))} />
            <Input label="Property Size" value={editData.propertySize ?? ''} onChange={e => setEditData(d => ({ ...d, propertySize: e.target.value }))} />
            <Input label="Estimated Budget (₹)" type="number" value={editData.estimatedBudget ?? ''} onChange={e => setEditData(d => ({ ...d, estimatedBudget: Number(e.target.value) || undefined }))} />
          </div>
          <Input
            label="Date Added"
            type="date"
            value={editData.createdAt ? (() => { const d = (editData.createdAt as any)?.toDate?.() ?? new Date(editData.createdAt as any); return d.toISOString().split('T')[0] })() : ''}
            onChange={e => setEditData(d => ({ ...d, createdAt: e.target.value ? Timestamp.fromDate(new Date(e.target.value)) : d.createdAt }))}
          />
          <div>
            <p className="form-label mb-2">Demo Done</p>
            <div className="flex gap-3">
              {([true, false] as const).map(val => (
                <button
                  key={String(val)}
                  type="button"
                  onClick={() => setEditData(d => ({ ...d, demoGiven: val }))}
                  className={`flex-1 py-2.5 px-4 rounded-lg border cursor-pointer transition-all text-sm font-medium ${
                    (editData.demoGiven ?? false) === val
                      ? 'border-gold-500 bg-gold-500/10 text-gold-400'
                      : 'border-gray-700 text-gray-400 hover:border-gray-500'
                  }`}
                >
                  {val ? 'Yes' : 'No'}
                </button>
              ))}
            </div>
          </div>
          {editData.demoGiven && (
            <div className="rounded-lg border border-gray-700 p-4 space-y-3">
              <div>
                <div className="flex items-center justify-between mb-2">
                  <p className="form-label mb-0">Demo Rating</p>
                  {!!editData.demoRating && (
                    <button
                      type="button"
                      onClick={() => setEditData(d => ({ ...d, demoRating: 0 }))}
                      className="text-xs text-gray-500 hover:text-red-400 cursor-pointer"
                    >
                      Clear rating
                    </button>
                  )}
                </div>
                <div className="flex gap-1">
                  {[1, 2, 3, 4, 5].map(n => (
                    <button
                      key={n}
                      type="button"
                      // Clicking the star that's already the current rating clears it —
                      // a common star-picker convention, plus the explicit "Clear
                      // rating" link above for discoverability. 0 (not undefined) is
                      // the deliberate "no rating" value here: openEditModal always
                      // seeds editData.demoRating from the lead first, so relying on
                      // undefined to mean "cleared" would just silently fall back to
                      // whatever the lead already had (see saveEdit below).
                      onClick={() => setEditData(d => ({ ...d, demoRating: d.demoRating === n ? 0 : n }))}
                      className="p-0.5 cursor-pointer"
                    >
                      <Star
                        className={`w-6 h-6 transition-colors ${
                          n <= (editData.demoRating ?? 0) ? 'fill-gold-400 text-gold-400' : 'text-gray-600'
                        }`}
                      />
                    </button>
                  ))}
                </div>
              </div>
              <Textarea
                label="Demo Feedback"
                placeholder="Did the customer understand the demo? How did they like it? What didn't they understand?"
                rows={3}
                value={editData.demoFeedback ?? ''}
                onChange={e => setEditData(d => ({ ...d, demoFeedback: e.target.value }))}
              />

              <div className="pt-1 border-t border-gray-800/70">
                <p className="text-xs text-gray-500 mt-3 mb-2">Or let the client rate it themselves over WhatsApp:</p>
                <Button
                  type="button" variant="secondary" size="sm"
                  icon={<MessageCircle className="w-3.5 h-3.5 text-green-400" />}
                  loading={sharingFeedback}
                  onClick={shareFeedbackViaWhatsApp}
                >
                  {feedbackLink && !feedbackLink.used ? 'Send Another Link' : 'Share via WhatsApp'}
                </Button>
                {feedbackLink && !feedbackLink.used && (
                  <p className="text-xs text-amber-400 mt-2 flex items-center gap-1.5">
                    <Clock className="w-3 h-3" /> Waiting for the client to respond — this link works once.
                  </p>
                )}
                {feedbackLink?.used && (
                  <p className="text-xs text-green-400 mt-2 flex items-center gap-1.5">
                    <CheckCircle2 className="w-3 h-3" /> Client submitted their own rating/feedback — applied above.
                  </p>
                )}
              </div>
            </div>
          )}
          <Textarea label="Notes" placeholder="Key observations, requirements, anything important…" rows={3}
            value={editData.notes ?? ''} onChange={e => setEditData(d => ({ ...d, notes: e.target.value }))} />
        </div>
      </Modal>
    </div>
  )
}
