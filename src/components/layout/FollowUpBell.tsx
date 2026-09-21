import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Bell, Check } from 'lucide-react'
import toast from 'react-hot-toast'
import { db, collection, query, where, onSnapshot } from '../../lib/firebase'
import { useAuth } from '../../contexts/AuthContext'
import type { Lead, UserRole } from '../../types'

// How often to re-nag while follow-ups are still due.
const REMINDER_INTERVAL_MS = 2 * 60_000

// Must mirror firestore.rules' leads read role set — same list
// useFollowUpReminders.ts already uses, so this never attempts a read this
// user's role can't make.
const CAN_READ_LEADS: UserRole[] = ['super_admin', 'management', 'dept_head', 'bd_exec', 'project_manager']

// A floating bell — separate from the Chat/Help buttons it stacks above —
// that only ever shows a badge while a lead's follow-up is actually due
// (overdue or due today) and its deal isn't already won/lost. The
// moment every one of those gets logged as done (nextFollowUp cleared or
// pushed into the future from the Follow-ups page), the badge disappears
// and the tooltip switches to confirming everything's caught up, rather
// than a bell that nags regardless of whether anything's actually due.
export function FollowUpBell() {
  const { user, role } = useAuth()
  const navigate = useNavigate()
  const [dueLeads, setDueLeads] = useState<Lead[]>([])
  const [now, setNow] = useState(() => Date.now())

  const enabled = !!user && !!role && CAN_READ_LEADS.includes(role)

  useEffect(() => {
    if (!enabled) return
    const unsub = onSnapshot(
      query(collection(db, 'leads'), where('nextFollowUp', '!=', null)),
      snap => setDueLeads(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Lead)),
      () => { /* role without leads access, or offline — badge just stays empty */ },
    )
    return unsub
  }, [enabled])

  // nextFollowUp can cross into "due" purely from time passing, with no
  // document change to trigger onSnapshot — recheck once a minute, same
  // cadence the Follow-ups page itself uses for its own "now".
  useEffect(() => {
    if (!enabled) return
    const t = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(t)
  }, [enabled])

  // A follow-up counts as "due" for the whole calendar day it's scheduled
  // on, not just once its exact time of day has passed — so the reminder
  // starts nagging first thing on the day it's due, same as "today" on the
  // Follow-ups page itself.
  const endOfToday = new Date(now)
  endOfToday.setHours(23, 59, 59, 999)

  const due = enabled
    ? dueLeads.filter(l => {
        if (['won', 'lost'].includes(l.status)) return false
        const ts = l.nextFollowUp as any
        const ms = ts?.toMillis ? ts.toMillis() : ts?.toDate ? ts.toDate().getTime() : ts ? new Date(ts).getTime() : NaN
        return !isNaN(ms) && ms <= endOfToday.getTime()
      })
    : []

  const allDone = due.length === 0
  const label = allDone ? 'All follow-ups are done' : `${due.length} follow-up${due.length > 1 ? 's' : ''} due`

  // Re-pop a reminder toast on an interval for as long as anything is due,
  // so it doesn't just sit quietly as a badge — it stops the moment the
  // due list empties out (follow-up logged / rescheduled). Hooks must stay
  // unconditional (called every render), so the enabled/allDone checks live
  // inside the effect body, not around this useEffect call itself — the
  // early "not logged in / no leads access" return happens below, after
  // every hook in this component has already run.
  useEffect(() => {
    if (!enabled || allDone) return
    const fire = () => {
      toast(
        due.length > 1 ? `${due.length} follow-ups are due` : '1 follow-up is due',
        {
          id: 'follow-up-reminder',
          icon: '🔔',
          duration: 6000,
        },
      )
    }
    fire()
    const t = setInterval(fire, REMINDER_INTERVAL_MS)
    return () => clearInterval(t)
  }, [enabled, allDone, due.length])

  if (!enabled) return null

  return (
    <button
      onClick={() => navigate('/follow-ups-live')}
      title={label}
      aria-label={label}
      style={{
        position: 'fixed', bottom: 152, right: 24, zIndex: 9996,
        width: 44, height: 44, borderRadius: '50%',
        background: allDone ? 'rgba(34,197,94,0.15)' : 'linear-gradient(135deg, #ef4444, #b91c1c)',
        border: allDone ? '1px solid rgba(34,197,94,0.4)' : '1px solid rgba(239,68,68,0.5)',
        boxShadow: allDone ? '0 2px 12px rgba(34,197,94,0.25)' : '0 4px 20px rgba(239,68,68,0.40)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        cursor: 'pointer', transition: 'transform 0.18s',
      }}
      onMouseEnter={e => { e.currentTarget.style.transform = 'scale(1.08)' }}
      onMouseLeave={e => { e.currentTarget.style.transform = 'scale(1)' }}
    >
      {allDone
        ? <Check className="w-5 h-5" style={{ color: '#22c55e' }} />
        : <Bell className="w-5 h-5" style={{ color: '#fff' }} />}
      {!allDone && (
        <span
          style={{
            position: 'absolute', top: -4, right: -4,
            minWidth: 18, height: 18, padding: '0 4px', borderRadius: 9,
            background: '#fbbf24', color: '#0A0A0F',
            fontSize: 10, fontWeight: 700,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            border: '2px solid var(--sidebar-bg, #0A0A0F)',
          }}
        >
          {due.length > 99 ? '99+' : due.length}
        </span>
      )}
    </button>
  )
}
