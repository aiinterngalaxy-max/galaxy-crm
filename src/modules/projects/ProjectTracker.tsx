import { useEffect, useRef, useState } from 'react'
import { Check, Truck } from 'lucide-react'
import { Card } from '../../components/ui/Card'
import { db, collection, doc, onSnapshot } from '../../lib/firebase'
import { trackerPosition } from '../../lib/projectTracker'
import { daysUntil, istDateKey, type ProjectDelivery } from '../../lib/deliveryTimeline'
import { paymentVsWork } from '../../lib/paymentProgress'
import { cn, formatCurrency } from '../../lib/utils'
import type { Project, SiteReport } from '../../types'

interface Stage {
  id: string
  title: string
  status: string
  tasks: { id: string; label: string; completed: boolean }[]
  deadline?: string
  completedAt?: string | null
}

interface Props {
  project: Project
  stages: Stage[]
  reports: SiteReport[]
  onSelectStage: (stageId: string) => void
}

function shortDay(value: string): string {
  const d = new Date(value.length === 10 ? `${value}T00:00:00Z` : value)
  return Number.isNaN(d.getTime()) ? ''
    : d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', timeZone: value.length === 10 ? 'UTC' : 'Asia/Kolkata' })
}

function stageDate(s: Stage): { text: string; late: boolean } {
  if (s.status === 'completed') return { text: s.completedAt ? shortDay(s.completedAt) : 'Done', late: false }
  if (!s.deadline) return { text: '', late: false }
  const late = daysUntil(s.deadline) < 0
  return { text: `${late ? 'Late' : 'Due'} ${shortDay(s.deadline)}`, late }
}

function Node({ done, active }: { done: boolean; active: boolean }) {
  return (
    <span className={cn(
      'relative z-10 flex items-center justify-center w-6 h-6 rounded-full shrink-0',
      done ? 'bg-emerald-600 text-white' : active ? 'bg-gray-900 border-2 border-sky-400' : 'bg-gray-800 border border-gray-600 text-gray-500',
    )}>
      {done ? <Check className="w-3.5 h-3.5" /> : active ? <span className="w-2 h-2 rounded-full bg-sky-400" /> : <Check className="w-3 h-3" />}
    </span>
  )
}

function Tile({ label, value, detail, alert }: { label: string; value: string; detail: string; alert?: boolean }) {
  return (
    <div className="rounded-lg border border-gray-800 p-3 min-w-0">
      <p className="text-xs text-gray-500">{label}</p>
      <p className="text-base font-semibold text-gray-100 truncate">{value}</p>
      <p className={cn('text-xs mt-0.5', alert ? 'text-red-400' : 'text-gray-400')}>{detail}</p>
    </div>
  )
}

