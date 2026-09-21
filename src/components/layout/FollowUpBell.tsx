import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import toast from 'react-hot-toast'
import { Bell } from 'lucide-react'
import { useFollowUpDue } from '../../hooks/useFollowUpDue'

// How often to re-nag while follow-ups are still due. Short enough that it
// reads as "won't stop popping up," not an occasional once-in-a-while blip.
const REMINDER_INTERVAL_MS = 30_000

// Renders nothing itself — the due count lives as a badge on the Follow-up
// button (see LeadsPage). This just keeps re-popping a clickable reminder
// toast on an interval for as long as anything is due, so it doesn't sit
// silently — it stops the instant the due list empties out (follow-up
// logged / rescheduled), and clicking a toast jumps straight to Follow-ups.
export function FollowUpBell() {
  const { enabled, due, allDone } = useFollowUpDue()
  const navigate = useNavigate()

  useEffect(() => {
    if (!enabled || allDone) return

    const fire = () => {
      const message = due.length > 1 ? `${due.length} follow-ups are due` : '1 follow-up is due'
      toast.custom(
        t => (
          <div
            onClick={() => { toast.dismiss(t.id); navigate('/follow-ups-live') }}
            style={{
              display: 'flex', alignItems: 'center', gap: 10,
              background: '#1f2937', color: '#f9fafb',
              border: '1px solid #374151', borderRadius: 10,
              padding: '10px 16px', fontSize: 13, cursor: 'pointer',
              boxShadow: '0 4px 20px rgba(0,0,0,0.35)',
              opacity: t.visible ? 1 : 0, transition: 'opacity 0.2s',
            }}
          >
            <Bell className="w-4 h-4" style={{ color: '#fbbf24' }} />
            {message}
          </div>
        ),
        { id: 'follow-up-reminder', duration: 8000 },
      )
    }

    fire()
    const t = setInterval(fire, REMINDER_INTERVAL_MS)
    return () => clearInterval(t)
  }, [enabled, allDone, due.length, navigate])

  return null
}
