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
              background: '#1f2937', color: '#f9fafb',
              border: '1px solid #374151', borderRadius: 10,
              padding: '10px 14px', fontSize: 13, cursor: 'pointer',
              boxShadow: '0 4px 20px rgba(0,0,0,0.35)',
              opacity: t.visible ? 1 : 0, transition: 'opacity 0.2s',
              minWidth: 220,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, marginBottom: 6 }}>
              <Bell className="w-4 h-4" style={{ color: '#fbbf24' }} />
              {dueToday.length > 1 ? `${dueToday.length} follow-ups today` : '1 follow-up today'}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
              {dueToday.slice(0, 5).map(l => (
                <div key={l.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, color: '#d1d5db' }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.name}</span>
                  <span style={{ color: '#fbbf24', fontWeight: 500, whiteSpace: 'nowrap' }}>{formatTime(l.nextFollowUp)}</span>
                </div>
              ))}
              {dueToday.length > 5 && (
                <div style={{ color: '#9ca3af', fontSize: 11 }}>+{dueToday.length - 5} more</div>
              )}
            </div>
          </div>
        ),
        { id: 'follow-up-reminder', duration: 8000 },
      )
    }

    fire()
    const t = setInterval(fire, REMINDER_INTERVAL_MS)
    return () => clearInterval(t)
  }, [enabled, dueTodayKey, navigate])

  return null
}
