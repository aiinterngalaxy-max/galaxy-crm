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

// Sentinel option value for "+ Add new employee…" in the Employee dropdown —
// distinct from any real Firestore doc id.
const NEW_EMPLOYEE_VALUE = '__new__'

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
  // Selecting the "+ Add new employee…" sentinel reveals this instead of
  // requiring a trip to Projects > Employees first.
  const [newEmployeeName, setNewEmployeeName] = useState('')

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
    setNewEmployeeName('')
    setModalOpen(true)
  }

  const openEdit = (d: DemoLog) => {
    setEditing(d)
    setForm({
      employeeId: d.employeeId, clientName: d.clientName, place: d.place,
      products: d.products.join(', '), demoDate: d.demoDate, status: d.status, notes: d.notes,
    })
    setNewEmployeeName('')
    setModalOpen(true)
  }

  const handleSave = async () => {
    const addingNewEmployee = form.employeeId === NEW_EMPLOYEE_VALUE
    if (addingNewEmployee && !newEmployeeName.trim()) { toast.error("Enter the new employee's name"); return }
    let employee = addingNewEmployee ? null : rows.find(e => e.id === form.employeeId)
    if (!addingNewEmployee && !employee) { toast.error('Select an employee'); return }
    if (!form.clientName.trim() && !form.place.trim()) { toast.error('Enter a client or place'); return }

    const products = form.products.split(',').map(p => p.trim()).filter(Boolean)

    setSaving(true)
    try {
      if (addingNewEmployee) {
        // Also lands them on the roster (Projects > Employees), same shape
        // EmployeesPage itself writes, so they show up there too from now on.
        const newDoc = await addDoc(collection(db, 'employees'), {
          name: newEmployeeName.trim(), contact: '', notes: '',
          createdBy: user?.id ?? '', createdByName: user?.name ?? '',
          createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
        })
        employee = { id: newDoc.id, name: newEmployeeName.trim() }
      }
      if (!employee) { setSaving(false); return } // unreachable, satisfies TS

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

  // Matches the employees delete rule in firestore.rules (management only).
  const canDeleteEmployee = role === 'super_admin' || role === 'management'

  const handleDeleteEmployee = async (emp: Employee) => {
    if (!window.confirm(`Delete ${emp.name} from the employee roster? They will also disappear from Projects → Employees and Employee Location. Their past demos stay in the log. The employee goes to the Recycle Bin.`)) return
    try {
      await trashItem('employees', emp.id, user?.id ?? '', user?.name ?? 'Unknown')
      toast.success(`${emp.name} moved to Recycle Bin`)
    } catch {
      toast.error('Failed to delete employee')
    }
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
            // Oldest first so "Demo 1" always means the first one ever logged
            // for this employee, and a new entry always appends as the next
            // number — the list only ever grows downward.
            const empDemos = [...(byEmployee.get(emp.id) ?? [])].sort((a, b) => a.demoDate.localeCompare(b.demoDate))
            return (
              <Card key={emp.id}>
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-sm font-semibold text-gray-100 truncate">{emp.name}</h3>
                  <div className="shrink-0 flex items-center gap-1.5">
                    {canManage && (
                      <button onClick={() => openAdd(emp.id)} className="flex items-center gap-1 text-xs px-2 py-1 rounded-lg border border-gray-800 hover:border-indigo-500 hover:bg-gray-800/50 transition-colors text-gray-400">
                        <PlayCircle className="w-3.5 h-3.5" /> Log Demo
                      </button>
                    )}
                    {canDeleteEmployee && employees.some(e => e.id === emp.id) && (
                      <button onClick={() => handleDeleteEmployee(emp)} title={`Delete ${emp.name}`} className="p-1 rounded-lg border border-gray-800 hover:border-red-500 hover:bg-red-900/20 transition-colors text-gray-500 hover:text-red-400">
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {empDemos.length === 0 ? (
                  <p className="text-xs text-gray-600 mt-3">No demo logged yet.</p>
                ) : (
                  <div className="mt-3 space-y-3">
                    {empDemos.map((d, i) => (
                      <div key={d.id} className="rounded-lg border border-gray-800 p-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-gray-300">Demo {i + 1}</span>
                          <div className="flex items-center gap-1.5">
                            <span className={cn('text-[10px] font-medium px-2 py-0.5 rounded-full', STATUS_COLOR[d.status])}>
                              {STATUS_LABEL[d.status]}
                            </span>
                            {canManage && (
                              <>
                                <button onClick={() => openEdit(d)} className="p-1 rounded hover:bg-gray-800 text-gray-500 hover:text-gray-300" title="Edit">
                                  <Pencil className="w-3 h-3" />
                                </button>
                                <button onClick={() => handleDelete(d)} className="p-1 rounded hover:bg-gray-800 text-gray-500 hover:text-red-400" title="Delete">
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                        <div className="mt-1.5 space-y-1 text-xs text-gray-400">
                          {d.clientName && (
                            <div className="flex items-center gap-1.5"><Building2 className="w-3 h-3 shrink-0" /> {d.clientName}</div>
                          )}
                          {d.place && (
                            <div className="flex items-start gap-1.5"><MapPin className="w-3 h-3 shrink-0 mt-0.5" /> {d.place}</div>
                          )}
                          <div className="flex items-center gap-1.5"><Clock className="w-3 h-3 shrink-0" /> {formatDate(d.demoDate)}</div>
                          {d.products.length > 0 && (
                            <div className="flex items-start gap-1.5 pt-0.5">
                              <Package className="w-3 h-3 shrink-0 mt-0.5" />
                              <div className="flex flex-wrap gap-1">
                                {d.products.map((p, pi) => (
                                  <span key={pi} className="px-1.5 py-0.5 rounded bg-gray-800 text-gray-300 text-[10px]">{p}</span>
                                ))}
                              </div>
                            </div>
                          )}
                          {d.notes && <p className="text-gray-500 whitespace-pre-wrap pt-0.5">{d.notes}</p>}
                        </div>
                      </div>
                    ))}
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
            options={[
              ...rows.map(e => ({ value: e.id, label: e.name })),
              { value: NEW_EMPLOYEE_VALUE, label: '+ Add new employee…' },
            ]}
          />
          {form.employeeId === NEW_EMPLOYEE_VALUE && (
            <Input label="New Employee Name *" placeholder="e.g. Rakesh"
              value={newEmployeeName} onChange={e => setNewEmployeeName(e.target.value)} />
          )}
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
