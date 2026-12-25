import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { format, formatDistanceToNow, isToday, isYesterday } from 'date-fns'
import { Timestamp } from 'firebase/firestore'
import type { Lead, LeadStatus, QuotationStatus, ProjectStatus, MilestoneStatus, InvoiceStatus, UserRole, RiskLevel } from '../types'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

// Chromium's native file-picker dialog (opened by <input type="file">) leaves the page
// behind it un-repainted on some laptops/GPU drivers — the layout is correct in the DOM,
// but the screen shows stale/blank pixels until something forces a reflow (scrolling,
// resizing, or navigating away and back). Nudging the main scroll container's scrollTop
// after an upload finishes forces that reflow without any visible jump.
export function nudgeRepaint() {
  requestAnimationFrame(() => {
    const main = document.querySelector('main')
    if (!main) return
    const y = main.scrollTop
    main.scrollTop = y + 1
    requestAnimationFrame(() => { main.scrollTop = y })
  })
}

// ─── Date Formatting ───────────────────────────────────────────────────────────

export function toDate(value: Timestamp | Date | string | undefined | null): Date | null {
  if (!value) return null
  if (value instanceof Timestamp) return value.toDate()
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value
  const d = new Date(value as string)
  return isNaN(d.getTime()) ? null : d
}

export function formatDate(value: Timestamp | Date | string | undefined | null, fmt = 'dd MMM yyyy'): string {
  const d = toDate(value)
  if (!d) return '—'
  return format(d, fmt)
}

export function formatDateTime(value: Timestamp | Date | string | undefined | null): string {
  const d = toDate(value)
  if (!d) return '—'
  return format(d, 'dd MMM yyyy, hh:mm a')
}

export function formatRelative(value: Timestamp | Date | string | undefined | null): string {
  const d = toDate(value)
  if (!d) return '—'
  if (isToday(d)) return `Today ${format(d, 'hh:mm a')}`
  if (isYesterday(d)) return `Yesterday ${format(d, 'hh:mm a')}`
  return formatDistanceToNow(d, { addSuffix: true })
}

// ─── Currency ──────────────────────────────────────────────────────────────────

export function formatCurrency(amount: number | undefined | null): string {
  if (amount === undefined || amount === null) return '₹0'
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(amount)
}

export function formatCurrencyShort(amount: number): string {
  if (amount >= 10_00_000) return `₹${(amount / 10_00_000).toFixed(1)}L`
  if (amount >= 1_00_000) return `₹${(amount / 1_00_000).toFixed(1)}L`
  if (amount >= 1_000) return `₹${(amount / 1_000).toFixed(0)}K`
  return `₹${amount}`
}

// ─── Status Labels & Colors ────────────────────────────────────────────────────

export const LEAD_STATUS_CONFIG: Record<LeadStatus, { label: string; color: string; bg: string }> = {
  new:         { label: 'New',           color: 'text-blue-400',   bg: 'bg-blue-900/30' },
  contacted:   { label: 'Contacted',     color: 'text-cyan-400',   bg: 'bg-cyan-900/30' },
  qualified:   { label: 'Qualified',     color: 'text-indigo-400', bg: 'bg-indigo-900/30' },
  floor_plan:  { label: 'Floor Plan',    color: 'text-violet-400', bg: 'bg-violet-900/30' },
  demo:        { label: 'Demo',          color: 'text-purple-400', bg: 'bg-purple-900/30' },
  quote_sent:  { label: 'Quote Sent',    color: 'text-yellow-400', bg: 'bg-yellow-900/30' },
  won:         { label: 'Confirm',        color: 'text-green-400',  bg: 'bg-green-900/30' },
  lost:        { label: 'Not Required',  color: 'text-red-400',    bg: 'bg-red-900/30' },
}

