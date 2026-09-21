import { useEffect } from 'react'
import toast from 'react-hot-toast'
import { useFollowUpDue } from '../../hooks/useFollowUpDue'

// How often to re-nag while follow-ups are still due.
const REMINDER_INTERVAL_MS = 2 * 60_000

// Renders nothing — the due count itself now lives as a badge on the
// Follow-up button (see LeadsPage). This just keeps re-popping a reminder
// toast on an interval for as long as anything is due, so it doesn't sit
// silently — it stops the moment the due list empties out (follow-up
// logged / rescheduled).
export function FollowUpBell() {
  const { enabled, due, allDone } = useFollowUpDue()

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

  return null
}
