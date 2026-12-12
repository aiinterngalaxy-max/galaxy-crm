import { useState, useEffect, useRef } from 'react'
import { useParams } from 'react-router-dom'
import {
  ArrowLeft, Plus, CheckCircle2, Circle, Lock, ChevronDown, ChevronUp,
  Camera, Copy, RefreshCw, MapPin, Phone, User, Upload, Trash2, AlertTriangle,
  ExternalLink, Link2
} from 'lucide-react'
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Modal } from '../../components/ui/Modal'
import { Input } from '../../components/ui/Input'
import { Textarea } from '../../components/ui/Textarea'
import { Select } from '../../components/ui/Select'
import { useAuth } from '../../contexts/AuthContext'
import { useGoBack } from '../../hooks/useGoBack'
import {
  db, doc, getDoc, collection, getDocs, addDoc, updateDoc, deleteDoc,
  query, orderBy, serverTimestamp, Timestamp, storage
} from '../../lib/firebase'
import { uploadToCloudinary } from '../../lib/cloudinaryUpload'
import { compressForUpload } from '../../lib/uploadCompression'
import {
  PROJECT_STATUS_CONFIG, MILESTONE_STATUS_CONFIG,
  formatCurrency, formatDate, canManageProjects
} from '../../lib/utils'
import type { Project, Milestone, MilestoneStatus, SiteReport, User as AppUser } from '../../types'
import { PageLoader } from '../../components/ui/LoadingSpinner'
import { ProjectMaterials } from './ProjectMaterials'
import { ProjectTimeline } from './ProjectTimeline'
import { ProjectTracker } from './ProjectTracker'
import { ProjectFaultyItems } from './ProjectFaultyItems'
import { ProjectRoomWise } from './ProjectRoomWise'
import { pickClientName } from './icons/clientName'
import { fetchSoTotals } from '../../lib/soSheetParse'
import toast from 'react-hot-toast'

// A row from the 'suppliers' master list (see SuppliersPage.tsx) — only the
// fields the picker dropdown and auto-fill need.
interface MasterSupplier {
  id: string
  name: string
  code?: string
  type?: string
  contact: string
  address: string
  notes: string
}

// One supplier attached to a project — a project can have several (e.g. one
// Light supplier and one Switch supplier, or more than one of each), stored
// as an array field on the project doc rather than a subcollection so
// existing 'projects' write rules already cover it.
interface SupplierEntry {
  id: string
  category: 'light' | 'switches'
  name: string
  contact: string
  address: string
  notes: string
}

// ─── Workflow Types ────────────────────────────────────────────────────────────

interface WorkflowTask {
  id: string
  label: string
  completed: boolean
}

// One row of the per-stage stock log — Type is always manual (e.g. "Elysia
// IR"); sentAt/receivedAt stamp themselves the moment Sent/Received first
// gets text, so nobody has to remember to log the time by hand.
interface StockLogRow {
  id: string
  type: string
  sent: string
  sentAt: string
  received: string
  receivedAt: string
  pending: string
}

interface WorkflowStage {
  id: string
  title: string
  orderIndex: number
  paymentPercent: number
  paymentAmount: number
  tasks: WorkflowTask[]
  notes: string
  deadline: string
  status: 'locked' | 'in_progress' | 'completed'
  // When the last task was ticked; absent on stages finished before this existed.
  completedAt?: string | null
  // Optional: absent on stages created before this existed.
  stockLog?: StockLogRow[]
}

// Sum of paymentAmount across completed stages — the project's collected-so-far
// figure. Denormalized onto the project doc so aggregate consumers don't have to
// scan every project's workflow subcollection.
function stagesPaidAmount(stages: WorkflowStage[]): number {
  return stages.reduce((sum, s) => s.status === 'completed' ? sum + (s.paymentAmount || 0) : sum, 0)
}

// Paid-in-full test. The SO sheet's Balance/Pending figure (synced onto the project
// as soPendingAmount) is the source of truth; with no sheet figure we fall back to
// the manually entered amountReceived vs project value.
function isFullyPaid(pendingFromSheet: number | null | undefined, totalValue: number, received: number): boolean {
  if (pendingFromSheet != null) return pendingFromSheet <= 0
  return totalValue > 0 && received >= totalValue
}

// Progress % from stage completion, but never 100% until the client has paid in full.
function gatedPercent(done: number, total: number, fullyPaid: boolean): number {
  if (!total) return 0
  const raw = Math.round((done / total) * 100)
  return raw >= 100 && !fullyPaid ? 99 : raw
}

// ─── Default Galaxy Stages ─────────────────────────────────────────────────────

export const DEFAULT_WORKFLOW_STAGES: Omit<WorkflowStage, 'id' | 'paymentAmount' | 'status'>[] = [
  {
    title: 'Advance Received',
    orderIndex: 0,
    paymentPercent: 40,
    tasks: [
      { id: 't1', label: 'Advance payment received', completed: false },
      { id: 't2', label: 'Agreement/Documentation signed', completed: false },
    ],
    notes: '',
    deadline: '',
  },
  {
    title: 'Conduit & Civil Work',
    orderIndex: 2,
    paymentPercent: 30,
    tasks: [
      { id: 't1', label: 'Conduit laying complete', completed: false },
      { id: 't2', label: 'Civil patches approved by client', completed: false },
    ],
    notes: '',
    deadline: '',
  },
  {
    title: 'Backbox & Wiring',
    orderIndex: 3,
    paymentPercent: 0,
    tasks: [
      { id: 't1', label: 'Backboxes fixed', completed: false },
      { id: 't2', label: 'Wiring complete in all rooms', completed: false },
    ],
    notes: '',
    deadline: '',
  },
  {
    title: 'Switch & Device Fitting',
    orderIndex: 4,
    paymentPercent: 20,
    tasks: [
      { id: 't1', label: 'Switches fitted', completed: false },
      { id: 't2', label: 'Sensors installed', completed: false },
      { id: 't3', label: 'Devices tested individually', completed: false },
    ],
    notes: '',
    deadline: '',
  },
  {
    title: 'Icon & Panel Work',
    orderIndex: 5,
    paymentPercent: 0,
    tasks: [
      { id: 't1', label: 'LCD panels installed', completed: false },
      { id: 't2', label: 'Icon colours finalised', completed: false },
    ],
    notes: '',
    deadline: '',
  },
  {
    title: 'Programming & Commissioning',
    orderIndex: 6,
    paymentPercent: 0,
    tasks: [
      { id: 't1', label: 'App configured for client', completed: false },
      { id: 't2', label: 'Scenes & automations set', completed: false },
      { id: 't3', label: 'Full system tested', completed: false },
    ],
    notes: '',
    deadline: '',
  },
  {
    title: 'Handover',
    orderIndex: 7,
    paymentPercent: 10,
    tasks: [
      { id: 't1', label: 'Client walkthrough completed', completed: false },
      { id: 't2', label: 'Final payment received', completed: false },
      { id: 't3', label: 'Handover document signed', completed: false },
    ],
    notes: '',
    deadline: '',
  },
]

// ─── Access Code Generator ─────────────────────────────────────────────────────

function generateAccessCode(): string {
  const year = String(new Date().getFullYear()).slice(-2)
  const num = String(Math.floor(Math.random() * 900) + 100)
  return `GHA-${year}-${num}`
}

// ─── Main Component ────────────────────────────────────────────────────────────