export const QUOTATION_STATUS_CONFIG: Record<QuotationStatus, { label: string; color: string; bg: string }> = {
  draft:               { label: 'Draft',              color: 'text-gray-400',   bg: 'bg-gray-800' },
  pending_approval:    { label: 'Pending Approval',   color: 'text-yellow-400', bg: 'bg-yellow-900/30' },
  approved:            { label: 'Approved',           color: 'text-green-400',  bg: 'bg-green-900/30' },
  management_approved: { label: 'Mgmt Approved',      color: 'text-green-400',  bg: 'bg-green-900/30' },
  sent_to_customer:    { label: 'Sent to Customer',   color: 'text-blue-400',   bg: 'bg-blue-900/30' },
  customer_approved:   { label: 'Customer Approved',  color: 'text-emerald-400',bg: 'bg-emerald-900/30' },
  rejected:            { label: 'Rejected',           color: 'text-red-400',    bg: 'bg-red-900/30' },
  revision_required:   { label: 'Revision Required',  color: 'text-orange-400', bg: 'bg-orange-900/30' },
}

export const PROJECT_STATUS_CONFIG: Record<ProjectStatus, { label: string; color: string; bg: string }> = {
  planning:    { label: 'Planning',     color: 'text-blue-400',   bg: 'bg-blue-900/30' },
  in_progress: { label: 'In Progress',  color: 'text-indigo-400', bg: 'bg-indigo-900/30' },
  on_hold:     { label: 'On Hold',      color: 'text-yellow-400', bg: 'bg-yellow-900/30' },
  completed:   { label: 'Completed',    color: 'text-green-400',  bg: 'bg-green-900/30' },
  cancelled:   { label: 'Cancelled',    color: 'text-red-400',    bg: 'bg-red-900/30' },
}

export const MILESTONE_STATUS_CONFIG: Record<MilestoneStatus, { label: string; color: string; dot: string }> = {
  pending:     { label: 'Pending',     color: 'text-gray-400',   dot: 'bg-gray-500' },
  in_progress: { label: 'In Progress', color: 'text-indigo-400', dot: 'bg-indigo-500' },
  completed:   { label: 'Completed',   color: 'text-green-400',  dot: 'bg-green-500' },
  overdue:     { label: 'Overdue',     color: 'text-red-400',    dot: 'bg-red-500' },
}

export const INVOICE_STATUS_CONFIG: Record<InvoiceStatus, { label: string; color: string; bg: string }> = {
  draft:           { label: 'Draft',            color: 'text-gray-400',    bg: 'bg-gray-800' },
  sent:            { label: 'Sent',             color: 'text-blue-400',    bg: 'bg-blue-900/30' },
  partially_paid:  { label: 'Partially Paid',   color: 'text-yellow-400',  bg: 'bg-yellow-900/30' },
  paid:            { label: 'Paid',             color: 'text-green-400',   bg: 'bg-green-900/30' },
  overdue:         { label: 'Overdue',          color: 'text-red-400',     bg: 'bg-red-900/30' },
}

export const RISK_CONFIG: Record<RiskLevel, { label: string; color: string; dot: string }> = {
  low:    { label: 'Low Risk',    color: 'text-green-400',  dot: 'bg-green-500' },
  medium: { label: 'Medium Risk', color: 'text-yellow-400', dot: 'bg-yellow-500' },
  high:   { label: 'High Risk',   color: 'text-red-400',    dot: 'bg-red-500' },
}

// ─── AI Score Color ────────────────────────────────────────────────────────────

export function getScoreColor(score: number): string {
  if (score >= 75) return 'text-green-400'
  if (score >= 50) return 'text-yellow-400'
  if (score >= 25) return 'text-orange-400'
  return 'text-red-400'
}

export function getScoreBg(score: number): string {
  if (score >= 75) return 'bg-green-900/30'
  if (score >= 50) return 'bg-yellow-900/30'
  if (score >= 25) return 'bg-orange-900/30'
  return 'bg-red-900/30'
}

