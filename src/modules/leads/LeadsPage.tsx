import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { Plus, LayoutGrid, List, Phone, MessageSquare, Calendar, Trash2, Clock, Table2, Search, X } from 'lucide-react'
import { LeadsSpreadsheetView } from './LeadsSpreadsheetView'
import { Button } from '../../components/ui/Button'
import { Badge } from '../../components/ui/Badge'
import { Card } from '../../components/ui/Card'
import { Modal } from '../../components/ui/Modal'
import { EmptyState } from '../../components/ui/EmptyState'
import { LeadForm } from './LeadForm'
import { useAuth } from '../../contexts/AuthContext'
import { useScrollRestoration } from '../../hooks/useScrollRestoration'
import { useFollowUpDue } from '../../hooks/useFollowUpDue'
import { db, collection, query, orderBy, onSnapshot, doc, updateDoc } from '../../lib/firebase'
import toast from 'react-hot-toast'
import { trashItem } from '../../lib/trash'
import { setLeadStatus } from '../../lib/leadStatus'
import {
  cn, LEAD_STATUS_CONFIG, getScoreColor, formatRelative, formatDate,
  formatCurrency, canManageLeads, getLeadFlagColor, LEAD_FLAG_COLOR_STYLES,
} from '../../lib/utils'
import type { Lead, LeadStatus } from '../../types'

const PIPELINE_STAGES: LeadStatus[] = ['new', 'contacted', 'qualified', 'floor_plan', 'quote_sent']
const ALL_STAGES: LeadStatus[] = ['new', 'contacted', 'qualified', 'floor_plan', 'quote_sent', 'won', 'lost']

// Every status the lead page's Update Status offers, in the same order.
const STATUS_CHOICES = Object.keys(LEAD_STATUS_CONFIG) as LeadStatus[]

type ViewMode = 'kanban' | 'list' | 'spreadsheet'

// Names to keep out of the "Assigned To" filter dropdown — stale/duplicate
// values sitting on old leads (e.g. a lowercase "annu" alongside the real
// "Annu") that only clutter the list rather than describing anyone currently
// worth filtering by. Leads assigned to these names still show up under
// "All Employees"; they just aren't offered as their own filter option.
const HIDDEN_EMPLOYEE_OPTIONS = new Set(['Aryan Mehta', 'Purva Raut', 'Vaibhavi', 'annu', 'Jack'])

// Filters live in sessionStorage (not just useState) so switching to another
// tab and back — which unmounts and remounts this page — doesn't silently
// reset "June 2026" back to "All Months" etc. sessionStorage rather than
// localStorage: cleared on tab close, same as the rest of this session's state.
const LEADS_FILTERS_KEY = 'galaxy-leads-filters'

interface StoredLeadsFilters {
  searchQuery: string
  // Empty array = "All Stages". Same checkbox shape as filterPlatform.
  filterStage: LeadStatus[]
  // Empty array = "All Platforms". A plain multi-select rather than a native
  // <select multiple> so picking two or three platforms doesn't need
  // ctrl/cmd-click, which most people never discover.
  filterPlatform: string[]
  // Empty array = "All Employees". Same checkbox shape as filterPlatform.
  filterEmployee: string[]
  filterDate: string
  // YYYY-MM-DD; '' = any. Matches the day a lead was last updated.
  filterUpdated?: string
  // Same shape as filterPlatform: empty array = "All Months". Older sessions
  // stored a single string here ('all' or '2026-10'); see loadStoredLeadsFilters.
  filterMonth: string[]
  sortScore: 'none' | 'high' | 'low'
}

