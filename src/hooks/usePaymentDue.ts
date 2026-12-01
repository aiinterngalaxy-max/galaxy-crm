import { useEffect, useState } from 'react'
import { db, collection, query, where, onSnapshot } from '../lib/firebase'
import { useAuth } from '../contexts/AuthContext'
import { paymentVsWork } from '../lib/paymentProgress'
import type { Project, UserRole } from '../types'

// Roles that can see project money. A project_manager only sees their own projects.
const ROLES: UserRole[] = ['super_admin', 'management', 'dept_head', 'project_manager']

export interface PaymentDueItem {
  project: Project
  balance: number
  paidPercent: number
  workPercent: number
}

/**
 * Clients we still need to collect from: money is outstanding and the work is done
 * (or payment trails the work). Live - updates as the SO-sheet sync rewrites a
 * project's balance - and drops a client the moment their balance reaches 0.
 */
export function usePaymentDue() {
  const { user, role } = useAuth()
  const [projects, setProjects] = useState<Project[]>([])
  const enabled = !!user && !!role && ROLES.includes(role)

  useEffect(() => {
    if (!enabled || !user) return
    const base = collection(db, 'projects')
    const q = role === 'project_manager' ? query(base, where('assignedPM', '==', user.id)) : base
    const unsub = onSnapshot(
      q,
      snap => setProjects(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Project)),
      () => { /* no access / offline - nothing to show */ },
    )
    return unsub
  }, [enabled, role, user?.id])

  const due: PaymentDueItem[] = enabled
    ? projects
        .filter(p => (p.status as string) !== 'cancelled')
        .map(p => ({ project: p, ...paymentVsWork(p) }))
        .filter(x => x.needsFollowUp)
        .sort((a, b) => b.balance - a.balance)
        .map(x => ({ project: x.project, balance: x.balance, paidPercent: x.paidPercent, workPercent: x.workPercent }))
    : []

  return { enabled, due }
}
