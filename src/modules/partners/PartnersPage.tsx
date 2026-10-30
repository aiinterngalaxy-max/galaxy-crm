import { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Plus, Search, X, Building2, Phone, MessageSquare, TrendingUp,
  Users, Star, Trash2,
} from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { Input } from '../../components/ui/Input'
import { Select } from '../../components/ui/Select'
import { Modal } from '../../components/ui/Modal'
import { Badge } from '../../components/ui/Badge'
import { Card, StatCard } from '../../components/ui/Card'
import { EmptyState } from '../../components/ui/EmptyState'
import { useAuth } from '../../contexts/AuthContext'
import { db, collection, onSnapshot, addDoc, serverTimestamp, orderBy, query, limit } from '../../lib/firebase'
import { trashItem } from '../../lib/trash'
import { Timestamp } from 'firebase/firestore'
import { formatCurrencyShort, formatDate, formatRelative, canAccess } from '../../lib/utils'
import type { Partner, PartnerType, Lead } from '../../types'
import toast from 'react-hot-toast'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Textarea } from '../../components/ui/Textarea'

const PARTNER_TYPE_LABELS: Record<PartnerType, string> = {
  architect: 'Architect',
  interior_designer: 'Interior Designer',
  builder: 'Builder',
  consultant: 'Consultant',
  dealer: 'Dealer',
  other: 'Other',
}

const PARTNER_TYPE_COLORS: Record<PartnerType, { color: string; bg: string }> = {
  architect:         { color: 'text-blue-400',   bg: 'bg-blue-900/30' },
  interior_designer: { color: 'text-violet-400', bg: 'bg-violet-900/30' },
  builder:           { color: 'text-orange-400', bg: 'bg-orange-900/30' },
  consultant:        { color: 'text-cyan-400',   bg: 'bg-cyan-900/30' },
  dealer:            { color: 'text-green-400',  bg: 'bg-green-900/30' },
  other:             { color: 'text-gray-400',   bg: 'bg-gray-800' },
}

const schema = z.object({
  name: z.string().min(2, 'Name required'),
  firmName: z.string().optional(),
  type: z.enum(['architect', 'interior_designer', 'builder', 'consultant', 'dealer', 'other']),
  phone: z.string().min(10, 'Valid phone required'),
  email: z.string().email('Invalid email').optional().or(z.literal('')),
  whatsapp: z.string().optional(),
  city: z.string().optional(),
  gstNo: z.string().optional(),
  notes: z.string().optional(),
  dateAdded: z.string().min(1, 'Date is required'),
})
type FormData = z.infer<typeof schema>

const TYPE_OPTIONS = [
  { value: 'architect', label: 'Architect' },
  { value: 'interior_designer', label: 'Interior Designer' },
  { value: 'builder', label: 'Builder' },
  { value: 'consultant', label: 'Consultant' },
  { value: 'dealer', label: 'Dealer' },
  { value: 'other', label: 'Other' },
]

// Keep only the digits so "+91 98202-62649" and "9820262649" compare equal.
const digitsOnly = (s?: string | null) => (s || '').replace(/\D/g, '')

// Phone search: the typed digits are matched against the phone and WhatsApp
// numbers. A leading "91" country code is also tried without the prefix, so
// "+91 98202" finds a number saved as "98202 62649".
const phoneMatches = (partner: Partner, search: string) => {
  const typed = digitsOnly(search)
  if (!typed) return false
  const variants = [typed, typed.startsWith('91') && typed.length > 2 ? typed.slice(2) : '']
    .filter(Boolean)
  const numbers = [digitsOnly(partner.phone), digitsOnly(partner.whatsapp)]
  return variants.some(v => numbers.some(n => n.includes(v)))
}

