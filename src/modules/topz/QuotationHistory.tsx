import { useState, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { FileText, Trash2, CheckCircle, Send, RotateCcw, Plus, Loader2, Download, Pencil, MessageCircle, Zap, XCircle, Eye } from 'lucide-react'
import { getQuotations, deleteQuotation, updateQuotationStatus, saveQuotation, saveBooking, TOPZ_TEAM, TOPZ_BUSINESS_NAME, type SavedQuotation } from './data/storage'
import { getVehicles } from './data/rateCard'
import { printQuotation } from './printQuotation'
import { printQuickQuote } from './printQuickQuote'
import { buildQuickQuoteMessage, openWhatsApp } from './whatsapp'
import { QuickQuoteModal } from './QuickQuoteModal'
import { QuickQuoteDetail } from './QuickQuoteDetail'
import toast from 'react-hot-toast'

const STATUS_CONFIG: Record<SavedQuotation['status'], { label: string; color: string; bg: string }> = {
  draft:     { label: 'Draft',     color: '#9ca3af', bg: 'rgba(156,163,175,0.1)' },
  sent:      { label: 'Sent',      color: '#60a5fa', bg: 'rgba(96,165,250,0.1)'  },
  follow_up: { label: 'Follow-up', color: '#fbbf24', bg: 'rgba(251,191,36,0.1)'  },
  lost:      { label: 'Lost',      color: '#f87171', bg: 'rgba(248,113,113,0.1)' },
  converted: { label: 'Converted', color: '#34d399', bg: 'rgba(52,211,153,0.1)'  },
}

const fmt = (n: number) => `₹${n.toLocaleString('en-IN')}`
const fmtDate = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
const monthKey = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` }
const monthLabel = (key: string) => { const [y, m] = key.split('-'); return new Date(+y, +m - 1).toLocaleString('en-IN', { month: 'long', year: 'numeric' }) }

const hasDate = (iso: string) => !!iso && !isNaN(new Date(iso).getTime())

/** Groups by the day the quote was given (Quoted on / createdAt), newest month first (December, November, October…). */
function groupByMonth<T extends { createdAt: string }>(items: T[]): { key: string; label: string; items: T[] }[] {
  const dated = items.filter(i => hasDate(i.createdAt))
  const undated = items.filter(i => !hasDate(i.createdAt))
  const sorted = [...dated].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const map = new Map<string, T[]>()
  for (const item of sorted) {
    const k = monthKey(item.createdAt)
    if (!map.has(k)) map.set(k, [])
    map.get(k)!.push(item)
  }
  const groups = Array.from(map.entries()).map(([key, items]) => ({ key, label: monthLabel(key), items }))
  if (undated.length) groups.push({ key: 'undated', label: 'No Quote Date', items: undated })
  return groups
}

export function QuotationHistory() {
  const navigate = useNavigate()
  const [quotes, setQuotes] = useState<SavedQuotation[]>([])
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<'all' | SavedQuotation['status']>('all')
  const [typeFilter, setTypeFilter] = useState<'all' | 'full' | 'quick'>('all')
  const [monthFilter, setMonthFilter] = useState<'all' | string>('all')
  const [convertTarget, setConvertTarget] = useState<SavedQuotation | null>(null)
  const [supplierName, setSupplierName] = useState('')
  const [takenBy, setTakenBy] = useState('')
  const [converting, setConverting] = useState(false)
  const [quickQuoteModal, setQuickQuoteModal] = useState<{ edit: SavedQuotation | null } | null>(null)
  const [detailQuote, setDetailQuote] = useState<SavedQuotation | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      setQuotes(await getQuotations())
    } catch {
      toast.error('Failed to load quotations')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { refresh() }, [refresh])

  async function handlePrint(q: SavedQuotation) {
    if (q.type === 'quick') { await printQuickQuote({ quote: q }); return }
    const vehicle = getVehicles().find(v => v.name === q.vehicleName)
    if (!vehicle) { toast.error('Vehicle data not found'); return }
    await printQuotation({
      form: {
        clientName: q.clientName,
        clientPhone: q.clientPhone,
        clientEmail: q.clientEmail,
        pickupDate: q.pickupDate,
        pickupTime: '',
        pickupLocation: q.pickupLocation,
        dropDate: q.dropDate,
        dropLocation: q.dropLocation,
        passengers: q.passengers,
        estimatedKm: q.estimatedKm,
        tripType: q.tripType,
        isRoundTrip: q.isRoundTrip,
      },
      vehicle,
      result: null,
      localResult: null,
      days: q.days,
      units: q.units ?? 1,
      quoteNo: q.quoteNo,
      overrideTotalAmount: q.totalAmount,
      extraCharges: q.extraCharges,
    })
  }

  function handleWhatsApp(q: SavedQuotation) {
    if (!q.clientPhone) { toast.error('No phone number on this quote'); return }
    if (q.type === 'quick') {
      openWhatsApp(q.clientPhone, buildQuickQuoteMessage(q))
      if (q.status === 'draft') handleStatus(q.id, 'sent')
      toast.success('Opening WhatsApp...')
      return
    }
    const vehicle = getVehicles().find(v => v.name === q.vehicleName)
    const phone = q.clientPhone.replace(/\D/g, '').replace(/^0/, '91').replace(/^(?!91)/, '91')
    const isLocal = q.tripType === 'local'
    const sep = '─────────────────────'
    const tripLabel = isLocal
      ? 'Local Package (8hr / 80km)'
      : `${q.pickupLocation} to ${q.dropLocation}${q.isRoundTrip ? ' Return' : ''}`
    const charges = q.extraCharges ?? []
    const chargeLines = charges.filter(c => c.amount > 0).map(c => `➕ ${c.label.padEnd(14)}:  ${fmt(c.amount)}`)
    const businessName = q.sentBy && TOPZ_BUSINESS_NAME[q.sentBy as typeof TOPZ_TEAM[number]]
      ? TOPZ_BUSINESS_NAME[q.sentBy as typeof TOPZ_TEAM[number]]
      : 'Topz Cab'

    const lines = [
      `🚗 *TOPZ CAB — QUOTATION*`,
      sep,
      vehicle ? `*${(q.units ?? 1) > 1 ? `${q.units} × ` : ''}${vehicle.seats} Seater ${vehicle.name}*` : `*${(q.units ?? 1) > 1 ? `${q.units} × ` : ''}${q.vehicleName}*`,
      `📍 ${tripLabel}`,
      isLocal ? '' : `🗓 ${q.days} Day${q.days > 1 ? 's' : ''}`,
      '',
      sep,
      `*RATE DETAILS*`,
      sep,
      vehicle && !isLocal ? `🔹 Min KM/Day     :  ${vehicle.minKmPerDay} km` : '',
      vehicle ? `🔹 Rate per KM    :  ₹${vehicle.ratePerKm}` : '',
      vehicle && vehicle.permitPerDay > 0 ? `🔹 Permit/Day     :  ₹${vehicle.permitPerDay}` : '',
      vehicle && vehicle.driverAllowancePerDay > 0 ? `🔹 Driver Allow.  :  ${vehicle.driverAllowancePerDay} DA per day` : '',
      '',
      ...(chargeLines.length ? [sep, `*ADD-ONS*`, sep, ...chargeLines, ''] : []),
      sep,
      `*TOTAL  :  ${fmt(q.totalAmount)}*`,
      chargeLines.length ? '' : `_(+ Toll · Parking · Entry Tax extra)_`,
      '',
      sep,
      `🙏 Thanks & Regards`,
      `*${businessName}*`,
    ].filter(Boolean).join('\n')

    window.open(`https://wa.me/${phone}?text=${encodeURIComponent(lines)}`, '_blank')
    toast.success('Opening WhatsApp...')
  }

  async function handleDelete(id: string) {
    try {
      await deleteQuotation(id); refresh()
      toast.success('Quote deleted')
    } catch { toast.error('Failed to delete') }
  }

  async function handleStatus(id: string, status: SavedQuotation['status']) {
    try {
      await updateQuotationStatus(id, status); refresh()
      toast.success(`Marked as ${STATUS_CONFIG[status].label}`)
    } catch { toast.error('Failed to update') }
  }

  async function handleSetFollowUp(q: SavedQuotation, date: string) {
    try {
      await saveQuotation({ ...q, followUpDate: date, status: 'follow_up' })
      refresh()
      setDetailQuote(null)
      toast.success('Follow-up date set')
    } catch { toast.error('Failed to set follow-up') }
  }

  async function doConvert() {
    if (!convertTarget) return
    setConverting(true)
    try {
      await saveBooking({
        id: Math.random().toString(36).slice(2, 10),
        createdAt: new Date().toISOString(),
        quoteNo: convertTarget.quoteNo,
        clientName: convertTarget.clientName,
        clientPhone: convertTarget.clientPhone,
        vehicleName: convertTarget.vehicleName,
        pickupDate: convertTarget.pickupDate,
        dropDate: convertTarget.dropDate,
        pickupLocation: convertTarget.pickupLocation,
        dropLocation: convertTarget.dropLocation,
        totalAmount: convertTarget.totalAmount,
        advancePaid: 0,
        status: 'confirmed',
        notes: [convertTarget.timing ? `Timing: ${convertTarget.timing}` : '', convertTarget.extraChargesText, convertTarget.notes].filter(Boolean).join('\n'),
        tripType: convertTarget.tripType,
        supplier: supplierName.trim(),
        commission: 0,
        takenBy,
      })
      await updateQuotationStatus(convertTarget.id, 'converted')
      refresh()
      toast.success('Booking created!')
      setConvertTarget(null)
      setSupplierName('')
      setTakenBy('')
      setDetailQuote(null)
    } catch { toast.error('Failed to convert') }
    finally { setConverting(false) }
  }

  const isQuick = (q: SavedQuotation) => q.type === 'quick'
  const filtered = quotes
    .filter(q => filter === 'all' || q.status === filter)
    .filter(q => typeFilter === 'all' || (typeFilter === 'quick' ? isQuick(q) : !isQuick(q)))
    .filter(q => monthFilter === 'all' || (hasDate(q.createdAt) && monthKey(q.createdAt) === monthFilter))
  const groups = groupByMonth(filtered)

  // Every month that actually has a quoted-on date, newest first — independent
  // of the other filters, so the dropdown itself doesn't shrink as you pick
  // a status/type.
  const monthOptions = Array.from(
    new Set(quotes.filter(q => hasDate(q.createdAt)).map(q => monthKey(q.createdAt))),
  ).sort().reverse()

  const fullCount = quotes.filter(q => !isQuick(q)).length
  const quickCount = quotes.filter(isQuick).length
  const sentCount = quotes.filter(q => q.status === 'sent').length
  const convertedCount = quotes.filter(q => q.status === 'converted').length
  const lostCount = quotes.filter(q => q.status === 'lost').length

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold" style={{ color: 'var(--text-base)' }}>Quotations</h1>
          <p className="text-sm mt-0.5" style={{ color: 'var(--text-muted)' }}>{quotes.length} quote{quotes.length !== 1 ? 's' : ''} saved</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => navigate('/topz/quotation')}
            className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold transition-all hover:scale-105"
            style={{ background: 'linear-gradient(135deg,#f0c040,#c8960a)', color: '#1a1a2e' }}
          >
            <Plus className="w-4 h-4" /> New Quotation
          </button>
          <button
            onClick={() => setQuickQuoteModal({ edit: null })}
            className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold transition-all hover:scale-105"
            style={{ background: 'linear-gradient(135deg,#25d366,#1da851)', color: '#0a0a0a' }}
          >
            <Zap className="w-4 h-4" /> Quick Quote
          </button>
        </div>
      </div>

      {/* Summary counts */}
      <div className="grid grid-cols-3 gap-3 sm:grid-cols-6">
        {[
          { label: 'Total Quotes', value: quotes.length, color: '#f0c040' },
          { label: 'Full Quotes', value: fullCount, color: '#60a5fa' },
          { label: 'WhatsApp Quick', value: quickCount, color: '#25d366' },
          { label: 'Sent', value: sentCount, color: '#60a5fa' },
          { label: 'Converted', value: convertedCount, color: '#34d399' },
          { label: 'Lost', value: lostCount, color: '#f87171' },
        ].map(tile => (
          <div key={tile.label} className="glass-card rounded-xl p-3 text-center">
            <p className="text-lg font-bold" style={{ color: tile.color }}>{tile.value}</p>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>{tile.label}</p>
          </div>
        ))}
      </div>

      {/* Filters */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-2 flex-wrap">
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
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs" style={{ color: 'var(--text-muted)' }}>Type:</span>
          {(['all', 'full', 'quick'] as const).map(t => (
            <button key={t} onClick={() => setTypeFilter(t)}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all capitalize"
              style={typeFilter === t
                ? { background: 'rgba(240,192,64,0.15)', borderColor: 'rgba(240,192,64,0.4)', color: '#f0c040' }
                : { background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--text-muted)' }
              }
            >
              {t === 'all' ? 'All' : t}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs" style={{ color: 'var(--text-muted)' }}>Status:</span>
          {(['all', 'draft', 'sent', 'follow_up', 'lost', 'converted'] as const).map(f => (
            <button key={f} onClick={() => setFilter(f)}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all"
              style={filter === f
                ? { background: 'rgba(240,192,64,0.15)', borderColor: 'rgba(240,192,64,0.4)', color: '#f0c040' }
                : { background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--text-muted)' }
              }
            >
              {f === 'all' ? `All (${quotes.length})` : STATUS_CONFIG[f].label}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="glass-card rounded-2xl p-12 flex items-center justify-center gap-3">
          <Loader2 className="w-5 h-5 animate-spin" style={{ color: '#f0c040' }} />
          <span className="text-sm" style={{ color: 'var(--text-muted)' }}>Loading quotations...</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="glass-card rounded-2xl p-12 text-center">
          <FileText className="w-10 h-10 mx-auto mb-3 opacity-30" style={{ color: 'var(--text-muted)' }} />
          <p className="text-sm" style={{ color: 'var(--text-muted)' }}>No quotes yet. Click New Quotation to get started.</p>
        </div>
      ) : (
        <div className="space-y-6">
          {groups.map(group => {
            const monthTotal = group.items.reduce((s, q) => s + q.totalAmount, 0)
            const converted = group.items.filter(q => q.status === 'converted').length
            return (
              <div key={group.key}>
                <div className="flex items-center justify-between mb-3 px-1">
                  <div className="flex items-center gap-3">
                    <h2 className="font-bold text-sm" style={{ color: 'var(--text-base)' }}>{group.label}</h2>
                    <span className="text-xs px-2 py-0.5 rounded-full" style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)', color: 'var(--text-muted)' }}>
                      {group.items.length} quote{group.items.length !== 1 ? 's' : ''}
                    </span>
                    {converted > 0 && (
                      <span className="text-xs px-2 py-0.5 rounded-full" style={{ background: 'rgba(52,211,153,0.1)', border: '1px solid rgba(52,211,153,0.2)', color: '#34d399' }}>
                        {converted} converted
                      </span>
                    )}
                  </div>
                  <div className="text-sm font-bold" style={{ color: '#f0c040' }}>{fmt(monthTotal)}</div>
                </div>

                <div className="glass-card rounded-2xl overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr style={{ background: 'var(--glass-bg)', borderBottom: '1px solid var(--glass-border)' }}>
                          {['Quote #', 'Type', 'Quoted on', 'Travel date', 'Client', 'Vehicle', 'Trip', 'Total', 'Status', ''].map(h => (
                            <th key={h} className="text-left px-4 py-2.5 text-xs font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {group.items.map((q, i) => {
                          const sc = STATUS_CONFIG[q.status]
                          return (
                            <tr key={q.id} style={{ background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.01)', borderBottom: '1px solid var(--glass-border)' }}>
                              <td className="px-4 py-3 font-mono text-xs" style={{ color: '#f0c040' }}>
                                {isQuick(q) ? (
                                  <button onClick={() => setDetailQuote(q)} className="font-mono hover:underline" style={{ color: '#f0c040' }}>{q.quoteNo}</button>
                                ) : q.quoteNo}
                              </td>
                              <td className="px-4 py-3 whitespace-nowrap">
                                <span className="text-xs px-2 py-0.5 rounded-full font-semibold" style={isQuick(q)
                                  ? { background: 'rgba(37,211,102,0.12)', color: '#25d366', border: '1px solid rgba(37,211,102,0.3)' }
                                  : { background: 'rgba(96,165,250,0.12)', color: '#60a5fa', border: '1px solid rgba(96,165,250,0.3)' }}>
                                  {isQuick(q) ? 'WHATSAPP QUICK' : 'FULL'}
                                </span>
                              </td>
                              {/* the day the quote was given (the Quote Date on a quick quote), then the trip's own date */}
                              <td className="px-4 py-3 whitespace-nowrap text-xs" style={{ color: 'var(--text-base)' }}>{q.createdAt ? fmtDate(q.createdAt) : '—'}</td>
                              <td className="px-4 py-3 whitespace-nowrap text-xs" style={{ color: 'var(--text-muted)' }}>{q.pickupDate ? fmtDate(q.pickupDate) : '—'}</td>
                              <td className="px-4 py-3">
                                <p className="font-medium whitespace-nowrap" style={{ color: 'var(--text-base)' }}>{q.clientName}</p>
                                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{q.clientPhone}</p>
                              </td>
                              <td className="px-4 py-3 whitespace-nowrap text-xs" style={{ color: 'var(--text-base)' }}>{q.vehicleName}{(q.units ?? 1) > 1 ? <span className="font-semibold" style={{ color: '#f0c040' }}> × {q.units}</span> : ''}</td>
                              <td className="px-4 py-3">
                                <span className="text-xs capitalize" style={{ color: 'var(--text-muted)' }}>{q.tripType}</span>
                                {q.isRoundTrip && <span className="ml-1 text-xs font-semibold" style={{ color: '#f0c040' }}>RT</span>}
                                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{q.pickupLocation}{q.dropLocation ? ` → ${q.dropLocation}` : ''}</p>
                              </td>
                              <td className="px-4 py-3 font-semibold whitespace-nowrap" style={{ color: '#f0c040' }}>{fmt(q.totalAmount)}</td>
                              <td className="px-4 py-3">
                                <span className="text-xs px-2 py-1 rounded-full font-semibold" style={{ background: sc.bg, color: sc.color }}>{sc.label}</span>
                              </td>
                              <td className="px-4 py-3">
                                <div className="flex items-center gap-1">
                                  {isQuick(q) && (
                                    <button onClick={() => setDetailQuote(q)} title="View details"
                                      className="p-1.5 rounded-lg transition-colors" style={{ color: 'var(--text-muted)' }}
                                      onMouseEnter={e => (e.currentTarget.style.color = '#f0c040')}
                                      onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-muted)')}>
                                      <Eye className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  <button onClick={() => isQuick(q) ? setQuickQuoteModal({ edit: q }) : navigate('/topz/quotation', { state: { edit: q } })} title="Edit quotation"
                                    className="p-1.5 rounded-lg transition-colors" style={{ color: 'var(--text-muted)' }}
                                    onMouseEnter={e => (e.currentTarget.style.color = '#f0c040')}
                                    onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-muted)')}>
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>
                                  {q.status === 'draft' && (
                                    <button onClick={() => handleStatus(q.id, 'sent')} title="Mark as sent" className="p-1.5 rounded-lg hover:bg-blue-900/20 text-blue-400 transition-colors">
                                      <Send className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  {q.status !== 'converted' && q.status !== 'lost' && (
                                    <button onClick={() => { setConvertTarget(q); setSupplierName(''); setTakenBy(q.sentBy ?? '') }} title="Convert to booking" className="p-1.5 rounded-lg hover:bg-green-900/20 text-green-400 transition-colors">
                                      <CheckCircle className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  {q.status === 'converted' && (
                                    <button onClick={() => handleStatus(q.id, 'draft')} title="Revert to draft" className="p-1.5 rounded-lg hover:bg-gray-800 text-gray-500 transition-colors">
                                      <RotateCcw className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  {q.status !== 'converted' && q.status !== 'lost' && (
                                    <button onClick={() => handleStatus(q.id, 'lost')} title="Mark as lost" className="p-1.5 rounded-lg hover:bg-red-900/20 text-red-400 transition-colors">
                                      <XCircle className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  <button onClick={() => handleWhatsApp(q)} title="Send on WhatsApp" className="p-1.5 rounded-lg hover:bg-green-900/20 transition-colors" style={{ color: '#25d366' }}>
                                    <MessageCircle className="w-3.5 h-3.5" />
                                  </button>
                                  {!isQuick(q) && (
                                    <button onClick={() => handlePrint(q)} title="Download PDF" className="p-1.5 rounded-lg hover:bg-yellow-900/20 transition-colors" style={{ color: '#f0c040' }}>
                                      <Download className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  <button onClick={() => handleDelete(q.id)} title="Delete" className="p-1.5 rounded-lg hover:bg-red-900/20 text-red-500 transition-colors">
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                      <tfoot>
                        <tr style={{ background: 'rgba(240,192,64,0.05)', borderTop: '1px solid var(--glass-border)' }}>
                          <td colSpan={7} className="px-4 py-2 text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>{group.label} total</td>
                          <td className="px-4 py-2 font-bold text-sm" style={{ color: '#f0c040' }}>{fmt(monthTotal)}</td>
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

      {/* Supplier modal */}
      {convertTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
          <div className="glass-card rounded-2xl p-6 w-full max-w-sm space-y-4" style={{ background: 'var(--sidebar-bg)', border: '1px solid var(--glass-border)' }}>
            <h3 className="text-base font-bold" style={{ color: 'var(--text-base)' }}>Convert to Booking</h3>
            <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
              Client: <span className="font-semibold" style={{ color: 'var(--text-base)' }}>{convertTarget.clientName}</span>
            </p>
            <div>
              <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--text-muted)' }}>Supplier / Driver Name</label>
              <input
                className="w-full px-3 py-2 rounded-xl text-sm outline-none"
                style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)', color: 'var(--text-base)' }}
                placeholder="e.g. Rajesh Travels, Amit Driver…"
                value={supplierName}
                onChange={e => setSupplierName(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && doConvert()}
                autoFocus
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--text-muted)' }}>Taken By</label>
              <select
                className="w-full px-3 py-2 rounded-xl text-sm outline-none"
                style={{ background: 'var(--glass-bg)', border: '1px solid var(--glass-border)', color: 'var(--text-base)' }}
                value={takenBy}
                onChange={e => setTakenBy(e.target.value)}
              >
                <option value="">—</option>
                {TOPZ_TEAM.map(name => <option key={name} value={name}>{name}</option>)}
              </select>
            </div>
            <div className="flex gap-2 pt-1">
              <button onClick={() => setConvertTarget(null)}
                className="flex-1 py-2 rounded-xl text-sm font-semibold border transition-colors"
                style={{ borderColor: 'var(--glass-border)', color: 'var(--text-muted)' }}>
                Cancel
              </button>
              <button onClick={doConvert} disabled={converting}
                className="flex-1 py-2 rounded-xl text-sm font-semibold transition-colors disabled:opacity-50"
                style={{ background: 'linear-gradient(135deg,#f0c040,#c8960a)', color: '#1a1a2e' }}>
                {converting ? 'Creating…' : 'Confirm Booking'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Quick Quote create/edit modal */}
      {quickQuoteModal && (
        <QuickQuoteModal
          initial={quickQuoteModal.edit}
          onClose={() => setQuickQuoteModal(null)}
          onSaved={() => { setQuickQuoteModal(null); refresh() }}
        />
      )}

      {/* Quick Quote detail modal */}
      {detailQuote && (
        <QuickQuoteDetail
          quote={detailQuote}
          onClose={() => setDetailQuote(null)}
          onEdit={() => { setQuickQuoteModal({ edit: detailQuote }); setDetailQuote(null) }}
          onWhatsApp={() => handleWhatsApp(detailQuote)}
          onConvert={() => { setConvertTarget(detailQuote); setSupplierName(''); setTakenBy(detailQuote.sentBy ?? ''); setDetailQuote(null) }}
          onSetFollowUp={date => handleSetFollowUp(detailQuote, date)}
          onMarkLost={() => { handleStatus(detailQuote.id, 'lost'); setDetailQuote(null) }}
        />
      )}
    </div>
  )
}
