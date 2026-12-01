import { useEffect, useRef } from 'react'
import { useAuth } from '../contexts/AuthContext'
import { createNotificationIfNew } from '../lib/notifyHelpers'
import { formatCurrency } from '../lib/utils'
import type { PaymentDueItem } from './usePaymentDue'

/**
 * Adds each client who still owes payment to the in-app notification list (bell +
 * Notifications page) - at most once per project per day, via createNotificationIfNew,
 * so it comes back every day until the balance is cleared. The banner / browser
 * pop-up are handled by PaymentDueBell.
 */
export function usePaymentBehindReminders(due: PaymentDueItem[]) {
  const { user } = useAuth()
  const doneFor = useRef('')
  const key = due.map(d => d.project.id).join('|')

  useEffect(() => {
    if (!user || due.length === 0 || doneFor.current === key) return
    doneFor.current = key
    const me = user
    const run = async () => {
      try {
        for (const d of due) {
          const name = d.project.title || d.project.projectCode || 'Project'
          await createNotificationIfNew({
            recipientId: me.id,
            type: 'payment_behind',
            title: 'Payment Pending',
            body: `"${name}": ${formatCurrency(d.balance)} still to be received - site is ${d.workPercent}% done, ${d.paidPercent}% paid. Follow up with the client.`,
            relatedEntityType: 'project',
            relatedEntityId: d.project.id,
          })
        }
      } catch (err) {
        console.warn('[usePaymentBehindReminders] failed:', err)
      }
    }
    run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, key])
}