export function ProjectTracker({ project, stages, reports, onSelectStage }: Props) {
  const [deliveries, setDeliveries] = useState<ProjectDelivery[]>([])
  const [materials, setMaterials] = useState<{ ordered: number; delivered: number } | null>(null)
  const [error, setError] = useState('')
  const strip = useRef<HTMLOListElement>(null)
  const { done, current, fraction } = trackerPosition(stages)

  // Live, so ticking anywhere on the page (or by a colleague) moves the report.
  useEffect(() => {
    const fail = (err: Error) => setError(err.message)
    const stopProject = onSnapshot(doc(db, 'projects', project.id),
      snap => setDeliveries((snap.data()?.deliveries as ProjectDelivery[] | undefined) ?? []), fail)
    const stopOrders = onSnapshot(collection(db, 'projects', project.id, 'orderItems'), snap => {
      let ordered = 0, delivered = 0
      snap.docs.forEach(d => {
        const o = d.data() as { orderedQty?: number; deliveredQty?: number }
        ordered += o.orderedQty || 0
        delivered += o.deliveredQty || 0
      })
      setMaterials({ ordered, delivered })
    }, fail)
    return () => { stopProject(); stopOrders() }
  }, [project.id])

  // Keep the current step in view when the strip is wider than the card.
  useEffect(() => {
    const el = strip.current
    const step = el?.children[Math.max(0, current)] as HTMLElement | undefined
    if (el && step) el.scrollLeft = step.offsetLeft - el.clientWidth / 2 + step.clientWidth / 2
  }, [current, stages.length])

  const pay = paymentVsWork({ ...project, workflowTotal: stages.length, workflowDone: done })
  // Never show Rs 0 as received when nothing says what was paid.
  const extra = project as Project & { soPendingAmount?: number | null; soReceivedAmount?: number | null }
  const paymentKnown = extra.soPendingAmount != null || extra.soReceivedAmount != null || project.amountReceived != null
  const allTasks = stages.flatMap(s => s.tasks ?? [])
  const stage = current >= 0 ? stages[current] : null
  const waiting = stage?.tasks?.filter(t => !t.completed).map(t => t.label) ?? []

  const today = istDateKey()
  const open = deliveries.filter(d => d.status !== 'approved').sort((a, b) => a.date.localeCompare(b.date))
  const overdue = open.filter(d => d.date < today).length
  const next = open.find(d => d.date >= today)
  const extras = deliveries.flatMap(d => d.items).filter(i => i.source === 'extra').length

  const latest = [...reports].sort((a, b) => b.date.localeCompare(a.date))[0]
  const issues = latest?.structured?.issuesFound?.trim()

  if (stages.length === 0) return null
  const client = project.customerName || project.title

  // The truck sits on the line leading into the current step.
  const truckAt = Math.min(0.85, Math.max(0.35, fraction))

  return (
    <div data-tour="project-tracker">
      <div className="flex items-center justify-between gap-2 flex-wrap mb-3">
        <h2 className="section-header">Project Tracking{client ? ` · ${client}` : ''}</h2>
        <span className="text-sm text-gray-400">{done} of {stages.length} steps done</span>
      </div>
      <Card>
        {error && <p className="text-sm text-red-400 mb-2">Part of the report could not load: {error}</p>}

        {/* Across the page on a computer, top to bottom on a phone. */}
        <ol ref={strip} className="relative flex flex-col sm:flex-row sm:overflow-x-auto sm:pb-2">
          {stages.map((s, i) => {
            const isDone = s.status === 'completed'
            const active = i === current
            const reached = i > 0 && stages[i - 1].status === 'completed' && (isDone || active)
            const date = stageDate(s)
            return (
              <li key={s.id} className="relative sm:flex-1 sm:min-w-[96px]">
                {i > 0 && (
                  <span aria-hidden className="hidden sm:block absolute top-[11px] right-1/2 w-full h-0.5 bg-gray-700">
                    {reached && <span className="block h-full bg-emerald-600" style={{ width: isDone ? '100%' : `${truckAt * 100}%` }} />}
                    {reached && active && (
                      <Truck aria-label="Work is here" className="absolute z-20 -top-[9px] w-5 h-5 text-sky-400 -translate-x-1/2" style={{ left: `${truckAt * 100}%` }} />
                    )}
                  </span>
                )}
                {i < stages.length - 1 && (
                  <span aria-hidden className={cn('sm:hidden absolute left-[11px] top-6 bottom-0 w-0.5', isDone ? 'bg-emerald-600' : 'bg-gray-700')} />
                )}
                <button type="button" onClick={() => onSelectStage(s.id)}
                  className="relative w-full flex sm:flex-col items-start sm:items-center gap-3 sm:gap-1 pb-4 sm:pb-0 sm:px-1 text-left sm:text-center">
                  <Node done={isDone} active={active} />
                  <span className="min-w-0">
                    <span className={cn('block text-xs leading-tight', isDone || active ? 'text-gray-100 font-medium' : 'text-gray-500')}>{s.title}</span>
                    {active && <Truck aria-hidden className="sm:hidden inline w-4 h-4 text-sky-400 mr-1" />}
                    <span className={cn('text-[11px]', date.late ? 'text-red-400' : 'text-gray-500')}>{date.text}</span>
                  </span>
                </button>
              </li>
            )
          })}
        </ol>

        <p className="text-sm text-gray-300 mt-3">
          {stage
            ? <>Now: <span className="font-semibold text-gray-100">{stage.title}</span>{waiting.length > 0 && <span className="text-gray-400"> · waiting on {waiting.join(', ')}</span>}</>
            : <span className="text-emerald-400 font-semibold">All steps completed</span>}
        </p>

        <div className="grid grid-cols-2 lg:grid-cols-5 gap-2 mt-3">
          <Tile label="Work" value={`${pay.workPercent}%`}
            detail={`${allTasks.filter(t => t.completed).length} of ${allTasks.length} tasks ticked`} />
          <Tile label="Payment" value={paymentKnown ? formatCurrency(pay.paidAmount) : 'Not recorded'}
            detail={paymentKnown ? `${formatCurrency(pay.balance)} pending of ${formatCurrency(pay.total)}` : `Value ${formatCurrency(pay.total)}`}
            alert={pay.needsFollowUp} />
          <Tile label="Materials sent" value={materials ? `${materials.delivered} of ${materials.ordered}` : '…'}
            detail={materials ? `${Math.max(0, materials.ordered - materials.delivered)} units pending` : 'Loading'} />
          <Tile label="Deliveries" value={`${deliveries.length - open.length} approved`}
            detail={[
              overdue ? `${overdue} overdue` : next ? `Next ${shortDay(next.date)}` : 'None scheduled',
              extras ? `${extras} to update in quotation` : '',
            ].filter(Boolean).join(' · ')}
            alert={overdue > 0 || extras > 0} />
          <Tile label="Site reports" value={String(reports.length)}
            detail={latest ? `Last ${shortDay(latest.date) || latest.date}${issues ? `: ${issues.slice(0, 60)}` : ''}` : 'None yet'} />
        </div>
      </Card>
    </div>
  )
}