export function ProjectDetail() {
  const { id } = useParams<{ id: string }>()
  const goBack = useGoBack('/projects')
  const { user, role } = useAuth()
  const [project, setProject] = useState<Project | null>(null)
  const [workflowStages, setWorkflowStages] = useState<WorkflowStage[]>([])
  const [reports, setReports] = useState<SiteReport[]>([])
  const [workers, setWorkers] = useState<AppUser[]>([])
  const [loading, setLoading] = useState(true)
  const [expandedStage, setExpandedStage] = useState<string | null>(null)
  const [savingStage, setSavingStage] = useState<string | null>(null)

  // Site details edit mode
  const [editingSiteDetails, setEditingSiteDetails] = useState(false)
  const [siteFields, setSiteFields] = useState({
    clientContact: '',
    clientDesignation: '',
    city: '',
    landmark: '',
    siteAddress: '',
    mapsLink: '',
    architectContact: '',
    electricianName: '',
    electricianContact: '',
  })
  const [savingSite, setSavingSite] = useState(false)

  // Supplier details edit mode
  const [editingSupplier, setEditingSupplier] = useState(false)
  const [supplierFields, setSupplierFields] = useState({
    supplierName: '',
    supplierContact: '',
    supplierAddress: '',
    supplierNotes: '',
  })
  const [savingSupplier, setSavingSupplier] = useState(false)

  // Pick-from-master-list dropdowns for Supplier Details — lazy-loaded only
  // once the section is opened for editing, to avoid burning a Firestore
  // read on every project page load for a list most visits never touch.
  const [supplierPicker, setSupplierPicker] = useState<{
    light: MasterSupplier[]
    switches: MasterSupplier[]
  }>({ light: [], switches: [] })
  const [supplierPickerLoaded, setSupplierPickerLoaded] = useState(false)
  const [loadingSupplierPicker, setLoadingSupplierPicker] = useState(false)
  const [supplierCategory, setSupplierCategory] = useState<'light' | 'switches' | null>(null)
  // Light has many more suppliers than Switches, spread across materials
  // (Cob light, LED Light, Profile Patti, ...) — filtering by material first
  // keeps the name dropdown short. Switches skips this, it's a short list.
  const [supplierLightType, setSupplierLightType] = useState<string | null>(null)
  // Address/Contact/Notes only reveal once a supplier name has been picked
  // (or "Enter manually" chosen) — not as soon as a category is picked.
  const [showSupplierFields, setShowSupplierFields] = useState(false)

  // File uploads
  const sopInputRef = useRef<HTMLInputElement>(null)
  const layoutInputRef = useRef<HTMLInputElement>(null)
  const imagesInputRef = useRef<HTMLInputElement>(null)
  const dwgInputRef = useRef<HTMLInputElement>(null)
  const [uploadingSop, setUploadingSop] = useState(false)
  const [uploadingLayout, setUploadingLayout] = useState(false)
  const [uploadingImages, setUploadingImages] = useState(false)
  const [uploadingDwg, setUploadingDwg] = useState(false)

  // Access code
  const [regeneratingCode, setRegeneratingCode] = useState(false)

  // SO link
  const [showSoLinkModal, setShowSoLinkModal] = useState(false)
  const [soLinkInput, setSoLinkInput] = useState('')
  const [savingSoLink, setSavingSoLink] = useState(false)

  // Report form
  const [showReportForm, setShowReportForm] = useState(false)
  const [rWorkDone, setRWorkDone] = useState('')
  const [rIssues, setRIssues] = useState('')
  const [rMaterials, setRMaterials] = useState('')
  const [rNextSteps, setRNextSteps] = useState('')
  const [rSaving, setRSaving] = useState(false)

  // Project value edit
  const [editingValue, setEditingValue] = useState(false)
  const [editingReceived, setEditingReceived] = useState(false)
  const [lastSheetSync, setLastSheetSync] = useState<Date | null>(null)
  const [sheetSyncError, setSheetSyncError] = useState('')
  const [sheetSyncing, setSheetSyncing] = useState(false)
  const sheetSyncBusy = useRef(false)
  const lastSheetSyncMs = useRef(0)
  const [receivedInput, setReceivedInput] = useState(0)
  const [editValueInput, setEditValueInput] = useState(0)

  // Add stage form
  const [showAddStage, setShowAddStage] = useState(false)
  const [newStageTitle, setNewStageTitle] = useState('')
  const [newStagePayAmt, setNewStagePayAmt] = useState(0)
  const [seedingStages, setSeedingStages] = useState(false)

  const canManage = role ? canManageProjects(role) : false

  // ── Load data ────────────────────────────────────────────────────────────────

  useEffect(() => {
    if (!id) return
    async function load() {
      try {
        const [projSnap, stagesSnap, repSnap, workersSnap] = await Promise.all([
          getDoc(doc(db, 'projects', id!)),
          getDocs(query(collection(db, 'projects', id!, 'workflow'), orderBy('orderIndex'))),
          getDocs(query(collection(db, 'projects', id!, 'siteReports'), orderBy('createdAt', 'desc'))),
          getDocs(collection(db, 'users')),
        ])
        if (projSnap.exists()) {
          const p = { id: projSnap.id, ...projSnap.data() } as Project & {
            clientContact?: string; clientDesignation?: string; city?: string; landmark?: string
            siteAddress?: string; mapsLink?: string; architectContact?: string
            electricianName?: string; electricianContact?: string
            supplierName?: string; supplierContact?: string; supplierAddress?: string; supplierNotes?: string
            supplierEntries?: SupplierEntry[]
            sopUrls?: string[]; layoutUrls?: string[]
            siteImages?: string[]; accessCode?: string
          }
          setProject(p as Project)
          setSiteFields({
            clientContact: p.clientContact || '',
            clientDesignation: p.clientDesignation || '',
            city: p.city || '',
            landmark: p.landmark || '',
            siteAddress: p.siteAddress || '',
            mapsLink: p.mapsLink || '',
            architectContact: p.architectContact || '',
            electricianName: p.electricianName || '',
            electricianContact: p.electricianContact || '',
          })
          setSupplierFields({
            supplierName: p.supplierName || '',
            supplierContact: p.supplierContact || '',
            supplierAddress: p.supplierAddress || '',
            supplierNotes: p.supplierNotes || '',
          })
        }
        // The 'Material Procurement' step was retired (materials are tracked in Materials & Delivery) — hide it on existing projects too.
        const stages = stagesSnap.docs.map(d => ({ id: d.id, ...d.data() }) as WorkflowStage)
          .filter(st => (st.title || '').trim().toLowerCase() !== 'material procurement')
        setWorkflowStages(stages)
        setReports(repSnap.docs.map(d => ({ id: d.id, ...d.data() }) as SiteReport))
        const allUsers = workersSnap.docs.map(d => ({ id: d.id, ...d.data() }) as AppUser)
        setWorkers(allUsers.filter(u => u.role === 'project_manager'))

        // Self-heal: this page already paid for the workflow subcollection read,
        // so use it to fix stale/missing denormalized counts on the project doc —
        // the Projects list relies on these instead of re-reading every project's
        // stages, which used to burn a read per project on every page load.
        if (projSnap.exists()) {
          const data = projSnap.data() as Project
          const done = stages.filter(s => s.status === 'completed').length
          const paid = stagesPaidAmount(stages)
          if (data.workflowTotal !== stages.length || data.workflowDone !== done || data.stagesPaidAmount !== paid) {
            updateDoc(doc(db, 'projects', id!), {
              workflowTotal: stages.length,
              workflowDone: done,
              stagesPaidAmount: paid,
            }).catch(() => { /* best-effort; not worth surfacing to the user */ })
          }
        }
      } catch (err) {
        console.error(err)
        toast.error('Failed to load project')
      } finally {
        setLoading(false)
      }
    }
    load()
  }, [id])

  // ── Overall progress ─────────────────────────────────────────────────────────

  const completedCount = workflowStages.filter(s => s.status === 'completed').length
  const projTotalValue = (project as any)?.totalValue || (project as any)?.projectValue || 0
  const amountReceived: number = (project as any)?.amountReceived || 0
  const sheetPending: number | null = (project as any)?.soPendingAmount ?? null
  const sheetReceived: number | null = (project as any)?.soReceivedAmount ?? null
  const paymentComplete = isFullyPaid(sheetPending, projTotalValue, sheetReceived ?? amountReceived)
  const progressPercent = workflowStages.length
    ? gatedPercent(completedCount, workflowStages.length, paymentComplete)
    : (project as any)?.completionPercent ?? 0
  // Payment should keep pace with the work: paid% vs work-done%. More than 5 points
  // behind turns red. Work % is the raw stage completion (not the 99% gated figure).
  const paidAmountNow = sheetReceived != null ? sheetReceived
    : sheetPending != null ? Math.max(0, projTotalValue - sheetPending) : amountReceived
  const paidPercent = projTotalValue > 0 ? Math.min(100, Math.round((paidAmountNow / projTotalValue) * 100)) : 0
  const workPercent = workflowStages.length ? Math.round((completedCount / workflowStages.length) * 100) : 0
  const paymentBehind = projTotalValue > 0 && paidPercent < workPercent - 5
  const tasksAllDone = workflowStages.length > 0 && completedCount === workflowStages.length

  // ── Stage locking logic ──────────────────────────────────────────────────────

  function getEffectiveStatus(stages: WorkflowStage[], idx: number): 'locked' | 'in_progress' | 'completed' {
    if (idx === 0) return stages[0]?.status === 'completed' ? 'completed' : 'in_progress'
    const prev = stages[idx - 1]
    if (!prev) return 'locked'
    const prevDone = prev.status === 'completed'
    if (!prevDone) return 'locked'
    return stages[idx].status === 'completed' ? 'completed' : 'in_progress'
  }

  // ── Live SO-sheet refresh ────────────────────────────────────────────────────
  // Whatever changes in the Google Sheet (total, paid, balance) is pulled in here:
  // on open, every 30s while the tab is visible, and the moment the tab regains focus.
  // Runs for every viewer (not just managers); only managers write it back to Firestore.
  const soLinkUrl: string = (project as any)?.soLink || ''
  const projRef = useRef(project)
  projRef.current = project
  const stagesRef = useRef(workflowStages)
  stagesRef.current = workflowStages
  // Sheet "Payment Details" → project.paymentEntries (amount + date per payment), and the first payment ticks the
  // Advance Received stage's "Advance payment received" task. Only managers write; writes happen only on a real change.
  async function syncPaymentLog(t: { entries?: { label: string; amount: number; date: string }[]; received?: number | null }) {
    if (!id || !canManage) return
    const entries = (t.entries || []).map(e => ({ label: e.label, amount: e.amount, date: e.date }))
    const cur = projRef.current as any
    if (entries.length && JSON.stringify(entries) !== JSON.stringify(cur?.paymentEntries || [])) {
      setProject(prev => prev ? { ...prev, paymentEntries: entries } as any : prev)
      await updateDoc(doc(db, 'projects', id), { paymentEntries: entries, updatedAt: serverTimestamp() }).catch(() => { /* retried next refresh */ })
    }
    const received = t.received ?? entries.reduce((a, e) => a + e.amount, 0)
    const stages = stagesRef.current
    const adv = stages.find(st => /advance received/i.test(st.title))
    const task = adv?.tasks.find(tk => /advance payment received/i.test(tk.label))
    if (received > 0 && adv && task && !task.completed) {
      const tasks = adv.tasks.map(tk => tk.id === task.id ? { ...tk, completed: true } : tk)
      const status: WorkflowStage['status'] = tasks.every(tk => tk.completed) ? 'completed' : 'in_progress'
      const updated = stages.map(st => st.id === adv.id ? { ...st, tasks, status } : st)
      setWorkflowStages(updated)
      try {
        await updateDoc(doc(db, 'projects', id, 'workflow', adv.id), { tasks, status, updatedAt: serverTimestamp() })
        await updateDoc(doc(db, 'projects', id), {
          workflowDone: updated.filter(st => st.status === 'completed').length,
          stagesPaidAmount: stagesPaidAmount(updated),
        })
      } catch { /* retried next refresh */ }
    }
  }
  async function refreshFromSheet() {
    if (!id || !soLinkUrl || sheetSyncBusy.current) return
    sheetSyncBusy.current = true
    setSheetSyncing(true)
    try {
      const t = await fetchSoTotals(soLinkUrl)
      setLastSheetSync(new Date())
      lastSheetSyncMs.current = Date.now()
      setSheetSyncError('')
      await syncPaymentLog(t)
      const cur = projRef.current as any
      if (t.total > 0 && (cur?.totalValue !== t.total || (cur?.soPendingAmount ?? null) !== t.pending || (cur?.soReceivedAmount ?? null) !== t.received)) {
        setProject(prev => prev ? { ...prev, totalValue: t.total, soPendingAmount: t.pending, soReceivedAmount: t.received } as any : prev)
        if (canManage) {
          await updateDoc(doc(db, 'projects', id), { totalValue: t.total, soPendingAmount: t.pending, soReceivedAmount: t.received, updatedAt: serverTimestamp() })
        }
      }
    } catch (e: any) {
      setSheetSyncError(e?.message || 'Could not read the SO sheet')
    } finally {
      sheetSyncBusy.current = false
      setSheetSyncing(false)
    }
  }
  const refreshRef = useRef(refreshFromSheet)
  refreshRef.current = refreshFromSheet
  useEffect(() => {
    if (!soLinkUrl) return
    refreshRef.current()
    // The sheet can be ~15MB, so poll every 60s and skip a tick if the Materials sync
    // (which reads the same sheet) already refreshed it in the last 50s.
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && Date.now() - lastSheetSyncMs.current > 50_000) refreshRef.current()
    }, 60_000)
    const onVisible = () => { if (document.visibilityState === 'visible') refreshRef.current() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('focus', onVisible) }
  }, [soLinkUrl, canManage])

  // ── Client payment gate ──────────────────────────────────────────────────────

  async function saveAmountReceived(value: number) {
    if (!id) return
    const amt = Math.max(0, Number(value) || 0)
    const full = isFullyPaid(sheetPending, projTotalValue, amt)
    try {
      await updateDoc(doc(db, 'projects', id), {
        amountReceived: amt,
        ...(workflowStages.length ? { completionPercent: gatedPercent(completedCount, workflowStages.length, full) } : {}),
        updatedAt: serverTimestamp(),
      })
      setProject(prev => prev ? { ...prev, amountReceived: amt } as any : prev)
      toast.success(full ? 'Payment complete' : 'Payment received updated')
    } catch {
      toast.error('Failed to update payment')
    }
  }

  // The sheet sync can change the pending balance without anyone touching a checkbox —
  // keep the saved completion % (used by the Projects list + chatbot) in step.
  useEffect(() => {
    if (!id || !canManage || !workflowStages.length || !project) return
    const pct = gatedPercent(completedCount, workflowStages.length, paymentComplete)
    if ((project as any).completionPercent === pct) return
    updateDoc(doc(db, 'projects', id), { completionPercent: pct })
      .then(() => setProject(prev => prev ? { ...prev, completionPercent: pct } as any : prev))
      .catch(() => { /* best-effort */ })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paymentComplete, completedCount, workflowStages.length])

  // ── Stage reorder ────────────────────────────────────────────────────────────

  async function reorderStage(idx: number, direction: 'up' | 'down') {
    if (!id) return
    const swapIdx = direction === 'up' ? idx - 1 : idx + 1
    if (swapIdx < 0 || swapIdx >= workflowStages.length) return

    const a = workflowStages[idx]
    const b = workflowStages[swapIdx]

    const newStages = [...workflowStages]
    newStages[idx] = { ...b, orderIndex: a.orderIndex }
    newStages[swapIdx] = { ...a, orderIndex: b.orderIndex }
    newStages.sort((x, y) => x.orderIndex - y.orderIndex)
    setWorkflowStages(newStages)

    await Promise.all([
      updateDoc(doc(db, 'projects', id, 'workflow', a.id), { orderIndex: b.orderIndex }),
      updateDoc(doc(db, 'projects', id, 'workflow', b.id), { orderIndex: a.orderIndex }),
    ])
  }

  // ── Task toggle ──────────────────────────────────────────────────────────────

  async function toggleTask(stage: WorkflowStage, taskId: string) {
    if (!id) return
    const stageIdx = workflowStages.findIndex(s => s.id === stage.id)
    const effectiveStatus = getEffectiveStatus(workflowStages, stageIdx)
    if (effectiveStatus === 'locked') return

    const newTasks = stage.tasks.map(t =>
      t.id === taskId ? { ...t, completed: !t.completed } : t
    )
    const allDone = newTasks.every(t => t.completed)
    const newStatus: WorkflowStage['status'] = allDone ? 'completed' : 'in_progress'

    const completedAt = allDone ? new Date().toISOString() : null

    const updated = workflowStages.map(s =>
      s.id === stage.id ? { ...s, tasks: newTasks, status: newStatus, completedAt } : s
    )
    setWorkflowStages(updated)

    try {
      await updateDoc(doc(db, 'projects', id, 'workflow', stage.id), {
        tasks: newTasks,
        status: newStatus,
        completedAt,
        updatedAt: serverTimestamp(),
      })
      // Update project completion
      const newCompleted = updated.filter(s => s.status === 'completed').length
      const pct = gatedPercent(newCompleted, updated.length, paymentComplete)
      await updateDoc(doc(db, 'projects', id), {
        completionPercent: pct,
        workflowTotal: updated.length,
        workflowDone: newCompleted,
        stagesPaidAmount: stagesPaidAmount(updated),
        updatedAt: serverTimestamp(),
      })
    } catch {
      toast.error('Failed to update task')
    }
  }

  // ── Stage field save ─────────────────────────────────────────────────────────

  async function saveStageFields(stage: WorkflowStage, fields: Partial<WorkflowStage>) {
    if (!id) return
    setSavingStage(stage.id)
    try {
      await updateDoc(doc(db, 'projects', id, 'workflow', stage.id), {
        ...fields,
        updatedAt: serverTimestamp(),
      })
      const updated = workflowStages.map(s => s.id === stage.id ? { ...s, ...fields } : s)
      setWorkflowStages(updated)
      // Editing a completed stage's payment amount changes the collected total,
      // so keep the denormalized figure in sync.
      if ('paymentAmount' in fields) {
        await updateDoc(doc(db, 'projects', id), {
          stagesPaidAmount: stagesPaidAmount(updated),
          updatedAt: serverTimestamp(),
        })
      }
    } catch {
      toast.error('Failed to save')
    } finally {
      setSavingStage(null)
    }
  }

  // ── Stock log (per-stage Send / Received / Pending table) ──────────────────────

  function addStockRow(stage: WorkflowStage) {
    const row: StockLogRow = {
      id: crypto.randomUUID?.() ?? String(Date.now()),
      type: '', sent: '', sentAt: '', received: '', receivedAt: '', pending: '',
    }
    const stockLog = [...(stage.stockLog ?? []), row]
    setWorkflowStages(prev => prev.map(s => s.id === stage.id ? { ...s, stockLog } : s))
    saveStageFields(stage, { stockLog })
  }

  // Local-only — called on every keystroke so typing feels normal. The Firestore
  // write happens on blur (updateStockCell), same pattern as Notes/Deadline above.
  function editStockCell(stage: WorkflowStage, rowId: string, field: keyof StockLogRow, value: string) {
    const stockLog = (stage.stockLog ?? []).map(r => {
      if (r.id !== rowId) return r
      const next = { ...r, [field]: value }
      // Stamps itself the moment the cell goes from empty to non-empty —
      // never overwritten afterwards, so re-editing the text doesn't move the time.
      if (field === 'sent' && value.trim() && !r.sentAt) next.sentAt = new Date().toLocaleString()
      if (field === 'received' && value.trim() && !r.receivedAt) next.receivedAt = new Date().toLocaleString()
      return next
    })
    setWorkflowStages(prev => prev.map(s => s.id === stage.id ? { ...s, stockLog } : s))
  }

  function saveStockLog(stage: WorkflowStage) {
    saveStageFields(stage, { stockLog: stage.stockLog ?? [] })
  }

  function removeStockRow(stage: WorkflowStage, rowId: string) {
    const stockLog = (stage.stockLog ?? []).filter(r => r.id !== rowId)
    setWorkflowStages(prev => prev.map(s => s.id === stage.id ? { ...s, stockLog } : s))
    saveStageFields(stage, { stockLog })
  }

  // ── Delete stage ─────────────────────────────────────────────────────────────

  async function deleteStage(stageId: string) {
    if (!id || !window.confirm('Delete this stage?')) return
    try {
      await deleteDoc(doc(db, 'projects', id, 'workflow', stageId))
      const remaining = workflowStages.filter(s => s.id !== stageId)
      setWorkflowStages(remaining)
      const done = remaining.filter(s => s.status === 'completed').length
      const pct = gatedPercent(done, remaining.length, paymentComplete)
      await updateDoc(doc(db, 'projects', id), {
        completionPercent: pct,
        workflowTotal: remaining.length,
        workflowDone: done,
        stagesPaidAmount: stagesPaidAmount(remaining),
        updatedAt: serverTimestamp(),
      })
      toast.success('Stage deleted')
    } catch {
      toast.error('Failed to delete stage')
    }
  }

  // ── Add custom stage ─────────────────────────────────────────────────────────

  async function addCustomStage() {
    if (!newStageTitle.trim() || !id) return
    const orderIndex = workflowStages.length
    const totalValue = (project as any)?.totalValue || (project as any)?.projectValue || 0
    const newStage = {
      title: newStageTitle,
      orderIndex,
      paymentPercent: 0,
      paymentAmount: newStagePayAmt,
      tasks: [{ id: 't1', label: 'Task 1', completed: false }],
      notes: '',
      deadline: '',
      status: 'locked' as const,
    }
    try {
      const ref = await addDoc(collection(db, 'projects', id, 'workflow'), {
        ...newStage,
        createdAt: serverTimestamp(),
      })
      const updatedStages = [...workflowStages, { ...newStage, id: ref.id }]
      setWorkflowStages(updatedStages)
      // A new stage always starts locked, so the completed count is unchanged —
      // only the total grows.
      await updateDoc(doc(db, 'projects', id), {
        workflowTotal: updatedStages.length,
        updatedAt: serverTimestamp(),
      })
      setNewStageTitle('')
      setNewStagePayAmt(0)
      setShowAddStage(false)
      toast.success('Stage added')
    } catch {
      toast.error('Failed to add stage')
    }
  }

  // ── Seed default Galaxy stages (non-destructive) ───────────────────────────────
  // Adds any of the standard Galaxy workflow stages that this project is missing,
  // matched by title. Existing stages are never modified or removed — this is used
  // to repair projects that were created before default-stage seeding existed.

  async function seedDefaultStages() {
    if (!id || seedingStages) return
    const existingTitles = new Set(workflowStages.map(s => s.title.trim().toLowerCase()))
    const missing = DEFAULT_WORKFLOW_STAGES.filter(d => !existingTitles.has(d.title.toLowerCase()))
    if (missing.length === 0) {
      toast('All default stages are already present')
      return
    }
    const totalValue = project?.totalValue || project?.projectValue || 0
    const baseOrder = workflowStages.length
      ? Math.max(...workflowStages.map(s => s.orderIndex ?? 0)) + 1
      : 0
    setSeedingStages(true)
    try {
      const created: WorkflowStage[] = []
      for (let i = 0; i < missing.length; i++) {
        const stage = missing[i]
        const orderIndex = baseOrder + i
        const status: WorkflowStage['status'] =
          workflowStages.length === 0 && i === 0 ? 'in_progress' : 'locked'
        const payload = {
          ...stage,
          orderIndex,
          paymentAmount: Math.round((totalValue * (stage.paymentPercent || 0)) / 100),
          status,
        }
        const ref = await addDoc(collection(db, 'projects', id, 'workflow'), {
          ...payload,
          createdAt: serverTimestamp(),
        })
        created.push({ ...payload, id: ref.id } as WorkflowStage)
      }
      const merged = [...workflowStages, ...created].sort((a, b) => a.orderIndex - b.orderIndex)
      setWorkflowStages(merged)
      // Keep the project's headline completion figure in sync with the new stage count.
      const done = merged.filter(s => s.status === 'completed').length
      const pct = gatedPercent(done, merged.length, paymentComplete)
      await updateDoc(doc(db, 'projects', id), {
        completionPercent: pct,
        workflowTotal: merged.length,
        workflowDone: done,
        stagesPaidAmount: stagesPaidAmount(merged),
        updatedAt: serverTimestamp(),
      })
      toast.success(`Added ${created.length} Galaxy stage${created.length > 1 ? 's' : ''}`)
    } catch (e) {
      console.error(e)
      toast.error('Failed to load default stages')
    } finally {
      setSeedingStages(false)
    }
  }

  // ── Site details save ────────────────────────────────────────────────────────

  async function saveSiteDetails() {
    if (!id) return
    setSavingSite(true)
    try {
      await updateDoc(doc(db, 'projects', id), {
        ...siteFields,
        updatedAt: serverTimestamp(),
      })
      setProject(prev => prev ? { ...prev, ...siteFields } as Project : null)
      setEditingSiteDetails(false)
      toast.success('Site details saved')
    } catch {
      toast.error('Failed to save site details')
    } finally {
      setSavingSite(false)
    }
  }

  // ── Supplier details save ────────────────────────────────────────────────────

  async function loadSupplierPicker() {
    if (supplierPickerLoaded || loadingSupplierPicker) return
    setLoadingSupplierPicker(true)
    try {
      const snap = await getDocs(collection(db, 'suppliers'))
      const all = snap.docs.map(d => ({ id: d.id, ...d.data() }) as MasterSupplier & { category?: string })
      setSupplierPicker({
        light: all.filter(s => s.category === 'light'),
        switches: all.filter(s => s.category === 'switches'),
      })
      setSupplierPickerLoaded(true)
    } catch {
      toast.error("Couldn't load supplier list")
    } finally {
      setLoadingSupplierPicker(false)
    }
  }

  function applySupplierPick(category: 'light' | 'switches', supplierId: string) {
    if (!supplierId) return
    const s = supplierPicker[category].find(x => x.id === supplierId)
    if (!s) return
    setSupplierFields({
      supplierName: s.name || s.code || '',
      supplierContact: s.contact || '',
      supplierAddress: s.address || '',
      supplierNotes: [s.type ? `Type: ${s.type}` : '', s.notes].filter(Boolean).join('\n'),
    })
    setShowSupplierFields(true)
  }

  function resetSupplierAddForm() {
    setSupplierCategory(null)
    setSupplierLightType(null)
    setShowSupplierFields(false)
    setSupplierFields({ supplierName: '', supplierContact: '', supplierAddress: '', supplierNotes: '' })
  }

  // closeAfter=false is "Add": saves this entry and keeps the panel open,
  // reset for the next one. closeAfter=true is "Save": saves this entry and
  // closes the panel — for when this is the last supplier being added.
  async function addSupplierEntry(closeAfter: boolean) {
    if (!id || !supplierCategory) return
    if (!supplierFields.supplierName.trim()) {
      toast.error('Supplier name is required')
      return
    }
    setSavingSupplier(true)
    try {
      const entry: SupplierEntry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        category: supplierCategory,
        name: supplierFields.supplierName,
        contact: supplierFields.supplierContact,
        address: supplierFields.supplierAddress,
        notes: supplierFields.supplierNotes,
      }
      const existing = (project as (Project & { supplierEntries?: SupplierEntry[] }) | null)?.supplierEntries || []
      const updated = [...existing, entry]
      await updateDoc(doc(db, 'projects', id), { supplierEntries: updated, updatedAt: serverTimestamp() })
      setProject(prev => prev ? { ...prev, supplierEntries: updated } as Project : null)
      toast.success('Supplier added')
      if (closeAfter) {
        setEditingSupplier(false)
      } else {
        resetSupplierAddForm()
      }
    } catch {
      toast.error('Failed to add supplier')
    } finally {
      setSavingSupplier(false)
    }
  }

  async function removeSupplierEntry(entryId: string) {
    if (!id) return
    const existing = (project as (Project & { supplierEntries?: SupplierEntry[] }) | null)?.supplierEntries || []
    const updated = existing.filter(e => e.id !== entryId)
    try {
      await updateDoc(doc(db, 'projects', id), { supplierEntries: updated, updatedAt: serverTimestamp() })
      setProject(prev => prev ? { ...prev, supplierEntries: updated } as Project : null)
      toast.success('Supplier removed')
    } catch {
      toast.error('Failed to remove supplier')
    }
  }

  // ── Access code ──────────────────────────────────────────────────────────────

  async function regenerateAccessCode() {
    if (!id) return
    setRegeneratingCode(true)
    try {
      const code = generateAccessCode()
      await updateDoc(doc(db, 'projects', id), { accessCode: code, updatedAt: serverTimestamp() })
      setProject(prev => prev ? { ...prev, accessCode: code } as Project : null)
      toast.success('New access code generated')
    } catch {
      toast.error('Failed to regenerate code')
    } finally {
      setRegeneratingCode(false)
    }
  }

  function copyToClipboard(text: string, label: string) {
    navigator.clipboard.writeText(text).then(() => toast.success(`${label} copied`))
  }

  // ── File uploads ─────────────────────────────────────────────────────────────

  // Compresses images and large PDFs automatically, then uploads. Files that
  // can't be compressed (DWG, ZIP, etc.) go up unchanged.
  async function uploadCompressed(file: File): Promise<string> {
    const { blob } = await compressForUpload(file)
    const { url } = await uploadToCloudinary(blob, file.name)
    return url
  }

  async function handleSopUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file || !id) return
    setUploadingSop(true)
    try {
      const url = await uploadCompressed(file)
      const current: string[] = (project as any)?.sopUrls || []
      const sopUrls = [...current, url]
      await updateDoc(doc(db, 'projects', id), { sopUrls, updatedAt: serverTimestamp() })
      setProject(prev => prev ? { ...prev, sopUrls } as Project : null)
      toast.success('SOP uploaded')
    } catch (err: any) {
      console.error('SOP upload error:', err)
      toast.error(err?.message || 'Upload failed')
    } finally {
      setUploadingSop(false)
      if (sopInputRef.current) sopInputRef.current.value = ''
    }
  }

  async function handleDwgUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || [])
    if (!files.length || !id) return
    setUploadingDwg(true)
    try {
      const uploaded = await Promise.all(
        files.map(async f => ({ url: await uploadCompressed(f), name: f.name })),
      )
      const current: { url: string; name: string }[] = (project as any)?.dwgUrls || []
      const dwgUrls = [...current, ...uploaded]
      await updateDoc(doc(db, 'projects', id), { dwgUrls, updatedAt: serverTimestamp() })
      setProject(prev => prev ? { ...prev, dwgUrls } as Project : null)
      toast.success(`${uploaded.length} file(s) uploaded`)
    } catch (err: any) {
      console.error('DWG upload error:', err)
      toast.error(err?.message || 'Upload failed')
    } finally {
      setUploadingDwg(false)
      if (dwgInputRef.current) dwgInputRef.current.value = ''
    }
  }

  async function handleLayoutUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file || !id) return
    setUploadingLayout(true)
    try {
      const url = await uploadCompressed(file)
      const current: string[] = (project as any)?.layoutUrls || []
      const layoutUrls = [...current, url]
      await updateDoc(doc(db, 'projects', id), { layoutUrls, updatedAt: serverTimestamp() })
      setProject(prev => prev ? { ...prev, layoutUrls } as Project : null)
      toast.success('Layout uploaded')
    } catch (err: any) {
      console.error('Layout upload error:', err)
      toast.error(err?.message || 'Upload failed')
    } finally {
      setUploadingLayout(false)
      if (layoutInputRef.current) layoutInputRef.current.value = ''
    }
  }

  async function handleImagesUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || [])
    if (!files.length || !id) return
    setUploadingImages(true)
    try {
      const urls = await Promise.all(files.map(f => uploadCompressed(f)))
      const current: string[] = (project as any)?.siteImages || []
      const siteImages = [...current, ...urls]
      await updateDoc(doc(db, 'projects', id), { siteImages, updatedAt: serverTimestamp() })
      setProject(prev => prev ? { ...prev, siteImages } as Project : null)
      toast.success(`${urls.length} image(s) uploaded`)
    } catch (err: any) {
      console.error('Image upload error:', err)
      toast.error(err?.message || 'Upload failed')
    } finally {
      setUploadingImages(false)
      if (imagesInputRef.current) imagesInputRef.current.value = ''
    }
  }

  // ── Site report ──────────────────────────────────────────────────────────────

  const saveReport = async () => {
    if (!rWorkDone.trim() || !id) return
    setRSaving(true)
    try {
      const today = new Date().toISOString().split('T')[0]
      const ref = await addDoc(collection(db, 'projects', id, 'siteReports'), {
        projectId: id,
        date: today,
        submittedBy: user?.id,
        submittedByName: user?.name,
        structured: { workDone: rWorkDone, issuesFound: rIssues, materialsNeeded: rMaterials, nextSteps: rNextSteps },
        photos: [],
        createdAt: serverTimestamp(),
      })
      setReports(prev => [{
        id: ref.id, projectId: id, date: today,
        submittedBy: user?.id || '', submittedByName: user?.name,
        structured: { workDone: rWorkDone, issuesFound: rIssues, materialsNeeded: rMaterials, nextSteps: rNextSteps },
        photos: [], createdAt: Timestamp.now(),
      }, ...prev])
      toast.success('Report submitted')
      setShowReportForm(false)
      setRWorkDone(''); setRIssues(''); setRMaterials(''); setRNextSteps('')
    } catch {
      toast.error('Failed to submit report')
    } finally {
      setRSaving(false)
    }
  }

  // ── SO (quotation) Drive link ────────────────────────────────────────────────

  const saveSoLink = async () => {
    if (!id) return
    let link = soLinkInput.trim()
    if (link && !/^https?:\/\//i.test(link)) link = `https://${link}`
    if (link) {
      try { new URL(link) } catch { toast.error('Enter a valid link'); return }
    }
    setSavingSoLink(true)
    try {
      await updateDoc(doc(db, 'projects', id), { soLink: link, updatedAt: serverTimestamp() })
      setProject(prev => prev ? { ...prev, soLink: link } as Project : null)
      toast.success(link ? 'SO link saved' : 'SO link removed')
      setShowSoLinkModal(false)
    } catch {
      toast.error('Failed to save SO link')
    } finally {
      setSavingSoLink(false)
    }
  }

  // ── Render ───────────────────────────────────────────────────────────────────

  if (loading) return <PageLoader />
  if (!project) return <div className="text-center py-16 text-gray-500">Project not found</div>

  const p = project as Project & {
    accessCode?: string; siteAddress?: string; clientContact?: string; clientDesignation?: string
    city?: string; landmark?: string; mapsLink?: string
    architectContact?: string; electricianName?: string; electricianContact?: string
    supplierName?: string; supplierContact?: string; supplierAddress?: string; supplierNotes?: string
    supplierEntries?: SupplierEntry[]
    sopUrls?: string[]; layoutUrls?: string[]; siteImages?: string[]
    totalValue?: number
  }

  const statusCfg = PROJECT_STATUS_CONFIG[project.status]
  const totalValue = p.totalValue || p.projectValue || 0
  const existingStageTitles = new Set(workflowStages.map(s => s.title.trim().toLowerCase()))
  const missingDefaultCount = DEFAULT_WORKFLOW_STAGES.filter(
    d => !existingStageTitles.has(d.title.toLowerCase())
  ).length
  const accessCode = p.accessCode || ''
  const clientLink = `${window.location.origin}/client/${accessCode}`

  return (
    <div className="space-y-5 max-w-5xl">

      {/* ── Header ── */}
      <div className="flex items-start gap-4">
        <button onClick={goBack} className="text-gray-500 hover:text-gray-300 mt-1">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="flex-1">
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="page-title">{project.title}</h1>
            <Badge color={statusCfg?.color} bg={statusCfg?.bg}>{statusCfg?.label}</Badge>
          </div>
          <p className="text-xs text-gray-500 mt-1">
            {(project as any).projectCode} · {project.customerName} · PM: {project.assignedPMName}
            {project.createdAt && ` · Created ${formatDate(project.createdAt)}`}
            {project.startDate && ` · Start ${formatDate(project.startDate)}`}
            {project.expectedEndDate && ` · Due ${formatDate(project.expectedEndDate)}`}
          </p>
        </div>
        <div className="flex gap-2">
          {(project as any).soLink && (
            <a href={(project as any).soLink} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-700 bg-gray-800 text-gray-200 hover:bg-gray-700">
              <ExternalLink className="w-3.5 h-3.5" /> Open SO
            </a>
          )}
          {canManage && (
            <Button size="sm" variant="secondary" icon={<Link2 className="w-3.5 h-3.5" />}
              onClick={() => { setSoLinkInput((project as any).soLink || ''); setShowSoLinkModal(true) }}>
              {(project as any).soLink ? 'Edit SO Link' : 'Upload SO Link'}
            </Button>
          )}
          {canManage && (
            <Button data-tour="add-btn" size="sm" variant="secondary" icon={<Camera className="w-3.5 h-3.5" />}
              onClick={() => setShowReportForm(true)}>
              Report
            </Button>
          )}
        </div>
      </div>

      {/* ── Progress Bar ── */}
      <div data-tour="progress-overview"><Card>
        <div className="flex items-center justify-between mb-3">
          <div>
            <p className="text-sm font-medium text-gray-200">Overall Progress</p>
            <p className="text-xs text-gray-500 mt-0.5">
              {completedCount} of {workflowStages.length} stages completed
            </p>
          </div>
          <div className="text-right">
            <p className="text-2xl font-bold text-indigo-400">{progressPercent}%</p>
            {canManage && editingValue ? (
              <input
                type="number"
                autoFocus
                value={editValueInput}
                onChange={e => setEditValueInput(Number(e.target.value))}
                onBlur={async () => {
                  await updateDoc(doc(db, 'projects', id!), { totalValue: editValueInput, updatedAt: serverTimestamp() })
                  setProject(prev => prev ? { ...prev, totalValue: editValueInput } as any : prev)
                  setEditingValue(false)
                  toast.success('Project value updated')
                }}
                onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                className="bg-gray-800 border border-indigo-500 rounded px-2 py-0.5 text-xs text-yellow-400 font-medium w-32 text-right focus:outline-none"
              />
            ) : (
              <button
                onClick={() => { if (canManage) { setEditValueInput(totalValue); setEditingValue(true) } }}
                className={`text-xs text-yellow-400 font-medium ${canManage ? 'hover:underline cursor-pointer' : ''}`}
                title={canManage ? 'Click to edit project value' : undefined}
              >
                {formatCurrency(totalValue)}
              </button>
            )}
            {/* Total − amount received across completed stages. Computed live from
                workflowStages (not the denormalized project.stagesPaidAmount) so it
                updates the instant a stage's payment is marked received, with no reload. */}
            <p className="text-xs text-red-400 font-medium mt-1">
              {formatCurrency((project as any).soPendingAmount ?? (totalValue - stagesPaidAmount(workflowStages)))} pending
            </p>
          </div>
        </div>
        <div className="h-3 bg-gray-800 rounded-full overflow-hidden">
          <div
            className="h-full bg-gradient-to-r from-indigo-600 to-indigo-400 rounded-full transition-all duration-500"
            style={{ width: `${progressPercent}%` }}
          />
        </div>

        {projTotalValue > 0 && (
          <div className="mt-2">
            <div className="flex justify-between text-[11px] mb-1">
              <span className="text-gray-400">
                Payment received: <span className={paymentBehind ? 'text-red-400 font-semibold' : 'text-green-400 font-semibold'}>{formatCurrency(paidAmountNow)}</span>
                <span className="text-gray-500"> of {formatCurrency(projTotalValue)}</span>
              </span>
              <span className={paymentBehind ? 'text-red-400 font-semibold' : 'text-green-400 font-semibold'}>{paidPercent}%</span>
            </div>
            <div className="h-2 bg-gray-800 rounded-full overflow-hidden">
              <div className={`h-full rounded-full transition-all duration-500 ${paymentBehind ? 'bg-red-500' : 'bg-green-500'}`}
                style={{ width: `${paidPercent}%` }} />
            </div>
          </div>
        )}

        {((project as any)?.paymentEntries?.length ?? 0) > 0 && (
          <div className="mt-2 rounded-lg border border-gray-800 bg-gray-900/40 p-2 text-xs">
            <p className="text-gray-400 mb-1">Payments received (from SO sheet)</p>
            {((project as any).paymentEntries as { label: string; amount: number; date: string }[]).map((e, i) => (
              <div key={i} className="flex items-center justify-between text-gray-300">
                <span>{e.date ? new Date(e.date + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'}{' · '}<span className="text-gray-500">{e.label}</span></span>
                <span className="text-green-400 font-medium">{formatCurrency(e.amount)}</span>
              </div>
            ))}
          </div>
        )}

        {soLinkUrl && (
          <div className="mt-2 flex items-center gap-2 text-[11px] text-gray-500">
            <span>
              {sheetSyncError
                ? <span className="text-yellow-500">SO sheet not readable: {sheetSyncError}</span>
                : lastSheetSync
                  ? `Synced with SO sheet · ${lastSheetSync.toLocaleTimeString()}`
                  : 'Reading SO sheet…'}
            </span>
            <button onClick={() => refreshFromSheet()} disabled={sheetSyncing}
              className="text-indigo-400 hover:underline disabled:opacity-50">
              {sheetSyncing ? 'Refreshing…' : '↻ Refresh now'}
            </button>
          </div>
        )}

        {/* 100% stays locked until the client has paid in full (per the SO sheet). */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2">
            {(sheetPending != null || sheetReceived != null) ? (
              <span className="text-gray-400">Paid per SO sheet: <span className="text-green-400 font-medium">{formatCurrency(paidAmountNow)}</span> of {formatCurrency(projTotalValue)}</span>
            ) : (
              <>
                <span className="text-gray-400">Client payment received:</span>
                {canManage && editingReceived ? (
                  <input type="number" autoFocus value={receivedInput}
                    onChange={e => setReceivedInput(Number(e.target.value))}
                    onBlur={async () => { await saveAmountReceived(receivedInput); setEditingReceived(false) }}
                    onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                    className="bg-gray-800 border border-indigo-500 rounded px-2 py-0.5 text-xs text-green-400 font-medium w-32 focus:outline-none" />
                ) : (
                  <button onClick={() => { if (canManage) { setReceivedInput(amountReceived); setEditingReceived(true) } }}
                    className={`text-green-400 font-medium ${canManage ? 'hover:underline cursor-pointer' : ''}`}
                    title={canManage ? 'No pending figure in the SO sheet — click to enter the amount received' : undefined}>
                    {formatCurrency(amountReceived)}
                  </button>
                )}
                <span className="text-gray-500">of {formatCurrency(projTotalValue)}</span>
              </>
            )}
          </div>
          {paymentComplete ? (
            <span className="text-green-400 font-medium">Payment complete</span>
          ) : paymentBehind ? (
            <span className="text-red-400 font-semibold">
              ⚠ Payment behind work — paid {paidPercent}% but site is {workPercent}% done
              ({formatCurrency(sheetPending ?? Math.max(0, projTotalValue - amountReceived))} balance due)
            </span>
          ) : (
            <span className="text-red-400 font-medium">
              {formatCurrency(sheetPending ?? Math.max(0, projTotalValue - amountReceived))} balance due
              {tasksAllDone ? ' — all tasks done, 100% unlocks when fully paid' : ''}
            </span>
          )}
        </div>
      </Card></div>

      {/* ── Site & Client Details ── */}
      <div data-tour="site-details"><Card>
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-sm font-semibold text-gray-200">Site &amp; Client Details</h2>
          {canManage && !editingSiteDetails && (
            <Button size="sm" variant="ghost" onClick={() => setEditingSiteDetails(true)}>Edit</Button>
          )}
        </div>
        {editingSiteDetails ? (
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Input label="Client Contact" placeholder="+91 98765 43210"
                value={siteFields.clientContact}
                onChange={e => setSiteFields(f => ({ ...f, clientContact: e.target.value }))} />
              <Input label="Client Designation" placeholder="e.g. Architect, Builder, Owner"
                value={siteFields.clientDesignation}
                onChange={e => setSiteFields(f => ({ ...f, clientDesignation: e.target.value }))} />
              <Input label="City" placeholder="Ahmedabad"
                value={siteFields.city}
                onChange={e => setSiteFields(f => ({ ...f, city: e.target.value }))} />
              <Input label="Landmark" placeholder="Near XYZ"
                value={siteFields.landmark}
                onChange={e => setSiteFields(f => ({ ...f, landmark: e.target.value }))} />
              <Input label="Google Maps Link" placeholder="https://maps.google.com/..."
                value={siteFields.mapsLink}
                onChange={e => setSiteFields(f => ({ ...f, mapsLink: e.target.value }))} />
              <Input label="Architect Contact" placeholder="+91 98765 43210"
                value={siteFields.architectContact}
                onChange={e => setSiteFields(f => ({ ...f, architectContact: e.target.value }))} />
              <Input label="Electrician Name" placeholder="e.g. Ramesh Patel"
                value={siteFields.electricianName}
                onChange={e => setSiteFields(f => ({ ...f, electricianName: e.target.value }))} />
              <Input label="Electrician Contact" placeholder="+91 98765 43210"
                value={siteFields.electricianContact}
                onChange={e => setSiteFields(f => ({ ...f, electricianContact: e.target.value }))} />
            </div>
            <Input label="Site Address" placeholder="Full site address"
              value={siteFields.siteAddress}
              onChange={e => setSiteFields(f => ({ ...f, siteAddress: e.target.value }))} />
            <div className="flex gap-2 pt-1">
              <Button size="sm" onClick={saveSiteDetails} loading={savingSite}>Save</Button>
              <Button size="sm" variant="ghost" onClick={() => setEditingSiteDetails(false)}>Cancel</Button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
            <InfoRow icon={<Phone className="w-3.5 h-3.5" />} label="Client Contact" value={p.clientContact} />
            <InfoRow icon={<User className="w-3.5 h-3.5" />} label="Client Designation" value={p.clientDesignation} />
            <InfoRow icon={<MapPin className="w-3.5 h-3.5" />} label="City" value={p.city} />
            <InfoRow icon={<MapPin className="w-3.5 h-3.5" />} label="Landmark" value={p.landmark} />
            <InfoRow icon={<User className="w-3.5 h-3.5" />} label="Architect" value={p.architectContact} />
            <InfoRow icon={<User className="w-3.5 h-3.5" />} label="Electrician Name" value={p.electricianName} />
            <InfoRow icon={<Phone className="w-3.5 h-3.5" />} label="Electrician Contact" value={p.electricianContact} />
            {p.mapsLink && (
              <div className="flex items-start gap-2">
                <ExternalLink className="w-3.5 h-3.5 text-gray-500 mt-0.5 shrink-0" />
                <div>
                  <p className="text-xs text-gray-500">Maps Link</p>
                  <a href={p.mapsLink} target="_blank" rel="noreferrer"
                    className="text-indigo-400 hover:text-indigo-300 text-xs">
                    Open in Maps
                  </a>
                </div>
              </div>
            )}
            {p.siteAddress && (
              <div className="sm:col-span-2 flex items-start gap-2">
                <MapPin className="w-3.5 h-3.5 text-gray-500 mt-0.5 shrink-0" />
                <div>
                  <p className="text-xs text-gray-500">Site Address</p>
                  <p className="text-gray-300 text-xs">{p.siteAddress}</p>
                </div>
              </div>
            )}
            {!p.clientContact && !p.city && !p.siteAddress && !p.electricianName && (
              <p className="text-gray-600 text-xs sm:col-span-2">No site details added yet.</p>
            )}
          </div>
        )}
      </Card></div>

      {/* ── Supplier Details ── */}
      <div data-tour="supplier-details"><Card>
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-sm font-semibold text-gray-200">Supplier Details</h2>
          {canManage && !editingSupplier && (
            <Button size="sm" variant="ghost" onClick={() => {
              setEditingSupplier(true)
              resetSupplierAddForm()
              loadSupplierPicker()
            }}>Add Supplier</Button>
          )}
        </div>

        {/* Existing suppliers already attached to this project */}
        {(p.supplierEntries && p.supplierEntries.length > 0) ? (
          <div className="mb-4">
            <p className="text-xs text-gray-500 mb-2">
              {p.supplierEntries.length} supplier{p.supplierEntries.length === 1 ? '' : 's'} added
            </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
            {p.supplierEntries.map(entry => (
              <div key={entry.id} className="rounded-lg border border-gray-800 p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="shrink-0 text-[10px] font-mono px-1.5 py-0.5 rounded bg-gray-800 text-gray-400">
                      {entry.category === 'light' ? 'Light' : 'Switches'}
                    </span>
                    <p className="text-gray-200 text-xs font-semibold truncate">{entry.name}</p>
                  </div>
                  {canManage && (
                    <button onClick={() => removeSupplierEntry(entry.id)}
                      className="p-1 rounded hover:bg-gray-800 text-gray-500 hover:text-red-400 shrink-0">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                {/* Every field always shows, with a placeholder when blank —
                    so nothing about what was saved is left implicit. */}
                <div className="mt-2 space-y-1.5 text-xs">
                  <div className="flex items-center gap-1.5 text-gray-400">
                    <Phone className="w-3 h-3 shrink-0" />
                    <span className="text-gray-500">Contact:</span> {entry.contact || '—'}
                  </div>
                  <div className="flex items-start gap-1.5 text-gray-400">
                    <MapPin className="w-3 h-3 shrink-0 mt-0.5" />
                    <span className="text-gray-500 shrink-0">Address:</span> {entry.address || '—'}
                  </div>
                  <div className="text-gray-400">
                    <span className="text-gray-500">Notes:</span> {entry.notes || '—'}
                  </div>
                </div>
              </div>
            ))}
          </div>
          </div>
        ) : !editingSupplier && (p.supplierName || p.supplierContact || p.supplierAddress || p.supplierNotes) ? (
          // Legacy single-supplier fields from before the multi-supplier list existed.
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm mb-4">
            <InfoRow icon={<User className="w-3.5 h-3.5" />} label="Supplier Name" value={p.supplierName} />
            <InfoRow icon={<Phone className="w-3.5 h-3.5" />} label="Supplier Contact" value={p.supplierContact} />
            {p.supplierAddress && (
              <div className="sm:col-span-2 flex items-start gap-2">
                <MapPin className="w-3.5 h-3.5 text-gray-500 mt-0.5 shrink-0" />
                <div>
                  <p className="text-xs text-gray-500">Supplier Address</p>
                  <p className="text-gray-300 text-xs">{p.supplierAddress}</p>
                </div>
              </div>
            )}
            {p.supplierNotes && (
              <div className="sm:col-span-2">
                <p className="text-xs text-gray-500 mb-0.5">Notes</p>
                <p className="text-gray-300 text-xs whitespace-pre-wrap">{p.supplierNotes}</p>
              </div>
            )}
          </div>
        ) : !editingSupplier && (
          <p className="text-gray-600 text-xs mb-4">No suppliers added yet.</p>
        )}

        {editingSupplier && (
          <div className="space-y-3 border-t border-gray-800 pt-4">
            {/* Light/Switches stays visible the whole time — picking one just
                highlights it, it never disappears. */}
            <div className="grid grid-cols-2 gap-3">
              <button type="button"
                onClick={() => setSupplierCategory('light')}
                className={`rounded-lg border p-4 text-center text-sm font-semibold transition-colors ${
                  supplierCategory === 'light'
                    ? 'border-yellow-500 bg-gray-800/50 text-gray-100'
                    : 'border-gray-700 text-gray-200 hover:border-yellow-500 hover:bg-gray-800/50'
                }`}>
                Light
              </button>
              <button type="button"
                onClick={() => setSupplierCategory('switches')}
                className={`rounded-lg border p-4 text-center text-sm font-semibold transition-colors ${
                  supplierCategory === 'switches'
                    ? 'border-yellow-500 bg-gray-800/50 text-gray-100'
                    : 'border-gray-700 text-gray-200 hover:border-yellow-500 hover:bg-gray-800/50'
                }`}>
                Switches
              </button>
            </div>

            {/* Light has far more suppliers than Switches, so it gets an extra
                material-type filter before the name dropdown — Switches goes
                straight to picking a name. */}
            {supplierCategory === 'light' && (
              <Select
                label="Type"
                placeholder="Select a material type"
                value={supplierLightType ?? ''}
                onChange={e => setSupplierLightType(e.target.value || null)}
                options={Array.from(new Set(supplierPicker.light.map(s => s.type).filter((t): t is string => !!t)))
                  .sort()
                  .map(t => ({ value: t, label: t }))}
              />
            )}

            {supplierCategory && (
              <div className="space-y-3">
                <Select
                  label={`Supplier Name (${supplierCategory === 'light' ? 'Light' : 'Switches'})`}
                  placeholder={loadingSupplierPicker ? 'Loading…' : 'Select a supplier'}
                  value=""
                  onChange={e => applySupplierPick(supplierCategory, e.target.value)}
                  options={(supplierCategory === 'light' && supplierLightType
                    ? supplierPicker.light.filter(s => s.type === supplierLightType)
                    : supplierPicker[supplierCategory]
                  ).map(s => ({
                    value: s.id,
                    label: supplierCategory === 'switches'
                      ? [s.code, s.name].filter(Boolean).join(' — ')
                      : (s.type ? `${s.name} — ${s.type}` : s.name),
                  }))}
                />
                <Button size="sm" variant="ghost" onClick={() => setShowSupplierFields(true)}>
                  Enter manually instead
                </Button>
              </div>
            )}

            {showSupplierFields && (
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Input label="Supplier Name" placeholder="e.g. Shree Electricals"
                    value={supplierFields.supplierName}
                    onChange={e => setSupplierFields(f => ({ ...f, supplierName: e.target.value }))} />
                  <Input label="Supplier Contact" placeholder="+91 98765 43210"
                    value={supplierFields.supplierContact}
                    onChange={e => setSupplierFields(f => ({ ...f, supplierContact: e.target.value }))} />
                </div>
                <Input label="Supplier Address" placeholder="Full supplier address"
                  value={supplierFields.supplierAddress}
                  onChange={e => setSupplierFields(f => ({ ...f, supplierAddress: e.target.value }))} />
                <Textarea label="Notes" placeholder="Materials supplied, terms, etc."
                  value={supplierFields.supplierNotes}
                  onChange={e => setSupplierFields(f => ({ ...f, supplierNotes: e.target.value }))} />
              </div>
            )}

            <div className="flex gap-2 pt-1">
              <Button size="sm" variant="secondary" onClick={() => addSupplierEntry(false)} loading={savingSupplier} disabled={!showSupplierFields}>Add</Button>
              <Button size="sm" onClick={() => addSupplierEntry(true)} loading={savingSupplier} disabled={!showSupplierFields}>Save</Button>
              <Button size="sm" variant="ghost" onClick={() => setEditingSupplier(false)}>Cancel</Button>
            </div>
          </div>
        )}
      </Card></div>

      {/* ── File Sections: SOP, Layout & DWG ── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
        {/* ZIP Files */}
        <Card>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-gray-200">DWG Files & Images</h2>
            {canManage && (
              <Button size="sm" variant="secondary" icon={<Upload className="w-3.5 h-3.5" />}
                loading={uploadingDwg}
                onClick={() => dwgInputRef.current?.click()}>
                Upload
              </Button>
            )}
            <input ref={dwgInputRef} type="file" multiple accept=".dwg,.dxf,.zip,.pdf,image/*" className="hidden" onChange={handleDwgUpload} />
          </div>
          {((project as any)?.dwgUrls?.length ?? 0) === 0 ? (
            <p className="text-xs text-gray-600">No DWG files or images uploaded.</p>
          ) : (
            <div className="space-y-1.5">
              {((project as any)?.dwgUrls || []).map((entry: any, i: number) => {
                const url = typeof entry === 'string' ? entry : entry.url
                const name = typeof entry === 'string' ? `ZIP File ${i + 1}` : entry.name
                return (
                  <a key={i} href={url} target="_blank" rel="noreferrer"
                    className="flex items-center gap-2 text-xs text-indigo-400 hover:text-indigo-300">
                    <ExternalLink className="w-3 h-3" />
                    {name}
                  </a>
                )
              })}
            </div>
          )}
        </Card>

        {/* Site SOP */}
        <Card>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-gray-200">Site SOP</h2>
            {canManage && (
              <Button size="sm" variant="secondary" icon={<Upload className="w-3.5 h-3.5" />}
                loading={uploadingSop}
                onClick={() => sopInputRef.current?.click()}>
                Upload
              </Button>
            )}
            <input ref={sopInputRef} type="file" className="hidden" onChange={handleSopUpload} />
          </div>
          {(p.sopUrls?.length ?? 0) === 0 ? (
            <p className="text-xs text-gray-600">No SOP files uploaded.</p>
          ) : (
            <div className="space-y-1.5">
              {(p.sopUrls || []).map((url, i) => (
                <a key={i} href={url} target="_blank" rel="noreferrer"
                  className="flex items-center gap-2 text-xs text-indigo-400 hover:text-indigo-300">
                  <ExternalLink className="w-3 h-3" />
                  SOP File {i + 1}
                </a>
              ))}
            </div>
          )}
        </Card>

        {/* Site Layout */}
        <Card>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-gray-200">Site Layout</h2>
            {canManage && (
              <Button size="sm" variant="secondary" icon={<Upload className="w-3.5 h-3.5" />}
                loading={uploadingLayout}
                onClick={() => layoutInputRef.current?.click()}>
                Upload
              </Button>
            )}
            <input ref={layoutInputRef} type="file" className="hidden" onChange={handleLayoutUpload} />
          </div>
          {(p.layoutUrls?.length ?? 0) === 0 ? (
            <p className="text-xs text-gray-600">No layout files uploaded.</p>
          ) : (
            <div className="space-y-1.5">
              {(p.layoutUrls || []).map((url, i) => (
                <a key={i} href={url} target="_blank" rel="noreferrer"
                  className="flex items-center gap-2 text-xs text-indigo-400 hover:text-indigo-300">
                  <ExternalLink className="w-3 h-3" />
                  Layout File {i + 1}
                </a>
              ))}
            </div>
          )}
        </Card>
      </div>

      {/* ── Site Images ── */}
      <Card>
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="text-sm font-semibold text-gray-200">Site Images</h2>
            <p className="text-xs text-gray-500 mt-0.5">{(p.siteImages?.length ?? 0)} photos</p>
          </div>
          <Button size="sm" variant="secondary" icon={<Camera className="w-3.5 h-3.5" />}
            loading={uploadingImages}
            onClick={() => imagesInputRef.current?.click()}>
            Choose from Gallery
          </Button>
          <input ref={imagesInputRef} type="file" accept="image/*" multiple className="hidden"
            onChange={handleImagesUpload} />
        </div>
        {(p.siteImages?.length ?? 0) === 0 ? (
          <div className="border-2 border-dashed border-gray-700 rounded-xl p-8 text-center">
            <Camera className="w-8 h-8 mx-auto mb-2 text-gray-700" />
            <p className="text-xs text-gray-600">No site photos uploaded yet</p>
          </div>
        ) : (
          <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2">
            {(p.siteImages || []).map((url, i) => (
              <a key={i} href={url} target="_blank" rel="noreferrer">
                <img src={url} alt={`Site ${i + 1}`}
                  className="w-full aspect-square object-cover rounded-lg border border-gray-800 hover:border-indigo-500 transition-colors" />
              </a>
            ))}
          </div>
        )}
      </Card>

      {/* ── Tracking + report for this project's client ── */}
      {project && (
        <ProjectTracker project={project} stages={workflowStages} reports={reports}
          onSelectStage={stageId => {
            setExpandedStage(stageId)
            document.querySelector('[data-tour="workflow-stages"]')?.scrollIntoView({ behavior: 'smooth' })
          }} />
      )}

      {/* ── Timeline (scheduled deliveries) ── */}
      {id && <ProjectTimeline projectId={id} soLink={(project as any)?.soLink || undefined} canManage={canManage} userName={user?.name || user?.email || 'Unknown'} />}

      {/* ── Workflow ── */}
      <div data-tour="workflow-stages">
        <div className="flex items-center justify-between mb-3">
          <h2 className="section-header">Workflow</h2>
          {canManage && (
            <div className="flex items-center gap-2">
              {missingDefaultCount > 0 && (
                <Button size="sm" variant="secondary" loading={seedingStages}
                  icon={<RefreshCw className="w-3.5 h-3.5" />}
                  onClick={seedDefaultStages}>
                  Load Galaxy stages
                </Button>
              )}
              <Button size="sm" variant="secondary" icon={<Plus className="w-3.5 h-3.5" />}
                onClick={() => setShowAddStage(true)}>
                Add Stage
              </Button>
            </div>
          )}
        </div>

        {workflowStages.length === 0 && (
          <Card className="py-8 text-center">
            <p className="text-sm text-gray-600">No workflow stages yet.</p>
            <p className="text-xs text-gray-700 mt-1">
              Load the standard Galaxy stages to get started, or add your own.
            </p>
            {canManage && (
              <Button size="sm" variant="secondary" className="mt-3" loading={seedingStages}
                icon={<RefreshCw className="w-3.5 h-3.5" />}
                onClick={seedDefaultStages}>
                Load Galaxy stages
              </Button>
            )}
          </Card>
        )}

        <div className="space-y-3">
          {workflowStages.map((stage, idx) => {
            const effectiveStatus = getEffectiveStatus(workflowStages, idx)
            const isLocked = effectiveStatus === 'locked'
            const isDone = effectiveStatus === 'completed'
            const isExpanded = expandedStage === stage.id
            const completedTasks = stage.tasks.filter(t => t.completed).length
            const taskPct = stage.tasks.length ? Math.round((completedTasks / stage.tasks.length) * 100) : 0
            const payAmt = stage.paymentAmount || Math.round((totalValue * (stage.paymentPercent || 0)) / 100)

            return (
              <Card key={stage.id} padding="none" className={`overflow-hidden transition-opacity ${isLocked ? 'opacity-60' : ''}`}>
                {/* Stage Header */}
                <div
                  className={`flex items-center gap-3 p-4 ${isLocked ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-gray-800/30'}`}
                  onClick={() => !isLocked && setExpandedStage(isExpanded ? null : stage.id)}
                >
                  {/* Badge */}
                  <div className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                    isDone ? 'bg-green-900/50 text-green-400' :
                    isLocked ? 'bg-gray-800 text-gray-600' :
                    'bg-indigo-900/50 text-indigo-400'
                  }`}>
                    {isDone ? <CheckCircle2 className="w-4 h-4" /> : isLocked ? <Lock className="w-3.5 h-3.5" /> : idx + 1}
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <p className={`text-sm font-medium ${isDone ? 'text-gray-500' : isLocked ? 'text-gray-600' : 'text-gray-200'}`}>
                        {stage.title}
                      </p>
                      {stage.paymentPercent > 0 && (
                        <span className="text-xs text-yellow-400 font-medium">{stage.paymentPercent}% · {formatCurrency(payAmt)}</span>
                      )}
                    </div>
                    {/* Mini progress bar */}
                    <div className="flex items-center gap-2 mt-1.5">
                      <div className="flex-1 h-1.5 bg-gray-800 rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${isDone ? 'bg-green-500' : 'bg-indigo-500'}`}
                          style={{ width: `${taskPct}%` }}
                        />
                      </div>
                      <span className="text-xs text-gray-500 shrink-0">{completedTasks}/{stage.tasks.length}</span>
                    </div>
                  </div>

                  {canManage && (
                    <div className="flex flex-col gap-0.5 shrink-0" onClick={e => e.stopPropagation()}>
                      <button
                        disabled={idx === 0}
                        onClick={() => reorderStage(idx, 'up')}
                        className="p-0.5 text-gray-600 hover:text-gray-300 disabled:opacity-20 disabled:cursor-not-allowed"
                      >
                        <ChevronUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        disabled={idx === workflowStages.length - 1}
                        onClick={() => reorderStage(idx, 'down')}
                        className="p-0.5 text-gray-600 hover:text-gray-300 disabled:opacity-20 disabled:cursor-not-allowed"
                      >
                        <ChevronDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                  {!isLocked && (
                    isExpanded ? <ChevronUp className="w-4 h-4 text-gray-600 shrink-0" /> : <ChevronDown className="w-4 h-4 text-gray-600 shrink-0" />
                  )}
                </div>

                {/* Stage Body */}
                {isExpanded && !isLocked && (
                  <div className="border-t border-gray-800 p-4 space-y-4 bg-gray-800/20">
                    {/* Stage Title */}
                    {canManage && (
                      <div className="flex items-center gap-3">
                        <label className="text-xs text-gray-500 shrink-0">Stage Title</label>
                        <input
                          type="text"
                          value={stage.title}
                          onChange={e => setWorkflowStages(prev => prev.map(s => s.id === stage.id ? { ...s, title: e.target.value } : s))}
                          onBlur={() => saveStageFields(stage, { title: stage.title })}
                          className="bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-sm text-gray-200 flex-1 focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                    )}

                    {/* Payment Amount */}
                    {canManage && (
                      <div className="flex items-center gap-3">
                        <label className="text-xs text-gray-500 shrink-0">Payment Amount (₹)</label>
                        <input
                          type="number"
                          value={stage.paymentAmount}
                          onChange={e => setWorkflowStages(prev => prev.map(s => s.id === stage.id ? { ...s, paymentAmount: Number(e.target.value) } : s))}
                          onBlur={() => saveStageFields(stage, { paymentAmount: stage.paymentAmount })}
                          className="bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-sm text-yellow-400 font-medium w-40 focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                    )}

                    {/* Tasks */}
                    <div className="space-y-2">
                      <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider">Tasks</p>
                      {stage.tasks.map(task => (
                        <label key={task.id} className="flex items-center gap-3 cursor-pointer group">
                          <div
                            className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 transition-colors ${
                              task.completed
                                ? 'bg-green-600 border-green-600'
                                : 'border-gray-600 group-hover:border-indigo-400'
                            }`}
                            onClick={() => toggleTask(stage, task.id)}
                          >
                            {task.completed && <CheckCircle2 className="w-3 h-3 text-white" />}
                          </div>
                          <span className={`text-sm ${task.completed ? 'text-gray-500 line-through' : 'text-gray-300'}`}>
                            {task.label}
                          </span>
                        </label>
                      ))}
                    </div>

                    {/* Stock log: Type / Sent / Pending / Received, fully editable per row */}
                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider">Stock Log</p>
                        <Button size="sm" variant="ghost" icon={<Plus className="w-3.5 h-3.5" />}
                          onClick={() => addStockRow(stage)} className="text-indigo-400 hover:text-indigo-300">
                          Add Row
                        </Button>
                      </div>
                      {(stage.stockLog ?? []).length === 0 ? (
                        <p className="text-xs text-gray-600">No stock movements logged yet.</p>
                      ) : (
                        <div className="overflow-x-auto rounded-lg border border-gray-800">
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="bg-gray-800/60 text-left text-[11px] uppercase tracking-wider text-gray-500">
                                <th className="px-3 py-2 font-semibold">Type</th>
                                <th className="px-3 py-2 font-semibold">Sent</th>
                                <th className="px-3 py-2 font-semibold whitespace-nowrap">Sent At</th>
                                <th className="px-3 py-2 font-semibold">Pending</th>
                                <th className="px-3 py-2 font-semibold">Received</th>
                                <th className="px-3 py-2 font-semibold whitespace-nowrap">Received At</th>
                                <th className="px-2 py-2 w-8" />
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-800">
                              {(stage.stockLog ?? []).map(row => (
                                <tr key={row.id}>
                                  <td className="px-2 py-1.5">
                                    <input
                                      type="text" placeholder="e.g. Elysia IR"
                                      value={row.type}
                                      onChange={e => editStockCell(stage, row.id, 'type', e.target.value)}
                                      onBlur={() => saveStockLog(stage)}
                                      className="w-full min-w-[110px] bg-gray-900 border border-gray-700 rounded px-2 py-1 text-xs text-gray-200 focus:outline-none focus:border-indigo-500"
                                    />
                                  </td>
                                  <td className="px-2 py-1.5">
                                    <input
                                      type="text" placeholder="What was sent"
                                      value={row.sent}
                                      onChange={e => editStockCell(stage, row.id, 'sent', e.target.value)}
                                      onBlur={() => saveStockLog(stage)}
                                      className="w-full min-w-[130px] bg-gray-900 border border-gray-700 rounded px-2 py-1 text-xs text-gray-200 focus:outline-none focus:border-indigo-500"
                                    />
                                  </td>
                                  <td className="px-3 py-1.5 whitespace-nowrap text-xs text-gray-500">{row.sentAt || '—'}</td>
                                  <td className="px-2 py-1.5">
                                    <input
                                      type="text" placeholder="Pending"
                                      value={row.pending}
                                      onChange={e => editStockCell(stage, row.id, 'pending', e.target.value)}
                                      onBlur={() => saveStockLog(stage)}
                                      className="w-full min-w-[110px] bg-gray-900 border border-gray-700 rounded px-2 py-1 text-xs text-gray-200 focus:outline-none focus:border-indigo-500"
                                    />
                                  </td>
                                  <td className="px-2 py-1.5">
                                    <input
                                      type="text" placeholder="What was received"
                                      value={row.received}
                                      onChange={e => editStockCell(stage, row.id, 'received', e.target.value)}
                                      onBlur={() => saveStockLog(stage)}
                                      className="w-full min-w-[130px] bg-gray-900 border border-gray-700 rounded px-2 py-1 text-xs text-gray-200 focus:outline-none focus:border-indigo-500"
                                    />
                                  </td>
                                  <td className="px-3 py-1.5 whitespace-nowrap text-xs text-gray-500">{row.receivedAt || '—'}</td>
                                  <td className="px-2 py-1.5 text-center">
                                    <button onClick={() => removeStockRow(stage, row.id)} title="Remove row"
                                      className="text-gray-600 hover:text-red-400">
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>

                    {/* Notes */}
                    <div>
                      <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-1.5">Notes</p>
                      <textarea
                        className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-300 resize-none focus:outline-none focus:border-indigo-500"
                        rows={2}
                        placeholder="Stage notes…"
                        value={stage.notes}
                        onChange={e => setWorkflowStages(prev => prev.map(s => s.id === stage.id ? { ...s, notes: e.target.value } : s))}
                        onBlur={() => saveStageFields(stage, { notes: stage.notes })}
                      />
                    </div>

                    {/* Deadline */}
                    <div className="flex items-center gap-3">
                      <label className="text-xs text-gray-500 shrink-0">Deadline</label>
                      <input
                        type="date"
                        value={stage.deadline}
                        onChange={e => setWorkflowStages(prev => prev.map(s => s.id === stage.id ? { ...s, deadline: e.target.value } : s))}
                        onBlur={() => saveStageFields(stage, { deadline: stage.deadline })}
                        className="bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-sm text-gray-300 focus:outline-none focus:border-indigo-500"
                      />
                    </div>

                    {/* Delete */}
                    {canManage && (
                      <div className="pt-1">
                        <Button size="sm" variant="ghost"
                          icon={<Trash2 className="w-3.5 h-3.5 text-red-400" />}
                          onClick={() => deleteStage(stage.id)}
                          className="text-red-400 hover:text-red-300">
                          Delete Step
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </Card>
            )
          })}
        </div>
      </div>

      {/* ── Materials & Delivery ── */}
      {user && (
        <div data-tour="materials-files">
          <ProjectMaterials
            projectId={id!}
            projectCode={(project as any).projectCode || project.title}
            canManage={canManage}
            userId={user.id}
            userName={user.name}
            soLink={(project as any).soLink || undefined}
            onSoTotals={t => {
              void syncPaymentLog(t)
              lastSheetSyncMs.current = Date.now()
              setLastSheetSync(new Date())
              setSheetSyncError('')
              setProject(prev => prev && ((prev as any).totalValue !== t.total || (prev as any).soPendingAmount !== t.pending || ((prev as any).soReceivedAmount ?? null) !== (t.received ?? null)) && t.total > 0
                ? { ...prev, totalValue: t.total, soPendingAmount: t.pending, soReceivedAmount: t.received ?? null } as any : prev)
            }}
          />
        </div>
      )}

      {/* ── Room-wise Sheet ── */}
      {user && (
        <ProjectRoomWise
          projectId={id!}
          soLink={(project as any).soLink || undefined}
          projectName={pickClientName(project.customerName, project.title)}
        />
      )}

      {/* ── Non-Working Inventory ── */}
      {user && (
        <ProjectFaultyItems
          projectId={id!}
          canManage={canManage}
          userName={user.name}
        />
      )}

      {/* ── Site Reports sidebar-style list ── */}
      <div data-tour="site-reports"><Card padding="none">
        <div className="p-4 border-b border-gray-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-200">Site Reports</h3>
          {canManage && (
            <Button size="sm" variant="secondary" icon={<Plus className="w-3.5 h-3.5" />}
              onClick={() => setShowReportForm(true)}>
              Add Report
            </Button>
          )}
        </div>
        {reports.length === 0 ? (
          <p className="p-4 text-xs text-gray-600 text-center">No reports submitted yet</p>
        ) : reports.slice(0, 10).map(r => (
          <div key={r.id} className="px-4 py-3 border-b border-gray-800 last:border-0">
            <div className="flex justify-between items-start mb-1">
              <p className="text-xs font-medium text-gray-300">{r.submittedByName || 'Site Worker'}</p>
              <p className="text-xs text-gray-600">{r.date}</p>
            </div>
            <p className="text-xs text-gray-500 line-clamp-2">{r.structured.workDone}</p>
            {r.structured.issuesFound && (
              <p className="text-xs text-red-400 mt-1 flex items-center gap-1">
                <AlertTriangle className="w-3 h-3" /> {r.structured.issuesFound}
              </p>
            )}
          </div>
        ))}
      </Card></div>

      {/* ── Add Stage Modal ── */}
      <Modal open={showAddStage} onClose={() => setShowAddStage(false)} title="Add Custom Stage" size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setShowAddStage(false)}>Cancel</Button>
            <Button onClick={addCustomStage} disabled={!newStageTitle.trim()}>Add Stage</Button>
          </>
        }
      >
        <div className="space-y-4">
          <Input label="Stage Title *" placeholder="e.g., Extra Cabling" value={newStageTitle}
            onChange={e => setNewStageTitle(e.target.value)} />
          <Input label="Payment Amount (₹)" type="number" min={0} value={newStagePayAmt}
            onChange={e => setNewStagePayAmt(Number(e.target.value))} />
        </div>
      </Modal>

      {/* ── SO Link Modal ── */}
      <Modal open={showSoLinkModal} onClose={() => setShowSoLinkModal(false)} title="SO Link (Drive)" size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setShowSoLinkModal(false)}>Cancel</Button>
            <Button onClick={saveSoLink} loading={savingSoLink}>Save Link</Button>
          </>
        }
      >
        <Input label="Google Drive link to the quotation / SO" placeholder="https://drive.google.com/…"
          value={soLinkInput} onChange={e => setSoLinkInput(e.target.value)} />
        <p className="text-xs text-gray-500 mt-2">Clear the field and save to remove the link.</p>
      </Modal>

      {/* ── Site Report Modal ── */}
      <Modal open={showReportForm} onClose={() => setShowReportForm(false)} title="Submit Site Report" size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setShowReportForm(false)}>Cancel</Button>
            <Button onClick={saveReport} loading={rSaving}>Submit Report</Button>
          </>
        }
      >
        <div className="space-y-4">
          <Textarea label="Work Done Today *" placeholder="Describe what was completed…"
            value={rWorkDone} onChange={e => setRWorkDone(e.target.value)} rows={3} />
          <Textarea label="Issues Found" placeholder="Any problems encountered?"
            value={rIssues} onChange={e => setRIssues(e.target.value)} rows={2} />
          <Textarea label="Materials Needed" placeholder="What materials are required?"
            value={rMaterials} onChange={e => setRMaterials(e.target.value)} rows={2} />
          <Textarea label="Next Steps" placeholder="What will be done next visit?"
            value={rNextSteps} onChange={e => setRNextSteps(e.target.value)} rows={2} />
        </div>
      </Modal>
    </div>
  )
}

// ── Helper component ──────────────────────────────────────────────────────────

function InfoRow({ icon, label, value }: { icon: React.ReactNode; label: string; value?: string }) {
  if (!value) return null
  return (
    <div className="flex items-start gap-2">
      <span className="text-gray-500 mt-0.5 shrink-0">{icon}</span>
      <div>
        <p className="text-xs text-gray-500">{label}</p>
        <p className="text-gray-300 text-xs">{value}</p>
      </div>
    </div>
  )
}
