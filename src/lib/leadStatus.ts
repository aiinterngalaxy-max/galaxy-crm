import { db, doc, getDoc, updateDoc, addDoc, collection, serverTimestamp } from './firebase'
import { recalcLeadScore } from './leadScore'
import { LEAD_STATUS_CONFIG, inferStatusFromNote } from './utils'
import type { Lead, LeadStatus } from '../types'

export interface StatusActor { id?: string; name?: string }

/**
 * Moves a lead to `newStatus` the same way the lead page's "Update Status" buttons do: the status itself,
 * the demo flag when reaching Demo, a "Status changed from X to Y" line in the activity log, and the score.
 * Reads the lead first so the "from" label is always the real current status. Returns the status the lead is
 * now in plus its refreshed score, or null if nothing changed.
 */
export async function setLeadStatus(
  leadId: string,
  newStatus: LeadStatus,
  actor: StatusActor,
): Promise<{ status: LeadStatus; aiScore?: number; demoGiven?: boolean } | null> {
  const snap = await getDoc(doc(db, 'leads', leadId))
  if (!snap.exists()) return null
  const lead = snap.data() as Lead
  if (lead.status === newStatus) return null

  const marksDemo = newStatus === 'demo' && !lead.demoGiven
  await updateDoc(doc(db, 'leads', leadId), {
    status: newStatus,
    ...(marksDemo ? { demoGiven: true } : {}),
    updatedAt: serverTimestamp(),
  })
  await addDoc(collection(db, 'leads', leadId, 'activities'), {
    leadId,
    type: 'status_change',
    description: `Status changed from ${LEAD_STATUS_CONFIG[lead.status]?.label ?? lead.status} to ${LEAD_STATUS_CONFIG[newStatus].label}`,
    performedBy: actor.id ?? '',
    performedByName: actor.name ?? '',
    createdAt: serverTimestamp(),
  })
  const aiScore = await recalcLeadScore(leadId)
  return { status: newStatus, ...(aiScore != null ? { aiScore } : {}), ...(marksDemo ? { demoGiven: true } : {}) }
}

/**
 * A note typed anywhere ("not required", "connected", ...) also moves the lead's status, so the lead list and the
 * lead page's Update Status always agree with what was written. See inferStatusFromNote for the rules.
 */
export async function syncStatusFromNote(leadId: string, note: string, actor: StatusActor) {
  const snap = await getDoc(doc(db, 'leads', leadId))
  if (!snap.exists()) return null
  const next = inferStatusFromNote(note, (snap.data() as Lead).status)
  return next ? setLeadStatus(leadId, next, actor) : null
}
