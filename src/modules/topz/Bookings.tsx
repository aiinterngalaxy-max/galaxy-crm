import { useState, useEffect, useCallback } from 'react'
import { Trash2, CalendarCheck, Loader2, Banknote, X, ChevronDown, ChevronUp, Plus } from 'lucide-react'
import { getBookings, saveBooking, deleteBooking, TOPZ_TEAM, type Booking } from './data/storage'
import toast from 'react-hot-toast'

// Where the lead came from — repurposes the "Taken By" field/column for
// bookings specifically (Quotations' own staff-name "Taken By" concept,
// TOPZ_TEAM, is unrelated and untouched — that one signs quotes with a
// business alias, this one just records the lead source).
const BOOKING_SOURCES = ['INDIAMART', 'MAAM REF', 'OLD CLIENT', 'OFFICE STAFF'] as const

const STATUS_CONFIG: Record<Booking['status'], { label: string; color: string; bg: string }> = {
  confirmed:   { label: 'Confirmed',   color: '#60a5fa', bg: 'rgba(96,165,250,0.12)'  },
  in_progress: { label: 'In Progress', color: '#fbbf24', bg: 'rgba(251,191,36,0.12)'  },
  completed:   { label: 'Completed',   color: '#34d399', bg: 'rgba(52,211,153,0.12)'  },
  cancelled:   { label: 'Cancelled',   color: '#f87171', bg: 'rgba(248,113,113,0.12)' },
}

const fmt = (n: number) => `₹${n.toLocaleString('en-IN')}`
const fmtPL = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}₹${Math.abs(n).toLocaleString('en-IN')}`
const plColor = (n: number) => n > 0 ? '#34d399' : n < 0 ? '#f87171' : 'var(--text-muted)'
const fmtDate = (iso: string) => iso ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'
const monthKey = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` }
const monthLabel = (key: string) => { const [y, m] = key.split('-'); return new Date(+y, +m - 1).toLocaleString('en-IN', { month: 'long', year: 'numeric' }) }

const hasDate = (iso: string) => !!iso && !isNaN(new Date(iso).getTime())

/** Groups by trip (pickup) date, oldest month first — matches how the source ledger reads. */
function groupByMonth<T extends { pickupDate: string }>(items: T[]): { key: string; label: string; items: T[] }[] {
  const dated = items.filter(i => hasDate(i.pickupDate))
  const undated = items.filter(i => !hasDate(i.pickupDate))
  const sorted = [...dated].sort((a, b) => a.pickupDate.localeCompare(b.pickupDate))
  const map = new Map<string, T[]>()
  for (const item of sorted) {
    const k = monthKey(item.pickupDate)
    if (!map.has(k)) map.set(k, [])
    map.get(k)!.push(item)
  }
  const groups = Array.from(map.entries()).map(([key, items]) => ({ key, label: monthLabel(key), items }))
  if (undated.length) groups.push({ key: 'undated', label: 'No Pickup Date', items: undated })
  return groups
}

const EMPTY_NEW_BOOKING = {
  bookingDoneDate: '', clientName: '', clientPhone: '', supplier: '', takenBy: '' as string, doneBy: '' as string, vehicleName: '',
  pickupDate: '', dropDate: '', pickupLocation: '', dropLocation: '',
  totalAmount: '', advancePaid: '', tripType: 'outstation' as Booking['tripType'], notes: '',
}