export function PartnersPage() {
  const { role, user, isAdmin } = useAuth()
  const navigate = useNavigate()
  const [partners, setPartners] = useState<Partner[]>([])
  const [leads, setLeads] = useState<Lead[]>([])
  const [search, setSearch] = useState('')
  const [filterType, setFilterType] = useState('')
  const [showForm, setShowForm] = useState(false)
  const [saving, setSaving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  async function handleDelete(id: string, e: React.MouseEvent) {
    e.stopPropagation()
    if (confirmDelete === id) {
      await trashItem('partners', id, user?.id ?? '', user?.name ?? 'Unknown')
      setConfirmDelete(null)
    } else {
      setConfirmDelete(id)
    }
  }

  const { register, handleSubmit, formState: { errors }, reset } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: { type: 'interior_designer' },
  })

  useEffect(() => {
    const unsub = onSnapshot(
      query(collection(db, 'partners'), orderBy('createdAt', 'desc'), limit(100)),
      snap => setPartners(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Partner))
    )
    return unsub
  }, [])

  useEffect(() => {
    const unsub = onSnapshot(
      query(collection(db, 'leads'), orderBy('createdAt', 'desc'), limit(100)),
      snap => setLeads(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Lead))
    )
    return unsub
  }, [])

  const canWrite = role && canAccess(role, 'leads')

  const onSubmit = async (data: FormData) => {
    setSaving(true)
    try {
      await addDoc(collection(db, 'partners'), {
        ...data,
        firmName: data.firmName || null,
        email: data.email || null,
        whatsapp: data.whatsapp || null,
        city: data.city || null,
        gstNo: data.gstNo ? data.gstNo.toUpperCase() : null,
        notes: data.notes || null,
        status: 'active',
        totalLeads: 0,
        totalRevenue: 0,
        createdBy: user?.id,
        createdAt: Timestamp.fromDate(new Date(data.dateAdded)),
        updatedAt: serverTimestamp(),
      })
      toast.success('Partner added!')
      reset()
      setShowForm(false)
    } catch {
      toast.error('Failed to add partner')
    } finally {
      setSaving(false)
    }
  }

  // Compute per-partner lead stats from leads collection
  const getPartnerStats = (partnerId: string) => {
    const partnerLeads = leads.filter(l => l.partnerId === partnerId)
    const won = partnerLeads.filter(l => l.status === 'won').length
    const total = partnerLeads.length
    const revenue = partnerLeads
      .filter(l => l.status === 'won')
      .reduce((sum, l) => sum + (l.estimatedBudget || 0), 0)
    const pipeline = partnerLeads
      .filter(l => !['won', 'lost'].includes(l.status))
      .reduce((sum, l) => sum + (l.estimatedBudget || 0), 0)
    return { total, won, revenue, pipeline }
  }

  const filtered = partners.filter(p => {
    const q = search.toLowerCase()
    const matchSearch = !q
      || p.name.toLowerCase().includes(q)
      || (p.firmName || '').toLowerCase().includes(q)
      || (p.city || '').toLowerCase().includes(q)
      || phoneMatches(p, search)
    const matchType = !filterType || p.type === filterType
    return matchSearch && matchType
  })

  // Overall stats
  const totalPartners = partners.length
  const activePartners = partners.filter(p => p.status === 'active').length
  const totalB2BLeads = leads.filter(l => l.businessType === 'b2b').length
  const totalB2BWon = leads.filter(l => l.businessType === 'b2b' && l.status === 'won').length

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="page-title">B2B Partners</h1>
          <p className="text-sm text-gray-500 mt-0.5">Architects, interior designers & builders who refer projects</p>
        </div>
        {canWrite && (
          <Button data-tour="add-btn" icon={<Plus className="w-4 h-4" />} onClick={() => setShowForm(true)}>Add Partner</Button>
        )}
      </div>

      {/* Stats */}
      <div data-tour="stat-cards" className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard label="Total Partners" value={totalPartners} icon={<Building2 className="w-5 h-5 text-violet-400" />} iconBg="bg-violet-500/20" />
        <StatCard label="Active Partners" value={activePartners} icon={<Star className="w-5 h-5 text-gold-400" />} iconBg="bg-gold-500/20" />
        <StatCard label="B2B Leads" value={totalB2BLeads} icon={<Users className="w-5 h-5 text-blue-400" />} iconBg="bg-blue-500/20" />
        <StatCard label="B2B Converted" value={totalB2BWon} icon={<TrendingUp className="w-5 h-5 text-green-400" />} iconBg="bg-green-500/20"
          subValue={totalB2BLeads > 0 ? `${Math.round((totalB2BWon / totalB2BLeads) * 100)}% conversion` : undefined}
        />
      </div>

      {/* Toolbar — same look as the Leads page */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative">
          <Search className="w-4 h-4 text-gray-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search name, firm, city, phone…"
            className="bg-gray-800 border border-gray-700 text-sm text-gray-300 rounded-lg pl-9 pr-8 py-2 w-72 focus:outline-none focus:border-indigo-500"
          />
          {search && (
            <button
              onClick={() => setSearch('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-500 hover:text-gray-300"
              title="Clear search"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <select
          value={filterType}
          onChange={e => setFilterType(e.target.value)}
          className="bg-gray-800 border border-gray-700 text-sm text-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:border-indigo-500 cursor-pointer"
        >
          <option value="">All Types</option>
          {TYPE_OPTIONS.map(t => (
            <option key={t.value} value={t.value}>{t.label}</option>
          ))}
        </select>

        <span className="ml-auto flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium bg-green-900/30 text-green-400">
          {filtered.length} {filtered.length === 1 ? 'partner' : 'partners'}
        </span>
      </div>

      {/* Partners list */}
      {filtered.length === 0 ? (
        <EmptyState
          icon={<Building2 className="w-6 h-6" />}
          title={partners.length === 0 ? 'No partners yet' : 'No partners found'}
          description={partners.length === 0
            ? 'Add architects, interior designers, and builders who refer projects to you'
            : 'Try a different name, city or phone number.'}
          action={canWrite && partners.length === 0 ? { label: 'Add First Partner', onClick: () => setShowForm(true) } : undefined}
        />
      ) : (
        <Card padding="none">
          <div className="overflow-auto table-scroll max-h-[calc(100vh-22rem)] min-h-[20rem]">
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-10" style={{ background: 'var(--app-bg)' }}>
                <tr className="border-b border-gray-800">
                  {['Name', 'Phone', 'Type', 'City', 'Status', 'Leads', 'Won', 'Revenue', 'Date Added', 'Last Updated', ''].map(h => (
                    <th key={h} className="text-left text-xs font-medium text-gray-500 uppercase tracking-wider px-4 py-3">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800">
                {filtered.map((partner, idx) => {
                  const stats = getPartnerStats(partner.id)
                  const typeStyle = PARTNER_TYPE_COLORS[partner.type]
                  const isActive = partner.status === 'active'

                  return (
                    <tr
                      key={partner.id}
                      data-tour={idx === 0 ? 'partner-card' : undefined}
                      onClick={() => navigate(`/partners/${partner.id}`)}
                      className="hover:bg-gray-800/50 cursor-pointer transition-colors"
                    >
                      <td className="px-4 py-3">
                        <div className="font-medium text-gray-200">{partner.firmName || partner.name}</div>
                        {partner.firmName && <div className="text-xs text-gray-500 truncate max-w-48">{partner.name}</div>}
                      </td>
                      <td className="px-4 py-3 text-gray-400">{partner.phone}</td>
                      <td className="px-4 py-3">
                        <Badge color={typeStyle.color} bg={typeStyle.bg}>{PARTNER_TYPE_LABELS[partner.type]}</Badge>
                      </td>
                      <td className="px-4 py-3 text-gray-400">{partner.city || '—'}</td>
                      <td className="px-4 py-3">
                        <Badge color={isActive ? 'text-green-400' : 'text-gray-400'} bg={isActive ? 'bg-green-900/30' : 'bg-gray-800'}>
                          {isActive ? 'Active' : 'Inactive'}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 font-bold text-gray-200">{stats.total}</td>
                      <td className="px-4 py-3 font-bold text-green-400">{stats.won}</td>
                      <td className="px-4 py-3">
                        <div className="font-bold text-gold-400">{stats.revenue > 0 ? formatCurrencyShort(stats.revenue) : '—'}</div>
                        {stats.pipeline > 0 && (
                          <div className="text-xs text-gray-500">{formatCurrencyShort(stats.pipeline)} in pipeline</div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-gray-500 text-xs">{formatDate(partner.createdAt)}</td>
                      <td className="px-4 py-3 text-gray-600 text-xs">{formatRelative(partner.updatedAt)}</td>
                      <td className="px-4 py-3 text-right">
                        <div className="flex items-center gap-2 justify-end">
                          <a href={`tel:${partner.phone}`} onClick={e => e.stopPropagation()}
                            className="text-gray-600 hover:text-gray-300 p-1" title={`Call ${partner.phone}`}>
                            <Phone className="w-3.5 h-3.5" />
                          </a>
                          <a href={`https://wa.me/91${digitsOnly(partner.phone)}`}
                            target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}
                            className="text-gray-600 hover:text-green-400 p-1" title="WhatsApp">
                            <MessageSquare className="w-3.5 h-3.5" />
                          </a>
                          {isAdmin && (
                            confirmDelete === partner.id ? (
                              <button onClick={e => handleDelete(partner.id, e)}
                                className="text-xs px-2 py-1 rounded bg-red-600 text-white hover:bg-red-700">
                                Confirm?
                              </button>
                            ) : (
                              <button onClick={e => handleDelete(partner.id, e)}
                                className="p-1 text-gray-700 hover:text-red-400 transition-colors">
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Add partner modal */}
      <Modal
        open={showForm}
        onClose={() => { setShowForm(false); reset() }}
        title="Add B2B Partner"
        description="Add an architect, interior designer, or builder who refers projects to you"
        size="md"
      >
        <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input label="Contact Name *" placeholder="Rajesh Kumar" error={errors.name?.message} {...register('name')} />
            <Input label="Firm / Company Name" placeholder="Rajesh Interiors" {...register('firmName')} />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Select label="Partner Type *" options={TYPE_OPTIONS} error={errors.type?.message} {...register('type')} />
            <Input label="City" placeholder="Mumbai" {...register('city')} />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Input label="Phone *" placeholder="9876543210" error={errors.phone?.message} {...register('phone')} />
            <Input label="WhatsApp" placeholder="9876543210" {...register('whatsapp')} />
          </div>

          <Input label="Email" placeholder="rajesh@example.com" type="email" error={errors.email?.message} {...register('email')} />

          <Input
            label="GST Number"
            placeholder="22AAAAA0000A1Z5"
            error={errors.gstNo?.message}
            {...register('gstNo', { setValueAs: v => v?.toUpperCase() })}
            style={{ textTransform: 'uppercase' }}
          />

          <Input
            label="Date Added *"
            type="date"
            error={errors.dateAdded?.message}
            {...register('dateAdded')}
          />

          <Textarea label="Notes" placeholder="Any notes about this partner…" rows={2} {...register('notes')} />

          <div className="flex justify-end gap-3 pt-2">
            <Button type="button" variant="secondary" onClick={() => { setShowForm(false); reset() }}>Cancel</Button>
            <Button type="submit" loading={saving}>Add Partner</Button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
