import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import toast from 'react-hot-toast'
import { Bell } from 'lucide-react'
import { useFollowUpDue } from '../../hooks/useFollowUpDue'

// How often to re-nag while today's follow-ups are still outstanding.
const REMINDER_INTERVAL_MS = 2 * 60_000

function formatTime(ts: any): string {
  const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true })
}

// Renders nothing — the backlog count lives as a badge on the Follow-up
// button (see LeadsPage). This just keeps re-popping a reminder toast
// listing today's follow-ups (client + time), one line per lead, on an
// interval for as long as any are still outstanding — it stops the moment
// today's list is cleared (each one logged / rescheduled). Older overdue
// days don't reopen it; that backlog stays on the badge only.
export function FollowUpBell() {
  const { enabled, dueToday } = useFollowUpDue()
  const navigate = useNavigate()
  // dueToday is a fresh array every render — key the effect on its actual
  // contents (ids + times) so it doesn't restart the interval on every
  // unrelated re-render, only when who/when is due today actually changes.
  const dueTodayKey = dueToday.map(l => `${l.id}:${formatTime(l.nextFollowUp)}`).join('|')

  useEffect(() => {
    if (!enabled || dueToday.length === 0) return

    const fire = () => {
      toast.custom(
        t => (
          <div
            onClick={() => { toast.dismiss(t.id); navigate('/follow-ups-live') }}
            style={{
              background: 'linear-gradient(135deg, #f59e0b, #ef4444)', color: '#fff',
              border: '2px solid #fbbf24', borderRadius: 14,
              padding: '18px 22px', fontSize: 16, cursor: 'pointer',
              boxShadow: '0 8px 32px rgba(239,68,68,0.55), 0 0 0 4px rgba(251,191,36,0.15)',
              opacity: t.visible ? 1 : 0, transition: 'opacity 0.2s',
              minWidth: 320,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontWeight: 800, fontSize: 19, marginBottom: 10 }}>
              <Bell className="w-6 h-6" style={{ color: '#fff' }} />
              {dueToday.length > 1 ? `${dueToday.length} follow-ups today` : '1 follow-up today'}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {dueToday.slice(0, 5).map(l => (
                <div key={l.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 16, color: '#fff' }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>{l.name}</span>
                  <span style={{ color: '#fffbeb', fontWeight: 700, whiteSpace: 'nowrap' }}>{formatTime(l.nextFollowUp)}</span>
                </div>
              ))}
              {dueToday.length > 5 && (
                <div style={{ color: '#fef3c7', fontSize: 13 }}>+{dueToday.length - 5} more</div>
              )}
            </div>
          </div>
        ),
        { id: 'follow-up-reminder', duration: 8000, position: 'top-right' },
      )
    }

    fire()
    const t = setInterval(fire, REMINDER_INTERVAL_MS)
    return () => clearInterval(t)
  }, [enabled, dueTodayKey, navigate])

  return null
}
