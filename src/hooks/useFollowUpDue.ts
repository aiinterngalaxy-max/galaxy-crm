import { useEffect, useState } from 'react'
import { db, collection, query, where, onSnapshot } from '../lib/firebase'
import { useAuth } from '../contexts/AuthContext'
import type { Lead, UserRole } from '../types'

// Must mirror firestore.rules' leads read role set — same list
// useFollowUpReminders.ts already uses, so this never attempts a read this
// user's role can't make.
const CAN_READ_LEADS: UserRole[] = ['super_admin', 'management', 'dept_head', 'bd_exec', 'project_manager']

/**
 * Leads whose follow-up is due today or overdue, and not already won/lost.
 * Shared by the Follow-up button's badge and the reminder toast, so both
 * agree on what counts as "due".
 */
export function useFollowUpDue() {
  const { user, role } = useAuth()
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
  // on, not just once its exact time of day has passed — matches the
  // Follow-ups page's own Today/Overdue boundary.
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

  return { enabled, due, allDone: due.length === 0 }
}
