import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Bell } from 'lucide-react'
import { useFollowUpDue } from '../../hooks/useFollowUpDue'

function formatTime(ts: any): string {
  const d: Date = ts?.toDate ? ts.toDate() : new Date(ts)
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true })
}

// How long the banner stays visible each time it pops, and how often it
// pops — shows for 10s, then hides, then shows again every 2 minutes.
const SHOW_DURATION_MS = 10_000
const CYCLE_INTERVAL_MS = 2 * 60_000

// A bright banner that sits in normal document flow, between the app
// header and the page content — not a floating/fixed overlay. That's on
// purpose: a fixed-position toast always risks landing on top of whatever
// a given page has near the top (Leads page's Demo Done / Follow-up / New
// Lead buttons, filter row, table header, …), and there's no single offset
// that clears every page. Being in-flow instead pushes that content down
// by its own height, so nothing is ever covered, on any page.
//
// It cycles on/off (visible 10s, hidden ~110s) for as long as today's list
// isn't empty, rather than sitting up permanently — that's what "keeps
// popping" actually asked for, without it being glued to the page forever.
export function FollowUpBell() {
  const { enabled, dueToday } = useFollowUpDue()
  const navigate = useNavigate()
  const [visible, setVisible] = useState(true)
  // dueToday is a fresh array every render — key the cycle effect on its
  // actual contents so it restarts (and shows immediately) only when
  // who/when is due today actually changes, not on every unrelated render.
  const dueTodayKey = dueToday.map(l => `${l.id}:${formatTime(l.nextFollowUp)}`).join('|')

  useEffect(() => {
    if (!enabled || dueToday.length === 0) return
    setVisible(true)
    const hide = setTimeout(() => setVisible(false), SHOW_DURATION_MS)
    const cycle = setInterval(() => {
      setVisible(true)
      setTimeout(() => setVisible(false), SHOW_DURATION_MS)
    }, CYCLE_INTERVAL_MS)
    return () => { clearTimeout(hide); clearInterval(cycle) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, dueTodayKey])

  if (!enabled || dueToday.length === 0 || !visible) return null

  return (
    <div
      onClick={() => navigate('/follow-ups-live')}
      className="shrink-0 cursor-pointer"
      style={{
        background: 'linear-gradient(135deg, #f59e0b, #ef4444)',
        color: '#fff',
        borderBottom: '2px solid #fbbf24',
        boxShadow: '0 2px 16px rgba(239,68,68,0.35)',
        padding: '10px 20px',
        display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 800, fontSize: 15, whiteSpace: 'nowrap' }}>
        <Bell className="w-5 h-5 animate-pulse" style={{ color: '#fff' }} />
        {dueToday.length > 1 ? `${dueToday.length} follow-ups today` : '1 follow-up today'}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 13 }}>
        {dueToday.slice(0, 6).map(l => (
          <div key={l.id} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {l.assignedToName && (
              <span style={{
                background: 'rgba(0,0,0,0.25)', color: '#fff', fontWeight: 700, fontSize: 11,
                padding: '1px 7px', borderRadius: 999, whiteSpace: 'nowrap',
              }}>
                {l.assignedToName}
              </span>
            )}
            <span style={{ fontWeight: 600 }}>{l.name}</span>
            <span style={{ color: '#fffbeb', fontWeight: 700 }}>{formatTime(l.nextFollowUp)}</span>
          </div>
        ))}
        {dueToday.length > 6 && (
          <span style={{ color: '#fef3c7' }}>+{dueToday.length - 6} more</span>
        )}
      </div>
    </div>
  )
}
