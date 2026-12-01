import { useEffect, useRef } from 'react'
import { collection, query, where, getDocs } from 'firebase/firestore'
import { db } from '../lib/firebase'
import { useAuth } from '../contexts/AuthContext'
import { createNotificationIfNew } from '../lib/notifyHelpers'
import { paymentVsWork } from '../lib/paymentProgress'
import type { Project, UserRole } from '../types'

// Roles that can see project money. A project_manager only hears about their own
// projects; everyone else here is notified for every project that is behind.
const ROLES: UserRole[] = ['super_admin', 'management', 'dept_head', 'project_manager']
const FIRED_KEY = 'galaxy_crm_fired_payment_behind'

function getFired(): Set<string> {
  try { return new Set(JSON.parse(sessionStorage.getItem(FIRED_KEY) || '[]')) } catch { return new Set() }
}
function markFired(id: string) {
  try { const s = getFired(); s.add(id); sessionStorage.setItem(FIRED_KEY, JSON.stringify([...s])) } catch { /* ignore */ }
}

/**
 * Payment should always be ahead of the work. Once per session (and once per day per
 * project, via createNotificationIfNew) this raises a "Payment behind work" in-app
 * notification — plus a browser pop-up when permission is granted — for every active
 * project whose paid % trails its work-done % by more than the leeway.
 * Uses only the denormalized project fields, so it never reads workflow subcollections.
 */
export function usePaymentBehindReminders() {
  const { user } = useAuth()
  const ran = useRef(false)

  useEffect(() => {
    if (!user || ran.current || !ROLES.includes(user.role)) return
    ran.current = true
    const me = user

    async function run() {
      try {
        const base = collection(db, 'projects')
        const snap = await getDocs(me.role === 'project_manager' ? query(base, where('assignedPM', '==', me.id)) : base)
        const behind = snap.docs
          .map(d => ({ id: d.id, ...d.data() }) as Project)
          .filter(p => !['completed', 'cancelled'].includes(p.status as string))
          .map(p => ({ p, r: paymentVsWork(p) }))
          .filter(x => x.r.behind)

        const canPopup = 'Notification' in window
        if (canPopup && Notification.permission === 'default') {
          try { await Notification.requestPermission() } catch { /* ignore */ }
        }
        const fired = getFired()

        for (const { p, r } of behind) {
          const name = p.title || p.projectCode || 'Project'
          const body = `"${name}": site is ${r.workPercent}% done but only ${r.paidPercent}% paid — payment should stay ahead of the work.`
          await createNotificationIfNew({
            recipientId: me.id,
            type: 'payment_behind',
            title: 'Payment Behind Work',
            body,
            relatedEntityType: 'project',
            relatedEntityId: p.id,
          })
          if (canPopup && Notification.permission === 'granted' && !fired.has(p.id)) {
            new Notification('Galaxy CRM — Payment Behind Work', { body, icon: '/galaxy-logo.png', tag: `paybehind-${p.id}` })
            markFired(p.id)
          }
        }
      } catch (err) {
        console.warn('[usePaymentBehindReminders] failed:', err)
      }
    }
    run()
  }, [user])
}
