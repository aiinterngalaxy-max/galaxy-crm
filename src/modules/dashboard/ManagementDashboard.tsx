import { useState, useEffect, useMemo } from 'react'
import {
  TrendingUp, Users2, FolderKanban, Receipt, AlertTriangle,
  ArrowRight, CheckCircle2, Clock, ChevronRight, Trophy,
  CalendarCheck, Target, ThumbsUp, ThumbsDown,
  Building2, UserSquare2, FileText, ClipboardList, PlayCircle, Sparkles,
  Package, Calculator, UserCog, MapPin, Bell, Megaphone, Plus,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { StatCard, Card } from '../../components/ui/Card'
import { Badge } from '../../components/ui/Badge'
import { TeamLocationCard } from './TeamLocationCard'
import { useNavigate } from 'react-router-dom'
import { db, collection, query, where, orderBy, limit, getDocs, onSnapshot } from '../../lib/firebase'
import { Timestamp, getCountFromServer } from 'firebase/firestore'
import { formatCurrencyShort, formatCurrency, PROJECT_STATUS_CONFIG, LEAD_STATUS_CONFIG, cn, canAccess } from '../../lib/utils'
import type { Lead, Project, Invoice, UserRole } from '../../types'
import { useAuth } from '../../contexts/AuthContext'

interface ModuleTile {
  label: string
  desc: string
  path: string
  module: string
  icon: ReactNode
  countKey?: 'leads' | 'projects' | 'partners' | 'customers' | 'quotations'
  countLabel?: string
}

interface ModuleGroup { title: string; blurb: string; tiles: ModuleTile[] }

const ic = 'w-4 h-4'
const MODULE_GROUPS: ModuleGroup[] = [
  {
    title: 'Sales & Growth',
    blurb: 'Find, win and nurture clients',
    tiles: [
      { label: 'Leads', desc: 'Every enquiry with AI score, follow-ups and status', path: '/leads', module: 'leads', icon: <Users2 className={ic} />, countKey: 'leads', countLabel: 'active' },
      { label: 'B2B Campaign', desc: 'Outreach campaigns to architects & builders', path: '/b2b-campaign', module: 'b2b-campaign', icon: <Megaphone className={ic} /> },
      { label: 'B2B Partners', desc: 'Partner network, referrals and commissions', path: '/partners', module: 'partners', icon: <Building2 className={ic} />, countKey: 'partners', countLabel: 'partners' },
      { label: 'Customers', desc: 'Client records, history and documents', path: '/customers', module: 'customers', icon: <UserSquare2 className={ic} />, countKey: 'customers', countLabel: 'customers' },
      { label: 'Quotations', desc: 'Build quotes, BOQ and PDF proposals', path: '/quotations', module: 'quotations', icon: <FileText className={ic} />, countKey: 'quotations', countLabel: 'quotes' },
    ],
  },
  {
    title: 'Delivery & Field',
    blurb: 'Execute projects and track the team',
    tiles: [
      { label: 'Projects', desc: 'Installations, materials, delivery and risk', path: '/projects', module: 'projects', icon: <FolderKanban className={ic} />, countKey: 'projects', countLabel: 'in progress' },
      { label: 'Team Location', desc: 'Live map of field employees', path: '/projects/team-map', module: 'projects', icon: <MapPin className={ic} /> },
      { label: 'Daily Reports', desc: 'End-of-day work reports from the team', path: '/daily-reports', module: 'daily-reports', icon: <ClipboardList className={ic} /> },
      { label: 'Demo Log', desc: 'Demo visits and customer feedback', path: '/demo-log', module: 'demo-log', icon: <PlayCircle className={ic} /> },
      { label: 'Inventory', desc: 'Stock by brand: Elysia, Vitrum, Ariss & more', path: '/inventory', module: 'inventory', icon: <Package className={ic} /> },
    ],
  },
  {
    title: 'Business & Marketing',
    blurb: 'Money, people and brand',
    tiles: [
      { label: 'Accounts', desc: 'Invoices, payments and documents', path: '/accounts', module: 'accounts', icon: <Calculator className={ic} /> },
      { label: 'HR', desc: 'Hiring, resumes and employee records', path: '/hr', module: 'hr', icon: <UserCog className={ic} /> },
      { label: 'Content Studio', desc: 'Ideas, scripts, video editing & calendar', path: '/content-studio', module: 'content-studio', icon: <Sparkles className={ic} /> },
      { label: 'Notifications', desc: 'Alerts and activity across the CRM', path: '/notifications', module: 'notifications', icon: <Bell className={ic} /> },
    ],
  },
]

// ── Premium look helpers ─────────────────────────────────────────────────────
const GCARD = 'rounded-2xl border border-gold-500/25 bg-gradient-to-br from-gray-900 via-gray-950 to-black shadow-[0_0_28px_-14px_rgba(212,175,55,0.45)]'
const GOLD = '#E6B93C'

const SOURCE_LABELS: Record<string, string> = {
  referral: 'Referral', partner: 'Partner', google_ads: 'Google Ads', linkedin: 'LinkedIn',
  meta_ads: 'Meta Ads', instagram: 'Instagram', facebook: 'Facebook', justdial: 'Justdial',
  indiamart: 'IndiaMART', cold_call: 'Cold Call', breville: 'Breville', other: 'Other',
}
const DONUT_COLORS = ['#E6B93C', '#a855f7', '#3b82f6', '#22c55e', '#6b7280']

function toMs(ts: unknown): number {
  const t = ts as { toDate?: () => Date } | string | number | undefined | null
  if (!t) return 0
  const d = typeof t === 'object' && t.toDate ? t.toDate() : new Date(t as string | number)
  const ms = d.getTime()
  return Number.isNaN(ms) ? 0 : ms
}

function Sparkline({ data, color }: { data: number[]; color: string }) {
  const w = 120, h = 36
  const max = Math.max(...data, 1)
  const pts = data.map((v, i) => [(i / (data.length - 1)) * w, h - 3 - (v / max) * (h - 8)] as const)
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
  const gid = `sp-${color.replace('#', '')}`
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-9" preserveAspectRatio="none" aria-hidden>
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.35" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${line} L${w},${h} L0,${h} Z`} fill={`url(#${gid})`} />
      <path d={line} fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function KpiCard({ label, value, sub, trend, data, color, icon, onClick }: {
  label: string; value: string; sub?: string; trend: number | null; data: number[]; color: string; icon: ReactNode; onClick: () => void
}) {
  return (
    <button onClick={onClick} className={cn(GCARD, 'p-4 text-left hover:border-gold-500/50 transition-colors overflow-hidden')}>
      <div className="flex items-center gap-3">
        <span className="w-12 h-12 rounded-xl flex items-center justify-center shrink-0" style={{ background: `${color}22`, color }}>{icon}</span>
        <div className="min-w-0">
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold text-white leading-none">{value}</span>
            {trend !== null && (
              <span className={cn('text-[11px] font-semibold', trend >= 0 ? 'text-green-400' : 'text-red-400')}>
                {trend >= 0 ? '▲' : '▼'} {Math.abs(trend)}%
              </span>
            )}
          </div>
          <p className="text-xs text-gray-400 mt-1">{label}{sub ? ` · ${sub}` : ''}</p>
        </div>
      </div>
      <div className="mt-2 -mb-1"><Sparkline data={data} color={color} /></div>
    </button>
  )
}

function SalesChart({ data }: { data: number[] }) {
  const [hover, setHover] = useState<number | null>(null)
  const W = 520, H = 210, padL = 34, padR = 16, padT = 20, padB = 28
  const rawMax = Math.max(...data, 1)
  const step = rawMax <= 5 ? 1 : rawMax <= 20 ? 5 : rawMax <= 50 ? 10 : 25
  const max = Math.ceil(rawMax / step) * step
  const x = (i: number) => padL + (i / (data.length - 1)) * (W - padL - padR)
  const y = (v: number) => padT + (1 - v / max) * (H - padT - padB)
  const line = data.map((v, i) => `${i ? 'L' : 'M'}${x(i)},${y(v)}`).join(' ')
  const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step)
  const active = hover ?? data.length - 1
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto">
      <defs>
        <linearGradient id="sales-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={GOLD} stopOpacity="0.35" />
          <stop offset="100%" stopColor={GOLD} stopOpacity="0" />
        </linearGradient>
      </defs>
      {ticks.map(t => (
        <g key={t}>
          <line x1={padL} x2={W - padR} y1={y(t)} y2={y(t)} stroke="#ffffff" strokeOpacity="0.07" />
          <text x={padL - 8} y={y(t) + 3} textAnchor="end" fontSize="10" fill="#6b7280">{t}</text>
        </g>
      ))}
      <path d={`${line} L${x(data.length - 1)},${y(0)} L${x(0)},${y(0)} Z`} fill="url(#sales-fill)" />
      <path d={line} fill="none" stroke={GOLD} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      {data.map((v, i) => (
        <g key={i} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
          <rect x={x(i) - 30} y={padT} width="60" height={H - padT - padB} fill="transparent" />
          <circle cx={x(i)} cy={y(v)} r={i === active ? 5 : 3.5} fill={GOLD} stroke="#000" strokeWidth="1.5" />
          <text x={x(i)} y={H - 8} textAnchor="middle" fontSize="10" fill="#9ca3af">Week {i + 1}</text>
        </g>
      ))}
      <g transform={`translate(${Math.min(Math.max(x(active), 44), W - 44)},${Math.max(y(data[active]) - 30, 2)})`}>
        <rect x="-38" y="0" width="76" height="20" rx="5" fill="#1f1f1f" stroke={GOLD} strokeOpacity="0.5" />
        <text x="0" y="14" textAnchor="middle" fontSize="11" fontWeight="600" fill="#fff">{data[active]} Leads</text>
      </g>
    </svg>
  )
}

