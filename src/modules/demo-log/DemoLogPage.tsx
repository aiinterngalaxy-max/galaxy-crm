import { useState, useEffect, useMemo } from 'react'
import { Plus, MapPin, Building2, Package, Pencil, Trash2, PlayCircle, Clock } from 'lucide-react'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { Modal } from '../../components/ui/Modal'
import { Input } from '../../components/ui/Input'
import { Select } from '../../components/ui/Select'
import { Textarea } from '../../components/ui/Textarea'
import { useAuth } from '../../contexts/AuthContext'
import {
  db, collection, query, orderBy, onSnapshot, addDoc, updateDoc, doc, serverTimestamp,
} from '../../lib/firebase'
import { canManageProjects, cn } from '../../lib/utils'
import { trashItem } from '../../lib/trash'
import { describeFirestoreError } from '../../lib/errorMessage'
import { PageLoader } from '../../components/ui/LoadingSpinner'
import toast from 'react-hot-toast'

// Reuses the same manually-maintained roster as Employee Location (`employees`
// collection) — every field employee shows up here whether or not they've
// ever been sent on a demo yet.
interface Employee {
  id: string
  name: string
}

type DemoStatus = 'scheduled' | 'ongoing' | 'completed'

const STATUS_LABEL: Record<DemoStatus, string> = {
  scheduled: 'Scheduled',
  ongoing: 'Ongoing',
  completed: 'Completed',
}

const STATUS_COLOR: Record<DemoStatus, string> = {
  scheduled: 'text-yellow-400 bg-yellow-900/30',
  ongoing: 'text-green-400 bg-green-900/30',
  completed: 'text-gray-400 bg-gray-800',
}

interface DemoLog {
  id: string
  employeeId: string
  employeeName: string
  clientName: string
  place: string
  products: string[]
  demoDate: string
  status: DemoStatus
  notes: string
  createdAt: unknown
}

const emptyForm = {
  employeeId: '', clientName: '', place: '', products: '',
  demoDate: new Date().toISOString().slice(0, 10), status: 'scheduled' as DemoStatus, notes: '',
}

function formatDate(d: string): string {
  if (!d) return '—'
  const dt = new Date(d)
  return isNaN(dt.getTime()) ? d : dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
}