function loadStoredLeadsFilters(): Partial<StoredLeadsFilters> {
  try {
    const stored = JSON.parse(sessionStorage.getItem(LEADS_FILTERS_KEY) || '{}')
    // filterMonth used to be one string ('all' or a month key); upgrade it so a
    // filter saved before the checkbox dropdown doesn't break the new array logic.
    if (typeof stored.filterMonth === 'string') {
      stored.filterMonth = stored.filterMonth === 'all' ? [] : [stored.filterMonth]
    }
    // filterStage was a single value ('all' or a stage) before the checkbox dropdown.
    if (typeof stored.filterStage === 'string') {
      stored.filterStage = stored.filterStage === 'all' ? [] : [stored.filterStage]
    }
    // filterEmployee was a single string ('all' or a name) before the checkbox dropdown.
    if (typeof stored.filterEmployee === 'string') {
      stored.filterEmployee = stored.filterEmployee === 'all' ? [] : [stored.filterEmployee]
    }
    return stored
  } catch {
    return {}
  }
}

// ─── Multi-Select (checkbox dropdown) ──────────────────────────────────────────

interface MultiSelectOption { value: string; label: string }

function MultiSelect({ options, selected, onChange, allLabel, noun }: {
  options: MultiSelectOption[]
  selected: string[]
  onChange: (next: string[]) => void
  allLabel: string
  noun: string
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function onOutside(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onOutside)
    return () => document.removeEventListener('mousedown', onOutside)
  }, [open])

  const toggle = (v: string) => {
    onChange(selected.includes(v) ? selected.filter(s => s !== v) : [...selected, v])
  }

  const label = selected.length === 0
    ? allLabel
    : selected.length === 1
      ? options.find(o => o.value === selected[0])?.label ?? selected[0]
      : `${selected.length} ${noun}`

  return (
    <div className="relative" ref={wrapRef}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="bg-gray-800 border border-gray-700 text-sm text-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:border-indigo-500 cursor-pointer capitalize min-w-[10rem] text-left flex items-center justify-between gap-2"
      >
        <span className="truncate">{label}</span>
        <span className="text-gray-500 text-[10px] shrink-0">▾</span>
      </button>

      {open && (
        // leads-filter-panel uses its own solid colours (see index.css). Theme
        // overrides turn bg-gray-800 semi-transparent, which let rows show through.
        <div className="leads-filter-panel absolute z-30 mt-1 min-w-[13rem] max-h-72 overflow-y-auto rounded-lg border shadow-xl py-1">
          <label className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer">
            <input type="checkbox" checked={selected.length === 0} onChange={() => onChange([])} className="accent-indigo-500" />
            {allLabel}
          </label>
          <div className="leads-filter-divider my-1" />
          {options.map(o => (
            <label key={o.value} className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer capitalize">
              <input type="checkbox" checked={selected.includes(o.value)} onChange={() => toggle(o.value)} className="accent-indigo-500" />
              {o.label}
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

export function LeadsPage() {
  const navigate = useNavigate()
  const { user, role, isAdmin } = useAuth()
  const { due: dueFollowUps } = useFollowUpDue()
  const [leads, setLeads] = useState<Lead[]>([])
  const [loading, setLoading] = useState(true)
  const [viewMode, setViewMode] = useState<ViewMode>('list')
  const [showForm, setShowForm] = useState(false)
  // List view scrolls this inner box, not <main> — without its own
  // restoration call, coming back from a lead's detail page always landed
  // at the top of the list regardless of where you'd scrolled to.
  const listScrollRef = useScrollRestoration('leads-list-table')
  const [searchQuery, setSearchQuery] = useState(() => loadStoredLeadsFilters().searchQuery ?? '')
  const [filterStage, setFilterStage] = useState<LeadStatus[]>(() => loadStoredLeadsFilters().filterStage ?? [])
  const [filterPlatform, setFilterPlatform] = useState<string[]>(() => loadStoredLeadsFilters().filterPlatform ?? [])
  const [filterEmployee, setFilterEmployee] = useState<string[]>(() => loadStoredLeadsFilters().filterEmployee ?? [])
  const [filterDate, setFilterDate] = useState<string>(() => loadStoredLeadsFilters().filterDate ?? '')
  const [filterUpdated, setFilterUpdated] = useState<string>(() => loadStoredLeadsFilters().filterUpdated ?? '')
  const [filterMonth, setFilterMonth] = useState<string[]>(() => loadStoredLeadsFilters().filterMonth ?? [])
  const [sortScore, setSortScore] = useState<'none' | 'high' | 'low'>(() => loadStoredLeadsFilters().sortScore ?? 'none')
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  // Persist whenever any filter changes, so remounting this page (e.g. after
  // switching to another tab and back) restores exactly what was selected.
  useEffect(() => {
    const toStore: StoredLeadsFilters = {
      searchQuery, filterStage, filterPlatform, filterEmployee, filterDate, filterUpdated, filterMonth, sortScore,
    }
    try {
      sessionStorage.setItem(LEADS_FILTERS_KEY, JSON.stringify(toStore))
    } catch {
      // sessionStorage unavailable (private mode etc.) — filters just won't persist
    }
  }, [searchQuery, filterStage, filterPlatform, filterEmployee, filterDate, filterUpdated, filterMonth, sortScore])

  const canCreate = role ? canManageLeads(role) : false

  async function handleDelete(id: string, e: React.MouseEvent) {
    e.stopPropagation()
    if (confirmDelete === id) {
      await trashItem('leads', id, user?.id ?? '', user?.name ?? 'Unknown')
      setConfirmDelete(null)
    } else {
      setConfirmDelete(id)
    }
  }

  useEffect(() => {
    if (!user || !role) return

    // Ordered by createdAt, not updatedAt — editing a lead (e.g. logging a
    // follow-up) must not shuffle it to the top of the list. Date Added stays
    // fixed for a lead's whole life; Last Updated is still shown as a column,
    // it just doesn't drive the order.
    //
    // No limit() here — there used to be a limit(500), which silently hid
    // every lead older than the 500 most recently created ones from this
    // page (list, spreadsheet, search, filters, all of it), while the
    // duplicate-phone check in LeadForm queries the whole collection with no
    // such cap. That mismatch is exactly what made "phone already used by
    // lead X" errors reference leads nobody could find or edit anywhere in
    // the UI — the lead was real, just past the cutoff.
    const q = query(collection(db, 'leads'), orderBy('createdAt', 'desc'))
    const unsub = onSnapshot(q, snap => {
      setLeads(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Lead).filter(l => (l as any).businessType !== 'b2b'))
      setLoading(false)
    }, err => {
      console.error(err)
      setLoading(false)
    })

    return unsub
  }, [user, role])

  // Leads whose assignee is a differently-spelled "Ketan Shah" (e.g. capitalised)
  // — one click renames them to the canonical lowercase "ketan shah".
  const KETAN = 'ketan shah'
  const ketanVariants = useMemo(
    () => leads.filter(l => l.assignedToName && l.assignedToName.trim().toLowerCase() === KETAN && l.assignedToName !== KETAN),
    [leads],
  )
  const [mergingKetan, setMergingKetan] = useState(false)
  async function mergeKetan() {
    setMergingKetan(true)
    try {
      for (const l of ketanVariants) await updateDoc(doc(db, 'leads', l.id), { assignedToName: KETAN })
      toast.success(`${ketanVariants.length} leads renamed to "ketan shah"`)
    } catch (e) {
      console.error(e)
      toast.error('Failed to update — try again')
    } finally { setMergingKetan(false) }
  }

  const platformOptions = useMemo(() => {
    const seen = new Set<string>()
    leads.forEach(l => { if (l.source) seen.add(l.source) })
    return Array.from(seen).sort()
  }, [leads])

  const employeeOptions = useMemo(() => {
    // De-duplicated case-insensitively ("ketan shah" / "Ketan Shah " are one person).
    // The "Ketan Shah" tier is also a valid employee filter value.
    const seen = new Map<string, string>()
    const add = (name?: string | null) => {
      const t = name?.trim()
      if (t && !seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t)
    }
    leads.forEach(l => {
      if (l.assignedToName && !HIDDEN_EMPLOYEE_OPTIONS.has(l.assignedToName)) add(l.assignedToName)
      if (l.tier === 'Ketan Shah') add(l.tier)
    })
    return Array.from(seen.values()).sort()
  }, [leads])

  // Month options derived from createdAt of all leads, sorted newest first
  const monthOptions = useMemo(() => {
    const seen = new Map<string, string>() // key: "2025-05", label: "May 2025"
    leads.forEach(l => {
      const ts = l.createdAt as any
      const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
      if (!seen.has(key)) {
        seen.set(key, d.toLocaleString('en-IN', { month: 'long', year: 'numeric' }))
      }
    })
    return Array.from(seen.entries()).sort((a, b) => b[0].localeCompare(a[0]))
  }, [leads])

  const getLeadMonth = (lead: Lead): string => {
    const ts = lead.createdAt as any
    const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  }

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    let list = leads.filter(l => {
      const matchStage = filterStage.length === 0 || filterStage.includes(l.status)
      const matchPlatform = filterPlatform.length === 0 || filterPlatform.includes(l.source)
      // Assigned-to OR tier, so leads tagged "(Ketan Shah)" show up too
      const emps = filterEmployee.map(e => e.trim().toLowerCase())
      const matchEmployee = emps.length === 0
        || emps.includes(l.assignedToName?.trim().toLowerCase() ?? '')
        || emps.includes(l.tier?.trim().toLowerCase() ?? '')
      const matchDate = !filterDate || (() => {
        const ts = l.createdAt as any
        const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
        return d.toISOString().slice(0, 10) === filterDate
      })()
      const matchUpdated = !filterUpdated || (() => {
        const ts = l.updatedAt as any
        const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
        if (isNaN(d.getTime())) return false
        // compare in the user's local day, not UTC
        const local = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
        return local === filterUpdated
      })()
      const matchMonth = filterMonth.length === 0 || filterMonth.includes(getLeadMonth(l))
      const matchSearch = !q || [l.name, l.phone, l.email, l.whatsapp, l.address, l.assignedToName, l.source]
        .some(field => field?.toLowerCase().includes(q))
      return matchStage && matchPlatform && matchEmployee && matchDate && matchUpdated && matchMonth && matchSearch
    })
    if (sortScore === 'high') list = [...list].sort((a, b) => b.aiScore - a.aiScore)
    else if (sortScore === 'low') list = [...list].sort((a, b) => a.aiScore - b.aiScore)
    return list
  }, [leads, searchQuery, filterStage, filterPlatform, filterEmployee, filterDate, filterUpdated, filterMonth, sortScore])

  return (
    <div className="space-y-5">
      {/* Page Header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="page-title">Lead Management</h1>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" data-tour="follow-ups" icon={<Clock className="w-4 h-4" />} onClick={() => navigate('/follow-ups')}>
            Demo Done
          </Button>
          <Button
            variant="secondary"
            icon={<Clock className="w-4 h-4" />}
            onClick={() => navigate('/follow-ups-live')}
            className="relative"
          >
            Follow-up
            {dueFollowUps.length > 0 && (
              <span
                className="absolute -top-2 -right-2 min-w-[18px] h-[18px] px-1 rounded-full bg-red-500 text-white text-[10px] font-bold flex items-center justify-center border-2 border-gray-950"
              >
                {dueFollowUps.length > 99 ? '99+' : dueFollowUps.length}
              </span>
            )}
          </Button>
          {canCreate && (
            <Button data-tour="add-lead" onClick={() => setShowForm(true)} icon={<Plus className="w-4 h-4" />}>
              New Lead
            </Button>
          )}
        </div>
      </div>

      {/* Row-color key — same colors LeadsSpreadsheetView / Kanban use */}
      <div className="flex items-center flex-wrap gap-x-4 gap-y-1 text-xs text-white -mt-3">
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full" style={{ background: '#ef4444' }} />Not required</span>
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full" style={{ background: '#f59e0b' }} />Follow-up due now</span>
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full" style={{ background: '#3b82f6' }} />Follow-up scheduled</span>
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full" style={{ background: '#22c55e' }} />Demo given</span>
      </div>

      {role === 'super_admin' && ketanVariants.length > 0 && (
        <div className="flex items-center gap-3 rounded-lg border border-amber-600/40 bg-amber-900/20 px-4 py-2 text-sm text-amber-200">
          <span>{ketanVariants.length} leads are assigned to "Ketan Shah" (capital letters) instead of "ketan shah".</span>
          <Button variant="secondary" onClick={mergeKetan} disabled={mergingKetan}>
            {mergingKetan ? 'Updating…' : 'Merge into "ketan shah"'}
          </Button>
        </div>
      )}

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-3">
        {/* Search */}
        <div className="relative">
          <Search className="w-4 h-4 text-gray-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            placeholder="Search leads…"
            className="bg-gray-800 border border-gray-700 text-sm text-gray-300 rounded-lg pl-9 pr-8 py-2 w-56 focus:outline-none focus:border-indigo-500"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-500 hover:text-gray-300"
              title="Clear search"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Stage dropdown */}
        {/* Stage dropdown — checkbox multi-select, same as platform. */}
        <MultiSelect
          options={ALL_STAGES.map(s => ({ value: s, label: LEAD_STATUS_CONFIG[s].label }))}
          selected={filterStage}
          onChange={next => setFilterStage(next as LeadStatus[])}
          allLabel="All Stages"
          noun="stages"
        />

        {/* Platform dropdown — multi-select, so two or three platforms can be
            picked at once instead of only one at a time. */}
        <MultiSelect
          options={platformOptions.map(p => ({ value: p, label: p.replace(/_/g, ' ') }))}
          selected={filterPlatform}
          onChange={setFilterPlatform}
          allLabel="All Platforms"
          noun="platforms"
        />

        {/* Employee dropdown */}
<MultiSelect
          options={employeeOptions.map(emp => ({ value: emp, label: emp }))}
          selected={filterEmployee}
          onChange={setFilterEmployee}
          allLabel="All Employees"
          noun="employees"
        />

        {/* Month filter — checkbox multi-select, same as Platform, so several
            months can be combined (e.g. Sep + Oct). */}
        <MultiSelect
          options={monthOptions.map(([key, label]) => ({ value: key, label }))}
          selected={filterMonth}
          onChange={setFilterMonth}
          allLabel="All Months"
          noun="months"
        />

        {/* Score sort */}
        <select
          value={sortScore}
          onChange={e => setSortScore(e.target.value as 'none' | 'high' | 'low')}
          className="bg-gray-800 border border-gray-700 text-sm text-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:border-indigo-500 cursor-pointer"
        >
          <option value="none">Score: Default</option>
          <option value="high">Score: High → Low</option>
          <option value="low">Score: Low → High</option>
        </select>

        {/* Last updated filter — pick yesterday, the day before, etc. */}
        <div className="relative flex items-center gap-1.5">
          <span className="text-xs text-gray-500 whitespace-nowrap">Last updated</span>
          <input
            type="date"
            value={filterUpdated}
            onChange={e => setFilterUpdated(e.target.value)}
            className="bg-gray-800 border border-gray-700 text-sm text-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:border-indigo-500 cursor-pointer"
          />
          {filterUpdated && (
            <button
              onClick={() => setFilterUpdated('')}
              className="absolute right-9 top-1/2 -translate-y-1/2 text-gray-500 hover:text-gray-300 text-xs"
              title="Clear last updated date"
            >✕</button>
          )}
        </div>

        {/* Date added filter */}
        <div className="relative">
          <input
            type="date"
            value={filterDate}
            onChange={e => setFilterDate(e.target.value)}
            className="bg-gray-800 border border-gray-700 text-sm text-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:border-indigo-500 cursor-pointer"
          />
          {filterDate && (
            <button
              onClick={() => setFilterDate('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500 hover:text-gray-300 text-xs"
              title="Clear date"
            >✕</button>
          )}
        </div>

        <div className="flex items-center gap-1 ml-auto bg-gray-800 rounded-lg p-1">
          <button
            onClick={() => setViewMode('kanban')}
            className={cn('p-1.5 rounded', viewMode === 'kanban' ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300')}
            title="Kanban view"
          >
            <LayoutGrid className="w-4 h-4" />
          </button>
          <button
            onClick={() => setViewMode('list')}
            className={cn('p-1.5 rounded', viewMode === 'list' ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300')}
            title="List view"
          >
            <List className="w-4 h-4" />
          </button>
          <button
            onClick={() => setViewMode('spreadsheet')}
            className={cn('p-1.5 rounded', viewMode === 'spreadsheet' ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300')}
            title="Spreadsheet view"
          >
            <Table2 className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Kanban View */}
      {viewMode === 'kanban' && (
        <div className="flex gap-4 overflow-x-auto pb-4">
          {(PIPELINE_STAGES.filter(s => filterStage.includes(s)).length > 0
            ? PIPELINE_STAGES.filter(s => filterStage.includes(s))
            : PIPELINE_STAGES
          ).map(status => {
            const stageLeads = filtered.filter(l => l.status === status)
            const cfg = LEAD_STATUS_CONFIG[status]
            return (
              <div key={status} className="flex-shrink-0 w-72">
                <div className="flex items-center justify-between mb-3 px-1">
                  <div className="flex items-center gap-2">
                    <span className={`text-xs font-semibold uppercase tracking-wider ${cfg.color}`}>{cfg.label}</span>
                    <span className="text-xs bg-gray-800 text-gray-500 rounded-full px-2 py-0.5">{stageLeads.length}</span>
                  </div>
                </div>
                <div className="space-y-2 kanban-col">
                  {stageLeads.map(lead => (
                    <LeadKanbanCard key={lead.id} lead={lead} onClick={() => navigate(`/leads/${lead.id}`)} />
                  ))}
                  {stageLeads.length === 0 && (
                    <div className="border-2 border-dashed border-gray-800 rounded-xl py-8 text-center text-xs text-gray-700">
                      No leads here
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* List View */}
      {viewMode === 'list' && (
        <div className="space-y-4">
          {loading && (
            <Card padding="none">
              <div className="px-4 py-8 text-center text-sm text-gray-600">Loading…</div>
            </Card>
          )}
          {!loading && filtered.length === 0 && (
            <EmptyState
              title="No leads found"
              description={searchQuery || filterStage.length > 0 || filterPlatform.length > 0 || filterEmployee.length > 0 || filterDate || filterUpdated || filterMonth.length > 0 ? 'Try adjusting the filters.' : 'Add your first lead to get started.'}
              action={canCreate ? { label: 'Add Lead', onClick: () => setShowForm(true), icon: <Plus className="w-4 h-4" /> } : undefined}
            />
          )}
          {!loading && filtered.length > 0 && (
            <Card padding="none">
              {/* The table scrolls inside its own box rather than growing down the
                  page. With 150+ leads the horizontal scrollbar used to sit below
                  every row, so reaching the right-hand columns meant scrolling to
                  the very bottom first. Capping the height to the viewport keeps
                  that scrollbar on screen at all times. */}
              <div ref={listScrollRef} className="overflow-auto table-scroll max-h-[calc(100vh-18rem)] min-h-[20rem]">
                <table className="w-full text-sm">
                  {/* Sticky so the column names stay put now that the rows scroll
                      within the box instead of with the page. */}
                  <thead className="sticky top-0 z-10" style={{ background: 'var(--app-bg)' }}>
                    <tr className="border-b border-gray-800">
                      {['Name', 'Phone', 'Source', 'Status', 'Score', 'Demo', 'Assigned To', 'Date Added', 'Last Updated', ''].map(h => (
                        <th key={h} className="text-left text-xs font-medium text-gray-500 uppercase tracking-wider px-4 py-3">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-800" data-tour="lead-rows">
                    {filtered.map((lead, idx) => {
                      const flagColor = getLeadFlagColor(lead)
                      return (
                      <tr
                        key={lead.id}
                        data-tour={idx === 0 ? 'lead-row' : undefined}
                        onClick={() => navigate(`/leads/${lead.id}`)}
                        title={
                          flagColor === 'red' ? 'Not required / negative note'
                          : flagColor === 'orange' ? 'Follow-up due now'
                          : flagColor === 'blue' ? 'Follow-up scheduled'
                          : flagColor === 'green' ? 'Demo given'
                          : undefined
                        }
                        className="hover:bg-gray-800/50 cursor-pointer transition-colors"
                        style={flagColor ? LEAD_FLAG_COLOR_STYLES[flagColor] : undefined}
                      >
                        <td className="px-4 py-3">
                          <div className="font-medium text-gray-200">{lead.name}</div>
                          {lead.address && <div className="text-xs text-gray-500 truncate max-w-36">{lead.address}</div>}
                        </td>
                        <td className="px-4 py-3 text-gray-400">
                          <span>{lead.phone}</span>
                          {lead.tier && <span className="ml-1.5 text-[10px] font-semibold text-gold-400">({lead.tier})</span>}
                        </td>
                        <td className="px-4 py-3 text-gray-400 capitalize">{lead.source?.replace('_', ' ')}</td>
                        <td className="px-4 py-3">
                          {canCreate ? (
                            <select
                              value={lead.status}
                              onClick={e => e.stopPropagation()}
                              onChange={async e => {
                                e.stopPropagation()
                                try {
                                  await setLeadStatus(lead.id, e.target.value as LeadStatus, { id: user?.id, name: user?.name })
                                  toast.success('Status updated')
                                } catch {
                                  toast.error('Update failed')
                                }
                              }}
                              title="Change status"
                              className={cn(
                                'text-xs font-medium rounded px-1.5 py-1 border border-transparent hover:border-gray-600 focus:border-gray-500 focus:outline-none cursor-pointer',
                                LEAD_STATUS_CONFIG[lead.status]?.color, LEAD_STATUS_CONFIG[lead.status]?.bg,
                              )}
                            >
                              {STATUS_CHOICES.map(s => (
                                <option key={s} value={s} className="bg-gray-900 text-gray-200">{LEAD_STATUS_CONFIG[s].label}</option>
                              ))}
                            </select>
                          ) : (
                            <Badge color={LEAD_STATUS_CONFIG[lead.status]?.color} bg={LEAD_STATUS_CONFIG[lead.status]?.bg}>
                              {LEAD_STATUS_CONFIG[lead.status]?.label}
                            </Badge>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <span className={`font-bold ${getScoreColor(lead.aiScore)}`}>{lead.aiScore}</span>
                        </td>
                        <td className="px-4 py-3">
                          {lead.demoGiven
                            ? <span className="text-xs text-indigo-400 bg-indigo-900/30 px-2 py-0.5 rounded">Yes</span>
                            : <span className="text-xs text-gray-600">No</span>}
                        </td>
                        <td className="px-4 py-3 text-gray-400">{lead.assignedToName || '—'}</td>
                        <td className="px-4 py-3 text-gray-500 text-xs">{formatDate(lead.createdAt)}</td>
                        <td className="px-4 py-3 text-gray-600 text-xs">{formatRelative(lead.updatedAt)}</td>
                        <td className="px-4 py-3 text-right">
                          <div className="flex items-center gap-2 justify-end">
                            <a href={`tel:${lead.phone}`} onClick={e => e.stopPropagation()}
                              className="text-gray-600 hover:text-gray-300 p-1" title={`Call ${lead.phone}`}>
                              <Phone className="w-3.5 h-3.5" />
                            </a>
                            <a href={`https://wa.me/91${(lead.phone ?? '').replace(/\D/g, '')}`}
                              target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}
                              className="text-gray-600 hover:text-green-400 p-1" title="WhatsApp">
                              <MessageSquare className="w-3.5 h-3.5" />
                            </a>
                            {isAdmin && (
                              confirmDelete === lead.id ? (
                                <button onClick={e => handleDelete(lead.id, e)}
                                  className="text-xs px-2 py-1 rounded bg-red-600 text-white hover:bg-red-700">
                                  Confirm?
                                </button>
                              ) : (
                                <button onClick={e => handleDelete(lead.id, e)}
                                  className="p-1 text-gray-700 hover:text-red-400 transition-colors">
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )
                            )}
                          </div>
                        </td>
                      </tr>
                    )})}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </div>
      )}

      {/* Spreadsheet View */}
      {viewMode === 'spreadsheet' && (
        <LeadsSpreadsheetView
          leads={filtered}
          loading={loading}
          canEdit={canCreate}
        />
      )}

      {/* Total leads for the selected month (or overall, when "All Months" is picked) */}
      <div className="flex gap-4">
        <span className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium bg-green-900/30 text-green-400">
          {filtered.length} {filtered.length === 1 ? 'lead' : 'leads'}
          {filterMonth.length === 0
            ? ' total'
            : filterMonth.length === 1
              ? ` in ${monthOptions.find(([key]) => key === filterMonth[0])?.[1] ?? 'this month'}`
              : ` in ${filterMonth.length} months`}
        </span>
      </div>

      {/* New Lead Modal */}
      <Modal
        open={showForm}
        onClose={() => setShowForm(false)}
        title="Add New Lead"
        description="Enter the lead's details below."
        size="lg"
      >
        <LeadForm onSuccess={() => setShowForm(false)} onCancel={() => setShowForm(false)} />
      </Modal>
    </div>
  )
}

function LeadKanbanCard({ lead, onClick }: { lead: Lead; onClick: () => void }) {
  const flagColor = getLeadFlagColor(lead)
  return (
    <div
      onClick={onClick}
      className="pipeline-card"
      title={
        flagColor === 'red' ? 'Not required / negative note'
        : flagColor === 'orange' ? 'Follow-up due now'
        : flagColor === 'blue' ? 'Follow-up scheduled'
        : flagColor === 'green' ? 'Demo given'
        : undefined
      }
      style={flagColor ? { borderLeft: LEAD_FLAG_COLOR_STYLES[flagColor].borderLeft } : undefined}
    >
      <div className="flex items-start justify-between gap-2 mb-2">
        <div>
          <p className="text-sm font-semibold text-gray-100">{lead.name}</p>
          <p className="text-xs text-gray-500">{lead.phone}</p>
        </div>
        <span className={`text-xs font-bold shrink-0 ${getScoreColor(lead.aiScore)}`}>
          {lead.aiScore}
        </span>
      </div>

      <div className="flex items-center gap-2 flex-wrap mt-3">
        <span className="text-xs text-gray-600 capitalize bg-gray-800 px-2 py-0.5 rounded">
          {lead.source?.replace('_', ' ')}
        </span>
        {lead.estimatedBudget && (
          <span className="text-xs text-gray-600 bg-gray-800 px-2 py-0.5 rounded">
            {formatCurrency(lead.estimatedBudget)}
          </span>
        )}
        {lead.floorPlanUrl && (
          <span className="text-xs text-green-400 bg-green-900/30 px-2 py-0.5 rounded">
            Floor plan ✓
          </span>
        )}
        {lead.demoGiven && (
          <span className="text-xs text-indigo-400 bg-indigo-900/30 px-2 py-0.5 rounded">
            Demo ✓
          </span>
        )}
      </div>

      {lead.nextFollowUp && (
        <div className={`flex items-center gap-1 mt-2 text-xs ${flagColor === 'orange' ? 'text-orange-400' : flagColor === 'blue' ? 'text-blue-400' : 'text-yellow-400'}`}>
          <Calendar className="w-3 h-3" />
          {formatRelative(lead.nextFollowUp)}
        </div>
      )}

      <div className="mt-2 text-xs text-gray-700">{formatRelative(lead.updatedAt)}</div>
    </div>
  )
}