function SourceDonut({ items, total }: { items: { label: string; value: number }[]; total: number }) {
  const r = 52, c = 2 * Math.PI * r
  const sum = Math.max(items.reduce((s, i) => s + i.value, 0), 1)
  let offset = 0
  if (items.length === 0) return <p className="text-xs text-gray-500 py-8 text-center">No lead data yet</p>
  return (
    <div className="flex items-center gap-4">
      <div className="relative w-36 h-36 shrink-0">
        <svg viewBox="0 0 140 140" className="w-full h-full -rotate-90">
          <circle cx="70" cy="70" r={r} fill="none" stroke="#ffffff" strokeOpacity="0.06" strokeWidth="16" />
          {items.map((it, i) => {
            const len = (it.value / sum) * c
            const el = (
              <circle key={it.label} cx="70" cy="70" r={r} fill="none" stroke={DONUT_COLORS[i % DONUT_COLORS.length]}
                strokeWidth="16" strokeDasharray={`${Math.max(len - 2, 0)} ${c}`} strokeDashoffset={-offset} />
            )
            offset += len
            return el
          })}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-2xl font-bold text-white leading-none">{total}</span>
          <span className="text-[10px] text-gray-500 mt-1">Leads</span>
        </div>
      </div>
      <ul className="flex-1 space-y-2 min-w-0">
        {items.map((it, i) => (
          <li key={it.label} className="flex items-center gap-2 text-xs">
            <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: DONUT_COLORS[i % DONUT_COLORS.length] }} />
            <span className="text-gray-300 flex-1 truncate">{it.label}</span>
            <span className="text-gray-400 font-medium">{Math.round((it.value / sum) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function SummaryCard({ icon, title, big, sub, cta, image, onClick }: {
  icon: ReactNode; title: string; big: number | string; sub: string; cta: string; image: string; onClick: () => void
}) {
  return (
    <div className={cn(GCARD, 'p-5 relative overflow-hidden flex flex-col min-h-[170px]')}>
      {/* photo on the right, faded into the card on the left */}
      <div aria-hidden className="absolute inset-y-0 right-0 w-3/5 bg-cover bg-center opacity-70"
        style={{ backgroundImage: `url(${image})` }} />
      <div aria-hidden className="absolute inset-0 bg-gradient-to-r from-gray-950 via-gray-950/85 to-black/20" />
      <div aria-hidden className="absolute inset-0 bg-gradient-to-t from-black/60 to-transparent" />
      <h3 className="relative text-sm font-semibold flex items-center gap-2 text-gold-300"><span className="text-gold-400">{icon}</span> {title}</h3>
      <p className="relative text-4xl font-bold text-white mt-2 leading-none">{big}</p>
      <p className="relative text-xs text-gray-300 mt-1.5 flex-1">{sub}</p>
      <button onClick={onClick} className="relative mt-3 self-start text-xs px-4 py-1.5 rounded-full border border-gold-500/60 bg-black/40 text-gold-300 hover:bg-gold-500/10 transition-colors">{cta} →</button>
    </div>
  )
}

export function ManagementDashboard() {
  const navigate = useNavigate()
  const { user, role, rolePermissions } = useAuth()
  const [counts, setCounts] = useState<Partial<Record<'partners' | 'customers' | 'quotations' | 'quotationsMonth', number>>>({})
  const [leads, setLeads] = useState<Lead[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [invoices, setInvoices] = useState<Invoice[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let done = 0
    const check = () => { if (++done === 3) setLoading(false) }

    // Real-time leads
    const leadsUnsub = onSnapshot(
      query(collection(db, 'leads'), orderBy('createdAt', 'desc'), limit(300)),
      snap => { setLeads(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Lead).filter(l => (l as any).businessType !== 'b2b')); check() },
      () => check()
    )

    // Projects
    getDocs(query(collection(db, 'projects'), orderBy('createdAt', 'desc'), limit(50)))
      .then(snap => { setProjects(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Project)); check() })
      .catch(() => check())

    // Overdue invoices
    getDocs(query(collection(db, 'invoices'), where('status', 'in', ['sent', 'partially_paid', 'overdue']), limit(20)))
      .then(snap => { setInvoices(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Invoice)); check() })
      .catch(() => check())

    return () => leadsUnsub()
  }, [])

  // Cheap aggregate counts (no document reads) for the module map
  useEffect(() => {
    let cancelled = false
    ;(['partners', 'customers', 'quotations'] as const).forEach(name => {
      getCountFromServer(collection(db, name))
        .then(r => { if (!cancelled) setCounts(c => ({ ...c, [name]: r.data().count })) })
        .catch(() => {})
    })
    const ms = new Date(new Date().getFullYear(), new Date().getMonth(), 1)
    getCountFromServer(query(collection(db, 'quotations'), where('createdAt', '>=', Timestamp.fromDate(ms))))
      .then(r => { if (!cancelled) setCounts(c => ({ ...c, quotationsMonth: r.data().count })) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  const canSee = (module: string) =>
    role === 'super_admin' ||
    (rolePermissions && role && rolePermissions[role]
      ? rolePermissions[role].includes(module)
      : !!role && canAccess(role as UserRole, module))

  // ── Computed metrics ──────────────────────────────────────────────────────

  const now     = new Date()
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)

  const activeLeads    = leads.filter(l => !['won', 'lost'].includes(l.status))
  const hotLeads       = leads.filter(l => l.aiScore >= 70 && !['won', 'lost'].includes(l.status))
  const pipelineValue  = activeLeads.reduce((s, l) => s + (l.estimatedBudget || 0), 0)
  const activeProjects = projects.filter(p => p.status === 'in_progress')
  const atRiskProjects = projects.filter(p => p.riskLevel === 'high' && p.status === 'in_progress')
  const overdueInvoices = invoices.filter(i => i.status === 'overdue')
  const totalOutstanding = invoices.reduce((s, i) => s + (i.balance || 0), 0)

  const leadsThisWeek = useMemo(() => leads.filter(l => {
    const ts = l.createdAt as any
    const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
    return d >= weekAgo
  }), [leads])

  const wonThisMonth  = useMemo(() => leads.filter(l => {
    if (l.status !== 'won') return false
    const ts = l.updatedAt as any
    const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
    return d >= monthStart
  }), [leads])

  const lostThisMonth = useMemo(() => leads.filter(l => {
    if (l.status !== 'lost') return false
    const ts = l.updatedAt as any
    const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
    return d >= monthStart
  }), [leads])

  // Top BD exec by contacted + won leads
  const bdLeaderboard = useMemo(() => {
    const map: Record<string, { name: string; contacted: number; won: number }> = {}
    leads.forEach(l => {
      if (!l.assignedToName) return
      if (!map[l.assignedToName]) map[l.assignedToName] = { name: l.assignedToName, contacted: 0, won: 0 }
      if (l.status !== 'new' && l.status !== 'lost') map[l.assignedToName].contacted++
      if (l.status === 'won') map[l.assignedToName].won++
    })
    return Object.values(map).sort((a, b) => b.won - a.won || b.contacted - a.contacted).slice(0, 5)
  }, [leads])

  // Follow-ups due today or overdue
  const followUpsDue = useMemo(() => leads.filter(l => {
    const fu = (l as any).nextFollowUp as Timestamp | undefined
    if (!fu) return false
    const d: Date = fu?.toDate ? fu.toDate() : new Date(fu as any)
    return d <= now && !['won', 'lost'].includes(l.status)
  }), [leads])

  const greeting = () => {
    const h = new Date().getHours()
    const name = user?.name?.split(' ')[0] || 'Sir'
    if (h < 12) return `Good Morning, ${name}`
    if (h < 17) return `Good Afternoon, ${name}`
    return `Good Evening, ${name}`
  }

  const winRate = wonThisMonth.length + lostThisMonth.length > 0
    ? Math.round(wonThisMonth.length / (wonThisMonth.length + lostThisMonth.length) * 100)
    : null

  // ── Chart data ────────────────────────────────────────────────────────────
  const DAY = 24 * 60 * 60 * 1000
  const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1)
  const stats = useMemo(() => {
    const n = Date.now()
    const ms = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime()
    const lms = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1).getTime()
    // 8 weekly buckets, oldest → newest
    const bucket = (items: { ts: unknown; v?: number }[]) => {
      const out = Array(8).fill(0) as number[]
      items.forEach(({ ts, v }) => {
        const t = toMs(ts)
        if (!t) return
        const idx = 7 - Math.floor((n - t) / (7 * DAY))
        if (idx >= 0 && idx < 8) out[idx] += v ?? 1
      })
      return out
    }
    const inMonth = (ts: unknown, from: number, to: number) => { const t = toMs(ts); return t >= from && t < to }
    const mkTrend = (cur: number, prev: number) => (prev > 0 ? Math.round(((cur - prev) / prev) * 100) : null)

    const leadsCur = leads.filter(l => inMonth(l.createdAt, ms, Infinity))
    const leadsPrev = leads.filter(l => inMonth(l.createdAt, lms, ms))
    const projCur = projects.filter(p => inMonth(p.createdAt, ms, Infinity)).length
    const projPrev = projects.filter(p => inMonth(p.createdAt, lms, ms)).length
    const pipeCur = leadsCur.reduce((s, l) => s + (l.estimatedBudget || 0), 0)
    const pipePrev = leadsPrev.reduce((s, l) => s + (l.estimatedBudget || 0), 0)
    const wonCur = leads.filter(l => l.status === 'won' && inMonth(l.updatedAt, ms, Infinity)).length
    const wonPrev = leads.filter(l => l.status === 'won' && inMonth(l.updatedAt, lms, ms)).length

    const sourceMap: Record<string, number> = {}
    leads.forEach(l => { const k = l.source || 'other'; sourceMap[k] = (sourceMap[k] || 0) + 1 })
    const sorted = Object.entries(sourceMap).sort((a, b) => b[1] - a[1])
    const top = sorted.slice(0, 4).map(([k, v]) => ({ label: SOURCE_LABELS[k] || k, value: v }))
    const rest = sorted.slice(4).reduce((s, [, v]) => s + v, 0)
    if (rest > 0) top.push({ label: 'Other', value: rest })

    return {
      leadsWeekly: bucket(leads.map(l => ({ ts: l.createdAt }))),
      projWeekly: bucket(projects.map(p => ({ ts: p.createdAt }))),
      pipeWeekly: bucket(leads.map(l => ({ ts: l.createdAt, v: l.estimatedBudget || 0 }))),
      wonWeekly: bucket(leads.filter(l => l.status === 'won').map(l => ({ ts: l.updatedAt }))),
      leadsTrend: mkTrend(leadsCur.length, leadsPrev.length),
      projTrend: mkTrend(projCur, projPrev),
      pipeTrend: mkTrend(pipeCur, pipePrev),
      wonTrend: mkTrend(wonCur, wonPrev),
      newLeadsMonth: leadsCur.length,
      sources: top,
    }
  }, [leads, projects])

  const monthLabel = now.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
  const topSource = stats.sources[0]
  const alertRows = [
    { color: '#ef4444', label: `${followUpsDue.length} Follow-up${followUpsDue.length === 1 ? '' : 's'} overdue`, tag: 'Today', show: followUpsDue.length > 0, to: '/leads' },
    { color: '#f59e0b', label: `${atRiskProjects.length} Project${atRiskProjects.length === 1 ? '' : 's'} at risk`, tag: 'Projects', show: atRiskProjects.length > 0, to: '/projects' },
    { color: '#f59e0b', label: `${overdueInvoices.length} Invoice${overdueInvoices.length === 1 ? '' : 's'} overdue`, tag: formatCurrencyShort(totalOutstanding), show: overdueInvoices.length > 0, to: '/accounts' },
    { color: '#3b82f6', label: `${hotLeads.length} Hot lead${hotLeads.length === 1 ? '' : 's'} (score ≥ 70)`, tag: 'Leads', show: hotLeads.length > 0, to: '/leads' },
  ].filter(r => r.show)

  return (
    <div className="space-y-6">
      {/* Hero */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-white">{greeting()}!</h1>
          <p className="text-sm text-gray-400 mt-1">Here&apos;s your business overview for {monthLabel}</p>
        </div>
        <p className="text-sm font-medium text-gold-400 hidden sm:block">Smart Living. Powered by Galaxy.</p>
      </div>

      {/* KPI cards */}
      <div data-tour="stat-cards" className="grid grid-cols-2 xl:grid-cols-4 gap-4">
        <KpiCard label="Active Leads" value={String(activeLeads.length)} trend={stats.leadsTrend} data={stats.leadsWeekly} color="#E6B93C" icon={<Users2 className="w-6 h-6" />} onClick={() => navigate('/leads')} />
        <KpiCard label="Projects" value={String(activeProjects.length)} trend={stats.projTrend} data={stats.projWeekly} color="#a855f7" icon={<FolderKanban className="w-6 h-6" />} onClick={() => navigate('/projects')} />
        <KpiCard label="Pipeline Value" value={formatCurrencyShort(pipelineValue)} trend={stats.pipeTrend} data={stats.pipeWeekly} color="#22c55e" icon={<TrendingUp className="w-6 h-6" />} onClick={() => navigate('/leads')} />
        <KpiCard label="Deals Won" value={String(wonThisMonth.length)} sub="this month" trend={stats.wonTrend} data={stats.wonWeekly} color="#E6B93C" icon={<Trophy className="w-6 h-6" />} onClick={() => navigate('/leads')} />
      </div>

      {/* Sales performance + Lead source + Alerts */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className={cn(GCARD, 'p-5 lg:col-span-5')}>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-white flex items-center gap-2"><TrendingUp className="w-4 h-4 text-gold-400" /> Sales Performance</h2>
            <button onClick={() => navigate('/leads')} className="text-[11px] text-gold-400 hover:text-gold-300 flex items-center gap-1">View Details <ArrowRight className="w-3 h-3" /></button>
          </div>
          <p className="text-[11px] text-gray-500 mb-1">New leads per week · last 4 weeks</p>
          <SalesChart data={stats.leadsWeekly.slice(4)} />
        </div>

        <div className={cn(GCARD, 'p-5 lg:col-span-4')}>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-white flex items-center gap-2"><Target className="w-4 h-4 text-gold-400" /> Lead Source</h2>
            <button onClick={() => navigate('/leads')} className="text-[11px] text-gold-400 hover:text-gold-300 flex items-center gap-1">View Details <ArrowRight className="w-3 h-3" /></button>
          </div>
          <SourceDonut items={stats.sources} total={leads.length} />
        </div>

        <div className={cn(GCARD, 'p-5 lg:col-span-3')}>
          <h2 className="text-sm font-semibold text-white flex items-center gap-2 mb-3"><Bell className="w-4 h-4 text-gold-400" /> Follow-ups &amp; Alerts</h2>
          {alertRows.length === 0 ? (
            <div className="flex items-center gap-2 text-sm text-gray-400 py-4"><CheckCircle2 className="w-4 h-4 text-green-500" /> All clear. Nothing urgent.</div>
          ) : (
            <div className="space-y-1">
              {alertRows.map(r => (
                <button key={r.label} onClick={() => navigate(r.to)} className="w-full flex items-center gap-3 py-2.5 border-b border-gray-800/70 last:border-0 text-left hover:bg-white/5 rounded px-1 transition-colors">
                  <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: r.color, boxShadow: `0 0 8px ${r.color}` }} />
                  <span className="text-xs text-gray-200 flex-1">{r.label}</span>
                  <span className="text-[10px] text-gray-500">{r.tag}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Quick summary cards + insights */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <SummaryCard icon={<Users2 className="w-5 h-5" />} title="Leads" big={activeLeads.length} sub={`${stats.newLeadsMonth} new this month`} cta="View Leads" image="/images/dashboard/home.jpg" onClick={() => navigate('/leads')} />
        <SummaryCard icon={<FolderKanban className="w-5 h-5" />} title="Projects" big={activeProjects.length} sub="Active Projects" cta="View Projects" image="/images/dashboard/building.jpg" onClick={() => navigate('/projects')} />
        <SummaryCard icon={<FileText className="w-5 h-5" />} title="Quotations" big={counts.quotations ?? '–'} sub={counts.quotationsMonth !== undefined ? `${counts.quotationsMonth} created this month` : 'Total quotations'} cta="View Quotations" image="/images/dashboard/quotation.jpg" onClick={() => navigate('/quotations')} />
        <div className="rounded-2xl p-5 border border-gold-500/50 bg-gradient-to-br from-gold-900/30 via-black to-black shadow-[0_0_30px_-10px_rgba(212,175,55,0.5)] flex flex-col">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2"><Sparkles className="w-4 h-4 text-gold-400" /> Galaxy Insights</h3>
          <ul className="mt-2 space-y-1.5 text-xs text-gray-300 flex-1">
            {hotLeads.length > 0 && <li>• {hotLeads.length} hot lead{hotLeads.length === 1 ? '' : 's'} are waiting for your team.</li>}
            {topSource && <li>• {topSource.label} is your top lead source ({Math.round((topSource.value / Math.max(leads.length, 1)) * 100)}%).</li>}
            {followUpsDue.length > 0 && <li>• {followUpsDue.length} follow-up{followUpsDue.length === 1 ? '' : 's'} overdue. Clear them first.</li>}
            {hotLeads.length === 0 && !topSource && followUpsDue.length === 0 && <li>• No insights yet. Add leads to get started.</li>}
          </ul>
          <button onClick={() => navigate('/leads')} className="mt-3 self-start text-xs px-4 py-1.5 rounded-full border border-gold-500/60 text-gold-300 hover:bg-gold-500/10 transition-colors">View Leads →</button>
        </div>
      </div>

      {/* CRM map: what the system contains */}
      <section data-tour="crm-modules" className="space-y-3">
        <div>
          <h2 className="section-header">Everything in your CRM</h2>
          <p className="text-xs text-gray-500 mt-0.5">Click any area to open it. Numbers update live.</p>
        </div>
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
          {MODULE_GROUPS.map(group => {
            const tiles = group.tiles.filter(t => canSee(t.module))
            if (tiles.length === 0) return null
            return (
              <Card key={group.title} padding="none">
                <div className="px-5 py-3.5 border-b border-gray-800">
                  <h3 className="text-sm font-semibold text-gray-100">{group.title}</h3>
                  <p className="text-[11px] text-gray-500">{group.blurb}</p>
                </div>
                <div className="p-2">
                  {tiles.map(t => {
                    const count =
                      t.countKey === 'leads' ? (loading ? undefined : activeLeads.length)
                      : t.countKey === 'projects' ? (loading ? undefined : activeProjects.length)
                      : t.countKey ? counts[t.countKey as 'partners' | 'customers' | 'quotations'] : undefined
                    return (
                      <button key={t.label} onClick={() => navigate(t.path)}
                        className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-left hover:bg-gray-800/60 transition-colors group">
                        <span className="w-8 h-8 rounded-lg bg-gold-900/30 text-gold-400 flex items-center justify-center shrink-0">{t.icon}</span>
                        <span className="flex-1 min-w-0">
                          <span className="block text-sm font-medium text-gray-100">{t.label}</span>
                          <span className="block text-[11px] text-gray-500 truncate">{t.desc}</span>
                        </span>
                        {count !== undefined && (
                          <span className="text-right shrink-0">
                            <span className="block text-sm font-bold text-gray-100 leading-none">{count}</span>
                            <span className="block text-[10px] text-gray-600 mt-0.5">{t.countLabel}</span>
                          </span>
                        )}
                        <ChevronRight className="w-3.5 h-3.5 text-gray-700 group-hover:text-gold-400 shrink-0" />
                      </button>
                    )
                  })}
                </div>
              </Card>
            )
          })}
        </div>
      </section>

      <div className="pt-2">
        <h2 className="section-header">Performance &amp; activity</h2>
        <p className="text-xs text-gray-500 mt-0.5">How sales and projects are doing right now.</p>
      </div>

      {/* Won / Lost this month + BD Leaderboard */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Won vs Lost */}
        <Card padding="none">
          <div className="p-5 border-b border-gray-800 flex items-center justify-between">
            <h2 className="section-header flex items-center gap-2"><Target className="w-4 h-4 text-gold-400" /> This Month</h2>
            <span className="text-xs text-gray-600">{now.toLocaleString('en-IN', { month: 'long' })}</span>
          </div>
          <div className="p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-green-900/30 flex items-center justify-center">
                  <ThumbsUp className="w-4 h-4 text-green-400" />
                </div>
                <div>
                  <p className="text-xs text-gray-500">Deals Won</p>
                  <p className="text-2xl font-bold text-green-400">{wonThisMonth.length}</p>
                </div>
              </div>
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-red-900/30 flex items-center justify-center">
                  <ThumbsDown className="w-4 h-4 text-red-400" />
                </div>
                <div>
                  <p className="text-xs text-gray-500">Deals Lost</p>
                  <p className="text-2xl font-bold text-red-400">{lostThisMonth.length}</p>
                </div>
              </div>
            </div>

            {winRate !== null && (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <p className="text-xs text-gray-500">Win Rate</p>
                  <p className="text-xs font-bold text-white">{winRate}%</p>
                </div>
                <div className="h-2 bg-gray-800 rounded-full overflow-hidden">
                  <div className="h-full bg-green-500 rounded-full transition-all duration-700" style={{ width: `${winRate}%` }} />
                </div>
              </div>
            )}

            {wonThisMonth.length === 0 && lostThisMonth.length === 0 && (
              <p className="text-xs text-gray-600 text-center py-2">No closed deals yet this month</p>
            )}

            {/* Recent wins */}
            {wonThisMonth.slice(0, 3).map(l => (
              <div key={l.id} onClick={() => navigate(`/leads/${l.id}`)}
                className="flex items-center gap-2 cursor-pointer hover:bg-gray-800/40 -mx-2 px-2 py-1 rounded-lg transition-colors">
                <CheckCircle2 className="w-3 h-3 text-green-400 shrink-0" />
                <p className="text-xs text-gray-300 truncate">{l.name}</p>
                {l.estimatedBudget ? <span className="text-xs text-green-400 ml-auto shrink-0">{formatCurrencyShort(l.estimatedBudget)}</span> : null}
              </div>
            ))}
          </div>
        </Card>

        {/* BD Leaderboard */}
        <Card padding="none" className="lg:col-span-2">
          <div className="p-5 border-b border-gray-800">
            <h2 className="section-header flex items-center gap-2"><Trophy className="w-4 h-4 text-gold-400" /> BD Leaderboard</h2>
          </div>
          {loading ? (
            <div className="p-5 text-sm text-gray-600 text-center">Loading…</div>
          ) : bdLeaderboard.length === 0 ? (
            <div className="p-5 text-sm text-gray-600 text-center">No data yet — assign leads to team members</div>
          ) : (
            <div className="divide-y divide-gray-800">
              {bdLeaderboard.map((exec, i) => (
                <div key={exec.name} className="flex items-center gap-4 px-5 py-3">
                  <span className={cn('text-sm font-bold w-5 text-center shrink-0',
                    i === 0 ? 'text-yellow-400' : i === 1 ? 'text-gray-400' : i === 2 ? 'text-amber-700' : 'text-gray-600'
                  )}>#{i + 1}</span>
                  <div className="w-7 h-7 rounded-full bg-indigo-900/40 flex items-center justify-center shrink-0">
                    <span className="text-xs font-bold text-indigo-400">{exec.name[0]}</span>
                  </div>
                  <p className="text-sm text-gray-200 font-medium flex-1 truncate">{exec.name}</p>
                  <div className="flex items-center gap-4 text-right">
                    <div>
                      <p className="text-[10px] text-gray-600">Active</p>
                      <p className="text-sm font-bold text-gray-300">{exec.contacted}</p>
                    </div>
                    <div>
                      <p className="text-[10px] text-gray-600">Won</p>
                      <p className="text-sm font-bold text-green-400">{exec.won}</p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      {/* Lead Pipeline + Action Items */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card padding="none">
          <div className="p-5 border-b border-gray-800 flex items-center justify-between">
            <h2 className="section-header">Lead Pipeline</h2>
            <button onClick={() => navigate('/leads')} className="text-xs text-indigo-400 hover:text-indigo-300 flex items-center gap-1">
              Manage <ArrowRight className="w-3 h-3" />
            </button>
          </div>
          <div className="p-5 space-y-3">
            {(['new', 'contacted', 'qualified', 'floor_plan', 'quote_sent'] as const).map(status => {
              const count = leads.filter(l => l.status === status).length
              const cfg = LEAD_STATUS_CONFIG[status]
              const pct = activeLeads.length ? Math.round((count / activeLeads.length) * 100) : 0
              return (
                <div key={status} className="flex items-center gap-3">
                  <span className={`text-xs font-medium w-24 shrink-0 ${cfg.color}`}>{cfg.label}</span>
                  <div className="flex-1 h-1.5 bg-gray-800 rounded-full overflow-hidden">
                    <div className="h-full bg-indigo-500 rounded-full transition-all duration-500" style={{ width: `${pct}%` }} />
                  </div>
                  <span className="text-xs text-gray-500 w-6 text-right shrink-0">{count}</span>
                </div>
              )
            })}
            <div className="pt-2 border-t border-gray-800 flex items-center justify-between text-xs text-gray-600">
              <span>{leads.filter(l => l.status === 'won').length} won all time</span>
              <span>{leads.filter(l => l.status === 'lost').length} lost all time</span>
            </div>
          </div>
        </Card>

        <Card padding="none">
          <div className="p-5 border-b border-gray-800">
            <h2 className="section-header flex items-center gap-2"><AlertTriangle className="w-4 h-4 text-yellow-400" /> Action Required</h2>
          </div>
          <div className="divide-y divide-gray-800 max-h-72 overflow-y-auto">
            {followUpsDue.slice(0, 4).map(l => (
              <div key={l.id} onClick={() => navigate(`/leads/${l.id}`)}
                className="flex items-start gap-3 px-5 py-3 hover:bg-gray-800/50 cursor-pointer">
                <CalendarCheck className="w-4 h-4 text-yellow-400 shrink-0 mt-0.5" />
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-medium text-gray-200 truncate">{l.name}</p>
                  <p className="text-xs text-gray-500">Follow-up overdue · {l.assignedToName || 'Unassigned'}</p>
                </div>
                <ChevronRight className="w-3.5 h-3.5 text-gray-700 ml-auto mt-0.5 shrink-0" />
              </div>
            ))}
            {atRiskProjects.map(p => (
              <div key={p.id} onClick={() => navigate(`/projects/${p.id}`)}
                className="flex items-start gap-3 px-5 py-3 hover:bg-gray-800/50 cursor-pointer">
                <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-medium text-gray-200 truncate">{p.title}</p>
                  <p className="text-xs text-gray-500">{p.riskFlags?.join(' · ')}</p>
                </div>
                <ChevronRight className="w-3.5 h-3.5 text-gray-700 ml-auto mt-0.5 shrink-0" />
              </div>
            ))}
            {overdueInvoices.map(inv => (
              <div key={inv.id} onClick={() => navigate('/projects')}
                className="flex items-start gap-3 px-5 py-3 hover:bg-gray-800/50 cursor-pointer">
                <Clock className="w-4 h-4 text-yellow-400 shrink-0 mt-0.5" />
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-medium text-gray-200 truncate">{inv.customerName || inv.invoiceCode}</p>
                  <p className="text-xs text-gray-500">Invoice overdue — {formatCurrency(inv.balance)}</p>
                </div>
                <ChevronRight className="w-3.5 h-3.5 text-gray-700 ml-auto mt-0.5 shrink-0" />
              </div>
            ))}
            {followUpsDue.length === 0 && atRiskProjects.length === 0 && overdueInvoices.length === 0 && (
              <div className="flex items-center gap-3 px-5 py-6 text-sm text-gray-600">
                <CheckCircle2 className="w-4 h-4 text-green-500" />
                All clear — no urgent actions needed.
              </div>
            )}
          </div>
        </Card>
      </div>

      <div>
        <h2 className="section-header mb-3">Team &amp; field</h2>
        <TeamLocationCard />
      </div>

      {/* Project Health */}
      <Card padding="none">
        <div className="p-5 border-b border-gray-800 flex items-center justify-between">
          <h2 className="section-header">Project Health</h2>
          <button onClick={() => navigate('/projects')} className="text-xs text-indigo-400 hover:text-indigo-300 flex items-center gap-1">
            All <ArrowRight className="w-3 h-3" />
          </button>
        </div>
        <div className="divide-y divide-gray-800">
          {loading ? (
            <div className="p-5 text-center text-sm text-gray-600">Loading…</div>
          ) : projects.slice(0, 6).map(project => (
            <div key={project.id} onClick={() => navigate(`/projects/${project.id}`)}
              className="flex items-center gap-3 px-5 py-3 hover:bg-gray-800/50 cursor-pointer transition-colors">
              <span className={`w-2 h-2 rounded-full shrink-0 ${
                project.riskLevel === 'high' ? 'bg-red-500' : project.riskLevel === 'medium' ? 'bg-yellow-500' : 'bg-green-500'
              }`} />
              <div className="flex-1 min-w-0">
                <p className="text-xs font-medium text-gray-200 truncate">{project.title}</p>
                <p className="text-xs text-gray-600">{project.projectCode}</p>
              </div>
              <Badge color={PROJECT_STATUS_CONFIG[project.status]?.color} bg={PROJECT_STATUS_CONFIG[project.status]?.bg} className="shrink-0">
                {PROJECT_STATUS_CONFIG[project.status]?.label}
              </Badge>
            </div>
          ))}
          {!loading && projects.length === 0 && <div className="p-5 text-sm text-gray-600 text-center">No projects yet</div>}
        </div>
      </Card>
    </div>
  )
}
