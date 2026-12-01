import type { Project } from '../types'

/** How many points paid% may trail work% before payment counts as "behind". */
export const PAYMENT_LEEWAY_POINTS = 5

/**
 * Paid % vs work-done % from a project's denormalized fields.
 * Paid amount priority: SO sheet "received" -> total - SO sheet balance -> manual amountReceived.
 * Work % is raw stage completion (workflowDone / workflowTotal).
 *
 * `known` is false when nothing says what was paid (no sheet figures, nothing typed in) -
 * those projects are never flagged, so unsynced projects don't all light up as unpaid.
 * `needsFollowUp`: money is still owed AND (all the work is done OR payment trails the work).
 */
export function paymentVsWork(p: Project) {
  const total = p.totalValue || (p as any).projectValue || 0
  const pending = (p as any).soPendingAmount as number | null | undefined
  const sheetReceived = (p as any).soReceivedAmount as number | null | undefined
  const manual = p.amountReceived as number | null | undefined
  const known = pending != null || sheetReceived != null || manual != null
  const paidAmount = sheetReceived != null ? sheetReceived
    : pending != null ? Math.max(0, total - pending) : (manual ?? 0)
  const balance = pending != null ? Math.max(0, pending) : Math.max(0, total - paidAmount)
  const paidPercent = total > 0 ? Math.min(100, Math.round((paidAmount / total) * 100)) : 0
  const wfTotal = p.workflowTotal ?? 0
  const workPercent = wfTotal > 0 ? Math.round(((p.workflowDone ?? 0) / wfTotal) * 100) : 0
  const behind = known && total > 0 && wfTotal > 0 && paidPercent < workPercent - PAYMENT_LEEWAY_POINTS
  const needsFollowUp = known && total > 0 && wfTotal > 0 && balance > 0 && (workPercent >= 100 || behind)
  return { total, paidAmount, balance, paidPercent, workPercent, behind, needsFollowUp }
}