// ─── Role Labels ───────────────────────────────────────────────────────────────

export const ROLE_LABELS: Record<UserRole, string> = {
  super_admin:     'Super Admin',
  management:      'Management',
  dept_head:       'Department Head',
  bd_exec:         'BD Executive',
  project_manager: 'Project Manager',
  marketing:       'Marketing',
  ai_team:         'AI Team',
  hr:              'HR',
  accounts:        'Accounts',
  galaxy:          'Galaxy CRM',
  topz:            'Topz Cab',
  pending:         'Pending Approval',
}

// ─── Permissions ───────────────────────────────────────────────────────────────

export function canAccess(role: UserRole, module: string): boolean {
  const fullAccess: UserRole[] = ['super_admin', 'management', 'ai_team', 'galaxy']
  if (fullAccess.includes(role)) return true

  const moduleAccess: Record<string, UserRole[]> = {
    // BD only
    leads:           ['bd_exec', 'dept_head'],
    'b2b-campaign':  ['bd_exec', 'dept_head'],
    partners:        ['bd_exec', 'dept_head'],
    'follow-ups':    ['bd_exec', 'dept_head'],
    // PM only
    customers:       ['project_manager', 'dept_head', 'bd_exec'],
    quotations:      ['project_manager', 'dept_head'],
    projects:        ['project_manager', 'dept_head'],
    // Everyone
    'daily-reports': ['bd_exec', 'project_manager', 'marketing', 'dept_head'],
    'demo-log':      ['bd_exec', 'project_manager', 'marketing', 'dept_head'],
    // Krish's digital twin: sales know-how for every working role.
    'digital-twin':  ['bd_exec', 'project_manager', 'marketing', 'dept_head', 'hr', 'accounts'],
    notifications:   ['bd_exec', 'project_manager', 'marketing', 'dept_head'],
    // Role-specific
    'content-studio':['marketing'],
    inventory:       ['dept_head', 'project_manager'],
    hr:              ['hr'],
    // The accounts department. Dept heads are included because they sign off
    // on what accounts issues; nobody else has business seeing draft invoices.
    accounts:        ['accounts', 'dept_head'],
    settings:        [],  // super_admin & ai_team only (handled by fullAccess above)
  }

  return moduleAccess[module]?.includes(role) ?? false
}

export function canManageLeads(role: UserRole): boolean {
  return ['super_admin', 'management', 'dept_head', 'bd_exec'].includes(role)
}

export function canManageProjects(role: UserRole): boolean {
  return ['super_admin', 'management', 'dept_head', 'project_manager'].includes(role)
}

export function canApprove(role: UserRole): boolean {
  return ['super_admin', 'management'].includes(role)
}

// ─── Misc Helpers ──────────────────────────────────────────────────────────────

export function getInitials(name: string): string {
  return name
    .split(' ')
    .map((n) => n[0])
    .join('')
    .toUpperCase()
    .slice(0, 2)
}

export function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str
  return str.slice(0, maxLen) + '…'
}

export function generateInvoiceCode(seq: number): string {
  return `GHA-INV-${new Date().getFullYear()}-${String(seq).padStart(3, '0')}`
}

