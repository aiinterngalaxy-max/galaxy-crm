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
import { describeFirestoreError } from '../../lib/errorMessage'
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
  /** Switches only — the switch's identifying code (e.g. "YI01"). Never set
   *  on a Light supplier. */
  code?: string
  /** Both categories, but means something different in each: for Switches
   *  it's the switch type (e.g. "Zigbee"); for Light it's the material the
   *  supplier deals in (e.g. "Cob light", "LED Light"). Required on both —
   *  see handleSave. */
  type?: string
}

const CATEGORY_LABEL: Record<SupplierCategory, string> = {
  light: 'Supplier of Light',
  switches: 'Supplier of Switches',
}

const emptyForm = { name: '', contact: '', address: '', notes: '', code: '', type: '' }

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
    return onSnapshot(
      q,
      snap => {
        setSuppliers(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Supplier))
        setLoading(false)
      },
      // Without this, a failed query (e.g. a missing composite index) left
      // `loading` stuck true forever — the page spun with no error and no
      // way to tell why, instead of surfacing whatever actually went wrong.
      err => {
        console.error(err)
        setLoading(false)
        toast.error(describeFirestoreError(err, "Couldn't load suppliers"))
      },
    )
  }, [cat])

  const openAdd = () => {
    setEditing(null)
    setForm(emptyForm)
    setModalOpen(true)
  }

  const openEdit = (s: Supplier) => {
    setEditing(s)
    setForm({ name: s.name, contact: s.contact, address: s.address, notes: s.notes, code: s.code ?? '', type: s.type ?? '' })
    setModalOpen(true)
  }

  const handleSave = async () => {
    // Switches identifies a supplier by Code/Type — Name (and Contact/
    // Address/Notes) is optional there. Light identifies one by Name/Type
    // (the material it supplies) — no Code field exists for Light at all.
    if (cat === 'switches') {
      if (!form.code.trim() || !form.type.trim()) {
        toast.error('Code and Type are both required')
        return
      }
    } else if (!form.name.trim() || !form.type.trim()) {
      toast.error('Name and Type are both required')
      return
    }
    setSaving(true)
    try {
      // Code only ever applies to Switches — never write it onto a Light
      // supplier, even if the form state happens to carry a stale value.
      const { code, type, ...rest } = form
      const fields = cat === 'switches' ? { ...rest, code, type } : { ...rest, type }
      if (editing) {
        await updateDoc(doc(db, 'suppliers', editing.id), { ...fields, updatedAt: serverTimestamp() })
        toast.success('Supplier updated')
      } else {
        await addDoc(collection(db, 'suppliers'), {
          category: cat, ...fields,
          createdBy: user?.id ?? '', createdByName: user?.name ?? '',
          createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
        })
        toast.success('Supplier added')
      }
      setModalOpen(false)
    } catch (err) {
      toast.error(describeFirestoreError(err, 'Failed to save supplier'))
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
                <div className="flex items-center gap-2 min-w-0">
                  {/* Name is optional for Switches (Code/Type are what's required) — a
                      blank name would otherwise render as an empty heading, so the code
                      itself becomes the heading text instead of a small side badge. */}
                  <h3 className="text-sm font-semibold text-gray-100 truncate">{s.name || s.code || 'Untitled'}</h3>
                  {s.code && s.name && (
                    <span className="shrink-0 text-[10px] font-mono px-1.5 py-0.5 rounded bg-gray-800 text-gray-400">{s.code}</span>
                  )}
                </div>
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
                {s.type && <div className="text-gray-300">Type: {s.type}</div>}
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
          <Input label={cat === 'switches' ? 'Supplier Name' : 'Supplier Name *'} placeholder="e.g. Shree Electricals"
            value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
          {cat === 'switches' ? (
            <div className="grid grid-cols-2 gap-3">
              <Input label="Code *" placeholder="e.g. YI01"
                value={form.code} onChange={e => setForm(f => ({ ...f, code: e.target.value }))} />
              <Input label="Type *" placeholder="e.g. Zigbee"
                value={form.type} onChange={e => setForm(f => ({ ...f, type: e.target.value }))} />
            </div>
          ) : (
            <Input label="Type *" placeholder="e.g. Cob light"
              value={form.type} onChange={e => setForm(f => ({ ...f, type: e.target.value }))} />
          )}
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