export function Bookings() {
  const [addOpen, setAddOpen] = useState(false)
  const [newSource, setNewSource] = useState('')
  const [newDoneBy, setNewDoneBy] = useState('')
  const [saving, setSaving] = useState(false)
  const [newB, setNewB] = useState(EMPTY_NEW_BOOKING)
  const [bookings, setBookings] = useState<Booking[]>([])
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<'all' | Booking['status']>('all')
  const [takenByFilter, setTakenByFilter] = useState<string>('all')
  const [monthFilter, setMonthFilter] = useState<'all' | string>('all')
  const [paymentModal, setPaymentModal] = useState<{ booking: Booking; amount: string } | null>(null)
  const [commissionModal, setCommissionModal] = useState<{ booking: Booking; value: string } | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    try { setBookings(await getBookings()) }
    catch { toast.error('Failed to load bookings') }
    finally { setLoading(false) }
  }, [])

  useEffect(() => { refresh() }, [refresh])

  async function handleStatus(id: string, status: Booking['status']) {
    const b = bookings.find(x => x.id === id)
    if (!b) return
    try { await saveBooking({ ...b, status }); refresh() }
    catch { toast.error('Failed to update') }
  }

  async function handleTakenBy(id: string, takenBy: string) {
    const b = bookings.find(x => x.id === id)
    if (!b) return
    setBookings(prev => prev.map(x => x.id === id ? { ...x, takenBy } : x))
    try { await saveBooking({ ...b, takenBy }) }
    catch { toast.error('Failed to update'); refresh() }
  }

  async function handleDoneBy(id: string, doneBy: string) {
    const b = bookings.find(x => x.id === id)
    if (!b) return
    setBookings(prev => prev.map(x => x.id === id ? { ...x, doneBy } : x))
    try { await saveBooking({ ...b, doneBy }) }
    catch { toast.error('Failed to update'); refresh() }
  }

  async function handleAddBooking() {
    if (!newB.clientName.trim()) { toast.error('Enter client name'); return }
    const total = parseInt(newB.totalAmount) || 0
    const advance = parseInt(newB.advancePaid) || 0
    if (advance > total) { toast.error('Advance cannot exceed total amount'); return }
    if (newB.doneBy === '__new__' && !newDoneBy.trim()) { toast.error('Enter the name of who did the booking'); return }
    if (newB.takenBy === '__new__' && !newSource.trim()) { toast.error('Enter the new source name'); return }
    setSaving(true)
    try {
      await saveBooking({
        id: Math.random().toString(36).slice(2, 10),
        createdAt: new Date().toISOString(),
        quoteNo: '',
        clientName: newB.clientName.trim(),
        clientPhone: newB.clientPhone.trim(),
        vehicleName: newB.vehicleName.trim(),
        pickupDate: newB.pickupDate,
        dropDate: newB.dropDate,
        pickupLocation: newB.pickupLocation.trim(),
        dropLocation: newB.dropLocation.trim(),
        totalAmount: total,
        advancePaid: advance,
        status: 'confirmed',
        notes: newB.notes.trim(),
        bookingDoneDate: newB.bookingDoneDate,
        tripType: newB.tripType,
        supplier: newB.supplier.trim(),
        commission: 0,
        takenBy: newB.takenBy === '__new__' ? newSource.trim().toUpperCase() : newB.takenBy,
        doneBy: newB.doneBy === '__new__' ? newDoneBy.trim() : newB.doneBy,
      })
      toast.success('Booking added')
      setAddOpen(false); setNewB(EMPTY_NEW_BOOKING); setNewSource(''); setNewDoneBy(''); refresh()
    } catch { toast.error('Failed to add booking') }
    finally { setSaving(false) }
  }

  async function handleDelete(id: string) {
    try { await deleteBooking(id); refresh(); toast.success('Booking deleted') }
    catch { toast.error('Failed to delete') }
  }

  async function handleRecordPayment() {
    if (!paymentModal) return
    const amount = parseInt(paymentModal.amount)
    if (!amount || amount <= 0) { toast.error('Enter a valid amount'); return }
    const b = paymentModal.booking
    const newPaid = b.advancePaid + amount
    if (newPaid > b.totalAmount) { toast.error('Payment exceeds total amount'); return }
    try {
      await saveBooking({ ...b, advancePaid: newPaid })
      setPaymentModal(null); refresh()
      toast.success(`₹${amount.toLocaleString('en-IN')} recorded`)
    } catch { toast.error('Failed to record payment') }
  }

  async function handleSaveCommission() {
    if (!commissionModal) return
    const value = parseInt(commissionModal.value, 10)
    if (isNaN(value)) { toast.error('Enter a valid number'); return }
    const b = commissionModal.booking
    try {
      await saveBooking({ ...b, commission: value })
      setCommissionModal(null); refresh()
      toast.success(value >= 0 ? `Profit of ₹${value.toLocaleString('en-IN')} recorded` : `Loss of ₹${Math.abs(value).toLocaleString('en-IN')} recorded`)
    } catch { toast.error('Failed to update') }
  }

  const filtered = bookings
    .filter(b => filter === 'all' || b.status === filter)
    .filter(b => takenByFilter === 'all' || b.takenBy === takenByFilter)
    .filter(b => monthFilter === 'all' || (hasDate(b.pickupDate) && monthKey(b.pickupDate) === monthFilter))
  const groups = groupByMonth(filtered)
  // Team members plus any custom names already used as "booking done by"
  const allDoneBy: string[] = [
    ...TOPZ_TEAM,
    ...Array.from(new Set(bookings.map(b => b.doneBy).filter((t): t is string => !!t && !(TOPZ_TEAM as readonly string[]).includes(t)))).sort(),
  ]

  // Built-in sources plus any custom names already used on bookings
  const allSources: string[] = [
    ...BOOKING_SOURCES,
    ...Array.from(new Set(bookings.map(b => b.takenBy).filter((t): t is string => !!t && !(BOOKING_SOURCES as readonly string[]).includes(t)))).sort(),
  ]
  const monthOptions = Array.from(
    new Set(bookings.filter(b => hasDate(b.pickupDate)).map(b => monthKey(b.pickupDate))),
  ).sort()
  const counts = (Object.keys(STATUS_CONFIG) as Booking['status'][]).reduce(
    (a, k) => ({ ...a, [k]: bookings.filter(b => b.status === k).length }), {} as Record<string, number>
  )
  const totalPending = bookings.reduce((s, b) => s + Math.max(0, b.totalAmount - b.advancePaid), 0)
  const totalCommission = bookings.reduce((s, b) => s + (b.commission || 0), 0)

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold" style={{ color: 'var(--text-base)' }}>Bookings</h1>
          <p className="text-sm mt-0.5" style={{ color: 'var(--text-muted)' }}>
            {bookings.length} booking{bookings.length !== 1 ? 's' : ''} · Add manually or convert a quotation
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button onClick={() => setAddOpen(true)}
            className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold"
            style={{ background: 'linear-gradient(135deg,#f0c040,#c8960a)', color: '#1a1a2e' }}>
            <Plus className="w-4 h-4" /> Add New Booking
          </button>
          {totalPending > 0 && (
            <div className="px-4 py-2 rounded-xl text-sm font-semibold"
              style={{ background: 'rgba(248,113,113,0.1)', border: '1px solid rgba(248,113,113,0.3)', color: '#f87171' }}>
              Total Pending: {fmt(totalPending)}
            </div>
          )}
          {bookings.length > 0 && (
            <div className="px-4 py-2 rounded-xl text-sm font-semibold"
              style={{ background: totalCommission >= 0 ? 'rgba(52,211,153,0.1)' : 'rgba(248,113,113,0.1)', border: `1px solid ${totalCommission >= 0 ? 'rgba(52,211,153,0.3)' : 'rgba(248,113,113,0.3)'}`, color: plColor(totalCommission) }}>
              Total P&L: {fmtPL(totalCommission)}
            </div>
          )}
        </div>
      </div>

      {/* Status cards */}
      <div className="grid grid-cols-4 gap-3">
        {(Object.entries(STATUS_CONFIG) as [Booking['status'], typeof STATUS_CONFIG[Booking['status']]][]).map(([status, cfg]) => (
          <button key={status} onClick={() => setFilter(filter === status ? 'all' : status)}
            className="rounded-xl p-3 text-center transition-all hover:scale-[1.02]"
            style={{ background: cfg.bg, border: `1.5px solid ${filter === status ? cfg.color : cfg.color + '30'}` }}>
            <p className="text-lg font-bold" style={{ color: cfg.color }}>{counts[status] ?? 0}</p>
            <p className="text-xs mt-0.5" style={{ color: cfg.color }}>{cfg.label}</p>
          </button>
        ))}
      </div>

      {/* Month filter */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>Month:</span>
        <select
          value={monthFilter}
          onChange={e => setMonthFilter(e.target.value)}
          className="px-3 py-1.5 rounded-lg text-xs font-semibold border"
          style={{ background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--text-base)' }}
        >
          <option value="all">All Months</option>
          {monthOptions.map(key => (
            <option key={key} value={key}>{monthLabel(key)}</option>
          ))}
        </select>
      </div>

      {/* Source filter */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>Source:</span>
        {['all', ...allSources].map(name => (
          <button key={name} onClick={() => setTakenByFilter(name)}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all"
            style={takenByFilter === name
              ? { background: 'rgba(240,192,64,0.15)', borderColor: 'rgba(240,192,64,0.4)', color: '#f0c040' }
              : { background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--text-muted)' }}>
            {name === 'all' ? 'All' : name}
          </button>
        ))}
      </div>

      {/* Add new booking modal */}
      {addOpen && (() => {
        const inputCls = 'w-full rounded-xl border px-3 py-2 text-sm focus:outline-none'
        const inputStyle = { background: 'var(--input-bg)', borderColor: 'var(--glass-border)', color: 'var(--text-base)' }
        const lbl = (t: string) => <label className="block text-xs font-medium mb-1" style={{ color: 'var(--text-muted)' }}>{t}</label>
        const set = (k: keyof typeof EMPTY_NEW_BOOKING) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
          setNewB(p => ({ ...p, [k]: e.target.value }))
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
            <div className="glass-card rounded-2xl p-6 w-full max-w-lg space-y-4 max-h-[90vh] overflow-y-auto" style={{ border: '1px solid rgba(240,192,64,0.3)' }}>
              <div className="flex items-center justify-between">
                <h3 className="font-bold text-sm" style={{ color: 'var(--text-base)' }}>Add New Booking</h3>
                <button onClick={() => setAddOpen(false)}><X className="w-4 h-4 text-gray-500" /></button>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2">{lbl('Booking Done')}<input type="date" value={newB.bookingDoneDate} onChange={set('bookingDoneDate')} className={inputCls} style={{ ...inputStyle, color: '#ffffff', colorScheme: 'dark' }} /></div>
                <div>{lbl('Client Name *')}<input autoFocus value={newB.clientName} onChange={set('clientName')} className={inputCls} style={inputStyle} /></div>
                <div>{lbl('Phone')}<input value={newB.clientPhone} onChange={set('clientPhone')} className={inputCls} style={inputStyle} /></div>
                <div>{lbl('Vehicle')}<input value={newB.vehicleName} onChange={set('vehicleName')} placeholder="e.g. 13 Seater AC TT" className={inputCls} style={inputStyle} /></div>
                <div>{lbl('Supplier')}<input value={newB.supplier} onChange={set('supplier')} className={inputCls} style={inputStyle} /></div>
                <div>{lbl('Pickup Location')}<input value={newB.pickupLocation} onChange={set('pickupLocation')} className={inputCls} style={inputStyle} /></div>
                <div>{lbl('Drop Location')}<input value={newB.dropLocation} onChange={set('dropLocation')} className={inputCls} style={inputStyle} /></div>
                <div>{lbl('Pickup Date')}<input type="date" value={newB.pickupDate} onChange={set('pickupDate')} className={inputCls} style={inputStyle} /></div>
                <div>{lbl('Return Date')}<input type="date" value={newB.dropDate} onChange={set('dropDate')} className={inputCls} style={inputStyle} /></div>
                <div>{lbl('Total Amount (₹)')}<input type="number" min={0} value={newB.totalAmount} onChange={set('totalAmount')} className={inputCls} style={inputStyle} /></div>
                <div>{lbl('Advance Paid (₹)')}<input type="number" min={0} value={newB.advancePaid} onChange={set('advancePaid')} className={inputCls} style={inputStyle} /></div>
                <div>{lbl('Source')}
                  <select value={newB.takenBy} onChange={set('takenBy')} className={inputCls} style={inputStyle}>
                    <option value="">—</option>
                    {allSources.map(s => <option key={s} value={s}>{s}</option>)}
                    <option value="__new__">+ Add new source…</option>
                  </select>
                  {newB.takenBy === '__new__' && (
                    <input value={newSource} onChange={e => setNewSource(e.target.value)} placeholder="Type new source name"
                      className={inputCls + ' mt-2'} style={inputStyle} />
                  )}
                </div>
                <div>{lbl('Booking Done By')}
                  <select value={newB.doneBy} onChange={set('doneBy')} className={inputCls} style={inputStyle}>
                    <option value="">—</option>
                    {allDoneBy.map(s => <option key={s} value={s}>{s}</option>)}
                    <option value="__new__">+ Add new name…</option>
                  </select>
                  {newB.doneBy === '__new__' && (
                    <input value={newDoneBy} onChange={e => setNewDoneBy(e.target.value)} placeholder="Type name"
                      className={inputCls + ' mt-2'} style={inputStyle} />
                  )}
                </div>
                <div>{lbl('Trip Type')}
                  <select value={newB.tripType} onChange={set('tripType')} className={inputCls} style={inputStyle}>
                    <option value="outstation">Outstation</option>
                    <option value="local">Local</option>
                  </select>
                </div>
              </div>
              <div>{lbl('Notes')}<textarea rows={2} value={newB.notes} onChange={set('notes')} className={inputCls} style={inputStyle} /></div>
              <div className="flex gap-2">
                <button onClick={handleAddBooking} disabled={saving}
                  className="flex-1 py-2 rounded-xl text-sm font-semibold disabled:opacity-60"
                  style={{ background: 'linear-gradient(135deg,#f0c040,#c8960a)', color: '#1a1a2e' }}>
                  {saving ? 'Saving…' : 'Add Booking'}
                </button>
                <button onClick={() => setAddOpen(false)}
                  className="px-4 py-2 rounded-xl text-sm border"
                  style={{ borderColor: 'var(--glass-border)', color: 'var(--text-muted)' }}>
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )
      })()}

      {/* Payment modal */}
      {paymentModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
          <div className="glass-card rounded-2xl p-6 w-full max-w-sm space-y-4" style={{ border: '1px solid rgba(240,192,64,0.3)' }}>
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm" style={{ color: 'var(--text-base)' }}>Record Payment</h3>
              <button onClick={() => setPaymentModal(null)}><X className="w-4 h-4 text-gray-500" /></button>
            </div>
            <div className="space-y-1">
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{paymentModal.booking.clientName} · {paymentModal.booking.vehicleName}</p>
              <div className="flex justify-between text-xs mt-2">
                <span style={{ color: 'var(--text-muted)' }}>Total</span>
                <span className="font-semibold" style={{ color: '#f0c040' }}>{fmt(paymentModal.booking.totalAmount)}</span>
              </div>
              <div className="flex justify-between text-xs">
                <span style={{ color: 'var(--text-muted)' }}>Already Paid</span>
                <span className="font-semibold" style={{ color: '#34d399' }}>{fmt(paymentModal.booking.advancePaid)}</span>
              </div>
              <div className="flex justify-between text-xs">
                <span style={{ color: 'var(--text-muted)' }}>Pending</span>
                <span className="font-semibold text-red-400">{fmt(paymentModal.booking.totalAmount - paymentModal.booking.advancePaid)}</span>
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium mb-1.5" style={{ color: 'var(--text-muted)' }}>Payment Amount (₹)</label>
              <input
                type="number" autoFocus
                value={paymentModal.amount}
                onChange={e => setPaymentModal(p => p ? { ...p, amount: e.target.value } : null)}
                onKeyDown={e => e.key === 'Enter' && handleRecordPayment()}
                placeholder="Enter amount received"
                className="w-full rounded-xl border px-3 py-2 text-sm focus:outline-none"
                style={{ background: 'var(--input-bg)', borderColor: 'rgba(240,192,64,0.4)', color: 'var(--text-base)' }}
              />
            </div>
            <div className="flex gap-2">
              <button onClick={handleRecordPayment}
                className="flex-1 py-2 rounded-xl text-sm font-semibold"
                style={{ background: 'linear-gradient(135deg,#f0c040,#c8960a)', color: '#1a1a2e' }}>
                Confirm Payment
              </button>
              <button onClick={() => setPaymentModal(null)}
                className="px-4 py-2 rounded-xl text-sm border"
                style={{ borderColor: 'var(--glass-border)', color: 'var(--text-muted)' }}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Commission (profit/loss) modal */}
      {commissionModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
          <div className="glass-card rounded-2xl p-6 w-full max-w-sm space-y-4" style={{ border: '1px solid rgba(240,192,64,0.3)' }}>
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm" style={{ color: 'var(--text-base)' }}>Profit / Loss</h3>
              <button onClick={() => setCommissionModal(null)}><X className="w-4 h-4 text-gray-500" /></button>
            </div>
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {commissionModal.booking.clientName} · {commissionModal.booking.vehicleName}
            </p>
            <div>
              <label className="block text-xs font-medium mb-1.5" style={{ color: 'var(--text-muted)' }}>
                Amount (₹) — enter positive for profit, negative for loss
              </label>
              <input
                type="number" autoFocus
                value={commissionModal.value}
                onChange={e => setCommissionModal(m => m ? { ...m, value: e.target.value } : null)}
                onKeyDown={e => e.key === 'Enter' && handleSaveCommission()}
                placeholder="e.g. 10 for +₹10 profit, -10 for -₹10 loss"
                className="w-full rounded-xl border px-3 py-2 text-sm focus:outline-none"
                style={{ background: 'var(--input-bg)', borderColor: 'rgba(240,192,64,0.4)', color: 'var(--text-base)' }}
              />
            </div>
            <div className="flex gap-2">
              <button onClick={handleSaveCommission}
                className="flex-1 py-2 rounded-xl text-sm font-semibold"
                style={{ background: 'linear-gradient(135deg,#f0c040,#c8960a)', color: '#1a1a2e' }}>
                Save
              </button>
              <button onClick={() => setCommissionModal(null)}
                className="px-4 py-2 rounded-xl text-sm border"
                style={{ borderColor: 'var(--glass-border)', color: 'var(--text-muted)' }}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bookings list */}
      {loading ? (
        <div className="glass-card rounded-2xl p-12 flex items-center justify-center gap-3">
          <Loader2 className="w-5 h-5 animate-spin" style={{ color: '#f0c040' }} />
          <span className="text-sm" style={{ color: 'var(--text-muted)' }}>Loading bookings...</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="glass-card rounded-2xl p-12 text-center">
          <CalendarCheck className="w-10 h-10 mx-auto mb-3 opacity-30" style={{ color: 'var(--text-muted)' }} />
          <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
            {filter === 'all' ? 'No bookings yet. Click "Add New Booking" or convert a quotation.' : `No ${filter.replace('_', ' ')} bookings.`}
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {groups.map(group => {
            const monthRevenue = group.items.reduce((s, b) => s + b.totalAmount, 0)
            const monthAdvance = group.items.reduce((s, b) => s + b.advancePaid, 0)
            const monthDue = monthRevenue - monthAdvance
            const monthCommission = group.items.reduce((s, b) => s + (b.commission || 0), 0)
            const completed = group.items.filter(b => b.status === 'completed').length
            return (
              <div key={group.key}>
                <div className="flex items-center justify-between mb-3 px-1 flex-wrap gap-2">
                  <div className="flex items-center gap-3 flex-wrap">
                    <h2 className="font-bold text-sm" style={{ color: 'var(--text-base)' }}>{group.label}</h2>
                    <span className="text-xs px-2 py-0.5 rounded-full" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)', color: 'var(--text-muted)' }}>
                      {group.items.length} booking{group.items.length !== 1 ? 's' : ''}
                    </span>
                    {completed > 0 && (
                      <span className="text-xs px-2 py-0.5 rounded-full" style={{ background: 'rgba(52,211,153,0.1)', border: '1px solid rgba(52,211,153,0.2)', color: '#34d399' }}>
                        {completed} completed
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-4">
                    <div className="text-right">
                      <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Revenue</p>
                      <p className="text-sm font-bold" style={{ color: '#f0c040' }}>{fmt(monthRevenue)}</p>
                    </div>
                    {monthDue > 0 && (
                      <div className="text-right">
                        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Pending</p>
                        <p className="text-sm font-bold text-red-400">{fmt(monthDue)}</p>
                      </div>
                    )}
                    {monthCommission !== 0 && (
                      <div className="text-right">
                        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>P&L</p>
                        <p className="text-sm font-bold" style={{ color: plColor(monthCommission) }}>{fmtPL(monthCommission)}</p>
                      </div>
                    )}
                  </div>
                </div>

                <div className="glass-card rounded-2xl overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr style={{ background: 'var(--glass-bg)', borderBottom: '1px solid var(--glass-border)' }}>
                          {['Client', 'Supplier', 'Source', 'Done By', 'Vehicle', 'Pickup → Return', 'Route', 'Paid', 'Pending', 'P&L', 'Status', ''].map(h => (
                            <th key={h} className="text-left px-4 py-2.5 text-xs font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {group.items.map((b, i) => {
                          const sc = STATUS_CONFIG[b.status]
                          const balance = Math.max(0, b.totalAmount - b.advancePaid)
                          const isPaid = balance === 0
                          const isExpanded = expandedId === b.id
                          return (
                            <>
                              <tr key={b.id} style={{ background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.01)', borderBottom: '1px solid var(--glass-border)' }}>
                                <td className="px-4 py-3">
                                  <p className="font-medium whitespace-nowrap" style={{ color: 'var(--text-base)' }}>{b.clientName}</p>
                                  <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{b.clientPhone}</p>
                                  {b.quoteNo && <p className="text-xs font-mono" style={{ color: '#f0c04060' }}>{b.quoteNo}</p>}
                                </td>
                                <td className="px-4 py-3 whitespace-nowrap text-xs" style={{ color: 'var(--text-muted)' }}>{b.supplier || <span className="opacity-30">—</span>}</td>
                                <td className="px-4 py-3 whitespace-nowrap">
                                  <select value={b.takenBy || ''} onChange={e => {
                                      if (e.target.value !== '__new__') return handleTakenBy(b.id, e.target.value)
                                      const name = window.prompt('Type the source name')?.trim().toUpperCase()
                                      if (name) handleTakenBy(b.id, name)
                                    }}
                                    className="text-xs rounded-lg px-2 py-1.5 border focus:outline-none"
                                    style={{ background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: b.takenBy ? 'var(--text-base)' : 'var(--text-muted)' }}>
                                    <option value="">—</option>
                                    {allSources.map(name => <option key={name} value={name}>{name}</option>)}
                                    <option value="__new__">+ Add new source…</option>
                                  </select>
                                </td>
                                <td className="px-4 py-3 whitespace-nowrap">
                                  <select value={b.doneBy || ''} onChange={e => {
                                      if (e.target.value !== '__new__') return handleDoneBy(b.id, e.target.value)
                                      const name = window.prompt('Type the name')?.trim()
                                      if (name) handleDoneBy(b.id, name)
                                    }}
                                    className="text-xs rounded-lg px-2 py-1.5 border focus:outline-none"
                                    style={{ background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: b.doneBy ? 'var(--text-base)' : 'var(--text-muted)' }}>
                                    <option value="">—</option>
                                    {allDoneBy.map(name => <option key={name} value={name}>{name}</option>)}
                                    <option value="__new__">+ Add new name…</option>
                                  </select>
                                </td>
                                <td className="px-4 py-3 whitespace-nowrap text-xs" style={{ color: 'var(--text-base)' }}>{b.vehicleName}</td>
                                <td className="px-4 py-3 whitespace-nowrap text-xs" style={{ color: 'var(--text-muted)' }}>
                                  {fmtDate(b.pickupDate)}
                                  {b.dropDate && b.dropDate !== b.pickupDate ? (
                                    <><br /><span style={{ color: '#f0c04080' }}>↩ {fmtDate(b.dropDate)}</span></>
                                  ) : null}
                                </td>
                                <td className="px-4 py-3">
                                  <p className="text-xs whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>
                                    {b.pickupLocation}{b.dropLocation ? ` → ${b.dropLocation}` : ''}
                                  </p>
                                  <p className="text-xs capitalize" style={{ color: 'var(--text-muted)' }}>{b.tripType}</p>
                                </td>
                                <td className="px-4 py-3 whitespace-nowrap text-xs" style={{ color: '#34d399' }}>{fmt(b.advancePaid)}</td>
                                <td className="px-4 py-3 whitespace-nowrap">
                                  {isPaid ? (
                                    <span className="text-xs font-semibold" style={{ color: '#34d399' }}>Paid ✓</span>
                                  ) : (
                                    <span className="text-xs font-semibold text-red-400">{fmt(balance)}</span>
                                  )}
                                </td>
                                <td className="px-4 py-3 whitespace-nowrap">
                                  <button onClick={() => setCommissionModal({ booking: b, value: b.commission ? String(b.commission) : '' })}
                                    title="Set profit/loss"
                                    className="flex items-center gap-1 text-xs font-semibold hover:opacity-70 transition-opacity"
                                    style={{ color: plColor(b.commission || 0) }}>
                                    {b.commission ? fmtPL(b.commission) : <span style={{ color: 'var(--text-muted)' }}>Set</span>}
                                  </button>
                                </td>
                                <td className="px-4 py-3">
                                  <select value={b.status} onChange={e => handleStatus(b.id, e.target.value as Booking['status'])}
                                    className="text-xs rounded-lg px-2 py-1.5 border focus:outline-none font-semibold"
                                    style={{ background: sc.bg, borderColor: sc.color + '50', color: sc.color }}>
                                    {Object.entries(STATUS_CONFIG).map(([s, c]) => (
                                      <option key={s} value={s}>{c.label}</option>
                                    ))}
                                  </select>
                                </td>
                                <td className="px-4 py-3">
                                  <div className="flex items-center gap-1">
                                    {!isPaid && (
                                      <button onClick={() => setPaymentModal({ booking: b, amount: '' })}
                                        title="Record payment"
                                        className="p-1.5 rounded-lg transition-colors"
                                        style={{ color: '#f0c040' }}
                                        onMouseEnter={e => (e.currentTarget.style.background = 'rgba(240,192,64,0.15)')}
                                        onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}>
                                        <Banknote className="w-3.5 h-3.5" />
                                      </button>
                                    )}
                                    <button onClick={() => setExpandedId(isExpanded ? null : b.id)}
                                      title="Payment history"
                                      className="p-1.5 rounded-lg text-gray-500 hover:text-gray-300 transition-colors">
                                      {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                                    </button>
                                    <button onClick={() => handleDelete(b.id)}
                                      className="p-1.5 rounded-lg hover:bg-red-900/20 text-red-500 transition-colors">
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </td>
                              </tr>
                              {isExpanded && (
                                <tr key={b.id + '-exp'} style={{ borderBottom: '1px solid var(--glass-border)' }}>
                                  <td colSpan={13} className="px-6 py-3" style={{ background: 'rgba(240,192,64,0.03)' }}>
                                    <div className="flex items-center gap-8 text-xs flex-wrap">
                                      <div>
                                        <span style={{ color: 'var(--text-muted)' }}>Total Amount </span>
                                        <span className="font-bold" style={{ color: '#f0c040' }}>{fmt(b.totalAmount)}</span>
                                      </div>
                                      <div>
                                        <span style={{ color: 'var(--text-muted)' }}>Advance Paid </span>
                                        <span className="font-bold" style={{ color: '#34d399' }}>{fmt(b.advancePaid)}</span>
                                      </div>
                                      <div>
                                        <span style={{ color: 'var(--text-muted)' }}>Balance Due </span>
                                        <span className={`font-bold ${balance > 0 ? 'text-red-400' : 'text-green-400'}`}>{balance > 0 ? fmt(balance) : 'Fully Paid'}</span>
                                      </div>
                                      <div>
                                        <span style={{ color: 'var(--text-muted)' }}>Profit/Loss </span>
                                        <span className="font-bold" style={{ color: plColor(b.commission || 0) }}>{b.commission ? fmtPL(b.commission) : 'Not set'}</span>
                                      </div>
                                      <div>
                                        <span style={{ color: 'var(--text-muted)' }}>Source </span>
                                        <span className="font-bold" style={{ color: 'var(--text-base)' }}>{b.takenBy || 'Unassigned'}</span>
                                      </div>
                                      {b.notes && (
                                        <div>
                                          <span style={{ color: 'var(--text-muted)' }}>Notes: </span>
                                          <span style={{ color: 'var(--text-base)' }}>{b.notes}</span>
                                        </div>
                                      )}
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </>
                          )
                        })}
                      </tbody>
                      <tfoot>
                        <tr style={{ background: 'rgba(240,192,64,0.05)', borderTop: '1px solid var(--glass-border)' }}>
                          <td colSpan={7} className="px-4 py-2 text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>{group.label} total</td>
                          <td className="px-4 py-2 font-bold text-sm" style={{ color: '#f0c040' }}>{fmt(monthRevenue)}</td>
                          <td className="px-4 py-2 text-xs font-semibold" style={{ color: '#34d399' }}>{fmt(monthAdvance)}</td>
                          <td className="px-4 py-2 text-xs font-semibold text-red-400">{monthDue > 0 ? fmt(monthDue) : '—'}</td>
                          <td className="px-4 py-2 text-xs font-semibold" style={{ color: plColor(monthCommission) }}>{monthCommission !== 0 ? fmtPL(monthCommission) : '—'}</td>
                          <td colSpan={2} />
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