export function getMonthKey(value: Timestamp | Date | string | undefined | null): string {
  const d = toDate(value)
  if (!d) return 'unknown'
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

export function getMonthLabel(value: Timestamp | Date | string | undefined | null): string {
  const d = toDate(value)
  if (!d) return '—'
  return d.toLocaleString('en-IN', { month: 'long', year: 'numeric' })
}

// ─── Lead scoring ──────────────────────────────────────────────────────────────
//
// Score = base 10 + source bonus + pipeline stage. It is worked out fresh from the
// lead's *current* stage every time (nothing accumulates), so moving a lead back a
// stage takes the points back off.
//
//   base                         10
//   source bonus                 0–8   (see SOURCE_SCORE)
//   stage (Status dropdown)      0–75  (see STATUS_SCORE)
//   Confirm (won)                always 100 — the last step
//   Not Required (lost)          always 0
//
// Before Confirm the best case is 10 + 8 + 75 = 93, so nothing needs capping.

const SOURCE_SCORE: Record<string, number> = {
  partner:    8,
  breville:   8,
  justdial:   7,
  indiamart:  7,
  meta_ads:   6,
  instagram:  6,
  facebook:   6,
  google_ads: 5,
  linkedin:   4,
  cold_call:  3,
  referral:   2,
  other:      0,
}

export const LEAD_SCORE_BASE = 10
export const LEAD_SCORE_MAX = 100

// Points added by the stage the lead is currently in. Each step forward is +15 from
// the one before. 'won' ("Confirm") and 'lost' ("Not Required") are handled separately.
export const STATUS_SCORE: Record<string, number> = {
  new:         0,
  contacted:  15,
  qualified:  30,
  floor_plan: 45,
  demo:       60,
  quote_sent: 75,
}

export interface LeadScoreInput {
  /** Pipeline stage — the Status dropdown. */
  status?: string
  source?: string
  // Budget, floor plan, demo flag, quote and call counts no longer score — the stage
  // already says how far the lead has got. Callers may still pass them; they're ignored.
  estimatedBudget?: number
  floorPlanUrl?: string
  demoGiven?: boolean
  quoteCount?: number
  callCount?: number
}

/** One line per factor that contributed points — used to explain a score in the UI. */
export interface LeadScoreBreakdown {
  label: string
  points: number
}

export function getLeadScoreBreakdown(lead: LeadScoreInput): LeadScoreBreakdown[] {
  const status = lead.status ?? 'new'
  const stageLabel = LEAD_STATUS_CONFIG[status as LeadStatus]?.label ?? status

  if (status === 'lost') return [{ label: `Stage: ${stageLabel}`, points: 0 }]

  const rows: LeadScoreBreakdown[] = [{ label: 'Base', points: LEAD_SCORE_BASE }]
  const src = SOURCE_SCORE[lead.source ?? 'other'] ?? 0
  if (src) rows.push({ label: `Source: ${(lead.source ?? 'other').replace('_', ' ')}`, points: src })

  if (status === 'won') {
    const sofar = rows.reduce((sum, r) => sum + r.points, 0)
    rows.push({ label: `Stage: ${stageLabel} (final step)`, points: LEAD_SCORE_MAX - sofar })
    return rows
  }

  const stage = STATUS_SCORE[status] ?? 0
  if (stage) rows.push({ label: `Stage: ${stageLabel}`, points: stage })
  return rows
}

export function calculateLeadScore(lead: LeadScoreInput): number {
  const total = getLeadScoreBreakdown(lead).reduce((sum, r) => sum + r.points, 0)
  return Math.max(0, Math.min(LEAD_SCORE_MAX, total))
}

/**
 * First letter for an avatar placeholder, safe when the name is missing.
 *
 * A record written without a name — an access request that never completed, a
 * Google account with no display name, an imported row with a blank field —
 * used to crash an entire page: `undefined.charAt(0)` throws during render and
 * the error boundary replaces the whole screen with "Something went wrong".
 * One malformed record should cost one avatar, not the page.
 */
export function initial(name?: string | null): string {
  const first = (name ?? '').trim().charAt(0)
  return first ? first.toUpperCase() : '?'
}

// Phrases that mean "this lead is dead," typed into a free-text activity/note
// rather than picked from the Call Outcome dropdown. Deliberately a plain
// substring match, not real sentiment analysis — it's meant to catch the
// exact phrasing the team actually types ("not required", "not interested"),
// not to infer intent from arbitrary text. Checked against the most recent
// note each time one is saved, so a later positive note un-flags it again.
const NEGATIVE_NOTE_PHRASES = [
  'not required', 'not needed', "don't need", 'dont need', 'no need',
  'not interested', 'not intrested', 'no longer interested',
  'not looking', 'no longer looking',
  'cancel', 'cancelled', 'canceled',
  'reject', 'rejected', 'declined', 'decline',
  'dead lead', 'drop this', 'dropped',
]

export function detectNegativeNote(text?: string | null): boolean {
  if (!text) return false
  const lower = text.toLowerCase()
  return NEGATIVE_NOTE_PHRASES.some(phrase => lower.includes(phrase))
}

const CONNECTED_NOTE_PHRASES = ['connected', 'contacted', 'spoke to', 'spoke with', 'talked to', 'talked with', 'picked up', 'call received']
const NOT_CONNECTED_NOTE_PHRASES = ['not connected', 'not connect', "didn't connect", 'didnt connect', 'unable to connect', "couldn't connect", 'couldnt connect', 'not picked', 'not pick', 'no answer', 'not reachable', 'unreachable', 'not contacted']

/**
 * The status a free-text note implies, or null to leave the lead's status alone. Same plain phrase matching as
 * detectNegativeNote: "not required" (and the other negative phrases) -> Not Required (never over a Confirmed
 * lead); "connected" / "spoke to" -> Contacted, but only from New or Not Required, so it never drags a lead that
 * is already further along (Demo, Quote Sent...) back to Contacted.
 */
export function inferStatusFromNote(text: string | null | undefined, current: LeadStatus): LeadStatus | null {
  if (!text) return null
  const lower = text.toLowerCase()
  if (detectNegativeNote(text)) return current === 'won' || current === 'lost' ? null : 'lost'
  if (NOT_CONNECTED_NOTE_PHRASES.some(p => lower.includes(p))) return null
  if (CONNECTED_NOTE_PHRASES.some(p => lower.includes(p)) && (current === 'new' || current === 'lost')) return 'contacted'
  return null
}

export type LeadFlagColor ='red' | 'orange' | 'blue' | 'green'

export const LEAD_FLAG_COLOR_STYLES: Record<LeadFlagColor, { borderLeft: string; background: string }> = {
  red:    { borderLeft: '3px solid #ef4444', background: 'rgba(239,68,68,0.06)' },
  orange: { borderLeft: '3px solid #f59e0b', background: 'rgba(245,158,11,0.06)' },
  blue:   { borderLeft: '3px solid #3b82f6', background: 'rgba(59,130,246,0.06)' },
  green:  { borderLeft: '3px solid #22c55e', background: 'rgba(34,197,94,0.06)' },
}

/**
 * The single color a lead's row should show across every list view, most
 * important signal first:
 * - green: status is "won" (shown as "Confirm") — the last stage, so it beats every
 *   other signal, including an old negative note.
 * - red: status is "lost" (shown elsewhere as the "Not Required" badge), or
 *   the latest note reads negative (see detectNegativeNote) — always wins.
 * - orange: a follow-up is due now (today or overdue).
 * - blue: a follow-up is scheduled for a later day.
 * - green: demo given, and none of the above apply.
 * - null: nothing to flag.
 */
export function getLeadFlagColor(lead: Pick<Lead, 'flaggedNegative' | 'nextFollowUp' | 'status' | 'demoGiven'>): LeadFlagColor | null {
  if (lead.status === 'won') return 'green'
  if (lead.flaggedNegative || lead.status === 'lost') return 'red'

  if (lead.nextFollowUp) {
    const ts = lead.nextFollowUp as any
    const ms = ts?.toMillis ? ts.toMillis() : ts?.toDate ? ts.toDate().getTime() : new Date(ts).getTime()
    if (!isNaN(ms)) {
      const endOfToday = new Date()
      endOfToday.setHours(23, 59, 59, 999)
      return ms <= endOfToday.getTime() ? 'orange' : 'blue'
    }
  }

  if (lead.demoGiven) return 'green'

  return null
}
