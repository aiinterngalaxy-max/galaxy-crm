import { useState, useEffect } from 'react'
import { useParams } from 'react-router-dom'
import { ArrowLeft, Plus, Phone, MapPin, Pencil, Trash2 } from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { Card } from '../../components/ui/Card'
import { Modal } from '../../components/ui/Modal'
import { Input } from '../../components/ui/Input'
import { Textarea } from '../../components/ui/Textarea'
import { useAuth } from '../../contexts/AuthContext'
import { useGoBack } from '../../hooks/useGoBack'
import {
  db, collection, query, where, orderBy, onSnapshot, addDoc, updateDoc, doc, serverTimestamp,
} from '../../lib/firebase'
import { canManageProjects } from '../../lib/utils'
import { trashItem } from '../../lib/trash'
import { PageLoader } from '../../components/ui/LoadingSpinner'
import toast from 'react-hot-toast'

type SupplierCategory = 'light' | 'switches'

interface Supplier {
  id: string
  category: SupplierCategory
  name: string
  contact: string
  address: string
  notes: string
}

const CATEGORY_LABEL: Record<SupplierCategory, string> = {
  light: 'Supplier of Light',
  switches: 'Supplier of Switches',
}

const emptyForm = { name: '', contact: '', address: '', notes: '' }

export function SuppliersPage() {
  const { category } = useParams<{ category: string }>()
  const cat: SupplierCategory = category === 'switches' ? 'switches' : 'light'
  const { user, role } = useAuth()
  const canManage = canManageProjects(role ?? 'pending')
  const goBack = useGoBack('/projects')

  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [loading, setLoading] = useState(true)
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<Supplier | null>(null)
  const [form, setForm] = useState(emptyForm)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setLoading(true)
    const q = query(collection(db, 'suppliers'), where('category', '==', cat), orderBy('name', 'asc'))
    return onSnapshot(q, snap => {
      setSuppliers(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Supplier))
      setLoading(false)
    })
  }, [cat])

  const openAdd = () => {
    setEditing(null)
    setForm(emptyForm)
    setModalOpen(true)
  }

  const openEdit = (s: Supplier) => {
    setEditing(s)
    setForm({ name: s.name, contact: s.contact, address: s.address, notes: s.notes })
    setModalOpen(true)
  }

  const handleSave = async () => {
    if (!form.name.trim()) {
      toast.error('Supplier name is required')
      return
    }
    setSaving(true)
    try {
      if (editing) {
        await updateDoc(doc(db, 'suppliers', editing.id), { ...form, updatedAt: serverTimestamp() })
        toast.success('Supplier updated')
      } else {
        await addDoc(collection(db, 'suppliers'), {
          category: cat, ...form,
          createdBy: user?.id ?? '', createdByName: user?.name ?? '',
          createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
        })
        toast.success('Supplier added')
      }
      setModalOpen(false)
    } catch {
      toast.error('Failed to save supplier')
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (s: Supplier) => {
    if (!window.confirm(`Delete "${s.name}"? It will go to the Recycle Bin.`)) return
    try {
      await trashItem('suppliers', s.id, user?.id ?? '', user?.name ?? 'Unknown')
      toast.success('Supplier moved to Recycle Bin')
    } catch {
      toast.error('Failed to delete supplier')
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
            <h1 className="page-title">{CATEGORY_LABEL[cat]}</h1>
            <p className="text-sm text-gray-500 mt-0.5">{suppliers.length} supplier{suppliers.length === 1 ? '' : 's'}</p>
          </div>
        </div>
        {canManage && (
          <Button onClick={openAdd} icon={<Plus className="w-4 h-4" />} variant="warning">
            Add Supplier
          </Button>
        )}
      </div>

      {suppliers.length === 0 ? (
        <Card>
          <p className="text-gray-500 text-sm text-center py-8">No suppliers added yet.</p>
        </Card>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {suppliers.map(s => (
            <Card key={s.id}>
              <div className="flex items-start justify-between gap-2">
                <h3 className="text-sm font-semibold text-gray-100">{s.name}</h3>
                {canManage && (
                  <div className="flex items-center gap-1 shrink-0">
                    <button onClick={() => openEdit(s)} className="p-1 rounded hover:bg-gray-800 text-gray-500 hover:text-gray-300">
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button onClick={() => handleDelete(s)} className="p-1 rounded hover:bg-gray-800 text-gray-500 hover:text-red-400">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
              <div className="mt-2 space-y-1.5 text-xs text-gray-400">
                {s.contact && (
                  <div className="flex items-center gap-1.5"><Phone className="w-3 h-3 shrink-0" /> {s.contact}</div>
                )}
                {s.address && (
                  <div className="flex items-start gap-1.5"><MapPin className="w-3 h-3 shrink-0 mt-0.5" /> {s.address}</div>
                )}
                {s.notes && <p className="text-gray-500 whitespace-pre-wrap pt-1">{s.notes}</p>}
              </div>
            </Card>
          ))}
        </div>
      )}

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? 'Edit Supplier' : `Add ${CATEGORY_LABEL[cat]}`}
        footer={
          <div className="flex gap-2 justify-end">
            <Button variant="ghost" onClick={() => setModalOpen(false)}>Cancel</Button>
            <Button onClick={handleSave} loading={saving}>Save</Button>
          </div>
        }
      >
        <div className="space-y-3">
          <Input label="Supplier Name *" placeholder="e.g. Shree Electricals"
            value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
          <Input label="Contact" placeholder="+91 98765 43210"
            value={form.contact} onChange={e => setForm(f => ({ ...f, contact: e.target.value }))} />
          <Input label="Address" placeholder="Full supplier address"
            value={form.address} onChange={e => setForm(f => ({ ...f, address: e.target.value }))} />
          <Textarea label="Notes" placeholder="Products supplied, terms, etc."
            value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} />
        </div>
      </Modal>
    </div>
  )
}
