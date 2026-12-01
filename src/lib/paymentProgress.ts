import type { Project } from '../types'

/** How many points paid% may trail work% before payment counts as "behind". */
export const PAYMENT_LEEWAY_POINTS = 5

/**
 * Paid % vs work-done % from a project's denormalized fields. The SO sheet's
 * Balance/Pending figure (soPendingAmount) wins; otherwise the manually entered
 * amountReceived. Work % is raw stage completion (workflowDone / workflowTotal).
 */
export function paymentVsWork(p: Project) {
  const total = p.totalValue || (p as any).projectValue || 0
  const pending = (p as any).soPendingAmount as number | null | undefined
  const paidAmount = pending != null ? Math.max(0, total - pending) : (p.amountReceived ?? 0)
  const paidPercent = total > 0 ? Math.min(100, Math.round((paidAmount / total) * 100)) : 0
  const wfTotal = p.workflowTotal ?? 0
  const workPercent = wfTotal > 0 ? Math.round(((p.workflowDone ?? 0) / wfTotal) * 100) : 0
  const behind = total > 0 && wfTotal > 0 && paidPercent < workPercent - PAYMENT_LEEWAY_POINTS
  return { paidPercent, workPercent, behind }
}