export function DemoLogPage() {
  const { user, role } = useAuth()
  const canManage = canManageProjects(role ?? 'pending')

  const [employees, setEmployees] = useState<Employee[]>([])
  const [demos, setDemos] = useState<DemoLog[]>([])
  const [loading, setLoading] = useState(true)
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<DemoLog | null>(null)
  const [form, setForm] = useState(emptyForm)
  const [saving, setSaving] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  useEffect(() => {
    let empLoaded = false, demoLoaded = false
    const checkDone = () => { if (empLoaded && demoLoaded) setLoading(false) }

    const unsubEmp = onSnapshot(
      query(collection(db, 'employees'), orderBy('name', 'asc')),
      snap => {
        setEmployees(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Employee))
        empLoaded = true
        checkDone()
      },
      err => { console.error(err); empLoaded = true; checkDone(); toast.error(describeFirestoreError(err, "Couldn't load employees")) },
    )
    const unsubDemos = onSnapshot(
      query(collection(db, 'demoLogs'), orderBy('demoDate', 'desc')),
      snap => {
        setDemos(snap.docs.map(d => ({ id: d.id, ...d.data() }) as DemoLog))
        demoLoaded = true
        checkDone()
      },
      err => { console.error(err); demoLoaded = true; checkDone(); toast.error(describeFirestoreError(err, "Couldn't load demo log")) },
    )
    return () => { unsubEmp(); unsubDemos() }
  }, [])

  // Group demos by employee, newest first (query already orders by date desc).
  const byEmployee = useMemo(() => {
    const map = new Map<string, DemoLog[]>()
    for (const d of demos) {
      const list = map.get(d.employeeId) ?? []
      list.push(d)
      map.set(d.employeeId, list)
    }
    return map
  }, [demos])

  // Employees who've never been sent on a demo still show up, just with an
  // empty state — the whole point is seeing everyone at a glance.
  const rows = useMemo(() => {
    const known = new Set(employees.map(e => e.id))
    const extra: Employee[] = []
    // A demo can reference an employee later removed from the roster — still show them.
    for (const d of demos) {
      if (!known.has(d.employeeId) && !extra.some(e => e.id === d.employeeId)) {
        extra.push({ id: d.employeeId, name: d.employeeName })
        known.add(d.employeeId)
      }
    }
    return [...employees, ...extra]
  }, [employees, demos])

  const openAdd = (employeeId?: string) => {
    setEditing(null)
    setForm({ ...emptyForm, employeeId: employeeId ?? '' })
    setModalOpen(true)
  }

  const openEdit = (d: DemoLog) => {
    setEditing(d)
    setForm({
      employeeId: d.employeeId, clientName: d.clientName, place: d.place,
      products: d.products.join(', '), demoDate: d.demoDate, status: d.status, notes: d.notes,
    })
    setModalOpen(true)
  }

  const handleSave = async () => {
    const employee = rows.find(e => e.id === form.employeeId)
    if (!employee) { toast.error('Select an employee'); return }
    if (!form.clientName.trim() && !form.place.trim()) { toast.error('Enter a client or place'); return }

    const products = form.products.split(',').map(p => p.trim()).filter(Boolean)

    setSaving(true)
    try {
      const fields = {
        employeeId: employee.id,
        employeeName: employee.name,
        clientName: form.clientName.trim(),
        place: form.place.trim(),
        products,
        demoDate: form.demoDate,
        status: form.status,
        notes: form.notes.trim(),
      }
      if (editing) {
        await updateDoc(doc(db, 'demoLogs', editing.id), { ...fields, updatedAt: serverTimestamp() })
        toast.success('Demo updated')
      } else {
        await addDoc(collection(db, 'demoLogs'), {
          ...fields,
          createdBy: user?.id ?? '', createdByName: user?.name ?? '',
          createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
        })
        toast.success('Demo logged')
      }
      setModalOpen(false)
    } catch (err) {
      toast.error(describeFirestoreError(err, 'Failed to save demo'))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (d: DemoLog) => {
    if (!window.confirm(`Delete this demo entry for ${d.employeeName}? It will go to the Recycle Bin.`)) return
    try {
      await trashItem('demoLogs', d.id, user?.id ?? '', user?.name ?? 'Unknown')
      toast.success('Demo entry moved to Recycle Bin')
    } catch {
      toast.error('Failed to delete demo entry')
    }
  }

  const toggleExpanded = (employeeId: string) => {
    setExpanded(prev => {
      const next = new Set(prev)
      next.has(employeeId) ? next.delete(employeeId) : next.add(employeeId)
      return next
    })
  }

  if (loading) return <PageLoader />

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="page-title">Demo Log</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {rows.length} employee{rows.length === 1 ? '' : 's'} · {demos.length} demo{demos.length === 1 ? '' : 's'} logged
          </p>
        </div>
        {canManage && (
          <Button onClick={() => openAdd()} icon={<Plus className="w-4 h-4" />} variant="warning">
            Log Demo
          </Button>
        )}
      </div>

      {rows.length === 0 ? (
        <Card>
          <p className="text-gray-500 text-sm text-center py-8">
            No employees added yet — add one from Projects → Employees first.
          </p>
        </Card>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {rows.map(emp => {
            const empDemos = byEmployee.get(emp.id) ?? []
            const latest = empDemos[0]
            const history = empDemos.slice(1)
            const isExpanded = expanded.has(emp.id)
            return (
              <Card key={emp.id}>
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-sm font-semibold text-gray-100 truncate">{emp.name}</h3>
                  {latest && (
                    <span className={cn('shrink-0 text-[10px] font-medium px-2 py-0.5 rounded-full', STATUS_COLOR[latest.status])}>
                      {STATUS_LABEL[latest.status]}
                    </span>
                  )}
                </div>

                {!latest ? (
                  <p className="text-xs text-gray-600 mt-3">No demo logged yet.</p>
                ) : (
                  <div className="mt-2 space-y-1.5 text-xs text-gray-400">
                    {latest.clientName && (
                      <div className="flex items-center gap-1.5"><Building2 className="w-3 h-3 shrink-0" /> {latest.clientName}</div>
                    )}
                    {latest.place && (
                      <div className="flex items-start gap-1.5"><MapPin className="w-3 h-3 shrink-0 mt-0.5" /> {latest.place}</div>
                    )}
                    <div className="flex items-center gap-1.5"><Clock className="w-3 h-3 shrink-0" /> {formatDate(latest.demoDate)}</div>
                    {latest.products.length > 0 && (
                      <div className="flex items-start gap-1.5 pt-1">
                        <Package className="w-3 h-3 shrink-0 mt-0.5" />
                        <div className="flex flex-wrap gap-1">
                          {latest.products.map((p, i) => (
                            <span key={i} className="px-1.5 py-0.5 rounded bg-gray-800 text-gray-300 text-[10px]">{p}</span>
                          ))}
                        </div>
                      </div>
                    )}
                    {latest.notes && <p className="text-gray-500 whitespace-pre-wrap pt-1">{latest.notes}</p>}
                  </div>
                )}

                <div className="flex items-center gap-2 mt-3">
                  {canManage && (
                    <button onClick={() => openAdd(emp.id)} className="flex-1 flex items-center justify-center gap-1.5 text-xs rounded-lg border border-gray-800 px-2 py-1.5 hover:border-indigo-500 hover:bg-gray-800/50 transition-colors text-gray-400">
                      <PlayCircle className="w-3.5 h-3.5" /> Log Demo
                    </button>
                  )}
                  {latest && canManage && (
                    <>
                      <button onClick={() => openEdit(latest)} className="p-1.5 rounded hover:bg-gray-800 text-gray-500 hover:text-gray-300" title="Edit">
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button onClick={() => handleDelete(latest)} className="p-1.5 rounded hover:bg-gray-800 text-gray-500 hover:text-red-400" title="Delete">
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </>
                  )}
                </div>

                {history.length > 0 && (
                  <div className="mt-2 pt-2 border-t border-gray-800">
                    <button onClick={() => toggleExpanded(emp.id)} className="text-xs text-gray-500 hover:text-gray-300">
                      {isExpanded ? 'Hide' : 'Show'} history ({history.length})
                    </button>
                    {isExpanded && (
                      <div className="mt-2 space-y-2">
                        {history.map(d => (
                          <div key={d.id} className="rounded-lg bg-gray-900/60 p-2 text-xs text-gray-500 flex items-start justify-between gap-2">
                            <div>
                              <div className="text-gray-400">{d.clientName || d.place || 'Demo'} — {formatDate(d.demoDate)}</div>
                              {d.products.length > 0 && <div className="mt-0.5">{d.products.join(', ')}</div>}
                            </div>
                            {canManage && (
                              <div className="flex items-center gap-1 shrink-0">
                                <button onClick={() => openEdit(d)} className="p-1 rounded hover:bg-gray-800 hover:text-gray-300"><Pencil className="w-3 h-3" /></button>
                                <button onClick={() => handleDelete(d)} className="p-1 rounded hover:bg-gray-800 hover:text-red-400"><Trash2 className="w-3 h-3" /></button>
                              </div>
                            )}
                          </div>
                        ))}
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
        title={editing ? 'Edit Demo' : 'Log Demo'}
        footer={
          <div className="flex gap-2 justify-end">
            <Button variant="ghost" onClick={() => setModalOpen(false)}>Cancel</Button>
            <Button onClick={handleSave} loading={saving}>Save</Button>
          </div>
        }
      >
        <div className="space-y-3">
          <Select
            label="Employee *" placeholder="Select employee"
            value={form.employeeId} onChange={e => setForm(f => ({ ...f, employeeId: e.target.value }))}
            options={rows.map(e => ({ value: e.id, label: e.name }))}
          />
          <Input label="Client Name" placeholder="e.g. Mr. Himmat Raka"
            value={form.clientName} onChange={e => setForm(f => ({ ...f, clientName: e.target.value }))} />
          <Input label="Place / Location" placeholder="e.g. Goregaon East, Mumbai"
            value={form.place} onChange={e => setForm(f => ({ ...f, place: e.target.value }))} />
          <Textarea label="Products Taken" placeholder="e.g. Track Light Kit, 2T Elysia Switch, Curtain Motor (comma-separated)"
            value={form.products} onChange={e => setForm(f => ({ ...f, products: e.target.value }))} />
          <div className="grid grid-cols-2 gap-3">
            <Input type="date" label="Date" value={form.demoDate}
              onChange={e => setForm(f => ({ ...f, demoDate: e.target.value }))} />
            <Select
              label="Status" value={form.status}
              onChange={e => setForm(f => ({ ...f, status: e.target.value as DemoStatus }))}
              options={(Object.keys(STATUS_LABEL) as DemoStatus[]).map(s => ({ value: s, label: STATUS_LABEL[s] }))}
            />
          </div>
          <Textarea label="Notes" placeholder="Outcome, feedback, next steps, etc."
            value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} />
        </div>
      </Modal>
    </div>
  )
}
